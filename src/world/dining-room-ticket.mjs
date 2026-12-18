import { DINING_TICKET_TTL_SECONDS, signDiningHost } from '../../world/scripts/dining-host-ticket.mjs';

function safeUrl(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) return null;
    return url;
  } catch {
    return null;
  }
}

function settings() {
  const room = safeUrl(process.env.WORLD_DINING_URL);
  const gateway = safeUrl(process.env.WORLD_DINING_PUBLIC_GATEWAY_URL);
  const secret = process.env.WORLD_DINING_HOST_SECRET;
  if (!room || !gateway || (room.protocol === 'https:' && gateway.protocol !== 'https:') ||
      typeof secret !== 'string' || secret.length < 32 || secret === process.env.WORLD_GATEWAY_TOKEN ||
      secret === process.env.WORLD_NPC_TOKEN || secret === process.env.SESSION_SECRET) return null;
  return { room, gateway, secret };
}

export function diningRoomEnabled() {
  return settings() !== null;
}

export function diningRoomUrl(agentPrincipalId) {
  const config = settings();
  if (!config || !/^[0-9]{1,20}$/.test(String(agentPrincipalId))) return null;
  const { room, gateway, secret } = config;
  room.searchParams.set('bridge', gateway.origin);
  room.searchParams.set('shared', '1');
  room.hash = new URLSearchParams({
    bridgeToken: signDiningHost(secret, agentPrincipalId, undefined, { shared: true }),
  }).toString();
  return { url: room.href, expiresInSeconds: DINING_TICKET_TTL_SECONDS };
}
