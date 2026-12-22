// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

const sessionRbac = {
	user: { is_super_admin: true },
	can: () => true,
	RESOURCES: { PAYROLL: 'payroll' },
	PERMISSIONS: { READ: 'read' },
	loading: false,
};

vi.mock('@/utils/client-rbac', () => ({
	// The page asks this hook whether the caller may read payroll data (the
	// PL/OT-payout fetch), so the mock carries the shape the real hook returns —
	// one stable object, like a context value, not a new one per render.
	useSessionRBAC: () => sessionRbac,
}));
vi.mock('@/components/AccessGuard', () => ({
	default: ({ children }) => children,
}));
vi.mock('@/components/Navbar', () => ({
	default: () => <nav>Navbar</nav>,
}));

const { default: AttendancePage } =
	await import('@/app/employees/attendance/page.jsx');

describe('attendance page punch defaults (ADR-0007)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.setSystemTime(new Date('2026-08-15T12:00:00'));
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockImplementation((url) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						summary: [],
						punchDays: {
							1: {
								'2026-08-10': {
									in_time: '09:15',
									out_time: '19:45',
									overtime_hours: 2.5,
								},
							},
						},
					}),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('defaults Present with device times on punched days and offers save', async () => {
		render(<AttendancePage />);

		// Punched day: prefilled Present, tooltip carries device times.
		const punched = await screen.findByTitle(
			/Alice Worker - .* 10: Present \(device 09:15 → 19:45\)$/
		);
		expect(punched).toBeInTheDocument();
		// Prefill marks the bar so the device times are persistable —
		// without this, spec line 9 (save persists device times) is dead.
		expect(
			await screen.findByRole('button', { name: /Save Attendance/i })
		).toBeInTheDocument();
		// Un-punched day stays empty.
		await waitFor(() => {
			expect(
				screen.getByTitle(/Alice Worker - .* 11: Click to mark$/)
			).toBeInTheDocument();
		});
		// Derived OT rides the prefill so Payable OT isn't zero.
		await waitFor(() => {
			expect(screen.getByText('2.5')).toBeInTheDocument();
		});
	});

	it('warns in the tooltip when punches contradict an authored status', async () => {
		fetchMock.mockImplementation((url) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						// Authored PL on the 10th but the device saw punches.
						summary: [
							{
								employee_id: 1,
								days: {
									'2026-08-10': {
										status: 'PL',
										in_time: null,
										out_time: null,
										overtime_hours: 0,
									},
								},
							},
						],
						punchDays: {
							1: {
								'2026-08-10': {
									in_time: '09:15',
									out_time: '18:02',
									overtime_hours: 0,
								},
							},
						},
					}),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		render(<AttendancePage />);

		// Status stays authored (PL), times from the device, warning shown.
		expect(
			await screen.findByTitle(
				/Alice Worker - .* 10: Privilege Leave \(device 09:15 → 18:02\) — ⚠ punch on leave\/absent\/weekly-off day$/
			)
		).toBeInTheDocument();
		// Not prefilled to P — authored status wins.
		expect(screen.queryByTitle(/10: Present/)).not.toBeInTheDocument();
	});

	it('labels overtime as Payable OT with the salary-sheet formula visible', async () => {
		render(<AttendancePage />);

		const header = await screen.findByText('Payable OT');
		expect(header).toBeInTheDocument();
		expect(header.closest('th')).toHaveAttribute(
			'title',
			expect.stringMatching(/2 × \(Basic \+ DA\)/)
		);
		expect(
			await screen.findByText(/OT amount = 2 × \(Basic \+ DA\)/)
		).toBeInTheDocument();
		expect(
			screen.queryByRole('columnheader', { name: /OT Amount/i })
		).not.toBeInTheDocument();
	});

	it('folds approval-introduced EL/UL/OT codes into summary counts', async () => {
		fetchMock.mockImplementation((url) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						summary: [
							{
								employee_id: 1,
								days: {
									'2026-08-01': { status: 'P' },
									'2026-08-02': { status: 'EL' },
									'2026-08-03': { status: 'UL' },
									'2026-08-04': { status: 'OT', overtime_hours: 3 },
								},
							},
						],
						punchDays: {},
					}),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		render(<AttendancePage />);

		// EL/UL/OT cells render with their own labels, not Present fallback
		expect(await screen.findByTitle(/ 2: Earned Leave$/)).toBeInTheDocument();
		expect(await screen.findByTitle(/ 3: Unpaid Leave$/)).toBeInTheDocument();
		expect(
			await screen.findByTitle(/ 4: Overtime Present$/)
		).toBeInTheDocument();
		// Payable = P + EL + OT-as-present = 3.0; hours = P 8 + OT 8 = 16.0;
		// payable OT = 3.0 (gated). UL groups with LWP so no separate column.
		await waitFor(() => {
			expect(screen.getAllByText('3.0')).toHaveLength(2);
			expect(screen.getByText('16.0')).toBeInTheDocument();
		});
	});
});

