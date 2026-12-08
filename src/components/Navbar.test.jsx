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
	member: {
		id: 42,
		is_super_admin: 0,
		email: 'member@example.com',
		field_permissions: null,
		hasProjectAccess: false,
	},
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
		can: (resource, permission) =>
			Boolean(rbacMock.grants[`${resource}:${permission}`]),
		RESOURCES: {
			ADMIN: 'admin',
			PAYROLL: 'payroll',
			PROJECTS: 'projects',
			EMPLOYEES: 'employees',
			LEAVES: 'leaves',
			REPORTS: 'reports',
		},
		PERMISSIONS: { READ: 'read', UPDATE: 'update', APPROVE: 'approve' },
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

function resetMember() {
	rbacMock.member = {
		id: 42,
		is_super_admin: 0,
		email: 'member@example.com',
		field_permissions: null,
		hasProjectAccess: false,
	};
}

beforeEach(() => {
	resetTheme();
	vi.clearAllMocks();
	rbacMock.superAdmin = true;
	rbacMock.grants = {};
	resetMember();
	vi.stubGlobal('fetch', fetchMock);
	fetchMock.mockResolvedValue({
		ok: true,
		json: async () => ({ success: false, data: {} }),
	});
});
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

async function openHrMenu() {
	renderNavbar();
	fireEvent.click(screen.getByRole('button', { name: 'HR' }));
	return screen.findByRole('link', { name: 'My Timesheet' });
}

async function openAdminMenu() {
	renderNavbar();
	fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
	return screen.findByText('Monitoring');
}

async function openReportsMenu() {
	renderNavbar();
	fireEvent.click(screen.getByRole('button', { name: 'Reports' }));
	return screen.findByRole('link', { name: 'Manhours Billing' });
}

const HR_LINKS = [
	['Employees', '/employees'],
	['Employee Report', '/reports/employee-report'],
	['Employee Utilization', '/reports/employee-utilization'],
	['Attendance', '/employees/attendance'],
	['Holiday Master', '/masters/holidays'],
	['Leave Requests', '/employees/leaves'],
	['Employee Leave Report', '/reports/leave-overlaps'],
	['Biometric Attendance Report', '/reports/attendance-report'],
	['My Timesheet', '/user/timesheet'],
	['Timesheet Report', '/reports/timesheet-report'],
	['Payroll Run', '/admin/payroll'],
	['Salary Profiles', '/admin/payroll/salary-profiles?stream=payroll'],
	['Contract Pay', '/admin/payroll/salary-profiles?stream=contract'],
	['Component Rates', '/admin/payroll/rates'],
	['DA Rates', '/admin/payroll/rates/da'],
	['My Payroll Slips', '/user/payslips'],
];

const PAYROLL_ADMIN_LINKS = [
	'Payroll Run',
	'Salary Profiles',
	'Contract Pay',
	'Component Rates',
	'DA Rates',
];

