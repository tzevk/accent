/**
 * Shared assignment target and catalog identity helpers.
 *
 * Project and user activity assignment routes both persist assignments from
 * the same modal payload. Keeping the target normalization here prevents the
 * two write paths from drifting on Employee links or catalog identity.
 */

export function isVendorLinkedUser(
	user: Record<string, unknown> | null | undefined
): boolean {
	const vendorId = user?.vendor_id;
	return (
		vendorId !== null &&
		vendorId !== undefined &&
		String(vendorId).trim() !== ''
	);
}

/**
 * The canonical Employee link for an assignment target. A vendor-linked
 * External Team Member keeps the Employee reference empty even when a legacy
 * row carries a stale link or the client supplies one.
 */
export function canonicalEmployeeId(
	user: Record<string, unknown> | null | undefined
): number | null {
	if (!user || isVendorLinkedUser(user)) return null;
	const value = user.employee_id;
	if (value === null || value === undefined || value === '') return null;
	const id = Number(value);
	return Number.isFinite(id) ? id : null;
}

/**
 * The stable catalog Activity identity for a stored assignment. Older modal
 * payloads put the Activity Master id in `activity_id`; newer callers may
 * send `catalog_activity_id` explicitly.
 */
export function canonicalCatalogActivityId(
	assignment: Record<string, unknown> | null | undefined
): unknown {
	const explicit = assignment?.catalog_activity_id;
	if (
		explicit !== null &&
		explicit !== undefined &&
		String(explicit).trim() !== ''
	) {
		return explicit;
	}
	const value = assignment?.activity_id;
	if (value === null || value === undefined || String(value).trim() === '') {
		return null;
	}
	return value;
}
