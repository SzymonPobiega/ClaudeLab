// Request authorization for the control plane (UI, API, terminal proxy).
import crypto from 'node:crypto';

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const normalizeIp = ip => (ip || '').replace(/^::ffff:/, '');

/**
 * Decides whether a control-plane request is allowed.
 * - It must arrive on the control network interface (never from a session network), when that is known.
 * - Then: a valid API token (Bearer header or cl_token cookie), or a Tailscale identity header added by
 *   `tailscale serve` (the manager port is bound to 127.0.0.1 on the host, so only serve can reach it).
 * @returns {{ok: boolean, status?: number, reason?: string, who?: string}}
 */
export function authorize(req, { apiToken, controlIps, trustTailscaleHeaders, allowedTailscaleUsers }) {
  const local = normalizeIp(req.socket?.localAddress);
  if (controlIps && controlIps.size && !controlIps.has(local)) {
    return { ok: false, status: 403, reason: `control plane is not reachable from session networks (arrived on ${local})` };
  }
  const bearer = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  const cookie = parseCookies(req.headers.cookie).cl_token;
  if (apiToken && (safeEqual(bearer, apiToken) || safeEqual(cookie, apiToken))) return { ok: true, who: 'token' };

  const tsUser = req.headers['tailscale-user-login'];
  if (trustTailscaleHeaders && tsUser) {
    if (!allowedTailscaleUsers.length || allowedTailscaleUsers.includes(tsUser)) return { ok: true, who: tsUser };
    return { ok: false, status: 403, reason: `tailscale user ${tsUser} is not allowed` };
  }
  if (!apiToken) return { ok: true, who: 'anonymous (no API token configured)' };
  return { ok: false, status: 401, reason: 'missing or invalid token' };
}
