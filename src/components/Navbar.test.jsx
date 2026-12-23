// @vitest-environment jsdom
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
const rbacMock = vi.hoisted(() => ({
	superAdmin: true,
	grants: {},
	admin: { id: 1, is_super_admin: 1, email: 'admin@example.com' },
	member: { id: 42, is_super_admin: 0, email: 'member@example.com' },
}));

vi.mock('next/navigation', () => ({
	usePathname: () => '/admin',
	useRouter: () => ({ push: vi.fn(), prefetch: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/image', () => ({ default: () => <img alt="" /> }));
vi.mock('@/components/NotificationsBell', () => ({ default: () => null }));
vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: false,
		user: rbacMock.superAdmin ? rbacMock.admin : rbacMock.member,
		// Mirrors checkPermission: a super admin passes every check, and a
		// non-super session passes only the grants recorded in rbacMock.grants
		// under "resource:permission" keys.
		can: (resource, permission) =>
			rbacMock.superAdmin ||
			rbacMock.grants[`${resource}:${permission}`] === true,
		RESOURCES: {
			ADMIN: 'admin',
			PAYROLL: 'payroll',
			PROJECTS: 'projects',
			EMPLOYEES: 'employees',
			LEAVES: 'leaves',
			REPORTS: 'reports',
		},
		PERMISSIONS: { READ: 'read', UPDATE: 'update' },
	}),
}));

import Navbar from '@/components/Navbar';

vi.stubGlobal('matchMedia', () => ({
	matches: false,
	addEventListener() {},
	removeEventListener() {},
}));
vi.stubGlobal(
	'ResizeObserver',
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
);

function resetTheme() {
	document.documentElement.removeAttribute('data-theme');
	localStorage.removeItem('accent-theme');
}

beforeEach(resetTheme);
afterEach(resetTheme);

function renderNavbar() {
	return render(<Navbar />, {
		wrapper: ({ children }) => (
			<TooltipProvider>
				<SidebarProvider>{children}</SidebarProvider>
			</TooltipProvider>
		),
	});
}

function grant(resource, permission = 'read') {
	rbacMock.grants[`${resource}:${permission}`] = true;
}

function resetRbac() {
	rbacMock.superAdmin = true;
	rbacMock.grants = {};
	rbacMock.member = { id: 42, is_super_admin: 0, email: 'member@example.com' };
}

// Clicks a desktop flyout trigger in the current render and returns its
// popup, following the trigger's aria-controls relationship (the popup
// renders outside the primary navigation, so document-wide link queries
// would also match the closed mobile sheet).
async function clickDesktopMenu(name, expectedLink) {
	const trigger = screen.getByRole('button', { name, exact: true });
	fireEvent.click(trigger);
	await screen.findByRole('link', { name: expectedLink, exact: true });
	const popupId = trigger.getAttribute('aria-controls');
	return popupId ? document.getElementById(popupId) : document.body;
}

async function openDesktopMenu(name, expectedLink) {
	renderNavbar();
	return clickDesktopMenu(name, expectedLink);
}

function openHrMenu() {
	return openDesktopMenu('HR', 'Payroll Run');
}

function openAdminMenu() {
	return openDesktopMenu('Admin', 'Cash Voucher');
}

function openReportsMenu() {
	return openDesktopMenu('Reports', 'Manhours Billing');
}

async function openMobileSheet() {
	fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
	return screen.findByRole('dialog', { name: 'Primary navigation' });
}

async function expandMobileHr(sheet, expectedLink) {
	fireEvent.click(
		within(sheet).getByRole('button', { name: 'HR', exact: true })
	);
	return within(sheet).findByRole('link', {
		name: expectedLink,
		exact: true,
	});
}

function expectSingleLink(scope, name, href) {
	const links = within(scope).getAllByRole('link', { name, exact: true });
	expect(links).toHaveLength(1);
	expect(links[0]).toHaveAttribute('href', href);
}