describe('attendance page Saturday bulk-mark', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.setSystemTime(new Date('2026-08-15T12:00:00'));
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockImplementation((url) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({ success: true, summary: [], punchDays: {} }),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('marks only 2nd and 4th Saturdays as Weekly Off', async () => {
		render(<AttendancePage />);
		// August 2026: Saturdays are 1, 8, 15, 22, 29.
		expect(await screen.findByTitle(/ 1: Click to mark$/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /2nd.*4th/i }));
		// 2nd (8th) and 4th (22nd) become Weekly Off; 1st/3rd/5th stay empty.
		expect(await screen.findByTitle(/ 8: Weekly Off$/)).toBeInTheDocument();
		expect(screen.getByTitle(/ 22: Weekly Off$/)).toBeInTheDocument();
		expect(screen.getByTitle(/ 1: Click to mark$/)).toBeInTheDocument();
		expect(screen.getByTitle(/ 15: Click to mark$/)).toBeInTheDocument();
		expect(screen.getByTitle(/ 29: Click to mark$/)).toBeInTheDocument();
	});

	it('fills empty cells only and lets Holidays win on collision', async () => {
		fetchMock.mockImplementation((url) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						summary: [
							{ employee_id: 1, days: { '2026-08-08': { status: 'P' } } },
						],
						punchDays: {},
					}),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({
					json: async () => ({
						holidays: [{ name: 'Test Holiday', date: '2026-08-22' }],
					}),
				});
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		render(<AttendancePage />);
		expect(await screen.findByTitle(/ 8: Present$/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /2nd.*4th/i }));
		// Recorded Present survives; holiday Saturday stays empty (never WO).
		expect(screen.getByTitle(/ 8: Present$/)).toBeInTheDocument();
		expect(screen.getByTitle(/ 22: Click to mark$/)).toBeInTheDocument();
		expect(screen.queryByTitle(/ 22: Weekly Off$/)).not.toBeInTheDocument();
	});
});

