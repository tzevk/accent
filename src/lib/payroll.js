import { R, add, flagEnabled, sub, toNumber } from '@/lib/money';

/**
 * Download filename for one Payroll Slip's PDF. The single-slip shape, so a
 * slip carries the same name whether an admin exports it or the employee
 * downloads it from /api/me/payslips/pdf.
 */
export function slipPdfFilename(slip) {
	const slipMonth = String(slip.month || '');
	return `Payroll_Slip_${slip.employee_name?.replace(/\s+/g, '_') || slip.employee_id}_${slipMonth.substring(0, 7)}.pdf`;
}

/** First-of-month date for a slip month, which arrives as `YYYY-MM` or `YYYY-MM-DD`. */
const monthDate = (month) =>
	`${(month instanceof Date ? month.toISOString() : String(month)).slice(0, 7)}-01`;

/** A numeric read of a column that may be a DECIMAL string, null or missing. */
export const safeNum = (v) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};

/**
 * The six money figures of one Payroll Slip, derived in exactly one place.
 *
 * A Payroll Slip is a snapshot (GLOSSARY.md): the Basic, DA and the three totals
 * below are what payroll computed and paid for that month, so the slip's own
 * columns win. A reader that re-prices them from today's Salary Profile is how
 * one slip reports two amounts at once — and how the printed slip stops adding
 * up, because its rows move while its totals do not.
 *
 * The repair for a slip whose Basic column is missing or zero comes first from
 * its recorded/confirmed salary context (`salary_context.figure_basic`, see
 * @/lib/payroll-slip-salary); raw rows that already carry explicit canonical
 * evidence may still supply the Salary Profile Basic, Profile Basic+DA, then
 * the legacy Salary Structure (ADR-0001). Every candidate is compared as a
 * NUMBER: a stored `"0.00"` is a real zero and falls through to the next
 * source, which string truthiness would get wrong.
 *
 * `scheduledDA` is the month's DA Component Rate (`resolveScheduledDA`) and
 * stays authoritative for DA (ADR-0001, #248): a percentage-valued or absent
 * rate is 0 and the slip's own DA stands in. When a fixed rate replaces the
 * slip's DA, Basic absorbs the difference, so the snapshot's Basic+DA — the
 * number the month was computed with — never moves.
 *
 * Takes a RAW slip row, the shape the queries select. A row that has already
 * been through this (its `basic` is the derived one) must not be fed back in —
 * readers of a normalized row take `gross`/`deductions`/`net` from here and
 * leave Basic and DA as they were written.
 */
export function slipFigures(row, { scheduledDA = 0 } = {}) {
	const storedDa = safeNum(row.da_used) || safeNum(row.da);
	const storedBasic = safeNum(row.basic);
	// Salary figures go through the money library, never float arithmetic
	// (AGENTS.md): drift from a `+` here would reach every reader at once.
	//
	// The only profile-derived Basic fallback is the recorded/confirmed context
	// attached by @/lib/payroll-slip-salary. A later/current profile is never
	// read into a historical slip. The profile_*/structure_* keys stay explicit
	// raw-row evidence inputs for existing callers; no assigned route joins a
	// current profile into them (issue #441).
	const context =
		row.salary_context && typeof row.salary_context === 'object'
			? row.salary_context
			: null;
	const canonicalBasicPlusDa = Math.max(
		0,
		safeNum(context?.figure_basic) ||
			safeNum(row.profile_basic) ||
			safeNum(row.profile_basic_plus_da) ||
			safeNum(row.structure_basic_salary)
	);
	const basicPlusDa =
		storedBasic > 0 ? add(storedBasic, storedDa) : R(canonicalBasicPlusDa);
	const da = R(scheduledDA > 0 ? scheduledDA : storedDa);
	const basic = sub(basicPlusDa, da);

	return {
		basic: toNumber(basic.lt(0) ? R(0) : basic),
		da: toNumber(da),
		basicPlusDa: toNumber(basicPlusDa),
		// The slip's own earnings total; its `gross` column is the full-month
		// contractual gross, so it only stands in for a slip that has no total.
		gross: safeNum(row.total_earnings) || safeNum(row.gross),
		deductions: safeNum(row.total_deductions),
		net: safeNum(row.net_pay),
	};
}

