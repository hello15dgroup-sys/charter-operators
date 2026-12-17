import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { getAuthToken } from '../lib/api';
import { CommsPanel } from './CommsPanel';

type Conversation = {
  id:string;
  mission_id:string;
  orm_identity:string;
  channel_type:string;
  membership:{actor_type:string;actor_id:string;can_voice:boolean;can_video:boolean;can_screen_share:boolean};
  operator_directory?:{operator_name?:string|null;responsible_contact?:{name:string;role:string}|null}|null;
};

export function OperatorMissionChat({missionId}:{missionId:string}) {
  const [conversation,setConversation]=useState<Conversation|null>(null);
  const [expanded,setExpanded]=useState(false);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [refreshKey,setRefreshKey]=useState(0);
  const token=getAuthToken();

  useEffect(()=>{
    let active=true;
    if(!token){setError('Your OCC session is no longer available. Sign in again to access mission communications.');setLoading(false);return;}
    setLoading(true);setError('');
    fetch(`/v1/operator/comms/conversations?mission_id=${encodeURIComponent(missionId)}&channel_type=MISSION_ICC_OCC`,{
      headers:{Authorization:`Bearer ${token}`},cache:'no-store'
    }).then(async response=>{
      const result=await response.json();
      if(!response.ok)throw new Error(result?.error?.message||'Mission communications could not be loaded.');
      const item=(result.conversations||[]).find((row:Conversation)=>row.channel_type==='MISSION_ICC_OCC');
      if(active)setConversation(item||null);
    }).catch(cause=>{if(active)setError(cause instanceof Error?cause.message:'Mission communications are unavailable.');})
      .finally(()=>{if(active)setLoading(false);});
    return()=>{active=false;};
  },[missionId,token,refreshKey]);

  if(loading)return <div className="operator-mission-chat-status">Checking secure ICC communications…</div>;
  if(error)return <div className="operator-mission-chat-status is-error">{error}</div>;
  if(!conversation)return <div className="operator-mission-chat-status">ICC mission communications will appear here once the mission channel has been provisioned. <button type="button" className="operator-mission-chat-refresh" onClick={()=>setRefreshKey(value=>value+1)}>Check again</button></div>;
  const contact=conversation.operator_directory?.responsible_contact;
  if(expanded)return <CommsPanel
    conversationId={conversation.id}
    token={token||''}
    title={`ICC · ${missionId}`}
    subtitle={[`ORM ${conversation.orm_identity}`,contact?contact.name:null].filter(Boolean).join(' · ')}
    canVoice={conversation.membership.can_voice}
    canVideo={conversation.membership.can_video}
    canScreenShare={conversation.membership.can_screen_share}
    onBack={()=>setExpanded(false)}
    apiBase="/v1/operator/comms"
  />;
  return <button type="button" className="operator-mission-chat-launch" onClick={()=>setExpanded(true)}>
    <MessageSquare size={16}/>
    <span><strong>ICC mission chat</strong><small>Secure, mission-specific coordination</small></span>
    <span className="operator-mission-chat-live">OPEN</span>
  </button>;
}
