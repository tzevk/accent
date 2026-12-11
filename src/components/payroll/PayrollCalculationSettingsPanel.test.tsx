// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollCalculationSettingsPanel } from './PayrollCalculationSettingsPanel';

interface RecordedSettings {
	id: number;
	version: number;
	effectiveFrom: string;
	effectiveTo: string | null;
	payrollBasedOn: 'Leave' | 'Attendance';
	includeHolidaysInTotalWorkingDays: boolean;
	considerMarkedAttendanceOnHolidays: boolean;
	considerUnmarkedAttendanceAs: 'Present' | 'Absent';
	dailyWagesFractionForHalfDay: string;
	rounding: 'bankers-legacy' | 'bankers' | 'commercial';
	reason: string | null;
	recordedBy: number | null;
}

function recordedRow(): RecordedSettings {
	return {
		id: 3,
		version: 1,
		effectiveFrom: '2026-01-01',
		effectiveTo: '2026-12-31',
		payrollBasedOn: 'Leave',
		includeHolidaysInTotalWorkingDays: false,
		considerMarkedAttendanceOnHolidays: true,
		considerUnmarkedAttendanceAs: 'Present',
		dailyWagesFractionForHalfDay: '0.5',
		rounding: 'bankers-legacy',
		reason: 'Reviewed against the pinned Frappe bench',
		recordedBy: 9,
	};
}

const api = {
	settings: [] as RecordedSettings[],
	canUpdate: true,
	posts: [] as Array<Record<string, unknown>>,
	refusal: null as { status: number; error: string; code: string } | null,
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
		if (method === 'GET' && url === '/api/payroll/calculation-settings') {
			return jsonResponse({
				success: true,
				data: { settings: api.settings, canUpdate: api.canUpdate },
			});
		}
		if (method === 'POST' && url === '/api/payroll/calculation-settings') {
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<
				string,
				unknown
			>;
			api.posts.push(body);
			if (api.refusal) {
				return jsonResponse(
					{ success: false, error: api.refusal.error, code: api.refusal.code },
					api.refusal.status
				);
			}
			api.settings = [
				{
					id: 12,
					version: 1,
					effectiveFrom: body.effectiveFrom as string,
					effectiveTo: body.effectiveTo as string | null,
					payrollBasedOn:
						body.payrollBasedOn as RecordedSettings['payrollBasedOn'],
					includeHolidaysInTotalWorkingDays:
						body.includeHolidaysInTotalWorkingDays as boolean,
					considerMarkedAttendanceOnHolidays:
						body.considerMarkedAttendanceOnHolidays as boolean,
					considerUnmarkedAttendanceAs:
						body.considerUnmarkedAttendanceAs as RecordedSettings['considerUnmarkedAttendanceAs'],
					dailyWagesFractionForHalfDay:
						body.dailyWagesFractionForHalfDay as string,
					rounding: body.rounding as RecordedSettings['rounding'],
					reason: body.reason as string,
					recordedBy: 9,
				},
			];
			return jsonResponse({ success: true, data: api.settings[0] });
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
			<PayrollCalculationSettingsPanel />
		</QueryClientProvider>
	);
	return render(ui);
}

async function fillValidForm() {
	const user = userEvent.setup();
	await screen.findByLabelText(/Effective from/);
	await user.type(screen.getByLabelText(/Effective from/), '2027-01-01');
	await user.type(screen.getByLabelText(/Effective to/), '2027-12-31');
	await user.selectOptions(
		screen.getByLabelText(/Payroll based on/),
		'Attendance'
	);
	await user.selectOptions(
		screen.getByLabelText(/Include holidays in total working days/),
		'true'
	);
	await user.selectOptions(
		screen.getByLabelText(/Consider marked attendance on holidays/),
		'false'
	);
	await user.selectOptions(
		screen.getByLabelText(/Consider unmarked attendance as/),
		'Absent'
	);
	await user.type(
		screen.getByLabelText(/Daily wages fraction for half day/),
		'0.5'
	);
	await user.selectOptions(screen.getByLabelText(/^Rounding/), 'commercial');
	await user.type(
		screen.getByLabelText(/Reason for recording these settings/),
		'Reviewed against the pinned Frappe bench'
	);
	return user;
}