describe('Navbar HR menu', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetRbac();
		rbacMock.superAdmin = false;
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({ success: false, data: {} }),
		});
	});

	it('opens Salary Profiles and Contract Pay in the shared salary workspace', async () => {
		rbacMock.superAdmin = true;
		const popup = await openHrMenu();

		expect(
			within(popup).getByRole('link', { name: 'Salary Profiles' })
		).toHaveAttribute('href', '/admin/payroll/salary-profiles?stream=payroll');
		expect(
			within(popup).getByRole('link', { name: 'Contract Pay' })
		).toHaveAttribute('href', '/admin/payroll/salary-profiles?stream=contract');
	});

	it('keeps the payroll run entries beside the workspace links', async () => {
		rbacMock.superAdmin = true;
		const popup = await openHrMenu();

		expect(
			within(popup).getByRole('link', { name: 'Payroll Run' })
		).toHaveAttribute('href', '/admin/payroll');
		expect(
			within(popup).getByRole('link', { name: 'Component Rates' })
		).toHaveAttribute('href', '/admin/payroll/rates');
		expect(
			within(popup).getByRole('link', { name: 'DA Rates' })
		).toHaveAttribute('href', '/admin/payroll/rates/da');
	});

	it('hides the salary workspace entries from an admin holder without payroll:read', async () => {
		grant('admin');
		const popup = await openHrMenu();

		// The resource-free payroll entries keep their visibility for a broad
		// Admin holder; only the payroll-gated workspace entries are hidden.
		expect(
			within(popup).getByRole('link', { name: 'Payroll Run' })
		).toBeVisible();
		expect(
			within(popup).getByRole('link', { name: 'Component Rates' })
		).toBeVisible();
		expect(within(popup).getByRole('link', { name: 'DA Rates' })).toBeVisible();
		expect(
			within(popup).queryByRole('link', { name: 'Payroll Slips' })
		).not.toBeInTheDocument();
		expect(
			within(popup).queryByRole('link', { name: 'Salary Profiles' })
		).not.toBeInTheDocument();
		expect(
			within(popup).queryByRole('link', { name: 'Contract Pay' })
		).not.toBeInTheDocument();
	});

	it('shows the salary workspace entries to a payroll:read holder who is not a super admin', async () => {
		grant('payroll');
		const popup = await openHrMenu();

		expect(
			within(popup).getByRole('link', { name: 'Salary Profiles' })
		).toBeVisible();
		expect(
			within(popup).getByRole('link', { name: 'Contract Pay' })
		).toBeVisible();
	});

	it('admits a payroll-only session to HR Payroll without unrelated Admin groups', async () => {
		grant('payroll');
		renderNavbar();

		expect(
			screen.queryByRole('button', { name: 'Admin', exact: true })
		).not.toBeInTheDocument();

		const popup = await clickDesktopMenu('HR', 'Payroll Run');
		expectSingleLink(popup, 'Payroll Slips', '/admin/payroll/slips');

		expect(within(popup).getByText('Payroll', { exact: true })).toBeVisible();
		expect(
			within(popup).getByRole('link', { name: 'Salary Profiles' })
		).toHaveAttribute('href', '/admin/payroll/salary-profiles?stream=payroll');
		expect(
			within(popup).queryByText('Cash & Expenses')
		).not.toBeInTheDocument();
		expect(within(popup).queryByText('Monitoring')).not.toBeInTheDocument();
		expect(
			within(popup).queryByRole('link', { name: 'Employees' })
		).not.toBeInTheDocument();
		expect(
			within(popup).queryByRole('link', { name: 'Leave Requests' })
		).not.toBeInTheDocument();
		expect(
			within(popup).queryByRole('link', { name: 'Employee Report' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Admin', exact: true })
		).not.toBeInTheDocument();
	});

	it('keeps the other Admin groups for an admin:read holder', async () => {
		grant('admin');
		const popup = await openAdminMenu();

		expect(within(popup).getByText('Cash & Expenses')).toBeVisible();
		expect(within(popup).getByText('Monitoring')).toBeVisible();
		// Payroll moved to HR, so it no longer appears under Admin.
		expect(
			within(popup).queryByRole('link', { name: 'Payroll Run' })
		).not.toBeInTheDocument();
		expect(
			within(popup).queryByRole('link', { name: 'Salary Profiles' })
		).not.toBeInTheDocument();
	});

	it('groups People, the HR reports and Payroll under HR for a super admin', async () => {
		rbacMock.superAdmin = true;
		const popup = await openHrMenu();

		expect(within(popup).getByText('People', { exact: true })).toBeVisible();
		expect(within(popup).getByText('Reports', { exact: true })).toBeVisible();
		expect(within(popup).getByText('Payroll', { exact: true })).toBeVisible();
		expectSingleLink(popup, 'Employees', '/employees');
		expectSingleLink(popup, 'Leave Requests', '/employees/leaves');
		expectSingleLink(popup, 'Leave Allowances', '/employees/leaves/allowances');
		expectSingleLink(popup, 'Employee Report', '/reports/employee-report');
		expectSingleLink(popup, 'Timesheet Report', '/reports/timesheet-report');
		expectSingleLink(popup, 'Employee Leave Report', '/reports/leave-overlaps');
		expectSingleLink(
			popup,
			'Biometric Attendance Report',
			'/reports/attendance-report'
		);
		expectSingleLink(popup, 'Payroll Run', '/admin/payroll');
	});

	it('leaves the moved reports out of the Reports menu', async () => {
		rbacMock.superAdmin = true;
		const popup = await openReportsMenu();

		expect(
			within(popup).getByRole('link', { name: 'Manhours Billing' })
		).toHaveAttribute('href', '/reports/manhours-billing');
		for (const moved of [
			'Employee Report',
			'Timesheet Report',
			'Employee Leave Report',
			'Biometric Attendance Report',
		]) {
			expect(
				within(popup).queryByRole('link', { name: moved })
			).not.toBeInTheDocument();
		}
	});

	it('shows Employees without Leave Requests when leaves:approve is missing', async () => {
		grant('employees');
		grant('leaves', 'read');
		const popup = await openDesktopMenu('HR', 'Employees');

		expectSingleLink(popup, 'Employees', '/employees');
		expect(
			within(popup).queryByRole('link', { name: 'Leave Requests' })
		).not.toBeInTheDocument();
	});

	it('hides Leave Requests from a leaves:approve-only holder', async () => {
		grant('employees');
		grant('leaves', 'approve');
		const popup = await openDesktopMenu('HR', 'Employees');

		expectSingleLink(popup, 'Employees', '/employees');
		expect(
			within(popup).queryByRole('link', { name: 'Leave Requests' })
		).not.toBeInTheDocument();
	});

	it('shows the HR reports to a reports:read holder without the leave report', async () => {
		grant('reports');
		const popup = await openDesktopMenu('HR', 'Employee Report');

		expectSingleLink(popup, 'Employee Report', '/reports/employee-report');
		expectSingleLink(popup, 'Timesheet Report', '/reports/timesheet-report');
		expectSingleLink(
			popup,
			'Biometric Attendance Report',
			'/reports/attendance-report'
		);
		expect(
			within(popup).queryByRole('link', { name: 'Employee Leave Report' })
		).not.toBeInTheDocument();
		// No People grant survives, so the People group is dropped entirely.
		expect(
			within(popup).queryByText('People', { exact: true })
		).not.toBeInTheDocument();
	});

	it('shows the HR reports on the project_activities field grant alone', async () => {
		rbacMock.member = {
			...rbacMock.member,
			field_permissions: {
				modules: {
					reports: {
						sections: {
							report_access: {
								enabled: true,
								fields: { project_activities: { permission: 'view' } },
							},
						},
					},
				},
			},
		};
		const popup = await openDesktopMenu('HR', 'Employee Report');

		expectSingleLink(popup, 'Employee Report', '/reports/employee-report');
		expectSingleLink(popup, 'Timesheet Report', '/reports/timesheet-report');
		expectSingleLink(
			popup,
			'Biometric Attendance Report',
			'/reports/attendance-report'
		);
		expect(
			within(popup).queryByRole('link', { name: 'Employee Leave Report' })
		).not.toBeInTheDocument();
	});

	it('shows Employee Leave Report and Leave Requests to a leaves approver', async () => {
		grant('reports');
		grant('leaves', 'read');
		grant('leaves', 'approve');
		const popup = await openDesktopMenu('HR', 'Employee Leave Report');

		expectSingleLink(popup, 'Employee Leave Report', '/reports/leave-overlaps');
		expectSingleLink(popup, 'Leave Requests', '/employees/leaves');
		expect(
			within(popup).queryByRole('link', { name: 'Leave Allowances' })
		).not.toBeInTheDocument();
	});

	it('hides HR entirely when no group grant survives', async () => {
		renderNavbar();

		expect(
			screen.queryByRole('button', { name: 'HR', exact: true })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Admin', exact: true })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Reports', exact: true })
		).not.toBeInTheDocument();
	});
});

