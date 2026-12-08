import { NextResponse } from 'next/server';
import { dbConnect, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { formatMonth } from '@/lib/format';
import { resolveScheduledDA, slipFigures } from '@/lib/payroll';
import {
	readSlipSalaryContexts,
	slipMatchesSalaryTypeFilter,
} from '@/lib/payroll-slip-salary';
import {
	payrollPeriod,
	findPayrollRun,
	isRunLocked,
	findAnyLockedRun,
	isSlipPublished,
	SLIP_RECORDED_SQL,
	runMonthDate,
} from '@/app/api/payroll/_lib/payroll-run';
import {
	PAYROLL_AUDIT_ACTION,
	PAYROLL_AUDIT_ENTITY,
	auditSnapshot,
	recordPayrollAudit,
} from '@/app/api/payroll/_lib/payroll-audit';
import {
	COMPANY_SHEET_INCLUDE,
	companySheetCurrentDate,
	loadCompanySheetProjection,
} from '@/app/api/payroll/_lib/company-sheet-projection';
import { loadSlipCorrections } from '@/server/payroll-corrections/store';
import {
	loadAdditionalSalaryLinesForSlips,
	releaseReopenedAdditionalSalaries,
} from '@/server/payroll-corrections/apply';

/**
 * GET - Fetch payroll slips
 * Query params:
 *  - month: Filter by month (YYYY-MM-01)
 *  - id: Filter by a single slip id (used by the Payroll Slip detail route)
 *  - employee_id: Filter by employee
 *  - payment_status: Filter by status (pending, processed, paid, hold)
 */
export async function GET(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let db;
	try {
		const { searchParams } = new URL(request.url);
		const month = searchParams.get('month');
		const slipId = searchParams.get('id');
		const employee_id = searchParams.get('employee_id');
		const payment_status = searchParams.get('payment_status');
		const salary_type = searchParams.get('salary_type');
		const includeCompanySheet =
			searchParams.get('include') === COMPANY_SHEET_INCLUDE;

		// The company-sheet projection is opt-in and month-scoped. Refuse a
		// missing or malformed month before touching the database, so an empty
		// month can never be mistaken for "no attendance". Ordinary listing
		// requests keep their existing month handling untouched.
		let companySheetMonth = null;
		if (includeCompanySheet) {
			const rawMonth = String(month ?? '').trim();
			if (!rawMonth) {
				return NextResponse.json(
					{
						success: false,
						error:
							'Month is required for include=company-sheet (format: YYYY-MM-01)',
					},
					{ status: 400 }
				);
			}
			const period = payrollPeriod(rawMonth);
			if (
				!period ||
				(rawMonth !== period.month && rawMonth !== period.month.slice(0, 7))
			) {
				return NextResponse.json(
					{
						success: false,
						error:
							'Invalid month format for include=company-sheet. Use YYYY-MM or YYYY-MM-01',
					},
					{ status: 400 }
				);
			}
			companySheetMonth = period.month;
		}

		// A company-sheet request lists the normalized month its projection
		// covers; ordinary requests keep passing the caller's value through.
		const listingMonth = companySheetMonth || month;

		db = await dbConnect();

		let query = `
      SELECT ps.*, 
             CONCAT(e.first_name, ' ', e.last_name) as employee_name, 
             e.employee_id as employee_code,
             e.department,
             e.grade as designation,
             e.position,
             e.joining_date
      FROM payroll_slips ps
      JOIN employees e ON e.id = ps.employee_id
      WHERE 1=1
    `;
		const params = [];

		if (listingMonth) {
			query += ` AND ps.month = ?`;
			params.push(listingMonth);
		}

		if (slipId) {
			query += ` AND ps.id = ?`;
			params.push(slipId);
		}

		if (employee_id) {
			query += ` AND ps.employee_id = ?`;
			params.push(employee_id);
		}

		if (payment_status) {
			query += ` AND ps.payment_status = ?`;
			params.push(payment_status);
		}

		// Salary Type is resolved from each slip's recorded/confirmed context
		// after the read, so a later Payroll/Contract change cannot move an
		// earlier slip between streams (see @/lib/payroll-slip-salary).
		query += ` ORDER BY ps.month DESC, e.first_name ASC`;

		const [rawRows] = await db.execute(query, params);

		// One context per slip. The listing no longer joins agreements, so a
		// second historical active agreement cannot multiply slips or totals.
		const contexts = await readSlipSalaryContexts(db, rawRows);
		let rows = rawRows.map((row, index) => ({
			...row,
			salary_context: contexts[index],
		}));

		if (salary_type === 'payroll' || salary_type === 'contract') {
			rows = rows.filter((row) =>
				slipMatchesSalaryTypeFilter(row.salary_context, salary_type)
			);
		}

		// Normalize BASIC/DA through the shared slip figures, so every reader of
		// this listing, the Payroll Slip document and the PDFs shows one set of
		// numbers for a slip — its own snapshot (ADR-0009).
		// A single-slip lookup knows its month only from the row it just fetched, and
		// must still resolve the scheduled DA the month listing would have used.
		// A DA lookup must never break the listing, so a failure reads as "no DA".
		const daMonth = listingMonth || rows[0]?.month || null;
		let scheduledDA = 0;
		if (daMonth) {
			try {
				scheduledDA = await resolveScheduledDA(db, daMonth);
			} catch (daErr) {
				console.log('DA fetch in slips route skipped:', daErr.message);
			}
		}

		const normalizedRows = rows.map((row) => {
			// The fallback chain lives in slipFigures so this listing, the on-screen
			// Payroll Slip and both PDF exports report the same numbers. Its only
			// profile input is this row's recorded/confirmed salary_context.
			const figures = slipFigures(row, { scheduledDA });

			return {
				...row,
				basic: figures.basic,
				da: figures.da,
				basic_plus_da_source: figures.basicPlusDa,
			};
		});

		// Corrections are shown on the published slip that caused them (#495).
		// One extra read for the listing; a draft slip simply has no corrections.
		const correctionsBySlip = await loadSlipCorrections(
			db,
			normalizedRows.map((row) => row.id)
		);
		const additionalSalariesBySlip = await loadAdditionalSalaryLinesForSlips(
			db,
			normalizedRows
		);
		const rowsWithCorrections = normalizedRows.map((row) => ({
			...row,
			corrections: correctionsBySlip.get(Number(row.id)) ?? [],
			additional_salaries: additionalSalariesBySlip.get(Number(row.id)) ?? [],
		}));

		// The opt-in projection reads only the returned Payroll Slips' Employees,
		// the selected month's Attendance Records and the month's active Holiday
		// Master rows. It never fetches a directory, per-row histories, or a row
		// set wider than the listing's. Source failures keep the money rows and
		// are reported as unavailable attendance instead of a failed request.
		const companySheet = includeCompanySheet
			? await loadCompanySheetProjection(db, {
					month: companySheetMonth,
					slips: rowsWithCorrections,
					currentDate: companySheetCurrentDate(),
				})
			: null;

		const data = companySheet
			? rowsWithCorrections.map((row) => ({
					...row,
					company_sheet: companySheet.rowsBySlipId.get(row.id) ?? null,
				}))
			: rowsWithCorrections;

		return NextResponse.json({
			success: true,
			data,
			// Month-level sources and issues; each row carries its own projection.
			...(companySheet ? { company_sheet: companySheet.meta } : {}),
		});
	} catch (error) {
		console.error('GET /api/payroll/slips error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to fetch payroll slips',
				details: error.message,
			},
			{ status: 500 }
		);
	} finally {
		if (db) db.release();
	}
}

