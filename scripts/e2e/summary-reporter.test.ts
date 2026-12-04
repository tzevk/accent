// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
	FullConfig,
	FullResult,
	Suite,
	TestCase,
	TestResult,
} from '@playwright/test/reporter';
import { afterEach, describe, expect, it } from 'vitest';
import SummaryReporter from './summary-reporter.ts';

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function outputFile(): string {
	const directory = mkdtempSync(path.join(tmpdir(), 'accent-summary-'));
	directories.push(directory);
	return path.join(directory, 'summary.md');
}

function testCase(
	title: string,
	outcome: 'expected' | 'skipped' | 'unexpected' | 'flaky',
	...messages: string[]
): TestCase {
	const results: Pick<TestResult, 'status' | 'error' | 'errors'>[] =
		messages.map((message) => ({
			status: message ? 'failed' : 'passed',
			error: message ? { message } : undefined,
			errors: [],
		}));
	return {
		title,
		titlePath: () => ['', 'chromium', 'time.spec.ts', title],
		location: {
			file: path.resolve('e2e/specs/time.spec.ts'),
			line: 12,
			column: 1,
		},
		expectedStatus: 'passed',
		outcome: () => outcome,
		results,
	} as TestCase;
}

function reporter(
	file: string,
	tests: TestCase[],
	groupName = 'employee-time'
) {
	const instance = new SummaryReporter({ outputFile: file, groupName });
	instance.onBegin({} as FullConfig, { allTests: () => tests } as Suite);
	return instance;
}

function finish(instance: SummaryReporter, status: FullResult['status']): void {
	instance.onEnd({ status, startTime: new Date(0), duration: 0 });
}

describe('Playwright job summary', () => {
	it('shows the first failure, separates flakes, and omits private diagnostics', () => {
		const file = outputFile();
		finish(
			reporter(file, [
				testCase(
					'Retry saves',
					'flaky',
					'TimeoutError: page.goto: https://app.example/?token=PRIVATE',
					''
				),
				testCase(
					'Edit | <script>\nwon’t open',
					'unexpected',
					'Error: expect(locator).toBeVisible() failed\nExpected: PRIVATE',
					'Error: expect(locator).toHaveText() failed'
				),
			]),
			'failed'
		);
		const summary = readFileSync(file, 'utf8');
		expect(summary).toContain('1 failed · 1 flaky');
		expect(summary).toContain(
			'| Failed | Edit &#124; &#60;script&#62; won’t open | e2e/specs/time.spec.ts:12 | Assertion: toBeVisible |'
		);
		expect(summary).toContain(
			'| Flaky (passed on retry) | Retry saves | e2e/specs/time.spec.ts:12 | TimeoutError: page.goto |'
		);
		expect(summary.indexOf('| Failed |')).toBeLessThan(
			summary.indexOf('| Flaky (passed on retry) |')
		);
		for (const privateValue of [
			'PRIVATE',
			'app.example',
			'toHaveText',
			'<script>',
		]) {
			expect(summary).not.toContain(privateValue);
		}
	});

	it('leaves clean groups quiet and appends global failures without exposing error bodies', () => {
		const file = outputFile();
		finish(
			reporter(file, [
				testCase('Clean test', 'expected', ''),
				testCase('Skipped test', 'skipped'),
			]),
			'passed'
		);
		expect(existsSync(file)).toBe(false);
		finish(reporter(file, []), 'timedout');
		const next = reporter(file, [], 'billing');
		next.onError({ message: 'TypeError: private fixture contents' });
		finish(next, 'failed');
		const summary = readFileSync(file, 'utf8');
		expect(summary).toContain('### Playwright: employee-time');
		expect(summary).toContain('status **timedout**');
		expect(summary).toContain('### Playwright: billing');
		expect(summary).toContain('Playwright error: TypeError');
		expect(summary).not.toContain('private fixture');
	});

	it('limits a large report without letting retries hide hard failures', () => {
		const file = outputFile();
		const tests = Array.from({ length: 20 }, (_, index) =>
			testCase(`Retry ${index}`, 'flaky', 'Error: first attempt', '')
		);
		tests.push(
			testCase('Critical break', 'unexpected', 'ReferenceError: broken')
		);
		finish(reporter(file, tests), 'failed');
		const summary = readFileSync(file, 'utf8');
		expect(summary).toContain('1 failed · 20 flaky');
		expect(summary).toContain('| Failed | Critical break |');
		expect(summary.match(/^\| Flaky \(passed on retry\) \|/gm)).toHaveLength(
			19
		);
		expect(summary).toContain('1 more in the Playwright report.');
	});
});
