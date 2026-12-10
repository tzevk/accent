import type { RowDataPacket } from 'mysql2/promise';
import { test, expect } from '../support/test.ts';
import { signInThroughUi } from '../support/auth.ts';
import {
	createJourneyUser,
	type JourneyUser,
} from '../fixtures/journey-user.ts';
import {
	cleanupQuotationFixture,
	seedQuotationFixture,
	type QuotationFixture,
	type StoredQuotationRow,
} from '../fixtures/quotation.ts';
import {
	readProposalQuotationState,
	seedProposalQuotationFixture,
	SEEDED_BASIS,
	SEEDED_SCOPE_COORDINATION,
	SEEDED_SCOPE_PROCESS,
} from '../fixtures/proposal-quotation.ts';

/**
 * `proposals:read` lists/reopens quotations, `proposals:create` saves a new
 * standalone one, and `companies:read` lets the real client picker load the
 * owned company. The quotation page lives under `/admin`, whose shell admits a
 * non-admin identity holding `other_expenses:read` (ADR-0022); that read grant
 * opens no other page's data because each API still authorizes separately.
 */
const QUOTATION_PERMISSIONS = [
	'proposals:read',
	'proposals:create',
	'companies:read',
	'other_expenses:read',
] as const;

interface CreateQuotationBody {
	success: boolean;
	id?: number;
}

interface QuotationDetailBody {
	success: boolean;
	data?: {
		id: number;
		client_name: string;
	};
}

interface CountRow extends RowDataPacket {
	count: number | string;
}

let identity: JourneyUser | null = null;
let fixture: QuotationFixture | null = null;
let quotationId: number | null = null;

// The owned Next dev server compiles the create/detail routes on first visit;
// the assertions are not weakened, only the surrounding wall-clock budget
// accommodates that compile.
test.setTimeout(180_000);

test.afterEach(async ({ db }) => {
	const ownedFixture = fixture;
	const ownedIdentity = identity;
	const ownedQuotationId = quotationId;
	fixture = null;
	identity = null;
	quotationId = null;
	try {
		if (ownedFixture !== null && ownedIdentity !== null) {
			await cleanupQuotationFixture(
				db,
				ownedFixture,
				ownedIdentity.userId,
				ownedQuotationId
			);
		}
	} finally {
		if (ownedIdentity !== null) {
			await ownedIdentity.dispose();
		}
	}
});

/**
 * Actor: an ordinary signed-in user whose custom role grants exactly
 * proposals:read, proposals:create, companies:read and other_expenses:read
 * (the documented /admin shell gate) — no administrator or super-admin.
 *
 * Starting state: one owned client company and no active quotation with the
 * namespaced number.
 *
 * Action: from the outgoing quotation list, choose Create Quotation, pick the
 * owned company in the real picker, author one scope line at qty 3 × ₹12,500
 * with 18% GST, save through the form, then reopen that row from the list and
 * reload the view page.
 *
 * Proof: after the reload the view shows the owned client, the scope line and
 * qty/rate/amount, plus Gross ₹37,500.00, GST ₹6,750.00 and Net ₹44,250.00;
 * an independent database read of the captured row matches. A save that did
 * not persist, a list row pointing at the wrong id, or a wrong total fails.
 */
