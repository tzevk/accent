/**
 * The real HR navigation surfaces, shared by the #486 payroll journey and the
 * Employee self-service perimeter.
 *
 * The desktop trigger and the mobile accordion render the same permission
 * scoped group. These helpers only drive the affordances a person uses; they
 * never read the navigation config or synthesize a destination.
 */
import { expect, type Locator, type Page } from '@playwright/test';

export function primaryNavigation(page: Page): Locator {
	return page.getByRole('navigation', { name: 'Primary', exact: true }).first();
}

/**
 * Open the desktop HR menu through its trigger and return the popup it owns.
 * The popup renders outside the navigation landmark, so follow the trigger's
 * accessibility relationship instead of locating a second nav.
 */
export async function openDesktopHrMenu(page: Page): Promise<Locator> {
	const trigger = primaryNavigation(page).getByRole('button', {
		name: 'HR',
		exact: true,
	});
	await trigger.hover();
	await expect(trigger).toHaveAttribute('aria-expanded', 'true');
	const controls = await trigger.getAttribute('aria-controls');
	if (!controls) {
		throw new Error('[hr-navigation] the HR trigger has no popup id.');
	}
	const popup = page.locator(`id=${controls}`);
	await expect(popup.getByText('HR', { exact: true }).first()).toBeVisible();
	return popup;
}

/** Choose one HR link by its visible destination name. */
export async function openHrDestination(
	page: Page,
	name: string
): Promise<void> {
	const popup = await openDesktopHrMenu(page);
	await popup.getByRole('link', { name, exact: true }).click();
}

/**
 * Open the mobile navigation sheet and expand its HR accordion. Returns the
 * sheet so the caller can assert the same destinations on the small surface.
 */
export async function openMobileHrMenu(page: Page): Promise<Locator> {
	await page.getByRole('button', { name: 'Open navigation menu' }).click();
	const sheet = page.getByRole('dialog');
	await expect(sheet).toBeVisible();
	const trigger = sheet.getByRole('button', { name: 'HR', exact: true });
	if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
		await trigger.click();
	}
	await expect(trigger).toHaveAttribute('aria-expanded', 'true');
	return sheet;
}
