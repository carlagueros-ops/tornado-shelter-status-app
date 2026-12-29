// Web Push: message encryption (RFC 8291) and sender identification (RFC 8292).
const text = new TextEncoder();
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', namedCurve: 'P-256' };

export const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const join = (...parts) => new Uint8Array(parts.flatMap(p => [...new Uint8Array(p)]));

export async function newKeys() {
  const pair = await crypto.subtle.generateKey(SIGN, true, ['sign', 'verify']);
  return {
    publicKey: b64(await crypto.subtle.exportKey('raw', pair.publicKey)),
    privateKey: await crypto.subtle.exportKey('jwk', pair.privateKey)
  };
}

async function hkdf(salt, secret, info, length) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
}

async function encrypt(message, p256dh, auth) {
  const theirs = unb64(p256dh);
  const pair = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const ours = await crypto.subtle.exportKey('raw', pair.publicKey);
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: await crypto.subtle.importKey('raw', theirs, EC, false, []) }, pair.privateKey, 256);
  const secret = await hkdf(unb64(auth), shared, join(text.encode('WebPush: info\0'), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await hkdf(salt, secret, text.encode('Content-Encoding: aes128gcm\0'), 16);
  const iv = await hkdf(salt, secret, text.encode('Content-Encoding: nonce\0'), 12);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv },
    await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']), join(text.encode(message), [2]));
  return join(salt, [0, 0, 16, 0], [65], ours, sealed); // salt, record size 4096, key length, key, data
}

async function authorization(endpoint, keys, contact) {
  const part = o => b64(text.encode(JSON.stringify(o)));
  const body = part({ typ: 'JWT', alg: 'ES256' }) + '.' +
    part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact });
  const key = await crypto.subtle.importKey('jwk', keys.privateKey, SIGN, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, text.encode(body));
  return `vapid t=${body}.${b64(signature)}, k=${keys.publicKey}`;
}

export async function send(sub, message, ttl, keys) {
  return fetch(sub.endpoint, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: await authorization(sub.endpoint, keys, sub.origin),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(ttl), Urgency: 'high'
    },
    body: await encrypt(JSON.stringify(message), sub.p256dh, sub.auth)
  });
}
