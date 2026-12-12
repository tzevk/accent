import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withDb, withTransaction } from '@/utils/database';
import { generatePayrollSlip } from '@/utils/payroll-calculator';
import {
	editDraftSlip,
	loadDraftReview,
	readDraftSlipDetail,
	recalculateDraftSlip,
} from '@/lib/payroll-draft-review';
import { submitPayrollRun } from '@/app/api/payroll/_lib/payroll-submit';
import { reopenPayrollRun } from '@/app/api/payroll/_lib/payroll-reopen';
import { recordPayrollCorrection } from '@/server/payroll-corrections/store';
import { releaseReopenedAdditionalSalaries } from '@/server/payroll-corrections/apply';
import { parsePricedFrom } from '@/lib/payroll-slip-provenance';
import { slipComponentTotals } from '@/lib/payroll-slip-lines';

/**
 * Real MariaDB proof for #496: an Additional Salary line is reserved and
 * priced by a later draft exactly once, applied by that slip's submission in
 * its own savepoint, left pending when net pay would be negative or the
 * Employee left, visible in the recorded figures, and released by reopen.
 *
 * Run only against the owned disposable database:
 *
 *   DEV_DB_NAME=accent_486_t496 DB_HOST=127.0.0.1 DB_PORT=33369 \
 *   DEV_DB_USER=root DEV_DB_PASSWORD= \
 *   PAYROLL_ADDITIONAL_SALARY_DB_TEST=1 \
 *   npm test -- src/server/payroll-corrections/apply.integration.test.ts --run
 */
const enabled =
	process.env.PAYROLL_ADDITIONAL_SALARY_DB_TEST === '1' &&
	process.env.DEV_DB_NAME === 'accent_486_t496' &&
	process.env.DB_HOST === '127.0.0.1' &&
	process.env.DB_PORT === '33369';

const describeDb = enabled ? describe : describe.skip;
const suffix = randomUUID().slice(0, 8);

const MONTHS = {
	once: { source: '2041-01-01', destination: '2041-02-01', year: 2041 },
	multiple: { source: '2042-01-01', destination: '2042-02-01', year: 2042 },
	negative: { source: '2043-01-01', destination: '2043-02-01', year: 2043 },
	left: { source: '2044-01-01', destination: '2044-02-01', year: 2044 },
	reopen: { source: '2045-01-01', destination: '2045-02-01', year: 2045 },
	plain: { source: '2046-01-01', destination: '2046-02-01', year: 2046 },
	draftDelete: { source: '2048-01-01', destination: '2048-02-01', year: 2048 },
};

let userId = 0;
const employees: Record<string, number> = {};
const sourceSlips: Record<string, number> = {};

async function run(sql: string, params: unknown[] = []) {
	return withDb(async (db) => {
		const [rows] = (await db.execute(sql, params)) as [
			Array<Record<string, unknown>>,
			unknown,
		];
		return rows;
	});
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
	const rows = await run(sql, params);
	return Number(rows[0]?.total ?? 0);
}

async function insertEmployee(code: string, year: number) {
	await run(
		`INSERT INTO employees
       (employee_id, first_name, last_name, email, status, isDelete,
        employee_type, joining_date, hire_date, exit_date)
     VALUES (?, 'Apply', 'Fixture', ?, 'active', 0, 'Payroll',
             ?, ?, ?)`,
		[
			code,
			`${code}@example.com`,
			`${year}-01-01`,
			`${year}-01-01`,
			`${year}-12-31`,
		]
	);
	const [row] = await run(
		'SELECT id FROM employees WHERE employee_id = ? LIMIT 1',
		[code]
	);
	return Number(row.id);
}

async function insertMonthlyProfile(
	employeeId: number,
	year: number,
	gross = '1000.00'
) {
	await run(
		`INSERT INTO employee_salary_profile
       (employee_id, effective_from, effective_to, da_year, is_active,
        pay_basis, agreed_monthly_gross, gross, employer_cost, salary_type)
     VALUES (?, ?, ?, 2026, 1, 'monthly', ?, ?, ?, 'monthly')`,
		[employeeId, `${year}-01-01`, `${year}-12-31`, gross, gross, gross]
	);
}

