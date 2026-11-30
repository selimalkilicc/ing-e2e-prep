import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
  buildPayment, submit, getJson, sim, IBAN, AUTH,
  statusOf, ledgerOf, statementOf, notificationsOf, type Payment,
} from '../support/helpers';

/* ───────────── Katman 2: API Gateway ───────────── */
test.describe('Katman 2 - API Gateway (AuthN/AuthZ, idempotency anahtarı, rate limit)', () => {
  test('Token yok -> 401 @smoke @regression', async ({ request }) => {
    const res = await submit(request, buildPayment(), { headers: { Authorization: '' } });
    expect(res.status()).toBe(401);
  });

  test('Süresi dolmuş token -> 401 @regression', async ({ request }) => {
    const res = await submit(request, buildPayment(), { headers: { Authorization: 'Bearer expired' } });
    expect(res.status()).toBe(401);
  });

  test('Rıza yok -> 403 @regression', async ({ request }) => {
    const res = await submit(request, buildPayment(), { headers: { Authorization: 'Bearer no-consent' } });
    expect(res.status()).toBe(403);
  });

  test('Rate limit -> 429 + Retry-After @regression', async ({ request }) => {
    const res = await submit(request, buildPayment(), { headers: { Authorization: 'Bearer rate-limited' } });
    expect(res.status()).toBe(429);
    expect(res.headers()['retry-after']).toBeDefined();
  });

  test('Idempotency-Key yok -> 400 @regression', async ({ request }) => {
    const res = await request.post('/api/v1/payments/iso20022', { data: buildPayment(), headers: AUTH });
    expect(res.status()).toBe(400);
    expect((await res.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  test('Bozuk JSON -> 400 FF02 (sözdizimi hatası) @regression', async ({ request }) => {
    const res = await request.post('/api/v1/payments/iso20022', {
      data: Buffer.from('{"endToEndId": "E2E-1", invalid}'),
      headers: {
        ...AUTH,
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
    });
    expect(res.status()).toBe(400);
    expect((await res.json()).code).toBe('FF02');
  });

  test('correlation-id yanıtta aynen döner @regression', async ({ request }) => {
    const cid = randomUUID();
    const res = await submit(request, buildPayment(), { headers: { 'x-correlation-id': cid } });
    expect(res.headers()['x-correlation-id']).toBe(cid);
  });
});

/* ───────────── Katman 3: Payment Hub - happy path ───────────── */
const happy: Array<{ name: string; over: Partial<Payment>; http: number; status: string; settlement: string; fee: number; tags: string }> = [
  { name: 'INST (FAST)', over: { paymentType: 'INST', amount: 15000 }, http: 201, status: 'ACSC', settlement: 'IMMEDIATE', fee: 0, tags: '@smoke @regression' },
  { name: 'NORM (EFT/SEPA)', over: { paymentType: 'NORM', amount: 4200, currency: 'EUR', creditorIban: IBAN.creditorDe, creditorBic: 'DEUTDEFFXXX' }, http: 202, status: 'PDNG', settlement: 'BATCH_NEXT_CYCLE', fee: 2.5, tags: '@regression' },
  { name: 'HIGH (RTGS)', over: { paymentType: 'HIGH', amount: 850000, currency: 'GBP', creditorIban: IBAN.creditorGb, creditorBic: 'NWBKGB2LXXX', chargeBearer: 'DEBT' }, http: 201, status: 'ACSC', settlement: 'RTGS_SAME_DAY', fee: 35, tags: '@regression' },
  { name: 'INTL (SWIFT)', over: { paymentType: 'INTL', amount: 25000, currency: 'EUR', creditorIban: IBAN.creditorDe, creditorBic: 'DEUTDEFFXXX', chargeBearer: 'OUR' }, http: 202, status: 'ACSP', settlement: 'CORRESPONDENT_BANKING', fee: 25, tags: '@regression' },
];

test.describe('Katman 3 - Payment Hub: happy path', () => {
  for (const c of happy) {
    test(`${c.name}: ${c.http} + ${c.status}, tek borçlandırma ${c.tags}`, async ({ request }) => {
      const p = buildPayment(c.over);
      const res = await submit(request, p);
      expect(res.status()).toBe(c.http);
      const body = await res.json();
      expect(body).toMatchObject({ uetr: p.uetr, endToEndId: p.endToEndId, txStatus: c.status, settlement: c.settlement, fee: c.fee });

      expect((await statusOf(request, p.uetr)).txStatus).toBe(c.status);
      const debits = (await ledgerOf(request, p.uetr)).filter((e) => e.type === 'DEBIT');
      expect(debits).toEqual([{ type: 'DEBIT', amount: p.amount, uetr: p.uetr }]);
    });
  }

  test('INST sınır değeri: tam 100.000 kabul edilir @regression', async ({ request }) => {
    const res = await submit(request, buildPayment({ amount: 100000 }));
    expect(res.status()).toBe(201);
  });
});

/* ───────────── Katman 3: Validation - unhappy path ───────────── */
const rejects: Array<[string, Partial<Payment>, number, string]> = [
  ['AM01 sıfır tutar', { amount: 0 }, 422, 'AM01'],
  ['AM09 negatif tutar', { amount: -5 }, 422, 'AM09'],
  ['AM03 izin verilmeyen para birimi', { currency: 'JPY' }, 422, 'AM03'],
  ['AM02 INST limit aşımı (100.000,01)', { amount: 100000.01 }, 422, 'AM02'],
  ['AM04 yetersiz bakiye', { debtorIban: IBAN.debtorNoFunds }, 422, 'AM04'],
  ['AC01 geçersiz IBAN', { creditorIban: 'TR00' }, 422, 'AC01'],
  ['RC01 INTL için BIC yok', { paymentType: 'INTL', creditorBic: '' }, 400, 'RC01'],
  ['FF01 UETR yok', { uetr: '' }, 400, 'FF01'],
  ['FF08 EndToEndId yok', { endToEndId: '' }, 400, 'FF08'],
];

test.describe('Katman 3 - Payment Hub: unhappy path (ret sonrası bakiye bozulmamalı)', () => {
  for (const [name, over, http, code] of rejects) {
    test(`${name} -> ${http} ${code} @regression`, async ({ request }) => {
      const p = buildPayment(over);
      const res = await submit(request, p);
      expect(res.status()).toBe(http);
      expect((await res.json()).code).toBe(code);
      expect(await ledgerOf(request, p.uetr)).toHaveLength(0);
    });
  }
});

/* ───────────── Idempotency / mükerrer ───────────── */
test.describe('Idempotency ve mükerrer istek', () => {
  test('Aynı anahtar + aynı gövde: ilk sonuç döner, tek borçlandırma @smoke @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM', amount: 4200 });
    const key = randomUUID();
    const r1 = await submit(request, p, { key });
    const r2 = await submit(request, p, { key });
    expect(r1.status()).toBe(202);
    expect(r2.status()).toBe(202);
    expect(r2.headers()['idempotent-replayed']).toBe('true');
    expect(await r2.json()).toEqual(await r1.json());
    expect((await ledgerOf(request, p.uetr)).filter((e) => e.type === 'DEBIT')).toHaveLength(1);
  });

  test('Eşzamanlı iki aynı istek: tek ödeme oluşur @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM' });
    const key = randomUUID();
    const [a, b] = await Promise.all([submit(request, p, { key }), submit(request, p, { key })]);
    expect((await a.json()).uetr).toBe((await b.json()).uetr);
    expect((await ledgerOf(request, p.uetr)).filter((e) => e.type === 'DEBIT')).toHaveLength(1);
  });

  test('Aynı anahtar + farklı gövde -> 409 @regression', async ({ request }) => {
    const key = randomUUID();
    const p = buildPayment({ amount: 100 });
    await submit(request, p, { key });
    const res = await submit(request, { ...p, amount: 999 }, { key });
    expect(res.status()).toBe(409);
    expect((await res.json()).code).toBe('IDEMPOTENCY_CONFLICT');
  });

  test('Yeni anahtar + aynı EndToEndId -> 409 DUPL @regression', async ({ request }) => {
    const p = buildPayment();
    expect((await submit(request, p)).status()).toBe(201);
    const res = await submit(request, { ...p, uetr: randomUUID() });
    expect(res.status()).toBe(409);
    expect((await res.json()).code).toBe('DUPL');
  });
});

