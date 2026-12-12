'use client';

import Link from 'next/link';
import { formatNumber } from '@/lib/format';

/**
 * The Payroll Run's completeness review (issue #488).
 *
 * Every expected Employee of the month is named along with the one reason they
 * cannot be paid yet and the screen that fixes it. The review is advisory:
 * Finalize re-runs the same server-owned partition and names the same people.
 */
export interface PayrollReadinessFix {
	label: string;
	href: string;
}

export interface PayrollReadinessPerson {
	employee_id: number;
	employee_code: string;
	name: string;
	employee_type?: string | null;
	salary_type?: string | null;
	employment_start?: string | null;
	employment_end?: string | null;
	profile_date?: string | null;
	has_slip?: boolean;
	slip_id?: number | null;
	slip_payment_status?: string | null;
	submitted_at?: string | null;
	pay_basis?: 'monthly' | 'hourly' | null;
	/** A draft whose recorded sources have since moved (#493). */
	stale?: boolean;
	stale_reasons?: readonly { code: string; label: string }[];
	state: 'ready' | 'excluded';
	reason?: string | null;
	reason_label?: string | null;
	detail?: string | null;
	fix?: PayrollReadinessFix | null;
}

export interface PayrollReadinessOutsideSlip {
	slip_id: number;
	employee_id: number;
	employee_code: string | null;
	name: string;
	reason: string;
	reason_label: string;
	fix: PayrollReadinessFix;
}

export interface PayrollReadiness {
	basis: 'live' | 'frozen' | 'legacy';
	eligible_count: number | null;
	ready_count?: number;
	slip_count: number;
	missing_slip_count: number;
	missing_profile_count: number;
	ambiguous_salary_count: number;
	unpriced_salary_count: number;
	employment_issue_count: number;
	unexpected_slip_count: number;
	excluded_count: number;
	stale_count?: number;
	people?: readonly PayrollReadinessPerson[];
	slips_outside_roster?: readonly PayrollReadinessOutsideSlip[];
	can_finalize: boolean;
}

interface PayrollCompletenessProps {
	readiness: PayrollReadiness | null;
	error?: boolean;
}

const STATE_BADGE: Record<'ready' | 'excluded', string> = {
	ready: 'bg-green-100 text-green-700',
	excluded: 'bg-red-100 text-red-700',
};

