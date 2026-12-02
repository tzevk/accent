/**
 * Leave application browser journeys.
 *
 * Four independent outcomes, each with its own disposable applicant/approver
 * pair, owned Employee row, balance and pending application where required:
 * submit, withdraw, approve and reject. Every test signs in once through the
 * real /signin form, so one full attempt of this file makes exactly four
 * anonymous login requests (no wrong-password or relogin attempts).
 * Persistence is proven by reloading the page and independently reading the
 * owned rows through the fixture connection; approval additionally proves the
 * attendance ownership/leave fraction, the capped balance ledger and the
 * refreshed monthly summary.
 *
 * The same signed-in browser session also drives real HTTP review calls for
 * contention and rollback evidence: it never creates an extra login. Those
 * calls start under an independently held row lock, so both requests are
 * queued before the lock is released and the final rows are asserted here
 * rather than trusted from the response.
 */
import { createHash } from 'node:crypto';
import type {
	APIRequestContext,
	APIResponse,
	Page,
	PlaywrightWorkerArgs,
} from '@playwright/test';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import { connectFixtureReader, type E2ERuntime } from '../support/runtime.ts';
import {
	createPendingLeaveApplication,
	readLeaveApplicationById,
	readLeaveApplicationByReason,
	readLeaveApplicationsForUser,
	readLeaveAttendanceForRange,
	readLeaveAttendanceSummary,
	readLeaveBalance,
	seedLeaveWorkflowFixture,
	setLeaveBalanceUsed,
	SUBMITTED_LEAVE,
	type LeaveWorkflowApplication,
	type LeaveWorkflowFixture,
} from '../fixtures/leave-workflows.ts';

// The owned Next dev server compiles the leave pages and routes on first
// visit. Every assertion still waits for its observable result; this only
// bounds compilation time for the four distinct first visits.
test.setTimeout(240_000);
// The app formats dates with en-IN in the browser; pin the zone so a fixed
// calendar date never renders as the previous day on a non-UTC machine.
test.use({ timezoneId: 'UTC' });

const LOCK_WAIT_TIMEOUT_MS = 20_000;
const LOCK_WAIT_POLL_MS = 20;

/** One reviewed pending application used by the contention proof. */
const RACING_REVIEW_DATE = '2031-12-11';
/** A single working Thursday approved as a paid half day. */
const HALF_DAY_DATE = '2031-12-12';
/** Two consecutive working days that overflow to UL after one paid day. */
const UL_RANGE = { startDate: '2031-12-15', endDate: '2031-12-16' } as const;
/** A holiday wedged between two working days becomes a Sandwich extra. */
const UPDATED_PROPOSAL = {
	startDate: '2031-12-17',
	endDate: '2031-12-19',
	holidayDate: '2031-12-18',
} as const;
/** A fresh day used to force a ledger failure after attendance writes. */
const ROLLBACK_DATE = '2031-12-22';

type PlaywrightApi = PlaywrightWorkerArgs['playwright'];

interface OwnedRowLock {
	locker: Connection;
	observer: Connection;
	holderThreadId: number;
}

interface LeaveAudit {
	version?: unknown;
	attendance?: unknown;
	balances?: unknown;
	sandwich?: unknown;
	applied_paid_days?: unknown;
	applied_unpaid_days?: unknown;
}

interface MutationOutcome {
	response: APIResponse;
	status: number;
	body: {
		success?: unknown;
		code?: unknown;
		error?: unknown;
		data?: Record<string, unknown>;
	};
}

function blockThreadId(block: string): number | null {
	const id = Number(/MariaDB thread id (\d+),/.exec(block)?.[1]);
	return Number.isInteger(id) && id > 0 ? id : null;
}

/** Waiting threads whose statement names the exact locked row. */
function rowLockWaitThreads(
	status: unknown,
	table: 'employees' | 'users',
	rowId: number
): number[] {
	const tablePattern = new RegExp(`\\bFROM\\s+\`?${table}\`?\\b`, 'i');
	const idPattern = new RegExp(
		`\\bWHERE\\s+\`?id\`?\\s*=\\s*${rowId}(?:\\D|$)`,
		'i'
	);
	const threads: number[] = [];
	const blocks = String(status ?? '')
		.split('---TRANSACTION ')
		.slice(1);
	for (const block of blocks) {
		const threadId = blockThreadId(block);
		if (threadId === null) continue;
		if (!/(^|\n)LOCK WAIT\b/.test(block)) continue;
		if (!tablePattern.test(block)) continue;
		if (!idPattern.test(block)) continue;
		if (!/\bFOR\s+UPDATE\b/i.test(block)) continue;
		threads.push(threadId);
	}
	return threads;
}

async function holderTransaction(
	observer: Connection,
	holderThreadId: number
): Promise<RowDataPacket | null> {
	const [rows] = await observer.query<RowDataPacket[]>(
		`SELECT trx_id
		   FROM information_schema.INNODB_TRX
		  WHERE trx_mysql_thread_id = ?
		  LIMIT 1`,
		[holderThreadId]
	);
	const row = rows[0];
	return row && Number(row.trx_id) > 0 ? row : null;
}

async function waitForRowLockWaits(
	observer: Connection,
	holderThreadId: number,
	table: 'employees' | 'users',
	rowId: number,
	expectedWaiters: number,
	label: string
): Promise<void> {
	const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
	for (;;) {
		const [rows] = await observer.query<RowDataPacket[]>(
			'SHOW ENGINE INNODB STATUS'
		);
		const waiters = rowLockWaitThreads(rows[0]?.Status, table, rowId);
		if (waiters.length >= expectedWaiters) {
			const holder = await holderTransaction(observer, holderThreadId);
			if (holder) {
				console.log(
					`[leave-workflows] ${label}: holder ${holderThreadId} transaction ${String(holder.trx_id)}; ${table} ${rowId} FOR UPDATE waiters ${waiters.join(', ')}`
				);
				return;
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`[leave-workflows] ${label}: did not observe ${expectedWaiters} ${table} ${rowId} lock wait(s) held by transaction ${holderThreadId}`
			);
		}
		const tick = Promise.withResolvers<void>();
		setTimeout(tick.resolve, LOCK_WAIT_POLL_MS);
		await tick.promise;
	}
}