test('standalone quotation saves and reopens with the authored client, scope and GST totals', async ({
	page,
	db,
	namespace,
}) => {
	const user = await createJourneyUser(
		db,
		`${namespace}-quotation`,
		QUOTATION_PERMISSIONS
	);
	identity = user;
	const quote = await seedQuotationFixture(db, namespace);
	fixture = quote;

	const [preexisting] = await db.execute<StoredQuotationRow[]>(
		'SELECT id FROM quotations WHERE quotation_number = ?',
		[quote.quotationNumber]
	);
	expect(preexisting).toHaveLength(0);

	page.setDefaultNavigationTimeout(60_000);
	await signInThroughUi(page, {
		username: user.username,
		password: user.password,
	});

	await page.goto('/admin/quotation');
	await expect(
		page.getByRole('heading', { name: 'Quotation (Outgoing)', exact: true })
	).toBeVisible();

	const nextNumberResponse = page.waitForResponse(
		(response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' &&
				url.pathname === '/api/admin/quotations/next-number'
			);
		},
		{ timeout: 60_000 }
	);
	const companiesResponse = page.waitForResponse(
		(response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' &&
				url.pathname === '/api/companies' &&
				url.searchParams.get('lean') === 'true'
			);
		},
		{ timeout: 60_000 }
	);

	await page
		.getByRole('button', { name: 'Create Quotation', exact: true })
		.click();
	await page.waitForURL(/\/admin\/quotation\/new\/edit\?source=quotations$/, {
		timeout: 60_000,
	});
	await expect(
		page.getByRole('heading', {
			name: 'Create Standalone Quotation',
			exact: true,
		})
	).toBeVisible();
	expect((await nextNumberResponse).ok()).toBe(true);
	expect((await companiesResponse).ok()).toBe(true);

	// The form pre-fills the generated sequence. Replace it with the owned
	// namespaced number: the create route upserts a client-supplied number, so
	// a shared sequence could silently update another row instead of creating.
	const numberInput = page.locator('input[name="quotation_number"]');
	await expect(numberInput).toHaveValue(
		/^ATSPL\/Q\/\d{2}\/\d{2}-\d{2}\/\d{3,}$/
	);
	await numberInput.fill(quote.quotationNumber);

	await page
		.getByRole('button', { name: 'Search company...', exact: true })
		.click();
	await page
		.getByPlaceholder('Search...', { exact: true })
		.fill(quote.companyName);
	const companyOption = page.getByRole('button', {
		name: quote.companyName,
		exact: true,
	});
	await expect(companyOption).toBeVisible();
	await companyOption.click();
	await expect(page.getByPlaceholder('Client Address')).toHaveValue(
		quote.clientAddress
	);

	const scopeTable = page.getByRole('table').filter({
		has: page.getByRole('columnheader', {
			name: 'Scope of the Work',
			exact: true,
		}),
	});
	await scopeTable.locator('[contenteditable="true"]').fill(quote.scopeLine);
	await scopeTable.getByPlaceholder('Qty', { exact: true }).fill(quote.qty);
	await scopeTable.getByPlaceholder('Rate', { exact: true }).fill(quote.rate);
	await expect(
		scopeTable.getByPlaceholder('Amount', { exact: true })
	).toHaveValue(quote.amount);
	await expect(page.getByLabel('GST Rate:')).toHaveValue('18');

	const totalRow = (label: string) =>
		page.getByText(label, { exact: true }).locator('..');
	await expect(totalRow('Gross Amount:')).toContainText('₹37,500.00');
	await expect(totalRow('CGST @ 9%:')).toContainText('₹3,375.00');
	await expect(totalRow('SGST @ 9%:')).toContainText('₹3,375.00');
	await expect(totalRow('Net Amount:')).toContainText('₹44,250.00');

	// StrictMode can run the number-generator effect twice in the owned dev
	// server. Re-assert the authored value after the form work so a late
	// generated number cannot silently replace it before the save.
	await expect(numberInput).toHaveValue(quote.quotationNumber);

	const createResponse = page.waitForResponse(
		(response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'POST' &&
				url.pathname === '/api/admin/standalone-quotations'
			);
		},
		{ timeout: 60_000 }
	);
	page.once('dialog', (dialog) => dialog.accept());
	await page
		.getByRole('button', { name: 'Save Quotation', exact: true })
		.click();
	const created = await createResponse;
	expect(created.ok()).toBe(true);
	const createBody = (await created.json()) as CreateQuotationBody;
	expect(createBody.success).toBe(true);
	expect(Number.isInteger(createBody.id)).toBe(true);
	quotationId = Number(createBody.id);
	expect(quotationId).toBeGreaterThan(0);
	await page.waitForURL(/\/admin\/quotation$/, { timeout: 60_000 });

	const row = page.getByRole('row').filter({ hasText: quote.companyName });
	await expect(row).toHaveCount(1);
	await expect(
		row.getByText(quote.quotationNumber, { exact: true })
	).toBeVisible();
	await expect(row.getByRole('cell').nth(1)).toContainText(quote.companyName);
	await expect(row.getByRole('cell').nth(2)).toHaveText('₹44,250.00');
	await expect(row).toContainText('Standalone');
	await expect(row.getByRole('cell').nth(5)).toHaveText('Draft');

	const detailPath = `/api/admin/standalone-quotations/${quotationId}`;
	const firstDetail = page.waitForResponse(
		(response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' && url.pathname === detailPath
			);
		},
		{ timeout: 60_000 }
	);
	await row.getByTitle('View Quotation', { exact: true }).click();
	await page.waitForURL(
		(url) =>
			url.pathname === `/admin/quotation/${quotationId}/view` &&
			url.searchParams.get('source') === 'quotations',
		{ timeout: 60_000 }
	);
	const opened = await firstDetail;
	expect(opened.ok()).toBe(true);
	const openedBody = (await opened.json()) as QuotationDetailBody;
	expect(openedBody.success).toBe(true);
	expect(openedBody.data?.id).toBe(quotationId);
	expect(openedBody.data?.client_name).toBe(quote.companyName);

	// Reload so every value asserted below is the stored row, not client state.
	const reloadedDetail = page.waitForResponse(
		(response) => {
			const url = new URL(response.url());
			return (
				response.request().method() === 'GET' && url.pathname === detailPath
			);
		},
		{ timeout: 60_000 }
	);
	await page.reload();
	expect((await reloadedDetail).ok()).toBe(true);

	await expect(
		page.getByRole('heading', { name: 'View Quotation', exact: true })
	).toBeVisible();
	const clientSection = page.getByText('To,', { exact: true }).locator('..');
	await expect(clientSection).toContainText(quote.companyName);
	await expect(clientSection).toContainText('411001');
	await expect(
		page.getByText(quote.quotationNumber, { exact: true }).first()
	).toBeVisible();
	await expect(
		page.getByText('Kind Attn:', { exact: true }).locator('..')
	).toContainText(quote.contactPerson);

	const viewScopeTable = page.getByRole('table').filter({
		has: page.getByRole('columnheader', {
			name: 'Scope of the Work',
			exact: true,
		}),
	});
	const scopeRow = viewScopeTable
		.getByRole('row')
		.filter({ hasText: quote.scopeLine });
	await expect(scopeRow.getByRole('cell').nth(1)).toHaveText(quote.scopeLine);
	await expect(scopeRow.getByRole('cell').nth(2)).toHaveText(quote.qty);
	await expect(scopeRow.getByRole('cell').nth(3)).toHaveText('₹12,500.00');
	await expect(scopeRow.getByRole('cell').nth(4)).toHaveText('₹37,500.00');

	const viewTotalRow = (label: string) =>
		page.getByText(label, { exact: true }).locator('..');
	await expect(viewTotalRow('Gross Amount:')).toContainText('₹37,500.00');
	// DECIMAL(5,2) comes back from MySQL as "18.00"; the view prints it raw.
	await expect(
		page.getByText(/^GST @ 18(?:\.00)?%:$/).locator('..')
	).toContainText('₹6,750.00');
	await expect(viewTotalRow('Net Amount:')).toContainText('₹44,250.00');

	const [storedRows] = await db.execute<StoredQuotationRow[]>(
		`SELECT id, quotation_number, client_name, client_address, scope_items,
            gross_amount, gst_percentage, gst_amount, net_amount, total,
            created_by, isDelete
       FROM quotations
      WHERE id = ?`,
		[quotationId]
	);
	expect(storedRows).toHaveLength(1);
	const stored = storedRows[0];
	expect(stored.quotation_number).toBe(quote.quotationNumber);
	expect(stored.client_name).toBe(quote.companyName);
	expect(stored.client_address).toBe(quote.clientAddress);
	expect(stored.created_by).toBe(user.userId);
	expect(stored.isDelete).toBe(0);
	expect(Number(stored.gross_amount)).toBe(quote.grossAmount);
	expect(Number(stored.gst_percentage)).toBe(quote.gstPercentage);
	expect(Number(stored.gst_amount)).toBe(quote.gstAmount);
	expect(Number(stored.net_amount)).toBe(quote.netAmount);
	expect(Number(stored.total)).toBe(quote.netAmount);

	const storedScopeItems =
		typeof stored.scope_items === 'string'
			? (JSON.parse(stored.scope_items) as unknown)
			: stored.scope_items;
	expect(Array.isArray(storedScopeItems)).toBe(true);
	const scopeItems = storedScopeItems as Array<Record<string, unknown>>;
	expect(scopeItems).toHaveLength(1);
	expect(scopeItems[0]).toMatchObject({
		sr_no: 1,
		qty: quote.qty,
		rate: quote.rate,
	});
	expect(Number(scopeItems[0].amount)).toBe(quote.grossAmount);
	expect(String(scopeItems[0].description)).toContain(quote.scopeLine);

	const [activeCounts] = await db.execute<CountRow[]>(
		`SELECT COUNT(*) AS count FROM quotations
      WHERE quotation_number = ? AND (isDelete = 0 OR isDelete IS NULL)`,
		[quote.quotationNumber]
	);
	expect(Number(activeCounts[0].count)).toBe(1);
});

