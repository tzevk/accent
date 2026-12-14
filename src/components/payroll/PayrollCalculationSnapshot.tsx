/**
 * PayrollCalculationSnapshot — HR inspection of one Payroll Slip's recorded
 * calculation snapshot (issue #510).
 *
 * New Payroll Slips persist their calculation as JSON version 1 in
 * `payroll_slips.calculation_snapshot`: the terms, time evidence, components
 * and totals the slip was priced from. This component only lays that record
 * out — it never recalculates pay. The database may hand the JSON back as an
 * object or as a string, so both are accepted.
 *
 * A slip with no snapshot, or one recorded at an older version, is an older
 * draft: it is flagged as such (and listed again under the stale drafts that
 * an explicit regeneration replaces) instead of being presented as a current
 * calculation.
 */

export const CURRENT_CALCULATION_SNAPSHOT_VERSION = 1;

export interface PayrollCalculationSnapshotProps {
	snapshot?: unknown;
	employeeName?: string | null;
}

type SnapshotRecord = Record<string, unknown>;

function parseSnapshot(snapshot: unknown): SnapshotRecord | null {
	if (snapshot == null) return null;
	if (typeof snapshot === 'string') {
		const text = snapshot.trim();
		if (!text) return null;
		try {
			const parsed: unknown = JSON.parse(text);
			return parsed != null &&
				typeof parsed === 'object' &&
				!Array.isArray(parsed)
				? (parsed as SnapshotRecord)
				: null;
		} catch {
			return null;
		}
	}
	return typeof snapshot === 'object' && !Array.isArray(snapshot)
		? (snapshot as SnapshotRecord)
		: null;
}

function scalarText(value: unknown): string {
	if (value == null) return '—';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean')
		return String(value);
	return '—';
}

function payBasisOf(snapshot: SnapshotRecord): string | null {
	if (typeof snapshot.pay_basis === 'string' && snapshot.pay_basis)
		return snapshot.pay_basis;
	const payTerms = snapshot.pay_terms;
	if (
		payTerms != null &&
		typeof payTerms === 'object' &&
		!Array.isArray(payTerms)
	) {
		const fromTerms = (payTerms as SnapshotRecord).pay_basis;
		if (typeof fromTerms === 'string' && fromTerms) return fromTerms;
	}
	return null;
}

// The version 1 snapshot sections (issue #510), in the order HR reconciles
// them: agreement, pay terms, employment window, time evidence, then money.
const SUMMARY_SECTIONS: ReadonlyArray<{
	key: string;
	title: string;
}> = [
	{ key: 'salary_profile', title: 'Salary Profile' },
	{ key: 'pay_terms', title: 'Pay terms' },
	{ key: 'employment', title: 'Employment' },
	{ key: 'time_evidence', title: 'Time evidence' },
	{ key: 'earnings', title: 'Earnings' },
	{ key: 'deductions', title: 'Deductions' },
	{ key: 'statutory', title: 'Statutory' },
	{ key: 'income_tax', title: 'Income tax' },
	{ key: 'employer_contributions', title: 'Employer contributions' },
	{ key: 'totals', title: 'Totals' },
];

function SectionRows({ record }: { record: SnapshotRecord }) {
	const rows = Object.entries(record).filter(
		([, value]) =>
			value == null ||
			typeof value === 'string' ||
			typeof value === 'number' ||
			typeof value === 'boolean'
	);
	if (rows.length === 0) return null;
	return (
		<dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
			{rows.map(([key, value]) => (
				<div
					key={key}
					className="flex min-w-0 flex-wrap gap-2 [overflow-wrap:anywhere]"
				>
					<dt className="text-gray-600">{key}</dt>
					<dd className="font-medium text-gray-900">{scalarText(value)}</dd>
				</div>
			))}
		</dl>
	);
}

