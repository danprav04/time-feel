/* Zero-dependency Web Push encryption (RFC 8291 aes128gcm) + VAPID ES256 (RFC 8292) */
import type { PushSubscriptionJSONPayload } from './types';

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const buf = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const buf = new ArrayBuffer(total);
  const out = new Uint8Array(buf);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, data as BufferSource);
  return new Uint8Array(sig);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode('time-feel-compare-key'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const [macA, macB] = await Promise.all([
    crypto.subtle.sign('HMAC', key, encoder.encode(a)),
    crypto.subtle.sign('HMAC', key, encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(macA);
  const bytesB = new Uint8Array(macB);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export interface EncryptOptions {
  salt?: Uint8Array<ArrayBuffer>;
  serverKeyPair?: CryptoKeyPair;
}

export async function encryptWebPushPayload(
  subscription: PushSubscriptionJSONPayload,
  plaintext: string,
  options?: EncryptOptions
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublicBytes = base64UrlDecode(subscription.keys.p256dh);
  const authSecret = base64UrlDecode(subscription.keys.auth);

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid p256dh public key length');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid auth secret length');
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = (options?.serverKeyPair ??
    (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]))) as CryptoKeyPair;

  const asPublicRaw = (await crypto.subtle.exportKey('raw', asKeyPair.publicKey)) as ArrayBuffer;
  const asPublicBytes = new Uint8Array(asPublicRaw);

  // workerd's generated d.ts emits `$public` for the standard Web Crypto `public` property.
  const ecdhAlgo: SubtleCryptoDeriveKeyAlgorithm & { public: CryptoKey } = {
    name: 'ECDH',
    public: uaPublicKey,
  };
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhAlgo, asKeyPair.privateKey, 256)
  );

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(
    encoder.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicBytes,
    new Uint8Array([0x01])
  );
  const ikm = await hmacSha256(prkKey, keyInfo);

  // RFC 8188 Section 2.2/2.3: CEK (16 bytes) and Nonce (12 bytes)
  const saltBuf = new ArrayBuffer(16);
  const salt = options?.salt ?? crypto.getRandomValues(new Uint8Array(saltBuf));
  const prk = await hmacSha256(salt, ikm);

  const cekFull = await hmacSha256(
    prk,
    concatBytes(encoder.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([0x01]))
  );
  const cekBytes = cekFull.slice(0, 16);

  const nonceFull = await hmacSha256(
    prk,
    concatBytes(encoder.encode('Content-Encoding: nonce\0'), new Uint8Array([0x01]))
  );
  const nonceBytes = nonceFull.slice(0, 12);

  const contentKey = await crypto.subtle.importKey(
    'raw',
    cekBytes,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );

  // Single final RFC 8188 record: plaintext || delimiter(0x02)
  const paddedPlaintext = concatBytes(encoder.encode(plaintext), new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonceBytes, tagLength: 128 },
      contentKey,
      paddedPlaintext
    )
  );

  // Header: salt (16) || rs (4, BE=4096) || idlen (1=65) || keyid (65)
  const header = new Uint8Array(21 + asPublicBytes.length);
  header.set(salt, 0);
  const dv = new DataView(header.buffer);
  dv.setUint32(16, 4096, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

export interface VapidConfig {
  publicKey: string;
  privateJwkJson: string;
  subject: string;
}

export async function createVapidJwt(
  endpoint: string,
  vapid: VapidConfig,
  ttlSeconds = 12 * 3600
): Promise<string> {
  const url = new URL(endpoint);
  const aud = url.origin;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;

  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = base64UrlEncode(
    encoder.encode(JSON.stringify({ aud, exp, sub: vapid.subject }))
  );
  const signingInput = `${headerB64}.${payloadB64}`;

  const jwk = JSON.parse(vapid.privateJwkJson) as JsonWebKey;
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  // Web Crypto ECDSA returns IEEE P1363 (r || s), 64 bytes — exact ES256 JWS signature format
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      encoder.encode(signingInput)
    )
  );

  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export interface SendPushResult {
  ok: boolean;
  status: number;
  gone: boolean;
  error?: string;
}

export async function sendWebPush(
  subscription: PushSubscriptionJSONPayload,
  payloadObj: unknown,
  vapid: VapidConfig,
  options?: { ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string }
): Promise<SendPushResult> {
  const body = await encryptWebPushPayload(subscription, JSON.stringify(payloadObj));
  const jwt = await createVapidJwt(subscription.endpoint, vapid);

  const headers: Record<string, string> = {
    Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(options?.ttl ?? 120),
    Urgency: options?.urgency ?? 'high',
  };
  if (options?.topic) {
    headers.Topic = options.topic;
  }

  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers,
    body,
  });

  if (res.ok || res.status === 201) {
    return { ok: true, status: res.status, gone: false };
  }

  const gone = res.status === 404 || res.status === 410;
  let errorText = '';
  try {
    errorText = (await res.text()).slice(0, 200);
  } catch {
    // ignore body read failures
  }
  return { ok: false, status: res.status, gone, error: errorText };
}
