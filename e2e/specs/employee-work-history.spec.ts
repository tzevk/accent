import type {
	APIRequestContext,
	APIResponse,
	Response,
} from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	readDeletedActivityEntries,
	readEmployeeTimeState,
	readWorkPeriods,
	seedEmployeeWorkPeriodFixture,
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
		throw new Error('[employee-work-history] mutation returned no id');
	}
	return id;
}

// Actor: the Employee who owns both historical entries, signed in normally.
// Starting state: one manager-recorded Work Period and one legacy
// duration-only Daily Activity Entry in the same previous IST week.
// Action: inspect both grey Edit controls and their guidance, delete both
// through the dashboard, and reopen the same week.
// Proof: the week is empty after reload, the active rows are gone, and MariaDB
// retains each original in deleted_project_activity_entries.
test('previous week shows historical Daily Activity Entries and Work Periods', async ({
	page,
	request,
	db,
	namespace,
}) => {
	const seeded = await seedEmployeeWorkPeriodFixture(db, namespace, 'previous');
	fixture = seeded;
	const date = seeded.legacy.date;
	const remarks = `${namespace} historical Work Period`;
	await signInThroughRequest(request, seeded.manager);
	const workPeriodId = await expectMutation(
		await request.post('/api/work-periods', {
			data: {
				manager: true,
				projectId: seeded.primary.project.id,
				assignmentId: seeded.primary.assignmentId,
				start: `${date}T09:00`,
				end: `${date}T11:00`,
				dateCompleted: date,
				quantity: 0,
				remarks,
			},
		})
	);

	await signInThroughUi(page, seeded.login);
	const table = page.getByRole('table', { name: 'Project activity table' });
	await expect(table.getByText('No work recorded this week.')).toBeVisible();
	const reminder = page.getByRole('dialog', {
		name: 'Activity Update Required',
	});
	await reminder
		.getByRole('button', { name: 'Update Now', exact: true })
		.click();

	const from = page.getByLabel('From', { exact: true });
	const previous = page.getByRole('button', { name: 'Previous week' });
	const initialWeek = await from.inputValue();
	await previous.click();
	await expect(from).not.toHaveValue(initialWeek);
	// If the IST week rolled over during sign-in, the target is two weeks back.
	if ((await from.inputValue()) !== date) await previous.click();
	await expect(from).toHaveValue(date);

	const recorded = table.getByRole('row').filter({ hasText: remarks });
	const legacy = table
		.getByRole('row')
		.filter({ hasText: seeded.secondary.project.code })
		.filter({ hasText: seeded.secondary.name });
	const dateLabel = new Intl.DateTimeFormat('en-IN', {
		day: '2-digit',
		month: 'short',
		year: 'numeric',
		timeZone: 'UTC',
	}).format(new Date(`${date}T00:00:00Z`));
	for (const [row, hours] of [
		[recorded, '2'],
		[legacy, '1.25'],
	] as const) {
		await expect(row.getByRole('cell').nth(6)).toHaveText(hours);
		await expect(
			row.getByRole('cell', { name: dateLabel, exact: true })
		).toBeVisible();
	}
	await expect(
		table
			.getByRole('row')
			.filter({ hasText: 'Total Manhours' })
			.getByRole('cell')
			.nth(1)
	).toHaveText('3.25');

	// Older entries keep a grey, aria-disabled Edit; deletion stays available.
	const workPeriodEdit = recorded.getByRole('button', {
		name: `Edit Work Period for ${seeded.primary.name}`,
		exact: true,
	});
	const legacyEdit = legacy.getByRole('button', {
		name: `Edit Daily Activity Entry for ${seeded.secondary.name}`,
		exact: true,
	});
	const workPeriodDelete = recorded.getByRole('button', {
		name: `Delete Work Period for ${seeded.primary.name}`,
		exact: true,
	});
	const legacyDelete = legacy.getByRole('button', {
		name: `Delete Daily Activity Entry for ${seeded.secondary.name}`,
		exact: true,
	});
	for (const edit of [workPeriodEdit, legacyEdit]) {
		await expect(edit).toBeDisabled();
	}
	// Tab to each Edit button so Chromium applies keyboard focus visibility.
	await expect(workPeriodDelete).toBeEnabled();
	await workPeriodDelete.focus();
	await page.keyboard.press('Shift+Tab');
	await expect(workPeriodEdit).toBeFocused();
	await expect(
		page.getByRole('tooltip').filter({
			hasText:
				'Ask a senior with Project edit access to edit this Work Period.',
		})
	).toBeVisible();
	await expect(legacyDelete).toBeEnabled();
	await legacyDelete.focus();
	await page.keyboard.press('Shift+Tab');
	await expect(legacyEdit).toBeFocused();
	await expect(
		page.getByRole('tooltip').filter({
			hasText: 'Duration-only Daily Activity Entries cannot be edited.',
		})
	).toBeVisible();

	const workPeriodDialog = page.waitForEvent('dialog');
	const workPeriodResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'DELETE' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await Promise.all([
		workPeriodDelete.click(),
		workPeriodDialog.then(async (dialog) => {
			await dialog.accept();
			expect(dialog.type()).toBe('confirm');
			expect(dialog.message()).toContain('Delete this Work Period?');
		}),
	]);
	expect(await expectMutation(await workPeriodResponse)).toBe(workPeriodId);
	await expect(recorded).toHaveCount(0);

	const legacyDialog = page.waitForEvent('dialog');
	const legacyResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'DELETE' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await Promise.all([
		legacyDelete.click(),
		legacyDialog.then(async (dialog) => {
			await dialog.accept();
			expect(dialog.type()).toBe('confirm');
			expect(dialog.message()).toContain('Delete this Daily Activity Entry?');
		}),
	]);
	await expectMutation(await legacyResponse);
	await expect(legacy).toHaveCount(0);

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(table).toBeVisible();
	await expect(from).not.toHaveValue('');
	const reopenedWeek = await from.inputValue();
	if (reopenedWeek !== date) {
		await previous.click();
		if ((await from.inputValue()) !== date) await previous.click();
	}
	await expect(from).toHaveValue(date);
	await expect(table.getByText('No work recorded this week.')).toBeVisible();
	await expect(recorded).toHaveCount(0);
	await expect(legacy).toHaveCount(0);

	// Independent proof: the originals are retained and the active rows are
	// gone, while both Project Activity assignments remain.
	const archived = await readDeletedActivityEntries(db, {
		assignmentIds: [seeded.primary.assignmentId, seeded.secondary.assignmentId],
	});
	expect(archived).toHaveLength(2);
	const archivedPeriod = archived.find((entry) => entry.kind === 'work_period');
	if (!archivedPeriod) {
		throw new Error('[employee-work-history] no retained Work Period');
	}
	expect(archivedPeriod).toMatchObject({
		id: workPeriodId,
		assignmentId: seeded.primary.assignmentId,
		projectId: seeded.primary.project.id,
		userId: seeded.login.userId,
		employeeId: seeded.employee.id,
		deletedBy: seeded.login.userId,
		activityName: seeded.primary.name,
		subActivityName: null,
	});
	const archivedPeriodEntry = archivedPeriod.entry as Record<string, unknown>;
	expect(Number(archivedPeriodEntry.quantity)).toBe(0);
	expect(archivedPeriodEntry).toMatchObject({
		startMs: Date.parse(`${date}T09:00:00+05:30`),
		endMs: Date.parse(`${date}T11:00:00+05:30`),
		dateCompleted: date,
		remarks,
	});
	const archivedLegacy = archived.find(
		(entry) => entry.kind === 'legacy_daily_entry'
	);
	if (!archivedLegacy) {
		throw new Error('[employee-work-history] no retained Daily Activity Entry');
	}
	expect(archivedLegacy).toMatchObject({
		assignmentId: seeded.secondary.assignmentId,
		projectId: seeded.secondary.project.id,
		userId: seeded.login.userId,
		employeeId: seeded.employee.id,
		deletedBy: seeded.login.userId,
		activityName: seeded.secondary.name,
		subActivityName: null,
	});
	expect(archivedLegacy.entry).toMatchObject({ date, hours: 1.25 });

	expect(await readWorkPeriods(db, { employeeId: seeded.employee.id })).toEqual(
		[]
	);
	for (const [activity, project] of [
		[seeded.primary, seeded.primary.project],
		[seeded.secondary, seeded.secondary.project],
	] as const) {
		const state = await readEmployeeTimeState(db, {
			userId: seeded.login.userId,
			projectId: project.id,
			assignmentId: activity.assignmentId,
		});
		expect(state.assignment).not.toBeNull();
		expect(state.assignment?.dailyEntries).toEqual([]);
		expect(state.assignment?.totalHours).toBe(0);
	}
});
