// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
const route = vi.hoisted(() => ({ pathname: '/employees' }));
const session = vi.hoisted(() => ({ is_super_admin: 0 }));
const rbac = vi.hoisted(() => ({
	grants: {},
	loading: false,
	roleCode: undefined,
}));

vi.mock('next/navigation', () => ({
	usePathname: () => route.pathname,
	useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: rbac.loading,
		user: {
			is_super_admin: session.is_super_admin,
			role: rbac.roleCode ? { code: rbac.roleCode } : undefined,
			email: 'reader@example.com',
		},
		can: (resource, permission) =>
			Boolean(rbac.grants[`${resource}:${permission}`]),
		RESOURCES: {
			DASHBOARD: 'dashboard',
			EMPLOYEES: 'employees',
			SETTINGS: 'settings',
			USERS: 'users',
			ACTIVITIES: 'activities',
			DELIVERABLES: 'deliverables',
			COMPANIES: 'companies',
			VENDORS: 'vendors',
			LEAVES: 'leaves',
		},
		PERMISSIONS: { READ: 'read', APPROVE: 'approve' },
	}),
}));
vi.mock('@/context/SessionContext', () => ({ clearSessionCache: vi.fn() }));

import Sidebar from '@/components/Sidebar';

function renderSidebar(providerProps) {
	return render(
		<TooltipProvider>
			<SidebarProvider {...providerProps}>
				<Sidebar />
			</SidebarProvider>
		</TooltipProvider>
	);
}

function openMasters() {
	const toggle = screen.queryByRole('button', { name: 'Masters' });
	if (toggle) fireEvent.click(toggle);
}

