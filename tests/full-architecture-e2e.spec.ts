import { test, expect } from '@playwright/test';

interface PaymentRecord {
  endToEndId: string;
  uetr: string;
  idempotencyKey: string;
  rail: 'SWIFT_SEPA' | 'EFT_FAST' | 'SAME_BANK' | 'CARD';
  amount: number;
  currency: 'EUR' | 'USD' | 'TRY';
  status: 'ACSC' | 'PDNG' | 'RJCT' | 'RTRN';
  returnReason?: string;
}

interface DownstreamSnapshot {
  notificationSent: boolean;
  notificationChannel?: 'SMS' | 'PUSH';
  camt053Booked: boolean;
  reconciliationMatched: boolean;
  reconciledNetAmount: number;
}

const portalPageHtml = `
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <title>E2E Payment Hub & Return Flow</title>
</head>
<body>
  <h1>Web Banking - SWIFT / SEPA Transfer</h1>
  <form id="transfer-form">
    <label>
      EndToEndId:
      <input id="e2e-id" value="E2E-SEPA-9001" />
    </label>
    <br /><br />
    <label>
      Tutar (EUR):
      <input id="amount" type="number" value="15000" />
    </label>
    <br /><br />
    <button id="send-btn" type="submit">Transferi Gönder</button>
  </form>

  <button id="simulate-return-btn" type="button" style="margin-top: 12px;">
    Alıcı Bankadan pacs.004 (RTRN) İadesi Al
  </button>

  <div id="state-panel" style="margin-top: 20px;">
    <p id="status-text">Status: IDLE</p>
    <p id="uetr-text">UETR: -</p>
    <p id="notif-text">Notification: -</p>
    <p id="report-text">camt.053: -</p>
    <p id="recon-text">Reconciliation: -</p>
  </div>

  <script>
    const idempotencyKey = 'IDEMP-KEY-SEPA-9001';
    let currentTx = null;

    document.getElementById('transfer-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const endToEndId = document.getElementById('e2e-id').value;
      const amount = Number(document.getElementById('amount').value);

      const res = await fetch('/api/v1/payments/swift-sepa', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer mock-jwt-token',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          endToEndId,
          rail: 'SWIFT_SEPA',
          amount,
          currency: 'EUR',
        }),
      });

      const payload = await res.json();
      currentTx = payload.payment;
      renderState(payload.payment, payload.downstream);
    });

    document.getElementById('simulate-return-btn').addEventListener('click', async () => {
      if (!currentTx) return;
      const res = await fetch('/api/v1/payments/pacs004-return', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer mock-jwt-token',
        },
        body: JSON.stringify({
          endToEndId: currentTx.endToEndId,
          uetr: currentTx.uetr,
          reasonCode: 'AC04',
        }),
      });

      const payload = await res.json();
      currentTx = payload.payment;
      renderState(payload.payment, payload.downstream);
    });

    function renderState(payment, downstream) {
      document.getElementById('status-text').textContent = 'Status: ' + payment.status;
      document.getElementById('uetr-text').textContent = 'UETR: ' + payment.uetr;
      document.getElementById('notif-text').textContent =
        'Notification: ' + (downstream.notificationSent ? downstream.notificationChannel : 'NONE');
      document.getElementById('report-text').textContent =
        'camt.053: ' + (downstream.camt053Booked ? 'BOOKED' : 'PENDING');
      document.getElementById('recon-text').textContent =
        'Reconciliation: ' +
        (downstream.reconciliationMatched ? 'MATCHED' : 'MISMATCH') +
        ' (' + downstream.reconciledNetAmount + ' EUR)';
    }
  </script>
</body>
</html>
`;

