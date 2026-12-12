// @vitest-environment jsdom
import type { ReactNode } from 'react';
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	StatutoryCompanySettingsRecord,
	StatutoryEmployeeEligibilityRecord,
	StatutoryOpeningRecord,
} from '@/lib/statutory-payroll-evidence';
import { StatutoryPayrollEvidencePanel } from './StatutoryPayrollEvidencePanel';

function eligibilityRecord(): StatutoryEmployeeEligibilityRecord {
	return {
		id: 4,
		employeeId: 11,
		effectiveFrom: '2026-04-01',
		effectiveTo: null,
		eligibility: {
			epfApplicable: true,
			contributeOnActualPfWage: false,
			isPersonWithDisability: false,
			lwfExempted: false,
			employmentState: 'Karnataka',
			vpf: null,
		},
		reviewedBy: 9,
		reviewedAt: '2026-12-01 10:00:00',
		version: 1,
	};
}

function unreviewedEligibilityRecord(): StatutoryEmployeeEligibilityRecord {
	return {
		id: 5,
		employeeId: 11,
		effectiveFrom: '2027-04-01',
		effectiveTo: null,
		eligibility: null,
		reviewedBy: null,
		reviewedAt: null,
		version: 1,
	};
}

function companyRecord(): StatutoryCompanySettingsRecord {
	return {
		id: 2,
		companyKey: 'Accent',
		effectiveFrom: '2026-04-01',
		effectiveTo: null,
		settings: {
			epfEnabled: true,
			esicEnabled: false,
			professionalTaxEnabled: true,
			lwfEnabled: false,
			multiCompanyEnabled: false,
		},
		reviewedBy: 9,
		reviewedAt: '2026-12-01 10:00:00',
		version: 1,
	};
}

function openingRecord(): StatutoryOpeningRecord {
	return {
		id: 6,
		employeeId: 11,
		fiscalYearStart: '2026-04-01',
		openings: {
			taxableEarningsOpening: {
				amount: '300000.00',
				coversFromMonth: '2026-04-01',
				coversThroughMonth: '2026-09-01',
			},
			taxDeductedOpening: null,
			professionalTaxOpening: null,
			otherIncomes: '0.00',
		},
		reviewedBy: 9,
		reviewedAt: '2026-12-01 10:00:00',
		version: 1,
	};
}

const api = {
	eligibility: [] as StatutoryEmployeeEligibilityRecord[],
	company: [] as StatutoryCompanySettingsRecord[],
	openings: [] as StatutoryOpeningRecord[],
	canUpdate: true,
	posts: [] as Array<Record<string, unknown>>,
	gets: [] as string[],
};

const READINESS = {
	kind: 'blocked',
	reasons: [
		{
			code: 'company_settings_missing',
			message: 'No company statutory settings cover 2026-10-01.',
		},
		{
			code: 'opening_gap',
			figure: 'professionalTax',
			months: ['2026-04', '2026-05'],
			message:
				'No evidence covers professionalTax for 2026-04, 2026-05 (from reviewed opening figures).',
		},
	],
	evidence: {
		company: { kind: 'missing', recordId: null },
		employeeEligibility: { kind: 'reviewed', recordId: 4 },
		windowMonths: [
			'2026-04',
			'2026-05',
			'2026-06',
			'2026-07',
			'2026-08',
			'2026-09',
		],
		reconciliation: {
			taxableEarnings: { status: 'not-required' },
			taxDeducted: { status: 'not-required' },
			professionalTax: { status: 'blocked' },
			otherIncomes: { status: 'not-required' },
		},
	},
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
			url.startsWith('/api/payroll/salary-profile/statutory-evidence')
		) {
			api.gets.push(url);
			const params = new URL(url, 'http://localhost').searchParams;
			const companyKey = params.get('company_key');
			const fiscalYearStart = params.get('fiscal_year_start');
			const month = params.get('month');
			return jsonResponse({
				success: true,
				data: {
					employeeEligibility: api.eligibility,
					companySettings: companyKey ? api.company : [],
					openings: fiscalYearStart ? api.openings : [],
					openingsFiscalYearStart: fiscalYearStart,
					companyKey,
					readinessMonth: month,
					readiness: month ? READINESS : null,
					canUpdate: api.canUpdate,
				},
			});
		}
		if (
			method === 'POST' &&
			url === '/api/payroll/salary-profile/statutory-evidence'
		) {
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<
				string,
				unknown
			>;
			api.posts.push(body);
			return jsonResponse({
				success: true,
				data: { operation: body.operation, id: 7, version: 2 },
			});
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
			<StatutoryPayrollEvidencePanel employeeId={11} />
		</QueryClientProvider>
	);
	return render(ui);
}

