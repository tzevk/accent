import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withDb } from '@/utils/database';
import { getCurrentUser } from '@/utils/api-permissions';
import { linkedEmployeeId } from '@/app/api/me/_lib/session-employee';
import {
	fetchTimesheetMeta,
	fetchTimesheetData,
	type TimesheetData,
} from '@/app/reports/timesheet-report/data-source';
import { istDate, shiftIstDate } from '@/lib/work-periods';
import { evidenceRevision, timesheetMonth } from '@/server/timesheets/evidence';
import {
	previewTimesheet,
	readSubmittedTimesheet,
	submittedTimesheetMonths,
	submitTimesheet,
	type TimesheetPreview,
	type TimesheetSubmission,
} from '@/server/timesheets/submissions';
import {
	normalizeSubmissionMonth,
	toSubmissionSummary,
	type TimesheetSubmissionSummary,
} from '@/lib/timesheet-submission';
import { loadLatestTimesheetSubmission } from '@/server/timesheet-submission/store';

/**
 * GET/POST /api/me/timesheet — the signed-in employee's own Timesheet.
 *
 * The self-service sibling of /api/reports/timesheet-report. It deliberately
 * does not call ensurePermission: a normal employee holds no report
 * permission, which is the whole reason the page exists. Identity comes from
 * the session user's linked Employee record (`users.employee_id`), so a
 * caller-supplied `employee_id` cannot read another Employee's Timesheet
 * through this route. A POST that names a different Employee is refused.
 *
 * GET  Without params          → the current calendar month's data.
 *      ?month=YYYY-MM          → that month's data, when the month is offered.
 *      `data` is null when the session resolves to no readable Employee record
 *      (no link, or a link to a deleted Employee). The page renders an
 *      explanatory empty state then — never an error, and never an empty grid.
 *      `submission` is the current submitted version for that month, or null.
 *
 * POST { month: 'YYYY-MM' }   → submit that month for payroll. The server
 *      derives the Employee from the session, reads the effective Daily
 *      Entries itself, and records the exact Payable Hours and evidence. A
 *      failed or ambiguous work read is refused with a named `problem`; a
 *      genuine zero is submitted as zero. A later submit appends a new
 *      version and never changes a payrolled version.
 *
 * The figures come from the report's own data source (`fetchTimesheetData`),
 * so hours mean exactly what they mean on the admin report. Uses `query()`
 * (via the data source) — no long-held connection.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface TimesheetMetaResponse {
	/** YYYY-MM months the page offers, newest first, current month included */
	months: string[];
	/** The current calendar month, the page's default */
	current_month: string;
}

interface TimesheetResponse {
	success: boolean;
	meta: TimesheetMetaResponse;
	data:
		| (TimesheetData & { submission: TimesheetSubmissionSummary | null })
		| null;
	submission?: TimesheetSubmission;
	preview?: TimesheetPreview;
}

const submissionRequest = z
	.object({ month: timesheetMonth, revision: evidenceRevision.optional() })
	.strict();

export async function GET(request: Request) {
	try {
		const user = await getCurrentUser(request);
		if (!user) {
			return NextResponse.json(
				{ success: false, error: 'Unauthorized' },
				{ status: 401 }
			);
		}

		const currentMonth = istDate(Date.now()).slice(0, 7);
		// The identity is the session's own Employee — re-read here rather than
		// trusting the cached copy on the session object.
		const employeeId = await withDb((db) => linkedEmployeeId(db, user.id));
		if (!employeeId) {
			return NextResponse.json({
				success: true,
				meta: { months: [currentMonth], current_month: currentMonth },
				data: null,
			} satisfies TimesheetResponse);
		}

		// The union the admin report's filter bar computes — months with
		// attendance rows plus months with project daily entries — with the
		// current calendar month always offered, newest first.
		const [meta, submittedMonths] = await Promise.all([
			fetchTimesheetMeta(),
			submittedTimesheetMonths(Number(employeeId)),
		]);
		const previousMonth = shiftIstDate(`${currentMonth}-01`, -1).slice(0, 7);
		const months = Array.from(
			new Set([...meta.months, ...submittedMonths, currentMonth, previousMonth])
		)
			.sort()
			.reverse();

		const requested = new URL(request.url).searchParams.get('month');
		const month =
			requested && /^\d{4}-\d{2}$/.test(requested) && months.includes(requested)
				? requested
				: currentMonth;

		const data = await fetchTimesheetData(Number(employeeId), month);
		const key = { employeeId: Number(employeeId), month };
		// Both readers describe the one stored version: the tagged
		// submission/preview the Frappe calculation and the submit flow use,
		// and the lifecycle record (status/version) the payroll screens show.
		const [submission, preview, record] = data.employee
			? await Promise.all([
					readSubmittedTimesheet(key),
					month <= currentMonth ? previewTimesheet(key) : undefined,
					loadLatestTimesheetSubmission(Number(employeeId), month),
				])
			: [];
		return NextResponse.json({
			success: true,
			meta: { months, current_month: currentMonth },
			// No readable Employee record behind the link: the page shows its
			// explanatory empty state instead of a grid with nobody on it.
			data: data.employee
				? {
						...data,
						submission: record ? toSubmissionSummary(record) : null,
					}
				: null,
			submission,
			preview,
		} satisfies TimesheetResponse);
	} catch (error: unknown) {
		console.error('My timesheet error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to load Timesheet.',
			},
			{ status: 500 }
		);
	}
}

