import {
	buildStatutoryExportFile,
	buildReviewedTaxReturnExportFile,
	loadStatutoryExportReport,
	parseStatutoryExportQuery,
	StatutoryExportError,
	reviewedTaxReturnEvidenceSchema,
	type StatutoryExportFileResult,
	type StatutoryExportQuery,
} from '@/server/payroll/statutory-export';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { withDb } from '@/utils/database';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/payroll/statutory-export
 *
 * Authorized (payroll:read) operator-review statutory export over saved
 * evidence only (#501, ADR-0040). Nothing is recomputed from current
 * salary settings, and no file is submitted or remitted.
 *
 * Query contract:
 * - `month` (required): payroll month, `YYYY-MM`.
 * - `company` (required): exact recorded company name. `companyKey` is
 *   accepted as an alias; supplying both with different values is a 400.
 * - `format` (optional): `ecr` | `esic-register` | `lwf-register` |
 *   `tds-review-json` | `tds-review-xlsx`. Omit for the JSON report:
 *   per-format readiness (kinds `filing-file`,
 *   `operator-review-register`, `offline-tax-review`), named blockers,
 *   exact limits, and scope exclusions.
 * - `quarter` (optional, TDS formats/report only): `Q1`–`Q4`; must be
 *   the Indian fiscal-year quarter containing `month`.
 *
 * POST (same query params, `format` must be a `tds-review-*` format)
 * builds the offline tax review from recorded slips plus strict,
 * reviewed, never-persisted evidence in the JSON body:
 * `{ deductor, responsiblePerson, challans[] }` per
 * `reviewedTaxReturnEvidenceSchema`. Deductions and annexure figures
 * are never accepted from the request. Invalid evidence returns 400
 * `invalid_evidence` (`"<path>: <message>"`); builder blockers return
 * the same 409 shape as GET. Evidence is never taken from the URL.
 *
 * With `format`, a ready export returns the file bytes with
 * `Content-Disposition: attachment` (bind filenames from the header);
 * a blocked export returns 409 with the format's named blockers.
 * Every response carries `Cache-Control: no-store`.
 */

const NO_STORE = 'no-store';

function failure(status: number, error: string, code?: string) {
	return Response.json(
		{ success: false, error, ...(code ? { code } : {}) },
		{ status, headers: { 'Cache-Control': NO_STORE } }
	);
}

function unexpected(error: unknown) {
	if (error instanceof StatutoryExportError)
		return failure(error.status, error.message, error.code);
	console.error(
		'Payroll statutory export request failed',
		error instanceof Error ? error.name : 'Unknown error'
	);
	return failure(500, 'Payroll statutory export is unavailable. Try again.');
}

function fileResultResponse(result: StatutoryExportFileResult) {
	if (result.kind === 'blocked') {
		return Response.json(
			{
				success: false,
				error:
					'Statutory export is blocked by missing or mismatched saved evidence.',
				code: 'statutory_export_blocked',
				blockers: result.blockers,
			},
			{ status: 409, headers: { 'Cache-Control': NO_STORE } }
		);
	}
	// Builder filenames embed the caller-supplied company name; strip
	// header-breaking characters (quotes, backslashes, CR/LF) so the
	// Content-Disposition value can never smuggle extra headers.
	const safeFilename =
		result.filename.replace(/["\\\r\n]/g, '') || 'statutory-export';
	return new Response(result.body, {
		headers: {
			'Content-Type': result.contentType,
			'Content-Disposition': `attachment; filename="${safeFilename}"`,
			'Cache-Control': NO_STORE,
		},
	});
}

export async function GET(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;

	let query: StatutoryExportQuery;
	try {
		query = parseStatutoryExportQuery(new URL(request.url).searchParams);
	} catch (error) {
		return unexpected(error);
	}

	try {
		if (query.format === null) {
			const report = await withDb((db) => loadStatutoryExportReport(db, query));
			return Response.json(
				{ success: true, data: report },
				{ headers: { 'Cache-Control': NO_STORE } }
			);
		}

		const result = await withDb((db) => buildStatutoryExportFile(db, query));
		return fileResultResponse(result);
	} catch (error) {
		return unexpected(error);
	}
}

/**
 * POST /api/payroll/statutory-export?month=&company=&format=tds-review-*
 *
 * Builds the offline tax-review draft from recorded slips plus the
 * operator's reviewed deductor/TAN/responsible-person/challan evidence
 * (JSON body, validated strictly, never persisted, never in the URL).
 */
export async function POST(request: Request) {
	const auth = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;

	let query: StatutoryExportQuery;
	try {
		query = parseStatutoryExportQuery(new URL(request.url).searchParams);
	} catch (error) {
		return unexpected(error);
	}
	if (
		query.format !== 'tds-review-json' &&
		query.format !== 'tds-review-xlsx'
	) {
		return failure(
			400,
			'POST reviewed evidence applies only to the tds-review formats; use GET for the report and register/ECR downloads.',
			'invalid_format'
		);
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return failure(
			400,
			'Request body must be valid JSON reviewed TDS evidence.',
			'invalid_evidence'
		);
	}
	const parsed = reviewedTaxReturnEvidenceSchema.safeParse(body);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const path = issue?.path.join('.') ?? '';
		return failure(
			400,
			path
				? `${path}: ${issue?.message ?? 'Invalid reviewed evidence.'}`
				: (issue?.message ?? 'Reviewed TDS evidence is invalid.'),
			'invalid_evidence'
		);
	}

	try {
		const result = await withDb((db) =>
			buildReviewedTaxReturnExportFile(db, query, parsed.data)
		);
		return fileResultResponse(result);
	} catch (error) {
		return unexpected(error);
	}
}
