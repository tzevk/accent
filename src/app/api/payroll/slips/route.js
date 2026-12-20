import { NextResponse } from 'next/server';
import { dbConnect, withTransaction } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { formatMonth } from '@/lib/format';
import {
	reconciledSlipFields,
	recordedSlipComponents,
	resolveScheduledDA,
	slipFigures,
} from '@/lib/payroll';
import {
	readSlipSalaryContexts,
	slipMatchesSalaryTypeFilter,
} from '@/lib/payroll-slip-salary';
import {
	payrollPeriod,
	findPayrollRun,
	isRunLocked,
	findAnyLockedRun,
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
import { hasDeputationStamp } from '@/lib/payroll-deputation';
import {
	detachConsumedFrappePayrollCorrections,
	loadFrappePayrollCorrectionSourceSlipIds,
} from '@/server/payroll/frappe-corrections';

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
			// The stored PT/totals and the signed adjustment line reconcile
			// here, once (#513): the row downstream readers show — dashboard,
			// slip document, reports — carries the same figures the PDFs and
			// Excel export print. Stored columns are untouched.
			const components = recordedSlipComponents(row, { figures });

			return {
				...row,
				basic: figures.basic,
				da: figures.da,
				basic_plus_da_source: figures.basicPlusDa,
				...reconciledSlipFields(components),
			};
		});

		// The opt-in projection reads only the returned Payroll Slips' Employees,
		// the selected month's Attendance Records and the month's active Holiday
		// Master rows. It never fetches a directory, per-row histories, or a row
		// set wider than the listing's. Source failures keep the money rows and
		// are reported as unavailable attendance instead of a failed request.
		const companySheet = includeCompanySheet
			? await loadCompanySheetProjection(db, {
					month: companySheetMonth,
					slips: normalizedRows,
					currentDate: companySheetCurrentDate(),
				})
			: null;

		const data = companySheet
			? normalizedRows.map((row) => ({
					...row,
					company_sheet: companySheet.rowsBySlipId.get(row.id) ?? null,
				}))
			: normalizedRows;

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

/** Payment statuses a slip may carry; anything else is refused (#514). */
const PAYMENT_STATUSES = ['pending', 'processed', 'paid', 'hold'];

/** `YYYY-MM-DD` that is a real calendar date, or null when it is not. */
function paymentDateOrNull(value) {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const [date] = match;
	const parsed = new Date(`${date}T00:00:00Z`);
	return Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== date
		? null
		: date;
}

/** A DATE column as `YYYY-MM-DD`, or '' when it was never set. */
function dateOnly(value) {
	if (value == null) return '';
	const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
	return match ? match[1] : '';
}

