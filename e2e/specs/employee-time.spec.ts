import type {
	APIRequestContext,
	APIResponse,
	Locator,
	Page,
	Response,
} from '@playwright/test';
import type { RowDataPacket } from 'mysql2/promise';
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
test.setTimeout(240_000);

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

function shiftIstDate(date: string, days: number): string {
	const [year, month, day] = date.split('-').map(Number);
	return new Date(Date.UTC(year, month - 1, day + days))
		.toISOString()
		.slice(0, 10);
}

function currentIstDate(): string {
	return new Date(Date.now() + 5.5 * 60 * 60 * 1_000)
		.toISOString()
		.slice(0, 10);
}

function istMs(date: string, time: string): number {
	return Date.parse(`${date}T${time}:00+05:30`);
}

function clockForHours(hours: number): string {
	const minutes = Math.round(hours * 60);
	return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(
		minutes % 60
	).padStart(2, '0')}`;
}

function elapsedClock(hours: number): string {
	const minutes = Math.round(hours * 60);
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(
		2,
		'0'
	)}:00`;
}

function projectRow(page: Page, project: FixtureProject, activityName: string) {
	return page
		.getByRole('table')
		.getByRole('row')
		.filter({ hasText: project.code })
		.filter({ hasText: activityName })
		.first();
}

async function dismissActivityReminder(page: Page): Promise<void> {
	const reminder = page.getByRole('dialog', {
		name: 'Activity Update Required',
		exact: true,
	});
	if (!(await reminder.isVisible())) return;
	await reminder
		.getByRole('button', { name: 'Update Now', exact: true })
		.click();
	await expect(reminder).toBeHidden();
}

