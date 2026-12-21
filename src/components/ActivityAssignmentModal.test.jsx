// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchJSON } = vi.hoisted(() => ({ fetchJSON: vi.fn() }));

vi.mock('@/utils/http', () => ({
	fetchJSON,
	parseJSONSafe: async (res) => res.json(),
}));

const { default: ActivityAssignmentModal } =
	await import('@/components/ActivityAssignmentModal');

const VENDOR_USER = {
	id: 41,
	full_name: 'Sam Worker',
	username: 'sam',
	email: 'sam@vendor.test',
	account_type: 'vendor',
	member_kind: 'external',
	vendor_id: 8,
	vendor_name: 'Sam External',
	employee_id: null,
};

function mockLoad({ assignments = [] } = {}) {
	fetchJSON.mockImplementation(async (url) => {
		const path = String(url);
		if (path.startsWith('/api/users')) {
			return { success: true, data: [VENDOR_USER] };
		}
		if (path === '/api/activity-master') {
			return {
				success: true,
				data: [
					{
						id: 'd1',
						function_name: 'Civil',
						activities: [
							{
								id: 'a1',
								activity_name: 'RCC Check',
								default_manhours: 4,
							},
						],
					},
				],
			};
		}
		if (path.includes('/assign-activities')) {
			return {
				success: true,
				data: { assignments, grouped_by_user: [], total: assignments.length },
			};
		}
		return { success: true, data: [] };
	});
}

function jsonResponse(body, ok = true) {
	return { ok, json: async () => body };
}

describe('ActivityAssignmentModal External Team Members', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLoad();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('labels vendor-linked assignees as External with the vendor name', async () => {
		const user = userEvent.setup();
		mockLoad({
			assignments: [
				{
					id: 1,
					user_id: 41,
					activity_name: 'RCC Check',
					status: 'NOT_STARTED',
					priority: 'MEDIUM',
				},
			],
		});
		render(
			<ActivityAssignmentModal
				isOpen
				onClose={() => {}}
				projectId={10}
				onSuccess={() => {}}
			/>
		);

		const dialog = await screen.findByRole('dialog', {
			name: 'Assign Activities to Team Members',
		});
		const picker = await within(dialog).findByRole('combobox', {
			name: 'Team Member *',
		});
		const externalOptions = within(picker).getAllByRole('option', {
			name: 'External — Sam Worker (Sam External)',
		});
		expect(externalOptions).toHaveLength(1);
		expect(externalOptions[0]).toHaveValue('41');

		expect(
			within(dialog).getByRole('heading', {
				level: 4,
				name: /External — Sam Worker \(Sam External\)/,
			})
		).toBeInTheDocument();

		await user.selectOptions(picker, '41');
		expect(picker).toHaveValue('41');
		expect(picker).toHaveDisplayValue('External — Sam Worker (Sam External)');
	});

	it('offers adding a non-member vendor account as an External Team Member and retries', async () => {
		const user = userEvent.setup();
		const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
		const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
		global.fetch = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse(
					{
						success: false,
						code: 'ASSIGNEE_NOT_PROJECT_MEMBER',
						error: 'Sam Worker is not on the project team',
					},
					false
				)
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true }));

		render(
			<ActivityAssignmentModal
				isOpen
				onClose={() => {}}
				projectId={10}
				onSuccess={() => {}}
			/>
		);

		const dialog = await screen.findByRole('dialog', {
			name: 'Assign Activities to Team Members',
		});
		const picker = await within(dialog).findByRole('combobox', {
			name: 'Team Member *',
		});
		await user.selectOptions(picker, '41');
		expect(picker).toHaveDisplayValue('External — Sam Worker (Sam External)');
		await user.selectOptions(
			within(dialog).getByRole('combobox', { name: 'Discipline *' }),
			'd1'
		);
		await user.selectOptions(
			within(dialog).getByRole('combobox', { name: 'Activity *' }),
			'a1'
		);
		await user.click(
			within(dialog).getByRole('button', { name: /Add Assignment/i })
		);

		await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(3));
		expect(confirmSpy).toHaveBeenCalledWith(
			'Add Sam Worker as an External Team Member and retry this assignment?'
		);
		expect(alertSpy).not.toHaveBeenCalled();

		const [teamUrl, teamOptions] = global.fetch.mock.calls[1];
		expect(teamUrl).toBe('/api/projects/10/team');
		const teamBody = JSON.parse(teamOptions.body);
		expect(teamBody.operation).toBe('add_member');
		expect(teamBody.member).toMatchObject({
			member_kind: 'external',
			user_id: 41,
			id: 41,
			vendor_id: 8,
			vendor_name: 'Sam External',
			employee_id: null,
			role: 'Team Member',
		});

		const [assignUrl, assignOptions] = global.fetch.mock.calls[2];
		expect(assignUrl).toBe('/api/projects/10/assign-activities');
		expect(JSON.parse(assignOptions.body).activities[0]).toMatchObject({
			user_id: 41,
			activity_name: 'RCC Check',
		});
	});
});
