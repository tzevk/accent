/**
 * Direct Project Manhours → Deputation payroll evidence.
 *
 * Project staff enter deputed employees' monthly client hours in the Project
 * Manhours tab (`projects.project_manhours_list`). For payroll input, a
 * positive stored hours value in the payroll month is treated as the
 * employee's deputation hours evidence, with no Client Deployment or HR
 * report-confirmation step. The Salary Profile still supplies the hourly
 * wage and pay terms; the stored employee rate is client/billing data and
 * never prices payroll here.
 *
 * Annual rows store month keys without a year (`nov`, `2026-11`), so keys
 * match by month-of-year unless the key itself names a year. Grouped rows
 * (`{ month, entries }`) match their parent month label the same way.
 * Only positive hours select an employee for a month; zero/blank cells are
 * empty month slots, not zero-hour reports. When more than one project lists
 * positive hours for the same employee/month, the highest projects key wins
 * deterministically.
 *
 * Evidence uses deterministic positive ids derived from the project key so
 * the existing deputation snapshot stamp and staleness comparison keep
 * working without a Client Deployment row. The fingerprint includes the
 * project, employee, month, hours and stored source row, so any edit to the
 * source row stales a saved draft slip. Client Deployment evidence still
 * takes precedence when a deployment covers the month.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';

import { parseManhoursRows } from '@/lib/project-rights/writes';
import type { PayrollDeputationEvidence } from './calculate';

const storedRecordSchema = z.record(z.string(), z.unknown());

export interface ProjectManhoursExecutor {
	query?: (sql: string, params?: unknown[]) => Promise<unknown>;
	execute?: (sql: string, params?: unknown[]) => Promise<unknown>;
}

interface ProjectMonth {
	year: number;
	month: number;
	key: string;
}

const MONTH_NUMBERS: Record<string, number> = {
	jan: 1,
	january: 1,
	feb: 2,
	february: 2,
	mar: 3,
	march: 3,
	apr: 4,
	april: 4,
	may: 5,
	jun: 6,
	june: 6,
	jul: 7,
	july: 7,
	aug: 8,
	august: 8,
	sep: 9,
	sept: 9,
	september: 9,
	oct: 10,
	october: 10,
	nov: 11,
	november: 11,
	dec: 12,
	december: 12,
};

function positiveInteger(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isInteger(value) && value > 0 ? value : null;
	}
	if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
	const parsed = Number(value.trim());
	return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseProjectMonth(value: unknown): ProjectMonth | null {
	const match = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	if (month < 1 || month > 12) return null;
	return { year, month, key: `${match[1]}-${match[2]}` };
}

function parseMonthLabel(
	value: unknown
): { month: number; year: number | null } | null {
	const text = String(value ?? '')
		.trim()
		.toLowerCase();
	if (!text) return null;
	const dated = /^(\d{4})-(\d{1,2})(?:-\d{2})?$/.exec(text);
	if (dated) {
		const month = Number(dated[2]);
		return month >= 1 && month <= 12 ? { month, year: Number(dated[1]) } : null;
	}
	const numeric = /^(\d{1,2})$/.exec(text);
	if (numeric) {
		const month = Number(numeric[1]);
		return month >= 1 && month <= 12 ? { month, year: null } : null;
	}
	const month = MONTH_NUMBERS[text];
	return month ? { month, year: null } : null;
}

function storedEmployeeId(row: Record<string, unknown>): number | null {
	for (const key of ['source_employee_id', 'employee_id']) {
		const id = positiveInteger(row[key]);
		if (id !== null) return id;
	}
	return null;
}

function positiveHours(value: unknown): number | null {
	if (typeof value !== 'number' && typeof value !== 'string') return null;
	if (typeof value === 'string' && value.trim() === '') return null;
	const hours = Number(value);
	if (!Number.isFinite(hours) || hours <= 0) return null;
	return Math.round(hours * 100) / 100;
}

function monthlyHoursFor(
	row: Record<string, unknown>,
	month: ProjectMonth
): { key: string; value: unknown } | null {
	const monthly = storedRecordSchema.safeParse(row.monthly_hours);
	if (!monthly.success) return null;
	let fallback: { key: string; value: unknown } | null = null;
	for (const [key, value] of Object.entries(monthly.data)) {
		const label = parseMonthLabel(key);
		if (!label || label.month !== month.month) continue;
		if (label.year !== null) {
			if (label.year === month.year) return { key, value };
			continue;
		}
		if (!fallback) fallback = { key, value };
	}
	return fallback;
}

function evidenceFor(
	projectId: number,
	employeeId: number,
	month: ProjectMonth,
	hours: number
): PayrollDeputationEvidence {
	const fingerprint = createHash('sha256')
		.update(
			JSON.stringify({
				project_id: projectId,
				employee_id: employeeId,
				work_month: month.key,
				hours,
			})
		)
		.digest('hex');
	return {
		deployment_id: projectId,
		project_id: projectId,
		state: 'confirmed',
		hours,
		report_id: projectId,
		report_fingerprint: `project-manhours:${fingerprint}`,
		work_month: `${month.key}-01`,
	};
}

/**
 * Resolve one employee's deputation evidence from stored project manhours
 * rows for a payroll month. Pure; `rows` are `{ project_id,
 * project_manhours_list }` records from the projects table.
 */
