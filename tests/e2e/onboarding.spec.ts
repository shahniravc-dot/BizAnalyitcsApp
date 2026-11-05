import { test, expect } from '@playwright/test';
test('real OIDC sign-in, store onboarding, tenant isolation, and logout', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Sign in or create an account' }).click();
  await page.getByLabel(/Username or email/).fill('pilot@example.test');
  await page.getByLabel('Password', { exact: true }).fill(process.env.SEED_USER_PASSWORD!);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Atelier Studio · sample' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Private Gallery · sample' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible();
  const integrations = await page.request.get(
    '/api/tenants/10000000-0000-4000-8000-000000000001/integrations',
  );
  expect(integrations.status()).toBe(200);
  expect((await integrations.json()).connections).toEqual([]);
  expect(
    (await page.request.get('/api/tenants/10000000-0000-4000-8000-000000000002/stores')).status(),
  ).toBe(404);
  await page.getByRole('button', { name: 'Add a store', exact: true }).click();
  const storeName = `E2E Studio ${Date.now()}`;
  await page.getByLabel('Store name', { exact: true }).fill(storeName);
  await page.getByRole('button', { name: 'Add store', exact: true }).click();
  await expect(page.getByRole('heading', { name: storeName, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Sign in or create an account' })).toBeVisible();
  expect((await page.request.get('/api/me')).status()).toBe(401);
});
