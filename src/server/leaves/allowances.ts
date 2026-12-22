/**
 * Admin-managed leave allowances per Leave Year (April to March).
 *
 * Paid Leave has a company-wide yearly allowance (`leave_types`). Earned Leave
 * has none: an Employee has only the days an administrator gives them. An
 * Employee's own total lives in `employee_leaves`, the ledger approvals debit.
 */
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { paidLeaveForYear } from '@/lib/leave-year';
import { LeaveConflict, lockLeaveEmployee } from '@/utils/leave-helpers';

type Row = Record<string, unknown>;

interface LeaveType {
	id: number;
	name: string;
	quota: number;
}

export interface LeaveAllowance {
	total: number;
	used: number;
	remaining: number;
}

export interface EmployeeLeaveAllowance {
	employee_id: number;
	employee_code: string;
	employee_name: string;
	paid: LeaveAllowance;
	earned: LeaveAllowance;
}

export interface EmployeeAllowanceInput {
	employeeId: number;
	/** Leave Year start: 2026 means Apr 2026–Mar 2027. */
	year: number;
	paidDays: number;
	earnedDays: number;
}

async function selectRows(db: PoolConnection, query: SQL): Promise<Row[]> {
	const [rows] = (await drizzle({ client: db }).execute(query)) as unknown as [
		Row[],
	];
	return rows;
}

async function loadTypes(
	db: PoolConnection
): Promise<{ paid: LeaveType; earned: LeaveType }> {
	const rows = await selectRows(
		db,
		sql`
			SELECT id, name, code, default_annual_quota
			FROM leave_types
			WHERE code IN ('PL', 'EL') AND isDelete = 0
		`
	);
	const find = (code: string): LeaveType => {
		const row = rows.find((candidate) => candidate.code === code);
		if (!row) {
			throw new LeaveConflict(
				409,
				'leave_type_missing',
				`Leave type ${code} is not configured.`
			);
		}
		return {
			id: Number(row.id),
			name: String(row.name),
			quota: Number(row.default_annual_quota),
		};
	};
	return { paid: find('PL'), earned: find('EL') };
}

function allowance(total: number, used: number): LeaveAllowance {
	return { total, used, remaining: Math.max(0, total - used) };
}

/** Allowances for every live Employee who has a user account. */
export async function listLeaveAllowances(
	db: PoolConnection,
	year: number
): Promise<{ paid_default: number; employees: EmployeeLeaveAllowance[] }> {
	const { paid, earned } = await loadTypes(db);
	const rows = await selectRows(
		db,
		sql`
			SELECT e.id, e.employee_id AS employee_code, e.first_name, e.last_name,
			       DATE_FORMAT(
			         COALESCE(e.joining_date, e.hire_date), '%Y-%m-%d'
			       ) AS joining_date,
			       pl.total_leaves AS paid_total,
			       COALESCE(pl.used_leaves, 0) AS paid_used,
			       COALESCE(el.total_leaves, ${earned.quota}) AS earned_total,
			       COALESCE(el.used_leaves, 0) AS earned_used
			FROM employees e
			LEFT JOIN employee_leaves pl
				ON pl.employee_id = e.id
				AND pl.leave_type_id = ${paid.id}
				AND pl.year = ${year}
			LEFT JOIN employee_leaves el
				ON el.employee_id = e.id
				AND el.leave_type_id = ${earned.id}
				AND el.year = ${year}
			WHERE e.isDelete = 0
				AND EXISTS (
					SELECT 1 FROM users u
					WHERE u.employee_id = e.id AND u.isDelete = 0
				)
			ORDER BY e.first_name ASC, e.last_name ASC, e.id ASC
		`
	);
	return {
		paid_default: paid.quota,
		employees: rows.map((row) => {
			const paidTotal =
				row.paid_total === null || row.paid_total === undefined
					? paidLeaveForYear(
							paid.quota,
							row.joining_date === null || row.joining_date === undefined
								? null
								: String(row.joining_date),
							year
						)
					: Number(row.paid_total);
			return {
				employee_id: Number(row.id),
				employee_code: String(row.employee_code ?? ''),
				employee_name: `${row.first_name ?? ''} ${row.last_name ?? ''}`.trim(),
				paid: allowance(paidTotal, Number(row.paid_used)),
				earned: allowance(Number(row.earned_total), Number(row.earned_used)),
			};
		}),
	};
}

/**
 * Set one Employee's Paid and Earned Leave totals for a Leave Year. The caller
 * owns the transaction. The shared Employee mutex serializes this write with
 * approvals that debit the same rows. A total never goes below the days used.
 */
