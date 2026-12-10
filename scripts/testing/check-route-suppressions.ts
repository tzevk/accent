import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import {
	directiveTargetsRule,
	ROUTE_AUTH_RULE_ID,
} from './require-route-auth.ts';

/**
 * Oxlint can filter custom-rule diagnostics covered by inline directives.
 * This independent gate checks real comments without that suppression filter.
 * Strings, regex literals, and template text are excluded by the parser.
 * The directive matcher is shared with the authorization rule.
 */

export interface RouteAuthSuppression {
	file: string;
	line: number;
	column: number;
	comment: string;
}

const ROUTE_FILE_PATTERN =
	/(^|[\\/])src[\\/]app[\\/]api[\\/](?:.+[\\/])?route\.(?:js|ts)$/;
const ROUTE_FILENAME_PATTERN = /^route\.(?:js|ts)$/;

interface CommentRange {
	start: number;
	end: number;
	kind: ts.CommentRange['kind'];
	raw: string;
}

/**
 * Collect comments through the TypeScript parser's comment ranges. Both
 * leading and trailing trivia are checked at every node/token so inline block
 * comments are found, while the parser decides what is actual trivia.
 */
function collectComments(
	file: string,
	text: string
): { sourceFile: ts.SourceFile; comments: CommentRange[] } {
	const sourceFile = ts.createSourceFile(
		file,
		text,
		ts.ScriptTarget.Latest,
		true,
		file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JSX
	);
	const seen = new Set<number>();
	const comments: CommentRange[] = [];

	const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
		for (const range of ranges ?? []) {
			if (seen.has(range.pos)) continue;
			seen.add(range.pos);
			comments.push({
				start: range.pos,
				end: range.end,
				kind: range.kind,
				raw: text.slice(range.pos, range.end),
			});
		}
	};

	const visit = (node: ts.Node): void => {
		addRanges(ts.getLeadingCommentRanges(text, node.getFullStart()));
		addRanges(ts.getTrailingCommentRanges(text, node.getEnd()));
		for (const child of node.getChildren(sourceFile)) visit(child);
	};

	visit(sourceFile);
	comments.sort((left, right) => left.start - right.start);

	return { sourceFile, comments };
}

/** Scan one file's text without invoking Oxlint's suppression pipeline. */
export function findRouteAuthSuppressionsInText(
	file: string,
	text: string
): RouteAuthSuppression[] {
	const { sourceFile, comments } = collectComments(file, text);
	const suppressions: RouteAuthSuppression[] = [];

	for (const comment of comments) {
		const body =
			comment.kind === ts.SyntaxKind.SingleLineCommentTrivia
				? text.slice(comment.start + 2, comment.end)
				: text.slice(
						comment.start + 2,
						Math.max(comment.start + 2, comment.end - 2)
					);

		if (!directiveTargetsRule(body, ROUTE_AUTH_RULE_ID)) continue;

		const { line, character } = sourceFile.getLineAndCharacterOfPosition(
			comment.start
		);
		suppressions.push({
			file,
			line: line + 1,
			column: character + 1,
			comment: comment.raw.trim(),
		});
	}

	return suppressions;
}

/** Scan explicit files, ignoring anything that is not an API route module. */
export function findRouteAuthSuppressions(
	files: string[]
): RouteAuthSuppression[] {
	const suppressions: RouteAuthSuppression[] = [];

	for (const file of files) {
		if (!ROUTE_FILE_PATTERN.test(file.replace(/\\/g, '/'))) continue;
		suppressions.push(
			...findRouteAuthSuppressionsInText(file, readFileSync(file, 'utf8'))
		);
	}

	return suppressions;
}

/** Discover every route module under the repository's API directory. */
export function discoverRouteFiles(root = process.cwd()): string[] {
	const apiDirectory = join(root, 'src', 'app', 'api');
	if (!existsSync(apiDirectory)) return [];

	return readdirSync(apiDirectory, { recursive: true, withFileTypes: true })
		.filter(
			(entry) => entry.isFile() && ROUTE_FILENAME_PATTERN.test(entry.name)
		)
		.map((entry) => join(entry.parentPath, entry.name));
}

function main(): void {
	const args = process.argv.slice(2);
	const files =
		args.length > 0
			? args.map((file) => resolve(file))
			: discoverRouteFiles(resolve(import.meta.dirname, '..', '..'));
	const suppressions = findRouteAuthSuppressions(files);

	if (suppressions.length === 0) return;

	console.error(
		'Route authorization suppressions are not allowed. Add a per-method\n' +
			'exception to scripts/route-auth-allowlist.json with a reason instead.'
	);
	for (const suppression of suppressions) {
		console.error(
			`${suppression.file}:${suppression.line}:${suppression.column} ${suppression.comment}`
		);
	}
	process.exitCode = 1;
}

if (import.meta.main) {
	main();
}
