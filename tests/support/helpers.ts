import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';

export type PaymentType = 'INST' | 'NORM' | 'HIGH' | 'INTL';

export interface Payment {
  msgId: string;
  endToEndId: string;
  uetr: string;
  paymentType: PaymentType;
  amount: number;
  currency: string;
  debtorIban: string;
  creditorIban: string;
  creditorBic: string;
  chargeBearer: 'SHAR' | 'DEBT' | 'CRED' | 'OUR';
}

/**
 * Test hesapları. Simülatörde bazı IBAN'lar özel davranır;
 * gerçek ortamda bunların yerine test hesapları env ile verilmelidir.
 */
export const IBAN = {
  debtorOk: 'TR320006200119000006672315',
  debtorNoFunds: 'TR320006200119000006670001', // simülatör: AM04
  creditorOk: 'TR120006200119000009998877',
  creditorTimeout: 'TR120006200119000009990009', // simülatör: işlem yapılır, istemciye 504 döner
  creditorGb: 'GB82WEST12345698765432',
  creditorDe: 'DE89370400440532013000',
};

export const AUTH = { Authorization: 'Bearer test-token' };

/** Her çağrıda benzersiz UETR ve EndToEndId üretir: paralel çalışmada testler birbirini bozmaz. */
export function buildPayment(over: Partial<Payment> = {}): Payment {
  const id = randomUUID();
  return {
    msgId: `MSG-${id.slice(0, 8)}`,
    endToEndId: `E2E-${id.slice(0, 8)}`,
    uetr: id,
    paymentType: 'INST',
    amount: 1000,
    currency: 'TRY',
    debtorIban: IBAN.debtorOk,
    creditorIban: IBAN.creditorOk,
    creditorBic: 'INGBTRISXXX',
    chargeBearer: 'SHAR',
    ...over,
  };
}

export async function submit(
  request: APIRequestContext,
  payment: unknown,
  opts: { key?: string; headers?: Record<string, string> } = {},
) {
  return request.post('/api/v1/payments/iso20022', {
    data: payment,
    headers: { ...AUTH, 'Idempotency-Key': opts.key ?? randomUUID(), ...(opts.headers ?? {}) },
  });
}

export async function getJson<T = any>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(path, { headers: AUTH });
  expect(res.ok(), `GET ${path} -> ${res.status()}`).toBeTruthy();
  return (await res.json()) as T;
}

/** Ray / karşı banka olayını taklit eder (yalnızca simülatörde vardır). */
export function sim(request: APIRequestContext, action: 'advance' | 'reject' | 'return', uetr: string, data: object = {}) {
  return request.post(`/__sim/${action}/${uetr}`, { data });
}

export const statusOf = async (request: APIRequestContext, uetr: string) =>
  (await getJson<{ txStatus: string; history: string[]; reason: string | null }>(request, `/api/v1/payments/${uetr}`));

export const ledgerOf = async (request: APIRequestContext, uetr: string) =>
  (await getJson<{ entries: { type: string; amount: number }[] }>(request, `/api/v1/ledger?uetr=${uetr}`)).entries;

export const statementOf = async (request: APIRequestContext, uetr: string) =>
  (await getJson<{ entries: { type: string; amount: number }[] }>(request, `/api/v1/statements?uetr=${uetr}`)).entries;

export const notificationsOf = async (request: APIRequestContext, uetr: string) =>
  (await getJson<{ entries: { status: string }[] }>(request, `/api/v1/notifications?uetr=${uetr}`)).entries;
