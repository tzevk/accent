import { NextResponse } from 'next/server';
import { drizzle } from 'drizzle-orm/mysql2';
import { sql } from 'drizzle-orm';
import { dbConnect, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { SANDWICH_LEAVE_CODES, isSandwichLeaveStatus } from '@/utils/sandwich';
import {
	allocateLeaveDates,
	lockLeaveEmployee,
	reverseLeaveBalances,
} from '@/utils/leave-helpers';
import { leaveYearOf } from '@/lib/leave-year';
import {
	buildAttendancePunchDays,
	overlayAttendanceRecordPunch,
} from '@/lib/attendance-record-punches';
import {
	approvedLegacyAttendanceDates,
	loadLeaveTypes,
	reconcileAttendanceSandwich,
} from '@/server/leaves/manual-sandwich';
import { refreshAttendanceSummaries } from '@/server/leaves/attendance-summary';

const ATTENDANCE_STATUSES = new Set([
	'P',
	'A',
	'HD',
	'WO',
	'H',
	'OT',
	...SANDWICH_LEAVE_CODES,
]);

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

class AttendanceRequestError extends Error {
	constructor(status, message) {
		super(message);
		this.name = 'AttendanceRequestError';
		this.status = status;
	}
}

class ProtectedAttendanceError extends Error {
	constructor(conflicts) {
		super(
			`${conflicts.length} protected attendance ${
				conflicts.length === 1 ? 'row was' : 'rows were'
			} changed and could not be overwritten`
		);
		this.name = 'ProtectedAttendanceError';
		this.status = 409;
		this.code = 'ATTENDANCE_PROTECTED_ROWS';
		this.conflicts = conflicts;
	}
}

function isValidDateKey(value) {
	if (!DATE_PATTERN.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00Z`);
	return (
		!Number.isNaN(parsed.getTime()) &&
		parsed.toISOString().slice(0, 10) === value
	);
}

function optionalNumber(value, field, index, { integer = false, max } = {}) {
	if (value === null || value === undefined || value === '') return 0;
	const number = Number(value);
	if (
		!Number.isFinite(number) ||
		number < 0 ||
		(max !== undefined && number > max) ||
		(integer && !Number.isInteger(number))
	) {
		throw new AttendanceRequestError(
			400,
			`Invalid ${field} on record ${index}`
		);
	}
	return number;
}

function parseFlag(value, field, index) {
	if (value === null || value === undefined || value === '') return 0;
	if (value === true || value === 1 || value === '1') return 1;
	if (value === false || value === 0 || value === '0') return 0;
	throw new AttendanceRequestError(400, `Invalid ${field} on record ${index}`);
}

function optionalTime(value, field, index) {
	if (value === null || value === undefined || value === '') return null;
	const text = typeof value === 'string' ? value.trim() : '';
	if (!TIME_PATTERN.test(text)) {
		throw new AttendanceRequestError(
			400,
			`Invalid ${field} on record ${index}`
		);
	}
	return text.length === 5 ? `${text}:00` : text;
}

function optionalRemarks(value, index) {
	if (value === null || value === undefined) return null;
	if (typeof value !== 'string') {
		throw new AttendanceRequestError(400, `Invalid remarks on record ${index}`);
	}
	if (value.length > 500) {
		throw new AttendanceRequestError(
			400,
			`Remarks too long on record ${index}`
		);
	}
	return value.trim() === '' ? null : value;
}

/**
 * Strict request rows: one record per Employee/date, a known status, bounded
 * numeric fields, and a real calendar date. Duplicate keys are rejected rather
 * than silently letting the last row win.
 */
function parseAttendanceRecords(raw) {
	if (!Array.isArray(raw)) {
		throw new AttendanceRequestError(
			400,
			'Attendance records array is required'
		);
	}
	const records = [];
	const seen = new Set();
	raw.forEach((row, index) => {
		if (row === null || typeof row !== 'object' || Array.isArray(row)) {
			throw new AttendanceRequestError(400, `Invalid record at index ${index}`);
		}
		const employeeId = Number(row.employee_id);
		if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
			throw new AttendanceRequestError(
				400,
				`Invalid employee_id on record ${index}`
			);
		}
		const attendanceDate =
			typeof row.attendance_date === 'string' ? row.attendance_date.trim() : '';
		if (!isValidDateKey(attendanceDate)) {
			throw new AttendanceRequestError(
				400,
				`Invalid attendance_date on record ${index}`
			);
		}
		const status =
			typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
		if (!ATTENDANCE_STATUSES.has(status)) {
			throw new AttendanceRequestError(
				400,
				`Invalid status on record ${index}`
			);
		}
		const key = `${employeeId}|${attendanceDate}`;
		if (seen.has(key)) {
			throw new AttendanceRequestError(
				400,
				`Duplicate attendance row for employee ${employeeId} on ${attendanceDate}`
			);
		}
		seen.add(key);
		records.push({
			employee_id: employeeId,
			attendance_date: attendanceDate,
			status,
			overtime_hours: optionalNumber(
				row.overtime_hours,
				'overtime_hours',
				index,
				{ max: 24 }
			),
			is_weekly_off: parseFlag(row.is_weekly_off, 'is_weekly_off', index),
			is_holiday: parseFlag(row.is_holiday, 'is_holiday', index),
			remarks: optionalRemarks(row.remarks, index),
			in_time: optionalTime(row.in_time, 'in_time', index),
			out_time: optionalTime(row.out_time, 'out_time', index),
			idle_time: optionalNumber(row.idle_time, 'idle_time', index, {
				integer: true,
				max: 1440,
			}),
		});
	});
	return records;
}

function resultRows(result) {
	if (Array.isArray(result)) {
		if (Array.isArray(result[0])) return result[0];
		return result;
	}
	if (result && typeof result === 'object' && 'rows' in result) {
		return Array.isArray(result.rows) ? result.rows : [];
	}
	return [];
}

function dbDate(value) {
	return String(value ?? '').slice(0, 10);
}

function timeKey(value) {
	return value === null || value === undefined ? '' : String(value).slice(0, 5);
}

function numberKey(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : 0;
}

function remarkKey(value) {
	return value === null || value === undefined ? '' : String(value).trim();
}

/** Whether a posted row would change anything the grid can author. */
function sameAttendanceRow(row, posted) {
	return (
		String(row.status ?? '')
			.trim()
			.toUpperCase() === posted.status &&
		numberKey(row.overtime_hours) === posted.overtime_hours &&
		numberKey(row.idle_time) === posted.idle_time &&
		timeKey(row.in_time) === timeKey(posted.in_time) &&
		timeKey(row.out_time) === timeKey(posted.out_time) &&
		remarkKey(row.remarks) === remarkKey(posted.remarks)
	);
}

/**
 * Protected application rows carry device-overlaid times and OT that the grid
 * echoes back but does not author. Status and remarks are the editable intent;
 * everything else is preserved and therefore not a conflict.
 */
function sameProtectedAttendanceRow(row, posted) {
	return (
		String(row.status ?? '')
			.trim()
			.toUpperCase() === posted.status &&
		remarkKey(row.remarks) === remarkKey(posted.remarks)
	);
}

/** Normal rows must also carry the canonical status-owned flags. */
function sameNormalAttendanceRow(row, posted) {
	if (!sameAttendanceRow(row, posted)) return false;
	const expectedWeeklyOff = posted.status === 'WO' ? 1 : posted.is_weekly_off;
	const expectedHoliday = posted.status === 'H' ? 1 : posted.is_holiday;
	return (
		numberKey(row.is_weekly_off) === expectedWeeklyOff &&
		numberKey(row.is_holiday) === expectedHoliday
	);
}

async function loadExistingAttendance(ddb, employeeIds, from, to) {
	const idList = sql.join(
		employeeIds.map((id) => sql`${id}`),
		sql`, `
	);
	const result = await ddb.execute(sql`
		SELECT id, employee_id, attendance_date, status, overtime_hours,
		       is_weekly_off, is_holiday, remarks, in_time, out_time,
		       idle_time, leave_days, leave_application_id,
		       sandwich_original_status, sandwich_leave_type_id,
		       sandwich_balance_days, manual_leave_type_id,
		       manual_balance_days
		  FROM employee_attendance
		 WHERE employee_id IN (${idList})
		   AND attendance_date BETWEEN ${from} AND ${to}
		 ORDER BY employee_id ASC, attendance_date ASC
	`);
	const rows = new Map();
	for (const row of resultRows(result)) {
		const employeeId = Number(row.employee_id);
		const date = dbDate(row.attendance_date);
		rows.set(`${employeeId}|${date}`, { ...row, employee_id: employeeId });
	}
	return rows;
}

async function upsertAttendance(ddb, record, preserveManualSandwich = false) {
	const leaveDays = isSandwichLeaveStatus(record.status) ? 1 : null;
	// WO/H statuses own their canonical flags; other statuses keep the
	// authored flag (OT on a Holiday, legacy calendar evidence). Derived
	// conversions skip this branch so their original flags stay intact.
	const isWeeklyOff = record.status === 'WO' ? 1 : record.is_weekly_off;
	const isHoliday = record.status === 'H' ? 1 : record.is_holiday;
	const manualTypeId = record.manual_leave_type_id ?? null;
	const manualBalanceDays = record.manual_balance_days ?? null;
	// Editing times/remarks on a still-derived conversion keeps that
	// conversion and its exact debit; only a status change replaces it.
	// A row with a durable application id stays untouched even if a racing
	// writer inserted it between the protected-row read and this upsert.
	const update = preserveManualSandwich
		? sql`status = IF(leave_application_id IS NULL, VALUES(status), status),
		  overtime_hours = IF(leave_application_id IS NULL, VALUES(overtime_hours), overtime_hours),
		  remarks = IF(leave_application_id IS NULL, VALUES(remarks), remarks),
		  in_time = IF(leave_application_id IS NULL, VALUES(in_time), in_time),
		  out_time = IF(leave_application_id IS NULL, VALUES(out_time), out_time),
		  idle_time = IF(leave_application_id IS NULL, VALUES(idle_time), idle_time),
		  updated_at = CURRENT_TIMESTAMP`
		: sql`status = IF(leave_application_id IS NULL, VALUES(status), status),
		  overtime_hours = IF(leave_application_id IS NULL, VALUES(overtime_hours), overtime_hours),
		  is_weekly_off = IF(leave_application_id IS NULL, VALUES(is_weekly_off), is_weekly_off),
		  is_holiday = IF(leave_application_id IS NULL, VALUES(is_holiday), is_holiday),
		  remarks = IF(leave_application_id IS NULL, VALUES(remarks), remarks),
		  in_time = IF(leave_application_id IS NULL, VALUES(in_time), in_time),
		  out_time = IF(leave_application_id IS NULL, VALUES(out_time), out_time),
		  idle_time = IF(leave_application_id IS NULL, VALUES(idle_time), idle_time),
		  leave_days = IF(leave_application_id IS NULL, VALUES(leave_days), leave_days),
		  manual_leave_type_id = IF(leave_application_id IS NULL, VALUES(manual_leave_type_id), manual_leave_type_id),
		  manual_balance_days = IF(leave_application_id IS NULL, VALUES(manual_balance_days), manual_balance_days),
		  sandwich_original_status = IF(leave_application_id IS NULL, NULL, sandwich_original_status),
		  sandwich_leave_type_id = IF(leave_application_id IS NULL, NULL, sandwich_leave_type_id),
		  sandwich_balance_days = IF(leave_application_id IS NULL, NULL, sandwich_balance_days),
		  updated_at = CURRENT_TIMESTAMP`;
	await ddb.execute(sql`
		INSERT INTO employee_attendance
		  (employee_id, attendance_date, status, overtime_hours,
		   is_weekly_off, is_holiday, remarks, in_time, out_time, idle_time,
		   leave_days, manual_leave_type_id, manual_balance_days)
		VALUES (${record.employee_id}, ${record.attendance_date}, ${record.status},
		        ${record.overtime_hours}, ${isWeeklyOff}, ${isHoliday},
		        ${record.remarks}, ${record.in_time}, ${record.out_time},
		        ${record.idle_time}, ${leaveDays}, ${manualTypeId},
		        ${manualBalanceDays})
		ON DUPLICATE KEY UPDATE ${update}
	`);
}

// GET - Fetch attendance records
export async function GET(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.EMPLOYEES,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let connection;
	try {
		const { searchParams } = new URL(request.url);
		const employeeId = searchParams.get('employee_id');
		const month = searchParams.get('month'); // Format: YYYY-MM
		const year = searchParams.get('year');
		const startDate = searchParams.get('start_date');

		const endDate = searchParams.get('end_date');

		connection = await dbConnect();

		let query = `
      SELECT 
        a.*,
        e.employee_id AS employee_code,
        e.first_name,
        e.last_name,
        e.department
      FROM employee_attendance a
      JOIN employees e ON a.employee_id = e.id
      WHERE 1=1
    `;
		const queryParams = [];

		if (employeeId) {
			query += ' AND a.employee_id = ?';
			queryParams.push(employeeId);
		}

		if (month) {
			query += ' AND DATE_FORMAT(a.attendance_date, "%Y-%m") = ?';
			queryParams.push(month);
		}

		if (year) {
			query += ' AND YEAR(a.attendance_date) = ?';
			queryParams.push(year);
		}

		if (startDate && endDate) {
			query += ' AND a.attendance_date BETWEEN ? AND ?';
			queryParams.push(startDate, endDate);
		}

		query += ' ORDER BY a.attendance_date DESC, e.employee_id ASC';

		const [records] = await connection.execute(query, queryParams);

		// Punch evidence (ADR-0007): mapped Smart Office punches for the
		// month, derived into per-day in/out + payable OT. Read-only — the
		// client prefills empty cells from punchDays and persists on save.
		let punchDays = {};
		if (month || employeeId) {
			try {
				const punchConditions = [];
				const punchParams = [];
				if (employeeId) {
					punchConditions.push('al.employee_id = ?');
					punchParams.push(employeeId);
				}
				if (month) {
					punchConditions.push("DATE_FORMAT(al.log_date, '%Y-%m') = ?");
					punchParams.push(month);
				}
				const [punchRows] = await connection.execute(
					`SELECT al.employee_id, al.log_date, al.direction
           FROM attendance_logs al
          WHERE al.employee_id IS NOT NULL
            AND ${punchConditions.join(' AND ')}
          ORDER BY al.log_date`,
					punchParams
				);
				punchDays = buildAttendancePunchDays(punchRows);
			} catch (punchError) {
				// attendance_logs may be empty/missing — grid stays manual.
				console.error('Error deriving punch days:', punchError);
			}
		}

		// Group by employee for summary
		const employeeSummary = {};
		records.forEach((record) => {
			if (!employeeSummary[record.employee_id]) {
				employeeSummary[record.employee_id] = {
					employee_id: record.employee_id,
					employee_code: record.employee_code,
					first_name: record.first_name,
					last_name: record.last_name,
					department: record.department,
					total_present: 0,
					total_absent: 0,
					total_leave: 0,
					total_overtime_hours: 0,
					total_weekly_off: 0,
					days: {},
				};
			}

			const dateKey = new Date(record.attendance_date)
				.toISOString()
				.split('T')[0];
			const punch = punchDays[record.employee_id]?.[dateKey];
			const day = overlayAttendanceRecordPunch(
				{
					status: record.status,
					overtime_hours: record.overtime_hours,
					is_weekly_off: record.is_weekly_off,
					is_holiday: record.is_holiday,
					remarks: record.remarks,
					in_time: record.in_time,
					out_time: record.out_time,
					idle_time: record.idle_time || 0,
					// Fractional leave evidence drives the shared payroll/grid
					// summary (paid .5 leave; unpaid HD + .5 counts as LWP .5).
					leave_days:
						record.leave_days === null || record.leave_days === undefined
							? null
							: Number(record.leave_days),
				},
				punch
			);
			employeeSummary[record.employee_id].days[dateKey] = day;

			// Update totals
			if (record.status === 'P')
				employeeSummary[record.employee_id].total_present++;
			if (record.status === 'A')
				employeeSummary[record.employee_id].total_absent++;
			if (record.status === 'PL')
				employeeSummary[record.employee_id].total_leave++;
			if (record.status === 'WO')
				employeeSummary[record.employee_id].total_weekly_off++;
			employeeSummary[record.employee_id].total_overtime_hours += parseFloat(
				record.overtime_hours || 0
			);
		});

		return NextResponse.json({
			success: true,
			records,
			summary: Object.values(employeeSummary),
			punchDays,
		});
	} catch (error) {
		console.error('Error fetching attendance:', error);
		return NextResponse.json(
			{ error: error.message || 'Failed to fetch attendance' },
			{ status: 500 }
		);
	} finally {
		if (connection) connection.release();
	}
}

// POST - Save/Update attendance records (bulk)
export async function POST(request) {
	// RBAC check
	const authResultPost = await ensurePermission(
		request,
		RESOURCES.EMPLOYEES,
		PERMISSIONS.UPDATE
	);
	if (authResultPost instanceof Response) return authResultPost;
	if (!authResultPost.authorized) return authResultPost.response;

	let body;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
	}

	let records;
	try {
		records = parseAttendanceRecords(body?.attendance_records);
	} catch (error) {
		if (error instanceof AttendanceRequestError) {
			return NextResponse.json(
				{ error: error.message },
				{ status: error.status }
			);
		}
		throw error;
	}

	if (records.length === 0) {
		return NextResponse.json({
			success: true,
			message: 'No records to save',
			successCount: 0,
			errorCount: 0,
			sandwichConverted: [],
			sandwichReversed: [],
			leaveOverBalance: [],
		});
	}

	const byEmployee = new Map();
	const allDates = [];
	for (const record of records) {
		if (!byEmployee.has(record.employee_id)) {
			byEmployee.set(record.employee_id, []);
		}
		byEmployee.get(record.employee_id).push(record);
		allDates.push(record.attendance_date);
	}
	const employeeIds = [...byEmployee.keys()].sort((a, b) => a - b);
	const rangeStart = [...allDates].sort()[0];
	const rangeEnd = [...allDates].sort().at(-1);

	try {
		const outcome = await withTransaction(
			async (db) => {
				const ddb = drizzle({ client: db });

				// Shared Employee mutex: one canonical order for every writer.
				for (const employeeId of employeeIds) {
					await lockLeaveEmployee(db, employeeId);
				}

				const existing = await loadExistingAttendance(
					ddb,
					employeeIds,
					rangeStart,
					rangeEnd
				);

				const legacyProtected = new Set();
				const existingByEmployee = new Map();
				for (const row of existing.values()) {
					const employeeId = Number(row.employee_id);
					if (!existingByEmployee.has(employeeId)) {
						existingByEmployee.set(employeeId, []);
					}
					existingByEmployee.get(employeeId).push(row);
				}
				for (const employeeId of employeeIds) {
					const dates = await approvedLegacyAttendanceDates(
						db,
						employeeId,
						existingByEmployee.get(employeeId) ?? []
					);
					for (const date of dates) {
						legacyProtected.add(`${employeeId}|${date}`);
					}
				}

				const conflicts = [];
				const writes = [];
				const routeReversals = [];
				const manualReversals = [];
				for (const posted of records) {
					const key = `${posted.employee_id}|${posted.attendance_date}`;
					const row = existing.get(key);
					const existingStatus = String(row?.status ?? '')
						.trim()
						.toUpperCase();
					if (!row) {
						writes.push({
							...posted,
							existingRow: null,
							statusChanged: true,
						});
						continue;
					}
					const applicationOwned = row.leave_application_id != null;
					const legacyOwned = legacyProtected.has(key);
					if (applicationOwned || legacyOwned) {
						if (!sameProtectedAttendanceRow(row, posted)) {
							conflicts.push({
								employee_id: posted.employee_id,
								attendance_date: posted.attendance_date,
								reason: applicationOwned
									? 'leave-application'
									: 'legacy-leave-application',
								current_status: row.status,
								attempted_status: posted.status,
							});
						}
						continue;
					}
					const originalStatus = String(row.sandwich_original_status ?? '')
						.trim()
						.toUpperCase();
					const derivedTypeId = Number(row.sandwich_leave_type_id);
					const invalidDebit =
						row.sandwich_leave_type_id != null &&
						numberKey(row.sandwich_balance_days) > 0 &&
						(!Number.isSafeInteger(derivedTypeId) || derivedTypeId <= 0);
					const strayProvenance =
						row.sandwich_leave_type_id == null &&
						(row.sandwich_original_status != null ||
							row.sandwich_balance_days != null);
					if (
						strayProvenance ||
						invalidDebit ||
						(row.sandwich_leave_type_id != null &&
							originalStatus !== 'WO' &&
							originalStatus !== 'H')
					) {
						conflicts.push({
							employee_id: posted.employee_id,
							attendance_date: posted.attendance_date,
							reason: 'manual-sandwich-provenance',
							current_status: row.status,
							attempted_status: posted.status,
						});
						continue;
					}
					if (row.sandwich_leave_type_id != null) {
						if (sameAttendanceRow(row, posted)) continue;
						if (existingStatus === posted.status) {
							writes.push({
								...posted,
								preserveManualSandwich: true,
								existingRow: row,
								statusChanged: false,
							});
							continue;
						}
						routeReversals.push(row);
						writes.push({ ...posted, existingRow: row, statusChanged: true });
						continue;
					}
					if (sameNormalAttendanceRow(row, posted)) continue;
					writes.push({
						...posted,
						existingRow: row,
						statusChanged: existingStatus !== posted.status,
					});
				}

				if (conflicts.length > 0) {
					throw new ProtectedAttendanceError(conflicts);
				}

				for (const write of writes) {
					if (write.preserveManualSandwich) continue;
					const row = write.existingRow;
					if (!write.statusChanged) {
						// An unchanged status keeps the row exactly as stored,
						// including any manual leave debit recorded earlier.
						write.status = row.status;
						write.manual_leave_type_id = row.manual_leave_type_id ?? null;
						write.manual_balance_days = row.manual_balance_days ?? null;
						continue;
					}
					const manualTypeId = Number(row?.manual_leave_type_id);
					const manualDays = numberKey(row?.manual_balance_days);
					if (
						manualDays > 0 &&
						Number.isSafeInteger(manualTypeId) &&
						manualTypeId > 0
					) {
						manualReversals.push({
							row,
							leaveTypeId: manualTypeId,
							days: manualDays,
						});
					}
					// Casual and Sick Leave are retired. Recorded days stay
					// readable and editable, but no day can newly become one.
					if (write.status === 'CL' || write.status === 'SL') {
						throw new AttendanceRequestError(
							400,
							`Casual and Sick Leave can no longer be marked (${write.attendance_date}). Use Paid Leave (PL) or Earned Leave (EL).`
						);
					}
					write.manual_leave_type_id = null;
					write.manual_balance_days = null;
					if (write.status === 'PL' || write.status === 'EL') {
						write.chargeCode = write.status;
					}
				}

				const sandwichReversed = [];
				for (const row of routeReversals.sort((a, b) =>
					dbDate(a.attendance_date) < dbDate(b.attendance_date) ? -1 : 1
				)) {
					const leaveTypeId = Number(row.sandwich_leave_type_id);
					const balanceDays = numberKey(row.sandwich_balance_days);
					if (balanceDays > 0 && Number.isSafeInteger(leaveTypeId)) {
						await reverseLeaveBalances(db, Number(row.employee_id), [
							{
								leave_type_id: leaveTypeId,
								year: leaveYearOf(dbDate(row.attendance_date)),
								days: balanceDays,
							},
						]);
					}
					sandwichReversed.push({
						employee_id: Number(row.employee_id),
						attendance_date: dbDate(row.attendance_date),
						from: String(row.status ?? '').toUpperCase(),
						to: String(row.sandwich_original_status ?? '').toUpperCase(),
					});
				}

				for (const reversal of manualReversals) {
					await reverseLeaveBalances(db, Number(reversal.row.employee_id), [
						{
							leave_type_id: reversal.leaveTypeId,
							year: leaveYearOf(dbDate(reversal.row.attendance_date)),
							days: reversal.days,
						},
					]);
				}

				const leaveOverBalance = [];
				const chargeWrites = writes.filter((write) => write.chargeCode);
				if (chargeWrites.length > 0) {
					const leaveTypes = await loadLeaveTypes(db);
					const chargesByEmployee = new Map();
					for (const write of chargeWrites) {
						if (!chargesByEmployee.has(write.employee_id)) {
							chargesByEmployee.set(write.employee_id, new Map());
						}
						const byCode = chargesByEmployee.get(write.employee_id);
						if (!byCode.has(write.chargeCode)) byCode.set(write.chargeCode, []);
						byCode.get(write.chargeCode).push(write);
					}
					for (const employeeId of employeeIds) {
						const byCode = chargesByEmployee.get(employeeId);
						if (!byCode) continue;
						for (const code of ['PL', 'EL']) {
							const entries = byCode.get(code);
							if (!entries || entries.length === 0) continue;
							const type = leaveTypes.get(code);
							if (!type) {
								throw new AttendanceRequestError(
									409,
									`${code} leave type is not configured, so this leave cannot be saved.`
								);
							}
							entries.sort((a, b) =>
								a.attendance_date < b.attendance_date
									? -1
									: a.attendance_date > b.attendance_date
										? 1
										: 0
							);
							const allocation = await allocateLeaveDates(
								db,
								employeeId,
								{
									leave_type_id: type.id,
									code: type.code,
									is_paid: type.is_paid,
									requires_balance: type.requires_balance,
									default_annual_quota: type.default_annual_quota,
								},
								entries.map((write) => ({
									date: write.attendance_date,
									days: 1,
								}))
							);
							const dayByDate = new Map(
								allocation.days.map((day) => [dbDate(day.date), day])
							);
							for (const write of entries) {
								const day = dayByDate.get(write.attendance_date);
								if (!day) {
									throw new Error(
										`Leave allocation did not return ${write.attendance_date}`
									);
								}
								const status = String(day.status ?? '')
									.trim()
									.toUpperCase();
								if (!status) {
									throw new Error(
										`Leave allocation returned no status for ${write.attendance_date}`
									);
								}
								const balanceDays =
									Math.round(numberKey(day.balanceDays) * 2) / 2;
								write.status = status;
								if (balanceDays > 0) {
									write.manual_leave_type_id = type.id;
									write.manual_balance_days = balanceDays;
								} else {
									write.manual_leave_type_id = null;
									write.manual_balance_days = null;
								}
								if (!day.paid) {
									leaveOverBalance.push({
										employee_id: write.employee_id,
										attendance_date: write.attendance_date,
										requested: code,
										saved: status,
									});
								}
							}
						}
					}
				}

				for (const posted of writes) {
					await upsertAttendance(
						ddb,
						posted,
						posted.preserveManualSandwich === true
					);
				}

				const sandwichConverted = [];
				const summaryDates = new Map();
				const addSummaryDate = (employeeId, date) => {
					if (!summaryDates.has(employeeId)) {
						summaryDates.set(employeeId, new Set());
					}
					summaryDates.get(employeeId).add(date);
				};
				for (const posted of records) {
					addSummaryDate(posted.employee_id, posted.attendance_date);
				}

				for (const employeeId of employeeIds) {
					const employeeRecords = byEmployee.get(employeeId);
					const reconciled = await reconcileAttendanceSandwich(
						db,
						employeeId,
						employeeRecords.map((record) => record.attendance_date)
					);
					sandwichConverted.push(...reconciled.converted);
					sandwichReversed.push(...reconciled.reversed);
					for (const date of reconciled.touchedDates) {
						addSummaryDate(employeeId, date);
					}
				}

				for (const [employeeId, dates] of summaryDates) {
					await refreshAttendanceSummaries(db, employeeId, [...dates].sort());
				}

				return {
					sandwichConverted,
					sandwichReversed,
					leaveOverBalance,
				};
			},
			{ isolation: 'READ COMMITTED' }
		);

		return NextResponse.json({
			success: true,
			message: `Attendance saved: ${records.length} records processed`,
			successCount: records.length,
			errorCount: 0,
			sandwichConverted: outcome.sandwichConverted,
			sandwichReversed: outcome.sandwichReversed,
			leaveOverBalance: outcome.leaveOverBalance,
		});
	} catch (error) {
		if (error instanceof ProtectedAttendanceError) {
			return NextResponse.json(
				{
					error: error.message,
					code: error.code,
					conflictCount: error.conflicts.length,
					conflicts: error.conflicts,
				},
				{ status: error.status }
			);
		}
		if (error instanceof AttendanceRequestError) {
			return NextResponse.json(
				{ error: error.message },
				{ status: error.status }
			);
		}
		const status = Number(error?.status);
		if (status === 409) {
			return NextResponse.json(
				{
					error: error.message || 'Attendance conflicts with a leave record',
					code: error.code || 'ATTENDANCE_CONFLICT',
				},
				{ status: 409 }
			);
		}
		console.error('Error saving attendance:', error);
		return NextResponse.json(
			{ error: error.message || 'Failed to save attendance' },
			{ status: 500 }
		);
	}
}
