import type { BrowserContext, Locator, Page } from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	readExternalTeamMemberState,
	readExternalTeamMembership,
	readExternalWorkPeriods,
	seedExternalTeamMembersFixture,
} from '../fixtures/external-team-members.ts';

// The owned Next dev server compiles the Project, Work Period, dashboard and
// report routes on first visit. Assertions are not weakened; the wall-clock
// budget only covers that compilation.
test.setTimeout(300_000);

const MONTH_NAMES = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December',
] as const;

function currentIstDate(): string {
	return new Date(Date.now() + 5.5 * 60 * 60 * 1_000)
		.toISOString()
		.slice(0, 10);
}

function shiftIstDate(date: string, days: number): string {
	const shifted = new Date(`${date}T00:00:00Z`);
	shifted.setUTCDate(shifted.getUTCDate() + days);
	return shifted.toISOString().slice(0, 10);
}

function isWeekday(date: string): boolean {
	const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
	return weekday >= 1 && weekday <= 5;
}

/**
 * Two past weekdays in one month, early enough in that month that both are
 * before today on every calendar day (including month boundaries) and still
 * inside the Project Activity view's default 30-day range.
 */
function targetDates(): {
	selfDate: string;
	managerDate: string;
	month: string;
} {
	const today = currentIstDate();
	const [year, monthNumber, day] = today.split('-').map(Number);
	const base =
		day >= 5
			? shiftIstDate(today, -1)
			: new Date(Date.UTC(year, monthNumber - 1, 0)).toISOString().slice(0, 10);
	const dates: string[] = [];
	let cursor = base;
	while (dates.length < 2) {
		if (isWeekday(cursor)) dates.push(cursor);
		cursor = shiftIstDate(cursor, -1);
		if (cursor.slice(0, 7) !== base.slice(0, 7)) break;
	}
	if (dates.length < 2) {
		throw new Error(
			`[external-team-members] could not choose two weekdays from ${base}`
		);
	}
	return {
		selfDate: dates[0],
		managerDate: dates[1],
		month: dates[0].slice(0, 7),
	};
}