/**
 * Absent days printed on a Payroll Slip. The generated slip records authored
 * absence (`days_absent` — zero for days outside a partial-month employment
 * window and for half days). Use that recorded count when present; older rows
 * without it keep the legacy working-days minus payable-days reading.
 */
export function slipAbsentDaysLabel(row) {
	const recorded = row?.days_absent;
	if (
		recorded !== null &&
		recorded !== undefined &&
		String(recorded).trim() !== ''
	) {
		return safeNum(recorded).toFixed(1);
	}
	const standard = safeNum(row?.standard_working_days);
	const payable = safeNum(row?.payable_days);
	if (standard && payable) return (standard - payable).toFixed(1);
	return String(row?.lop_days || '0.0');
}

/**
 * The same six figures for a row the slips listing has ALREADY normalized —
 * the shape `/api/payroll/slips` returns and `normalizeSlips` hands the PDF.
 *
 * Its Basic, DA and Basic+DA are the derivation's own output, so this never
 * re-derives them: feeding a normalized row back through `slipFigures` would
 * take the row's derived Basic and the raw `da_used` behind it and move the
 * split a second time — a reader showing Basic the slip document does not.
 * Readers of a normalized row use this; readers of a raw row use `slipFigures`.
 */
export function normalizedSlipFigures(row) {
	return {
		basic: safeNum(row.basic),
		da: safeNum(row.da),
		basicPlusDa: safeNum(row.basic_plus_da_source),
		gross: safeNum(row.total_earnings) || safeNum(row.gross),
		deductions: safeNum(row.total_deductions),
		net: safeNum(row.net_pay),
	};
}

/** The calculation snapshot recorded on a slip, as an object or null. */
const snapshotOf = (row) => {
	const raw = row?.calculation_snapshot;
	if (!raw) return null;
	if (typeof raw === 'string') {
		try {
			const parsed = JSON.parse(raw);
			return parsed && typeof parsed === 'object' ? parsed : null;
		} catch {
			return null;
		}
	}
	return typeof raw === 'object' ? raw : null;
};

/** A profile flag stored as 1/'1'/true/'true' by the draft and legacy calculators. */
const componentEnabled = flagEnabled;

/**
 * The salary-sheet TDS rounding detail recorded on one slip: the applied
 * deduction (`row.tds`) beside the unrounded percentage result it came
 * from, its base (gross less bonus), and the rounding rule. Returns null
 * for slips priced before the sheet rule or without a percentage TDS.
 */
export function tdsRoundingDetail(row) {
	const snapshot = snapshotOf(row);
	const tax = snapshot?.income_tax;
	if (!tax || typeof tax !== 'object') return null;
	const raw = tax.tds_unrounded;
	if (raw === null || raw === undefined || raw === '') return null;
	const unrounded = Number(raw);
	const appliedRaw = row?.tds ?? tax.tds;
	const applied = safeNum(appliedRaw);
	if (!Number.isFinite(unrounded)) return null;
	const baseRaw = tax.tds_base;
	const base =
		baseRaw === null || baseRaw === undefined || baseRaw === ''
			? null
			: Number(baseRaw);
	return {
		applied,
		unrounded,
		base: base !== null && Number.isFinite(base) ? base : null,
		rounding: typeof tax.tds_rounding === 'string' ? tax.tds_rounding : null,
		percentage:
			tax.tds_percentage === null || tax.tds_percentage === undefined
				? null
				: Number(tax.tds_percentage),
	};
}

