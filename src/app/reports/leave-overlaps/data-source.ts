/**
 * Pure grid logic for the Leave Overlaps report.
 *
 * One employee can never hold two intersecting pending/approved applications
 * (POST /api/leaves rejects that with 409), so a "leave overlap" always means
 * two or more *different* employees out on the same calendar date. Rejected
 * applications are never absence and never count.
 *
 * Date math is UTC-day based: leave dates arrive as 'YYYY-MM-DD' strings
 * (`dateStrings: true`) and every comparison is an inclusive day-number
 * intersection — half-day flags are ignored for the grid.
 *
 * Employees are keyed by the linked `users.employee_id` when present, so two
 * accounts for one person are not double-counted as an overlap. Legacy users
 * with no employee link fall back to their user id — never to a guessed match.
 */

import { isWeeklyOff } from '@/utils/weekly-off';

export const MIN_REPORT_YEAR = 2000;
export const MAX_REPORT_YEAR = 2100;

export interface OverlapApplication {
	id: number;
	user_id: number;
	/** `users.employee_id` (employees.id); null/absent for legacy unlinked users. */
	employee_id?: number | null;
	applicant_name: string | null;
	start_date: string;
	end_date: string;
	reason: string | null;
	status: string;
}

export type LeaveCellStatus = 'approved' | 'pending' | null;

export interface OverlapCell {
	status: LeaveCellStatus;
	overlapping: boolean;
}

export interface OverlapRow {
	/** `employee:<employee_id>` when linked, otherwise `user:<user_id>`. */
	identity: string;
	/** Linked employees.id; null for legacy unlinked users. */
	employeeId: number | null;
	/** Owning account (review metadata, never displayed). */
	userId: number;
	name: string;
	cells: OverlapCell[];
	total: number;
	reasons: string;
}

export interface OverlapDay {
	iso: string;
	day: number;
	weekday: string;
	/** Company weekly off (Sundays + 2nd/4th Saturdays), via the shared rule. */
	isWeeklyOff: boolean;
	overlapCount: number;
	overlapping: boolean;
}

export interface MonthGrid {
	year: number;
	/** 0-based month */
	month: number;
	days: OverlapDay[];
	rows: OverlapRow[];
}

const DAY_MS = 86_400_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Only live applications can collide. Rejected rows never count. */
export function eligibleForOverlap(status: string): boolean {
	return status === 'pending' || status === 'approved';
}

/** Clamps a report year to the calendar range the yearly fetch supports. */
export function normalizeYear(
	value: number,
	fallback: number = new Date().getFullYear()
): number {
	let year = Math.trunc(Number(value));
	if (!Number.isFinite(year) || year === 0) {
		year = Math.trunc(Number(fallback));
	}
	if (!Number.isFinite(year)) year = new Date().getFullYear();
	return Math.min(MAX_REPORT_YEAR, Math.max(MIN_REPORT_YEAR, year));
}

function parseDay(iso: string): number | null {
	const value = iso ?? '';
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
	if (!m) return null;
	const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	if (Number.isNaN(day)) return null;
	const dayNumber = Math.floor(day / DAY_MS);
	// Reject malformed calendar dates instead of letting Date.UTC roll them over.
	return dayToIso(dayNumber) === value.slice(0, 10) ? dayNumber : null;
}

