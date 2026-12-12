// @vitest-environment jsdom
import { useState } from 'react';
import type { ReactNode } from 'react';
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
	SalaryDirectoryCounts,
	SalaryDirectoryRow,
	SalaryProfileDirectoryResult,
} from '@/lib/salary-profile-directory';
import type {
	SalaryTimelineAgreementDto,
	SalaryTimelineDto,
} from '@/lib/salary-profile-commands';
import type { SalaryPayTerms } from '@/lib/salary-pay-terms';

import { SalaryProfileEditor } from './SalaryProfileEditor';
import { SalaryProfileList } from './SalaryProfileList';
import type { SalaryWorkspaceStream } from './salary-workspace-url';

const { routerPush, routerReplace, routerBack, routerState } = vi.hoisted(
	() => ({
		routerPush: vi.fn(),
		routerReplace: vi.fn(),
		routerBack: vi.fn(),
		routerState: { pathname: '/admin/payroll/salary-profiles/7' },
	})
);

vi.mock('next/navigation', () => ({
	usePathname: () => routerState.pathname,
	useRouter: () => ({
		push: routerPush,
		replace: routerReplace,
		back: routerBack,
		refresh: vi.fn(),
		prefetch: vi.fn(),
	}),
}));

/* ------------------------------------------------------------------ fixtures */

function ctc(
	amount: number | null,
	source: 'employer_cost' | 'gross_salary' | 'gross' | 'none' = 'employer_cost'
) {
	return {
		status: amount === null ? ('missing' as const) : ('resolved' as const),
		amount,
		source,
		legacy_fallback: source === 'gross_salary' || source === 'gross',
		invalid_reason: null,
	};
}

function directoryAgreement(
	overrides: Partial<SalaryDirectoryRow['agreement']> = {}
): NonNullable<SalaryDirectoryRow['agreement']> {
	return {
		agreement_id: 11,
		source: 'employee_salary_profile',
		salary_type: 'monthly',
		pay_stream: 'payroll',
		effective_from: '2026-04-01',
		effective_to: null,
		classification: 'current',
		used: false,
		pay_terms: payTerms(),
		ctc: ctc(50000),
		...overrides,
	};
}

function payTerms(overrides: Partial<SalaryPayTerms> = {}): SalaryPayTerms {
	return {
		pay_basis: null,
		agreed_monthly_gross: null,
		agreed_hourly_wage: null,
		legacy: true,
		...overrides,
	};
}

function directoryRow(
	overrides: Partial<SalaryDirectoryRow> = {}
): SalaryDirectoryRow {
	return {
		id: 7,
		employee_id: 'EMP-007',
		full_name: 'Asha Rao',
		department: 'Engineering',
		employee_type: 'Deputation',
		status: 'active',
		joining_date: '2025-04-01',
		hire_date: null,
		exit_date: null,
		has_agreement: true,
		state: 'selected',
		anchor: '2026-11-15',
		agreement: directoryAgreement(),
		conflict_ids: [],
		conflict_source: null,
		timeline_version: 4,
		use_ambiguous: false,
		use_unknown_history: false,
		use_months: [],
		...overrides,
	};
}

function directoryResponse(
	overrides: Partial<SalaryProfileDirectoryResult> = {}
): SalaryProfileDirectoryResult {
	return {
		period: {
			kind: 'date',
			date: '2026-11-15',
			month: null,
			start: '2026-11-15',
			end: '2026-11-15',
		},
		as_of: '2026-11-15',
		page: 1,
		limit: 25,
		total: 1,
		counts: {
			total: 1,
			payroll: 1,
			contract: 0,
			missing: 0,
			ambiguous: 0,
		} satisfies SalaryDirectoryCounts,
		data: [directoryRow()],
		...overrides,
	};
}

function agreement(
	overrides: Partial<SalaryTimelineAgreementDto> = {}
): SalaryTimelineAgreementDto {
	return {
		agreement_id: 11,
		agreement_source: 'employee_salary_profile',
		read_only: false,
		salary_type: 'monthly',
		pay_stream: 'payroll',
		effective_from: '2026-04-01',
		effective_to: null,
		classification: 'current',
		is_active: true,
		cancelled_at: null,
		cancelled_by: null,
		cancelled_reason: null,
		used: false,
		use_months: [],
		use_ambiguous: false,
		editable: true,
		actions: ['correct', 'revise'],
		action_blockers: [],
		pay_terms: payTerms(),
		ctc: {
			status: 'resolved',
			amount: 50000,
			source: 'employer_cost',
			legacy_fallback: false,
			reason: null,
		},
		settings: {
			employer_cost: 50000,
			std_hours_per_day: 8,
			salary_type: 'monthly',
			std_in_time: '09:00',
			std_out_time: '17:30',
			ot_multiplier: 1.5,
			std_working_days: 26,
			pl_total: 21,
			pf_applicable: true,
			is_manual_override: false,
		},
		legacy_amounts: {
			gross_salary: null,
			gross: null,
			contract_amount: null,
			contract_duration: null,
			contract_end_date: null,
		},
		...overrides,
	};
}

function timeline(
	overrides: Partial<SalaryTimelineDto> = {}
): SalaryTimelineDto {
	return {
		employee: {
			id: 7,
			employee_code: 'EMP-007',
			full_name: 'Asha Rao',
			department: 'Engineering',
			position: 'Developer',
			employee_type: 'Deputation',
			status: 'active',
			joining_date: '2025-04-01',
			hire_date: null,
			employment_start: '2025-04-01',
		},
		server_date: '2026-11-16',
		as_of: '2026-11-16',
		month: '2026-11-01',
		timeline_version: 4,
		permissions: { can_read: true, can_update: true, can_delete: true },
		use: {
			used: false,
			ambiguous: false,
			unknown_history: false,
			months: [],
			ambiguous_months: [],
			agreements: [],
		},
		basis: {
			month: '2026-11-01',
			working_days: 22,
			std_hours_per_day: 8,
			basis_hours: 176,
			std_hours_source: 'agreement',
		},
		leave_usage: {
			as_of: '2026-11-16',
			year: 2026,
			month: '2026-11-01',
			pl_total: 21,
			used: 6,
			month_used: 1,
			balance: 15,
			months_recorded: 10,
			source: 'employee_attendance_summary',
		},
		agreements: [agreement()],
		current: {
			state: 'selected',
			agreement_source: 'employee_salary_profile',
			agreement_id: 11,
			agreement_ids: [11],
		},
		legacy_current: {
			state: 'unavailable',
			agreement_source: null,
			agreement_id: null,
			agreement_ids: [],
		},
		...overrides,
	};
}

/* ------------------------------------------------------------------- harness */

function jsonResponse(body: unknown, status = 200): Response {
	return {
		ok: status < 400,
		status,
		json: async () => body,
	} as Response;
}

interface ApiState {
	directory: SalaryProfileDirectoryResult;
	directoryStatus: number;
	directoryGate: { match: string; wait: Promise<void> } | null;
	timeline: SalaryTimelineDto;
	directoryRequests: string[];
	timelineCalls: number;
	postCalls: Record<string, unknown>[];
	post: ((body: Record<string, unknown>) => Promise<Response>) | null;
}