function monthLabel(month: string): string {
	const [year, monthNumber] = month.split('-').map(Number);
	if (!year || !monthNumber || monthNumber < 1 || monthNumber > 12) {
		return month;
	}
	return `${MONTH_NAMES[monthNumber - 1]} ${year}`;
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

function elapsedForHours(hours: number): string {
	const minutes = Math.round(hours * 60);
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(
		2,
		'0'
	)}:00`;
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

async function expectHourRow(
	table: Locator,
	label: 'Regular Hours' | 'Overtime Hours' | 'Total Daily Man-Hours',
	days: ReadonlyMap<number, string>,
	total: string
): Promise<void> {
	const row = table.getByRole('row').filter({ hasText: label });
	await expect(row).toHaveCount(1);
	const cells = row.getByRole('cell');
	for (const [day, clock] of days) {
		await expect(cells.nth(day)).toHaveText(clock);
	}
	await expect(cells.last()).toHaveText(total);
}

/**
 * Actor: a Project Lead on the seeded Project; a vendor-linked active User
 * Account seeded as an External Team Member candidate; and a reporting user
 * with reports:read.
 *
 * Starting state: the Vendor, its active vendor-linked User Account with no
 * Employee link, an internal Employee team member, a Project with one catalog
 * Activity and its Sub Activity, and an assignment for the External Team
 * Member that carries no Employee link. The External Team Member is not yet on
 * the Project Team.
 *
 * Action: the Project Lead adds the vendor account to the Project Team, sees
 * External and the vendor name, and is refused when promoting them to Project
 * Lead. The External Team Member signs in, opens My Project Activities, records
 * a Work Period, and cannot open the Project workspace. The Project Lead
 * records and corrects a Work Period for them in the Project editor, then opens
 * the Project Activity view. The reporting user selects the External Team
 * Member and month in the admin Timesheet Report.
 *
 * Proof: the team table, project-editor picker and Work Period rows show
 * External with the vendor name; the external account is denied Project pages;
 * the Timesheet grid shows project Logged Hours, two derived worked days, and
 * no attendance or leave; the Project Activity view shows both logged days;
 * independent SQL readback confirms the stored External member shape, vendor
 * reference, Employee-less work ownership and corrections that keep the
 * recorded worker.
 */
test('a Project Lead adds an External Team Member, they log work, and the admin timesheet includes it', async ({
	page,
	browser,
	db,
	namespace,
}) => {
	const fixture = await seedExternalTeamMembersFixture(db, namespace);
	let externalContext: BrowserContext | null = null;
	let reporterContext: BrowserContext | null = null;
	try {
		const { selfDate, managerDate, month } = targetDates();
		const selfStart = `${selfDate}T09:00`;
		const selfEnd = `${selfDate}T10:30`;
		const selfRemarks = `${namespace} external self Work Period`;
		const managerStart = `${managerDate}T09:00`;
		const managerEnd = `${managerDate}T10:00`;
		const managerRemarks = `${namespace} lead backfilled Work Period`;
		const correctedEnd = `${managerDate}T11:00`;
		const correctedRemarks = `${namespace} lead corrected Work Period`;
		const targetMonthLabel = monthLabel(month);
		const externalOptionLabel = `External — ${fixture.external.name} (${fixture.vendor.name})`;
		const targetMonthDayClocks = new Map<number, string>([
			[Number(selfDate.slice(8, 10)), clockForHours(1.5)],
			[Number(managerDate.slice(8, 10)), clockForHours(2)],
		]);
		const targetTotalClock = elapsedForHours(3.5);

		// The seeded assignment uses the pre-patch shape (#528): the Activity
		// Master id in activity_id and no catalog identity. No data rewrite
		// exists; the self-service save below must reuse this exact row.
		const seeded = await readExternalTeamMemberState(db, {
			userId: fixture.external.userId,
			projectId: fixture.project.id,
			assignmentId: fixture.assignmentId,
		});
		expect(seeded.assignmentCount).toBe(1);
		expect(seeded.assignment).toMatchObject({
			id: fixture.assignmentId,
			userId: fixture.external.userId,
			employeeId: null,
			projectId: fixture.project.id,
			activityId: fixture.catalog.activity.id,
			activityName: fixture.catalog.activity.name,
			catalogActivityId: null,
			catalogSubActivityId: null,
			subActivityName: fixture.catalog.subActivity.name,
		});
		expect(seeded.workPeriods).toEqual([]);

		// ── Project Lead: add the vendor account as an External member ──
		page.setDefaultNavigationTimeout(60_000);
		await signInThroughUi(page, {
			username: fixture.lead.username,
			password: fixture.lead.password,
		});
		await page.goto(`/projects/${fixture.project.id}/edit`);
		await expect(
			page.getByRole('heading', { name: 'Edit Project', exact: true })
		).toBeVisible();

		const sectionNavigation = page.getByRole('navigation', {
			name: 'Project sections',
		});
		await sectionNavigation
			.getByRole('button', { name: 'Project Team', exact: true })
			.click();
		await expect(
			page.getByText('Add Team Member', { exact: true })
		).toBeVisible();
		await page
			.getByRole('button', { name: 'Search users...', exact: true })
			.click();
		const userSearch = page.getByPlaceholder('Search...', { exact: true });
		await expect(userSearch).toBeVisible();
		await userSearch.fill(fixture.external.name);

		const externalOption = page.getByRole('button', {
			name: externalOptionLabel,
			exact: true,
		});
		await expect(externalOption).toBeVisible();
		const addResponsePromise = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname ===
					`/api/projects/${fixture.project.id}/team`
		);
		await externalOption.click();
		const addResponse = await addResponsePromise;
		expect(addResponse.status()).toBe(200);
		expect((await addResponse.json()).success).toBe(true);

		await expect(
			page.getByText('Current Team Members (3)', { exact: true })
		).toBeVisible();
		const externalRow = page
			.getByRole('row')
			.filter({ hasText: fixture.external.name });
		await expect(externalRow).toBeVisible();
		await expect(
			externalRow.getByText('External', { exact: true })
		).toBeVisible();
		await expect(
			externalRow.getByText(fixture.vendor.name, { exact: true })
		).toBeVisible();
		const externalRoleSelect = page.getByLabel(
			`Project role for ${fixture.external.name}`,
			{ exact: true }
		);
		await expect(externalRoleSelect).toHaveValue('Team Member');
		await expect(
			externalRoleSelect.locator('option', { hasText: 'Project Lead' })
		).toHaveCount(0);

		const internalRow = page
			.getByRole('row')
			.filter({ hasText: fixture.internalEmployee.name });
		await expect(internalRow).toBeVisible();
		await expect(
			internalRow.getByText('External', { exact: true })
		).toHaveCount(0);

		// The stored team record is explicit External with a vendor reference
		// and no overloaded Employee id.
		const teamAfterAdd = await readExternalTeamMembership(
			db,
			fixture.project.id
		);
		const storedExternal = teamAfterAdd.find(
			(entry) =>
				String(entry.user_id ?? entry.id) === String(fixture.external.userId)
		);
		expect(storedExternal).toBeDefined();
		expect(storedExternal?.member_kind).toBe('external');
		expect(storedExternal?.employee_id ?? null).toBeNull();
		expect(String(storedExternal?.vendor_id)).toBe(String(fixture.vendor.id));
		expect(storedExternal?.vendor_name).toBe(fixture.vendor.name);
		expect(storedExternal?.role).toBe('Team Member');

		// The server refuses promoting the External Team Member even when the
		// request bypasses the role picker.
		const refusal = await page.evaluate(
			async (input: { projectId: number; memberId: number }) => {
				const response = await fetch(`/api/projects/${input.projectId}/team`, {
					method: 'POST',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						operation: 'update_role',
						memberId: input.memberId,
						role: 'Project Lead',
					}),
				});
				return { status: response.status, body: await response.json() };
			},
			{ projectId: fixture.project.id, memberId: fixture.external.userId }
		);
		expect(refusal.status).toBe(409);
		expect(refusal.body).toEqual(
			expect.objectContaining({
				success: false,
				code: 'EXTERNAL_CANNOT_BE_LEAD',
				error:
					'External Team Members cannot be Project Lead. Choose an internal team member.',
			})
		);
		const teamAfterRefusal = await readExternalTeamMembership(
			db,
			fixture.project.id
		);
		expect(
			teamAfterRefusal.find(
				(entry) =>
					String(entry.user_id ?? entry.id) === String(fixture.external.userId)
			)?.role
		).toBe('Team Member');

		// ── External Team Member: self-service Work Period ──
		externalContext = await browser.newContext();
		const externalPage = await externalContext.newPage();
		externalPage.setDefaultNavigationTimeout(60_000);
		await signInThroughUi(externalPage, {
			username: fixture.external.username,
			password: fixture.external.password,
		});
		await expect(
			externalPage.getByRole('heading', {
				name: 'My Project Activities',
				exact: true,
			})
		).toBeVisible();
		const activityTable = externalPage.getByRole('table', {
			name: 'Project activity table',
			exact: true,
		});
		await expect(activityTable).toBeVisible();
		await expect(
			externalPage.getByText(`External · ${fixture.vendor.name}`, {
				exact: true,
			})
		).toBeVisible();

		const reminder = externalPage.getByRole('dialog', {
			name: 'Activity Update Required',
			exact: true,
		});
		await expect(reminder).toBeVisible();
		await reminder
			.getByRole('button', { name: 'Remind Later', exact: true })
			.click();
		await expect(reminder).toBeHidden();

		const monthControl = externalPage.getByLabel('Month', { exact: true });
		await monthControl.fill(month);
		await externalPage
			.getByRole('button', { name: 'Add', exact: true })
			.click();
		const editor = externalPage.getByRole('form', {
			name: 'Work Period editor',
			exact: true,
		});
		await expect(editor).toBeVisible();

		await editor.getByLabel('Project', { exact: true }).selectOption({
			label: `${fixture.project.code} – ${fixture.project.name}`,
		});
		const disciplineSelect = editor.getByLabel('Discipline', { exact: true });
		await expect(disciplineSelect).toContainText(
			fixture.catalog.discipline.name
		);
		await disciplineSelect.selectOption(fixture.catalog.discipline.id);
		const activitySelect = editor.getByLabel('Activity', { exact: true });
		await expect(activitySelect).toContainText(fixture.catalog.activity.name);
		await activitySelect.selectOption(fixture.catalog.activity.id);
		const subActivitySelect = editor.getByLabel('Sub Activity', {
			exact: true,
		});
		await expect(subActivitySelect).toContainText(
			fixture.catalog.subActivity.name
		);
		await subActivitySelect.selectOption(fixture.catalog.subActivity.id);

		const workDate = editor.getByLabel('Work Date (IST)', { exact: true });
		await workDate.fill(selfDate);
		await expect(workDate).toHaveValue(selfDate);
		await pickPeriodTime(
			externalPage,
			editor,
			'Start Period',
			selfStart.slice(11)
		);
		await pickPeriodTime(externalPage, editor, 'End Period', selfEnd.slice(11));
		await editor.getByLabel('Quantity', { exact: true }).fill('1');
		await editor
			.getByLabel('Status', { exact: true })
			.selectOption('Completed');
		await editor
			.getByRole('textbox', { name: 'Activity Description', exact: true })
			.fill(selfRemarks);

		const selfSavePromise = externalPage.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname === '/api/work-periods'
		);
		await externalPage
			.getByRole('button', { name: 'Save Work Period', exact: true })
			.click();
		const selfSaveResponse = await selfSavePromise;
		expect(selfSaveResponse.status()).toBe(200);
		const selfSaveBody = await selfSaveResponse.json();
		expect(selfSaveBody).toMatchObject({
			success: true,
			affected_rows: 1,
		});
		const selfPeriodId = String(selfSaveBody.data.id);
		await expect(
			activityTable.getByRole('row').filter({ hasText: selfRemarks })
		).toBeVisible();

		let periods = await readExternalWorkPeriods(db, {
			externalUserId: fixture.external.userId,
			assignmentId: fixture.assignmentId,
		});
		expect(periods).toHaveLength(1);
		expect(periods[0]).toMatchObject({
			id: selfPeriodId,
			assignmentId: fixture.assignmentId,
			employeeId: null,
			externalUserId: fixture.external.userId,
			startMs: istMs(selfDate, selfStart.slice(11)),
			endMs: istMs(selfDate, selfEnd.slice(11)),
			quantity: 1,
			dateCompleted: selfDate,
			remarks: selfRemarks,
		});
		// SQL shows the self-service save reused the pre-patch assignment row
		// (no duplicate) and backfilled its catalog identity.
		const afterSelf = await readExternalTeamMemberState(db, {
			userId: fixture.external.userId,
			projectId: fixture.project.id,
			assignmentId: fixture.assignmentId,
		});
		expect(afterSelf.assignmentCount).toBe(1);
		expect(afterSelf.assignment).toMatchObject({
			id: fixture.assignmentId,
			activityId: fixture.catalog.activity.id,
			catalogActivityId: fixture.catalog.activity.id,
			catalogSubActivityId: fixture.catalog.subActivity.id,
			employeeId: null,
			dailyEntries: [{ date: selfDate, hours: 1.5 }],
		});
		expect(afterSelf.workPeriods.map((period) => period.id)).toEqual([
			selfPeriodId,
		]);

		// Team membership grants activity participation, not workspace access.
		// The API refuses the workspace reads explicitly, and the real pages
		// render the denial paragraph (never just the Next dev overlay).
		const workspaceDenials = await externalPage.evaluate(
			async (projectId: number) => {
				const paths = [
					`/api/projects/${projectId}`,
					`/api/projects/${projectId}/detail`,
					`/api/projects/${projectId}/work-logs`,
				];
				return Promise.all(
					paths.map(async (path) => {
						const response = await fetch(path, { credentials: 'include' });
						return {
							path,
							status: response.status,
							body: await response.json(),
						};
					})
				);
			},
			fixture.project.id
		);
		for (const denial of workspaceDenials) {
			expect(denial.status, denial.path).toBe(403);
			expect(denial.body, denial.path).toEqual({
				success: false,
				error: 'You do not have permission to access this project',
			});
		}

		await externalPage.goto(`/projects/${fixture.project.id}`);
		await expect(
			externalPage.getByRole('paragraph').filter({
				hasText: /You do not have permission to access this project/,
			})
		).toBeVisible();
		await expect(
			externalPage.getByRole('heading', {
				name: 'Project Overview',
				exact: true,
			})
		).toHaveCount(0);
		await externalPage.goto(`/projects/${fixture.project.id}/edit`);
		await expect(
			externalPage.getByRole('heading', {
				name: 'Unable to load project',
				exact: true,
			})
		).toBeVisible();
		await expect(
			externalPage.getByRole('paragraph').filter({
				hasText: /You do not have permission to access this project/,
			})
		).toBeVisible();

		// ── Project Lead: backfill and correct a manager Work Period ──
		await page.goto(`/projects/${fixture.project.id}/edit`);
		await expect(
			page.getByRole('heading', { name: 'Edit Project', exact: true })
		).toBeVisible();
		await page
			.getByRole('navigation', { name: 'Project sections' })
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
		const assignmentOption = assignmentSelect.locator(
			`option[value="${fixture.assignmentId}"]`
		);
		await expect(assignmentOption).toHaveText(
			`${fixture.external.name} (External · ${fixture.vendor.name}) — ${fixture.catalog.activity.name} / ${fixture.catalog.subActivity.name}`
		);
		await assignmentSelect.selectOption(fixture.assignmentId);

		await workPeriods
			.getByLabel('Start (IST)', { exact: true })
			.fill(managerStart);
		await workPeriods.getByLabel('End (IST)', { exact: true }).fill(managerEnd);
		await workPeriods.getByLabel('Quantity', { exact: true }).fill('1');
		await expect(
			workPeriods.getByLabel('Date Completed', { exact: true })
		).toHaveValue(managerDate);
		await workPeriods
			.getByLabel('Remarks', { exact: true })
			.fill(managerRemarks);

		const managerCreatePromise = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname === '/api/work-periods'
		);
		await workPeriods
			.getByRole('button', { name: 'Add work period', exact: true })
			.click();
		const managerCreateResponse = await managerCreatePromise;
		expect(managerCreateResponse.status()).toBe(200);
		const managerCreateBody = await managerCreateResponse.json();
		expect(managerCreateBody).toMatchObject({
			success: true,
			affected_rows: 1,
		});
		const managerPeriodId = String(managerCreateBody.data.id);
		await expect(
			workPeriods.getByText('Work period added.', { exact: true })
		).toBeVisible();

		const managerRow = workPeriods
			.getByRole('row')
			.filter({ hasText: managerRemarks });
		await expect(managerRow).toBeVisible();
		await expect(managerRow).toContainText(fixture.external.name);
		await expect(managerRow).toContainText(`External · ${fixture.vendor.name}`);

		periods = await readExternalWorkPeriods(db, {
			externalUserId: fixture.external.userId,
			assignmentId: fixture.assignmentId,
		});
		expect(periods).toHaveLength(2);
		expect(
			periods.find((period) => period.id === managerPeriodId)
		).toMatchObject({
			id: managerPeriodId,
			assignmentId: fixture.assignmentId,
			employeeId: null,
			externalUserId: fixture.external.userId,
			startMs: istMs(managerDate, '09:00'),
			endMs: istMs(managerDate, '10:00'),
			quantity: 1,
			dateCompleted: managerDate,
			remarks: managerRemarks,
		});

		// Correct the manager Work Period: same row, same worker, new end and
		// hours.
		await workPeriods
			.getByRole('button', {
				name: `Edit work period for ${fixture.external.name} starting ${managerStart}`,
				exact: true,
			})
			.click();
		await expect(
			workPeriods.getByLabel('Start (IST)', { exact: true })
		).toHaveValue(managerStart);
		await workPeriods
			.getByLabel('End (IST)', { exact: true })
			.fill(correctedEnd);
		await workPeriods.getByLabel('Quantity', { exact: true }).fill('2');
		await workPeriods
			.getByLabel('Remarks', { exact: true })
			.fill(correctedRemarks);
		const managerUpdatePromise = page.waitForResponse(
			(response) =>
				response.request().method() === 'PUT' &&
				new URL(response.url()).pathname === '/api/work-periods'
		);
		await workPeriods
			.getByRole('button', { name: 'Save changes', exact: true })
			.click();
		const managerUpdateResponse = await managerUpdatePromise;
		expect(managerUpdateResponse.status()).toBe(200);
		const managerUpdateBody = await managerUpdateResponse.json();
		expect(managerUpdateBody).toMatchObject({
			success: true,
			affected_rows: 1,
		});
		expect(String(managerUpdateBody.data.id)).toBe(managerPeriodId);
		await expect(
			workPeriods.getByText('Work period updated.', { exact: true })
		).toBeVisible();
		await expect(
			workPeriods.getByRole('row').filter({ hasText: correctedRemarks })
		).toBeVisible();

		periods = await readExternalWorkPeriods(db, {
			externalUserId: fixture.external.userId,
			assignmentId: fixture.assignmentId,
		});
		expect(periods).toHaveLength(2);
		expect(periods.find((period) => period.id === selfPeriodId)).toMatchObject({
			startMs: istMs(selfDate, '09:00'),
			endMs: istMs(selfDate, '10:30'),
			quantity: 1,
			dateCompleted: selfDate,
			remarks: selfRemarks,
		});
		expect(
			periods.find((period) => period.id === managerPeriodId)
		).toMatchObject({
			id: managerPeriodId,
			assignmentId: fixture.assignmentId,
			employeeId: null,
			externalUserId: fixture.external.userId,
			startMs: istMs(managerDate, '09:00'),
			endMs: istMs(managerDate, '11:00'),
			quantity: 2,
			dateCompleted: managerDate,
			remarks: correctedRemarks,
		});

		// Project effort view includes the External Team Member's hours. Open the
		// real Project Activity tab from the Project sections navigation: the
		// view page ignores a ?tab=project_activity deep link while rights load.
		await page.goto(`/projects/${fixture.project.id}`);
		await expect(
			page.getByRole('heading', { name: 'Project Overview', exact: true })
		).toBeVisible();
		await page
			.getByRole('navigation', { name: 'Project sections' })
			.getByRole('tab', { name: 'Project Activity', exact: true })
			.click();
		await expect(
			page.getByRole('heading', {
				name: 'Day-wise User Activity',
				exact: true,
			})
		).toBeVisible();
		const externalAccordion = page
			.getByRole('button')
			.filter({ hasText: fixture.external.name });
		await expect(externalAccordion).toBeVisible();
		await expect(
			externalAccordion.getByText('External', { exact: true })
		).toBeVisible();
		await expect(
			externalAccordion.getByText(fixture.vendor.name, { exact: true })
		).toBeVisible();
		await expect(externalAccordion).toContainText('2 logs');
		await expect(externalAccordion).toContainText('3h 30m total');
		await expect(externalAccordion).toContainText('2 days');

		// Both logged days are present: the newest opens by default, and the
		// older day expands to reveal its corrected log entry.
		const externalCard = externalAccordion.locator('xpath=..');
		await expect(
			externalCard.getByText(selfRemarks, { exact: true })
		).toBeVisible();
		const olderDayToggle = externalCard
			.getByRole('button')
			.filter({ hasText: /\b2h\b/ });
		await expect(olderDayToggle).toHaveCount(1);
		await olderDayToggle.click();
		await expect(
			externalCard.getByText(correctedRemarks, { exact: true })
		).toBeVisible();
		await expect(
			externalCard.getByText('1h 30m', { exact: true }).first()
		).toBeVisible();
		await expect(
			externalCard.getByText('2h', { exact: true }).first()
		).toBeVisible();

		// ── Reporting user: admin Timesheet Report for the External member ──
		reporterContext = await browser.newContext();
		const reporterPage = await reporterContext.newPage();
		reporterPage.setDefaultNavigationTimeout(60_000);
		await signInThroughUi(reporterPage, {
			username: fixture.reporter.username,
			password: fixture.reporter.password,
		});
		await reporterPage.goto('/reports/timesheet-report');
		await expect(
			reporterPage.getByRole('heading', {
				name: 'Monthly Time Sheet',
				exact: true,
			})
		).toBeVisible();
		await expect(
			reporterPage.getByText('Access Denied', { exact: true })
		).toHaveCount(0);

		const subjectSelect = reporterPage.getByRole('button', {
			name: 'Employee',
			exact: true,
		});
		await subjectSelect.click();
		await reporterPage
			.getByPlaceholder('Search...', { exact: true })
			.fill(fixture.external.name);
		const reporterExternalOption = reporterPage.getByRole('button', {
			name: externalOptionLabel,
			exact: true,
		});
		await expect(reporterExternalOption).toBeVisible();
		await reporterExternalOption.click();
		await expect(subjectSelect).toContainText(externalOptionLabel);

		const reporterMonthSelect = reporterPage.getByRole('button', {
			name: 'Month',
			exact: true,
		});
		await reporterMonthSelect.click();
		await reporterPage
			.getByPlaceholder('Search...', { exact: true })
			.fill(targetMonthLabel);
		await reporterPage
			.getByRole('button', { name: targetMonthLabel, exact: true })
			.click();
		await expect(reporterMonthSelect).toContainText(targetMonthLabel);

		const gridRegion = reporterPage.getByRole('region', {
			name: 'Monthly timesheet grid',
			exact: true,
		});
		await expect(gridRegion).toBeVisible();
		await expect(
			gridRegion.getByText('Member Type', { exact: true })
		).toBeVisible();
		await expect(
			gridRegion.getByText('Member Name', { exact: true })
		).toBeVisible();
		await expect(gridRegion.getByText('Vendor', { exact: true })).toBeVisible();
		await expect(
			gridRegion.getByText('Team Role', { exact: true })
		).toBeVisible();
		await expect(
			gridRegion.getByText('Employee Code', { exact: true })
		).toHaveCount(0);
		await expect(
			gridRegion.getByText('External', { exact: true })
		).toBeVisible();
		await expect(
			gridRegion.getByText('External Team Member', { exact: true })
		).toBeVisible();
		await expect(
			gridRegion.getByText(fixture.vendor.name, { exact: true })
		).toBeVisible();
		await expect(
			gridRegion.getByText(fixture.external.name, { exact: true }).first()
		).toBeVisible();

		const table = gridRegion.getByRole('table');
		await expect(table.getByRole('caption')).toContainText(
			fixture.external.name
		);
		await expect(table.getByRole('caption')).toContainText(fixture.vendor.name);
		const projectRow = table
			.getByRole('row')
			.filter({ hasText: fixture.project.code })
			.filter({ hasText: fixture.catalog.activity.name })
			.first();
		await expect(projectRow).toBeVisible();
		const projectCells = projectRow.getByRole('cell');
		for (const [day, clock] of targetMonthDayClocks) {
			await expect(projectCells.nth(3 + day - 1)).toHaveText(clock);
		}
		await expect(projectCells.last()).toHaveText(targetTotalClock);

		await expectHourRow(
			table,
			'Regular Hours',
			targetMonthDayClocks,
			targetTotalClock
		);
		await expectHourRow(table, 'Overtime Hours', new Map(), '0:00:00');
		await expectHourRow(
			table,
			'Total Daily Man-Hours',
			targetMonthDayClocks,
			targetTotalClock
		);
		await expect(
			table
				.getByRole('row')
				.filter({ hasText: 'Total Monthly Hours' })
				.getByRole('cell')
				.last()
		).toHaveText(targetTotalClock);

		await expect(
			gridRegion.getByText('Worked Days: 2', { exact: true })
		).toBeVisible();
		await expect(
			gridRegion.getByText('Project Hours: 3.5', { exact: true })
		).toBeVisible();
		await expect(gridRegion.getByText(/Absent|Leave|Weekly Off/i)).toHaveCount(
			0
		);

		// ── Independent SQL readback of the stored membership and ownership ──
		const stored = await readExternalTeamMemberState(db, {
			userId: fixture.external.userId,
			projectId: fixture.project.id,
			assignmentId: fixture.assignmentId,
		});
		expect(stored.account).toMatchObject({
			userId: fixture.external.userId,
			fullName: fixture.external.name,
			email: fixture.external.email,
			employeeId: null,
			vendorId: fixture.vendor.id,
			vendorName: fixture.vendor.name,
			accountType: 'vendor',
			isActive: 1,
			status: 'active',
		});
		const storedExternalMember = stored.projectTeam.find(
			(entry) =>
				String(entry.user_id ?? entry.id) === String(fixture.external.userId)
		);
		expect(storedExternalMember).toMatchObject({
			member_kind: 'external',
			role: 'Team Member',
			vendor_name: fixture.vendor.name,
		});
		expect(storedExternalMember?.employee_id ?? null).toBeNull();
		expect(String(storedExternalMember?.vendor_id)).toBe(
			String(fixture.vendor.id)
		);
		const storedInternalMember = stored.projectTeam.find(
			(entry) =>
				String(entry.user_id ?? entry.id) ===
				String(fixture.internalEmployee.userId)
		);
		expect(storedInternalMember?.member_kind).toBe('employee');
		expect(Number(storedInternalMember?.employee_id)).toBe(
			fixture.internalEmployee.employeeId
		);
		expect(storedInternalMember?.vendor_id ?? null).toBeNull();

		expect(stored.assignment).not.toBeNull();
		expect(stored.assignment?.userId).toBe(fixture.external.userId);
		expect(stored.assignment?.employeeId).toBeNull();
		expect(stored.assignment?.projectId).toBe(fixture.project.id);
		expect(stored.assignment?.totalHours).toBe(3.5);
		expect(stored.assignmentCount).toBe(1);
		expect(stored.assignment?.activityId).toBe(fixture.catalog.activity.id);
		expect(stored.assignment?.catalogActivityId).toBe(
			fixture.catalog.activity.id
		);
		expect(stored.assignment?.catalogSubActivityId).toBe(
			fixture.catalog.subActivity.id
		);
		expect(stored.assignment?.dailyEntries).toEqual(
			expect.arrayContaining([
				{ date: selfDate, hours: 1.5 },
				{ date: managerDate, hours: 2 },
			])
		);
		expect(stored.workPeriods).toHaveLength(2);
		expect(stored.workPeriods.map((period) => period.id).sort()).toEqual(
			[selfPeriodId, managerPeriodId].sort()
		);
		expect(
			stored.workPeriods.every(
				(period) =>
					period.employeeId === null &&
					period.externalUserId === fixture.external.userId
			)
		).toBe(true);
	} finally {
		try {
			await externalContext?.close();
		} finally {
			try {
				await reporterContext?.close();
			} finally {
				await fixture.dispose();
			}
		}
	}
});
