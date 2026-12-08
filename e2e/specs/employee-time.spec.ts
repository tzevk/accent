import type {
	APIRequestContext,
	APIResponse,
	Locator,
	Page,
	Response,
} from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	AUTHORED_OVERNIGHT_PERIOD,
	readEmployeeTimeState,
	readTimesheetSubmission,
	readWorkPeriods,
	readWorkPeriodAssignmentIdentity,
	seedEmployeeSelfTimesheetFixture,
	seedEmployeeWorkPeriodFixture,
	type FixtureProject,
	type TimeLogin,
} from '../fixtures/employee-time.ts';

let fixture: { dispose(): Promise<void> } | null = null;

// The owned Next dev server compiles routes on first visit; assertions are not
// weakened, only the surrounding wall-clock budget accommodates that compile.
test.setTimeout(180_000);

test.afterEach(async () => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await owned.dispose();
});

// Actor: an ordinary Employee account linked through users.employee_id, with
// no report permissions.
// Starting state: Their own current-month and previous-month logged hours,
// plus another Employee's logged hours in the same previous month.
// Action: Open My Timesheet and select the previous offered month.
// Proof: The previous month's grid shows only this Employee's project and
// authored hours, not the other Employee's.
test('linked employee selects a different month and sees only their logged hours', async ({
	page,
	db,
	namespace,
}) => {
	const seeded = await seedEmployeeSelfTimesheetFixture(db, namespace);
	fixture = seeded;
	await signInThroughUi(page, seeded.login);
	await page.goto('/user/timesheet');

	await expect(
		page.getByRole('heading', { name: 'My Timesheet', exact: true })
	).toBeVisible();
	const activeMonth = page.getByTestId('active-month');
	await expect(activeMonth).toHaveText(seeded.current.label);

	const table = page.getByRole('table');
	await expect(table.getByRole('caption')).toContainText(seeded.employee.name);
	const ownRow = table
		.getByRole('row')
		.filter({ hasText: seeded.project.code })
		.filter({ hasText: seeded.project.activityName })
		.first();
	await expect(ownRow).toBeVisible();
	const currentCells = ownRow.getByRole('cell');
	for (const entry of seeded.current.entries) {
		await expect(currentCells.nth(3 + entry.day - 1)).toHaveText(entry.clock);
	}
	await expect(currentCells.last()).toHaveText(seeded.current.totalClock);

	const previousLoaded = page.waitForResponse(
		(response) =>
			response.request().method() === 'GET' &&
			new URL(response.url()).pathname === '/api/me/timesheet' &&
			response.ok()
	);
	await page
		.getByRole('button', { name: 'Show the previous offered month' })
		.click();
	await previousLoaded;
	await expect(activeMonth).toHaveText(seeded.target.label);
	await expect(table.getByRole('caption')).toContainText(seeded.target.label);
	await expect(
		page.getByText(seeded.employee.code, { exact: true })
	).toBeVisible();
	await expect(
		page.getByText(seeded.project.code, { exact: true }).first()
	).toBeVisible();

	await expect(ownRow).toBeVisible();
	const cells = ownRow.getByRole('cell');
	for (const entry of seeded.target.entries) {
		await expect(cells.nth(3 + entry.day - 1)).toHaveText(entry.clock);
	}
	await expect(cells.last()).toHaveText(seeded.target.totalClock);
	await expect(
		page.getByText(seeded.other.project.code, { exact: true })
	).toHaveCount(0);
	await expect(
		page.getByText(seeded.other.project.activityName, { exact: true })
	).toHaveCount(0);

	// Submit the month the Employee just reviewed. The visible state moves to
	// Submitted with the recorded Payable Hours, and the independent read keeps
	// the exact version, actor and unconsumed Payroll Slip reference.
	const submissionStrip = page.getByTestId('my-timesheet-submission');
	await expect(submissionStrip).toContainText('Not submitted for payroll');
	const submitResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' &&
			new URL(response.url()).pathname === '/api/me/timesheet'
	);
	await submissionStrip
		.getByRole('button', { name: 'Submit for payroll', exact: true })
		.click();
	// A first submission creates the month's recorded version (201), not a
	// replacement of an existing one.
	expect((await submitResponse).status()).toBe(201);
	await expect(
		submissionStrip.getByText('Submitted', { exact: true })
	).toBeVisible();
	// The strip renders payable hours with the app's two-decimal number
	// formatter, so the seeded 6.5 hours read as "6.50 h submitted".
	await expect(submissionStrip).toContainText(
		`${seeded.target.totalHours.toFixed(2)} h submitted`
	);
	await expect(
		submissionStrip.getByRole('button', {
			name: 'Submit a corrected version',
			exact: true,
		})
	).toBeVisible();
	const submission = await readTimesheetSubmission(
		db,
		seeded.employee.id,
		seeded.target.month
	);
	expect(submission).toMatchObject({
		employeeId: seeded.employee.id,
		month: seeded.target.month,
		version: 1,
		status: 'submitted',
		payableHours: seeded.target.totalHours,
		payrollSlipId: null,
		submittedBy: seeded.login.userId,
	});

	const persisted = await readEmployeeTimeState(db, {
		userId: seeded.login.userId,
		projectId: seeded.project.id,
		assignmentId: seeded.assignmentId,
	});
	expect(persisted.linkedEmployeeId).toBe(seeded.employee.id);
	expect(persisted.membershipUserIds).toContain(seeded.login.userId);
	expect(persisted.assignment?.employeeId).toBe(seeded.employee.id);
	expect(persisted.assignment?.dailyEntries).toEqual(
		[...seeded.target.entries, ...seeded.current.entries].map(
			({ date, hours }) => ({ date, hours })
		)
	);
	expect(persisted.assignment?.totalHours).toBe(8);

	const otherPersisted = await readEmployeeTimeState(db, {
		userId: seeded.other.employee.linkedUserId,
		projectId: seeded.other.project.id,
		assignmentId: seeded.other.assignmentId,
	});
	expect(otherPersisted.linkedEmployeeId).toBe(seeded.other.employee.id);
	expect(otherPersisted.assignment?.totalHours).toBe(
		seeded.other.log.totalHours
	);
});