describe('Navbar Project-wise Manhours entry', () => {
	function setReportFields(fields) {
		rbacMock.member = {
			...rbacMock.member,
			field_permissions: {
				modules: {
					reports: {
						sections: { report_access: { enabled: true, fields } },
					},
				},
			},
		};
	}

	beforeEach(() => {
		vi.clearAllMocks();
		resetRbac();
		rbacMock.superAdmin = false;
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({ success: false, data: {} }),
		});
	});

	it.each([
		['reports:read', () => grant('reports')],
		[
			'project_activities view',
			() => setReportFields({ project_activities: { permission: 'view' } }),
		],
		[
			'legacy project_reports view',
			() => setReportFields({ project_reports: { permission: 'view' } }),
		],
	])(
		'shows Project-wise Manhours beside Project Status with %s',
		async (_label, arrange) => {
			arrange();
			const popup = await openReportsMenu();

			expectSingleLink(popup, 'Project Status', '/reports/project-status');
			expectSingleLink(
				popup,
				'Project-wise Manhours',
				'/reports/project-manhours'
			);
		}
	);

	it('hides both entries without a report grant', () => {
		renderNavbar();

		expect(
			screen.queryByRole('button', { name: 'Reports', exact: true })
		).not.toBeInTheDocument();
	});
});

