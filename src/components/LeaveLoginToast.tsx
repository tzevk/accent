'use client';

import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';

import { apiGet } from '@/lib/api-client';
import {
	decisionIdentity,
	markDecisionsToastShown,
	pickRecentUnseenDecision,
	readSeenDecisionIdentities,
} from '@/lib/leave-display';
import { useSessionRBAC } from '@/utils/client-rbac';

interface LeaveApplicationLite {
	id: number;
	status: string;
	reviewed_at?: string | null;
	review_notes?: string | null;
}

const DECISION_QUERY_LIMIT = 20;

/**
 * Fires a one-time toast on login when the newest unseen leave decision is
 * approved or rejected (see DECISION_WINDOW_DAYS). Renders nothing.
 *
 * The decision list is requested in review order so newer-created pending
 * requests cannot push recent decisions out of the response. Shown-once
 * tracking is a bounded per-user set in sessionStorage, so navigating (or
 * receiving more decisions) never replays an already-shown toast.
 */
export default function LeaveLoginToast() {
	// SessionContext is untyped JS — cast like the leave pages do.
	const { user } = useSessionRBAC() as {
		user: { id: number } | null;
	};
	const userId = user?.id ?? null;

	const recent = useQuery<LeaveApplicationLite[]>({
		queryKey: ['leaves', 'decision-badge', userId],
		queryFn: async () => {
			const res = await apiGet<{ data?: LeaveApplicationLite[] }>(
				'/api/leaves',
				{
					scope: 'mine',
					order: 'reviewed',
					limit: DECISION_QUERY_LIMIT,
				}
			);
			return res.data ?? [];
		},
		enabled: userId !== null,
		staleTime: 60_000,
	});

	useEffect(() => {
		if (userId === null || !recent.data || recent.data.length === 0) return;

		const identities = recent.data
			.map(decisionIdentity)
			.filter((identity): identity is string => identity !== null);
		if (identities.length === 0) return;

		const seen = new Set(readSeenDecisionIdentities(userId));
		const decision = pickRecentUnseenDecision(recent.data, (identity) =>
			seen.has(identity)
		);
		if (!decision) return;

		// One toast per decision batch: the newest unseen decision is shown and
		// the rest of the batch is remembered so it cannot pop up later.
		markDecisionsToastShown(userId, identities);

		const source = recent.data.find((app) => app.id === decision.id);
		const notes = source?.review_notes?.trim();

		if (decision.kind === 'approved') {
			toast.success('Your leave request was approved ✅', { duration: 5000 });
		} else {
			toast.error(
				notes
					? `Your leave request was rejected: ${notes.slice(0, 80)}${notes.length > 80 ? '…' : ''}`
					: 'Your leave request was rejected',
				{ duration: 5000 }
			);
		}
	}, [recent.data, userId]);

	return null;
}
