import type { BrowserContext } from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	readEmployeeTimeState,
	readWorkPeriods,
	seedEmployeeWorkPeriodFixture,
} from '../fixtures/employee-time.ts';

// The owned Next dev server compiles the Project editor and dashboard on first
// visit. Every assertion still waits for its observable result; this only
// bounds compilation time.
test.setTimeout(300_000);

const SAVED_DATE = '2024-06-03';
const INITIAL_START = `${SAVED_DATE}T09:00`;
const INITIAL_END = `${SAVED_DATE}T10:30`;
const INITIAL_QUANTITY = 1.5;
const CORRECTED_START = `${SAVED_DATE}T08:45`;
const CORRECTED_END = `${SAVED_DATE}T10:15`;

function istMs(local: string): number {
	return Date.parse(`${local}:00+05:30`);
}

/**
 * Actor: an ordinary Project Lead (the fixture's manager, with no global
 * project grant) and the linked Employee who owns the work by their real
 * `users.employee_id` link.
 *
 * Starting state: the Project Lead is on the Project team; the primary Project
 * Activity assignment has `employee_id = NULL` (set here through SQL) and no
 * Work Periods, so the same Employee can only be resolved through the login
 * link. The secondary assignment is unrelated legacy data.
 *
 * Action: the manager signs in through `/signin`, opens the real Edit Project
 * page, selects Project Activity, and uses its Work periods form to add an
 * older IST period for the blank-linked Employee, then corrects its Start,
 * End, and Remarks. The Employee signs in through `/signin` in a separate
 * context, dismisses the daily activity reminder, sets the dashboard From/To
 * range to the saved date, and reads the corrected row.
 *
 * Proof: the manager's rows show the saved and corrected period, and the
 * independent SQL readback shows one canonical row with the same ID and the
 * linked Employee ID after the correction, with the assignment's blank
 * Employee link filled. The Employee's dashboard row shows the corrected
 * clock times and remarks for that date. Real form sign-in requests: 2
 * (`POST /api/login` once per context).
 */
