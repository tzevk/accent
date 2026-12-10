import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
	plugins: [react()],
	test: {
		environment: 'jsdom',
		// Preserve mock history across tests, as before the Vitest 5 upgrade.
		clearMocks: false,
		globals: true,
		setupFiles: './vitest.setup.ts',
		include: ['piolium/findings/**/confirm-test.{js,jsx,ts,tsx}'],
		testTimeout: 60000,
		hookTimeout: 60000,
	},
	resolve: {
		alias: {
			'@': path.resolve(__dirname, './src'),
		},
	},
});
