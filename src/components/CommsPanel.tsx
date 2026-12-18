import { useCallback, useEffect, useRef, useState } from 'react';
import './comms.css';
import { ArrowLeft, Camera, CameraOff, FileText, Maximize2, Mic, MicOff, MonitorUp, Paperclip, Phone, PhoneOff, Send, Video, X } from 'lucide-react';

type Props = {
  conversationId: string;
  token: string;
  title: string;
  subtitle: string;
  canVoice: boolean;
  canVideo: boolean;
  canScreenShare: boolean;
  onBack: () => void;
  apiBase?: string;
};
type Message = {
  seq:number; id:string; user_id:string; actor_type:string; actor_id:string; body:string; created_at:string;
  attachments?:Array<{id:string;filename:string;content_type:string;size:number;created_at:string}>;
};
function richText(value:string) {
  const parts=value.split(/(\*\*[^*]+\*\*|\*[^*]+\*|__[^_]+__|_[^_]+_|\x60[^\x60]+\x60)/g);
  return parts.map((part,index)=>{
    if(part.startsWith("**")&&part.endsWith("**"))return <strong key={index}>{part.slice(2,-2)}</strong>;
    if(part.startsWith("*")&&part.endsWith("*"))return <strong key={index}>{part.slice(1,-1)}</strong>;
    if(part.startsWith("__")&&part.endsWith("__"))return <em key={index}>{part.slice(2,-2)}</em>;
    if(part.startsWith("_")&&part.endsWith("_"))return <em key={index}>{part.slice(1,-1)}</em>;
    if(part.startsWith("`")&&part.endsWith("`"))return <code key={index}>{part.slice(1,-1)}</code>;
    return <span key={index}>{part}</span>;
  });
}
type Publication = { id:string; session_id:string; track_name:string; kind:string; actor_id:string };

