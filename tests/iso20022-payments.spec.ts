import { test, expect } from '@playwright/test';

// ISO 20022 pacs.008 (Customer Credit Transfer) Basitleştirilmiş Veri Modeli
interface Iso20022PaymentRequest {
  msgId: string;
  endToEndId: string;
  uetr: string;
  paymentType: 'INST' | 'NORM' | 'HIGH' | 'INTL'; // Anlık (FAST/FPS), Standart (EFT/ACH/BACS), Yüksek Tutar (CHAPS/Fedwire), Uluslararası (SWIFT)
  amount: number;
  currency: 'TRY' | 'EUR' | 'GBP' | 'USD';
  debtorIban: string;
  creditorIban: string;
  creditorBic: string;
  chargeBearer: 'SHAR' | 'DEBT' | 'CRED';
}

// Gerçek bir banka ödeme motorunun (Payment Hub) davranışını simüle eden fonksiyon
function processIso20022Payment(payload: Iso20022PaymentRequest) {
  // 1. Zorunlu ISO 20022 alan kontrolleri (Schema / Business Validation)
  if (!payload.uetr || payload.uetr.length < 10) {
    return { status: 400, code: 'FF01', message: 'Invalid or missing UETR' };
  }
  if (payload.amount <= 0) {
    return { status: 422, code: 'AM09', message: 'Amount must be greater than zero' };
  }

  // 2. Ödeme türüne göre iş kuralları (Business Rules)
  switch (payload.paymentType) {
    case 'INST': // FAST / Faster Payments / SEPA Instant
      if (payload.amount > 100000) {
        return { status: 422, code: 'AM02', message: 'Instant payment exceeds single transaction limit (100,000)' };
      }
      return { status: 201, txStatus: 'ACSC', settlement: 'IMMEDIATE', fee: 0 }; // ACSC: Accepted Settlement Completed

    case 'NORM': // EFT / BACS / SEPA Credit / ACH
      return { status: 202, txStatus: 'PDNG', settlement: 'BATCH_NEXT_CYCLE', fee: 2.5 }; // PDNG: Pending

    case 'HIGH': // CHAPS / Fedwire / TARGET2 / PÖS
      return { status: 201, txStatus: 'ACSC', settlement: 'RTGS_SAME_DAY', fee: 35.0 };

    case 'INTL': // SWIFT Cross-Border
      if (!payload.creditorBic) {
        return { status: 400, code: 'RC01', message: 'Bank Identifier Code (BIC) is required for SWIFT' };
      }
      return { status: 202, txStatus: 'ACSP', settlement: 'CORRESPONDENT_BANKING', fee: 25.0 }; // ACSP: In Process
  }
}

test.describe('ISO 20022 (pacs.008) End-to-End Ödeme Akışları', () => {

  test('1. Anlık Yerel Ödeme (INST - FAST / Faster Payments) - Happy Path', async () => {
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
    expect(response.txStatus).toBe('ACSC'); // ISO 20022: Mutabakat Tamamlandı
    expect(response.settlement).toBe('IMMEDIATE');
  });

  test('2. Anlık Yerel Ödeme Limit Aşımı (Boundary / Unhappy Path - ISO Code AM02)', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-002',
      endToEndId: 'E2E-FAST-9002',
      uetr: '9b11f5c2-1b4e-4d9a-9c21-77e4b1029a22',
      paymentType: 'INST',
      amount: 150000, // 100.000 limitinin üzerinde
      currency: 'TRY',
      debtorIban: 'TR320006200119000006672315',
      creditorIban: 'TR120006200119000009998877',
      creditorBic: 'INGBTRISXXX',
      chargeBearer: 'SHAR',
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(422);
    expect(response.code).toBe('AM02'); // ISO 20022: Tutar limiti aşıldı hata kodu
  });

  test('3. Standart Toplu Ödeme (NORM - EFT / BACS / ACH / SEPA)', async () => {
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
    expect(response.txStatus).toBe('PDNG'); // ISO 20022: Takas bekliyor
    expect(response.settlement).toBe('BATCH_NEXT_CYCLE');
  });

  test('4. Yüksek Tutarlı Kesin Transfer (HIGH - CHAPS / Fedwire / TARGET2)', async () => {
    const request: Iso20022PaymentRequest = {
      msgId: 'MSG-2026-004',
      endToEndId: 'E2E-CHAPS-9004',
      uetr: '6d33f5c2-1b4e-4d9a-9c21-77e4b1029a44',
      paymentType: 'HIGH',
      amount: 850000, // Yüksek tutar, limit engeline takılmamalı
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

  test('5. Uluslararası Döviz Transferi (INTL - SWIFT pacs.008)', async () => {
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
      chargeBearer: 'OUR' as any,
    };

    const response = processIso20022Payment(request);

    expect(response.status).toBe(202);
    expect(response.txStatus).toBe('ACSP'); // ISO 20022: Muhabir banka sürecinde
  });

});