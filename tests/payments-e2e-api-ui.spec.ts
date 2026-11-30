import { test, expect, Page } from '@playwright/test';

// ISO 20022 pacs.008 (Customer Credit Transfer) Basitleştirilmiş Veri Modeli
interface Iso20022PaymentRequest {
  msgId: string;
  endToEndId: string;
  uetr: string;
  paymentType: 'INST' | 'NORM' | 'HIGH' | 'INTL';
  amount: number;
  currency: 'TRY' | 'EUR' | 'GBP' | 'USD';
  debtorIban: string;
  creditorIban: string;
  creditorBic: string;
  chargeBearer: 'SHAR' | 'DEBT' | 'CRED' | 'OUR';
}

// Gerçek bir banka ödeme motorunun (Payment Hub) davranışını simüle eden fonksiyon
function processIso20022Payment(payload: Iso20022PaymentRequest) {
  if (!payload.uetr || payload.uetr.length < 10) {
    return { status: 400, code: 'FF01', message: 'Invalid or missing UETR' };
  }
  if (payload.amount <= 0) {
    return { status: 422, code: 'AM09', message: 'Amount must be greater than zero' };
  }

  switch (payload.paymentType) {
    case 'INST':
      if (payload.amount > 100000) {
        return { status: 422, code: 'AM02', message: 'Instant payment exceeds single transaction limit (100,000)' };
      }
      return { status: 201, txStatus: 'ACSC', settlement: 'IMMEDIATE', fee: 0 };

    case 'NORM':
      return { status: 202, txStatus: 'PDNG', settlement: 'BATCH_NEXT_CYCLE', fee: 2.5 };

    case 'HIGH':
      return { status: 201, txStatus: 'ACSC', settlement: 'RTGS_SAME_DAY', fee: 35.0 };

    case 'INTL':
      if (!payload.creditorBic) {
        return { status: 400, code: 'RC01', message: 'Bank Identifier Code (BIC) is required for SWIFT' };
      }
      return { status: 202, txStatus: 'ACSP', settlement: 'CORRESPONDENT_BANKING', fee: 25.0 };
  }
}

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

async function setupPaymentPortalRoutes(page: Page) {
  await page.route('https://payments.local/transfer', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: paymentPortalHtml,
    });
  });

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
}

test.describe('ISO 20022 (pacs.008) End-to-End Ödeme Akışları', () => {
  test('1. Anlık Yerel Ödeme (INST - FAST / Faster Payments) - Happy Path @smoke @regression', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-001',
      endToEndId: 'E2E-FAST-9001',
      uetr: '8a93f5c2-1b4e-4d9a-9c21-77e4b1029a11',
      paymentType: 'INST',
      amount: 15000,
      currency: 'TRY',
      debtorIban: 'TR320006200119000006672315',
      creditorIban: 'TR120006200119000009998877',
      creditorBic: 'INGBTRISXXX',
      chargeBearer: 'SHAR',
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(201);
    expect(response.txStatus).toBe('ACSC');
    expect(response.settlement).toBe('IMMEDIATE');
  });

  test('2. Anlık Yerel Ödeme Limit Aşımı (Boundary / Unhappy Path - ISO Code AM02) @regression', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-002',
      endToEndId: 'E2E-FAST-9002',
      uetr: '9b11f5c2-1b4e-4d9a-9c21-77e4b1029a22',
      paymentType: 'INST',
      amount: 150000,
      currency: 'TRY',
      debtorIban: 'TR320006200119000006672315',
      creditorIban: 'TR120006200119000009998877',
      creditorBic: 'INGBTRISXXX',
      chargeBearer: 'SHAR',
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(422);
    expect(response.code).toBe('AM02');
  });

  test('3. Standart Toplu Ödeme (NORM - EFT / BACS / ACH / SEPA) @regression', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-003',
      endToEndId: 'E2E-SEPA-9003',
      uetr: '7c22f5c2-1b4e-4d9a-9c21-77e4b1029a33',
      paymentType: 'NORM',
      amount: 4200,
      currency: 'EUR',
      debtorIban: 'NL91ABNA0417164300',
      creditorIban: 'DE89370400440532013000',
      creditorBic: 'DEUTDEFFXXX',
      chargeBearer: 'SHAR',
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(202);
    expect(response.txStatus).toBe('PDNG');
    expect(response.settlement).toBe('BATCH_NEXT_CYCLE');
  });

  test('4. Yüksek Tutarlı Kesin Transfer (HIGH - CHAPS / Fedwire / TARGET2) @regression', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-004',
      endToEndId: 'E2E-CHAPS-9004',
      uetr: '6d33f5c2-1b4e-4d9a-9c21-77e4b1029a44',
      paymentType: 'HIGH',
      amount: 850000,
      currency: 'GBP',
      debtorIban: 'GB29NWBK60161331926819',
      creditorIban: 'GB82WEST12345698765432',
      creditorBic: 'NWBKGB2LXXX',
      chargeBearer: 'DEBT',
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(201);
    expect(response.txStatus).toBe('ACSC');
    expect(response.settlement).toBe('RTGS_SAME_DAY');
    expect(response.fee).toBe(35.0);
  });

  test('5. Uluslararası Döviz Transferi (INTL - SWIFT pacs.008) @regression', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-005',
      endToEndId: 'E2E-SWIFT-9005',
      uetr: '5e44f5c2-1b4e-4d9a-9c21-77e4b1029a55',
      paymentType: 'INTL',
      amount: 25000,
      currency: 'USD',
      debtorIban: 'TR320006200119000006672315',
      creditorIban: 'US64SVBKUS6S3300958879',
      creditorBic: 'CHASUS33XXX',
      chargeBearer: 'OUR',
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(202);
    expect(response.txStatus).toBe('ACSP');
  });
});

