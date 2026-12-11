'use client';

import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, apiGet } from '@/lib/api-client';
import { InlineSpinner } from '@/components/LoadingSpinner';
import {
	ArrowDownTrayIcon,
	CheckCircleIcon,
	DocumentTextIcon,
	ExclamationCircleIcon,
} from '@heroicons/react/24/outline';

/**
 * Operator access to the finalized month's statutory exports (#501, ADR-0040).
 *
 * The period is the Payroll Run page's selected month — there is no month
 * input here, so the report can never be loaded for a different month than
 * the one on screen. The company is the operator's explicit reviewed
 * company: it is typed exactly as recorded, trimmed, and required; nothing
 * resolves or defaults it, and the server answers `company_not_found` /
 * `company_ambiguous` when it does not match exactly one recorded name.
 *
 * Loading with no `format` returns the report manifest: one entry per
 * format, each labelled by kind. Only the ECR is a filing file, and even
 * that is submitted outside Accent; the ESIC/LWF registers and the TDS
 * review files are operator-review artifacts, never official filings.
 * A named-format download streams the file named by the response's
 * Content-Disposition — filenames are bound from the header, not built
 * here. Blocked downloads answer 409 `statutory_export_blocked` with the
 * named blockers, shown verbatim below rather than as a generic failure.
 *
 * The two TDS review formats are the exception to the plain download:
 * GET answers `tds_reviewed_evidence_required` for them, because Accent
 * stores no deductor TAN/PAN, responsible-person, or challan evidence.
 * The operator attaches that reviewed evidence here — blank by default,
 * never prefilled with example values — and the download POSTs it as the
 * JSON body (never in the URL) for this request only. It is not stored;
 * the deductions and amounts come only from the recorded Payroll Slips.
 * Missing/invalid evidence answers 400 `invalid_evidence` naming the
 * offending path (`<path>: <message>`), and builder reconciliation
 * failures answer 409 with the builder's own blocker codes — both shown
 * by name, never dressed up as a ready filing.
 */

const EXPORT_URL = '/api/payroll/statutory-export';
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

const FIELD_CLASS =
	'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]';
const LABEL_CLASS = 'mb-1 block text-sm font-medium text-gray-700';
const HELP_CLASS = 'mt-1 text-xs text-gray-500';

/**
 * The reviewed TDS evidence the operator attaches to one download request
 * (POST body only — see the module comment). Field keys are the server's
 * strict body schema verbatim; unknown keys are rejected there, so the
 * inputs below are exactly these fields and nothing else. Every input
 * starts blank: no example TAN, person, or challan is ever prefilled.
 */
interface EvidenceField {
	key: string;
	label: string;
	required?: boolean;
	amount?: boolean;
	date?: boolean;
}

const DEDUCTOR_FIELDS: EvidenceField[] = [
	{ key: 'tan', label: 'TAN', required: true },
	{ key: 'pan', label: 'PAN', required: true },
	{ key: 'name', label: 'Name' },
	{ key: 'companyName', label: 'Company name' },
	{ key: 'branch', label: 'Branch' },
	{ key: 'gstin', label: 'GSTIN' },
	{ key: 'roadStreet', label: 'Road / street' },
	{ key: 'areaLocality', label: 'Area / locality' },
	{ key: 'district', label: 'District' },
	{ key: 'state', label: 'State' },
	{ key: 'postalCode', label: 'Postal code' },
	{ key: 'email', label: 'Email' },
	{ key: 'contactNumber', label: 'Contact number' },
	{ key: 'country', label: 'Country' },
	{ key: 'flatDoorBlockNumber', label: 'Flat / door / block number' },
	{ key: 'postOffice', label: 'Post office' },
	{ key: 'contactCountryCode', label: 'Contact country code' },
	{ key: 'typeCode', label: 'Type code' },
	{ key: 'governmentStateCode', label: 'Government state code' },
	{ key: 'ministryCode', label: 'Ministry code' },
	{ key: 'ministryNameOther', label: 'Ministry name (other)' },
	{
		key: 'accountOfficeIdentificationNumber',
		label: 'Account office identification number',
	},
];