async function waitForIce(pc:RTCPeerConnection) {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>(resolve => {
    const timeout=window.setTimeout(()=>{pc.removeEventListener('icegatheringstatechange',check);resolve();},8000);
    const check=()=>{if(pc.iceGatheringState==='complete'){window.clearTimeout(timeout);pc.removeEventListener('icegatheringstatechange',check);resolve();}};
    pc.addEventListener('icegatheringstatechange',check);
  });
}
export function CommsPanel({conversationId,token,title,subtitle,canVoice,canVideo,canScreenShare,onBack,apiBase='/v1/operator/comms'}:Props) {
  const [messages,setMessages]=useState<Message[]>([]);
  const [draft,setDraft]=useState('');
  const [selectedFile,setSelectedFile]=useState<File|null>(null);
  const [uploadingFile,setUploadingFile]=useState(false);
  const fileInputRef=useRef<HTMLInputElement|null>(null);
  const [connected,setConnected]=useState(false);
  const [error,setError]=useState('');
  const [callId,setCallId]=useState('');
  const [callMode,setCallMode]=useState<'audio'|'video'|null>(null);
  const [incomingCall,setIncomingCall]=useState<{id:string;mode:'audio'|'video'}|null>(null);
  const [muted,setMuted]=useState(false);
  const [cameraOff,setCameraOff]=useState(true);
  const [screenSharing,setScreenSharing]=useState(false);
  const [portrait,setPortrait]=useState(false);
  const [remoteStream,setRemoteStream]=useState<MediaStream|null>(null);
  const [localStream,setLocalStream]=useState<MediaStream|null>(null);
  const [callBusy,setCallBusy]=useState(false);
  const socketRef=useRef<WebSocket|null>(null);
  const activeCallRef=useRef('');
  const pcRef=useRef<RTCPeerConnection|null>(null);
  const sessionRef=useRef('');
  const queueRef=useRef<Promise<void>>(Promise.resolve());
  const subscribedRef=useRef<Set<string>>(new Set());
  const tokenRef=useRef(token);
  const api=useCallback(async(path:string,init:RequestInit={})=>{
    const headers=new Headers(init.headers);headers.set('Authorization',`Bearer ${tokenRef.current}`);
    if(init.body && !(init.body instanceof FormData))headers.set('Content-Type','application/json');
    const response=await fetch(`${apiBase}${path}`,{...init,headers});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data?.error?.message||data?.message||`Request failed (${response.status})`);
    return data;
  },[apiBase]);
  const enqueue=useCallback(<T,>(task:()=>Promise<T>):Promise<T>=>{
    const next=queueRef.current.then(task,task);
    queueRef.current=next.then(()=>undefined,()=>undefined);
    return next;
  },[]);
  const connectSocket=useCallback(async()=>{
    const ticket=await api('/socket-ticket',{method:'POST',body:JSON.stringify({conversation_id:conversationId})});
    const scheme=window.location.protocol==='https:'?'wss:':'ws:';
    const ws=new WebSocket(`${scheme}//${window.location.host}${apiBase}/conversations/${conversationId}/socket?ticket=${encodeURIComponent(ticket.ticket)}`);
    socketRef.current=ws;
    ws.onopen=()=>setConnected(true);
    ws.onclose=()=>setConnected(false);
    ws.onerror=()=>setError('Live connection interrupted. Reopen the conversation to reconnect.');
    ws.onmessage=event=>{
      try{
        const payload=JSON.parse(event.data);
        if(payload.type==='MESSAGE')setMessages(old=>old.some(m=>m.id===payload.message.id)?old:[...old,payload.message]);
        if(payload.type==='EVENT'){
          const e=payload.event;
          if(e.type==='CALL_STARTED'&&e.call_id!==activeCallRef.current)setIncomingCall({id:e.call_id,mode:e.mode});
          if(e.type==='CALL_PARTICIPANT_JOINED'&&e.call_id===activeCallRef.current)void refreshPublications(e.call_id);
          if(e.type==='CALL_PUBLICATIONS_UPDATED'&&e.call_id===activeCallRef.current)void refreshPublications(e.call_id);
          if(e.type==='CALL_PARTICIPANT_LEFT'&&e.call_id===activeCallRef.current)void refreshPublications(e.call_id);
        }
      }catch{/* Ignore malformed live events. */}
    };
  },[api,apiBase,conversationId]);
  useEffect(()=>{
    tokenRef.current=token;
    let active=true;
    void api(`/conversations/${conversationId}/messages?limit=60`).then(r=>{if(active)setMessages(r.messages||[]);}).catch(e=>{if(active)setError(e.message);});
    void connectSocket().catch(e=>{if(active)setError(e.message);});
    return()=>{active=false;socketRef.current?.close();socketRef.current=null;};
  },[api,connectSocket,conversationId,token]);
  const sendMessage=async()=>{
    const text=draft.trim();if(!text)return;
    const ws=socketRef.current;
    if(!ws||ws.readyState!==WebSocket.OPEN){setError('Live connection is not ready.');return;}
    ws.send(JSON.stringify({type:'message',client_message_id:crypto.randomUUID(),text}));
    setDraft('');
  };
  const uploadAttachment=async()=>{
    if(!selectedFile)return;
    if(selectedFile.size>20*1024*1024){setError('Attachments must be 20 MB or smaller.');return;}
    setUploadingFile(true);setError('');
    try{
      const form=new FormData();form.append('file',selectedFile);
      const caption=draft.trim();if(caption)form.append('caption',caption);
      const result=await api(`/conversations/${conversationId}/attachments`,{method:'POST',body:form});
      if(result.message)setMessages(old=>old.some(m=>m.id===result.message.id)?old:[...old,result.message]);
      setSelectedFile(null);setDraft('');
      if(fileInputRef.current)fileInputRef.current.value='';
    }catch(e){setError(e instanceof Error?e.message:'Attachment upload failed.');}
    finally{setUploadingFile(false);}
  };
  const downloadAttachment=async(attachmentId:string,filename:string)=>{
    try{
      const response=await fetch(`${apiBase}/conversations/${conversationId}/attachments/${attachmentId}`,{
        headers:{Authorization:`Bearer ${tokenRef.current}`}
      });
      if(!response.ok)throw new Error('Attachment download is unavailable.');
      const blob=await response.blob();const objectUrl=URL.createObjectURL(blob);
      const link=document.createElement('a');link.href=objectUrl;link.download=filename;link.click();
      window.setTimeout(()=>URL.revokeObjectURL(objectUrl),1000);
    }catch(e){setError(e instanceof Error?e.message:'Attachment download failed.');}
  };
  async function refreshPublications(id:string){
    if(!id||!sessionRef.current)return;
    try{
      const result=await api(`/calls/${id}/publications`);
      const fresh=(result.publications||[]) as Publication[];
      const pending=fresh.filter(p=>p.session_id!==sessionRef.current&&!subscribedRef.current.has(p.id));
      if(!pending.length)return;
      await enqueue(async()=>{
        const pc=pcRef.current;if(!pc)return;
        const data=await api(`/calls/${id}/subscribe`,{method:'POST',body:JSON.stringify({session_id:sessionRef.current,publication_ids:pending.map(p=>p.id)})});
        if(data.sessionDescription?.type==='offer'){
          await pc.setRemoteDescription(data.sessionDescription);
          const answer=await pc.createAnswer();await pc.setLocalDescription(answer);await waitForIce(pc);
          await api(`/calls/${id}/renegotiate`,{method:'PUT',body:JSON.stringify({session_id:sessionRef.current,sessionDescription:pc.localDescription})});
        }
        pending.forEach(p=>subscribedRef.current.add(p.id));
      });
    }catch(e){setError(e instanceof Error?e.message:'Unable to subscribe to call media.');}
  }
  const joinCall=async(id:string,mode:'audio'|'video')=>{
    activeCallRef.current=id;setCallBusy(true);setError('');
    try{
      const joined=await api(`/calls/${id}/join`,{method:'POST',body:JSON.stringify({})});
      const pc=new RTCPeerConnection();pcRef.current=pc;sessionRef.current=joined.session_id;
      pc.ontrack=event=>setRemoteStream(event.streams[0]||new MediaStream([event.track]));
      pc.onconnectionstatechange=()=>{if(pc.connectionState==='failed')setError('Media connection failed. Check network access and retry the call.');};
      const local=new MediaStream();setLocalStream(local);
      try{
        const media=await navigator.mediaDevices.getUserMedia({audio:canVoice,video:mode==='video'&&canVideo});
        media.getTracks().forEach(track=>{local.addTrack(track);pc.addTrack(track,local);});
        setMuted(!media.getAudioTracks().length);setCameraOff(!media.getVideoTracks().length);
      }catch{setMuted(true);setCameraOff(true);}
      const senders=pc.getSenders().filter(s=>s.track);
      if(senders.length){
        const offer=await pc.createOffer();await pc.setLocalDescription(offer);await waitForIce(pc);
        const tracks=senders.map(sender=>{
          const transceiver=pc.getTransceivers().find(t=>t.sender===sender);
          const name=sender.track?.kind==='audio'?'microphone':'camera';
          return {location:'local',mid:transceiver?.mid,trackName:name};
        }).filter(t=>t.mid);
        const published=await api(`/calls/${id}/publish`,{method:'POST',body:JSON.stringify({session_id:sessionRef.current,sessionDescription:pc.localDescription,tracks})});
        if(published.sessionDescription)await pc.setRemoteDescription(published.sessionDescription);
      }
      setCallId(id);setCallMode(mode);setIncomingCall(null);
      await refreshPublications(id);
    }catch(e){setError(e instanceof Error?e.message:'Unable to join the call.');}
    finally{setCallBusy(false);}
  };
  const startCall=async(mode:'audio'|'video')=>{
    setCallBusy(true);setError('');
    try{
      const result=await api(`/conversations/${conversationId}/calls`,{method:'POST',body:JSON.stringify({mode})});
      activeCallRef.current=result.call_id;
      await joinCall(result.call_id,mode);
    }catch(e){setError(e instanceof Error?e.message:'Unable to start the call.');}
    finally{setCallBusy(false);}
  };
  const toggleMute=()=>{const next=!muted;localStream?.getAudioTracks().forEach(t=>t.enabled=!next);setMuted(next);};
  const toggleCamera=()=>{const next=!cameraOff;localStream?.getVideoTracks().forEach(t=>t.enabled=!next);setCameraOff(next);};
  const shareScreen=async()=>{
    if(!canScreenShare||!pcRef.current||!callId)return;
    try{
      if(!navigator.mediaDevices.getDisplayMedia)throw new Error('Screen sharing is not supported in this browser or device.');
      const display=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
      const track=display.getVideoTracks()[0];if(!track)return;
      const pc=pcRef.current;const sender=pc.addTrack(track,display);
      await enqueue(async()=>{
        const offer=await pc.createOffer();await pc.setLocalDescription(offer);await waitForIce(pc);
        const transceiver=pc.getTransceivers().find(t=>t.sender===sender);
        const result=await api(`/calls/${callId}/publish`,{method:'POST',body:JSON.stringify({session_id:sessionRef.current,sessionDescription:pc.localDescription,tracks:[{location:'local',mid:transceiver?.mid,trackName:'screen'}]})});
        if(result.sessionDescription)await pc.setRemoteDescription(result.sessionDescription);
      });
      setScreenSharing(true);
      track.onended=()=>{setScreenSharing(false);void api(`/calls/${callId}/unpublish`,{method:'POST',body:JSON.stringify({session_id:sessionRef.current,track_name:'screen'})}).catch(e=>setError(e.message));};
    }catch(e){setError(e instanceof Error?e.message:'Unable to share screen.');}
  };
  const hangup=async()=>{
    const id=callId;
    try{if(id)await api(`/calls/${id}/leave`,{method:'POST',body:JSON.stringify({})});}catch(e){setError(e instanceof Error?e.message:'Unable to close call cleanly.');}
    activeCallRef.current='';setIncomingCall(null);
    activeCallRef.current='';setIncomingCall(null);
    pcRef.current?.getSenders().forEach(s=>s.track?.stop());pcRef.current?.close();pcRef.current=null;
    localStream?.getTracks().forEach(t=>t.stop());setLocalStream(null);setRemoteStream(null);
    sessionRef.current='';subscribedRef.current.clear();setCallId('');setCallMode(null);setScreenSharing(false);setMuted(false);setCameraOff(true);
  };
  return <section className="comms-panel">
    <header className="comms-panel-head"><button className="comms-back" onClick={onBack}><ArrowLeft size={16}/> Conversations</button><div className="comms-conversation-title"><strong>{title}</strong><span>{subtitle}</span></div><span className={`comms-connection ${connected?'is-connected':''}`}>{connected?'LIVE':'CONNECTING'}</span></header>
    {callId&&<div className="comms-call">
      <div className={`comms-video-stage ${portrait?'portrait':''}`}>
        {remoteStream?<video className="comms-remote-video" autoPlay playsInline ref={el=>{if(el)el.srcObject=remoteStream;}}/>:<div className="comms-video-empty"><Video size={24}/><span>Waiting for the other participant…</span></div>}
        {localStream&&<video className="comms-local-video" muted autoPlay playsInline ref={el=>{if(el)el.srcObject=localStream;}}/>}
        <div className="comms-stage-label">{callMode==='video'?'VIDEO CALL':'VOICE CALL'}</div>
      </div>
      <div className="comms-call-controls">
        <button className={muted?'call-control muted':'call-control'} onClick={toggleMute} title={muted?'Unmute microphone':'Mute microphone'}>{muted?<MicOff size={17}/>:<Mic size={17}/>}</button>
        {callMode==='video'&&<button className={cameraOff?'call-control muted':'call-control'} onClick={toggleCamera} title={cameraOff?'Turn camera on':'Turn camera off'}>{cameraOff?<CameraOff size={17}/>:<Camera size={17}/>}</button>}
        {callMode==='video'&&canScreenShare&&<button className={screenSharing?'call-control active':'call-control'} onClick={()=>void shareScreen()} title="Share screen"><MonitorUp size={17}/></button>}
        {callMode==='video'&&<button className="call-control" onClick={()=>setPortrait(v=>!v)} title="Change video orientation"><Maximize2 size={17}/></button>}
        <button className="call-control hangup" onClick={()=>void hangup()} title="End call"><PhoneOff size={17}/></button>
      </div>
    </div>}
    {incomingCall&&!callId&&<div className="comms-incoming"><div><strong>Incoming {incomingCall.mode} call</strong><span>Another participant has started a call in this conversation.</span></div><button disabled={callBusy} onClick={()=>void joinCall(incomingCall.id,incomingCall.mode)}><Phone size={15}/> Join</button></div>}
    {!callId&&<div className="comms-toolbar"><span>{canVoice?'Calls available':'Calls not enabled for this account'}</span><div>{canVoice&&<button disabled={callBusy} onClick={()=>void startCall('audio')}><Phone size={15}/> Audio</button>}{canVideo&&<button disabled={callBusy} onClick={()=>void startCall('video')}><Video size={15}/> Video</button>}</div></div>}
    <div className="comms-messages">
      {messages.length===0?<div className="comms-empty">No messages yet. This is the private conversation for this operational relationship.</div>:messages.map(m=><article key={m.id} className="comms-message"><div><strong>{m.actor_type==='ICC'?'15D ICC':m.actor_type==='PROTOCOL'?'Protocol':m.actor_type==='OCC'?'Operator':'Client'}</strong><time>{new Date(m.created_at).toLocaleString()}</time></div>{m.body&&<p className="comms-message-body">{richText(m.body)}</p>}{(m.attachments||[]).map(a=><button type="button" key={a.id} className="comms-attachment" onClick={()=>void downloadAttachment(a.id,a.filename)}><FileText size={15}/><span>{a.filename}</span><small>{(a.size/1024/1024).toFixed(2)} MB</small></button>)}</article>)}
    </div>
    {error&&<div className="comms-error">{error}<button onClick={()=>setError('')}>Dismiss</button></div>}
    <form className="comms-compose" onSubmit={e=>{e.preventDefault();if(selectedFile)void uploadAttachment();else void sendMessage();}}>
      <input ref={fileInputRef} type="file" className="sr-only" accept="image/jpeg,image/png,image/webp,image/gif,application/pdf,text/plain,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,audio/mpeg,audio/mp4,audio/wav,video/mp4,video/webm" onChange={e=>setSelectedFile(e.target.files?.[0]||null)}/>
      <button type="button" className="comms-attach-button" onClick={()=>fileInputRef.current?.click()} aria-label="Attach a file" disabled={!connected||uploadingFile}><Paperclip size={16}/></button>
      <div className="comms-compose-fields">{selectedFile&&<div className="comms-selected-file"><span>{selectedFile.name} · {(selectedFile.size/1024/1024).toFixed(2)} MB</span><button type="button" onClick={()=>{setSelectedFile(null);if(fileInputRef.current)fileInputRef.current.value='';}} aria-label="Remove attachment"><X size={13}/></button></div>}<input value={draft} onChange={e=>setDraft(e.target.value)} placeholder="Write a message…  *bold*  __italic__" maxLength={8000}/></div>
      <button disabled={(!draft.trim()&&!selectedFile)||!connected||uploadingFile} aria-label={selectedFile?'Send attachment':'Send message'}>{uploadingFile?<span className="comms-uploading">…</span>:<Send size={16}/>}</button>
    </form>
  </section>;
}
