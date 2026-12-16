// Development telemetry supplied by a trusted native adapter. Never settles
// provider reservations or changes standalone controller accounting.
const { createHash } = require('node:crypto');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const clients = ['codex', 'antigravity', 'claude-code', 'github-copilot'];
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const counters = ['inputTokens', 'outputTokens', 'costMicrosUsd'];

function meter(payload, pretty = false) {
  const wire = pretty ? JSON.stringify(payload, null, 2) + '\n' : JSON.stringify(payload);
  const record = { schemaVersion: 1, authority: 'native-client-report', payloadDigest: hash(wire),
    payloadBytes: Buffer.byteLength(wire), client: null, receiptDigest: null,
    inputTokens: null, outputTokens: null, costMicrosUsd: null };
  let closed = false;
  return {
    report(receipt) {
      if (closed || record.receiptDigest || !receipt || !clients.includes(receipt.client) ||
          typeof receipt.invocationId !== 'string' || !receipt.invocationId.trim() || receipt.invocationId.length > 256 ||
          Object.keys(receipt).some(key => !['client', 'invocationId', ...counters].includes(key)) ||
          !counters.some(key => receipt[key] != null) ||
          counters.some(key => receipt[key] != null && (!Number.isSafeInteger(receipt[key]) || receipt[key] < 0))) {
        throw new Error('Invalid, late or duplicate native usage receipt.');
      }
      record.client = receipt.client;
      record.receiptDigest = hash(JSON.stringify([receipt.client, receipt.invocationId]));
      for (const key of counters) record[key] = receipt[key] ?? null;
    },
    finish() {
      closed = true;
      return Object.freeze(record);
    }
  };
}

function summarizeUsage(records) {
  if (!Array.isArray(records) || !records.length || records.length > 10000) throw new Error('Invalid native sample.');
  const seen = new Set();
  const totals = { payloadBytes: 0, inputTokens: 0, outputTokens: 0, costMicrosUsd: 0 };
  for (const r of records) {
    if (r?.schemaVersion !== 1 || r.authority !== 'native-client-report' ||
        !validHash(r.payloadDigest) || !Number.isSafeInteger(r.payloadBytes) || r.payloadBytes < 1 ||
        (r.receiptDigest === null ? r.client !== null || counters.some(key => r[key] !== null)
          : !clients.includes(r.client) || !validHash(r.receiptDigest) || seen.has(r.receiptDigest) ||
            counters.every(key => r[key] === null))) {
      throw new Error('Invalid or repeated native usage sample.');
    }
    if (r.receiptDigest) seen.add(r.receiptDigest);
    for (const key of Object.keys(totals)) {
      const value = r[key];
      if (value === null) totals[key] = null;
      else {
        if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid native usage counter.');
        if (totals[key] !== null) {
          totals[key] += value;
          if (!Number.isSafeInteger(totals[key])) throw new Error('Usage overflow.');
        }
      }
    }
  }
  return { calls: records.length, receipts: seen.size, ...totals };
}

module.exports = { meter, summarizeUsage };
