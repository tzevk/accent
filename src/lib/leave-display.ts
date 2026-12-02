/**
 * Client-side helpers for leave UI decisions.
 */

export interface LeaveAppLike {
	id: number;
	status: string;
	reviewed_at?: string | null;
}

/** How long an approved/rejected decision stays highlighted on the tile. */
export const DECISION_WINDOW_DAYS = 7;

/** Cap for the per-user "already shown" decision set. */
export const MAX_SEEN_DECISION_IDENTITIES = 20;

const SEEN_STORAGE_PREFIX = 'leaves:decision-toast-seen:';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export type DecisionKind = 'approved' | 'rejected';

export interface RecentDecision {
	id: number;
	kind: DecisionKind;
	/** ISO date the decision was made. */
	reviewedAt: string;
}

function toTime(value?: string | null): number | null {
	if (!value) return null;
	const t = Date.parse(value);
	return Number.isNaN(t) ? null : t;
}

function isDecisionStatus(status: string): status is DecisionKind {
	return status === 'approved' || status === 'rejected';
}

/**
 * Stable identity for one review. A request can be reopened and reviewed
 * again, so the id alone is not enough: the timestamp and outcome distinguish
 * successive reviews of the same application.
 */
export function decisionIdentity(app: LeaveAppLike): string | null {
	if (!isDecisionStatus(app.status)) return null;
	const at = toTime(app.reviewed_at);
	if (at === null) return null;
	return `${app.id}|${new Date(at).toISOString()}|${app.status}`;
}

function pickDecision(
	apps: LeaveAppLike[] | undefined | null,
	now: Date,
	isSeen?: (identity: string) => boolean
): RecentDecision | null {
	if (!apps || apps.length === 0) return null;

	const windowMs = DECISION_WINDOW_DAYS * 86_400_000;
	const nowMs = now.getTime();
	let best: {
		id: number;
		kind: DecisionKind;
		reviewedAt: string;
		at: number;
	} | null = null;

	for (const app of apps) {
		if (!isDecisionStatus(app.status)) continue;
		const at = toTime(app.reviewed_at);
		if (at === null) continue;
		if (nowMs - at > windowMs) continue;
		if (isSeen) {
			const identity = decisionIdentity(app);
			if (!identity || isSeen(identity)) continue;
		}
		if (!best || at > best.at) {
			best = {
				id: app.id,
				kind: app.status,
				reviewedAt: app.reviewed_at as string,
				at,
			};
		}
	}

	return best
		? { id: best.id, kind: best.kind, reviewedAt: best.reviewedAt }
		: null;
}

/**
 * Pick the most recent approved/rejected decision worth surfacing.
 *
 * - Ignores pending applications and reviews older than the window.
 * - Uses reviewed_at, not list position: the API can return newer-created
 *   pending requests ahead of recently reviewed decisions.
 *
 * @param apps       applications (server-ordered; order is not relied upon)
 * @param now        reference time (injectable for tests)
 */
export function pickRecentDecision(
	apps: LeaveAppLike[] | undefined | null,
	now: Date = new Date()
): RecentDecision | null {
	return pickDecision(apps, now);
}

/**
 * Newest recent decision whose review identity has not been surfaced yet.
 * This lets the toast skip earlier reviews that were already shown without
 * replaying every decision made since the last visit.
 *
 * @param apps       applications (server-ordered; order is not relied upon)
 * @param isSeen     predicate over decisionIdentity()
 * @param now        reference time (injectable for tests)
 */
export function pickRecentUnseenDecision(
	apps: LeaveAppLike[] | undefined | null,
	isSeen: (identity: string) => boolean,
	now: Date = new Date()
): RecentDecision | null {
	return pickDecision(apps, now, isSeen);
}

function browserStorage(): StorageLike | null {
	if (typeof window === 'undefined') return null;
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
}

function seenStorageKey(userId: number | string): string {
	return `${SEEN_STORAGE_PREFIX}${userId}`;
}

/**
 * Identities this user has already been toasted about in this session.
 * Corrupt or foreign storage contents are treated as empty.
 */
export function readSeenDecisionIdentities(
	userId: number | string,
	storage: StorageLike | null = browserStorage()
): string[] {
	if (!storage) return [];
	try {
		const raw = storage.getItem(seenStorageKey(userId));
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const valid = parsed.filter(
			(value): value is string => typeof value === 'string' && value.length > 0
		);
		return Array.from(new Set(valid)).slice(-MAX_SEEN_DECISION_IDENTITIES);
	} catch {
		return [];
	}
}

/** Has the login toast for this review already been shown to this user? */
export function isDecisionToastShown(
	userId: number | string,
	identity: string,
	storage: StorageLike | null = browserStorage()
): boolean {
	return readSeenDecisionIdentities(userId, storage).includes(identity);
}

/** Remember a shown decision without unbounded sessionStorage growth. */
export function markDecisionToastShown(
	userId: number | string,
	identity: string,
	storage: StorageLike | null = browserStorage()
): void {
	markDecisionsToastShown(userId, [identity], storage);
}

/**
 * Remember a batch of decisions as shown. The login toast surfaces only the
 * newest unseen review, so older reviews in the same batch must not queue up
 * as future popups.
 */
export function markDecisionsToastShown(
	userId: number | string,
	identities: readonly string[],
	storage: StorageLike | null = browserStorage()
): void {
	const valid = identities.filter((identity) => Boolean(identity));
	if (valid.length === 0) return;
	const seen = readSeenDecisionIdentities(userId, storage);
	const merged = Array.from(new Set([...seen, ...valid])).slice(
		-MAX_SEEN_DECISION_IDENTITIES
	);
	try {
		storage?.setItem(seenStorageKey(userId), JSON.stringify(merged));
	} catch {
		/* storage unavailable — worst case the toast repeats on navigation */
	}
}