async function signInThroughRequest(
	client: APIRequestContext,
	login: TimeLogin
): Promise<void> {
	const response = await client.post('/api/login', {
		data: { username: login.username, password: login.password },
	});
	expect(response.status()).toBe(200);
	expect((await response.json()).success).toBe(true);
}
async function expectMutation(
	response: APIResponse | Response
): Promise<string> {
	expect(response.ok()).toBe(true);
	expect(response.status()).toBe(200);
	const body = await response.json();
	expect(body.success).toBe(true);
	expect(body.affected_rows).toBe(1);
	const id: unknown = body.data.id;
	expect(typeof id).toBe('string');
	if (typeof id !== 'string') {
		throw new Error('[employee-time] mutation returned no id');
	}
	return id;
}

function monthBounds(month: string): { from: string; to: string } {
	const [year, monthNumber] = month.split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return {
		from: `${month}-01`,
		to: `${month}-${String(lastDay).padStart(2, '0')}`,
	};
}

function projectRow(page: Page, project: FixtureProject, activityName: string) {
	return page
		.getByRole('table')
		.getByRole('row')
		.filter({ hasText: project.code })
		.filter({ hasText: activityName })
		.first();
}

async function pickPeriodTime(
	page: Page,
	editor: Locator,
	label: 'Start Period' | 'End Period',
	time: string
): Promise<void> {
	await editor.getByRole('button', { name: `${label} Pick time` }).click();
	const picker = page.getByRole('dialog', { name: label, exact: true });
	const hour = Number(time.slice(0, 2));
	for (const [group, choice] of [
		['Hour', String(hour % 12 || 12).padStart(2, '0')],
		['Minute', time.slice(3, 5)],
		['AM/PM', hour < 12 ? 'AM' : 'PM'],
	] as const) {
		await picker
			.getByRole('group', { name: group, exact: true })
			.getByText(choice, { exact: true })
			.click();
	}
	await picker.getByRole('button', { name: 'OK', exact: true }).click();
}

async function expectMonthlyTotal(page: Page, elapsed: string): Promise<void> {
	const total = page
		.getByRole('row')
		.filter({ hasText: 'Total Monthly Hours' });
	await expect(total.getByRole('cell').last()).toHaveText(elapsed);
}

