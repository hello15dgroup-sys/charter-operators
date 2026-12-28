import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Plane, RefreshCw } from 'lucide-react';
import { occApi, type MissionAvailabilityResponse, type MissionOrmHeartbeat } from '../lib/api';

const choices: Array<{ value: MissionAvailabilityResponse; label: string; description: string; className: string }> = [
  { value: 'AVAILABLE', label: 'AVAILABLE', description: 'Aircraft remains available for this mission.', className: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20' },
  { value: 'SOFT_HELD', label: 'SOFT HELD', description: 'Aircraft remains on soft hold for this mission.', className: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20' },
  { value: 'COMMITTED_ELSEWHERE', label: 'COMMITTED ELSEWHERE', description: 'Aircraft has been committed to another party.', className: 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20' },
  { value: 'UNAVAILABLE', label: 'UNAVAILABLE', description: 'Aircraft can no longer support this mission.', className: 'border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20' },
];

function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
}

export default function MissionHeartbeatPanel({
  heartbeat,
  onRefresh,
}: {
  heartbeat: MissionOrmHeartbeat;
  onRefresh: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  const [submitting, setSubmitting] = useState<MissionAvailabilityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const pending = Boolean(heartbeat.pending_heartbeat_id && heartbeat.pending_timeout_at);
  const deadline = pending ? heartbeat.pending_timeout_at : heartbeat.next_ping_at;
  const deadlineMs = deadline ? Date.parse(deadline) : Number.NaN;
  const remaining = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - now) : null;
  const expired = pending && remaining === 0;
  const unavailable = heartbeat.readiness_status === 'UNAVAILABLE';
  const escalated = pending && Number(heartbeat.pending_sequence_no || 0) > 1;

  const respond = async (response: MissionAvailabilityResponse) => {
    if (!heartbeat.pending_heartbeat_id) return;
    setSubmitting(response);
    setError(null);
    setNotice(null);
    try {
      const result = await occApi.respondToOrmHeartbeat(
        heartbeat.pending_heartbeat_id,
        response,
        `OMAEP-ACK:${heartbeat.pending_heartbeat_id}:${response}`,
      );
      setNotice(result?.rotation ? 'Availability recorded. ORM pivot evaluation completed.' : `Availability recorded: ${response.replaceAll('_', ' ')}.`);
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The server did not accept the availability response.');
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <section className={`mt-3 rounded-xl border p-3 ${unavailable || expired ? 'border-red-500/40 bg-red-950/20' : pending ? 'border-amber-500/40 bg-amber-950/20' : heartbeat.readiness_status === 'HOT_READY' ? 'border-emerald-500/30 bg-emerald-950/15' : 'border-slate-700 bg-slate-950/40'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Plane className="h-4 w-4 text-sky-300 shrink-0" />
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-widest font-mono text-slate-400">ORM aircraft availability</div>
            <div className="text-xs font-bold text-white">{heartbeat.tail_number} · {heartbeat.is_primary ? 'PRIMARY' : `POSITION ${heartbeat.selection_rank ?? '—'}`}</div>
          </div>
        </div>
        <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] font-mono text-slate-300">{heartbeat.readiness_status}</span>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <span>{heartbeat.departure_airport || '—'} → {heartbeat.arrival_airport || '—'}</span>
        <span>{pending ? (escalated ? 'FINAL RESPONSE WINDOW' : 'RESPONSE REQUIRED') : unavailable ? 'REMOVED FROM ACTIVE MATRIX' : 'NEXT CHECK'}{deadline ? ` · ${new Date(deadline).toLocaleString()}` : ''}</span>
      </div>

      {remaining !== null && !unavailable && (
        <div className="mt-2 flex items-center gap-2">
          <Clock className={`h-4 w-4 ${expired ? 'text-red-300' : pending ? 'text-amber-300' : 'text-slate-400'}`} />
          <span className={`font-mono text-lg font-bold ${expired ? 'text-red-300' : pending ? 'text-amber-300' : 'text-slate-200'}`}>{duration(remaining)}</span>
          <span className="text-[10px] text-slate-500">{pending ? 'server response deadline' : `${heartbeat.heartbeat_interval_seconds / 3600}h check interval`}</span>
        </div>
      )}

      {pending && !expired && (
        <div className="mt-3">
          <div className="mb-2 text-[11px] text-slate-300">Confirm the aircraft's actual state. Do not confirm availability if the tail has been committed elsewhere.</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {choices.map((choice) => (
              <button
                key={choice.value}
                type="button"
                disabled={Boolean(submitting)}
                onClick={() => void respond(choice.value)}
                className={`rounded-lg border px-3 py-2 text-left transition disabled:opacity-50 ${choice.className}`}
              >
                <span className="block text-[10px] font-mono font-bold">{submitting === choice.value ? 'SUBMITTING…' : choice.label}</span>
                <span className="block mt-0.5 text-[10px] opacity-80">{choice.description}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {expired && (
        <div className="mt-2 flex items-center gap-2 text-[11px] text-red-300">
          <AlertTriangle className="h-4 w-4" /> Deadline passed. The server sweep controls warning and failover; this browser does not declare the aircraft unavailable.
        </div>
      )}
      {unavailable && (
        <div className="mt-2 flex items-center gap-2 text-[11px] text-red-300">
          <AlertTriangle className="h-4 w-4" /> This aircraft is no longer eligible for this mission's active ORM matrix.
        </div>
      )}
      {notice && <div className="mt-2 flex items-center gap-2 text-[11px] text-emerald-300"><CheckCircle2 className="h-4 w-4" />{notice}</div>}
      {error && <div className="mt-2 text-[11px] text-red-300">{error}</div>}

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-800 pt-2">
        <span className="text-[10px] text-slate-500">Last confirmed: {heartbeat.last_response_at ? new Date(heartbeat.last_response_at).toLocaleString() : 'No response recorded'}</span>
        <button type="button" onClick={onRefresh} className="inline-flex items-center gap-1 text-[10px] text-slate-400 hover:text-white">
          <RefreshCw className="h-3 w-3" /> Refresh
        </button>
      </div>
    </section>
  );
}
