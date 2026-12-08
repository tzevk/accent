import type {
	APIRequestContext,
	APIResponse,
	Response,
} from '@playwright/test';
import type { Connection, RowDataPacket } from 'mysql2/promise';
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

interface HistoryPageRow {
	kind: 'period' | 'legacy';
	key: string;
	period: { id: string; editable?: boolean; deletable?: boolean } | null;
	assignmentId: string | null;
	entryIndex: number | null;
	revision: string | null;
	deletable?: boolean;
	projectCode: string;
	dateCompleted: string;
	manhours: number;
	quantity: number;
	remarks: string;
}

interface LegacyAssignmentRow extends RowDataPacket {
	actual_hours: number | string | null;
	qty_completed: number | string | null;
	daily_entries: unknown;
}

interface LegacyAssignmentState {
	actualHours: number;
	qtyCompleted: number;
	entries: Record<string, unknown>[];
}

/**
 * Shift one day back inside the same IST month. A legacy entry only ever
 * starts in a past week, so the replacement stays a valid non-future date.
 */
function previousDateInMonth(date: string): string {
	const day = Number(date.slice(8, 10));
	const month = date.slice(0, 7);
	return day > 1
		? `${month}-${String(day - 1).padStart(2, '0')}`
		: `${month}-02`;
}

function decodedDailyEntries(value: unknown): Record<string, unknown>[] {
	const parsed =
		typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
	if (!Array.isArray(parsed)) return [];
	return parsed.filter(
		(entry): entry is Record<string, unknown> =>
			Boolean(entry) && typeof entry === 'object'
	);
}

async function readLegacyAssignment(
	db: Connection,
	assignmentId: string
): Promise<LegacyAssignmentState> {
	const [rows] = await db.execute<LegacyAssignmentRow[]>(
		`SELECT actual_hours, qty_completed, daily_entries
		   FROM user_activity_assignments
		  WHERE id = ?`,
		[assignmentId]
	);
	expect(rows).toHaveLength(1);
	const row = rows[0];
	return {
		actualHours: Number(row.actual_hours),
		qtyCompleted: Number(row.qty_completed),
		entries: decodedDailyEntries(row.daily_entries),
	};
}

interface HistoryPage {
	success: boolean;
	data: {
		rows: HistoryPageRow[];
		totalCount: number;
		totalManhours: number;
		totalQuantity: number;
		nextOffset: number | null;
	};
}

function monthBounds(month: string): { from: string; to: string } {
	const [year, monthNumber] = month.split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return {
		from: `${month}-01`,
		to: `${month}-${String(lastDay).padStart(2, '0')}`,
	};
}

async function readHistoryPage(
	client: APIRequestContext,
	login: TimeLogin,
	input: { offset: number; search?: string }
): Promise<HistoryPage> {
	const params = new URLSearchParams({
		history: '1',
		userId: String(login.userId),
		offset: String(input.offset),
		limit: '1',
		sort: 'added',
		direction: 'desc',
	});
	if (input.search !== undefined) params.set('search', input.search);
	const response = await client.get(`/api/work-periods?${params.toString()}`);
	expect(response.status()).toBe(200);
	const body = (await response.json()) as HistoryPage;
	expect(body.success).toBe(true);
	return body;
}

