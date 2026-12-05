import { strict as assert } from 'node:assert';
import { z } from 'zod';
import type { ScenarioContext } from '../client.ts';

/**
 * The Proposal Quotation history contract, proved over the real
 * authenticated HTTP surface against the disposable database.
 *
 * The payload below is written by hand from the shared content contract; the
 * harness never imports the application's schema or factories, so a schema
 * change that would break a stored revision is caught here rather than
 * shared by both sides. Direct reads of the two persistence tables are used
 * only for the facts the HTTP surface cannot expose: the revision number and
 * snapshot actually stored, and the draft row removed by publishing.
 *
 * The scenario writes with the established Proposal fixture roles, reads the
 * history through a fresh list request, and leaves the browser out of it.
 * Printing is asserted only through the real PDF route: status, content type,
 * revision-specific filename, and the PDF signature. The document's visual
 * rendering remains the responsibility of the document tests.
 */

interface SectionLiteral {
	applicable: boolean;
	fields: Record<string, string>;
	rows: Array<Record<string, string>>;
}

interface ContentLiteral {
	projectTitle: string;
	basis: string;
	sections: Record<string, SectionLiteral>;
}

const QuotationSectionSchema = z.object({
	applicable: z.boolean(),
	fields: z.record(z.string(), z.string()),
	rows: z.array(z.record(z.string(), z.string())),
});

const QuotationContentSchema = z.object({
	projectTitle: z.string(),
	basis: z.string(),
	sections: z.record(z.string(), QuotationSectionSchema),
});

const RevisionSummarySchema = z.object({
	number: z.number(),
	savedAt: z.string(),
});

const HistoryEnvelopeSchema = z
	.object({
		success: z.literal(true),
		draft: z
			.object({
				version: z.number(),
				content: QuotationContentSchema,
			})
			.nullable(),
		revisions: z.array(RevisionSummarySchema),
		proposalTitle: z.string(),
	})
	.passthrough();

const DraftEnvelopeSchema = z
	.object({
		success: z.literal(true),
		draft: z.object({
			version: z.number(),
			content: QuotationContentSchema,
		}),
	})
	.passthrough();

const RevisionEnvelopeSchema = z
	.object({
		success: z.literal(true),
		revision: RevisionSummarySchema.extend({
			content: QuotationContentSchema,
		}),
	})
	.passthrough();

const ErrorEnvelopeSchema = z
	.object({
		success: z.literal(false),
		error: z.string(),
		issues: z
			.array(
				z.object({
					sectionId: z.string().nullable(),
					message: z.string(),
				})
			)
			.optional(),
	})
	.passthrough();

const ProposalCreatedSchema = z
	.object({
		data: z.object({ id: z.number() }).passthrough(),
	})
	.passthrough();

function notApplicable(): SectionLiteral {
	return { applicable: false, fields: {}, rows: [] };
}

/**
 * A minimal complete revision: section 1 carries its two required prose
 * blocks, the optional sections are explicitly Not applicable, section 14 is
 * active with its optional notes blank, and the three commercial tables
 * carry one licensing line, one professional-fee line, and milestones that
 * total exactly 100%.
 */
function quotationContent(projectTitle: string): ContentLiteral {
	const sections: Record<string, SectionLiteral> = {};
	for (let id = 1; id <= 18; id += 1) {
		sections[String(id)] = notApplicable();
	}

	sections['1'] = {
		applicable: true,
		fields: {
			projectCoordination:
				'Review the scheme, collect site data, and carry out one verification visit.',
			processMechanical:
				'Prepare the process basis of design and the mechanical engineering deliverables.',
		},
		rows: [],
	};

	sections['7'] = {
		applicable: true,
		fields: {
			deliverables:
				'PESO application, statutory layout documentation, and licensing coordination.',
		},
		rows: [
			{
				serial: '1',
				activity: 'PESO application and layout documentation',
				amount: '125000.00',
			},
		],
	};

	sections['14'] = {
		applicable: true,
		fields: { notes: '' },
		rows: [],
	};

	sections['17'] = {
		applicable: true,
		fields: {},
		rows: [
			{
				serial: '1',
				description: 'Detailed engineering professional fees',
				amount: '250000.00',
			},
		],
	};

	sections['18'] = {
		applicable: true,
		fields: {
			paymentTerms: 'Within 15 days of invoice.',
			gst: 'Extra as applicable.',
		},
		rows: [
			{ milestone: 'Advance on award', payment: '30' },
			{ milestone: 'Submission of preliminary drawings', payment: '30' },
			{ milestone: 'Completion of statutory layout approval', payment: '20' },
			{ milestone: 'Submission of final documentation', payment: '10' },
			{ milestone: 'Final PESO licence coordination', payment: '10' },
		],
	};

	return {
		projectTitle,
		basis: 'Revised client requirement dated 05 August 2026',
		sections,
	};
}

