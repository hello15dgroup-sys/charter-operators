/**
 * Cloudflare Workers-safe cryptographic primitives for OCC authentication.
 * No Node built-ins, synchronous crypto, filesystem access, or module-scope randomness.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function asBufferSource(value: Uint8Array): ArrayBuffer { const copy = new Uint8Array(value.byteLength); copy.set(value); return copy.buffer as ArrayBuffer; }

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error('Invalid hex value');
  return Uint8Array.from(hex.match(/.{2}/g) || [], (b) => parseInt(b, 16));
}
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}
export function randomToken(length = 32): string {
  return base64UrlEncode(randomBytes(length));
}
export function randomNumericCode(digits = 6): string {
  if (!Number.isInteger(digits) || digits < 4 || digits > 9) {
    throw new Error('Numeric code length must be between 4 and 9 digits.');
  }
  const mod = 10 ** digits;
  const maxValid = Math.floor(0x100000000 / mod) * mod;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < maxValid) {
      return String(buf[0] % mod).padStart(digits, '0');
    }
  }
}
export async function sha256Hex(value: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}
const DEFAULT_PBKDF2_ITERATIONS = 100000;
const ALLOWED_PBKDF2_ITERATIONS = new Set([100000, 310000]);

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12 || password.length > 1024) throw new Error('Password must be 12-1024 characters');
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey('raw', asBufferSource(encoder.encode(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:asBufferSource(salt),iterations:DEFAULT_PBKDF2_ITERATIONS}, key, 256);
  return ['pbkdf2-sha256',String(DEFAULT_PBKDF2_ITERATIONS),bytesToHex(salt),bytesToHex(new Uint8Array(bits))].join('$');
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  try {
    const [scheme, roundsRaw, saltHex, expectedHex, extra] = encoded.split('$');
    const rounds = Number(roundsRaw);
    if (scheme !== 'pbkdf2-sha256' || !Number.isInteger(rounds) || !ALLOWED_PBKDF2_ITERATIONS.has(rounds) || !saltHex || !expectedHex || extra) return false;
    const key = await crypto.subtle.importKey('raw', asBufferSource(encoder.encode(password)), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:asBufferSource(hexToBytes(saltHex)),iterations:rounds},key,256));
    const expected = hexToBytes(expectedHex);
    if (bits.length !== expected.length) return false;
    let diff = 0; for(let i=0;i<bits.length;i++) diff |= bits[i] ^ expected[i];
    return diff === 0;
  } catch { return false; }
}
export async function hmacSha256(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return base64UrlEncode(new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(message))));
}
export async function signSessionPayload(payload: unknown, secret: string): Promise<string> {
  if (!secret || secret.length < 32) throw new Error('OCC_SESSION_SECRET must be configured with at least 32 characters');
  const encoded = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  return encoded + '.' + await hmacSha256(secret,encoded);
}
export async function verifySessionPayload(token: string, secret: string): Promise<Record<string, unknown> | null> {
  try {
    if (!secret || secret.length < 32) return null;
    const [encoded, signature, extra] = token.split('.');
    if (!encoded || !signature || extra) return null;
    const expected = await hmacSha256(secret,encoded);
    const a=encoder.encode(signature), b=encoder.encode(expected);
    if(a.length!==b.length) return null;
    let diff=0; for(let i=0;i<a.length;i++) diff|=a[i]^b[i];
    if(diff!==0) return null;
    const payload=JSON.parse(decoder.decode(base64UrlDecode(encoded)));
    if(!payload || typeof payload!=='object' || typeof payload.exp!=='number' || payload.exp<=Date.now()) return null;
    return payload;
  } catch { return null; }
}
const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function generateTotpSecret(length=20): string {
  const data=randomBytes(length); let bits=0,value=0,out='';
  for(const byte of data){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=B32[(value>>>(bits-5))&31];bits-=5;}}
  if(bits) out+=B32[(value<<(5-bits))&31];
  return out;
}
function decodeBase32(input:string):Uint8Array {
  let bits=0,value=0; const out:number[]=[];
  for(const char of input.toUpperCase().replace(/=+$/,'')){
    const idx=B32.indexOf(char); if(idx<0) throw new Error('Invalid base32 secret');
    value=(value<<5)|idx; bits+=5;
    if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}
  }
  return Uint8Array.from(out);
}
export async function totpAt(secret:string, counter:number):Promise<string>{
  const key=await crypto.subtle.importKey('raw',asBufferSource(decodeBase32(secret)),{name:'HMAC',hash:'SHA-1'},false,['sign']);
  const msg=new Uint8Array(8); let n=BigInt(counter);
  for(let i=7;i>=0;i--){msg[i]=Number(n&255n);n>>=8n;}
  const mac=new Uint8Array(await crypto.subtle.sign('HMAC',key,msg));
  const offset=mac[mac.length-1]&15;
  const binary=((mac[offset]&127)<<24)|(mac[offset+1]<<16)|(mac[offset+2]<<8)|mac[offset+3];
  return String(binary%1_000_000).padStart(6,'0');
}
export async function verifyTotpCounter(secret:string,code:string,now=Date.now(),window=1):Promise<number|null>{
  if(!/^\d{6}$/.test(code)) return null;
  const counter=Math.floor(now/30000);
  for(let drift=-window;drift<=window;drift++){
    const candidate=counter+drift;
    if(candidate>=0 && await totpAt(secret,candidate)===code) return candidate;
  }
  return null;
}
export async function verifyTotp(secret:string,code:string,now=Date.now(),window=1):Promise<boolean>{
  return (await verifyTotpCounter(secret,code,now,window)) !== null;
}
export function totpOtpAuthUri(secret:string,email:string,issuer='15D Wings™ OCC'):string{
  const label=encodeURIComponent(issuer+':'+email);
  return 'otpauth://totp/'+label+'?secret='+secret+'&issuer='+encodeURIComponent(issuer)+'&algorithm=SHA1&digits=6&period=30';
}