/**
 * Every component of one recorded Payroll Slip, read the way every output
 * must read it (#513): the dashboard, the employee's own view, the individual
 * and bulk PDFs and the Excel sheet all reconcile to the slip's stored
 * columns — never re-priced from a current Salary Profile.
 *
 * Sources, in order, per component family:
 *  - Totals and the statutory/allowance columns are the slip's own stored
 *    columns, with Basic/DA from `figures` (`slipFigures` for a raw row,
 *    `normalizedSlipFigures` for an already-normalized one).
 *  - Professional Tax and the three totals are the slip's stored amounts
 *    verbatim, in every month: a February slip whose stored PT is not ₹300
 *    still reads at its stored PT, deductions and net (#513). No reader
 *    re-prices statutory amounts at display time.
 *  - Overtime amount, the loan/advance/other recoveries split and the
 *    employer contributions come from the recorded `calculation_snapshot`
 *    when the slip has one — the frozen pricing record. The persisted
 *    `ot_rate` column on those slips holds the overtime RATE, so it is only
 *    read as an amount on snapshot-less legacy slips. Without a snapshot,
 *    loan/advance fall back to the recorded salary context's agreement —
 *    the period-effective agreement the slip was priced from, never a
 *    current profile — and finally to explicit row fields (`loan_recovery`/
 *    `advance_deduction`, then legacy `loan`/`advance`). `otherDeductions`
 *    is the remainder of the stored `other_deductions` column (which held
 *    loan + advance + other), so the three lines sum back to that column.
 *  - The signed adjustment (#515) is already inside gross/total_earnings:
 *    `adjustmentAmount` is its display line, counted once. The durable
 *    `payroll_slips.adjustment_amount` column wins when non-zero; otherwise
 *    the snapshot totals/items recorded at pricing time stand in.
 */
