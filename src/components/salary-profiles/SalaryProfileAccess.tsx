'use client';

import type { ReactNode } from 'react';
import { useSessionRBAC } from '@/utils/client-rbac';

/**
 * Salary data is payroll data, so both Salary Profiles routes require
 * payroll:read independently of the admin shell admission. The shell exception
 * only decides whether the page may render at all; this gate is the page's own
 * permission check, and every API call is still authorized on the server.
 *
 * The route layout has already drawn the shared navigation and the root layout
 * owns the main landmark, so both the loading and denied states stay inline.
 */
export function SalaryProfileAccess({ children }: { children: ReactNode }) {
	const { loading, user, can } = useSessionRBAC();

	if (loading) {
		return (
			<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
				<p role="status" className="text-sm text-muted-foreground">
					Checking payroll access…
				</p>
			</div>
		);
	}

	const allowed = Boolean(user?.is_super_admin) || can('payroll', 'read');
	if (!allowed) {
		return (
			<div className="w-full px-4 py-6 sm:px-6 lg:px-8">
				<section
					role="alert"
					aria-labelledby="salary-access-denied"
					className="max-w-xl rounded-xl border border-destructive/30 bg-card p-6 shadow-sm"
				>
					<h1
						id="salary-access-denied"
						className="text-lg font-semibold text-foreground"
					>
						Access denied
					</h1>
					<p className="mt-2 text-sm text-muted-foreground">
						Salary Profiles require the payroll read permission. Employee access
						alone does not reveal salary data.
					</p>
					<p className="mt-3 text-sm text-muted-foreground">
						Required permission:{' '}
						<span className="rounded bg-muted px-2 py-1 font-mono text-xs text-foreground">
							payroll:read
						</span>
					</p>
					<p className="mt-3 text-sm text-muted-foreground">
						Ask an administrator to grant it, then reload this page.
					</p>
				</section>
			</div>
		);
	}

	return <>{children}</>;
}
