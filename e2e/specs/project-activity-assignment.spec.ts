import { randomUUID } from 'node:crypto';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	createJourneyUser,
	type JourneyUser,
} from '../fixtures/journey-user.ts';
import {
	readEmployeeTimeState,
	seedEmployeeSelfTimesheetFixture,
} from '../fixtures/employee-time.ts';
import { fitIdentifier } from '../../scripts/e2e/contracts.ts';

/**
 * Actor: an ordinary, non-super-admin manager whose owned role carries exactly
 * `projects:update`, `users:read`, and `settings:read`, with a stored
 * `field_permissions.projectScopes.projects.update` of `all`. The project tab
 * and assignment route grant authority from that project scope; the directory
 * and catalog reads are the only other real permissions the dialog needs.
 *
 * Starting state: a disposable Project owned by the existing employee-time
 * fixture, with one linked Employee on its `project_team` and one existing
 * `user_activity_assignments` row authored by that fixture. A second catalog
 * activity exists under a fixture-owned discipline and is not yet assigned.
 *
 * Action: the manager signs in once through `/signin`, opens the real Project
 * detail page, selects the Project Activity tab, and opens the Assign
 * Activities dialog. The dialog must show the existing assignment before any
 * save. The manager then selects the existing team member, the seeded
 * discipline and catalog activity, and adds the assignment through the form.
 *
 * Proof: the dialog shows both activity rows after the save, and both survive
 * a full page reload followed by reopening the dialog. An independent database
 * read proves the new row belongs to the chosen User Account, carries the
 * canonical live Employee link from `users.employee_id`, and records the
 * manager as `assigned_by`.
 *
 * Sign-in: exactly one real POST /api/login, submitted through the `/signin`
 * form; there is no request-level authentication bypass.
 *
 * The owned Next dev server compiles the Project and assignment routes on
 * first visit; assertions still wait for their observable result.
 */
test.setTimeout(180_000);

const MANAGER_PERMISSIONS = [
	'projects:update',
	'users:read',
	'settings:read',
] as const;

const MANAGER_FIELD_PERMISSIONS = {
	projectScopes: {
		projects: {
			update: 'all',
		},
	},
} as const;

interface CatalogActivity {
	disciplineId: string;
	disciplineName: string;
	activityId: string;
	activityName: string;
}

interface AssignmentProofRow extends RowDataPacket {
	id: string;
	user_id: number | string;
	employee_id: number | string | null;
	activity_id: string | null;
	assigned_by: number | string | null;
	account_employee_id: number | string | null;
	live_employee_id: number | string | null;
}

/**
 * Create the manager with the exact real grants above, then store the project
 * scope on the user row. If the scope write fails the identity is disposed
 * here so a partial fixture never outlives the seed.
 */
async function seedActivityManager(
	db: Connection,
	namespace: string
): Promise<JourneyUser> {
	const manager = await createJourneyUser(
		db,
		`${namespace}-activity-manager`,
		MANAGER_PERMISSIONS
	);
	try {
		await db.execute('UPDATE users SET field_permissions = ? WHERE id = ?', [
			JSON.stringify(MANAGER_FIELD_PERMISSIONS),
			manager.userId,
		]);
	} catch (error) {
		try {
			await manager.dispose();
		} catch {
			// Preserve the seed failure; the owned database is disposable.
		}
		throw error;
	}
	return manager;
}

/**
 * Seed one namespaced discipline with exactly one catalog activity. The
 * activity's zero default manhours make its dialog option label exactly the
 * activity name. A failed second insert removes the first row before rethrow.
 */
async function seedCatalogActivity(
	db: Connection,
	namespace: string
): Promise<CatalogActivity> {
	const disciplineId = randomUUID();
	const disciplineName = fitIdentifier(`${namespace} Assign Discipline`, 100);
	const activityId = randomUUID();
	const activityName = fitIdentifier(
		`${namespace} Assign Catalog Activity`,
		100
	);

	await db.execute(
		`INSERT INTO functions_master (id, function_name, status)
     VALUES (?, ?, 'active')`,
		[disciplineId, disciplineName]
	);
	try {
		await db.execute(
			`INSERT INTO activities_master (
        id, function_id, activity_name, default_manhours
      ) VALUES (?, ?, ?, 0)`,
			[activityId, disciplineId, activityName]
		);
	} catch (error) {
		try {
			await db.execute('DELETE FROM functions_master WHERE id = ?', [
				disciplineId,
			]);
		} catch {
			// Preserve the seed failure; the owned database is disposable.
		}
		throw error;
	}

	return { disciplineId, disciplineName, activityId, activityName };
}

/**
 * Remove only rows this spec can own: the assignment the dialog created under
 * the unique namespaced activity name (its `activity_updates` cascade), then
 * the seeded catalog activity and discipline. Safe when a step never ran.
 */
