// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import NotificationsBell from './NotificationsBell';

const { useSessionRBAC } = vi.hoisted(() => ({ useSessionRBAC: vi.fn() }));

vi.mock('@/utils/client-rbac', () => ({ useSessionRBAC }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('polls only while the signed-in user can see the notifications bell', async () => {
	vi.useFakeTimers();
	const user = { id: 42 };
	let canApprove = false;
	useSessionRBAC.mockReturnValue({
		user,
		can: (resource: string, action: string) =>
			canApprove &&
			resource === 'leaves' &&
			(action === 'read' || action === 'approve'),
	});
	let pending = 1;
	const fetchNotifications = vi.fn(async () =>
		Response.json({ success: true, data: { pending_count: pending } })
	);
	vi.stubGlobal('fetch', fetchNotifications);

	const { rerender } = render(<NotificationsBell />);
	await act(() => vi.advanceTimersByTimeAsync(60_000));
	expect(screen.queryByRole('button', { name: /notifications/i })).toBeNull();
	expect(fetchNotifications).not.toHaveBeenCalled();

	canApprove = true;
	await act(async () => {
		rerender(<NotificationsBell />);
	});
	expect(fetchNotifications).toHaveBeenCalledExactlyOnceWith(
		'/api/notifications',
		expect.anything()
	);
	expect(
		screen.getByRole('button', { name: 'Notifications, 1 pending' })
	).toBeVisible();

	pending = 2;
	await act(() => vi.advanceTimersByTimeAsync(60_000));
	expect(
		screen.getByRole('button', { name: 'Notifications, 2 pending' })
	).toBeVisible();

	canApprove = false;
	rerender(<NotificationsBell />);
	await act(() => vi.advanceTimersByTimeAsync(60_000));
	expect(screen.queryByRole('button', { name: /notifications/i })).toBeNull();
	expect(fetchNotifications).toHaveBeenCalledTimes(2);
});

it('keeps the unread badge when the server rejects the acknowledgement', async () => {
	useSessionRBAC.mockReturnValue({
		user: { id: 42 },
		can: (resource: string, action: string) =>
			resource === 'leaves' && (action === 'read' || action === 'approve'),
	});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		const item = {
			id: 12,
			title: 'New leave request',
			created_at: '2026-12-01 12:00:00',
			is_read: 0,
		};
		const fetchNotifications = vi.fn(async (_url: string, init?: RequestInit) =>
			init?.method === 'POST'
				? Response.json({ success: false }, { status: 503 })
				: Response.json({
						success: true,
						data: { notifications: [item], unread_count: 1 },
					})
		);
		vi.stubGlobal('fetch', fetchNotifications);
		render(<NotificationsBell />);

		fireEvent.click(
			await screen.findByRole('button', { name: 'Notifications, 1 unread' })
		);
		await waitFor(() =>
			expect(fetchNotifications).toHaveBeenCalledWith(
				'/api/notifications',
				expect.objectContaining({ method: 'POST', body: '{"ids":[12]}' })
			)
		);
		expect(await screen.findByText("Couldn't save read status.")).toBeVisible();
		expect(screen.getByText('New leave request')).toBeVisible();
		expect(
			screen.getByRole('button', { name: 'Notifications, 1 unread' })
		).toBeVisible();
	} finally {
		vi.mocked(console.error).mockRestore();
	}
});
