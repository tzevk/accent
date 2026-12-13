/**
 * Payroll Slip PDF rendering, shared by the admin bulk export and an
 * employee's own download (issue #247).
 *
 * One landscape A4 page per Payroll Slip; `renderSlip` draws a whole slip
 * inside one outer box. Both routes render through `renderSlipsPdf`, so the
 * document an employee downloads is the one an admin would export for them.
 */

import { jsPDF } from 'jspdf';
import { formatDateNumeric, formatMonth } from '@/lib/format';
import {
	normalizedSlipFigures,
	reconciledSlipFields,
	recordedSlipComponents,
	resolveScheduledDA,
	safeNum,
	slipFigures,
} from '@/lib/payroll';

const safeStr = (v) => (v == null ? '' : String(v));
/**
 * A money cell in the PDF tables.
 *
 * Deliberately not `formatCurrency`: these are dense numeric columns, so the
 * currency symbol lives in the header and a zero prints as a blank cell. Every
 * other money value in the app goes through src/lib/format.js.
 */
const pdfAmount = (v) => {
	const n = safeNum(v);
	return n
		? n.toLocaleString('en-IN', {
				minimumFractionDigits: 0,
				maximumFractionDigits: 2,
			})
		: '';
};

/**
 * The one sentence a printed slip adds when its salary history cannot name a
 * single agreement. It never changes a recorded amount; it only stops the
 * document from implying a confirmed Basic it does not have.
 */
export function slipSalaryContextNotice(context) {
	if (context?.state === 'unavailable')
		return 'SALARY AGREEMENT FOR THIS MONTH COULD NOT BE CONFIRMED; RECORDED SLIP AMOUNTS ARE SHOWN UNCHANGED';
	if (context?.state === 'ambiguous')
		return 'MORE THAN ONE SALARY AGREEMENT COVERS THIS MONTH; RECORDED SLIP AMOUNTS ARE SHOWN UNCHANGED';
	return '';
}

/**
 * Render one salary slip on the given jsPDF page.
 * Uses landscape A4, offset by yStart.
 * Draws everything inside a single outer box with equal spacing.
 */