const api: ApiState = {
	directory: directoryResponse(),
	directoryStatus: 200,
	directoryGate: null,
	timeline: timeline(),
	directoryRequests: [],
	timelineCalls: 0,
	postCalls: [],
	post: null,
};

const fetchMock = vi.fn(
	async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = (init?.method || 'GET').toUpperCase();

		if (url.startsWith('/api/payroll/employees-with-profiles')) {
			api.directoryRequests.push(url);
			if (api.directoryGate && url.includes(api.directoryGate.match)) {
				await api.directoryGate.wait;
			}
			return api.directoryStatus >= 400
				? jsonResponse(
						{ success: false, error: 'Salary directory unavailable' },
						api.directoryStatus
					)
				: jsonResponse({ success: true, ...api.directory });
		}

		if (
			method === 'GET' &&
			url.startsWith('/api/payroll/salary-profile/agreements')
		) {
			return jsonResponse({
				success: true,
				data: { agreements: [], canUpdate: true },
			});
		}

		if (
			method === 'GET' &&
			url.startsWith('/api/payroll/salary-profile/statutory-evidence')
		) {
			return jsonResponse({
				success: true,
				data: {
					employeeEligibility: [],
					companySettings: [],
					openings: [],
					openingsFiscalYearStart: null,
					companyKey: null,
					readinessMonth: null,
					readiness: null,
					canUpdate: true,
				},
			});
		}

		if (method === 'GET' && url.startsWith('/api/payroll/salary-profile')) {
			api.timelineCalls += 1;
			return jsonResponse({ success: true, data: api.timeline });
		}

		if (method === 'POST' && url === '/api/payroll/salary-profile') {
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<
				string,
				unknown
			>;
			api.postCalls.push(body);
			if (api.post) return api.post(body);
			return jsonResponse({
				success: true,
				data: {
					operation: body.operation,
					agreement_id: (body.agreement_id as number | undefined) ?? 12,
					timeline_version: api.timeline.timeline_version + 1,
					classification: 'current',
					effective_from: '2026-11-01',
					effective_to: null,
				},
			});
		}

		throw new Error(`Unexpected request: ${method} ${url}`);
	}
);

function createQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false },
		},
	});
}

function renderWithClient(ui: ReactNode) {
	return render(
		<QueryClientProvider client={createQueryClient()}>{ui}</QueryClientProvider>
	);
}

/**
 * Holds the list's controlled filters the way the route does, so controls and
 * external deep links all flow through real props.
 */
function renderList(
	filters: {
		date?: string;
		stream?: SalaryWorkspaceStream;
		includeInactive?: boolean;
	} = {}
) {
	const client = createQueryClient();
	let setExternalFilters:
		| ((next: {
				date: string;
				stream: SalaryWorkspaceStream;
				includeInactive?: boolean;
		  }) => void)
		| null = null;

	function ListHarness() {
		const [controlled, setControlled] = useState({
			date: filters.date ?? '2026-11-15',
			stream: filters.stream ?? 'all',
			includeInactive: filters.includeInactive ?? false,
		});
		setExternalFilters = (next) =>
			setControlled({
				...next,
				includeInactive: next.includeInactive ?? false,
			});
		return (
			<SalaryProfileList
				date={controlled.date}
				stream={controlled.stream}
				includeInactive={controlled.includeInactive}
				onFiltersChange={setControlled}
			/>
		);
	}

	render(
		<QueryClientProvider client={client}>
			<ListHarness />
		</QueryClientProvider>
	);

	return {
		setFilters(next: {
			date: string;
			stream: SalaryWorkspaceStream;
			includeInactive?: boolean;
		}) {
			act(() => {
				if (!setExternalFilters) {
					throw new Error('SalaryProfileList harness is not mounted');
				}
				setExternalFilters(next);
			});
		},
	};
}

async function openEditor() {
	renderWithClient(<SalaryProfileEditor employeeId={7} />);
	await screen.findByRole('heading', { name: 'Asha Rao' });
}

/**
 * Puts the jsdom document on the editor URL with a list entry underneath, so a
 * browser Back gesture has somewhere real to go.
 */
function primeEditorHistory() {
	window.history.replaceState(
		{ page: 'list' },
		'',
		'/admin/payroll/salary-profiles'
	);
	window.history.pushState(
		{ page: 'editor' },
		'',
		'/admin/payroll/salary-profiles/7'
	);
	routerState.pathname = '/admin/payroll/salary-profiles/7';
}

async function beginCorrection() {
	await openEditor();
	await userEvent.click(screen.getByRole('button', { name: 'Edit agreement' }));
}

function reviewRegion() {
	return screen.getByRole('region', { name: /review salary/i });
}

function fieldValue(label: string): string {
	return (screen.getByLabelText(label) as HTMLInputElement).value;
}

beforeEach(() => {
	fetchMock.mockClear();
	global.fetch = fetchMock as unknown as typeof fetch;
	api.directory = directoryResponse();
	api.directoryStatus = 200;
	api.directoryGate = null;
	api.timeline = timeline();
	api.directoryRequests = [];
	api.timelineCalls = 0;
	api.postCalls = [];
	api.post = null;
	routerPush.mockReset();
	routerReplace.mockReset();
	routerBack.mockReset();
	routerState.pathname = '/admin/payroll/salary-profiles/7';
});

/* --------------------------------------------------------------------- tests */