/**
 * PUT - Update payroll slip payment status
 * Note: Other fields are immutable (snapshot history)
 */
export async function PUT(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.UPDATE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	let db;
	try {
		const { id, payment_status, payment_date, payment_reference, remarks } =
			await request.json();

		if (!id) {
			return NextResponse.json(
				{ success: false, error: 'ID is required' },
				{ status: 400 }
			);
		}

		db = await dbConnect();

		// Read the row before the write: the audit trail has to hold the payment
		// state this change displaced, not what the caller claims it was.
		const [priorRows] = await db.execute(
			`SELECT id, employee_id, month, payment_status, payment_date,
              payment_reference, remarks, submitted_at
         FROM payroll_slips
        WHERE id = ?
        LIMIT 1`,
			[id]
		);
		const slip = priorRows[0] || null;

		// Payment is recorded only against the published Payroll Slip (#494). A
		// draft is still provisional and stays private; a historical slip linked
		// to a finalized/paid run stays published without a submission timestamp.
		const markingPaid = payment_status === 'paid';
		let run = null;
		if (slip) {
			const period = payrollPeriod(slip.month);
			run = period ? await findPayrollRun(db, period) : null;
			if (!isSlipPublished(slip, run)) {
				return NextResponse.json(
					{
						success: false,
						error: `Cannot update Payroll Slip ${id}: it has not been submitted. Submit the Payroll Run before recording payment.`,
					},
					{ status: 409 }
				);
			}
		}

		// Marking a slip paid is a money movement, so the run must be complete.
		// A submitted slip in a `processing` month is recorded but not yet a
		// payable batch; the bulk action refuses for the same reason.
		if (slip && markingPaid) {
			if (!run || run.status !== 'finalized') {
				return NextResponse.json(
					{
						success: false,
						error: `Cannot mark Payroll Slip ${id} paid: the Payroll Run for ${formatMonth(
							slip.month
						)} is not complete. Submit every eligible slip first.`,
					},
					{ status: 409 }
				);
			}
		}

		// Only allow updating payment-related fields (slip data is immutable).
		//
		// Every column is COALESCEd and every binding is `?? null`, because BOTH
		// halves of that are load-bearing:
		//   - mysql2's execute() throws "Bind parameters must not contain
		//     undefined" on a single undefined binding, so an omitted field used to
		//     fail the whole request with a 500 instead of updating the rest.
		//   - the COALESCE is what makes an omitted field mean "leave it alone".
		//     Binding NULL without it would wipe a recorded payment_date every time
		//     someone only changed the status.
		// The admin Reports edit form is the only caller and sends exactly
		// { id, payment_status, remarks }.
		const [result] = await db.execute(
			`UPDATE payroll_slips ps
       SET ps.payment_status = COALESCE(?, ps.payment_status),
           ps.payment_date = COALESCE(?, ps.payment_date),
           ps.payment_reference = COALESCE(?, ps.payment_reference),
           ps.remarks = COALESCE(?, ps.remarks)
       WHERE ps.id = ?
         AND ${SLIP_RECORDED_SQL}${
						markingPaid
							? ` AND EXISTS (
                 SELECT 1 FROM payroll_runs r
                  WHERE r.month = MONTH(ps.month)
                    AND r.year = YEAR(ps.month)
                    AND r.run_number = 1 AND r.status = 'finalized'
               )`
							: ''
					}`,
			[
				payment_status ?? null,
				payment_date ?? null,
				payment_reference ?? null,
				remarks ?? null,
				id,
			]
		);

		// A submitted slip that no longer matches the guard lost a race with a
		// reopen or a concurrent payment; it did not change, so report that.
		if (slip && result.affectedRows === 0) {
			return NextResponse.json(
				{
					success: false,
					error: `Payroll Slip ${id} changed while its payment was being recorded. Refresh before retrying.`,
				},
				{ status: 409 }
			);
		}

		// A slip id that matched nothing changed nothing, so there is nobody to
		// attribute. Payment is tracked per slip, so this is the entry that says
		// who marked it paid and when.
		if (result.affectedRows > 0 && slip) {
			const period = payrollPeriod(slip.month);
			await recordPayrollAudit(db, {
				entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
				entityId: slip.id,
				action: PAYROLL_AUDIT_ACTION.UPDATE,
				employeeId: slip.employee_id,
				month: period ? period.monthNumber : null,
				year: period ? period.year : null,
				performedBy: authResult.user?.id,
				oldValues: auditSnapshot(slip),
				newValues: auditSnapshot({
					payment_status,
					payment_date,
					payment_reference,
					remarks,
				}),
			});
		}

		return NextResponse.json({
			success: true,
			message: 'Payroll slip updated successfully',
		});
	} catch (error) {
		console.error('PUT /api/payroll/slips error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to update payroll slip',
				details: error.message,
			},
			{ status: 500 }
		);
	} finally {
		if (db) db.release();
	}
}