/** Hold one owned row so both HTTP requests must queue before it is released. */
async function holdRowLock(
	runtime: E2ERuntime,
	table: 'employees' | 'users',
	rowId: number
): Promise<OwnedRowLock> {
	const locker = await connectFixtureReader(runtime);
	const observer = await connectFixtureReader(runtime);
	try {
		await locker.beginTransaction();
		await locker.execute(`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`, [
			rowId,
		]);
		const [rows] = await locker.query<RowDataPacket[]>(
			'SELECT CONNECTION_ID() AS id'
		);
		const holderThreadId = Number(rows[0]?.id);
		if (!Number.isInteger(holderThreadId) || holderThreadId <= 0) {
			throw new Error(
				`[leave-workflows] ${table} contention holder did not report a thread id.`
			);
		}
		return { locker, observer, holderThreadId };
	} catch (error) {
		locker.destroy();
		observer.destroy();
		throw error;
	}
}

async function releaseRowLock(
	lock: OwnedRowLock,
	commit: boolean
): Promise<void> {
	try {
		if (commit) await lock.locker.commit();
		else await lock.locker.rollback();
	} finally {
		lock.locker.destroy();
		lock.observer.destroy();
	}
}

/**
 * Reuse the browser context's real session cookies in plain API contexts.
 * This adds no login: the cookies were created by the test's one UI sign-in.
 */
async function authenticatedClients(
	page: Page,
	runtime: E2ERuntime,
	playwright: PlaywrightApi,
	count: number
): Promise<APIRequestContext[]> {
	const storageState = await page.context().storageState();
	const clients: APIRequestContext[] = [];
	try {
		for (let index = 0; index < count; index += 1) {
			clients.push(
				await playwright.request.newContext({
					baseURL: runtime.baseUrl,
					storageState,
				})
			);
		}
		return clients;
	} catch (error) {
		await Promise.allSettled(clients.map((client) => client.dispose()));
		throw error;
	}
}

function leaveCreatePayload(
	leaveTypeId: number,
	startDate: string,
	endDate: string,
	reason: string
): Record<string, unknown> {
	return {
		leave_type_id: leaveTypeId,
		start_date: startDate,
		end_date: endDate,
		half_day: false,
		reason,
		sandwich_acknowledged_dates: [],
	};
}

function leaveReviewPayload(
	status: 'approved' | 'rejected' | 'pending',
	expectedStatus: 'approved' | 'rejected' | 'pending',
	acknowledgedDates: readonly string[] = [],
	reviewNotes?: string
): Record<string, unknown> {
	return {
		status,
		expected_status: expectedStatus,
		sandwich_acknowledged_dates: [...acknowledgedDates],
		...(reviewNotes === undefined ? {} : { review_notes: reviewNotes }),
	};
}

let fixture: LeaveWorkflowFixture | null = null;

test.beforeEach(async ({ page }) => {
	page.setDefaultNavigationTimeout(60_000);
	await page.setViewportSize({ width: 1440, height: 900 });
});

test.afterEach(async () => {
	const owned = fixture;
	fixture = null;
	if (owned !== null) await owned.cleanup();
});

