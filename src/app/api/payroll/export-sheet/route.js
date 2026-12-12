import { NextResponse } from 'next/server';
import { dbConnect } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import ExcelJS from 'exceljs';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import {
	FEBRUARY_PT,
	isFebruaryMonth,
	isFrappePayrollSlip,
	resolveScheduledDA,
	slipFigures,
	slipPayBasis,
} from '@/lib/payroll';
import {
	readSlipSalaryContexts,
	slipMatchesSalaryTypeFilter,
} from '@/lib/payroll-slip-salary';
import {
	additionalSalarySummary,
	loadAdditionalSalaryLinesForSlips,
} from '@/server/payroll-corrections/apply';

/** Convert any value to a finite number; returns 0 for NaN/Infinity/null/undefined/strings */
const safeNum = (v) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
/** Safely convert to string, stripping null/undefined */
const safeStr = (v) => (v == null ? '' : String(v));

/** The slip's recorded Pay Basis label, or blank for a legacy slip. */
const payBasisLabel = (slip) => slipPayBasis(slip)?.label ?? '';

/** The agreed amount behind the recorded Pay Basis, or blank when legacy. */
const payBasisAmount = (slip) => {
	const basis = slipPayBasis(slip);
	return basis ? basis.amount : '';
};

/** Normalize a Drizzle/mysql2 SELECT result, refusing unexpected shapes. */
function rowsOf(result) {
	if (Array.isArray(result)) {
		if (Array.isArray(result[0])) return result[0];
		return result;
	}
	if (result && typeof result === 'object' && Array.isArray(result.rows)) {
		return result.rows;
	}
	throw new Error('Unexpected attendance query result');
}

/**
 * GET - Export salary sheet as Excel file
 * Query params:
 *  - month: Month to export (YYYY-MM-01)
 *  - salary_type: Filter by salary type (monthly, hourly, daily, contract, lumpsum, custom)
 */
