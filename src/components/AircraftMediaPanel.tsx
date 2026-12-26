import React, { useEffect, useState } from 'react';
import { FileUp, Image, Loader2, Rotate3D, Video } from 'lucide-react';
import { occApi } from '../lib/api';

type AircraftMediaItem = {
  id: string;
  media_type: string;
  mime_type?: string;
  file_name: string;
  file_size_bytes?: number;
  review_status: string;
  title?: string | null;
  caption?: string | null;
  signed_url?: string | null;
  external_url?: string | null;
  metadata?: Record<string, unknown>;
};

const MEDIA_ROLES = [
  ['EXTERIOR_IMAGE', 'Exterior photograph'],
  ['CABIN_IMAGE', 'Cabin photograph'],
  ['CABIN_360_IMAGE', '360° cabin panorama image'],
  ['CABIN_360_VIDEO', '360° cabin video'],
  ['SPECIFICATION_PDF', 'Aircraft specification PDF'],
] as const;

export function AircraftMediaPanel({ aircraftId, registration }: { aircraftId: string; registration: string }) {
  const [items, setItems] = useState<AircraftMediaItem[]>([]);
  const [role, setRole] = useState<string>('EXTERIOR_IMAGE');
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [caption, setCaption] = useState('');
  const [tourUrl, setTourUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = async () => {
    setLoading(true);
    try {
      const result = await occApi.getAircraftMedia(aircraftId);
      setItems(result.items || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Aircraft media could not be loaded.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, [aircraftId]);

  const upload = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!file) { setError('Choose a file first.'); return; }
    if (file.size > 50 * 1024 * 1024) { setError('Each file must be 50 MB or smaller.'); return; }
    setBusy(true); setError(null); setNotice(null);
    try {
      const data = new FormData();
      data.append('file', file);
      data.append('media_role', role);
      data.append('title', title || file.name);
      data.append('caption', caption);
      await occApi.uploadAircraftMedia(aircraftId, data);
      setFile(null); setTitle(''); setCaption('');
      setNotice('Media submitted. It will appear in the client gallery after review.');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Aircraft media upload failed.');
    } finally { setBusy(false); }
  };

  const submitTour = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null); setNotice(null);
    try {
      await occApi.submitAircraftVirtualTour(aircraftId, { external_url: tourUrl, title: 'Virtual cabin tour' });
      setTourUrl('');
      setNotice('Virtual-tour link submitted for review.');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Virtual-tour link could not be saved.');
    } finally { setBusy(false); }
  };

  return (
    <section className="rounded-xl border border-sky-400/15 bg-slate-950/40 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-xs font-semibold text-white">Aircraft showcase · {registration}</div>
          <p className="text-[11px] text-slate-400 mt-1">Images, cabin panoramas, video, specifications and virtual tours.</p>
        </div>
        <button type="button" onClick={() => void refresh()} className="text-[11px] text-sky-300 hover:text-white">Refresh</button>
      </div>
      <form onSubmit={upload} className="grid grid-cols-1 md:grid-cols-2 gap-2">
        <select value={role} onChange={e => setRole(e.target.value)} className="bg-[#09090D] border border-white/15 rounded-lg px-3 py-2 text-xs text-white">
          {MEDIA_ROLES.map(([value,label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <input type="file" accept={role === 'SPECIFICATION_PDF' ? 'application/pdf,.pdf' : role === 'CABIN_360_VIDEO' ? 'video/mp4,video/quicktime,video/webm' : 'image/jpeg,image/png,image/webp,image/heic,image/heif'} onChange={e => setFile(e.target.files?.[0] || null)} className="text-[11px] text-slate-300 file:mr-2 file:rounded-md file:border-0 file:bg-sky-500/15 file:px-3 file:py-2 file:text-sky-200" />
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Display title (optional)" className="bg-[#09090D] border border-white/15 rounded-lg px-3 py-2 text-xs text-white" />
        <input value={caption} onChange={e => setCaption(e.target.value)} placeholder="Caption (optional)" className="bg-[#09090D] border border-white/15 rounded-lg px-3 py-2 text-xs text-white" />
        <button disabled={busy || !file} className="md:col-span-2 flex items-center justify-center gap-2 rounded-lg bg-sky-500/15 border border-sky-400/25 px-3 py-2 text-xs text-sky-200 disabled:opacity-50">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />} Upload media (max 50 MB)
        </button>
      </form>
      <form onSubmit={submitTour} className="flex flex-col sm:flex-row gap-2">
        <input type="url" required value={tourUrl} onChange={e => setTourUrl(e.target.value)} placeholder="https://… virtual tour URL" className="min-w-0 flex-1 bg-[#09090D] border border-white/15 rounded-lg px-3 py-2 text-xs text-white" />
        <button disabled={busy || !tourUrl} className="rounded-lg border border-white/15 px-3 py-2 text-xs text-slate-200 disabled:opacity-50">Add tour link</button>
      </form>
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      {notice && <p className="text-xs text-emerald-300">{notice}</p>}
      {loading ? <p className="text-xs text-slate-500">Loading aircraft media…</p> : items.length === 0 ? <p className="text-xs text-slate-500">No showcase media submitted yet.</p> : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {items.map(item => (
            <article key={item.id} className="overflow-hidden rounded-lg border border-white/10 bg-black/30">
              {item.signed_url && item.mime_type?.startsWith('image/') ? <img src={item.signed_url} alt={item.title || item.file_name} className="w-full h-32 object-cover" /> :
               item.signed_url && item.mime_type?.startsWith('video/') ? <video src={item.signed_url} controls className="w-full h-32 object-cover" /> :
               <div className="h-20 flex items-center justify-center text-sky-300">{item.media_type === 'PDF' ? <FileUp /> : item.media_type === 'VIRTUAL_TOUR' ? <Rotate3D /> : item.media_type === 'VIDEO' ? <Video /> : <Image />}</div>}
              <div className="p-2.5 space-y-1">
                <div className="text-[11px] text-white font-medium">{item.title || item.file_name}</div>
                <div className="text-[10px] text-slate-400">{String(item.metadata?.media_role || item.media_type).replace(/_/g,' ')} · {item.review_status}</div>
                {item.external_url && <a href={item.external_url} target="_blank" rel="noreferrer" className="text-[10px] text-sky-300 underline">Open virtual tour</a>}
                {item.signed_url && item.media_type === 'PDF' && <a href={item.signed_url} target="_blank" rel="noreferrer" className="text-[10px] text-sky-300 underline">Preview specification PDF</a>}
              </div>
            </article>
          ))}
        </div>
      )}
      <p className="text-[10px] text-slate-500">Uploads are private and marked as operator-submitted. Only media approved through the review process is delivered to clients.</p>
    </section>
  );
}
