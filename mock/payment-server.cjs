'use strict';
/**
 * Payment Hub simulator (sistem altındaki sistem / SUT yerine geçer).
 * Testlerden AYRI bir süreçtir: testler sadece HTTP ile konuşur.
 * Gerçek ortama geçmek için BASE_URL verilir, bu dosya kullanılmaz.
 *
 * Simülatör kuralları (gerçek ortamda test hesapları ile değişir):
 *  - Borçlu IBAN '...0001' ile biter  -> AM04 (yetersiz bakiye)
 *  - Alacaklı IBAN '...0009' ile biter -> işlem yapılır ama istemciye 504 döner (belirsiz sonuç)
 *  - Bearer 'expired' -> 401, 'no-consent' -> 403, 'rate-limited' -> 429
 *  - /__sim/advance|reject|return/:uetr -> ray ve karşı banka olaylarını taklit eder
 */
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const PORT = Number(process.env.PORT || 4010);
const IBAN_RE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const UETR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCIES = ['TRY', 'EUR', 'GBP', 'USD'];
const INST_LIMIT = 100000;
const RAIL = {
  INST: { status: 'ACSC', settlement: 'IMMEDIATE', fee: 0, message: 'Settled immediately via Instant Rail' },
  NORM: { status: 'PDNG', settlement: 'BATCH_NEXT_CYCLE', fee: 2.5, message: 'Queued for batch clearing' },
  HIGH: { status: 'ACSC', settlement: 'RTGS_SAME_DAY', fee: 35, message: 'Settled via RTGS high-value rail' },
  INTL: { status: 'ACSP', settlement: 'CORRESPONDENT_BANKING', fee: 25, message: 'Forwarded to SWIFT correspondent network' },
};
const NEXT = { PDNG: 'ACSP', ACSP: 'ACSC' };

let txs, idem, e2eIndex, ledger, statements, notifications;
function reset() {
  txs = new Map(); idem = new Map(); e2eIndex = new Map();
  ledger = []; statements = []; notifications = [];
}
reset();

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => resolve(d));
  });
}

function setStatus(tx, status, reason) {
  tx.status = status;
  tx.history.push(status);
  if (reason) tx.reason = reason;
  if (status === 'ACSC') statements.push({ uetr: tx.uetr, type: 'BOOKED', amount: tx.amount });
  if (status === 'RJCT') ledger.push({ uetr: tx.uetr, type: 'RELEASE', amount: tx.amount });
  if (status === 'RTRN') {
    ledger.push({ uetr: tx.uetr, type: 'RETURN_CREDIT', amount: tx.amount });
    statements.push({ uetr: tx.uetr, type: 'REVERSAL', amount: -tx.amount });
  }
  notifications.push({ uetr: tx.uetr, status });
}

function authenticate(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!t || t === 'expired') return [401, 'UNAUTHENTICATED'];
  if (t === 'no-consent') return [403, 'NO_CONSENT'];
  if (t === 'rate-limited') return [429, 'RATE_LIMITED'];
  return null;
}

function validate(p) {
  if (!p.endToEndId) return [400, 'FF08', 'EndToEndId is required'];
  if (!p.uetr || !UETR_RE.test(p.uetr)) return [400, 'FF01', 'Invalid or missing UETR'];
  if (!Object.hasOwn(RAIL, p.paymentType)) return [400, 'FF03', 'Invalid payment type'];
  if (typeof p.amount !== 'number' || Number.isNaN(p.amount)) return [422, 'AM09', 'Invalid amount'];
  if (p.amount === 0) return [422, 'AM01', 'Amount must be greater than zero'];
  if (p.amount < 0) return [422, 'AM09', 'Invalid amount'];
  if (!CURRENCIES.includes(p.currency)) return [422, 'AM03', 'Currency not allowed'];
  if (p.paymentType === 'INST' && p.amount > INST_LIMIT) return [422, 'AM02', 'Instant limit exceeded'];
  if (p.paymentType === 'INTL' && !p.creditorBic) return [400, 'RC01', 'BIC is required for SWIFT'];
  if (!IBAN_RE.test(p.debtorIban || '') || !IBAN_RE.test(p.creditorIban || '')) return [422, 'AC01', 'Invalid IBAN'];
  if (p.debtorIban.endsWith('0001')) return [422, 'AM04', 'Insufficient funds'];
  return null;
}