export async function GET(request) {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let db;
	try {
		const { searchParams } = new URL(request.url);
		const month = searchParams.get('month');
		const salaryType = searchParams.get('salary_type');

		if (!month) {
			return NextResponse.json(
				{ success: false, error: 'Month is required (format: YYYY-MM-01)' },
				{ status: 400 }
			);
		}

		const validSalaryTypes = [
			'monthly',
			'hourly',
			'daily',
			'contract',
			'lumpsum',
			'custom',
			'payroll',
		];
		const streamFilter = validSalaryTypes.includes(salaryType)
			? salaryType
			: null;
		db = await dbConnect();

		let query = `SELECT 
        ps.*,
        CONCAT(e.first_name, ' ', e.last_name) as full_name,
        e.employee_id as employee_code,
        e.position,
        e.uan,
        e.pf_no,
        e.esi_no,
        e.joining_date
      FROM payroll_slips ps
      JOIN employees e ON e.id = ps.employee_id
      WHERE ps.month = ?`;
		const params = [month];

		query += ` ORDER BY e.employee_id ASC`;

		const [rawSlips] = await db.execute(query, params);

		// Salary Type comes from each slip's recorded/confirmed context. The
		// filter therefore cannot move an earlier slip when a later profile
		// changes stream, and a second active agreement cannot duplicate a row.
		const contexts = await readSlipSalaryContexts(db, rawSlips);
		const slips = rawSlips
			.map((slip, index) => ({
				...slip,
				salary_context: contexts[index],
			}))
			.filter((slip) =>
				slipMatchesSalaryTypeFilter(slip.salary_context, streamFilter)
			);

		const additionalSalariesBySlip = await loadAdditionalSalaryLinesForSlips(
			db,
			slips
		);
		const adjustmentBySlip = new Map(
			slips.map((slip) => [
				Number(slip.id),
				additionalSalarySummary(
					additionalSalariesBySlip.get(Number(slip.id)) ?? []
				),
			])
		);

		if (slips.length === 0) {
			return NextResponse.json(
				{
					success: false,
					error:
						'No payroll slips found for this month. Please generate payroll first.',
				},
				{ status: 404 }
			);
		}

		// ── Fetch attendance data for all employees in the given month ──
		const [yr, mn] = month.split('-');
		const monthNum = parseInt(mn, 10);
		const yearNum = parseInt(yr, 10);
		const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
		const weeklyOffDaysInMonth = Array.from(
			{ length: daysInMonth },
			(_, index) => {
				const date = new Date(yearNum, monthNum - 1, index + 1);
				return date.getDay() === 0 ? 1 : 0;
			}
		).reduce((sum, day) => sum + day, 0);

		// Get live daily LWP per employee from employee_attendance. The
		// application-authored leave_days fraction is authoritative: LWP/UL
		// rows carry their full or half quantity, and an unpaid half-day is an
		// HD row whose leave_days = 0.5. The derived summary table is never
		// consulted here — a stale month must not override the slip's own
		// classification when live daily rows exist.
		//
		// A Frappe-priced slip (#501) is the exception: its recorded
		// `lop_days` is the LWP evidence the calculation was priced from,
		// so live attendance is never consulted for it — not even fetched.
		const employeeIds = slips
			.filter((s) => !isFrappePayrollSlip(s))
			.map((s) => s.employee_id);
		const liveLwp = new Map();
		if (employeeIds.length > 0) {
			const monthStart = `${yearNum}-${String(monthNum).padStart(2, '0')}-01`;
			const nextMonthStart =
				monthNum === 12
					? `${yearNum + 1}-01-01`
					: `${yearNum}-${String(monthNum + 1).padStart(2, '0')}-01`;
			try {
				const ddb = drizzle({ client: db });
				const idList = sql.join(
					employeeIds.map((id) => sql`${id}`),
					sql`, `
				);
				const result = await ddb.execute(sql`
					SELECT employee_id,
					       COALESCE(SUM(
					         CASE
					           WHEN UPPER(status) IN ('LWP', 'UL')
					             THEN COALESCE(leave_days, 1)
					           WHEN UPPER(status) = 'HD'
					             THEN COALESCE(leave_days, 0)
					           ELSE 0
					         END
					       ), 0) AS lwp_days,
					       COUNT(*) AS attendance_rows
					FROM employee_attendance
					WHERE employee_id IN (${idList})
					  AND attendance_date >= ${monthStart}
					  AND attendance_date < ${nextMonthStart}
					GROUP BY employee_id
				`);
				for (const row of rowsOf(result)) {
					const id = Number(row.employee_id);
					if (!Number.isInteger(id)) continue;
					liveLwp.set(id, {
						days: safeNum(row.lwp_days),
						hasRows: safeNum(row.attendance_rows) > 0,
					});
				}
			} catch (lwpErr) {
				console.log('Live LWP fetch for export skipped:', lwpErr.message);
			}
		}

		// Fetch DA using the same active schedule logic as the Manage Schedule flow.
		// Legacy slips only: `slipFigures` ignores the scheduled rate for a
		// Frappe-priced slip (#501), whose stored Basic/DA split stands, so an
		// all-Frappe export never searches the legacy schedule at all.
		let scheduledDA = 0;
		if (slips.some((s) => !isFrappePayrollSlip(s))) {
			try {
				scheduledDA = await resolveScheduledDA(db, `${yr}-${mn}-01`);
			} catch (daErr) {
				console.log('DA schedule fetch for export skipped:', daErr.message);
			}
		}

		// Loan and advance instructions come from the same recorded/confirmed
		// period-effective canonical agreement as the slip's salary context. A
		// later/current profile never supplies an earlier month's deduction; when
		// the context cannot establish them, the slip's stored columns stand.
		// A Frappe-priced slip (#501) never takes either amount from the legacy
		// context: its stored `loan`/`advance` columns are the snapshot.
		const loanAdvanceBySlip = new Map();
		for (const slip of slips) {
			const context = slip.salary_context;
			const profile =
				!isFrappePayrollSlip(slip) &&
				context &&
				context.agreement_source === 'employee_salary_profile'
					? context.profile
					: null;
			loanAdvanceBySlip.set(slip.id, {
				loan:
					profile && profile.loan_active
						? safeNum(profile.loan_amount_per_month)
						: 0,
				advance:
					profile && profile.advance_active
						? safeNum(profile.advance_amount)
						: 0,
			});
		}

		const workbook = new ExcelJS.Workbook();
		workbook.creator = 'Accent CRM';
		workbook.created = new Date();

		const sheet = workbook.addWorksheet('Sheet1');
		const isContractExport = salaryType === 'contract';

		// Total columns: contract is simple, payroll has full breakdown
		const totalCols = isContractExport ? 5 : 44;
		// For columns > 26, use AA, AB, etc.
		const getColLetter = (n) => {
			let s = '';
			while (n > 0) {
				n--;
				s = String.fromCharCode(65 + (n % 26)) + s;
				n = Math.floor(n / 26);
			}
			return s;
		};
		const lastCol = getColLetter(totalCols);

		// Row 1: Title - PAY SHEET or CONTRACT PAY SHEET
		sheet.mergeCells(`A1:${lastCol}1`);
		const titleCell = sheet.getCell('A1');
		titleCell.value = isContractExport ? 'CONTRACT PAY SHEET' : 'PAY SHEET';
		titleCell.font = { bold: true, size: 14 };
		titleCell.alignment = { horizontal: 'center' };
		titleCell.border = { bottom: { style: 'thin' } };

		// Row 2: Form reference
		sheet.mergeCells(`A2:${lastCol}2`);
		const formCell = sheet.getCell('A2');
		formCell.value = 'FORM II SEE RULE 27 (1)';
		formCell.font = { bold: true, size: 11 };
		formCell.alignment = { horizontal: 'center' };

		// Row 3: Muster Roll
		sheet.mergeCells(`A3:${lastCol}3`);
		const musterCell = sheet.getCell('A3');
		musterCell.value = 'MUSTER ROLL CUM WAGES REGISTER';
		musterCell.font = { bold: true, size: 12 };
		musterCell.alignment = { horizontal: 'center' };

		// Row 4: Company name | gap | DATE OF PAYMENT | FOR THE MONTH OF | month
		// IMPORTANT: Only set styles on merge master cells, NOT on cells inside merged ranges
		// (accessing non-master cells creates extra <c> elements in OOXML that Excel flags as corrupt)
		const quarterCol = Math.floor(totalCols / 4);
		const companyEndCol = Math.max(quarterCol - 1, 1);
		const row4Border = {
			top: { style: 'thin' },
			left: { style: 'thin' },
			bottom: { style: 'thin' },
			right: { style: 'thin' },
		};

		sheet.mergeCells(`A4:${getColLetter(companyEndCol)}4`);
		const companyCell = sheet.getCell('A4');
		companyCell.value = 'ACCENT TECHNO SOLUTIONS PVT LTD';
		companyCell.font = { bold: true, size: 11 };
		companyCell.alignment = { horizontal: 'center', vertical: 'middle' };
		companyCell.border = row4Border;

		// Gap cell between company and DOP (only when there is a column gap)
		if (companyEndCol < quarterCol) {
			sheet.getRow(4).getCell(quarterCol).border = row4Border;
		}

		const dopStartCol = quarterCol + 1;
		const dopEndCol = quarterCol * 2;
		sheet.mergeCells(
			`${getColLetter(dopStartCol)}4:${getColLetter(dopEndCol)}4`
		);
		const dopCell = sheet.getCell(`${getColLetter(dopStartCol)}4`);
		dopCell.value = 'DATE OF PAYMENT';
		dopCell.font = { bold: true, size: 11 };
		dopCell.alignment = { horizontal: 'center', vertical: 'middle' };
		dopCell.fill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: 'FFE0E0E0' },
		};
		dopCell.border = row4Border;

		const fmStartCol = dopEndCol + 1;
		const fmEndCol = quarterCol * 3;
		sheet.mergeCells(`${getColLetter(fmStartCol)}4:${getColLetter(fmEndCol)}4`);
		const fmCell = sheet.getCell(`${getColLetter(fmStartCol)}4`);
		fmCell.value = 'FOR THE MONTH OF';
		fmCell.font = { bold: true, size: 11 };
		fmCell.alignment = { horizontal: 'center', vertical: 'middle' };
		fmCell.fill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: 'FFE0E0E0' },
		};
		fmCell.border = row4Border;

		const mvStartCol = fmEndCol + 1;
		sheet.mergeCells(`${getColLetter(mvStartCol)}4:${lastCol}4`);
		const mvCell = sheet.getCell(`${getColLetter(mvStartCol)}4`);
		const monthNames = [
			'Jan',
			'Feb',
			'Mar',
			'Apr',
			'May',
			'Jun',
			'Jul',
			'Aug',
			'Sep',
			'Oct',
			'Nov',
			'Dec',
		];
		mvCell.value = `${monthNames[monthNum - 1]}-${yr.slice(2)}`;
		mvCell.font = { bold: true, size: 11 };
		mvCell.alignment = { horizontal: 'center', vertical: 'middle' };
		mvCell.fill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: 'FFE0E0E0' },
		};
		mvCell.border = row4Border;

		// Row 5: Empty separator
		sheet.getRow(5).height = 6;

		// Shared style objects (reuse references for speed)
		const thinBorder = { style: 'thin' };
		const borderAll = {
			top: thinBorder,
			left: thinBorder,
			bottom: thinBorder,
			right: thinBorder,
		};
		const borderTotals = {
			top: { style: 'double' },
			left: thinBorder,
			bottom: thinBorder,
			right: thinBorder,
		};
		const headerFill = {
			type: 'pattern',
			pattern: 'solid',
			fgColor: { argb: 'FFD9E1F2' },
		};
		const alignMiddle = { vertical: 'middle' };
		const alignRightMiddle = { horizontal: 'right', vertical: 'middle' };
		const alignCenterMiddle = {
			horizontal: 'center',
			vertical: 'middle',
			wrapText: true,
		};
		const numFmt = '#,##0.00';
		const headerFont = { bold: true, size: 10 };
		const boldFont = { bold: true };

		if (isContractExport) {
			// ── Contract sheet: simple layout ──
			const contractHeaders = [
				'Full Name',
				'Position',
				'Contract Amount',
				'TDS Deduction (10%)',
				'In-Hand CTC',
			];

			const contractHeaderRow = sheet.getRow(6);
			contractHeaderRow.height = 24;
			contractHeaders.forEach((header, i) => {
				const cell = contractHeaderRow.getCell(i + 1);
				cell.value = header;
				cell.font = headerFont;
				cell.alignment = alignCenterMiddle;
				cell.fill = headerFill;
				cell.border = borderAll;
			});

			// Pre-compute totals
			let sumContract = 0,
				sumTds = 0,
				sumInHand = 0;

			slips.forEach((slip, index) => {
				const contractAmount = safeNum(slip.gross || slip.total_earnings);
				const tds = safeNum(slip.tds);
				// A Frappe-priced Contract slip (#501) reports its stored net
				// pay as the in-hand amount; subtracting only TDS from the
				// amount would invent a figure its other deductions contradict.
				const inHandCTC = isFrappePayrollSlip(slip)
					? safeNum(slip.net_pay)
					: contractAmount - tds;
				sumContract += contractAmount;
				sumTds += tds;
				sumInHand += inHandCTC;

				const row = sheet.getRow(7 + index);
				row.values = [
					safeStr(slip.full_name),
					safeStr(slip.position),
					contractAmount,
					tds,
					inHandCTC,
				];
				for (let c = 1; c <= 5; c++) {
					const cell = row.getCell(c);
					cell.border = borderAll;
					cell.alignment = c >= 3 ? alignRightMiddle : alignMiddle;
					if (c >= 3) cell.numFmt = numFmt;
				}
			});

			// Totals row
			const totalsRow = sheet.getRow(7 + slips.length);
			totalsRow.values = ['TOTAL', '', sumContract, sumTds, sumInHand];
			totalsRow.getCell(1).font = boldFont;
			for (let c = 1; c <= 5; c++) {
				const cell = totalsRow.getCell(c);
				cell.border = borderTotals;
				if (c >= 3) {
					cell.numFmt = numFmt;
					cell.font = boldFont;
					cell.alignment = alignRightMiddle;
				}
			}

			[25, 20, 18, 18, 18].forEach((w, i) => {
				sheet.getColumn(i + 1).width = w;
			});
		} else {
			// ── Payroll - Extensive salary breakdown ──
			const headers = [
				// Employee Info (1-5)
				'SR NO.',
				'Emp Code',
				'Full Name',
				'Position',
				'UAN',
				// Attendance (6-14)
				'PF No.',
				'ESIC No.',
				'Total Days',
				'Days Present',
				'Days Paid',
				'LWP Days',
				'Leave',
				'WeekOff',
				// Earnings (15-25)
				'Paid Holiday',
				'OT Hours',
				'BASIC',
				'DA',
				'HRA',
				'CONVEYANCE ALLOWANCE',
				'CALL ALLOWANCE',
				'OTHER ALLOWANCE',
				'PAID HOLIDAY AMOUNT',
				'BONUS',
				'OT AMOUNT',
				// More Earnings (25)
				'INCENTIVE',
				// Gross (26)
				'GROSS EARNING',
				// Deductions (27-35)
				'PROVIDENT FUND',
				'ESIC',
				'PROFESSIONAL TAX',
				'LOAN',
				'ADVANCE',
				'TDS',
				'RETENTION',
				'MLWF',
				'TOTAL DEDUCTION',
				// Net (36)
				'NET PAY',
				// Recorded Pay Basis, agreed amount and the hours/proration
				// evidence that priced the slip (#490, #492)
				'PAY BASIS',
				'AGREED AMOUNT',
				'PAYABLE HOURS',
				'MONTH WORKING DAYS',
				'PAID WORKING DAYS',
				'UNPAID LEAVE DAYS',
				// Additional Salary applied by a later run (#496)
				'ADDITIONAL SALARY (NET EFFECT)',
				'CORRECTION SOURCE MONTHS',
			];

			// Row 6: Headers
			const headerFont9 = { bold: true, size: 9 };
			const headerRow = sheet.getRow(6);
			headerRow.height = 30;
			headers.forEach((header, i) => {
				const cell = headerRow.getCell(i + 1);
				cell.value = header;
				cell.font = headerFont9;
				cell.alignment = alignCenterMiddle;
				cell.fill = headerFill;
				cell.border = borderAll;
			});
			// Highlight header cells for key columns
			headerRow.getCell(26).fill = {
				type: 'pattern',
				pattern: 'solid',
				fgColor: { argb: 'FFC6EFCE' },
			}; // GROSS
			headerRow.getCell(35).fill = {
				type: 'pattern',
				pattern: 'solid',
				fgColor: { argb: 'FFFFC7CE' },
			}; // DEDUCTIONS
			headerRow.getCell(36).fill = {
				type: 'pattern',
				pattern: 'solid',
				fgColor: { argb: 'FFFFEB9C' },
			}; // NET

			const alignCenterVertMiddle = {
				horizontal: 'center',
				vertical: 'middle',
			};
			const colCount = headers.length;

			// Pre-compute totals accumulators (columns 8..36, index 7..35)
			const totals = new Float64Array(colCount); // zero-initialized

			// Data rows - batch write
			for (let idx = 0; idx < slips.length; idx++) {
				const slip = slips[idx];
				const isFrappe = isFrappePayrollSlip(slip);
				// All numeric values use safeNum() to guarantee finite numbers (never NaN/Infinity/strings)
				const tds = safeNum(slip.tds);
				const totalDays = daysInMonth;
				const live = liveLwp.get(Number(slip.employee_id));
				// Live daily rows win for a legacy slip; an employee with no
				// attendance rows this month keeps the slip's recorded
				// classification. A Frappe slip (#501) always keeps its
				// recorded `lop_days`: that is the LWP evidence it was
				// priced from, and live rows fetched later must not move it.
				const lopDays =
					!isFrappe && live && live.hasRows
						? live.days
						: safeNum(slip.lop_days);
				const absentDays = Math.max(lopDays, safeNum(slip.days_absent));
				const daysLeave = safeNum(slip.days_leave);
				const weeklyOff = weeklyOffDaysInMonth;
				const daysPresent = Math.max(0, totalDays - weeklyOff - absentDays);
				const payableDays = Math.max(0, totalDays - lopDays);
				// Pay is settled at the hours logged: the slip's Gross already
				// carries the only absence effect there is, so this sheet never
				// re-prorates money for absent days (ADR-0009, ADR-0010).

				// Basic/DA come from the shared slip figures (src/lib/payroll.js) —
				// the same numbers the Payroll Slip document and both PDFs print, so
				// this sheet cannot split one slip two ways. The rest of the money
				// rows are the slip's own stored columns for that same reason.
				const agreedPay =
					slip.pay_basis === 'monthly' || slip.pay_basis === 'hourly';
				const slipMoney = slipFigures(slip, { scheduledDA });
				const basicFull = slipMoney.basic;
				const daFull = slipMoney.da;
				const basicPlusDa = slipMoney.basicPlusDa;
				const hraFull = safeNum(slip.hra);
				const conveyanceFull = safeNum(slip.conveyance);
				const callAllowanceFull = safeNum(slip.call_allowance);
				const otherAllowancesFull = safeNum(slip.other_allowances);
				const bonusFull = safeNum(slip.bonus);
				const incentive = safeNum(slip.incentive);
				const paidHoliday = safeNum(slip.paid_holiday);
				const otRateFull = safeNum(slip.ot_rate);

				// Basic/DA split should match salary structure + Manage Schedule exactly
				const basic = basicFull;
				const da = daFull;
				const hra = hraFull;
				const conveyance = conveyanceFull;
				const callAllowance = callAllowanceFull;
				const otherAllowances = otherAllowancesFull;
				const bonus = bonusFull;
				const otRate = otRateFull;
				// Gross = the slip's own earnings: Basic+DA plus the allowance
				// columns, exactly as the Payroll Slip stores them. A Frappe
				// slip (#501) or an agreed-pay slip (#486) instead reports its
				// recorded earnings total through the shared figures, never a
				// column re-sum; the legacy component computation is kept for
				// pre-cutover rows only.
				const computedGross =
					basicPlusDa +
					hra +
					conveyance +
					callAllowance +
					otherAllowances +
					paidHoliday +
					bonus +
					otRate +
					incentive;
				const recordedSlip = isFrappe || agreedPay;
				const gross = recordedSlip ? slipMoney.gross : computedGross;

				// Deductions read the slip's snapshot for the same reason.
				const pfEmployee = safeNum(slip.pf_employee);
				const esicEmployee = safeNum(slip.esic_employee);
				// PT is a flat FEBRUARY_PT in February for a legacy slip
				// (src/lib/payroll.js). A Frappe slip's stored PT is the
				// calculated statutory amount, and an agreed slip keeps the PT
				// it stored; both stand in every month.
				const isFebruary = isFebruaryMonth(month);
				const pt = recordedSlip
					? safeNum(slip.pt)
					: isFebruary
						? FEBRUARY_PT
						: safeNum(slip.pt);
				const empLoanAdvance = loanAdvanceBySlip.get(slip.id) || {
					loan: 0,
					advance: 0,
				};
				const loan = isFrappe
					? safeNum(slip.loan)
					: empLoanAdvance.loan || safeNum(slip.loan);
				const advance = isFrappe
					? safeNum(slip.advance)
					: empLoanAdvance.advance || safeNum(slip.advance);
				const retention = safeNum(slip.retention);
				// MLWF: a legacy slip deducts only in June and December, but
				// keeps the configured value in its profile. A Frappe slip
				// reports its stored MLWF exactly as calculated, in any month.
				const mlwf =
					isFrappe || monthNum === 6 || monthNum === 12
						? safeNum(slip.mlwf)
						: 0;
				// Recalculate total_deductions from pro-rated components for a
				// legacy slip. A Frappe slip's stored totals stand: they
				// already include every calculated deduction (TDS, LWF and
				// other deductions included), which this re-sum would drop.
				const baseDeductions =
					pfEmployee + esicEmployee + pt + mlwf + retention;
				const computedDeductions = baseDeductions + loan + advance;
				const totalDeductions = recordedSlip
					? slipMoney.deductions
					: computedDeductions;
				const adjustment = adjustmentBySlip.get(Number(slip.id)) ?? {
					net_effect: 0,
					source_months: [],
				};
				const additionalNet = safeNum(adjustment.net_effect);
				const sourceMonths = adjustment.source_months
					.map((value) => String(value).slice(0, 7))
					.join(', ');
				const netPay = recordedSlip
					? slipMoney.net
					: gross - totalDeductions + additionalNet;
				const otHours = safeNum(slip.overtime_hours);

				const row = sheet.getRow(7 + idx);
				// ExcelJS contiguous array: index 0 → column 1, index 1 → column 2, etc.
				row.values = [
					idx + 1,
					safeStr(slip.employee_code),
					safeStr(slip.full_name),
					safeStr(slip.position),
					safeStr(slip.uan),
					safeStr(slip.pf_no),
					safeStr(slip.esi_no) || '--',
					totalDays,
					daysPresent,
					payableDays,
					lopDays,
					daysLeave,
					6,
					0,
					otHours,
					basic,
					da,
					hra,
					conveyance,
					callAllowance,
					otherAllowances,
					paidHoliday,
					bonus,
					otRate,
					incentive,
					gross,
					pfEmployee,
					esicEmployee,
					pt,
					loan,
					advance,
					tds,
					retention,
					mlwf,
					totalDeductions,
					netPay,
					payBasisLabel(slip),
					payBasisAmount(slip),
					// Blank for legacy/monthly slips; a genuine hourly zero stays 0.
					slip.payable_hours == null ? '' : safeNum(slip.payable_hours),
					safeNum(slip.month_working_days),
					safeNum(slip.paid_working_days),
					safeNum(slip.unpaid_leave_days),
					additionalNet,
					sourceMonths,
				];

				// Accumulate totals for numeric columns (8..36 = index 7..35)
				totals[7] += totalDays;
				totals[8] += daysPresent;
				totals[9] += payableDays;
				totals[10] += lopDays;
				totals[11] += daysLeave;
				totals[12] += 4;
				totals[14] += otHours;
				totals[15] += basic;
				totals[16] += da;
				totals[17] += hra;
				totals[18] += conveyance;
				totals[19] += callAllowance;
				totals[20] += otherAllowances;
				totals[21] += paidHoliday;
				totals[22] += bonus;
				totals[23] += otRate;
				totals[24] += incentive;
				totals[25] += gross;
				totals[26] += pfEmployee;
				totals[27] += esicEmployee;
				totals[28] += pt;
				totals[29] += loan;
				totals[30] += advance;
				totals[31] += tds;
				totals[32] += retention;
				totals[33] += mlwf;
				totals[34] += totalDeductions;
				totals[35] += netPay;
				totals[42] += additionalNet;

				// Apply styles per cell
				for (let c = 1; c <= colCount; c++) {
					const cell = row.getCell(c);
					cell.border = borderAll;
					if (c <= 2) {
						cell.alignment = alignCenterVertMiddle;
					} else if ((c >= 8 && c <= 36) || c === 43) {
						cell.numFmt = numFmt;
						cell.alignment = alignRightMiddle;
					} else {
						cell.alignment = alignMiddle;
					}
				}
			}

			// Totals row
			const totalsRowNum = 7 + slips.length;
			const totalsRow = sheet.getRow(totalsRowNum);
			const totalsValues = ['', '', 'TOTAL'];
			for (let c = 4; c <= colCount; c++) {
				totalsValues.push((c >= 8 && c <= 36) || c === 43 ? totals[c - 1] : '');
			}
			totalsRow.values = totalsValues;
			totalsRow.getCell(3).font = { bold: true, size: 10 };
			for (let c = 1; c <= colCount; c++) {
				const cell = totalsRow.getCell(c);
				cell.border = borderTotals;
				if (c >= 8 && c <= 36) {
					cell.numFmt = numFmt;
					cell.font = boldFont;
					cell.alignment = alignRightMiddle;
				}
			}

			// Column widths
			[
				6, 12, 22, 16, 15, 20, 15, 10, 10, 10, 10, 8, 8, 10, 8, 12, 10, 10, 16,
				14, 14, 14, 10, 8, 10, 14, 14, 10, 14, 10, 10, 10, 12, 10, 14, 14, 12,
				14, 10, 10, 10, 20, 22,
			].forEach((w, i) => {
				sheet.getColumn(i + 1).width = w;
			});
		}

		const buffer = await workbook.xlsx.writeBuffer();
		const uint8 = new Uint8Array(buffer);
		const filename = `Salary_Sheet_${month.substring(0, 7)}.xlsx`;

		// Use native Response (not NextResponse) to avoid any App Router body transformations.
		// Do NOT set Content-Length — next.config compress:true gzips the body and
		// an explicit Content-Length referring to the raw size would truncate the download.
		return new Response(uint8, {
			status: 200,
			headers: {
				'Content-Type':
					'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
				'Content-Disposition': `attachment; filename="${filename}"`,
				'Cache-Control': 'no-store',
			},
		});
	} catch (error) {
		console.error('GET /api/payroll/export-sheet error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to export salary sheet',
				details: error.message,
			},
			{ status: 500 }
		);
	} finally {
		if (db) db.release();
	}
}