// Actor: the Employee who owns both historical entries, signed in normally.
// Starting state: one manager-recorded overnight Work Period and one legacy
// duration-only Daily Activity Entry starting in the same previous IST week.
// Action: open the dashboard on all time, page through that history through
// the authenticated API, filter it by month and an exact date, confirm the
// canonical period is editable, edit the duration-only entry through the
// dashboard, reload, then delete both through the dashboard.
// Proof: the API pages are stable and globally totalled, search finds the
// older legacy row, the filters select the recorded month, the edited legacy
// entry and its aggregate persist without double counting, the empty month
// shows no recorded rows or totals while day-off markers remain, and MariaDB
// retains each original in deleted_project_activity_entries with the edited
// legacy values.
test('history edits and deletes historical Daily Activity Entries and Work Periods', async ({
	page,
	request,
	db,
	namespace,
}) => {
	const seeded = await seedEmployeeWorkPeriodFixture(db, namespace, 'previous');
	fixture = seeded;
	const date = seeded.legacy.date;
	const remarks = `${namespace} historical Work Period`;
	const editedDate = previousDateInMonth(date);
	const editedHours = 2.5;
	const editedQuantity = 3;
	const editedRemarks = `${namespace} edited historical Daily Activity Entry`;
	const overnightEndDate = new Date(`${date}T00:00:00Z`);
	overnightEndDate.setUTCDate(overnightEndDate.getUTCDate() + 1);
	const overnightEnd = overnightEndDate.toISOString().slice(0, 10);
	await signInThroughRequest(request, seeded.manager);
	const workPeriodId = await expectMutation(
		await request.post('/api/work-periods', {
			data: {
				manager: true,
				projectId: seeded.primary.project.id,
				assignmentId: seeded.primary.assignmentId,
				start: `${date}T23:00`,
				end: `${overnightEnd}T01:00`,
				dateCompleted: date,
				quantity: 0,
				remarks,
			},
		})
	);

	await signInThroughUi(page, seeded.login);
	const table = page.getByRole('table', { name: 'Project activity table' });
	await expect(table).toBeVisible();
	const recorded = table.getByRole('row').filter({ hasText: remarks });
	const legacy = table
		.getByRole('row')
		.filter({ hasText: seeded.secondary.project.code })
		.filter({ hasText: seeded.secondary.name });
	await expect(recorded).toHaveCount(1);
	await expect(legacy).toHaveCount(1);

	// Independent MariaDB proof through the authenticated history API. Each
	// page is limited to one row, while totals describe both matching records.
	const historyClient = page.context().request;
	const firstPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 0,
	});
	const secondPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 1,
	});
	const repeatedFirstPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 0,
	});
	for (const pageResult of [firstPage, secondPage]) {
		expect(pageResult.data.totalCount).toBe(2);
		expect(pageResult.data.totalManhours).toBeCloseTo(3.25, 6);
		expect(pageResult.data.totalQuantity).toBe(0);
		expect(pageResult.data.rows).toHaveLength(1);
	}
	expect(firstPage.data.nextOffset).toBe(1);
	expect(secondPage.data.nextOffset).toBeNull();
	const firstRow = firstPage.data.rows[0];
	const secondRow = secondPage.data.rows[0];
	expect(firstRow.kind).toBe('period');
	expect(secondRow.kind).toBe('legacy');
	expect([firstRow.kind, secondRow.kind].sort()).toEqual(['legacy', 'period']);
	expect(new Set([firstRow.key, secondRow.key]).size).toBe(2);
	expect(repeatedFirstPage.data.rows[0].key).toBe(firstRow.key);
	const canonicalPageRow = [firstRow, secondRow].find(
		(row) => row.kind === 'period'
	);
	const legacyPageRow = [firstRow, secondRow].find(
		(row) => row.kind === 'legacy'
	);
	expect(canonicalPageRow?.period).toMatchObject({
		id: workPeriodId,
		editable: true,
		deletable: true,
	});
	expect(legacyPageRow?.projectCode).toBe(seeded.secondary.project.code);
	expect(legacyPageRow?.deletable).toBe(true);
	expect(legacyPageRow?.assignmentId).toBe(seeded.secondary.assignmentId);
	expect(legacyPageRow?.entryIndex).toBe(0);
	expect(legacyPageRow?.dateCompleted).toBe(date);
	expect(legacyPageRow?.manhours).toBeCloseTo(1.25, 6);
	expect(legacyPageRow?.quantity).toBe(0);
	expect(legacyPageRow?.remarks).toBe('');
	const legacyEntryIndex = legacyPageRow?.entryIndex;
	const legacyRevision = legacyPageRow?.revision;
	if (
		legacyEntryIndex === null ||
		legacyEntryIndex === undefined ||
		!legacyRevision
	) {
		throw new Error('[employee-work-history] legacy row has no revision');
	}

	// Search runs over every matching record, not only the loaded pages.
	const searchedPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 0,
		search: seeded.secondary.project.code,
	});
	expect(searchedPage.data.totalCount).toBe(1);
	expect(searchedPage.data.totalManhours).toBeCloseTo(1.25, 6);
	expect(searchedPage.data.nextOffset).toBeNull();
	expect(searchedPage.data.rows).toHaveLength(1);
	expect(searchedPage.data.rows[0]).toMatchObject({
		kind: 'legacy',
		key: legacyPageRow?.key,
		projectCode: seeded.secondary.project.code,
	});

	// A mismatched revision must not touch the legacy row. The narrow
	// authorization checks below must also leave the stored Work Period alone.
	const employeeClient = page.context().request;
	const staleEdit = await employeeClient.put('/api/work-periods', {
		data: {
			kind: 'legacy',
			projectId: seeded.secondary.project.id,
			assignmentId: seeded.secondary.assignmentId,
			entryIndex: legacyEntryIndex,
			revision: '0'.repeat(64),
			date: editedDate,
			hours: editedHours,
			qty_done: editedQuantity,
			remarks: editedRemarks,
		},
	});
	expect(staleEdit.status()).toBe(409);
	expect(await staleEdit.json()).toMatchObject({
		success: false,
		code: 'WORK_PERIOD_WRITE_FAILED',
		error: 'The Daily Activity Entry changed. Refresh the list and try again.',
	});
	const staleLegacyState = await readLegacyAssignment(
		db,
		seeded.secondary.assignmentId
	);
	expect(staleLegacyState.entries).toHaveLength(1);
	expect(staleLegacyState.entries[0]).toMatchObject({ date, hours: 1.25 });
	expect(staleLegacyState.actualHours).toBeCloseTo(1.25, 6);
	const startingQtyCompleted = staleLegacyState.qtyCompleted;

	// The Employee owns this Work Period but may not use manager scope, and
	// may not address it through another Project.
	const managerDenied = await employeeClient.put('/api/work-periods', {
		data: {
			id: workPeriodId,
			projectId: seeded.primary.project.id,
			manager: true,
			start: `${date}T22:00`,
			end: `${overnightEnd}T02:00`,
			quantity: 99,
			dateCompleted: date,
			remarks,
		},
	});
	expect(managerDenied.status()).toBe(403);
	expect((await managerDenied.json()).code).toBe('PROJECT_ACCESS_DENIED');
	const projectDenied = await employeeClient.delete('/api/work-periods', {
		data: {
			id: workPeriodId,
			projectId: seeded.secondary.project.id,
			kind: 'period',
		},
	});
	expect(projectDenied.status()).toBe(404);
	expect((await projectDenied.json()).code).toBe('WORK_PERIOD_NOT_FOUND');
	const unchangedPeriods = await readWorkPeriods(db, {
		employeeId: seeded.employee.id,
		assignmentId: seeded.primary.assignmentId,
	});
	expect(unchangedPeriods).toHaveLength(1);
	expect(unchangedPeriods[0]).toMatchObject({
		id: workPeriodId,
		startMs: Date.parse(`${date}T23:00:00+05:30`),
		endMs: Date.parse(`${overnightEnd}T01:00:00+05:30`),
		quantity: 0,
		dateCompleted: date,
		remarks,
	});

	const from = page.getByLabel('From', { exact: true });
	const to = page.getByLabel('To', { exact: true });
	const monthControl = page.getByLabel('Month', { exact: true });
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'Previous week', exact: true })
	).toHaveCount(0);
	await expect(table.getByText(/^No work recorded/)).toHaveCount(0);

	const reminder = page.getByRole('dialog', {
		name: 'Activity Update Required',
	});
	await reminder
		.getByRole('button', { name: 'Update Now', exact: true })
		.click();

	const dateLabel = new Intl.DateTimeFormat('en-IN', {
		day: '2-digit',
		month: 'short',
		year: 'numeric',
		timeZone: 'UTC',
	}).format(new Date(`${date}T00:00:00Z`));
	const overnightEndLabel = new Intl.DateTimeFormat('en-IN', {
		day: '2-digit',
		month: 'short',
		year: 'numeric',
		timeZone: 'UTC',
	}).format(new Date(`${overnightEnd}T00:00:00Z`));
	for (const [row, hours] of [
		[recorded, '2'],
		[legacy, '1.25'],
	] as const) {
		await expect(row.getByRole('cell').nth(6)).toHaveText(hours);
		await expect(
			row.getByRole('cell', { name: dateLabel, exact: true })
		).toBeVisible();
	}
	const total = table.getByRole('row').filter({ hasText: 'Total Manhours' });
	await expect(total.getByRole('cell').nth(1)).toHaveText('3.25');

	// The visible Month control owns the same inclusive From/To dates and
	// filters by the selected month.
	const month = date.slice(0, 7);
	const bounds = monthBounds(month);
	const [year, monthNumber] = month.split('-').map(Number);
	const earlierMonth =
		monthNumber === 1
			? `${year - 1}-12`
			: `${year}-${String(monthNumber - 1).padStart(2, '0')}`;
	const earlierBounds = monthBounds(earlierMonth);
	await monthControl.fill(earlierMonth);
	await expect(from).toHaveValue(earlierBounds.from);
	await expect(to).toHaveValue(earlierBounds.to);
	await expect(recorded).toHaveCount(0);
	await expect(legacy).toHaveCount(0);
	await expect(total).toHaveCount(0);
	await expect(
		table.getByRole('row', { name: 'Sunday', exact: true }).first()
	).toBeVisible();

	await monthControl.fill(month);
	await expect(from).toHaveValue(bounds.from);
	await expect(to).toHaveValue(bounds.to);
	await expect(recorded).toHaveCount(1);
	await expect(legacy).toHaveCount(1);

	// Editing a date switches to a custom range and clears the month value.
	await from.fill(date);
	await to.fill(date);
	await expect(monthControl).toHaveValue('');
	await expect(recorded).toHaveCount(1);
	await expect(legacy).toHaveCount(1);
	// The overnight period keeps its full all-time hours, while the inclusive
	// selected range shows the clipped one-hour overlap as a secondary value.
	await expect(recorded.getByRole('cell').nth(6)).toContainText('2');
	await expect(
		recorded.getByText('Selected: 1', { exact: true })
	).toBeVisible();

	// Clear returns the dashboard to all time.
	await page.getByRole('button', { name: 'Clear', exact: true }).click();
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(recorded).toHaveCount(1);
	await expect(legacy).toHaveCount(1);

	// A canonical historical Work Period is editable under the same ownership
	// and Project Team rules, and the duration-only entry now has an
	// owner-only editor. Both controls are enabled for this Employee.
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
	await expect(workPeriodEdit).toBeEnabled();
	await workPeriodEdit.click();
	const periodEditor = page.getByRole('form', {
		name: 'Work Period editor',
	});
	await expect(periodEditor).toBeVisible();
	await expect(
		periodEditor.getByLabel('Work Date (IST)', { exact: true })
	).toHaveValue(date);
	await expect(
		periodEditor.getByText(overnightEndLabel, { exact: true })
	).toBeVisible();
	await periodEditor
		.getByRole('button', { name: 'Cancel', exact: true })
		.click();
	await expect(
		periodEditor.getByLabel('Work Date (IST)', { exact: true })
	).toHaveCount(0);
	await expect(workPeriodDelete).toBeEnabled();
	await expect(legacyEdit).toBeEnabled();

	await legacyEdit.click();
	const legacyEditor = page.getByRole('form', {
		name: 'Work Period editor',
	});
	await expect(legacyEditor).toBeVisible();
	const entryDate = legacyEditor.getByLabel('Entry Date (IST)', {
		exact: true,
	});
	const hoursField = legacyEditor.getByLabel('Manhours', { exact: true });
	const quantityField = legacyEditor.getByLabel('Quantity', { exact: true });
	const descriptionField = legacyEditor.getByLabel('Activity Description', {
		exact: true,
	});
	await expect(entryDate).toHaveValue(date);
	await expect(hoursField).toHaveValue('1.25');
	await expect(quantityField).toHaveValue('0');
	await expect(descriptionField).toHaveValue('');
	await expect(
		legacyEditor.getByText('No times recorded', { exact: true })
	).toHaveCount(2);

	await entryDate.fill(editedDate);
	await hoursField.fill('2.5');
	await quantityField.fill('3');
	await descriptionField.fill(editedRemarks);

	const legacyPutRequest = page.waitForRequest(
		(request) =>
			request.method() === 'PUT' &&
			new URL(request.url()).pathname === '/api/work-periods'
	);
	const legacyPutResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'PUT' &&
			new URL(response.url()).pathname === '/api/work-periods'
	);
	await legacyEditor
		.getByRole('button', { name: 'Save Work Period', exact: true })
		.click();
	const [savedRequest, savedResponse] = await Promise.all([
		legacyPutRequest,
		legacyPutResponse,
	]);
	const savedBody = savedRequest.postDataJSON() as Record<string, unknown>;
	expect(savedBody).toMatchObject({
		kind: 'legacy',
		projectId: seeded.secondary.project.id,
		assignmentId: seeded.secondary.assignmentId,
		entryIndex: legacyEntryIndex,
		revision: legacyRevision,
		date: editedDate,
		hours: editedHours,
		qty_done: editedQuantity,
		remarks: editedRemarks,
	});
	expect(savedBody.manager ?? false).toBe(false);
	expect('id' in savedBody).toBe(false);
	expect(await expectMutation(savedResponse)).toBe(
		seeded.secondary.assignmentId
	);
	await expect(entryDate).toHaveCount(0);

	const editedDateLabel = new Intl.DateTimeFormat('en-IN', {
		day: '2-digit',
		month: 'short',
		year: 'numeric',
		timeZone: 'UTC',
	}).format(new Date(`${editedDate}T00:00:00Z`));
	await expect(legacy).toHaveCount(1);
	await expect(legacy.getByRole('cell').nth(4)).toContainText(editedRemarks);
	await expect(legacy.getByRole('cell').nth(6)).toHaveText('2.5');
	await expect(legacy.getByRole('cell').nth(7)).toHaveText('3');
	await expect(
		legacy.getByRole('cell', { name: editedDateLabel, exact: true })
	).toBeVisible();
	await expect(total.getByRole('cell').nth(1)).toHaveText('4.5');
	await expect(total.getByRole('cell').nth(2)).toHaveText('3');

	// Reload proves the edit came from storage, not only client cache.
	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Project Activities', exact: true })
	).toBeVisible();
	await expect(table).toBeVisible();
	await expect(legacy).toHaveCount(1);
	await expect(legacy.getByRole('cell').nth(4)).toContainText(editedRemarks);
	await expect(legacy.getByRole('cell').nth(6)).toHaveText('2.5');
	await expect(legacy.getByRole('cell').nth(7)).toHaveText('3');
	await expect(
		legacy.getByRole('cell', { name: editedDateLabel, exact: true })
	).toBeVisible();
	await expect(total.getByRole('cell').nth(1)).toHaveText('4.5');
	await expect(total.getByRole('cell').nth(2)).toHaveText('3');

	// Reopening after the reload proves the editor reads the stored values.
	await legacyEdit.click();
	await expect(entryDate).toHaveValue(editedDate);
	await expect(hoursField).toHaveValue('2.5');
	await expect(quantityField).toHaveValue('3');
	await expect(descriptionField).toHaveValue(editedRemarks);
	await legacyEditor
		.getByRole('button', { name: 'Cancel', exact: true })
		.click();
	await expect(entryDate).toHaveCount(0);

	const editedPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 0,
	});
	expect(editedPage.data.totalCount).toBe(2);
	expect(editedPage.data.totalManhours).toBeCloseTo(4.5, 6);
	expect(editedPage.data.totalQuantity).toBe(3);
	const editedLegacyPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 0,
		search: seeded.secondary.project.code,
	});
	expect(editedLegacyPage.data.totalCount).toBe(1);
	expect(editedLegacyPage.data.totalManhours).toBeCloseTo(editedHours, 6);
	expect(editedLegacyPage.data.totalQuantity).toBe(editedQuantity);
	expect(editedLegacyPage.data.rows).toHaveLength(1);
	expect(editedLegacyPage.data.rows[0]).toMatchObject({
		kind: 'legacy',
		assignmentId: seeded.secondary.assignmentId,
		entryIndex: legacyEntryIndex,
		dateCompleted: editedDate,
		manhours: editedHours,
		quantity: editedQuantity,
		remarks: editedRemarks,
	});
	const persistedLegacy = await readLegacyAssignment(
		db,
		seeded.secondary.assignmentId
	);
	expect(persistedLegacy.entries).toHaveLength(1);
	expect(persistedLegacy.entries[0]).toMatchObject({
		date: editedDate,
		hours: editedHours,
		qty_done: editedQuantity,
		remarks: editedRemarks,
	});
	expect(persistedLegacy.actualHours).toBeCloseTo(editedHours, 6);
	expect(persistedLegacy.qtyCompleted).toBe(
		startingQtyCompleted + editedQuantity
	);
	const editedState = await readEmployeeTimeState(db, {
		userId: seeded.login.userId,
		projectId: seeded.secondary.project.id,
		assignmentId: seeded.secondary.assignmentId,
	});
	expect(editedState.assignment?.dailyEntries).toEqual([
		{ date: editedDate, hours: editedHours },
	]);
	expect(editedState.assignment?.totalHours).toBeCloseTo(editedHours, 6);
	expect(editedState.assignment?.employeeId).toBe(seeded.employee.id);
	expect(editedState.membershipUserIds).toContain(seeded.login.userId);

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
	await expect(from).toHaveValue('');
	await expect(to).toHaveValue('');
	await expect(monthControl).toHaveValue('');
	await expect(
		page.getByRole('button', { name: 'Previous week', exact: true })
	).toHaveCount(0);
	await expect(total).toHaveCount(0);
	await expect(recorded).toHaveCount(0);
	await expect(legacy).toHaveCount(0);
	const emptyPage = await readHistoryPage(historyClient, seeded.login, {
		offset: 0,
	});
	expect(emptyPage.data.totalCount).toBe(0);
	expect(emptyPage.data.totalManhours).toBe(0);
	expect(emptyPage.data.totalQuantity).toBe(0);
	expect(emptyPage.data.rows).toEqual([]);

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
		startMs: Date.parse(`${date}T23:00:00+05:30`),
		endMs: Date.parse(`${overnightEnd}T01:00:00+05:30`),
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
	expect(archivedLegacy.entry).toMatchObject({
		date: editedDate,
		hours: editedHours,
		qty_done: editedQuantity,
		remarks: editedRemarks,
	});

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
	const deletedLegacy = await readLegacyAssignment(
		db,
		seeded.secondary.assignmentId
	);
	expect(deletedLegacy.entries).toEqual([]);
	expect(deletedLegacy.actualHours).toBe(0);
	expect(deletedLegacy.qtyCompleted).toBe(startingQtyCompleted);
});