export function PayrollCalculationSnapshot({
	snapshot,
	employeeName,
}: PayrollCalculationSnapshotProps) {
	const parsed = parseSnapshot(snapshot);
	const heading = employeeName
		? `Calculation snapshot — ${employeeName}`
		: 'Calculation snapshot';

	if (!parsed) {
		return (
			<div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
				<h4 className="text-sm font-semibold text-amber-900">{heading}</h4>
				<p className="mt-1 text-sm text-amber-900">
					No calculation snapshot is recorded for this Payroll Slip. It is an
					older draft: regenerate it explicitly before finalizing.
				</p>
			</div>
		);
	}

	const version = parsed.version;
	if (version !== CURRENT_CALCULATION_SNAPSHOT_VERSION) {
		return (
			<div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
				<h4 className="text-sm font-semibold text-amber-900">{heading}</h4>
				<p className="mt-1 text-sm text-amber-900">
					This Payroll Slip was calculated with snapshot version{' '}
					{version == null ? 'unknown' : String(version)}, not the current
					version {CURRENT_CALCULATION_SNAPSHOT_VERSION}. Regenerate it
					explicitly before finalizing.
				</p>
			</div>
		);
	}

	const payBasis = payBasisOf(parsed);

	return (
		<div className="rounded-lg border border-gray-200 bg-white p-3">
			<h4 className="text-sm font-semibold text-gray-900">{heading}</h4>
			<p className="mt-1 text-sm text-gray-600">
				Recorded calculation snapshot version{' '}
				{CURRENT_CALCULATION_SNAPSHOT_VERSION}
				{payBasis ? (
					<>
						{' '}
						· Pay basis:{' '}
						<span className="font-medium text-gray-900">{payBasis}</span>
					</>
				) : null}
			</p>

			{/* The recorded sections (terms, time evidence, components, totals)
			    shown acceptably plain: HR reconciles the slip against exactly
			    what was persisted, never against a recomputation. */}
			{SUMMARY_SECTIONS.map(({ key, title }) => {
				const section = parsed[key];
				if (
					section == null ||
					typeof section !== 'object' ||
					Array.isArray(section)
				)
					return null;
				const sectionRecord = section as SnapshotRecord;
				return (
					<div key={key} className="mt-3">
						<h5 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
							{title}
						</h5>
						<SectionRows record={sectionRecord} />
					</div>
				);
			})}
			{Array.isArray(parsed.allowances) && parsed.allowances.length > 0 && (
				<p className="mt-2 text-sm text-gray-600">
					{parsed.allowances.length} allowances recorded.
				</p>
			)}
			{Array.isArray(parsed.recoveries) && parsed.recoveries.length > 0 && (
				<p className="mt-2 text-sm text-gray-600">
					{parsed.recoveries.length} recoveries recorded.
				</p>
			)}
			{Array.isArray(parsed.adjustments) && parsed.adjustments.length > 0 && (
				<div className="mt-3">
					<h5 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
						Payroll adjustments
					</h5>
					<ul className="mt-2 space-y-1 text-sm text-gray-700">
						{(parsed.adjustments as SnapshotRecord[]).map((item, index) => {
							const originalSlipId = item.original_slip_id;
							const reason = item.reason;
							const createdBy = item.created_by;
							return (
								<li key={index}>
									<span className="font-medium">
										{scalarText(item.label)} {scalarText(item.amount)}
									</span>
									{originalSlipId != null && (
										<> · Original slip #{scalarText(originalSlipId)}</>
									)}
									{reason != null && <> · {scalarText(reason)}</>}
									{createdBy != null && (
										<> · Recorded by #{scalarText(createdBy)}</>
									)}
								</li>
							);
						})}
					</ul>
				</div>
			)}

			<details className="mt-3">
				<summary className="cursor-pointer text-sm font-medium text-[#64126D]">
					Full calculation snapshot
				</summary>
				<pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-gray-50 p-3 text-xs text-gray-800">
					{JSON.stringify(parsed, null, 2)}
				</pre>
			</details>
		</div>
	);
}