export async function POST(request: Request) {
	try {
		const user = await getCurrentUser(request);
		if (!user) {
			return NextResponse.json(
				{ success: false, error: 'Unauthorized' },
				{ status: 401 }
			);
		}

		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return NextResponse.json(
				{
					success: false,
					problem: 'month_invalid',
					error: 'Send a JSON body with the month to submit.',
				},
				{ status: 400 }
			);
		}
		const payload =
			body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
		const month = normalizeSubmissionMonth(payload.month);
		const currentMonth = istDate(Date.now()).slice(0, 7);
		if (!month || month > currentMonth) {
			return NextResponse.json(
				{
					success: false,
					problem: 'month_invalid',
					error: 'Send a current or past month in YYYY-MM form.',
				},
				{ status: 400 }
			);
		}

		// Only month, an optional preview revision, and a self-identifying
		// employee field may ride along; caller-supplied hours or any other
		// field is a malformed submission, never trusted input.
		const allowedKeys: Record<string, true> = {
			month: true,
			revision: true,
			employee_id: true,
			employeeId: true,
		};
		if (Object.keys(payload).some((key) => allowedKeys[key] !== true)) {
			return NextResponse.json(
				{
					success: false,
					problem: 'month_invalid',
					error: 'Send only the month (and your Timesheet preview revision).',
				},
				{ status: 400 }
			);
		}

		const employeeId = await withDb((db) => linkedEmployeeId(db, user.id));
		const notLinked = () =>
			NextResponse.json(
				{
					success: false,
					problem: 'employee_not_linked',
					error:
						'Link your account to an Employee before submitting a Timesheet.',
				},
				{ status: 403 }
			);
		if (!employeeId) return notLinked();

		// A body that names another Employee is refused instead of ignored, so
		// the API cannot be used to submit on someone else's behalf.
		const namedEmployee =
			payload.employee_id !== undefined
				? payload.employee_id
				: payload.employeeId;
		if (
			namedEmployee !== undefined &&
			namedEmployee !== null &&
			namedEmployee !== '' &&
			Number(namedEmployee) !== Number(employeeId)
		) {
			return NextResponse.json(
				{
					success: false,
					problem: 'employee_identity_forbidden',
					error: 'You can submit only your own Timesheet.',
				},
				{ status: 403 }
			);
		}

		const parsed = submissionRequest.safeParse({
			month,
			...(typeof payload.revision === 'string'
				? { revision: payload.revision }
				: {}),
		});
		if (!parsed.success) {
			return NextResponse.json(
				{
					success: false,
					problem: 'month_invalid',
					error: 'Send a current or past month and a valid Timesheet preview revision.',
				},
				{ status: 400 }
			);
		}

		// The revision-checked writer is the one submit path. A caller that
		// sends only a month (the lifecycle submit) previews server-side here
		// so the recorded evidence is still the evidence at write time.
		let revision = parsed.data.revision;
		if (!revision) {
			const preview = await previewTimesheet({
				employeeId: Number(employeeId),
				month,
			});
			if (preview.kind === 'unavailable') {
				return NextResponse.json(
					{
						success: false,
						problem: 'work_read_failed',
						error: 'Could not read the work records for this month.',
					},
					{ status: 409 }
				);
			}
			revision = preview.revision;
		}

		const result = await submitTimesheet({
			employeeId: Number(employeeId),
			month,
			actorId: user.id,
			revision,
		});
		if (result.kind === 'employee_not_linked') return notLinked();
		if (result.kind === 'evidence_changed') {
			return NextResponse.json(
				{
					success: false,
					problem: 'work_read_failed',
					error:
						'Your work records changed. Reload the Timesheet and review the updated hours.',
				},
				{ status: 409 }
			);
		}
		return NextResponse.json(
			{ success: true, submission: result.submission },
			{ status: result.created ? 201 : 200 }
		);
	} catch (error: unknown) {
		console.error('My timesheet submission error:', error);
		return NextResponse.json(
			{
				success: false,
				error:
					error instanceof Error ? error.message : 'Failed to submit timesheet',
			},
			{ status: 500 }
		);
	}
}
