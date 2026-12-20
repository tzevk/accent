import { describe, expect, it } from 'vitest';
import {
	buildSectionUpdate,
	findManhoursWageViolation,
	parseManhoursRows,
	preserveManhoursWages,
	validateSectionWrite,
	workSectionCommercialViolations,
} from '@/lib/project-rights/writes';

describe('validateSectionWrite', () => {
	it('accepts a permitted section and splits direct from list columns', () => {
		const result = validateSectionWrite('project_details', {
			name: 'Alpha',
			priority: 'HIGH',
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.section).toBe('project_details');
		expect(result.columns).toEqual(['name', 'priority']);
		expect(result.listColumns).toEqual([]);
	});

	it('accepts list columns for the section that owns them', () => {
		const result = validateSectionWrite('project_activity', {
			project_activities_list: [],
			team_members: [],
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.listColumns).toEqual([
			'project_activities_list',
			'team_members',
		]);
	});

	it('rejects an unknown section', () => {
		const result = validateSectionWrite('nonsense', { name: 'x' });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.code).toBe('UNKNOWN_SECTION');
	});

	it('rejects a missing section', () => {
		const result = validateSectionWrite(undefined, { name: 'x' });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.code).toBe('UNKNOWN_SECTION');
	});

	it('rejects an out-of-section field instead of ignoring it', () => {
		const result = validateSectionWrite('scope', { name: 'Alpha' });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.code).toBe('UNKNOWN_FIELD');
		expect(result.field).toBe('name');
	});

	it('rejects a protected commercial column in a work section', () => {
		const result = validateSectionWrite('project_details', { budget: 100 });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.code).toBe('PROTECTED_FIELD');
	});

	it('rejects non-object values and empty values', () => {
		expect(validateSectionWrite('scope', []).ok).toBe(false);
		expect(validateSectionWrite('scope', null).ok).toBe(false);
		expect(validateSectionWrite('scope', {}).ok).toBe(false);
	});

	it('rejects sections that are not saved through the project row', () => {
		for (const section of ['project_team', 'discussion', 'upload_documents']) {
			const result = validateSectionWrite(section, { project_team: [] });
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.code).toBe('SECTION_NOT_WRITABLE');
		}
	});

	it('allows commercial columns only through the commercial section', () => {
		const denied = validateSectionWrite('commercial', { budget: 100 });
		expect(denied.ok).toBe(false);
		if (denied.ok) return;
		expect(denied.code).toBe('PROTECTED_FIELD');

		const allowed = validateSectionWrite(
			'commercial',
			{ budget: 100 },
			{ commercialEdit: ['budget'] }
		);
		expect(allowed.ok).toBe(true);
		if (!allowed.ok) return;
		expect(allowed.columns).toEqual(['budget']);
	});

	it('rejects a non-commercial key inside a commercial save', () => {
		const result = validateSectionWrite(
			'commercial',
			{ budget: 100, name: 'x' },
			{ commercialEdit: ['budget'] }
		);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.code).toBe('UNKNOWN_FIELD');
	});
});

