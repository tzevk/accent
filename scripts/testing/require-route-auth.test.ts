// @vitest-environment node
import { resolve } from 'node:path';
import { RuleTester } from 'oxlint/plugins-dev';
import { describe, expect, it } from 'vitest';
import rule, {
	directiveTargetsRule,
	isFailClosedDirective,
} from './require-route-auth.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const ROUTE_FILENAME = resolve('src/app/api/widgets/route.ts');

interface AllowlistEntry {
	path: string;
	methods: string[];
	reason: string;
}

const ruleTester = new RuleTester({
	cwd: process.cwd(),
	languageOptions: {
		sourceType: 'module',
		parserOptions: { lang: 'ts' },
	},
});

const PUBLIC_GET: AllowlistEntry = {
	path: 'src/app/api/widgets/route.ts',
	methods: ['GET'],
	reason: 'Public liveness probe used by the test.',
};

ruleTester.run('require-route-auth-handler-coverage', rule, {
	valid: [
		{
			name: 'passes handlers that call an approved guard',
			filename: ROUTE_FILENAME,
			code: `
				import { ensurePermission, getServerAuth } from '@/utils/api-permissions';

				export async function GET(request: Request) {
					const auth = await ensurePermission(request, 'leads', 'read');
					if (auth instanceof Response) return auth;
					return Response.json({ ok: true });
				}

				export async function POST(request: Request) {
					const session = await getServerAuth();
					if (!session.authenticated) return new Response(null, { status: 401 });
					return Response.json({ ok: true });
				}
			`,
		},
		{
			name: 'accepts a module helper when the handler calls it',
			filename: ROUTE_FILENAME,
			code: `
				import { ensurePermission, getCurrentUser } from '@/utils/api-permissions';

				async function authorize(request: Request) {
					return ensurePermission(request, 'leads', 'read');
				}

				export async function GET(request: Request) {
					const auth = await authorize(request);
					if (auth instanceof Response) return auth;
					return Response.json({ ok: true });
				}

				export async function POST(request: Request) {
					const authorizeLocally = async () => getCurrentUser(request);
					const user = await authorizeLocally();
					if (!user) return new Response(null, { status: 401 });
					return Response.json({ ok: true });
				}
			`,
		},
		{
			name: 'accepts variable exports and a local export specifier',
			filename: ROUTE_FILENAME,
			code: `
				import { ensurePermission, getServerAuth } from '@/utils/api-permissions';

				export async function GET(request: Request) {
					return ensurePermission(request, 'leads', 'read');
				}

				export function POST(request: Request) {
					return ensurePermission(request, 'leads', 'create');
				}

				export const PUT = async (request: Request) => {
					const session = await getServerAuth();
					if (!session.authenticated) return new Response(null, { status: 401 });
					return Response.json({ ok: true });
				};

				export const PATCH = async (request: Request) =>
					ensurePermission(request, 'leads', 'update');

				async function removeHandler(request: Request) {
					return ensurePermission(request, 'leads', 'delete');
				}

				export { removeHandler as DELETE };
			`,
		},
	],
	invalid: [
		{
			name: 'fails only the unguarded method when GET and DELETE are mixed',
			filename: ROUTE_FILENAME,
			code: `
				import { ensurePermission } from '@/utils/api-permissions';

				export async function GET(request: Request) {
					await ensurePermission(request, 'leads', 'read');
					return Response.json({ ok: true });
				}

				export async function DELETE() {
					return Response.json({ ok: true });
				}
			`,
			errors: [{ messageId: 'missingAuth', data: { method: 'DELETE' } }],
		},
		{
			name: 'does not accept a bare guard reference',
			filename: ROUTE_FILENAME,
			code: `
				import { getCurrentUser } from '@/utils/api-permissions';

				export async function GET() {
					getCurrentUser;
					return Response.json({ ok: true });
				}
			`,
			errors: [{ messageId: 'missingAuth', data: { method: 'GET' } }],
		},
		{
			name: 'does not accept comments, imports, or unused nested guards',
			filename: ROUTE_FILENAME,
			code: `
				import { ensurePermission } from '@/utils/api-permissions';

				// ensurePermission(request, 'leads', 'read')
				export async function GET(request: Request) {
					function unused() {
						return ensurePermission(request, 'leads', 'read');
					}

					const alsoUnused = async () => ensurePermission(request, 'leads', 'read');
					return Response.json({ ok: true });
				}
			`,
			errors: [{ messageId: 'missingAuth', data: { method: 'GET' } }],
		},
		{
			name: 'fails closed on an external re-export unless its method is allowlisted',
			filename: ROUTE_FILENAME,
			code: `export { GET, handler as POST } from './other-route';`,
			errors: [
				{ messageId: 'unverifiableExport', data: { method: 'GET' } },
				{ messageId: 'unverifiableExport', data: { method: 'POST' } },
			],
		},
		{
			name: 'fails closed on a wildcard re-export',
			filename: ROUTE_FILENAME,
			code: `export * from './other-route';`,
			errors: [{ messageId: 'wildcardReexport' }],
		},
	],
});

