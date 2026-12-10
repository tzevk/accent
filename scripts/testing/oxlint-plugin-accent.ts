import type { Plugin } from '@oxlint/plugins';
import requireRouteAuth from './require-route-auth.ts';

/** Local Oxlint plugin exposing the route authorization guard. */
const accentPlugin = {
	meta: { name: 'accent' },
	rules: {
		'require-route-auth': requireRouteAuth,
	},
} satisfies Plugin;

export default accentPlugin;