describe('Navbar HR menu', () => {
	it('groups the people, time, leave, timesheet, and payroll destinations under HR', async () => {
		await openHrMenu();

		for (const [name, href] of HR_LINKS) {
			expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
		}
	});

	it('gives a signed-in user with no administration grants the self-service destinations', async () => {
		rbacMock.superAdmin = false;

		await openHrMenu();

		expect(screen.getByRole('link', { name: 'My Timesheet' })).toHaveAttribute(
			'href',
			'/user/timesheet'
		);
		expect(
			screen.getByRole('link', { name: 'My Payroll Slips' })
		).toHaveAttribute('href', '/user/payslips');
		expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Payroll Run' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
	});

	it('hides payroll administration from an employee-only reader', async () => {
		rbacMock.superAdmin = false;
		rbacMock.grants = {
			'employees:read': true,
			'leaves:read': true,
			'leaves:approve': true,
		};

		await openHrMenu();

		expect(screen.getByRole('link', { name: 'Employees' })).toBeVisible();
		expect(screen.getByRole('link', { name: 'Attendance' })).toBeVisible();
		expect(screen.getByRole('link', { name: 'Leave Requests' })).toBeVisible();
		expect(
			screen.getByRole('link', { name: 'My Payroll Slips' })
		).toBeVisible();
		for (const name of PAYROLL_ADMIN_LINKS) {
			expect(screen.queryByRole('link', { name })).toBeNull();
		}
		expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
	});

	it('shows a payroll-only reader the payroll destinations without unrelated Admin groups', async () => {
		rbacMock.superAdmin = false;
		rbacMock.grants = { 'payroll:read': true };

		await openHrMenu();

		for (const name of PAYROLL_ADMIN_LINKS) {
			expect(screen.getByRole('link', { name })).toBeVisible();
		}
		expect(
			screen.getByRole('link', { name: 'My Payroll Slips' })
		).toBeVisible();
		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Leave Requests' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Reports' })).toBeNull();
	});

	it('keeps the other Admin groups for an admin reader and no Payroll group inside Admin', async () => {
		rbacMock.superAdmin = false;
		rbacMock.grants = {
			'admin:read': true,
			'payroll:read': true,
			'projects:read': true,
		};

		await openAdminMenu();

		expect(screen.getByText('Cash & Expenses')).toBeVisible();
		expect(screen.getByText('Procurement')).toBeVisible();
		expect(screen.getByText('Project Access')).toBeVisible();
		expect(screen.getByText('Monitoring')).toBeVisible();
		for (const name of PAYROLL_ADMIN_LINKS) {
			expect(screen.queryByRole('link', { name })).toBeNull();
		}
	});

	it('keeps the moved workforce reports out of the Reports menu', async () => {
		await openReportsMenu();

		expect(
			screen.getByRole('link', { name: 'Company Monthly Cost' })
		).toBeVisible();
		expect(screen.getByRole('link', { name: 'Project Status' })).toBeVisible();
		for (const name of [
			'Employee Report',
			'Employee Utilization',
			'Timesheet Report',
			'Employee Leave Report',
			'Biometric Attendance Report',
		]) {
			expect(screen.queryByRole('link', { name })).toBeNull();
		}
	});

	it('shows the same HR destinations in the mobile sheet', async () => {
		renderNavbar();
		fireEvent.click(
			screen.getByRole('button', { name: 'Open navigation menu' })
		);
		const sheet = await screen.findByRole('dialog', {
			name: 'Primary navigation',
		});
		expect(within(sheet).queryByRole('link', { name: 'Employees' })).toBeNull();
		expect(
			within(sheet).queryByRole('link', { name: 'Leave Requests' })
		).toBeNull();
		expect(
			within(sheet).queryByRole('link', { name: 'Holiday Master' })
		).toBeNull();
		fireEvent.click(within(sheet).getByRole('button', { name: 'HR' }));
		await within(sheet).findByRole('link', { name: 'My Timesheet' });

		for (const [name, href] of HR_LINKS) {
			expect(
				within(sheet)
					.getAllByRole('link', { name })
					.find((link) => link.getAttribute('href') === href)
			).toBeTruthy();
		}
		expect(
			within(sheet).getAllByRole('link', { name: 'Employees' })
		).toHaveLength(1);
		expect(
			within(sheet).queryByRole('link', { name: 'Holiday Master' })
		).toBeTruthy();
	});

	it('filters payroll administration out of the mobile HR group for an employee reader', async () => {
		rbacMock.superAdmin = false;
		rbacMock.grants = { 'employees:read': true };

		renderNavbar();
		fireEvent.click(
			screen.getByRole('button', { name: 'Open navigation menu' })
		);
		const sheet = await screen.findByRole('dialog', {
			name: 'Primary navigation',
		});
		fireEvent.click(within(sheet).getByRole('button', { name: 'HR' }));
		await within(sheet).findByRole('link', { name: 'Employees' });

		expect(
			within(sheet).getByRole('link', { name: 'My Payroll Slips' })
		).toBeVisible();
		expect(
			within(sheet).queryByRole('link', { name: 'Payroll Run' })
		).toBeNull();
	});
});

describe('Navbar Projects entry', () => {
	const setProjectAccess = (hasProjectAccess) => {
		rbacMock.member = { ...rbacMock.member, hasProjectAccess };
	};

	beforeEach(() => {
		rbacMock.superAdmin = false;
		rbacMock.grants = {};
		setProjectAccess(false);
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
		rbacMock.grants = { 'projects:read': true };

		renderNavbar();

		expect(
			screen.queryByRole('link', { name: 'Projects' })
		).not.toBeInTheDocument();
	});
});

describe('Navbar actions', () => {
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
		await openReportsMenu();

		expect(
			screen.getByRole('link', { name: 'Manhours Billing' })
		).toHaveAttribute('href', '/reports/manhours-billing');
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
		expect(within(sheet).getByRole('button', { name: 'HR' })).toBeVisible();
		expect(screen.queryByText(/get started/i)).not.toBeInTheDocument();
		expect(
			within(sheet).getByRole('button', { name: 'Sign Out' })
		).toBeVisible();
	});
});