/* ───────────── Belirsiz sonuç (timeout) ───────────── */
test.describe('Belirsiz sonuç: istemci 504 alır, ödeme arka planda oluşmuştur', () => {
  test('Aynı anahtarla tekrar: çift borçlandırma yok @smoke @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM', creditorIban: IBAN.creditorTimeout });
    const key = randomUUID();

    const first = await submit(request, p, { key });
    expect(first.status()).toBe(504);

    const retry = await submit(request, p, { key });
    expect(retry.status()).toBe(202);
    expect((await retry.json()).uetr).toBe(p.uetr);

    expect((await statusOf(request, p.uetr)).txStatus).toBe('PDNG');
    expect((await ledgerOf(request, p.uetr)).filter((e) => e.type === 'DEBIT')).toHaveLength(1);
  });

  test('YENİ anahtarla tekrar tehlikelidir: DUPL ile durdurulur @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM', creditorIban: IBAN.creditorTimeout });
    expect((await submit(request, p)).status()).toBe(504);
    const res = await submit(request, p);
    expect(res.status()).toBe(409);
    expect((await res.json()).code).toBe('DUPL');
  });
});

/* ───────────── Durum makinesi (PDNG→ACSP→ACSC, RJCT, RTRN) ───────────── */
test.describe('Durum makinesi', () => {
  test('PDNG → ACSP → ACSC sırası ve geri dönüş yasağı @smoke @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM' });
    await submit(request, p);
    expect((await sim(request, 'advance', p.uetr)).ok()).toBeTruthy();
    expect((await sim(request, 'advance', p.uetr)).ok()).toBeTruthy();
    expect((await statusOf(request, p.uetr)).history).toEqual(['PDNG', 'ACSP', 'ACSC']);

    const illegal = await sim(request, 'advance', p.uetr);
    expect(illegal.status()).toBe(409);
    expect((await statusOf(request, p.uetr)).txStatus).toBe('ACSC');
  });

  test('ACSP → RJCT: bakiye serbest kalır, ekstre satırı oluşmaz @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM' });
    await submit(request, p);
    await sim(request, 'advance', p.uetr);
    expect((await sim(request, 'reject', p.uetr, { reason: 'AC04' })).ok()).toBeTruthy();

    const st = await statusOf(request, p.uetr);
    expect(st.txStatus).toBe('RJCT');
    expect(st.reason).toBe('AC04');
    expect((await ledgerOf(request, p.uetr)).map((e) => e.type)).toEqual(['DEBIT', 'RELEASE']);
    expect(await statementOf(request, p.uetr)).toHaveLength(0);
    expect((await sim(request, 'return', p.uetr)).status()).toBe(409);
  });

  test('ACSC → RTRN (pacs.004): ters kayıt, ekstre ve mutabakat güncellenir @smoke @regression', async ({ request }) => {
    const p = buildPayment({ amount: 2500 });
    await submit(request, p);
    expect((await sim(request, 'return', p.uetr, { reason: 'AC04' })).ok()).toBeTruthy();

    expect((await statusOf(request, p.uetr)).history).toEqual(['ACSC', 'RTRN']);
    expect((await ledgerOf(request, p.uetr)).map((e) => e.type)).toEqual(['DEBIT', 'RETURN_CREDIT']);
    expect((await statementOf(request, p.uetr)).map((e) => e.amount)).toEqual([2500, -2500]);
    const rec = await getJson(request, `/api/v1/reconciliation/${p.uetr}`);
    expect(rec).toMatchObject({ final: true, matched: true, ledgerNet: 0, statementNet: 0 });
  });

  test('ACSC sonrası RJCT olmaz @regression', async ({ request }) => {
    const p = buildPayment();
    await submit(request, p);
    expect((await sim(request, 'reject', p.uetr)).status()).toBe(409);
  });

  test('Bilinmeyen UETR -> 404 @regression', async ({ request }) => {
    const res = await request.get(`/api/v1/payments/${randomUUID()}`, { headers: AUTH });
    expect(res.status()).toBe(404);
  });
});