function renderSlip(doc, slip, yStart) {
	// The three totals come from the shared derivation, so the PDF prints the
	// same GROSS / DEDUCTION / NET the slips listing and the on-screen document
	// show for this slip. Components come from the one recorded-components
	// read (#513): stored PT verbatim, the snapshot's overtime
	// amount and recoveries split, the signed adjustment line, and employer
	// costs — the same figures HR reconciles on screen and in Excel.
	const figures = normalizedSlipFigures(slip);
	const components = recordedSlipComponents(slip, { figures });
	const pageW = doc.internal.pageSize.getWidth();
	const margin = 14;
	const tableW = pageW - margin * 2;
	let y = yStart + margin;

	// ─── Outer Box ───
	// We'll calculate the total height at the end and draw the border then.
	const boxStartY = y;

	// ─── Company Header (inside the box) ───
	doc.setFillColor(100, 18, 109);
	doc.rect(margin, y, tableW, 18, 'F');
	doc.setFontSize(14);
	doc.setFont('helvetica', 'bold');
	doc.setTextColor(255, 255, 255);
	doc.text('ACCENT TECHNO SOLUTIONS PVT LTD', pageW / 2, y + 7, {
		align: 'center',
	});
	doc.setFontSize(7.5);
	doc.setFont('helvetica', 'normal');
	doc.text(
		'17/130, ANAND NAGAR, NEHRU ROAD, VAKOLA, SANTACRUZ (E),',
		pageW / 2,
		y + 12,
		{ align: 'center' }
	);
	doc.text(
		'MUMBAI, MAHARASHTRA - 400055  |  Mobile: 9324670725',
		pageW / 2,
		y + 16,
		{ align: 'center' }
	);
	y += 18;

	// ─── Month Title Bar ───
	doc.setFillColor(134, 40, 143);
	doc.rect(margin, y, tableW, 8, 'F');
	doc.setDrawColor(100, 18, 109);
	doc.setFontSize(9);
	doc.setFont('helvetica', 'bold');
	doc.setTextColor(255, 255, 255);
	doc.text(
		`PAYROLL SLIP FOR THE MONTH OF ${formatMonth(slip.month).toUpperCase()}`,
		pageW / 2,
		y + 5.5,
		{ align: 'center' }
	);
	y += 8;

	// ─── Employee Info Section (4 pairs per row, 8 columns) ───
	const infoRows = [
		[
			{ label: 'NAME', value: safeStr(slip.employee_name) },
			{ label: 'DESIGNATION', value: safeStr(slip.designation) },
			{ label: 'TOTAL DAYS', value: safeStr(slip.standard_working_days) },
			{ label: 'TOTAL PAID LEAVES', value: safeStr(slip.pl_total || 21) },
		],
		[
			{ label: 'DEPARTMENT', value: safeStr(slip.department) },
			{
				label: 'DATE OF JOINING',
				value: slip.joining_date ? formatDateNumeric(slip.joining_date) : '',
			},
			{ label: 'PRESENT DAYS', value: safeStr(slip.payable_days) },
			{ label: 'PL USED', value: safeStr(slip.pl_used || 0) },
		],
		[
			{ label: 'PF NUMBER', value: safeStr(slip.pf_number) },
			{ label: 'ESIC NUMBER', value: safeStr(slip.esic_number) },
			{
				label: 'ABSENT DAYS',
				value:
					slip.standard_working_days && slip.payable_days
						? (
								safeNum(slip.standard_working_days) - safeNum(slip.payable_days)
							).toFixed(1)
						: safeStr(slip.lop_days || '0.0'),
			},
			{
				label: 'BALANCE',
				value: safeStr(slip.pl_balance ?? 21 - (slip.pl_used || 0)),
			},
		],
		[
			{ label: 'UAN NUMBER', value: safeStr(slip.uan_number) },
			{ label: 'PAN NO', value: safeStr(slip.pan_number) },
			{ label: 'PAYMENT MODE', value: safeStr(slip.payment_mode || 'NEFT') },
			{ label: '', value: '' },
		],
		// The hours basis: month CTC ÷ month hours = rate, paid at the hours logged.
		[
			{ label: 'CTC', value: safeStr(slip.ctc_used) },
			{ label: 'BASIS HOURS', value: safeStr(slip.basis_hours) },
			{ label: 'HOURS LOGGED', value: safeStr(slip.logged_hours) },
			{ label: 'HOURLY RATE', value: safeStr(slip.hourly_rate) },
		],
	];

	// 8 equal columns across the full table width
	const infoPairW = tableW / 4; // each label+value pair
	const infoLabelW = infoPairW * 0.45;
	const infoValueW = infoPairW * 0.55;
	const infoRowH = 7;

	doc.setDrawColor(100, 18, 109);
	doc.setTextColor(0, 0, 0);

	for (let ri = 0; ri < infoRows.length; ri++) {
		const row = infoRows[ri];
		let x = margin;
		for (let ci = 0; ci < row.length; ci++) {
			// Label cell - light background
			doc.setFillColor(243, 229, 245);
			doc.rect(x, y, infoLabelW, infoRowH, 'FD');
			doc.setFont('helvetica', 'bold');
			doc.setFontSize(6.5);
			doc.setTextColor(100, 18, 109);
			if (row[ci].label) {
				doc.text(row[ci].label + ' :', x + 2, y + 4.5);
			}
			x += infoLabelW;

			// Value cell - white background
			doc.setFillColor(255, 255, 255);
			doc.rect(x, y, infoValueW, infoRowH, 'FD');
			doc.setFont('helvetica', 'normal');
			doc.setFontSize(7);
			doc.setTextColor(0, 0, 0);
			doc.text(safeStr(row[ci].value), x + 2, y + 4.5);
			x += infoValueW;
		}
		y += infoRowH;
	}

	// ─── Main Earnings / Deductions Table ───
	// Use 8 columns that align with the employee info grid above:
	// Col 0: Earn DESCRIPTION (label width pair 1)
	// Col 1: GROSS           (value width pair 1)
	// Col 2: EARNING         (label width pair 2)
	// Col 3: (merged into col 2 for earning value — but we use pair2 value width)
	// For deductions side: Col 4+5 = DESCRIPTION, Col 6+7 = AMOUNT
	// Simpler: use the same 8-column grid as info section
	const colW = tableW / 8; // each column = 1/8 of tableW
	const rowH = 6.5;
	const headerH = rowH + 1;

	// Header row — 8 cells, merged in pairs to show 4 headings:
	// [DESCRIPTION (cols 0-1)] [GROSS (col 2-3)] [EARNING (col 4)] ...
	// Actually match the web: DESCRIPTION | Gross | EARNING | DESCRIPTION | DEDUCTION
	// Using 8 equal cols: earn desc=2cols, gross=1col, earning=1col, ded desc=2cols, amount=2cols
	const earnDescW = colW * 2;
	const grossW = colW * 1.5;
	const earningW = colW * 1.5;
	const dedDescW = colW * 2;
	const dedAmtW = colW * 1;

	// Recompute to fill exactly tableW
	const rawSum = earnDescW + grossW + earningW + dedDescW + dedAmtW;
	const cols = [
		{ header: 'DESCRIPTION', w: (earnDescW / rawSum) * tableW },
		{ header: 'GROSS', w: (grossW / rawSum) * tableW },
		{ header: 'EARNING', w: (earningW / rawSum) * tableW },
		{ header: 'DESCRIPTION', w: (dedDescW / rawSum) * tableW },
		{ header: 'AMOUNT', w: (dedAmtW / rawSum) * tableW },
	];

	// Header row
	doc.setFillColor(100, 18, 109);
	doc.setDrawColor(100, 18, 109);
	let hx = margin;
	for (const col of cols) {
		doc.rect(hx, y, col.w, headerH, 'FD');
		doc.setFont('helvetica', 'bold');
		doc.setFontSize(7);
		doc.setTextColor(255, 255, 255);
		doc.text(col.header, hx + col.w / 2, y + 4.8, { align: 'center' });
		hx += col.w;
	}
	doc.setTextColor(0, 0, 0);
	y += headerH;

	// Data rows: the recorded components (#513), earnings and deductions
	// paired by position. Basic/DA are the normalized figures above; every
	// other amount is the stored column or snapshot record behind it.
	const rowCount = Math.max(
		components.earnings.length,
		components.deductions.length
	);
	const earningsDeductions = Array.from({ length: rowCount }, (_, i) => ({
		earn: components.earnings[i]?.label ?? '',
		eGross: components.earnings[i]?.amount ?? '',
		eEarn: components.earnings[i]?.amount ?? '',
		ded: components.deductions[i]?.label ?? '',
		dAmt: components.deductions[i]?.amount ?? '',
	}));

	doc.setFont('helvetica', 'normal');
	doc.setFontSize(7);
	doc.setDrawColor(100, 18, 109);
	for (const row of earningsDeductions) {
		const vals = [
			{ text: row.earn, align: 'left' },
			{ text: pdfAmount(row.eGross), align: 'right' },
			{ text: pdfAmount(row.eEarn), align: 'right' },
			{ text: row.ded, align: 'left' },
			{ text: pdfAmount(row.dAmt), align: 'right' },
		];
		let rx = margin;
		for (let ci = 0; ci < cols.length; ci++) {
			const cw = cols[ci].w;
			doc.rect(rx, y, cw, rowH, 'S');
			doc.setTextColor(0, 0, 0);
			const txt = vals[ci].text;
			if (vals[ci].align === 'right') {
				doc.text(txt, rx + cw - 2, y + 4.3, { align: 'right' });
			} else {
				doc.text(txt, rx + 2, y + 4.3);
			}
			rx += cw;
		}
		y += rowH;
	}

	// ─── Totals Row ───
	doc.setFillColor(134, 40, 143);
	doc.setFont('helvetica', 'bold');
	doc.setFontSize(7);
	doc.setTextColor(255, 255, 255);
	const totalVals = [
		{ text: 'GROSS EARNING', align: 'left' },
		{ text: '', align: 'right' },
		{
			text: pdfAmount(components.gross),
			align: 'right',
		},
		{ text: 'TOTAL DEDUCTION', align: 'left' },
		{ text: pdfAmount(components.deductionsTotal), align: 'right' },
	];
	let tx = margin;
	for (let ci = 0; ci < cols.length; ci++) {
		const cw = cols[ci].w;
		doc.rect(tx, y, cw, rowH + 1, 'FD');
		const txt = totalVals[ci].text;
		if (totalVals[ci].align === 'right') {
			doc.text(txt, tx + cw - 2, y + 4.8, { align: 'right' });
		} else {
			doc.text(txt, tx + 2, y + 4.8);
		}
		tx += cw;
	}
	y += rowH + 1;

	// ─── Net Salary Row ───
	doc.setFillColor(100, 18, 109);
	doc.setFont('helvetica', 'bold');
	doc.setFontSize(8);
	doc.setTextColor(255, 255, 255);
	// Left 3 cols merged (empty), right 2 cols: label + amount
	const leftW = cols[0].w + cols[1].w + cols[2].w;
	const netLabelW = cols[3].w;
	const netAmtW = cols[4].w;
	const netH = rowH + 2;
	// Left merged cell
	doc.rect(margin, y, leftW, netH, 'FD');
	// Label cell
	doc.rect(margin + leftW, y, netLabelW, netH, 'FD');
	doc.text('NET SALARY PAYABLE', margin + leftW + 2, y + 5.2);
	// Amount cell
	doc.rect(margin + leftW + netLabelW, y, netAmtW, netH, 'FD');
	doc.text(
		pdfAmount(components.net),
		margin + leftW + netLabelW + netAmtW - 2,
		y + 5.2,
		{ align: 'right' }
	);
	y += netH;

	// ─── Employer costs ───
	// What the month cost on top of the employee's gross: the recorded
	// employer contributions and the resulting employer cost (#513), shown
	// on every slip so HR reconciles them without a second sheet.
	doc.setFillColor(134, 40, 143);
	doc.setFontSize(7);
	for (const [label, amount] of [
		['EMPLOYER CONTRIBUTION', components.totalEmployerContributions],
		['EMPLOYER COST', components.employerCost],
	]) {
		doc.rect(margin, y, leftW, rowH, 'FD');
		doc.rect(margin + leftW, y, netLabelW, rowH, 'FD');
		doc.text(label, margin + leftW + 2, y + 4.3);
		doc.rect(margin + leftW + netLabelW, y, netAmtW, rowH, 'FD');
		doc.text(
			pdfAmount(amount),
			margin + leftW + netLabelW + netAmtW - 2,
			y + 4.3,
			{ align: 'right' }
		);
		y += rowH;
	}

	// ─── Footer ───
	const salaryNotice = slipSalaryContextNotice(slip.salary_context);
	const footerH = salaryNotice ? 12 : 7;
	doc.setFillColor(243, 229, 245);
	doc.rect(margin, y, tableW, footerH, 'FD');
	doc.setFont('helvetica', 'normal');
	doc.setFontSize(6);
	doc.setTextColor(100, 18, 109);
	doc.text(
		"NOTE: THIS IS A COMPUTER GENERATED PAYROLL SLIP HENCE DOESN'T REQUIRE SIGNATURE",
		pageW / 2,
		y + 4.5,
		{ align: 'center' }
	);
	if (salaryNotice) {
		doc.setTextColor(146, 64, 14);
		doc.text(salaryNotice, pageW / 2, y + 9, { align: 'center' });
	}

	y += footerH;

	// ─── Draw Outer Box ───
	doc.setDrawColor(100, 18, 109);
	doc.setLineWidth(0.6);
	doc.rect(margin, boxStartY, tableW, y - boxStartY, 'S');
	doc.setLineWidth(0.2);
	doc.setTextColor(0, 0, 0);
}

