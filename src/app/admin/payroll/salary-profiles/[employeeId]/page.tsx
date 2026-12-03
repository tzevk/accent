'use client';

import { Suspense } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { SalaryProfileEditor } from '@/components/salary-profiles/SalaryProfileEditor';
import {
	parseSalaryWorkspaceStream,
	salaryWorkspaceHref,
} from '@/components/salary-profiles/salary-workspace-url';
import { normalizeSalaryDate } from '@/lib/salary-profile-timeline';

/**
 * Digits only. `Number()` would also accept exponents, hex and decimals and
 * round an unsafe integer into a different Employee id.
 */
const EMPLOYEE_ID_PATTERN = /^\d+$/;

function employeeIdFromPath(raw: string | undefined): number {
	if (typeof raw !== 'string' || !EMPLOYEE_ID_PATTERN.test(raw)) {
		return Number.NaN;
	}
	const employeeId = Number(raw);
	return Number.isSafeInteger(employeeId) && employeeId > 0
		? employeeId
		: Number.NaN;
}

/**
 * Absent date means no preference; the editor keeps its current-day default.
 * A malformed date becomes an empty string so the editor starts from a valid
 * day it can recover from instead of querying a date that cannot exist.
 */
function incomingDate(raw: string | null): string | undefined {
	if (raw === null) return undefined;
	return normalizeSalaryDate(raw) ?? '';
}

function SalaryProfileRoute() {
	const params = useParams<{ employeeId: string }>();
	const searchParams = useSearchParams();
	const employeeId = employeeIdFromPath(params?.employeeId);
	const stream = parseSalaryWorkspaceStream(searchParams.get('stream'));
	const date = incomingDate(searchParams.get('date'));
	// The editor returns to the directory showing the same employee set.
	const includeInactive = searchParams.get('include_inactive') === '1';
	// Only a real calendar day is worth carrying into the directory; the
	// editor's recovery default is not a user-selected date.
	const directoryDate = date ? date : null;

	return (
		<SalaryProfileEditor
			// Switching Employees must remount the draft, but a changed URL
			// date must not discard edits on the Employee already open.
			key={Number.isSafeInteger(employeeId) ? employeeId : 'invalid'}
			employeeId={employeeId}
			initialDate={date}
			directoryHref={salaryWorkspaceHref({
				date: directoryDate,
				stream,
				includeInactive,
			})}
		/>
	);
}

function SalaryProfileFallback() {
	return (
		<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
			<p role="status" className="text-sm text-muted-foreground">
				Loading salary profile…
			</p>
		</div>
	);
}

/**
 * Full-page Salary Profile editor. The route layout already draws the shared
 * navigation and payroll gate; this page reads the digit-only Employee id and
 * the date/stream context and inactive-employee opt-in on the client, matching
 * the Payroll Slip detail.
 */
export default function SalaryProfileEditorPage() {
	return (
		<Suspense fallback={<SalaryProfileFallback />}>
			<SalaryProfileRoute />
		</Suspense>
	);
}
