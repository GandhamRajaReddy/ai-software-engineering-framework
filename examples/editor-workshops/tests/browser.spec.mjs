import { test, expect } from '@playwright/test';
import fs from 'node:fs';

test.beforeEach(async ({ page }) => { await page.goto('/'); await expect(page.locator('article')).toHaveCount(6); });
test('BROWSER-001 / REQ-001: six complete sample events render without runtime errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Make something. Meet someone.' })).toBeVisible();
  for (const title of ['Print a postcard', 'Bread, from the beginning', 'Mend your favourite knit', 'An afternoon of collage', 'A very good pot of soup', 'Get to know your bicycle']) await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(page.locator('article time')).toHaveCount(6);
  await expect(page.getByText('Six fictional sample events.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: /book|register|pay/i })).toHaveCount(0);
  expect(errors).toEqual([]);
});
test('BROWSER-002 / REQ-002: category buttons filter and expose their selected state', async ({ page }) => {
  for (const category of ['Art', 'Food', 'Repair']) {
    const button = page.getByRole('button', { name: category, exact: true });
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('article')).toHaveCount(2);
    await expect(page.locator('article .category-label')).toHaveText([category, category]);
  }
  await page.getByRole('button', { name: 'All workshops', exact: true }).click();
  await expect(page.locator('article')).toHaveCount(6);
});
test('BROWSER-003 / REQ-003: search combines with the selected category', async ({ page }) => {
  await page.getByRole('button', { name: 'Food', exact: true }).click();
  await page.getByLabel('Search workshops', { exact: true }).fill('  BREAD  ');
  await expect(page.locator('article')).toHaveCount(1);
  await expect(page.locator('article h3')).toHaveText('Bread, from the beginning');
  await page.getByRole('button', { name: 'Art', exact: true }).click();
  await expect(page.locator('article')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No workshops match your search' })).toBeVisible();
});
test('BROWSER-004 / REQ-004: informative empty state and reset restore the whole directory', async ({ page }) => {
  await page.getByRole('button', { name: 'Repair', exact: true }).click();
  await page.getByLabel('Search workshops', { exact: true }).fill('astronaut jellyfish');
  await expect(page.getByRole('heading', { name: 'No workshops match your search' })).toBeVisible();
  await expect(page.getByText('Try a different word or reset the filters to see all six workshops.')).toBeVisible();
  await page.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await expect(page.getByLabel('Search workshops', { exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: 'All workshops', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('article')).toHaveCount(6);
  await expect(page.locator('#empty-state')).toBeHidden();
});
test('BROWSER-005 / REQ-005: keyboard details, Escape, and return focus work', async ({ page }) => {
  const opener = page.getByRole('button', { name: 'See workshop: Print a postcard', exact: true });
  await opener.focus(); await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Print a postcard', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Step-free studio, seated worktables, and large-grip tools available.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close details', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden(); await expect(opener).toBeFocused();
  expect(new URL(page.url()).hash).toBe('');
});
test('BROWSER-006 / REQ-006: valid and unknown detail links have explicit outcomes', async ({ page }) => {
  await page.goto('/#event=bread-basics');
  await expect(page.getByRole('dialog', { name: 'Bread, from the beginning', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close details', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.goto('/#event=missing-workshop');
  await expect(page.getByText('That workshop is not available. Explore the six sample workshops below.')).toBeVisible();
  await expect(page.locator('article')).toHaveCount(6);
  await expect(page.getByRole('dialog')).toBeHidden();
});
test('BROWSER-007 / REQ-007: responsive content fits the viewport and retains semantic navigation', async ({ page }, testInfo) => {
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  const cards = page.locator('article');
  const first = await cards.nth(0).boundingBox(), second = await cards.nth(1).boundingBox();
  if (testInfo.project.name === 'mobile') expect(second.y).toBeGreaterThan(first.y + first.height - 1);
  else expect(Math.abs(second.y - first.y)).toBeLessThan(2);
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: `test-results/workshops-${testInfo.project.name}.png`, fullPage: true });
});
test('BROWSER-008 / REQ-007: keyboard skip link and focus indicators remain visible', async ({ page }) => {
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to workshops' });
  await expect(skip).toBeFocused(); await expect(skip).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('#workshops')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'All workshops', exact: true })).toBeFocused();
  const style = await page.getByRole('button', { name: 'All workshops', exact: true }).evaluate(node => ({ outline: getComputedStyle(node).outlineStyle, width: getComputedStyle(node).outlineWidth }));
  expect(style.outline).not.toBe('none'); expect(parseFloat(style.width)).toBeGreaterThanOrEqual(2);
});
