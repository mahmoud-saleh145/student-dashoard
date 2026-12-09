import type { Page } from '@playwright/test';

import { expect, resetStub, test } from './fixtures';

/**
 * "Clear device binding" in the student drawer.
 *
 * The backend records the action as DEVICE_REVOKE and writes the reason the
 * dashboard sends into the audit note, and into the review note of any pending
 * change request it cancels. The dashboard used to send "Device change
 * approved from the dashboard", so a revocation read like an approval in the
 * audit log. On 2026-12-08 that sent a production investigation after a
 * phantom device approval. The reason must say what happened.
 */

const STUB_API = `http://127.0.0.1:${process.env.STUB_API_PORT ?? 4599}`;

async function lastResetBinding(page: Page) {
  const response = await page.request.get(`${STUB_API}/__test__/last-reset-binding`);
  const body = (await response.json()) as {
    data: { userId?: string; body?: { reason?: string } };
  };
  return body.data;
}

test.beforeEach(async ({ page }) => {
  await resetStub(page);
});

test('clearing a device binding sends a reason that names a reset, not an approval', async ({
  page,
  signIn,
}) => {
  await signIn('admin');
  await page.goto('/students');
  await page.getByRole('button', { name: 'Sara Student' }).first().click();

  const drawer = page.getByRole('dialog', { name: 'Sara Student' });
  await expect(drawer).toBeVisible();
  await drawer.getByRole('tab', { name: 'Device' }).click();
  await drawer.getByRole('button', { name: 'Clear device binding' }).click();
  await page.getByRole('button', { name: 'Clear binding' }).click();

  await expect(page.getByText('Device binding cleared')).toBeVisible();

  const sent = await lastResetBinding(page);
  expect(sent.userId).toBe('stu-1');
  expect(sent.body?.reason).toBe('Device binding cleared from the dashboard');
  expect(sent.body?.reason).not.toMatch(/approv/i);
});