const RESPONSIBLE_PERSON_FIELDS: EvidenceField[] = [
	{ key: 'name', label: 'Name' },
	{ key: 'designation', label: 'Designation' },
	{ key: 'pan', label: 'PAN' },
	{ key: 'roadStreet', label: 'Road / street' },
	{ key: 'areaLocality', label: 'Area / locality' },
	{ key: 'district', label: 'District' },
	{ key: 'state', label: 'State' },
	{ key: 'postalCode', label: 'Postal code' },
	{ key: 'email', label: 'Email' },
	{ key: 'contactNumber', label: 'Contact number' },
	{ key: 'country', label: 'Country' },
	{ key: 'flatDoorBlockNumber', label: 'Flat / door / block number' },
	{ key: 'postOffice', label: 'Post office' },
	{ key: 'contactCountryCode', label: 'Contact country code' },
];

const CHALLAN_FIELDS: EvidenceField[] = [
	{ key: 'challanSerialNo', label: 'Challan serial no.' },
	{ key: 'bsrCode', label: 'BSR code' },
	{ key: 'challanDate', label: 'Challan date', date: true },
	{ key: 'tdsAmount', label: 'TDS amount', amount: true },
	{ key: 'surchargeAmount', label: 'Surcharge amount', amount: true },
	{ key: 'educationCess', label: 'Education cess', amount: true },
	{ key: 'interest', label: 'Interest', amount: true },
	{ key: 'fee', label: 'Fee', amount: true },
	{ key: 'others', label: 'Others', amount: true },
	{ key: 'depositAmount', label: 'Deposit amount', amount: true },
	{
		key: 'taxUtilisedByEarlierReturns',
		label: 'Tax utilised by earlier returns',
		amount: true,
	},
];

const MAX_CHALLANS = 200;

type EvidenceValues = Record<string, string>;

interface ReviewedEvidenceBody {
	deductor: EvidenceValues;
	responsiblePerson: EvidenceValues;
	challans: EvidenceValues[];
}

const blankEvidence = (fields: EvidenceField[]): EvidenceValues =>
	Object.fromEntries(fields.map((field) => [field.key, '']));

/**
 * The values the operator actually entered, trimmed. Empty optional fields
 * are omitted from the request body rather than defaulted or invented.
 */
function enteredValues(values: EvidenceValues): EvidenceValues {
	const entered: EvidenceValues = {};
	for (const [key, value] of Object.entries(values)) {
		const trimmed = value.trim();
		if (trimmed !== '') entered[key] = trimmed;
	}
	return entered;
}

/** The two offline tax-review formats take the POST evidence path. */
function isTdsFormat(format: string): boolean {
	return format.startsWith('tds-');
}

interface StatutoryExportBlocker {
	code: string;
	message: string;
	employeeId?: string;
	slipId?: number;
	field?: string;
}

interface StatutoryExportLimit {
	code: string;
	message: string;
}

interface StatutoryExportFormat {
	format: string;
	kind: string;
	officialFiling: boolean;
	status: 'ready' | 'blocked';
	filename?: string;
	rowCount?: number;
	blockers: StatutoryExportBlocker[];
	limits: StatutoryExportLimit[];
	notGeneratedArtifacts?: {
		artifact: string;
		upstreamSource: string;
		reason: string;
	}[];
}

interface StatutoryExportReport {
	month: string;
	company: string;
	period: { startDate: string; endDate: string };
	run: { status: string } | null;
	scope: {
		inScopeSlipCount: number;
		excludedSlips: {
			slipId: number;
			employeeId: string | null;
			employeeCode: string | null;
			paymentStatus?: string | null;
			reason: string;
		}[];
	};
	formats: StatutoryExportFormat[];
	limits: StatutoryExportLimit[];
}

interface ExportError {
	message: string;
	code: string | null;
	blockers: StatutoryExportBlocker[];
}

const FORMAT_LABELS: Record<string, string> = {
	ecr: 'EPF ECR',
	'esic-register': 'ESIC Register',
	'lwf-register': 'LWF Register',
	'tds-review-json': 'TDS Review (JSON)',
	'tds-review-xlsx': 'TDS Review (Excel)',
};

