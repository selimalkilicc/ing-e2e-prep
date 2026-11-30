import { test, expect, type Page } from '@playwright/test';
import { statusOf, ledgerOf, statementOf, getJson } from '../support/helpers';

async function submitViaUi(page: Page, type: string, amount: number, e2eId: string) {
  await page.goto('/transfer');
  await page.selectOption('#payment-type', type);
  await page.fill('#amount', String(amount));
  await page.fill('#e2e-id', e2eId);
  const [apiResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/v1/payments/iso20022') && r.request().method() === 'POST'),
    page.click('#submit-btn'),
  ]);
  return apiResponse;
}

const uniqueId = (prefix: string) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

test.describe('Katman 1 - Kanal (UI) → gerçek API', () => {
  test('INST (FAST): UI statüsü, API yanıtı ve EndToEndId tutarlı @smoke @regression', async ({ page }) => {
    const e2e = uniqueId('E2E-INST');
    const res = await submitViaUi(page, 'INST', 25000, e2e);
    expect(res.status()).toBe(201);
    expect((await res.json()).txStatus).toBe('ACSC');

    await expect(page.locator('#tx-status')).toHaveText('Status: ACSC');
    await expect(page.locator('#tx-ref')).toHaveText(`EndToEndId: ${e2e}`);
  });

  test('INST limit aşımı (AM02): kullanıcı hata kodunu ve mesajı görür @regression', async ({ page }) => {
    const res = await submitViaUi(page, 'INST', 250000, uniqueId('E2E-OVER'));
    expect(res.status()).toBe(422);
    await expect(page.locator('#tx-status')).toHaveText('Status: AM02');
    await expect(page.locator('#tx-msg')).toHaveText('Instant limit exceeded');
  });

  test('NORM (standart): PDNG gösterilir @regression', async ({ page }) => {
    const e2e = uniqueId('E2E-NORM');
    const res = await submitViaUi(page, 'NORM', 4200, e2e);
    expect(res.status()).toBe(202);
    await expect(page.locator('#tx-status')).toHaveText('Status: PDNG');
    await expect(page.locator('#tx-ref')).toHaveText(`EndToEndId: ${e2e}`);
  });

  test('Uçtan uca tutarlılık: UI → API → ledger → ekstre aynı tutar ve UETR @smoke @regression', async ({ page, request }) => {
    const e2e = uniqueId('E2E-CHAIN');
    const res = await submitViaUi(page, 'INST', 7777.5, e2e);
    const sent = res.request().postDataJSON() as { uetr: string; endToEndId: string };

    await expect(page.locator('#tx-status')).toHaveText('Status: ACSC');

    const st = await statusOf(request, sent.uetr);
    expect(st.txStatus).toBe('ACSC');
    expect((await ledgerOf(request, sent.uetr)).filter((e) => e.type === 'DEBIT').map((e) => e.amount)).toEqual([7777.5]);
    expect((await statementOf(request, sent.uetr)).map((e) => e.amount)).toEqual([7777.5]);
    expect(await getJson(request, `/api/v1/payments/${sent.uetr}/message`)).toMatchObject({
      uetr: sent.uetr,
      endToEndId: e2e,
    });
  });
});