describe('Navbar HR menu on mobile', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetRbac();
		rbacMock.superAdmin = false;
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({ success: false, data: {} }),
		});
	});

	it('admits a payroll-only session to the HR Payroll group without Admin', async () => {
		grant('payroll');
		renderNavbar();
		const sheet = await openMobileSheet();

		await expandMobileHr(sheet, 'Payroll Run');
		expectSingleLink(sheet, 'Payroll Slips', '/admin/payroll/slips');

		expect(
			within(sheet).getByRole('link', { name: 'Salary Profiles' })
		).toHaveAttribute('href', '/admin/payroll/salary-profiles?stream=payroll');
		expect(
			within(sheet).queryByRole('button', { name: 'Admin', exact: true })
		).not.toBeInTheDocument();
		expect(
			within(sheet).queryByText('Cash & Expenses')
		).not.toBeInTheDocument();
		expect(within(sheet).queryByText('Monitoring')).not.toBeInTheDocument();
		expect(
			within(sheet).queryByRole('link', { name: 'Employees' })
		).not.toBeInTheDocument();
		expect(
			within(sheet).queryByRole('link', { name: 'Employee Report' })
		).not.toBeInTheDocument();
	});

	it('shows each HR entry once on mobile without Pages duplicates', async () => {
		rbacMock.superAdmin = true;
		renderNavbar();
		const sheet = await openMobileSheet();

		await expandMobileHr(sheet, 'Employees');

		// Counts cover the whole sheet, including the Pages section the HR
		// entries moved out of, so a duplicate anywhere fails here.
		expectSingleLink(sheet, 'Employees', '/employees');
		expectSingleLink(sheet, 'Leave Requests', '/employees/leaves');
		expectSingleLink(sheet, 'Employee Report', '/reports/employee-report');
		expectSingleLink(sheet, 'Timesheet Report', '/reports/timesheet-report');
		expectSingleLink(sheet, 'Employee Leave Report', '/reports/leave-overlaps');
		expectSingleLink(
			sheet,
			'Biometric Attendance Report',
			'/reports/attendance-report'
		);
		expectSingleLink(sheet, 'Payroll Run', '/admin/payroll');
		expectSingleLink(
			sheet,
			'Salary Profiles',
			'/admin/payroll/salary-profiles?stream=payroll'
		);
		expect(
			within(sheet).getByRole('button', { name: 'Admin', exact: true })
		).toBeVisible();
	});

	it('filters the HR reports on mobile by the same grants', async () => {
		grant('reports');
		renderNavbar();
		const sheet = await openMobileSheet();

		await expandMobileHr(sheet, 'Employee Report');

		expect(
			within(sheet).getByRole('link', { name: 'Timesheet Report' })
		).toBeVisible();
		expect(
			within(sheet).queryByRole('link', { name: 'Employee Leave Report' })
		).not.toBeInTheDocument();
	});
});