async function insertPublishedSlip(employeeId: number, month: string) {
	await run(
		`INSERT INTO payroll_slips
       (month, employee_id, gross, basic, hra, conveyance, call_allowance,
        total_earnings, total_deductions, net_pay, employer_cost,
        payment_status, pay_basis, submitted_at, submitted_by)
     VALUES (?, ?, '1000.00', '600.00', '200.00', '100.00', '100.00',
             '1000.00', '0.00', '1000.00', '1000.00',
             'paid', 'monthly', '2040-12-01 09:00:00', ?)`,
		[month, employeeId, userId]
	);
	const [row] = await run(
		'SELECT id FROM payroll_slips WHERE month = ? AND employee_id = ? LIMIT 1',
		[month, employeeId]
	);
	return Number(row.id);
}

async function insertDraftRun(month: string, year: number) {
	await run(
		`INSERT INTO payroll_runs (month, year, run_number, status)
     VALUES (?, ?, 1, 'draft')`,
		[Number(month.slice(5, 7)), year]
	);
}

async function recordCorrection(
	slipId: number,
	amount: string,
	key: string,
	component = 'basic'
) {
	return withTransaction((db) =>
		recordPayrollCorrection({
			db,
			slipId,
			component,
			amount,
			reason: `Verified correction ${key}`,
			evidence: `Approval ${key}`,
			idempotencyKey: `t496-${suffix}-${key}`,
			performedBy: userId,
		})
	);
}

async function generate(employeeId: number, month: string) {
	return withTransaction((db) =>
		generatePayrollSlip(employeeId, month, { db, actorId: userId })
	);
}

async function recalc(slipId: number) {
	return withTransaction((db) =>
		recalculateDraftSlip(db, {
			slipId,
			reason: 'Refresh the draft from current sources',
			performedBy: userId,
		})
	);
}

async function submit(month: string) {
	return withTransaction((db) =>
		submitPayrollRun({ db, month, actorId: userId })
	);
}

const slipByEmployeeMonth = async (employeeId: number, month: string) => {
	const [row] = await run(
		'SELECT * FROM payroll_slips WHERE employee_id = ? AND month = ? LIMIT 1',
		[employeeId, month]
	);
	return row ?? null;
};

const linesForEmployee = (employeeId: number) =>
	run(
		`SELECT * FROM payroll_additional_salaries
      WHERE employee_id = ? ORDER BY id`,
		[employeeId]
	);