export default function PayrollCompleteness({
	readiness,
	error = false,
}: PayrollCompletenessProps) {
	const people = readiness?.people ?? [];
	const outsideSlips = readiness?.slips_outside_roster ?? [];

	return (
		<section
			aria-labelledby="payroll-completeness-heading"
			className="mb-6 rounded-xl border border-gray-200 bg-white p-4"
		>
			<h2
				id="payroll-completeness-heading"
				className="text-sm font-semibold text-gray-900"
			>
				Payroll completeness
			</h2>
			{error ? (
				<p role="alert" className="mt-2 text-sm text-red-700">
					Unable to check payroll completeness. Refresh the page before
					finalizing.
				</p>
			) : !readiness ? (
				<p className="mt-2 text-sm text-gray-600">
					Checking employee eligibility…
				</p>
			) : readiness.basis === 'legacy' ? (
				<p className="mt-2 text-sm text-gray-700">
					This historical run has no saved employee roster. Existing slips and
					payments remain recorded, but employee coverage cannot be verified.
				</p>
			) : (
				<>
					<p className="mt-1 text-sm text-gray-600">
						{readiness.basis === 'frozen'
							? 'Employee coverage saved at finalization. Later employee changes do not change this roster.'
							: 'Eligibility follows employment dates for this month, across Payroll and Contract pay streams.'}
					</p>
					<dl className="mt-3 flex flex-wrap gap-x-6 gap-y-3 text-sm">
						<div>
							<dt className="text-gray-600">Eligible employees</dt>
							<dd className="font-semibold text-gray-900">
								{formatNumber(readiness.eligible_count)}
							</dd>
						</div>
						<div>
							<dt className="text-gray-600">Ready employees</dt>
							<dd className="font-semibold text-gray-900">
								{formatNumber(readiness.ready_count ?? null)}
							</dd>
						</div>
						<div>
							<dt className="text-gray-600">Payroll Slips</dt>
							<dd className="font-semibold text-gray-900">
								{formatNumber(readiness.slip_count)}
							</dd>
						</div>
						{readiness.basis === 'live' && (
							<>
								<div>
									<dt className="text-gray-600">Missing slips</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.missing_slip_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Missing profiles</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.missing_profile_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Ambiguous agreements</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.ambiguous_salary_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Unpriced agreements</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.unpriced_salary_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Employment dates to review</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.employment_issue_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Slips outside the roster</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.unexpected_slip_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Not employed this month</dt>
									<dd className="font-semibold text-gray-900">
										{formatNumber(readiness.excluded_count)}
									</dd>
								</div>
								<div>
									<dt className="text-gray-600">Stale drafts</dt>
									<dd
										className={`font-semibold ${
											readiness.stale_count ? 'text-amber-700' : 'text-gray-900'
										}`}
									>
										{formatNumber(readiness.stale_count ?? 0)}
									</dd>
								</div>
							</>
						)}
					</dl>
					{readiness.basis === 'live' && (
						<p className="mt-3 text-sm text-gray-700">
							{readiness.can_finalize
								? 'Every eligible employee has a covering Salary Profile and Payroll Slip. The run is ready for final review.'
								: 'Resolve missing profiles, slips, or employment-date issues before finalizing. Finalize names the employees needing attention.'}
						</p>
					)}
					<div className="mt-4">
						<h3 className="text-sm font-semibold text-gray-900">
							Expected employees ({people.length})
						</h3>
						{people.length === 0 ? (
							<p className="mt-2 text-sm text-gray-600">
								No employee is expected in this month&apos;s payroll.
							</p>
						) : (
							<ul
								aria-label="Expected employees"
								className="mt-2 divide-y divide-gray-100"
							>
								{people.map((person) => (
									<li
										key={person.employee_id}
										className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2"
									>
										<span className="text-sm font-medium text-gray-900">
											{person.name}
										</span>
										<span className="text-xs text-gray-500">
											{person.employee_code}
										</span>
										<span
											className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATE_BADGE[person.state]}`}
										>
											{person.state === 'ready' ? 'Ready' : 'Excluded'}
										</span>
										{person.stale && (
											<span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
												Stale draft
											</span>
										)}
										{person.stale &&
											(person.stale_reasons ?? []).map((staleReason) => (
												<span
													key={staleReason.code}
													className="text-xs text-amber-800"
												>
													{staleReason.label}
												</span>
											))}
										{person.reason_label && (
											<span className="text-sm text-gray-700">
												{person.reason_label}
											</span>
										)}
										{person.detail && (
											<span className="text-xs text-gray-500">
												{person.detail}
											</span>
										)}
										{person.fix && (
											<Link
												href={person.fix.href}
												className="text-xs font-medium text-[#64126D] underline"
											>
												{person.fix.label}
											</Link>
										)}
									</li>
								))}
							</ul>
						)}
					</div>
					{outsideSlips.length > 0 && (
						<div className="mt-4">
							<h3 className="text-sm font-semibold text-gray-900">
								Payroll Slips outside the expected roster ({outsideSlips.length}
								)
							</h3>
							<ul
								aria-label="Payroll Slips outside the expected roster"
								className="mt-2 divide-y divide-gray-100"
							>
								{outsideSlips.map((slip) => (
									<li
										key={slip.slip_id}
										className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2"
									>
										<span className="text-sm font-medium text-gray-900">
											{slip.name}
										</span>
										{slip.employee_code && (
											<span className="text-xs text-gray-500">
												{slip.employee_code}
											</span>
										)}
										<span className="text-sm text-gray-700">
											{slip.reason_label}
										</span>
										<Link
											href={slip.fix.href}
											className="text-xs font-medium text-[#64126D] underline"
										>
											{slip.fix.label}
										</Link>
									</li>
								))}
							</ul>
						</div>
					)}
				</>
			)}
		</section>
	);
}
