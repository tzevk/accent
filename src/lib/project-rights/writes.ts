/**
 * Section-scoped write validation.
 *
 * A project save names one section and the values it wants to persist. The
 * payload shape never creates authority:
 *
 *  - unknown sections, unknown fields, and out-of-section fields are errors;
 *  - `project_team`, `discussion`, and `upload_documents` can never be saved
 *    through the project row;
 *  - a protected commercial column is rejected from every work section;
 *  - commercial columns are written only through `section: 'commercial'` and
 *    only when the actor holds edit rights on each column.
 */

import {
	COMMERCIAL_SECTION,
	COMMERCIAL_WRITE_COLUMNS,
	PROTECTED_COMMERCIAL_COLUMNS,
	SECTION_WRITES,
	isProjectWritableSection,
	isProtectedCommercialColumn,
	isSectionId,
	type SectionId,
} from './sections';
import { MANHOURS_WAGE_FIELDS } from './serialize';

export type SectionWriteErrorCode =
	| 'UNKNOWN_SECTION'
	| 'INVALID_VALUES'
	| 'UNKNOWN_FIELD'
	| 'PROTECTED_FIELD'
	| 'SECTION_NOT_WRITABLE';

export type SectionWriteFailure = {
	ok: false;
	code: SectionWriteErrorCode;
	error: string;
	field?: string;
};

export type ValidatedSectionWrite = {
	ok: true;
	section: SectionId | typeof COMMERCIAL_SECTION;
	/** Direct project columns present in the values. */
	columns: string[];
	/** JSON/list project columns present in the values. */
	listColumns: string[];
};

export type SectionWriteValidation =
	| ValidatedSectionWrite
	| SectionWriteFailure;

export type SectionWriteOptions = {
	/** Protected commercial columns the actor may edit. */
	commercialEdit?: readonly string[];
};

export type SectionUpdate = {
	columns: string[];
	params: unknown[];
	listColumns: string[];
};

export type BuildSectionUpdateResult =
	| {
			ok: true;
			section: SectionId | typeof COMMERCIAL_SECTION;
			update: SectionUpdate;
	  }
	| SectionWriteFailure;

function failure(
	code: SectionWriteErrorCode,
	error: string,
	field?: string
): SectionWriteFailure {
	return field === undefined
		? { ok: false, code, error }
		: { ok: false, code, error, field };
}

