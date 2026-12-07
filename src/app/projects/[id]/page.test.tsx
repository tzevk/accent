// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const project = {
	id: 10,
	project_id: 'PRJ-10',
	project_code: 'CODE-10',
	name: 'Employee Project',
	status: 'Ongoing',
	project_team: '[]',
	team_members: '[]',
	project_assumption_list: '[]',
	project_query_log_list: '[]',
	project_lessons_learnt_list: '[]',
	project_schedule_list: '[]',
	input_documents_list: '[]',
	documents_issued_list: '[]',
};

const memberSections = [
	'scope',
	'project_schedule',
	'documents_received',
	'documents_issued',
	'project_team',
	'query_log',
	'assumption',
	'lessons_learnt',
	'discussion',
	'upload_documents',
];

const ALL_SECTIONS = [
	'project_details',
	'scope',
	'project_activity',
	'project_schedule',
	'project_team',
	'documents_received',
	'documents_issued',
	'minutes_internal_meet',
	'project_handover',
	'project_manhours',
	'software',
	'query_log',
	'assumption',
	'lessons_learnt',
	'discussion',
	'upload_documents',
];

function financialAreas(overrides = {}) {
	return {
		quotation: false,
		purchase_order: false,
		invoice: false,
		...overrides,
	};
}

function memberRights(areas = {}) {
	return {
		canOpen: true,
		isMember: true,
		isLead: false,
		sections: Object.fromEntries(
			ALL_SECTIONS.map((section) => [
				section,
				{
					read: memberSections.includes(section),
					edit: false,
				},
			])
		),
		readableSections: memberSections,
		editableSections: [],
		canManageTeam: false,
		canChangeLeadDesignation: false,
		canPerform: {
			create: false,
			delete: false,
			close: false,
			reopen: false,
		},
		directScopes: {},
		financialAreas: financialAreas(areas),
		commercial: { view: [], edit: [] },
	};
}

function managerRights(areas = {}) {
	return {
		...memberRights(areas),
		isLead: true,
		sections: Object.fromEntries(
			ALL_SECTIONS.map((section) => [section, { read: true, edit: true }])
		),
		readableSections: ALL_SECTIONS,
		editableSections: ALL_SECTIONS,
		canManageTeam: true,
		canChangeLeadDesignation: true,
	};
}

const useSession = vi.fn();
const useSWR = vi.fn();
const useParams = vi.fn();
const fetchJSON = vi.fn();

vi.mock('@/context/SessionContext', () => ({ useSession }));
vi.mock('swr', () => ({ default: useSWR }));
vi.mock('next/navigation', () => ({ useParams }));
vi.mock('@/utils/http', () => ({ fetchJSON }));
vi.mock('@/components/Navbar', () => ({ default: () => <nav>Navbar</nav> }));
vi.mock('@/components/LoadingSpinner', () => ({
	default: () => <div>Loading</div>,
}));
vi.mock('next/image', () => ({ default: () => <img alt="" /> }));
vi.mock('next/dynamic', () => ({
	default: () => () => null,
}));

const { default: ProjectViewPage } =
	await import('@/app/projects/[id]/page.jsx');

const employeeTabs = [
	'Scope',
	'Schedule',
	'Project Team',
	'Input Document',
	'Deliverables',
	'Upload Documents',
	'Assumption',
	'Discussion',
	'Query Log',
	'Lessons Learnt',
];

describe('employee project workspace', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useParams.mockReturnValue({ id: 'PRJ-10' });
		useSession.mockReturnValue({
			user: { id: 42, full_name: 'Employee', is_super_admin: '0' },
			can: vi.fn(() => false),
			RESOURCES: { PROJECTS: 'projects' },
			PERMISSIONS: { UPDATE: 'update' },
		});
		useSWR.mockReturnValue({
			data: { success: true, data: project, rights: memberRights() },
			isLoading: false,
			error: null,
		});
		fetchJSON.mockResolvedValue({
			success: true,
			data: {
				assumptions: [],
				discussions: [],
				queryLog: [],
				lessonsLearnt: [],
			},
		});
	});

	it('shows the exact ten employee tabs without admin controls', async () => {
		useSWR.mockReturnValue({
			data: {
				success: true,
				data: {
					...project,
					description: 'Private project summary',
					scope_of_work: 'Visible scope',
				},
				rights: memberRights(),
			},
			isLoading: false,
			error: null,
		});
		render(<ProjectViewPage />);

		await waitFor(() => {
			expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(
				employeeTabs
			);
		});
		expect(screen.queryByText('Edit Project')).not.toBeInTheDocument();
		expect(
			screen.queryByText('Configure Activity Library')
		).not.toBeInTheDocument();
		expect(screen.queryByText('Ongoing')).not.toBeInTheDocument();
		expect(
			screen.queryByText('Private project summary')
		).not.toBeInTheDocument();
		expect(
			screen.getByRole('link', { name: 'Back to dashboard' })
		).toHaveAttribute('href', '/user/dashboard');
	});

	it('keeps the five view-only employee panels free of editable controls', async () => {
		const user = userEvent.setup();
		render(<ProjectViewPage />);
		await screen.findByRole('tab', { name: 'Scope' });

		for (const label of [
			'Scope',
			'Schedule',
			'Project Team',
			'Input Document',
			'Deliverables',
		]) {
			await user.click(screen.getByRole('tab', { name: label }));
			await waitFor(() => {
				expect(screen.getByRole('tabpanel')).toBeVisible();
			});
			expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
			expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
		}

		await user.click(screen.getByRole('tab', { name: 'Scope' }));
		expect(screen.getByText('No scope recorded.')).toBeInTheDocument();
		await user.click(screen.getByRole('tab', { name: 'Schedule' }));
		expect(screen.getByText('No schedule items recorded.')).toBeInTheDocument();
		await user.click(screen.getByRole('tab', { name: 'Project Team' }));
		expect(
			screen.getByText('No project team members recorded.')
		).toBeInTheDocument();
		await user.click(screen.getByRole('tab', { name: 'Input Document' }));
		expect(
			screen.getByText('No input documents recorded.')
		).toBeInTheDocument();
		await user.click(screen.getByRole('tab', { name: 'Deliverables' }));
		expect(screen.getByText('No deliverables recorded.')).toBeInTheDocument();
	});
});