export function projectManhoursDeputationFromRows(
	rows: readonly unknown[],
	employeeId: number,
	monthValue: string
): PayrollDeputationEvidence | null {
	const month = parseProjectMonth(monthValue);
	if (!month || !Number.isInteger(employeeId) || employeeId <= 0) return null;
	let evidence: PayrollDeputationEvidence | null = null;
	let selectedProjectId = 0;
	for (const rawProject of rows) {
		const project = storedRecordSchema.safeParse(rawProject);
		if (!project.success) continue;
		const projectId = positiveInteger(project.data.project_id);
		if (projectId === null || projectId <= selectedProjectId) continue;
		const storedRows = parseManhoursRows(project.data.project_manhours_list);
		if (!storedRows) continue;
		for (const rawRow of storedRows) {
			const row = storedRecordSchema.safeParse(rawRow);
			if (!row.success) continue;
			if (Array.isArray(row.data.entries)) {
				const parent = parseMonthLabel(row.data.month);
				if (
					!parent ||
					parent.month !== month.month ||
					(parent.year !== null && parent.year !== month.year)
				) {
					continue;
				}
				for (const rawEntry of row.data.entries) {
					const entry = storedRecordSchema.safeParse(rawEntry);
					if (!entry.success) continue;
					if (storedEmployeeId(entry.data) !== employeeId) continue;
					const hours = positiveHours(entry.data.hours);
					if (hours === null) continue;
					evidence = evidenceFor(projectId, employeeId, month, hours);
					selectedProjectId = projectId;
					break;
				}
				if (selectedProjectId === projectId) break;
				continue;
			}
			if (storedEmployeeId(row.data) !== employeeId) continue;
			const matched = monthlyHoursFor(row.data, month);
			if (!matched) continue;
			const hours = positiveHours(matched.value);
			if (hours === null) continue;
			evidence = evidenceFor(projectId, employeeId, month, hours);
			selectedProjectId = projectId;
			break;
		}
	}
	return evidence;
}

async function runRows(
	executor: ProjectManhoursExecutor,
	sql: string,
	params: unknown[]
): Promise<Record<string, unknown>[]> {
	const run = executor.execute ?? executor.query;
	if (!run) return [];
	const result = await run.call(executor, sql, params);
	if (!Array.isArray(result)) return [];
	const first = result[0];
	const rows = Array.isArray(first) ? first : result;
	return rows.flatMap((value) => {
		const parsed = storedRecordSchema.safeParse(value);
		return parsed.success ? [parsed.data] : [];
	});
}

const PROJECT_MANHOURS_SQL = `
	SELECT project_id, project_manhours_list
	  FROM projects
	 WHERE isDelete = 0
	   AND project_manhours_list IS NOT NULL
	   AND project_manhours_list <> ''
	   AND project_manhours_list <> '[]'
	 ORDER BY project_id ASC`;

/**
 * Read the employee's Project Manhours deputation evidence for one payroll
 * month on the caller's executor. Returns null when no project row has
 * positive hours for that employee in the month.
 */
export async function readProjectManhoursDeputation(
	executor: ProjectManhoursExecutor,
	employeeId: number,
	month: string
): Promise<PayrollDeputationEvidence | null> {
	if (
		!parseProjectMonth(month) ||
		!Number.isInteger(employeeId) ||
		employeeId <= 0
	) {
		return null;
	}
	const rows = await runRows(executor, PROJECT_MANHOURS_SQL, []);
	return projectManhoursDeputationFromRows(rows, employeeId, month);
}
