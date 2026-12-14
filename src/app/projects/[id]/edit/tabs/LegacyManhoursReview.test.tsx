// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LegacyManhoursReview, {
	type LegacyAdoptionRecord,
	type LegacyManhoursPayload,
	type LegacyManhoursRow,
} from '@/app/projects/[id]/edit/tabs/LegacyManhoursReview';
import { apiGet, apiPost } from '@/lib/api-client';

vi.mock('@/lib/api-client', () => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
}));

const apiGetMock = vi.mocked(apiGet);
const apiPostMock = vi.mocked(apiPost);

const EMPLOYEE_OPTIONS = [
	{ id: 901, label: 'Asha Rao (EMP901)' },
	{ id: 902, label: 'Anil Rao (EMP902)' },
];

function legacyRow(
	overrides: Partial<LegacyManhoursRow> = {}
): LegacyManhoursRow {
	return {
		legacy_row_id: 'legacy-1',
		employee_id: 901,
		employee_code: 'EMP901',
		employee_name: 'Asha Rao',
		employee_match: 'matched',
		source_month_key: 'apr',
		hours: 120,
		rate_client: 1500,
		disposition_hint: 'open',
		adoption: null,
		...overrides,
	};
}

function adopted(
	overrides: Partial<LegacyAdoptionRecord> = {}
): LegacyAdoptionRecord {
	return {
		disposition: 'open',
		month: '2026-04',
		evidence_reference: 'DEP-006 sheet 12',
		adopted_by: 7,
		adopted_at: '2026-12-14T00:00:00Z',
		deployment_id: 55,
		...overrides,
	};
}

function statement(
	overrides: Partial<LegacyManhoursPayload> = {}
): LegacyManhoursPayload {
	return {
		month: '2026-04',
		can_review: true,
		can_view_wage: false,
		rows: [legacyRow()],
		...overrides,
	};
}

function renderPanel({
	payload = statement(),
	canReadPayroll,
	employeeOptions = EMPLOYEE_OPTIONS,
}: {
	payload?: LegacyManhoursPayload;
	canReadPayroll?: boolean;
	employeeOptions?: { id: number; label: string }[];
} = {}) {
	apiGetMock.mockResolvedValue({ success: true, data: payload });
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false },
		},
	});
	const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
	const utils = render(
		<QueryClientProvider client={client}>
			<LegacyManhoursReview
				projectId={42}
				initialMonth="2026-04"
				employeeOptions={employeeOptions}
				canReadPayroll={canReadPayroll}
			/>
		</QueryClientProvider>
	);
	return { client, invalidateSpy, ...utils };
}

function rowFor(name: string): HTMLElement {
	const row = screen.getByText(name).closest('tr');
	if (!(row instanceof HTMLElement)) {
		throw new Error(`No table row rendered for ${name}`);
	}
	return row;
}

async function openReviewFor(name: string) {
	const user = userEvent.setup();
	await user.click(
		await screen.findByRole('button', {
			name: `Review legacy manhours for ${name}`,
		})
	);
	return user;
}

function confirmedMonthInput(): HTMLInputElement {
	return screen.getByLabelText('Confirmed work month') as HTMLInputElement;
}

async function fillConfirmedReview(
	user: UserEvent,
	{
		month = '2026-04',
		employeeId,
		evidence = 'DEP-006 sheet 12',
	}: { month?: string; employeeId?: string; evidence?: string } = {}
) {
	fireEvent.change(confirmedMonthInput(), { target: { value: month } });
	if (employeeId !== undefined) {
		await user.selectOptions(screen.getByLabelText('Employee'), employeeId);
	}
	await user.click(screen.getByRole('checkbox'));
	await user.type(screen.getByLabelText('Evidence reference'), evidence);
}

interface AdoptionRequest {
	legacy_row_id: string;
	employee_id: number;
	month: string;
	disposition: 'open' | 'reconciliation_only';
	evidence_reference: string;
}

beforeEach(() => {
	vi.clearAllMocks();
	// The real endpoint echoes the recorded adoption, including the
	// submitted disposition — the mock follows that contract.
	apiPostMock.mockImplementation(
		async (_url: string, body: AdoptionRequest) => ({
			success: true,
			data: {
				adoption_id: 1,
				legacy_row_id: body.legacy_row_id,
				employee_id: body.employee_id,
				month: body.month,
				disposition: body.disposition,
				evidence_reference: body.evidence_reference,
				already_adopted: false,
				deployment_id: 55,
				report_id: 77,
				seeded_hours: body.disposition === 'open',
				seeded_client_rate: body.disposition === 'open',
				adopted_by: 7,
				adopted_at: '2026-12-14T00:00:00Z',
			},
		})
	);
});

