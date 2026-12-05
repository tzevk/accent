/**
 * GET   /api/proposals/{id}/quotation
 *   The editable Quotation workspace: proposal title prefill, the single
 *   durable draft, and the saved revision history (newest first).
 * GET   /api/proposals/{id}/quotation?revision=N
 *   One saved revision, including its content, for reading or printing.
 * PUT   /api/proposals/{id}/quotation
 *   Save the draft. `version` 0 means no draft exists yet; every later save
 *   presents the version it read. `expectedRevision` is the latest saved
 *   revision number, or null when none exists.
 * POST  /api/proposals/{id}/quotation
 *   Save the next immutable revision from the same body shape. Content is
 *   sanitized first, then checked for completeness; the draft is removed in
 *   the same transaction as the revision insert.
 *
 * A stale draft version or a changed latest revision is a 409. Incomplete
 * content is a 422 with `issues`. Reading needs proposals:read; every write
 * needs proposals:update.
 */
import { NextResponse } from 'next/server';
import { ensurePermission } from '@/utils/api-permissions';
import { RESOURCES, PERMISSIONS } from '@/utils/permissions';
import { quotationContentSchema } from '@/lib/proposals/quotation';
import {
	QuotationConflictError,
	QuotationContentError,
	QuotationProposalNotFoundError,
	QuotationRequestError,
	getQuotationRevision,
	getQuotationWorkspace,
	publishQuotationRevision,
	saveQuotationDraft,
} from '@/server/proposals/quotation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

type JsonObject = Record<string, unknown>;

function parseProposalId(raw: string): number | null {
	if (!/^[1-9]\d*$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : null;
}

function parseRevision(raw: string): number | null {
	if (!/^(0|[1-9]\d*)$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : null;
}

function validationIssues(
	issues: readonly { message: string }[]
): { sectionId: string | null; message: string }[] {
	return issues.map((issue) => ({ sectionId: null, message: issue.message }));
}

function errorResponse(error: unknown): Response {
	if (error instanceof QuotationProposalNotFoundError) {
		return NextResponse.json(
			{ success: false, error: error.message },
			{ status: 404 }
		);
	}
	if (error instanceof QuotationConflictError) {
		return NextResponse.json(
			{ success: false, error: error.message },
			{ status: 409 }
		);
	}
	if (error instanceof QuotationContentError) {
		return NextResponse.json(
			{ success: false, error: error.message, issues: error.issues },
			{ status: 422 }
		);
	}
	if (error instanceof QuotationRequestError) {
		return NextResponse.json(
			{ success: false, error: error.message },
			{ status: 400 }
		);
	}
	console.error('Proposal quotation error:', error);
	return NextResponse.json(
		{
			success: false,
			error:
				error instanceof Error
					? error.message
					: 'Failed to process the Proposal Quotation',
		},
		{ status: 500 }
	);
}

function unauthorizedUser(): Response {
	return NextResponse.json(
		{ success: false, error: 'Unauthorized' },
		{ status: 401 }
	);
}

async function readBody(request: Request): Promise<JsonObject | null> {
	try {
		const body = (await request.json()) as unknown;
		return body !== null && typeof body === 'object' && !Array.isArray(body)
			? (body as JsonObject)
			: null;
	} catch {
		return null;
	}
}

function readWriteFields(body: JsonObject): {
	version: number;
	expectedRevision: number | null;
	content: unknown;
} | null {
	const version = body.version;
	if (
		typeof version !== 'number' ||
		!Number.isSafeInteger(version) ||
		version < 0
	) {
		return null;
	}

	const expectedRevision = body.expectedRevision;
	if (
		expectedRevision !== null &&
		(typeof expectedRevision !== 'number' ||
			!Number.isSafeInteger(expectedRevision) ||
			expectedRevision < 0)
	) {
		return null;
	}

	return {
		version,
		expectedRevision: expectedRevision as number | null,
		content: body.content,
	};
}

export async function GET(
	request: Request,
	{ params }: RouteContext
): Promise<Response> {
	const auth = await ensurePermission(
		request,
		RESOURCES.PROPOSALS,
		PERMISSIONS.READ
	);
	if (auth instanceof Response) return auth;
	if (!auth.authorized) return auth.response;

	try {
		const { id } = await params;
		const proposalId = parseProposalId(id);
		if (proposalId === null) {
			return NextResponse.json(
				{ success: false, error: 'Valid proposal id is required' },
				{ status: 400 }
			);
		}

		const url = new URL(request.url);
		if (url.searchParams.has('revision')) {
			const revisionNumber = parseRevision(
				url.searchParams.get('revision') ?? ''
			);
			if (revisionNumber === null) {
				return NextResponse.json(
					{
						success: false,
						error: 'revision must be a non-negative integer',
					},
					{ status: 400 }
				);
			}
			const revision = await getQuotationRevision(proposalId, revisionNumber);
			if (!revision) {
				return NextResponse.json(
					{ success: false, error: 'Quotation revision not found' },
					{ status: 404 }
				);
			}
			return NextResponse.json({ success: true, revision });
		}

		const workspace = await getQuotationWorkspace(proposalId);
		return NextResponse.json({
			success: true,
			draft: workspace.draft,
			revisions: workspace.revisions,
			proposalTitle: workspace.proposalTitle,
		});
	} catch (error: unknown) {
		return errorResponse(error);
	}
}

async function write(
	request: Request,
	{ params }: RouteContext,
	publish: boolean
): Promise<Response> {
	const auth = await ensurePermission(
		request,
		RESOURCES.PROPOSALS,
		PERMISSIONS.UPDATE
	);
	if (auth instanceof Response) return auth;
	if (!auth.authorized) return auth.response;

	const authorId = Number((auth.user as { id?: unknown } | undefined)?.id);
	if (!Number.isSafeInteger(authorId) || authorId <= 0) {
		return unauthorizedUser();
	}

	try {
		const { id } = await params;
		const proposalId = parseProposalId(id);
		if (proposalId === null) {
			return NextResponse.json(
				{ success: false, error: 'Valid proposal id is required' },
				{ status: 400 }
			);
		}

		const body = await readBody(request);
		if (!body) {
			return NextResponse.json(
				{ success: false, error: 'A JSON body is required' },
				{ status: 400 }
			);
		}
		const fields = readWriteFields(body);
		if (!fields) {
			return NextResponse.json(
				{
					success: false,
					error:
						'version and expectedRevision must be non-negative integers (expectedRevision may be null)',
				},
				{ status: 400 }
			);
		}

		const parsed = quotationContentSchema.safeParse(fields.content);
		if (!parsed.success) {
			return NextResponse.json(
				{
					success: false,
					error: 'Quotation content is invalid',
					issues: validationIssues(parsed.error.issues),
				},
				{ status: 422 }
			);
		}

		const input = {
			proposalId,
			version: fields.version,
			expectedRevision: fields.expectedRevision,
			content: parsed.data,
			authorId,
		};

		if (publish) {
			const revision = await publishQuotationRevision(input);
			return NextResponse.json({ success: true, revision }, { status: 201 });
		}

		const draft = await saveQuotationDraft(input);
		return NextResponse.json({ success: true, draft });
	} catch (error: unknown) {
		return errorResponse(error);
	}
}

export async function PUT(
	request: Request,
	context: RouteContext
): Promise<Response> {
	return write(request, context, false);
}

export async function POST(
	request: Request,
	context: RouteContext
): Promise<Response> {
	return write(request, context, true);
}