test.describe('Payments & Channels - API ve UI E2E Senaryoları', () => {
  test.beforeEach(async ({ page }) => {
    await setupPaymentPortalRoutes(page);
  });

  test('UI üzerinden INST (FAST) ödeme gönderme ve API yanıtını doğrulama @smoke @regression', async ({ page }) => {
    await page.goto('https://payments.local/transfer');
    await page.selectOption('#payment-type', 'INST');
    await page.fill('#amount', '25000');
    await page.fill('#e2e-id', 'E2E-INST-777');

    const [apiResponse] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/payments/iso20022') && res.request().method() === 'POST'
      ),
      page.click('#submit-btn'),
    ]);

    expect(apiResponse.status()).toBe(201);
    const json = await apiResponse.json();
    expect(json.txStatus).toBe('ACSC');

    await expect(page.locator('#tx-status')).toHaveText('Status: ACSC');
    await expect(page.locator('#tx-ref')).toHaveText('EndToEndId: E2E-INST-777');
  });

  test('UI üzerinden limit aşımı (AM02) hata senaryosunu doğrulama @regression', async ({ page }) => {
    await page.goto('https://payments.local/transfer');
    await page.selectOption('#payment-type', 'INST');
    await page.fill('#amount', '250000');
    await page.fill('#e2e-id', 'E2E-INST-OVERLIMIT');

    await page.click('#submit-btn');

    await expect(page.locator('#tx-status')).toHaveText('Status: AM02');
    await expect(page.locator('#tx-msg')).toHaveText('Instant limit exceeded');
  });
  test('UI üzerinden NORM (Standart) ödeme gönderme ve PDNG statüsünü doğrulama @regression', async ({ page }) => {
    await page.goto('https://payments.local/transfer');
    await page.selectOption('#payment-type', 'NORM');
    await page.fill('#amount', '4200');
    await page.fill('#e2e-id', 'E2E-NORM-888');

    const [apiResponse] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/payments/iso20022') && res.request().method() === 'POST'
      ),
      page.click('#submit-btn'),
    ]);

    expect(apiResponse.status()).toBe(202);
    const json = await apiResponse.json();
    expect(json.txStatus).toBe('PDNG');

    await expect(page.locator('#tx-status')).toHaveText('Status: PDNG');
    await expect(page.locator('#tx-ref')).toHaveText('EndToEndId: E2E-NORM-888');
  });
});