/**
 * Resolve each slip row's Basic/DA through the shared slip figures, so this PDF
 * prints the same numbers as the run dashboard, the on-screen Payroll Slip
 * document and the Excel export — the slip's own snapshot (ADR-0009).
 * `month` is the first-of-month date the slips belong to.
 */
export async function normalizeSlips(db, rows, month) {
	let scheduledDA = 0;
	try {
		scheduledDA = await resolveScheduledDA(db, month);
	} catch (daErr) {
		console.log('DA fetch for the Payroll Slip PDF skipped:', daErr.message);
	}

	return rows.map((row) => {
		// One derivation for Basic/DA, shared with the slips listing and the
		// on-screen Payroll Slip: two copies of the chain is how the same slip
		// ends up with two sets of numbers.
		const figures = slipFigures(row, { scheduledDA });
		// The stored PT, totals and adjustment line reconcile onto the
		// row here (#513), so the printed slip matches the listing, the
		// dashboard and Excel figure for figure.
		const components = recordedSlipComponents(row, { figures });

		return {
			...row,
			basic: figures.basic,
			da: figures.da,
			basic_plus_da_source: figures.basicPlusDa,
			...reconciledSlipFields(components),
		};
	});
}

/** The slips as a PDF buffer — one page each, landscape A4. */
export function renderSlipsPdf(slips) {
	const doc = new jsPDF({
		orientation: 'landscape',
		unit: 'mm',
		format: 'a4',
	});

	for (let i = 0; i < slips.length; i++) {
		if (i > 0) doc.addPage();
		renderSlip(doc, slips[i], 0);
	}

	return Buffer.from(doc.output('arraybuffer'));
}
