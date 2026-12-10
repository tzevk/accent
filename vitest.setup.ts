/// <reference types="vitest/jsdom" />

export {};

// Node's Web Storage globals take precedence over jsdom's in Vitest.
// Use the actual jsdom window; Vitest aliases `window` to `globalThis`.
if (typeof jsdom !== 'undefined') {
	// Dynamic so node suites never load DOM-only matchers; a static import
	// would run unconditionally in both environments.
	await import('@testing-library/jest-dom/vitest');

	for (const key of ['localStorage', 'sessionStorage'] as const) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value: jsdom.window[key],
		});
	}
}