async function cleanupOwnedActivity(
	db: Connection,
	input: {
		projectId: number;
		activityName: string;
		catalog: CatalogActivity | null;
	}
): Promise<void> {
	await db.execute(
		`DELETE FROM user_activity_assignments
      WHERE project_id = ? AND activity_name = ?`,
		[input.projectId, input.activityName]
	);
	if (input.catalog === null) return;
	await db.execute(
		`DELETE FROM activities_master
      WHERE id = ? AND activity_name = ?`,
		[input.catalog.activityId, input.catalog.activityName]
	);
	await db.execute(
		`DELETE FROM functions_master
      WHERE id = ? AND function_name = ?`,
		[input.catalog.disciplineId, input.catalog.disciplineName]
	);
}

/**
 * Independent read: the new assignment joined to the live User Account and
 * the live Employee row. Matching by the unique activity name and project
 * avoids trusting any response echo.
 */
async function readAssignmentProof(
	db: Connection,
	projectId: number,
	activityName: string
): Promise<AssignmentProofRow[]> {
	const [rows] = await db.execute<AssignmentProofRow[]>(
		`SELECT uaa.id, uaa.user_id, uaa.employee_id, uaa.activity_id,
		        uaa.assigned_by, u.employee_id AS account_employee_id,
		        e.id AS live_employee_id
		   FROM user_activity_assignments uaa
		   JOIN users u ON u.id = uaa.user_id AND u.isDelete = 0
		   LEFT JOIN employees e ON e.id = uaa.employee_id AND e.isDelete = 0
		  WHERE uaa.project_id = ? AND uaa.activity_name = ?`,
		[projectId, activityName]
	);
	return rows;
}

