import { test, expect } from '@playwright/test';

// 1. Veri Tipi Tanımı (TypeScript Interface)
interface PaymentRecord {
  endToEndId: string;
  uetr: string;
  paymentType: 'INST' | 'NORM' | 'HIGH' | 'INTL';
  amount: number;
  currency: 'TRY' | 'EUR' | 'GBP' | 'USD';
  status: 'ACSC' | 'PDNG' | 'ACSP' | 'RJCT' | 'RTRN'; // RTRN: İade/Return (pacs.004)
}

// 2. Yardımcı Analiz Fonksiyonu
function getFailedOrReturnedSummary(records: PaymentRecord[]) {
  // Sadece statüsü 'RJCT' (Reddedilmiş) veya 'RTRN' (İade edilmiş) olanları filtrele
  const problematicPayments = records.filter(
    (record) => record.status === 'RJCT' || record.status === 'RTRN'
  );

  // Filtrelenen kayıtların tutarlarını topla (başlangıç değeri 0)
  const totalAmount = problematicPayments.reduce(
    (sum, record) => sum + record.amount,
    0
  );

  // Sadece ilgili kayıtların endToEndId değerlerinden oluşan bir dizi çıkar
  const endToEndIds = problematicPayments.map((record) => record.endToEndId);

  return {
    count: problematicPayments.length,
    totalAmount,
    endToEndIds,
  };
}

// 3. Playwright Test Senaryoları
test.describe('ISO 20022 Ödeme Durumu Analizi (RJCT / RTRN)', () => {
  test('Karışık statülerde reddedilen ve iade edilen ödemelerin özetini doğru hesaplamalı', async () => {
    const samplePayments: PaymentRecord[] = [
      {
        endToEndId: 'E2E-101',
        uetr: '8a93f5c2-1b4e-4d9a-9c21-77e4b1029a11',
        paymentType: 'INST',
        amount: 5000,
        currency: 'TRY',
        status: 'ACSC', // Başarılı mutabakat -> dahil edilmemeli
      },
      {
        endToEndId: 'E2E-102',
        uetr: '9b11f5c2-1b4e-4d9a-9c21-77e4b1029a22',
        paymentType: 'NORM',
        amount: 1200,
        currency: 'EUR',
        status: 'RJCT', // Reddedildi -> dahil edilmeli
      },
      {
        endToEndId: 'E2E-103',
        uetr: '7c22f5c2-1b4e-4d9a-9c21-77e4b1029a33',
        paymentType: 'INTL',
        amount: 300,
        currency: 'USD',
        status: 'PDNG', // Beklemede -> dahil edilmemeli
      },
      {
        endToEndId: 'E2E-104',
        uetr: '6d33f5c2-1b4e-4d9a-9c21-77e4b1029a44',
        paymentType: 'HIGH',
        amount: 800,
        currency: 'GBP',
        status: 'RTRN', // İade edildi (pacs.004) -> dahil edilmeli
      },
    ];

    const summary = getFailedOrReturnedSummary(samplePayments);

    expect(summary.count).toBe(2);
    expect(summary.totalAmount).toBe(2000); // 1200 + 800
    expect(summary.endToEndIds).toEqual(['E2E-102', 'E2E-104']);
  });

  test('Hatalı veya iade kayıt yoksa toplam 0 ve liste boş dönmeli (Edge Case)', async () => {
    const onlyHealthyPayments: PaymentRecord[] = [
      {
        endToEndId: 'E2E-201',
        uetr: '5e44f5c2-1b4e-4d9a-9c21-77e4b1029a55',
        paymentType: 'INST',
        amount: 2500,
        currency: 'TRY',
        status: 'ACSC',
      },
      {
        endToEndId: 'E2E-202',
        uetr: '4f55f5c2-1b4e-4d9a-9c21-77e4b1029a66',
        paymentType: 'NORM',
        amount: 1500,
        currency: 'EUR',
        status: 'ACSP',
      },
    ];

    const summary = getFailedOrReturnedSummary(onlyHealthyPayments);

    expect(summary.count).toBe(0);
    expect(summary.totalAmount).toBe(0);
    expect(summary.endToEndIds).toEqual([]);
  });
});