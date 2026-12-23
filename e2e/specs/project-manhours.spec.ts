import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	currentFinancialYear,
	seedProjectManhoursFixture,
	type ProjectManhoursFixture,
	type ProjectManhoursProject,
} from '../fixtures/project-manhours.ts';

let fixture: ProjectManhoursFixture | null = null;

// The owned Next dev server compiles routes on first visit; assertions are not
// weakened, only the surrounding wall-clock budget accommodates that compile.
test.setTimeout(180_000);

test.afterEach(async () => {
	if (fixture === null) return;
	const owned = fixture;
	fixture = null;
	await owned.dispose();
});

async function openReportsDestination(page: Page, name: string): Promise<void> {
	await page
		.getByRole('button', { name: 'Reports', exact: true })
		.filter({ visible: true })
		.first()
		.click();
	await page
		.getByRole('link', { name, exact: true })
		.filter({ visible: true })
		.first()
		.click();
}

/** Column positions come from the rendered header, never a fixed guess. */
function columnIndexes(headers: readonly string[]): Map<string, number> {
	const indexes = new Map<string, number>();
	for (const [position, label] of headers.entries()) {
		indexes.set(label, position);
	}
	return indexes;
}

function rowFor(table: Locator, project: ProjectManhoursProject): Locator {
	return table
		.getByRole('row')
		.filter({ hasText: project.name })
		.filter({ hasText: project.number })
		.first();
}

// Actor: an ordinary user with reports:read and no admin or Project grant.
// Starting state: canonical Work Periods for one Employee and one External
// Team Member on the same Project and month, plus an Employee period in the
// previous month; a second Project has no hours.
// Action: Open Project-wise Manhours from Reports, read the matrix, request
// the API payload, then select an earlier financial year and return.
// Proof: The current year is selected, the seeded month cells and both totals
// render, zero-hour Projects stay out of the table but in the API, an invalid
// year is rejected, and the empty year replaces the rows instead of keeping
// stale totals.
test('reports viewer reads the seeded matrix and switches financial years', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedProjectManhoursFixture(db, namespace);
	const seeded = fixture;
	await signInThroughUi(page, seeded.login);
	await openReportsDestination(page, 'Project-wise Manhours');
	await expect(page).toHaveURL(/\/reports\/project-manhours\/?$/);
	await expect(
		page
			.getByRole('heading', { name: /project-wise manhours/i })
			.filter({ visible: true })
			.first()
	).toBeVisible();

	const yearSelect = page.getByLabel(/financial year/i);
	await expect(yearSelect).toHaveValue(String(currentFinancialYear()));

	const table = page
		.getByRole('table')
		.filter({
			has: page.getByRole('columnheader', { name: seeded.months[0] }),
		})
		.first();
	await expect(table).toBeVisible();

	const headers = (await table.getByRole('columnheader').allTextContents()).map(
		(text) => text.replace(/\s+/g, ' ').trim()
	);
	expect(headers[0]).toContain('Project');
	expect(headers.slice(1, 13)).toEqual([...seeded.months]);
	expect(headers.at(-1)).toContain('Total');
	const indexes = columnIndexes(headers);
	const column = (label: string): number => {
		const index = indexes.get(label);
		expect(index, `column ${label}`).toBeDefined();
		return index as number;
	};

	const workedRow = rowFor(table, seeded.projects.worked);
	await expect(workedRow).toHaveCount(1);
	const workedCells = workedRow.locator('td, th');
	await expect(workedCells.nth(column(seeded.months[0]))).toHaveText('1.25');
	await expect(workedCells.nth(column(seeded.months[1]))).toHaveText('8.50');
	await expect(workedCells.nth(column(seeded.months[2]))).toHaveText(/^[–—-]$/);
	await expect(workedCells.nth(column('Total'))).toHaveText('9.75');

	await expect(
		table.getByText(seeded.projects.zeroActive.name, { exact: true })
	).toHaveCount(0);
	await expect(
		table.getByText(seeded.projects.zeroCompleted.name, { exact: true })
	).toHaveCount(0);

	const totalRow = table.getByRole('row').last();
	await expect(totalRow).toContainText('Total');
	const totalCells = totalRow.locator('td, th');
	await expect(totalCells.nth(column(seeded.months[0]))).toHaveText('1.25');
	await expect(totalCells.nth(column(seeded.months[1]))).toHaveText('8.50');
	await expect(totalCells.nth(column('Total'))).toHaveText('9.75');

	const response = await page.request.get(
		`/api/reports/project-manhours?year=${seeded.year}`
	);
	expect(response.status()).toBe(200);
	const body = (await response.json()) as {
		success: boolean;
		data: {
			year: number;
			months: string[];
			rows: {
				id: number;
				name: string;
				number: string;
				client: string;
				hours: number[];
				total: number;
			}[];
		};
	};
	expect(body.success).toBe(true);
	expect(body.data.year).toBe(seeded.year);
	expect(body.data.months).toEqual([...seeded.months]);
	const apiWorked = body.data.rows.find(
		(row) => row.id === seeded.projects.worked.id
	);
	expect(apiWorked).toBeDefined();
	expect(apiWorked?.name).toBe(seeded.projects.worked.name);
	expect(apiWorked?.number).toBe(seeded.projects.worked.number);
	expect(apiWorked?.client).toBe(seeded.projects.worked.client);
	expect(apiWorked?.hours[0]).toBeCloseTo(1.25, 6);
	expect(apiWorked?.hours[1]).toBeCloseTo(8.5, 6);
	expect(apiWorked?.total).toBeCloseTo(9.75, 6);
	const apiZero = body.data.rows.find(
		(row) => row.id === seeded.projects.zeroActive.id
	);
	expect(apiZero).toBeDefined();
	expect(apiZero?.hours).toEqual(Array.from({ length: 12 }, () => 0));
	expect(apiZero?.total).toBeCloseTo(0, 6);
	const apiCompleted = body.data.rows.find(
		(row) => row.id === seeded.projects.zeroCompleted.id
	);
	expect(apiCompleted).toBeDefined();
	expect(apiCompleted?.total).toBeCloseTo(0, 6);

	const invalid = await page.request.get(
		'/api/reports/project-manhours?year=not-a-year'
	);
	expect(invalid.status()).toBe(400);

	await expect(
		yearSelect.locator(`option[value="${seeded.year - 1}"]`)
	).toHaveCount(1);
	await yearSelect.selectOption(String(seeded.year - 1));
	await expect(
		page
			.getByText(/no .{0,40}(project|hour|data|record|result)/i)
			.filter({ visible: true })
			.first()
	).toBeVisible();
	await expect(rowFor(table, seeded.projects.worked)).toHaveCount(0);
	await expect(table.getByText('9.75', { exact: true })).toHaveCount(0);

	await yearSelect.selectOption(String(seeded.year));
	await expect(rowFor(table, seeded.projects.worked)).toHaveCount(1);
	await expect(table.getByText('9.75', { exact: true }).first()).toBeVisible();
});

