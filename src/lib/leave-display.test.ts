import { beforeEach, describe, expect, it } from 'vitest';
import {
	DECISION_WINDOW_DAYS,
	MAX_SEEN_DECISION_IDENTITIES,
	decisionIdentity,
	isDecisionToastShown,
	markDecisionToastShown,
	markDecisionsToastShown,
	pickRecentDecision,
	pickRecentUnseenDecision,
	readSeenDecisionIdentities,
} from '@/lib/leave-display';

const NOW = new Date('2026-08-25T10:00:00Z');
const daysAgo = (n: number) =>
	new Date(NOW.getTime() - n * 86_400_000).toISOString();

interface MemoryStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

function memoryStorage(): MemoryStorage {
	const values = new Map<string, string>();
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
	};
}

describe('pickRecentDecision', () => {
	it('returns null when there are no applications', () => {
		expect(pickRecentDecision([], NOW)).toBeNull();
		expect(pickRecentDecision(undefined, NOW)).toBeNull();
	});

	it('returns null when nothing has been reviewed yet', () => {
		expect(
			pickRecentDecision([{ id: 1, status: 'pending', reviewed_at: null }], NOW)
		).toBeNull();
	});

	it('surfaces a recent approval', () => {
		const decision = pickRecentDecision(
			[{ id: 7, status: 'approved', reviewed_at: daysAgo(1) }],
			NOW
		);
		expect(decision).toEqual({
			id: 7,
			kind: 'approved',
			reviewedAt: daysAgo(1),
		});
	});

	it('surfaces a recent rejection the same way', () => {
		const decision = pickRecentDecision(
			[{ id: 8, status: 'rejected', reviewed_at: daysAgo(2) }],
			NOW
		);
		expect(decision?.kind).toBe('rejected');
	});

	it('ignores decisions older than the window', () => {
		expect(
			pickRecentDecision(
				[
					{
						id: 9,
						status: 'approved',
						reviewed_at: daysAgo(DECISION_WINDOW_DAYS + 1),
					},
				],
				NOW
			)
		).toBeNull();
	});

	it('keeps a decision exactly at the window boundary', () => {
		const decision = pickRecentDecision(
			[
				{
					id: 10,
					status: 'approved',
					reviewed_at: daysAgo(DECISION_WINDOW_DAYS),
				},
			],
			NOW
		);
		expect(decision?.id).toBe(10);
	});

	it('prefers the most recent review when several qualify', () => {
		const decision = pickRecentDecision(
			[
				{ id: 11, status: 'approved', reviewed_at: daysAgo(3) },
				{ id: 12, status: 'rejected', reviewed_at: daysAgo(1) },
			],
			NOW
		);
		expect(decision).toEqual({
			id: 12,
			kind: 'rejected',
			reviewedAt: daysAgo(1),
		});
	});

	it('finds a recent decision behind five newer-created pending requests', () => {
		const newerCreatedPending = Array.from({ length: 5 }, (_, index) => ({
			id: index + 1,
			status: 'pending',
			reviewed_at: null,
		}));

		const decision = pickRecentDecision(
			[
				...newerCreatedPending,
				{ id: 99, status: 'approved', reviewed_at: daysAgo(1) },
			],
			NOW
		);

		expect(decision).toEqual({
			id: 99,
			kind: 'approved',
			reviewedAt: daysAgo(1),
		});
	});

	it('skips applications with missing or invalid reviewed_at', () => {
		expect(
			pickRecentDecision(
				[
					{ id: 13, status: 'approved' },
					{ id: 14, status: 'rejected', reviewed_at: 'not-a-date' },
				],
				NOW
			)
		).toBeNull();
	});

	it('ignores statuses that are not a decision', () => {
		expect(
			pickRecentDecision(
				[{ id: 15, status: 'cancelled', reviewed_at: daysAgo(1) }],
				NOW
			)
		).toBeNull();
	});
});

describe('pickRecentUnseenDecision', () => {
	const latest = { id: 21, status: 'approved', reviewed_at: daysAgo(1) };
	const middle = { id: 22, status: 'rejected', reviewed_at: daysAgo(3) };
	const oldest = { id: 23, status: 'approved', reviewed_at: daysAgo(5) };

	it('skips a shown newest decision and returns the newest unseen one', () => {
		const latestIdentity = decisionIdentity(latest) as string;

		expect(
			pickRecentUnseenDecision(
				[latest, middle, oldest],
				(identity) => identity === latestIdentity,
				NOW
			)
		).toEqual({
			id: 22,
			kind: 'rejected',
			reviewedAt: daysAgo(3),
		});
	});

	it('returns null when every recent decision was already shown', () => {
		expect(
			pickRecentUnseenDecision([latest, middle, oldest], () => true, NOW)
		).toBeNull();
	});

	it('does not fall back to decisions outside the window', () => {
		expect(
			pickRecentUnseenDecision(
				[
					{
						id: 24,
						status: 'approved',
						reviewed_at: daysAgo(DECISION_WINDOW_DAYS + 1),
					},
				],
				() => false,
				NOW
			)
		).toBeNull();
	});
});

