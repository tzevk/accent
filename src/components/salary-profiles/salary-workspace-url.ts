/**
 * Shared URL contract for the Salary Profiles workspace (#445).
 *
 * The directory, its stream tabs and the employee editor all carry the same
 * two pieces of context: the as-of date and the pay-stream filter. Keeping the
 * parsing and href building here means a link built by the list opens with the
 * filters the list showed, and a back link from the editor returns to the same
 * view instead of resetting it.
 */

import type { SalaryDirectoryFilter } from '@/lib/salary-profile-directory';

export type SalaryWorkspaceStream = SalaryDirectoryFilter | 'all';

const WORKSPACE_PATH = '/admin/payroll/salary-profiles';

/** Unknown stream values mean All; the URL never carries a different default. */
export function parseSalaryWorkspaceStream(
	raw: string | null
): SalaryWorkspaceStream {
	return raw === 'payroll' || raw === 'contract' || raw === 'missing'
		? raw
		: 'all';
}

/**
 * Build a Salary Profiles URL.
 *
 * The date comes first because it is the workspace's primary context. `null`
 * or an omitted date is absent, while an explicitly supplied empty date stays
 * in the URL so a cleared filter is represented rather than silently dropped.
 * All is the default stream, so it is omitted.
 */
export function salaryWorkspaceHref({
	employeeId,
	date,
	stream,
}: {
	employeeId?: number;
	date?: string | null;
	stream?: SalaryWorkspaceStream;
} = {}): string {
	const base =
		employeeId === undefined
			? WORKSPACE_PATH
			: `${WORKSPACE_PATH}/${employeeId}`;
	const params = new URLSearchParams();
	if (date !== undefined && date !== null) params.set('date', date);
	if (stream !== undefined && stream !== 'all') params.set('stream', stream);
	const query = params.toString();
	return query ? `${base}?${query}` : base;
}
