import { dbConnect } from '@/utils/database';
import {
	ensurePermission,
	RESOURCES,
	PERMISSIONS,
} from '@/utils/api-permissions';
import { renderCashVoucherPrintDocument } from '@/lib/cash-voucher-print';

/**
 * GET /api/admin/cash-vouchers/download?id=X[&secondId=Y][&print=true]
 * Standalone half-A4 paper voucher print document with a manual Print /
 * Save as PDF toolbar. `secondId` stacks another voucher in the bottom half
 * of the same A4 sheet; `print=true` auto-prints once fonts finish loading.
 * A plain open stays a preview. Deleted vouchers return 404.
 */
export async function GET(request) {
	let db;

	try {
		// RBAC check
		const authResult = await ensurePermission(
			request,
			RESOURCES.CASH_VOUCHER,
			PERMISSIONS.READ
		);
		if (authResult instanceof Response) return authResult;
		if (!authResult.authorized) return authResult.response;

		const { searchParams } = new URL(request.url);
		const id = searchParams.get('id');
		const secondId = searchParams.get('secondId');

		if (!id) {
			return new Response('Voucher ID is required', { status: 400 });
		}
		if (secondId && secondId === id) {
			return new Response('Second voucher must be different from the first', {
				status: 400,
			});
		}

		db = await dbConnect();

		const ids = secondId ? [id, secondId] : [id];
		const placeholders = ids.map(() => '?').join(', ');
		const [vouchers] = await db.execute(
			`SELECT * FROM cash_vouchers WHERE id IN (${placeholders}) AND (isDelete IS NULL OR isDelete = 0)`,
			ids
		);
		const byId = new Map(vouchers.map((row) => [String(row.id), row]));
		const voucher = byId.get(String(id));

		if (!voucher) {
			return new Response('Voucher not found', { status: 404 });
		}

		const secondVoucher = secondId ? byId.get(String(secondId)) : null;
		if (secondId && !secondVoucher) {
			return new Response('Second voucher not found', { status: 404 });
		}
		if (secondVoucher && String(secondVoucher.id) === String(voucher.id)) {
			return new Response('Second voucher must be different from the first', {
				status: 400,
			});
		}

		const parseLineItems = (row) =>
			typeof row.line_items === 'string'
				? JSON.parse(row.line_items || '[]')
				: row.line_items || [];
		const [optionRows] = await db.execute(
			`SELECT id, voucher_number, voucher_date, paid_to
			 FROM cash_vouchers
			 WHERE (isDelete IS NULL OR isDelete = 0) AND id <> ?
			 ORDER BY created_at DESC, id DESC
			 LIMIT 200`,
			[id]
		);

		const html = renderCashVoucherPrintDocument({
			voucher,
			lineItems: parseLineItems(voucher),
			secondVoucher,
			secondLineItems: secondVoucher ? parseLineItems(secondVoucher) : [],
			voucherOptions: optionRows,
		});

		return new Response(html, {
			headers: {
				'Content-Type': 'text/html; charset=utf-8',
			},
		});
	} catch (error) {
		console.error('Download cash voucher error:', error?.message);
		return new Response('Failed to generate voucher', { status: 500 });
	} finally {
		if (db && typeof db.release === 'function') {
			try {
				db.release();
			} catch (e) {
				/* ignore */
			}
		}
	}
}
