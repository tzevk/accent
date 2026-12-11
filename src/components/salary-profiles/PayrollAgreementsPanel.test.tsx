// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PayrollAgreement } from '@/lib/payroll-agreement';
import { PayrollAgreementsPanel } from './PayrollAgreementsPanel';

function unreviewedCopy(): PayrollAgreement {
	return {
		id: 5,
		employeeId: 11,
		legacyProfileId: 71,
		legacySnapshot: { employer_cost: '27500.00', salary_type: 'monthly' },
		effectiveFrom: '2026-11-01',
		effectiveTo: null,
		isEligible: true,
		terms: null,
		reviewedAt: null,
		reviewedBy: null,
		version: 1,
	};
}

function legacyHourlyAgreement(): PayrollAgreement {
	return {
		id: 7,
		employeeId: 11,
		legacyProfileId: null,
		legacySnapshot: null,
		effectiveFrom: '2026-12-01',
		effectiveTo: null,
		isEligible: true,
		terms: {
			payBasis: 'hourly',
			payStream: 'contract',
			hourlyWage: '250.50',
			hourlyWageComponentCode: null,
			components: [
				{
					code: 'allowance',
					kind: 'earning',
					amount: '10.00',
					proration: 'fixed',
				},
			],
		},
		reviewedAt: '2026-11-20 10:00:00',
		reviewedBy: 9,
		version: 3,
	};
}

function reviewedAgreement(): PayrollAgreement {
	return {
		id: 6,
		employeeId: 11,
		legacyProfileId: null,
		legacySnapshot: null,
		effectiveFrom: '2026-12-01',
		effectiveTo: null,
		isEligible: true,
		terms: {
			payBasis: 'monthly',
			payStream: 'payroll',
			components: [
				{
					code: 'basic',
					kind: 'earning',
					amount: '25000.00',
					proration: 'payment_days',
				},
			],
		},
		reviewedAt: '2026-11-20 10:00:00',
		reviewedBy: 9,
		version: 2,
	};
}

const api = {
	agreements: [] as PayrollAgreement[],
	canUpdate: true,
	posts: [] as Array<Record<string, unknown>>,
};

function jsonResponse(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

const fetchMock = vi.fn(
	async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = (init?.method || 'GET').toUpperCase();
		if (
			method === 'GET' &&
			url.startsWith('/api/payroll/salary-profile/agreements')
		) {
			return jsonResponse({
				success: true,
				data: { agreements: api.agreements, canUpdate: api.canUpdate },
			});
		}
		if (method === 'POST' && url === '/api/payroll/salary-profile/agreements') {
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<
				string,
				unknown
			>;
			api.posts.push(body);
			if (body.operation === 'copy') {
				api.agreements = [unreviewedCopy()];
				return jsonResponse({
					success: true,
					data: { operation: 'copy', copied: 1 },
				});
			}
			if (body.operation === 'review') {
				const target = body.target as { id: number } | null;
				api.agreements = api.agreements.map((agreement) =>
					target && agreement.id === target.id
						? {
								...agreement,
								terms: body.terms as PayrollAgreement['terms'],
								reviewedAt: '2026-12-11 09:00:00',
								reviewedBy: 9,
								version: agreement.version + 1,
							}
						: agreement
				);
				return jsonResponse({ success: true, data: { operation: 'review' } });
			}
		}
		throw new Error(`Unexpected request: ${method} ${url}`);
	}
);

function renderPanel() {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false },
		},
	});
	const ui: ReactNode = (
		<QueryClientProvider client={client}>
			<PayrollAgreementsPanel employeeId={11} />
		</QueryClientProvider>
	);
	return render(ui);
}

