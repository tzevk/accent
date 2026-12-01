import { NextResponse } from 'next/server';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import {
	sanitizeJsonStrings,
	sanitizeOptionalRichText,
} from '@/lib/sanitize-fields';
import {
	assertSingleAuthoritativeLeadLink,
	refreshLeadProposalState,
} from '@/server/leads/legacy-review';
import { syncCanonicalProposalLink } from '@/server/leads/conversion';
import { LEAD_CONVERSION_MESSAGES } from '@/lib/lead-conversion';
import { LeadWorkflowError, toNullableId } from '@/server/leads/shared';
import { hasColumn } from '@/utils/schema-cache';

export async function GET(request, { params }) {
	let pool;
	try {
		// RBAC: read proposals
		const auth = await ensurePermission(
			request,
			RESOURCES.PROPOSALS,
			PERMISSIONS.READ
		);
		if (auth instanceof Response) return auth;

		const { id } = await params;

		// Get database connection
		const { dbConnect } = await import('@/utils/database');
		pool = await dbConnect();

		const [rows] = await pool.execute(
			'SELECT * FROM proposals WHERE id = ? AND isDelete = 0',
			[id]
		);

		if (rows.length === 0) {
			return NextResponse.json(
				{ success: false, error: 'Proposal not found' },
				{ status: 404 }
			);
		}

		// Return both `data` and `proposal` for backward compatibility with callers
		return NextResponse.json({
			success: true,
			data: rows[0],
			proposal: rows[0],
		});
	} catch (error) {
		console.error('Database error:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to fetch proposal' },
			{ status: 500 }
		);
	} finally {
		if (pool) pool.release();
	}
}

