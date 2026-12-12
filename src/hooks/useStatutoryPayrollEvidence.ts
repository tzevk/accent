'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api-client';
import type {
	StatutoryCompanySettingsRecord,
	StatutoryEmployeeEligibilityRecord,
	StatutoryOpeningRecord,
} from '@/lib/statutory-payroll-evidence';
import type { StatutoryPayrollEvidenceCommand } from '@/server/payroll-statutory-evidence';

/**
 * Client reads/writes for reviewed statutory payroll evidence (#501).
 *
 * The route is payroll-authorized; these hooks add no permission of their
 * own. The company key is the caller's explicit identity and is passed
 * through unchanged — never resolved or defaulted here. A successful
 * command invalidates this Employee's statutory evidence reads.
 */

export interface StatutoryEvidenceBlocker {
	code: string;
	message: string;
	figure?: string;
	months?: readonly string[];
	recordId?: number;
	recordIds?: readonly number[];
	month?: string;
}

export interface StatutoryEvidenceReadiness {
	kind: 'ready' | 'blocked';
	reasons: readonly StatutoryEvidenceBlocker[];
	evidence: {
		company: { kind: string; recordId: number | null };
		employeeEligibility: { kind: string; recordId: number | null };
		windowMonths: readonly string[];
		reconciliation: {
			taxableEarnings: { status: string };
			taxDeducted: { status: string };
			professionalTax: { status: string };
			otherIncomes: { status: string };
		};
	};
}

export interface StatutoryPayrollEvidencePayload {
	success: true;
	data: {
		employeeEligibility: StatutoryEmployeeEligibilityRecord[];
		companySettings: StatutoryCompanySettingsRecord[];
		openings: StatutoryOpeningRecord[];
		openingsFiscalYearStart: string | null;
		companyKey: string | null;
		readinessMonth: string | null;
		readiness: StatutoryEvidenceReadiness | null;
		canUpdate: boolean;
	};
}

export interface StatutoryPayrollEvidenceCommandResult {
	operation: StatutoryPayrollEvidenceCommand['operation'];
	id: number;
	version: number;
}

interface CommandPayload {
	success: true;
	data: StatutoryPayrollEvidenceCommandResult;
}

const EVIDENCE_URL = '/api/payroll/salary-profile/statutory-evidence';

export interface StatutoryEvidenceQueryInput {
	companyKey?: string;
	fiscalYearStart?: string;
	month?: string;
}

export function useStatutoryPayrollEvidence(
	employeeId: number,
	input: StatutoryEvidenceQueryInput = {}
) {
	return useQuery<StatutoryPayrollEvidencePayload>({
		queryKey: [
			'payroll-statutory-evidence',
			employeeId,
			input.companyKey ?? '',
			input.fiscalYearStart ?? '',
			input.month ?? '',
		],
		queryFn: () =>
			apiGet<StatutoryPayrollEvidencePayload>(EVIDENCE_URL, {
				employee_id: employeeId,
				company_key: input.companyKey ?? '',
				fiscal_year_start: input.fiscalYearStart ?? '',
				month: input.month ?? '',
			}),
		enabled: Number.isInteger(employeeId) && employeeId > 0,
	});
}

export function useStatutoryPayrollEvidenceCommand(employeeId: number) {
	const queryClient = useQueryClient();
	return useMutation<
		StatutoryPayrollEvidenceCommandResult,
		Error,
		StatutoryPayrollEvidenceCommand
	>({
		mutationFn: async (input) => {
			const response = await apiPost<CommandPayload>(EVIDENCE_URL, input);
			return response.data;
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: ['payroll-statutory-evidence', employeeId],
			});
		},
	});
}