describeDb('Additional Salary application (#496)', () => {
	beforeAll(async () => {
		await run(
			`INSERT INTO users
       (username, password_hash, email, full_name, status,
        is_active, isDelete, is_super_admin)
       VALUES (?, 'x', ?, 'Apply Fixture', 'active', 1, 0, 1)`,
			[`t496-${suffix}`, `t496-${suffix}@example.com`]
		);
		const [user] = await run(
			'SELECT id FROM users WHERE username = ? LIMIT 1',
			[`t496-${suffix}`]
		);
		userId = Number(user.id);

		for (const [key, entry] of Object.entries(MONTHS)) {
			employees[key] = await insertEmployee(
				`T496${key[0].toUpperCase()}${suffix}`,
				entry.year
			);
			await insertMonthlyProfile(employees[key], entry.year);
			sourceSlips[key] = await insertPublishedSlip(
				employees[key],
				entry.source
			);
		}
	});

	afterAll(async () => {
		const employeeIds = Object.values(employees).filter(Boolean);
		const sourceSlipIds = Object.values(sourceSlips).filter(Boolean);
		if (employeeIds.length > 0) {
			const list = employeeIds.map(() => '?').join(',');
			await run(
				`DELETE FROM payroll_slip_adjustments
          WHERE additional_salary_id IN (
            SELECT id FROM payroll_additional_salaries WHERE employee_id IN (${list})
          )`,
				employeeIds
			);
			await run(
				`DELETE FROM payroll_additional_salaries WHERE employee_id IN (${list})`,
				employeeIds
			);
			await run(
				`DELETE FROM payroll_corrections WHERE employee_id IN (${list})`,
				employeeIds
			);
			await run(
				`DELETE FROM payroll_employee_allocation_shares
          WHERE allocation_id IN (
            SELECT id FROM payroll_employee_allocations WHERE employee_id IN (${list})
          )`,
				employeeIds
			);
			await run(
				`DELETE FROM payroll_employee_allocations WHERE employee_id IN (${list})`,
				employeeIds
			);
			await run(
				`DELETE FROM payroll_audit_logs WHERE employee_id IN (${list})`,
				employeeIds
			);
			await run(
				`DELETE FROM payroll_slips WHERE employee_id IN (${list})`,
				employeeIds
			);
			await run(
				`DELETE FROM employee_salary_profile WHERE employee_id IN (${list})`,
				employeeIds
			);
		}
		if (sourceSlipIds.length > 0) {
			// Source slips are included above through their Employee; delete any
			// leftovers defensively so a failed test cannot poison a rerun.
			const list = sourceSlipIds.map(() => '?').join(',');
			await run(
				`DELETE FROM payroll_slips WHERE id IN (${list})`,
				sourceSlipIds
			);
		}
		const runYears = Object.values(MONTHS).map((entry) => entry.year);
		await run(
			`DELETE FROM payroll_runs WHERE year IN (${runYears.map(() => '?').join(',')})`,
			runYears
		);
		await run('DELETE FROM users WHERE id = ?', [userId]);
		if (employeeIds.length > 0) {
			const list = employeeIds.map(() => '?').join(',');
			await run(`DELETE FROM employees WHERE id IN (${list})`, employeeIds);
		}
	});

	it('prices, reprices, and applies one line exactly once with destination allocation', async () => {
		const { source, destination, year } = MONTHS.once;
		const employeeId = employees.once;
		const sourceSlipId = sourceSlips.once;
		const before = await run('SELECT * FROM payroll_slips WHERE id = ?', [
			sourceSlipId,
		]);

		const recorded = await recordCorrection(sourceSlipId, '500.00', 'once');
		expect(recorded.ok).toBe(true);
		if (!recorded.ok) return;
		expect(recorded.additional_salary.destination_month).toBe(destination);

		await insertDraftRun(destination, year);
		const generated = await generate(employeeId, destination);
		const slip = await slipByEmployeeMonth(employeeId, destination);
		expect(slip).not.toBeNull();

		const base = slipComponentTotals(slip!);
		expect(generated.total_earnings).toBe(base.total_earnings + 500);
		expect(Number(slip!.total_earnings)).toBe(base.total_earnings + 500);
		expect(Number(slip!.net_pay)).toBe(base.net_pay + 500);
		const priced = parsePricedFrom(slip!.priced_from);
		expect(priced?.additional_salaries).toHaveLength(1);
		expect(priced?.additional_salaries?.[0]).toMatchObject({
			additional_salary_id: recorded.additional_salary.id,
			source_month: source,
			component: 'basic',
			component_kind: 'earning',
			amount: '500.00',
		});

		const [reserved] = await linesForEmployee(employeeId);
		expect(reserved.status).toBe('reserved');
		expect(Number(reserved.reserved_slip_id)).toBe(Number(slip!.id));
		const detail = await withDb((db) =>
			readDraftSlipDetail(db, Number(slip!.id))
		);
		expect(detail?.additional_salaries).toHaveLength(1);
		expect(detail?.slip.additional_salaries[0]).toMatchObject({
			source_month: source,
			component: 'basic',
			amount: '500.00',
		});

		// Reprice twice: totals stay exactly one line's worth, never double.
		const first = await recalc(Number(slip!.id));
		const second = await recalc(Number(slip!.id));
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		const repriced = await slipByEmployeeMonth(employeeId, destination);
		expect(Number(repriced!.total_earnings)).toBe(base.total_earnings + 500);
		expect(Number(repriced!.net_pay)).toBe(base.net_pay + 500);
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_additional_salaries WHERE employee_id = ? AND status = ?',
				[employeeId, 'reserved']
			)
		).toBe(1);

		const outcome = await submit(destination);
		expect(outcome.status).toBe(200);
		const submitted = await slipByEmployeeMonth(employeeId, destination);
		expect(submitted!.submitted_at).not.toBeNull();
		expect(Number(submitted!.net_pay)).toBe(base.net_pay + 500);

		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[submitted!.id]
			)
		).toBe(1);
		const [applied] = await linesForEmployee(employeeId);
		expect(applied.status).toBe('applied');
		expect(Number(applied.applied_slip_id)).toBe(Number(submitted!.id));
		const corrections = await run(
			'SELECT status, applied_at FROM payroll_corrections WHERE id = ?',
			[recorded.correction.id]
		);
		expect(corrections[0].status).toBe('applied');
		expect(corrections[0].applied_at).not.toBeNull();

		const allocation = await run(
			`SELECT recorded_employer_cost FROM payroll_employee_allocations
        WHERE payroll_slip_id = ? ORDER BY version DESC LIMIT 1`,
			[submitted!.id]
		);
		expect(Number(allocation[0].recorded_employer_cost)).toBe(
			Number(submitted!.employer_cost)
		);

		// The original month is untouched, and a retried submission cannot add a
		// second application.
		const after = await run('SELECT * FROM payroll_slips WHERE id = ?', [
			sourceSlipId,
		]);
		expect(after).toEqual(before);
		const retry = await submit(destination);
		expect(retry.status).toBe(409);
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[submitted!.id]
			)
		).toBe(1);
	});

	it('refuses a new line added after generation until recalculation applies both', async () => {
		const { destination, year } = MONTHS.multiple;
		const employeeId = employees.multiple;
		const sourceSlipId = sourceSlips.multiple;

		const first = await recordCorrection(sourceSlipId, '100.00', 'multi-1');
		expect(first.ok).toBe(true);
		await insertDraftRun(destination, year);
		await generate(employeeId, destination);
		const draft = await slipByEmployeeMonth(employeeId, destination);
		expect(draft).not.toBeNull();

		const second = await recordCorrection(sourceSlipId, '200.00', 'multi-2');
		expect(second.ok).toBe(true);
		if (!second.ok) return;

		const review = await withDb((db) =>
			loadDraftReview(db, destination, [draft!])
		);
		expect(review.slips[0]?.stale).toBe(true);
		expect(review.slips[0]?.reasons.map((reason) => reason.code)).toContain(
			'additional_salary_added'
		);

		const refused = await submit(destination);
		expect(refused.status).toBe(200);
		expect(refused.body.data?.unsubmitted?.[0]?.reason).toBe('stale_draft');
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[draft!.id]
			)
		).toBe(0);

		const recalculated = await recalc(Number(draft!.id));
		expect(recalculated.ok).toBe(true);
		const priced = await slipByEmployeeMonth(employeeId, destination);
		expect(
			parsePricedFrom(priced!.priced_from)?.additional_salaries
		).toHaveLength(2);
		const base = slipComponentTotals(priced!);
		expect(Number(priced!.total_earnings)).toBe(base.total_earnings + 300);

		const submitted = await submit(destination);
		expect(submitted.status).toBe(200);
		const applied = await run(
			`SELECT id, applied_slip_id FROM payroll_additional_salaries
        WHERE employee_id = ? AND status = 'applied' ORDER BY id`,
			[employeeId]
		);
		expect(applied).toHaveLength(2);
		expect(Number(applied[0].applied_slip_id)).toBe(Number(priced!.id));
		expect(Number(applied[1].applied_slip_id)).toBe(Number(priced!.id));
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[priced!.id]
			)
		).toBe(2);
	});

	it('keeps a negative-net recovery pending, editable, and unsubmitted', async () => {
		const { destination, year } = MONTHS.negative;
		const employeeId = employees.negative;
		const recorded = await recordCorrection(
			sourceSlips.negative,
			'-5000.00',
			'negative'
		);
		expect(recorded.ok).toBe(true);
		await insertDraftRun(destination, year);
		await generate(employeeId, destination);
		const draft = await slipByEmployeeMonth(employeeId, destination);
		expect(Number(draft!.net_pay)).toBeLessThan(0);

		const refused = await submit(destination);
		expect(refused.status).toBe(200);
		expect(refused.body.data?.unsubmitted?.[0]?.reason).toBe(
			'negative_net_pay'
		);
		let [line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
		expect(line.reserved_slip_id).toBeNull();
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[draft!.id]
			)
		).toBe(0);

		// A released line is still in the draft's snapshot, so a line edit is
		// allowed and keeps the recovery priced once.
		const edited = await withTransaction((db) =>
			editDraftSlip(db, {
				slipId: Number(draft!.id),
				component: 'bonus',
				amount: '100.00',
				reason: 'Correct the reviewer-approved bonus',
				performedBy: userId,
			})
		);
		expect(edited.ok).toBe(true);
		const afterEdit = await slipByEmployeeMonth(employeeId, destination);
		expect(Number(afterEdit!.net_pay)).toBeLessThan(0);
		expect(Number(afterEdit!.net_pay) - Number(draft!.net_pay)).toBe(100);

		const recalculated = await recalc(Number(draft!.id));
		expect(recalculated.ok).toBe(true);
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('reserved');
		expect(Number(line.reserved_slip_id)).toBe(Number(draft!.id));

		const refusedAgain = await submit(destination);
		expect(refusedAgain.status).toBe(200);
		expect(refusedAgain.body.data?.unsubmitted?.[0]?.reason).toBe(
			'negative_net_pay'
		);
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
	});

	it('drops a departed Employee line on recalculation and refuses it at submission', async () => {
		const { destination, year } = MONTHS.left;
		const employeeId = employees.left;
		const recorded = await recordCorrection(sourceSlips.left, '250.00', 'left');
		expect(recorded.ok).toBe(true);
		await insertDraftRun(destination, year);
		await generate(employeeId, destination);
		const draft = await slipByEmployeeMonth(employeeId, destination);
		const base = slipComponentTotals(draft!);
		expect(Number(draft!.total_earnings)).toBe(base.total_earnings + 250);

		await run(
			`UPDATE employees
			    SET status = 'inactive', exit_date = ?
			  WHERE id = ?`,
			[`${destination.slice(0, 7)}-20`, employeeId]
		);

		const refused = await submit(destination);
		expect(refused.status).toBe(200);
		expect(refused.body.data?.unsubmitted?.[0]?.reason).toBe('stale_draft');
		expect(
			refused.body.data?.unsubmitted?.[0]?.stale_reasons?.map(
				(reason: { code: string }) => reason.code
			)
		).toContain('additional_salary_employee_ineligible');
		let [line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[draft!.id]
			)
		).toBe(0);

		// Recalculation is the path that removes a line which can no longer be
		// paid. It leaves the line pending for finance.
		const recalculated = await recalc(Number(draft!.id));
		expect(recalculated.ok).toBe(true);
		const repriced = await slipByEmployeeMonth(employeeId, destination);
		const repricedBase = slipComponentTotals(repriced!);
		expect(Number(repriced!.total_earnings)).toBe(repricedBase.total_earnings);
		expect(parsePricedFrom(repriced!.priced_from)?.additional_salaries).toEqual(
			[]
		);
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
		expect(line.settlement_state).toBe('finance_settlement');

		// Paying the Employee's final month does not attach the correction line.
		const submitted = await submit(destination);
		expect(submitted.status).toBe(200);
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[repriced!.id]
			)
		).toBe(0);
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
	});

	it('releases a draft deletion’s reservation so regeneration prices it once', async () => {
		const { destination, year } = MONTHS.draftDelete;
		const employeeId = employees.draftDelete;
		const recorded = await recordCorrection(
			sourceSlips.draftDelete,
			'300.00',
			'draft-delete'
		);
		expect(recorded.ok).toBe(true);
		await insertDraftRun(destination, year);
		await generate(employeeId, destination);
		const first = await slipByEmployeeMonth(employeeId, destination);
		expect(first).not.toBeNull();
		let [line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('reserved');
		expect(Number(line.reserved_slip_id)).toBe(Number(first!.id));

		// The route's draft DELETE releases reservations and removes the slip in
		// one caller transaction.
		await withTransaction(async (db) => {
			await releaseReopenedAdditionalSalaries(db, [Number(first!.id)]);
			await db.execute('DELETE FROM payroll_slips WHERE id = ?', [first!.id]);
		});
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
		expect(line.reserved_slip_id).toBeNull();

		// A regenerated draft picks the same line up exactly once.
		await generate(employeeId, destination);
		const second = await slipByEmployeeMonth(employeeId, destination);
		expect(second).not.toBeNull();
		const base = slipComponentTotals(second!);
		expect(Number(second!.total_earnings)).toBe(base.total_earnings + 300);
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('reserved');
		expect(Number(line.reserved_slip_id)).toBe(Number(second!.id));
	});

	it('submits a leaver final slip that has no Additional Salary line', async () => {
		const { destination, year } = MONTHS.plain;
		const employeeId = employees.plain;

		// The leaver overlaps the month but is inactive; with no correction
		// recorded, the normal final slip must still price and submit.
		await run(
			`UPDATE employees
			    SET status = 'inactive', exit_date = ?
			  WHERE id = ?`,
			[`${destination.slice(0, 7)}-20`, employeeId]
		);
		await insertDraftRun(destination, year);
		await generate(employeeId, destination);
		const draft = await slipByEmployeeMonth(employeeId, destination);
		expect(draft).not.toBeNull();

		const outcome = await submit(destination);
		expect(outcome.status).toBe(200);
		const submitted = await slipByEmployeeMonth(employeeId, destination);
		expect(submitted!.submitted_at).not.toBeNull();
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[submitted!.id]
			)
		).toBe(0);
		const [line] = await linesForEmployee(employeeId);
		expect(line).toBeUndefined();
	});

	it('releases an applied line through reopen so the redone month applies it again', async () => {
		const { destination, year } = MONTHS.reopen;
		const employeeId = employees.reopen;
		const sourceSlipId = sourceSlips.reopen;
		const before = await run('SELECT * FROM payroll_slips WHERE id = ?', [
			sourceSlipId,
		]);
		const recorded = await recordCorrection(sourceSlipId, '300.00', 'reopen');
		expect(recorded.ok).toBe(true);
		if (!recorded.ok) return;

		await insertDraftRun(destination, year);
		await generate(employeeId, destination);
		const first = await submit(destination);
		expect(first.status).toBe(200);
		const draft = await slipByEmployeeMonth(employeeId, destination);
		expect(draft!.submitted_at).not.toBeNull();
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[draft!.id]
			)
		).toBe(1);
		let [line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('applied');

		const reopened = await withTransaction((db) =>
			reopenPayrollRun({
				db,
				month: destination,
				actorId: userId,
				reason: 'Redo the month after correcting the source',
			})
		);
		expect(reopened.status).toBe(200);
		expect(await slipByEmployeeMonth(employeeId, destination)).toBeNull();
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('pending');
		expect(line.reserved_slip_id).toBeNull();
		expect(line.applied_slip_id).toBeNull();
		const correction = await run(
			'SELECT status, applied_at FROM payroll_corrections WHERE id = ?',
			[recorded.correction.id]
		);
		expect(correction[0].status).toBe('pending');
		expect(correction[0].applied_at).toBeNull();
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE additional_salary_id = ?',
				[recorded.additional_salary.id]
			)
		).toBe(0);
		expect(
			await run('SELECT * FROM payroll_slips WHERE id = ?', [sourceSlipId])
		).toEqual(before);

		// The redone month prices and applies the same pending line once.
		await generate(employeeId, destination);
		const redone = await submit(destination);
		expect(redone.status).toBe(200);
		const second = await slipByEmployeeMonth(employeeId, destination);
		expect(second!.submitted_at).not.toBeNull();
		expect(
			await count(
				'SELECT COUNT(*) AS total FROM payroll_slip_adjustments WHERE payroll_slip_id = ?',
				[second!.id]
			)
		).toBe(1);
		[line] = await linesForEmployee(employeeId);
		expect(line.status).toBe('applied');
		expect(Number(line.applied_slip_id)).toBe(Number(second!.id));
	});
});