describe('Navbar Projects entry', () => {
	const setProjectAccess = (hasProjectAccess) => {
		rbacMock.member = { ...rbacMock.member, hasProjectAccess };
	};

	beforeEach(() => {
		vi.clearAllMocks();
		resetRbac();
		rbacMock.superAdmin = false;
		setProjectAccess(false);
		vi.stubGlobal('fetch', fetchMock);
	});

	it('shows Projects from the session snapshot without a second request', () => {
		setProjectAccess(true);

		renderNavbar();

		expect(screen.getByRole('link', { name: 'Projects' })).toBeVisible();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('hides Projects from a user with no relationship and no project permission', () => {
		renderNavbar();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(
			screen.queryByRole('link', { name: 'Projects' })
		).not.toBeInTheDocument();
	});

	it('hides Projects when a refreshed session no longer has project access', () => {
		setProjectAccess(true);
		const view = renderNavbar();
		expect(screen.getByRole('link', { name: 'Projects' })).toBeVisible();

		setProjectAccess(false);
		view.rerender(<Navbar />);

		expect(
			screen.queryByRole('link', { name: 'Projects' })
		).not.toBeInTheDocument();
	});

	it('hides Projects when a global read grant covers no accessible Project', () => {
		grant('projects');

		renderNavbar();

		expect(
			screen.queryByRole('link', { name: 'Projects' })
		).not.toBeInTheDocument();
	});
});

describe('Navbar actions', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetRbac();
		rbacMock.superAdmin = true;
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({ success: false, data: {} }),
		});
	});

	it('removes the Get started call to action', () => {
		renderNavbar();

		expect(
			screen.queryByRole('button', { name: /get started/i })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('link', { name: /get started/i })
		).not.toBeInTheDocument();
	});

	it('switches the app to dark and back from the header control', async () => {
		renderNavbar();

		const toDark = screen.getByRole('button', { name: 'Switch to dark mode' });
		expect(toDark).toBeEnabled();

		fireEvent.click(toDark);

		await waitFor(() => {
			expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
		});
		expect(
			screen.getByRole('button', { name: 'Switch to light mode' })
		).toBeVisible();
		expect(localStorage.getItem('accent-theme')).toBe('dark');

		fireEvent.click(
			screen.getByRole('button', { name: 'Switch to light mode' })
		);

		await waitFor(() => {
			expect(document.documentElement).not.toHaveAttribute('data-theme');
		});
		expect(
			screen.getByRole('button', { name: 'Switch to dark mode' })
		).toBeVisible();
		expect(localStorage.getItem('accent-theme')).toBeNull();
	});

	it('lists the remaining report sub-items under Reports', async () => {
		renderNavbar();
		fireEvent.click(
			screen.getByRole('button', { name: 'Reports', exact: true })
		);

		expect(
			await screen.findByRole('link', { name: 'Manhours Billing' })
		).toHaveAttribute('href', '/reports/manhours-billing');
		expect(
			screen.getByRole('link', { name: 'Project-wise Manhours' })
		).toHaveAttribute('href', '/reports/project-manhours');
		// The HR reports moved under HR and are no longer listed here.
		expect(
			screen.queryByRole('link', { name: 'Employee Report' })
		).not.toBeInTheDocument();
	});

	it('opens the mobile navigation sheet with the primary links', async () => {
		renderNavbar();
		fireEvent.click(
			screen.getByRole('button', { name: 'Open navigation menu' })
		);

		const sheet = await screen.findByRole('dialog', {
			name: 'Primary navigation',
		});
		expect(sheet).toBeVisible();
		expect(
			within(sheet).getByRole('link', { name: 'Dashboard' })
		).toBeVisible();
		expect(screen.queryByText(/get started/i)).not.toBeInTheDocument();
		expect(
			within(sheet).getByRole('button', { name: 'Sign Out' })
		).toBeVisible();
	});
});
