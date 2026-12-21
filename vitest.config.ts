import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';
import { availableParallelism } from 'node:os';

export default defineConfig({
	// Keep the --since-last-run results across dependency installs, which wipe
	// node_modules/.vite. `.cache/` is ignored.
	cacheDir: path.resolve(__dirname, '.cache/vitest'),
	plugins: [react()],
	test: {
		environment: 'node',
		// VM worker threads avoid per-file process spawn and IPC overhead while
		// keeping each test file in its own context.
		pool: 'vmThreads',
		// Use every available core, capped to bound memory-heavy DOM workers.
		maxWorkers: Math.min(8, Math.max(1, availableParallelism())),
		// Vitest 5 clears mocks by default; keep the previous behavior.
		clearMocks: false,
		globals: true,
		setupFiles: './vitest.setup.ts',
		include: [
			'src/**/*.test.{js,jsx,ts,tsx}',
			'scripts/e2e/**/*.test.ts',
			'scripts/payroll/salary-use-backfill.test.ts',
			'scripts/testing/**/*.test.ts',
		],
	},
	resolve: {
		alias: {
			'@': path.resolve(__dirname, './src'),
		},
	},
});
