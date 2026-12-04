import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type {
	FullConfig,
	FullResult,
	Reporter,
	Suite,
	TestCase,
	TestError,
	TestResult,
} from '@playwright/test/reporter';

type SummaryReporterOptions = { outputFile: string; groupName: string };
const ROW_LIMIT = 20;

function cell(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/\s+/g, ' ')
		.slice(0, 160)
		.replace(
			/[&<>\\`*_[\]|~!]/g,
			(character) => `&#${character.charCodeAt(0)};`
		);
}

// Keep the error category, not the message, which can carry app data or URLs.
function diagnostic(error?: TestError, status?: TestResult['status']): string {
	const message = stripVTControlCharacters(error?.message ?? '');
	const prefix =
		/^(Error|TimeoutError|TypeError|AssertionError|RangeError|ReferenceError):\s*/.exec(
			message
		);
	const headline = message.slice(prefix?.[0].length ?? 0);
	const matcher =
		/^expect\([^\n)]*\)(?:\.(?:not|resolves|rejects))*\.(to[A-Z]\w{0,40})\(/.exec(
			headline
		)?.[1];
	if (matcher) return `Assertion: ${matcher}`;
	const method =
		/^(locator|page|browserType|apiRequestContext)\.([a-z]\w{0,40}):/.exec(
			headline
		);
	if (method) return `${prefix?.[1] ?? 'Error'}: ${method[1]}.${method[2]}`;
	if (status === 'timedOut') return 'Test timed out';
	if (status === 'passed') return 'Passed unexpectedly';
	return prefix?.[1] ?? 'See the Playwright log for the first error';
}

export default class SummaryReporter implements Reporter {
	private tests: TestCase[] = [];
	private globalError?: string;

	constructor(private readonly options: SummaryReporterOptions) {}

	onBegin(_config: FullConfig, suite: Suite): void {
		this.tests = suite.allTests();
	}

	onError(error: TestError): void {
		this.globalError ??= diagnostic(error);
	}

	onEnd({ status }: FullResult): void {
		const failed: string[] = [];
		const flaky: string[] = [];
		let failedCount = 0;
		let flakyCount = 0;
		for (const test of this.tests) {
			const outcome = test.outcome();
			if (outcome !== 'unexpected' && outcome !== 'flaky') continue;
			const passedOnRetry = outcome === 'flaky';
			if (passedOnRetry) flakyCount++;
			else failedCount++;
			const rows = passedOnRetry ? flaky : failed;
			if (rows.length >= ROW_LIMIT) continue;
			const attempt = test.results.find(
				(result) => result.status !== test.expectedStatus
			);
			const title = test.titlePath().slice(3).join(' › ') || test.title;
			const file = path
				.relative(process.cwd(), test.location.file)
				.split(path.sep)
				.join('/');
			const detail = diagnostic(
				attempt?.error ?? attempt?.errors[0],
				attempt?.status
			);
			rows.push(
				`| ${passedOnRetry ? 'Flaky (passed on retry)' : 'Failed'} | ${cell(title)} | ${cell(file)}:${test.location.line} | ${detail} |`
			);
		}

		if (
			failedCount + flakyCount === 0 &&
			status === 'passed' &&
			!this.globalError
		)
			return;
		const summary = [`\n### Playwright: ${cell(this.options.groupName)}\n`];
		if (failedCount + flakyCount > 0) {
			const rows = [...failed, ...flaky].slice(0, ROW_LIMIT);
			const omitted = failedCount + flakyCount - rows.length;
			summary.push(
				`${failedCount} failed · ${flakyCount} flaky\n`,
				'| Result | Test | Location | First failure |',
				'| --- | --- | --- | --- |',
				...rows,
				''
			);
			if (omitted > 0)
				summary.push(`${omitted} more in the Playwright report.\n`);
		}
		if (this.globalError)
			summary.push(`Playwright error: ${this.globalError}.\n`);
		else if (failedCount + flakyCount === 0)
			summary.push(
				`Playwright ended with status **${status}**. See the step log.\n`
			);

		try {
			appendFileSync(this.options.outputFile, `${summary.join('\n')}\n`);
		} catch {
			process.stderr.write(
				'[e2e] Could not write the Playwright job summary.\n'
			);
		}
	}
}
