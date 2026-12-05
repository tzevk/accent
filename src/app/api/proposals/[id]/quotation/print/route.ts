import { NextRequest, NextResponse } from 'next/server';
import {
	ensurePermission,
	PERMISSIONS,
	RESOURCES,
} from '@/utils/api-permissions';
import { getQuotationRevision } from '@/server/proposals/quotation';
import { renderQuotationPdf } from '@/lib/proposals/quotation-pdf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Chromium inflation plus a multi-page render can exceed Vercel's default
// execution budget; saved revisions still render in well under a second warm.
export const maxDuration = 60;

type PrintRouteContext = {
	params: Promise<{ id: string }>;
};

/**
 * GET /api/proposals/[id]/quotation/print?revision=N
 *
 * Prints one immutable saved revision. Authorization runs before the revision
 * lookup and before Chromium starts; the renderer reads only stored content.
 */
export async function GET(
	request: NextRequest,
	{ params }: PrintRouteContext
): Promise<Response> {
	const authResult = await ensurePermission(
		request,
		RESOURCES.PROPOSALS,
		PERMISSIONS.READ
	);
	if (authResult instanceof Response) return authResult;
	if (!authResult.authorized) return authResult.response;

	const { id: rawId } = await params;
	if (!/^\d+$/.test(rawId)) {
		return NextResponse.json(
			{ success: false, error: 'Invalid proposal id' },
			{ status: 400 }
		);
	}

	const revisionParam = new URL(request.url).searchParams.get('revision');
	if (revisionParam === null || !/^\d+$/.test(revisionParam)) {
		return NextResponse.json(
			{ success: false, error: 'A valid revision number is required' },
			{ status: 400 }
		);
	}

	const proposalId = Number(rawId);
	const revisionNumber = Number(revisionParam);
	if (
		!Number.isSafeInteger(proposalId) ||
		proposalId <= 0 ||
		!Number.isSafeInteger(revisionNumber)
	) {
		return NextResponse.json(
			{ success: false, error: 'Invalid proposal or revision number' },
			{ status: 400 }
		);
	}

	let revision;
	try {
		revision = await getQuotationRevision(proposalId, revisionNumber);
	} catch (error) {
		console.error('[quotation-print] revision lookup failed:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to load quotation revision' },
			{ status: 500 }
		);
	}

	if (!revision) {
		return NextResponse.json(
			{ success: false, error: 'Quotation revision not found' },
			{ status: 404 }
		);
	}

	try {
		const pdf = await renderQuotationPdf(revision.content, revision.number);
		if (pdf.byteLength === 0) {
			throw new Error('PDF renderer returned an empty document');
		}

		return new Response(new Uint8Array(pdf), {
			status: 200,
			headers: {
				'Content-Type': 'application/pdf',
				'Content-Disposition': `inline; filename="quotation-${proposalId}-rev-${String(
					revision.number
				).padStart(2, '0')}.pdf"`,
				'Cache-Control': 'private, no-store, max-age=0',
				'X-Content-Type-Options': 'nosniff',
			},
		});
	} catch (error) {
		console.error('[quotation-print] PDF generation failed:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to generate quotation PDF' },
			{ status: 500 }
		);
	}
}