describe('LegacyManhoursReview', () => {
	it('refuses an ambiguous-year annual row until the reviewer confirms the calendar month, then adopts the open month', async () => {
		const first = statement();
		const after = statement({
			rows: [legacyRow({ adoption: adopted() })],
		});
		const { invalidateSpy } = renderPanel({ payload: first });

		await screen.findByText('Asha Rao');
		const row = rowFor('Asha Rao');
		expect(within(row).getByText('Apr (year not stored)')).toBeInTheDocument();
		expect(within(row).getByText('120 hours')).toBeInTheDocument();
		expect(within(row).getByText('₹1,500.00')).toBeInTheDocument();
		expect(within(row).getByText('Ready to review')).toBeInTheDocument();
		expect(screen.queryByText('Legacy wage')).not.toBeInTheDocument();

		const user = await openReviewFor('Asha Rao');
		// The refetch after adoption returns the adopted row.
		apiGetMock.mockResolvedValue({ success: true, data: after });
		// Annual rows store no year: the confirmed month starts empty.
		expect(confirmedMonthInput()).toHaveValue('');
		expect(screen.getByLabelText('Employee')).toHaveValue('901');

		await user.click(screen.getByRole('button', { name: 'Record adoption' }));
		expect(
			await screen.findByText(
				'Confirm the explicit calendar work month (YYYY-MM).'
			)
		).toBeInTheDocument();
		expect(apiPostMock).not.toHaveBeenCalled();

		await fillConfirmedReview(user, { month: '2026-05' });
		await user.click(screen.getByRole('button', { name: 'Record adoption' }));
		expect(
			await screen.findByText(/Confirmed month must be April 2026/)
		).toBeInTheDocument();
		expect(apiPostMock).not.toHaveBeenCalled();

		fireEvent.change(confirmedMonthInput(), {
			target: { value: '2026-04' },
		});
		await user.click(screen.getByRole('button', { name: 'Record adoption' }));

		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1));
		expect(apiPostMock).toHaveBeenCalledWith(
			'/api/projects/42/legacy-manhours-review',
			{
				legacy_row_id: 'legacy-1',
				employee_id: 901,
				month: '2026-04',
				disposition: 'open',
				evidence_reference: 'DEP-006 sheet 12',
			}
		);
		expect(
			await screen.findByText(/HR confirmation is still required/)
		).toBeInTheDocument();
		expect(
			screen.queryByLabelText('Confirmed work month')
		).not.toBeInTheDocument();
		expect(
			await screen.findByText('Adopted April 2026 — open')
		).toBeInTheDocument();
		expect(invalidateSpy).toHaveBeenCalledWith({
			queryKey: ['client-deployments', '42'],
		});
		expect(invalidateSpy).toHaveBeenCalledWith({
			queryKey: ['deputation-billing', '42'],
		});
	});

	it('shows an already-adopted row as recorded with no review action', async () => {
		renderPanel({
			payload: statement({
				rows: [
					legacyRow({
						adoption: adopted({
							disposition: 'reconciliation_only',
							month: '2025-04',
							evidence_reference: 'SLIP-9',
						}),
					}),
				],
			}),
		});

		await screen.findByText('Asha Rao');
		const row = rowFor('Asha Rao');
		expect(
			within(row).getByText('Adopted April 2025 — reconciliation only')
		).toBeInTheDocument();
		expect(within(row).getByText('Recorded')).toBeInTheDocument();
		expect(
			screen.queryByRole('button', {
				name: 'Review legacy manhours for Asha Rao',
			})
		).not.toBeInTheDocument();
	});

	it('forces reconciliation-only adoption for a closed month and recreates nothing', async () => {
		renderPanel({
			payload: statement({
				rows: [legacyRow({ disposition_hint: 'reconciliation_only' })],
			}),
		});

		await screen.findByText('Asha Rao');
		expect(
			within(rowFor('Asha Rao')).getByText('Closed month — reconciliation only')
		).toBeInTheDocument();

		const user = await openReviewFor('Asha Rao');
		const openRadio = screen.getByLabelText(/Open month/) as HTMLInputElement;
		const reconRadio = screen.getByLabelText(
			/Reconciliation only/
		) as HTMLInputElement;
		expect(openRadio).toBeDisabled();
		expect(reconRadio).toBeChecked();

		await fillConfirmedReview(user, { evidence: 'Paid slip PS-104' });
		await user.click(screen.getByRole('button', { name: 'Record adoption' }));

		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1));
		expect(apiPostMock).toHaveBeenCalledWith(
			'/api/projects/42/legacy-manhours-review',
			{
				legacy_row_id: 'legacy-1',
				employee_id: 901,
				month: '2026-04',
				disposition: 'reconciliation_only',
				evidence_reference: 'Paid slip PS-104',
			}
		);
		expect(
			await screen.findByText(/No hours, rates or payments were recreated/)
		).toBeInTheDocument();
	});

	it('requires a canonical employee choice when the legacy employee is ambiguous', async () => {
		renderPanel({
			payload: statement({
				rows: [
					legacyRow({
						employee_id: null,
						employee_code: null,
						employee_name: 'A. Rao',
						employee_match: 'ambiguous',
					}),
				],
			}),
		});

		const user = await openReviewFor('A. Rao');
		expect(screen.getByLabelText('Employee')).toHaveValue('');
		await fillConfirmedReview(user, { evidence: 'DEP-006 sheet 12' });
		await user.click(screen.getByRole('button', { name: 'Record adoption' }));
		expect(
			await screen.findByText(
				'Confirm the canonical employee for this legacy row.'
			)
		).toBeInTheDocument();
		expect(apiPostMock).not.toHaveBeenCalled();

		await user.selectOptions(screen.getByLabelText('Employee'), '902');
		await user.click(screen.getByRole('button', { name: 'Record adoption' }));
		await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1));
		expect(apiPostMock).toHaveBeenCalledWith(
			'/api/projects/42/legacy-manhours-review',
			expect.objectContaining({ employee_id: 902, month: '2026-04' })
		);
	});

	it('shows the wage and Salary Profile link only when the server sends them for payroll-read reviewers', async () => {
		const privileged = statement({
			can_view_wage: true,
			rows: [
				legacyRow({
					rate_employee: 800,
					salary_profile_hourly_wage: 820,
					salary_profile_id: 33,
				}),
			],
		});
		renderPanel({ payload: privileged, canReadPayroll: true });

		await screen.findByText('Asha Rao');
		const row = rowFor('Asha Rao');
		expect(screen.getByText('Legacy wage')).toBeInTheDocument();
		expect(within(row).getByText('₹800.00')).toBeInTheDocument();

		await openReviewFor('Asha Rao');
		expect(screen.getByText('Dated Salary Profile wage')).toBeInTheDocument();
		const link = screen.getByRole('link', {
			name: 'Review in Salary Profile',
		}) as HTMLAnchorElement;
		expect(link.getAttribute('href')).toBe(
			'/admin/payroll/salary-profiles/901?date=2026-04-01'
		);
	});

	it('hides wage figures when the session denies payroll read even if the server sent them', async () => {
		renderPanel({
			payload: statement({
				can_view_wage: true,
				rows: [
					legacyRow({
						rate_employee: 800,
						salary_profile_hourly_wage: 820,
						salary_profile_id: 33,
					}),
				],
			}),
			canReadPayroll: false,
		});

		await screen.findByText('Asha Rao');
		const row = rowFor('Asha Rao');
		expect(within(row).queryByText('Legacy wage')).not.toBeInTheDocument();
		expect(within(row).queryByText('₹800.00')).not.toBeInTheDocument();
	});

	it('renders nothing for reviewers the server does not authorize', async () => {
		renderPanel({
			payload: statement({ can_review: false, rows: [] }),
		});

		await waitFor(() =>
			expect(
				screen.queryByText('Legacy manhours review')
			).not.toBeInTheDocument()
		);
	});

	it('renders nothing on a forbidden response instead of an error retry', async () => {
		apiGetMock.mockRejectedValue(
			Object.assign(new Error('Forbidden'), { status: 403 })
		);
		const client = new QueryClient({
			defaultOptions: {
				queries: { retry: false, gcTime: 0 },
				mutations: { retry: false },
			},
		});
		render(
			<QueryClientProvider client={client}>
				<LegacyManhoursReview projectId={42} initialMonth="2026-04" />
			</QueryClientProvider>
		);

		await waitFor(() =>
			expect(
				screen.queryByText('Legacy manhours review')
			).not.toBeInTheDocument()
		);
		expect(
			screen.queryByText('Legacy manhours could not be loaded.')
		).not.toBeInTheDocument();
	});
});
