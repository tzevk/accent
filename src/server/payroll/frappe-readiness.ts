import { usesFrappePayroll } from '@/lib/payroll-frappe-period';
import type { PayrollRunRoster } from '@/lib/payroll-run-roster';
import {
	loadFrappePayrollInputs,
	type FrappePayrollInputsDb,
} from './frappe-input-store';

/** Resolve the new pricing prerequisites without making legacy CTC a pay input. */
export async function applyFrappePayrollReadiness(
	db: FrappePayrollInputsDb,
	roster: PayrollRunRoster,
	recorded = new Set<number>()
) {
	if (!usesFrappePayroll(roster.month)) return null;
	const candidates = roster.members.filter(
		(member) =>
			!member.issue && member.salary_issue !== 'salary_profile_ambiguous'
	);
	const failures = new Map<number, string>();
	const pending = candidates.filter(
		(member) => !recorded.has(member.employee_id)
	);
	const inputs = await loadFrappePayrollInputs(
		db,
		roster.month,
		pending,
		(employeeId, error) => {
			failures.set(employeeId, error.code);
		}
	);
	for (const member of candidates) {
		const id = member.employee_id;
		if (inputs.has(id) || recorded.has(id)) member.salary_issue = null;
		else if (member.salary_issue === null) {
			const failure = failures.get(id);
			member.salary_issue =
				failure === 'timesheet_not_approved'
					? 'payroll_timesheet_unsubmitted'
					: failure === 'employee_state_missing'
						? 'payroll_state_missing'
						: 'payroll_terms_unreviewed';
		}
	}
	return inputs;
}
