import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, FileSignature, Loader2, Mail, PenLine, RotateCcw, Upload } from 'lucide-react';
import { occApi } from '../lib/api';

type SleResponse = Awaited<ReturnType<typeof occApi.getOperatorSle>>;

function MarkdownTerms({ value }: { value: string }) {
  return (
    <div className="space-y-2 text-sm leading-7 text-slate-600">
      {value.split(/\r?\n/).map((line, index) => {
        const trimmed = line.trim();
        if (!trimmed) return null;
        if (trimmed.startsWith('# ')) return <h3 key={index} className="font-display-syncopate text-base text-slate-950 leading-7">{trimmed.slice(2)}</h3>;
        if (trimmed.startsWith('## ')) return <h4 key={index} className="font-semibold text-slate-900 pt-3">{trimmed.slice(3)}</h4>;
        if (trimmed.startsWith('- ')) return <div key={index} className="flex gap-2 pl-3"><span className="text-[#1877F2]">•</span><span>{trimmed.slice(2).replace(/\*\*/g, '')}</span></div>;
        if (trimmed.startsWith('**') && trimmed.endsWith('**')) return <p key={index} className="font-semibold text-slate-800">{trimmed.slice(2, -2)}</p>;
        return <p key={index}>{trimmed.replace(/\*\*/g, '')}</p>;
      })}
    </div>
  );
}