test('a Project Lead backfills older work for a blank-linked Employee and the Employee sees the correction', async ({
	page,
	browser,
	db,
	namespace,
}) => {
	const fixture = await seedEmployeeWorkPeriodFixture(db, namespace);
	let employeeContext: BrowserContext | null = null;
	const initialRemarks = `${namespace} manager backfilled Work Period`;
	const correctedRemarks = `${namespace} manager corrected Work Period`;

	try {
		page.setDefaultNavigationTimeout(60_000);

		// Starting state: remove the assignment Employee link the fixture
		// normally stores, and prove the canonical table is otherwise empty for
		// this assignment. The manager must still resolve the Employee through
		// `users.employee_id`.
		await db.execute(
			`UPDATE user_activity_assignments
			    SET employee_id = NULL
			  WHERE id = ?`,
			[fixture.primary.assignmentId]
		);
		const blankState = await readEmployeeTimeState(db, {
			userId: fixture.login.userId,
			projectId: fixture.primary.project.id,
			assignmentId: fixture.primary.assignmentId,
		});
		expect(blankState.linkedEmployeeId).toBe(fixture.employee.id);
		expect(blankState.assignment?.employeeId).toBeNull();
		expect(
			await readWorkPeriods(db, {
				employeeId: fixture.employee.id,
				assignmentId: fixture.primary.assignmentId,
			})
		).toEqual([]);

		// Actor: the Project Lead signs in through the real form.
		await signInThroughUi(page, {
			username: fixture.manager.username,
			password: fixture.manager.password,
		});
		await page.goto(`/projects/${fixture.primary.project.id}/edit`);
		await expect(
			page.getByRole('heading', { name: 'Edit Project', exact: true })
		).toBeVisible();

		const sectionNavigation = page.getByRole('navigation', {
			name: 'Project sections',
		});
		await sectionNavigation
			.getByRole('button', { name: 'Project Activity', exact: true })
			.click();
		await expect(
			page.getByRole('tabpanel', {
				name: 'Project Activity section',
				exact: true,
			})
		).toBeVisible();

		const workPeriods = page.getByRole('region', {
			name: 'Work periods',
			exact: true,
		});
		await expect(workPeriods).toBeVisible();

		const assignmentSelect = workPeriods.getByLabel('Employee and activity', {
			exact: true,
		});
		const primaryOption = assignmentSelect.locator(
			`option[value="${fixture.primary.assignmentId}"]`
		);
		await expect(primaryOption).toHaveText(
			`${fixture.employee.name} — ${fixture.primary.name}`
		);
		await assignmentSelect.selectOption(fixture.primary.assignmentId);

		await workPeriods
			.getByLabel('Start (IST)', { exact: true })
			.fill(INITIAL_START);
		await workPeriods
			.getByLabel('End (IST)', { exact: true })
			.fill(INITIAL_END);
		await workPeriods
			.getByLabel('Quantity', { exact: true })
			.fill(String(INITIAL_QUANTITY));
		await expect(
			workPeriods.getByLabel('Date Completed', { exact: true })
		).toHaveValue(SAVED_DATE);
		await workPeriods
			.getByLabel('Remarks', { exact: true })
			.fill(initialRemarks);

		await workPeriods
			.getByRole('button', { name: 'Add work period', exact: true })
			.click();
		await expect(
			workPeriods.getByText('Work period added.', { exact: true })
		).toBeVisible();

		// The create is canonical immediately: one period for the resolved
		// Employee, and the formerly blank assignment link now names them.
		const created = await readWorkPeriods(db, {
			employeeId: fixture.employee.id,
			assignmentId: fixture.primary.assignmentId,
		});
		expect(created).toHaveLength(1);
		const createdPeriod = created[0]!;
		expect(createdPeriod).toMatchObject({
			assignmentId: fixture.primary.assignmentId,
			employeeId: fixture.employee.id,
			startMs: istMs(INITIAL_START),
			endMs: istMs(INITIAL_END),
			quantity: INITIAL_QUANTITY,
			dateCompleted: SAVED_DATE,
			remarks: initialRemarks,
		});
		const linkedState = await readEmployeeTimeState(db, {
			userId: fixture.login.userId,
			projectId: fixture.primary.project.id,
			assignmentId: fixture.primary.assignmentId,
		});
		expect(linkedState.assignment?.employeeId).toBe(fixture.employee.id);

		const createdRow = workPeriods
			.getByRole('row')
			.filter({ hasText: initialRemarks });
		await expect(createdRow).toBeVisible();
		await expect(createdRow).toContainText(fixture.employee.name);

		// Correct the same period through the real editor. The ID must not
		// change, so the employee's later read proves a correction rather than a
		// second duplicate period.
		await createdRow
			.getByRole('button', {
				name: `Edit work period for ${fixture.employee.name} starting ${INITIAL_START}`,
				exact: true,
			})
			.click();
		await expect(
			workPeriods.getByLabel('Start (IST)', { exact: true })
		).toHaveValue(INITIAL_START);
		await workPeriods
			.getByLabel('Start (IST)', { exact: true })
			.fill(CORRECTED_START);
		await workPeriods
			.getByLabel('End (IST)', { exact: true })
			.fill(CORRECTED_END);
		await workPeriods
			.getByLabel('Remarks', { exact: true })
			.fill(correctedRemarks);
		await workPeriods
			.getByRole('button', { name: 'Save changes', exact: true })
			.click();
		await expect(
			workPeriods.getByText('Work period updated.', { exact: true })
		).toBeVisible();
		const managerCorrectedRow = workPeriods
			.getByRole('row')
			.filter({ hasText: correctedRemarks });
		await expect(managerCorrectedRow).toBeVisible();
		await expect(managerCorrectedRow).toContainText(CORRECTED_START);
		await expect(managerCorrectedRow).toContainText(CORRECTED_END);

		const corrected = await readWorkPeriods(db, {
			employeeId: fixture.employee.id,
			assignmentId: fixture.primary.assignmentId,
		});
		expect(corrected).toHaveLength(1);
		expect(corrected[0]).toMatchObject({
			id: createdPeriod.id,
			assignmentId: fixture.primary.assignmentId,
			employeeId: fixture.employee.id,
			startMs: istMs(CORRECTED_START),
			endMs: istMs(CORRECTED_END),
			quantity: INITIAL_QUANTITY,
			dateCompleted: SAVED_DATE,
			remarks: correctedRemarks,
		});

		// Actor: the Employee signs in through a separate real browser context.
		employeeContext = await browser.newContext();
		const employeePage = await employeeContext.newPage();
		employeePage.setDefaultNavigationTimeout(60_000);
		await signInThroughUi(employeePage, {
			username: fixture.login.username,
			password: fixture.login.password,
		});

		// The fixture assignments have no entry for today, so the dashboard's
		// daily Activity Update Required reminder opens first. Dismiss it as the
		// employee would before reading the table.
		const activityReminder = employeePage.getByRole('dialog', {
			name: 'Activity Update Required',
			exact: true,
		});
		await expect(activityReminder).toBeVisible();
		await activityReminder
			.getByRole('button', { name: 'Remind Later', exact: true })
			.click();
		await expect(activityReminder).toBeHidden();

		// The dashboard defaults to the current week, so set the real From/To
		// filters to the corrected date. That range request is the Employee's
		// fresh read of the manager's correction.
		const activitySection = employeePage.locator(
			'[data-section="project-activities"]'
		);
		const rangeFilter = activitySection.getByRole('search', {
			name: 'Filter project activities',
			exact: true,
		});
		await rangeFilter.getByLabel('From', { exact: true }).fill(SAVED_DATE);
		await rangeFilter.getByLabel('To', { exact: true }).fill(SAVED_DATE);

		const employeeRow = activitySection
			.getByRole('row')
			.filter({ hasText: correctedRemarks });
		await expect(employeeRow).toBeVisible();
		await expect(employeeRow).toContainText(fixture.primary.name);
		await expect(employeeRow).toContainText('08:45 AM');
		await expect(employeeRow).toContainText('10:15 AM');
	} finally {
		try {
			await employeeContext?.close();
		} finally {
			await fixture.dispose();
		}
	}
});