/**
 * Actor: an ordinary signed-in user granted exactly `proposals:read` and
 * `proposals:update`; no administrator role.
 *
 * Starting state: a namespaced DRAFT Proposal and its complete editable
 * Quotation draft. Optional sections are Not applicable; Sections 1, 17 and 18
 * are complete, and no revision exists yet.
 *
 * Action: open the new Quotation tab, confirm the title and Rev-00, edit a
 * Tiptap scope narrative, format it through the selection-only toolbar, add
 * and remove a commercial table row, Save draft, reload, attempt an incomplete
 * Save revision, fix it, publish Rev-00, reopen the read-only revision and its
 * PDF, then start Rev-01 from the saved content and publish it.
 *
 * Proof: the persistent formatting bar is visible without a selection while
 * the floating bar appears only for selected prose; invoking Bold produces a
 * semantic <strong> that survives the draft reload, the published revision and
 * the reopened view. The first invalid Save revision shows the
 * consumer-visible "Revision not saved" alert and creates no revision; the
 * published revisions are read-only, copy forward, and the earlier Rev-00
 * keeps its original narrative after Rev-01 is saved. The PDF link serves
 * `application/pdf` starting with `%PDF-`, and independent database rows hold
 * exactly two immutable revisions with no draft. The legacy "Quotation
 * details" tab remains present throughout.
 */