/* ───────────── Katman 4: Format & Ray ───────────── */
test.describe('Katman 4 - Format dönüşümü: alan kaybı olmamalı', () => {
  test('pacs.008 içinde UETR, EndToEndId, tutar, para birimi ve BIC korunur @smoke @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'INTL', amount: 25000.5, currency: 'EUR', creditorIban: IBAN.creditorDe, creditorBic: 'DEUTDEFFXXX' });
    await submit(request, p);
    const msg = await getJson(request, `/api/v1/payments/${p.uetr}/message`);
    expect(msg).toMatchObject({
      messageType: 'pacs.008',
      uetr: p.uetr,
      endToEndId: p.endToEndId,
      instructedAmount: { value: 25000.5, currency: 'EUR' },
      creditorAgentBic: 'DEUTDEFFXXX',
      creditorIban: IBAN.creditorDe,
    });
  });
});

/* ───────────── Katman 6: Downstream ───────────── */
test.describe('Katman 6 - Downstream: bildirim, ekstre, mutabakat tutarlılığı', () => {
  test('ACSC: tek bildirim, tek ekstre satırı, mutabakat eşleşir @smoke @regression', async ({ request }) => {
    const p = buildPayment({ amount: 15000 });
    await submit(request, p);
    expect((await notificationsOf(request, p.uetr)).map((n) => n.status)).toEqual(['ACSC']);
    expect(await statementOf(request, p.uetr)).toEqual([{ uetr: p.uetr, type: 'BOOKED', amount: 15000 }]);
    expect(await getJson(request, `/api/v1/reconciliation/${p.uetr}`)).toMatchObject({ final: true, matched: true });
  });

  test('Bekleyen işlem (PDNG): mutabakat henüz nihai değil @regression', async ({ request }) => {
    const p = buildPayment({ paymentType: 'NORM' });
    await submit(request, p);
    expect(await getJson(request, `/api/v1/reconciliation/${p.uetr}`)).toMatchObject({ final: false, matched: null });
    expect(await statementOf(request, p.uetr)).toHaveLength(0);
  });

  test('İade sonrası bildirimler sırayla ve mükerrersiz gelir @regression', async ({ request }) => {
    const p = buildPayment();
    await submit(request, p);
    await sim(request, 'return', p.uetr);
    expect((await notificationsOf(request, p.uetr)).map((n) => n.status)).toEqual(['ACSC', 'RTRN']);
  });
});