export function recordedSlipComponents(row, { figures } = {}) {
	const derivedFigures = figures || slipFigures(row);
	const snapshot = snapshotOf(row);
	const context =
		row?.salary_context && typeof row.salary_context === 'object'
			? row.salary_context
			: null;
	const contextProfile =
		context?.agreement_source === 'employee_salary_profile'
			? context.profile
			: null;

	const pt = safeNum(row?.pt);
	const deductionsTotal = derivedFigures.deductions;
	const net = derivedFigures.net;

	const recoveryItem = (code) =>
		Array.isArray(snapshot?.recoveries)
			? snapshot.recoveries.find((item) => item?.code === code)
			: undefined;
	const firstAmount = (...values) => {
		for (const value of values) {
			if (value != null) return safeNum(value);
		}
		return 0;
	};
	// Precedence: the frozen snapshot, then the recorded salary context's
	// agreement (the evidence legacy slips were priced from, #441), then
	// explicit row fields older callers supplied. A snapshot zero is a real
	// zero — the agreement has changed since, and the slip must not move.
	const loanRecovery = firstAmount(
		snapshot?.deductions?.loan_recovery,
		recoveryItem('loan_recovery')?.amount,
		contextProfile && componentEnabled(contextProfile.loan_active)
			? contextProfile.loan_amount_per_month
			: null,
		row?.loan_recovery,
		row?.loan
	);
	const advanceDeduction = firstAmount(
		snapshot?.deductions?.advance_deduction,
		recoveryItem('advance_deduction')?.amount,
		contextProfile && componentEnabled(contextProfile.advance_active)
			? contextProfile.advance_amount
			: null,
		row?.advance_deduction,
		row?.advance
	);
	const otherRecovery = recoveryItem('other_deductions');
	const otherRemainder = sub(
		sub(safeNum(row?.other_deductions), loanRecovery),
		advanceDeduction
	);
	const otherDeductions = otherRecovery
		? safeNum(otherRecovery.amount)
		: toNumber(otherRemainder.lt(0) ? R(0) : otherRemainder);

	const adjustments = (
		Array.isArray(snapshot?.adjustments) ? snapshot.adjustments : []
	).map((item) => {
		const adjustment = {
			code: item?.code ?? 'payroll_adjustment',
			label: item?.label ?? 'Adjustment',
			amount: safeNum(item?.amount),
		};
		for (const key of [
			'adjustment_id',
			'original_slip_id',
			'target_month',
			'reason',
			'created_by',
		]) {
			if (item?.[key] != null) adjustment[key] = item[key];
		}
		return adjustment;
	});
	const adjustmentsSum = toNumber(
		adjustments.reduce((sum, item) => add(sum, item.amount), R(0))
	);
	const columnAdjustment =
		row?.adjustment_amount == null ? null : safeNum(row.adjustment_amount);
	const snapshotAdjustmentTotal =
		snapshot?.totals?.adjustment_amount == null
			? null
			: safeNum(snapshot.totals.adjustment_amount);
	const adjustmentAmount = columnAdjustment
		? columnAdjustment
		: (snapshotAdjustmentTotal ?? adjustmentsSum);

	const overtimeAmount =
		snapshot?.earnings?.overtime_amount != null
			? safeNum(snapshot.earnings.overtime_amount)
			: safeNum(row?.ot_rate);

	const employerValue = (column, snapshotKey) =>
		row?.[column] != null
			? safeNum(row[column])
			: safeNum(snapshot?.employer_contributions?.[snapshotKey]);
	const employer = {
		pf_employer: employerValue('pf_employer', 'pf_employer'),
		esic_employer: employerValue('esic_employer', 'esic_employer'),
		mlwf_employer: employerValue('mlwf_employer', 'mlwf_employer'),
		insurance: employerValue('insurance', 'insurance'),
		gratuity: employerValue('gratuity', 'gratuity'),
		pf_admin: employerValue('pf_admin', 'pf_admin'),
		edli: employerValue('edli', 'edli'),
	};
	const employerComponentsTotal = toNumber(
		Object.values(employer).reduce((sum, value) => add(sum, value), R(0))
	);
	const totalEmployerContributions =
		safeNum(row?.total_employer_contributions) || employerComponentsTotal;
	const employerCost =
		safeNum(row?.employer_cost) ||
		toNumber(add(derivedFigures.gross, totalEmployerContributions));

	// Priced basis earnings for the new explicit terms (#509): hourly
	// regular pay lives only in the snapshot, and a single-component
	// monthly agreement prices as one Monthly earnings component with
	// the industry heads at zero. Either recorded line sums the
	// earnings rows back to the stored gross next to the other heads.
	const basisEarnings = [
		...(snapshot?.pay_basis === 'hourly' &&
		snapshot?.earnings?.hourly_regular_amount != null
			? [
					{
						code: 'hourly_regular',
						label: 'HOURLY REGULAR PAY',
						amount: safeNum(snapshot.earnings.hourly_regular_amount),
					},
				]
			: []),
		...(snapshot?.pay_basis === 'monthly' &&
		Array.isArray(snapshot?.monthly_preview?.components) &&
		snapshot.monthly_preview.components.some(
			(component) => component?.code === 'monthly_earnings'
		)
			? [
					{
						code: 'monthly_earnings',
						label: 'MONTHLY EARNINGS',
						amount: safeNum(snapshot.earnings?.monthly_earnings_prorated),
					},
				]
			: []),
	];
	const earnings = [
		...basisEarnings,
		{ code: 'basic', label: 'BASIC', amount: derivedFigures.basic },
		{ code: 'da', label: 'DA', amount: derivedFigures.da },
		{ code: 'hra', label: 'HRA', amount: safeNum(row?.hra) },
		{
			code: 'conveyance',
			label: 'CONVEYANCE ALLOWANCE',
			amount: safeNum(row?.conveyance),
		},
		{
			code: 'call_allowance',
			label: 'CALL ALLOWANCE',
			amount: safeNum(row?.call_allowance),
		},
		{
			code: 'other_allowances',
			label: 'OTHER ALLOWANCE',
			amount: safeNum(row?.other_allowances),
		},
		{
			code: 'paid_holiday',
			label: 'PAID HOLIDAY AMOUNT',
			amount: safeNum(row?.paid_holiday),
		},
		{ code: 'bonus', label: 'BONUS', amount: safeNum(row?.bonus) },
		{ code: 'overtime', label: 'OT AMOUNT', amount: overtimeAmount },
		{ code: 'incentive', label: 'INCENTIVE', amount: safeNum(row?.incentive) },
		{ code: 'adjustments', label: 'ADJUSTMENTS', amount: adjustmentAmount },
	];
	const deductions = [
		{
			code: 'pf_employee',
			label: 'PROVIDENT FUND',
			amount: safeNum(row?.pf_employee),
		},
		{
			code: 'esic_employee',
			label: 'ESIC',
			amount: safeNum(row?.esic_employee),
		},
		{ code: 'pt', label: 'PROFESSIONAL TAX', amount: pt },
		{ code: 'loan_recovery', label: 'LOAN', amount: loanRecovery },
		{ code: 'advance_deduction', label: 'ADVANCE', amount: advanceDeduction },
		{ code: 'tds', label: 'TDS', amount: safeNum(row?.tds) },
		{
			code: 'retention',
			label: 'RETENTION AMOUNT',
			amount: safeNum(row?.retention),
		},
		{ code: 'mlwf', label: 'MLWF', amount: safeNum(row?.mlwf) },
		{ code: 'lwf', label: 'LABOUR WELFARE FUND', amount: safeNum(row?.lwf) },
		{
			code: 'other_deductions',
			label: 'OTHER DEDUCTIONS',
			amount: otherDeductions,
		},
	];

	return {
		earnings,
		deductions,
		adjustments,
		adjustmentAmount,
		overtimeAmount,
		loanRecovery,
		advanceDeduction,
		otherDeductions,
		pt,
		gross: derivedFigures.gross,
		deductionsTotal,
		net,
		employer: {
			...employer,
			totalEmployerContributions,
			employerCost,
		},
		totalEmployerContributions,
		employerCost,
	};
}