test('a manager assigns a catalog activity and it survives a reload', async ({
	page,
	db,
	namespace,
}) => {
	const fixture = await seedEmployeeSelfTimesheetFixture(db, namespace);
	let manager: JourneyUser | null = null;
	let catalog: CatalogActivity | null = null;
	const plannedActivityName = fitIdentifier(
		`${namespace} Assign Catalog Activity`,
		100
	);

	try {
		manager = await seedActivityManager(db, namespace);
		catalog = await seedCatalogActivity(db, namespace);
		const actor = manager;
		const seededCatalog = catalog;

		// Starting state through the independent fixture reader: the existing
		// row belongs to the linked account and its canonical Employee.
		const starting = await readEmployeeTimeState(db, {
			userId: fixture.login.userId,
			projectId: fixture.project.id,
			assignmentId: fixture.assignmentId,
		});
		expect(starting.assignment?.activityName).toBe(
			fixture.project.activityName
		);
		expect(starting.assignment?.userId).toBe(fixture.login.userId);
		expect(starting.assignment?.employeeId).toBe(fixture.employee.id);

		page.setDefaultNavigationTimeout(60_000);
		await signInThroughUi(page, {
			username: actor.username,
			password: actor.password,
		});

		// Real Project detail page, then the Project Activity tab.
		await page.goto(`/projects/${fixture.project.id}`);
		await expect(
			page.getByRole('heading', { name: 'Project Overview', exact: true })
		).toBeVisible();
		const projectHeader = page.locator('header').filter({
			has: page.getByRole('heading', {
				name: 'Project Overview',
				exact: true,
			}),
		});
		await expect(
			projectHeader.getByText(fixture.project.name, { exact: true })
		).toBeVisible();
		await page
			.getByRole('tab', { name: 'Project Activity', exact: true })
			.click();

		const assignEntry = page.getByRole('button', {
			name: 'Assign Activities',
			exact: true,
		});
		await expect(assignEntry).toBeVisible();

		// Open the real dialog and wait for its own assignment read.
		const firstDialogRead = page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' &&
				url.pathname ===
					`/api/projects/${fixture.project.id}/assign-activities` &&
				response.ok()
			);
		});
		await assignEntry.click();
		await firstDialogRead;

		const dialog = page.getByRole('dialog', {
			name: 'Assign Activities to Team Members',
			exact: true,
		});
		await expect(dialog).toBeVisible();

		// Existing assignment is visible before any save. Scope the row text to
		// the existing-assignment section so catalog options cannot satisfy it.
		const startingHeading = dialog.getByRole('heading', {
			name: 'Assigned Activities (1)',
			exact: true,
		});
		await expect(startingHeading).toBeVisible();
		const startingAssignments = startingHeading.locator('xpath=..');
		await expect(
			startingAssignments.getByText(fixture.project.activityName, {
				exact: true,
			})
		).toBeVisible();

		// The dialog labels are not linked to their controls, so address the
		// real selects by role within the dialog, in form order.
		const memberSelect = dialog.getByRole('combobox').nth(0);
		const memberOption = memberSelect.locator(
			`option[value="${fixture.login.userId}"]`
		);
		await expect(memberOption).toHaveText(fixture.login.username);
		await memberSelect.selectOption(String(fixture.login.userId));

		const disciplineSelect = dialog.getByRole('combobox').nth(1);
		const disciplineOption = disciplineSelect.locator(
			`option[value="${seededCatalog.disciplineId}"]`
		);
		await expect(disciplineOption).toContainText(seededCatalog.disciplineName);
		await disciplineSelect.selectOption(seededCatalog.disciplineId);

		const activitySelect = dialog.getByRole('combobox').nth(2);
		const activityOption = activitySelect.locator(
			`option[value="${seededCatalog.activityId}"]`
		);
		await expect(activityOption).toHaveText(seededCatalog.activityName);
		await activitySelect.selectOption(seededCatalog.activityId);

		const addButton = dialog.getByRole('button', {
			name: 'Add Assignment',
			exact: true,
		});
		await expect(addButton).toBeEnabled();
		const addResponsePromise = page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'POST' &&
				url.pathname === `/api/projects/${fixture.project.id}/assign-activities`
			);
		});
		const refreshAfterAdd = page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' &&
				url.pathname ===
					`/api/projects/${fixture.project.id}/assign-activities` &&
				response.ok()
			);
		});
		await addButton.click();

		const addResponse = await addResponsePromise;
		expect(addResponse.status()).toBe(201);
		const addBody = await addResponse.json();
		expect(addBody.success).toBe(true);
		expect(addBody.assigned).toBe(1);
		const createdAssignmentId: unknown = addBody.data?.assignment_ids?.[0];
		expect(typeof createdAssignmentId).toBe('string');
		await refreshAfterAdd;

		// The dialog reloads its own read and now shows both rows by name.
		const savedHeading = dialog.getByRole('heading', {
			name: 'Assigned Activities (2)',
			exact: true,
		});
		await expect(savedHeading).toBeVisible();
		const savedAssignments = savedHeading.locator('xpath=..');
		await expect(
			savedAssignments.getByText(fixture.project.activityName, {
				exact: true,
			})
		).toBeVisible();
		await expect(
			savedAssignments.getByText(seededCatalog.activityName, {
				exact: true,
			})
		).toBeVisible();

		// Close like a user, reload the whole page, and reopen the dialog.
		await page.keyboard.press('Escape');
		await expect(dialog).toHaveCount(0);
		await page.reload();
		await expect(
			page.getByRole('heading', { name: 'Project Overview', exact: true })
		).toBeVisible();
		await expect(
			page
				.locator('header')
				.filter({
					has: page.getByRole('heading', {
						name: 'Project Overview',
						exact: true,
					}),
				})
				.getByText(fixture.project.name, { exact: true })
		).toBeVisible();
		await page
			.getByRole('tab', { name: 'Project Activity', exact: true })
			.click();

		const reopenedEntry = page.getByRole('button', {
			name: 'Assign Activities',
			exact: true,
		});
		await expect(reopenedEntry).toBeVisible();
		const secondDialogRead = page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' &&
				url.pathname ===
					`/api/projects/${fixture.project.id}/assign-activities` &&
				response.ok()
			);
		});
		await reopenedEntry.click();
		await secondDialogRead;

		const reopenedDialog = page.getByRole('dialog', {
			name: 'Assign Activities to Team Members',
			exact: true,
		});
		await expect(reopenedDialog).toBeVisible();
		const reopenedHeading = reopenedDialog.getByRole('heading', {
			name: 'Assigned Activities (2)',
			exact: true,
		});
		await expect(reopenedHeading).toBeVisible();
		const reopenedAssignments = reopenedHeading.locator('xpath=..');
		await expect(
			reopenedAssignments.getByText(fixture.project.activityName, {
				exact: true,
			})
		).toBeVisible();
		await expect(
			reopenedAssignments.getByText(seededCatalog.activityName, {
				exact: true,
			})
		).toBeVisible();

		// Independent persisted evidence: the chosen User Account, the live
		// canonical Employee link, the catalog activity, and the real manager.
		const rows = await readAssignmentProof(
			db,
			fixture.project.id,
			seededCatalog.activityName
		);
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row.id).toBe(createdAssignmentId);
		expect(Number(row.user_id)).toBe(fixture.employee.linkedUserId);
		expect(Number(row.employee_id)).toBe(fixture.employee.id);
		expect(Number(row.account_employee_id)).toBe(fixture.employee.id);
		expect(Number(row.live_employee_id)).toBe(fixture.employee.id);
		expect(row.activity_id).toBe(seededCatalog.activityId);
		expect(Number(row.assigned_by)).toBe(actor.userId);
	} finally {
		const cleanupFailures: unknown[] = [];
		try {
			await cleanupOwnedActivity(db, {
				projectId: fixture.project.id,
				activityName: catalog?.activityName ?? plannedActivityName,
				catalog,
			});
		} catch (error) {
			cleanupFailures.push(error);
		}
		try {
			await manager?.dispose();
		} catch (error) {
			cleanupFailures.push(error);
		}
		try {
			await fixture.dispose();
		} catch (error) {
			cleanupFailures.push(error);
		}
		if (cleanupFailures.length > 0) {
			throw new AggregateError(
				cleanupFailures,
				'[e2e] project activity assignment fixture cleanup failed'
			);
		}
	}
});
