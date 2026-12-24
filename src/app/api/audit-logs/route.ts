import { NextResponse } from 'next/server';
import { z } from 'zod';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { dbConnect } from '@/utils/database';
import {
	getCurrentUser,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { hasPermission } from '@/utils/rbac';
import {
	AUDIT_SOURCES,
	type AuditLogResponse,
	type AuditSource,
} from '@/lib/audit-log';
import { queryAuditLogs } from '@/server/audit-log/query';

const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / 100);
const INT_MAX = 2_147_483_647;

const isCalendarDate = (value: string): boolean => {
	const [year, month, day] = value.split('-').map(Number);
	if (
		!Number.isInteger(year) ||
		!Number.isInteger(month) ||
		!Number.isInteger(day)
	) {
		return false;
	}
	if (month < 1 || month > 12 || day < 1) return false;
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
		month - 1
	];
	return day <= days;
};

const dateSchema = z
	.string()
	.trim()
	.regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD')
	.refine(isCalendarDate, 'Date is not a calendar date');

const optionalParam = <T extends z.ZodType>(schema: T) =>
	z.preprocess(
		(value) =>
			typeof value === 'string' && value.trim() === '' ? undefined : value,
		schema.optional()
	);

const positiveIntegerSchema = (max: number) =>
	z
		.string()
		.trim()
		.regex(/^\d+$/)
		.transform(Number)
		.pipe(z.number().int().min(1).max(max));

const auditLogQuerySchema = z
	.object({
		page: optionalParam(positiveIntegerSchema(MAX_PAGE)),
		limit: optionalParam(positiveIntegerSchema(100)),
		source: optionalParam(z.enum(AUDIT_SOURCES)),
		action: optionalParam(z.string().trim().min(1)),
		resource: optionalParam(z.string().trim().min(1)),
		user_id: optionalParam(positiveIntegerSchema(INT_MAX)),
		start_date: optionalParam(dateSchema),
		end_date: optionalParam(dateSchema),
		search: optionalParam(z.string().trim().min(1)),
	})
	.refine(
		(data) =>
			data.start_date === undefined ||
			data.end_date === undefined ||
			data.start_date <= data.end_date,
		{
			message: 'start_date must not be after end_date',
			path: ['start_date'],
		}
	);

/**
 * GET /api/audit-logs
 * One newest-first page across the audit sources this reader may see.
 *
 * Query params: page (1), limit (20, max 100), source, action, resource,
 * user_id, start_date, end_date (YYYY-MM-DD, inclusive), search (actor name).
 * An empty param counts as absent.
 */
export async function GET(request: Request) {
	const currentUser = await getCurrentUser(request);
	if (!currentUser) {
		return NextResponse.json(
			{ success: false, error: 'Unauthorized' },
			{ status: 401 }
		);
	}

	const isSuperAdmin = Boolean(currentUser.is_super_admin);
	const canReadUsers = hasPermission(
		currentUser,
		RESOURCES.USERS,
		PERMISSIONS.READ
	);
	const canReadAdminAuditLogs = hasPermission(
		currentUser,
		RESOURCES.ADMIN_AUDIT_LOGS,
		PERMISSIONS.READ
	);
	const canReadPayroll = hasPermission(
		currentUser,
		RESOURCES.PAYROLL,
		PERMISSIONS.READ
	);

	// Page admission needs users:read or admin_audit_logs:read (or super
	// admin); payroll:read alone does not open the page.
	if (!isSuperAdmin && !canReadUsers && !canReadAdminAuditLogs) {
		return NextResponse.json(
			{ success: false, error: 'Forbidden' },
			{ status: 403 }
		);
	}

	const permittedSources: AuditSource[] = AUDIT_SOURCES.filter((source) => {
		switch (source) {
			case 'access':
				return isSuperAdmin || canReadUsers || canReadAdminAuditLogs;
			case 'payroll':
				return isSuperAdmin || canReadPayroll;
			case 'activity':
				return isSuperAdmin || canReadAdminAuditLogs;
		}
	});

	const { searchParams } = new URL(request.url);
	const requestedSource = searchParams.get('source');
	if (
		requestedSource !== null &&
		(AUDIT_SOURCES as readonly string[]).includes(requestedSource) &&
		!permittedSources.includes(requestedSource as AuditSource)
	) {
		return NextResponse.json(
			{ success: false, error: 'Forbidden' },
			{ status: 403 }
		);
	}

	const parsed = auditLogQuerySchema.safeParse({
		page: searchParams.get('page') ?? undefined,
		limit: searchParams.get('limit') ?? undefined,
		source: searchParams.get('source') ?? undefined,
		action: searchParams.get('action') ?? undefined,
		resource: searchParams.get('resource') ?? undefined,
		user_id: searchParams.get('user_id') ?? undefined,
		start_date: searchParams.get('start_date') ?? undefined,
		end_date: searchParams.get('end_date') ?? undefined,
		search: searchParams.get('search') ?? undefined,
	});
	if (!parsed.success) {
		return NextResponse.json(
			{ success: false, error: 'Invalid query parameters' },
			{ status: 400 }
		);
	}
	const page = parsed.data.page ?? 1;
	const limit = parsed.data.limit ?? 20;

	let db: PoolConnection | undefined;
	try {
		const connection = (await dbConnect()) as PoolConnection;
		db = connection;
		const ddb = drizzle({ client: connection });
		const result = await queryAuditLogs(
			ddb,
			{
				page,
				limit,
				source: parsed.data.source,
				action: parsed.data.action,
				resource: parsed.data.resource,
				userId: parsed.data.user_id,
				startDate: parsed.data.start_date,
				endDate: parsed.data.end_date,
				search: parsed.data.search,
			},
			permittedSources
		);
		const body: AuditLogResponse = {
			success: true,
			data: result.entries,
			pagination: {
				page,
				limit,
				total: result.total,
				totalPages: Math.ceil(result.total / limit),
			},
			sources: permittedSources,
			resources: result.resources,
		};
		return NextResponse.json(body);
	} catch (error) {
		console.error('Error fetching audit logs:', error);
		return NextResponse.json(
			{ success: false, error: 'Failed to fetch audit logs' },
			{ status: 500 }
		);
	} finally {
		if (db) await db.release();
	}
}
