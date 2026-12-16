// Supervisor only. A separate host agent must inspect the serving deployment
// and sign an observation with a key unavailable to the application.
const https = require('node:https');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

function stagingBinding(target) {
  const { origin, image, rollout, hostKey } = target;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) || url.hostname.endsWith('.localhost') ||
      typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image) ||
      typeof rollout !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(rollout) ||
      hostKey?.type !== 'public' || hostKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Require a pinned HTTPS staging origin, image digest, rollout and host key.');
  }
  return { origin, image, rollout, host: crypto.createHash('sha256')
    .update(hostKey.export({ type: 'spki', format: 'der' })).digest('hex') };
}

function expectedHost(target, challenge, phase) {
  const binding = stagingBinding(target);
  if (!isDeepStrictEqual(binding, challenge.staging)) throw new Error('Staging target changed.');
  if (!['before', 'after'].includes(phase) || !/^[a-f0-9]{64}$/.test(challenge.nonce)) {
    throw new Error('Invalid staging challenge.');
  }
  const nonce = crypto.createHash('sha256').update(challenge.nonce + ':' + phase).digest('hex');
  return { schemaVersion: 1, purpose: 'asef-serving-host', nonce,
    ...binding, source: challenge.source, build: challenge.build, healthy: true };
}

function checkHostSignature(target, challenge, phase, signature) {
  const expected = expectedHost(target, challenge, phase);
  if (typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature) ||
      !crypto.verify(null, Buffer.from(JSON.stringify(expected)), target.hostKey, Buffer.from(signature, 'hex'))) {
    throw new Error('Staging host identity or health mismatch.');
  }
  return { observation: expected, signature };
}

async function verifyServingHost(target, challenge, phase) {
  const { nonce, origin } = expectedHost(target, challenge, phase);
  const signature = await new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Staging host observation unavailable.'));
    const req = https.get(origin + '/.well-known/asef-runtime?nonce=' + nonce,
      { agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(10000),
        headers: { 'Cache-Control': 'no-store' } }, res => {
        if (res.statusCode !== 200) { res.destroy(); return fail(); }
        let bytes = '';
        res.on('error', fail);
        res.on('data', chunk => {
          bytes += chunk.toString('latin1');
          if (bytes.length > 128) { res.destroy(); fail(); }
        });
        res.on('end', () => res.complete ? resolve(bytes) : fail());
      });
    req.on('error', fail);
  });
  return checkHostSignature(target, challenge, phase, signature);
}

module.exports = { stagingBinding, verifyServingHost, checkHostSignature };
