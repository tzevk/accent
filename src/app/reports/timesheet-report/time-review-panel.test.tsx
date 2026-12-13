// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PayrollTimeReviewPanel } from './time-review-panel';

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
	apiGet: mocks.apiGet,
	apiPost: mocks.apiPost,
}));

interface DayFixture {
	date: string;
	weekday: string;
	attendance_status: string | null;
	leave_days: number;
	day_type: string;
	source: string;
	minutes: number | null;
	candidate_minutes: number | null;
	evidence: {
		attendance: {
			status: string | null;
			leave_days: number;
			overtime_minutes: number;
			holiday_name: string | null;
		} | null;
		projects: unknown[];
	};
	confirmation: {
		outcome: string;
		confirmed_by_name: string | null;
		confirmed_at: string;
	} | null;
	confirmation_state: 'none' | 'valid' | 'stale';
	blocker: { code: string; message: string } | null;
}

function day(overrides: Partial<DayFixture>): DayFixture {
	return {
		date: '2026-03-02',
		weekday: 'Mon',
		attendance_status: 'P',
		leave_days: 0,
		day_type: 'working',
		source: 'attendance_fallback',
		minutes: null,
		candidate_minutes: 480,
		evidence: {
			attendance: {
				status: 'P',
				leave_days: 0,
				overtime_minutes: 0,
				holiday_name: null,
			},
			projects: [],
		},
		confirmation: null,
		confirmation_state: 'none',
		blocker: {
			code: 'fallback_unconfirmed',
			message: '2026-03-02: attendance fallback time needs HR confirmation',
		},
		...overrides,
	};
}

function reviewWith(days: DayFixture[]) {
	const ready = days.every((d) => d.blocker === null);
	return {
		month: '2026-03',
		mode: 'attendance' as const,
		ready,
		days,
		blockers: days.flatMap((d) =>
			d.blocker === null
				? []
				: [{ date: d.date, code: d.blocker.code, message: d.blocker.message }]
		),
		totals: {
			payable_minutes: ready ? 480 : null,
			regular_minutes: ready ? 480 : null,
			overtime_minutes: ready ? 0 : null,
			known_minutes: ready ? 480 : 0,
			by_source: {},
		},
	};
}

function renderPanel(canReview: boolean) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<PayrollTimeReviewPanel
				employeeId="9"
				month="2026-03"
				canReview={canReview}
			/>
		</QueryClientProvider>
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.apiPost.mockResolvedValue({ success: true, data: {} });
});

describe('PayrollTimeReviewPanel', () => {
	it('shows fallback evidence and confirms it through the payroll API', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: reviewWith([day({})]),
		});
		renderPanel(true);

		await screen.findByText(/1 blocker\(s\) — not priced yet/);
		expect(screen.getByText('8:00 unconfirmed')).toBeTruthy();

		await userEvent.click(
			screen.getByRole('button', {
				name: 'Confirm fallback for 2026-03-02',
			})
		);

		expect(mocks.apiPost).toHaveBeenCalledWith('/api/payroll/time-review', {
			employee_id: '9',
			month: '2026-03',
			outcome: 'fallback',
			date: '2026-03-02',
		});
	});

	it('shows missing time as unavailable, never zero', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: reviewWith([
				day({
					attendance_status: null,
					source: 'missing',
					candidate_minutes: null,
					evidence: {
						attendance: {
							status: null,
							leave_days: 0,
							overtime_minutes: 0,
							holiday_name: null,
						},
						projects: [],
					},
					blocker: {
						code: 'missing_time',
						message: '2026-03-02: time is unavailable, not zero',
					},
				}),
			]),
		});
		renderPanel(true);

		await screen.findByText('Unavailable');
		expect(
			screen.getByRole('button', { name: 'Confirm zero for 2026-03-02' })
		).toBeTruthy();
		expect(
			screen.queryByRole('button', {
				name: 'Confirm fallback for 2026-03-02',
			})
		).toBeNull();
	});

	it('is read-only without payroll update permission', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: reviewWith([day({})]),
		});
		renderPanel(false);

		await screen.findByText(/1 blocker\(s\) — not priced yet/);
		expect(
			screen.queryByRole('button', {
				name: 'Confirm fallback for 2026-03-02',
			})
		).toBeNull();
	});

	it('announces ready months with their payable minutes', async () => {
		mocks.apiGet.mockResolvedValue({
			success: true,
			data: reviewWith([
				day({
					source: 'attendance_fallback',
					minutes: 480,
					blocker: null,
					confirmation_state: 'valid',
					confirmation: {
						outcome: 'fallback',
						confirmed_by_name: 'hr.admin',
						confirmed_at: '2026-03-01T10:00:00',
					},
				}),
			]),
		});
		renderPanel(true);

		await screen.findByText(/Ready to price · 8:00/);
		expect(screen.getByText(/confirmed fallback by hr\.admin/)).toBeTruthy();
	});
});
