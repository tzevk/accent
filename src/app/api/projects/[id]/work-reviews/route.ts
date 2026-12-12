/**
 * GET/POST /api/projects/[id]/work-reviews
 *
 * A Project Lead records optional evidence that they reviewed this Project's
 * recorded work for one Employee and IST month. Payroll treats the review as
 * supporting evidence only: nothing here gates draft creation, submission, or
 * finalization, and the response never contains pay, Pay Basis, or Payroll
 * Slip data.
 *
 * Authorization is the existing Project Lead policy: the caller must lead this
 * Project and the shared policy must keep Project Activity editable. A global
 * payroll grant, broad Update grant, or membership alone cannot review work.
 */

import type { PoolConnection } from 'mysql2/promise';
import {
	loadLeadPolicy,
	projectAccessDeniedResponse,
	requireProjectAccess,
} from '@/lib/project-rights';
import {
	evidenceCoversProject,
	normalizeProjectWorkReviewAction,
	normalizeProjectWorkReviewMonth,
	normalizeProjectWorkReviewNote,
	normalizeReviewEmployeeId,
} from '@/lib/project-work-reviews';
import { istDate } from '@/lib/work-periods';
import { readTimesheetWorkEvidence } from '@/server/timesheet-submission/store';
import {
	readProjectWorkReviewRoster,
	recordProjectWorkReview,
} from '@/server/project-work-reviews/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type JsonBody = Record<string, unknown>;

function jsonError(status: number, code: string, error: string): Response {
	return Response.json({ success: false, code, error }, { status });
}

function denied(): Response {
	return projectAccessDeniedResponse();
}

function reviewAuthority(rights: {
	isLead?: boolean;
	sections?: Record<string, { edit?: boolean } | undefined>;
}): boolean {
	return (
		rights?.isLead === true &&
		rights?.sections?.project_activity?.edit === true
	);
}

function projectIdOf(project: Record<string, unknown>): number | null {
	const projectId = Number(project.project_id ?? project.id);
	return Number.isSafeInteger(projectId) && projectId > 0 ? projectId : null;
}

async function readBody(request: Request): Promise<JsonBody | null> {
	try {
		const body: unknown = await request.json();
		return body && typeof body === 'object' && !Array.isArray(body)
			? (body as JsonBody)
			: null;
	} catch {
		return null;
	}
}

export async function GET(
	request: Request,
	{ params }: { params: Promise<{ id: string }> }
) {
	const { id } = await params;
	if (!id) return jsonError(400, 'PROJECT_REQUIRED', 'Project ID is required.');

	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;
	const { project, rights, db, ownsDb } = access;

	try {
		if (!reviewAuthority(rights)) return denied();
		const projectId = projectIdOf(project);
		if (!projectId) {
			return jsonError(
				500,
				'PROJECT_INVALID',
				'Project identity is invalid.'
			);
		}
		const requested = new URL(request.url).searchParams.get('month');
		const month = requested
			? normalizeProjectWorkReviewMonth(requested)
			: istDate(Date.now()).slice(0, 7);
		if (!month) {
			return jsonError(
				400,
				'PROJECT_WORK_REVIEW_INVALID',
				'month must be a real calendar month in YYYY-MM form.'
			);
		}
		const employees = await readProjectWorkReviewRoster(
			db as unknown as PoolConnection,
			projectId,
			month
		);
		return Response.json({
			success: true,
			data: { month, employees },
		});
	} catch (error: unknown) {
		console.error('[project-work-reviews] read failed', error);
		return jsonError(
			500,
			'PROJECT_WORK_REVIEW_FAILED',
			'Project work reviews could not be loaded.'
		);
	} finally {
		if (ownsDb) db.release?.();
	}
}

export async function POST(
	request: Request,
	{ params }: { params: Promise<{ id: string }> }
) {
	const { id } = await params;
	if (!id) return jsonError(400, 'PROJECT_REQUIRED', 'Project ID is required.');

	const access = await requireProjectAccess(request, id, {
		getLeadPolicy: loadLeadPolicy,
	});
	if ('response' in access) return access.response;
	const { project, rights, user, db, ownsDb } = access;

	try {
		if (!reviewAuthority(rights)) return denied();
		const projectId = projectIdOf(project);
		if (!projectId) {
			return jsonError(
				500,
				'PROJECT_INVALID',
				'Project identity is invalid.'
			);
		}

		const body = await readBody(request);
		if (!body) {
			return jsonError(
				400,
				'PROJECT_WORK_REVIEW_INVALID',
				'A valid JSON request body is required.'
			);
		}
		const month = normalizeProjectWorkReviewMonth(body.month);
		if (!month) {
			return jsonError(
				400,
				'PROJECT_WORK_REVIEW_INVALID',
				'month must be a real calendar month in YYYY-MM form.'
			);
		}
		const action = normalizeProjectWorkReviewAction(body.action);
		if (!action) {
			return jsonError(
				400,
				'PROJECT_WORK_REVIEW_INVALID',
				'action must be review or withdraw.'
			);
		}
		const employeeId = normalizeReviewEmployeeId(body.employee_id);
		if (!employeeId) {
			return jsonError(
				400,
				'PROJECT_WORK_REVIEW_INVALID',
				'A valid Employee is required.'
			);
		}
		const noteResult = normalizeProjectWorkReviewNote(body.note);
		if (!noteResult.ok) {
			return jsonError(
				400,
				'PROJECT_WORK_REVIEW_INVALID',
				noteResult.detail
			);
		}

		const now = new Date();
		if (action === 'review') {
			// A new review or correction must point at this Project's work. A
			// withdrawal stays possible after the source work changes, so a
			// forgotten review can always be cleared.
			const evidence = await readTimesheetWorkEvidence(
				db as unknown as PoolConnection,
				employeeId,
				month,
				now.toISOString()
			);
			if (!evidence.ok) {
				return jsonError(
					evidence.problem === 'work_read_failed' ? 500 : 422,
					evidence.problem === 'work_read_failed'
						? 'PROJECT_WORK_READ_FAILED'
						: 'PROJECT_WORK_EVIDENCE_INVALID',
					evidence.detail
				);
			}
			if (!evidenceCoversProject(evidence.evidence, project)) {
				return jsonError(
					422,
					'PROJECT_WORK_NOT_FOUND',
					'This Employee has no recorded work on this Project in that month.'
				);
			}
		}

		const result = await recordProjectWorkReview({
			projectId,
			employeeId,
			userId: Number(user.id),
			month,
			action,
			note: noteResult.note,
			now,
		});
		if (!result.ok) {
			if (result.problem === 'review_not_found') {
				return jsonError(
					409,
					'PROJECT_WORK_REVIEW_NOT_FOUND',
					result.detail
				);
			}
			if (result.problem === 'project_not_found') return denied();
			return jsonError(500, 'PROJECT_WORK_REVIEW_FAILED', result.detail);
		}
		return Response.json({ success: true, data: { review: result.review } });
	} catch (error: unknown) {
		console.error('[project-work-reviews] write failed', error);
		return jsonError(
			500,
			'PROJECT_WORK_REVIEW_FAILED',
			'The Project work review could not be recorded.'
		);
	} finally {
		if (ownsDb) db.release?.();
	}
}