describe('SalaryProfileList', () => {
	it('lists Employee identity, pay stream, CTC provenance and missing profiles', async () => {
		const includingInactive = directoryResponse({
			total: 3,
			counts: {
				total: 3,
				payroll: 1,
				contract: 1,
				missing: 1,
				ambiguous: 0,
			},
			data: [
				directoryRow({
					agreement: directoryAgreement({ used: true }),
					use_months: ['2026-11-01'],
				}),
				directoryRow({
					id: 8,
					employee_id: 'EMP-008',
					full_name: 'Bilal Khan',
					employee_type: 'Payroll',
					agreement: directoryAgreement({
						agreement_id: 21,
						agreement_source: 'salary_structures',
						salary_type: 'contract',
						pay_stream: 'contract',
						classification: 'scheduled',
						effective_from: '2026-12-01',
						ctc: ctc(90000, 'gross_salary'),
					}),
				}),
				directoryRow({
					id: 9,
					employee_id: 'EMP-009',
					full_name: 'Chitra Sen',
					employee_type: 'Intern',
					status: 'inactive',
					exit_date: '2026-10-31',
					state: 'unavailable',
					has_agreement: false,
					agreement: null,
				}),
			],
		});
		api.directory = {
			...includingInactive,
			total: 2,
			counts: { ...includingInactive.counts, total: 2, missing: 0 },
			data: includingInactive.data.slice(0, 2),
		};

		renderList({ date: '2026-11-15' });

		const asha = await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});
		const ashaRow = asha.closest('li') as HTMLElement;
		expect(within(ashaRow).getByText('Used by payroll')).toBeInTheDocument();
		expect(within(ashaRow).getByText('Payroll')).toBeInTheDocument();
		expect(within(ashaRow).getByText('Current')).toBeInTheDocument();

		const bilal = screen.getByRole('link', {
			name: 'Open salary profile for Bilal Khan (EMP-008)',
		});
		const bilalRow = bilal.closest('li') as HTMLElement;
		expect(within(bilalRow).getByText('Contract')).toBeInTheDocument();
		expect(within(bilalRow).getByText('Scheduled')).toBeInTheDocument();
		expect(within(bilalRow).getByText(/legacy gross/)).toBeInTheDocument();

		const inactive = screen.getByRole('checkbox', {
			name: 'Show inactive employees',
		});
		expect(inactive).not.toBeChecked();
		expect(api.directoryRequests[0]).not.toContain('include_inactive');
		expect(
			screen.queryByRole('link', {
				name: 'Open salary profile for Chitra Sen (EMP-009)',
			})
		).not.toBeInTheDocument();

		api.directory = includingInactive;
		await userEvent.click(inactive);
		const chitra = await screen.findByRole('link', {
			name: 'Open salary profile for Chitra Sen (EMP-009)',
		});
		expect(api.directoryRequests.at(-1)).toContain('include_inactive=1');
		expect(chitra).toHaveAttribute(
			'href',
			'/admin/payroll/salary-profiles/9?date=2026-11-15&include_inactive=1'
		);
		const chitraRow = chitra.closest('li') as HTMLElement;
		expect(
			within(chitraRow).getByText('No salary profile')
		).toBeInTheDocument();
		expect(within(chitraRow).getByText('Inactive')).toBeInTheDocument();
		expect(within(chitraRow).getByText('Intern')).toBeInTheDocument();
	});

	it('shows the agreed Pay Basis and amount, and marks a legacy agreement', async () => {
		api.directory = directoryResponse({
			total: 2,
			counts: {
				total: 2,
				payroll: 2,
				contract: 0,
				missing: 0,
				ambiguous: 0,
			},
			data: [
				directoryRow({
					agreement: directoryAgreement({
						pay_terms: payTerms({
							pay_basis: 'monthly',
							agreed_monthly_gross: 52000,
							legacy: false,
						}),
					}),
				}),
				directoryRow({
					id: 8,
					employee_id: 'EMP-008',
					full_name: 'Bilal Khan',
					agreement: directoryAgreement({
						agreement_id: 12,
						salary_type: 'hourly',
						pay_terms: payTerms({
							pay_basis: 'hourly',
							agreed_hourly_wage: 275.5,
							legacy: false,
						}),
					}),
				}),
			],
		});

		renderList({ date: '2026-11-15' });

		const asha = await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});
		const ashaRow = asha.closest('li') as HTMLElement;
		expect(within(ashaRow).getByText('Monthly salary')).toBeInTheDocument();
		expect(within(ashaRow).getByText('Agreed monthly gross')).toBeInTheDocument();
		expect(within(ashaRow).getByText(/₹52,000\.00/)).toBeInTheDocument();

		const bilal = screen.getByRole('link', {
			name: 'Open salary profile for Bilal Khan (EMP-008)',
		});
		const bilalRow = bilal.closest('li') as HTMLElement;
		expect(within(bilalRow).getByText('Hourly wage')).toBeInTheDocument();
		expect(within(bilalRow).getByText('Agreed hourly wage')).toBeInTheDocument();
		expect(within(bilalRow).getByText(/₹275\.50/)).toBeInTheDocument();
	});

	it('requests the selected date and stream and shows the tab counts', async () => {
		api.directory = directoryResponse({
			total: 3,
			counts: {
				total: 3,
				payroll: 1,
				contract: 1,
				missing: 1,
				ambiguous: 0,
			},
		});

		renderList({ date: '2026-11-15' });
		await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});

		expect(api.directoryRequests[0]).toContain('date=2026-11-15');
		expect(
			screen.getByRole('button', { name: 'Missing Profile' })
		).toHaveTextContent('1');

		await userEvent.click(screen.getByRole('button', { name: 'Contract' }));

		await waitFor(() =>
			expect(api.directoryRequests.at(-1)).toContain('stream=contract')
		);
		expect(api.directoryRequests.at(-1)).toContain('date=2026-11-15');
	});

	it('applies an externally chosen date and stream from the route', async () => {
		const { setFilters } = renderList({ date: '2026-11-15' });
		await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});

		const before = api.directoryRequests.length;
		setFilters({ date: '2027-01-15', stream: 'contract' });

		await waitFor(() =>
			expect(api.directoryRequests.length).toBeGreaterThan(before)
		);
		expect(api.directoryRequests.at(-1)).toContain('date=2027-01-15');
		expect(api.directoryRequests.at(-1)).toContain('stream=contract');
		expect(screen.getByLabelText('Agreements as of')).toHaveValue('2027-01-15');
		expect(screen.getByRole('button', { name: 'Contract' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
	});

	it('links the selected Employee with the active date and pay stream', async () => {
		const { setFilters } = renderList({ date: '2026-11-15' });

		const asha = await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});
		expect(asha).toHaveAttribute(
			'href',
			'/admin/payroll/salary-profiles/7?date=2026-11-15'
		);

		setFilters({ date: '2026-12-01', stream: 'contract' });

		await waitFor(() =>
			expect(api.directoryRequests.at(-1)).toContain('date=2026-12-01')
		);
		expect(api.directoryRequests.at(-1)).toContain('stream=contract');
		await waitFor(() =>
			expect(
				screen.getByRole('link', {
					name: 'Open salary profile for Asha Rao (EMP-007)',
				})
			).toHaveAttribute(
				'href',
				'/admin/payroll/salary-profiles/7?date=2026-12-01&stream=contract'
			)
		);
	});

	it('shows an empty state when no Employee matches', async () => {
		api.directory = directoryResponse({
			total: 0,
			counts: {
				total: 0,
				payroll: 0,
				contract: 0,
				missing: 0,
				ambiguous: 0,
			},
			data: [],
		});

		renderList({ date: '2026-11-15' });

		expect(await screen.findByText(/No Employees match/i)).toBeInTheDocument();
	});

	it('surfaces a read failure and retries the same date', async () => {
		api.directoryStatus = 500;

		renderList({ date: '2026-11-15' });

		expect(await screen.findByRole('alert')).toHaveTextContent(
			/Salary directory unavailable/
		);
		const requests = api.directoryRequests.length;
		await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() =>
			expect(api.directoryRequests.length).toBeGreaterThan(requests)
		);
		expect(api.directoryRequests.at(-1)).toContain('date=2026-11-15');
	});

	it('regression: does not keep the old stream row while the next filter is pending', async () => {
		renderList();
		await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});

		const deferred = Promise.withResolvers<void>();
		api.directoryGate = { match: 'stream=contract', wait: deferred.promise };
		await userEvent.click(screen.getByRole('button', { name: 'Contract' }));

		await waitFor(() =>
			expect(api.directoryRequests.at(-1)).toContain('stream=contract')
		);
		expect(screen.getByRole('button', { name: 'Contract' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		expect(
			screen.queryByRole('link', {
				name: 'Open salary profile for Asha Rao (EMP-007)',
			})
		).not.toBeInTheDocument();

		api.directory = directoryResponse({
			total: 1,
			counts: {
				total: 1,
				payroll: 0,
				contract: 1,
				missing: 0,
				ambiguous: 0,
			},
			data: [
				directoryRow({
					id: 8,
					employee_id: 'EMP-008',
					full_name: 'Bilal Khan',
					employee_type: 'Payroll',
					agreement: directoryAgreement({
						agreement_id: 21,
						salary_type: 'contract',
						pay_stream: 'contract',
					}),
				}),
			],
		});
		deferred.resolve();

		const contract = await screen.findByRole('link', {
			name: 'Open salary profile for Bilal Khan (EMP-008)',
		});
		expect(contract).toBeInTheDocument();
		expect(
			screen.queryByRole('link', {
				name: 'Open salary profile for Asha Rao (EMP-007)',
			})
		).not.toBeInTheDocument();
	});

	it('regression: keeps a way back from an empty page while the total is positive', async () => {
		const firstPage = directoryResponse({
			total: 26,
			counts: {
				total: 26,
				payroll: 26,
				contract: 0,
				missing: 0,
				ambiguous: 0,
			},
			data: [directoryRow()],
		});
		api.directory = firstPage;
		renderList();
		await screen.findByRole('link', {
			name: 'Open salary profile for Asha Rao (EMP-007)',
		});

		const deferred = Promise.withResolvers<void>();
		api.directoryGate = { match: 'page=2', wait: deferred.promise };
		await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
		await waitFor(() =>
			expect(api.directoryRequests.at(-1)).toContain('page=2')
		);

		api.directory = directoryResponse({
			page: 2,
			total: 26,
			counts: {
				total: 26,
				payroll: 26,
				contract: 0,
				missing: 0,
				ambiguous: 0,
			},
			data: [],
		});
		deferred.resolve();

		expect(await screen.findByText(/No Employees match/i)).toBeInTheDocument();
		const previous = screen.getByRole('button', { name: 'Previous page' });
		expect(previous).toBeEnabled();

		api.directoryGate = null;
		api.directory = firstPage;
		await userEvent.click(previous);
		expect(
			await screen.findByRole('link', {
				name: 'Open salary profile for Asha Rao (EMP-007)',
			})
		).toBeInTheDocument();
	});
});

