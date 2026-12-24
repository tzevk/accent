/**
 * Server-side Excel workbook for the Project-wise Manhours report.
 *
 * Takes the `ReportView` the screen renders, so selection, row order and
 * totals cannot drift. Hours stay unrounded numbers; the number format rounds
 * for display and shows a dash for zero, as the matrix does.
 *
 * exceljs is in next.config.ts serverExternalPackages, so this module must
 * only be imported from server code.
 */

import ExcelJS from 'exceljs';
import {
	financialYearLabel,
	rowTotal,
	type Report,
	type ReportView,
	type ViewOptions,
} from './model';

const BRAND_PURPLE = 'FF7F2487';
const TOTAL_FILL = 'FFF3F4F6';
const HOURS_FORMAT = '0.00;-0.00;"—"';
const LABEL_COLUMNS = 2;
const HEADER_ROW = 4;

function viewDescription(options: ViewOptions, months: string[]): string {
	const search = (options.search ?? '').trim();
	const parts = [
		search ? `Search: ${search}` : 'All Projects',
		options.showZeroHours
			? 'zero-hour Projects included'
			: 'zero-hour Projects hidden',
	];
	if (options.sort) {
		const { key, direction } = options.sort;
		parts.push(
			`sorted by ${key === 'total' ? 'Total' : months[key]}, ${direction === 'asc' ? 'ascending' : 'descending'}`
		);
	}
	return parts.join('; ');
}

export function excelFileName(year: number): string {
	return `Project_Manhours_${financialYearLabel(year).replace('–', '-')}.xlsx`;
}

export async function buildWorkbookBuffer(
	report: Pick<Report, 'year' | 'months'>,
	view: ReportView,
	options: ViewOptions
): Promise<Buffer> {
	const workbook = new ExcelJS.Workbook();
	const sheet = workbook.addWorksheet('Project-wise Manhours', {
		views: [{ state: 'frozen', xSplit: LABEL_COLUMNS, ySplit: HEADER_ROW }],
		pageSetup: {
			paperSize: 9,
			orientation: 'landscape',
			fitToPage: true,
			fitToWidth: 1,
			fitToHeight: 0,
			printTitlesRow: `${HEADER_ROW}:${HEADER_ROW}`,
		},
	});
	sheet.columns = [
		{ width: 44 },
		{ width: 22 },
		...report.months.map(() => ({ width: 11 })),
		{ width: 13 },
	];

	sheet.addRow(['Project-wise Manhours']).font = { bold: true, size: 14 };
	sheet.addRow([`Financial year ${financialYearLabel(report.year)}`]);
	sheet.addRow([viewDescription(options, report.months)]);

	const header = sheet.addRow([
		'Project',
		'Project number',
		...report.months,
		'Total',
	]);
	header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
	header.eachCell((cell, column) => {
		cell.fill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: BRAND_PURPLE },
		};
		cell.alignment = { horizontal: column > LABEL_COLUMNS ? 'right' : 'left' };
	});

	const addHours = (
		labels: [string, string],
		hours: number[],
		total: number
	) => {
		const added = sheet.addRow([...labels, ...hours, total]);
		added.eachCell((cell, column) => {
			if (column > LABEL_COLUMNS) cell.numFmt = HOURS_FORMAT;
		});
		return added;
	};
	for (const row of view.rows) {
		addHours([row.name, row.number], row.hours, rowTotal(row));
	}
	const footer = addHours(['Total', ''], view.hours, view.total);
	footer.font = { bold: true };
	footer.eachCell((cell) => {
		cell.fill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: TOTAL_FILL },
		};
	});

	return Buffer.from(await workbook.xlsx.writeBuffer());
}
