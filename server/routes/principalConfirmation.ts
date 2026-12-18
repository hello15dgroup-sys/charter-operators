import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getSupabaseAdmin, getSupabaseBucket } from '../services/supabase.ts';

export const principalConfirmationRouter = Router();

function reply(res:Response,status:number,body:Record<string,unknown>){
  return res.status(status)
    .set('Cache-Control','no-store, max-age=0')
    .set('Referrer-Policy','no-referrer')
    .set('X-Content-Type-Options','nosniff')
    .json(body);
}

function tokenHash(rawToken:string):string|null {
  const token=String(rawToken||'').trim();
  if(!/^[a-f0-9]{64}$/i.test(token)) return null;
  return createHash('sha256').update(token.toLowerCase()).digest('hex');
}

principalConfirmationRouter.get('/:token',async(req:Request,res:Response)=>{
  const admin=getSupabaseAdmin();
  const hash=tokenHash(String(req.params.token||''));
  if(!admin) return reply(res,503,{success:false,error:'PRINCIPAL_CONFIRMATION_UNAVAILABLE'});
  if(!hash) return reply(res,404,{success:false,error:'INVITATION_NOT_FOUND'});

  try{
    const {data:invite,error:inviteError}=await admin.from('mission_principal_confirmation_invitations')
      .select('id,mission_id,engagement_id,payment_declaration_id,principal_subject_id,status,expires_at')
      .eq('token_hash',hash).maybeSingle();
    if(inviteError) throw inviteError;
    if(!invite) return reply(res,404,{success:false,error:'INVITATION_NOT_FOUND'});
    if(invite.status!=='ISSUED') return reply(res,410,{success:false,error:'INVITATION_NO_LONGER_ACTIVE',status:invite.status});
    if(new Date(invite.expires_at).getTime()<=Date.now()) return reply(res,410,{success:false,error:'INVITATION_EXPIRED'});

    const engagementPromise=invite.engagement_id
      ? admin.from('mission_commercial_engagements')
          .select('id,agreement_type,agreement_version,document_storage_key,document_sha256,external_agreement_reference,terms_snapshot,signed_at,effective_from,effective_until,status,principal_confirmation_status,signatory_authority_status')
          .eq('id',invite.engagement_id).eq('mission_id',invite.mission_id).maybeSingle()
      : Promise.resolve({data:null,error:null});
    const declarationPromise=invite.payment_declaration_id
      ? admin.from('mission_payment_declarations')
          .select('id,expected_payer_subject_id,expected_remitter_subject_id,expected_recipient_subject_id,funding_method,payer_relationship,third_party_reason,collection_channel,expected_amount,currency_code,declaration_status')
          .eq('id',invite.payment_declaration_id).eq('mission_id',invite.mission_id).maybeSingle()
      : Promise.resolve({data:null,error:null});
    const [engagementQ,declarationQ,principalQ]=await Promise.all([
      engagementPromise,declarationPromise,
      admin.from('identity_subjects').select('id,canonical_name,subject_kind').eq('id',invite.principal_subject_id).maybeSingle(),
    ]);
    if(engagementQ.error) throw engagementQ.error;
    if(declarationQ.error) throw declarationQ.error;
    if(principalQ.error) throw principalQ.error;
    if(invite.engagement_id&&!engagementQ.data) return reply(res,409,{success:false,error:'ENGAGEMENT_NO_LONGER_AVAILABLE'});
    if(invite.payment_declaration_id&&!declarationQ.data) return reply(res,409,{success:false,error:'PAYMENT_DECLARATION_NO_LONGER_AVAILABLE'});
    if(!principalQ.data) return reply(res,409,{success:false,error:'PRINCIPAL_IDENTITY_UNAVAILABLE'});

    let agreementDownloadUrl:string|null=null;
    if(engagementQ.data){
      const key=String(engagementQ.data.document_storage_key||'');
      if(!key) return reply(res,409,{success:false,error:'AGREEMENT_DOCUMENT_UNAVAILABLE'});
      const {data:signed,error:signedError}=await admin.storage.from(getSupabaseBucket()).createSignedUrl(key,600);
      if(signedError||!signed?.signedUrl) return reply(res,503,{success:false,error:'AGREEMENT_DOCUMENT_TEMPORARILY_UNAVAILABLE'});
      agreementDownloadUrl=signed.signedUrl;
    }

    const subjectIds=[declarationQ.data?.expected_payer_subject_id,declarationQ.data?.expected_remitter_subject_id,declarationQ.data?.expected_recipient_subject_id]
      .filter((value):value is string=>Boolean(value));
    const subjectLookup=subjectIds.length
      ? await admin.from('identity_subjects').select('id,canonical_name,subject_kind').in('id',[...new Set(subjectIds)])
      : {data:[],error:null};
    if(subjectLookup.error) throw subjectLookup.error;
    const subjectNames=new Map((subjectLookup.data||[]).map(item=>[item.id,item.canonical_name] as const));

    return reply(res,200,{
      success:true,
      invitation:{id:invite.id,mission_id:invite.mission_id,expires_at:invite.expires_at},
      principal:{canonical_name:principalQ.data.canonical_name,subject_kind:principalQ.data.subject_kind},
      engagement:engagementQ.data?{
        agreement_type:engagementQ.data.agreement_type,
        agreement_version:engagementQ.data.agreement_version,
        document_sha256:engagementQ.data.document_sha256,
        external_agreement_reference:engagementQ.data.external_agreement_reference,
        terms:engagementQ.data.terms_snapshot,
        signed_at:engagementQ.data.signed_at,
        effective_from:engagementQ.data.effective_from,
        effective_until:engagementQ.data.effective_until,
        download_url:agreementDownloadUrl,
      }:null,
      payment_declaration:declarationQ.data?{
        funding_method:declarationQ.data.funding_method,
        payer_name:subjectNames.get(declarationQ.data.expected_payer_subject_id)||null,
        remitter_name:declarationQ.data.expected_remitter_subject_id?subjectNames.get(declarationQ.data.expected_remitter_subject_id)||null:null,
        recipient_name:declarationQ.data.expected_recipient_subject_id?subjectNames.get(declarationQ.data.expected_recipient_subject_id)||null:null,
        payer_relationship:declarationQ.data.payer_relationship,
        third_party_reason:declarationQ.data.third_party_reason,
        collection_channel:declarationQ.data.collection_channel,
        expected_amount:declarationQ.data.expected_amount,
        currency_code:declarationQ.data.currency_code,
      }:null,
      actions:{confirm:'CONFIRM',dispute:'DISPUTE'},
    });
  }catch(error){
    console.error('[Principal Confirmation] Invitation lookup failed.',error);
    return reply(res,503,{success:false,error:'PRINCIPAL_CONFIRMATION_LOOKUP_FAILED'});
  }
});

