// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { session, push } = vi.hoisted(() => ({
	session: vi.fn(),
	push: vi.fn(),
}));

vi.mock('next/navigation', () => {
	const router = { push, back: vi.fn() };
	return { useParams: () => ({ id: '7' }), useRouter: () => router };
});
vi.mock('@/utils/client-rbac', () => ({ useSessionRBAC: session }));
vi.mock('@/components/Navbar', () => ({ default: () => null }));

import UserActivityDetailPage from './page';

const responses: Record<string, unknown> = {
	'/api/users/7': {
		success: true,
		data: { id: 7, username: 'bo', full_name: 'Bo Rao', email: 'bo@x.test' },
	},
	'/api/user-status': {
		success: true,
		data: { user_id: 7, last_activity: null, productivity_score: 0 },
	},
	'/api/activity-logs': { success: true, data: [] },
	'/api/work-summary': {
		success: true,
		data: [],
		stats: {
			totalWorkMinutes: 95,
			totalActivities: 12,
			totalPages: 34,
			avgProductivity: 61.5,
		},
	},
};

const fetchMock = vi.fn(async (input: string) => {
	const path = input.split('?')[0];
	return { json: async () => responses[path] ?? { success: false } };
});

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it.each([
	['a super admin', { id: 1, is_super_admin: true, role: null }],
	['an admin role', { id: 1, is_super_admin: false, role: { code: 'admin' } }],
])('shows %s the requested person and their summary', async (_label, user) => {
	session.mockReturnValue({ user, loading: false });

	render(<UserActivityDetailPage />);

	expect(
		await screen.findByRole('heading', { name: "Bo Rao's Activity" })
	).toBeVisible();
	expect(screen.getByText('1h 35m')).toBeVisible();
	expect(screen.getByText('34')).toBeVisible();
	expect(push).not.toHaveBeenCalled();
});

it('redirects another ordinary user without reading any data', async () => {
	session.mockReturnValue({
		user: { id: 2, is_super_admin: false, role: { code: 'engineer' } },
		loading: false,
	});

	render(<UserActivityDetailPage />);

	await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard'));
	expect(fetchMock).not.toHaveBeenCalled();
});