describe('PayrollCalculationSettingsPanel (#501)', () => {
	beforeEach(() => {
		api.settings = [];
		api.canUpdate = true;
		api.posts = [];
		api.refusal = null;
		fetchMock.mockClear();
		global.fetch = fetchMock as unknown as typeof fetch;
	});

	afterEach(() => cleanup());

	it('lists recorded settings and offers no write controls to a read-only payroll user', async () => {
		api.settings = [recordedRow()];
		api.canUpdate = false;
		renderPanel();

		expect(await screen.findByText(/Settings #3/)).toBeTruthy();
		expect(screen.getByText(/2026-01-01/)).toBeTruthy();
		expect(screen.getByText(/2026-12-31/)).toBeTruthy();
		expect(screen.getByText('Leave')).toBeTruthy();
		expect(screen.getByText(/Bankers \(legacy\)/)).toBeTruthy();
		expect(
			screen.getByText(/Reviewed against the pinned Frappe bench/)
		).toBeTruthy();
		expect(
			screen.getByText(
				/can read payroll calculation settings but cannot record them/
			)
		).toBeTruthy();
		expect(screen.queryByLabelText(/Effective from/)).toBeNull();
		expect(
			screen.queryByRole('button', {
				name: /Record payroll calculation settings/,
			})
		).toBeNull();
	});

	it('records one explicit settings row with every required field and no client identity fields', async () => {
		renderPanel();
		const user = await fillValidForm();
		await user.click(
			screen.getByRole('button', {
				name: /Record payroll calculation settings/,
			})
		);

		await waitFor(() => expect(api.posts).toHaveLength(1));
		expect(api.posts[0]).toEqual({
			effectiveFrom: '2027-01-01',
			effectiveTo: '2027-12-31',
			payrollBasedOn: 'Attendance',
			includeHolidaysInTotalWorkingDays: true,
			considerMarkedAttendanceOnHolidays: false,
			considerUnmarkedAttendanceAs: 'Absent',
			dailyWagesFractionForHalfDay: '0.5',
			rounding: 'commercial',
			reason: 'Reviewed against the pinned Frappe bench',
		});
		expect(
			await screen.findByText(/Payroll calculation settings recorded/)
		).toBeTruthy();
		expect(await screen.findByText(/Settings #12/)).toBeTruthy();
	});

	it('shows the server overlap refusal and keeps the entered values', async () => {
		api.refusal = {
			status: 409,
			error:
				'These dates overlap recorded payroll calculation settings (#3). Choose an unused period.',
			code: 'payroll_calculation_settings_overlap',
		};
		renderPanel();
		const user = await fillValidForm();
		await user.click(
			screen.getByRole('button', {
				name: /Record payroll calculation settings/,
			})
		);

		expect(
			await screen.findByText(
				/These dates overlap recorded payroll calculation settings/
			)
		).toBeTruthy();
		expect(
			screen.getByText(/payroll_calculation_settings_overlap/)
		).toBeTruthy();
		expect(
			(screen.getByLabelText(/Effective from/) as HTMLInputElement).value
		).toBe('2027-01-01');
		expect(
			(
				screen.getByLabelText(
					/Daily wages fraction for half day/
				) as HTMLInputElement
			).value
		).toBe('0.5');
		expect(
			(
				screen.getByLabelText(
					/Reason for recording these settings/
				) as HTMLTextAreaElement
			).value
		).toBe('Reviewed against the pinned Frappe bench');
	});

	it('says pricing stays blocked when no settings are recorded', async () => {
		renderPanel();

		expect(
			await screen.findByText(/No payroll calculation settings are recorded/)
		).toBeTruthy();
		expect(screen.getByText(/pricing stays blocked/i)).toBeTruthy();
		expect(screen.getByLabelText(/Effective from/)).toBeTruthy();
	});

	it('blocks an empty submit with a linked error summary and no request', async () => {
		const user = userEvent.setup();
		renderPanel();
		await screen.findByLabelText(/Effective from/);

		await user.click(
			screen.getByRole('button', {
				name: /Record payroll calculation settings/,
			})
		);

		expect(
			await screen.findByRole('link', { name: /Effective from/ })
		).toBeTruthy();
		const effectiveFrom = screen.getByLabelText(
			/Effective from/
		) as HTMLInputElement;
		expect(effectiveFrom.getAttribute('aria-invalid')).toBe('true');
		expect(effectiveFrom.getAttribute('aria-describedby')).toContain(
			`${effectiveFrom.id}-error`
		);
		expect(api.posts).toHaveLength(0);
	});
});