describe('SalaryProfileEditor', () => {
	it('keeps the salary history loaded while entering a date and requests only the applied date', async () => {
		renderWithClient(
			<SalaryProfileEditor employeeId={7} initialDate="2026-11-16" />
		);
		const history = await screen.findByRole('region', {
			name: 'Salary history',
		});
		const picker = screen.getByLabelText('Agreements as of');
		const apply = screen.getByRole('button', { name: 'Apply date' });
		const initialReads = api.timelineCalls;

		fireEvent.change(picker, { target: { value: '' } });
		expect(apply).toBeDisabled();
		expect(history).toBeVisible();
		fireEvent.change(picker, { target: { value: '2026-08-01' } });
		fireEvent.change(picker, { target: { value: '2026-08-15' } });
		expect(api.timelineCalls).toBe(initialReads);
		expect(history).toBeVisible();

		await userEvent.click(apply);
		await screen.findByRole('region', { name: 'Salary history' });
		expect(api.timelineCalls).toBe(initialReads + 1);
		// The Payroll Agreements panel also fetches on mount, so assert the
		// applied-date timeline request happened rather than call order.
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
			'/api/payroll/salary-profile?employee_id=7&date=2026-08-15'
		);
	});

	it('renders Current, Scheduled, Previous and Cancelled history with permitted actions', async () => {
		api.timeline = timeline({
			agreements: [
				agreement(),
				agreement({
					agreement_id: 12,
					classification: 'scheduled',
					effective_from: '2026-12-01',
					actions: ['correct', 'cancel'],
				}),
				agreement({
					agreement_id: 13,
					classification: 'previous',
					effective_to: '2026-03-31',
					read_only: true,
					editable: false,
					actions: [],
					action_blockers: ['previous'],
				}),
				agreement({
					agreement_id: 14,
					classification: 'cancelled',
					effective_from: '2027-01-01',
					is_active: false,
					cancelled_at: '2026-11-10',
					cancelled_reason: 'Hike withdrawn',
					read_only: true,
					editable: false,
					actions: [],
					action_blockers: ['cancelled'],
				}),
			],
		});

		await openEditor();

		expect(
			screen.getByRole('heading', { name: 'Current' })
		).toBeInTheDocument();
		expect(
			screen.getByRole('heading', { name: 'Scheduled' })
		).toBeInTheDocument();
		expect(
			screen.getByRole('heading', { name: 'Previous' })
		).toBeInTheDocument();
		expect(
			screen.getByRole('heading', { name: 'Cancelled' })
		).toBeInTheDocument();

		const cards = screen.getAllByRole('listitem');
		const current = cards[0] as HTMLElement;
		const scheduled = cards[1] as HTMLElement;
		const previous = cards[2] as HTMLElement;
		const cancelled = cards[3] as HTMLElement;

		expect(
			within(current).getByRole('button', { name: 'Edit agreement' })
		).toBeInTheDocument();
		expect(
			within(current).getByRole('button', { name: 'New Salary Revision' })
		).toBeInTheDocument();
		expect(
			within(scheduled).getByRole('button', {
				name: 'Cancel scheduled agreement',
			})
		).toBeInTheDocument();
		expect(within(previous).getAllByText(/read-only/i).length).toBeGreaterThan(
			0
		);
		expect(within(cancelled).getByText('Hike withdrawn')).toBeInTheDocument();
		expect(cancelled).toHaveTextContent('Planned start: 01 Jan 2027');
		expect(cancelled).not.toHaveTextContent('Open-ended');
		expect(
			within(previous).queryByRole('button', { name: 'Edit agreement' })
		).not.toBeInTheDocument();
		expect(
			within(previous).queryByRole('button', {
				name: 'New Salary Revision',
			})
		).not.toBeInTheDocument();

		const termsHeading = screen.getByRole('heading', {
			name: 'Agreement terms',
		});
		Object.defineProperty(termsHeading, 'scrollIntoView', { value: vi.fn() });
		within(previous).getByRole('button', { name: 'View terms' }).focus();
		await userEvent.keyboard('{Enter}');
		await waitFor(() => expect(termsHeading).toHaveFocus());
		expect(termsHeading).toHaveAccessibleDescription(
			'Viewing agreement #13 · read-only'
		);
	});

	it('orders multiple Scheduled agreements by ascending effective date', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					agreement_id: 31,
					classification: 'scheduled',
					effective_from: '2026-12-01',
					actions: ['correct', 'cancel'],
				}),
				agreement({
					agreement_id: 32,
					classification: 'scheduled',
					effective_from: '2027-02-01',
					actions: ['correct', 'cancel'],
				}),
			],
		});

		await openEditor();

		const scheduledGroup = screen
			.getByRole('heading', { name: 'Scheduled' })
			.closest('div') as HTMLElement;
		const scheduled = within(scheduledGroup).getAllByRole('listitem');
		expect(scheduled).toHaveLength(2);
		expect(scheduled[0]).toHaveTextContent('01 Dec 2026');
		expect(scheduled[1]).toHaveTextContent('01 Feb 2027');
	});

	it('renders editable applicability settings and saves their flags on a correction', async () => {
		await beginCorrection();

		const pf = screen.getByRole('checkbox', { name: 'PF' });
		const esic = screen.getByRole('checkbox', { name: 'ESIC' });
		const professionalTax = screen.getByRole('checkbox', {
			name: 'Professional Tax',
		});
		const mlwf = screen.getByRole('checkbox', { name: 'MLWF' });
		expect(pf).toBeChecked();
		expect(esic).not.toBeChecked();
		expect(professionalTax).toBeEnabled();
		expect(mlwf).toBeEnabled();

		await userEvent.click(esic);
		await userEvent.click(professionalTax);
		await userEvent.click(mlwf);
		expect(esic).toBeChecked();
		expect(professionalTax).toBeChecked();
		expect(mlwf).toBeChecked();

		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		const review = reviewRegion();
		expect(within(review).getByText('ESIC applicable')).toBeInTheDocument();
		expect(
			within(review).getByText('Professional Tax applicable')
		).toBeInTheDocument();
		expect(within(review).getByText('MLWF applicable')).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.esic_applicable).toBe(true);
		expect(body.pt_applicable).toBe(true);
		expect(body.mlwf_applicable).toBe(true);
		expect(body).not.toHaveProperty('pf_applicable');
	});

	it('regression: shows an edited Basic override in Review and submits only the changed exception', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					settings: {
						...agreement().settings,
						is_manual_override: true,
						basic: 22000,
						hra: 12000,
					},
				}),
			],
		});

		await beginCorrection();

		const basic = await screen.findByLabelText('Basic override');
		expect(basic).toHaveValue(22000);
		expect(screen.getByLabelText('HRA override')).toHaveValue(12000);
		expect(
			screen.queryByRole('checkbox', { name: 'Enable overrides' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: /reset override/i })
		).not.toBeInTheDocument();
		fireEvent.change(basic, { target: { value: '24000' } });

		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		const review = reviewRegion();
		expect(within(review).getByText('Basic (override)')).toBeInTheDocument();
		expect(within(review).getByText(/₹22,000\.00/)).toBeInTheDocument();
		expect(within(review).getByText(/₹24,000\.00/)).toBeInTheDocument();
		expect(screen.getByLabelText('Basic override')).toBeDisabled();

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.operation).toBe('correct');
		expect(body.basic).toBe('24000');
		expect(body).not.toHaveProperty('hra');
		expect(body).not.toHaveProperty('remarks');
		expect(body.is_manual_override).toBe(true);
	});

	it('regression: clearing an approved override amount restores the rate and clears the persisted exception', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					settings: {
						...agreement().settings,
						is_manual_override: true,
						basic: 22000,
					},
				}),
			],
		});

		await beginCorrection();

		const basic = await screen.findByLabelText('Basic override');
		expect(basic).toHaveValue(22000);
		fireEvent.change(basic, { target: { value: '' } });
		expect(basic).toHaveValue(null);

		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		const review = reviewRegion();
		expect(within(review).getByText('Basic (override)')).toBeInTheDocument();
		expect(within(review).getByText(/₹22,000\.00/)).toBeInTheDocument();
		expect(within(review).getByText('Not recorded')).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body).toHaveProperty('basic', null);
		expect(body.is_manual_override).toBe(false);
	});

	it('regression: keeps an explicit zero override distinct from a cleared amount', async () => {
		await beginCorrection();

		const basic = screen.getByLabelText('Basic override');
		fireEvent.change(basic, { target: { value: '0' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		const review = reviewRegion();
		expect(within(review).getByText('Basic (override)')).toBeInTheDocument();
		expect(within(review).getByText('Not recorded')).toBeInTheDocument();
		expect(within(review).getByText(/₹0\.00/)).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.basic).toBe('0');
		expect(body.is_manual_override).toBe(true);
	});

	it('regression: reports an invalid override against its amount field', async () => {
		await beginCorrection();

		const basic = screen.getByLabelText('Basic override');
		fireEvent.change(basic, { target: { value: '-5' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);

		expect(api.postCalls).toHaveLength(0);
		expect(
			await screen.findByText('Enter a valid non-negative amount')
		).toBeInTheDocument();
		expect(basic).toHaveAttribute('id', 'salary-override-basic');
		expect(basic).toHaveAttribute('aria-invalid', 'true');
		expect(screen.queryByRole('region', { name: /review salary/i })).toBe(null);
		await waitFor(() => expect(basic).toHaveFocus());
	});

	it('blocks correction of a used agreement while retaining the revision action', async () => {
		api.timeline = timeline({
			use: {
				used: true,
				ambiguous: false,
				unknown_history: false,
				months: ['2026-04-01'],
				ambiguous_months: [],
				agreements: [
					{
						agreement_id: 11,
						agreement_source: 'employee_salary_profile',
					},
				],
			},
			agreements: [
				agreement({
					used: true,
					use_months: ['2026-04-01'],
					actions: ['revise'],
					editable: false,
					action_blockers: ['used'],
				}),
			],
		});

		await openEditor();

		const card = screen.getAllByRole('listitem')[0] as HTMLElement;
		expect(
			within(card).queryByRole('button', { name: 'Edit agreement' })
		).not.toBeInTheDocument();
		expect(
			within(card).getByRole('button', { name: 'New Salary Revision' })
		).toBeInTheDocument();
		expect(within(card).getAllByText(/Used by payroll/).length).toBeGreaterThan(
			1
		);
		expect(
			within(card).getByText(
				/Editing is blocked so recorded payroll keeps its terms/
			)
		).toBeInTheDocument();
		expect(within(card).getByText(/Used months:/)).toBeInTheDocument();
	});

	it('presents no write controls to a read-only payroll identity', async () => {
		api.timeline = timeline({
			permissions: { can_read: true, can_update: false, can_delete: false },
			agreements: [
				agreement({
					editable: false,
					read_only: true,
					actions: [],
					action_blockers: ['permission'],
				}),
			],
		});

		await openEditor();

		expect(screen.getByText(/cannot change/i)).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Edit agreement' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'New Salary Revision' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Cancel scheduled agreement' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Create Salary Profile' })
		).not.toBeInTheDocument();
	});

	it('reviews and saves a correction against the same agreement identity', async () => {
		await beginCorrection();

		const ctcInput = screen.getByLabelText('Monthly CTC');
		expect(fieldValue('Monthly CTC')).toBe('50000');
		fireEvent.change(ctcInput, { target: { value: '55000' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);

		const review = reviewRegion();
		expect(within(review).getByText('Monthly CTC')).toBeInTheDocument();
		expect(within(review).getByText(/₹50,000\.00/)).toBeInTheDocument();
		expect(within(review).getByText(/₹55,000\.00/)).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.operation).toBe('correct');
		expect(body.agreement_id).toBe(11);
		expect(body.expected_timeline_version).toBe(4);
		expect(body.employer_cost).toBe('55000');
		expect(body).not.toHaveProperty('gross_salary');
		expect(body).not.toHaveProperty('gross');
		expect(body).not.toHaveProperty('contract_amount');

		expect(await screen.findByText(/Agreement corrected/)).toBeInTheDocument();
	});

	it('treats a blank CTC as missing and an explicit zero as a real CTC', async () => {
		await beginCorrection();

		const ctcInput = screen.getByLabelText('Monthly CTC');
		fireEvent.change(ctcInput, { target: { value: '' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);

		expect(
			await screen.findByText('Enter the monthly CTC')
		).toBeInTheDocument();
		expect(api.postCalls).toHaveLength(0);

		fireEvent.change(ctcInput, { target: { value: '0' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		expect(within(reviewRegion()).getByText(/₹0\.00/)).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		expect(api.postCalls[0].employer_cost).toBe('0');
		expect(api.postCalls[0]).not.toHaveProperty('gross_salary');
		expect(api.postCalls[0]).not.toHaveProperty('gross');
	});

	it('regression: keeps the draft through a stale-version conflict without overwriting an untouched external change', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					settings: {
						...agreement().settings,
						remarks: 'Original operator note',
					},
				}),
			],
		});
		api.post = async () =>
			jsonResponse(
				{
					success: false,
					error: 'This salary timeline changed since it was read',
					code: 'stale_version',
					details: { expected_version: 4, actual_version: 5 },
				},
				409
			);

		await beginCorrection();
		const ctcInput = screen.getByLabelText('Monthly CTC');
		fireEvent.change(ctcInput, { target: { value: '55000' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);

		expect(await screen.findByRole('alert')).toHaveTextContent(
			/changed since it was read/i
		);
		expect(fieldValue('Monthly CTC')).toBe('55000');

		api.timeline = timeline({
			timeline_version: 5,
			agreements: [
				agreement({
					settings: {
						...agreement().settings,
						remarks: 'Changed by another operator',
					},
				}),
			],
		});
		const reads = api.timelineCalls;
		await userEvent.click(
			screen.getByRole('button', { name: 'Reload latest terms' })
		);
		await waitFor(() => expect(api.timelineCalls).toBeGreaterThan(reads));

		expect(fieldValue('Monthly CTC')).toBe('55000');
		await waitFor(() =>
			expect(fieldValue('Remarks')).toBe('Changed by another operator')
		);
		expect(
			screen.queryByRole('region', { name: /review salary/i })
		).not.toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Review correction' })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Save correction' })
		).not.toBeInTheDocument();

		api.post = null;
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(2));
		const body = api.postCalls[1];
		expect(body.expected_timeline_version).toBe(5);
		expect(body.employer_cost).toBe('55000');
		expect(body).not.toHaveProperty('remarks');
	});

	it('prevents duplicate submissions while a save is pending', async () => {
		const deferred = Promise.withResolvers<Response>();
		api.post = () => deferred.promise;

		await beginCorrection();
		const ctcInput = screen.getByLabelText('Monthly CTC');
		fireEvent.change(ctcInput, { target: { value: '55000' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);

		const saving = await screen.findByRole('button', { name: 'Saving…' });
		expect(saving).toBeDisabled();
		await userEvent.click(saving);

		deferred.resolve(
			jsonResponse({
				success: true,
				data: {
					operation: 'correct',
					agreement_id: 11,
					timeline_version: 5,
					classification: 'current',
					effective_from: '2026-11-01',
					effective_to: null,
				},
			})
		);

		await screen.findByText(/Agreement corrected/);
		expect(api.postCalls).toHaveLength(1);
	});

	it('prefills and saves a dated New Salary Revision as a distinct operation', async () => {
		await openEditor();
		await userEvent.click(
			screen.getByRole('button', { name: 'New Salary Revision' })
		);

		const start = screen.getByLabelText('Revisions start month');
		expect(fieldValue('Revisions start month')).toBe('2026-12');
		const ctcInput = screen.getByLabelText('Monthly CTC');
		expect(fieldValue('Monthly CTC')).toBe('50000');
		fireEvent.change(ctcInput, { target: { value: '60000' } });
		fireEvent.change(start, { target: { value: '2027-01' } });
		await userEvent.click(
			screen.getByRole('button', { name: 'Review revision' })
		);

		expect(
			within(reviewRegion()).getByText(/January 2027/)
		).toBeInTheDocument();
		await userEvent.click(
			screen.getByRole('button', { name: 'Save revision' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.operation).toBe('revise');
		expect(body.agreement_id).toBe(11);
		expect(body.effective_from).toBe('2027-01-01');
		expect(body.employer_cost).toBe('60000');
		expect(body).not.toHaveProperty('gross_salary');
	});

	it('requires a reason and records an explicit scheduled cancellation', async () => {
		api.timeline = timeline({
			agreements: [
				agreement(),
				agreement({
					agreement_id: 12,
					classification: 'scheduled',
					effective_from: '2026-12-01',
					actions: ['correct', 'cancel'],
				}),
			],
		});

		await openEditor();
		const scheduled = screen.getAllByRole('listitem')[1] as HTMLElement;
		await userEvent.click(
			within(scheduled).getByRole('button', {
				name: 'Cancel scheduled agreement',
			})
		);

		await userEvent.click(
			screen.getByRole('button', { name: 'Confirm cancellation' })
		);
		expect(
			await screen.findByText('Enter a cancellation reason')
		).toBeInTheDocument();
		expect(api.postCalls).toHaveLength(0);

		await userEvent.type(
			screen.getByLabelText('Cancellation reason'),
			'Hike withdrawn'
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Confirm cancellation' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.operation).toBe('cancel');
		expect(body.agreement_id).toBe(12);
		expect(body.expected_timeline_version).toBe(4);
		expect(body.cancellation_reason).toBe('Hike withdrawn');
	});

	it('renders stored terms and legacy references without an hourly estimate or live leave usage', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					ctc: ctc(48000, 'gross_salary'),
					settings: {
						salary_type: 'monthly',
						std_hours_per_day: 8,
						pl_total: 21,
						pf_applicable: true,
						is_manual_override: true,
						basic: 20000,
					},
					legacy_amounts: {
						gross_salary: 48000,
						gross: null,
						contract_amount: null,
						contract_duration: null,
						contract_end_date: null,
					},
				}),
			],
		});

		await openEditor();

		expect(
			screen.queryByRole('region', { name: 'Estimated pay breakdown' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('heading', { name: /Leave usage/i })
		).not.toBeInTheDocument();
		expect(screen.queryByText(/Logged Hours/)).not.toBeInTheDocument();

		expect(fieldValue('Monthly CTC')).toBe('');
		expect(fieldValue('PL entitlement (days)')).toBe('21');
		expect(fieldValue('Basic override')).toBe('20000');
		expect(screen.getByLabelText('Basic override')).toBeDisabled();
		expect(
			screen.queryByLabelText('Other allowances override')
		).not.toBeInTheDocument();
		expect(screen.getByText(/Recorded references/i)).toBeInTheDocument();
		expect(screen.getByText('Recorded gross salary')).toBeInTheDocument();
		expect(screen.getAllByText(/₹48,000\.00/).length).toBeGreaterThan(0);
	});

	it('regression: hides Create Salary Profile for unknown history without a canonical agreement', async () => {
		api.timeline = timeline({
			use: {
				used: false,
				ambiguous: false,
				unknown_history: true,
				months: [],
				ambiguous_months: [],
				agreements: [],
			},
			agreements: [],
			current: {
				state: 'unavailable',
				agreement_source: null,
				agreement_id: null,
				agreement_ids: [],
			},
		});

		await openEditor();

		expect(
			await screen.findByText(/Known prior payroll use has no provable month/i)
		).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Create Salary Profile' })
		).not.toBeInTheDocument();
	});

	it('starts a first agreement from the verified joining date without inventing CTC', async () => {
		api.timeline = timeline({
			agreements: [],
			current: {
				state: 'unavailable',
				agreement_source: null,
				agreement_id: null,
				agreement_ids: [],
			},
			employee: {
				...timeline().employee,
				employment_start: '2026-11-03',
			},
		});

		await openEditor();

		expect(screen.getByText(/No salary agreement/i)).toBeInTheDocument();
		expect(fieldValue('Monthly CTC')).toBe('');

		await userEvent.click(
			screen.getByRole('button', { name: 'Create Salary Profile' })
		);
		expect(fieldValue('Effective from')).toBe('2026-11-03');

		fireEvent.change(screen.getByLabelText('Monthly CTC'), {
			target: { value: '45000' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review new agreement' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save new agreement' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.operation).toBe('create-initial');
		expect(body.employee_id).toBe(7);
		expect(body.effective_from).toBe('2026-11-03');
		expect(body.employer_cost).toBe('45000');
		expect(body).not.toHaveProperty('gross_salary');
	});

	it('creates a Contract agreement for a Payroll Employee and shows the Contract stream', async () => {
		const employee = {
			...timeline().employee,
			employee_type: 'Payroll',
		};
		api.timeline = timeline({
			employee,
			agreements: [],
			current: {
				state: 'unavailable',
				agreement_source: null,
				agreement_id: null,
				agreement_ids: [],
			},
		});
		api.post = async () => {
			api.timeline = timeline({
				employee,
				timeline_version: 5,
				agreements: [
					agreement({
						agreement_id: 21,
						salary_type: 'contract',
						pay_stream: 'contract',
						effective_from: '2025-04-01',
						classification: 'current',
					}),
				],
				current: {
					state: 'selected',
					agreement_source: 'employee_salary_profile',
					agreement_id: 21,
					agreement_ids: [21],
				},
			});
			return jsonResponse({
				success: true,
				data: {
					operation: 'create-initial',
					agreement_id: 21,
					timeline_version: 5,
					classification: 'current',
					effective_from: '2025-04-01',
					effective_to: null,
				},
			});
		};

		await openEditor();
		await userEvent.click(
			screen.getByRole('button', { name: 'Create Salary Profile' })
		);
		await userEvent.selectOptions(
			screen.getByLabelText('Salary Type'),
			'contract'
		);
		fireEvent.change(screen.getByLabelText('Monthly CTC'), {
			target: { value: '45000' },
		});
		await userEvent.selectOptions(
			screen.getByLabelText('Contract duration'),
			'yearly'
		);
		fireEvent.change(screen.getByLabelText('Contract end date'), {
			target: { value: '2027-03-31' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review new agreement' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save new agreement' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.operation).toBe('create-initial');
		expect(body.employee_id).toBe(7);
		expect(body.salary_type).toBe('contract');
		expect(body.contract_duration).toBe('yearly');
		expect(body.contract_end_date).toBe('2027-03-31');

		expect(
			await screen.findByText(/Salary Profile created/)
		).toBeInTheDocument();
		const contractHeading = await screen.findByRole('heading', {
			name: 'Contract agreement',
		});
		const contractCard = contractHeading.closest('li') as HTMLElement;
		expect(within(contractCard).getByText('Contract')).toBeInTheDocument();
		expect(within(contractCard).getByText(/01 Apr 2025/)).toBeInTheDocument();
	});

	it('groups Contract duration and Contract end date in a Contract terms fieldset', async () => {
		api.timeline = timeline({
			employee: {
				...timeline().employee,
				employee_type: 'Payroll',
			},
			agreements: [],
			current: {
				state: 'unavailable',
				agreement_source: null,
				agreement_id: null,
				agreement_ids: [],
			},
		});

		await openEditor();
		await userEvent.click(
			screen.getByRole('button', { name: 'Create Salary Profile' })
		);
		await userEvent.selectOptions(
			screen.getByLabelText('Salary Type'),
			'contract'
		);

		const contractTerms = screen.getByRole('group', {
			name: 'Contract terms',
		});
		expect(contractTerms.tagName).toBe('FIELDSET');
		expect(
			within(contractTerms).getByRole('combobox', {
				name: 'Contract duration',
			})
		).toBeInTheDocument();
		expect(
			within(contractTerms).getByLabelText('Contract end date')
		).toHaveAttribute('type', 'date');
		expect(
			within(contractTerms).getByText(
				'Stored Contract amounts are reference only.'
			)
		).toBeInTheDocument();
	});

	it('shows a monthly Pay Basis and records its agreed amount', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					pay_terms: payTerms({
						pay_basis: 'monthly',
						agreed_monthly_gross: 42000,
						legacy: false,
					}),
					settings: {
						...agreement().settings,
						pay_basis: 'monthly',
						agreed_monthly_gross: 42000,
					},
				}),
			],
		});

		await openEditor();

		expect(fieldValue('Monthly CTC')).toBe('50000');
		expect(fieldValue('Agreed Monthly Gross')).toBe('42000');
		expect(screen.getByLabelText('Agreed Hourly Wage')).toBeDisabled();
		expect(
			screen.getByText('Not applicable to a monthly agreement.')
		).toBeInTheDocument();
		expect(screen.getByText('Agreed monthly gross')).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Edit agreement' })
		);
		fireEvent.change(screen.getByLabelText('Agreed Monthly Gross'), {
			target: { value: '44000' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);

		const review = reviewRegion();
		expect(within(review).getByText('Agreed Monthly Gross')).toBeInTheDocument();
		expect(within(review).getByText(/₹42,000\.00/)).toBeInTheDocument();
		expect(within(review).getByText(/₹44,000\.00/)).toBeInTheDocument();
		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.agreed_monthly_gross).toBe('44000');
		expect(body).not.toHaveProperty('agreed_hourly_wage');
	});

	it('switches to an hourly basis and marks the monthly amount not applicable', async () => {
		api.timeline = timeline({
			agreements: [
				agreement({
					pay_terms: payTerms({
						pay_basis: 'monthly',
						agreed_monthly_gross: 42000,
						legacy: false,
					}),
				}),
			],
		});

		await beginCorrection();

		fireEvent.change(screen.getByLabelText('Pay Basis'), {
			target: { value: 'hourly' },
		});
		expect(fieldValue('Agreed Monthly Gross')).toBe('');
		expect(screen.getByLabelText('Agreed Monthly Gross')).toBeDisabled();
		expect(
			screen.getByText('Not applicable to an hourly agreement.')
		).toBeInTheDocument();

		fireEvent.change(screen.getByLabelText('Agreed Hourly Wage'), {
			target: { value: '275.5' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);

		const review = reviewRegion();
		expect(within(review).getByText('Hourly wage')).toBeInTheDocument();
		expect(within(review).getByText('Agreed Hourly Wage')).toBeInTheDocument();
		expect(within(review).getByText(/₹275\.50/)).toBeInTheDocument();
		expect(within(review).getAllByText('Not applicable').length).toBeGreaterThan(
			0
		);

		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.pay_basis).toBe('hourly');
		expect(body.agreed_hourly_wage).toBe('275.5');
		expect(body.agreed_monthly_gross).toBeNull();
	});

	it('requires the matching amount, accepts a deliberate zero and keeps a legacy agreement legacy', async () => {
		await openEditor();

		expect(fieldValue('Pay Basis')).toBe('');
		expect(fieldValue('Agreed Monthly Gross')).toBe('');
		expect(screen.getByLabelText('Agreed Monthly Gross')).toBeDisabled();
		expect(screen.getByText('Legacy pay terms')).toBeInTheDocument();

		await userEvent.click(
			screen.getByRole('button', { name: 'Edit agreement' })
		);
		fireEvent.change(screen.getByLabelText('Pay Basis'), {
			target: { value: 'monthly' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		expect(
			await screen.findByText('Enter the Agreed Monthly Gross')
		).toBeInTheDocument();
		expect(api.postCalls).toHaveLength(0);

		fireEvent.change(screen.getByLabelText('Agreed Monthly Gross'), {
			target: { value: '-5' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		expect(
			await screen.findByText(
				'Enter a valid non-negative amount with at most 2 decimals'
			)
		).toBeInTheDocument();
		expect(api.postCalls).toHaveLength(0);

		fireEvent.change(screen.getByLabelText('Agreed Monthly Gross'), {
			target: { value: '10.005' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		expect(
			await screen.findByText(
				'Enter a valid non-negative amount with at most 2 decimals'
			)
		).toBeInTheDocument();
		expect(api.postCalls).toHaveLength(0);

		fireEvent.change(screen.getByLabelText('Agreed Monthly Gross'), {
			target: { value: '0' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		expect(within(reviewRegion()).getByText(/₹0\.00/)).toBeInTheDocument();
		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);

		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		const body = api.postCalls[0];
		expect(body.pay_basis).toBe('monthly');
		expect(body.agreed_monthly_gross).toBe('0');
	});

	it('warns before leaving with unsaved changes and then honours the confirmation', async () => {
		const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
		await beginCorrection();
		const ctcInput = screen.getByLabelText('Monthly CTC');
		fireEvent.change(ctcInput, { target: { value: '56000' } });

		await userEvent.click(
			screen.getByRole('button', { name: 'Back to Salary Profiles' })
		);
		expect(confirm).toHaveBeenCalledWith(
			'You have unsaved salary changes. Leave this page and discard them?'
		);
		expect(routerPush).not.toHaveBeenCalled();
		expect(fieldValue('Monthly CTC')).toBe('56000');

		confirm.mockReturnValue(true);
		await userEvent.click(
			screen.getByRole('button', { name: 'Back to Salary Profiles' })
		);
		await waitFor(() =>
			expect(routerPush).toHaveBeenCalledWith('/admin/payroll/salary-profiles')
		);
		confirm.mockRestore();
	});

	it('keeps the draft and re-arms the guard when browser Back is answered with Stay', async () => {
		primeEditorHistory();
		await beginCorrection();
		fireEvent.change(screen.getByLabelText('Monthly CTC'), {
			target: { value: '56000' },
		});

		window.history.back();

		const dialog = await screen.findByRole('dialog', {
			name: 'Unsaved salary changes',
		});
		const stayButton = within(dialog).getByRole('button', { name: 'Stay' });
		await waitFor(() => expect(stayButton).toHaveFocus());
		expect(
			screen.getByRole('region', { name: 'Salary history' })
		).toHaveAccessibleName('Salary history');
		expect(fieldValue('PL entitlement (days)')).toBe('21');
		expect(dialog).toHaveAccessibleName('Unsaved salary changes');
		expect(window.location.pathname).toBe('/admin/payroll/salary-profiles/7');
		expect(
			screen.getByRole('heading', { name: 'Asha Rao' })
		).toBeInTheDocument();
		expect(fieldValue('Monthly CTC')).toBe('56000');

		await userEvent.click(stayButton);
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		expect(fieldValue('Monthly CTC')).toBe('56000');

		window.history.back();

		const rearmed = await screen.findByRole('dialog', {
			name: 'Unsaved salary changes',
		});
		expect(fieldValue('Monthly CTC')).toBe('56000');
		expect(window.location.pathname).toBe('/admin/payroll/salary-profiles/7');
		expect(routerPush).not.toHaveBeenCalled();
		expect(routerBack).not.toHaveBeenCalled();
		await userEvent.click(
			within(rearmed).getByRole('button', { name: 'Stay' })
		);

		cleanup();
		await waitFor(() =>
			expect(window.history.state).toEqual({ page: 'editor' })
		);
	});

	it('performs one real back navigation when Discard is chosen twice quickly', async () => {
		primeEditorHistory();
		await beginCorrection();
		fireEvent.change(screen.getByLabelText('Monthly CTC'), {
			target: { value: '56000' },
		});

		window.history.back();

		const dialog = await screen.findByRole('dialog', {
			name: 'Unsaved salary changes',
		});
		const discard = within(dialog).getByRole('button', { name: 'Discard' });
		act(() => {
			discard.click();
			discard.click();
		});

		await waitFor(() =>
			expect(window.location.pathname).toBe('/admin/payroll/salary-profiles')
		);
		expect(window.history.state).toEqual({ page: 'list' });
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		expect(routerPush).not.toHaveBeenCalled();
		expect(routerBack).not.toHaveBeenCalled();
	});

	it('leaves browser Back untouched when the editor has no unsaved changes', async () => {
		primeEditorHistory();
		await openEditor();

		expect(window.history.state).toEqual({ page: 'editor' });

		window.history.back();

		await waitFor(() =>
			expect(window.location.pathname).toBe('/admin/payroll/salary-profiles')
		);
		expect(window.history.state).toEqual({ page: 'list' });
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});

	it('removes its sentinel after the draft is saved', async () => {
		primeEditorHistory();
		await beginCorrection();
		fireEvent.change(screen.getByLabelText('Monthly CTC'), {
			target: { value: '55000' },
		});
		await userEvent.click(
			screen.getByRole('button', { name: 'Review correction' })
		);
		await userEvent.click(
			screen.getByRole('button', { name: 'Save correction' })
		);
		await waitFor(() => expect(api.postCalls).toHaveLength(1));
		expect(await screen.findByText(/Agreement corrected/)).toBeInTheDocument();

		await waitFor(() =>
			expect(window.history.state).toEqual({ page: 'editor' })
		);

		window.history.back();

		await waitFor(() =>
			expect(window.location.pathname).toBe('/admin/payroll/salary-profiles')
		);
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});
});
