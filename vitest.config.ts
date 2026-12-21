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
		// Worker threads avoid per-file process spawn and IPC overhead.
		pool: 'threads',
		// Bound parallel DOM contention; retain the run-mode budget on small hosts.
		maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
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
