/**
 * Journey mechanics for the #510 draft-generation proof.
 *
 * The Payroll Run page exposes only all-population Generate, while explicit
 * single-employee generation, regeneration and readiness are route contracts
 * HR acts on through that page state. Helpers therefore post through the
 * signed-in browser session (real handler, real persistence) and prove the
 * outcome on the visible Payroll Run page plus the independent DB reader.
 */
import { expect, type Page } from '@playwright/test';
import type { PayrollGenerationFixture } from '../fixtures/payroll-generation.ts';
import { signInThroughUi } from './auth.ts';

export interface GenerationResponseBody {
	success: boolean;
	message?: string;
	error?: string;
	code?: string;
	review_reason?: string | null;
	regenerated?: boolean;
	data?: Record<string, unknown>;
	results?: {
		total?: number;
		success: number;
		failed: number;
		skipped: number;
		failures: Array<{
			employee_id: number;
			employee_name: string | null;
			message: string;
			code: string;
			reason: string;
			blockers?: Array<{
				code: string;
				message: string;
				action: string | null;
			}>;
		}>;
		errors: Array<{ employee_id: number; error: string }>;
	};
	blockers?: Array<{ code: string; message: string; action: string | null }>;
	employee_id?: number;
}

export interface ReadinessBody {
	success: boolean;
	data?: {
		readiness?: {
			can_finalize?: boolean;
			stale_employees?: Array<{
				employee_id: number;
				employee_name: string | null;
				reason: string;
			}>;
		};
	};
}

export async function signInAsGenerationOperator(
	page: Page,
	fixture: PayrollGenerationFixture
): Promise<void> {
	await signInThroughUi(page, {
		username: fixture.operator.username,
		password: fixture.operator.password,
	});
}

/*
 * Every evaluate callback below inlines the same body parse: an empty
 * or non-JSON body (a dev-server failure once returned empty to
 * `response.json()`, surfacing only as `Unexpected end of JSON input`)
 * reads as a failed body carrying the raw text, so the caller's status
 * assertion names the real HTTP result instead of a SyntaxError.
 */
/** POST /api/payroll/generate through the signed-in browser session. */
export async function postGenerate(
	page: Page,
	body: Record<string, unknown>
): Promise<{ status: number; body: GenerationResponseBody }> {
	return page.evaluate(async (payload: Record<string, unknown>) => {
		const response = await fetch('/api/payroll/generate', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		});
		const text = await response.text();
		let parsed: GenerationResponseBody;
		try {
			parsed =
				text.trim() === ''
					? { success: false, error: 'Empty response body' }
					: (JSON.parse(text) as GenerationResponseBody);
		} catch {
			parsed = { success: false, error: text.slice(0, 500) };
		}
		return { status: response.status, body: parsed };
	}, body);
}

/** Fire two generations at once from the same session (concurrent retry). */
export async function postGenerateConcurrently(
	page: Page,
	body: Record<string, unknown>
): Promise<Array<{ status: number; body: GenerationResponseBody }>> {
	return page.evaluate(async (payload: Record<string, unknown>) => {
		const fire = () =>
			fetch('/api/payroll/generate', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
			}).then(async (response) => {
				const text = await response.text();
				let parsed: GenerationResponseBody;
				try {
					parsed =
						text.trim() === ''
							? { success: false, error: 'Empty response body' }
							: (JSON.parse(text) as GenerationResponseBody);
				} catch {
					parsed = { success: false, error: text.slice(0, 500) };
				}
				return { status: response.status, body: parsed };
			});
		return Promise.all([fire(), fire()]);
	}, body);
}

/** GET the Payroll Run readiness contract for one month. */
export async function readReadiness(
	page: Page,
	month: string
): Promise<ReadinessBody> {
	return page.evaluate(async (monthDate: string) => {
		const response = await fetch(
			`/api/payroll/runs?month=${encodeURIComponent(monthDate)}`
		);
		const text = await response.text();
		if (text.trim() === '') return { success: false } as ReadinessBody;
		try {
			return JSON.parse(text) as ReadinessBody;
		} catch {
			return { success: false } as ReadinessBody;
		}
	}, month);
}

/** Reopen the Payroll Run page and prove one Employee's slip is listed. */
export async function expectSlipListedOnPayrollRun(
	page: Page,
	fixture: PayrollGenerationFixture,
	employeeName: string
): Promise<void> {
	await page.goto('/admin/payroll');
	await expect(
		page.getByRole('heading', { name: /^Payroll Run.*$/ })
	).toBeVisible();
	const slipsResponse = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/payroll/slips' &&
			new URL(response.url()).searchParams.get('month') === fixture.month
	);
	await page.getByLabel('Month:', { exact: true }).fill(fixture.monthSlug);
	await slipsResponse;
	await page.getByRole('tab', { name: 'Employees', exact: true }).click();
	await expect(
		page
			.getByRole('region', { name: 'Company payroll sheet' })
			.getByRole('link', { name: employeeName, exact: true })
	).toBeVisible();
}