describe('Sidebar navigation groups', () => {
	beforeEach(() => {
		route.pathname = '/employees';
		vi.stubGlobal('matchMedia', () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
		}));
		session.is_super_admin = 0;
		rbac.grants = {
			'employees:read': true,
			'settings:read': true,
			'users:read': true,
			'activities:read': true,
			'deliverables:read': true,
			'companies:read': true,
			'vendors:read': true,
			'leaves:read': true,
			'leaves:approve': true,
		};
		rbac.loading = false;
		rbac.roleCode = undefined;
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({ success: false, data: { unread_count: 0 } }),
		});
	});

	it('expands on mouse entry and collapses on mouse exit', () => {
		renderSidebar({ defaultOpen: false, expandOnHover: true });
		const panel = screen
			.getByRole('button', { name: 'Keep sidebar open' })
			.closest('[data-slot="sidebar-container"]');
		const sidebar = panel.closest('[data-slot="sidebar"]');

		expect(sidebar).toHaveAttribute('data-state', 'collapsed');
		fireEvent.pointerEnter(panel, { pointerType: 'touch' });
		expect(sidebar).toHaveAttribute('data-state', 'collapsed');
		fireEvent.pointerEnter(panel, { pointerType: 'mouse' });
		expect(sidebar).toHaveAttribute('data-state', 'expanded');
		fireEvent.pointerLeave(panel, { pointerType: 'mouse' });
		expect(sidebar).toHaveAttribute('data-state', 'collapsed');
	});

	it('keeps the sidebar expanded after mouse exit when pinned', () => {
		renderSidebar({ defaultOpen: false, expandOnHover: true });
		const pin = screen.getByRole('button', {
			name: 'Keep sidebar open',
			pressed: false,
		});
		const panel = pin.closest('[data-slot="sidebar-container"]');
		const sidebar = panel.closest('[data-slot="sidebar"]');

		fireEvent.pointerEnter(panel, { pointerType: 'mouse' });
		fireEvent.click(pin);
		fireEvent.pointerLeave(panel, { pointerType: 'mouse' });
		expect(sidebar).toHaveAttribute('data-state', 'expanded');
		expect(pin).toHaveAttribute('aria-pressed', 'true');

		fireEvent.click(pin);
		expect(sidebar).toHaveAttribute('data-state', 'collapsed');
	});

	it('keeps the HR destinations out of the Masters list', () => {
		renderSidebar();

		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Attendance' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Leave Requests' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Holiday Master' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'My Timesheet' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'My Payroll Slips' })).toBeNull();
		expect(
			screen.getByRole('link', { name: 'Edit Role Permissions' })
		).toHaveAttribute('href', '/employees/role-permissions');
	});

	it('does not repeat the Timesheet link outside the header HR group', () => {
		renderSidebar();

		expect(screen.queryByRole('link', { name: 'Timesheet' })).toBeNull();
	});

	it('keeps the non-HR masters beside the retained navigation links', () => {
		renderSidebar();

		expect(screen.getByRole('link', { name: 'User Master' })).toHaveAttribute(
			'href',
			'/masters/users'
		);
		expect(screen.getByRole('link', { name: 'Vendor Master' })).toHaveAttribute(
			'href',
			'/vendors'
		);
	});

	it('offers role permission management under the employee master', () => {
		renderSidebar();

		expect(
			screen.getByRole('link', { name: 'Edit Role Permissions' })
		).toHaveAttribute('href', '/employees/role-permissions');
	});

	it('drops the children that pointed at the merged pay routes', () => {
		renderSidebar();

		expect(screen.queryByRole('link', { name: 'Salary Profiles' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Contract' })).toBeNull();
	});

	it('keeps masters behind one dropdown outside master routes', () => {
		route.pathname = '/user/dashboard';
		renderSidebar();

		expect(screen.queryByRole('link', { name: 'User Master' })).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Masters' }));
		expect(screen.getByRole('link', { name: 'User Master' })).toHaveAttribute(
			'href',
			'/masters/users'
		);
	});

	it('does not render report navigation links', () => {
		session.is_super_admin = 1;
		route.pathname = '/admin/dashboard';
		renderSidebar();

		expect(screen.queryByRole('link', { name: 'Timesheet Report' })).toBeNull();
		expect(
			screen.queryByRole('link', { name: 'Outstanding Balances' })
		).toBeNull();
	});

	it('opens the account menu with a log out action', () => {
		renderSidebar();

		fireEvent.click(
			screen.getByRole('button', { name: /reader@example\.com/i })
		);
		expect(screen.getByRole('menuitem', { name: /log out/i })).toBeTruthy();
	});

	it('hides the Masters group when no read grants exist', () => {
		route.pathname = '/user/dashboard';
		rbac.grants = {};
		renderSidebar();

		expect(screen.queryByRole('button', { name: 'Masters' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
	});

	it('shows only the granted master sections', () => {
		route.pathname = '/user/dashboard';
		rbac.grants = { 'companies:read': true };
		renderSidebar();
		openMasters();

		expect(screen.getByRole('link', { name: 'Company Master' })).toBeTruthy();
		expect(screen.getByRole('link', { name: 'Bank Master' })).toBeTruthy();
		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Vendor Master' })).toBeNull();
	});

	it('lets a super admin see every non-HR master link without grants', () => {
		route.pathname = '/user/dashboard';
		session.is_super_admin = 1;
		rbac.grants = {};
		renderSidebar();
		openMasters();

		expect(
			screen.getByRole('link', { name: 'Edit Role Permissions' })
		).toBeTruthy();
		expect(screen.getByRole('link', { name: 'User Master' })).toBeTruthy();
		expect(screen.getByRole('link', { name: 'Vendor Master' })).toBeTruthy();
		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Attendance' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Leave Requests' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Holiday Master' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Timesheet' })).toBeNull();
	});

	it('hides master links while RBAC is loading outside admin routes', () => {
		route.pathname = '/user/dashboard';
		rbac.loading = true;
		renderSidebar();

		expect(screen.queryByRole('button', { name: 'Masters' })).toBeNull();
	});

	it('keeps master links on admin routes while RBAC loads', () => {
		route.pathname = '/admin/dashboard';
		rbac.loading = true;
		rbac.grants = {};
		renderSidebar();
		openMasters();

		expect(screen.getByRole('link', { name: 'User Master' })).toBeTruthy();
		expect(screen.queryByRole('link', { name: 'Employees' })).toBeNull();
	});

	it('keeps admin-only rows off the user dashboard', () => {
		route.pathname = '/user/dashboard';
		session.is_super_admin = 1;
		renderSidebar();

		expect(screen.queryByRole('link', { name: 'Manage Tickets' })).toBeNull();
	});
});