// Convert proposal to project
export async function POST(request, { params }) {
	let pool;
	try {
		// RBAC: approve proposals (conversion requires approval permission)
		const auth = await ensurePermission(
			request,
			RESOURCES.PROPOSALS,
			PERMISSIONS.APPROVE
		);
		if (auth instanceof Response) return auth;

		const { id } = await params;
		if (!id)
			return NextResponse.json(
				{ success: false, error: 'Proposal id required' },
				{ status: 400 }
			);

		const body = await request.json();
		// Load DB
		const { dbConnect } = await import('@/utils/database');
		pool = await dbConnect();

		// Fetch proposal
		const [rows] = await pool.execute(
			'SELECT * FROM proposals WHERE id = ? AND isDelete = 0',
			[id]
		);
		if (!rows || rows.length === 0) {
			return NextResponse.json(
				{ success: false, error: 'Proposal not found' },
				{ status: 404 }
			);
		}
		const proposal = rows[0];

		// Prepare project data from proposal (map common fields)
		const projectData = {
			name:
				proposal.proposal_title ||
				proposal.title ||
				`Project from ${proposal.proposal_title || proposal.title || id}`,
			description:
				sanitizeOptionalRichText(
					proposal.description || proposal.project_description
				) || null,
			company_id: proposal.company_id || null,
			// intentionally do not set project_manager here; user will assign it on the Project page
			start_date: body.start_date || proposal.planned_start_date || null,
			end_date: body.end_date || proposal.planned_end_date || null,
			target_date: body.target_date || proposal.target_date || null,
			budget: body.budget || proposal.budget || proposal.proposal_value || null,
			status: body.status || 'NEW',
			priority: body.priority || proposal.priority || 'MEDIUM',
			progress: body.progress || 0,
			proposal_id: proposal.id,
			notes: body.notes || proposal.notes || null,
			project_schedule: proposal.project_schedule || null,
			input_document: proposal.input_document || null,
			list_of_deliverables: proposal.list_of_deliverables || null,
			kickoff_meeting: proposal.kickoff_meeting || null,
			in_house_meeting: proposal.in_house_meeting || null,
			// copy collaborative fields
			activities: proposal.activities || body.activities || [],
			disciplines: proposal.disciplines || body.disciplines || [],
			discipline_descriptions: sanitizeJsonStrings(
				proposal.discipline_descriptions || body.discipline_descriptions || {}
			),
			planning_activities_list:
				proposal.planning_activities_list ||
				body.planning_activities_list ||
				[],
			documents_list: proposal.documents_list || body.documents_list || [],
		};

		// Compose project_code using serial_MM_YYYY format
		const now = new Date();
		const month = String(now.getMonth() + 1).padStart(2, '0');
		const year = now.getFullYear();

		// Find highest serial number globally from project_code (continues across months)
		const [existingProjectsForCode] = await pool.execute(
			`SELECT project_code,
				CAST(SUBSTRING_INDEX(project_code, '_', 1) AS UNSIGNED) as serial_num
			FROM projects WHERE project_code LIKE '%\\_%\\_%' AND isDelete = 0
			ORDER BY serial_num DESC
			LIMIT 1`
		);
		let maxSerial = 0;
		if (
			existingProjectsForCode.length > 0 &&
			existingProjectsForCode[0].serial_num
		) {
			maxSerial = existingProjectsForCode[0].serial_num;
		}
		const nextSerial = String(maxSerial + 1).padStart(3, '0');
		const project_code = `${nextSerial}_${month}_${year}`;

		const client_name = proposal.client_name || proposal.client || null;

		// Build INSERT dynamically based on actual columns present in `projects` table.
		// Resolve the schema from the live connection: DB_NAME is not part of this app's
		// env contract (the pool connects via DEV_DB_* / STAGING_DB_* / PROD_DB_*), and a
		// missing/wrong name makes INFORMATION_SCHEMA return 0 columns, silently falling
		// back to the legacy hardcoded INSERT below.
		let dbName = null;
		try {
			const [dbRows] = await pool.execute('SELECT DATABASE() AS db');
			dbName = dbRows?.[0]?.db || null;
		} catch (e) {
			console.warn('Could not resolve current database name:', e?.message || e);
		}
		let insertSql;
		let insertValues = [];
		if (dbName) {
			const [cols] = await pool.execute(
				`SELECT COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH, DATA_TYPE, COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'projects'`,
				[dbName]
			);
			const existing = new Set(cols.map((c) => c.COLUMN_NAME));

			const colMaxLen = Object.fromEntries(
				cols.map((c) => [c.COLUMN_NAME, c.CHARACTER_MAXIMUM_LENGTH])
			);
			const colType = Object.fromEntries(
				cols.map((c) => [
					c.COLUMN_NAME,
					(c.DATA_TYPE || c.COLUMN_TYPE || '').toLowerCase(),
				])
			);

			const colNames = [];
			const placeholders = [];

			const push = (col, val) => {
				if (existing.has(col)) {
					let v = val;
					// A number column never carries an empty string: the
					// browser sends one for a field the user left blank, and
					// MySQL refuses '' for a DECIMAL column. Such a field
					// means "not stated", so it is written as NULL.
					if (
						v === '' &&
						/^(decimal|numeric|int|integer|bigint|smallint|tinyint|float|double|real)$/.test(
							colType[col] || ''
						)
					) {
						v = null;
					}
					// If column has a max length and value is a string exceeding it, truncate to avoid Data truncated errors
					const maxLen = colMaxLen[col];
					if (
						typeof maxLen === 'number' &&
						maxLen > 0 &&
						typeof v === 'string' &&
						v.length > maxLen
					) {
						console.warn(
							`Truncating value for column ${col} to ${maxLen} chars (was ${v.length})`
						);
						v = v.slice(0, maxLen);
					} else if (!maxLen && typeof v === 'string' && v.length > 250) {
						// Defensive fallback: trim very large strings to a safe upper bound to avoid unexpected truncation
						console.warn(
							`Truncating value for column ${col} to 250 chars as fallback (was ${v.length})`
						);
						v = v.slice(0, 250);
					}
					colNames.push(col);
					placeholders.push('?');
					insertValues.push(v);
				}
			};

			// Handle project_id: if the projects.project_id column is integer type, skip inserting a string value
			// The DB will auto-generate the integer project_id
			if (existing.has('project_id')) {
				const pType = colType['project_id'] || '';
				if (!/(int|bigint|smallint|mediumint|tinyint)/.test(pType)) {
					// Only insert project_id if it's not an integer type (legacy behavior)
					const pidMax = colMaxLen['project_id'] || 50;
					const safePid = String(project_code).slice(0, pidMax);
					if (safePid.length !== String(project_code).length)
						console.warn(
							`project_id truncated from ${String(project_code).length} to ${safePid.length}`
						);
					push('project_id', safePid);
				}
				// For integer project_id, we let DB auto-generate it
			}
			// Insert project_code (human-readable identifier)
			push('project_code', project_code);
			push('name', projectData.name);
			push('description', projectData.description);
			push('company_id', projectData.company_id);
			push('client_name', client_name);
			push('start_date', projectData.start_date);
			push('end_date', projectData.end_date);
			push('target_date', projectData.target_date);
			push('budget', projectData.budget);
			push('assigned_to', null);
			push('status', projectData.status);
			push('type', 'ONGOING');
			push('priority', projectData.priority);
			push('progress', projectData.progress);
			push('proposal_id', projectData.proposal_id);
			push('notes', projectData.notes);
			if (existing.has('activities'))
				push('activities', JSON.stringify(projectData.activities || []));
			if (existing.has('disciplines'))
				push('disciplines', JSON.stringify(projectData.disciplines || []));
			if (existing.has('discipline_descriptions'))
				push(
					'discipline_descriptions',
					JSON.stringify(projectData.discipline_descriptions || {})
				);
			if (existing.has('assignments')) push('assignments', JSON.stringify([]));
			push('project_schedule', projectData.project_schedule);
			push('input_document', projectData.input_document);
			push('list_of_deliverables', projectData.list_of_deliverables);
			push('kickoff_meeting', projectData.kickoff_meeting);
			push('in_house_meeting', projectData.in_house_meeting);

			if (colNames.length === 0) {
				throw new Error(
					'No writable columns found in projects table for insert'
				);
			}

			insertSql = `INSERT INTO projects (${colNames.join(',')}) VALUES (${placeholders.join(',')})`;
		} else {
			// Fallback to legacy full insert (may fail if columns missing)
			insertSql = `INSERT INTO projects (
      project_code, name, description, company_id, client_name,
      start_date, end_date, target_date, budget, assigned_to, status, type, priority, progress, proposal_id, notes,
      activities, disciplines, discipline_descriptions, assignments,
      project_schedule, input_document, list_of_deliverables, kickoff_meeting, in_house_meeting
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
			insertValues = [
				project_code,
				projectData.name,
				projectData.description,
				projectData.company_id,
				client_name,
				projectData.start_date,
				projectData.end_date,
				projectData.target_date,
				projectData.budget,
				null,
				projectData.status,
				'ONGOING',
				projectData.priority,
				projectData.progress,
				projectData.proposal_id,
				projectData.notes,
				JSON.stringify(projectData.activities || []),
				JSON.stringify(projectData.disciplines || []),
				JSON.stringify(projectData.discipline_descriptions || {}),
				JSON.stringify([]),
				projectData.project_schedule,
				projectData.input_document,
				projectData.list_of_deliverables,
				projectData.kickoff_meeting,
				projectData.in_house_meeting,
			];
		}

		// Execute insert - use dynamically built values when available
		const execValues =
			insertValues && insertValues.length > 0
				? insertValues
				: [
						project_code,
						projectData.name,
						projectData.description,
						projectData.company_id,
						client_name,
						projectData.start_date,
						projectData.end_date,
						projectData.target_date,
						projectData.budget,
						null, // assigned_to
						projectData.status,
						'ONGOING', // type
						projectData.priority,
						projectData.progress,
						projectData.proposal_id,
						projectData.notes,
						JSON.stringify(projectData.activities || []),
						JSON.stringify(projectData.disciplines || []),
						JSON.stringify(projectData.discipline_descriptions || {}),
						JSON.stringify([]),
						projectData.project_schedule,
						projectData.input_document,
						projectData.list_of_deliverables,
						projectData.kickoff_meeting,
						projectData.in_house_meeting,
					];

		// Final safety: ensure any project_id in execValues is trimmed to actual column max length
		try {
			if (dbName) {
				const [projCol] = await pool.execute(
					`SELECT COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH, COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'projects' AND COLUMN_NAME = 'project_id'`,
					[dbName]
				);
				if (projCol && projCol.length > 0) {
					const col = projCol[0];
					let maxLen = col.CHARACTER_MAXIMUM_LENGTH;
					if (!maxLen && typeof col.COLUMN_TYPE === 'string') {
						const m = col.COLUMN_TYPE.match(/varchar\((\d+)\)/i);
						if (m) maxLen = Number(m[1]);
					}
					if (!maxLen) maxLen = 50;
					// find project_id position in insertSql columns list
					const colsMatch = insertSql.match(
						/INSERT INTO projects \(([^)]+)\)/i
					);
					if (colsMatch) {
						const cols = colsMatch[1].split(',').map((s) => s.trim());
						const idx = cols.indexOf('project_id');
						if (idx >= 0 && execValues && execValues.length > idx) {
							const original = String(execValues[idx] ?? '');
							console.warn('INSERT SQL columns:', cols);
							console.warn(
								'project_id column index in INSERT:',
								idx,
								'detected maxLen:',
								maxLen
							);
							console.warn(
								'project_id value before trimming (len):',
								original.length,
								original
							);
							if (original.length > maxLen) {
								console.warn(
									`Final truncation: project_id length ${original.length} > ${maxLen}, trimming`
								);
								execValues[idx] = original.slice(0, maxLen);
								console.warn(
									'project_id value after trimming (len):',
									String(execValues[idx]).length,
									execValues[idx]
								);
							}
						} else {
							console.warn(
								'project_id not found in INSERT columns or execValues not aligned; INSERT columns:',
								cols
							);
							console.warn(
								'execValues length:',
								execValues ? execValues.length : 0
							);
						}
					}
				}
			}
		} catch (e) {
			console.warn(
				'Failed to verify project_id column length before insert:',
				e?.message || e
			);
		}

		const [result] = await pool.execute(insertSql, execValues);

		// Update proposal status to CONVERTED, link the created project id and set audit fields
		// --- Post-insert: ensure a human-readable project_code exists and/or populate project_id if it's varchar ---
		try {
			const dbNameForCols =
				dbName || process.env.DB_NAME || process.env.MYSQL_DATABASE || null;
			if (dbNameForCols) {
				const [projCols] = await pool.execute(
					`SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'projects' AND COLUMN_NAME IN ('project_code','project_id')`,
					[dbNameForCols]
				);
				const colMap = Object.fromEntries(
					projCols.map((c) => [c.COLUMN_NAME, c])
				);

				// Decide value to write: use the generated project_code variable
				let codeVal = String(
					project_code || result.insertId || `P-${result.insertId}`
				);
				const pcMax =
					(colMap['project_code'] &&
						colMap['project_code'].CHARACTER_MAXIMUM_LENGTH) ||
					100;
				if (codeVal.length > pcMax) {
					console.warn(
						`Trimming project_code from ${codeVal.length} to ${pcMax}`
					);
					codeVal = codeVal.slice(0, pcMax);
				}

				// Update project_code column
				try {
					await pool.execute(
						'UPDATE projects SET project_code = ? WHERE project_id = ? AND isDelete = 0',
						[codeVal, result.insertId]
					);
				} catch (e) {
					console.warn(
						'Failed to set project_code on created project:',
						e?.message || e
					);
				}

				// If projects.project_id is a VARCHAR (not integer), set it to project_code
				const pidCol = colMap['project_id'];
				if (pidCol) {
					const pType = (pidCol.DATA_TYPE || '').toLowerCase();
					if (!/(int|bigint|smallint|mediumint|tinyint)/.test(pType)) {
						// safe to set project_id string
						try {
							const pidMax = pidCol.CHARACTER_MAXIMUM_LENGTH || 100;
							let pidToWrite = String(project_code).slice(0, pidMax);
							await pool.execute(
								'UPDATE projects SET project_id = ? WHERE project_id = ? AND isDelete = 0',
								[pidToWrite, result.insertId]
							);
						} catch (e) {
							console.warn(
								'Failed to populate projects.project_id with string value:',
								e?.message || e
							);
						}
					}
					// For integer project_id, DB auto-generated it, no need to update
				}
			}
		} catch (e) {
			console.warn(
				'Post-insert project code handling failed:',
				e?.message || e
			);
		}

		const convertedBy = body.converted_by || 'manual';
		const convertedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');

		await pool.execute(
			'UPDATE proposals SET status = ?, project_id = ?, converted_by = ?, converted_at = ? WHERE id = ? AND isDelete = 0',
			['CONVERTED', result.insertId, convertedBy, convertedAt, id]
		);

		// Also set audit fields on the created project row (best-effort)
		try {
			await pool.execute(
				'UPDATE projects SET converted_by = ?, converted_at = ? WHERE project_id = ? AND isDelete = 0',
				[convertedBy, convertedAt, result.insertId]
			);
		} catch (e) {
			console.warn('Failed to set audit fields on project:', e?.message || e);
		}
		// Fetch created project: detect primary key name and select by it (DB schema may differ)
		let created;
		try {
			let pkCol = null;
			if (dbName) {
				const [pkRows] = await pool.execute(
					`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'projects' AND CONSTRAINT_NAME = 'PRIMARY' LIMIT 1`,
					[dbName]
				);
				if (pkRows && pkRows.length > 0) pkCol = pkRows[0].COLUMN_NAME;
			}

			// If primary key column is known, try to query by that column
			if (pkCol) {
				// If we inserted a value for the pk column in the dynamic insert, try to map it from execValues
				let pkVal = undefined;
				try {
					const colsMatch = insertSql.match(
						/INSERT INTO projects \(([^)]+)\)/i
					);
					if (colsMatch) {
						const cols = colsMatch[1].split(',').map((s) => s.trim());
						const idx = cols.indexOf(pkCol);
						if (idx >= 0 && execValues && execValues.length > idx) {
							pkVal = execValues[idx];
						}
					}
				} catch {
					// ignore
				}

				// If no pkVal from execValues, but we have an insertId and pk column is numeric, use insertId
				if (
					(pkVal === undefined || pkVal === null) &&
					result &&
					typeof result.insertId === 'number' &&
					result.insertId > 0
				) {
					// attempt to detect if pkCol is numeric
					try {
						const [colInfo] = await pool.execute(
							`SELECT DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'projects' AND COLUMN_NAME = ?`,
							[dbName, pkCol]
						);
						const dtype = colInfo?.[0]?.DATA_TYPE || '';
						if (/(int|bigint|smallint|mediumint|tinyint)/i.test(dtype)) {
							pkVal = result.insertId;
						}
					} catch {
						// fallback to using insertId anyway
						pkVal = result.insertId;
					}
				}

				if (pkVal !== undefined) {
					const [rows] = await pool.execute(
						`SELECT * FROM projects WHERE ${pkCol} = ? AND isDelete = 0`,
						[pkVal]
					);
					created = rows;
				}
			}

			// Fallbacks: try project_code or project_id or last inserted row
			if (!created || created.length === 0) {
				// try project_code
				try {
					const [pcRows] = await pool.execute(
						'SELECT * FROM projects WHERE project_code = ? AND isDelete = 0 LIMIT 1',
						[project_code || null]
					);
					if (pcRows && pcRows.length > 0) created = pcRows;
				} catch {
					// ignore
				}
			}

			if (!created || created.length === 0) {
				// try project_id column (string)
				try {
					const [pidRows] = await pool.execute(
						'SELECT * FROM projects WHERE project_id = ? AND isDelete = 0 LIMIT 1',
						[project_code || null]
					);
					if (pidRows && pidRows.length > 0) created = pidRows;
				} catch {
					// ignore
				}
			}

			if (!created || created.length === 0) {
				// last-resort: return the most recently created project
				const [lastRows] = await pool.execute(
					'SELECT * FROM projects WHERE isDelete = 0 ORDER BY created_at DESC LIMIT 1'
				);
				created = lastRows;
			}
		} catch (e) {
			console.warn(
				'Failed to fetch created project by primary key, falling back to last row:',
				e?.message || e
			);
			const [lastRows] = await pool.execute(
				'SELECT * FROM projects ORDER BY created_at DESC LIMIT 1'
			);
			created = lastRows;
		}

		// Connection will be released in the finally block

		// If we couldn't fetch the created project row for any reason, fall back to a minimal project object
		let createdProject = null;
		try {
			if (created && created.length > 0) createdProject = created[0];
		} catch (e) {
			console.warn('Unexpected created result shape:', e?.message || e, {
				created,
			});
		}

		if (!createdProject) {
			// Build a safe fallback object so the frontend can proceed (contains at least id/project_id/name)
			createdProject = {
				id:
					result && typeof result.insertId === 'number'
						? result.insertId
						: null,
				project_id: result.insertId || null,
				project_code: project_code || null,
				name: projectData.name || null,
				company_id: projectData.company_id || null,
				client_name: client_name || null,
				start_date: projectData.start_date || null,
				end_date: projectData.end_date || null,
				budget: projectData.budget || null,
				status: projectData.status || 'NEW',
			};
			console.warn(
				'Created project row not retrievable; returning fallback project object',
				{ fallback: createdProject }
			);
		}

		return NextResponse.json(
			{
				success: true,
				data: {
					project: createdProject,
					proposal: {
						...proposal,
						status: 'CONVERTED',
						project_id: createdProject.project_id,
					},
				},
			},
			{ status: 201 }
		);
	} catch (err) {
		console.error('Convert proposal to project error:', err);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to convert proposal',
				details: err.message,
			},
			{ status: 500 }
		);
	} finally {
		if (pool) pool.release();
	}
}

export async function PUT(request, { params }) {
	let pool;
	try {
		// RBAC: update proposals
		const auth = await ensurePermission(
			request,
			RESOURCES.PROPOSALS,
			PERMISSIONS.UPDATE
		);
		if (auth instanceof Response) return auth;

		const { id } = await params;
		const body = await request.json();

		// The canonical Lead link is not a client field: one enquiry has one
		// canonical Proposal, and the Lead-to-Proposal handoff owns that
		// link. A request that carries it is refused before anything is
		// written.
		if (Object.prototype.hasOwnProperty.call(body, 'canonical_lead_id')) {
			throw new LeadWorkflowError(
				'proposal_link_conflict',
				LEAD_CONVERSION_MESSAGES.proposal_link_conflict,
				409
			);
		}

		const rejectionReasonSupplied = Object.prototype.hasOwnProperty.call(
			body,
			'rejection_reason'
		);
		const statusSupplied = Object.prototype.hasOwnProperty.call(body, 'status');
		let rejectionReason = null;
		if (rejectionReasonSupplied) {
			const value = body.rejection_reason;
			if (value !== null && typeof value !== 'string') {
				return NextResponse.json(
					{
						success: false,
						error: 'Rejection reason must be a string or null',
					},
					{ status: 400 }
				);
			}
			if (typeof value === 'string' && value.length > 2000) {
				return NextResponse.json(
					{
						success: false,
						error: 'Rejection reason must be 2000 characters or fewer',
					},
					{ status: 400 }
				);
			}
			rejectionReason = typeof value === 'string' ? value.trim() || null : null;
		}

		// Get database connection
		const { dbConnect } = await import('@/utils/database');
		pool = await dbConnect();

		// The Lead this Proposal currently points at, and the one the request
		// asks for. A link may only move to an enquiry that has no other
		// linked Proposal.
		const [currentRows] = await pool.execute(
			'SELECT lead_id FROM proposals WHERE id = ? AND isDelete = 0 LIMIT 1',
			[id]
		);
		const previousLeadId = toNullableId(currentRows[0]?.lead_id);
		const proposalId = Number.parseInt(id, 10);
		const knownProposalId =
			Number.isInteger(proposalId) && proposalId > 0 ? proposalId : null;
		const leadLinkSupplied = Object.prototype.hasOwnProperty.call(
			body,
			'lead_id'
		);
		// A Lead id that is not a Lead id is not a link: it is stored as no
		// link at all, never as a link to Lead 0.
		const requestedLeadId = leadLinkSupplied
			? toNullableId(body.lead_id)
			: previousLeadId;
		const leadLinkChanged =
			leadLinkSupplied && requestedLeadId !== previousLeadId;

		// Build the UPDATE dynamically so we only try to set columns that actually exist.
		// TABLE_SCHEMA = DATABASE() resolves the connected schema directly: DB_NAME is not
		// part of this app's env contract (the pool uses DEV_DB_* / STAGING_DB_* / PROD_DB_*),
		// and the old `process.env.DB_NAME || 'accent'` fallback made this lookup return 0
		// columns, so every pushIf no-op'd and saves failed with
		// "No updatable columns found for proposals table".
		const [cols] = await pool.execute(
			`SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'proposals'`
		);
		const existing = new Set(cols.map((c) => c.COLUMN_NAME));
		if (rejectionReason !== null && !existing.has('rejection_reason')) {
			return NextResponse.json(
				{ success: false, error: 'Rejection reasons are not available yet.' },
				{ status: 503 }
			);
		}
		// A number column never carries an empty string. The browser sends
		// one for a field the user left blank, and MySQL refuses '' for a
		// DECIMAL column: "Incorrect decimal value: '' for column
		// proposals.value". Such a field means "not stated", so it is
		// written as NULL.
		const numberColumns = new Set(
			cols
				.filter((c) =>
					[
						'decimal',
						'numeric',
						'int',
						'integer',
						'bigint',
						'smallint',
						'tinyint',
						'float',
						'double',
						'real',
					].includes(String(c.DATA_TYPE || '').toLowerCase())
				)
				.map((c) => c.COLUMN_NAME)
		);

		// Helper to push if column exists (with dedup to avoid duplicate SET clauses)
		const setParts = [];
		const values = [];
		const pushedColumns = new Set();
		const pushIf = (colName, val) => {
			if (existing.has(colName) && !pushedColumns.has(colName)) {
				pushedColumns.add(colName);
				setParts.push(`${colName} = ?`);
				// Detect date/datetime fields by name
				const isDateField = colName.includes('date') || colName.includes('_at');
				// Also treat specific known DATE columns that contain 'meeting' in the name
				const isDateMeetingField =
					colName === 'kickoff_meeting_date' ||
					colName === 'internal_meeting_date' ||
					colName === 'next_internal_meeting';
				if ((isDateField || isDateMeetingField) && val === '') {
					values.push(null);
				} else if (
					numberColumns.has(colName) &&
					(val === '' || val === undefined)
				) {
					values.push(null);
				} else if (
					(isDateField || isDateMeetingField) &&
					typeof val === 'string' &&
					val.length > 10
				) {
					// Strip time/timezone from ISO date strings for MySQL DATE columns (e.g. '2025-01-15T00:00:00.000Z' → '2025-01-15')
					const dateOnly = val.split('T')[0];
					values.push(dateOnly || null);
				} else {
					values.push(val);
				}
			}
		};

		// Map request body keys to possible DB column names and push accordingly
		// title/proposal_title
		pushIf('title', body.title ?? null);
		pushIf('proposal_id', body.proposal_id ?? null);
		pushIf('proposal_title', body.proposal_title ?? body.title ?? null);
		pushIf('client', body.client ?? null);
		pushIf('contact_name', body.contact_name ?? null);
		pushIf('contact_email', body.contact_email ?? null);
		pushIf('phone', body.phone ?? null);
		pushIf(
			'project_description',
			sanitizeOptionalRichText(
				body.project_description ?? body.description ?? null
			)
		);
		pushIf(
			'description',
			sanitizeOptionalRichText(
				body.description ?? body.project_description ?? null
			)
		);
		pushIf('value', body.value ?? body.proposal_value ?? null);
		pushIf('proposal_value', body.proposal_value ?? body.value ?? null);
		if (statusSupplied) {
			pushIf('status', body.status ?? null);
		}
		if (statusSupplied && String(body.status).toUpperCase() !== 'REJECTED') {
			pushIf('rejection_reason', null);
		} else if (rejectionReasonSupplied) {
			pushIf('rejection_reason', rejectionReason);
		}
		pushIf('due_date', body.due_date ?? body.target_date ?? null);
		pushIf('target_date', body.target_date ?? body.due_date ?? null);
		if (Object.hasOwn(body, 'notes')) {
			pushIf('notes', body.notes);
		}
		// The Lead link is only written when the request carries it. An
		// unrelated edit must not silently drop the link of a Proposal that
		// belongs to an enquiry.
		if (leadLinkSupplied) {
			pushIf('lead_id', requestedLeadId ?? null);
		}

		// Company/Industry/Contract fields
		pushIf('company_id', body.company_id ?? null);
		pushIf('industry', body.industry ?? null);
		pushIf('contract_type', body.contract_type ?? null);
		pushIf('project_type', body.project_type ?? null);

		// Pricing fields based on project type
		pushIf('lumpsum_cost', body.lumpsum_cost ?? null);
		pushIf('total_lines', body.total_lines ?? null);
		pushIf('per_line_charges', body.per_line_charges ?? null);
		pushIf('total_line_cost', body.total_line_cost ?? null);
		pushIf('total_manhours', body.total_manhours ?? null);
		pushIf('manhour_charges', body.manhour_charges ?? null);
		pushIf('total_manhour_cost', body.total_manhour_cost ?? null);

		// Schedule fields
		pushIf('planned_start_date', body.planned_start_date ?? null);
		pushIf('planned_end_date', body.planned_end_date ?? null);
		pushIf(
			'project_duration_planned',
			body.project_duration_planned ?? body.duration ?? null
		);

		// Meeting fields
		pushIf('kickoff_meeting', body.kickoff_meeting ?? null);
		pushIf('in_house_meeting', body.in_house_meeting ?? null);
		pushIf('kickoff_meeting_date', body.kickoff_meeting_date ?? null);
		pushIf('internal_meeting_date', body.internal_meeting_date ?? null);
		pushIf('next_internal_meeting', body.next_internal_meeting ?? null);

		// Financial fields
		pushIf('budget', body.budget ?? null);
		pushIf('cost_to_company', body.cost_to_company ?? null);
		pushIf('profitability_estimate', body.profitability_estimate ?? null);
		pushIf('major_risks', body.major_risks ?? null);
		pushIf('mitigation_plans', body.mitigation_plans ?? null);

		// Hours tracking fields
		pushIf('planned_hours_total', body.planned_hours_total ?? null);
		pushIf('actual_hours_total', body.actual_hours_total ?? null);
		pushIf('hours_variance_total', body.hours_variance_total ?? null);
		pushIf('hours_variance_percentage', body.hours_variance_percentage ?? null);
		pushIf('productivity_index', body.productivity_index ?? null);

		// Location fields
		pushIf('client_contact_details', body.client_contact_details ?? null);
		pushIf('project_location_country', body.project_location_country ?? null);
		pushIf('project_location_city', body.project_location_city ?? null);
		pushIf('project_location_site', body.project_location_site ?? null);

		// Priority/Progress fields
		pushIf('priority', body.priority ?? null);
		pushIf('progress', body.progress ?? null);
		pushIf('project_id', body.project_id ?? null);
		// enquiry_no: prefer lead_id, then enquiry_no, then enquiry_number.
		// Written only when the request carries one of them.
		if (
			leadLinkSupplied ||
			Object.prototype.hasOwnProperty.call(body, 'enquiry_no') ||
			Object.prototype.hasOwnProperty.call(body, 'enquiry_number')
		) {
			pushIf(
				'enquiry_no',
				body.lead_id ?? body.enquiry_no ?? body.enquiry_number ?? null
			);
		}

		// Quotation / related fields
		pushIf('client_name', body.client_name ?? body.client ?? null);
		pushIf('client_address', body.client_address ?? null);
		pushIf('attention_person', body.attention_person ?? null);
		pushIf('attention_designation', body.attention_designation ?? null);
		pushIf('quotation_no', body.quotation_no ?? null);
		pushIf(
			'quotation_number',
			body.quotation_number ?? body.quotation_no ?? null
		);
		pushIf(
			'quotation_date',
			body.quotation_date ?? body.date_of_quotation ?? null
		);
		pushIf(
			'date_of_quotation',
			body.date_of_quotation ?? body.quotation_date ?? null
		);
		pushIf('enquiry_number', body.enquiry_number ?? body.enquiry_no ?? null);
		pushIf('enquiry_date', body.enquiry_date ?? body.date_of_enquiry ?? null);
		pushIf(
			'date_of_enquiry',
			body.date_of_enquiry ?? body.enquiry_date ?? null
		);

		if (existing.has('scope_items')) {
			pushIf(
				'scope_items',
				body.scope_items ? JSON.stringify(body.scope_items) : null
			);
		}
		pushIf('amount_in_words', body.amount_in_words ?? null);
		pushIf('total_amount', body.total_amount ?? null);
		pushIf('gst_number', body.gst_number ?? null);
		pushIf('pan_number', body.pan_number ?? null);
		pushIf('tan_number', body.tan_number ?? null);
		pushIf(
			'terms_and_conditions',
			body.terms_and_conditions ?? body.general_terms ?? null
		);
		pushIf('payment_mode', body.payment_mode ?? null);
		pushIf('receiver_signature', body.receiver_signature ?? null);
		pushIf('company_signature', body.company_signature ?? null);
		pushIf('signatory_name', body.signatory_name ?? null);
		pushIf('signatory_designation', body.signatory_designation ?? null);

		// Frontend fields (new)
		pushIf('input_document', body.input_document ?? null);
		pushIf('list_of_deliverables', body.list_of_deliverables ?? null);
		pushIf('project_schedule', body.project_schedule ?? null);
		pushIf('software', body.software ?? null);
		pushIf('software_items', body.software_items ?? null);
		pushIf('duration', body.duration ?? null);
		pushIf('site_visit', body.site_visit ?? null);
		pushIf('quotation_validity', body.quotation_validity ?? null);
		pushIf('mode_of_delivery', body.mode_of_delivery ?? null);
		pushIf('revision', body.revision ?? null);
		pushIf('exclusions', body.exclusions ?? null);
		pushIf('billing_payment_terms', body.billing_payment_terms ?? null);
		// existing schema used annexure_confidentiality etc. keep other_terms mapping
		pushIf(
			'other_terms',
			body.other_terms ?? body.annexure_confidentiality ?? null
		);
		pushIf('additional_fields', body.additional_fields ?? null);
		pushIf('general_terms', body.general_terms ?? null);
		pushIf('payment_terms', body.payment_terms ?? body.payment_terms ?? null);
		pushIf('discussion', body.discussion ?? null);

		// JSON fields for various data structures
		pushIf('commercial_items', body.commercial_items ?? null);
		pushIf('disciplines', body.disciplines ?? null);
		pushIf('activities', body.activities ?? null);
		pushIf(
			'discipline_descriptions',
			sanitizeJsonStrings(body.discipline_descriptions ?? null)
		);
		pushIf('planning_activities_list', body.planning_activities_list ?? null);
		pushIf('documents_list', body.documents_list ?? null);
		pushIf(
			'planned_hours_by_discipline',
			body.planned_hours_by_discipline ?? null
		);
		pushIf(
			'actual_hours_by_discipline',
			body.actual_hours_by_discipline ?? null
		);
		pushIf(
			'planned_hours_per_activity',
			body.planned_hours_per_activity ?? null
		);
		pushIf('actual_hours_per_activity', body.actual_hours_per_activity ?? null);

		// If there are no columns to update, return 400
		if (setParts.length === 0) {
			return NextResponse.json(
				{
					success: false,
					error: 'No updatable columns found for proposals table',
				},
				{ status: 400 }
			);
		}

		// Append updated_at if present
		if (existing.has('updated_at')) {
			setParts.push('updated_at = NOW()');
		}

		const sql = `UPDATE proposals SET ${setParts.join(', ')} WHERE id = ? AND isDelete = 0`;
		values.push(id);

		await pool.beginTransaction();
		try {
			// The link check and the write share one transaction, and the
			// enquiry row is locked for it.
			if (leadLinkChanged && requestedLeadId !== null) {
				await assertSingleAuthoritativeLeadLink(
					pool,
					requestedLeadId,
					knownProposalId
				);
			}

			const [result] = await pool.execute(sql, values);

			if (result.affectedRows === 0) {
				await pool.rollback();
				return NextResponse.json(
					{ success: false, error: 'Proposal not found' },
					{ status: 404 }
				);
			}

			// The enquiry the Proposal left and the enquiry it joined both
			// record the canonical Proposal their live links allow. The
			// decision history stays.
			if (leadLinkChanged && previousLeadId !== null) {
				await refreshLeadProposalState(pool, previousLeadId);
				await syncCanonicalProposalLink(pool, previousLeadId);
			}
			if (
				leadLinkSupplied &&
				requestedLeadId !== null &&
				knownProposalId !== null
			) {
				await refreshLeadProposalState(pool, requestedLeadId);
				await syncCanonicalProposalLink(pool, requestedLeadId);
			}
			await pool.commit();
		} catch (transactionError) {
			await pool.rollback();
			throw transactionError;
		}

		return NextResponse.json({
			success: true,
			message: 'Proposal updated successfully',
		});
	} catch (error) {
		if (error instanceof LeadWorkflowError) {
			return NextResponse.json(
				{
					success: false,
					error: error.message,
					code: error.code,
				},
				{ status: error.status }
			);
		}
		console.error('Database error:', error);
		return NextResponse.json(
			{
				success: false,
				error: 'Failed to update proposal',
				details: error.message,
			},
			{ status: 500 }
		);
	} finally {
		if (pool) pool.release();
	}
}

export async function DELETE(request, { params }) {
	let pool;
	try {
		// RBAC: delete proposals
		const auth = await ensurePermission(
			request,
			RESOURCES.PROPOSALS,
			PERMISSIONS.DELETE
		);
		if (auth instanceof Response) return auth;

		const { id } = await params;

		// Get database connection
		const { dbConnect } = await import('@/utils/database');
		pool = await dbConnect();

		// The enquiry the Proposal belongs to. Deleting the Proposal changes
		// the enquiries canonical Proposal, so it is recomputed.
		const [linkRows] = await pool.execute(
			'SELECT lead_id FROM proposals WHERE id = ? AND isDelete = 0 LIMIT 1',
			[id]
		);
		const linkedLeadId = toNullableId(linkRows[0]?.lead_id);

		const [result] = await pool.execute(
			'UPDATE proposals SET isDelete = 1, canonical_lead_id = NULL WHERE id = ?',
			[id]
		);

		if (result.affectedRows === 0) {
			return NextResponse.json(
				{ success: false, error: 'Proposal not found' },
				{ status: 404 }
			);
		}

		if (linkedLeadId !== null) {
			await refreshLeadProposalState(pool, linkedLeadId);
			await syncCanonicalProposalLink(pool, linkedLeadId);
		}

		return NextResponse.json({
			success: true,
			message: 'Proposal deleted successfully',
		});
	} catch (error) {
		console.error('Database error:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to delete proposal' },
			{ status: 500 }
		);
	} finally {
		if (pool) pool.release();
	}
}

// PATCH — partial update (e.g. discussion field)
export async function PATCH(request, { params }) {
	let pool;
	try {
		const auth = await ensurePermission(
			request,
			RESOURCES.PROPOSALS,
			PERMISSIONS.UPDATE
		);
		if (auth instanceof Response) return auth;

		const { id } = await params;
		const body = await request.json();

		const allowed = ['discussion', 'notes', 'status', 'priority', 'progress'];
		const updates = Object.entries(body).filter(([k]) => allowed.includes(k));
		if (updates.length === 0) {
			return NextResponse.json(
				{ success: false, error: 'No valid fields to update' },
				{ status: 400 }
			);
		}

		const { dbConnect } = await import('@/utils/database');
		pool = await dbConnect();

		if (
			Object.prototype.hasOwnProperty.call(body, 'status') &&
			String(body.status).toUpperCase() !== 'REJECTED' &&
			(await hasColumn(pool, 'proposals', 'rejection_reason'))
		) {
			updates.push(['rejection_reason', null]);
		}

		const setClauses = updates.map(([k]) => `${k} = ?`).join(', ');
		const values = [...updates.map(([, v]) => v), id];
		await pool.execute(
			`UPDATE proposals SET ${setClauses}, updated_at = NOW() WHERE id = ? AND isDelete = 0`,
			values
		);

		return NextResponse.json({ success: true });
	} catch (error) {
		console.error('PATCH proposal error:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to update proposal' },
			{ status: 500 }
		);
	} finally {
		if (pool) pool.release();
	}
}
