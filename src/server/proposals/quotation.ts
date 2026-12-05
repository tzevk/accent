/**
 * Proposal Quotation persistence.
 *
 * A Proposal owns at most one editable draft and an append-only list of
 * numbered revisions. The first saved revision is number 0. Publishing copies
 * the draft's exact content — including its title and basis — into a revision
 * and removes the draft in the same transaction, so a saved revision never
 * changes afterwards.
 *
 * Mutations lock the live Proposal row first. That serializes draft saves and
 * revisions for the same Proposal, making the expected draft version and
 * expected latest revision checks meaningful instead of advisory. Reads gate
 * soft-deleted Proposals in the same query.
 */
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import type { PoolConnection } from 'mysql2/promise';
import {
	proposalQuotationDrafts,
	proposalQuotationProposals,
	proposalQuotationRevisions,
} from '@/server/proposals/db-schema';
import {
	quotationContentSchema,
	quotationSections,
	validateQuotationRevision,
	type QuotationContent,
	type QuotationValidationIssue,
} from '@/lib/proposals/quotation';
import { sanitizeRichText } from '@/lib/sanitize';
import { withDb, withTransaction } from '@/utils/database';

type QuotationDb = MySql2Database<Record<string, never>>;

export interface QuotationDraft {
	version: number;
	content: QuotationContent;
}

export interface QuotationRevisionSummary {
	number: number;
	savedAt: string;
}

export interface QuotationRevisionDetail extends QuotationRevisionSummary {
	content: QuotationContent;
}

export interface QuotationWorkspace {
	proposalTitle: string;
	draft: QuotationDraft | null;
	revisions: QuotationRevisionSummary[];
}

export interface QuotationWriteInput {
	proposalId: number;
	version: number;
	expectedRevision: number | null;
	content: QuotationContent;
	authorId: number;
}

/** The Proposal does not exist, or its soft-delete flag is set. */
export class QuotationProposalNotFoundError extends Error {
	constructor(message = 'Proposal not found') {
		super(message);
		this.name = 'QuotationProposalNotFoundError';
	}
}

/** The draft version or latest saved revision no longer matches the caller. */
export class QuotationConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'QuotationConflictError';
	}
}

/** Quotation content is structurally valid but incomplete for a revision. */
export class QuotationContentError extends Error {
	readonly issues: QuotationValidationIssue[];

	constructor(message: string, issues: QuotationValidationIssue[]) {
		super(message);
		this.name = 'QuotationContentError';
		this.issues = issues;
	}
}

export class QuotationRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'QuotationRequestError';
	}
}

/**
 * Sanitize only the HTML-bearing Quotation fields: every configured prose
 * block in `quotationSections`. The title, basis, table cells, and amounts are
 * plain text that the document renderer escapes at its sink, so they stay
 * byte-for-byte as supplied.
 *
 * Sanitization can expand a prose value (for example `<` becomes `&lt;`), so
 * the sanitized shape is validated again before it is stored. Otherwise a
 * value accepted at the size limit could be written and then fail to parse
 * when the revision is read back.
 */
function prepareContentForStorage(content: QuotationContent): QuotationContent {
	const sections = { ...content.sections };
	for (const definition of quotationSections) {
		const section = sections[definition.id];
		if (!section) continue;
		const fields = { ...section.fields };
		for (const block of definition.blocks) {
			if (block.kind !== 'prose') continue;
			const value = fields[block.key];
			fields[block.key] = sanitizeRichText(
				typeof value === 'string' ? value : ''
			);
		}
		sections[definition.id] = { ...section, fields };
	}

	const sanitized = { ...content, sections };
	const result = quotationContentSchema.safeParse(sanitized);
	if (!result.success) {
		throw new QuotationContentError(
			'Quotation content is invalid after sanitization.',
			result.error.issues.map((issue) => ({
				sectionId: null,
				message: issue.message,
			}))
		);
	}
	return result.data;
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertProposalId(proposalId: number): void {
	if (
		typeof proposalId !== 'number' ||
		!Number.isSafeInteger(proposalId) ||
		proposalId <= 0
	) {
		throw new QuotationRequestError('Valid proposal id is required');
	}
}

function assertVersion(version: number): void {
	if (!isNonNegativeInteger(version)) {
		throw new QuotationRequestError('version must be a non-negative integer');
	}
}

function assertExpectedRevision(expectedRevision: number | null): void {
	if (expectedRevision !== null && !isNonNegativeInteger(expectedRevision)) {
		throw new QuotationRequestError(
			'expectedRevision must be null or a non-negative integer'
		);
	}
}

function assertAuthorId(authorId: number): void {
	if (
		typeof authorId !== 'number' ||
		!Number.isSafeInteger(authorId) ||
		authorId <= 0
	) {
		throw new QuotationRequestError('A signed-in author is required');
	}
}

function parseStoredContent(value: unknown): QuotationContent {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			throw new Error('Stored Quotation content is not valid JSON');
		}
	}
	const result = quotationContentSchema.safeParse(parsed);
	if (!result.success) {
		throw new Error('Stored Quotation content has an invalid shape');
	}
	return result.data;
}

