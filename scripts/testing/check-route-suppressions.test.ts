// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	discoverRouteFiles,
	findRouteAuthSuppressions,
	findRouteAuthSuppressionsInText,
} from './check-route-suppressions.ts';

const ROUTE_FILE = 'src/app/api/widgets/route.ts';

function scan(code: string) {
	return findRouteAuthSuppressionsInText(ROUTE_FILE, code);
}

describe('route authorization suppression scanner', () => {
	it.each([
		[
			'unqualified oxlint file directive',
			'/* oxlint-disable */\nexport const GET = 1;',
		],
		[
			'qualified oxlint file directive',
			'/* oxlint-disable accent/require-route-auth */\nexport const GET = 1;',
		],
		[
			'qualified oxlint next-line directive',
			'// oxlint-disable-next-line accent/require-route-auth\nexport const GET = 1;',
		],
		[
			'qualified oxlint line directive',
			'export const GET = 1; // oxlint-disable-line accent/require-route-auth',
		],
		[
			'unqualified eslint file directive',
			'/* eslint-disable */\nexport const GET = 1;',
		],
		[
			'qualified eslint next-line directive',
			'// eslint-disable-next-line accent/require-route-auth\nexport const GET = 1;',
		],
	])('rejects a %s', (_name, code) => {
		const suppressions = scan(code);
		expect(suppressions).toHaveLength(1);
		expect(suppressions[0].file).toBe(ROUTE_FILE);
		expect(suppressions[0].line).toBe(1);
	});
});

describe('route authorization suppression scanner scope', () => {
	it('ignores directives for unrelated rules', () => {
		expect(
			scan(`
				/* oxlint-disable no-debugger */
				/* eslint-disable no-console, no-var */
				export async function GET() {
					return Response.json({ ok: true });
				}
			`)
		).toEqual([]);
	});

	it('ignores directive-like text in strings', () => {
		expect(
			scan(`
				const message = '/* oxlint-disable */';
				const other = "// oxlint-disable-next-line accent/require-route-auth";
				export async function GET() {
					return Response.json({ message, other, ok: true });
				}
			`)
		).toEqual([]);
	});

	it('ignores directive-like text in regex literals', () => {
		expect(
			scan(`
				const literal = /\\/\\* oxlint-disable \\*\\//;
				const characterClass = /[/*] oxlint-disable/;
				export async function GET() {
					return Response.json({ literal, characterClass, ok: true });
				}
			`)
		).toEqual([]);
	});

	it('ignores directive-like text in template quasis', () => {
		expect(
			scan(`
				const quasi = \`/* oxlint-disable */\`;
				const nested = \`outer \${\`inner // oxlint-disable-next-line accent/require-route-auth\`}\`;
				export async function GET() {
					return Response.json({ quasi, nested, ok: true });
				}
			`)
		).toEqual([]);
	});

	it('detects a real comment inside a template substitution', () => {
		const suppressions = scan(
			'const value = `text ${compute(/* oxlint-disable */ input)}`;\n' +
				'export async function GET() { return Response.json({ value }); }'
		);

		expect(suppressions).toHaveLength(1);
		expect(suppressions[0].line).toBe(1);
		expect(suppressions[0].comment).toBe('/* oxlint-disable */');
	});

	it('detects a real block comment inside an otherwise empty block', () => {
		const suppressions = scan(`
			export async function GET() {
				/* oxlint-disable */
			}
		`);

		expect(suppressions).toHaveLength(1);
		expect(suppressions[0].line).toBe(3);
		expect(suppressions[0].comment).toBe('/* oxlint-disable */');
	});

	it('does not default-scan when staged arguments contain no route files', () => {
		expect(
			findRouteAuthSuppressions([
				resolve('src/server/widgets.ts'),
				resolve('package.json'),
			])
		).toEqual([]);
	});

	it('reports the directive location, not the whole file', () => {
		const suppressions = scan(`
			export async function GET() {
				return Response.json({ ok: true });
			}

			// oxlint-disable-next-line accent/require-route-auth
			export async function POST() {
				return Response.json({ ok: true });
			}
		`);

		expect(suppressions).toHaveLength(1);
		expect(suppressions[0].line).toBe(6);
		expect(suppressions[0].comment).toContain(
			'oxlint-disable-next-line accent/require-route-auth'
		);
	});
});

describe('staged route suppression scope', () => {
	it('checks supplied routes without inspecting unstaged routes or unrelated files', () => {
		const root = mkdtempSync(join(tmpdir(), 'accent-suppression-'));
		const route = join(root, 'src', 'app', 'api', 'widgets', 'route.ts');
		const unrelated = join(root, 'src', 'lib', 'example.ts');
		try {
			mkdirSync(dirname(route), { recursive: true });
			mkdirSync(dirname(unrelated), { recursive: true });
			const code = '/* oxlint-disable */\nexport const GET = 1;\n';
			writeFileSync(route, code);
			writeFileSync(unrelated, code);

			expect(findRouteAuthSuppressions([unrelated])).toEqual([]);
			expect(findRouteAuthSuppressions([route])).toMatchObject([
				{ file: route, line: 1, column: 1 },
			]);
			expect(discoverRouteFiles(root)).toEqual([route]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