/**
 * DELETE - Delete a payroll slip or all slips
 */
export async function DELETE(request) {
	// RBAC check
	const authResult = await ensurePermission(
		request,
		RESOURCES.PAYROLL,
		PERMISSIONS.DELETE
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	try {
		const { searchParams } = new URL(request.url);
		const id = searchParams.get('id');
		const all = searchParams.get('all');

		if (all !== 'true' && !id) {
			return NextResponse.json(
				{ success: false, error: 'ID is required' },
				{ status: 400 }
			);
		}

		// The delete, its reservation release, and its audit rows are one
		// transaction: a slip must never disappear while a reserved Additional
		// Salary line keeps pointing at nothing, and the audit row is the only
		// record left of the deleted figures.
		const outcome = await withTransaction(async (db) => {
			if (all === 'true') {
				// Deleting every slip would strip Payroll Slips out of finalized
				// months, leaving those runs' recorded totals permanently wrong —
				// and a finalized month cannot be regenerated until a reopen action
				// exists.
				const lockedRun = await findAnyLockedRun(db);
				if (lockedRun) {
					return {
						status: 409,
						body: {
							success: false,
							error: `Cannot delete all Payroll Slips: ${formatMonth(
								runMonthDate(lockedRun)
							)} is locked by its submitted Payroll Run.`,
						},
					};
				}

				// Read what is about to be erased and lock it against a concurrent
				// generate or draft edit. Once the rows are gone these reads are the
				// only record of what they held.
				const [doomed] = await db.execute(
					`SELECT id, employee_id, month, payment_status, payment_date, payment_reference
           FROM payroll_slips
           FOR UPDATE`
				);
				if (doomed.length === 0) {
					return {
						status: 200,
						body: {
							success: true,
							message: 'All payroll slips deleted successfully (0 records)',
						},
					};
				}

				// A Payroll Correction's source is RESTRICT and is paid evidence;
				// deleting it would either fail the DELETE or destroy the record a
				// correction points at. Refuse by name instead.
				const [corrections] = await db.execute(
					`SELECT DISTINCT c.payroll_slip_id
               FROM payroll_corrections c
               JOIN payroll_slips ps ON ps.id = c.payroll_slip_id
              ORDER BY c.payroll_slip_id`
				);
				if (corrections.length > 0) {
					return {
						status: 409,
						body: {
							success: false,
							error: `Cannot delete all Payroll Slips: ${corrections.length} ${
								corrections.length === 1 ? 'slip is' : 'slips are'
							} the recorded source of a Payroll Correction. That paid evidence must stay.`,
						},
					};
				}

				// Release every Additional Salary reservation/adjustment on these
				// slips before the DELETE, on the same connection.
				await releaseReopenedAdditionalSalaries(
					db,
					doomed.map((slip) => Number(slip.id))
				);

				const [result] = await db.execute('DELETE FROM payroll_slips');

				for (const slip of doomed) {
					const slipPeriod = payrollPeriod(slip.month);
					await recordPayrollAudit(db, {
						entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
						entityId: slip.id,
						action: PAYROLL_AUDIT_ACTION.DELETE,
						employeeId: slip.employee_id,
						month: slipPeriod ? slipPeriod.monthNumber : null,
						year: slipPeriod ? slipPeriod.year : null,
						performedBy: authResult.user?.id,
						oldValues: auditSnapshot(slip),
					});
				}

				return {
					status: 200,
					body: {
						success: true,
						message: `All payroll slips deleted successfully (${result.affectedRows} records)`,
					},
				};
			}

			// A slip in a finalized/paid/processing month is part of a submitted
			// run, so it cannot be removed — that is what makes the month's lock
			// mean anything.
			const [slips] = await db.execute(
				`SELECT id, employee_id, month, payment_status, payment_date, payment_reference
           FROM payroll_slips
          WHERE id = ?
          LIMIT 1
          FOR UPDATE`,
				[id]
			);
			if (!slips[0]) {
				return {
					status: 404,
					body: { success: false, error: 'Payroll slip not found' },
				};
			}

			const period = payrollPeriod(slips[0].month);
			const run = period ? await findPayrollRun(db, period) : null;
			if (isRunLocked(run)) {
				return {
					status: 409,
					body: {
						success: false,
						error: `Cannot delete this Payroll Slip: ${formatMonth(
							period.month
						)} is locked by its submitted Payroll Run.`,
					},
				};
			}

			// The source slip of a Payroll Correction is paid evidence: keep it.
			const [corrections] = await db.execute(
				`SELECT id FROM payroll_corrections
            WHERE payroll_slip_id = ?
            LIMIT 1`,
				[id]
			);
			if (corrections.length > 0) {
				return {
					status: 409,
					body: {
						success: false,
						error:
							'Cannot delete this Payroll Slip: it is the recorded source of a Payroll Correction. That paid evidence must stay.',
					},
				};
			}

			// Return this slip's reserved Additional Salary lines to the pending
			// queue before the row disappears, so a regenerated draft can price
			// them again instead of leaving an orphan reservation.
			await releaseReopenedAdditionalSalaries(db, [Number(slips[0].id)]);

			const [deleted] = await db.execute(
				'DELETE FROM payroll_slips WHERE id = ?',
				[id]
			);

			// The row read before the delete is the snapshot: it is all that is
			// left of a slip whose month's run was not locked.
			if (deleted.affectedRows > 0) {
				await recordPayrollAudit(db, {
					entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
					entityId: slips[0].id,
					action: PAYROLL_AUDIT_ACTION.DELETE,
					employeeId: slips[0].employee_id,
					month: period ? period.monthNumber : null,
					year: period ? period.year : null,
					performedBy: authResult.user?.id,
					oldValues: auditSnapshot(slips[0]),
				});
			}

			return {
				status: 200,
				body: {
					success: true,
					message: 'Payroll slip deleted successfully',
				},
			};
		});

		return NextResponse.json(outcome.body, { status: outcome.status });
	} catch (error) {
		console.error('DELETE /api/payroll/slips error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to delete payroll slip',
				details: error.message,
			},
			{ status: 500 }
		);
	}
}