/**
 * PUT - Update payroll slip payment fields (individual dated payment, #514)
 * Note: Other fields are immutable (snapshot history)
 *
 * The write runs in one transaction holding the month's Payroll Run row lock
 * (`FOR UPDATE`), then the slip row lock, so it serialises with Finalize,
 * Reopen and the bulk mark-paid batch. Safeguards:
 *  - an unknown payment status or an unreal payment date is refused (400)
 *    before any write;
 *  - a slip may become (or stay) `paid` only while its Payroll Run is locked
 *    (finalized/paid) — payment belongs to a locked month, exactly like the
 *    bulk batch (409 `payroll_run_not_finalized`);
 *  - a paid slip cannot return to an unpaid status (409 `payroll_slip_paid`):
 *    once money is recorded as paid, the month stays locked and corrections
 *    flow as traced adjustments (#515), never by un-paying history;
 *  - a paid regular slip also refuses a changed payment date or reference
 *    (409 `payroll_slip_paid`); an identical re-supply and remarks-only edit
 *    stay allowed;
 *  - a slip whose locked calculation snapshot carries a deputation stamp
 *    (#520, ADR 0041) refuses the regular paid status (409
 *    `payroll_deputation_slip`): deputation money moves only through the
 *    separate payout gated on client receipt (#522). Once such a slip is
 *    paid, this endpoint refuses changes to its payment metadata too —
 *    what the payout recorded stands. Non-paid edits to an unpaid
 *    deputation slip, and every edit to a regular slip, keep the behaviour
 *    above.
 * A payment with no supplied or recorded date is dated with the action date,
 * so every paid slip carries a real payment date.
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

	try {
		const { id, payment_status, payment_date, payment_reference, remarks } =
			await request.json().catch(() => ({}));

		if (!id) {
			return NextResponse.json(
				{ success: false, error: 'ID is required' },
				{ status: 400 }
			);
		}

		// Shape refusals happen before any database work (#514).
		const hasStatus =
			payment_status !== undefined &&
			payment_status !== null &&
			payment_status !== '';
		if (hasStatus && !PAYMENT_STATUSES.includes(payment_status)) {
			return NextResponse.json(
				{
					success: false,
					code: 'invalid_payment_status',
					error: `Invalid payment status "${payment_status}" — expected one of ${PAYMENT_STATUSES.join(', ')}.`,
				},
				{ status: 400 }
			);
		}
		const hasDate =
			payment_date !== undefined &&
			payment_date !== null &&
			String(payment_date).trim() !== '';
		const requestedDate = hasDate ? paymentDateOrNull(payment_date) : null;
		if (hasDate && !requestedDate) {
			return NextResponse.json(
				{
					success: false,
					code: 'invalid_payment_date',
					error:
						'A payment date must be a real calendar date (format: YYYY-MM-DD).',
				},
				{ status: 400 }
			);
		}

		const outcome = await withTransaction(async (db) => {
			// Read the row before the write: the audit trail has to hold the payment
			// state this change displaced, not what the caller claims it was.
			const [priorRows] = await db.execute(
				`SELECT id, employee_id, month, payment_status, payment_date,
              payment_reference, remarks, calculation_snapshot
         FROM payroll_slips
        WHERE id = ?
        LIMIT 1`,
				[id]
			);
			const slip = priorRows[0] || null;

			// A slip id that matched nothing changed nothing: keep the
			// established no-op success contract, with no audit entry.
			if (!slip) {
				return {
					status: 200,
					body: {
						success: true,
						message: 'Payroll slip updated successfully',
					},
				};
			}

			const period = payrollPeriod(slip.month);
			// Lock order matches Finalize/Reopen: run row first, then the slip.
			const run = period
				? await findPayrollRun(db, period, { forUpdate: true })
				: null;
			const [lockedRows] = await db.execute(
				`SELECT id, employee_id, month, payment_status, payment_date,
              payment_reference, remarks, calculation_snapshot
         FROM payroll_slips
        WHERE id = ?
        LIMIT 1 FOR UPDATE`,
				[id]
			);
			const current = lockedRows[0] || slip;

			// Deputation provenance is read from the locked row, never the
			// unlocked first read: the stamp that decides which payment path
			// owns this slip is the one recorded when the lock was taken
			// (#520). Absence of the stamp — every legacy slip — is regular.
			if (hasDeputationStamp(current.calculation_snapshot)) {
				const alreadyPaid = current.payment_status === 'paid';
				// A change is a supplied value that differs from what the
				// locked row holds; re-supplying the recorded value (or
				// supplying nothing) changes nothing and stays a no-op.
				const metadataChanged =
					(hasStatus && payment_status !== current.payment_status) ||
					(hasDate && requestedDate !== dateOnly(current.payment_date)) ||
					(payment_reference != null &&
						String(payment_reference) !==
							String(current.payment_reference ?? '')) ||
					(remarks != null &&
						String(remarks) !== String(current.remarks ?? ''));
				if (alreadyPaid && metadataChanged) {
					return {
						status: 409,
						body: {
							success: false,
							code: 'payroll_deputation_slip',
							error:
								'A paid deputation Payroll Slip cannot be changed through regular payroll payment — its payment was recorded through the separate deputation payout.',
						},
					};
				}
				if (!alreadyPaid && hasStatus && payment_status === 'paid') {
					return {
						status: 409,
						body: {
							success: false,
							code: 'payroll_deputation_slip',
							error:
								'Cannot mark a deputation Payroll Slip paid through regular payroll payment — deputation payout is recorded separately once the client payment is confirmed.',
						},
					};
				}
			}

			if (current.payment_status === 'paid') {
				if (hasStatus && payment_status !== 'paid') {
					return {
						status: 409,
						body: {
							success: false,
							code: 'payroll_slip_paid',
							error:
								'A paid Payroll Slip cannot return to unpaid — corrections to a paid slip are recorded as adjustments in a later month.',
						},
					};
				}
				const dateChanged =
					hasDate && requestedDate !== dateOnly(current.payment_date);
				const referenceChanged =
					payment_reference != null &&
					String(payment_reference) !== String(current.payment_reference ?? '');
				if (dateChanged || referenceChanged) {
					return {
						status: 409,
						body: {
							success: false,
							code: 'payroll_slip_paid',
							error:
								'A paid Payroll Slip cannot change its payment date or reference — corrections to a paid slip are recorded as adjustments in a later month.',
						},
					};
				}
			}

			const nextStatus = hasStatus ? payment_status : current.payment_status;
			// The date binding stays null (COALESCE keeps the recorded date)
			// unless the caller supplied one, or this payment needs one (#514).
			let dateBinding = requestedDate;
			if (nextStatus === 'paid') {
				if (!isRunLocked(run)) {
					return {
						status: 409,
						body: {
							success: false,
							code: 'payroll_run_not_finalized',
							error: `Cannot mark this Payroll Slip paid: its Payroll Run for ${period ? formatMonth(period.month) : 'the month'} is not finalized.`,
						},
					};
				}
				if (!dateBinding) {
					const recorded = dateOnly(current.payment_date);
					if (!paymentDateOrNull(recorded)) {
						dateBinding = new Date().toISOString().slice(0, 10);
					}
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
			const [result] = await db.execute(
				`UPDATE payroll_slips 
       SET payment_status = COALESCE(?, payment_status),
           payment_date = COALESCE(?, payment_date),
           payment_reference = COALESCE(?, payment_reference),
           remarks = COALESCE(?, remarks)
       WHERE id = ?`,
				[
					hasStatus ? payment_status : null,
					dateBinding,
					payment_reference ?? null,
					remarks ?? null,
					id,
				]
			);

			// Payment is tracked per slip, so this is the entry that says
			// who marked it paid and when.
			if (result.affectedRows > 0) {
				await recordPayrollAudit(db, {
					entityType: PAYROLL_AUDIT_ENTITY.PAYROLL_SLIP,
					entityId: current.id,
					action: PAYROLL_AUDIT_ACTION.UPDATE,
					employeeId: current.employee_id,
					month: period ? period.monthNumber : null,
					year: period ? period.year : null,
					performedBy: authResult.user?.id,
					// The calculation snapshot decided payability above; it is
					// not payment state, so it stays out of the audit trail.
					oldValues: auditSnapshot({
						...current,
						calculation_snapshot: undefined,
					}),
					newValues: auditSnapshot({
						payment_status: hasStatus ? payment_status : undefined,
						payment_date: dateBinding ?? undefined,
						payment_reference,
						remarks,
					}),
				});
			}

			return {
				status: 200,
				body: {
					success: true,
					message: 'Payroll slip updated successfully',
				},
			};
		});

		return NextResponse.json(outcome.body, { status: outcome.status });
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

		const outcome = await withTransaction(async (db) => {
			if (all === 'true') {
				// Deleting every slip would strip Payroll Slips out of finalized months,
				// leaving those runs' recorded totals permanently wrong — and a finalized
				// month cannot be regenerated until a reopen action exists.
				const lockedRun = await findAnyLockedRun(db);
				if (lockedRun) {
					return {
						status: 409,
						body: {
							success: false,
							error: `Cannot delete all Payroll Slips: ${formatMonth(
								runMonthDate(lockedRun)
							)} is locked by its finalized Payroll Run.`,
						},
					};
				}

				// Read what is about to be erased: deleting Payroll Slips is a mutation
				// like any other, and once the rows are gone the audit entry is the only
				// record of what they held. The locked-run guard above is what makes
				// everything read here deletable.
				const [doomed] = await db.execute(
					`SELECT id, employee_id, month, payment_status, payment_date, payment_reference
           FROM payroll_slips
           FOR UPDATE`
				);

				// A paid slip is payment history: wiping it would leave no record
				// that the money was paid (#514). Refuse while any slip is paid.
				if (doomed.some((slip) => slip.payment_status === 'paid')) {
					const paidCount = doomed.filter(
						(slip) => slip.payment_status === 'paid'
					).length;
					return {
						status: 409,
						body: {
							success: false,
							code: 'payroll_slip_paid',
							error: `Cannot delete all Payroll Slips: ${paidCount} Payroll Slip${paidCount === 1 ? ' is' : 's are'} already paid.`,
						},
					};
				}

				// A correction's source slip is immutable history: the FK is
				// ON DELETE RESTRICT, so refuse cleanly instead of deleting into a
				// foreign-key failure.
				if (doomed.length > 0) {
					const sourceSlipIds = await loadFrappePayrollCorrectionSourceSlipIds(
						db,
						doomed.map((slip) => slip.id)
					);
					if (sourceSlipIds.length > 0) {
						return {
							status: 409,
							body: {
								success: false,
								code: 'payroll_slip_correction_source',
								error: `Cannot delete all Payroll Slips: ${sourceSlipIds.length} Payroll Slip${sourceSlipIds.length === 1 ? ' is' : 's are'} the source of recorded Frappe Payroll Corrections.`,
							},
						};
					}
				}

				// Traced adjustments applied to the doomed slips return to
				// pending first (#515): the applied FK is RESTRICT and pairs
				// applied_at with applied_slip_id, so the delete would be
				// rejected unless both columns are detached explicitly here.
				// Detaching keeps them re-priceable by a later regeneration
				// instead of silently losing the correction.
				if (doomed.length > 0) {
					const doomedPlaceholders = doomed.map(() => '?').join(', ');
					await db.execute(
						`UPDATE payroll_adjustments
					    SET applied_slip_id = NULL, applied_at = NULL
					  WHERE applied_slip_id IN (${doomedPlaceholders})`,
						doomed.map((slip) => slip.id)
					);
					// Frappe corrections consumed by a doomed target slip return to
					// pending before deletion; the helper is fail-closed, so a
					// failed detach rolls the whole delete back.
					for (const slip of doomed) {
						await detachConsumedFrappePayrollCorrections(db, {
							slipId: slip.id,
						});
					}
				}

				// Delete all payroll slips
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

			// A slip in a finalized month is part of a signed-off run, so it cannot be
			// removed — that is what makes the month's lock mean anything.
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
						)} is locked by its finalized Payroll Run.`,
					},
				};
			}

			// A paid slip is payment history and cannot be deleted (#514) — even
			// in a draft month, deleting it would erase the payment record.
			if (slips[0].payment_status === 'paid') {
				return {
					status: 409,
					body: {
						success: false,
						code: 'payroll_slip_paid',
						error: 'Cannot delete this Payroll Slip: it is already paid.',
					},
				};
			}

			const sourceSlipIds = await loadFrappePayrollCorrectionSourceSlipIds(db, [
				slips[0].id ?? id,
			]);
			if (sourceSlipIds.length > 0) {
				return {
					status: 409,
					body: {
						success: false,
						code: 'payroll_slip_correction_source',
						error:
							'Cannot delete this Payroll Slip: recorded Frappe Payroll Corrections reference it as their source.',
					},
				};
			}

			// Traced adjustments applied to this slip return to pending first
			// (#515): see the bulk branch above — detaching both columns keeps
			// the paired applied_slip_id/applied_at constraint intact and the
			// correction re-priceable by a later regeneration.
			await db.execute(
				`UPDATE payroll_adjustments
			    SET applied_slip_id = NULL, applied_at = NULL
			  WHERE applied_slip_id = ?`,
				[id]
			);
			// Likewise detach any Frappe corrections consumed by this target slip.
			await detachConsumedFrappePayrollCorrections(db, {
				slipId: slips[0].id ?? id,
			});

			const [deleted] = await db.execute(
				'DELETE FROM payroll_slips WHERE id = ?',
				[id]
			);

			// The row read before the delete is the snapshot: it is all that is left
			// of a slip whose month's run was not locked.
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
