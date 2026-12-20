import {
	COMMERCIAL_SECTION,
	PROJECT_ACCESS_DENIED,
	buildSectionUpdate,
	filterProjectForRights,
	findManhoursWageViolation,
	isSectionId,
	loadLeadPolicy,
	parseManhoursRows,
	preserveManhoursWages,
	requireProjectAccess,
	validateSectionWrite,
} from '@/lib/project-rights';
import { sanitizeOptionalRichText } from '@/lib/sanitize-fields';

// Rich-text columns keep the previous write-path sanitization.
const RICH_TEXT_COLUMNS = ['description', 'additional_scope', 'scope_of_work'];

// GET specific project
export async function GET(request, { params }) {
	const { id } = await params;
	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;

	const { project, rights, db, ownsDb } = access;
	try {
		let projectActivities = [];
		const activityKey =
			project.project_id ?? project.id ?? project.project_code ?? null;
		if (rights.sections.project_activity.read && activityKey !== null) {
			try {
				const [activities] = await db.execute(
					`SELECT * FROM project_activities WHERE project_id = ? ORDER BY created_at DESC`,
					[activityKey]
				);
				projectActivities = activities || [];
			} catch (actError) {
				console.warn(
					'Could not fetch project activities:',
					actError.message || actError
				);
				projectActivities = [];
			}
		}

		const jsonListFields = [
			'planning_activities_list',
			'documents_list',
			'input_documents_list',
			'documents_received_list',
			'documents_issued_list',
			'project_handover_list',
			'project_manhours_list',
			'project_query_log_list',
			'project_assumption_list',
			'project_lessons_learnt_list',
			'project_schedule_list',
			'kickoff_meetings_list',
			'internal_meetings_list',
			'software_items',
			'project_activities_list',
		];
		for (const field of jsonListFields) {
			if (typeof project[field] === 'string') {
				try {
					project[field] = JSON.parse(project[field]);
				} catch {
					project[field] = [];
				}
			}
		}

		if (
			rights.sections.project_activity.read &&
			Array.isArray(project.project_activities_list) &&
			project.project_activities_list.length > 0 &&
			activityKey !== null
		) {
			try {
				const [assignments] = await db.execute(
					'SELECT * FROM user_activity_assignments WHERE project_id = ?',
					[activityKey]
				);
				if (assignments && assignments.length > 0) {
					const assignmentMap = new Map();
					for (const assignment of assignments) {
						assignmentMap.set(assignment.activity_name, assignment);
					}

					project.project_activities_list = project.project_activities_list.map(
						(activity) => {
							const assignment = assignmentMap.get(activity.name);
							if (!assignment) return activity;
							return {
								...activity,
								assigned_user: assignment.user_id
									? String(assignment.user_id)
									: activity.assigned_user || '',
								due_date: assignment.due_date || activity.due_date || '',
								priority: assignment.priority || activity.priority || 'MEDIUM',
							};
						}
					);
				}
			} catch (assignErr) {
				console.warn(
					'Could not merge activity assignments:',
					assignErr.message || assignErr
				);
			}
		}

		const filtered = filterProjectForRights(
			{ ...project, project_activities: projectActivities },
			rights
		);

		return Response.json({
			success: true,
			data: filtered,
			rights,
		});
	} catch (error) {
		console.error('Database error:', error);
		const details = error?.message || String(error);
		return Response.json(
			{
				success: false,
				error: 'Failed to fetch project',
				details,
			},
			{ status: 500 }
		);
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (e) {
				console.warn(
					'Error releasing DB connection in GET /api/projects/[id]:',
					e?.message || e
				);
			}
		}
	}
}

/**
 * Save the manhours section under a row lock. Reads never carry wages to
 * project staff, so their saves arrive without them: the stored wages of
 * matched rows are restored from the locked row, and a wage change from an
 * actor without `payroll:update` rejects the whole save. Client rates and
 * hours are editable by every actor who holds the section edit right.
 */
