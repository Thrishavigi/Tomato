import crypto from 'node:crypto';

// Header format:  X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
// Signed over the RAW body bytes: re-serialising parsed JSON could reorder keys and break the HMAC.

export type SignatureCheck =
  | { ok: true; timestamp: number; signature: string }
  | { ok: false; code: 'MISSING_SIGNATURE' | 'MALFORMED_SIGNATURE' | 'INVALID_SIGNATURE' | 'STALE_TIMESTAMP'; message: string };

export function sign(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifySignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  toleranceSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): SignatureCheck {
  if (!header) return { ok: false, code: 'MISSING_SIGNATURE', message: 'X-Signature header is required' };

  const parts = Object.fromEntries(
    header.split(',').map((kv) => {
      const i = kv.indexOf('=');
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) {
    return { ok: false, code: 'MALFORMED_SIGNATURE', message: 'Expected t=<unix seconds>,v1=<hex sha256>' };
  }

  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, 'hex');
  // Constant-time compare: no timing side channel on how many bytes matched.
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return { ok: false, code: 'INVALID_SIGNATURE', message: 'Signature does not match payload' };
  }
  // Replay protection, part 1: a captured request is only valid for a short window.
  // (Part 2 is the event-id dedupe in the handler.)
  if (Math.abs(nowSeconds - t) > toleranceSeconds) {
    return { ok: false, code: 'STALE_TIMESTAMP', message: `Timestamp outside the ${toleranceSeconds}s tolerance window` };
  }
  return { ok: true, timestamp: t, signature: `${t}:${v1.toLowerCase()}` };
}
