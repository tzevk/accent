import { describe, expect, it, vi } from 'vitest';

import {
	projectManhoursDeputationFromRows,
	readProjectManhoursDeputation,
} from './project-manhours';

function projectRow(
	projectId: number,
	manhours: unknown,
	raw = false
): Record<string, unknown> {
	return {
		project_id: projectId,
		project_manhours_list: raw ? manhours : JSON.stringify(manhours),
	};
}

describe('project manhours deputation evidence', () => {
	it('prices positive annual hours for the employee and payroll month', () => {
		const evidence = projectManhoursDeputationFromRows(
			[
				projectRow(7, [
					{
						id: 1,
						employee_id: '42',
						employee_name: 'Asha Rao',
						source_employee_id: 42,
						salary_type: 'hourly',
						rate_employee: 300,
						rate_client: 500,
						monthly_hours: { oct: 0, nov: 160, dec: 0 },
					},
				]),
			],
			42,
			'2026-11-01'
		);

		expect(evidence).toMatchObject({
			deployment_id: 7,
			project_id: 7,
			report_id: 7,
			state: 'confirmed',
			hours: 160,
			work_month: '2026-11-01',
		});
		expect(evidence?.report_fingerprint).toMatch(
			/^project-manhours:[a-f0-9]{64}$/
		);
	});

	it('ignores blank, zero, zero-other-month and wrong-employee cells', () => {
		const rows = [
			projectRow(7, [
				{
					employee_id: '42',
					monthly_hours: { nov: 0, oct: 160, dec: '' },
				},
				{
					employee_id: '43',
					monthly_hours: { nov: 160 },
				},
				{
					employee_id: '42',
					monthly_hours: { '2025-11': 160 },
				},
			]),
		];

		expect(
			projectManhoursDeputationFromRows(rows, 42, '2026-11-01')
		).toBeNull();
	});

	it('honours year-qualified keys and grouped month entries', () => {
		const annual = projectRow(7, [
			{
				source_employee_id: 42,
				monthly_hours: { '2026-11': '80.50' },
			},
		]);
		expect(
			projectManhoursDeputationFromRows([annual], 42, '2026-11-01')?.hours
		).toBe(80.5);

		const grouped = projectRow(8, [
			{
				month: 'nov',
				entries: [{ employee_id: '42', hours: 120 }],
			},
			{
				month: 'nov',
				entries: [{ employee_id: '43', hours: 160 }],
			},
		]);
		expect(
			projectManhoursDeputationFromRows([grouped], 42, '2026-11-01')
		).toMatchObject({ project_id: 8, hours: 120 });
	});

	it('selects the highest project key when multiple projects list positive hours', () => {
		const row = (projectId: number, hours: number) =>
			projectRow(projectId, [
				{
					employee_id: '42',
					monthly_hours: { nov: hours },
				},
			]);

		expect(
			projectManhoursDeputationFromRows(
				[row(7, 160), row(9, 120), row(8, 0)],
				42,
				'2026-11'
			)
		).toMatchObject({ project_id: 9, hours: 120 });
		expect(
			projectManhoursDeputationFromRows([row(9, 0), row(7, 160)], 42, '2026-11')
		).toMatchObject({ project_id: 7, hours: 160 });
	});

	it('prices each employee on one project independently', () => {
		const rows = [
			projectRow(60, [
				{ employee_id: '1', monthly_hours: { nov: 160 } },
				{ employee_id: '2', monthly_hours: { nov: 120 } },
			]),
		];

		expect(projectManhoursDeputationFromRows(rows, 1, '2026-11')).toMatchObject(
			{
				project_id: 60,
				hours: 160,
			}
		);
		expect(projectManhoursDeputationFromRows(rows, 2, '2026-11')).toMatchObject(
			{
				project_id: 60,
				hours: 120,
			}
		);
		expect(projectManhoursDeputationFromRows(rows, 3, '2026-11')).toBeNull();
	});

	it('fingerprints change when stored hours change but not on rate edits', () => {
		const row = (hours: number, rate = 300) =>
			projectRow(7, [
				{
					employee_id: '42',
					rate_employee: rate,
					rate_client: rate + 200,
					monthly_hours: { nov: hours },
				},
			]);
		const first = projectManhoursDeputationFromRows([row(160)], 42, '2026-11');
		const same = projectManhoursDeputationFromRows([row(160)], 42, '2026-11');
		const picked = projectManhoursDeputationFromRows(
			[row(160, 999)],
			42,
			'2026-11'
		);
		const changed = projectManhoursDeputationFromRows(
			[row(161)],
			42,
			'2026-11'
		);

		expect(first?.report_fingerprint).toBe(same?.report_fingerprint);
		expect(first?.report_fingerprint).toBe(picked?.report_fingerprint);
		expect(first?.report_fingerprint).not.toBe(changed?.report_fingerprint);
	});

	it('loads project rows from the executor and skips malformed JSON', async () => {
		const query = vi.fn(async (sql: string) => {
			if (sql.includes('FROM projects')) {
				return [
					[
						{ project_id: 7, project_manhours_list: 'not-json' },
						...[
							projectRow(8, [
								{
									employee_id: '42',
									monthly_hours: { nov: 80 },
								},
							]),
						],
					],
					undefined,
				];
			}
			return [[], undefined];
		});

		await expect(
			readProjectManhoursDeputation({ query }, 42, '2026-11-01')
		).resolves.toMatchObject({ project_id: 8, hours: 80 });
		await expect(
			readProjectManhoursDeputation({ query }, 42, 'bad-month')
		).resolves.toBeNull();
		expect(query).toHaveBeenCalled();
	});
});