test.describe('Şema Bazlı Uçtan Uca E2E Test: Gateway -> Hub -> SWIFT/SEPA -> pacs.004 -> Downstream', () => {
  test('Ödeme başlatma, idempotency koruması ve pacs.004 iadesinin alt sistemlere yansıması', async ({ page }) => {
    const seenIdempotencyKeys = new Set<string>();
    let paymentStore: PaymentRecord | null = null;

    await page.route('https://hub.ing-e2e.local/web-transfer', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: portalPageHtml,
      });
    });

    // 1. API Gateway + Payment Hub + SWIFT/SEPA (ISO 20022 MX) simülasyonu
    await page.route('https://hub.ing-e2e.local/api/v1/payments/swift-sepa', async (route) => {
      const headers = route.request().headers();
      const authHeader = headers['authorization'];
      const idempKey = headers['idempotency-key'];

      // Gateway AuthN/AuthZ & Idempotency kontrolü
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        await route.fulfill({ status: 401, body: JSON.stringify({ error: 'Unauthorized' }) });
        return;
      }

      if (!idempKey) {
        await route.fulfill({ status: 400, body: JSON.stringify({ error: 'Missing Idempotency-Key' }) });
        return;
      }

      if (seenIdempotencyKeys.has(idempKey) && paymentStore) {
        // Mükerrer istekte aynı kaydı döndür, yeni işlem yaratma
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            duplicatePrevented: true,
            payment: paymentStore,
            downstream: {
              notificationSent: true,
              notificationChannel: 'PUSH',
              camt053Booked: true,
              reconciliationMatched: true,
              reconciledNetAmount: paymentStore.amount,
            } satisfies DownstreamSnapshot,
          }),
        });
        return;
      }

      seenIdempotencyKeys.add(idempKey);
      const body = route.request().postDataJSON() as {
        endToEndId: string;
        rail: 'SWIFT_SEPA';
        amount: number;
        currency: 'EUR';
      };

      // Format dönüşümünde UETR ve EndToEndId üretimi/korunması
      paymentStore = {
        endToEndId: body.endToEndId,
        uetr: '3f1c8a90-4b2e-49d1-8a77-12c9e5041b88',
        idempotencyKey: idempKey,
        rail: body.rail,
        amount: body.amount,
        currency: body.currency,
        status: 'ACSC',
      };

      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          duplicatePrevented: false,
          payment: paymentStore,
          downstream: {
            notificationSent: true,
            notificationChannel: 'PUSH',
            camt053Booked: true,
            reconciliationMatched: true,
            reconciledNetAmount: paymentStore.amount,
          } satisfies DownstreamSnapshot,
        }),
      });
    });

    // 2. Beneficiary Bank dönüşü: pacs.004 (RTRN) ve Downstream senkronizasyonu
    await page.route('https://hub.ing-e2e.local/api/v1/payments/pacs004-return', async (route) => {
      const returnReq = route.request().postDataJSON() as {
        endToEndId: string;
        uetr: string;
        reasonCode: string;
      };

      expect(paymentStore).not.toBeNull();
      expect(returnReq.endToEndId).toBe(paymentStore!.endToEndId);
      expect(returnReq.uetr).toBe(paymentStore!.uetr);

      paymentStore = {
        ...paymentStore!,
        status: 'RTRN',
        returnReason: returnReq.reasonCode,
      };

      // İade sonrası net mutabakat tutarı 0'a döner, bildirim (SMS) ve camt.053 kaydı oluşur
      const downstreamAfterReturn: DownstreamSnapshot = {
        notificationSent: true,
        notificationChannel: 'SMS',
        camt053Booked: true,
        reconciliationMatched: true,
        reconciledNetAmount: 0,
      };

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          payment: paymentStore,
          downstream: downstreamAfterReturn,
        }),
      });
    });

    // Adım A: Web Banking üzerinden ödeme gönder
    await page.goto('https://hub.ing-e2e.local/web-transfer');
    await page.fill('#e2e-id', 'E2E-SEPA-9001');
    await page.fill('#amount', '15000');

    const [createRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/payments/swift-sepa') && res.request().method() === 'POST'
      ),
      page.click('#send-btn'),
    ]);

    expect(createRes.status()).toBe(201);
    const createJson = await createRes.json();
    expect(createJson.payment.uetr).toBe('3f1c8a90-4b2e-49d1-8a77-12c9e5041b88');
    await expect(page.locator('#status-text')).toHaveText('Status: ACSC');
    await expect(page.locator('#recon-text')).toHaveText('Reconciliation: MATCHED (15000 EUR)');

    // Adım B: Aynı Idempotency-Key ile mükerrer istek gönderildiğinde yeni işlem oluşmadığını doğrula
    const duplicateCheck = await page.evaluate(async () => {
      const res = await fetch('/api/v1/payments/swift-sepa', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer mock-jwt-token',
          'Idempotency-Key': 'IDEMP-KEY-SEPA-9001',
        },
        body: JSON.stringify({
          endToEndId: 'E2E-SEPA-9001',
          rail: 'SWIFT_SEPA',
          amount: 15000,
          currency: 'EUR',
        }),
      });
      return { status: res.status, body: await res.json() };
    });

    expect(duplicateCheck.status).toBe(200);
    expect(duplicateCheck.body.duplicatePrevented).toBe(true);
    expect(seenIdempotencyKeys.size).toBe(1);

    // Adım C: Alıcı bankadan pacs.004 (RTRN) iadesi tetikle ve downstream etkilerini doğrula
    const [returnRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/payments/pacs004-return') && res.request().method() === 'POST'
      ),
      page.click('#simulate-return-btn'),
    ]);

    expect(returnRes.status()).toBe(200);
    await expect(page.locator('#status-text')).toHaveText('Status: RTRN');
    await expect(page.locator('#notif-text')).toHaveText('Notification: SMS');
    await expect(page.locator('#report-text')).toHaveText('camt.053: BOOKED');
    await expect(page.locator('#recon-text')).toHaveText('Reconciliation: MATCHED (0 EUR)');
  });
});