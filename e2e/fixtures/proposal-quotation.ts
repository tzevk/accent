/**
 * Disposable Proposal and complete Quotation draft for the Proposal edit
 * browser journey.
 *
 * Publishing a revision requires every required section to be complete, so the
 * fixture seeds one working draft with the minimum complete shape: Section 1
 * carries both required prose blocks, Section 14 is present with optional
 * notes, Section 17 has one fee row, and Section 18 has milestones totalling
 * 100%. Every optional section is explicitly Not applicable. Missing optional
 * fields are filled by the shared content schema when the route reads them.
 *
 * The draft uses version 1, the first editable version the route accepts. All
 * quotation rows are owned by the seeded Proposal, whose foreign keys cascade
 * on delete.
 */
import type {
	Connection,
	ResultSetHeader,
	RowDataPacket,
} from 'mysql2/promise';
import { fitIdentifier } from '../../scripts/e2e/contracts.ts';
import { createJourneyUser } from './journey-user.ts';

/** Proposal edit reads the record and the quotation draft; saving edits. */
export const PROPOSAL_QUOTATION_PERMISSIONS = [
	'proposals:read',
	'proposals:update',
] as const;

export const SEEDED_DRAFT_VERSION = 1;
export const SEEDED_BASIS = 'Seeded E2E quotation basis';
export const SEEDED_SCOPE_COORDINATION =
	'Seeded coordination scope: review the client scheme and attend review meetings.';
export const SEEDED_SCOPE_PROCESS =
	'Seeded process scope: prepare the design basis and hydraulic calculations.';
export const SEEDED_FEE_DESCRIPTION = 'E2E detailed engineering fee';
export const SEEDED_FEE_AMOUNT = '1250000';
export const SEEDED_PAYMENT_MILESTONE = '100% on acceptance';
export const SEEDED_PAYMENT_PERCENT = '100';

export interface ProposalQuotationFixture {
	userId: number;
	username: string;
	password: string;
	proposalId: number;
	proposalTitle: string;
	clientName: string;
	draftVersion: number;
	/** Remove the owned Proposal (and cascading quotation rows) and user. */
	dispose(): Promise<void>;
}

export interface StoredQuotationDraft extends RowDataPacket {
	id: number;
	proposal_id: number;
	version: number;
	content: string;
	created_by: number;
	updated_by: number;
}

export interface StoredQuotationRevision extends RowDataPacket {
	id: number;
	proposal_id: number;
	revision_number: number;
	content: string;
	created_by: number;
}

export interface ProposalQuotationState {
	draft: StoredQuotationDraft | null;
	revisions: StoredQuotationRevision[];
}

function buildSeededContent(proposalTitle: string): object {
	const notApplicable = { applicable: false };
	return {
		projectTitle: proposalTitle,
		basis: SEEDED_BASIS,
		sections: {
			'1': {
				applicable: true,
				fields: {
					projectCoordination: `<p>${SEEDED_SCOPE_COORDINATION}</p>`,
					processMechanical: `<p>${SEEDED_SCOPE_PROCESS}</p>`,
				},
			},
			'2': notApplicable,
			'3': notApplicable,
			'4': notApplicable,
			'5': notApplicable,
			'6': notApplicable,
			'7': notApplicable,
			'8': notApplicable,
			'9': notApplicable,
			'10': notApplicable,
			'11': notApplicable,
			'12': notApplicable,
			'13': notApplicable,
			'14': { applicable: true },
			'15': notApplicable,
			'16': notApplicable,
			'17': {
				applicable: true,
				rows: [
					{
						serial: '1',
						description: SEEDED_FEE_DESCRIPTION,
						amount: SEEDED_FEE_AMOUNT,
					},
				],
			},
			'18': {
				applicable: true,
				rows: [
					{
						milestone: SEEDED_PAYMENT_MILESTONE,
						payment: SEEDED_PAYMENT_PERCENT,
					},
				],
			},
		},
	};
}