export async function setEmployeeAllowance(
	db: PoolConnection,
	{ employeeId, year, paidDays, earnedDays }: EmployeeAllowanceInput
): Promise<void> {
	await lockLeaveEmployee(db, employeeId);
	const { paid, earned } = await loadTypes(db);
	const [employee] = await selectRows(
		db,
		sql`
			SELECT DATE_FORMAT(
			         COALESCE(joining_date, hire_date), '%Y-%m-%d'
			       ) AS joining_date
			FROM employees
			WHERE id = ${employeeId}
		`
	);
	const joiningDate =
		employee?.joining_date === null || employee?.joining_date === undefined
			? null
			: String(employee.joining_date);
	for (const [type, days] of [
		[paid, paidDays],
		[earned, earnedDays],
	] as const) {
		const [row] = await selectRows(
			db,
			sql`
				SELECT total_leaves, used_leaves
				FROM employee_leaves
				WHERE employee_id = ${employeeId}
					AND leave_type_id = ${type.id}
					AND year = ${year}
				FOR UPDATE
			`
		);
		// An unchanged total must not pin the Employee to today's default.
		const automatic =
			type.id === paid.id
				? paidLeaveForYear(type.quota, joiningDate, year)
				: type.quota;
		if (days === Number(row?.total_leaves ?? automatic)) continue;
		const used = Number(row?.used_leaves ?? 0);
		if (days < used) {
			throw new LeaveConflict(
				409,
				'allowance_below_used',
				`${type.name} cannot be less than the ${used} day(s) already used.`
			);
		}
		await drizzle({ client: db }).execute(sql`
			INSERT INTO employee_leaves
				(employee_id, leave_type_id, year, total_leaves, used_leaves)
			VALUES (${employeeId}, ${type.id}, ${year}, ${days}, 0)
			ON DUPLICATE KEY UPDATE total_leaves = VALUES(total_leaves)
		`);
	}
}

/**
 * The Paid Leave total for one Employee and Leave Year, as SQL. Someone who
 * joins during the year gets a share of the yearly days. Mirrors
 * `paidLeaveForYear`.
 */
function paidShare(days: number, year: SQL, joined: SQL): SQL {
	return sql`
		CASE
			WHEN ${joined} IS NULL
				OR ${joined} < STR_TO_DATE(CONCAT(${year}, '-04-01'), '%Y-%m-%d')
				THEN CAST(${days} AS DECIMAL(5,1))
			WHEN ${joined} >= STR_TO_DATE(CONCAT(${year} + 1, '-04-01'), '%Y-%m-%d')
				THEN 0
			ELSE ROUND(
				CAST(${days} AS DECIMAL(5,1))
				* (12 - TIMESTAMPDIFF(
					MONTH,
					STR_TO_DATE(CONCAT(${year}, '-04-01'), '%Y-%m-%d'),
					${joined}
				)) * 2 / 12
			) / 2
		END
	`;
}

/**
 * Change the company-wide Paid Leave allowance from `currentYear` onward.
 *
 * A ledger row copies the default when leave is first used, so rows that still
 * hold the old automatic total follow the change; otherwise people who had
 * already taken leave would keep a different allowance. The automatic total is
 * the Employee's share for that row's Leave Year, so a mid-year joiner moves
 * with it. A different total was set by an administrator and stays. The
 * previous year is recorded at the old automatic total first, so a late
 * approval for it does not use the new one.
 */
export async function setPaidLeaveDefault(
	db: PoolConnection,
	days: number,
	currentYear: number
): Promise<{ previous: number }> {
	const ddb = drizzle({ client: db });
	const [type] = await selectRows(
		db,
		sql`
			SELECT id, default_annual_quota
			FROM leave_types
			WHERE code = 'PL' AND isDelete = 0
			FOR UPDATE
		`
	);
	if (!type) {
		throw new LeaveConflict(
			409,
			'leave_type_missing',
			'Paid Leave is not configured.'
		);
	}
	const typeId = Number(type.id);
	const previous = Number(type.default_annual_quota);
	if (previous === days) return { previous };

	const joined = sql`COALESCE(e.joining_date, e.hire_date)`;
	await ddb.execute(sql`
		INSERT INTO employee_leaves
			(employee_id, leave_type_id, year, total_leaves, used_leaves)
		SELECT e.id, ${typeId}, ${currentYear - 1},
		       ${paidShare(previous, sql`${currentYear - 1}`, joined)}, 0
		FROM employees e
		WHERE e.isDelete = 0
		ON DUPLICATE KEY UPDATE total_leaves = employee_leaves.total_leaves
	`);
	await ddb.execute(sql`
		UPDATE employee_leaves el
		JOIN employees e ON e.id = el.employee_id AND e.isDelete = 0
		SET el.total_leaves = GREATEST(
			${paidShare(days, sql`el.year`, joined)},
			el.used_leaves
		)
		WHERE el.leave_type_id = ${typeId}
			AND el.year >= ${currentYear}
			AND el.total_leaves = ${paidShare(previous, sql`el.year`, joined)}
	`);
	await ddb.execute(sql`
		UPDATE leave_types
		SET default_annual_quota = ${days}
		WHERE id = ${typeId}
	`);
	return { previous };
}
