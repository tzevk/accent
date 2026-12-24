// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import type {
	AuditLogEntry,
	AuditLogResponse,
	AuditSource,
} from '@/lib/audit-log';
import AuditLogsPage from './page';

const nav = vi.hoisted(() => ({
	search: '',
	replace: vi.fn(),
}));

vi.mock('next/navigation', () => {
	const router = {
		replace: (href: string, options?: { scroll?: boolean }) => {
			nav.replace(href, options);
			const queryIndex = href.indexOf('?');
			nav.search = queryIndex >= 0 ? href.slice(queryIndex) : '';
		},
		push: vi.fn(),
		prefetch: vi.fn(async () => {}),
		back: vi.fn(),
		forward: vi.fn(),
		refresh: vi.fn(),
	};
	return {
		useRouter: () => router,
		useSearchParams: () => new URLSearchParams(nav.search),
		usePathname: () => '/admin/audit-logs',
	};
});

const session = vi.hoisted(() => ({
	loading: false,
	user: { id: 7, is_super_admin: 0, username: 'priya.audit' },
	can: (resource: string, permission: string) =>
		(resource === 'users' || resource === 'admin_audit_logs') &&
		permission === 'read',
}));

vi.mock('@/utils/client-rbac', () => ({
	useSessionRBAC: () => ({
		loading: session.loading,
		user: session.user,
		can: session.can,
		RESOURCES: {
			USERS: 'users',
			ADMIN_AUDIT_LOGS: 'admin_audit_logs',
			LEAVES: 'leaves',
			ADMIN: 'admin',
			PROJECTS: 'projects',
			PAYROLL: 'payroll',
			REPORTS: 'reports',
			DASHBOARD: 'dashboard',
			EMPLOYEES: 'employees',
		},
		PERMISSIONS: {
			READ: 'read',
			UPDATE: 'update',
			APPROVE: 'approve',
			CREATE: 'create',
		},
	}),
}));

const fetchMock = vi.fn();

interface ResponseOverrides {
	page?: number;
	limit?: number;
	total?: number;
	totalPages?: number;
	sources?: AuditSource[];
	resources?: string[];
}

function auditResponse(
	entries: AuditLogEntry[],
	overrides: ResponseOverrides = {}
): AuditLogResponse {
	const {
		page = 1,
		limit = 20,
		total = entries.length,
		totalPages = Math.max(1, Math.ceil(total / limit)),
		sources = ['access', 'payroll', 'activity'],
		resources = ['employees', 'user_permissions', 'users'],
	} = overrides;
	return {
		success: true,
		data: entries,
		pagination: { page, limit, total, totalPages },
		sources,
		resources,
	};
}

function auditEntry(overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
	return {
		key: 'access:101',
		source: 'access',
		id: 101,
		user_id: 7,
		username: 'priya.audit',
		action: 'update_permissions',
		resource: 'user_permissions',
		resource_id: 7,
		old_value: { permissions: ['users:read', 'reports:read'] },
		new_value: { permissions: ['users:read', 'payroll:read'] },
		description: null,
		status: null,
		ip_address: '198.51.100.10',
		user_agent: 'Audit test browser',
		created_at: '2026-12-20T09:30:00.000Z',
		...overrides,
	};
}

function auditCalls(): URL[] {
	return fetchMock.mock.calls
		.filter(([url]) => String(url).startsWith('/api/audit-logs'))
		.map(([url]) => new URL(String(url), 'http://localhost'));
}

function renderPage(search = '') {
	nav.search = search ? (search.startsWith('?') ? search : `?${search}`) : '';
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<AuditLogsPage />
		</QueryClientProvider>
	);
}

beforeAll(() => {
	if (typeof globalThis.matchMedia !== 'function') {
		Object.defineProperty(globalThis, 'matchMedia', {
			configurable: true,
			writable: true,
			value: (query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addEventListener: () => {},
				removeEventListener: () => {},
				addListener: () => {},
				removeListener: () => {},
				dispatchEvent: () => false,
			}),
		});
	}
	if (!('ResizeObserver' in globalThis)) {
		Object.defineProperty(globalThis, 'ResizeObserver', {
			configurable: true,
			writable: true,
			value: class ResizeObserver {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		});
	}
});