/** MySQL returns JSON as either text or a parsed object depending on the pool. */
function parseStoredContent(value: unknown): ContentLiteral {
	if (typeof value === 'string') {
		return QuotationContentSchema.parse(JSON.parse(value) as unknown);
	}
	return QuotationContentSchema.parse(value);
}

function assertPdf(
	download: { bytes: Uint8Array; contentType: string | null },
	what: string
): void {
	assert.match(
		download.contentType ?? '',
		/^application\/pdf/i,
		`${what} content type`
	);
	const signature = String.fromCharCode(...download.bytes.slice(0, 5));
	assert.equal(signature, '%PDF-', `${what} carries a PDF signature`);
	assert.ok(download.bytes.length > 5, `${what} carries PDF bytes`);
}

async function createProposal(
	context: ScenarioContext,
	title: string
): Promise<number> {
	const response = await context.http.post(
		'/api/proposals',
		{ proposal_title: title },
		context.proposer.sessionToken
	);
	assert.equal(response.status, 200, `proposal create body: ${response.text}`);
	return ProposalCreatedSchema.parse(response.json()).data.id;
}

async function readHistory(context: ScenarioContext, proposalId: number) {
	const response = await context.http.get(
		`/api/proposals/${proposalId}/quotation`,
		context.proposer.sessionToken
	);
	assert.equal(response.status, 200, `history body: ${response.text}`);
	return HistoryEnvelopeSchema.parse(response.json());
}

async function readRevision(
	context: ScenarioContext,
	proposalId: number,
	revision: number
) {
	const response = await context.http.get(
		`/api/proposals/${proposalId}/quotation?revision=${revision}`,
		context.proposer.sessionToken
	);
	assert.equal(response.status, 200, `revision body: ${response.text}`);
	return RevisionEnvelopeSchema.parse(response.json()).revision;
}

async function saveDraft(
	context: ScenarioContext,
	proposalId: number,
	version: number,
	expectedRevision: number | null,
	content: ContentLiteral
) {
	return context.http.put(
		`/api/proposals/${proposalId}/quotation`,
		{ version, expectedRevision, content },
		context.proposer.sessionToken
	);
}

async function publishRevision(
	context: ScenarioContext,
	proposalId: number,
	version: number,
	expectedRevision: number | null,
	content: ContentLiteral
) {
	return context.http.post(
		`/api/proposals/${proposalId}/quotation`,
		{ version, expectedRevision, content },
		context.proposer.sessionToken
	);
}

async function draftRows(
	context: ScenarioContext,
	proposalId: number
): Promise<Array<Record<string, unknown>>> {
	return context.reader.fixtureRows(
		'SELECT version, content FROM proposal_quotation_drafts WHERE proposal_id = ?',
		[proposalId]
	);
}

async function revisionRows(
	context: ScenarioContext,
	proposalId: number
): Promise<Array<Record<string, unknown>>> {
	return context.reader.fixtureRows(
		'SELECT revision_number, content, saved_at FROM proposal_quotation_revisions WHERE proposal_id = ? ORDER BY revision_number ASC',
		[proposalId]
	);
}

function issueSectionIds(response: {
	json: () => unknown;
}): Array<string | null> {
	return (
		ErrorEnvelopeSchema.parse(response.json()).issues?.map(
			(issue) => issue.sectionId
		) ?? []
	);
}

