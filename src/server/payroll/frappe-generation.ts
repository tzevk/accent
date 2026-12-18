import type { Connection, PoolConnection } from 'mysql2/promise';
import { professionalTaxFrequency } from '@/lib/payroll-frappe-india';
import type { PayrollRunMember } from '@/lib/payroll-run-roster';
import { loadFrappePaymentCalendars } from './frappe-calendar';
import { loadPendingFrappePayrollCorrections } from './frappe-corrections';
import {
	loadFrappeTaxHistory,
	prepareFrappeIncomeTax,
	priorProfessionalTax,
} from './frappe-history';
import type { FrappePayrollInputs } from './frappe-input-store';
import { priceFrappePayroll } from './frappe-price';

/** Load shared period evidence once, then price each employee independently. */
export async function prepareFrappeGeneration(
	db: Connection | PoolConnection,
	month: string,
	members: readonly PayrollRunMember[],
	inputs: ReadonlyMap<number, FrappePayrollInputs>
) {
	const calendars = await loadFrappePaymentCalendars(db, month, members);
	const [year, monthNumber] = month.split('-').map(Number);
	const periodEnd = new Date(Date.UTC(year, monthNumber, 0))
		.toISOString()
		.slice(0, 10);
	const idsWithHistory = members.flatMap(({ employee_id }) => {
		const input = inputs.get(employee_id);
		const calendar = calendars.get(employee_id);
		if (!input || !calendar) return [];
		const frequency = professionalTaxFrequency(
			input.india?.employmentState,
			periodEnd
		);
		return input.incomeTax ||
			(input.india?.enableProfessionalTax && frequency !== 'monthly')
			? [employee_id]
			: [];
	});
	const history = await loadFrappeTaxHistory(db, month, idsWithHistory);
	const corrections = await loadPendingFrappePayrollCorrections(
		db,
		month,
		members.map((member) => member.employee_id)
	);
	return (member: PayrollRunMember) => {
		const input = inputs.get(member.employee_id);
		const calendar = calendars.get(member.employee_id);
		if (!input?.terms || !calendar)
			throw new Error(
				'Payroll inputs are unavailable. Review the Salary Profile and calendar.'
			);
		const prior = history.get(member.employee_id) ?? [];
		try {
			return priceFrappePayroll({
				employeeId: member.employee_id,
				month,
				employmentStart: member.employment_start,
				employmentEnd: member.employment_end,
				profileId: input.profileId,
				terms: input.terms,
				timesheet: input.timesheet,
				corrections: corrections.get(member.employee_id),
				calendar,
				periodEnd,
				india: input.india,
				indiaHistory: input.india?.enableProfessionalTax
					? priorProfessionalTax(
							prior,
							month,
							professionalTaxFrequency(input.india.employmentState, periodEnd)
						)
					: undefined,
				incomeTax: input.incomeTax
					? prepareFrappeIncomeTax(
							input.incomeTax,
							prior,
							month,
							member.employment_start,
							member.employment_end
						)
					: null,
			});
		} catch (error) {
			throw new Error(
				`${member.name} (${member.employee_code}): ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error }
			);
		}
	};
}