// Actor: an ordinary user with no report grant.
// Starting state: The same seeded Projects and Work Periods.
// Action: Open the report URL directly and request the report API.
// Proof: The page shows a denied state instead of the matrix, and the API
// answers 403.
test('a user without a report grant is denied the page and API', async ({
	page,
	db,
	namespace,
}) => {
	fixture = await seedProjectManhoursFixture(db, namespace);
	const seeded = fixture;
	await signInThroughUi(page, seeded.deniedLogin);
	await page.goto('/reports/project-manhours');
	await expect(
		page
			.getByText(
				/access denied|don.t have permission|no permission|not authorized/i
			)
			.filter({ visible: true })
			.first()
	).toBeVisible();
	await expect(page.getByRole('table')).toHaveCount(0);

	const response = await page.request.get(
		`/api/reports/project-manhours?year=${seeded.year}`
	);
	expect(response.status()).toBe(403);
});

// Actor: an anonymous API caller.
// Starting state: No session.
// Action: Request the report API.
// Proof: The server answers 401 with an error, not a report payload.
test('an anonymous report API request is unauthorized', async ({ request }) => {
	const response = await request.get('/api/reports/project-manhours?year=2026');
	expect(response.status()).toBe(401);
	const body = (await response.json()) as {
		success?: boolean;
		error?: string;
		message?: string;
	};
	expect(body.success).toBe(false);
	expect(body.error ?? body.message).toBeTruthy();
});