beforeEach(() => {
	nav.search = '';
	nav.replace.mockClear();
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Audit Logs page', () => {
	it('expands a permission change to show previous and updated permissions', async () => {
		const user = userEvent.setup();
		const row = auditEntry({
			resource_id: 12,
			old_value: { permissions: ['users:read', 'reports:read'] },
			new_value: { permissions: ['users:read', 'payroll:read'] },
		});
		fetchMock.mockResolvedValue(Response.json(auditResponse([row])));

		renderPage();
		await screen.findByText('priya.audit');
		expect(
			screen.getByRole('heading', { name: 'Audit Logs', level: 1 })
		).toBeVisible();
		expect(screen.queryByText('Change Details')).toBeNull();
		const rowsWithPerson = screen
			.getAllByRole('row')
			.filter((element) => within(element).queryByText('priya.audit'));
		expect(rowsWithPerson).toHaveLength(1);

		await user.click(screen.getByText('priya.audit'));

		expect(await screen.findByText('Change Details')).toBeVisible();
		const detailsRowElement = screen.getByText('Change Details').closest('tr');
		expect(detailsRowElement).not.toBeNull();
		const details = within(detailsRowElement as HTMLElement);
		expect(details.getByText('Module Permissions')).toBeVisible();
		const previousTitle = details.getByText('Previous', { exact: true });
		const updatedTitle = details.getByText('Updated', { exact: true });
		const previousPanel = previousTitle.parentElement;
		const updatedPanel = updatedTitle.parentElement;
		expect(previousPanel).toHaveTextContent('reports:read');
		expect(previousPanel).toHaveTextContent('Removed');
		expect(previousPanel).toHaveTextContent('users:read');
		expect(updatedPanel).toHaveTextContent('payroll:read');
		expect(updatedPanel).toHaveTextContent('Added');
		expect(updatedPanel).toHaveTextContent('users:read');
		expect(rowsWithPerson[0]).toHaveTextContent('Updated Permissions');
		expect(rowsWithPerson[0]).toHaveTextContent('User Permissions');
		expect(rowsWithPerson[0]).toHaveTextContent('12');
	});

	it('renders one-sided values and raw strings without crashing', async () => {
		const user = userEvent.setup();
		const raw = auditEntry({
			key: 'access:201',
			id: 201,
			username: 'raw.actor',
			action: 'update',
			resource: 'projects',
			resource_id: 31,
			old_value: null,
			new_value: 'Imported from legacy sheet',
		});
		const oneSided = auditEntry({
			key: 'access:202',
			id: 202,
			username: 'legacy.actor',
			action: 'delete',
			resource: 'projects',
			resource_id: 32,
			old_value: { tags: ['alpha', 'beta'], meta: { archived: true } },
			new_value: null,
		});
		fetchMock.mockResolvedValue(Response.json(auditResponse([raw, oneSided])));

		renderPage();
		await user.click(await screen.findByText('raw.actor'));
		const rawDetails = screen
			.getByText('Change Details')
			.closest('tr') as HTMLElement;
		expect(within(rawDetails).getByText('New value')).toBeVisible();
		expect(
			within(rawDetails).getByText('Imported from legacy sheet')
		).toBeVisible();
		expect(within(rawDetails).queryByText('Previous value')).toBeNull();

		await user.click(screen.getByText('legacy.actor'));
		const oneSidedDetails = screen
			.getByText('Change Details')
			.closest('tr') as HTMLElement;
		expect(within(oneSidedDetails).getByText('Previous value')).toBeVisible();
		expect(within(oneSidedDetails).queryByText('New value')).toBeNull();
		expect(oneSidedDetails).toHaveTextContent('alpha');
		expect(oneSidedDetails).toHaveTextContent('archived');
	});

	it('changes filters back to page 1 and keeps the previous rows visible while loading', async () => {
		const user = userEvent.setup();
		const initial = auditEntry({
			key: 'access:301',
			id: 301,
			username: 'page.three',
		});
		const filtered = auditEntry({
			key: 'access:302',
			id: 302,
			username: 'after.filter',
		});
		const { promise: second, resolve: resolveSecond } =
			Promise.withResolvers<Response>();
		fetchMock
			.mockImplementationOnce(async () =>
				Response.json(
					auditResponse([initial], { page: 3, total: 60, totalPages: 4 })
				)
			)
			.mockImplementationOnce(() => second);

		renderPage('?page=3');
		await screen.findByText('page.three');
		expect(auditCalls()[0].searchParams.get('page')).toBe('3');

		await user.click(screen.getByRole('button', { name: 'Filters' }));
		const filters = screen.getByRole('region', { name: 'Audit filters' });
		const actionSelect = within(filters).getByLabelText('Action');
		const resourceSelect = within(filters).getByLabelText('Resource');
		expect(
			within(actionSelect).getByRole('option', { name: 'All Actions' })
		).toBeInTheDocument();
		expect(
			within(actionSelect).getByRole('option', { name: 'Updated Permissions' })
		).toBeInTheDocument();
		expect(
			within(resourceSelect).getByRole('option', { name: 'All Resources' })
		).toBeInTheDocument();
		expect(
			within(resourceSelect).getByRole('option', { name: 'User Permissions' })
		).toBeInTheDocument();

		await user.selectOptions(actionSelect, 'update_permissions');

		await waitFor(() => expect(auditCalls()).toHaveLength(2));
		const request = auditCalls()[1];
		expect(request.searchParams.get('page')).toBe('1');
		expect(request.searchParams.get('action')).toBe('update_permissions');
		expect(nav.replace).toHaveBeenLastCalledWith(
			'/admin/audit-logs?action=update_permissions',
			{ scroll: false }
		);
		expect(screen.getByText('page.three')).toBeVisible();

		resolveSecond(
			Response.json(
				auditResponse([filtered], { page: 1, total: 1, totalPages: 1 })
			)
		);
		await screen.findByText('after.filter');
		expect(screen.queryByText('page.three')).toBeNull();
	});

	it('hides the category filter when only one source is available', async () => {
		const user = userEvent.setup();
		fetchMock.mockResolvedValue(
			Response.json(
				auditResponse([auditEntry({ username: 'single.source' })], {
					sources: ['access'],
				})
			)
		);

		renderPage();
		await screen.findByText('single.source');
		await user.click(screen.getByRole('button', { name: 'Filters' }));
		const filters = screen.getByRole('region', { name: 'Audit filters' });
		expect(within(filters).queryByLabelText('Category')).toBeNull();
		expect(
			within(filters).queryByRole('combobox', { name: 'Category' })
		).toBeNull();
	});

	it('shows the server error and recovers when Retry is pressed', async () => {
		const user = userEvent.setup();
		let calls = 0;
		fetchMock.mockImplementation(async () => {
			calls += 1;
			if (calls === 1) {
				return Response.json(
					{ success: false, error: 'Audit storage is unavailable' },
					{ status: 500 }
				);
			}
			return Response.json(
				auditResponse([auditEntry({ username: 'recovered.actor' })])
			);
		});

		renderPage();
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Audit storage is unavailable'
		);
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByText('recovered.actor')).toBeVisible();
		expect(auditCalls()).toHaveLength(2);
	});

	it('clears filters from an empty filtered result', async () => {
		const user = userEvent.setup();
		const afterClear = auditEntry({
			key: 'access:402',
			id: 402,
			username: 'after.clear',
		});
		fetchMock
			.mockResolvedValueOnce(
				Response.json(auditResponse([], { page: 2, total: 0, totalPages: 1 }))
			)
			.mockResolvedValue(Response.json(auditResponse([afterClear])));

		renderPage('?page=2&action=delete');
		expect(
			await screen.findByText('No audit logs match these filters.')
		).toBeVisible();
		expect(auditCalls()[0].searchParams.get('action')).toBe('delete');

		await user.click(screen.getByRole('button', { name: 'Clear filters' }));
		await screen.findByText('after.clear');
		const lastCall = auditCalls().at(-1);
		expect(lastCall?.searchParams.get('action')).toBeNull();
		expect(lastCall?.searchParams.get('page')).toBe('1');
	});

	it('toggles expanded details once when the expand button is activated by keyboard', async () => {
		const user = userEvent.setup();
		fetchMock.mockResolvedValue(
			Response.json(auditResponse([auditEntry({ username: 'keyboard.actor' })]))
		);

		renderPage();
		await screen.findByText('keyboard.actor');
		expect(screen.queryByText('Change Details')).toBeNull();
		const button = screen.getByRole('button', {
			name: /Show details for keyboard\.actor/,
		});
		button.focus();
		await user.keyboard('{Enter}');
		expect(button).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getAllByText('Change Details')).toHaveLength(1);

		await user.keyboard(' ');
		expect(button).toHaveAttribute('aria-expanded', 'false');
		expect(screen.queryByText('Change Details')).toBeNull();
	});

	it('shows failed activity in text without previous or new labels', async () => {
		const user = userEvent.setup();
		const activity = auditEntry({
			key: 'activity:501',
			id: 501,
			source: 'activity',
			username: 'activity.actor',
			action: 'login',
			resource: null,
			resource_id: null,
			old_value: null,
			new_value: { method: 'password', browser: 'Chrome' },
			description: 'Signed in from the office',
			status: 'failed',
			ip_address: '203.0.113.5',
			user_agent: 'TestAgent/1.0',
		});
		fetchMock.mockResolvedValue(
			Response.json(
				auditResponse([activity], { sources: ['activity'], resources: [] })
			)
		);

		renderPage();
		const person = await screen.findByText('activity.actor');
		const row = person.closest('tr');
		expect(row).not.toBeNull();
		expect(
			within(row as HTMLTableRowElement).getByText('Failed')
		).toBeVisible();

		await user.click(person);
		const details = screen
			.getByText('Change Details')
			.closest('tr') as HTMLElement;
		expect(within(details).getByText('Details')).toBeVisible();
		expect(within(details).getByText('Description')).toBeVisible();
		expect(details).toHaveTextContent('Signed in from the office');
		expect(details).toHaveTextContent('TestAgent/1.0');
		expect(within(details).queryByText('Previous')).toBeNull();
		expect(within(details).queryByText('Previous value')).toBeNull();
		expect(within(details).queryByText('New')).toBeNull();
		expect(within(details).queryByText('New value')).toBeNull();
	});
});
