import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { WorkPeriodStoreDb } from '@/server/work-periods/store';

export function legacyEntriesRevision(entries: readonly unknown[]): string {
	return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

type DeletedActivityEntry = {
	id: string;
	kind: 'work_period' | 'legacy_daily_entry';
	assignmentId: string;
	projectId: number;
	userId: number;
	employeeId: number | null;
	deletedBy: number;
	activityName: string;
	subActivityName: string | null;
	entry: unknown;
};

/** Retain the original entry, independently of later Project or account changes. */
export async function archiveDeletedActivityEntry(
	db: WorkPeriodStoreDb,
	{
		id,
		kind,
		assignmentId,
		projectId,
		userId,
		employeeId,
		deletedBy,
		activityName,
		subActivityName,
		entry,
	}: DeletedActivityEntry
): Promise<void> {
	await db.execute(sql`
		INSERT INTO deleted_project_activity_entries
			(id, kind, assignment_id, project_id, user_id, employee_id, deleted_by, payload)
		VALUES (${id}, ${kind}, ${assignmentId}, ${projectId}, ${userId},
		        ${employeeId}, ${deletedBy}, ${JSON.stringify({ activityName, subActivityName, entry })})
	`);
}
