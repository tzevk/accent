/**
 * Read filtering for project payloads.
 *
 * Hidden values must be absent from the response, not merely hidden in the
 * interface. This module builds the response from an allowlist — identity
 * and summary fields, the columns of readable sections, the authorised
 * commercial columns, and the virtual `project_activities` list — so a new
 * project column can never leak before it is mapped to a section.
 */

import type { ProjectRights } from './policy';
import {
	PROJECT_IDENTITY_FIELDS,
	PROJECT_SUMMARY_FIELDS,
	PROTECTED_COMMERCIAL_COLUMNS,
	SECTION_COLUMNS,
	WORK_SECTION_IDS,
} from './sections';

type ProjectPayload = Record<string, unknown>;

/**
 * Wage-bearing keys inside one stored `project_manhours_list` row. Covers the
 * current annual shape (`rate_employee`, `salary_type`), the pre-rename keys
 * where the wage lived under `rate_company`, and the month-grouped `entries`
 * shape where each entry's wage is a bare `rate`. The client rate keys
 * (`rate_client`, legacy `rate_accent`) are never in this list: project staff
 * may always see and edit them.
 */
export const MANHOURS_WAGE_FIELDS = [
	'rate_employee',
	'rate_company',
	'salary_type',
	'rate',
] as const;

function stripWageFieldsDeep(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripWageFieldsDeep);
	if (!value || typeof value !== 'object') return value;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if ((MANHOURS_WAGE_FIELDS as readonly string[]).includes(key)) {
			continue;
		}
		out[key] = stripWageFieldsDeep(entry);
	}
	return out;
}

/**
 * Remove every wage field from a stored manhours list, in either shape the
 * column takes in practice: a parsed array (detail routes) or a JSON string
 * (list routes read the raw column). An unparseable string fails closed to
 * an empty list rather than echoing stored content nobody could inspect.
 * The stored row itself is never mutated.
 */
export function stripManhoursWageFields(value: unknown): unknown {
	if (typeof value === 'string') {
		try {
			return JSON.stringify(stripWageFieldsDeep(JSON.parse(value)));
		} catch {
			return '[]';
		}
	}
	return stripWageFieldsDeep(value);
}

export function filterProjectForRights<T extends ProjectPayload>(
	project: T,
	rights: ProjectRights
): T {
	if (!project || !rights) return project;
	// The super-admin bypass keeps the existing full-row read, including
	// columns that have not been mapped to a work section yet.
	if (rights.isSuperAdmin) return project;

	const filtered: ProjectPayload = {};

	for (const field of PROJECT_IDENTITY_FIELDS) {
		if (field in project) filtered[field] = project[field];
	}
	for (const field of PROJECT_SUMMARY_FIELDS) {
		if (field in project) filtered[field] = project[field];
	}

	for (const section of WORK_SECTION_IDS) {
		if (!rights.sections?.[section]?.read) continue;
		for (const column of SECTION_COLUMNS[section]) {
			if (!(column in project)) continue;
			// Legacy manhours wages ride inside one list column, so the
			// column allowlist above cannot see them. A reader without
			// canonical `payroll:read` gets the rows with every wage key
			// removed — client rates and hours stay, employee cost and
			// margin can no longer be derived from the payload.
			filtered[column] =
				column === 'project_manhours_list' && !rights.payroll?.read
					? stripManhoursWageFields(project[column])
					: project[column];
		}
	}

	// Commercial values are only copied back when the field permission is
	// explicit; they never come from a section map.
	for (const column of PROTECTED_COMMERCIAL_COLUMNS) {
		if (
			rights.commercial?.view?.includes(column) &&
			Object.hasOwn(project, column)
		) {
			filtered[column] = project[column];
		}
	}

	return filtered as T;
}

export { PROTECTED_COMMERCIAL_COLUMNS };
