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

/**
 * GET /api/me/timesheet — the signed-in employee's own Timesheet.
 *
 * The self-service sibling of /api/reports/timesheet-report. It deliberately
 * does not call ensurePermission: a normal employee holds no report
 * permission, which is the whole reason the page exists. Identity comes from
 * the session user's linked Employee record (`users.employee_id`), so a
 * caller-supplied `employee_id` is ignored rather than validated and no one
 * can read another Employee's Timesheet through this route.
 *
 * Without params          → the current calendar month's data.
 * ?month=YYYY-MM          → that month's data, when the month is offered.
 *
 * `data` is null when the session resolves to no readable Employee record
 * (no link, or a link to a deleted Employee). The page renders an explanatory
 * empty state then — never an error, and never an empty grid.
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
	data: TimesheetData | null;
	submission?: TimesheetSubmission;
	preview?: TimesheetPreview;
}

const submissionRequest = z
	.object({ month: timesheetMonth, revision: evidenceRevision })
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
		const [submission, preview] = data.employee
			? await Promise.all([
					readSubmittedTimesheet(key),
					month <= currentMonth ? previewTimesheet(key) : undefined,
				])
			: [];
		return NextResponse.json({
			success: true,
			meta: { months, current_month: currentMonth },
			// No readable Employee record behind the link: the page shows its
			// explanatory empty state instead of a grid with nobody on it.
			data: data.employee ? data : null,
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
		if (!user)
			return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

		const body = submissionRequest.safeParse(
			await request.json().catch(() => null)
		);
		const currentMonth = istDate(Date.now()).slice(0, 7);
		if (!body.success || body.data.month > currentMonth) {
			return NextResponse.json(
				{ error: 'Send a current or past month and its Timesheet preview.' },
				{ status: 400 }
			);
		}
		const employeeId = await withDb((db) => linkedEmployeeId(db, user.id));
		const notLinked = () =>
			NextResponse.json(
				{
					error:
						'Link your account to an Employee before submitting a Timesheet.',
				},
				{ status: 403 }
			);
		if (!employeeId) return notLinked();

		const result = await submitTimesheet({
			...body.data,
			employeeId: Number(employeeId),
			actorId: user.id,
		});
		if (result.kind === 'employee_not_linked') return notLinked();
		if (result.kind === 'evidence_changed') {
			return NextResponse.json(
				{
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
	} catch (error) {
		console.error('Timesheet submission failed', error);
		return NextResponse.json(
			{
				error:
					'Could not record Payable Hours. Reload the Timesheet and try again.',
			},
			{ status: 503 }
		);
	}
}