async function createPayment(req, res, H) {
  const key = req.headers['idempotency-key'];
  if (!key) return send(res, 400, { code: 'IDEMPOTENCY_KEY_REQUIRED' }, H);
  const raw = await readBody(req);
  let p;
  try { p = JSON.parse(raw); } catch { return send(res, 400, { code: 'FF02', message: 'Syntax error' }, H); }

  const fingerprint = JSON.stringify(p);
  const seen = idem.get(key);
  if (seen) {
    if (seen.fingerprint !== fingerprint) return send(res, 409, { code: 'IDEMPOTENCY_CONFLICT' }, H);
    return send(res, seen.status, seen.body, { ...H, 'idempotent-replayed': 'true' });
  }
  const err = validate(p);
  if (err) return send(res, err[0], { code: err[1], message: err[2], endToEndId: p.endToEndId }, H);
  if (e2eIndex.has(p.endToEndId)) {
    return send(res, 409, { code: 'DUPL', message: 'Duplicate payment', endToEndId: p.endToEndId }, H);
  }

  const rail = RAIL[p.paymentType];
  const tx = { ...p, fee: rail.fee, settlement: rail.settlement, status: null, history: [] };
  txs.set(p.uetr, tx);
  e2eIndex.set(p.endToEndId, key);
  ledger.push({ uetr: p.uetr, type: 'DEBIT', amount: p.amount });
  setStatus(tx, rail.status);

  const body = {
    uetr: p.uetr, endToEndId: p.endToEndId, txStatus: tx.status,
    settlement: rail.settlement, fee: rail.fee, message: rail.message,
  };
  const status = tx.status === 'ACSC' ? 201 : 202;
  idem.set(key, { fingerprint, status, body });

  if (p.creditorIban.endsWith('0009')) return send(res, 504, { code: 'GATEWAY_TIMEOUT' }, H);
  send(res, status, body, H);
}

function recon(tx) {
  const l = ledger.filter((e) => e.uetr === tx.uetr).reduce((s, e) => s + (e.type === 'DEBIT' ? e.amount : -e.amount), 0);
  const st = statements.filter((e) => e.uetr === tx.uetr).reduce((s, e) => s + e.amount, 0);
  const final = ['ACSC', 'RJCT', 'RTRN'].includes(tx.status);
  return { ledgerNet: l, statementNet: st, final, matched: final ? l === st : null };
}

async function sim(req, res, parts, H) {
  const [, action, uetr] = parts;
  if (action === 'reset') { reset(); return send(res, 200, { ok: true }, H); }
  const tx = txs.get(uetr);
  if (!tx) return send(res, 404, { code: 'NOT_FOUND' }, H);
  const b = JSON.parse((await readBody(req)) || '{}');
  const from = tx.status;
  if (action === 'advance' && NEXT[from]) setStatus(tx, NEXT[from]);
  else if (action === 'reject' && NEXT[from]) setStatus(tx, 'RJCT', b.reason || 'MS03');
  else if (action === 'return' && from === 'ACSC') setStatus(tx, 'RTRN', b.reason || 'AC04');
  else return send(res, 409, { code: 'ILLEGAL_TRANSITION', from, action }, H);
  send(res, 200, { txStatus: tx.status }, H);
}

