'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import type { RecordedPayrollCalculationSettings } from '@/server/payroll/calculation-settings';

/**
 * Client reads/writes for reviewed payroll calculation settings (#501).
 *
 * The route is payroll-authorized; these hooks add no permission of their
 * own. A successful record invalidates only this settings list. The command
 * carries no id, version, or actor: the server assigns those from the
 * session.
 */

export interface PayrollCalculationSettingsPayload {
	success: true;
	data: {
		settings: RecordedPayrollCalculationSettings[];
		canUpdate: boolean;
	};
}

export interface PayrollCalculationSettingsCommand {
	effectiveFrom: string;
	effectiveTo: string | null;
	payrollBasedOn: 'Leave' | 'Attendance';
	includeHolidaysInTotalWorkingDays: boolean;
	considerMarkedAttendanceOnHolidays: boolean;
	considerUnmarkedAttendanceAs: 'Present' | 'Absent';
	dailyWagesFractionForHalfDay: string;
	rounding: 'bankers-legacy' | 'bankers' | 'commercial';
	reason: string;
}

interface RecordPayload {
	success: true;
	data: RecordedPayrollCalculationSettings;
}

const SETTINGS_URL = '/api/payroll/calculation-settings';
const SETTINGS_QUERY_KEY = ['payroll-calculation-settings'] as const;

export function usePayrollCalculationSettings() {
	return useQuery<PayrollCalculationSettingsPayload>({
		queryKey: SETTINGS_QUERY_KEY,
		queryFn: () => apiGet<PayrollCalculationSettingsPayload>(SETTINGS_URL),
	});
}

export function useRecordPayrollCalculationSettings() {
	const queryClient = useQueryClient();
	return useMutation<
		RecordedPayrollCalculationSettings,
		Error,
		PayrollCalculationSettingsCommand
	>({
		mutationFn: async (input) => {
			const response = await apiPost<RecordPayload>(SETTINGS_URL, input);
			return response.data;
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: SETTINGS_QUERY_KEY,
			});
		},
	});
}