export const OperatorSlePanel: React.FC<{
  organisationName: string;
  signerName: string;
  signerEmail: string;
  onAccepted?: () => void;
}> = ({ organisationName, signerName, signerEmail, onAccepted }) => {
  const [sle, setSle] = useState<SleResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState(signerName);
  const [title, setTitle] = useState('');
  const [cc, setCc] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [signatureData, setSignatureData] = useState<string | null>(null);
  const [signatureMethod, setSignatureMethod] = useState<'DRAWN' | 'UPLOADED'>('DRAWN');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const hasInkRef = useRef(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await occApi.getOperatorSle();
      setSle(result);
      if (result.current_user_name) setName(result.current_user_name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The SLE could not be loaded.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) * (canvas.width / rect.width),
      y: (event.clientY - rect.top) * (canvas.height / rect.height),
    };
  };

  const startDraw = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (sle?.required === false || submitting) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const p = point(event);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#111827';
    drawingRef.current = true;
    hasInkRef.current = true;
    setSignatureData(null);
    setSignatureMethod('DRAWN');
  };

  const draw = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    event.preventDefault();
    const p = point(event);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  };

  const endDraw = () => {
    drawingRef.current = false;
    const canvas = canvasRef.current;
    if (canvas && hasInkRef.current) setSignatureData(canvas.toDataURL('image/png'));
  };

  const clearSignature = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    hasInkRef.current = false;
    setSignatureData(null);
    setSignatureMethod('DRAWN');
  };

  const uploadSignature = (file?: File) => {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1 * 1024 * 1024) {
      setError('Upload a PNG, JPG or WEBP signature image under 1 MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      if (!result.startsWith('data:image/')) {
        setError('The selected signature image could not be read.');
        return;
      }
      setError(null);
      setSignatureData(result);
      setSignatureMethod('UPLOADED');
      hasInkRef.current = false;
    };
    reader.onerror = () => setError('The selected signature image could not be read.');
    reader.readAsDataURL(file);
  };

  const submit = async () => {
    if (!sle || !signatureData || !confirmed || !name.trim() || !title.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await occApi.acceptOperatorSle({
        signer_name: name.trim(),
        signer_title: title.trim(),
        notification_cc: cc.split(',').map((item) => item.trim()).filter(Boolean),
        acceptance_confirmed: true,
        signature_method: signatureMethod,
        signature_data_url: signatureData,
      }, crypto.randomUUID());
      setNotice(result.mail_notice || 'Your SLE has been signed and recorded.');
      onAccepted?.();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The SLE could not be signed. No acceptance has been assumed.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <section className="rounded-2xl border border-slate-200 bg-white p-6 flex items-center gap-3 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin"/>Loading the current Operator SLE…</section>;
  }

  if (error && !sle) {
    return <section className="rounded-2xl border border-rose-200 bg-white p-6 space-y-3"><p className="text-sm text-rose-700">{error}</p><button onClick={() => void load()} className="text-xs text-[#1877F2] font-semibold">Retry SLE loading</button></section>;
  }

  if (!sle) return null;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
      <div className="p-5 sm:p-7 border-b border-slate-100 bg-[#F7F9FC]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[10px] tracking-[0.18em] text-[#1877F2] font-semibold">COMPLIANCE / OPERATOR AGREEMENT</div>
            <h3 className="font-display-syncopate text-base sm:text-lg text-slate-950 mt-2">SERVICE LEVEL ENGAGEMENT</h3>
            <p className="text-xs text-slate-500 mt-2">{sle.version} · Effective {new Date(sle.effective_at).toLocaleDateString()}</p>
          </div>
          {sle.acceptance ? (
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700"><CheckCircle2 size={16}/>Signed and recorded</span>
          ) : (
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-amber-700">Signature required</span>
          )}
        </div>
        <p className="text-sm leading-6 text-slate-600 mt-4">This is the formal record of the operator collaboration, activation, payout-security, disbursement, evidence, settlement and communication procedures agreed with 15D Wings™.</p>
      </div>

      {sle.acceptance ? (
        <div className="p-5 sm:p-7 space-y-4">
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
            <div className="text-sm font-semibold text-emerald-900">SLE accepted</div>
            <p className="text-xs leading-6 text-emerald-800 mt-1">{sle.acceptance.signer_name}, {sle.acceptance.signer_title} · {sle.acceptance.signer_email}</p>
            <p className="text-xs text-emerald-800 mt-1">Accepted {new Date(sle.acceptance.accepted_at).toLocaleString()} · {sle.acceptance.agreement_version}</p>
            <p className="text-xs text-emerald-800 mt-2">{sle.acceptance.mail_dispatched ? 'Signed copy email accepted by the mail relay.' : 'The agreement is safely recorded. Email delivery was not confirmed; download the signed copy below.'}</p>
          </div>
          {sle.acceptance.signed_document_url && <a href={sle.acceptance.signed_document_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded-lg bg-[#1877F2] text-white px-4 py-2.5 text-xs font-semibold"><Download size={15}/>Download signed SLE</a>}
          <div className="text-xs text-slate-500">Agreement hash: <span className="font-mono break-all">{sle.acceptance.agreement_sha256}</span></div>
          <details className="rounded-xl border border-slate-200 p-4">
            <summary className="cursor-pointer text-xs font-semibold text-slate-800">Review the signed agreement terms</summary>
            <div className="mt-4"><MarkdownTerms value={sle.terms_markdown}/></div>
          </details>
        </div>
      ) : (
        <div className="p-5 sm:p-7 space-y-6">
          <div className="rounded-xl border border-slate-200 p-4 sm:p-5">
            <div className="flex items-center gap-2 text-[#1877F2]"><FileSignature size={17}/><span className="text-[10px] tracking-widest font-semibold">AGREEMENT TERMS</span></div>
            <div className="mt-4"><MarkdownTerms value={sle.terms_markdown}/></div>
          </div>

          <div className="space-y-4">
            <div>
              <div className="text-[10px] tracking-widest font-semibold text-slate-500">AUTHORISED SIGNATORY</div>
              <p className="text-xs text-slate-500 mt-1">Only an organisation owner or administrator can sign this agreement on behalf of {organisationName || sle.organisation_name}. Your sign-in email is verified by the server.</p>
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="text-xs text-slate-600">Full legal name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={160} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm text-slate-900" placeholder="Authorised signatory name"/></label>
              <label className="text-xs text-slate-600">Title / signing capacity<input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm text-slate-900" placeholder="Director, CEO, Authorised Representative"/></label>
            </div>
            <label className="block text-xs text-slate-600">Registered account email<input readOnly value={sle.current_user_email || signerEmail} className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-500"/></label>
            <label className="block text-xs text-slate-600">Additional CC email recipients <span className="text-slate-400">(comma-separated, optional)</span><input value={cc} onChange={(e) => setCc(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm text-slate-900" placeholder="finance@operator.com, compliance@operator.com"/></label>
            <p className="text-[11px] leading-5 text-slate-500">The signed agreement email is addressed to the verified signatory, copies ops@15dwings.com.ng and icc@15dwings.com.ng, and includes the additional CC addresses entered above.</p>
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div><div className="text-[10px] tracking-widest font-semibold text-slate-500">SIGNATURE</div><p className="text-xs text-slate-500 mt-1">Draw your signature below or upload an image of your signed signature.</p></div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={clearSignature} className="inline-flex items-center gap-1.5 text-xs text-slate-600 border border-slate-200 rounded-lg px-3 py-2"><RotateCcw size={13}/>Clear</button>
                <label className="inline-flex items-center gap-1.5 text-xs text-[#1877F2] border border-blue-200 rounded-lg px-3 py-2 cursor-pointer"><Upload size={13}/>Upload<input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => uploadSignature(e.target.files?.[0])}/></label>
              </div>
            </div>
            {signatureData && signatureMethod === 'UPLOADED' ? (
              <div className="border border-slate-200 rounded-xl p-4 bg-slate-50"><img src={signatureData} alt="Uploaded signature preview" className="max-h-28 max-w-full object-contain"/></div>
            ) : (
              <div className="border border-slate-300 rounded-xl bg-white overflow-hidden">
                <canvas ref={canvasRef} width={900} height={220} onPointerDown={startDraw} onPointerMove={draw} onPointerUp={endDraw} onPointerLeave={endDraw} className="w-full h-36 sm:h-44 touch-none cursor-crosshair"/>
              </div>
            )}
            {signatureData && signatureMethod === 'UPLOADED' && <button type="button" onClick={() => { setSignatureData(null); setSignatureMethod('DRAWN'); }} className="text-xs text-[#1877F2]">Switch to drawn signature</button>}
          </div>

          <label className="flex items-start gap-3 rounded-xl border border-slate-200 p-4 text-xs leading-6 text-slate-700">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-1 accent-[#1877F2]"/>
            <span>I confirm that I am authorised to sign and bind this operator organisation; I have reviewed the complete SLE version {sle.version}; the information supplied is accurate; and I intend the electronic signature above to authenticate acceptance on behalf of the operator.</span>
          </label>
          {error && <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">{error}</div>}
          {notice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700">{notice}</div>}
          <button type="button" onClick={() => void submit()} disabled={!confirmed || !signatureData || !name.trim() || !title.trim() || submitting} className="inline-flex items-center gap-2 rounded-lg bg-[#1877F2] px-5 py-3 text-xs font-semibold text-white disabled:opacity-40">
            {submitting ? <Loader2 size={15} className="animate-spin"/> : <PenLine size={15}/>}
            {submitting ? 'Recording signed agreement…' : 'Sign and accept SLE'}
          </button>
          <p className="text-[11px] leading-5 text-slate-500">Your signature and signed agreement are stored in a private Supabase bucket. The signed record is versioned and retained for the operator and authorised ICC personnel.</p>
        </div>
      )}
    </section>
  );
};
