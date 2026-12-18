import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { Connection, PoolConnection } from 'mysql2/promise';
import { add, R, toNumber } from '@/lib/money';
import type { FrappeIncomeTaxInput } from '@/lib/payroll-frappe-income-tax';
import type { FrappeStoredIncomeTaxConfig } from './frappe-input-store';

interface TaxHistoryRow {
	employee_id: number;
	month: string;
	gross_pay: string | number;
	professional_tax: string | number | null;
	taxable_earnings: string | number | null;
	tax_deducted: string | number | null;
}

export async function loadFrappeTaxHistory(
	connection: Connection | PoolConnection,
	month: string,
	employeeIds: readonly number[]
) {
	const history = new Map<number, TaxHistoryRow[]>();
	if (employeeIds.length === 0) return history;
	const db = drizzle({ client: connection });
	const [rows] = await db.execute(sql`
		SELECT ps.employee_id, DATE_FORMAT(ps.month, '%Y-%m-01') AS month,
		       ps.total_earnings AS gross_pay, ps.pt AS professional_tax,
		       JSON_VALUE(ps.frappe_snapshot, '$.taxableEarnings') AS taxable_earnings,
		       JSON_VALUE(ps.frappe_snapshot, '$.taxDeducted') AS tax_deducted
		  FROM payroll_slips ps
		  LEFT JOIN payroll_runs pr ON pr.year = YEAR(ps.month) AND pr.month = MONTH(ps.month)
		       AND pr.run_number = 1
		 WHERE ps.month >= ${fiscalYearStart(month)} AND ps.month < ${month}
		   AND ps.employee_id IN (${sql.join(
					employeeIds.map((id) => sql`${id}`),
					sql`, `
				)})
		   AND (
		       (ps.frappe_snapshot IS NOT NULL AND ps.frappe_submitted_at IS NOT NULL)
		       OR (ps.frappe_snapshot IS NULL AND
		           (pr.status IN ('finalized', 'paid') OR (pr.id IS NULL AND ps.payment_status = 'paid')))
		   )
		 ORDER BY ps.month
	`);
	for (const row of rows as unknown as TaxHistoryRow[]) {
		const list = history.get(row.employee_id);
		if (list) list.push(row);
		else history.set(row.employee_id, [row]);
	}
	return history;
}

function fiscalYearStart(month: string): string {
	const year = Number(month.slice(0, 4));
	return `${Number(month.slice(5, 7)) < 4 ? year - 1 : year}-04-01`;
}

export function priorProfessionalTax(
	rows: readonly TaxHistoryRow[],
	month: string,
	frequency: 'monthly' | 'half-yearly' | 'yearly'
) {
	let gross = R(0);
	let paid = R(0);
	const fiscalStart = fiscalYearStart(month);
	const halfStart = `${fiscalStart.slice(0, 4)}-10-01`;
	if (frequency !== 'monthly') {
		for (const row of rows) {
			if (
				frequency === 'half-yearly' &&
				month >= halfStart &&
				row.month < halfStart
			)
				continue;
			gross = add(gross, row.gross_pay);
			paid = add(paid, row.professional_tax ?? 0);
		}
	}
	return {
		priorPeriodGrossPay: toNumber(gross),
		priorPeriodProfessionalTaxDeducted: toNumber(paid),
	};
}

const monthNumber = (month: string) =>
	Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

export function prepareFrappeIncomeTax(
	config: FrappeStoredIncomeTaxConfig,
	rows: readonly TaxHistoryRow[],
	month: string,
	joining: string | null,
	relieving: string | null
): FrappeIncomeTaxInput {
	const fiscalStart = monthNumber(fiscalYearStart(month));
	const current = monthNumber(month);
	const start = Math.max(
		fiscalStart,
		joining ? monthNumber(joining) : fiscalStart
	);
	const end = relieving
		? Math.min(fiscalStart + 11, monthNumber(relieving))
		: fiscalStart + 11;
	const { opening } = config;
	const openingEnd = opening ? monthNumber(opening.throughMonth) : start - 1;
	if (opening && (openingEnd < fiscalStart || openingEnd >= current)) {
		throw new Error(
			'Reviewed opening tax balances must end before this month within its financial year.'
		);
	}
	const priorByMonth = new Map(
		rows.map((row) => [monthNumber(row.month), row])
	);
	let taxable = R(0);
	let taxPaid = R(0);
	for (let index = Math.max(start, openingEnd + 1); index < current; index++) {
		const prior = priorByMonth.get(index);
		if (
			!prior ||
			prior.taxable_earnings === null ||
			prior.tax_deducted === null
		) {
			const missingMonth = `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
			throw new Error(
				`Income Tax needs a finalized calculation or reviewed opening balances for ${missingMonth}.`
			);
		}
		taxable = add(taxable, prior.taxable_earnings);
		taxPaid = add(taxPaid, prior.tax_deducted);
	}
	return {
		slab: config.slab,
		otherIncomes: config.otherIncomes,
		declarationExemptionAmount: config.declarationExemptionAmount,
		proofExemptionAmount: config.proofExemptionAmount,
		deductTaxForUnsubmittedProof: current === fiscalStart + 11,
		previousTaxableEarnings: toNumber(taxable),
		previousTaxPaid: toNumber(taxPaid),
		openingTaxableEarnings: opening?.taxableEarnings,
		openingTaxDeducted: opening?.taxDeducted,
		remainingSubPeriods: Math.max(1, end - current + 1),
	};
}
