// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import TeamTab from '@/app/projects/[id]/edit/tabs/TeamTab';

describe('TeamTab team picker', () => {
	it('labels External Team Members with the vendor name', () => {
		render(
			<TeamTab
				addActivityTeamMember={vi.fn()}
				teamMembers={[
					{
						id: 1,
						employee_id: '41',
						discipline: '',
						activity_id: '',
						sub_activity: '',
						required_hours: '',
						actual_hours: '',
						planned_start_date: '',
						planned_end_date: '',
						actual_completion_date: '',
						manhours: 0,
						cost: '',
					},
				]}
				updateActivityTeamMember={vi.fn()}
				getProjectTeamForDropdown={() => [
					{
						id: 42,
						name: 'Member Person',
						project_role: 'Team Member',
						member_kind: 'employee',
					},
					{
						id: 41,
						user_id: 41,
						name: 'Sam Worker',
						project_role: 'Team Member',
						member_kind: 'external',
						vendor_id: 8,
						vendor_name: 'Sam External',
					},
				]}
				functions={[]}
				projectActivities={[]}
				removeActivityTeamMember={vi.fn()}
			/>
		);

		expect(
			screen.getByRole('option', { name: 'Member Person (Team Member)' })
		).toBeInTheDocument();
		expect(
			screen.getByRole('option', {
				name: 'External — Sam Worker (Sam External) (Team Member)',
			})
		).toBeInTheDocument();
	});
});
