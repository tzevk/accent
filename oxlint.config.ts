import { readFileSync } from 'node:fs';
import { defineConfig } from 'oxlint';

const routeAuthAllowlist = JSON.parse(
	readFileSync(
		new URL('./scripts/route-auth-allowlist.json', import.meta.url),
		'utf8'
	)
);

export default defineConfig({
	plugins: [
		'eslint',
		'typescript',
		'react',
		'nextjs',
		'jsx-a11y',
		'import',
		'unicorn',
		'oxc',
	],

	// The rules below are the exact set inherited from eslint-config-next 16
	// (core-web-vitals + typescript). Keep Oxlint's category defaults off so the
	// cutover does not introduce unrelated diagnostics.
	categories: {
		correctness: 'off',
		suspicious: 'off',
		pedantic: 'off',
		perf: 'off',
		style: 'off',
		restriction: 'off',
		nursery: 'off',
	},

	ignorePatterns: [
		'node_modules/**',
		'.next/**',
		'out/**',
		'build/**',
		'e2e/artifacts/**',
		'playwright-report/**',
		'test-results/**',
		'next-env.d.ts',
		'._*',
		'**/._*',
		'._**',
		'**/._**',
		'*.backup',
		'*.orig',
		'*.log',
		'_package-lock.json',
		'_node_modules',
	],

	jsPlugins: [
		{
			name: 'accent',
			specifier: './scripts/testing/oxlint-plugin-accent.ts',
		},
		// Native Oxlint parity gaps, kept as JS-plugin fallbacks. Each alias is
		// deliberately separate from the native plugin so supported rules still
		// run native.
		{ name: 'react-hooks-js', specifier: 'eslint-plugin-react-hooks' },
		{ name: 'nextjs-js', specifier: '@next/eslint-plugin-next' },
		{ name: 'react-js', specifier: 'eslint-plugin-react' },
	],

	rules: {
		// Next.js plugin.
		'nextjs/google-font-display': 'warn',
		'nextjs/google-font-preconnect': 'warn',
		'nextjs/inline-script-id': 'error',
		'nextjs/next-script-for-ga': 'warn',
		'nextjs/no-assign-module-variable': 'error',
		'nextjs/no-async-client-component': 'warn',
		'nextjs/no-before-interactive-script-outside-document': 'warn',
		'nextjs/no-css-tags': 'warn',
		'nextjs/no-document-import-in-page': 'error',
		'nextjs/no-duplicate-head': 'error',
		'nextjs/no-head-element': 'warn',
		'nextjs/no-head-import-in-document': 'error',
		// Preserve upstream Next.js page discovery semantics.
		'nextjs-js/no-html-link-for-pages': 'error',
		'nextjs/no-img-element': 'warn',
		'nextjs/no-page-custom-font': 'warn',
		'nextjs/no-script-component-in-head': 'error',
		'nextjs/no-styled-jsx-in-document': 'warn',
		'nextjs/no-sync-scripts': 'error',
		'nextjs/no-title-in-document-head': 'warn',
		'nextjs/no-typos': 'warn',
		'nextjs/no-unwanted-polyfillio': 'warn',
		'nextjs-js/no-location-assign-relative-destination': 'warn',

		// TypeScript plugin.
		'typescript/ban-ts-comment': 'error',
		'eslint/no-array-constructor': 'error',
		'typescript/no-duplicate-enum-values': 'error',
		'typescript/no-empty-object-type': 'error',
		'typescript/no-explicit-any': 'error',
		'typescript/no-extra-non-null-assertion': 'error',
		'typescript/no-misused-new': 'error',
		'typescript/no-namespace': 'error',
		'typescript/no-non-null-asserted-optional-chain': 'error',
		'typescript/no-require-imports': 'error',
		'typescript/no-this-alias': 'error',
		'typescript/no-unnecessary-type-constraint': 'error',
		'typescript/no-unsafe-declaration-merging': 'error',
		'typescript/no-unsafe-function-type': 'error',
		'eslint/no-unused-expressions': 'warn',
		'eslint/no-unused-vars': 'warn',
		'typescript/no-wrapper-object-types': 'error',
		'typescript/prefer-as-const': 'error',
		'typescript/prefer-namespace-keyword': 'error',
		'typescript/triple-slash-reference': 'error',
	},

	overrides: [
		{
			// The original Next.js base configuration excludes CommonJS files.
			files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
			rules: {
				'import/no-anonymous-default-export': 'warn',
				'jsx-a11y/alt-text': ['warn', { elements: ['img'], img: ['Image'] }],
				'jsx-a11y/aria-props': 'warn',
				'jsx-a11y/aria-proptypes': 'warn',
				'jsx-a11y/aria-unsupported-elements': 'warn',
				'jsx-a11y/role-has-required-aria-props': 'warn',
				'jsx-a11y/role-supports-aria-props': 'warn',
				'react/display-name': 'error',
				'react/jsx-key': 'error',
				'react/jsx-no-comment-textnodes': 'error',
				'react/jsx-no-duplicate-props': 'error',
				'react/jsx-no-undef': 'error',
				'react/no-children-prop': 'error',
				'react/no-danger-with-children': 'error',
				'react/no-direct-mutation-state': 'error',
				'react/no-find-dom-node': 'error',
				'react/no-is-mounted': 'error',
				'react/no-render-return-value': 'error',
				'react/no-string-refs': 'error',
				'react/no-unescaped-entities': 'error',
				'react/require-render-return': 'error',
				// Preserve checks not yet available as native rules.
				'react-js/jsx-uses-react': 'error',
				'react-js/jsx-uses-vars': 'error',
				'react-js/no-deprecated': 'error',
				'react/error-boundaries': 'error',
				'react/exhaustive-deps': 'warn',
				'react/globals': 'error',
				'react/immutability': 'error',
				'react/incompatible-library': 'warn',
				'react/preserve-manual-memoization': 'error',
				'react/purity': 'error',
				'react/refs': 'error',
				'react/rules-of-hooks': 'error',
				'react/set-state-in-effect': 'error',
				'react/set-state-in-render': 'error',
				'react/static-components': 'error',
				'react/unsupported-syntax': 'warn',
				'react/use-memo': 'error',
				'react-hooks-js/config': 'error',
				'react-hooks-js/gating': 'error',
			},
		},
		{
			// Keep the original React Compiler warning override's exact scope.
			files: ['**/*.{js,jsx,ts,tsx}'],
			rules: {
				'react/static-components': 'warn',
				'react/set-state-in-effect': 'warn',
				'react/purity': 'warn',
				'react/refs': 'warn',
				'react/preserve-manual-memoization': 'warn',
				'react/incompatible-library': 'warn',
				'react/immutability': 'warn',
			},
		},
		{
			// typescript-eslint enables these core rules only for TypeScript.
			files: ['**/*.{ts,tsx,mts,cts}'],
			rules: {
				'eslint/no-var': 'error',
				'eslint/prefer-const': 'error',
				'eslint/prefer-rest-params': 'error',
				'eslint/prefer-spread': 'error',
			},
		},
		{
			// Playwright fixtures call their completion callback `use`; it is not
			// a React hook. Keep the React hook rules for application code only.
			files: ['e2e/**/*.ts'],
			rules: {
				'react/rules-of-hooks': 'off',
			},
		},
		{
			// CommonJS scripts legitimately use require().
			files: ['**/*.cjs'],
			rules: {
				'typescript/no-require-imports': 'off',
			},
		},
		{
			// Every exported Next.js API handler must call an authorization guard or
			// be named by HTTP method in the reasoned allowlist. The rule inspects
			// parsed syntax, so comments and unused nested code cannot satisfy it.
			files: ['src/app/api/**/route.js', 'src/app/api/**/route.ts'],
			rules: {
				'accent/require-route-auth': [
					'error',
					{ allowlist: routeAuthAllowlist },
				],
			},
		},
	],
});