async function pickPeriodTime(
	page: Page,
	editor: Locator,
	label: 'Start Period' | 'End Period',
	time: string
): Promise<void> {
	await editor
		.getByRole('button', { name: new RegExp(`^${label}(?: |$)`) })
		.click();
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

async function expectTimesheetHours(
	page: Page,
	project: FixtureProject,
	activityName: string,
	input: { active: Readonly<Record<string, number>>; dates: readonly string[] }
): Promise<void> {
	const months = [...new Set(input.dates.map((date) => date.slice(0, 7)))];
	for (const month of months) {
		await page.goto(`/user/timesheet?month=${month}`);
		await expect(
			page.getByRole('heading', { name: 'My Timesheet', exact: true })
		).toBeVisible();
		const response = await page
			.context()
			.request.get(`/api/me/timesheet?month=${month}`);
		expect(response.status()).toBe(200);
		const body = await response.json();
		expect(body.success).toBe(true);
		const projectData = body.data.projects.find(
			(row: { project_id: number | null }) => row.project_id === project.id
		);
		const dates = input.dates.filter((date) => date.startsWith(month));
		const expectedHours = dates.reduce(
			(sum, date) => sum + (input.active[date] ?? 0),
			0
		);
		await expectMonthlyTotal(page, elapsedClock(expectedHours));
		expect(body.data.hours.total).toBeCloseTo(expectedHours, 6);
		for (const date of dates) {
			const hours = input.active[date] ?? 0;
			expect(projectData?.days?.[date] ?? 0).toBeCloseTo(hours, 6);
			if (hours === 0) continue;
			const row = projectRow(page, project, activityName);
			await expect(row).toHaveCount(1);
			await expect(
				row.getByRole('cell').nth(3 + Number(date.slice(8, 10)) - 1)
			).toHaveText(clockForHours(hours));
		}
		if (projectData && projectData.total_hours > 0) {
			await expect(
				projectRow(page, project, activityName).getByRole('cell').last()
			).toHaveText(elapsedClock(projectData.total_hours));
		}
	}
}

// Actor: an Employee and the Project Lead acting through real authenticated
// requests and the Employee dashboard form.
// Starting state: one fixed older Work Period spanning Sunday/Monday, a
// month boundary and a week boundary, plus one duration-only legacy row.
// Action: the manager records 2024-06-30 23:30 to 2024-07-01 01:30 IST; the
// Employee separately saves a finished period through My Project Activities.
// Proof: the overnight period keeps one identity, contributes 00:30 to June
// and 01:30 to July, credits quantity 3 once in July, and joins the unchanged
// 01:15 legacy row for an exact July total of 02:45 in My Timesheet. Editing it
// to 7-8 July keeps its one-day Start offset, so the same two hours clip to
// 00:30 and 01:30 there without leaving a duplicate on 30 June.
test('work period reaches My Timesheet across IST midnight', async ({
	page,
	request,
	db,
	namespace,
}) => {
	const seeded = await seedEmployeeWorkPeriodFixture(db, namespace);
	fixture = {
		async dispose() {
			try {
				await db.execute(
					'DELETE FROM employee_timesheet_submissions WHERE employee_id = ?',
					[seeded.employee.id]
				);
			} finally {
				await seeded.dispose();
			}
		},
	};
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
		editor.getByLabel('Work Date (IST)', { exact: true })
	).toHaveValue(seeded.self.date);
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

	// Reopen on the default current IST month, then switch to all time so the
	// saved and fixed historical rows are both visible even if midnight passed.
	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible({ timeout: 60_000 });
	const monthControl = page.getByLabel('Month', { exact: true });
	const currentMonth = currentIstDate().slice(0, 7);
	await expect(monthControl).toHaveValue(currentMonth);
	await expect(
		page.getByRole('button', { name: 'All time', exact: true })
	).toBeVisible();
	await expect(
		page.getByRole('button', { name: 'Clear filters', exact: true })
	).toHaveCount(0);
	await page.getByRole('button', { name: 'All time', exact: true }).click();
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'This month', exact: true })
	).toBeVisible();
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

	// This month returns to the current IST month from all time. Accept
	// either side of an IST month boundary crossed during the click.
	const monthBeforeReturn = currentIstDate().slice(0, 7);
	await page.getByRole('button', { name: 'This month', exact: true }).click();
	await expect
		.poll(async () => {
			const value = await monthControl.inputValue();
			return (
				value === monthBeforeReturn || value === currentIstDate().slice(0, 7)
			);
		})
		.toBe(true);
	await expect(historical).toHaveCount(0);

	await monthControl.fill(seeded.self.month);
	await expect(monthControl).toHaveValue(seeded.self.month);
	await expect(reopened).toHaveCount(1);
	await expect(historical).toHaveCount(0);

	// Clear filters appears once the search differs from its default and
	// returns the dashboard to all time with the search reset.
	const search = page.getByRole('textbox', {
		name: 'Search activities',
		exact: true,
	});
	await search.fill(seeded.primary.project.code);
	await expect(reopened).toHaveCount(1);
	await page
		.getByRole('button', { name: 'Clear filters', exact: true })
		.click();
	await expect(search).toHaveValue('');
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
	await expect(page.getByText('Not submitted', { exact: true })).toBeVisible();
	await expect(page.getByText(/Payable Hours to submit: 2\.75/)).toBeVisible();
	await page
		.getByRole('button', { name: 'Submit Timesheet', exact: true })
		.click();
	await expect(
		page.getByText('Timesheet submitted.', { exact: true })
	).toBeVisible();

	// The canonical overnight period stays editable although its Date Completed
	// is historical. Choosing a new Work Date must keep the recorded endpoint
	// offsets: Start one day before the date, End on it.
	const movedDate = '2024-07-08';
	await page.goto('/user/dashboard');
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(activityTable).toBeVisible();
	await monthControl.fill(AUTHORED_OVERNIGHT_PERIOD.dateCompleted.slice(0, 7));
	const overnightRow = activityTable
		.getByRole('row')
		.filter({ hasText: AUTHORED_OVERNIGHT_PERIOD.remarks });
	await expect(overnightRow).toHaveCount(1);
	await overnightRow
		.getByRole('button', {
			name: `Edit Work Period for ${seeded.primary.name}`,
			exact: true,
		})
		.click();
	const periodEditor = page.getByRole('form', { name: 'Work Period editor' });
	await expect(periodEditor).toBeVisible();
	const workDate = periodEditor.getByLabel('Work Date (IST)', { exact: true });
	await expect(workDate).toHaveValue(AUTHORED_OVERNIGHT_PERIOD.dateCompleted);
	await expect(
		periodEditor.getByText('Previous day', { exact: true })
	).toBeVisible();
	await workDate.fill(movedDate);
	await expect(workDate).toHaveValue(movedDate);
	await expect(
		periodEditor.getByText('Previous day', { exact: true })
	).toBeVisible();
	const movedResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'PUT' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await page
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	expect(await expectMutation(await movedResponse)).toBe(overnightId);
	// The July month filter is unchanged by the edit, so the moved date
	// cell proves this is the refreshed row rather than the pre-edit one.
	const movedRow = activityTable
		.getByRole('row')
		.filter({ hasText: AUTHORED_OVERNIGHT_PERIOD.remarks });
	await expect(movedRow).toHaveCount(1);
	await expect(movedRow).toContainText('11:30 PM');
	await expect(movedRow).toContainText('01:30 AM');
	await expect(movedRow).toContainText('Previous day');
	await expect(movedRow).toContainText('08 Jul 2024');

	// The same two-hour duration now clips across the new midnight: 00:30 on
	// 7 July and 01:30 on 8 July in July. The exact stored endpoints below
	// prove nothing remains on 30 June.
	await page.goto('/user/timesheet?month=2024-07');
	const movedCells = projectRow(
		page,
		seeded.primary.project,
		seeded.primary.name
	).getByRole('cell');
	await expect(movedCells.nth(3 + 7 - 1)).toHaveText('00:30');
	await expect(movedCells.nth(3 + 8 - 1)).toHaveText('01:30');
	await expect(movedCells.last()).toHaveText('2:00:00');
	await expect(legacyCells.nth(3)).toHaveText('01:15');
	await expect(legacyCells.last()).toHaveText('1:15:00');
	await expectMonthlyTotal(page, '3:15:00');
	await expect(
		page
			.locator('dt')
			.filter({ hasText: 'Live Logged Hours' })
			.locator('xpath=following-sibling::dd[1]')
	).toHaveText('3.25');
	await expect(
		page
			.locator('dt')
			.filter({ hasText: 'Submitted Payable Hours' })
			.locator('xpath=following-sibling::dd[1]')
	).toHaveText('2.75');
	const [submissions] = await db.execute<RowDataPacket[]>(
		`SELECT payable_hours, submitted_by
		 FROM employee_timesheet_submissions WHERE employee_id = ? AND month = ?`,
		[seeded.employee.id, '2024-07']
	);
	expect(submissions).toEqual([
		{ payable_hours: '2.750000000', submitted_by: seeded.login.userId },
	]);

	const periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(2);
	const movedPeriod = periods.find((period) => period.id === overnightId);
	expect(movedPeriod).toMatchObject({
		assignmentId: seeded.primary.assignmentId,
		employeeId: seeded.employee.id,
		startMs: Date.parse('2024-07-07T23:30:00+05:30'),
		endMs: Date.parse(`${movedDate}T01:30:00+05:30`),
		quantity: 3,
		dateCompleted: movedDate,
		remarks: AUTHORED_OVERNIGHT_PERIOD.remarks,
	});
	expect(movedPeriod!.endMs - movedPeriod!.startMs).toBe(7_200_000);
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
// and no canonical Work Periods.
// Action: backfill five- and six-day-old Work Periods through the dashboard,
// move the five-day period to another past date with new hours, delete both,
// then create the same two offsets through the authenticated Work Period API.
// Proof: every save persists the chosen date, endpoints and duration; the
// correction moves its daily hours without duplicating them; deletion clears
// them; the API creates persist independently; My Timesheet and its report
// figures agree at every step.
test('employee backfills and corrects past sub-activity Work Periods', async ({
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
	const today = currentIstDate();
	const fiveDaysAgo = shiftIstDate(today, -5);
	const sixDaysAgo = shiftIstDate(today, -6);
	const fourDaysAgo = shiftIstDate(today, -4);
	const fiveRemarks = `${namespace} five-day Work Period`;
	const sixRemarks = `${namespace} six-day Work Period`;
	const correctedRemarks = `${namespace} corrected past Work Period`;
	const apiFiveRemarks = `${namespace} API five-day Work Period`;
	const apiSixRemarks = `${namespace} API six-day Work Period`;

	await signInThroughUi(page, seeded.login);
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	const activityTable = page.getByRole('table', {
		name: 'Project activity table',
	});
	await expect(activityTable).toBeVisible();
	const monthControl = page.getByLabel('Month', { exact: true });
	await dismissActivityReminder(page);

	const selectActivity = async (editor: Locator): Promise<void> => {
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
		await subActivitySelect.selectOption(subActivity.id);
		await expect(subActivitySelect).toHaveValue(subActivity.id);
	};

	const openAdd = async (): Promise<Locator> => {
		await page.getByRole('button', { name: 'Add', exact: true }).click();
		const editor = page.getByRole('form', { name: 'Work Period editor' });
		await expect(editor).toBeVisible();
		return editor;
	};

	const deletePeriod = async (row: Locator): Promise<string> => {
		const button = row.getByRole('button', {
			name: `Delete Work Period for ${seeded.primary.name}`,
			exact: true,
		});
		await expect(button).toBeEnabled();
		const dialog = page.waitForEvent('dialog');
		const response = page.waitForResponse(
			(candidate) =>
				candidate.request().method() === 'DELETE' &&
				new URL(candidate.url()).pathname === '/api/work-periods'
		);
		await Promise.all([
			button.click(),
			dialog.then(async (confirm) => {
				await confirm.accept();
				expect(confirm.type()).toBe('confirm');
				expect(confirm.message()).toContain('Delete this Work Period?');
			}),
		]);
		return expectMutation(await response);
	};

	// Five days ago: the Work Date defaults to the current IST date and accepts
	// an earlier day. Both stored endpoints stay on the chosen day.
	await monthControl.fill(fiveDaysAgo.slice(0, 7));
	const fiveEditor = await openAdd();
	const fiveDate = fiveEditor.getByLabel('Work Date (IST)', { exact: true });
	await expect(fiveDate).toHaveValue(today);
	await fiveDate.fill(fiveDaysAgo);
	await expect(fiveDate).toHaveValue(fiveDaysAgo);
	await selectActivity(fiveEditor);
	await pickPeriodTime(page, fiveEditor, 'Start Period', '09:00');
	await pickPeriodTime(page, fiveEditor, 'End Period', '10:00');
	await fiveEditor.getByLabel('Quantity', { exact: true }).fill('1');
	await fiveEditor
		.getByLabel('Status', { exact: true })
		.selectOption('Completed');
	await fiveEditor
		.getByRole('textbox', { name: 'Activity Description', exact: true })
		.fill(fiveRemarks);
	const fiveResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await fiveEditor
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	const fiveId = await expectMutation(await fiveResponse);
	const fiveRow = activityTable
		.getByRole('row')
		.filter({ hasText: fiveRemarks });
	await expect(fiveRow).toHaveCount(1);
	await expect(fiveRow).toContainText(seeded.primary.project.code);
	await expect(fiveRow).toContainText(seeded.primary.name);
	await expect(fiveRow).toContainText(subActivity.name);
	await expect(fiveRow.getByRole('cell').nth(7)).toHaveText('1');
	await expect(
		fiveRow.getByRole('cell', { name: 'Completed', exact: true })
	).toBeVisible();

	let periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(1);
	expect(periods[0]).toMatchObject({
		id: fiveId,
		assignmentId: seeded.primary.assignmentId,
		startMs: istMs(fiveDaysAgo, '09:00'),
		endMs: istMs(fiveDaysAgo, '10:00'),
		quantity: 1,
		dateCompleted: fiveDaysAgo,
		remarks: fiveRemarks,
	});
	expect(periods[0].endMs - periods[0].startMs).toBe(3_600_000);

	// Six days ago: a second independent backdated save with its own duration.
	await monthControl.fill(sixDaysAgo.slice(0, 7));
	const sixEditor = await openAdd();
	const sixDate = sixEditor.getByLabel('Work Date (IST)', { exact: true });
	await expect(sixDate).toHaveValue(today);
	await sixDate.fill(sixDaysAgo);
	await expect(sixDate).toHaveValue(sixDaysAgo);
	await selectActivity(sixEditor);
	await pickPeriodTime(page, sixEditor, 'Start Period', '11:00');
	await pickPeriodTime(page, sixEditor, 'End Period', '12:30');
	await sixEditor.getByLabel('Quantity', { exact: true }).fill('1.5');
	await sixEditor
		.getByLabel('Status', { exact: true })
		.selectOption('Completed');
	await sixEditor
		.getByRole('textbox', { name: 'Activity Description', exact: true })
		.fill(sixRemarks);
	const sixResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await sixEditor
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	const sixId = await expectMutation(await sixResponse);
	const sixRow = activityTable.getByRole('row').filter({ hasText: sixRemarks });
	await expect(sixRow).toHaveCount(1);
	await expect(sixRow).toContainText(subActivity.name);
	await expect(sixRow.getByRole('cell').nth(7)).toHaveText('1.5');

	periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(2);
	expect(periods.find((period) => period.id === sixId)).toMatchObject({
		assignmentId: seeded.primary.assignmentId,
		startMs: istMs(sixDaysAgo, '11:00'),
		endMs: istMs(sixDaysAgo, '12:30'),
		quantity: 1.5,
		dateCompleted: sixDaysAgo,
		remarks: sixRemarks,
	});
	const identity = await readWorkPeriodAssignmentIdentity(
		db,
		seeded.primary.assignmentId
	);
	expect(identity).toMatchObject({
		disciplineId: seeded.discipline.id,
		catalogActivityId: seeded.primary.id,
		catalogSubActivityId: subActivity.id,
	});

	// Both days report their own exact daily hours and the month total they
	// contribute to; neither is duplicated.
	await expectTimesheetHours(
		page,
		seeded.primary.project,
		seeded.primary.name,
		{
			active: { [fiveDaysAgo]: 1, [sixDaysAgo]: 1.5 },
			dates: [fiveDaysAgo, sixDaysAgo],
		}
	);

	// Correct the five-day period to the previous day and longer hours.
	await page.goto('/user/dashboard');
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(activityTable).toBeVisible();
	await dismissActivityReminder(page);
	await monthControl.fill(fiveDaysAgo.slice(0, 7));
	const fiveEditRow = activityTable
		.getByRole('row')
		.filter({ hasText: fiveRemarks });
	await expect(fiveEditRow).toHaveCount(1);
	const editButton = fiveEditRow.getByRole('button', {
		name: `Edit Work Period for ${seeded.primary.name}`,
		exact: true,
	});
	await expect(editButton).toBeEnabled();
	await editButton.click();
	const editForm = page.getByRole('form', { name: 'Work Period editor' });
	const editDate = editForm.getByLabel('Work Date (IST)', { exact: true });
	await expect(editDate).toHaveValue(fiveDaysAgo);
	await editDate.fill(fourDaysAgo);
	await pickPeriodTime(page, editForm, 'End Period', '11:00');
	await editForm.getByLabel('Quantity', { exact: true }).fill('2.5');
	await editForm
		.getByRole('textbox', { name: 'Activity Description', exact: true })
		.fill(correctedRemarks);
	const updateResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'PUT' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await editForm
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	expect(await expectMutation(await updateResponse)).toBe(fiveId);
	await monthControl.fill(fourDaysAgo.slice(0, 7));
	const correctedRow = activityTable
		.getByRole('row')
		.filter({ hasText: correctedRemarks });
	await expect(correctedRow).toHaveCount(1);
	await expect(correctedRow).toContainText(subActivity.name);
	await expect(correctedRow.getByRole('cell').nth(7)).toHaveText('2.5');
	await expect(correctedRow).toContainText('09:00 AM');
	await expect(correctedRow).toContainText('11:00 AM');
	// The corrected row is under its new month above. A month filter cannot
	// prove it left the old day when both days share a month, so the
	// unchanged history API day range carries that proof: the same search
	// finds the row on its new day and not on the old one.
	for (const [day, expectedCount] of [
		[fourDaysAgo, 1],
		[fiveDaysAgo, 0],
	] as const) {
		const dayResponse = await page.context().request.get(
			`/api/work-periods?${new URLSearchParams({
				history: '1',
				userId: String(seeded.login.userId),
				offset: '0',
				limit: '10',
				sort: 'added',
				direction: 'desc',
				from: day,
				to: day,
				search: correctedRemarks,
			}).toString()}`
		);
		expect(dayResponse.status()).toBe(200);
		const dayBody = await dayResponse.json();
		expect(dayBody.success).toBe(true);
		expect(dayBody.data.totalCount).toBe(expectedCount);
	}

	periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(2);
	const corrected = periods.find((period) => period.id === fiveId);
	expect(corrected).toMatchObject({
		startMs: istMs(fourDaysAgo, '09:00'),
		endMs: istMs(fourDaysAgo, '11:00'),
		quantity: 2.5,
		dateCompleted: fourDaysAgo,
		remarks: correctedRemarks,
	});
	expect(corrected!.endMs - corrected!.startMs).toBe(7_200_000);

	// The move removes the old day's hour and adds two hours on the new day
	// without leaving a duplicate behind.
	await expectTimesheetHours(
		page,
		seeded.primary.project,
		seeded.primary.name,
		{
			active: {
				[fourDaysAgo]: 2,
				[fiveDaysAgo]: 0,
				[sixDaysAgo]: 1.5,
			},
			dates: [fourDaysAgo, fiveDaysAgo, sixDaysAgo],
		}
	);

	// Delete the corrected period and then the six-day period. Navigation
	// resets the dashboard to the current month, so select each row's month.
	await page.goto('/user/dashboard');
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(activityTable).toBeVisible();
	await dismissActivityReminder(page);
	await monthControl.fill(fourDaysAgo.slice(0, 7));
	await expect(correctedRow).toHaveCount(1);
	expect(await deletePeriod(correctedRow)).toBe(fiveId);
	await expect(correctedRow).toHaveCount(0);
	await monthControl.fill(sixDaysAgo.slice(0, 7));
	await expect(sixRow).toHaveCount(1);
	expect(await deletePeriod(sixRow)).toBe(sixId);
	await expect(sixRow).toHaveCount(0);

	periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toEqual([]);
	await expectTimesheetHours(
		page,
		seeded.primary.project,
		seeded.primary.name,
		{
			active: {},
			dates: [fourDaysAgo, fiveDaysAgo, sixDaysAgo],
		}
	);

	// The same two offsets through the authenticated API, using the signed-in
	// Employee's existing session rather than another login.
	const employeeClient = page.context().request;
	const apiFiveId = await expectMutation(
		await employeeClient.post('/api/work-periods', {
			data: {
				projectId: seeded.primary.project.id,
				disciplineId: seeded.discipline.id,
				activityId: seeded.primary.id,
				subActivityId: subActivity.id,
				start: `${fiveDaysAgo}T14:00`,
				end: `${fiveDaysAgo}T15:00`,
				quantity: 2,
				dateCompleted: fiveDaysAgo,
				remarks: apiFiveRemarks,
				status: 'Completed',
			},
		})
	);
	const apiSixId = await expectMutation(
		await employeeClient.post('/api/work-periods', {
			data: {
				projectId: seeded.primary.project.id,
				disciplineId: seeded.discipline.id,
				activityId: seeded.primary.id,
				subActivityId: subActivity.id,
				start: `${sixDaysAgo}T14:00`,
				end: `${sixDaysAgo}T15:30`,
				quantity: 3,
				dateCompleted: sixDaysAgo,
				remarks: apiSixRemarks,
				status: 'Completed',
			},
		})
	);
	periods = await readWorkPeriods(db, { employeeId: seeded.employee.id });
	expect(periods).toHaveLength(2);
	const apiFive = periods.find((period) => period.id === apiFiveId);
	expect(apiFive).toMatchObject({
		assignmentId: seeded.primary.assignmentId,
		startMs: istMs(fiveDaysAgo, '14:00'),
		endMs: istMs(fiveDaysAgo, '15:00'),
		quantity: 2,
		dateCompleted: fiveDaysAgo,
		remarks: apiFiveRemarks,
	});
	expect(apiFive!.endMs - apiFive!.startMs).toBe(3_600_000);
	const apiSix = periods.find((period) => period.id === apiSixId);
	expect(apiSix).toMatchObject({
		assignmentId: seeded.primary.assignmentId,
		startMs: istMs(sixDaysAgo, '14:00'),
		endMs: istMs(sixDaysAgo, '15:30'),
		quantity: 3,
		dateCompleted: sixDaysAgo,
		remarks: apiSixRemarks,
	});
	expect(apiSix!.endMs - apiSix!.startMs).toBe(5_400_000);
	await expectTimesheetHours(
		page,
		seeded.primary.project,
		seeded.primary.name,
		{
			active: { [fiveDaysAgo]: 1, [sixDaysAgo]: 1.5 },
			dates: [fiveDaysAgo, sixDaysAgo],
		}
	);

	const deleteApiPeriod = async (id: string): Promise<void> => {
		const response = await employeeClient.delete('/api/work-periods', {
			data: { id, projectId: seeded.primary.project.id },
		});
		expect(await expectMutation(response)).toBe(id);
	};
	await deleteApiPeriod(apiFiveId);
	await deleteApiPeriod(apiSixId);
	expect(await readWorkPeriods(db, { employeeId: seeded.employee.id })).toEqual(
		[]
	);
	await expectTimesheetHours(
		page,
		seeded.primary.project,
		seeded.primary.name,
		{
			active: {},
			dates: [fourDaysAgo, fiveDaysAgo, sixDaysAgo],
		}
	);

	// The dashboard reopens on the current IST month. All time proves no active
	// canonical rows remain, while the untouched duration-only entry remains.
	await page.goto('/user/dashboard');
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(activityTable).toBeVisible();
	await dismissActivityReminder(page);
	const dashboardMonth = currentIstDate().slice(0, 7);
	await expect(monthControl).toHaveValue(dashboardMonth);
	await page.getByRole('button', { name: 'All time', exact: true }).click();
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'This month', exact: true })
	).toBeVisible();
	for (const remarks of [
		fiveRemarks,
		sixRemarks,
		correctedRemarks,
		apiFiveRemarks,
		apiSixRemarks,
	]) {
		await expect(
			activityTable.getByRole('row').filter({ hasText: remarks })
		).toHaveCount(0);
	}
	const legacy = activityTable
		.getByRole('row')
		.filter({ hasText: seeded.secondary.project.code })
		.filter({ hasText: seeded.secondary.name });
	await expect(legacy).toHaveCount(1);

	const persistedState = await readEmployeeTimeState(db, {
		userId: seeded.login.userId,
		projectId: seeded.primary.project.id,
		assignmentId: seeded.primary.assignmentId,
	});
	expect(persistedState.assignment?.dailyEntries).toEqual([]);
	expect(persistedState.assignment?.totalHours).toBe(0);
	const legacyState = await readEmployeeTimeState(db, {
		userId: seeded.login.userId,
		projectId: seeded.secondary.project.id,
		assignmentId: seeded.secondary.assignmentId,
	});
	expect(legacyState.assignment?.dailyEntries).toEqual([
		{ date: seeded.legacy.date, hours: 1.25 },
	]);
});
