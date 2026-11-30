import { getCurrentUser } from '@/utils/api-permissions';
import { canReadLeadAudit } from '@/server/reports/lead-audit/access';
import { readLeadAuditClock } from '@/server/reports/lead-audit/clock';
import { withLeadAuditConnection } from '@/server/reports/lead-audit/connection';
import {
	parseLeadAuditFilters,
	parseLeadAuditPagination,
} from '@/server/reports/lead-audit/filters';
import {
	readInvestigationDetail,
	readInvestigationList,
} from '@/server/reports/lead-audit/investigation';
import { LeadAuditValidationError } from '@/server/reports/lead-audit/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
	const user = await getCurrentUser(request);
	if (!user)
		return Response.json(
			{ success: false, error: 'Unauthorized' },
			{ status: 401 }
		);
	if (!canReadLeadAudit(user)) {
		return Response.json(
			{
				success: false,
				error:
					'The Lead Audit report requires both the Reports read grant and the Leads read grant',
			},
			{ status: 403 }
		);
	}

	try {
		const params = new URL(request.url).searchParams;
		const mode = params.get('mode') ?? 'decisions';
		if (mode !== 'decisions' && mode !== 'open') {
			throw new LeadAuditValidationError(
				'invalid_mode',
				'Choose Disqualify decisions or Open Leads.'
			);
		}
		const caseRef = params.get('case_id');
		const id = caseRef === null ? null : Number(caseRef);
		if (
			caseRef !== null &&
			(!/^[1-9]\d*$/.test(caseRef) || !Number.isSafeInteger(id))
		) {
			throw new LeadAuditValidationError(
				'invalid_case',
				'Choose a valid investigation case.'
			);
		}
		const pagination = parseLeadAuditPagination(params);
		const data = await withLeadAuditConnection(async (db) => {
			const clock = await readLeadAuditClock(db);
			const filters = parseLeadAuditFilters(params, clock.today);
			return id === null
				? readInvestigationList(db, filters, clock, mode, pagination)
				: readInvestigationDetail(db, filters, clock, mode, id);
		});
		if (data === null) {
			return Response.json(
				{
					success: false,
					error: 'This case is no longer in the current results.',
				},
				{ status: 404 }
			);
		}
		return Response.json({ success: true, data });
	} catch (error) {
		if (error instanceof LeadAuditValidationError) {
			return Response.json(
				{ success: false, error: error.message, code: error.code },
				{ status: 422 }
			);
		}
		console.error('Lead Audit investigation error:', error);
		return Response.json(
			{ success: false, error: 'Failed to load Lead Audit investigation.' },
			{ status: 500 }
		);
	}
}
