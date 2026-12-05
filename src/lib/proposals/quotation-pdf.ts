/**
 * Server-side PDF rendering for a stored Quotation revision.
 *
 * Kept separate from the HTTP route so the exact print pipeline can be
 * exercised without a session, and so the page itself never learns about
 * authentication, database connections or request state.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import chromium from '@sparticuz/chromium';
import { blockNonLocalRequests } from '@/lib/pdf-request-guard';
import { localPdfBrowserArgs } from '@/lib/pdf-browser-args';
import { renderQuotationHtml } from '@/lib/proposals/quotation-document';
import type { QuotationContent } from '@/lib/proposals/quotation';

const VIEWPORT = {
	deviceScaleFactor: 1,
	hasTouch: false,
	height: 1080,
	isLandscape: false,
	isMobile: false,
	width: 816,
};

const WINDOWS_CHROME =
	'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

async function launchPdfBrowser(): Promise<Browser> {
	if (process.env.VERCEL === '1') {
		// The packaged headless shell does not support Puppeteer's "new"
		// headless mode; launch it exactly as @sparticuz/chromium documents.
		chromium.setGraphicsMode = false;
		const args = [...chromium.args];
		for (const required of ['--disable-dev-shm-usage', '--no-sandbox']) {
			if (!args.includes(required)) args.push(required);
		}
		return puppeteer.launch({
			args: await puppeteer.defaultArgs({ args, headless: 'shell' }),
			defaultViewport: VIEWPORT,
			executablePath: await chromium.executablePath(),
			headless: 'shell',
		});
	}

	const bundledOrSystemChrome =
		process.platform === 'win32' && existsSync(WINDOWS_CHROME)
			? WINDOWS_CHROME
			: undefined;
	return puppeteer.launch({
		args: localPdfBrowserArgs(),
		defaultViewport: VIEWPORT,
		headless: true,
		...(bundledOrSystemChrome ? { executablePath: bundledOrSystemChrome } : {}),
	});
}

async function logoDataUrl(): Promise<string> {
	const logo = await readFile(join(process.cwd(), 'public', 'accent-logo.png'));
	return `data:image/png;base64,${logo.toString('base64')}`;
}

/**
 * Render one saved revision to a Letter PDF. The supplied content is the sole
 * source of the document: current Proposal fields never reach this pipeline.
 */
export async function renderQuotationPdf(
	content: QuotationContent,
	revisionNumber: number
): Promise<Uint8Array> {
	const html = renderQuotationHtml(content, {
		revisionNumber,
		draft: false,
		logoSrc: await logoDataUrl(),
	});

	const browser = await launchPdfBrowser();
	try {
		const page = await browser.newPage();
		await page.emulateMediaType('print');
		await blockNonLocalRequests(page);
		await page.setContent(html, { waitUntil: 'load' });

		await page.evaluate(async () => {
			await document.fonts.ready;
		});
		await page.waitForFunction(
			() =>
				Array.from(document.images).every(
					(image) => image.complete && image.naturalWidth > 0
				),
			{ timeout: 5000 }
		);

		return await page.pdf({
			format: 'Letter',
			printBackground: true,
			preferCSSPageSize: true,
			displayHeaderFooter: false,
		});
	} finally {
		try {
			await browser.close();
		} catch (error) {
			console.error('[quotation-pdf] browser close failed:', error);
		}
	}
}
