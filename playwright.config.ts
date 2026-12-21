import path from 'node:path';
import {
	defineConfig,
	devices,
	type ReporterDescription,
} from '@playwright/test';

const baseURL = process.env.E2E_BASE_URL;
if (!baseURL) {
	throw new Error(
		'[e2e] E2E_BASE_URL is not set. Run "npm run test:e2e" so the owned harness starts the disposable database and app server.'
	);
}

// The harness publishes E2E_ARTIFACTS_DIR to every Playwright process. A
// full-suite group run points it at that group's directory; focused local
// invocations keep the historical shared e2e/artifacts locations.
const artifactsDir = process.env.E2E_ARTIFACTS_DIR ?? './e2e/artifacts';
const summaryFile = process.env.E2E_SUMMARY_FILE;
const reporters: ReporterDescription[] = [
	['list'],
	[
		'html',
		{ outputFolder: path.join(artifactsDir, 'html-report'), open: 'never' },
	],
];
if (summaryFile) {
	reporters.push([
		'./scripts/e2e/summary-reporter.ts',
		{ outputFile: summaryFile, groupName: path.basename(artifactsDir) },
	]);
}

export default defineConfig({
	testDir: './e2e/specs',
	outputDir: path.join(artifactsDir, 'test-results'),
	timeout: 90_000,
	expect: { timeout: 10_000 },
	fullyParallel: true,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 1 : 0,
	reporter: reporters,
	use: {
		baseURL,
		// CI retries failures, so record heavy artifacts only on the retry.
		// Locally retries are zero: retain-on-failure keeps the failure trace.
		trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
		screenshot: 'only-on-failure',
		video: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] },
		},
	],
});