function dayToIso(day: number): string {
	const d = new Date(day * DAY_MS);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function linkedEmployeeId(app: OverlapApplication): number | null {
	const id = Number(app.employee_id);
	return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Stable employee identity for a row: the linked employee when the account has
 * one, otherwise the legacy user-only fallback. Never matches by name.
 */
export function overlapIdentity(app: OverlapApplication): string {
	const employeeId = linkedEmployeeId(app);
	return employeeId === null ? `user:${app.user_id}` : `employee:${employeeId}`;
}

function displayName(apps: OverlapApplication[]): string {
	for (const app of apps) {
		const name = app.applicant_name?.trim();
		if (name) return name;
	}
	return `User #${apps[0]?.user_id ?? '?'}`;
}

/**
 * Builds one month grid: per-date overlap counts across distinct employees,
 * one merged row per employee present that month, totals clipped to the month.
 */
export function buildMonthGrid(
	year: number,
	month: number,
	applications: OverlapApplication[]
): MonthGrid {
	const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	const monthStart = Math.floor(Date.UTC(year, month, 1) / DAY_MS);
	const monthEnd = monthStart + daysInMonth - 1;

	const days: OverlapDay[] = [];
	for (let i = 0; i < daysInMonth; i += 1) {
		const dayNum = monthStart + i;
		const date = new Date(dayNum * DAY_MS);
		const dow = date.getUTCDay();
		const iso = dayToIso(dayNum);
		days.push({
			iso,
			day: i + 1,
			weekday: WEEKDAYS[dow] ?? '',
			isWeeklyOff: isWeeklyOff(iso),
			overlapCount: 0,
			overlapping: false,
		});
	}

	const live = applications.filter((app) => {
		if (!eligibleForOverlap(app.status)) return false;
		const start = parseDay(app.start_date);
		const end = parseDay(app.end_date);
		return (
			start !== null &&
			end !== null &&
			end >= start &&
			end >= monthStart &&
			start <= monthEnd
		);
	});

	// Distinct employees per day — one employee paints a day once even with
	// adjacent applications. Accounts linked to the same employees.id collapse
	// to one painter; legacy unlinked accounts fall back to their user id.
	const painters = days.map(() => new Set<string>());
	// ponytail: O(users × days) scan, yearly grids stay small; interval sweep if this ever scales
	for (const app of live) {
		const start = Math.max(parseDay(app.start_date) as number, monthStart);
		const end = Math.min(parseDay(app.end_date) as number, monthEnd);
		const identity = overlapIdentity(app);
		for (let d = start; d <= end; d += 1)
			painters[d - monthStart]?.add(identity);
	}
	for (let i = 0; i < days.length; i += 1) {
		const count = painters[i]?.size ?? 0;
		const day = days[i];
		if (day) {
			day.overlapCount = count;
			day.overlapping = count >= 2;
		}
	}

	const byIdentity = new Map<string, OverlapApplication[]>();
	for (const app of live) {
		const identity = overlapIdentity(app);
		const group = byIdentity.get(identity);
		if (group) group.push(app);
		else byIdentity.set(identity, [app]);
	}

	const rows: OverlapRow[] = [...byIdentity.entries()].map(
		([identity, apps]) => {
			const first = apps[0] as OverlapApplication;
			const cells: OverlapCell[] = days.map(() => ({
				status: null,
				overlapping: false,
			}));
			for (const app of apps) {
				const status = app.status as LeaveCellStatus;
				const start = Math.max(parseDay(app.start_date) as number, monthStart);
				const end = Math.min(parseDay(app.end_date) as number, monthEnd);
				for (let d = start; d <= end; d += 1) {
					const cell = cells[d - monthStart];
					if (!cell) continue;
					// Approved wins defensively; same-user overlap can't occur via API.
					if (cell.status === null || status === 'approved')
						cell.status = status;
					cell.overlapping = days[d - monthStart]?.overlapping ?? false;
				}
			}
			const reasons = [
				...new Set(apps.map((a) => (a.reason ?? '').trim()).filter(Boolean)),
			].join('; ');
			return {
				identity,
				employeeId: linkedEmployeeId(first),
				userId: first.user_id,
				name: displayName(apps),
				cells,
				total: cells.filter((c) => c.status !== null).length,
				reasons,
			};
		}
	);
	rows.sort(
		(a, b) =>
			a.name.localeCompare(b.name, 'en-IN') ||
			a.identity.localeCompare(b.identity)
	);

	return { year, month, days, rows };
}
