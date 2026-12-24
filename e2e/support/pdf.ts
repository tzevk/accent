import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PdfPage {
	width: number;
	height: number;
	/** Page text with whitespace collapsed. */
	text: string;
	/** Horizontal extent of the visible text, in the same units as `width`. */
	left: number;
	right: number;
}

/** Text and geometry of every page, for proof that nothing was clipped. */
export async function readPdfPages(data: Uint8Array): Promise<PdfPage[]> {
	const task = getDocument({ data: new Uint8Array(data) });
	try {
		const document = await task.promise;
		const pages: PdfPage[] = [];
		for (let number = 1; number <= document.numPages; number += 1) {
			const page = await document.getPage(number);
			const { width, height } = page.getViewport({ scale: 1 });
			const { items } = await page.getTextContent();
			let text = '';
			let left = width;
			let right = 0;
			for (const item of items) {
				if (!('str' in item)) continue;
				text += item.hasEOL ? `${item.str} ` : item.str;
				if (item.str.trim() === '') continue;
				const start = Number(item.transform[4]);
				left = Math.min(left, start);
				right = Math.max(right, start + item.width);
			}
			pages.push({
				width,
				height,
				text: text.replace(/\s+/g, ' ').trim(),
				left,
				right,
			});
		}
		return pages;
	} finally {
		await task.destroy();
	}
}