/**
 * The reconciled money fields a normalized slip row carries (#513): the
 * components' PT and totals, plus the signed adjustment line. Writing these
 * onto the listing/PDF row is what makes every downstream reader — which
 * reads `pt`/`total_deductions`/`net_pay` straight off the row — show the
 * same stored figures without re-deriving them.
 */
export function reconciledSlipFields(components) {
	return {
		pt: components.pt,
		total_deductions: components.deductionsTotal,
		net_pay: components.net,
		total_earnings: components.gross,
		adjustment_amount: components.adjustmentAmount,
	};
}

/**
 * The DA Component Rate in force on a date, or null when none is scheduled.
 *
 * `payroll_schedules` is the single source for every component rate, DA
 * included (ADR-0001, #248), so the run dashboard, the Excel export, the
 * Payroll Slip PDF and the DA endpoint all read it through here rather than
 * each carrying their own copy of the lookup — a rate entered once is then the
 * same number everywhere.
 */
export async function findEffectiveDAOn(db, forDate) {
	const [rows] = await db.execute(
		`SELECT value_type, value, effective_from, effective_to
       FROM payroll_schedules
       WHERE component_type = 'da' AND is_active = 1
         AND effective_from <= ?
         AND (effective_to IS NULL OR effective_to >= ?)
       ORDER BY effective_from DESC, id DESC
       LIMIT 1`,
		[forDate, forDate]
	);
	return rows[0] || null;
}

/**
 * The fixed DA amount in force for a month. A percentage-valued DA row, or no
 * row at all, contributes nothing to the fixed amount readers expect.
 */
export async function resolveScheduledDA(db, month) {
	const row = await findEffectiveDAOn(db, monthDate(month));
	return !row || row.value_type === 'percentage' ? 0 : Number(row.value) || 0;
}

/**
 * The bulk-PDF endpoint also serves a single slip when it is scoped to one
 * employee and month: the Payroll Slip detail route asks it for the document,
 * so its URL and download filename are derived in exactly one place.
 */
export function payrollSlipPdfRequest(slip) {
	const slipMonth = String(slip.month || '');

	return {
		url: `/api/payroll/bulk-pdf?month=${slipMonth}&employee_id=${slip.employee_id}`,
		filename: slipPdfFilename(slip),
	};
}

/**
 * The employee's own Payroll Slip PDF: the self-service endpoint, whose
 * identity comes from the session rather than the query, and the same
 * filename an admin export of that slip carries.
 */
export function myPayrollSlipPdfRequest(slip) {
	return {
		url: `/api/me/payslips/pdf?month=${String(slip.month || '').substring(0, 10)}`,
		filename: slipPdfFilename(slip),
	};
}
