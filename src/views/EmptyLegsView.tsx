import React, { useEffect, useState } from 'react';
import { Clock3, Loader2, Plane, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { occApi } from '../lib/api';
import type { MeResponse, OnboardingReadiness } from '../types/occ';

type Authorization = {
  id: string;
  aircraft_id: string;
  authority_type: string;
  authority_reference: string | null;
  valid_from: string;
  valid_until: string | null;
  aircraft_registration: string;
  aircraft_model: string;
  pax_capacity: number;
};
type Inventory = {
  id: string;
  public_reference: string;
  departure_icao: string;
  arrival_icao: string;
  departure_window_start: string;
  departure_window_end: string;
  aircraft_type: string;
  aircraft_registration: string | null;
  available_seats: number;
  operator_net_amount: number;
  currency_code: string;
  fifteen_d_fee_amount: number;
  customer_amount: number;
  status: string;
  expires_at: string;
  pricing_policy_version?: string;
  public_url?: string | null;
};
type Interest = {
  id: string; requester_name: string | null; requester_email: string; requested_seats: number;
  request_details: Record<string, unknown>; status: string; created_at: string;
  inventory: { public_reference: string; departure_icao: string; arrival_icao: string; aircraft_type: string; available_seats: number; status: string; expires_at: string } | null;
};
type Eligibility = {
  enabled: boolean;
  orm_ready: boolean;
  aircraft_authorizations: Authorization[];
  pricing_configuration_ready: boolean;
  ngn_fx_configured: boolean;
  pricing_policy: { version: string; floor_usd: number; rate: number; crossover_usd: number };
};

const inputClass = 'w-full rounded-xl border border-white/10 bg-[#0A0D14] px-3.5 py-3 text-sm text-white outline-none focus:border-sky-400/60';
const labelClass = 'mb-1.5 block text-[10px] uppercase tracking-widest text-[#9E9CB5]';

function localIso(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

export const EmptyLegsView: React.FC<{ me: MeResponse; onboarding: OnboardingReadiness }> = ({ me, onboarding }) => {
  const [eligibility, setEligibility] = useState<Eligibility | null>(null);
  const [items, setItems] = useState<Inventory[]>([]);
  const [interests, setInterests] = useState<Interest[]>([]);
  const [offerRefs, setOfferRefs] = useState<Record<string, string>>({});
  const [issuingOffer, setIssuingOffer] = useState<string | null>(null);
  const [notifications, setNotifications] = useState<Array<{
    id: string; event_type: string; title: string; message: string; action_path: string | null;
    resource_type: string; resource_id: string; read_at: string | null; created_at: string;
  }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [form, setForm] = useState({
    aircraft_authorization_id: '',
    aircraft_type: '',
    aircraft_registration: '',
    departure_icao: '',
    arrival_icao: '',
    departure_window_start: '',
    departure_window_end: '',
    expires_at: '',
    available_seats: '1',
    operator_net_amount: '',
    currency_code: 'USD',
    operator_confirmation_reference: '',
    public_description: '',
    operator_confirms_availability: false,
  });

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const [access, inventory, inbox, interestRows] = await Promise.all([occApi.getMtlegEligibility(), occApi.getMtlegInventory(), occApi.getMtlegNotifications(), occApi.getMtlegInterests()]);
      setEligibility(access);
      setItems(inventory);
      setInterests(interestRows);
      setNotifications(inbox);
      if (!form.aircraft_authorization_id && access.aircraft_authorizations.length) {
        const first = access.aircraft_authorizations[0];
        setForm(current => ({
          ...current,
          aircraft_authorization_id: first.id,
          aircraft_type: first.aircraft_model,
          aircraft_registration: first.aircraft_registration,
        }));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'MTLEG workspace could not be loaded.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const update = (key: keyof typeof form, value: string | boolean) =>
    setForm(current => ({ ...current, [key]: value }));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const result = await occApi.submitMtleg({
        ...form,
        available_seats: Number(form.available_seats),
        operator_net_amount: Number(form.operator_net_amount),
        departure_window_start: new Date(form.departure_window_start).toISOString(),
        departure_window_end: new Date(form.departure_window_end).toISOString(),
        expires_at: new Date(form.expires_at).toISOString(),
      }) as { publication_status?: string; public_url?: string | null };
      setSuccess(result.publication_status === 'PUBLISHED'
        ? 'System checks passed. Your empty leg is now published and visible to customers and brokers.'
        : 'Your submission was saved, but an automatic publication check needs ICC exception review. It is not public yet.');
      setForm(current => ({
        ...current,
        departure_icao: '', arrival_icao: '', departure_window_start: '',
        departure_window_end: '', expires_at: '', operator_net_amount: '',
        operator_confirmation_reference: '', public_description: '',
        operator_confirms_availability: false,
      }));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'MTLEG submission failed.');
    } finally {
      setSaving(false);
    }
  };

  const issueOffer = async (interestId: string) => {
    const confirmationReference = String(offerRefs[interestId] || '').trim();
    if (!confirmationReference) {
      setError('Enter the operator’s fresh availability reconfirmation reference before issuing an offer.');
      return;
    }
    setIssuingOffer(interestId);
    setError('');
    setSuccess('');
    try {
      await occApi.issueMtlegOffer(interestId, { operator_confirmation_reference: confirmationReference, valid_hours: 12 });
      setSuccess('Formal offer issued. The customer has been sent a secure offer link and the notification is recorded.');
      setOfferRefs(current => ({ ...current, [interestId]: '' }));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Formal MTLEG offer could not be issued.');
    } finally {
      setIssuingOffer(null);
    }
  };

  const canSubmit = me.orm_identity_linked === true && onboarding.orm_eligible === true &&
    eligibility?.enabled === true && eligibility.aircraft_authorizations.length > 0 &&
    eligibility.pricing_configuration_ready === true;

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-[#C5A059]/25 bg-[#10131B] p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="text-[10px] tracking-[0.22em] text-[#C5A059] uppercase">Operator-confirmed inventory</div>
            <h2 className="mt-2 font-display-syncopate uppercase text-sm sm:text-base text-white">Empty Leg Intelligence</h2>
            <p className="mt-2 max-w-2xl text-xs leading-6 text-[#B4B2C8]">
              Submit a genuine empty-leg opportunity that your operator has authorised. The system checks your operator standing,
              aircraft authority, schedule and pricing. If those checks pass, your listing publishes automatically. ICC monitors exceptions.
            </p>
          </div>
          <button type="button" onClick={() => void load()} className="inline-flex items-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs text-slate-200 hover:bg-white/5">
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
        </div>
        <div className="mt-5 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl bg-[#090C12] p-3"><div className="text-[10px] text-[#9E9CB5]">15D minimum net fee</div><div className="mt-1 text-lg text-white">$600</div></div>
          <div className="rounded-xl bg-[#090C12] p-3"><div className="text-[10px] text-[#9E9CB5]">Platform percentage</div><div className="mt-1 text-lg text-white">12%</div></div>
          <div className="rounded-xl bg-[#090C12] p-3"><div className="text-[10px] text-[#9E9CB5]">Crossover point</div><div className="mt-1 text-lg text-white">$5,000</div></div>
        </div>
      </section>

      {!me.orm_identity_linked || !onboarding.orm_eligible ? (
        <section className="rounded-2xl border border-amber-400/20 bg-[#17150F] p-5">
          <div className="flex items-center gap-2 text-amber-200"><ShieldCheck className="h-4 w-4" /><span className="text-xs font-medium">MTLEG submission is restricted</span></div>
          <p className="mt-2 text-xs leading-6 text-[#D0C8B4]">The authenticated OCC organisation must be linked to its ORM identity and pass the live ORM eligibility assessment before this interface can be used.</p>
        </section>
      ) : null}

      {error && <div className="rounded-xl border border-rose-400/20 bg-rose-950/20 p-3 text-xs text-rose-200">{error}</div>}
      {success && <div className="rounded-xl border border-emerald-400/20 bg-emerald-950/20 p-3 text-xs text-emerald-200">{success}</div>}

      <section className="rounded-2xl border border-white/10 bg-[#10131B] p-5 sm:p-6">
        <div className="mb-4 flex items-center justify-between"><h3 className="text-sm text-white">MTLEG notifications</h3><span className="text-[10px] text-[#9E9CB5]">{notifications.filter(item => !item.read_at).length} unread</span></div>
        {notifications.length === 0 ? <p className="py-3 text-xs text-[#9E9CB5]">No MTLEG workflow notifications.</p> :
          <div className="space-y-2">{notifications.slice(0, 8).map(item => <article key={item.id} className="flex items-start justify-between gap-3 rounded-xl border border-white/10 bg-[#090C12] p-3">
            <div className="min-w-0"><div className="text-xs text-white">{item.title}</div><p className="mt-1 text-[11px] leading-5 text-[#9E9CB5]">{item.message}</p><div className="mt-1 text-[9px] text-[#6F7786]">{new Date(item.created_at).toLocaleString()}</div></div>
            {!item.read_at && <button type="button" onClick={async () => { await occApi.markMtlegNotificationRead(item.id); await load(); }} className="shrink-0 rounded-lg border border-white/10 px-2.5 py-1.5 text-[10px] text-slate-300 hover:bg-white/5">Mark read</button>}
          </article>)}</div>}
      </section>

      <section className="rounded-2xl border border-white/10 bg-[#10131B] p-5 sm:p-6">
        <div className="mb-4 flex items-center justify-between gap-3"><h3 className="text-sm text-white">Customer interest inbox</h3><span className="text-[10px] text-[#9E9CB5]">{interests.filter(item => ['RECEIVED','QUALIFYING','OPERATOR_RECONFIRMATION'].includes(item.status)).length} awaiting response</span></div>
        {interests.length === 0 ? <p className="py-3 text-xs text-[#9E9CB5]">No customer interests have arrived for your published opportunities.</p> :
          <div className="space-y-3">{interests.map(item => (
            <article key={item.id} className="rounded-xl border border-white/10 bg-[#090C12] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div><div className="text-sm text-white">{item.inventory?.departure_icao || '—'} → {item.inventory?.arrival_icao || '—'}</div>
                  <div className="mt-1 text-[11px] text-[#9E9CB5]">{item.requester_name || 'Customer'} · {item.requester_email} · {item.requested_seats} passenger(s)</div>
                  <div className="mt-1 text-[10px] text-[#737E90]">{new Date(item.created_at).toLocaleString()} · {item.status.replaceAll('_',' ')}</div>
                </div>
                <span className="rounded-full border border-white/10 px-2.5 py-1 text-[10px] text-slate-200">{item.inventory?.status || 'UNKNOWN'}</span>
              </div>
              {typeof item.request_details?.flexibility === 'string' && <div className="mt-2 text-[10px] text-[#AEB7C5]">Flexibility: {String(item.request_details.flexibility).replaceAll('_',' ')}</div>}
              {typeof item.request_details?.requirements === 'string' && item.request_details.requirements && <p className="mt-2 text-xs leading-5 text-[#AEB7C5]">{item.request_details.requirements}</p>}
              {['RECEIVED','QUALIFYING','OPERATOR_RECONFIRMATION'].includes(item.status) && item.inventory?.status !== 'EXPIRED' && (
                <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                  <input className={inputClass} value={offerRefs[item.id] || ''} onChange={e => setOfferRefs(current => ({ ...current, [item.id]: e.target.value }))} placeholder="Fresh operator availability confirmation reference" aria-label="Operator confirmation reference" />
                  <button type="button" disabled={issuingOffer === item.id || !offerRefs[item.id]?.trim()} onClick={() => void issueOffer(item.id)} className="shrink-0 rounded-xl bg-[#1877F2] px-4 py-3 text-xs font-semibold text-white disabled:opacity-40">{issuingOffer === item.id ? 'Issuing…' : 'Reconfirm & issue offer'}</button>
                </div>
              )}
            </article>
          ))}</div>}
        <p className="mt-3 text-[10px] leading-5 text-[#858DA0]">Issuing an offer requires a fresh operator reconfirmation. The server validates the inventory, recalculates the locked price, creates the secure customer offer link and queues stakeholder email/dashboard notifications.</p>
      </section>

      <section className="rounded-2xl border border-white/10 bg-[#10131B] p-5 sm:p-6">
        <div className="mb-5 flex items-center gap-2"><Plus className="h-4 w-4 text-sky-300" /><h3 className="text-sm text-white">Submit an opportunity</h3></div>
        {eligibility && (!eligibility.pricing_configuration_ready || (form.currency_code === 'NGN' && !eligibility.ngn_fx_configured)) && (
          <p className="mb-4 rounded-lg border border-amber-400/20 bg-amber-950/20 p-3 text-xs text-amber-100">Pricing configuration is incomplete for the selected currency. Finance/technical configuration must set the tax rate, bank-transfer processing rate and, for NGN offers, the NGN/USD FX rate before submission.</p>
        )}
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelClass}>Verified aircraft authorisation</label>
            <select className={inputClass} value={form.aircraft_authorization_id} onChange={e => {
              const selected = eligibility?.aircraft_authorizations.find(item => item.id === e.target.value);
              setForm(current => ({
                ...current,
                aircraft_authorization_id: e.target.value,
                aircraft_type: selected?.aircraft_model || '',
                aircraft_registration: selected?.aircraft_registration || '',
              }));
            }} required>
              <option value="">Select verified aircraft</option>
              {(eligibility?.aircraft_authorizations || []).map(item => <option key={item.id} value={item.id}>{item.aircraft_registration} · {item.aircraft_model} · {item.authority_type}</option>)}
            </select>
            <p className="mt-1 text-[10px] text-[#858DA0]">Aircraft details are taken from the verified operator fleet record.</p>
          </div>
          <div><label className={labelClass}>Aircraft type / model</label><input className={inputClass} value={form.aircraft_type} readOnly aria-readonly="true" placeholder="Select verified aircraft above" required /></div>
          <div><label className={labelClass}>Registration</label><input className={inputClass} value={form.aircraft_registration} readOnly aria-readonly="true" placeholder="Select verified aircraft above" /></div>
          <div><label className={labelClass}>Departure ICAO</label><input className={inputClass} maxLength={4} value={form.departure_icao} onChange={e => update('departure_icao', e.target.value.toUpperCase())} placeholder="DNMM" required /></div>
          <div><label className={labelClass}>Arrival ICAO</label><input className={inputClass} maxLength={4} value={form.arrival_icao} onChange={e => update('arrival_icao', e.target.value.toUpperCase())} placeholder="DSSS" required /></div>
          <div><label className={labelClass}>Departure window starts</label><input type="datetime-local" className={inputClass} value={form.departure_window_start} onChange={e => update('departure_window_start', e.target.value)} required /></div>
          <div><label className={labelClass}>Departure window ends</label><input type="datetime-local" className={inputClass} value={form.departure_window_end} onChange={e => update('departure_window_end', e.target.value)} required /></div>
          <div><label className={labelClass}>Listing expires at</label><input type="datetime-local" className={inputClass} value={form.expires_at} onChange={e => update('expires_at', e.target.value)} required /><p className="mt-1 text-[10px] text-[#858DA0]">Must expire before the departure window begins.</p></div>
          <div><label className={labelClass}>Available passenger seats</label><input type="number" min="1" max={eligibility?.aircraft_authorizations.find(item => item.id === form.aircraft_authorization_id)?.pax_capacity} step="1" className={inputClass} value={form.available_seats} onChange={e => update('available_seats', e.target.value)} required /><p className="mt-1 text-[10px] text-[#858DA0]">Cannot exceed the selected aircraft's registered passenger capacity.</p></div>
          <div><label className={labelClass}>Operator net price</label><input type="number" min="0.01" step="0.01" className={inputClass} value={form.operator_net_amount} onChange={e => update('operator_net_amount', e.target.value)} placeholder="Operator's net amount" required /></div>
          <div><label className={labelClass}>Currency</label><select className={inputClass} value={form.currency_code} onChange={e => update('currency_code', e.target.value)}><option value="USD">USD</option><option value="NGN">NGN</option></select></div>
          <div className="sm:col-span-2"><label className={labelClass}>Operator confirmation / sector reference</label><input className={inputClass} value={form.operator_confirmation_reference} onChange={e => update('operator_confirmation_reference', e.target.value)} placeholder="Operator movement / sector reference" required /></div>
          <div className="sm:col-span-2"><label className={labelClass}>Public opportunity description</label><textarea className={inputClass} rows={3} value={form.public_description} onChange={e => update('public_description', e.target.value)} placeholder="Optional customer-facing details. Do not include confidential operational or passenger information." /></div>
          <label className="sm:col-span-2 flex items-start gap-3 rounded-xl border border-white/10 bg-[#090C12] p-4">
            <input type="checkbox" checked={form.operator_confirms_availability} onChange={e => update('operator_confirms_availability', e.target.checked)} className="mt-0.5 accent-sky-500" />
            <span className="text-xs leading-5 text-slate-200">I confirm that this is a genuine intended aircraft movement, the operator controls the underlying flight, the selected aircraft authority is valid, the information and commercial terms are accurate, and I am authorised to submit this opportunity. I understand that publication does not guarantee continued availability or confirm a passenger booking, and that the operator must reconfirm availability before a firm customer offer.</span>
          </label>
          <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-xl text-[10px] leading-5 text-[#858DA0]">The operator submits its net price only. The server calculates the 15D fee and customer price; client-side figures cannot override the pricing engine.</p>
            <button type="submit" disabled={!canSubmit || saving || loading} className="inline-flex items-center gap-2 rounded-xl bg-[#1877F2] px-5 py-3 text-xs font-semibold text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Submit and publish opportunity
            </button>
          </div>
        </form>
      </section>

      <section className="rounded-2xl border border-white/10 bg-[#10131B] p-5 sm:p-6">
        <div className="mb-4 flex items-center justify-between"><h3 className="text-sm text-white">Your MTLEG submissions</h3><span className="text-[10px] text-[#9E9CB5]">{items.length} records</span></div>
        {loading ? <div className="flex items-center gap-2 py-8 text-xs text-[#9E9CB5]"><Loader2 className="h-4 w-4 animate-spin" /> Loading opportunities…</div> :
          items.length === 0 ? <div className="py-8 text-center text-xs text-[#9E9CB5]">No MTLEG submissions yet.</div> :
          <div className="space-y-3">{items.map(item => <article key={item.id} className="rounded-xl border border-white/10 bg-[#090C12] p-4">
            <div className="flex flex-wrap items-start justify-between gap-3"><div><div className="flex items-center gap-2 text-white"><Plane className="h-4 w-4 text-sky-300" /><span className="text-sm font-medium">{item.departure_icao} → {item.arrival_icao}</span></div><div className="mt-1 text-[10px] text-[#9E9CB5]">{item.aircraft_type} {item.aircraft_registration || ''} · {item.available_seats} seats</div></div><span className="rounded-full border border-white/10 px-2.5 py-1 text-[10px] text-slate-200">{item.status.replaceAll('_', ' ')}</span></div>
            <div className="mt-3 grid gap-2 sm:grid-cols-3"><div><div className="text-[9px] uppercase text-[#858DA0]">Departure window</div><div className="mt-1 text-xs text-slate-200">{localIso(item.departure_window_start)}</div></div><div><div className="text-[9px] uppercase text-[#858DA0]">Customer price</div><div className="mt-1 text-xs text-white">{item.currency_code} {Number(item.customer_amount).toLocaleString()}</div></div><div><div className="text-[9px] uppercase text-[#858DA0]">Expiry</div><div className="mt-1 flex items-center gap-1 text-xs text-slate-200"><Clock3 className="h-3 w-3" />{localIso(item.expires_at)}</div></div></div>
            {item.public_url && (
              <div className="mt-3 flex flex-col gap-2 rounded-xl border border-sky-400/20 bg-sky-950/20 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0"><div className="text-[9px] uppercase tracking-wider text-sky-200">Public opportunity link</div><p className="mt-1 truncate text-[11px] text-slate-200">{item.public_url}</p></div>
                <a href={item.public_url} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center justify-center rounded-lg bg-[#1877F2] px-3 py-2 text-[10px] font-semibold text-white">Open public page ↗</a>
              </div>
            )}
          </article>)}</div>}
      </section>
    </div>
  );
};
