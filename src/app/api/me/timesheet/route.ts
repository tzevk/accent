import { NextResponse } from 'next/server';
import { withDb } from '@/utils/database';
import { getCurrentUser } from '@/utils/api-permissions';
import { linkedEmployeeId } from '@/app/api/me/_lib/session-employee';
import {
	fetchTimesheetMeta,
	fetchTimesheetData,
	type TimesheetData,
} from '@/app/reports/timesheet-report/data-source';
import {
	normalizeSubmissionMonth,
	toSubmissionSummary,
	type TimesheetSubmissionSummary,
} from '@/lib/timesheet-submission';
import {
	loadLatestTimesheetSubmission,
	submitTimesheet,
} from '@/server/timesheet-submission/store';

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
}

function currentCalendarMonth(now: Date): string {
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export async function GET(request: Request) {
	try {
		const user = await getCurrentUser(request);
		if (!user) {
			return NextResponse.json(
				{ success: false, error: 'Unauthorized' },
				{ status: 401 }
			);
		}

		const currentMonth = currentCalendarMonth(new Date());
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
		const meta = await fetchTimesheetMeta();
		const months = Array.from(new Set([...meta.months, currentMonth]))
			.sort()
			.reverse();

		const requested = new URL(request.url).searchParams.get('month');
		const month =
			requested && /^\d{4}-\d{2}$/.test(requested) && months.includes(requested)
				? requested
				: currentMonth;

		const data = await fetchTimesheetData(Number(employeeId), month);
		// The current submitted version, if any. The grid's hours stay the
		// live report read; the submission's own hours never move with it.
		const submission = await loadLatestTimesheetSubmission(
			Number(employeeId),
			month
		);
		return NextResponse.json({
			success: true,
			meta: { months, current_month: currentMonth },
			// No readable Employee record behind the link: the page shows its
			// explanatory empty state instead of a grid with nobody on it.
			data: data.employee
				? {
						...data,
						submission: submission ? toSubmissionSummary(submission) : null,
					}
				: null,
		} satisfies TimesheetResponse);
	} catch (error: unknown) {
		console.error('My timesheet error:', error);
		return NextResponse.json(
			{
				success: false,
				error:
					error instanceof Error ? error.message : 'Failed to load timesheet',
			},
			{ status: 500 }
		);
	}
}

/**
 * Submit one month for payroll.
 *
 * The Employee comes from the session link, never from the request. A body
 * that names another Employee is refused instead of ignored, so the API cannot
 * be used to submit on someone else's behalf. A payroll-only reader has no
 * linked Employee and is refused for the same reason.
 */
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
		if (!month) {
			return NextResponse.json(
				{
					success: false,
					problem: 'month_invalid',
					error: 'Month must be a real calendar month in YYYY-MM form.',
				},
				{ status: 400 }
			);
		}

		const employeeId = await withDb((db) => linkedEmployeeId(db, user.id));
		if (!employeeId) {
			return NextResponse.json(
				{
					success: false,
					problem: 'employee_not_linked',
					error:
						'Your User Account is not linked to an active Employee, so there is no Timesheet to submit.',
				},
				{ status: 403 }
			);
		}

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

		const result = await submitTimesheet({
			employeeId: Number(employeeId),
			userId: user.id,
			month,
		});
		if (!result.ok) {
			return NextResponse.json(
				{ success: false, problem: result.problem, error: result.detail },
				{
					status: result.problem === 'employee_not_linked' ? 403 : 409,
				}
			);
		}
		return NextResponse.json(
			{
				success: true,
				submission: toSubmissionSummary(result.submission),
			},
			{ status: 201 }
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
