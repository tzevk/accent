// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchJSON = vi.fn();

vi.mock('@/utils/http', () => ({ fetchJSON }));

const { default: ProjectActivityTab } =
	await import('@/components/ProjectActivityTab');

beforeEach(() => {
	vi.clearAllMocks();
	fetchJSON.mockImplementation(async (url) => {
		const path = String(url);
		if (path.includes('/work-logs')) {
			return {
				success: true,
				data: { users: [], total_logs: 0, total_qty: 0 },
			};
		}
		if (path.startsWith('/api/users')) {
			return { success: true, data: [{ id: 42, full_name: 'Mona Member' }] };
		}
		if (path.startsWith('/api/activity-master')) {
			return { success: true, data: [] };
		}
		if (path.includes('/assign-activities')) {
			const assignment = {
				id: 'assignment-1',
				user_id: 42,
				activity_name: 'RCC Check',
				status: 'Not Started',
			};
			return {
				success: true,
				data: {
					assignments: [assignment],
					grouped_by_user: [{ user_id: 42, assignments: [assignment] }],
					total: 1,
				},
			};
		}
		return { success: true, data: [] };
	});
});

describe('ProjectActivityTab assignment entry', () => {
	it('renders no assignment control without assignment authority', async () => {
		render(<ProjectActivityTab projectId={10} canAssignActivity={false} />);

		await screen.findByText(/logs across 0 members/);

		expect(
			screen.queryByRole('button', { name: /Assign Activities/i })
		).not.toBeInTheDocument();
		expect(fetchJSON).not.toHaveBeenCalledWith(
			expect.stringContaining('/assign-activities')
		);
	});

	it('shows existing assignments when an authorized user opens the dialog', async () => {
		const user = userEvent.setup();
		render(<ProjectActivityTab projectId={10} canAssignActivity />);

		const entry = await screen.findByRole('button', {
			name: /Assign Activities/i,
		});
		expect(entry).toBeVisible();

		await user.click(entry);

		const dialog = await screen.findByRole('dialog', {
			name: 'Assign Activities to Team Members',
		});
		expect(
			await within(dialog).findByRole('heading', {
				name: 'Assigned Activities (1)',
			})
		).toBeVisible();
		expect(within(dialog).getByText('RCC Check')).toBeVisible();
	});

	it('shows External and the vendor name for an External Team Member log group', async () => {
		fetchJSON.mockImplementation(async (url) => {
			if (String(url).includes('/work-logs')) {
				return {
					success: true,
					data: {
						users: [
							{
								user_id: 41,
								full_name: 'Sam Worker',
								member_kind: 'external',
								vendor_name: 'Sam External',
								total_logs: 1,
								total_time_minutes: 60,
								dates: [
									{
										date: '2026-12-01',
										logs: [
											{
												id: 1,
												title: 'RCC Check',
												log_type: 'activity',
												time_spent: 60,
											},
										],
										day_time_minutes: 60,
										day_qty_total: 0,
									},
								],
							},
						],
						total_logs: 1,
						total_qty: 0,
					},
				};
			}
			return { success: true, data: [] };
		});

		render(<ProjectActivityTab projectId={10} canAssignActivity={false} />);

		expect(await screen.findByText('External')).toBeVisible();
		expect(screen.getByText('Sam External')).toBeVisible();
		expect(screen.getByText('Sam Worker')).toBeVisible();
	});
});