principalConfirmationRouter.post('/:token/decision',async(req:Request,res:Response)=>{
  const admin=getSupabaseAdmin();
  const hash=tokenHash(String(req.params.token||''));
  if(!admin) return reply(res,503,{success:false,error:'PRINCIPAL_CONFIRMATION_UNAVAILABLE'});
  if(!hash) return reply(res,404,{success:false,error:'INVITATION_NOT_FOUND'});
  const decision=String(req.body?.decision||'').trim().toUpperCase();
  if(!['CONFIRM','DISPUTE'].includes(decision)) return reply(res,400,{success:false,error:'INVALID_CONFIRMATION_DECISION'});

  try{
    const {data:invite,error:inviteError}=await admin.from('mission_principal_confirmation_invitations')
      .select('id,engagement_id,payment_declaration_id,status,expires_at')
      .eq('token_hash',hash).maybeSingle();
    if(inviteError) throw inviteError;
    if(!invite) return reply(res,404,{success:false,error:'INVITATION_NOT_FOUND'});
    if(invite.status!=='ISSUED') return reply(res,410,{success:false,error:'INVITATION_NO_LONGER_ACTIVE',status:invite.status});
    if(new Date(invite.expires_at).getTime()<=Date.now()) return reply(res,410,{success:false,error:'INVITATION_EXPIRED'});
    if(decision==='CONFIRM'&&invite.engagement_id&&req.body?.acknowledge_engagement_terms!==true){
      return reply(res,400,{success:false,error:'ENGAGEMENT_ACKNOWLEDGEMENT_REQUIRED'});
    }
    if(decision==='CONFIRM'&&invite.payment_declaration_id&&req.body?.acknowledge_payment_declaration!==true){
      return reply(res,400,{success:false,error:'PAYMENT_DECLARATION_ACKNOWLEDGEMENT_REQUIRED'});
    }

    const {data,error:decisionError}=await admin.rpc('consume_mission_principal_confirmation_invitation',{
      p_token_hash:hash,p_decision:decision,
    });
    if(decisionError){
      const message=String(decisionError.message||'');
      const code=message.includes('ALREADY_USED')?'INVITATION_ALREADY_USED':
        message.includes('NOT_FOUND')?'INVITATION_NOT_FOUND':'PRINCIPAL_CONFIRMATION_FAILED';
      return reply(res,code==='INVITATION_NOT_FOUND'?404:409,{success:false,error:code});
    }
    if(data?.status==='EXPIRED') return reply(res,410,{success:false,error:'MISSION_TERMS_CHANGED_AFTER_INVITATION'});
    return reply(res,200,{success:true,confirmation:data});
  }catch(error){
    console.error('[Principal Confirmation] Decision could not be recorded.',error);
    return reply(res,503,{success:false,error:'PRINCIPAL_CONFIRMATION_DECISION_UNAVAILABLE'});
  }
});