describe('buildSectionUpdate', () => {
	it('serializes list columns and keeps direct values', () => {
		const result = buildSectionUpdate('documents_issued', {
			documents_issued_list: [{ document_number: 'D-1' }],
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.update.columns).toEqual(['documents_issued_list']);
		expect(result.update.params).toEqual(['[{"document_number":"D-1"}]']);
		expect(result.update.listColumns).toEqual(['documents_issued_list']);
	});

	it('passes pre-serialized strings and null through untouched', () => {
		const result = buildSectionUpdate('project_handover', {
			project_handover_list: '[{"id":1}]',
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.update.params).toEqual(['[{"id":1}]']);
	});

	it('returns the validation failure without producing SQL values', () => {
		const result = buildSectionUpdate('project_details', { budget: 1 });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.code).toBe('PROTECTED_FIELD');
	});

	it('reports no work section mapping a protected commercial column', () => {
		expect(workSectionCommercialViolations()).toEqual([]);
	});
});

describe('parseManhoursRows', () => {
	it('accepts arrays and JSON strings and rejects other shapes', () => {
		expect(parseManhoursRows([{ id: 1 }])).toEqual([{ id: 1 }]);
		expect(parseManhoursRows('[{"id":1}]')).toEqual([{ id: 1 }]);
		expect(parseManhoursRows(null)).toEqual([]);
		expect(parseManhoursRows('')).toEqual([]);
		expect(parseManhoursRows('not json')).toBeNull();
		expect(parseManhoursRows({ id: 1 })).toBeNull();
	});
});

describe('preserveManhoursWages', () => {
	const stored = [
		{
			id: 1,
			employee_id: 'E1',
			employee_name: 'Asha',
			salary_type: 'monthly',
			rate_employee: '300',
			rate_client: '450',
			monthly_hours: { apr: 10 },
		},
		{
			id: 2,
			employee_name: 'Bala',
			rate_company: '250',
			rate_accent: '400',
			monthly_hours: { apr: 5 },
		},
	];

	it('restores wages a sanitized save no longer carries, keeping client edits', () => {
		const merged = preserveManhoursWages(
			[
				{
					id: 1,
					employee_id: 'E1',
					employee_name: 'Asha',
					rate_employee: '',
					rate_client: '500',
					monthly_hours: { apr: 12 },
				},
				{
					id: 2,
					employee_name: 'Bala',
					rate_accent: '425',
					monthly_hours: { apr: 6 },
				},
			],
			stored
		) as Array<Record<string, unknown>>;

		expect(merged[0].rate_employee).toBe('300');
		expect(merged[0].salary_type).toBe('monthly');
		expect(merged[0].rate_client).toBe('500');
		expect(merged[0].monthly_hours).toEqual({ apr: 12 });
		// The legacy key is restored under its own name, not renamed.
		expect(merged[1].rate_company).toBe('250');
		expect(Object.hasOwn(merged[1], 'rate_employee')).toBe(false);
		expect(merged[1].rate_accent).toBe('425');
	});

	it('treats an explicit zero wage as present', () => {
		const merged = preserveManhoursWages(
			[{ id: 1, employee_name: 'Asha', rate_employee: '' }],
			[{ id: 1, employee_name: 'Asha', rate_employee: 0 }]
		) as Array<Record<string, unknown>>;

		expect(merged[0].rate_employee).toBe(0);
	});

	it('restores entry wages in the month-grouped shape', () => {
		const merged = preserveManhoursWages(
			[
				{
					month: '2026-04',
					entries: [{ id: 3, employee_name: 'Chet', hours: 9 }],
				},
			],
			[
				{
					month: '2026-04',
					entries: [
						{
							id: 3,
							employee_name: 'Chet',
							salary_type: 'hourly',
							rate: '200',
							hours: 8,
						},
					],
				},
			]
		) as Array<Record<string, unknown>>;
		const entries = merged[0].entries as Array<Record<string, unknown>>;

		expect(entries[0].rate).toBe('200');
		expect(entries[0].salary_type).toBe('hourly');
		expect(entries[0].hours).toBe(9);
	});

	it('carries an entry wage onto the annual row when the shape converts', () => {
		const merged = preserveManhoursWages(
			[{ id: 3, employee_name: 'Chet', monthly_hours: { apr: 9 } }],
			[
				{
					month: '2026-04',
					entries: [{ id: 3, salary_type: 'hourly', rate: '200', hours: 8 }],
				},
			]
		) as Array<Record<string, unknown>>;

		expect(merged[0].rate_employee).toBe('200');
		expect(merged[0].salary_type).toBe('hourly');
	});

	it('matches a regenerated-id row by position when the employee agrees', () => {
		const merged = preserveManhoursWages(
			[
				{
					id: 9999,
					employee_id: 'E1',
					employee_name: 'Asha',
					rate_client: '500',
					monthly_hours: { apr: 1 },
				},
			],
			stored
		) as Array<Record<string, unknown>>;

		expect(merged[0].rate_employee).toBe('300');
	});
});

describe('findManhoursWageViolation', () => {
	const stored = [
		{
			id: 1,
			employee_name: 'Asha',
			salary_type: 'monthly',
			rate_employee: '300',
			rate_client: '450',
			monthly_hours: { apr: 10 },
		},
	];

	it('allows client-rate and hour edits that carry no wages', () => {
		const violation = findManhoursWageViolation(
			[
				{
					id: 1,
					employee_name: 'Asha',
					rate_client: '999',
					monthly_hours: { apr: 20 },
				},
			],
			stored
		);

		expect(violation).toBeNull();
	});

	it('rejects a changed wage without payroll update', () => {
		const violation = findManhoursWageViolation(
			[{ id: 1, employee_name: 'Asha', rate_employee: '999' }],
			stored
		);

		expect(violation).toMatchObject({
			ok: false,
			code: 'PROTECTED_FIELD',
			field: 'rate_employee',
		});
	});

	it('rejects a changed salary type without payroll update', () => {
		const violation = findManhoursWageViolation(
			[{ id: 1, employee_name: 'Asha', salary_type: 'hourly' }],
			stored
		);

		expect(violation).toMatchObject({
			ok: false,
			code: 'PROTECTED_FIELD',
			field: 'salary_type',
		});
	});

	it('rejects a wage set on a brand-new row without payroll update', () => {
		const violation = findManhoursWageViolation(
			[{ id: 99, employee_name: 'New', rate_company: '100' }],
			stored
		);

		expect(violation).toMatchObject({
			ok: false,
			code: 'PROTECTED_FIELD',
			field: 'rate_company',
		});
	});

	it('accepts the stored wage echoed back in another representation', () => {
		expect(
			findManhoursWageViolation(
				[{ id: 1, employee_name: 'Asha', rate_employee: 300 }],
				stored
			)
		).toBeNull();
	});

	it('rejects an entry wage change in the month-grouped shape', () => {
		const violation = findManhoursWageViolation(
			[
				{
					month: '2026-04',
					entries: [{ id: 3, employee_name: 'Chet', rate: '201', hours: 8 }],
				},
			],
			[
				{
					month: '2026-04',
					entries: [{ id: 3, employee_name: 'Chet', rate: '200', hours: 8 }],
				},
			]
		);

		expect(violation).toMatchObject({
			ok: false,
			code: 'PROTECTED_FIELD',
			field: 'rate',
		});
	});

	it('allows any wage change with payroll update', () => {
		expect(
			findManhoursWageViolation(
				[
					{ id: 1, employee_name: 'Asha', rate_employee: '999' },
					{ id: 99, employee_name: 'New', rate_employee: '100' },
				],
				stored,
				{ allowWageUpdate: true }
			)
		).toBeNull();
	});
});
