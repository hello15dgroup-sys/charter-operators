import { store } from '../store.ts';
import { getSupabaseAdmin } from './supabase.ts';
import { generateTotpSecret, sha256Hex, totpOtpAuthUri, verifyTotpCounter } from './workerCrypto.ts';

const encoder = new TextEncoder();
function asBufferSource(value: Uint8Array): ArrayBuffer { const copy = new Uint8Array(value.byteLength); copy.set(value); return copy.buffer as ArrayBuffer; }
function decodeKey(raw: string): Uint8Array {
  const value = raw.trim();
  if (/^[a-f0-9]{64}$/i.test(value)) return Uint8Array.from(value.match(/.{2}/g)!, x => parseInt(x,16));
  const normalized=value.replace(/-/g,'+').replace(/_/g,'/');
  const binary=atob(normalized+'='.repeat((4-normalized.length%4)%4));
  const bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
  if(bytes.length!==32) throw new Error('OCC_MFA_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64url).');
  return bytes;
}

export function isMfaKeyConfigured(): boolean {
  try {
    return decodeKey(process.env.OCC_MFA_ENCRYPTION_KEY || '').length === 32;
  } catch {
    return false;
  }
}
async function encryptSecret(secret:string):Promise<string>{
  const raw=decodeKey(process.env.OCC_MFA_ENCRYPTION_KEY||'');
  const key=await crypto.subtle.importKey('raw',asBufferSource(raw),'AES-GCM',false,['encrypt']);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv:asBufferSource(iv)},key,asBufferSource(encoder.encode(secret)));
  const all=new Uint8Array(iv.length+cipher.byteLength); all.set(iv); all.set(new Uint8Array(cipher),iv.length);
  let binary=''; for(const b of all) binary+=String.fromCharCode(b);
  return btoa(binary);
}
async function decryptSecret(value:string):Promise<string>{
  const raw=decodeKey(process.env.OCC_MFA_ENCRYPTION_KEY||'');
  const key=await crypto.subtle.importKey('raw',asBufferSource(raw),'AES-GCM',false,['decrypt']);
  const binary=atob(value); const all=Uint8Array.from(binary,c=>c.charCodeAt(0));
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:asBufferSource(all.slice(0,12))},key,asBufferSource(all.slice(12)));
  return new TextDecoder().decode(plain);
}
function getClient(){
  const client=getSupabaseAdmin();
  if(!client) throw new Error('Supabase service-role connection is required for MFA.');
  return client;
}
export async function getMfaEnabled(userId:string):Promise<boolean>{
  const {data,error}=await getClient().from('occ_auth_credentials').select('mfa_enabled').eq('user_id',userId).maybeSingle();
  if(error) throw new Error('MFA status lookup failed: '+error.message);
  return Boolean(data?.mfa_enabled);
}
export async function beginMfaEnrollment(userId:string,email:string){
  const client=getClient();
  const {data,error}=await client.from('occ_auth_credentials').select('mfa_enabled').eq('user_id',userId).maybeSingle();
  if(error) throw new Error(error.message);
  if(data?.mfa_enabled) throw new Error('MFA is already enabled. Verify the current factor before replacing it.');
  const secret=generateTotpSecret();
  const encrypted=await encryptSecret(secret);
  const {error:upsertError}=await client.from('occ_auth_credentials').upsert({
    user_id:userId,mfa_pending_secret_ciphertext:encrypted,updated_at:new Date().toISOString()
  },{onConflict:'user_id'});
  if(upsertError) throw new Error('Could not save MFA enrollment: '+upsertError.message);
  return {secret,otpauth_uri:totpOtpAuthUri(secret,email)};
}
export async function confirmMfaEnrollment(userId:string,code:string){
  const client=getClient();
  const {data,error}=await client.from('occ_auth_credentials').select('mfa_pending_secret_ciphertext').eq('user_id',userId).maybeSingle();
  if(error||!data?.mfa_pending_secret_ciphertext) throw new Error('No pending MFA enrollment was found.');
  const secret=await decryptSecret(data.mfa_pending_secret_ciphertext);
  const counter=await verifyTotpCounter(secret,code);
  if(counter===null) throw new Error('Authenticator code is invalid or expired.');
  const recoveryCodes=Array.from({length:10},()=> {
    const bytes=crypto.getRandomValues(new Uint8Array(10));
    return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('').toUpperCase();
  });
  const hashes=await Promise.all(recoveryCodes.map(sha256Hex));
  const {data:activated,error:updateError}=await client.from('occ_auth_credentials').update({
    mfa_enabled:true,mfa_secret_ciphertext:data.mfa_pending_secret_ciphertext,
    mfa_pending_secret_ciphertext:null,mfa_enrolled_at:new Date().toISOString(),
    recovery_code_hashes:hashes,last_totp_counter:counter,
    updated_at:new Date().toISOString()
  }).eq('user_id',userId).eq('mfa_enabled',false).select('user_id').maybeSingle();
  if(updateError) throw new Error('Could not activate MFA: '+updateError.message);
  if(!activated) throw new Error('MFA enrollment was changed concurrently. Start enrollment again.');
  await client.from('operator_users').update({mfa_enabled:true}).eq('id',userId);
  const memUser = store.users.find((u)=>u.id===userId);
  if(memUser) memUser.mfa_enabled = true;
  return {enabled:true,recovery_codes:recoveryCodes};
}
export async function verifyMfaCode(userId:string,code:string):Promise<boolean>{
  const client=getClient();
  const {data,error}=await client.from('occ_auth_credentials')
    .select('mfa_enabled,mfa_secret_ciphertext,recovery_code_hashes,last_totp_counter,mfa_locked_until')
    .eq('user_id',userId).maybeSingle();
  if(error) throw new Error('MFA verification lookup failed: '+error.message);
  if(!data?.mfa_enabled) return false;
  if(data.mfa_locked_until && new Date(data.mfa_locked_until).getTime()>Date.now()) return false;
  const recoveryHashes=(data.recovery_code_hashes||[]) as string[];
  const recoveryHash=await sha256Hex(code.trim().toUpperCase());
  if(recoveryHashes.includes(recoveryHash)){
    const {data:consumed,error:consumeError}=await client.rpc('occ_consume_recovery_code',{p_user_id:userId,p_code_hash:recoveryHash});
    if(consumeError) throw new Error('Recovery code validation failed.');
    return consumed===true;
  }
  const secret=await decryptSecret(data.mfa_secret_ciphertext);
  const counter=await verifyTotpCounter(secret,code);
  if(counter===null) {
    await client.rpc('occ_record_mfa_failure',{p_user_id:userId});
    return false;
  }
  const {data:accepted,error:counterError}=await client.rpc('occ_consume_totp_counter',{p_user_id:userId,p_counter:counter});
  if(counterError) throw new Error('TOTP replay protection check failed.');
  return accepted===true;
}

export async function disableMfa(userId:string,code:string):Promise<void>{
  if(!await verifyMfaCode(userId,code)) throw new Error('Authenticator or recovery code is invalid or already used.');
  const client = getClient();
  const {error}=await client.from('occ_auth_credentials').update({
    mfa_enabled:false,mfa_secret_ciphertext:null,mfa_pending_secret_ciphertext:null,
    recovery_code_hashes:[],mfa_enrolled_at:null,last_totp_counter:-1,updated_at:new Date().toISOString()
  }).eq('user_id',userId);
  if(error) throw new Error('Could not disable MFA: '+error.message);
  await client.from('operator_users').update({mfa_enabled:false}).eq('id',userId);
  const memUser = store.users.find((u)=>u.id===userId);
  if(memUser) memUser.mfa_enabled = false;
}
