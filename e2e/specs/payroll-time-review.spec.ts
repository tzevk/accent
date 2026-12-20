import type { Page } from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	seedPayrollTimeReviewFixture,
	type PayrollTimeReviewFixture,
} from '../fixtures/payroll-time-review.ts';

let fixture: PayrollTimeReviewFixture | null = null;

test.setTimeout(180_000);

test.afterEach(async () => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await owned.dispose();
});

function reviewPanel(page: Page) {
	return page.getByRole('region', { name: 'Payroll time review' });
}

// Actor: HR reviewer with reports:read, payroll:read and payroll:update.
// Starting state: a fallback-mode month — 21 attendance fallback days and
// one working day with no record at all.
// Action: confirm all fallback time, then confirm the missing day as zero,
// then change one day's overtime input.
// Proof: the month is blocked until both confirmations exist, priced
// minutes exclude the confirmed zero, and the changed input makes its
// confirmation stale and blocks the month again.
test('HR confirms fallback and zero, and changed inputs stale the review', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedPayrollTimeReviewFixture(db, namespace);
	const seeded = fixture;
	await signInThroughUi(page, seeded.reviewer);
	await page.goto(
		`/reports/timesheet-report?employee_id=${seeded.employee.id}&month=${seeded.month}`
	);

	const panel = reviewPanel(page);
	await expect(panel).toBeVisible();
	await expect(panel).toContainText(
		`${seeded.initialBlockerCount} blocker(s) — not priced yet`
	);
	// Row-scoped: the blocker message also contains "unavailable", so a
	// panel-wide text search resolves twice. The Time cell is exact.
	const missingRow = panel
		.getByRole('row')
		.filter({ hasText: seeded.missingDate });
	await expect(
		missingRow.getByText('Unavailable', { exact: true })
	).toBeVisible();
	await expect(panel.getByText('8:00 unconfirmed').first()).toBeVisible();

	await panel
		.getByRole('button', {
			name: `Confirm all fallback time (${seeded.fallbackDayCount} days)`,
		})
		.click();
	await expect(panel).toContainText('1 blocker(s) — not priced yet');

	await panel
		.getByRole('button', {
			name: `Confirm zero for ${seeded.missingDate}`,
		})
		.click();
	await expect(panel).toContainText(
		`Ready to price · ${seeded.expectedPayableClock}`
	);
	await expect(panel).toContainText(`Regular ${seeded.expectedPayableClock}`);
	await expect(panel).toContainText(seeded.reviewer.username);

	// The stored confirmations name the reviewer and the accepted minutes.
	const [rows] = await db.execute(
		`SELECT DATE_FORMAT(work_date, '%Y-%m-%d') AS work_date, outcome, minutes, confirmed_by
		 FROM payroll_time_reviews
		 WHERE employee_id = ?
		 ORDER BY work_date`,
		[seeded.employee.id]
	);
	const confirmations = rows as Array<{
		work_date: string;
		outcome: string;
		minutes: number;
		confirmed_by: number;
	}>;
	expect(confirmations).toHaveLength(seeded.initialBlockerCount);
	expect(confirmations[0].confirmed_by).toBe(seeded.reviewer.userId);
	const zero = confirmations.find((r) => r.work_date === seeded.missingDate);
	expect(zero).toMatchObject({ outcome: 'zero', minutes: 0 });

	// Changing an underlying input stales that day's confirmation.
	await db.execute(
		`UPDATE employee_attendance
		 SET overtime_hours = 1
		 WHERE employee_id = ? AND attendance_date = ?`,
		[seeded.employee.id, seeded.mutatedDate]
	);
	await page.reload();
	await expect(panel).toContainText('1 blocker(s) — not priced yet');
	const mutatedRow = panel
		.getByRole('row')
		.filter({ hasText: seeded.mutatedDate });
	await expect(
		mutatedRow.getByText('Inputs changed — previous confirmation is stale')
	).toBeVisible();
	await expect(mutatedRow.getByText('9:00 unconfirmed')).toBeVisible();
});

// Actor: payroll reader (no update) and a reports-only observer.
// Proof: the reader sees blockers but gets no confirm controls and a 403
// on POST; the observer gets a 403 on the review API itself — employees
// have no submission path into payroll time.
test('time review permissions: read-only reviewer and denied observer', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedPayrollTimeReviewFixture(db, namespace);
	const seeded = fixture;
	await signInThroughUi(page, seeded.reader);
	await page.goto(
		`/reports/timesheet-report?employee_id=${seeded.employee.id}&month=${seeded.month}`
	);

	const panel = reviewPanel(page);
	await expect(panel).toBeVisible();
	await expect(panel).toContainText(
		`${seeded.initialBlockerCount} blocker(s) — not priced yet`
	);
	await expect(
		panel.getByRole('button', { name: /Confirm all fallback time/ })
	).toHaveCount(0);
	await expect(
		panel.getByRole('button', {
			name: `Confirm zero for ${seeded.missingDate}`,
		})
	).toHaveCount(0);

	const client = page.context().request;
	const deniedPost = await client.post('/api/payroll/time-review', {
		data: {
			employee_id: seeded.employee.id,
			month: seeded.month,
			outcome: 'fallback',
		},
	});
	expect(deniedPost.status()).toBe(403);

	await page.context().clearCookies();
	await signInThroughUi(page, seeded.observer);
	const deniedGet = await page.context().request.get(
		`/api/payroll/time-review?employee_id=${seeded.employee.id}&month=${seeded.month}`
	);
	expect(deniedGet.status()).toBe(403);
});
