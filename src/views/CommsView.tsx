import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MessageSquare, Send, ShieldCheck, Loader2, RefreshCw } from 'lucide-react';
import { NeoCard, NeoInset } from '../components/NeumorphicPrimitives';

type Conversation = { id:string; channel_type:string; scope_type:string; scope_key:string; status:'ACTIVE'|'SUSPENDED'|'CLOSED' };
type Message = { id:string; seq?:number; actor_type:string; actor_id:string; body:string; created_at:string };

function apiError(data:any,fallback:string):string {
  const code=String(data?.error?.code||data?.code||'').trim();
  const upstreamCode=String(data?.error?.details?.upstream_code||'').trim();
  const message=String(data?.error?.message||data?.message||fallback).trim();
  const diagnostic=[code,upstreamCode].filter(Boolean).join(' → ');
  return diagnostic ? `${diagnostic}: ${message}` : message;
}

export function CommsView({token,ormIdentity}:{token:string;ormIdentity:string}) {
  const [conversation,setConversation]=useState<Conversation|null>(null);
  const [messages,setMessages]=useState<Message[]>([]);
  const [draft,setDraft]=useState('');
  const [loading,setLoading]=useState(true);
  const [connected,setConnected]=useState(false);
  const [error,setError]=useState('');
  const [reloadKey,setReloadKey]=useState(0);
  const [status,setStatus]=useState<'ACTIVE'|'SUSPENDED'|'CLOSED'>('ACTIVE');
  const socketRef=useRef<WebSocket|null>(null);
  const bottomRef=useRef<HTMLDivElement|null>(null);

  useEffect(()=>{
    let active=true;
    const load=async()=>{
      setLoading(true);setError('');
      try{
        if(!token)throw new Error('Your OCC session is unavailable. Sign in again.');
        const response=await fetch('/api/comms/conversations?scope_type=ORM',{headers:{Authorization:'Bearer '+token,'X-15D-ORM-Identity':ormIdentity},cache:'no-store'});
        const data=await response.json().catch(()=>({}));
        if(!response.ok||!data?.success)throw new Error(apiError(data,'Could not load the ORM communications room.'));
        const room=(data.conversations||[]).find((item:Conversation)=>item.scope_type==='ORM'&&item.channel_type==='ORM_DIRECT')||null;
        if(active){
          setConversation(room);
          if(room){
            setStatus(room.status);
            if(room.status!=='ACTIVE')setError(room.status==='CLOSED'?'ICC has permanently discontinued this ORM conversation.':'ICC has suspended this ORM conversation.');
          } else setError('ORM_CHAT_NOT_PROVISIONED: The communications service returned no active room for this verified organisation. Retry; if it persists, check the OCC↔Comms provisioning and ICC ORM membership.');
        }
      }catch(e:any){if(active)setError(e?.message||'Could not load OCC communications.');}
      finally{if(active)setLoading(false);}
    };
    void load();
    return()=>{active=false;};
  },[token,ormIdentity,reloadKey]);

  useEffect(()=>{
    if(!conversation||!token||conversation.status!=='ACTIVE')return;
    let active=true;
    let socket:WebSocket|null=null;
    let reconnectTimer:ReturnType<typeof setTimeout>|null=null;
    let reconnectAttempt=0;
    let reconnectScheduled=false;
    setMessages([]);setError('');setConnected(false);
    const scheduleReconnect=()=>{
      if(!active||reconnectScheduled)return;
      if(reconnectAttempt>=8){setError('Automatic reconnection stopped. Select Reconnect to try again.');return;}
      reconnectScheduled=true;
      const delay=Math.min(1000*Math.pow(2,reconnectAttempt),30000);
      reconnectAttempt+=1;
      setError('Connection interrupted. Reconnecting…');
      reconnectTimer=setTimeout(()=>{reconnectScheduled=false;void connectSocket();},delay);
    };
    const connectSocket=async()=>{
      if(!active)return;
      try{
        const ticketResponse=await fetch('/api/comms/socket-ticket',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','X-15D-ORM-Identity':ormIdentity},body:JSON.stringify({conversation_id:conversation.id})});
        const ticket=await ticketResponse.json().catch(()=>({}));
        if(!ticketResponse.ok||!ticket?.ticket)throw new Error(apiError(ticket,'Could not establish a secure chat connection.'));
        if(!active)return;
        const socketUrl=new URL('/api/comms/conversations/'+conversation.id+'/socket',window.location.origin);
        socketUrl.protocol=socketUrl.protocol==='https:'?'wss:':'ws:';
        socketUrl.searchParams.set('ticket',String(ticket.ticket));
        socketUrl.searchParams.set('orm_identity',ormIdentity || conversation.scope_key);
        socket=new WebSocket(socketUrl.toString());socketRef.current=socket;
        socket.onopen=()=>{if(active){setConnected(true);setError('');reconnectAttempt=0;}};
        socket.onmessage=(event)=>{
          try{
            const packet=JSON.parse(String(event.data));
            if(packet.type==='MESSAGE'&&packet.message)setMessages(old=>old.some(m=>m.id===packet.message.id)?old:[...old,packet.message]);
            if(packet.type==='CONVERSATION_STATUS_CHANGED'&&packet.status!=='ACTIVE'){
              setStatus(packet.status);setConnected(false);setError(packet.status==='CLOSED'?'ICC discontinued this ORM conversation.':'ICC suspended this ORM conversation.');
              active=false;
            }
          }catch{/* Ignore malformed packets. */}
        };
        socket.onerror=()=>{if(active)setError('The secure ORM chat connection was interrupted.');};
        socket.onclose=()=>{if(active){setConnected(false);scheduleReconnect();}};
      }catch(e:any){if(active){setError(e?.message||'Could not connect to ICC.');scheduleReconnect();}}
    };
    const loadHistory=async()=>{
      try{
        const historyResponse=await fetch('/api/comms/conversations/'+conversation.id+'/messages?limit=60',{headers:{Authorization:'Bearer '+token,'X-15D-ORM-Identity':ormIdentity},cache:'no-store'});
        const history=await historyResponse.json().catch(()=>({}));
        if(!historyResponse.ok||!history?.success)throw new Error(apiError(history,'Could not load conversation history.'));
        if(active)setMessages(history.messages||[]);
        await connectSocket();
      }catch(e:any){if(active)setError(e?.message||'Could not load conversation history.');}
    };
    void loadHistory();
    return()=>{active=false;if(reconnectTimer)clearTimeout(reconnectTimer);socketRef.current=null;try{socket?.close(1000,'Conversation closed');}catch{}};
  },[conversation,token,ormIdentity]);

  useEffect(()=>{bottomRef.current?.scrollIntoView({behavior:'smooth',block:'end'});},[messages]);

  const sendMessage=(event:FormEvent)=>{
    event.preventDefault();
    const text=draft.trim();const socket=socketRef.current;
    if(!text||!socket||socket.readyState!==WebSocket.OPEN)return;
    socket.send(JSON.stringify({type:'message',text,client_message_id:crypto.randomUUID()}));
    setDraft('');
  };

  return <div className="space-y-5">
    <NeoCard className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2"><MessageSquare className="h-5 w-5 text-sky-300"/><div><h2 className="font-display-syncopate text-sm text-white">ICC Relationship Channel</h2><p className="text-xs text-[#9E9CB5]">OCC ↔ ICC · ORM identity scoped</p></div></div>
        <span className={connected?'text-xs text-emerald-300':'text-xs text-[#9E9CB5]'}>{connected?'LIVE':'OFFLINE'}</span>
      </div>
      <p className="text-xs text-[#B4B2C8]">This room is linked to your organisation's permanent ORM number. It does not connect OCC to Client Mission or Protocol.</p>
      <NeoInset className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-[#9E9CB5]">ORM identity</span><strong className="font-mono text-white">{ormIdentity||conversation?.scope_key||'Verifying relationship…'}</strong>
      </NeoInset>
    </NeoCard>
    <NeoCard className="flex h-[560px] flex-col gap-3">
      <div className="flex items-center gap-2 border-b border-white/10 pb-3"><ShieldCheck className="h-4 w-4 text-sky-300"/><span className="text-xs text-white">Secure ICC communications</span></div>
      {loading&&<div className="flex items-center justify-center gap-2 py-10 text-xs text-[#9E9CB5]"><Loader2 className="h-4 w-4 animate-spin"/>Loading ORM room…</div>}
      {error&&<div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-200">{error}</div>}
      {status!=='ACTIVE'&&<div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-200">{status==='CLOSED'?'This conversation has been discontinued by ICC.':'This conversation has been suspended by ICC.'} Messages are read-only.</div>}
      {!loading&&conversation&&<div className="flex-1 space-y-3 overflow-y-auto pr-1">
        {messages.map(message=><div key={message.id} className={message.actor_type==='OCC'?'flex flex-col items-end':'flex flex-col items-start'}>
          <div className={message.actor_type==='OCC'?'max-w-[88%] rounded-2xl rounded-tr-sm bg-sky-500/20 p-3 text-xs text-white':'max-w-[88%] rounded-2xl rounded-tl-sm bg-white/5 p-3 text-xs text-slate-200'}>{message.body}</div>
          <small className="mt-1 text-[9px] text-[#9E9CB5]">{message.actor_type==='OCC'?'Your organisation':'ICC'} · {new Date(message.created_at).toLocaleString()}</small>
        </div>)}
        {!messages.length&&<div className="py-8 text-center text-xs text-[#9E9CB5]">No messages yet. This private relationship channel is ready.</div>}
        <div ref={bottomRef}/>
      </div>}
      {conversation&&status==='ACTIVE'&&<form onSubmit={sendMessage} className="flex gap-2 border-t border-white/10 pt-3">
        <input value={draft} onChange={e=>setDraft(e.target.value)} disabled={!connected} placeholder="Message ICC…" maxLength={8000} className="min-w-0 flex-1 rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-xs text-white outline-none disabled:opacity-50"/>
        <button type="submit" disabled={!draft.trim()||!connected} className="rounded-xl bg-sky-500 px-3 py-2 text-white disabled:opacity-40"><Send className="h-4 w-4"/></button>
      </form>}
      {!loading&&(!conversation||(conversation&&status==='ACTIVE'&&!connected))&&<button type="button" onClick={()=>{setError('');setReloadKey(value=>value+1);}} className="inline-flex items-center gap-2 self-start rounded-xl border border-white/10 px-3 py-2 text-xs text-white"><RefreshCw className="h-3.5 w-3.5"/>{conversation?'Reconnect':'Retry'}</button>}
    </NeoCard>
  </div>;
}
