import {
	spawn,
	type ChildProcess,
	type SpawnOptions,
} from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

const duration = String.raw`\d+(?:\.\d+)?(?:ms|s)`;
const request = new RegExp(
	String.raw`^\s*(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (/\S*) ([1-5]\d\d) in (${duration})(?: \(next\.js: (${duration}), proxy\.ts: (${duration}), application-code: (${duration})\))?\s*$`
);
const workPeriodSaveFailure = String.raw`\[work-periods\] Failed to save Work Period `;
const errorClass = new RegExp(
	String.raw`^\s*(?:[⨯×]\s*)?(?:${workPeriodSaveFailure})?(?:uncaughtException:\s*)?(Error|TimeoutError|TypeError|ReferenceError|RangeError|SyntaxError|AggregateError|DrizzleQueryError)(?:\s+\[(DrizzleQueryError)\])?:`
);

// Node renders own enumerable error properties as `code: '...'` lines. Only
// these fixed values may reach CI, so unknown or forged codes never leak.
const databaseCode =
	/^\s+code: '(ER_LOCK_DEADLOCK|ER_LOCK_WAIT_TIMEOUT|ER_UNKNOWN_STMT_HANDLER|ER_NEED_REPREPARE|ER_SIGNAL_EXCEPTION|ER_DUP_ENTRY|ER_NO_REFERENCED_ROW_2|ER_NO_REFERENCED_ROW|ER_ROW_IS_REFERENCED_2|ER_ROW_IS_REFERENCED|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EPIPE|PROTOCOL_CONNECTION_LOST|PROTOCOL_SEQUENCE_TIMEOUT|DB_CONNECTION_FAILED)',?$/;

// CI artifacts retain timings and error categories, never arbitrary app output.
function safeDiagnostic(line: string): string | undefined {
	const plain = stripVTControlCharacters(line);
	const match = request.exec(plain);
	if (match) {
		const [, method, url, status, elapsed, next, proxy, application] = match;
		const kind = url.startsWith('/api/') ? 'API' : 'page';
		const breakdown = next
			? ` (next.js: ${next}, proxy.ts: ${proxy}, application-code: ${application})`
			: '';
		return `${method} ${kind} ${status} in ${elapsed}${breakdown}`;
	}
	if (plain.startsWith('[RBAC] DENIED:')) return 'Permission denied';
	const error = errorClass.exec(plain);
	if (error) return `Application error: ${error[2] ?? error[1]}`;
	const code = databaseCode.exec(plain);
	if (code) return `Database error: ${code[1]}`;
}

export function spawnWithAppLog(
	command: string,
	args: readonly string[],
	options: Pick<SpawnOptions, 'cwd' | 'env'>,
	logFile?: string
): ChildProcess {
	if (logFile === undefined) {
		return spawn(command, args, { ...options, stdio: 'inherit', shell: false });
	}

	mkdirSync(path.dirname(logFile), { recursive: true });
	const fd = openSync(logFile, 'w');
	try {
		const child = spawn(command, args, {
			...options,
			stdio: ['inherit', 'pipe', 'pipe'],
			shell: false,
		});
		let writable = true;
		for (const input of [child.stdout, child.stderr]) {
			createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
				if (!writable) return;
				const diagnostic = safeDiagnostic(line);
				if (diagnostic === undefined) return;
				try {
					writeSync(fd, `${new Date().toISOString()} ${diagnostic}\n`);
				} catch {
					writable = false;
					process.stderr.write('[ci] Could not write app diagnostics.\n');
				}
			});
		}
		child.once('close', () => closeSync(fd));
		return child;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}
