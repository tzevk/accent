/// <reference types="vitest/jsdom" />

import '@testing-library/jest-dom';

// Node's Web Storage globals take precedence over jsdom's in Vitest.
// Use the actual jsdom window; Vitest aliases `window` to `globalThis`.
if (typeof jsdom !== 'undefined') {
	for (const key of ['localStorage', 'sessionStorage'] as const) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value: jsdom.window[key],
		});
	}
}
