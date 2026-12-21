import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockQuery = vi.fn();

vi.mock('@/utils/database', () => ({
	query: (...args: unknown[]) => mockQuery(...args),
}));

import {
	fetchProjectStatusData,
	fetchActivityStatusReport,
} from './data-source';

describe('fetchProjectStatusData', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('keeps legacy aggregate quantities and derives Work Period quantities from effective entries', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('FROM projects p')) {
				return Promise.resolve([
					[
						{
							project_id: 10,
							start_date: '2026-10-01',
							project_name: 'Legacy Project',
							project_code: 'P-010',
							client_name: 'Client',
							target_qty: 20,
							isDelete: 0,
						},
						{
							project_id: 20,
							start_date: '2026-09-01',
							project_name: 'Work Period Project',
							project_code: 'P-020',
							client_name: 'Client',
							target_qty: 20,
							isDelete: 0,
						},
					],
				]);
			}
			if (sql.includes('FROM logged_activity_assignments')) {
				return Promise.resolve([
					[
						{
							project_id: 10,
							user_id: 1,
							qty_completed: 7,
							work_period_entries: null,
							daily_entries: JSON.stringify([
								{ date: '2026-10-01', hours: 1, qty_done: 99 },
							]),
						},
						{
							project_id: 20,
							user_id: 2,
							qty_completed: 1,
							work_period_entries: '[]',
							daily_entries: JSON.stringify([
								{ date: '2026-10-01', hours: 2, qty_done: 2 },
								{ date: '2026-10-02', hours: 3, qty_done: 3 },
							]),
						},
					],
				]);
			}
			return Promise.resolve([[]]);
		});

		const rows = await fetchProjectStatusData();

		expect(rows).toEqual([
			{
				project_id: 10,
				project_name: 'Legacy Project',
				project_code: 'P-010',
				client_name: 'Client',
				people_assigned: 1,
				target_qty: 20,
				actual_qty: 7,
				balance: 13,
			},
			{
				project_id: 20,
				project_name: 'Work Period Project',
				project_code: 'P-020',
				client_name: 'Client',
				people_assigned: 1,
				target_qty: 20,
				actual_qty: 5,
				balance: 15,
			},
		]);
	});

	it('includes External Team Member work in project actual quantity and people count', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('FROM projects p')) {
				return Promise.resolve([
					[
						{
							project_id: 30,
							project_name: 'External Project',
							project_code: 'P-030',
							client_name: 'Client',
							target_qty: 10,
						},
					],
				]);
			}
			if (sql.includes('FROM logged_activity_assignments')) {
				return Promise.resolve([
					[
						{
							project_id: 30,
							user_id: 51,
							employee_id: null,
							qty_completed: 2,
							work_period_entries: '[]',
							daily_entries: JSON.stringify([
								{ date: '2026-10-01', hours: 4, qty_done: 4 },
							]),
						},
					],
				]);
			}
			return Promise.resolve([[]]);
		});

		const rows = await fetchProjectStatusData();

		expect(rows).toEqual([
			{
				project_id: 30,
				project_name: 'External Project',
				project_code: 'P-030',
				client_name: 'Client',
				people_assigned: 1,
				target_qty: 10,
				actual_qty: 4,
				balance: 6,
			},
		]);
	});

	it('includes External Team Member logged hours in the project status matrix', async () => {
		mockQuery.mockImplementation((sql: string) => {
			if (sql.includes('FROM projects') && sql.includes('start_date')) {
				return Promise.resolve([
					[
						{
							project_id: 30,
							project_name: 'External Project',
							project_code: 'P-030',
							client_name: 'Client',
							start_date: '2026-10-01',
							end_date: '2026-12-31',
						},
					],
				]);
			}
			if (sql.includes('project_team, team_members')) {
				return Promise.resolve([
					[
						{
							project_team: JSON.stringify([
								{
									member_kind: 'external',
									user_id: 51,
									vendor_id: 9,
									vendor_name: 'Vendor Co',
									employee_id: null,
									role: 'Team Member',
								},
							]),
							team_members: null,
						},
					],
				]);
			}
			if (sql.includes('FROM user_activity_assignments')) {
				return Promise.resolve([[{ user_id: 51 }]]);
			}
			if (sql.includes('FROM logged_activity_assignments')) {
				return Promise.resolve([
					[
						{
							user_id: 51,
							daily_entries: JSON.stringify([
								{ date: '2026-10-02', hours: 4, qty_done: 2 },
								{ date: '2026-10-03', hours: 1.5, qty_done: 1 },
							]),
						},
					],
				]);
			}
			return Promise.resolve([[]]);
		});

		const report = await fetchActivityStatusReport({
			projectId: 30,
			from: '2026-10-01',
			to: '2026-10-05',
		});

		expect(report?.rows).toHaveLength(1);
		expect(report?.rows[0]).toMatchObject({
			user_id: '51',
			user_name: 'Vendor Co',
			total_hours: 5.5,
			total_qty: 3,
		});
	});
});
