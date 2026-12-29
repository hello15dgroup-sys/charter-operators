const encoder = new TextEncoder();

export interface WebPushSubscription {
  endpoint: string;
  p256dh_key: string;
  auth_key: string;
}

export interface WebPushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

async function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const output = new Uint8Array(length);
  let previous = new Uint8Array(0);
  let offset = 0;
  let counter = 1;
  while (offset < length) {
    previous = await hmacSha256(prk, concatBytes(previous, info, new Uint8Array([counter])));
    const take = Math.min(previous.length, length - offset);
    output.set(previous.subarray(0, take), offset);
    offset += take;
    counter += 1;
  }
  return output;
}

async function hkdfExtract(salt: Uint8Array, input: Uint8Array): Promise<Uint8Array> {
  return hmacSha256(salt, input);
}

async function vapidToken(endpoint: string, config: WebPushConfig, nowMs: number): Promise<string> {
  const publicKey = decodeBase64Url(config.publicKey);
  const privateKey = decodeBase64Url(config.privateKey);
  if (publicKey.length !== 65 || publicKey[0] !== 4 || privateKey.length !== 32) {
    throw new Error('VAPID_KEY_FORMAT_INVALID');
  }
  const x = encodeBase64Url(publicKey.subarray(1, 33));
  const y = encodeBase64Url(publicKey.subarray(33, 65));
  const d = encodeBase64Url(privateKey);
  const key = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', x, y, d, ext: true, key_ops: ['sign'],
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);

  const audience = new URL(endpoint).origin;
  const issuedAt = Math.floor(nowMs / 1000);
  const header = encodeBase64Url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = encodeBase64Url(encoder.encode(JSON.stringify({
    aud: audience,
    exp: issuedAt + 12 * 60 * 60,
    sub: config.subject,
  })));
  const unsigned = header + '.' + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(unsigned),
  ));
  return unsigned + '.' + encodeBase64Url(signature);
}

export async function buildWebPushRequest(
  subscription: WebPushSubscription,
  payload: Record<string, unknown>,
  config: WebPushConfig,
  nowMs = Date.now(),
): Promise<{ endpoint: string; headers: Record<string, string>; body: Uint8Array }> {
  const endpoint = String(subscription.endpoint || '').trim();
  let endpointUrl: URL;
  try { endpointUrl = new URL(endpoint); } catch { throw new Error('PUSH_ENDPOINT_INVALID'); }
  const host = endpointUrl.hostname.toLowerCase();
  const trustedPushHost = host === 'fcm.googleapis.com' ||
    host.endsWith('.push.services.mozilla.com') ||
    host.endsWith('.notify.windows.com') ||
    host.endsWith('.push.apple.com');
  if (endpointUrl.protocol !== 'https:' || endpointUrl.username || endpointUrl.password ||
      endpointUrl.port || !trustedPushHost) throw new Error('PUSH_ENDPOINT_INVALID');
  if (!config.subject.startsWith('mailto:') && !config.subject.startsWith('https://')) {
    throw new Error('VAPID_SUBJECT_INVALID');
  }

  const receiverPublicKey = decodeBase64Url(subscription.p256dh_key);
  const authSecret = decodeBase64Url(subscription.auth_key);
  const applicationServerKey = decodeBase64Url(config.publicKey);
  if (receiverPublicKey.length !== 65 || receiverPublicKey[0] !== 4 || authSecret.length !== 16 ||
      applicationServerKey.length !== 65 || applicationServerKey[0] !== 4) {
    throw new Error('PUSH_SUBSCRIPTION_KEY_FORMAT_INVALID');
  }

  const receiverKey = await crypto.subtle.importKey(
    'raw', receiverPublicKey, { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const ephemeral = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  ) as CryptoKeyPair;
  const serverPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: receiverKey }, ephemeral.privateKey, 256,
  ));

  const keyInfo = concatBytes(
    encoder.encode('WebPush: info\0'),
    receiverPublicKey,
    serverPublicKey,
  );
  const inputKeyMaterial = await hkdfExpand(
    await hkdfExtract(authSecret, sharedSecret),
    keyInfo,
    32,
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentPrk = await hkdfExtract(salt, inputKeyMaterial);
  const contentKey = await hkdfExpand(contentPrk, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(contentPrk, encoder.encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', contentKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const plaintext = concatBytes(encoder.encode(JSON.stringify(payload)), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    aesKey,
    plaintext,
  ));

  const recordSize = new Uint8Array([0, 0, 16, 0]);
  const body = concatBytes(salt, recordSize, new Uint8Array([serverPublicKey.length]), serverPublicKey, ciphertext);
  const jwt = await vapidToken(endpoint, config, nowMs);
  return {
    endpoint,
    headers: {
      Authorization: `vapid t=${jwt}, k=${config.publicKey}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '60',
      Urgency: 'high',
    },
    body,
  };
}

export async function sendWebPushNotification(
  subscription: WebPushSubscription,
  payload: Record<string, unknown>,
  config: WebPushConfig,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; expired: boolean }> {
  const request = await buildWebPushRequest(subscription, payload, config);
  const response = await fetcher(request.endpoint, {
    method: 'POST',
    headers: request.headers,
    body: request.body,
  });
  return {
    ok: response.status === 201 || response.status === 202,
    status: response.status,
    expired: response.status === 404 || response.status === 410,
  };
}
