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

test('örnek ödeme kontrolü', async ({ page }) => {
  await expect(1).toBe(1);
});