const KIND_LABELS: Record<string, string> = {
	'filing-file': 'Filing file',
	'operator-review-register': 'Operator review register',
	'offline-tax-review': 'Offline tax review',
};

/** Plain-language standing of one format kind — what the file is, and is not. */
function kindNote(kind: string): string | null {
	switch (kind) {
		case 'filing-file':
			return 'Filing-ready file. Submission and remittance happen outside Accent.';
		case 'operator-review-register':
			return 'Operator review register — not an official filing file.';
		case 'offline-tax-review':
			return 'Offline tax review only — not an official filing.';
		default:
			return null;
	}
}

/** The Indian financial-year quarter (Apr–Mar) containing a YYYY-MM month. */
function indianFyQuarter(month: string): string {
	const monthNumber = Number(month.slice(5, 7));
	if (monthNumber >= 4 && monthNumber <= 6) return 'Q1';
	if (monthNumber >= 7 && monthNumber <= 9) return 'Q2';
	if (monthNumber >= 10) return 'Q3';
	return 'Q4';
}

function blockerFrom(value: unknown): StatutoryExportBlocker | null {
	if (typeof value !== 'object' || value === null) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.code !== 'string' || typeof record.message !== 'string')
		return null;
	return {
		code: record.code,
		message: record.message,
		...(typeof record.employeeId === 'string'
			? { employeeId: record.employeeId }
			: typeof record.employeeId === 'number'
				? { employeeId: String(record.employeeId) }
				: {}),
		...(typeof record.slipId === 'number' ? { slipId: record.slipId } : {}),
		...(typeof record.field === 'string' ? { field: record.field } : {}),
	};
}

function blockersFrom(value: unknown): StatutoryExportBlocker[] {
	if (!Array.isArray(value)) return [];
	return value
		.map(blockerFrom)
		.filter((blocker): blocker is StatutoryExportBlocker => blocker !== null);
}

/** One field of an untrusted object, checked before it is read. */
function objectField(value: unknown, key: string): unknown {
	if (typeof value !== 'object' || value === null || !(key in value))
		return undefined;
	const record = value as Record<string, unknown>;
	return record[key];
}

function stringField(value: unknown, key: string): string | null {
	const field = objectField(value, key);
	return typeof field === 'string' ? field : null;
}

/** The report payload, once its carrying shape is present. */
function reportFrom(value: unknown): StatutoryExportReport | null {
	const data = objectField(value, 'data');
	if (typeof data !== 'object' || data === null) return null;
	const scope = objectField(data, 'scope');
	if (
		stringField(data, 'month') === null ||
		stringField(data, 'company') === null ||
		!Array.isArray(objectField(data, 'formats')) ||
		typeof scope !== 'object' ||
		scope === null
	)
		return null;
	// The carrying shape is checked above; the nested rows are the server's
	// own typed payload and are read, never trusted for arithmetic here.
	const report = data as StatutoryExportReport;
	return report;
}

function errorFrom(err: unknown): ExportError {
	if (err instanceof ApiError) {
		const details: unknown = err.details;
		return {
			message: err.message || 'Failed to load the statutory report',
			code: stringField(details, 'code'),
			blockers: blockersFrom(objectField(details, 'blockers')),
		};
	}
	return {
		message:
			err instanceof Error
				? err.message
				: 'Failed to load the statutory report',
		code: null,
		blockers: [],
	};
}

/** The filename the server bound to the download, from Content-Disposition. */
function filenameFromDisposition(header: string | null): string | null {
	if (!header) return null;
	const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
	if (star?.[1]) {
		try {
			return decodeURIComponent(star[1]);
		} catch {
			return star[1];
		}
	}
	const plain =
		/filename="([^"]+)"/i.exec(header) ?? /filename=([^;]+)/i.exec(header);
	return plain?.[1]?.trim() ?? null;
}