function asValueRecord(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

/**
 * Validate one section save. Strict: any key the section does not own makes
 * the whole save invalid, so a crafted request can never slip an extra column
 * into the UPDATE.
 */
export function validateSectionWrite(
	sectionId: unknown,
	values: unknown,
	options: SectionWriteOptions = {}
): SectionWriteValidation {
	if (typeof sectionId !== 'string' || sectionId.trim() === '') {
		return failure('UNKNOWN_SECTION', 'A project section is required');
	}
	const section = sectionId.trim();
	const record = asValueRecord(values);
	if (!record) {
		return failure('INVALID_VALUES', 'values must be an object');
	}
	const keys = Object.keys(record);
	if (keys.length === 0) {
		return failure('INVALID_VALUES', 'values must contain at least one field');
	}

	if (section === COMMERCIAL_SECTION) {
		const editable = new Set(options.commercialEdit ?? []);
		const columns: string[] = [];
		for (const key of keys) {
			if (!isProtectedCommercialColumn(key)) {
				return failure(
					'UNKNOWN_FIELD',
					`Field "${key}" is not a commercial column`,
					key
				);
			}
			if (!editable.has(key)) {
				return failure(
					'PROTECTED_FIELD',
					`You do not have permission to edit "${key}"`,
					key
				);
			}
			columns.push(key);
		}
		return { ok: true, section: COMMERCIAL_SECTION, columns, listColumns: [] };
	}

	if (!isSectionId(section)) {
		return failure('UNKNOWN_SECTION', `Unknown project section "${section}"`);
	}
	if (!isProjectWritableSection(section)) {
		return failure(
			'SECTION_NOT_WRITABLE',
			`Section "${section}" is not saved through the project row`
		);
	}

	const definition = SECTION_WRITES[section];
	const direct = new Set(definition.columns);
	const list = new Set(definition.listColumns);
	const columns: string[] = [];
	const listColumns: string[] = [];

	for (const key of keys) {
		if (isProtectedCommercialColumn(key)) {
			return failure(
				'PROTECTED_FIELD',
				`"${key}" is a protected commercial column and cannot be written from "${section}"`,
				key
			);
		}
		if (direct.has(key)) {
			columns.push(key);
			continue;
		}
		if (list.has(key)) {
			listColumns.push(key);
			continue;
		}
		return failure(
			'UNKNOWN_FIELD',
			`Field "${key}" does not belong to section "${section}"`,
			key
		);
	}

	return { ok: true, section, columns, listColumns };
}

/** Serialize a JSON/list column value; strings and null pass through. */
export function serializeListValue(value: unknown): unknown {
	if (value === undefined || value === null) return value;
	if (typeof value === 'string') return value;
	if (typeof value === 'object') return JSON.stringify(value);
	return value;
}

/**
 * Build the parameter list for the section UPDATE. List columns are
 * serialized; direct columns pass through so the caller can sanitize them
 * before this step.
 */
export function buildSectionUpdate(
	sectionId: unknown,
	values: unknown,
	options: SectionWriteOptions = {}
): BuildSectionUpdateResult {
	const validation = validateSectionWrite(sectionId, values, options);
	if (!validation.ok) return validation;

	const record = asValueRecord(values) ?? {};
	const columns: string[] = [];
	const params: unknown[] = [];
	const listColumns: string[] = [];

	for (const column of validation.columns) {
		const value = record[column];
		if (value === undefined) continue;
		columns.push(column);
		params.push(value);
	}
	for (const column of validation.listColumns) {
		const value = record[column];
		if (value === undefined) continue;
		columns.push(column);
		params.push(serializeListValue(value));
		listColumns.push(column);
	}

	return {
		ok: true,
		section: validation.section,
		update: { columns, params, listColumns },
	};
}

/** Every work section must stay clear of protected commercial columns. */
export function workSectionCommercialViolations(): Array<{
	section: SectionId;
	column: string;
}> {
	const violations: Array<{ section: SectionId; column: string }> = [];
	for (const [section, definition] of Object.entries(SECTION_WRITES)) {
		for (const column of [...definition.columns, ...definition.listColumns]) {
			if (
				(PROTECTED_COMMERCIAL_COLUMNS as readonly string[]).includes(column)
			) {
				violations.push({ section: section as SectionId, column });
			}
		}
	}
	return violations;
}

/**
 * Legacy manhours wage handling for `project_manhours_list` saves.
 *
 * Project staff save this section from a read payload whose wage fields were
 * stripped server-side, so an ordinary save arrives with those keys absent
 * (or blanked by the form mapper). Two rules keep that save safe:
 *
 *  - Preservation: for a matched row, any wage field the incoming row does
 *    not carry is restored from the stored row, under its original stored
 *    key (`rate_company` stays `rate_company`). A sanitized read-save can
 *    therefore never silently delete a wage.
 *  - Hostile updates: an actor without `payroll:update` may not set a wage
 *    on a new row or change one on a matched row. Echoing the stored value
 *    back is allowed; anything else rejects the whole save.
 *
 * Matching is by stable row `id` first, then by position when the employee
 * identity agrees, then by a unique employee identity. Month-grouped rows
 * match the same way one level down under `entries`, whose bare `rate` maps
 * to `rate_employee` when a row changes shape between storage and save.
 * An explicit zero is a present wage; blank, null, and absent are missing.
 */
export function parseManhoursRows(value: unknown): unknown[] | null {
	if (value === null || value === undefined) return [];
	let parsed: unknown = value;
	if (typeof value === 'string') {
		if (value.trim() === '') return [];
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (!Array.isArray(parsed)) return null;
	return parsed;
}

type WageSource = {
	row: Record<string, unknown>;
	wages: Record<string, unknown>;
	entries: WageSource[];
};

function presentText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = String(value).trim();
	return text === '' ? null : text;
}

function isPresentWageValue(value: unknown): boolean {
	return presentText(value) !== null;
}

function storedWages(row: Record<string, unknown>): Record<string, unknown> {
	const wages: Record<string, unknown> = {};
	for (const field of MANHOURS_WAGE_FIELDS) {
		if (field in row && isPresentWageValue(row[field])) {
			wages[field] = row[field];
		}
	}
	return wages;
}

function rowIdentity(row: Record<string, unknown>) {
	return {
		id: presentText(row.id),
		employeeId:
			presentText(row.employee_id) ?? presentText(row.source_employee_id),
		name:
			presentText(row.employee_name)?.toLowerCase() ??
			presentText(row.name)?.toLowerCase() ??
			presentText(row.name_of_engineer_designer)?.toLowerCase() ??
			null,
	};
}

function toWageSource(value: unknown): WageSource | null {
	const row = asValueRecord(value);
	if (!row) return null;
	const entries = Array.isArray(row.entries)
		? row.entries
				.map(toWageSource)
				.filter((source): source is WageSource => source !== null)
		: [];
	return { row, wages: storedWages(row), entries };
}

function wageSourcesOf(rows: unknown[]): WageSource[] {
	return rows
		.map(toWageSource)
		.filter((source): source is WageSource => source !== null);
}

/** Map the wage synonym between the annual and `entries` shapes. */
function effectiveWages(
	wages: Record<string, unknown>,
	targetIsEntry: boolean
): Record<string, unknown> {
	const out = { ...wages };
	if (targetIsEntry) {
		if (
			!isPresentWageValue(out.rate) &&
			isPresentWageValue(out.rate_employee)
		) {
			out.rate = out.rate_employee;
		}
		if (!isPresentWageValue(out.rate) && isPresentWageValue(out.rate_company)) {
			out.rate = out.rate_company;
		}
	} else if (
		!isPresentWageValue(out.rate_employee) &&
		isPresentWageValue(out.rate)
	) {
		out.rate_employee = out.rate;
	}
	return out;
}

function identityCompatible(
	incoming: Record<string, unknown>,
	source: WageSource
): boolean {
	const a = rowIdentity(incoming);
	const b = rowIdentity(source.row);
	if (a.employeeId && b.employeeId) {
		if (a.employeeId !== b.employeeId) return false;
		return !a.name || !b.name || a.name === b.name;
	}
	if (a.name && b.name) return a.name === b.name;
	return true;
}

function findWageSource(
	incoming: Record<string, unknown>,
	index: number,
	sources: WageSource[],
	used: Set<WageSource>
): WageSource | undefined {
	const identity = rowIdentity(incoming);
	if (identity.id) {
		const byId = sources.find(
			(source) =>
				!used.has(source) && rowIdentity(source.row).id === identity.id
		);
		if (byId) return byId;
	}
	const atIndex = sources[index];
	if (atIndex && !used.has(atIndex) && identityCompatible(incoming, atIndex)) {
		return atIndex;
	}
	if (identity.employeeId) {
		const byEmployee = sources.filter(
			(source) =>
				!used.has(source) &&
				rowIdentity(source.row).employeeId === identity.employeeId
		);
		if (byEmployee.length === 1) return byEmployee[0];
	}
	if (identity.name) {
		const byName = sources.filter(
			(source) =>
				!used.has(source) && rowIdentity(source.row).name === identity.name
		);
		if (byName.length === 1) return byName[0];
	}
	return undefined;
}

function findEntrySource(
	entry: Record<string, unknown>,
	index: number,
	localSources: WageSource[],
	allEntrySources: WageSource[],
	used: Set<WageSource>
): WageSource | undefined {
	const local = findWageSource(entry, index, localSources, used);
	if (local) return local;
	const identity = rowIdentity(entry);
	if (!identity.id) return undefined;
	return allEntrySources.find(
		(source) => !used.has(source) && rowIdentity(source.row).id === identity.id
	);
}

/**
 * Match one incoming top-level row to its stored source: a stored row, or —
 * when the client converted the month-grouped shape to annual rows — the
 * stored entry carrying the same stable id.
 */
function matchTopLevelSource(
	row: Record<string, unknown>,
	index: number,
	sources: WageSource[],
	allEntrySources: WageSource[],
	usedRows: Set<WageSource>,
	usedEntries: Set<WageSource>
): WageSource | undefined {
	const identity = rowIdentity(row);
	if (identity.id) {
		const byId = sources.find(
			(source) =>
				!usedRows.has(source) && rowIdentity(source.row).id === identity.id
		);
		if (byId) {
			usedRows.add(byId);
			return byId;
		}
		const byEntry = allEntrySources.find(
			(source) =>
				!usedEntries.has(source) && rowIdentity(source.row).id === identity.id
		);
		if (byEntry) {
			usedEntries.add(byEntry);
			return byEntry;
		}
	}
	const byRow = findWageSource(row, index, sources, usedRows);
	if (byRow) usedRows.add(byRow);
	return byRow;
}

function numericWageValue(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'string' && value.trim() !== '') return Number(value);
	return NaN;
}