function savedAtOf(value: unknown): string {
	return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Lock a live Proposal row and return its title. The row lock is the
 * serialization point for every Quotation write on this Proposal.
 */
async function lockLiveProposal(
	db: QuotationDb,
	proposalId: number
): Promise<string> {
	const [proposal] = await db
		.select({
			id: proposalQuotationProposals.id,
			proposalTitle: proposalQuotationProposals.proposalTitle,
		})
		.from(proposalQuotationProposals)
		.where(
			and(
				eq(proposalQuotationProposals.id, proposalId),
				or(
					eq(proposalQuotationProposals.isDelete, 0),
					isNull(proposalQuotationProposals.isDelete)
				)
			)
		)
		.limit(1)
		.for('update');
	if (!proposal) throw new QuotationProposalNotFoundError();
	return String(proposal.proposalTitle ?? '');
}

/** Read the draft, revision history, and proposal title used by the editor. */
export async function getQuotationWorkspace(
	proposalId: number
): Promise<QuotationWorkspace> {
	assertProposalId(proposalId);
	return withDb(async (connection: PoolConnection) => {
		const db = drizzle({ client: connection });
		const [proposal] = await db
			.select({
				proposalTitle: proposalQuotationProposals.proposalTitle,
			})
			.from(proposalQuotationProposals)
			.where(
				and(
					eq(proposalQuotationProposals.id, proposalId),
					or(
						eq(proposalQuotationProposals.isDelete, 0),
						isNull(proposalQuotationProposals.isDelete)
					)
				)
			)
			.limit(1);
		if (!proposal) throw new QuotationProposalNotFoundError();

		const [draftRow] = await db
			.select({
				version: proposalQuotationDrafts.version,
				content: proposalQuotationDrafts.content,
			})
			.from(proposalQuotationDrafts)
			.where(eq(proposalQuotationDrafts.proposalId, proposalId))
			.limit(1);

		const revisionRows = await db
			.select({
				number: proposalQuotationRevisions.revisionNumber,
				savedAt: proposalQuotationRevisions.savedAt,
			})
			.from(proposalQuotationRevisions)
			.where(eq(proposalQuotationRevisions.proposalId, proposalId))
			.orderBy(desc(proposalQuotationRevisions.revisionNumber));

		return {
			proposalTitle: String(proposal.proposalTitle ?? ''),
			draft: draftRow
				? {
						version: Number(draftRow.version),
						content: parseStoredContent(draftRow.content),
					}
				: null,
			revisions: revisionRows.map((row) => ({
				number: Number(row.number),
				savedAt: savedAtOf(row.savedAt),
			})),
		};
	});
}

/**
 * Read one saved revision. The query gates the soft-deleted Proposal so a
 * revision never outlives its Proposal's visibility. Callers own the separate
 * permission check.
 */
export async function getQuotationRevision(
	proposalId: number,
	revisionNumber: number
): Promise<QuotationRevisionDetail | null> {
	if (!Number.isSafeInteger(proposalId) || proposalId <= 0) return null;
	if (!isNonNegativeInteger(revisionNumber)) return null;

	return withDb(async (connection: PoolConnection) => {
		const db = drizzle({ client: connection });
		const [row] = await db
			.select({
				number: proposalQuotationRevisions.revisionNumber,
				savedAt: proposalQuotationRevisions.savedAt,
				content: proposalQuotationRevisions.content,
			})
			.from(proposalQuotationRevisions)
			.innerJoin(
				proposalQuotationProposals,
				eq(proposalQuotationProposals.id, proposalQuotationRevisions.proposalId)
			)
			.where(
				and(
					eq(proposalQuotationRevisions.proposalId, proposalId),
					eq(proposalQuotationRevisions.revisionNumber, revisionNumber),
					or(
						eq(proposalQuotationProposals.isDelete, 0),
						isNull(proposalQuotationProposals.isDelete)
					)
				)
			)
			.limit(1);
		if (!row) return null;
		return {
			number: Number(row.number),
			savedAt: savedAtOf(row.savedAt),
			content: parseStoredContent(row.content),
		};
	});
}

/**
 * Save the caller's draft edition. `version` 0 means no draft exists yet;
 * every later save must present the version it read. `expectedRevision` is the
 * latest saved revision number, or null when none exists.
 */
export async function saveQuotationDraft(
	input: QuotationWriteInput
): Promise<QuotationDraft> {
	assertProposalId(input.proposalId);
	assertVersion(input.version);
	assertExpectedRevision(input.expectedRevision);
	assertAuthorId(input.authorId);

	return withTransaction(
		async (connection: PoolConnection) => {
			const db = drizzle({ client: connection });
			await lockLiveProposal(db, input.proposalId);

			const content = prepareContentForStorage(input.content);
			const serialized = JSON.stringify(content);

			const [draft] = await db
				.select({
					id: proposalQuotationDrafts.id,
					version: proposalQuotationDrafts.version,
				})
				.from(proposalQuotationDrafts)
				.where(eq(proposalQuotationDrafts.proposalId, input.proposalId))
				.limit(1)
				.for('update');

			const [latest] = await db
				.select({
					number: proposalQuotationRevisions.revisionNumber,
				})
				.from(proposalQuotationRevisions)
				.where(eq(proposalQuotationRevisions.proposalId, input.proposalId))
				.orderBy(desc(proposalQuotationRevisions.revisionNumber))
				.limit(1);

			const latestRevision = latest ? Number(latest.number) : null;
			if (latestRevision !== input.expectedRevision) {
				throw new QuotationConflictError(
					'The Quotation revision list changed. Reload before saving.'
				);
			}

			if (input.version === 0) {
				if (draft) {
					throw new QuotationConflictError(
						'The Quotation draft changed. Reload before saving.'
					);
				}
				await db.insert(proposalQuotationDrafts).values({
					proposalId: input.proposalId,
					version: 1,
					content: serialized,
					createdBy: input.authorId,
					updatedBy: input.authorId,
				});
				return { version: 1, content };
			}

			if (!draft || Number(draft.version) !== input.version) {
				throw new QuotationConflictError(
					'The Quotation draft changed. Reload before saving.'
				);
			}

			const nextVersion = input.version + 1;
			const [updated] = (await db
				.update(proposalQuotationDrafts)
				.set({
					version: nextVersion,
					content: serialized,
					updatedBy: input.authorId,
				})
				.where(
					and(
						eq(proposalQuotationDrafts.proposalId, input.proposalId),
						eq(proposalQuotationDrafts.version, input.version)
					)
				)) as unknown as [{ affectedRows: number }, unknown];
			if (Number(updated?.affectedRows ?? 0) !== 1) {
				throw new QuotationConflictError(
					'The Quotation draft changed. Reload before saving.'
				);
			}
			return { version: nextVersion, content };
		},
		{ isolation: 'READ COMMITTED' }
	);
}

/**
 * Validate the sanitized content, append the next numbered revision, and
 * remove the draft atomically. Revisions are never updated afterwards.
 */
export async function publishQuotationRevision(
	input: QuotationWriteInput
): Promise<QuotationRevisionDetail> {
	assertProposalId(input.proposalId);
	assertVersion(input.version);
	assertExpectedRevision(input.expectedRevision);
	assertAuthorId(input.authorId);

	return withTransaction(
		async (connection: PoolConnection) => {
			const db = drizzle({ client: connection });
			await lockLiveProposal(db, input.proposalId);

			const [draft] = await db
				.select({
					id: proposalQuotationDrafts.id,
					version: proposalQuotationDrafts.version,
				})
				.from(proposalQuotationDrafts)
				.where(eq(proposalQuotationDrafts.proposalId, input.proposalId))
				.limit(1)
				.for('update');

			const [latest] = await db
				.select({
					number: proposalQuotationRevisions.revisionNumber,
				})
				.from(proposalQuotationRevisions)
				.where(eq(proposalQuotationRevisions.proposalId, input.proposalId))
				.orderBy(desc(proposalQuotationRevisions.revisionNumber))
				.limit(1);

			const latestRevision = latest ? Number(latest.number) : null;
			if (latestRevision !== input.expectedRevision) {
				throw new QuotationConflictError(
					'A newer Quotation revision was saved. Reload before saving.'
				);
			}

			if (input.version === 0) {
				if (draft) {
					throw new QuotationConflictError(
						'The Quotation draft changed. Reload before saving.'
					);
				}
			} else if (!draft || Number(draft.version) !== input.version) {
				throw new QuotationConflictError(
					'The Quotation draft changed. Reload before saving.'
				);
			}

			const content = prepareContentForStorage(input.content);
			const issues = validateQuotationRevision(content);
			if (issues.length > 0) {
				throw new QuotationContentError(
					'The Quotation is incomplete and cannot be saved as a revision.',
					issues
				);
			}
			const serialized = JSON.stringify(content);

			const revisionNumber = latestRevision === null ? 0 : latestRevision + 1;
			await db.insert(proposalQuotationRevisions).values({
				proposalId: input.proposalId,
				revisionNumber,
				content: serialized,
				createdBy: input.authorId,
			});

			const [saved] = await db
				.select({ savedAt: proposalQuotationRevisions.savedAt })
				.from(proposalQuotationRevisions)
				.where(
					and(
						eq(proposalQuotationRevisions.proposalId, input.proposalId),
						eq(proposalQuotationRevisions.revisionNumber, revisionNumber)
					)
				)
				.limit(1);
			if (!saved) {
				throw new Error('Saved Quotation revision could not be read back');
			}

			if (input.version > 0) {
				const [removed] = (await db
					.delete(proposalQuotationDrafts)
					.where(
						and(
							eq(proposalQuotationDrafts.proposalId, input.proposalId),
							eq(proposalQuotationDrafts.version, input.version)
						)
					)) as unknown as [{ affectedRows: number }, unknown];
				if (Number(removed?.affectedRows ?? 0) !== 1) {
					throw new QuotationConflictError(
						'The Quotation draft changed. Reload before saving.'
					);
				}
			}

			return {
				number: revisionNumber,
				savedAt: savedAtOf(saved.savedAt),
				content,
			};
		},
		{ isolation: 'READ COMMITTED' }
	);
}
