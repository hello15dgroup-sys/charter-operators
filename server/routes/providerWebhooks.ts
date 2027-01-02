import express, { Router, type Request, type Response } from 'express';
import { getSupabaseAdmin } from '../services/supabase.ts';
import { hashDojahPayload, normalizeDojahKycPayload, verifyDojahSignature } from '../services/dojahWebhook.ts';

export const providerWebhookRouter=Router();

function reply(res:Response,status:number,body:Record<string,unknown>){
  return res.status(status).set('Cache-Control','no-store').json(body);
}

providerWebhookRouter.post('/dojah/kyc',express.raw({type:'application/json',limit:'1mb'}),async(req:Request,res:Response)=>{
  const rawBody=Buffer.isBuffer(req.body)?req.body:Buffer.alloc(0);
  if(rawBody.length===0) return reply(res,400,{success:false,error:'WEBHOOK_BODY_REQUIRED'});

  const runtimeEnvironment=String(process.env.DOJAH_ENVIRONMENT||'').trim().toUpperCase();
  if(!['SANDBOX','PRODUCTION'].includes(runtimeEnvironment)) return reply(res,503,{success:false,error:'DOJAH_ENVIRONMENT_NOT_CONFIGURED'});
  const secret=String(process.env.DOJAH_KYC_WEBHOOK_SECRET||'').trim();
  if(!secret) return reply(res,503,{success:false,error:'DOJAH_KYC_WEBHOOK_NOT_CONFIGURED'});
  const signature=String(req.headers['x-dojah-signature']||'');
  if(!verifyDojahSignature(rawBody,signature,secret)) {
    return reply(res,401,{success:false,error:'DOJAH_WEBHOOK_SIGNATURE_INVALID'});
  }

  let payload:unknown;
  try { payload=JSON.parse(rawBody.toString('utf8')); }
  catch { return reply(res,400,{success:false,error:'DOJAH_WEBHOOK_JSON_INVALID'}); }
  if(!payload||typeof payload!=='object'||Array.isArray(payload)) {
    return reply(res,400,{success:false,error:'DOJAH_WEBHOOK_PAYLOAD_INVALID'});
  }
  const body=payload as Record<string,unknown>;
  const referenceId=String(body.reference_id||'').trim();
  if(!referenceId||referenceId.length>128) return reply(res,400,{success:false,error:'DOJAH_REFERENCE_ID_REQUIRED'});

  const normalized=normalizeDojahKycPayload(body);
  const payloadHash=hashDojahPayload(rawBody);
  const providerEventId=referenceId+':'+payloadHash;
  const normalizedPayload={
    reference_id:referenceId,
    verification_status:normalized?.verificationStatus||String(body.verification_status||'').slice(0,40),
    top_level_passed:normalized?.topLevelPassed??null,
    steps:(normalized?.steps||[]).map(step=>({code:step.code,status:step.status})),
  };

  const admin=getSupabaseAdmin();
  if(!admin) return reply(res,503,{success:false,error:'VERIFICATION_DATABASE_UNAVAILABLE'});

  try {
    const {data:provider,error:providerError}=await admin.from('verification_providers')
      .select('id,provider_status,environment,adapter_key').eq('provider_code','DOJAH').maybeSingle();
    if(providerError) throw providerError;
    if(!provider||provider.provider_status!=='ACTIVE'||provider.adapter_key!=='DOJAH_EASYONBOARD') {
      return reply(res,503,{success:false,error:'DOJAH_PROVIDER_NOT_ACTIVE'});
    }
    if(String(provider.environment||'').toUpperCase()!==runtimeEnvironment) {
      return reply(res,503,{success:false,error:'DOJAH_ENVIRONMENT_MISMATCH'});
    }

    const {data:existing,error:existingError}=await admin.from('identity_verification_provider_events')
      .select('id,case_id,processing_status').eq('provider_id',provider.id)
      .eq('provider_event_id',providerEventId).maybeSingle();
    if(existingError) throw existingError;
    if(existing&&['PROCESSED','DUPLICATE','REJECTED'].includes(existing.processing_status)) {
      return reply(res,200,{success:true,replayed:true,processing_status:existing.processing_status});
    }

    const {data:verificationCase,error:caseError}=await admin.from('identity_verification_cases')
      .select('id,status,decision,provider_reference,capability_code,provider_session_reference')
      .eq('provider_id',provider.id).eq('provider_reference',referenceId).maybeSingle();
    if(caseError) throw caseError;

    let eventId=existing?.id||null;
    if(!eventId) {
      const {data:event,error:eventError}=await admin.from('identity_verification_provider_events').insert({
        provider_id:provider.id,provider_event_id:providerEventId,case_id:verificationCase?.id||null,
        event_type:'DOJAH_KYC_WIDGET',payload_hash:payloadHash,signature_verified:true,
        normalized_payload:normalizedPayload,processing_status:verificationCase&&normalized?'RECEIVED':'REJECTED',
        processing_error_code:!verificationCase?'CASE_REFERENCE_NOT_FOUND':!normalized?'UNSUPPORTED_DOJAH_STATUS':null,
      }).select('id').single();
      if(eventError) {
        if(eventError.code==='23505') return reply(res,200,{success:true,replayed:true});
        throw eventError;
      }
      eventId=event.id;
    }

    if(!verificationCase) {
      return reply(res,200,{success:true,accepted:true,processed:false,reason:'CASE_REFERENCE_NOT_FOUND'});
    }
    if(verificationCase.capability_code!=='IDENTITY_DOCUMENT_VERIFICATION'||
       verificationCase.provider_session_reference!=='DOJAH_EASYONBOARD') {
      await admin.from('identity_verification_provider_events').update({
        processing_status:'REJECTED',processing_error_code:'CASE_CAPABILITY_OR_SESSION_MISMATCH',
        processed_at:new Date().toISOString(),
      }).eq('id',eventId);
      return reply(res,200,{success:true,accepted:true,processed:false,reason:'CASE_CAPABILITY_OR_SESSION_MISMATCH'});
    }
    if(!normalized) {
      return reply(res,200,{success:true,accepted:true,processed:false,reason:'UNSUPPORTED_DOJAH_STATUS'});
    }

    const terminalStatuses=['VERIFIED','REJECTED','FAILED','EXPIRED','CANCELLED','REVOKED'];
    if(terminalStatuses.includes(verificationCase.status)) {
      const sameOutcome=verificationCase.status===normalized.status&&verificationCase.decision===normalized.decision;
      await admin.from('identity_verification_provider_events').update({
        processing_status:sameOutcome?'DUPLICATE':'REJECTED',
        processing_error_code:sameOutcome?null:'CASE_ALREADY_TERMINAL',
        processed_at:new Date().toISOString(),
      }).eq('id',eventId);
      return reply(res,200,{success:true,accepted:true,processed:false,reason:sameOutcome?'CASE_ALREADY_DECIDED':'CASE_ALREADY_TERMINAL'});
    }

    // Webhook delivery order is not guaranteed. Never let a late Ongoing
    // notification downgrade a case already moved to Pending Review.
    if(verificationCase.status==='PENDING_REVIEW'&&normalized.status==='IN_PROGRESS'){
      await admin.from('identity_verification_provider_events').update({
        processing_status:'DUPLICATE',processing_error_code:'STALE_NON_TERMINAL_EVENT',
        processed_at:new Date().toISOString(),
      }).eq('id',eventId);
      return reply(res,200,{success:true,accepted:true,processed:false,reason:'STALE_NON_TERMINAL_EVENT'});
    }

    if(normalized.steps.length) {
      const {error:checksError}=await admin.from('identity_verification_checks').upsert(
        normalized.steps.map(step=>({
          case_id:verificationCase.id,check_code:step.code,status:step.status,
          result_code:'DOJAH_EASYONBOARD_STEP',
          result_summary:'Dojah step result: '+step.status.toLowerCase(),
          normalized_result:{status:step.status},evaluated_at:new Date().toISOString(),
        })),
        {onConflict:'case_id,check_code'},
      );
      if(checksError) throw checksError;
    }

    const {error:decisionError}=await admin.rpc('record_identity_verification_decision',{
      p_case_id:verificationCase.id,p_new_status:normalized.status,p_decision:normalized.decision,
      p_risk_level:'UNASSESSED',p_provider_decision_code:normalized.decisionCode,
      p_provider_reference:referenceId,p_expires_at:null,
      p_normalized_result:normalizedPayload,p_actor_type:'PROVIDER',p_actor_id:'DOJAH_KYC_WEBHOOK',
    });
    if(decisionError) {
      await admin.from('identity_verification_provider_events').update({
        processing_status:'FAILED',processing_error_code:'IDENTITY_DECISION_WRITE_FAILED',
        processed_at:new Date().toISOString(),
      }).eq('id',eventId);
      throw decisionError;
    }

    const {error:processedError}=await admin.from('identity_verification_provider_events').update({
      processing_status:'PROCESSED',processing_error_code:null,processed_at:new Date().toISOString(),
    }).eq('id',eventId);
    if(processedError) {
      console.error('[Dojah webhook] Decision committed but event finalisation failed.',{event_id:eventId});
      return reply(res,503,{success:false,error:'DOJAH_EVENT_FINALISATION_FAILED'});
    }
    return reply(res,200,{success:true,processed:true,case_id:verificationCase.id,status:normalized.status,decision:normalized.decision});
  } catch(error) {
    console.error('[Dojah webhook] KYC callback processing failed.',error);
    return reply(res,503,{success:false,error:'DOJAH_WEBHOOK_PROCESSING_FAILED'});
  }
});