describe('PayrollAgreementsPanel (#501)', () => {
	beforeEach(() => {
		api.agreements = [];
		api.canUpdate = true;
		api.posts = [];
		fetchMock.mockClear();
		global.fetch = fetchMock as unknown as typeof fetch;
	});

	afterEach(() => cleanup());

	it('shows copied source, recorded references, and reviewed terms with their status', async () => {
		api.agreements = [unreviewedCopy(), reviewedAgreement()];
		renderPanel();

		expect(
			await screen.findByText(/Copied from previous Salary Profile #71/)
		).toBeTruthy();
		expect(screen.getByText('Unreviewed')).toBeTruthy();
		expect(screen.getByText(/Recorded employer cost/)).toBeTruthy();
		expect(screen.getByText(/by user #9/)).toBeTruthy();
		expect(screen.getByText(/basic/)).toBeTruthy();
		expect(
			screen.getByRole('button', { name: /Review agreement #5/ })
		).toBeTruthy();
		expect(
			screen.getByRole('button', {
				name: /Record dated revision for agreement #6/,
			})
		).toBeTruthy();
	});

	it('copies previous Salary Profiles once through an explicit repeatable action', async () => {
		const user = userEvent.setup();
		renderPanel();

		const copy = await screen.findByRole('button', {
			name: /Copy previous Salary Profiles/,
		});
		await user.click(copy);

		await waitFor(() =>
			expect(api.posts).toEqual([{ operation: 'copy', employeeId: 11 }])
		);
		expect(
			await screen.findByText(/Copied 1 previous Salary Profile/)
		).toBeTruthy();
		expect(await screen.findByText('Unreviewed')).toBeTruthy();
	});

	it('reviews an unreviewed copy with explicit monthly terms', async () => {
		const user = userEvent.setup();
		api.agreements = [unreviewedCopy()];
		renderPanel();

		await user.click(
			await screen.findByRole('button', { name: /Review agreement #5/ })
		);
		await user.click(screen.getByRole('button', { name: /Add component/ }));
		await user.type(screen.getByLabelText(/Component 1 code/), 'basic');
		await user.type(screen.getByLabelText(/Component 1 amount/), '25000.00');
		await user.click(
			screen.getByRole('button', { name: /Save reviewed terms/ })
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]).toEqual({
			operation: 'review',
			employeeId: 11,
			target: { id: 5, version: 1 },
			effectiveFrom: '2026-11-01',
			effectiveTo: null,
			terms: {
				payBasis: 'monthly',
				payStream: 'payroll',
				components: [
					{
						code: 'basic',
						kind: 'earning',
						amount: '25000.00',
						proration: 'payment_days',
					},
				],
			},
		});
		expect(await screen.findByText(/Payroll agreement reviewed/)).toBeTruthy();
	});

	it('reviews an unreviewed copy with explicit hourly wage component terms', async () => {
		const user = userEvent.setup();
		api.agreements = [unreviewedCopy()];
		renderPanel();

		await user.click(
			await screen.findByRole('button', { name: /Review agreement #5/ })
		);
		await user.selectOptions(screen.getByLabelText('Pay basis'), 'hourly');
		await user.type(screen.getByLabelText(/Agreed Hourly Wage/), '250.50');
		await user.type(
			screen.getByLabelText(/Hourly wage component code/),
			'basic_wage'
		);
		await user.click(screen.getByRole('button', { name: /Add component/ }));
		await user.type(screen.getByLabelText(/Component 1 code/), 'allowance');
		await user.type(screen.getByLabelText(/Component 1 amount/), '10.00');
		await user.click(
			screen.getByRole('button', { name: /Save reviewed terms/ })
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]?.terms).toEqual({
			payBasis: 'hourly',
			payStream: 'payroll',
			hourlyWage: '250.50',
			hourlyWageComponentCode: 'basic_wage',
			components: [
				{
					code: 'allowance',
					kind: 'earning',
					amount: '10.00',
					proration: 'payment_days',
				},
			],
		});
	});

	it('keeps pre-feature hourly terms unresolved and editable to record the wage component', async () => {
		const user = userEvent.setup();
		api.agreements = [legacyHourlyAgreement()];
		renderPanel();

		expect(await screen.findByText('Unreviewed')).toBeTruthy();
		expect(screen.getByText(/Hourly wage component not recorded/)).toBeTruthy();

		await user.click(
			screen.getByRole('button', { name: /Edit terms for agreement #7/ })
		);
		const wageComponent = await screen.findByLabelText(
			/Hourly wage component code/
		);
		expect((wageComponent as HTMLInputElement).value).toBe('');
		expect(
			(screen.getByLabelText(/Agreed Hourly Wage/) as HTMLInputElement).value
		).toBe('250.50');
		await user.type(wageComponent, 'basic_wage');
		await user.click(
			screen.getByRole('button', { name: /Save reviewed terms/ })
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]).toMatchObject({
			operation: 'review',
			target: { id: 7, version: 3 },
			terms: {
				payBasis: 'hourly',
				payStream: 'contract',
				hourlyWage: '250.50',
				hourlyWageComponentCode: 'basic_wage',
				components: [
					{
						code: 'allowance',
						kind: 'earning',
						amount: '10.00',
						proration: 'fixed',
					},
				],
			},
		});
	});

	it('offers no copy or review actions to a read-only payroll user', async () => {
		api.agreements = [unreviewedCopy()];
		api.canUpdate = false;
		renderPanel();

		expect(
			await screen.findByText(/Copied from previous Salary Profile #71/)
		).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Copy previous/ })).toBeNull();
		expect(
			screen.queryByRole('button', { name: /Review agreement/ })
		).toBeNull();
		expect(
			screen.getByText(/can read payroll agreements but cannot change them/)
		).toBeTruthy();
	});
});