async function updateManhoursSection({
	db,
	keyColumn,
	keyValue,
	section,
	values,
	options,
	rights,
}) {
	if (!db.beginTransaction || !db.commit || !db.rollback) {
		throw new Error('The project connection cannot start a transaction');
	}

	await db.beginTransaction();

	let committed = false;
	try {
		const [rows] = await db.execute(
			`SELECT project_manhours_list FROM projects WHERE ${keyColumn} = ? AND isDelete = 0 FOR UPDATE`,
			[keyValue]
		);
		const storedRow = Array.isArray(rows) ? rows[0] : null;
		if (!storedRow) {
			await db.rollback();
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		const storedList = storedRow.project_manhours_list;
		const incomingRows = parseManhoursRows(values.project_manhours_list);
		if (!incomingRows) {
			await db.rollback();
			return Response.json(
				{
					success: false,
					error: 'project_manhours_list must be a JSON array of rows',
					code: 'INVALID_VALUES',
				},
				{ status: 400 }
			);
		}

		const violation = findManhoursWageViolation(incomingRows, storedList, {
			allowWageUpdate: rights.payroll?.update === true,
		});
		if (violation) {
			await db.rollback();
			return Response.json(
				{
					success: false,
					error: violation.error,
					code: violation.code,
					...(violation.field ? { field: violation.field } : {}),
				},
				{ status: 403 }
			);
		}

		const mergedValues = {
			...values,
			project_manhours_list: preserveManhoursWages(incomingRows, storedList),
		};
		const built = buildSectionUpdate(section, mergedValues, options);
		if (!built.ok) {
			await db.rollback();
			return Response.json(
				{ success: false, error: built.error, code: built.code },
				{ status: 400 }
			);
		}

		const { columns, params } = built.update;
		const setParts = columns.map((column) => `${column} = ?`);
		const sql = `UPDATE projects SET ${setParts.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE ${keyColumn} = ? AND isDelete = 0`;
		const [result] = await db.execute(sql, [...params, keyValue]);
		if (!result || (result.affectedRows ?? 0) === 0) {
			await db.rollback();
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		await db.commit();
		committed = true;

		return Response.json({
			success: true,
			section,
			updated: columns,
			message: 'Project updated successfully',
		});
	} catch (error) {
		if (!committed) {
			try {
				await db.rollback();
			} catch (rollbackError) {
				console.warn(
					'Manhours update rollback failed:',
					rollbackError?.message || rollbackError
				);
			}
		}
		throw error;
	}
}

// PUT - Update one project section
export async function PUT(request, context) {
	const { id } = await context.params;
	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;

	const { project, rights, db, ownsDb } = access;

	try {
		let body;
		try {
			body = await request.json();
		} catch {
			body = null;
		}

		const section =
			typeof body?.section === 'string' ? body.section.trim() : '';
		if (!section) {
			return Response.json(
				{ success: false, error: 'A project section is required' },
				{ status: 400 }
			);
		}

		const values = body?.values;
		if (!values || typeof values !== 'object' || Array.isArray(values)) {
			return Response.json(
				{ success: false, error: 'values must be an object' },
				{ status: 400 }
			);
		}

		const isCommercial = section === COMMERCIAL_SECTION;
		if (!isCommercial && !isSectionId(section)) {
			return Response.json(
				{ success: false, error: `Unknown project section "${section}"` },
				{ status: 400 }
			);
		}

		// Sanitize rich text before validation so only the sanitized value is
		// ever persisted or echoed back.
		const preparedValues = { ...values };
		for (const column of RICH_TEXT_COLUMNS) {
			if (column in preparedValues) {
				preparedValues[column] = sanitizeOptionalRichText(
					preparedValues[column]
				);
			}
		}

		const options = isCommercial
			? { commercialEdit: rights.commercial?.edit || [] }
			: {};

		if (!isCommercial) {
			if (!(rights.editableSections || []).includes(section)) {
				return Response.json(
					{ success: false, error: PROJECT_ACCESS_DENIED },
					{ status: 403 }
				);
			}
		}

		const validation = validateSectionWrite(section, preparedValues, options);
		if (!validation.ok) {
			const status =
				isCommercial && validation.code === 'PROTECTED_FIELD' ? 403 : 400;
			return Response.json(
				{ success: false, error: validation.error, code: validation.code },
				{ status }
			);
		}

		const built = buildSectionUpdate(section, preparedValues, options);
		if (!built.ok) {
			return Response.json(
				{ success: false, error: built.error, code: built.code },
				{ status: 400 }
			);
		}

		const { columns, params } = built.update;
		if (columns.length === 0) {
			return Response.json(
				{ success: false, error: 'values must contain at least one field' },
				{ status: 400 }
			);
		}

		// Resolve the real key of the row the access helper already resolved.
		// The runtime schema uses numeric `id` as PK; the baseline uses
		// `project_id`.
		const keyColumn =
			project.id !== undefined && project.id !== null ? 'id' : 'project_id';
		const keyValue = project[keyColumn];
		if (keyValue === undefined || keyValue === null) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		// Manhours saves go through the locked path so stored wages survive
		// a sanitized read-save and hostile wage edits are refused against
		// the locked row, not the unlocked access read.
		if (!isCommercial && section === 'project_manhours') {
			return await updateManhoursSection({
				db,
				keyColumn,
				keyValue,
				section,
				values: preparedValues,
				options,
				rights,
			});
		}

		const setParts = columns.map((column) => `${column} = ?`);
		const sql = `UPDATE projects SET ${setParts.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE ${keyColumn} = ? AND isDelete = 0`;

		const [result] = await db.execute(sql, [...params, keyValue]);
		if (!result || (result.affectedRows ?? 0) === 0) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		return Response.json({
			success: true,
			section,
			updated: columns,
			message: 'Project updated successfully',
		});
	} catch (error) {
		console.error('Project section update error:', error);
		return Response.json(
			{
				success: false,
				error: 'Failed to update project',
				details: error?.message || 'Unknown error',
			},
			{ status: 500 }
		);
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn('Error releasing DB connection in PUT:', error?.message);
			}
		}
	}
}

// DELETE project
export async function DELETE(request, { params }) {
	const { id } = await params;
	const access = await requireProjectAccess(request, id);
	if ('response' in access) return access.response;

	const { project, rights, db, ownsDb } = access;

	try {
		if (!rights.canPerform.delete) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		// Soft-delete the row the access helper resolved, using its real
		// key: the runtime schema uses numeric `id`, the baseline uses
		// `project_id`.
		const keyColumn =
			project.id !== undefined && project.id !== null ? 'id' : 'project_id';
		const keyValue = project[keyColumn];
		if (keyValue === undefined || keyValue === null) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		const [result] = await db.execute(
			`UPDATE projects SET isDelete = 1 WHERE ${keyColumn} = ? AND isDelete = 0`,
			[keyValue]
		);

		if (!result || (result.affectedRows ?? 0) === 0) {
			return Response.json(
				{ success: false, error: PROJECT_ACCESS_DENIED },
				{ status: 403 }
			);
		}

		return Response.json({
			success: true,
			message: 'Project deleted successfully',
		});
	} catch (error) {
		console.error('Project delete error:', error);
		return Response.json(
			{
				success: false,
				error: 'Failed to delete project',
			},
			{ status: 500 }
		);
	} finally {
		if (ownsDb) {
			try {
				db.release?.();
			} catch (error) {
				console.warn(
					'Error releasing DB connection in DELETE:',
					error?.message
				);
			}
		}
	}
}
