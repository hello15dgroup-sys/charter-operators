import { describe, expect, test } from 'bun:test';
import { buildWebPushRequest } from './webPush.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encode(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function decode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}
async function hmac(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}
async function expand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  let previous = new Uint8Array(0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (let counter = 1; offset < length; counter += 1) {
    previous = await hmac(prk, concat(previous, info, new Uint8Array([counter])));
    const size = Math.min(previous.length, length - offset);
    output.set(previous.subarray(0, size), offset);
    offset += size;
  }
  return output;
}

describe('OMAEP Web Push', () => {
  test('creates an RFC 8291 encrypted record and a verifiable VAPID token', async () => {
    const vapidPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    ) as CryptoKeyPair;
    const vapidPublic = new Uint8Array(await crypto.subtle.exportKey('raw', vapidPair.publicKey));
    const vapidPrivateJwk = await crypto.subtle.exportKey('jwk', vapidPair.privateKey);
    const subscriberPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
    ) as CryptoKeyPair;
    const subscriberPublic = new Uint8Array(await crypto.subtle.exportKey('raw', subscriberPair.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const config = {
      publicKey: encode(vapidPublic),
      privateKey: String(vapidPrivateJwk.d),
      subject: 'mailto:ops@15dwings.com.ng',
    };
    const payload = { mission_id: '15D-TEST01', heartbeat_id: 'hb-test', tail_number: '5N-TEST' };
    const built = await buildWebPushRequest({
      endpoint: 'https://fcm.googleapis.com/send/endpoint',
      p256dh_key: encode(subscriberPublic),
      auth_key: encode(auth),
    }, payload, config, 1_700_000_000_000);

    expect(built.headers['Content-Encoding']).toBe('aes128gcm');
    expect(built.headers.TTL).toBe('60');
    expect(built.body.length).toBeGreaterThan(86 + 16);
    expect(built.body[16]).toBe(0);
    expect(built.body[17]).toBe(0);
    expect(built.body[18]).toBe(16);
    expect(built.body[19]).toBe(0);
    expect(built.body[20]).toBe(65);

    const authorization = built.headers.Authorization;
    const token = authorization.slice('vapid t='.length).split(', k=')[0];
    const [header, claims, signature] = token.split('.');
    const verifyKey = await crypto.subtle.importKey(
      'raw', vapidPublic, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
    );
    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, verifyKey, decode(signature), encoder.encode(header + '.' + claims),
    );
    expect(verified).toBe(true);
    const decodedClaims = JSON.parse(decoder.decode(decode(claims)));
    expect(decodedClaims.aud).toBe('https://fcm.googleapis.com');
    expect(decodedClaims.sub).toBe('mailto:ops@15dwings.com.ng');

    const salt = built.body.subarray(0, 16);
    const serverPublicLength = built.body[20];
    const serverPublic = built.body.subarray(21, 21 + serverPublicLength);
    const ciphertext = built.body.subarray(21 + serverPublicLength);
    const serverKey = await crypto.subtle.importKey(
      'raw', serverPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [],
    );
    const shared = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'ECDH', public: serverKey }, subscriberPair.privateKey, 256,
    ));
    const keyInfo = concat(encoder.encode('WebPush: info\0'), subscriberPublic, serverPublic);
    const authPrk = await hmac(auth, shared);
    const inputKeyMaterial = await expand(authPrk, keyInfo, 32);
    const contentPrk = await hmac(salt, inputKeyMaterial);
    const cek = await expand(contentPrk, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
    const nonce = await expand(contentPrk, encoder.encode('Content-Encoding: nonce\0'), 12);
    const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, ciphertext,
    ));
    expect(plaintext[plaintext.length - 1]).toBe(2);
    expect(JSON.parse(decoder.decode(plaintext.subarray(0, -1)))).toEqual(payload);
  });

  test('rejects malformed subscription keys before attempting network delivery', async () => {
    await expect(buildWebPushRequest({
      endpoint: 'http://push.example.test/endpoint',
      p256dh_key: 'bad',
      auth_key: 'bad',
    }, { body: 'test' }, {
      publicKey: 'bad', privateKey: 'bad', subject: 'mailto:ops@15dwings.com.ng',
    })).rejects.toThrow('PUSH_ENDPOINT_INVALID');
  });
});