// Actor: applicant whose custom role grants exactly leaves:read and leaves:create.
// Starting state: linked Employee with a 2031 Privilege Leave ledger row (10 total, 3 used) and no leave applications.
// Action: sign in, open My Leaves, apply for two working days through the real server-preview form, then reload.
// Proof: the authored dates/reason/type, 2 days and pending status survive reload; the database has exactly one pending row with the canonical employee id and a NULL no-extras acknowledgment. The same session then submits the same range twice concurrently and proves one persisted row, plus a holiday range whose server preview excludes the holiday.
test('an applicant submits two working days and the pending request survives a reload', async ({
	page,
	db,
	namespace,
	runtime,
	playwright,
}) => {
	fixture = await seedLeaveWorkflowFixture(db, `${namespace}-submit`);
	const workflow = fixture;
	const applicant = workflow.applicant;
	expect(workflow.seededApplication).toBeNull();
	expect(workflow.leaveType.code).toBe('PL');
	expect(workflow.leaveType.name).toBe('Privilege Leave');
	expect(await readLeaveApplicationsForUser(db, applicant.userId)).toEqual([]);
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 3 });
	const reason = `${SUBMITTED_LEAVE.reasonPrefix} ${workflow.namespace}`;

	await signInThroughUi(page, applicant);

	await page.goto('/user/leaves');
	await expect(
		page.getByRole('heading', { name: 'My Leaves', exact: true })
	).toBeVisible();
	await expect(page.getByText(/No leave applications yet/)).toBeVisible();

	await page
		.getByRole('button', { name: 'Apply for Leave', exact: true })
		.click();
	const dialog = page.getByRole('dialog', { name: 'Apply for Leave' });
	await expect(dialog).toBeVisible();

	const leaveTypeOption = dialog.getByRole('option', {
		name: /^Privilege Leave/,
		includeHidden: true,
	});
	await expect(leaveTypeOption).toBeAttached();
	await dialog
		.getByRole('combobox')
		.selectOption(String(workflow.leaveType.id));
	const dateInputs = dialog.locator('input[type="date"]');
	await expect(dateInputs).toHaveCount(2);
	await dateInputs.nth(0).fill(SUBMITTED_LEAVE.startDate);

	// The form's duration and extra-day warning now come from the server; wait
	// for this exact range's preview instead of trusting a client calculation.
	const previewResponsePromise = page.waitForResponse((response) => {
		const url = new URL(response.url());
		return (
			response.request().method() === 'GET' &&
			url.pathname === '/api/leaves/preview' &&
			url.searchParams.get('start_date') === SUBMITTED_LEAVE.startDate &&
			url.searchParams.get('end_date') === SUBMITTED_LEAVE.endDate
		);
	});
	await dateInputs.nth(1).fill(SUBMITTED_LEAVE.endDate);
	const previewResponse = await previewResponsePromise;
	expect(previewResponse.ok()).toBe(true);
	expect(await previewResponse.json()).toMatchObject({
		success: true,
		data: { duration_days: 2, sandwich_dates: [] },
	});

	await dialog
		.getByPlaceholder('Briefly describe the reason for your leave…')
		.fill(reason);
	await expect(
		dialog.getByText('Duration: 2 days', { exact: true })
	).toBeVisible();

	const createResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' &&
			new URL(response.url()).pathname === '/api/leaves'
	);
	await dialog
		.getByRole('button', { name: 'Submit Application', exact: true })
		.click();

	const created = await createResponse;
	expect(created.ok()).toBe(true);
	const createRequest = created.request().postDataJSON() as Record<
		string,
		unknown
	>;
	expect(createRequest).toMatchObject({ sandwich_acknowledged_dates: [] });
	expect(createRequest).not.toHaveProperty('sandwich_acknowledged_days');
	expect(await created.json()).toMatchObject({
		success: true,
		data: {
			leave_type_id: workflow.leaveType.id,
			employee_id: applicant.employeeId,
			start_date: '2031-12-01',
			end_date: '2031-12-02',
			half_day: false,
			duration_days: 2,
			sandwich_days_count: 0,
			sandwich_acknowledged_dates: [],
			reason,
			status: 'pending',
		},
	});
	await expect(
		page.getByText('Leave application submitted', { exact: true })
	).toBeVisible();
	await expect(dialog).toBeHidden();

	const row = page.getByRole('row').filter({ hasText: reason });
	await expect(row).toBeVisible();
	const cells = row.getByRole('cell');
	await expect(cells).toHaveCount(7);
	await expect(cells.nth(0)).toHaveText('01 Dec 2031 – 02 Dec 2031');
	await expect(cells.nth(1)).toContainText('Privilege Leave');
	await expect(cells.nth(1)).toContainText('Paid');
	await expect(cells.nth(2)).toHaveText('2');
	await expect(cells.nth(3)).toHaveText(reason);
	await expect(cells.nth(4)).toHaveText('pending');
	await expect(cells.nth(5)).toHaveText('—');
	await expect(cells.nth(6)).toContainText('Withdraw');

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Leaves', exact: true })
	).toBeVisible();
	const reloadedRow = page.getByRole('row').filter({ hasText: reason });
	await expect(reloadedRow).toBeVisible();
	await expect(reloadedRow.getByRole('cell').nth(4)).toHaveText('pending');

	const stored = await readLeaveApplicationByReason(
		db,
		applicant.userId,
		reason
	);
	expect(stored).toMatchObject({
		employeeId: applicant.employeeId,
		leaveTypeId: workflow.leaveType.id,
		startDate: '2031-12-01',
		endDate: '2031-12-02',
		halfDay: false,
		durationDays: 2,
		reason,
		status: 'pending',
		reviewedBy: null,
		reviewedAt: null,
		reviewNotes: null,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: null,
		appliedUnpaidDays: null,
		writtenAttendance: null,
		isDelete: 0,
	});
	expect(stored?.id).toBeGreaterThan(0);
	const ownedApplications = await readLeaveApplicationsForUser(
		db,
		applicant.userId
	);
	expect(ownedApplications).toHaveLength(1);
	expect(ownedApplications[0]?.id).toBe(stored?.id);

	// Duplicate submissions from the same real session: hold the account row
	// the create route locks first, start both requests, prove both are queued,
	// then release. Exactly one row may survive and the loser is a 409.
	const duplicateReason = `E2E duplicate pending submission ${workflow.namespace}`;
	const duplicatePayload = leaveCreatePayload(
		workflow.leaveType.id,
		'2031-12-03',
		'2031-12-04',
		duplicateReason
	);
	const clients = await authenticatedClients(page, runtime, playwright, 2);
	const pending: Promise<APIResponse>[] = [];
	let lock: OwnedRowLock | null = null;
	try {
		const heldLock = await holdRowLock(runtime, 'users', applicant.userId);
		lock = heldLock;
		pending.push(clients[0].post('/api/leaves', { data: duplicatePayload }));
		await waitForRowLockWaits(
			heldLock.observer,
			heldLock.holderThreadId,
			'users',
			applicant.userId,
			1,
			'first duplicate submission'
		);
		pending.push(clients[1].post('/api/leaves', { data: duplicatePayload }));
		await waitForRowLockWaits(
			heldLock.observer,
			heldLock.holderThreadId,
			'users',
			applicant.userId,
			2,
			'second duplicate submission'
		);
		await releaseRowLock(heldLock, true);
		lock = null;

		const outcomes = await Promise.all(
			(await Promise.all(pending)).map(async (response) => ({
				response,
				status: response.status(),
				body: (await response.json()) as MutationOutcome['body'],
			}))
		);
		expect(outcomes.filter((outcome) => outcome.response.ok())).toHaveLength(1);
		const duplicateLoser = outcomes.find((outcome) => outcome.status === 409);
		expect(duplicateLoser).toBeTruthy();
		expect(duplicateLoser?.body.success).toBe(false);
		expect(duplicateLoser?.body.code).toBe('leave_overlap');

		const racedRows = (
			await readLeaveApplicationsForUser(db, applicant.userId)
		).filter((application) => application.reason === duplicateReason);
		expect(racedRows).toHaveLength(1);
		expect(racedRows[0]).toMatchObject({
			employeeId: applicant.employeeId,
			startDate: '2031-12-03',
			endDate: '2031-12-04',
			halfDay: false,
			durationDays: 2,
			status: 'pending',
			sandwichAcknowledgedDates: null,
			isDelete: 0,
		});
		expect(
			await readLeaveBalance(
				db,
				applicant.employeeId,
				workflow.leaveType.id,
				2031
			)
		).toEqual({ total: 10, used: 3 });
		expect(
			await readLeaveAttendanceForRange(
				db,
				applicant.employeeId,
				'2031-12-03',
				'2031-12-04'
			)
		).toEqual([]);
	} finally {
		if (lock !== null) await releaseRowLock(lock, false);
		await Promise.allSettled(pending);
		await Promise.all(clients.map((client) => client.dispose()));
	}

	// A non-optional holiday inside the range is excluded by the server
	// preview and by the persisted duration; Dec 5–6 has one billable day and
	// no bracketed off-day, so the acknowledgment stays NULL.
	expect(
		await workflow.addHoliday('E2E holiday exclusion', '2031-12-05')
	).toBeGreaterThan(0);
	const holidayPreview = await page.request.get('/api/leaves/preview', {
		params: {
			start_date: '2031-12-05',
			end_date: '2031-12-06',
			half_day: '0',
		},
	});
	expect(holidayPreview.ok()).toBe(true);
	expect(await holidayPreview.json()).toMatchObject({
		success: true,
		data: { duration_days: 1, sandwich_dates: [] },
	});
	const holidayReason = `E2E holiday range ${workflow.namespace}`;
	const holidayCreate = await page.request.post('/api/leaves', {
		data: leaveCreatePayload(
			workflow.leaveType.id,
			'2031-12-05',
			'2031-12-06',
			holidayReason
		),
	});
	expect(holidayCreate.ok()).toBe(true);
	expect(await holidayCreate.json()).toMatchObject({
		success: true,
		data: {
			employee_id: applicant.employeeId,
			start_date: '2031-12-05',
			end_date: '2031-12-06',
			duration_days: 1,
			sandwich_days_count: 0,
			sandwich_acknowledged_dates: [],
			status: 'pending',
		},
	});
	expect(
		await readLeaveApplicationByReason(db, applicant.userId, holidayReason)
	).toMatchObject({
		employeeId: applicant.employeeId,
		startDate: '2031-12-05',
		endDate: '2031-12-06',
		durationDays: 1,
		halfDay: false,
		status: 'pending',
		sandwichAcknowledgedDates: null,
	});
});

