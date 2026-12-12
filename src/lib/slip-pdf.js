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
	isFrappePayrollSlip,
	normalizedSlipFigures,
	resolveScheduledDA,
	safeNum,
	slipFigures,
	slipPayBasis,
} from '@/lib/payroll';
import { additionalSalaryComponentLabel } from '@/lib/payroll-corrections';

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
	// A Frappe-priced slip (#501) is priced from a reviewed Payroll
	// Agreement, but the legacy context reader deliberately does not
	// resolve that agreement from the Salary Profile tables — it reports
	// the context as `unavailable` with the `payroll_agreements` source.
	// That is not an unconfirmed agreement, so the legacy disclosure must
	// never be printed for it; the stored slip amounts stand as calculated.
	if (isFrappePayrollSlip({ salary_context: context })) return '';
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
	// show for this slip.
	const figures = normalizedSlipFigures(slip);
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
	];

	// The slip's recorded Pay Basis and its proration evidence. A legacy slip
	// (no recorded basis) keeps the CTC × Logged Hours arithmetic; an hourly
	// slip prints its agreed wage and the submitted Payable Hours that priced it.
	const payBasis = slipPayBasis(slip);
	if (payBasis) {
		if (payBasis.basis === 'monthly') {
			infoRows.push([
				{ label: 'PAY BASIS', value: payBasis.label },
				{ label: 'AGREED MONTHLY GROSS', value: pdfAmount(payBasis.amount) },
				{
					label: 'MONTH WORKING DAYS',
					value: safeStr(payBasis.monthWorkingDays),
				},
				{
					label: 'PAID WORKING DAYS',
					value: safeStr(payBasis.paidWorkingDays),
				},
			]);
			infoRows.push([
				{
					label: 'EMPLOYMENT WORKING DAYS',
					value: safeStr(payBasis.employmentWorkingDays),
				},
				{
					label: 'UNPAID LEAVE DAYS',
					value: safeStr(payBasis.unpaidLeaveDays),
				},
				{ label: '', value: '' },
				{ label: '', value: '' },
			]);
		} else {
			infoRows.push([
				{ label: 'PAY BASIS', value: payBasis.label },
				{ label: 'AGREED HOURLY WAGE', value: pdfAmount(payBasis.amount) },
				{ label: 'PAYABLE HOURS', value: safeStr(payBasis.payableHours) },
				{
					label: 'TIMESHEET VERSION',
					value: payBasis.timesheetSubmissionVersion
						? `v${payBasis.timesheetSubmissionVersion}`
						: '',
				},
			]);
		}
	}
	if (!payBasis) {
		// Legacy pricing: month CTC ÷ month hours = rate, paid at the hours logged.
		infoRows.push([
			{ label: 'CTC', value: safeStr(slip.ctc_used) },
			{ label: 'BASIS HOURS', value: safeStr(slip.basis_hours) },
			{ label: 'HOURS LOGGED', value: safeStr(slip.logged_hours) },
			{ label: 'HOURLY RATE', value: safeStr(slip.hourly_rate) },
		]);
	}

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

	// ─── Additional Salary from Payroll Corrections (#496) ───
	const additionalSalaries = Array.isArray(slip.additional_salaries)
		? slip.additional_salaries
		: [];
	if (additionalSalaries.length > 0) {
		doc.setFillColor(134, 40, 143);
		doc.setDrawColor(100, 18, 109);
		doc.rect(margin, y, tableW, 6, 'F');
		doc.setFont('helvetica', 'bold');
		doc.setFontSize(6.5);
		doc.setTextColor(255, 255, 255);
		doc.text(
			'ADDITIONAL SALARY FROM PAYROLL CORRECTIONS',
			margin + 2,
			y + 4
		);
		y += 6;
		doc.setTextColor(0, 0, 0);
		doc.setFont('helvetica', 'normal');
		for (const line of additionalSalaries) {
			const rowH = 4.5;
			doc.setFillColor(250, 245, 255);
			doc.rect(margin, y, tableW, rowH, 'FD');
			const label = [
				line.employee_name || slip.employee_name || 'Employee',
				formatMonth(line.source_month),
				additionalSalaryComponentLabel(line.component),
			].join(' · ');
			doc.text(label, margin + 2, y + 3.2, {
				maxWidth: tableW - 30,
			});
			doc.text(pdfAmount(line.amount), margin + tableW - 2, y + 3.2, {
				align: 'right',
			});
			y += rowH;
		}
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

	// Data rows
	const earningsDeductions = [
		{
			earn: 'BASIC',
			eGross: slip.basic,
			eEarn: slip.basic,
			ded: 'PROVIDENT FUND',
			dAmt: slip.pf_employee,
		},
		{
			earn: 'DA',
			eGross: slip.da,
			eEarn: slip.da,
			ded: 'ESIC',
			dAmt: slip.esic_employee,
		},
		{
			earn: 'HRA',
			eGross: slip.hra,
			eEarn: slip.hra,
			ded: 'PROFESSIONAL TAX',
			dAmt: slip.pt,
		},
		{
			earn: 'CONVEYANCE ALLOWANCE',
			eGross: slip.conveyance,
			eEarn: slip.conveyance,
			ded: 'LOAN',
			dAmt: slip.loan,
		},
		{
			earn: 'CALL ALLOWANCE',
			eGross: slip.call_allowance,
			eEarn: slip.call_allowance,
			ded: 'ADVANCE',
			dAmt: slip.advance,
		},
		{
			earn: 'OTHER ALLOWANCE',
			eGross: slip.other_allowances,
			eEarn: slip.other_allowances,
			ded: 'TDS',
			dAmt: slip.tds,
		},
		{
			earn: 'PAID HOLIDAY AMOUNT',
			eGross: slip.paid_holiday,
			eEarn: slip.paid_holiday,
			ded: 'RETENTION AMOUNT',
			dAmt: slip.retention,
		},
		{
			earn: 'BONUS',
			eGross: slip.bonus,
			eEarn: slip.bonus,
			ded: 'MLWF',
			dAmt: slip.mlwf,
		},
		{
			earn: 'OT AMOUNT',
			eGross: slip.ot_rate,
			eEarn: slip.ot_rate,
			ded: '',
			dAmt: '',
		},
		{
			earn: 'INCENTIVE',
			eGross: slip.incentive,
			eEarn: slip.incentive,
			ded: '',
			dAmt: '',
		},
	];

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
			text: pdfAmount(figures.gross),
			align: 'right',
		},
		{ text: 'TOTAL DEDUCTION', align: 'left' },
		{ text: pdfAmount(figures.deductions), align: 'right' },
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
		pdfAmount(figures.net),
		margin + leftW + netLabelW + netAmtW - 2,
		y + 5.2,
		{ align: 'right' }
	);
	y += netH;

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
	// The legacy DA Component Rate search serves legacy slips only: a
	// Frappe-priced slip (#501) keeps its stored Basic/DA split exactly, so
	// searching the month's schedule for an all-Frappe batch would be a
	// fresh rate lookup that cannot be allowed to price anything. In a
	// mixed batch the one search still runs for the legacy rows, and
	// `slipFigures` ignores it for the Frappe rows.
	let scheduledDA = 0;
	if (rows.some((row) => !isFrappePayrollSlip(row))) {
		try {
			scheduledDA = await resolveScheduledDA(db, month);
		} catch (daErr) {
			console.log('DA fetch for the Payroll Slip PDF skipped:', daErr.message);
		}
	}

	return rows.map((row) => {
		// One derivation for Basic/DA, shared with the slips listing and the
		// on-screen Payroll Slip: two copies of the chain is how the same slip
		// ends up with two sets of numbers.
		const figures = slipFigures(row, { scheduledDA });

		return {
			...row,
			basic: figures.basic,
			da: figures.da,
			basic_plus_da_source: figures.basicPlusDa,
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