const allowlistedReExport: AllowlistEntry = {
	path: 'src/app/api/widgets/route.ts',
	methods: ['GET', 'POST'],
	reason: 'Reviewed forwarder used by the test.',
};

ruleTester.run('require-route-auth-allowlist-scope', rule, {
	valid: [
		{
			name: 'exempts an allowlisted external re-export',
			filename: ROUTE_FILENAME,
			code: `export { GET, handler as POST } from './other-route';`,
			options: [{ allowlist: [allowlistedReExport] }],
		},
	],
	invalid: [
		{
			name: 'exempts only the named HTTP method',
			filename: ROUTE_FILENAME,
			options: [{ allowlist: [PUBLIC_GET] }],
			code: `
				export async function GET() {
					return Response.json({ ok: true });
				}

				export async function POST() {
					return Response.json({ ok: true });
				}
			`,
			errors: [{ messageId: 'missingAuth', data: { method: 'POST' } }],
		},
		{
			name: 'does not treat a wildcard as an HTTP method',
			filename: ROUTE_FILENAME,
			options: [
				{
					allowlist: [
						{
							path: 'src/app/api/widgets/route.ts',
							methods: ['*'],
							reason: 'A wildcard must not act as an HTTP method.',
						},
					],
				},
			],
			code: `
				export async function GET() {
					return Response.json({ ok: true });
				}
			`,
			errors: [{ messageId: 'missingAuth', data: { method: 'GET' } }],
		},
		{
			name: 'matches the repository path, not just the file name',
			filename: ROUTE_FILENAME,
			options: [
				{
					allowlist: [
						{
							path: 'src/app/api/elsewhere/route.ts',
							methods: ['GET'],
							reason: 'A different path must not exempt this file.',
						},
					],
				},
			],
			code: `export async function GET() { return Response.json({ ok: true }); }`,
			errors: [{ messageId: 'missingAuth', data: { method: 'GET' } }],
		},
	],
});

ruleTester.run('require-route-auth-inline-disables', rule, {
	valid: [
		{
			name: 'leaves a qualified disable for an unrelated built-in rule alone',
			filename: ROUTE_FILENAME,
			code: `
				/* eslint-disable no-debugger */
				debugger;

				export async function GET(request: Request) {
					await getCurrentUser(request);
					return Response.json({ ok: true });
				}
			`,
		},
		{
			name: 'leaves a qualified oxlint disable for an unrelated rule alone',
			filename: ROUTE_FILENAME,
			code: `
				/* oxlint-disable no-debugger */
				debugger;

				export async function GET(request: Request) {
					await getCurrentUser(request);
					return Response.json({ ok: true });
				}
			`,
		},
	],
	// Oxlint's RuleTester does not apply inline disable directives, so the
	// host-level suppression behavior is covered by the CLI smoke check and the
	// parser-based scanner tests instead of being asserted here.
	invalid: [],
});

ruleTester.run('require-route-auth-scope', rule, {
	valid: [
		{
			name: 'ignores files outside src/app/api route modules',
			filename: resolve('src/server/widgets.ts'),
			code: `
				export async function GET() {
					return Response.json({ ok: true });
				}
			`,
		},
		{
			name: 'ignores named exports that are not HTTP methods',
			filename: ROUTE_FILENAME,
			code: `
				export async function helper() {
					return 1;
				}
			`,
		},
	],
	invalid: [],
});

describe('fail-closed suppression forms', () => {
	it.each([
		['unqualified oxlint block directive', ' oxlint-disable '],
		[
			'qualified oxlint block directive',
			' oxlint-disable accent/require-route-auth ',
		],
		[
			'qualified oxlint line directive',
			' oxlint-disable-line accent/require-route-auth',
		],
		['unqualified eslint block directive', ' eslint-disable '],
	])('aborts on a %s', (_name, comment) => {
		expect(directiveTargetsRule(comment)).toBe(true);
		expect(isFailClosedDirective(comment)).toBe(true);
	});

	it('reports next-line directives instead of aborting', () => {
		expect(
			directiveTargetsRule(
				' oxlint-disable-next-line accent/require-route-auth'
			)
		).toBe(true);
		expect(
			isFailClosedDirective(
				' oxlint-disable-next-line accent/require-route-auth'
			)
		).toBe(false);
	});

	it('ignores directives for unrelated rules', () => {
		expect(directiveTargetsRule(' oxlint-disable no-debugger')).toBe(false);
		expect(isFailClosedDirective(' eslint-disable no-debugger')).toBe(false);
	});
});
