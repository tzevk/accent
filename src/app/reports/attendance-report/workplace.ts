/**
 * The one workplace the Attendance Report covers.
 *
 * Lives in its own module on purpose. It is read by the report's server data
 * source and by the client page, so it must import nothing — a constant here
 * that reached `@/utils/database` would pull mysql2 into the browser bundle,
 * which is exactly the shape of `data-source.ts` importing the database pool.
 * The page imports this file directly and stays type-only on `./data-source`.
 *
 * Matched against `employees.workplace`, trimmed and case-folded by
 * `selectPayrollRoster`, so "Mumbai", " mumbai " and "MUMBAI" all resolve.
 * Change this one string to retarget the report to another branch.
 */
export const REPORT_WORKPLACE = 'Mumbai';

/**
 * Serial number of the ATS head-office device, Accent's own.
 *
 * `attendance_logs` holds punches from every office on the Smart Office
 * server. An unmapped code on this device may be an Accent employee who still
 * needs linking, so the report names it. An unmapped code on any other device
 * belongs to another office and is left out.
 */
export const REPORT_DEVICE_SERIAL = '84E0F4293A531501';
