import ExcelJS from 'exceljs';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import { readPdfPages } from '../support/pdf.ts';
import {
	currentFinancialYear,
	formatManhours,
	LONG_NAME_TERM,
	seedProjectManhoursDeniedFixture,
	seedProjectManhoursFixture,
	type ProjectManhoursProject,
} from '../fixtures/project-manhours.ts';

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
}, testInfo) => {
	const seeded = await seedProjectManhoursFixture(db, namespace);
	fixture = seeded;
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

	// #536: the detail request returns the same cell by worker identity, and
	// the rendered cell opens exactly that breakdown.
	const detailResponse = await page.request.get(
		`/api/reports/project-manhours/contributors?year=${seeded.year}&projectId=${seeded.projects.worked.id}&month=${seeded.cell.monthIndex}`
	);
	expect(detailResponse.status()).toBe(200);
	const detailBody = (await detailResponse.json()) as {
		success: boolean;
		data: {
			contributors: {
				kind: string;
				id: number;
				name: string;
				hours: number;
			}[];
			total: number;
		};
	};
	expect(detailBody.success).toBe(true);
	expect(detailBody.data.total).toBeCloseTo(seeded.cell.hours, 6);
	expect(detailBody.data.contributors).toHaveLength(
		seeded.cell.contributors.length
	);
	const employeeDetail = detailBody.data.contributors.find(
		(person) => person.kind === 'employee'
	);
	const externalDetail = detailBody.data.contributors.find(
		(person) => person.kind === 'external'
	);
	if (!employeeDetail || !externalDetail) {
		throw new Error('#536: the detail payload must name both worker kinds');
	}
	const seededEmployee = seeded.cell.contributors.find(
		(person) => person.kind === 'employee'
	);
	const seededExternal = seeded.cell.contributors.find(
		(person) => person.kind === 'external'
	);
	expect(employeeDetail.id).toBe(seededEmployee?.employeeId);
	expect(employeeDetail.hours).toBeCloseTo(6.25, 6);
	expect(externalDetail.id).toBe(seededExternal?.userId);
	expect(externalDetail.name).toBe(seededExternal?.name);
	expect(externalDetail.hours).toBeCloseTo(2.25, 6);
	expect(employeeDetail.hours + externalDetail.hours).toBeCloseTo(8.5, 6);

	const invalidDetail = await page.request.get(
		`/api/reports/project-manhours/contributors?year=${seeded.year}&projectId=${seeded.projects.worked.id}&month=12`
	);
	expect(invalidDetail.status()).toBe(400);
	const missingProject = await page.request.get(
		`/api/reports/project-manhours/contributors?year=${seeded.year}&projectId=999999999&month=${seeded.cell.monthIndex}`
	);
	expect(missingProject.status()).toBe(404);

	// A populated cell opens that breakdown from the keyboard, names both
	// worker kinds, and closing returns focus to the cell that opened it.
	const mayCell = workedCells.nth(column(seeded.months[1]));
	const mayTrigger = mayCell.getByRole('button', { name: /8\.50/ });
	await expect(mayTrigger).toBeVisible();
	await mayTrigger.focus();
	await page.keyboard.press('Enter');
	const details = page.getByRole('dialog');
	await expect(details).toBeVisible();
	await expect(details).toContainText(seeded.projects.worked.name);
	await expect(details).toContainText(seeded.cell.monthLabel);
	for (const name of [employeeDetail.name, externalDetail.name]) {
		await expect(details.getByText(name, { exact: true })).toBeVisible();
	}
	await expect(details.getByText('6.25', { exact: true })).toBeVisible();
	await expect(details.getByText('2.25', { exact: true })).toBeVisible();
	const detailTotalRow = details
		.getByRole('rowheader', { name: 'Total' })
		.locator('xpath=ancestor::tr');
	await expect(detailTotalRow).toContainText('8.50');
	await page.keyboard.press('Escape');
	await expect(details).toBeHidden();
	await expect(mayTrigger).toBeFocused();

	await mayTrigger.click();
	await expect(details).toBeVisible();
	await details.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(details).toBeHidden();
	await expect(mayTrigger).toBeFocused();

	const emptyCell = workedCells.nth(column(seeded.months[2]));
	await expect(emptyCell.getByRole('button')).toHaveCount(0);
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

	// #535: filter, sort and keep context while a deliberately busy year
	// scrolls both ways. The busy year is separate from the exact totals above.
	await yearSelect.selectOption(String(seeded.scroll.year));
	const scrollTable = page
		.getByRole('table')
		.filter({
			has: page.getByRole('columnheader', { name: seeded.scroll.months[0] }),
		})
		.first();
	await expect(scrollTable).toBeVisible();

	const search = page.getByLabel('Search Projects');
	const zeroToggle = page.getByLabel('Show zero-hour Projects');
	for (const project of seeded.scroll.zeroProjects) {
		await expect(
			scrollTable.getByText(project.name, { exact: true })
		).toHaveCount(0);
	}
	await expect(
		scrollTable.getByText(seeded.scroll.deletedProject.name, { exact: true })
	).toHaveCount(0);

	// Search by Project number, then read the filtered grand total.
	const target = seeded.scroll.projects[6];
	await search.fill(target.number);
	await expect(scrollTable.locator('tbody tr')).toHaveCount(1);
	await expect(rowFor(scrollTable, target)).toHaveCount(1);
	await expect(
		scrollTable.getByRole('row').last().locator('td, th').last()
	).toHaveText(formatManhours(target.total));

	// Search combines with the zero-hour toggle; deleted Projects never show.
	await search.fill('Scroll Zero');
	await expect(page.getByText('No Projects match your filters.')).toBeVisible();
	await zeroToggle.check();
	for (const project of seeded.scroll.zeroProjects) {
		await expect(
			scrollTable.getByRole('row').filter({ hasText: project.name })
		).toHaveCount(1);
	}
	await expect(
		scrollTable.getByText(seeded.scroll.deletedProject.name, { exact: true })
	).toHaveCount(0);

	// Clearing both filters restores that year's default selection.
	await zeroToggle.uncheck();
	await search.fill('');
	await expect(scrollTable.locator('tbody tr')).toHaveCount(
		seeded.scroll.projects.length
	);

	// Numeric sort on a month, by pointer and then keyboard.
	const monthLabel = seeded.scroll.months[2];
	const monthHeader = scrollTable.getByRole('columnheader', {
		name: monthLabel,
	});
	const readColumn = async (label: string): Promise<number[]> => {
		const headers = (
			await scrollTable.getByRole('columnheader').allTextContents()
		).map((text) => text.replace(/\s+/g, ' ').trim());
		const index = headers.findIndex((text) => text.startsWith(label));
		expect(index, `column ${label}`).toBeGreaterThanOrEqual(0);
		const texts = await scrollTable.evaluate(
			(tableElement, columnIndex) =>
				[...tableElement.querySelectorAll('tbody tr')].map(
					(rowElement) =>
						rowElement.querySelectorAll('td, th')[columnIndex]?.textContent ??
						''
				),
			index
		);
		return texts.map((text) =>
			/^[–—-]$/.test(text.trim()) ? 0 : Number(text)
		);
	};
	const assertSorted = (values: number[], direction: 'asc' | 'desc') => {
		expect(values).toHaveLength(seeded.scroll.projects.length);
		expect(values.some((value) => value > 0)).toBe(true);
		for (let index = 1; index < values.length; index += 1) {
			if (direction === 'asc') {
				expect(values[index]).toBeGreaterThanOrEqual(values[index - 1]);
			} else {
				expect(values[index]).toBeLessThanOrEqual(values[index - 1]);
			}
		}
	};

	await monthHeader.getByRole('button', { name: monthLabel }).click();
	await expect(monthHeader).toHaveAttribute('aria-sort', 'ascending');
	assertSorted(await readColumn(monthLabel), 'asc');

	await monthHeader.getByRole('button', { name: monthLabel }).focus();
	await page.keyboard.press('Enter');
	await expect(monthHeader).toHaveAttribute('aria-sort', 'descending');
	assertSorted(await readColumn(monthLabel), 'desc');

	// The annual total sorts too, and the totals row stays separate.
	const totalHeader = scrollTable.getByRole('columnheader', { name: 'Total' });
	await totalHeader.getByRole('button', { name: 'Total' }).click();
	await expect(totalHeader).toHaveAttribute('aria-sort', 'ascending');
	assertSorted(await readColumn('Total'), 'asc');
	await expect(
		scrollTable.getByRole('rowheader', { name: 'Total' })
	).toHaveCount(1);

	// #537: the workbook repeats this selection, including off-screen rows.
	const byTotal = [...seeded.scroll.projects].sort(
		(left, right) => left.total - right.total
	);
	const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
	await page.getByRole('button', { name: 'Download Excel' }).click();
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toBe(
		`Project_Manhours_${seeded.scroll.year}-${String((seeded.scroll.year + 1) % 100).padStart(2, '0')}.xlsx`
	);
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.readFile(await download.path());
	const sheet = workbook.getWorksheet('Project-wise Manhours');
	if (!sheet) throw new Error('#537: the workbook has no report sheet');
	const sheetRow = (number: number) =>
		Array.from(
			{ length: 15 },
			(_, index) => sheet.getRow(number).getCell(index + 1).value
		);
	expect(sheetRow(4)).toEqual([
		'Project',
		'Project number',
		...seeded.scroll.months,
		'Total',
	]);
	for (const [index, project] of byTotal.entries()) {
		expect(sheetRow(5 + index)).toEqual([
			project.name,
			project.number,
			...project.hours,
			project.total,
		]);
	}
	const sheetTotals = sheetRow(5 + byTotal.length);
	expect(sheetTotals[0]).toBe('Total');
	expect(sheetTotals[14]).toBeCloseTo(
		byTotal.reduce((sum, project) => sum + project.total, 0),
		6
	);

	// Sticky proof: labels, headers, annual totals and the totals row stay
	// inside the scroll region while the body moves under them.
	// A narrow viewport keeps the matrix wider than the scroll region even
	// with overlay scrollbars, so the sticky geometry has a real margin.
	// Only the matrix scrolls sideways; the page itself never does.
	for (const width of [1280, 800]) {
		await page.setViewportSize({ width, height: 720 });
		await expect
			.poll(
				() =>
					page.evaluate(
						() =>
							document.documentElement.scrollWidth -
							document.documentElement.clientWidth
					),
				{ message: `page overflow at ${width}px` }
			)
			.toBeLessThanOrEqual(0);
	}
	const region = page.getByRole('region', {
		name: 'Project-wise Manhours matrix',
	});
	await expect(region).toBeVisible();
	await region.evaluate((element) => {
		element.scrollIntoView({ block: 'center' });
	});
	const metrics = await region.evaluate((element) => ({
		scrollWidth: element.scrollWidth,
		clientWidth: element.clientWidth,
		scrollHeight: element.scrollHeight,
		clientHeight: element.clientHeight,
	}));
	expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
	expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);

	const near = (actual: number | null, expected: number) => {
		expect(actual).not.toBeNull();
		expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(1.5);
	};

	await region.evaluate((element) => {
		element.scrollLeft = element.scrollWidth;
	});
	const horizontal = await region.evaluate((element) => {
		const bounds = element.getBoundingClientRect();
		const headers = [...element.querySelectorAll('thead th')];
		const bodyRow = element.querySelector('tbody tr');
		const rect = (target: Element | null | undefined) =>
			target?.getBoundingClientRect() ?? null;
		return {
			left: bounds.left,
			right: bounds.right,
			projectHeaderLeft: rect(headers[0])?.left ?? null,
			totalHeaderRight: rect(headers[headers.length - 1])?.right ?? null,
			projectCellLeft: rect(bodyRow?.querySelector('th'))?.left ?? null,
			totalCellRight:
				rect(bodyRow?.querySelector('td:last-child'))?.right ?? null,
			firstMonthRight: rect(headers[1])?.right ?? null,
		};
	});
	near(horizontal.projectHeaderLeft, horizontal.left);
	near(horizontal.projectCellLeft, horizontal.left);
	near(horizontal.totalHeaderRight, horizontal.right);
	near(horizontal.totalCellRight, horizontal.right);
	expect(horizontal.firstMonthRight).not.toBeNull();
	expect(horizontal.firstMonthRight as number).toBeLessThan(horizontal.left);

	await region.evaluate((element) => {
		element.scrollTop = element.scrollHeight;
	});
	const vertical = await region.evaluate((element) => {
		const bounds = element.getBoundingClientRect();
		const header = element.querySelector('thead th');
		const footer = element.querySelector('tfoot td:last-child');
		const footerLabel = element.querySelector('tfoot th');
		const hit = (target: Element | null) => {
			if (!target) return null;
			const box = target.getBoundingClientRect();
			const found = document.elementFromPoint(
				box.left + box.width / 2,
				box.top + box.height / 2
			);
			return {
				contains: found !== null && target.contains(found),
				text: target.textContent ?? '',
			};
		};
		return {
			top: bounds.top,
			bottom: bounds.bottom,
			headerTop: header?.getBoundingClientRect().top ?? null,
			footerBottom: footer?.getBoundingClientRect().bottom ?? null,
			headerHit: hit(header),
			footerHit: hit(footer),
			footerLabelHit: hit(footerLabel),
		};
	});
	near(vertical.headerTop, vertical.top);
	near(vertical.footerBottom, vertical.bottom);
	expect(vertical.headerHit?.contains).toBe(true);
	expect(vertical.footerHit?.contains).toBe(true);
	expect(vertical.footerLabelHit?.contains).toBe(true);
	expect(vertical.footerHit?.text).not.toBe('');

	// #538: the printed sheet carries the filtered, sorted matrix across
	// landscape pages, including rows and months the scroll region hides.
	await search.fill(LONG_NAME_TERM);
	await totalHeader.getByRole('button', { name: 'Total' }).click();
	await expect(totalHeader).toHaveAttribute('aria-sort', 'descending');
	await page.evaluate(() => {
		window.print = () => {
			document.documentElement.dataset.printRequested = 'true';
		};
	});
	await page.getByRole('button', { name: 'Print', exact: true }).click();
	await expect(page.locator('html')).toHaveAttribute(
		'data-print-requested',
		'true'
	);
	const printed = seeded.scroll.projects
		.filter((project) => project.name.includes(LONG_NAME_TERM))
		.sort((left, right) => right.total - left.total);
	const pdf = await page.pdf({
		preferCSSPageSize: true,
		printBackground: true,
	});
	await testInfo.attach('project-manhours.pdf', {
		body: pdf,
		contentType: 'application/pdf',
	});
	const pages = await readPdfPages(pdf);
	expect(pages.length).toBeGreaterThan(1);
	for (const [index, sheetPage] of pages.entries()) {
		expect(sheetPage.width, `page ${index + 1}`).toBeGreaterThan(
			sheetPage.height
		);
		expect(sheetPage.left).toBeGreaterThanOrEqual(0);
		expect(sheetPage.right).toBeLessThanOrEqual(sheetPage.width);
		for (const month of seeded.scroll.months) {
			expect(sheetPage.text.replace(/\s+/g, '').toUpperCase()).toContain(
				month.replace(' ', '').toUpperCase()
			);
		}
	}
	const printedText = pages.map((sheetPage) => sheetPage.text).join(' ');
	expect(printedText).toContain(
		`Financial year ${seeded.scroll.year}–${String((seeded.scroll.year + 1) % 100).padStart(2, '0')}`
	);
	// Every long name prints in full, once, in the sorted order.
	const compact = (value: string) => value.replace(/\s+/g, '');
	const compactText = compact(printedText);
	const positions = printed.map((project) => {
		const parts = compactText.split(compact(project.name));
		expect(parts, project.name).toHaveLength(2);
		expect(compactText).toContain(compact(project.number));
		return parts[0].length;
	});
	expect(positions).toEqual([...positions].sort((a, b) => a - b));
	for (const project of seeded.scroll.projects) {
		if (printed.includes(project)) continue;
		expect(compactText).not.toContain(compact(project.name));
	}
	const printedMonthTotals = seeded.scroll.months.map((_, month) =>
		printed.reduce((sum, project) => sum + project.hours[month], 0)
	);
	const footerText = [
		'Total',
		...printedMonthTotals.map((value) =>
			value === 0 ? '—' : formatManhours(value)
		),
		formatManhours(printed.reduce((sum, project) => sum + project.total, 0)),
	].join('');
	expect(compactText.endsWith(footerText)).toBe(true);
	for (const control of ['Search Projects', 'Refresh', 'Download Excel']) {
		expect(printedText).not.toContain(control);
	}

	// Printing leaves the interactive view as it was.
	await expect(search).toHaveValue(LONG_NAME_TERM);
	await expect(totalHeader).toHaveAttribute('aria-sort', 'descending');
	await expect(scrollTable.locator('tbody tr')).toHaveCount(printed.length);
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
	const denied = await seedProjectManhoursDeniedFixture(db, namespace);
	fixture = denied;
	await signInThroughUi(page, denied.login);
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
		`/api/reports/project-manhours?year=${currentFinancialYear()}`
	);
	expect(response.status()).toBe(403);
	// Authorization runs before validation, so fixed well-formed identifiers
	// are enough to prove the detail route answers 403 without a grant.
	const detail = await page.request.get(
		'/api/reports/project-manhours/contributors?year=2026&projectId=1&month=0'
	);
	expect(detail.status()).toBe(403);
	const workbook = await page.request.get(
		'/api/reports/project-manhours/download?year=2026'
	);
	expect(workbook.status()).toBe(403);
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

	const detail = await request.get(
		'/api/reports/project-manhours/contributors?year=2026&projectId=1&month=0'
	);
	expect(detail.status()).toBe(401);

	const workbook = await request.get(
		'/api/reports/project-manhours/download?year=2026'
	);
	expect(workbook.status()).toBe(401);
});