// Actor: an Employee and the Project Lead acting through real authenticated
// requests and the Employee dashboard form.
// Starting state: one fixed older Work Period spanning Sunday/Monday, a
// month boundary and a week boundary, plus one duration-only legacy row.
// Action: the manager records 2024-06-30 23:30 to 2024-07-01 01:30 IST; the
// Employee separately saves a finished period through My Project Activities.
// Proof: the overnight period keeps one identity, contributes 00:30 to June
// and 01:30 to July, credits quantity 3 once in July, and joins the unchanged
// 01:15 legacy row for an exact July total of 02:45 in My Timesheet.
test('work period reaches My Timesheet across IST midnight', async ({
	page,
	request,
	db,
	namespace,
}) => {
	const seeded = await seedEmployeeWorkPeriodFixture(db, namespace);
	fixture = seeded;
	await signInThroughRequest(request, seeded.manager);
	const overnightId = await expectMutation(
		await request.post('/api/work-periods', {
			data: {
				manager: true,
				projectId: seeded.primary.project.id,
				assignmentId: seeded.primary.assignmentId,
				...AUTHORED_OVERNIGHT_PERIOD,
			},
		})
	);

	await signInThroughUi(page, seeded.login);
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	const activityTable = page.getByRole('table', {
		name: 'Project activity table',
	});
	await expect(activityTable).toBeVisible();
	const reminder = page.getByRole('dialog', {
		name: 'Activity Update Required',
	});
	await expect(reminder).toBeVisible();
	await reminder
		.getByRole('button', { name: 'Update Now', exact: true })
		.click();
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	const editor = page.getByRole('form', { name: 'Work Period editor' });
	await expect(editor).toBeVisible();
	await expect(
		activityTable.getByLabel('Project', { exact: true })
	).toBeVisible();

	const project = page.getByLabel('Project', { exact: true });
	await project.selectOption({
		label: `${seeded.primary.project.code} – ${seeded.primary.project.name}`,
	});
	const discipline = page.getByLabel('Discipline', { exact: true });
	await expect(discipline).toContainText(seeded.discipline.name);
	await discipline.selectOption(seeded.discipline.id);
	const activity = page.getByLabel('Activity', { exact: true });
	await expect(activity).toContainText(seeded.primary.name);
	await activity.selectOption(seeded.primary.id);
	const subActivity = page.getByLabel('Sub Activity', { exact: true });
	await expect(subActivity).toHaveText('No sub-activity');
	await expect(subActivity).toBeDisabled();
	await expect(subActivity).toHaveValue('');
	const startTime = seeded.self.start.slice(11);
	const endTime = seeded.self.end.slice(11);
	await expect(editor.getByLabel('Work timing', { exact: true })).toHaveCount(
		0
	);
	await expect(
		editor.locator(`time[datetime="${seeded.self.date}"]`)
	).toBeVisible();
	for (const [label, time] of [
		['Start Period', startTime],
		['End Period', endTime],
	] as const) {
		await pickPeriodTime(page, editor, label, time);
	}
	await page.getByLabel('Quantity', { exact: true }).fill('2.5');
	await editor.getByLabel('Status', { exact: true }).selectOption('Completed');
	await page
		.getByRole('textbox', { name: 'Activity Description', exact: true })
		.fill(seeded.self.remarks);

	const saved = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await page
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	const selfId = await expectMutation(await saved);
	const identity = await readWorkPeriodAssignmentIdentity(
		db,
		seeded.primary.assignmentId
	);
	expect(identity.projectActivityId).not.toBe(seeded.primary.id);
	expect(identity).toMatchObject({
		disciplineId: seeded.discipline.id,
		catalogActivityId: seeded.primary.id,
		catalogSubActivityId: null,
	});

	// Reopen the saved history on all time even if midnight passed.
	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	const from = page.getByLabel('From', { exact: true });
	const to = page.getByLabel('To', { exact: true });
	const monthControl = page.getByLabel('Month', { exact: true });
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'Previous week', exact: true })
	).toHaveCount(0);
	const reopened = activityTable
		.getByRole('row')
		.filter({ hasText: seeded.self.remarks });
	await expect(reopened).toHaveCount(1);
	await expect(reopened).toContainText(seeded.primary.project.code);
	await expect(reopened).toContainText(seeded.primary.name);
	await expect(
		reopened.getByRole('cell', { name: 'Completed', exact: true })
	).toBeVisible();
	const historical = activityTable
		.getByRole('row')
		.filter({ hasText: seeded.secondary.project.code })
		.filter({ hasText: seeded.secondary.name });
	await expect(historical).toHaveCount(1);

	const bounds = monthBounds(seeded.self.month);
	await monthControl.fill(seeded.self.month);
	await expect(from).toHaveValue(bounds.from);
	await expect(to).toHaveValue(bounds.to);
	await expect(reopened).toHaveCount(1);
	await expect(historical).toHaveCount(0);

	await from.fill(seeded.self.date);
	await to.fill(seeded.self.date);
	await expect(monthControl).toHaveValue('');
	await expect(reopened).toHaveCount(1);
	await expect(historical).toHaveCount(0);

	await page.getByRole('button', { name: 'Clear', exact: true }).click();
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(reopened).toHaveCount(1);
	await expect(historical).toHaveCount(1);

	for (const [weekStart, weekSeconds, weekQuantity] of [
		['2024-06-24', 1_800, 0],
		['2024-07-01', 5_400, 3],
	] as const) {
		const response = await page
			.context()
			.request.get(`/api/work-periods?week=${weekStart}`);
		expect(response.status()).toBe(200);
		const body = await response.json();
		expect(body.success).toBe(true);
		const period = body.data.periods.find(
			(row: { id: string }) => row.id === overnightId
		);
		expect(period).toMatchObject({
			id: overnightId,
			assignmentId: seeded.primary.assignmentId,
			projectId: seeded.primary.project.id,
			start: AUTHORED_OVERNIGHT_PERIOD.start,
			end: AUTHORED_OVERNIGHT_PERIOD.end,
			quantity: 3,
			dateCompleted: '2024-07-01',
			durationSeconds: 7_200,
			weekSeconds,
			weekQuantity,
		});
	}

	// This is the CI-owned dashboard -> My Timesheet seam, not a direct API
	// assertion. Month deep links then make the authored oracle independent of
	// the machine's local timezone and the current calendar month.
	await page
		.getByTestId('attendance-card')
		.getByRole('link', { name: 'Timesheet', exact: true })
		.click();
	await expect(
		page.getByRole('heading', { name: 'My Timesheet', exact: true })
	).toBeVisible();

	await page.goto(`/user/timesheet?month=${seeded.self.month}`);
	const selfCells = projectRow(
		page,
		seeded.primary.project,
		seeded.primary.name
	).getByRole('cell');
	await expect(selfCells.nth(3 + seeded.self.day - 1)).toHaveText(
		seeded.self.clock
	);
	await expect(selfCells.last()).toHaveText(seeded.self.totalClock);
	await expectMonthlyTotal(page, seeded.self.totalClock);

	await page.goto('/user/timesheet?month=2024-06');
	const juneCells = projectRow(
		page,
		seeded.primary.project,
		seeded.primary.name
	).getByRole('cell');
	await expect(juneCells.nth(3 + 30 - 1)).toHaveText('00:30');
	await expect(juneCells.last()).toHaveText('0:30:00');
	await expectMonthlyTotal(page, '0:30:00');

	await page.goto('/user/timesheet?month=2024-07');
	const julyCells = projectRow(
		page,
		seeded.primary.project,
		seeded.primary.name
	).getByRole('cell');
	await expect(julyCells.nth(3)).toHaveText('01:30');
	await expect(julyCells.last()).toHaveText('1:30:00');
	const legacyCells = projectRow(
		page,
		seeded.secondary.project,
		seeded.secondary.name
	).getByRole('cell');
	await expect(legacyCells.nth(3)).toHaveText('01:15');
	await expect(legacyCells.last()).toHaveText('1:15:00');
	await expectMonthlyTotal(page, '2:45:00');

	const periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(2);
	expect(periods.find((period) => period.id === overnightId)).toMatchObject({
		assignmentId: seeded.primary.assignmentId,
		employeeId: seeded.employee.id,
		startMs: Date.parse(`${AUTHORED_OVERNIGHT_PERIOD.start}:00+05:30`),
		endMs: Date.parse(`${AUTHORED_OVERNIGHT_PERIOD.end}:00+05:30`),
		quantity: 3,
		dateCompleted: '2024-07-01',
		remarks: AUTHORED_OVERNIGHT_PERIOD.remarks,
	});
	expect(periods.find((period) => period.id === selfId)).toMatchObject({
		assignmentId: seeded.primary.assignmentId,
		startMs: Date.parse(`${seeded.self.start}:00+05:30`),
		endMs: Date.parse(`${seeded.self.end}:00+05:30`),
		quantity: 2.5,
		dateCompleted: seeded.self.dateCompleted,
		remarks: seeded.self.remarks,
	});
	const legacyState = await readEmployeeTimeState(db, {
		userId: seeded.login.userId,
		projectId: seeded.secondary.project.id,
		assignmentId: seeded.secondary.assignmentId,
	});
	expect(legacyState.assignment?.dailyEntries).toEqual([
		{ date: '2024-07-01', hours: 1.25 },
	]);
	expect(legacyState.assignment?.totalHours).toBe(1.25);
});