describe('decisionIdentity', () => {
	it('normalizes equivalent review timestamps', () => {
		const seconds = decisionIdentity({
			id: 31,
			status: 'approved',
			reviewed_at: '2026-08-20T09:00:00Z',
		});
		const millis = decisionIdentity({
			id: 31,
			status: 'approved',
			reviewed_at: '2026-08-20T09:00:00.000Z',
		});

		expect(seconds).toBe(millis);
	});

	it('distinguishes successive reviews of the same application', () => {
		const approved = decisionIdentity({
			id: 32,
			status: 'approved',
			reviewed_at: daysAgo(2),
		});
		const rejected = decisionIdentity({
			id: 32,
			status: 'rejected',
			reviewed_at: daysAgo(1),
		});

		expect(approved).not.toBe(rejected);
		expect(approved).toContain('|approved');
		expect(rejected).toContain('|rejected');
	});

	it('returns null for pending or undated reviews', () => {
		expect(
			decisionIdentity({ id: 33, status: 'pending', reviewed_at: daysAgo(1) })
		).toBeNull();
		expect(
			decisionIdentity({ id: 34, status: 'approved', reviewed_at: null })
		).toBeNull();
		expect(
			decisionIdentity({ id: 35, status: 'approved', reviewed_at: 'nope' })
		).toBeNull();
	});
});

describe('decision toast seen set', () => {
	let storage: ReturnType<typeof memoryStorage>;

	beforeEach(() => {
		storage = memoryStorage();
	});

	it('scopes shown decisions per user', () => {
		const identity = '41|2026-08-20T09:00:00.000Z|approved';

		markDecisionToastShown(41, identity, storage);

		expect(isDecisionToastShown(41, identity, storage)).toBe(true);
		expect(isDecisionToastShown(42, identity, storage)).toBe(false);
	});

	it('keeps only the newest bounded identities', () => {
		const identities = Array.from(
			{ length: MAX_SEEN_DECISION_IDENTITIES + 5 },
			(_, index) => `identity-${index}`
		);

		for (const identity of identities) {
			markDecisionToastShown(7, identity, storage);
		}

		const seen = readSeenDecisionIdentities(7, storage);
		expect(seen).toHaveLength(MAX_SEEN_DECISION_IDENTITIES);
		expect(seen).not.toContain(identities[0]);
		expect(seen).toContain(identities[MAX_SEEN_DECISION_IDENTITIES + 4]);
	});

	it('marks a whole batch once, bounded and per user', () => {
		const batch = Array.from(
			{ length: MAX_SEEN_DECISION_IDENTITIES + 5 },
			(_, index) => `batch-${index}`
		);

		markDecisionsToastShown(51, batch, storage);

		const seen = readSeenDecisionIdentities(51, storage);
		expect(seen).toHaveLength(MAX_SEEN_DECISION_IDENTITIES);
		expect(seen).toContain(batch[MAX_SEEN_DECISION_IDENTITIES + 4]);
		expect(readSeenDecisionIdentities(52, storage)).toEqual([]);
	});

	it('deduplicates repeated marks', () => {
		markDecisionToastShown(7, 'same-identity', storage);
		markDecisionToastShown(7, 'same-identity', storage);

		expect(readSeenDecisionIdentities(7, storage)).toEqual(['same-identity']);
	});

	it('truncates an oversized set already in storage', () => {
		const stored = Array.from(
			{ length: MAX_SEEN_DECISION_IDENTITIES + 5 },
			(_, index) => `stored-${index}`
		);
		storage.setItem('leaves:decision-toast-seen:7', JSON.stringify(stored));

		const seen = readSeenDecisionIdentities(7, storage);
		expect(seen).toHaveLength(MAX_SEEN_DECISION_IDENTITIES);
		expect(seen[0]).toBe('stored-5');
	});

	it('treats corrupt storage as empty and can recover', () => {
		storage.setItem('leaves:decision-toast-seen:7', '{not-json');

		expect(readSeenDecisionIdentities(7, storage)).toEqual([]);
		expect(isDecisionToastShown(7, 'fresh-identity', storage)).toBe(false);

		markDecisionToastShown(7, 'fresh-identity', storage);
		expect(readSeenDecisionIdentities(7, storage)).toEqual(['fresh-identity']);
	});

	it('is a no-op without storage', () => {
		expect(readSeenDecisionIdentities(7, null)).toEqual([]);
		expect(isDecisionToastShown(7, 'identity', null)).toBe(false);
		expect(() => markDecisionToastShown(7, 'identity', null)).not.toThrow();
	});
});
