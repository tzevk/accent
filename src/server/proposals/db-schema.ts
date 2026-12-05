import {
	int,
	longtext,
	mysqlTable,
	timestamp,
	tinyint,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/mysql-core';

/**
 * Drizzle mappings for the Proposal Quotation tables and the Proposal columns
 * those tables join to. This is a partial schema: the database is authored by
 * forward SQL migrations, not generated from this file.
 */
export const proposalQuotationProposals = mysqlTable('proposals', {
	id: int('id').primaryKey(),
	proposalTitle: varchar('proposal_title', { length: 255 }).notNull(),
	isDelete: tinyint('isDelete'),
});

/** The single editable Quotation draft for a Proposal. */
export const proposalQuotationDrafts = mysqlTable(
	'proposal_quotation_drafts',
	{
		id: int('id').primaryKey().autoincrement(),
		proposalId: int('proposal_id').notNull(),
		version: int('version').notNull(),
		content: longtext('content').notNull(),
		createdBy: int('created_by').notNull(),
		updatedBy: int('updated_by').notNull(),
		createdAt: timestamp('created_at', { mode: 'string' })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', { mode: 'string' })
			.notNull()
			.defaultNow()
			.onUpdateNow(),
	},
	(table) => [uniqueIndex('uk_proposal_quotation_draft').on(table.proposalId)]
);

/** An append-only, numbered Quotation revision. Revision 0 is the first. */
export const proposalQuotationRevisions = mysqlTable(
	'proposal_quotation_revisions',
	{
		id: int('id').primaryKey().autoincrement(),
		proposalId: int('proposal_id').notNull(),
		revisionNumber: int('revision_number').notNull(),
		content: longtext('content').notNull(),
		createdBy: int('created_by').notNull(),
		savedAt: timestamp('saved_at', { mode: 'string' }).notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex('uk_proposal_quotation_revision').on(
			table.proposalId,
			table.revisionNumber
		),
	]
);
