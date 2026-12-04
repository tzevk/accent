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
const errorClass =
	/^\s*(?:[⨯×]\s*)?(?:uncaughtException:\s*)?(Error|TimeoutError|TypeError|ReferenceError|RangeError|SyntaxError|AggregateError|DrizzleQueryError)(?:\s+\[(DrizzleQueryError)\])?:/;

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