export async function proposalQuotationHistoryScenario(
	context: ScenarioContext
): Promise<void> {
	const titleA = `${context.runTag} Quotation Rev A`;
	const titleB = `${context.runTag} Quotation Rev B`;
	const titleC = `${context.runTag} Quotation Rev C`;
	const contentA = quotationContent(titleA);
	const contentB = quotationContent(titleB);
	const proposalId = await createProposal(context, titleA);
	const basePath = `/api/proposals/${proposalId}/quotation`;

	// A new Proposal has no draft and no revisions, and the list names the
	// proposal's live title.
	const initial = await readHistory(context, proposalId);
	assert.equal(initial.draft, null, 'a new Proposal has no draft');
	assert.deepEqual(initial.revisions, [], 'a new Proposal has no revisions');
	assert.equal(initial.proposalTitle, titleA);

	// Authentication comes before the quotation state: an anonymous caller
	// can neither read the history nor write a draft.
	const anonymousRead = await context.http.get(basePath);
	assert.equal(
		anonymousRead.status,
		401,
		`anonymous read: ${anonymousRead.text}`
	);
	const anonymousWrite = await context.http.post(basePath, {
		version: 0,
		expectedRevision: null,
		content: contentA,
	});
	assert.equal(
		anonymousWrite.status,
		401,
		`anonymous write: ${anonymousWrite.text}`
	);
	assert.ok(anonymousWrite.text.length > 0, 'anonymous write has a body');

	// Proposal reads without the Proposal read grant are refused. The
	// creator may read and create Proposals but has no update grant, so the
	// draft write is refused on the missing update right alone.
	const deniedRead = await context.http.get(
		basePath,
		context.readOnly.sessionToken
	);
	assert.equal(deniedRead.status, 403, `denied read: ${deniedRead.text}`);
	const deniedWrite = await context.http.put(
		basePath,
		{ version: 0, expectedRevision: null, content: contentA },
		context.creator.sessionToken
	);
	assert.equal(deniedWrite.status, 403, `denied write: ${deniedWrite.text}`);
	assert.equal((await draftRows(context, proposalId)).length, 0);

	// The first draft needs version 0: there is no stored draft version yet.
	const firstDraft = await saveDraft(context, proposalId, 0, null, contentA);
	assert.equal(firstDraft.status, 200, `draft body: ${firstDraft.text}`);
	const firstDraftBody = DraftEnvelopeSchema.parse(firstDraft.json());
	assert.ok(firstDraftBody.draft.version > 0, 'the server assigns a version');
	assert.equal(firstDraftBody.draft.content.projectTitle, titleA);
	assert.deepEqual(
		firstDraftBody.draft.content.sections['1'].fields,
		contentA.sections['1'].fields
	);
	assert.deepEqual(
		firstDraftBody.draft.content.sections['18'].rows,
		contentA.sections['18'].rows
	);

	// A fresh list request sees the same draft and the same content.
	const listedDraft = await readHistory(context, proposalId);
	assert.ok(listedDraft.draft, 'the draft survives a list reload');
	assert.equal(listedDraft.draft.version, firstDraftBody.draft.version);
	assert.equal(listedDraft.draft.content.projectTitle, titleA);
	assert.equal(listedDraft.draft.content.sections['2'].applicable, false);
	assert.equal(listedDraft.draft.content.sections['14'].applicable, true);
	assert.equal(listedDraft.draft.content.sections['14'].fields.notes, '');
	assert.deepEqual(listedDraft.revisions, []);

	const storedDraft = await draftRows(context, proposalId);
	assert.equal(storedDraft.length, 1, 'exactly one draft row is stored');
	assert.equal(Number(storedDraft[0]?.version), firstDraftBody.draft.version);
	assert.equal(
		parseStoredContent(storedDraft[0]?.content).projectTitle,
		titleA
	);

	// A writer that still thinks no draft exists cannot overwrite the stored
	// draft: the version it presents names the version it read, and 0 is not
	// the stored version.
	const staleDraftVersion = await saveDraft(
		context,
		proposalId,
		0,
		null,
		contentB
	);
	assert.equal(
		staleDraftVersion.status,
		409,
		`stale draft version: ${staleDraftVersion.text}`
	);
	assert.equal((await draftRows(context, proposalId)).length, 1);
	assert.equal(
		(await readHistory(context, proposalId)).draft?.version,
		firstDraftBody.draft.version
	);

	// Incomplete content is refused before it can become a revision. The
	// three refusals cover required prose, the licensing/fee link, and the
	// payment milestones.
	const incompleteProse = quotationContent(titleA);
	incompleteProse.sections['1'].fields.processMechanical = '';
	const incompleteProseResponse = await publishRevision(
		context,
		proposalId,
		firstDraftBody.draft.version,
		null,
		incompleteProse
	);
	assert.equal(
		incompleteProseResponse.status,
		422,
		`incomplete prose: ${incompleteProseResponse.text}`
	);
	assert.ok(
		issueSectionIds(incompleteProseResponse).includes('1'),
		'the incomplete section is named'
	);

	const noLicensingOrFee = quotationContent(titleA);
	noLicensingOrFee.sections['7'].applicable = false;
	noLicensingOrFee.sections['17'].rows = [];
	const noLicensingOrFeeResponse = await publishRevision(
		context,
		proposalId,
		firstDraftBody.draft.version,
		null,
		noLicensingOrFee
	);
	assert.equal(
		noLicensingOrFeeResponse.status,
		422,
		`licensing/fee link: ${noLicensingOrFeeResponse.text}`
	);
	assert.ok(
		issueSectionIds(noLicensingOrFeeResponse).includes('17'),
		'a fee table with neither manual nor licensing amounts is refused'
	);

	const unbalanceMilestones = quotationContent(titleA);
	unbalanceMilestones.sections['18'].rows[4] = {
		milestone: 'Final PESO licence coordination',
		payment: '9',
	};
	const unbalanceMilestonesResponse = await publishRevision(
		context,
		proposalId,
		firstDraftBody.draft.version,
		null,
		unbalanceMilestones
	);
	assert.equal(
		unbalanceMilestonesResponse.status,
		422,
		`milestone total: ${unbalanceMilestonesResponse.text}`
	);
	assert.ok(
		issueSectionIds(unbalanceMilestonesResponse).includes('18'),
		'the milestone section is named'
	);

	// None of the refusals wrote a revision and the draft is untouched.
	assert.equal((await revisionRows(context, proposalId)).length, 0);
	const untouchedDraft = await draftRows(context, proposalId);
	assert.equal(untouchedDraft.length, 1);
	assert.equal(
		Number(untouchedDraft[0]?.version),
		firstDraftBody.draft.version
	);
	assert.equal(
		parseStoredContent(untouchedDraft[0]?.content).projectTitle,
		titleA
	);

	// Publishing the draft makes it Rev-00 and removes the draft.
	const rev0Response = await publishRevision(
		context,
		proposalId,
		firstDraftBody.draft.version,
		null,
		contentA
	);
	assert.equal(rev0Response.status, 201, `rev0 body: ${rev0Response.text}`);
	const rev0 = RevisionEnvelopeSchema.parse(rev0Response.json()).revision;
	assert.equal(rev0.number, 0, 'the first published revision is Rev-00');
	assert.match(rev0.savedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	assert.equal(rev0.content.projectTitle, titleA);
	assert.deepEqual(
		rev0.content.sections['7'].rows,
		contentA.sections['7'].rows
	);
	assert.deepEqual(
		rev0.content.sections['17'].rows,
		contentA.sections['17'].rows
	);

	const afterRev0 = await readHistory(context, proposalId);
	assert.equal(afterRev0.draft, null, 'publishing removes the draft');
	assert.deepEqual(
		afterRev0.revisions.map((revision) => revision.number),
		[0],
		'Rev-00 is listed'
	);
	assert.equal(
		(await draftRows(context, proposalId)).length,
		0,
		'no draft row remains after publishing'
	);
	const storedRev0 = await revisionRows(context, proposalId);
	assert.equal(storedRev0.length, 1);
	assert.equal(Number(storedRev0[0]?.revision_number), 0);
	assert.equal(parseStoredContent(storedRev0[0]?.content).projectTitle, titleA);

	// A stale revision expectation cannot create a draft after publishing.
	const staleDraft = await saveDraft(context, proposalId, 0, null, contentA);
	assert.equal(staleDraft.status, 409, `stale draft: ${staleDraft.text}`);
	assert.equal((await draftRows(context, proposalId)).length, 0);

	// The live Proposal title changes; the next revision is built from the
	// new title, but Rev-00 keeps its own snapshot.
	const renamedB = await context.http.put(
		`/api/proposals/${proposalId}`,
		{ proposal_title: titleB },
		context.proposer.sessionToken
	);
	assert.equal(renamedB.status, 200, `rename body: ${renamedB.text}`);
	assert.equal((await readHistory(context, proposalId)).proposalTitle, titleB);

	const secondDraft = await saveDraft(context, proposalId, 0, 0, contentB);
	assert.equal(secondDraft.status, 200, `second draft: ${secondDraft.text}`);
	const secondDraftBody = DraftEnvelopeSchema.parse(secondDraft.json());
	assert.ok(secondDraftBody.draft.version > 0);
	assert.equal(secondDraftBody.draft.content.projectTitle, titleB);

	// Two writers holding the same draft version and revision expectation:
	// exactly one wins, the other gets the optimistic conflict.
	const concurrent = await Promise.all([
		publishRevision(
			context,
			proposalId,
			secondDraftBody.draft.version,
			0,
			contentB
		),
		publishRevision(
			context,
			proposalId,
			secondDraftBody.draft.version,
			0,
			contentB
		),
	]);
	const statuses = concurrent.map((response) => response.status).sort();
	assert.deepEqual(statuses, [201, 409], 'one concurrent save wins');
	const winner = concurrent.find((response) => response.status === 201);
	assert.ok(winner, 'the winning concurrent save has a body');
	const rev1 = RevisionEnvelopeSchema.parse(winner.json()).revision;
	assert.equal(rev1.number, 1, 'the second published revision is Rev-01');
	assert.equal(rev1.content.projectTitle, titleB);

	const afterRev1 = await readHistory(context, proposalId);
	assert.equal(afterRev1.draft, null);
	assert.deepEqual(
		afterRev1.revisions.map((revision) => revision.number),
		[1, 0],
		'the history is newest first'
	);

	// The stored revisions are the independent snapshots: Rev-00 still names
	// the title at the moment it was published.
	const snapshot0 = await readRevision(context, proposalId, 0);
	assert.equal(snapshot0.number, 0);
	assert.equal(snapshot0.content.projectTitle, titleA);
	const snapshot1 = await readRevision(context, proposalId, 1);
	assert.equal(snapshot1.number, 1);
	assert.equal(snapshot1.content.projectTitle, titleB);

	// A further live title change does not rewrite either snapshot.
	const renamedC = await context.http.put(
		`/api/proposals/${proposalId}`,
		{ proposal_title: titleC },
		context.proposer.sessionToken
	);
	assert.equal(renamedC.status, 200, `second rename body: ${renamedC.text}`);
	const afterTitleC = await readHistory(context, proposalId);
	assert.equal(afterTitleC.proposalTitle, titleC);
	assert.deepEqual(
		afterTitleC.revisions.map((revision) => revision.number),
		[1, 0]
	);
	assert.equal(
		(await readRevision(context, proposalId, 0)).content.projectTitle,
		titleA
	);
	assert.equal(
		(await readRevision(context, proposalId, 1)).content.projectTitle,
		titleB
	);

	// A licensing-only commercial section is complete: Section 17 may carry
	// no manual fee rows precisely because Section 7 contributes the linked
	// licensing total. The stale revision expectation still refuses it, so
	// the linked form never becomes an accidental third revision.
	const licensingOnly = quotationContent(titleC);
	licensingOnly.sections['17'].rows = [];
	const stalePublish = await publishRevision(
		context,
		proposalId,
		0,
		0,
		licensingOnly
	);
	assert.equal(stalePublish.status, 409, `stale publish: ${stalePublish.text}`);
	assert.deepEqual(
		(await readHistory(context, proposalId)).revisions.map(
			(revision) => revision.number
		),
		[1, 0]
	);

	// Direct record verification: both immutable rows exist with their own
	// snapshot content, and no draft remains.
	const finalRevisionRows = await revisionRows(context, proposalId);
	assert.deepEqual(
		finalRevisionRows.map((row) => Number(row.revision_number)),
		[0, 1]
	);
	const storedA = parseStoredContent(finalRevisionRows[0]?.content);
	const storedB = parseStoredContent(finalRevisionRows[1]?.content);
	assert.deepEqual(
		storedA,
		parseStoredContent(storedRev0[0]?.content),
		'Rev-00 was not rewritten by the later revision'
	);
	assert.equal(
		String(finalRevisionRows[0]?.saved_at),
		String(storedRev0[0]?.saved_at),
		'Rev-00 kept its saved time'
	);
	assert.deepEqual(storedA, rev0.content, 'Rev-00 stored as returned');
	assert.deepEqual(storedB, rev1.content, 'Rev-01 stored as returned');
	assert.equal(storedA.projectTitle, titleA);
	assert.equal(storedB.projectTitle, titleB);
	assert.equal(storedA.basis, contentA.basis);
	assert.deepEqual(storedA.sections['7'].rows, contentA.sections['7'].rows);
	assert.deepEqual(storedA.sections['17'].rows, contentA.sections['17'].rows);
	assert.deepEqual(storedA.sections['18'].rows, contentA.sections['18'].rows);
	// The licensing amount stays in Section 7 and is not copied into the
	// professional-fee table as a second, duplicated line.
	assert.equal(storedA.sections['7'].rows.length, 1);
	assert.equal(storedA.sections['7'].rows[0]?.amount, '125000.00');
	assert.equal(storedA.sections['17'].rows.length, 1);
	assert.equal(storedA.sections['17'].rows[0]?.amount, '250000.00');
	assert.equal(storedB.sections['14'].fields.notes, '');
	assert.equal((await draftRows(context, proposalId)).length, 0);

	// Old revisions remain printable from their own snapshots after the
	// live Proposal title changed, and the filename names the revision.
	const printRev0 = await context.http.download(
		`${basePath}/print?revision=0`,
		context.proposer.sessionToken
	);
	assert.equal(printRev0.status, 200, 'Rev-00 prints');
	assertPdf(printRev0, 'Rev-00');
	assert.match(
		printRev0.contentDisposition ?? '',
		new RegExp(`quotation-${proposalId}-rev-00\\.pdf`, 'i')
	);
	const printRev1 = await context.http.download(
		`${basePath}/print?revision=1`,
		context.proposer.sessionToken
	);
	assert.equal(printRev1.status, 200, 'Rev-01 prints');
	assertPdf(printRev1, 'Rev-01');
	assert.match(
		printRev1.contentDisposition ?? '',
		new RegExp(`quotation-${proposalId}-rev-01\\.pdf`, 'i')
	);

	const printMissing = await context.http.download(
		`${basePath}/print?revision=99`,
		context.proposer.sessionToken
	);
	assert.equal(printMissing.status, 404, 'an unknown revision does not print');
	const printInvalid = await context.http.download(
		`${basePath}/print?revision=not-a-number`,
		context.proposer.sessionToken
	);
	assert.equal(printInvalid.status, 400, 'a malformed revision is refused');
	const printDenied = await context.http.download(
		`${basePath}/print?revision=0`,
		context.readOnly.sessionToken
	);
	assert.equal(printDenied.status, 403, 'print follows the read grant');

	// A deleted Proposal makes all of its quotation reads and writes 404,
	// including a revision that was saved before the delete.
	const deletedProposalId = await createProposal(
		context,
		`${context.runTag} Quotation Deleted`
	);
	const deletedPath = `/api/proposals/${deletedProposalId}/quotation`;
	const deletedDraft = await saveDraft(
		context,
		deletedProposalId,
		0,
		null,
		quotationContent(`${context.runTag} Quotation Deleted`)
	);
	assert.equal(deletedDraft.status, 200, `deleted draft: ${deletedDraft.text}`);
	const deletedDraftBody = DraftEnvelopeSchema.parse(deletedDraft.json());
	const deletedRev0 = await publishRevision(
		context,
		deletedProposalId,
		deletedDraftBody.draft.version,
		null,
		quotationContent(`${context.runTag} Quotation Deleted`)
	);
	assert.equal(deletedRev0.status, 201, `deleted rev0: ${deletedRev0.text}`);
	assert.equal(
		RevisionEnvelopeSchema.parse(deletedRev0.json()).revision.number,
		0
	);

	const deleted = await context.http.delete(
		`/api/proposals/${deletedProposalId}`,
		context.proposer.sessionToken
	);
	assert.equal(deleted.status, 200, `delete body: ${deleted.text}`);

	const deletedRead = await context.http.get(
		deletedPath,
		context.proposer.sessionToken
	);
	assert.equal(deletedRead.status, 404, `deleted read: ${deletedRead.text}`);
	const deletedRevision = await context.http.get(
		`${deletedPath}?revision=0`,
		context.proposer.sessionToken
	);
	assert.equal(
		deletedRevision.status,
		404,
		`deleted revision: ${deletedRevision.text}`
	);
	const deletedWrite = await context.http.post(
		deletedPath,
		{
			version: 0,
			expectedRevision: 0,
			content: quotationContent(`${context.runTag} Quotation Deleted`),
		},
		context.proposer.sessionToken
	);
	assert.equal(deletedWrite.status, 404, `deleted write: ${deletedWrite.text}`);
	const deletedPrint = await context.http.download(
		`${deletedPath}/print?revision=0`,
		context.proposer.sessionToken
	);
	assert.equal(deletedPrint.status, 404, 'a deleted Proposal does not print');
}
