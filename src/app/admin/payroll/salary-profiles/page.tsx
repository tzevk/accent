'use client';

import { Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SalaryProfileList } from '@/components/salary-profiles/SalaryProfileList';
import {
	parseSalaryWorkspaceStream,
	salaryWorkspaceHref,
} from '@/components/salary-profiles/salary-workspace-url';
import { todayInput } from '@/components/salary-profiles/salary-profile-form';
import { normalizeSalaryDate } from '@/lib/salary-profile-timeline';

/**
 * The route owns the as-of date and pay-stream context. A missing date starts
 * at today; a date that is present but invalid stays empty so the directory
 * asks for a date instead of silently substituting today.
 */
function SalaryProfilesRoute() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const rawDate = searchParams.get('date');
	const date =
		rawDate === null ? todayInput() : (normalizeSalaryDate(rawDate) ?? '');
	const stream = parseSalaryWorkspaceStream(searchParams.get('stream'));
	// Only the explicit opt-in token reveals inactive employees.
	const includeInactive = searchParams.get('include_inactive') === '1';

	return (
		<SalaryProfileList
			date={date}
			stream={stream}
			includeInactive={includeInactive}
			onFiltersChange={(filters) => {
				router.replace(salaryWorkspaceHref(filters));
			}}
		/>
	);
}

function SalaryProfilesFallback() {
	return (
		<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
			<p role="status" className="text-sm text-muted-foreground">
				Loading Salary Profiles…
			</p>
		</div>
	);
}

/**
 * Payroll → Salary Profiles directory. The shared segment layout owns the
 * navigation and the payroll permission gate; this route only reads the URL
 * filters — including the `include_inactive=1` opt-in — and replaces the
 * current history entry when they change.
 */
export default function SalaryProfilesPage() {
	return (
		<Suspense fallback={<SalaryProfilesFallback />}>
			<SalaryProfilesRoute />
		</Suspense>
	);
}
