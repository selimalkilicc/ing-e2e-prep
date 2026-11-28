import { test, expect } from '@playwright/test';

// Ödeme ekranı için basit bir HTML sayfa şablonu (lokalde/tarayıcıda anında ayağa kalkar)
const paymentPortalHtml = `
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <title>Payments & Channels - Transfer Portal</title>
</head>
<body>
  <h1>Yeni Ödeme Emri (ISO 20022 pacs.008)</h1>
  <form id="payment-form">
    <label>
      Transfer Tipi:
      <select id="payment-type" name="paymentType">
        <option value="INST">INST - Anlık (FAST / FPS / SEPA Instant)</option>
        <option value="NORM">NORM - Standart (EFT / BACS / ACH / SEPA)</option>
        <option value="HIGH">HIGH - Yüksek Tutar (CHAPS / Fedwire / TARGET2)</option>
        <option value="INTL">INTL - Uluslararası (SWIFT)</option>
      </select>
    </label>
    <br /><br />
    <label>
      Tutar:
      <input id="amount" type="number" step="0.01" value="1000" />
    </label>
    <br /><br />
    <label>
      EndToEndId:
      <input id="e2e-id" type="text" value="E2E-2026-0001" />
    </label>
    <br /><br />
    <button id="submit-btn" type="submit">Ödemeyi Gönder</button>
  </form>

  <div id="result" style="margin-top: 20px;"></div>

  <script>
    document.getElementById('payment-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const paymentType = document.getElementById('payment-type').value;
      const amount = Number(document.getElementById('amount').value);
      const endToEndId = document.getElementById('e2e-id').value;

      const res = await fetch('/api/v1/payments/iso20022', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgId: 'MSG-' + Date.now(),
          endToEndId,
          uetr: '8a93f5c2-1b4e-4d9a-9c21-77e4b1029a11',
          paymentType,
          amount,
          currency: paymentType === 'INTL' ? 'USD' : 'TRY',
        }),
      });

      const data = await res.json();
      const resultDiv = document.getElementById('result');
      resultDiv.dataset.statusCode = String(res.status);
      resultDiv.innerHTML = \`
        <p id="tx-status">Status: \${data.txStatus || data.code}</p>
        <p id="tx-ref">EndToEndId: \${data.endToEndId || '-'}</p>
        <p id="tx-msg">\${data.message}</p>
      \`;
    });
  </script>
</body>
</html>
`;

test.describe('Payments & Channels - API ve UI E2E Senaryoları', () => {
  test.beforeEach(async ({ page }) => {
    // Sayfa isteğini yakalayıp ödeme portalını sunuyoruz
    await page.route('https://payments.local/transfer', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: paymentPortalHtml,
      });
    });

    // Backend ISO 20022 Payment Hub endpoint'ini simüle ediyoruz
    await page.route('https://payments.local/api/v1/payments/iso20022', async (route) => {
      const body = route.request().postDataJSON() as {
        endToEndId: string;
        paymentType: 'INST' | 'NORM' | 'HIGH' | 'INTL';
        amount: number;
      };

      if (body.paymentType === 'INST' && body.amount > 100000) {
        await route.fulfill({
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'AM02',
            endToEndId: body.endToEndId,
            message: 'Instant limit exceeded',
          }),
        });
        return;
      }

      const statusMap = {
        INST: { http: 201, txStatus: 'ACSC', message: 'Settled immediately via Instant Rail' },
        NORM: { http: 202, txStatus: 'PDNG', message: 'Queued for batch clearing' },
        HIGH: { http: 201, txStatus: 'ACSC', message: 'Settled via RTGS high-value rail' },
        INTL: { http: 202, txStatus: 'ACSP', message: 'Forwarded to SWIFT correspondent network' },
      } as const;

      const chosen = statusMap[body.paymentType];
      await route.fulfill({
        status: chosen.http,
        contentType: 'application/json',
        body: JSON.stringify({
          txStatus: chosen.txStatus,
          endToEndId: body.endToEndId,
          message: chosen.message,
        }),
      });
    });
  });

  test('UI üzerinden INST (FAST) ödeme gönderme ve API yanıtını doğrulama', async ({ page }) => {
    await page.goto('https://payments.local/transfer');
    await page.selectOption('#payment-type', 'INST');
    await page.fill('#amount', '25000');
    await page.fill('#e2e-id', 'E2E-INST-777');

    // İsteğin gerçekten atıldığını ve doğru payload taşıdığını doğrula
    const [apiResponse] = await Promise.all([
      page.waitForResponse((res) => res.url().includes('/api/v1/payments/iso20022') && res.request().method() === 'POST'),
      page.click('#submit-btn'),
    ]);

    expect(apiResponse.status()).toBe(201);
    const json = await apiResponse.json();
    expect(json.txStatus).toBe('ACSC');

    // Ekrandaki statü ve referans bilgisini kontrol et
    await expect(page.locator('#tx-status')).toHaveText('Status: ACSC');
    await expect(page.locator('#tx-ref')).toHaveText('EndToEndId: E2E-INST-777');
  });

  test('UI üzerinden limit aşımı (AM02) hata senaryosunu doğrulama', async ({ page }) => {
    await page.goto('https://payments.local/transfer');
    await page.selectOption('#payment-type', 'INST');
    await page.fill('#amount', '250000');
    await page.fill('#e2e-id', 'E2E-INST-OVERLIMIT');

    await page.click('#submit-btn');

    await expect(page.locator('#tx-status')).toHaveText('Status: AM02');
    await expect(page.locator('#tx-msg')).toHaveText('Instant limit exceeded');
  });
});