describe('attendance page Sandwich save delegates classification (#234)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.setSystemTime(new Date('2026-08-15T12:00:00'));
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('posts the grid as authored and reflects the server-classified result', async () => {
		let savedBody = null;
		let serverDays = {
			'2026-08-08': { status: 'CL' },
			'2026-08-09': { status: 'WO' },
			'2026-08-10': { status: 'CL' },
		};
		fetchMock.mockImplementation((url, options) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						summary: [
							{
								employee_id: 1,
								days: serverDays,
							},
						],
						punchDays: {},
					}),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			if (url === '/api/attendance' && options?.method === 'POST') {
				savedBody = JSON.parse(options.body);
				serverDays = {
					...serverDays,
					'2026-08-09': { status: 'CL', leave_days: 1 },
				};
				return Promise.resolve({
					json: async () => ({
						success: true,
						successCount: savedBody.attendance_records.length,
						sandwichConverted: [
							{
								employee_id: 1,
								attendance_date: '2026-08-09',
								from: 'WO',
								to: 'CL',
							},
						],
						sandwichReversed: [],
					}),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		render(<AttendancePage />);
		// Sandwich pattern loads: Sat CL, Sun WO, Mon CL.
		expect(await screen.findByTitle(/ 9: Weekly Off$/)).toBeInTheDocument();
		// Touch the grid so the save bar appears (fill-empty never clobbers CL).
		fireEvent.click(screen.getByRole('button', { name: /2nd.*4th/i }));
		fireEvent.click(screen.getByRole('button', { name: /Save Attendance/i }));
		await waitFor(() => expect(savedBody).not.toBeNull());
		const saved = new Map(
			savedBody.attendance_records.map((r) => [r.attendance_date, r.status])
		);
		// The grid posts what the user authored; the server owns classification.
		expect(saved.get('2026-08-09')).toBe('WO');
		expect(saved.get('2026-08-08')).toBe('CL');
		expect(saved.get('2026-08-10')).toBe('CL');
		// After save the grid reloads the server-classified rows.
		expect(await screen.findByTitle(/ 9: Casual Leave$/)).toBeInTheDocument();
	});

	it('leaves an unsandwiched Weekly Off alone on save', async () => {
		let savedBody = null;
		fetchMock.mockImplementation((url, options) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						summary: [
							{
								employee_id: 1,
								days: {
									'2026-08-07': { status: 'CL' },
									'2026-08-08': { status: 'WO' },
								},
							},
						],
						punchDays: {},
					}),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			if (url === '/api/attendance' && options?.method === 'POST') {
				savedBody = JSON.parse(options.body);
				return Promise.resolve({
					json: async () => ({
						success: true,
						successCount: savedBody.attendance_records.length,
						sandwichConverted: [],
					}),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		render(<AttendancePage />);
		expect(await screen.findByTitle(/ 8: Weekly Off$/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /2nd.*4th/i }));
		fireEvent.click(screen.getByRole('button', { name: /Save Attendance/i }));
		await waitFor(() => expect(savedBody).not.toBeNull());
		const saved = new Map(
			savedBody.attendance_records.map((r) => [r.attendance_date, r.status])
		);
		expect(saved.get('2026-08-08')).toBe('WO');
		expect(screen.getByTitle(/ 8: Weekly Off$/)).toBeInTheDocument();
	});

	it('offers Casual Leave only on a day that already has it, and never Sick Leave', async () => {
		fetchMock.mockImplementation((url) => {
			const body = url.startsWith('/api/employees/list')
				? {
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}
				: url.startsWith('/api/attendance?month=')
					? {
							success: true,
							summary: [
								{ employee_id: 1, days: { '2026-08-07': { status: 'CL' } } },
							],
							punchDays: {},
						}
					: { success: true, holidays: [], data: {} };
			return Promise.resolve({ json: async () => body });
		});
		render(<AttendancePage />);

		fireEvent.click(await screen.findByTitle(/ 7: Casual Leave$/));
		expect(
			screen.getByRole('button', { name: 'CL — Casual Leave' })
		).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'SL — Sick Leave' })
		).not.toBeInTheDocument();

		fireEvent.click(screen.getByTitle(/ 6: Click to mark$/));
		expect(
			screen.queryByRole('button', { name: 'CL — Casual Leave' })
		).not.toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'EL — Earned Leave' })
		).toBeInTheDocument();
	});

	it('shows when leave days were saved as unpaid', async () => {
		fetchMock.mockImplementation((url, options) => {
			if (url.startsWith('/api/employees/list')) {
				return Promise.resolve({
					json: async () => ({
						success: true,
						employees: [
							{
								id: 1,
								employee_id: 'ATS001',
								first_name: 'Alice',
								last_name: 'Worker',
								department: 'Projects',
							},
						],
					}),
				});
			}
			if (url.startsWith('/api/attendance?month=2026-08')) {
				return Promise.resolve({
					json: async () => ({ success: true, summary: [], punchDays: {} }),
				});
			}
			if (url.startsWith('/api/masters/holidays')) {
				return Promise.resolve({ json: async () => ({ holidays: [] }) });
			}
			if (url.startsWith('/api/payroll/salary-profile/batch')) {
				return Promise.resolve({
					json: async () => ({ success: true, data: {} }),
				});
			}
			if (url === '/api/attendance' && options?.method === 'POST') {
				return Promise.resolve({
					json: async () => ({
						success: true,
						successCount: 1,
						sandwichConverted: [],
						sandwichReversed: [],
						leaveOverBalance: [
							{
								employee_id: 1,
								attendance_date: '2026-08-08',
								requested: 'PL',
								saved: 'UL',
							},
						],
					}),
				});
			}
			return Promise.reject(new Error(`Unexpected request: ${url}`));
		});
		render(<AttendancePage />);
		expect(await screen.findByTitle(/ 1: Click to mark$/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /2nd.*4th/i }));
		fireEvent.click(screen.getByRole('button', { name: /Save Attendance/i }));
		expect(
			await screen.findByText(
				/1 leave day\(s\) saved as unpaid because the balance is used up/
			)
		).toBeInTheDocument();
	});
});