/**
 * Create one ordinary identity, one namespaced DRAFT Proposal and its complete
 * editable quotation draft. No company is needed: the journey never uses the
 * client picker.
 */
export async function seedProposalQuotationFixture(
	db: Connection,
	namespace: string
): Promise<ProposalQuotationFixture> {
	const user = await createJourneyUser(
		db,
		`${namespace}-proposal-quotation`,
		PROPOSAL_QUOTATION_PERMISSIONS
	);
	let proposalId: number | null = null;
	const proposalTitle = `${namespace} Quotation Proposal`;
	const proposalCode = fitIdentifier(`${namespace}-PQ`, 50);
	const clientName = `${namespace} Client`;
	const content = buildSeededContent(proposalTitle);

	try {
		const [result] = await db.execute<ResultSetHeader>(
			`INSERT INTO proposals (
          proposal_id, proposal_title, client, client_name, status, priority,
          progress, isDelete, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'DRAFT', 'MEDIUM', 0, 0, NOW(), NOW())`,
			[proposalCode, proposalTitle, clientName, clientName]
		);
		const insertedProposalId = Number(result.insertId);
		if (!Number.isInteger(insertedProposalId) || insertedProposalId <= 0) {
			throw new Error('[proposal-quotation] the Proposal was not inserted');
		}
		proposalId = insertedProposalId;

		await db.execute(
			`INSERT INTO proposal_quotation_drafts (
          proposal_id, version, content, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?)`,
			[
				insertedProposalId,
				SEEDED_DRAFT_VERSION,
				JSON.stringify(content),
				user.userId,
				user.userId,
			]
		);

		const ownedProposalId = insertedProposalId;
		let disposed = false;
		return {
			userId: user.userId,
			username: user.username,
			password: user.password,
			proposalId: insertedProposalId,
			proposalTitle,
			clientName,
			draftVersion: SEEDED_DRAFT_VERSION,
			async dispose(): Promise<void> {
				if (disposed) return;
				disposed = true;
				try {
					await deleteProposalRows(db, ownedProposalId);
				} finally {
					await user.dispose();
				}
			},
		};
	} catch (error) {
		if (proposalId !== null) {
			try {
				await deleteProposalRows(db, proposalId);
			} catch {
				// Preserve the seed failure; the disposable database is dropped.
			}
		}
		await user.dispose();
		throw error;
	}
}

/** Read the owned draft and revisions through the independent fixture client. */
export async function readProposalQuotationState(
	db: Connection,
	proposalId: number
): Promise<ProposalQuotationState> {
	const [draftRows] = await db.execute<StoredQuotationDraft[]>(
		`SELECT id, proposal_id, version, content, created_by, updated_by
       FROM proposal_quotation_drafts
      WHERE proposal_id = ?
      LIMIT 1`,
		[proposalId]
	);
	const [revisionRows] = await db.execute<StoredQuotationRevision[]>(
		`SELECT id, proposal_id, revision_number, content, created_by
       FROM proposal_quotation_revisions
      WHERE proposal_id = ?
      ORDER BY revision_number ASC`,
		[proposalId]
	);
	return {
		draft: draftRows[0] ?? null,
		revisions: revisionRows,
	};
}

async function deleteProposalRows(
	db: Connection,
	proposalId: number
): Promise<void> {
	await db.execute(
		'DELETE FROM proposal_quotation_revisions WHERE proposal_id = ?',
		[proposalId]
	);
	await db.execute(
		'DELETE FROM proposal_quotation_drafts WHERE proposal_id = ?',
		[proposalId]
	);
	await db.execute('DELETE FROM proposal_annexures WHERE proposal_id = ?', [
		proposalId,
	]);
	await db.execute('DELETE FROM proposal_followups WHERE proposal_id = ?', [
		proposalId,
	]);
	await db.execute('DELETE FROM proposal_versions WHERE proposal_id = ?', [
		proposalId,
	]);
	await db.execute('DELETE FROM approvals WHERE proposal_id = ?', [proposalId]);
	await db.execute('DELETE FROM proposals WHERE id = ?', [proposalId]);
}