// Actor: applicant whose custom role grants exactly leaves:read and leaves:create.
// Starting state: one independently seeded pending Privilege Leave application for 10 Dec 2031 with a NULL no-extras acknowledgment.
// Action: sign in, open My Leaves, press Withdraw, cancel the shared confirmation, then reopen it and confirm, then reload.
// Proof: cancel leaves the row pending; confirm deletes it; the row disappears and the empty state appears after reload; the database row stays pending with isDelete=1.
test('an applicant withdraws a seeded pending request and it stays withdrawn after reload', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedLeaveWorkflowFixture(
		db,
		`${namespace}-withdraw`,
		'withdraw'
	);
	const workflow = fixture;
	const seeded = workflow.seededApplication;
	if (seeded === null) {
		throw new Error('[leave-workflows] expected a seeded withdrawal request.');
	}
	expect(seeded.startDate).toBe('2031-12-10');
	expect(seeded.reason).toBe(
		`E2E withdrawal pending request ${workflow.namespace}`
	);
	expect(seeded.employeeId).toBe(workflow.applicant.employeeId);
	const before = await readLeaveApplicationById(db, seeded.id);
	expect(before).toMatchObject({
		employeeId: workflow.applicant.employeeId,
		status: 'pending',
		reviewedBy: null,
		sandwichAcknowledgedDates: null,
		isDelete: 0,
	});

	await signInThroughUi(page, workflow.applicant);

	await page.goto('/user/leaves');
	await expect(
		page.getByRole('heading', { name: 'My Leaves', exact: true })
	).toBeVisible();
	const row = page.getByRole('row').filter({ hasText: seeded.reason });
	await expect(row).toBeVisible();
	await expect(row.getByRole('cell').nth(0)).toHaveText('10 Dec 2031');
	await expect(row.getByRole('cell').nth(4)).toHaveText('pending');
	await expect(row.getByRole('button', { name: 'Withdraw' })).toBeVisible();

	// The shared confirmation replaces the old one-click delete. Cancelling
	// must leave the stored row untouched.
	await row.getByRole('button', { name: 'Withdraw' }).click();
	const dialog = page.getByRole('dialog', {
		name: 'Withdraw Leave Application',
	});
	await expect(dialog).toBeVisible();
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(dialog).toBeHidden();
	expect(await readLeaveApplicationById(db, seeded.id)).toMatchObject({
		status: 'pending',
		isDelete: 0,
	});

	await row.getByRole('button', { name: 'Withdraw' }).click();
	await expect(dialog).toBeVisible();
	const deleteResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'DELETE' &&
			new URL(response.url()).pathname === `/api/leaves/${seeded.id}`
	);
	await dialog
		.getByRole('button', { name: 'Withdraw Application', exact: true })
		.click();

	const deleted = await deleteResponse;
	expect(deleted.ok()).toBe(true);
	expect(await deleted.json()).toMatchObject({
		success: true,
		data: { id: seeded.id },
	});
	await expect(
		page.getByText('Application withdrawn', { exact: true })
	).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(row).toHaveCount(0);

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'My Leaves', exact: true })
	).toBeVisible();
	await expect(page.getByText(/No leave applications yet/)).toBeVisible();
	await expect(
		page.getByRole('row').filter({ hasText: seeded.reason })
	).toHaveCount(0);

	const after = await readLeaveApplicationById(db, seeded.id);
	expect(after).toMatchObject({
		employeeId: workflow.applicant.employeeId,
		status: 'pending',
		reviewedBy: null,
		isDelete: 1,
	});
});