test('proposal quotation saves a draft, publishes immutable revisions and serves a revision PDF', async ({
	page,
	db,
	namespace,
}) => {
	// The route, print pipeline and PDF browser compile on first use.
	test.setTimeout(300_000);
	const fixture = await seedProposalQuotationFixture(
		db,
		`${namespace}-proposal-quotation`
	);
	try {
		page.setDefaultNavigationTimeout(60_000);
		await page.setViewportSize({ width: 1440, height: 1000 });
		await signInThroughUi(page, {
			username: fixture.username,
			password: fixture.password,
		});

		await page.goto(`/proposals/${fixture.proposalId}/edit`);
		await expect(
			page.getByRole('heading', { name: 'Edit Proposal', exact: true })
		).toBeVisible();

		// The pre-existing quotation tab must survive the new tab.
		const legacyTab = page.getByRole('button', {
			name: 'Quotation details',
			exact: true,
		});
		await expect(legacyTab).toBeVisible();

		await page.getByRole('button', { name: 'Quotation', exact: true }).click();
		await expect(
			page.getByRole('heading', { name: 'Scope of Work', exact: true })
		).toBeVisible();

		await expect(page.getByLabel('Project', { exact: true })).toHaveValue(
			fixture.proposalTitle
		);
		await expect(page.getByLabel('Basis', { exact: true })).toHaveValue(
			SEEDED_BASIS
		);
		await expect(
			page.getByText('Rev-00', { exact: true }).first()
		).toBeVisible();
		await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();

		const sectionNav = page.getByRole('navigation', {
			name: 'Quotation sections',
			exact: true,
		});
		const scopeNavButton = sectionNav.getByRole('button', {
			name: 'Section 1: Scope of Work',
			exact: true,
		});
		const scopeEditor = page.getByRole('textbox', {
			name: 'A. Project Coordination & Site Data Collection',
			exact: true,
		});
		const proseGroup = page.getByRole('group', {
			name: 'A. Project Coordination & Site Data Collection',
			exact: true,
		});
		const persistentToolbar = proseGroup.getByRole('toolbar', {
			name: 'Formatting',
			exact: true,
		});
		const selectionToolbar = proseGroup.getByRole('toolbar', {
			name: 'Format selected text',
			exact: true,
		});
		await expect(scopeEditor).toContainText(SEEDED_SCOPE_COORDINATION);
		await expect(persistentToolbar).toBeVisible();
		await expect(selectionToolbar).toBeHidden();

		const authoredScope = `${namespace} authored coordination scope`;
		const formatAuthoredScope = async () => {
			await expect(persistentToolbar).toBeVisible();
			await scopeEditor.press('Control+A');
			await expect(selectionToolbar).toBeVisible();
			for (const [toolbar, name, tag] of [
				[selectionToolbar, 'Bold', 'strong'],
				[persistentToolbar, 'Italic', 'em'],
			] as const) {
				const button = toolbar.getByRole('button', { name, exact: true });
				const markedText = scopeEditor.locator(tag);
				// Chromium can preserve marks when contenteditable text is replaced.
				if (await markedText.count()) {
					await button.click();
					await expect(markedText).toHaveCount(0);
				}
				await button.click();
				await expect(markedText).toContainText(authoredScope);
			}
			await scopeEditor.press('ArrowRight');
			await expect(selectionToolbar).toBeHidden();
			await expect(persistentToolbar).toBeVisible();
		};

		await scopeEditor.fill(authoredScope);
		await expect(scopeEditor).toContainText(authoredScope);
		await formatAuthoredScope();

		// Add a row to Section 17, then remove it. The seeded complete row stays,
		// so the draft remains publishable.
		await page
			.getByRole('button', {
				name: 'Section 17: Commercial Cost Breakup',
				exact: true,
			})
			.click();
		await expect(
			page.getByRole('heading', {
				name: 'Commercial Cost Breakup',
				exact: true,
			})
		).toBeVisible();
		await expect(page.getByText('1 row', { exact: true })).toBeVisible();
		await page
			.getByRole('button', {
				name: 'Add row to Quotation table',
				exact: true,
			})
			.click();
		await expect(page.getByText('2 rows', { exact: true })).toBeVisible();
		await page
			.getByRole('button', {
				name: 'Remove row 2 from Quotation table',
				exact: true,
			})
			.click();
		await expect(page.getByText('1 row', { exact: true })).toBeVisible();

		const draftSaveResponse = page.waitForResponse(
			(response) =>
				response.request().method() === 'PUT' &&
				new URL(response.url()).pathname ===
					`/api/proposals/${fixture.proposalId}/quotation`
		);
		await page.getByRole('button', { name: 'Save draft', exact: true }).click();
		const draftSaved = await draftSaveResponse;
		expect(draftSaved.status()).toBe(200);
		const draftSavedBody = (await draftSaved.json()) as {
			success: boolean;
			draft?: { version: number };
		};
		expect(draftSavedBody.success).toBe(true);
		expect(draftSavedBody.draft?.version).toBe(fixture.draftVersion + 1);
		await expect(
			page.getByText(
				'Draft saved. The parent proposal Save does not affect it.',
				{ exact: true }
			)
		).toBeVisible();

		// Reload so the narrative below is loaded from the server draft.
		await page.reload();
		await expect(
			page.getByRole('heading', { name: 'Edit Proposal', exact: true })
		).toBeVisible();
		await page.getByRole('button', { name: 'Quotation', exact: true }).click();
		await expect(
			page.getByRole('heading', { name: 'Scope of Work', exact: true })
		).toBeVisible();
		await expect(scopeEditor).toContainText(authoredScope);
		await expect(scopeEditor.locator('strong')).toContainText(authoredScope);
		await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();

		// A draft has preview but no clean-print revision link.
		await expect(
			page.locator('[aria-label="Open PDF for Rev-00"]')
		).toHaveCount(0);

		// First Save revision is deliberately incomplete. The editor preflights
		// it and must surface the failure where the author is looking.
		await scopeEditor.fill('');
		await expect(scopeEditor).not.toContainText(authoredScope);
		await expect(scopeNavButton).toHaveAccessibleDescription('1 issue');
		await page
			.getByRole('button', { name: 'Save revision', exact: true })
			.click();

		const invalidAlert = page.getByRole('alert', {
			name: 'Revision not saved',
			exact: true,
		});
		await expect(invalidAlert).toBeVisible();
		await expect(
			invalidAlert.getByRole('heading', {
				name: 'Revision not saved',
				exact: true,
			})
		).toBeVisible();
		await expect(invalidAlert).toContainText(
			'Fix the highlighted sections before saving a revision.'
		);
		await invalidAlert
			.getByRole('button', {
				name: 'Section 1: Scope of Work',
				exact: true,
			})
			.click();
		const beforeFirstRevision = await readProposalQuotationState(
			db,
			fixture.proposalId
		);
		expect(beforeFirstRevision.revisions).toHaveLength(0);

		await expect(scopeEditor).toBeVisible();
		await scopeEditor.fill(authoredScope);
		await expect(scopeEditor).toContainText(authoredScope);
		await expect(scopeNavButton).toHaveAccessibleDescription('Ready');
		await formatAuthoredScope();

		const firstRevisionResponse = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname ===
					`/api/proposals/${fixture.proposalId}/quotation`
		);
		await page
			.getByRole('button', { name: 'Save revision', exact: true })
			.click();
		const firstSaved = await firstRevisionResponse;
		expect(firstSaved.status()).toBe(201);
		const firstSavedBody = (await firstSaved.json()) as {
			success: boolean;
			revision?: { number: number; savedAt: string };
		};
		expect(firstSavedBody.success).toBe(true);
		expect(firstSavedBody.revision?.number).toBe(0);
		expect(firstSavedBody.revision?.savedAt).toBeTruthy();

		// Publishing shows the saved revision and makes the history panel
		// available. Reopen the revision explicitly from that history.
		await expect(
			page.getByRole('heading', { name: 'Saved revisions', exact: true })
		).toBeVisible();
		await expect(
			page.getByText('Viewing Rev-00', { exact: true })
		).toBeVisible();
		await page
			.getByRole('button', { name: 'View Rev-00', exact: true })
			.click();
		await expect(
			page.getByText('Viewing Rev-00', { exact: true })
		).toBeVisible();
		await expect(
			page.getByText('Read-only saved revision', { exact: true })
		).toBeVisible();
		await expect(
			page.getByRole('textbox', {
				name: 'A. Project Coordination & Site Data Collection',
				exact: true,
			})
		).toHaveCount(0);
		await expect(
			page.getByText(authoredScope, { exact: true }).first()
		).toBeVisible();
		await expect(
			page.locator('strong').filter({ hasText: authoredScope }).first()
		).toBeVisible();

		const pdfControl = page.locator('[aria-label="Open PDF for Rev-00"]');
		await expect(pdfControl).toBeVisible();
		const pdfHref = await pdfControl.getAttribute('href');
		expect(pdfHref).toBe(
			`/api/proposals/${fixture.proposalId}/quotation/print?revision=0`
		);
		const pdfResponse = await page.request.get(
			new URL(pdfHref ?? '', page.url()).href,
			{ timeout: 90_000 }
		);
		expect(pdfResponse.status()).toBe(200);
		expect(pdfResponse.headers()['content-type']).toContain('application/pdf');
		const pdfBytes = await pdfResponse.body();
		expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');

		// New revision copies the saved content; changing and publishing it must
		// not rewrite Rev-00.
		await page
			.getByRole('button', { name: 'New revision', exact: true })
			.first()
			.click();
		const copiedEditor = page.getByRole('textbox', {
			name: 'A. Project Coordination & Site Data Collection',
			exact: true,
		});
		await expect(copiedEditor).toContainText(authoredScope);
		await expect(copiedEditor.locator('strong')).toContainText(authoredScope);
		await expect(
			page.getByRole('textbox', {
				name: 'B. Process & Mechanical Engineering',
				exact: true,
			})
		).toContainText(SEEDED_SCOPE_PROCESS);
		await expect(
			page.getByText('Rev-01', { exact: true }).first()
		).toBeVisible();

		const secondScope = `${namespace} revised coordination scope`;
		await copiedEditor.fill(secondScope);
		await expect(copiedEditor).toContainText(secondScope);
		const secondRevisionResponse = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname ===
					`/api/proposals/${fixture.proposalId}/quotation`
		);
		await page
			.getByRole('button', { name: 'Save revision', exact: true })
			.click();
		const secondSaved = await secondRevisionResponse;
		expect(secondSaved.status()).toBe(201);
		const secondSavedBody = (await secondSaved.json()) as {
			success: boolean;
			revision?: { number: number };
		};
		expect(secondSavedBody.success).toBe(true);
		expect(secondSavedBody.revision?.number).toBe(1);
		await expect(
			page.getByText('Viewing Rev-01', { exact: true })
		).toBeVisible();

		await page
			.getByRole('button', { name: 'View Rev-00', exact: true })
			.click();
		await expect(
			page.getByText('Viewing Rev-00', { exact: true })
		).toBeVisible();
		await expect(
			page.getByText(authoredScope, { exact: true }).first()
		).toBeVisible();
		await expect(page.getByText(secondScope, { exact: true })).toHaveCount(0);

		await page
			.getByRole('button', { name: 'View Rev-01', exact: true })
			.click();
		await expect(
			page.getByText('Viewing Rev-01', { exact: true })
		).toBeVisible();
		await expect(
			page.getByText(secondScope, { exact: true }).first()
		).toBeVisible();

		await expect(legacyTab).toBeVisible();

		// Independent persistence evidence: two immutable revisions, no draft.
		const stored = await readProposalQuotationState(db, fixture.proposalId);
		expect(stored.draft).toBeNull();
		expect(
			stored.revisions.map((revision) => revision.revision_number)
		).toEqual([0, 1]);
		expect(stored.revisions.map((revision) => revision.created_by)).toEqual([
			fixture.userId,
			fixture.userId,
		]);
		const firstStored = JSON.parse(stored.revisions[0].content) as {
			projectTitle: string;
			sections: Record<string, { fields: Record<string, string> }>;
		};
		const secondStored = JSON.parse(stored.revisions[1].content) as {
			projectTitle: string;
			sections: Record<string, { fields: Record<string, string> }>;
		};
		expect(firstStored.projectTitle).toBe(fixture.proposalTitle);
		expect(firstStored.sections['1'].fields.projectCoordination).toContain(
			authoredScope
		);
		expect(firstStored.sections['1'].fields.projectCoordination).toContain(
			'<strong>'
		);
		expect(secondStored.sections['1'].fields.projectCoordination).toContain(
			secondScope
		);
		expect(firstStored.sections['1'].fields.projectCoordination).not.toContain(
			secondScope
		);
	} finally {
		await fixture.dispose();
	}
});
