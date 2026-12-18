import { createHmac, timingSafeEqual } from 'node:crypto';

export const DINING_TICKET_TTL_SECONDS = 180;

function signature(secret, payload) {
  return createHmac('sha256', secret).update('aio:dining-host:v1:').update(payload).digest('base64url');
}

export function signDiningHost(secret, agentId, nowSeconds = Math.floor(Date.now() / 1000), { shared = false } = {}) {
  const payload = Buffer.from(JSON.stringify({
    scene: 'residential-dining', agentId: String(agentId), exp: nowSeconds + DINING_TICKET_TTL_SECONDS,
    ...(shared ? { shared: true } : {}),
  })).toString('base64url');
  return payload + '.' + signature(secret, payload);
}

export function verifyDiningHost(secret, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof secret !== 'string' || secret.length < 32 || typeof token !== 'string' || token.length > 1024) return null;
  const match = /^([\w-]+)\.([\w-]{43})$/.exec(token);
  if (!match) return null;
  const [, payload, given] = match;
  const computed = signature(secret, payload);
  if (!timingSafeEqual(Buffer.from(computed), Buffer.from(given))) return null;
  try {
    const claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claim?.scene !== 'residential-dining' || typeof claim.agentId !== 'string' ||
        !/^[0-9]{1,20}$/.test(claim.agentId) || !Number.isSafeInteger(claim.exp) ||
        (claim.shared !== undefined && claim.shared !== true) ||
        claim.exp <= nowSeconds || claim.exp > nowSeconds + DINING_TICKET_TTL_SECONDS) return null;
    return claim;
  } catch {
    return null;
  }
}