// Actor: approver whose custom role grants exactly leaves:read and leaves:approve.
// Starting state: one independently seeded pending Privilege Leave application for 08 Dec 2031, a NULL acknowledgment and a 2031 ledger of 10 total / 3 used.
// Action: sign in, open Leave Requests, wait for the server preview, approve through its confirmation, then reopen the Approved tab and reload.
// Proof: the approved row names the approver and survives reload; the database stores the reviewer, v3 audit paid/unpaid totals, one owned PL attendance row (leave_days=1), used=4 and the refreshed summary. The same session then proves expected-state contention, explicit Sandwich re-confirmation, paid half-day fractions, UL overflow and full transaction rollback.
test('an approver approves a seeded pending request and attendance plus balance are saved', async ({
	page,
	db,
	namespace,
	runtime,
	playwright,
}) => {
	fixture = await seedLeaveWorkflowFixture(
		db,
		`${namespace}-approve`,
		'approve'
	);
	const workflow = fixture;
	const applicant = workflow.applicant;
	const seeded = workflow.seededApplication;
	if (seeded === null) {
		throw new Error('[leave-workflows] expected a seeded approval request.');
	}
	expect(seeded.startDate).toBe('2031-12-08');
	expect(seeded.employeeId).toBe(applicant.employeeId);
	expect(seeded.reason).toBe(
		`E2E approval pending request ${workflow.namespace}`
	);
	expect(workflow.balance).toEqual({
		year: 2031,
		total: 10,
		used: 3,
		remaining: 7,
	});
	const before = await readLeaveApplicationById(db, seeded.id);
	expect(before).toMatchObject({
		employeeId: applicant.employeeId,
		status: 'pending',
		reviewedBy: null,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: null,
		appliedUnpaidDays: null,
		isDelete: 0,
	});
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 3 });
	expect(
		await readLeaveAttendanceForRange(
			db,
			applicant.employeeId,
			'2031-12-08',
			'2031-12-08'
		)
	).toEqual([]);

	await signInThroughUi(page, workflow.approver);

	await page.goto('/employees/leaves');
	await expect(
		page.getByRole('heading', { name: 'Leave Requests', exact: true })
	).toBeVisible();
	const row = page.getByRole('row').filter({ hasText: seeded.reason });
	await expect(row).toBeVisible();
	const rowCells = row.getByRole('cell');
	await expect(rowCells).toHaveCount(8);
	await expect(rowCells.nth(0)).toHaveText(applicant.username);
	await expect(rowCells.nth(1)).toContainText('Privilege Leave');
	await expect(rowCells.nth(1)).toContainText('Paid');
	await expect(rowCells.nth(2)).toHaveText('08 Dec 2031');
	await expect(rowCells.nth(3)).toHaveText('1');
	await expect(rowCells.nth(4)).toHaveText(seeded.reason);
	await expect(rowCells.nth(5)).toHaveText('pending');
	await expect(rowCells.nth(6)).toHaveText('—');

	// The reviewer dialog always loads the server preview first (even when no
	// extras exist), then sends the exact preview array plus expected_status.
	const approvePreviewPromise = page.waitForResponse((response) => {
		const url = new URL(response.url());
		return (
			response.request().method() === 'GET' &&
			url.pathname === '/api/leaves/preview' &&
			url.searchParams.get('start_date') === '2031-12-08' &&
			url.searchParams.get('end_date') === '2031-12-08'
		);
	});
	await row.getByRole('button', { name: 'Approve' }).click();
	const approvePreview = await approvePreviewPromise;
	expect(approvePreview.ok()).toBe(true);
	expect(await approvePreview.json()).toMatchObject({
		success: true,
		data: { duration_days: 1, sandwich_dates: [] },
	});
	const dialog = page.getByRole('dialog', {
		name: 'Approve Leave Application',
	});
	await expect(dialog).toBeVisible();
	const confirmButton = dialog.getByRole('button', {
		name: 'Approve Application',
		exact: true,
	});
	await expect(confirmButton).toBeEnabled();

	const patchResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'PATCH' &&
			new URL(response.url()).pathname === `/api/leaves/${seeded.id}`
	);
	await confirmButton.click();

	const approved = await patchResponse;
	expect(approved.ok()).toBe(true);
	expect(approved.request().postDataJSON()).toMatchObject({
		status: 'approved',
		expected_status: 'pending',
		sandwich_acknowledged_dates: [],
	});
	expect(await approved.json()).toMatchObject({
		success: true,
		data: {
			id: seeded.id,
			status: 'approved',
			employee_id: applicant.employeeId,
			review_notes: null,
			duration_days: 1,
			sandwich_dates: [],
			sandwich_days_count: 0,
			applied_paid_days: 1,
			applied_unpaid_days: 0,
		},
	});
	await expect(dialog).toBeHidden();
	await expect(page.getByText('Leave approved', { exact: true })).toBeVisible();
	await expect(row).toHaveCount(0);

	await page.getByRole('button', { name: 'Approved', exact: true }).click();
	const approvedRow = page.getByRole('row').filter({ hasText: seeded.reason });
	await expect(approvedRow).toBeVisible();
	await expect(approvedRow.getByRole('cell').nth(5)).toHaveText('approved');
	await expect(approvedRow.getByRole('cell').nth(6)).toHaveText(
		workflow.approver.username
	);

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'Leave Requests', exact: true })
	).toBeVisible();
	await page.getByRole('button', { name: 'Approved', exact: true }).click();
	const reloadedApprovedRow = page
		.getByRole('row')
		.filter({ hasText: seeded.reason });
	await expect(reloadedApprovedRow).toBeVisible();
	await expect(reloadedApprovedRow.getByRole('cell').nth(5)).toHaveText(
		'approved'
	);
	await expect(reloadedApprovedRow.getByRole('cell').nth(6)).toHaveText(
		workflow.approver.username
	);

	const stored = await readLeaveApplicationById(db, seeded.id);
	expect(stored).toMatchObject({
		employeeId: applicant.employeeId,
		status: 'approved',
		reviewedBy: workflow.approver.userId,
		reviewNotes: null,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: 1,
		appliedUnpaidDays: 0,
		isDelete: 0,
	});
	expect(stored?.reviewedAt).not.toBeNull();
	const audit = stored?.writtenAttendance as LeaveAudit | null;
	expect(audit?.version).toBe(3);
	expect(audit?.attendance).toHaveLength(1);
	expect(
		(audit?.attendance as Array<Record<string, unknown>>)[0]
	).toMatchObject({ date: '2031-12-08', prev_status: null, previous: null });
	expect(audit?.applied_paid_days).toBe(1);
	expect(audit?.applied_unpaid_days).toBe(0);

	const attendance = await readLeaveAttendanceForRange(
		db,
		applicant.employeeId,
		seeded.startDate,
		seeded.endDate
	);
	expect(attendance).toHaveLength(1);
	expect(attendance[0]).toMatchObject({
		date: '2031-12-08',
		status: 'PL',
		remarks: `Leave #${seeded.id}`,
		approvedBy: workflow.approver.userId,
		leaveApplicationId: seeded.id,
		leaveDays: 1,
	});
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 4 });
	expect(
		await readLeaveAttendanceSummary(db, applicant.employeeId, '2031-12')
	).toMatchObject({
		employeeId: applicant.employeeId,
		month: '2031-12',
		privilegeLeave: 1,
		lwp: 0,
	});

	// Expected-state contention: two reviewers race the same pending row while
	// the Employee mutex is held elsewhere. Both requests must queue, exactly
	// one may win, and the loser must not write attendance or a second debit.
	const racing = await createPendingLeaveApplication(
		db,
		applicant,
		workflow.leaveType.id,
		{
			startDate: RACING_REVIEW_DATE,
			endDate: RACING_REVIEW_DATE,
			durationDays: 1,
			reason: `E2E racing review ${workflow.namespace}`,
		}
	);
	const reviewPayload = leaveReviewPayload('approved', 'pending');
	const clients = await authenticatedClients(page, runtime, playwright, 2);
	const pending: Promise<APIResponse>[] = [];
	let lock: OwnedRowLock | null = null;
	try {
		const heldLock = await holdRowLock(
			runtime,
			'employees',
			applicant.employeeId
		);
		lock = heldLock;
		pending.push(
			clients[0].patch(`/api/leaves/${racing.id}`, { data: reviewPayload })
		);
		await waitForRowLockWaits(
			heldLock.observer,
			heldLock.holderThreadId,
			'employees',
			applicant.employeeId,
			1,
			'first racing review'
		);
		pending.push(
			clients[1].patch(`/api/leaves/${racing.id}`, { data: reviewPayload })
		);
		await waitForRowLockWaits(
			heldLock.observer,
			heldLock.holderThreadId,
			'employees',
			applicant.employeeId,
			2,
			'second racing review'
		);
		await releaseRowLock(heldLock, true);
		lock = null;

		const outcomes = await Promise.all(
			(await Promise.all(pending)).map(async (response) => ({
				response,
				status: response.status(),
				body: (await response.json()) as MutationOutcome['body'],
			}))
		);
		expect(outcomes.filter((outcome) => outcome.response.ok())).toHaveLength(1);
		const staleLoser = outcomes.find((outcome) => outcome.status === 409);
		expect(staleLoser).toBeTruthy();
		expect(staleLoser?.body.success).toBe(false);
		expect(staleLoser?.body.code).toBe('stale_status');
	} finally {
		if (lock !== null) await releaseRowLock(lock, false);
		await Promise.allSettled(pending);
		await Promise.all(clients.map((client) => client.dispose()));
	}

	const racingStored = await readLeaveApplicationById(db, racing.id);
	expect(racingStored).toMatchObject({
		status: 'approved',
		reviewedBy: workflow.approver.userId,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: 1,
		appliedUnpaidDays: 0,
	});
	const racingAudit = racingStored?.writtenAttendance as LeaveAudit | null;
	expect(racingAudit?.version).toBe(3);
	expect(racingAudit?.applied_paid_days).toBe(1);
	const racingAttendance = await readLeaveAttendanceForRange(
		db,
		applicant.employeeId,
		RACING_REVIEW_DATE,
		RACING_REVIEW_DATE
	);
	expect(racingAttendance).toHaveLength(1);
	expect(racingAttendance[0]).toMatchObject({
		date: RACING_REVIEW_DATE,
		status: 'PL',
		leaveApplicationId: racing.id,
		leaveDays: 1,
	});
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 5 });

	// Paid half day: attendance keeps the paid code and the 0.5 fraction, the
	// ledger consumes exactly 0.5, and the summary counts the fraction.
	const halfDay = await createPendingLeaveApplication(
		db,
		applicant,
		workflow.leaveType.id,
		{
			startDate: HALF_DAY_DATE,
			endDate: HALF_DAY_DATE,
			halfDay: true,
			durationDays: 0.5,
			reason: `E2E paid half day ${workflow.namespace}`,
		}
	);
	const halfDayResponse = await page.request.patch(
		`/api/leaves/${halfDay.id}`,
		{ data: leaveReviewPayload('approved', 'pending') }
	);
	expect(halfDayResponse.ok()).toBe(true);
	const halfDayStored = await readLeaveApplicationById(db, halfDay.id);
	expect(halfDayStored).toMatchObject({
		status: 'approved',
		appliedPaidDays: 0.5,
		appliedUnpaidDays: 0,
	});
	const halfDayAudit = halfDayStored?.writtenAttendance as LeaveAudit | null;
	expect(halfDayAudit?.version).toBe(3);
	expect(halfDayAudit?.applied_paid_days).toBe(0.5);
	expect(halfDayAudit?.applied_unpaid_days).toBe(0);
	const halfDayAttendance = await readLeaveAttendanceForRange(
		db,
		applicant.employeeId,
		HALF_DAY_DATE,
		HALF_DAY_DATE
	);
	expect(halfDayAttendance).toHaveLength(1);
	expect(halfDayAttendance[0]).toMatchObject({
		date: HALF_DAY_DATE,
		status: 'PL',
		leaveApplicationId: halfDay.id,
		leaveDays: 0.5,
	});
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 5.5 });
	expect(
		await readLeaveAttendanceSummary(db, applicant.employeeId, '2031-12')
	).toMatchObject({ privilegeLeave: 2.5, lwp: 0 });

	// Explicit re-confirmation: the request was submitted before the holiday
	// existed, so a stale empty acknowledgment must 409 with the exact new
	// preview and leave no side effects; confirming the exact date approves it.
	expect(
		await workflow.addHoliday(
			'E2E review sandwich holiday',
			UPDATED_PROPOSAL.holidayDate
		)
	).toBeGreaterThan(0);
	const updated = await createPendingLeaveApplication(
		db,
		applicant,
		workflow.leaveType.id,
		{
			startDate: UPDATED_PROPOSAL.startDate,
			endDate: UPDATED_PROPOSAL.endDate,
			durationDays: 2,
			reason: `E2E updated proposal ${workflow.namespace}`,
		}
	);
	const staleAcknowledgment = await page.request.patch(
		`/api/leaves/${updated.id}`,
		{ data: leaveReviewPayload('approved', 'pending', []) }
	);
	expect(staleAcknowledgment.status()).toBe(409);
	const staleBody =
		(await staleAcknowledgment.json()) as MutationOutcome['body'];
	expect(staleBody.success).toBe(false);
	expect(staleBody.code).toBe('sandwich_acknowledgment_required');
	expect(staleBody.data).toMatchObject({
		duration_days: 2,
		sandwich_dates: [UPDATED_PROPOSAL.holidayDate],
		sandwich_days_count: 1,
	});
	expect(await readLeaveApplicationById(db, updated.id)).toMatchObject({
		status: 'pending',
		reviewedBy: null,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: null,
		appliedUnpaidDays: null,
		writtenAttendance: null,
	});
	expect(
		await readLeaveAttendanceForRange(
			db,
			applicant.employeeId,
			UPDATED_PROPOSAL.startDate,
			UPDATED_PROPOSAL.endDate
		)
	).toEqual([]);
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 5.5 });

	const confirmed = await page.request.patch(`/api/leaves/${updated.id}`, {
		data: leaveReviewPayload('approved', 'pending', [
			UPDATED_PROPOSAL.holidayDate,
		]),
	});
	expect(confirmed.ok()).toBe(true);
	expect(await confirmed.json()).toMatchObject({
		success: true,
		data: {
			id: updated.id,
			status: 'approved',
			duration_days: 2,
			sandwich_dates: [UPDATED_PROPOSAL.holidayDate],
			sandwich_days_count: 1,
			applied_paid_days: 3,
			applied_unpaid_days: 0,
		},
	});
	const updatedStored = await readLeaveApplicationById(db, updated.id);
	expect(updatedStored).toMatchObject({
		status: 'approved',
		sandwichAcknowledgedDates: [UPDATED_PROPOSAL.holidayDate],
		appliedPaidDays: 3,
		appliedUnpaidDays: 0,
	});
	const updatedAudit = updatedStored?.writtenAttendance as LeaveAudit | null;
	expect(updatedAudit?.version).toBe(3);
	expect(updatedAudit?.applied_paid_days).toBe(3);
	expect(updatedAudit?.applied_unpaid_days).toBe(0);
	expect(
		(updatedAudit?.sandwich as { dates?: unknown } | undefined)?.dates
	).toEqual([UPDATED_PROPOSAL.holidayDate]);
	const updatedAttendance = await readLeaveAttendanceForRange(
		db,
		applicant.employeeId,
		UPDATED_PROPOSAL.startDate,
		UPDATED_PROPOSAL.endDate
	);
	expect(updatedAttendance.map((entry) => entry.date)).toEqual([
		'2031-12-17',
		'2031-12-18',
		'2031-12-19',
	]);
	for (const entry of updatedAttendance) {
		expect(entry).toMatchObject({
			status: 'PL',
			leaveApplicationId: updated.id,
			leaveDays: 1,
		});
	}
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 8.5 });
	expect(
		await readLeaveAttendanceSummary(db, applicant.employeeId, '2031-12')
	).toMatchObject({ privilegeLeave: 5.5, lwp: 0 });

	// Unpaid overflow: only one paid day remains, so the chronological tail is
	// written as UL with leave_days=1 and counts in the summary's LWP bucket.
	await setLeaveBalanceUsed(
		db,
		applicant.employeeId,
		workflow.leaveType.id,
		2031,
		9
	);
	const unpaid = await createPendingLeaveApplication(
		db,
		applicant,
		workflow.leaveType.id,
		{
			startDate: UL_RANGE.startDate,
			endDate: UL_RANGE.endDate,
			durationDays: 2,
			reason: `E2E UL overflow ${workflow.namespace}`,
		}
	);
	const unpaidResponse = await page.request.patch(`/api/leaves/${unpaid.id}`, {
		data: leaveReviewPayload('approved', 'pending'),
	});
	expect(unpaidResponse.ok()).toBe(true);
	expect(await unpaidResponse.json()).toMatchObject({
		success: true,
		data: {
			id: unpaid.id,
			status: 'approved',
			applied_paid_days: 1,
			applied_unpaid_days: 1,
		},
	});
	const unpaidStored = await readLeaveApplicationById(db, unpaid.id);
	expect(unpaidStored).toMatchObject({
		status: 'approved',
		appliedPaidDays: 1,
		appliedUnpaidDays: 1,
	});
	const unpaidAudit = unpaidStored?.writtenAttendance as LeaveAudit | null;
	expect(unpaidAudit?.version).toBe(3);
	expect(unpaidAudit?.applied_paid_days).toBe(1);
	expect(unpaidAudit?.applied_unpaid_days).toBe(1);
	const unpaidAttendance = await readLeaveAttendanceForRange(
		db,
		applicant.employeeId,
		UL_RANGE.startDate,
		UL_RANGE.endDate
	);
	expect(unpaidAttendance).toHaveLength(2);
	expect(unpaidAttendance[0]).toMatchObject({
		date: UL_RANGE.startDate,
		status: 'PL',
		leaveApplicationId: unpaid.id,
		leaveDays: 1,
	});
	expect(unpaidAttendance[1]).toMatchObject({
		date: UL_RANGE.endDate,
		status: 'UL',
		leaveApplicationId: unpaid.id,
		leaveDays: 1,
	});
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 10 });
	expect(
		await readLeaveAttendanceSummary(db, applicant.employeeId, '2031-12')
	).toMatchObject({ privilegeLeave: 6.5, lwp: 1 });

	// Rollback: the final status UPDATE is rejected by a trigger after the
	// approval has already written attendance rows and deducted the ledger.
	// The transaction must undo all of it, leaving the application pending.
	await setLeaveBalanceUsed(
		db,
		applicant.employeeId,
		workflow.leaveType.id,
		2031,
		9
	);
	const rollback = await createPendingLeaveApplication(
		db,
		applicant,
		workflow.leaveType.id,
		{
			startDate: ROLLBACK_DATE,
			endDate: ROLLBACK_DATE,
			durationDays: 1,
			reason: `E2E rollback evidence ${workflow.namespace}`,
		}
	);
	const triggerName = `LVRL_${createHash('sha256')
		.update(workflow.namespace)
		.digest('hex')
		.slice(0, 20)}`;
	await db.query(`DROP TRIGGER IF EXISTS \`${triggerName}\``);
	await db.query(
		`CREATE TRIGGER \`${triggerName}\`
		 BEFORE UPDATE ON leave_applications
		 FOR EACH ROW
		 BEGIN
		   IF NEW.id = ${rollback.id} THEN
		     SIGNAL SQLSTATE '45000'
		       SET MESSAGE_TEXT = 'E2E leave status rollback';
		   END IF;
		 END`
	);
	try {
		const rollbackResponse = await page.request.patch(
			`/api/leaves/${rollback.id}`,
			{ data: leaveReviewPayload('approved', 'pending') }
		);
		expect(rollbackResponse.status()).toBe(500);
		expect(await rollbackResponse.json()).toMatchObject({ success: false });
	} finally {
		await db.query(`DROP TRIGGER IF EXISTS \`${triggerName}\``);
	}
	expect(await readLeaveApplicationById(db, rollback.id)).toMatchObject({
		status: 'pending',
		reviewedBy: null,
		writtenAttendance: null,
		appliedPaidDays: null,
		appliedUnpaidDays: null,
	});
	expect(
		await readLeaveAttendanceForRange(
			db,
			applicant.employeeId,
			ROLLBACK_DATE,
			ROLLBACK_DATE
		)
	).toEqual([]);
	expect(
		await readLeaveBalance(
			db,
			applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 9 });
	expect(
		await readLeaveAttendanceSummary(db, applicant.employeeId, '2031-12')
	).toMatchObject({ privilegeLeave: 6.5, lwp: 1 });
});