export function PayrollStatutoryExports({
	month,
	monthLabel,
	finalized,
}: {
	/** Selected period as YYYY-MM, from the page's month picker. */
	month: string;
	monthLabel: string;
	/** The selected month's Payroll Run is finalized (or paid) on screen. */
	finalized: boolean;
}) {
	const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
	const headingId = `${prefix}-statutory-heading`;
	const companyId = `${prefix}-statutory-company`;
	const companyHelpId = `${prefix}-statutory-company-help`;
	const errorId = `${prefix}-statutory-error`;
	const evidenceHelpId = `${prefix}-statutory-evidence-help`;

	const [companyInput, setCompanyInput] = useState('');
	const [appliedCompany, setAppliedCompany] = useState('');
	const [appliedMonth, setAppliedMonth] = useState('');
	const [report, setReport] = useState<StatutoryExportReport | null>(null);
	const [loading, setLoading] = useState(false);
	const [downloading, setDownloading] = useState<string | null>(null);
	const [error, setError] = useState<ExportError | null>(null);
	const [status, setStatus] = useState('');
	const [companyProblem, setCompanyProblem] = useState(false);
	// Reviewed TDS evidence for one request only (see module comment):
	// blank by default, kept only in this component's state while the
	// operator works, and sent in the POST body — never stored, never
	// placed in the URL.
	const [deductor, setDeductor] = useState<EvidenceValues>(() =>
		blankEvidence(DEDUCTOR_FIELDS)
	);
	const [responsiblePerson, setResponsiblePerson] = useState<EvidenceValues>(
		() => blankEvidence(RESPONSIBLE_PERSON_FIELDS)
	);
	const [challans, setChallans] = useState<EvidenceValues[]>([]);

	const setDeductorField = (key: string, value: string) =>
		setDeductor((previous) => ({ ...previous, [key]: value }));
	const setResponsiblePersonField = (key: string, value: string) =>
		setResponsiblePerson((previous) => ({ ...previous, [key]: value }));
	const setChallanField = (index: number, key: string, value: string) =>
		setChallans((previous) =>
			previous.map((row, rowIndex) =>
				rowIndex === index ? { ...row, [key]: value } : row
			)
		);
	const addChallan = () =>
		setChallans((previous) =>
			previous.length >= MAX_CHALLANS
				? previous
				: [...previous, blankEvidence(CHALLAN_FIELDS)]
		);
	const removeChallan = (index: number) =>
		setChallans((previous) =>
			previous.filter((_, rowIndex) => rowIndex !== index)
		);

	/**
	 * The evidence body for one TDS request, or the first missing required
	 * path named the way the server names it (`deductor.tan`,
	 * `challans[0].bsrCode`, …). TAN/PAN format and amount shapes are the
	 * server's to judge (400 `invalid_evidence` / 409 builder codes);
	 * presence is the operator's to complete here.
	 */
	const reviewedEvidence = ():
		| { evidence: ReviewedEvidenceBody }
		| { error: string } => {
		const deductorValues = enteredValues(deductor);
		if (!deductorValues.tan)
			return {
				error: 'deductor.tan: enter the deductor TAN for this TDS review.',
			};
		if (!deductorValues.pan)
			return {
				error: 'deductor.pan: enter the deductor PAN for this TDS review.',
			};
		if (challans.length > MAX_CHALLANS)
			return {
				error: `challans: at most ${MAX_CHALLANS} challans can be attached to one request.`,
			};
		const challanValues = challans.map(enteredValues);
		for (let index = 0; index < challanValues.length; index += 1) {
			for (const field of CHALLAN_FIELDS) {
				if (!challanValues[index][field.key])
					return {
						error: `challans[${index}].${field.key}: enter ${field.label.toLowerCase()} for challan ${index + 1}.`,
					};
			}
		}
		return {
			evidence: {
				deductor: deductorValues,
				responsiblePerson: enteredValues(responsiblePerson),
				challans: challanValues,
			},
		};
	};

	// A loaded report belongs to the month and company it was loaded for.
	// Changing the page's month hides it (with a note) instead of presenting
	// one month's finalized figures as another month's.
	const reportMatches = report !== null && appliedMonth === month;

	const loadReport = async (event: FormEvent) => {
		event.preventDefault();
		setError(null);
		setStatus('');
		setCompanyProblem(false);

		const company = companyInput.trim();
		if (!MONTH_PATTERN.test(month)) {
			setError({
				message: 'Choose a valid month on the Payroll Run page first.',
				code: null,
				blockers: [],
			});
			return;
		}
		if (company === '') {
			setCompanyProblem(true);
			setError({
				message:
					'Enter the company name exactly as recorded to load the statutory report.',
				code: null,
				blockers: [],
			});
			return;
		}

		setLoading(true);
		try {
			const res: unknown = await apiGet(EXPORT_URL, { month, company });
			const data = reportFrom(res);
			if (!data) {
				throw new Error(
					'The statutory report came back without its report data.'
				);
			}
			setReport(data);
			setAppliedMonth(month);
			setAppliedCompany(company);
		} catch (err) {
			setError(errorFrom(err));
		} finally {
			setLoading(false);
		}
	};

	const downloadFormat = async (entry: StatutoryExportFormat) => {
		if (appliedCompany === '') return;
		setError(null);
		setStatus('');

		// TDS review formats take the reviewed-evidence POST: the evidence
		// rides in the JSON body only (never the URL), for this request
		// only. Every other format keeps the plain GET download.
		const tds = isTdsFormat(entry.format);
		let evidenceBody: string | undefined;
		if (tds) {
			const reviewed = reviewedEvidence();
			if ('error' in reviewed) {
				setError({
					message: reviewed.error,
					code: 'invalid_evidence',
					blockers: [],
				});
				return;
			}
			evidenceBody = JSON.stringify(reviewed.evidence);
		}

		setDownloading(entry.format);
		try {
			const params = new URLSearchParams({
				month: appliedMonth,
				company: appliedCompany,
				format: entry.format,
			});
			const res = await fetch(
				`${EXPORT_URL}?${params.toString()}`,
				tds
					? {
							method: 'POST',
							credentials: 'include',
							headers: {
								'Content-Type': 'application/json',
								'Cache-Control': 'no-cache',
							},
							body: evidenceBody,
						}
					: {
							credentials: 'include',
							headers: { 'Cache-Control': 'no-cache' },
						}
			);
			if (!res.ok) {
				let details: unknown = null;
				try {
					details = await res.json();
				} catch {
					details = null;
				}
				const message = stringField(details, 'error');
				setError({
					message:
						message !== null && message !== '' ? message : 'Export failed',
					code: stringField(details, 'code'),
					blockers: blockersFrom(objectField(details, 'blockers')),
				});
				return;
			}

			const blob = await res.blob();
			const filename =
				filenameFromDisposition(res.headers.get('Content-Disposition')) ??
				entry.filename ??
				entry.format;
			// The same save the page's other exports use (src/lib/download.js),
			// with the server-bound filename.
			const objectUrl = window.URL.createObjectURL(blob);
			const anchor = document.createElement('a');
			anchor.href = objectUrl;
			anchor.download = filename;
			document.body.appendChild(anchor);
			anchor.click();
			document.body.removeChild(anchor);
			window.URL.revokeObjectURL(objectUrl);
			setStatus(
				`Downloaded ${filename} for ${appliedCompany} (${appliedMonth}).`
			);
		} catch (err) {
			setError(errorFrom(err));
		} finally {
			setDownloading(null);
		}
	};

	return (
		<section
			aria-labelledby={headingId}
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<h2
				id={headingId}
				className="flex items-center gap-2 text-sm font-semibold text-gray-900"
			>
				<DocumentTextIcon className="w-5 h-5 text-[#64126D]" />
				Statutory exports
			</h2>
			<p className="mt-1 text-sm text-gray-600">
				The finalized {monthLabel} Payroll Run for one company, as filing and
				review files. The ECR is a filing file; the ESIC and LWF registers and
				the TDS review files are for operator review and are not official
				filings. Submission and remittance stay outside Accent. The TDS review
				files also need the reviewed deductor and challan evidence below,
				attached to that one request only.
			</p>
			{!finalized && (
				<p className="mt-2 text-sm text-gray-600">
					This month is not finalized yet, so no file is ready to download. The
					report below still names what blocks each format.
				</p>
			)}

			<form onSubmit={loadReport} className="mt-3">
				<div className="flex flex-wrap items-start gap-3">
					<p className="text-sm text-gray-700">
						<span className="font-medium">Month:</span> {monthLabel} ({month})
					</p>
					<div className="min-w-[240px] flex-1 sm:max-w-sm">
						<label htmlFor={companyId} className={LABEL_CLASS}>
							Company
						</label>
						<input
							id={companyId}
							name="company"
							type="text"
							value={companyInput}
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							aria-describedby={
								companyProblem ? `${companyHelpId} ${errorId}` : companyHelpId
							}
							aria-invalid={companyProblem || undefined}
							onChange={(event) => {
								setCompanyInput(event.target.value);
								setCompanyProblem(false);
							}}
							className={FIELD_CLASS}
						/>
						<p id={companyHelpId} className={HELP_CLASS}>
							Enter the company name exactly as recorded for its employees. It
							is not resolved for you.
						</p>
					</div>
					<button
						type="submit"
						disabled={loading}
						className="inline-flex items-center px-4 py-2 bg-[#64126D] text-white rounded-lg hover:bg-[#52105a] disabled:opacity-50 transition-colors text-sm font-medium"
					>
						{loading && <InlineSpinner className="w-4 h-4 mr-2" />}
						Load statutory report
					</button>
				</div>
			</form>

			{error && (
				<div
					id={errorId}
					role="alert"
					className="mb-4 mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-red-700"
				>
					<ExclamationCircleIcon className="mt-0.5 h-5 w-5 flex-shrink-0" />
					<div className="text-sm">
						<p>
							{error.message}
							{error.code && (
								<span className="text-red-600"> ({error.code})</span>
							)}
						</p>
						{error.blockers.length > 0 && (
							<ul className="mt-1 list-disc space-y-1 pl-5">
								{error.blockers.map((blocker, index) => (
									<li key={`${blocker.code}-${index}`}>
										{blocker.message}{' '}
										<span className="text-red-600">
											({blocker.code}
											{blocker.employeeId !== undefined
												? ` · employee #${blocker.employeeId}`
												: ''}
											{blocker.slipId !== undefined
												? ` · slip #${blocker.slipId}`
												: ''}
											{blocker.field ? ` · ${blocker.field}` : ''})
										</span>
									</li>
								))}
							</ul>
						)}
					</div>
				</div>
			)}

			{status && (
				<div
					role="status"
					className="mb-4 mt-3 flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 p-3 text-green-700"
				>
					<CheckCircleIcon className="h-5 w-5 flex-shrink-0" />
					<span className="text-sm">{status}</span>
				</div>
			)}

			{report && !reportMatches && (
				<p role="status" className="mt-3 text-sm text-gray-600">
					A statutory report for {appliedMonth} is loaded. Load it again to see{' '}
					{monthLabel}.
				</p>
			)}

			{report && reportMatches && (
				<div className="mt-4 border-t border-gray-200 pt-3">
					<dl className="flex flex-wrap gap-x-6 gap-y-3 text-sm">
						<div>
							<dt className="text-gray-600">Company</dt>
							<dd className="font-semibold text-gray-900">{report.company}</dd>
						</div>
						<div>
							<dt className="text-gray-600">Period</dt>
							<dd className="font-semibold text-gray-900">
								{report.period.startDate} to {report.period.endDate}
							</dd>
						</div>
						<div>
							<dt className="text-gray-600">Payroll Run</dt>
							<dd className="font-semibold text-gray-900">
								{report.run?.status ?? 'None for this month'}
							</dd>
						</div>
						<div>
							<dt className="text-gray-600">Slips in scope</dt>
							<dd className="font-semibold text-gray-900">
								{report.scope.inScopeSlipCount}
							</dd>
						</div>
					</dl>

					{report.limits.length > 0 && (
						<ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-gray-700">
							{report.limits.map((limit, index) => (
								<li key={`${limit.code}-${index}`}>{limit.message}</li>
							))}
						</ul>
					)}

					{report.scope.excludedSlips.length > 0 && (
						<div className="mt-3">
							<h3 className="text-sm font-medium text-gray-900">
								Excluded from these files
							</h3>
							<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-gray-600">
								{report.scope.excludedSlips.map((slip) => (
									<li key={slip.slipId}>
										{slip.employeeCode
											? `${slip.employeeCode} — `
											: `Employee #${slip.employeeId} — `}
										{slip.reason}
									</li>
								))}
							</ul>
						</div>
					)}

					{report.formats.some((entry) => isTdsFormat(entry.format)) && (
						<fieldset className="mt-4 rounded-lg border border-gray-200 p-3">
							<legend className="px-1 text-sm font-semibold text-gray-900">
								TDS review evidence
							</legend>
							<p id={evidenceHelpId} className="text-sm text-gray-600">
								Reviewed operator input for this request only: it is sent with
								the TDS download request and is not stored. The TDS deductions
								and amounts themselves come only from the recorded Payroll Slips
								of the finalized run. Nothing here is an official filing.
							</p>

							<fieldset className="mt-3">
								<legend className="text-sm font-medium text-gray-900">
									Deductor
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
									{DEDUCTOR_FIELDS.map((field) => (
										<div key={field.key}>
											<label
												htmlFor={`${prefix}-deductor-${field.key}`}
												className={LABEL_CLASS}
											>
												{field.label}
												{field.required && <span aria-hidden="true"> *</span>}
											</label>
											<input
												id={`${prefix}-deductor-${field.key}`}
												name={`deductor.${field.key}`}
												type="text"
												value={deductor[field.key] ?? ''}
												required={field.required}
												aria-required={field.required || undefined}
												aria-describedby={evidenceHelpId}
												autoCapitalize="none"
												autoCorrect="off"
												spellCheck={false}
												onChange={(event) =>
													setDeductorField(field.key, event.target.value)
												}
												className={FIELD_CLASS}
											/>
										</div>
									))}
								</div>
							</fieldset>

							<fieldset className="mt-4">
								<legend className="text-sm font-medium text-gray-900">
									Responsible person
								</legend>
								<div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
									{RESPONSIBLE_PERSON_FIELDS.map((field) => (
										<div key={field.key}>
											<label
												htmlFor={`${prefix}-responsible-${field.key}`}
												className={LABEL_CLASS}
											>
												{field.label}
											</label>
											<input
												id={`${prefix}-responsible-${field.key}`}
												name={`responsiblePerson.${field.key}`}
												type="text"
												value={responsiblePerson[field.key] ?? ''}
												aria-describedby={evidenceHelpId}
												autoCapitalize="none"
												autoCorrect="off"
												spellCheck={false}
												onChange={(event) =>
													setResponsiblePersonField(
														field.key,
														event.target.value
													)
												}
												className={FIELD_CLASS}
											/>
										</div>
									))}
								</div>
							</fieldset>

							<fieldset className="mt-4">
								<legend className="text-sm font-medium text-gray-900">
									Challans
								</legend>
								<p className={HELP_CLASS}>
									Every field of an attached challan is required. Amounts are
									entered exactly as recorded, for example 1000.00.
								</p>
								{challans.map((challan, index) => (
									<div
										key={index}
										className="mt-3 rounded-lg border border-gray-200 p-3"
									>
										<div className="flex flex-wrap items-center gap-2">
											<h4 className="text-sm font-medium text-gray-900">
												Challan {index + 1}
											</h4>
											<button
												type="button"
												onClick={() => removeChallan(index)}
												className="ml-auto inline-flex items-center px-3 py-1.5 bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium"
											>
												Remove challan
											</button>
										</div>
										<div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
											{CHALLAN_FIELDS.map((field) => (
												<div key={field.key}>
													<label
														htmlFor={`${prefix}-challan-${index}-${field.key}`}
														className={LABEL_CLASS}
													>
														{field.label}
														<span aria-hidden="true"> *</span>
													</label>
													<input
														id={`${prefix}-challan-${index}-${field.key}`}
														name={`challans[${index}].${field.key}`}
														type={field.date ? 'date' : 'text'}
														inputMode={field.amount ? 'decimal' : undefined}
														value={challan[field.key] ?? ''}
														required
														aria-describedby={evidenceHelpId}
														autoCapitalize="none"
														autoCorrect="off"
														spellCheck={false}
														onChange={(event) =>
															setChallanField(
																index,
																field.key,
																event.target.value
															)
														}
														className={FIELD_CLASS}
													/>
												</div>
											))}
										</div>
									</div>
								))}
								<button
									type="button"
									onClick={addChallan}
									disabled={challans.length >= MAX_CHALLANS}
									className="mt-3 inline-flex items-center px-4 py-2 bg-white border border-[#64126D] text-[#64126D] rounded-lg hover:bg-purple-50 disabled:opacity-50 transition-colors text-sm font-medium"
								>
									Add challan
								</button>
							</fieldset>
						</fieldset>
					)}

					<ul className="mt-3 space-y-3">
						{report.formats.map((entry) => (
							<li
								key={entry.format}
								className="rounded-lg border border-gray-200 p-3"
							>
								<div className="flex flex-wrap items-center gap-2">
									<h3 className="text-sm font-semibold text-gray-900">
										{FORMAT_LABELS[entry.format] ?? entry.format}
									</h3>
									<span className="inline-flex rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700">
										{KIND_LABELS[entry.kind] ?? entry.kind}
									</span>
									{entry.status === 'ready' ? (
										<span className="inline-flex rounded-full bg-green-100 px-2.5 py-1 text-xs font-medium text-green-700">
											Ready to download
										</span>
									) : (
										<span className="inline-flex rounded-full bg-red-100 px-2.5 py-1 text-xs font-medium text-red-700">
											Blocked
										</span>
									)}
									{(entry.status === 'ready' || isTdsFormat(entry.format)) && (
										<button
											type="button"
											onClick={() => downloadFormat(entry)}
											disabled={downloading === entry.format}
											className="ml-auto inline-flex items-center px-3 py-1.5 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 transition-colors text-sm font-medium"
										>
											{downloading === entry.format ? (
												<InlineSpinner className="w-4 h-4 mr-2" />
											) : (
												<ArrowDownTrayIcon className="w-4 h-4 mr-2" />
											)}
											{isTdsFormat(entry.format)
												? 'Download with reviewed evidence'
												: 'Download'}
										</button>
									)}
								</div>

								{kindNote(entry.kind) && (
									<p className="mt-1 text-sm text-gray-600">
										{kindNote(entry.kind)}
									</p>
								)}
								<p className="mt-1 text-sm text-gray-600">
									{entry.filename && <span>{entry.filename} · </span>}
									{typeof entry.rowCount === 'number' && (
										<span>{entry.rowCount} rows · </span>
									)}
									{isTdsFormat(entry.format) && (
										<span>
											Indian FY quarter {indianFyQuarter(appliedMonth)} (derived
											from the selected month) · Uses the reviewed TDS evidence
											above, sent with this request only and not stored
										</span>
									)}
								</p>

								{entry.limits.length > 0 && (
									<ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-gray-700">
										{entry.limits.map((limit, index) => (
											<li key={`${limit.code}-${index}`}>{limit.message}</li>
										))}
									</ul>
								)}

								{entry.blockers.length > 0 && (
									<div className="mt-2">
										<h4 className="text-sm font-medium text-red-700">
											Blockers
										</h4>
										<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-red-700">
											{entry.blockers.map((blocker, index) => (
												<li key={`${blocker.code}-${index}`}>
													{blocker.message}{' '}
													<span className="text-red-600">
														({blocker.code}
														{blocker.employeeId !== undefined
															? ` · employee #${blocker.employeeId}`
															: ''}
														{blocker.slipId !== undefined
															? ` · slip #${blocker.slipId}`
															: ''}
														{blocker.field ? ` · ${blocker.field}` : ''})
													</span>
												</li>
											))}
										</ul>
									</div>
								)}

								{entry.notGeneratedArtifacts &&
									entry.notGeneratedArtifacts.length > 0 && (
										<div className="mt-2">
											<h4 className="text-sm font-medium text-gray-900">
												Not generated
											</h4>
											<ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-gray-600">
												{entry.notGeneratedArtifacts.map((note) => (
													<li key={note.artifact}>
														<span className="font-medium">{note.artifact}</span>{' '}
														— {note.reason}
													</li>
												))}
											</ul>
										</div>
									)}
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