// Actor: an ordinary linked Employee with no report permissions.
// Starting state: an owned Project Activity with one real catalog Sub Activity
// and no recorded Work Periods for today.
// Action: record today's IST Work Period, correct its quantity and description,
// delete it from the dashboard, then reopen My Timesheet.
// Proof: the edited Work Period survives a reload, deletion leaves no active
// Work Period, and My Timesheet counts none of the deleted hours.
test('employee records, corrects and deletes a sub-activity Work Period', async ({
	page,
	db,
	namespace,
}) => {
	const seeded = await seedEmployeeWorkPeriodFixture(db, namespace, 'fixed', {
		primarySubActivity: true,
	});
	fixture = seeded;
	const subActivity = seeded.primarySubActivity;
	if (subActivity === null) {
		throw new Error('[employee-time] fixture did not seed a Sub Activity');
	}

	await signInThroughUi(page, seeded.login);
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	const activityTable = page.getByRole('table', {
		name: 'Project activity table',
	});
	await expect(activityTable).toBeVisible();
	const reminder = page.getByRole('dialog', {
		name: 'Activity Update Required',
	});
	await expect(reminder).toBeVisible();
	await reminder
		.getByRole('button', { name: 'Update Now', exact: true })
		.click();

	await page.getByRole('button', { name: 'Add', exact: true }).click();
	const editor = page.getByRole('form', { name: 'Work Period editor' });
	await expect(editor).toBeVisible();
	await editor.getByLabel('Project', { exact: true }).selectOption({
		label: `${seeded.primary.project.code} – ${seeded.primary.project.name}`,
	});
	const discipline = editor.getByLabel('Discipline', { exact: true });
	await expect(discipline).toContainText(seeded.discipline.name);
	await discipline.selectOption(seeded.discipline.id);
	const activity = editor.getByLabel('Activity', { exact: true });
	await expect(activity).toContainText(seeded.primary.name);
	await activity.selectOption(seeded.primary.id);
	const subActivitySelect = editor.getByLabel('Sub Activity', {
		exact: true,
	});
	await expect(subActivitySelect).toBeEnabled();
	await expect(subActivitySelect).toContainText(subActivity.name);
	await expect(subActivitySelect).toHaveValue('');
	await subActivitySelect.selectOption(subActivity.id);
	await expect(subActivitySelect).toHaveValue(subActivity.id);

	const dateTime = await editor
		.locator('time[datetime]')
		.getAttribute('datetime');
	if (dateTime === null) {
		throw new Error('[employee-time] the editor did not offer a work date');
	}
	expect(dateTime).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	await expect(editor.locator(`time[datetime="${dateTime}"]`)).toBeVisible();
	for (const [label, time] of [
		['Start Period', seeded.self.start.slice(11)],
		['End Period', seeded.self.end.slice(11)],
	] as const) {
		await pickPeriodTime(page, editor, label, time);
	}
	await editor.getByLabel('Quantity', { exact: true }).fill('3');
	await editor.getByLabel('Status', { exact: true }).selectOption('Completed');
	const remarks = `${namespace} lifecycle Work Period`;
	await editor
		.getByRole('textbox', { name: 'Activity Description', exact: true })
		.fill(remarks);

	const savedResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await page
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	const periodId = await expectMutation(await savedResponse);

	const row = activityTable.getByRole('row').filter({ hasText: remarks });
	await expect(row).toHaveCount(1);
	await expect(row).toContainText(seeded.primary.project.code);
	await expect(row).toContainText(seeded.primary.name);
	await expect(row).toContainText(subActivity.name);
	await expect(row.getByRole('cell').nth(7)).toHaveText('3');
	await expect(
		row.getByRole('cell', { name: 'Completed', exact: true })
	).toBeVisible();

	const identity = await readWorkPeriodAssignmentIdentity(
		db,
		seeded.primary.assignmentId
	);
	expect(identity).toMatchObject({
		disciplineId: seeded.discipline.id,
		catalogActivityId: seeded.primary.id,
		catalogSubActivityId: subActivity.id,
	});
	let periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(1);
	expect(periods[0]).toMatchObject({
		id: periodId,
		assignmentId: seeded.primary.assignmentId,
		startMs: Date.parse(`${dateTime}T${seeded.self.start.slice(11)}:00+05:30`),
		endMs: Date.parse(`${dateTime}T${seeded.self.end.slice(11)}:00+05:30`),
		quantity: 3,
		dateCompleted: dateTime,
		remarks,
	});

	await row
		.getByRole('button', {
			name: `Edit Work Period for ${seeded.primary.name}`,
			exact: true,
		})
		.click();
	const editForm = page.getByRole('form', { name: 'Work Period editor' });
	const correctedRemarks = `${namespace} corrected lifecycle Work Period`;
	await editForm
		.getByRole('textbox', { name: 'Activity Description', exact: true })
		.fill(correctedRemarks);
	await editForm.getByLabel('Quantity', { exact: true }).fill('4.5');
	const updatedResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'PUT' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await page
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	expect(await expectMutation(await updatedResponse)).toBe(periodId);
	const editedRow = activityTable
		.getByRole('row')
		.filter({ hasText: correctedRemarks });
	await expect(editedRow).toHaveCount(1);
	await expect(editedRow.getByRole('cell').nth(7)).toHaveText('4.5');
	await expect(editedRow).toContainText(subActivity.name);
	periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(1);
	expect(periods[0]).toMatchObject({
		id: periodId,
		quantity: 4.5,
		remarks: correctedRemarks,
	});

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(activityTable).toBeVisible();
	const from = page.getByLabel('From', { exact: true });
	const to = page.getByLabel('To', { exact: true });
	const monthControl = page.getByLabel('Month', { exact: true });
	const month = dateTime.slice(0, 7);
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'Previous week', exact: true })
	).toHaveCount(0);
	const reopened = activityTable
		.getByRole('row')
		.filter({ hasText: correctedRemarks });
	await expect(reopened).toHaveCount(1);
	await expect(reopened.getByRole('cell').nth(7)).toHaveText('4.5');
	const legacy = activityTable
		.getByRole('row')
		.filter({ hasText: seeded.secondary.project.code })
		.filter({ hasText: seeded.secondary.name });
	await expect(legacy).toHaveCount(1);

	const bounds = monthBounds(month);
	await monthControl.fill(month);
	await expect(from).toHaveValue(bounds.from);
	await expect(to).toHaveValue(bounds.to);
	await expect(reopened).toHaveCount(1);
	await expect(legacy).toHaveCount(0);

	await from.fill(dateTime);
	await to.fill(dateTime);
	await expect(monthControl).toHaveValue('');
	await expect(reopened).toHaveCount(1);
	await expect(legacy).toHaveCount(0);

	const deleteButton = reopened.getByRole('button', {
		name: `Delete Work Period for ${seeded.primary.name}`,
		exact: true,
	});
	await expect(deleteButton).toBeEnabled();
	const deleteDialog = page.waitForEvent('dialog');
	const deletedResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'DELETE' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await Promise.all([
		deleteButton.click(),
		deleteDialog.then(async (dialog) => {
			await dialog.accept();
			expect(dialog.type()).toBe('confirm');
			expect(dialog.message()).toContain('Delete this Work Period?');
		}),
	]);
	expect(await expectMutation(await deletedResponse)).toBe(periodId);
	await expect(
		activityTable.getByRole('row').filter({ hasText: correctedRemarks })
	).toHaveCount(0);
	expect(await readWorkPeriods(db, { employeeId: seeded.employee.id })).toEqual(
		[]
	);

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(activityTable).toBeVisible();
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'Previous week', exact: true })
	).toHaveCount(0);
	await expect(
		activityTable.getByRole('row').filter({ hasText: correctedRemarks })
	).toHaveCount(0);
	await expect(legacy).toHaveCount(1);

	await page.goto(`/user/timesheet?month=${month}`);
	await expect(
		page.getByRole('heading', { name: 'My Timesheet', exact: true })
	).toBeVisible();
	await expectMonthlyTotal(page, '0:00:00');
	const timesheetResponse = await page
		.context()
		.request.get(`/api/me/timesheet?month=${month}`);
	expect(timesheetResponse.status()).toBe(200);
	const timesheet = await timesheetResponse.json();
	expect(timesheet.success).toBe(true);
	expect(timesheet.data.hours.total).toBe(0);
	const deletedProject = timesheet.data.projects.find(
		(project: { project_id: number | null }) =>
			project.project_id === seeded.primary.project.id
	);
	if (deletedProject) {
		expect(deletedProject.total_hours).toBe(0);
	}
	const persistedState = await readEmployeeTimeState(db, {
		userId: seeded.login.userId,
		projectId: seeded.primary.project.id,
		assignmentId: seeded.primary.assignmentId,
	});
	expect(persistedState.assignment?.dailyEntries).toEqual([]);
	expect(persistedState.assignment?.totalHours).toBe(0);
});