// Actor: approver whose custom role grants exactly leaves:read and leaves:approve.
// Starting state: a separate independently seeded pending Privilege Leave application for 09 Dec 2031, a NULL acknowledgment and a 2031 ledger of 10 total / 3 used.
// Action: sign in, open Leave Requests, reject that row with a required reason, then reopen the Rejected tab and reload.
// Proof: the rejected row and reason survive reload; the database stores reviewer and notes, the exact expected_status transition, but no attendance row/audit and no balance deduction.
test('an approver rejects a separate seeded pending request with a saved reason and no attendance', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedLeaveWorkflowFixture(db, `${namespace}-reject`, 'reject');
	const workflow = fixture;
	const seeded: LeaveWorkflowApplication | null = workflow.seededApplication;
	if (seeded === null) {
		throw new Error('[leave-workflows] expected a seeded rejection request.');
	}
	expect(seeded.startDate).toBe('2031-12-09');
	expect(seeded.employeeId).toBe(workflow.applicant.employeeId);
	expect(seeded.reason).toBe(
		`E2E rejection pending request ${workflow.namespace}`
	);
	const rejectionReason =
		'E2E rejection: staffing coverage is already arranged';
	const before = await readLeaveApplicationById(db, seeded.id);
	expect(before).toMatchObject({
		employeeId: workflow.applicant.employeeId,
		status: 'pending',
		reviewedBy: null,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: null,
		appliedUnpaidDays: null,
		isDelete: 0,
	});
	expect(
		await readLeaveBalance(
			db,
			workflow.applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 3 });

	await signInThroughUi(page, workflow.approver);

	await page.goto('/employees/leaves');
	await expect(
		page.getByRole('heading', { name: 'Leave Requests', exact: true })
	).toBeVisible();
	const row = page.getByRole('row').filter({ hasText: seeded.reason });
	await expect(row).toBeVisible();
	await expect(row.getByRole('cell').nth(2)).toHaveText('09 Dec 2031');
	await expect(row.getByRole('cell').nth(5)).toHaveText('pending');

	await row.getByRole('button', { name: 'Reject' }).click();
	const dialog = page.getByRole('dialog', {
		name: 'Reject Leave Application',
	});
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText(workflow.applicant.username);
	const rejectButton = dialog.getByRole('button', {
		name: 'Reject Application',
	});
	await expect(rejectButton).toBeDisabled();
	await dialog.getByPlaceholder('Reason for rejection…').fill(rejectionReason);
	await expect(rejectButton).toBeEnabled();

	const patchResponse = page.waitForResponse(
		(response) =>
			response.request().method() === 'PATCH' &&
			new URL(response.url()).pathname === `/api/leaves/${seeded.id}`
	);
	await rejectButton.click();

	const rejected = await patchResponse;
	expect(rejected.ok()).toBe(true);
	expect(rejected.request().postDataJSON()).toMatchObject({
		status: 'rejected',
		expected_status: 'pending',
		review_notes: rejectionReason,
	});
	expect(await rejected.json()).toMatchObject({
		success: true,
		data: {
			id: seeded.id,
			status: 'rejected',
			review_notes: rejectionReason,
		},
	});
	await expect(page.getByText('Leave rejected', { exact: true })).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(row).toHaveCount(0);

	await page.getByRole('button', { name: 'Rejected', exact: true }).click();
	const rejectedRow = page.getByRole('row').filter({ hasText: seeded.reason });
	await expect(rejectedRow).toBeVisible();
	const rejectedCells = rejectedRow.getByRole('cell');
	await expect(rejectedCells.nth(4)).toHaveText(seeded.reason);
	await expect(rejectedCells.nth(5)).toHaveText('rejected');
	await expect(rejectedCells.nth(6)).toContainText(workflow.approver.username);
	await expect(rejectedCells.nth(6)).toContainText(rejectionReason);

	await page.reload();
	await expect(
		page.getByRole('heading', { name: 'Leave Requests', exact: true })
	).toBeVisible();
	await page.getByRole('button', { name: 'Rejected', exact: true }).click();
	const reloadedRejectedRow = page
		.getByRole('row')
		.filter({ hasText: seeded.reason });
	await expect(reloadedRejectedRow).toBeVisible();
	await expect(reloadedRejectedRow.getByRole('cell').nth(5)).toHaveText(
		'rejected'
	);
	await expect(reloadedRejectedRow.getByRole('cell').nth(6)).toContainText(
		rejectionReason
	);

	const stored = await readLeaveApplicationById(db, seeded.id);
	expect(stored).toMatchObject({
		employeeId: workflow.applicant.employeeId,
		status: 'rejected',
		reviewedBy: workflow.approver.userId,
		reviewNotes: rejectionReason,
		sandwichAcknowledgedDates: null,
		appliedPaidDays: null,
		appliedUnpaidDays: null,
		writtenAttendance: null,
		isDelete: 0,
	});
	expect(stored?.reviewedAt).not.toBeNull();
	expect(
		await readLeaveAttendanceForRange(
			db,
			workflow.applicant.employeeId,
			seeded.startDate,
			seeded.endDate
		)
	).toEqual([]);
	expect(
		await readLeaveBalance(
			db,
			workflow.applicant.employeeId,
			workflow.leaveType.id,
			2031
		)
	).toEqual({ total: 10, used: 3 });
});
