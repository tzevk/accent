// @vitest-environment node
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { spawnWithAppLog } from './ci-app-log.ts';

it('keeps diagnostics from both streams on failure without retaining secrets', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'accent-ci-log-'));
	try {
		const log = path.join(dir, 'group', 'next.log');
		const child = spawnWithAppLog(
			process.execPath,
			[
				'-e',
				String.raw`
			process.stdout.write('\x1b[32m GET /api/users/private-id?token=secret 200');
			process.stdout.write(' in 514ms (next.js: 198ms, proxy.ts: 91ms, application-code: 225ms)\x1b[0m\r\n');
			console.log('[RBAC] DENIED: person@example.invalid');
			console.log('Authorization: Bearer secret');
			process.stderr.write('[work-periods] Failed to save Work Period DrizzleQueryError: Failed query: insert into work_period (note) values (?) password=secret\n');
			process.stderr.write("  params: 'person@example.invalid'\n");
			process.stderr.write("    code: 'ER_LOCK_WAIT_TIMEOUT',\n");
			process.stderr.write("    sqlMessage: 'Lock wait timeout exceeded for person@example.invalid',\n");
			process.stderr.write("  code: 'ER_FORGED_secret_token',\n");
			process.stderr.write('Error [DrizzleQueryError]: SQL password=secret');
			process.exitCode = 7;
		`,
			],
			{},
			log
		);
		expect(await once(child, 'close')).toEqual([7, null]);
		const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
		const diagnostics = lines
			.map((line) =>
				line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, '')
			)
			.sort();
		expect(diagnostics).toEqual([
			'Application error: DrizzleQueryError',
			'Application error: DrizzleQueryError',
			'Database error: ER_LOCK_WAIT_TIMEOUT',
			'GET API 200 in 514ms (next.js: 198ms, proxy.ts: 91ms, application-code: 225ms)',
			'Permission denied',
		]);
		expect(lines.join('\n')).not.toMatch(
			/secret|person@example|private-id|Bearer|SQL|\x1b|ER_FORGED|work_period/
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it('preserves the original spawn error and closes the output file', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'accent-ci-log-'));
	try {
		const log = path.join(dir, 'next.log');
		const child = spawnWithAppLog(
			path.join(dir, 'missing-executable'),
			[],
			{},
			log
		);
		const { promise: closed, resolve } = Promise.withResolvers<void>();
		child.once('close', () => resolve());
		const [error] = await once(child, 'error');
		expect(error).toMatchObject({ code: 'ENOENT' });
		await closed;
		expect(readFileSync(log, 'utf8')).toBe('');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