describe('financial document areas', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useParams.mockReturnValue({ id: 'PRJ-10' });
		useSession.mockReturnValue({
			user: { id: 42, full_name: 'Employee', is_super_admin: '0' },
			can: vi.fn(() => false),
			RESOURCES: { PROJECTS: 'projects' },
			PERMISSIONS: { UPDATE: 'update' },
		});
		fetchJSON.mockResolvedValue({
			success: true,
			data: {
				assumptions: [],
				discussions: [],
				queryLog: [],
				lessonsLearnt: [],
			},
		});
	});

	it('shows no financial tab to an employee without financial rights', async () => {
		useSWR.mockReturnValue({
			data: { success: true, data: project, rights: memberRights() },
			isLoading: false,
			error: null,
		});
		render(<ProjectViewPage />);

		await screen.findByRole('tab', { name: 'Scope' });
		expect(screen.queryByRole('tab', { name: 'Quotation' })).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Purchase Order' })).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Invoice' })).toBeNull();
	});

	it('shows every granted financial area to an employee holding the permission', async () => {
		useSWR.mockReturnValue({
			data: {
				success: true,
				data: project,
				rights: memberRights({
					quotation: true,
					purchase_order: true,
					invoice: true,
				}),
			},
			isLoading: false,
			error: null,
		});
		render(<ProjectViewPage />);

		await screen.findByRole('tab', { name: 'Quotation' });
		expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
			...employeeTabs,
			'Quotation',
			'Purchase Order',
			'Invoice',
		]);

		await userEvent.click(screen.getByRole('tab', { name: 'Quotation' }));
		expect(
			screen.getByText(/Quotation details are managed in the edit view/)
		).toBeInTheDocument();
	});

	it('hides financial tabs from a lead without financial rights', async () => {
		useSWR.mockReturnValue({
			data: {
				success: true,
				data: project,
				rights: managerRights({ quotation: false }),
			},
			isLoading: false,
			error: null,
		});
		render(<ProjectViewPage />);

		await screen.findByRole('tab', { name: 'Project Details' });
		expect(screen.queryByRole('tab', { name: 'Quotation' })).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Purchase Order' })).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Invoice' })).toBeNull();
	});

	it('shows a granted financial area to a lead who can open the project', async () => {
		useSWR.mockReturnValue({
			data: {
				success: true,
				data: project,
				rights: managerRights({ quotation: true }),
			},
			isLoading: false,
			error: null,
		});
		render(<ProjectViewPage />);

		await screen.findByRole('tab', { name: 'Quotation' });
		expect(screen.queryByRole('tab', { name: 'Invoice' })).toBeNull();
	});
});

describe('project workspace denial', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useParams.mockReturnValue({ id: 'PRJ-10' });
		useSession.mockReturnValue({
			user: { id: 99, full_name: 'Outsider', is_super_admin: '0' },
			can: vi.fn(() => false),
			RESOURCES: { PROJECTS: 'projects' },
			PERMISSIONS: { UPDATE: 'update' },
		});
	});

	it('renders an explicit denial for a project the actor may not open', () => {
		useSWR.mockReturnValue({
			data: undefined,
			isLoading: false,
			error: new Error('You do not have permission to access this project'),
		});
		render(<ProjectViewPage />);

		expect(
			screen.getByText('You do not have permission to access this project')
		).toBeVisible();
		expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
	});

	it('renders a denial when the payload carries no rights', () => {
		useSWR.mockReturnValue({
			data: { success: true, data: project },
			isLoading: false,
			error: null,
		});
		render(<ProjectViewPage />);

		expect(
			screen.getByText('You do not have permission to access this project.')
		).toBeVisible();
		expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
	});
});