const PORTAL = `<!DOCTYPE html><html lang="tr"><head><meta charset="UTF-8"><title>Payments &amp; Channels - Transfer Portal</title></head><body>
<h1>Yeni Ödeme Emri (ISO 20022 pacs.008)</h1>
<form id="payment-form">
<label>Transfer Tipi: <select id="payment-type">
<option value="INST">INST - Anlık</option><option value="NORM">NORM - Standart</option>
<option value="HIGH">HIGH - Yüksek Tutar</option><option value="INTL">INTL - Uluslararası</option></select></label><br><br>
<label>Tutar: <input id="amount" type="number" step="0.01" value="1000"></label><br><br>
<label>EndToEndId: <input id="e2e-id" type="text" value="E2E-2026-0001"></label><br><br>
<button id="submit-btn" type="submit">Ödemeyi Gönder</button></form>
<div id="result"></div>
<script>
document.getElementById('payment-form').addEventListener('submit', async function (e) {
  e.preventDefault();
  var type = document.getElementById('payment-type').value;
  var intl = type === 'INTL';
  var res = await fetch('/api/v1/payments/iso20022', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-token', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      msgId: 'MSG-' + Date.now(),
      endToEndId: document.getElementById('e2e-id').value,
      uetr: crypto.randomUUID(),
      paymentType: type,
      amount: Number(document.getElementById('amount').value),
      currency: intl ? 'USD' : 'TRY',
      debtorIban: 'TR320006200119000006672315',
      creditorIban: intl ? 'GB82WEST12345698765432' : 'TR120006200119000009998877',
      creditorBic: intl ? 'NWBKGB2LXXX' : 'INGBTRISXXX',
      chargeBearer: 'SHAR'
    })
  });
  var d = await res.json();
  var r = document.getElementById('result');
  r.dataset.statusCode = String(res.status);
  r.innerHTML = '<p id="tx-status"></p><p id="tx-ref"></p><p id="tx-msg"></p>';
  document.getElementById('tx-status').textContent = 'Status: ' + (d.txStatus || d.code);
  document.getElementById('tx-ref').textContent = 'EndToEndId: ' + (d.endToEndId || '-');
  document.getElementById('tx-msg').textContent = d.message || '';
});
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const H = { 'x-correlation-id': req.headers['x-correlation-id'] || randomUUID() };
  const parts = url.pathname.split('/').filter(Boolean);
  const m = req.method;
  try {
    if (url.pathname === '/health') return send(res, 200, { ok: true }, H);
    if (url.pathname === '/transfer') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PORTAL);
    }
    if (parts[0] === '__sim') return await sim(req, res, parts, H);
    if (parts[0] === 'api' && parts[1] === 'v1') {
      const a = authenticate(req);
      if (a) return send(res, a[0], { code: a[1] }, a[0] === 429 ? { ...H, 'retry-after': '1' } : H);
      const [, , resource, id, sub] = parts;
      const q = url.searchParams.get('uetr');
      if (m === 'POST' && resource === 'payments' && id === 'iso20022') return await createPayment(req, res, H);
      if (m === 'GET' && resource === 'payments' && id) {
        const tx = txs.get(id);
        if (!tx) return send(res, 404, { code: 'NOT_FOUND' }, H);
        if (sub === 'message') {
          return send(res, 200, {
            messageType: 'pacs.008', uetr: tx.uetr, endToEndId: tx.endToEndId,
            instructedAmount: { value: tx.amount, currency: tx.currency },
            debtorIban: tx.debtorIban, creditorIban: tx.creditorIban, creditorAgentBic: tx.creditorBic,
          }, H);
        }
        return send(res, 200, { uetr: tx.uetr, endToEndId: tx.endToEndId, txStatus: tx.status, history: tx.history, reason: tx.reason ?? null }, H);
      }
      if (m === 'GET' && resource === 'ledger') return send(res, 200, { entries: ledger.filter((e) => e.uetr === q) }, H);
      if (m === 'GET' && resource === 'statements') return send(res, 200, { entries: statements.filter((e) => e.uetr === q) }, H);
      if (m === 'GET' && resource === 'notifications') return send(res, 200, { entries: notifications.filter((e) => e.uetr === q) }, H);
      if (m === 'GET' && resource === 'reconciliation' && id) {
        const tx = txs.get(id);
        return tx ? send(res, 200, recon(tx), H) : send(res, 404, { code: 'NOT_FOUND' }, H);
      }
    }
    send(res, 404, { code: 'NOT_FOUND' }, H);
  } catch (e) {
    send(res, 500, { code: 'INTERNAL', message: String(e) }, H);
  }
});

server.listen(PORT, '127.0.0.1', () => console.log('Payment simulator on http://127.0.0.1:' + PORT));
