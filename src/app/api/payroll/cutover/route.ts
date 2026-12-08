import { NextResponse } from 'next/server';
import { dbConnect, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	firstUnusedPayrollMonth,
	loadPayrollCutover,
	loadPayrollCutoverHistory,
	normalizePayrollCutoverMonth,
	payrollMonthLabel,
	reviewPayrollCutoverMonth,
	savePayrollCutover,
	type PayrollCutoverDb,
	type PayrollCutoverSettings,
} from '@/lib/payroll-cutover';

interface CutoverConnection extends PayrollCutoverDb {
	release(): void;
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET  /api/payroll/cutover — the agreed-pay cutover and its review evidence.
 * PUT  /api/payroll/cutover — select, move, or clear the first unused month.
 *
 * The cutover is the one month from which payroll requires reviewed agreed
 * terms (ADR-0039). Until it is set, every month keeps the historical
 * CTC × Logged Hours formula, so enabling the feature cannot reprice earlier
 * payroll. Selecting a month that already has a Payroll Run or Payroll Slip, a
 * financially closed month, or a month before later payroll history is refused
 * with named blockers. Every change requires a reason and is attributed.
 *
 * Query: optional `month=YYYY-MM` on GET reviews that candidate and returns its
 * blockers without writing anything.
 */

function pricingShape(cutover: PayrollCutoverSettings) {
	return {
		rule: cutover.configured ? 'agreed' : 'legacy',
		cutover_month: cutover.month,
		cutover_label: cutover.month ? payrollMonthLabel(cutover.month) : null,
	};
}

export async function GET(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let db: CutoverConnection | undefined;
	try {
		const { searchParams } = new URL(request.url);
		const candidate = normalizePayrollCutoverMonth(searchParams.get('month'));

		const connection = await dbConnect();
		db = connection;
		const cutover = await loadPayrollCutover(connection);
		const firstUnused = await firstUnusedPayrollMonth(connection);
		const history = await loadPayrollCutoverHistory(connection);
		const review = candidate
			? await reviewPayrollCutoverMonth(connection, candidate)
			: null;

		return NextResponse.json({
			success: true,
			data: {
				cutover,
				pricing: pricingShape(cutover),
				first_unused_month: firstUnused,
				first_unused_label: payrollMonthLabel(firstUnused),
				review,
				history,
			},
		});
	} catch (error: unknown) {
		if (error instanceof RangeError) {
			return NextResponse.json(
				{ success: false, error: error.message },
				{ status: 400 }
			);
		}
		console.error('GET /api/payroll/cutover error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to load the payroll cutover',
				details: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 }
		);
	} finally {
		if (db) {
			try {
				db.release();
			} catch {
				// Ignore release errors
			}
		}
	}
}

export async function PUT(request: Request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const actorId = Number(authResult.user?.id);
	if (!Number.isInteger(actorId) || actorId <= 0) {
		return NextResponse.json(
			{ success: false, error: 'Unauthorized' },
			{ status: 401 }
		);
	}

	try {
		const body = (await request.json().catch(() => ({}))) as {
			month?: unknown;
			reason?: unknown;
		};
		if (!Object.prototype.hasOwnProperty.call(body, 'month')) {
			return NextResponse.json(
				{
					success: false,
					error:
						'month is required — send YYYY-MM to enable the cutover or null to clear it',
				},
				{ status: 400 }
			);
		}

		const month = normalizePayrollCutoverMonth(body.month);
		const reason = typeof body.reason === 'string' ? body.reason : '';

		const outcome = await withTransaction(
			(db) =>
				savePayrollCutover(db, {
					month,
					reason,
					actorId,
				}),
			// The unused-month checks and the write take shared next-key locks on
			// the payroll ranges, so a first Generate for the selected month either
			// commits before the validation or waits until the cutover is stored.
			{ isolation: 'SERIALIZABLE' }
		);

		if (!outcome.ok) {
			return NextResponse.json(
				{
					success: false,
					error: outcome.error,
					code: outcome.code,
					cutover: outcome.settings,
					review: outcome.review,
				},
				{ status: outcome.status }
			);
		}

		return NextResponse.json({
			success: true,
			changed: outcome.changed,
			message: outcome.changed
				? outcome.settings.configured
					? `Payroll agreed terms start from ${payrollMonthLabel(
							outcome.settings.month
						)}. Months before it keep the historical formula.`
					: 'The payroll cutover is cleared — every month uses the historical CTC × Logged Hours formula.'
				: 'The payroll cutover already has that month; nothing changed.',
			data: {
				cutover: outcome.settings,
				pricing: pricingShape(outcome.settings),
				review: outcome.review,
			},
		});
	} catch (error: unknown) {
		if (error instanceof RangeError) {
			return NextResponse.json(
				{ success: false, error: error.message },
				{ status: 400 }
			);
		}
		console.error('PUT /api/payroll/cutover error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to save the payroll cutover',
				details: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 }
		);
	}
}
