'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import type {
	PayrollAgreement,
	PayrollAgreementCommandInput,
} from '@/lib/payroll-agreement';

/**
 * Client reads/writes for reviewed Payroll Agreements (#501).
 *
 * The route is payroll-authorized; these hooks add no permission of their
 * own. A successful command invalidates only this Employee's agreements.
 */

export interface PayrollAgreementsPayload {
	success: true;
	data: { agreements: PayrollAgreement[]; canUpdate: boolean };
}

export type PayrollAgreementCommandResult =
	| { operation: 'copy'; copied: number }
	| { operation: 'review' };

interface PayrollAgreementCommandPayload {
	success: true;
	data: PayrollAgreementCommandResult;
}

const AGREEMENTS_URL = '/api/payroll/salary-profile/agreements';

export function usePayrollAgreements(employeeId: number, enabled = true) {
	return useQuery<PayrollAgreementsPayload>({
		queryKey: ['payroll-agreements', employeeId],
		queryFn: () =>
			apiGet<PayrollAgreementsPayload>(AGREEMENTS_URL, {
				employee_id: employeeId,
			}),
		enabled: enabled && Number.isInteger(employeeId) && employeeId > 0,
	});
}

export function usePayrollAgreementCommand(employeeId: number) {
	const queryClient = useQueryClient();
	return useMutation<
		PayrollAgreementCommandResult,
		Error,
		PayrollAgreementCommandInput
	>({
		mutationFn: async (input) => {
			const response = await apiPost<PayrollAgreementCommandPayload>(
				AGREEMENTS_URL,
				input
			);
			return response.data;
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: ['payroll-agreements', employeeId],
			});
		},
	});
}
