/**
 * GET /api/holiday-calendar
 *
 * The company holiday calendar the My Project Activities grid marks days with.
 * Every signed-in account may read it; nothing here is admin configuration.
 *
 * `data` is every ACTIVE, NON-OPTIONAL `holiday_master` row, oldest first:
 * `{ date: 'YYYY-MM-DD', name }`. A NULL `is_optional` counts as non-optional,
 * matching how leave, attendance and payroll read the same table. Weekly offs
 * are deliberately absent — they come from the shared predicate in
 * `@/utils/weekly-off`, so working Saturdays (1st/3rd/5th) get no marker.
 *
 * Presentational only: the grid draws a marker row per entry. The route never
 * writes and exposes no totals, count, paging, or search — the calendar is
 * small enough to send whole.
 */

import { NextResponse } from 'next/server';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { getCurrentUser } from '@/utils/api-permissions';
import { dbConnect } from '@/utils/database';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export interface HolidayCalendarEntry {
	/** Calendar date, `YYYY-MM-DD`. */
	date: string;
	/** Display name from `holiday_master.name`. */
	name: string;
}

export interface HolidayCalendarResponse {
	success: true;
	data: HolidayCalendarEntry[];
}

/** One `holiday_master` row exactly as the driver hands it back. */
type HolidayRow = RowDataPacket & {
	date?: unknown;
	name?: unknown;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalize a DATE column to `YYYY-MM-DD`.
 *
 * The pool runs with `dateStrings: true` and the query already `DATE_FORMAT`s
 * the column, so the value is normally the string itself. A Date or a
 * timestamp-shaped string is still accepted so a driver/query change cannot
 * shift a marker into a broken key; anything unrecognizable is dropped.
 */
function dateOnly(value: unknown): string | null {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime())
			? null
			: value.toISOString().slice(0, 10);
	}
	if (typeof value !== 'string') return null;
	const text = value.trim();
	if (DATE_ONLY.test(text)) return text;
	const leading = text.slice(0, 10);
	return DATE_ONLY.test(leading) ? leading : null;
}

function holidayName(value: unknown): string {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export async function GET(request: Request) {
	const user = await getCurrentUser(request);
	if (!user) {
		return NextResponse.json(
			{ success: false, error: 'Unauthorized' },
			{ status: 401 }
		);
	}

	let db: PoolConnection | undefined;
	try {
		const connection = await dbConnect();
		db = connection;

		const [rows] = await connection.execute(
			`SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date, name
			 FROM holiday_master
			 WHERE is_active = 1 AND COALESCE(is_optional, 0) = 0
			 ORDER BY date ASC`
		);

		const data: HolidayCalendarEntry[] = [];
		for (const row of rows as HolidayRow[]) {
			const date = dateOnly(row.date);
			if (!date) continue;
			data.push({ date, name: holidayName(row.name) });
		}

		return NextResponse.json({
			success: true,
			data,
		} satisfies HolidayCalendarResponse);
	} catch (error: unknown) {
		console.error('Error fetching holiday calendar:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to fetch holiday calendar' },
			{ status: 500 }
		);
	} finally {
		if (db) await db.release();
	}
}