async function loadEvidence(
	user: ReturnType<typeof userEvent.setup>,
	{
		companyKey,
		fiscalYearStart,
		month,
	}: { companyKey?: string; fiscalYearStart?: string; month?: string } = {}
) {
	if (companyKey) {
		await user.type(screen.getByLabelText(/Company key/), companyKey);
	}
	if (fiscalYearStart) {
		fireEvent.change(screen.getByLabelText(/Fiscal year start/), {
			target: { value: fiscalYearStart },
		});
	}
	if (month) {
		fireEvent.change(screen.getByLabelText(/Check month/), {
			target: { value: month },
		});
	}
	await user.click(
		screen.getByRole('button', { name: /Load statutory evidence/ })
	);
}

describe('StatutoryPayrollEvidencePanel (#501)', () => {
	beforeEach(() => {
		api.eligibility = [];
		api.company = [];
		api.openings = [];
		api.canUpdate = true;
		api.posts = [];
		api.gets = [];
		fetchMock.mockClear();
		global.fetch = fetchMock as unknown as typeof fetch;
	});

	afterEach(() => cleanup());

	it('shows reviewed and unreviewed eligibility, company settings, openings, and builder blockers', async () => {
		const user = userEvent.setup();
		api.eligibility = [eligibilityRecord(), unreviewedEligibilityRecord()];
		api.company = [companyRecord()];
		api.openings = [openingRecord()];
		renderPanel();

		expect(await screen.findByText('Karnataka')).toBeTruthy();
		expect(screen.getByText('Unreviewed')).toBeTruthy();
		expect(screen.getByText(/user #9 at 2026-12-01/)).toBeTruthy();

		await loadEvidence(user, {
			companyKey: 'Accent',
			fiscalYearStart: '2026-04-01',
			month: '2026-10',
		});

		expect(
			await screen.findByText(/No company statutory settings cover 2026-10-01/)
		).toBeTruthy();
		expect(
			screen.getByText(/opening_gap · professionalTax · 2026-04, 2026-05/)
		).toBeTruthy();
		expect(await screen.findByText('Company settings #2')).toBeTruthy();
		expect(await screen.findByText(/Taxable earnings opening/)).toBeTruthy();
		expect(screen.getByText(/2026-04 to 2026-09/)).toBeTruthy();
		expect(api.gets.some((url) => url.includes('company_key=Accent'))).toBe(
			true
		);
	});

	it('records new employee eligibility with explicit choices and blank state as none reviewed', async () => {
		const user = userEvent.setup();
		renderPanel();

		await user.click(
			await screen.findByRole('button', { name: /Record employee eligibility/ })
		);
		fireEvent.change(screen.getByLabelText(/Effective from/), {
			target: { value: '2026-04-01' },
		});
		await user.selectOptions(screen.getByLabelText('EPF applicable'), 'true');
		await user.selectOptions(
			screen.getByLabelText('Contribute on actual PF wage'),
			'false'
		);
		await user.selectOptions(
			screen.getByLabelText('Person with disability'),
			'false'
		);
		await user.selectOptions(screen.getByLabelText('LWF exempted'), 'true');
		await user.click(
			screen.getByRole('button', { name: /Save employee eligibility/ })
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]).toEqual({
			operation: 'reviewEmployeeEligibility',
			employeeId: 11,
			target: null,
			effectiveFrom: '2026-04-01',
			effectiveTo: null,
			eligibility: {
				epfApplicable: true,
				contributeOnActualPfWage: false,
				isPersonWithDisability: false,
				lwfExempted: true,
				employmentState: null,
				vpf: null,
			},
		});
		expect(
			await screen.findByText(/Employee statutory eligibility saved/)
		).toBeTruthy();
	});

	it('records opening figures with blank figures asserted as null, never zero', async () => {
		const user = userEvent.setup();
		renderPanel();

		await user.click(
			await screen.findByRole('button', { name: /Record opening figures/ })
		);
		// The load form and the opening form both label a fiscal year start;
		// the opening form's field follows its own heading.
		const fiscalYearFields = screen.getAllByLabelText(/Fiscal year start/);
		fireEvent.change(fiscalYearFields[fiscalYearFields.length - 1]!, {
			target: { value: '2026-04-01' },
		});
		await user.type(
			screen.getByLabelText(/Taxable earnings amount/),
			'300000.00'
		);
		fireEvent.change(
			screen.getByLabelText(/Taxable earnings cover from month/),
			{
				target: { value: '2026-04' },
			}
		);
		fireEvent.change(
			screen.getByLabelText(/Taxable earnings cover through month/),
			{
				target: { value: '2026-09' },
			}
		);
		await user.click(
			screen.getByRole('button', { name: /Save opening figures/ })
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]).toEqual({
			operation: 'reviewOpeningFigures',
			employeeId: 11,
			fiscalYearStart: '2026-04-01',
			target: null,
			openings: {
				taxableEarningsOpening: {
					amount: '300000.00',
					coversFromMonth: '2026-04-01',
					coversThroughMonth: '2026-09-01',
				},
				taxDeductedOpening: null,
				professionalTaxOpening: null,
				otherIncomes: null,
			},
		});
		expect(await screen.findByText(/Opening figures saved/)).toBeTruthy();
	});

	it('records company settings for the explicitly loaded company key', async () => {
		const user = userEvent.setup();
		renderPanel();

		await screen.findByRole('button', { name: /Record company settings/ });
		await loadEvidence(user, { companyKey: 'Accent' });
		await user.click(
			await screen.findByRole('button', { name: /^Record company settings$/ })
		);
		fireEvent.change(screen.getByLabelText(/Effective from/), {
			target: { value: '2026-04-01' },
		});
		await user.selectOptions(screen.getByLabelText('EPF enabled'), 'true');
		await user.selectOptions(screen.getByLabelText('ESIC enabled'), 'false');
		await user.selectOptions(
			screen.getByLabelText('Professional Tax enabled'),
			'true'
		);
		await user.selectOptions(screen.getByLabelText('LWF enabled'), 'false');
		await user.selectOptions(
			screen.getByLabelText('Multi-company enabled'),
			'false'
		);
		await user.click(
			screen.getByRole('button', { name: /Save company settings/ })
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]).toEqual({
			operation: 'reviewCompanySettings',
			companyKey: 'Accent',
			target: null,
			effectiveFrom: '2026-04-01',
			effectiveTo: null,
			settings: {
				epfEnabled: true,
				esicEnabled: false,
				professionalTaxEnabled: true,
				lwfEnabled: false,
				multiCompanyEnabled: false,
			},
		});
		expect(
			await screen.findByText(/Company statutory settings saved/)
		).toBeTruthy();
	});

	it('offers no record actions to a read-only payroll user', async () => {
		api.eligibility = [eligibilityRecord()];
		api.canUpdate = false;
		renderPanel();

		expect(await screen.findByText('Karnataka')).toBeTruthy();
		expect(
			screen.queryByRole('button', { name: /Record employee eligibility/ })
		).toBeNull();
		expect(
			screen.queryByRole('button', { name: /Record opening figures/ })
		).toBeNull();
		expect(
			screen.queryByRole('button', { name: /Record company settings/ })
		).toBeNull();
		expect(
			screen.getByText(/can read statutory evidence but cannot change it/)
		).toBeTruthy();
	});
});