function wageValuesEqual(a: unknown, b: unknown): boolean {
	const na = numericWageValue(a);
	const nb = numericWageValue(b);
	if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
	return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

function wageViolationForRow(
	row: Record<string, unknown>,
	wages: Record<string, unknown>
): SectionWriteFailure | null {
	for (const field of MANHOURS_WAGE_FIELDS) {
		if (!(field in row) || !isPresentWageValue(row[field])) continue;
		if (!(field in wages)) {
			return failure(
				'PROTECTED_FIELD',
				`"${field}" is a protected employee wage and cannot be set without payroll update permission`,
				field
			);
		}
		if (!wageValuesEqual(row[field], wages[field])) {
			return failure(
				'PROTECTED_FIELD',
				`"${field}" is a protected employee wage and cannot be changed without payroll update permission`,
				field
			);
		}
	}
	return null;
}

/**
 * The first wage a non-payroll actor is trying to set or change, compared
 * against the stored rows. Actors with `allowWageUpdate` (`payroll:update`)
 * may change wages freely and never reach a violation.
 */
export function findManhoursWageViolation(
	incomingValue: unknown,
	storedValue: unknown,
	options: { allowWageUpdate?: boolean } = {}
): SectionWriteFailure | null {
	if (options.allowWageUpdate) return null;
	const incoming = parseManhoursRows(incomingValue);
	if (!incoming) {
		return failure(
			'INVALID_VALUES',
			'project_manhours_list must be a JSON array of rows'
		);
	}
	const sources = wageSourcesOf(parseManhoursRows(storedValue) ?? []);
	const allEntries = sources.flatMap((source) => source.entries);
	const usedRows = new Set<WageSource>();
	const usedEntries = new Set<WageSource>();

	for (let index = 0; index < incoming.length; index += 1) {
		const row = asValueRecord(incoming[index]);
		if (!row) continue;
		const source = matchTopLevelSource(
			row,
			index,
			sources,
			allEntries,
			usedRows,
			usedEntries
		);
		const violation = wageViolationForRow(
			row,
			effectiveWages(source?.wages ?? {}, false)
		);
		if (violation) return violation;
		if (!Array.isArray(row.entries)) continue;
		const localEntries = source?.entries ?? [];
		for (let entryIndex = 0; entryIndex < row.entries.length; entryIndex += 1) {
			const entry = asValueRecord(row.entries[entryIndex]);
			if (!entry) continue;
			const entrySource = findEntrySource(
				entry,
				entryIndex,
				localEntries,
				allEntries,
				usedEntries
			);
			if (entrySource) usedEntries.add(entrySource);
			const entryViolation = wageViolationForRow(
				entry,
				effectiveWages(entrySource?.wages ?? {}, true)
			);
			if (entryViolation) return entryViolation;
		}
	}
	return null;
}

/**
 * Incoming manhours rows with every wage field they did not carry restored
 * from the matched stored row. Client rates, hours, and every other field
 * pass through exactly as sent.
 */
export function preserveManhoursWages(
	incomingValue: unknown,
	storedValue: unknown
): unknown[] {
	const incoming = parseManhoursRows(incomingValue) ?? [];
	const sources = wageSourcesOf(parseManhoursRows(storedValue) ?? []);
	const allEntries = sources.flatMap((source) => source.entries);
	const usedRows = new Set<WageSource>();
	const usedEntries = new Set<WageSource>();

	return incoming.map((value, index) => {
		const row = asValueRecord(value);
		if (!row) return value;
		const source = matchTopLevelSource(
			row,
			index,
			sources,
			allEntries,
			usedRows,
			usedEntries
		);
		const merged: Record<string, unknown> = { ...row };
		const wages = effectiveWages(source?.wages ?? {}, false);
		for (const [field, wage] of Object.entries(wages)) {
			if (!isPresentWageValue(merged[field])) merged[field] = wage;
		}
		if (Array.isArray(row.entries)) {
			const localEntries = source?.entries ?? [];
			merged.entries = row.entries.map((entryValue, entryIndex) => {
				const entry = asValueRecord(entryValue);
				if (!entry) return entryValue;
				const entrySource = findEntrySource(
					entry,
					entryIndex,
					localEntries,
					allEntries,
					usedEntries
				);
				if (entrySource) usedEntries.add(entrySource);
				const entryWages = effectiveWages(entrySource?.wages ?? {}, true);
				const mergedEntry: Record<string, unknown> = { ...entry };
				for (const [field, wage] of Object.entries(entryWages)) {
					if (!isPresentWageValue(mergedEntry[field])) {
						mergedEntry[field] = wage;
					}
				}
				return mergedEntry;
			});
		}
		return merged;
	});
}

export { COMMERCIAL_SECTION, COMMERCIAL_WRITE_COLUMNS };
