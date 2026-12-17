import React, { useCallback, useEffect, useState } from 'react';
import {
  Briefcase,
  CheckCircle2,
  Database,
  KeyRound,
  LogOut,
  Mail,
  Plane,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { AirportSearchInput } from '../components/AirportSearchInput';
import { DocumentIntelligenceCard } from '../components/DocumentIntelligenceCard';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import { occApi } from '../lib/api';
import type { RouteClassification } from '../types/occ';

interface PlatformDeskViewProps {
  adminEmail: string;
  adminName: string;
  onLogout: () => Promise<void>;
  onPreviewSignedFile: (signedPath: string, fileName: string) => void;
}

export const PlatformDeskView: React.FC<PlatformDeskViewProps> = ({
  adminEmail,
  adminName,
  onLogout,
  onPreviewSignedFile,
}) => {
  const [data, setData] = useState<Awaited<ReturnType<typeof occApi.getAdminOverview>> | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Access code form
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteDays, setInviteDays] = useState('14');
  const [ormOperators, setOrmOperators] = useState<Awaited<ReturnType<typeof occApi.getOrmOperators>>['items']>([]);
  const [sleAgreements, setSleAgreements] = useState<Awaited<ReturnType<typeof occApi.getOperatorSleAgreements>>['items']>([]);
  const [selectedOrmOperatorId, setSelectedOrmOperatorId] = useState('');
  const [occOrganisations, setOccOrganisations] = useState<Awaited<ReturnType<typeof occApi.getOrmOperators>>['organisations']>([]);
  const [selectedLinkOrganisationId, setSelectedLinkOrganisationId] = useState('');
  const [selectedLinkOrmOperatorId, setSelectedLinkOrmOperatorId] = useState('');

  // Publish mission form
  const [msnOrgId, setMsnOrgId] = useState('');
  const [msnDep, setMsnDep] = useState('');
  const [msnDepName, setMsnDepName] = useState('');
  const [msnArr, setMsnArr] = useState('');
  const [msnArrName, setMsnArrName] = useState('');
  const [msnAmount, setMsnAmount] = useState('42000');
  const [msnCurrency] = useState('USD');
  const [routeClassification, setRouteClassification] = useState<RouteClassification | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [res, ormRegistry, sleRegistry] = await Promise.all([occApi.getAdminOverview(), occApi.getOrmOperators(), occApi.getOperatorSleAgreements()]);
      setData(res);
      setOrmOperators(ormRegistry.items);
      setSleAgreements(sleRegistry.items);
      setOccOrganisations(ormRegistry.organisations);
      if (selectedLinkOrganisationId && !ormRegistry.organisations.some((org) => org.id === selectedLinkOrganisationId && !org.orm_operator_id)) setSelectedLinkOrganisationId('');
      if (selectedLinkOrmOperatorId && !ormRegistry.items.some((operator) => operator.id === selectedLinkOrmOperatorId && !operator.linked_organisation_id)) setSelectedLinkOrmOperatorId('');
      if (selectedOrmOperatorId && !ormRegistry.items.some((operator) => operator.id === selectedOrmOperatorId && !operator.linked_organisation_id)) setSelectedOrmOperatorId('');
      if (!msnOrgId && res.organisations.length > 0) {
        setMsnOrgId(res.organisations[0].organisation.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load platform overview.');
    } finally {
      setLoading(false);
    }
  }, [msnOrgId, selectedOrmOperatorId, selectedLinkOrganisationId, selectedLinkOrmOperatorId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const dep = msnDep.trim().toUpperCase();
    const arr = msnArr.trim().toUpperCase();
    if (dep.length < 3 || arr.length < 3) {
      setRouteClassification(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await occApi.classifyRoute({
          departure_airport: dep,
          destination_airport: arr,
        });
        if (!cancelled) {
          setRouteClassification(res.classification);
        }
      } catch {
        if (!cancelled) {
          setRouteClassification(null);
        }
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [msnDep, msnArr]);

  async function runAdminAction(fn: () => Promise<unknown>, successMsg: string) {
    setError(null);
    setNotice(null);
    try {
      await fn();
      await refresh();
      setNotice(successMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    }
  }

  return (
    <div className="min-h-screen bg-[#09090D] text-[#F8FAFC]">
      <header className="px-6 py-4 border-b border-white/10 flex flex-wrap items-center justify-between gap-4 bg-[#09090D]/90 backdrop-blur-md sticky top-0 z-30">
        <div className="flex items-center gap-3">
          <span className="w-4 h-1 rounded-full silver-beam-bar" />
          <div>
            <h1 className="font-display-syncopate text-sm sm:text-base text-white">
              15D WINGS™ · CONTROL DESK
            </h1>
            <div className="text-[11px] text-[#9E9CB5]">
              Signed in as {adminName} ({adminEmail})
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <LiquidGlassButton mode="blue" size="xs" onClick={() => refresh()}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </LiquidGlassButton>
          <LiquidGlassButton mode="crimson" size="xs" onClick={onLogout}>
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </LiquidGlassButton>
        </div>
      </header>

      <main className="p-4 sm:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
        {notice && <NeoInset className="text-xs text-emerald-300 border-emerald-400/30">{notice}</NeoInset>}
        {error && <NeoInset className="text-xs text-rose-300 border-rose-500/30">{error}</NeoInset>}

        {/* System Connections Health */}
        {data && (
          <NeoCard className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
            <NeoInset className="space-y-1">
              <div className="text-[#9E9CB5] flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-sky-300" />
                <span>Supabase Database</span>
              </div>
              <div className={data.diagnostics.schemaReady ? 'text-emerald-300' : 'text-amber-300'}>
                {data.diagnostics.schemaReady
                  ? 'Connected & Persisting'
                  : data.diagnostics.supabaseConfigured
                  ? 'Run supabase/schema.sql in SQL Editor'
                  : 'Add SUPABASE_SERVICE_ROLE_KEY in Secrets'}
              </div>
            </NeoInset>
            <NeoInset className="space-y-1">
              <div className="text-[#9E9CB5] flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-sky-300" />
                <span>Private Storage Bucket</span>
              </div>
              <div className={data.diagnostics.storageReady ? 'text-emerald-300' : 'text-amber-300'}>
                {data.diagnostics.storageReady ? 'Private Bucket Active' : 'Local Fallback Storage'}
              </div>
            </NeoInset>
            <NeoInset className="space-y-1">
              <div className="text-[#9E9CB5] flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-sky-300" />
                <span>GAS Email Relay</span>
              </div>
              <div className={data.diagnostics.mailerConfigured ? 'text-emerald-300' : 'text-amber-300'}>
                {data.diagnostics.mailerConfigured
                  ? 'Configured & Active'
                  : 'Add GAS_MAIL_WEBHOOK_URL in Secrets'}
              </div>
            </NeoInset>
            <NeoInset className="space-y-1">
              <div className="text-[#9E9CB5]">Registered Operators</div>
              <div className="text-white font-mono-tabular text-sm">
                {data.organisations.length}
              </div>
            </NeoInset>
          </NeoCard>
        )}

        {/* 1. Issue Invitation Access Codes */}
        <NeoCard className="space-y-4">
          <div className="font-display-syncopate text-xs text-white flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-sky-300" />
            <span>Issue Airline Invitation Access Code</span>
          </div>
          <NeoInset className="grid grid-cols-1 sm:grid-cols-5 gap-3 items-center">
            <input
              value={inviteName}
              onChange={(e) => setInviteName(e.target.value)}
              placeholder="Invitation display name (optional)"
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            />
            <input
              type="email"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="Operator email (sends via GAS)"
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            />
            <select
              value={selectedOrmOperatorId}
              onChange={(e) => setSelectedOrmOperatorId(e.target.value)}
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              <option value="">Select existing ORM operator identity</option>
              {ormOperators.filter((operator) => !operator.linked_organisation_id).map((operator) => (
                <option key={operator.id} value={operator.id}>
                  {operator.operator_id} · {operator.company_name} · {operator.contact_email} · {operator.status} / {operator.compliance_status} · Academy: {operator.academic_status} · OII: {operator.integrity_index ?? 'Unassessed'} · {operator.is_orm_eligible ? 'ORM eligible' : 'Not yet eligible'}
                </option>
              ))}
            </select>
            <input
              type="number"
              value={inviteDays}
              onChange={(e) => setInviteDays(e.target.value)}
              placeholder="Valid days"
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
            />
            <LiquidGlassButton
              mode="blue"
              disabled={!selectedOrmOperatorId}
              onClick={async () => {
                setError(null);
                setNotice(null);
                try {
                  const res = await occApi.adminIssueAccessCode({
                    intended_email: inviteEmail.trim() || undefined,
                    intended_operator_name: inviteName.trim() || undefined,
                    orm_operator_id: selectedOrmOperatorId,
                    valid_days: Number(inviteDays || 14),
                  });
                  await refresh();
                  setInviteEmail('');
                  setInviteName('');
                  setNotice(
                    `Access code ${res.access_code.code} created. ${res.mail_notice}`,
                  );
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not issue code.');
                }
              }}
            >
              Issue &amp; Email Code
            </LiquidGlassButton>
          </NeoInset>

          {data && data.access_codes.length > 0 && (
            <div className="space-y-2">
              {data.access_codes.map((c) => {
                const linkedOrm = ormOperators.find((operator) => operator.id === c.orm_operator_id);
                return (
                <NeoInset key={c.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <span className="font-mono-tabular text-white font-medium">{c.code}</span>
                    <span className="text-[#9E9CB5] ml-3">
                      {c.intended_operator_name || 'Open invitation'}
                      {c.intended_email ? ` · ${c.intended_email}` : ''}
                      {linkedOrm ? ` · ORM ${linkedOrm.operator_id}` : ''}
                      {c.redeemed_by_email ? ` · Redeemed by ${c.redeemed_by_email}` : ''}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <AuthoritativeStateText status={c.status} />
                    {c.status === 'ISSUED' && (
                      <LiquidGlassButton
                        mode="crimson"
                        size="xs"
                        onClick={() =>
                          runAdminAction(
                            () => occApi.adminRevokeAccessCode(c.id),
                            `Revoked code ${c.code}.`,
                          )
                        }
                      >
                        Revoke
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
                );
              })}
            </div>
          )}
        </NeoCard>

        {/* Link existing OCC organisation identities to the canonical ORM registry */}
        <NeoCard className="space-y-4">
          <div className="font-display-syncopate text-xs text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-sky-300" />
            <span>Link Existing OCC Organisations to ORM</span>
          </div>
          <p className="text-xs text-[#9E9CB5]">
            Use this only for organisations that already exist in OCC. The link preserves the existing ORM identity and does not activate or approve the operator.
          </p>
          <NeoInset className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
            <select
              value={selectedLinkOrganisationId}
              onChange={(e) => setSelectedLinkOrganisationId(e.target.value)}
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              <option value="">Select existing OCC organisation</option>
              {occOrganisations.filter((org) => !org.orm_operator_id).map((org) => (
                <option key={org.id} value={org.id}>{org.legal_name} · {org.business_email}</option>
              ))}
            </select>
            <select
              value={selectedLinkOrmOperatorId}
              onChange={(e) => setSelectedLinkOrmOperatorId(e.target.value)}
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              <option value="">Select existing ORM identity</option>
              {ormOperators.filter((operator) => !operator.linked_organisation_id).map((operator) => (
                <option key={operator.id} value={operator.id}>{operator.operator_id} · {operator.company_name} · {operator.contact_email} · {operator.status} / {operator.compliance_status} · {operator.is_orm_eligible ? 'Eligible' : 'Not yet eligible'}</option>
              ))}
            </select>
            <LiquidGlassButton
              mode="blue"
              disabled={!selectedLinkOrganisationId || !selectedLinkOrmOperatorId}
              onClick={async () => {
                setError(null);
                setNotice(null);
                try {
                  await occApi.adminLinkOrmOrganisation({
                    organisation_id: selectedLinkOrganisationId,
                    orm_operator_id: selectedLinkOrmOperatorId,
                  });
                  setNotice('OCC organisation linked to its existing ORM operator identity. Eligibility status was not changed.');
                  setSelectedLinkOrganisationId('');
                  setSelectedLinkOrmOperatorId('');
                  await refresh();
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not link OCC organisation to ORM.');
                }
              }}
            >
              Link identities
            </LiquidGlassButton>
          </NeoInset>
          {occOrganisations.filter((org) => org.orm_operator_id).map((org) => {
            const linked = ormOperators.find((operator) => operator.id === org.orm_operator_id);
            return (
              <NeoInset key={org.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <span className="text-white">{org.legal_name}</span>
                  <span className="text-[#9E9CB5] ml-3">{linked ? `${linked.operator_id} · ${linked.company_name}` : 'ORM identity linked'}</span>
                </div>
                <AuthoritativeStateText status={linked?.is_orm_eligible ? 'ORM_ELIGIBLE' : 'NOT_YET_ELIGIBLE'} />
              </NeoInset>
            );
          })}
        </NeoCard>

        <NeoCard className="space-y-4">
          <div>
            <div className="font-display-syncopate text-xs text-white">OPERATOR INTEGRITY & ACADEMY STANDING</div>
            <p className="text-[11px] leading-5 text-[#9E9CB5] mt-2">Live ORM identity, official OII score and server-recorded Academy performance.</p>
          </div>
          <div className="space-y-2">
            {ormOperators.map((operator) => (
              <NeoInset key={operator.id} className="grid grid-cols-1 sm:grid-cols-[1.5fr_0.7fr_0.7fr_0.8fr] gap-3 items-center">
                <div>
                  <div className="text-xs text-white font-medium">{operator.company_name}</div>
                  <div className="text-[10px] text-[#9E9CB5] mt-1">{operator.operator_id} · {operator.status}</div>
                </div>
                <div>
                  <div className="text-[9px] tracking-widest text-[#85829B]">OII</div>
                  <div className="text-sm text-white mt-1">{operator.integrity_index ?? 'UNASSESSED'} <span className="text-[10px] text-[#9E9CB5]">{operator.score_band}</span></div>
                </div>
                <div>
                  <div className="text-[9px] tracking-widest text-[#85829B]">ACADEMY</div>
                  <div className="text-xs text-white mt-1">{operator.academic_status === 'PASSED' ? `PASSED · ${operator.academic_score}%` : operator.academic_status}</div>
                </div>
                <div className="flex sm:justify-end">
                  <AuthoritativeStateText status={operator.is_orm_eligible ? 'ORM_ELIGIBLE' : 'NOT_YET_ELIGIBLE'} />
                </div>
              </NeoInset>
            ))}
            {ormOperators.length === 0 && <p className="text-xs text-[#9E9CB5]">No ORM operator identities were returned.</p>}
          </div>
        </NeoCard>

        <NeoCard className="space-y-4">
          <div>
            <div className="font-display-syncopate text-xs text-white">SIGNED OPERATOR SLE REGISTER</div>
            <p className="text-[11px] leading-5 text-[#9E9CB5] mt-2">Authoritative agreement records, signer identity, acceptance version and private signed-copy access.</p>
          </div>
          <div className="space-y-2">
            {sleAgreements.map((agreement) => (
              <NeoInset key={agreement.id} className="grid grid-cols-1 lg:grid-cols-[1.4fr_1fr_0.8fr_auto] gap-3 items-center">
                <div>
                  <div className="text-xs text-white font-medium">{agreement.organisation_name}</div>
                  <div className="text-[10px] text-[#9E9CB5] mt-1">{agreement.operator_code || agreement.operator_uuid} · {agreement.agreement_version}</div>
                </div>
                <div>
                  <div className="text-xs text-white">{agreement.signer_name}</div>
                  <div className="text-[10px] text-[#9E9CB5] mt-1">{agreement.signer_title} · {agreement.signer_email}</div>
                </div>
                <div>
                  <div className="text-[10px] text-[#9E9CB5]">ACCEPTED</div>
                  <div className="text-xs text-white mt-1">{new Date(agreement.accepted_at).toLocaleString()}</div>
                  <div className="text-[10px] mt-1">{agreement.mail_dispatched ? 'Email sent' : 'Email unconfirmed'}</div>
                </div>
                <div className="flex flex-wrap gap-2 lg:justify-end">
                  {agreement.signed_document_url && <a href={agreement.signed_document_url} target="_blank" rel="noreferrer" className="text-[10px] text-sky-300 border border-sky-300/25 rounded-lg px-3 py-2">Download SLE</a>}
                  {agreement.signature_url && <a href={agreement.signature_url} target="_blank" rel="noreferrer" className="text-[10px] text-[#B4B2C8] border border-white/15 rounded-lg px-3 py-2">View signature</a>}
                </div>
              </NeoInset>
            ))}
            {sleAgreements.length === 0 && <p className="text-xs text-[#9E9CB5]">No signed operator SLE records have been received yet.</p>}
          </div>
        </NeoCard>

        {/* 2. Documents, Fleet, Bases & Crew Review Queue */}
        {data && (
          <NeoCard className="space-y-4">
            <div className="font-display-syncopate text-xs text-white flex items-center gap-2">
              <Plane className="w-4 h-4 text-sky-300" />
              <span>Compliance, Fleet &amp; Crew Authorisations</span>
            </div>

            {data.documents.length === 0 &&
            data.crew_documents.length === 0 &&
            data.aircraft.length === 0 &&
            data.bases.length === 0 ? (
              <NeoInset className="text-xs text-[#9E9CB5]">
                No airline submissions waiting for review yet.
              </NeoInset>
            ) : (
              <div className="space-y-3">
                {data.documents.map((doc) => (
                  <NeoInset key={doc.id} className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div>
                        <span className="text-white font-medium">{doc.title}</span>{' '}
                        {doc.latest_intelligence?.extraction_status === 'FAILED' &&
                          doc.latest_intelligence.persistence_status === 'PERSISTED' && (
                            <span className="ml-2 inline-flex rounded-full border border-amber-400/30 px-2 py-0.5 text-[10px] text-amber-200">
                              AI unavailable · manual review
                            </span>
                          )}
                        <span className="text-[#9E9CB5] font-mono-tabular">
                          ({doc.scope}) · {doc.document_number} · Exp {doc.expires_at}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <AuthoritativeStateText status={doc.status} />
                        {doc.status !== 'ACCEPTED' && doc.status !== 'VERIFIED' && (
                          <>
                            <LiquidGlassButton
                              mode="emerald"
                              size="xs"
                              onClick={() =>
                                runAdminAction(
                                  () =>
                                    occApi.adminDecision({
                                      action: 'APPROVE_DOCUMENT',
                                      resource_id: doc.id,
                                    }),
                                  `Approved ${doc.title}.`,
                                )
                              }
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              <span>Approve</span>
                            </LiquidGlassButton>
                            <LiquidGlassButton
                              mode="crimson"
                              size="xs"
                              onClick={() =>
                                runAdminAction(
                                  () =>
                                    occApi.adminDecision({
                                      action: 'REJECT_DOCUMENT',
                                      resource_id: doc.id,
                                    }),
                                  `Requested replacement for ${doc.title}.`,
                                )
                              }
                            >
                              <XCircle className="w-3 h-3" />
                              <span>Reject</span>
                            </LiquidGlassButton>
                          </>
                        )}
                      </div>
                    </div>
                    {doc.latest_intelligence && (
                      <DocumentIntelligenceCard
                        intelligence={doc.latest_intelligence}
                        fileName={doc.versions[doc.versions.length - 1]?.file_name}
                        onPreviewFile={onPreviewSignedFile}
                      />
                    )}
                  </NeoInset>
                ))}

                {data.crew_documents.map((cd) => (
                  <NeoInset key={cd.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <span className="text-white font-medium">{cd.title}</span>{' '}
                      <span className="text-[#9E9CB5] font-mono-tabular">
                        · {cd.document_number} · Exp {cd.expires_at}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <AuthoritativeStateText status={cd.status} />
                      {cd.status !== 'ACCEPTED' && (
                        <LiquidGlassButton
                          mode="emerald"
                          size="xs"
                          onClick={() =>
                            runAdminAction(
                              () =>
                                occApi.adminDecision({
                                  action: 'APPROVE_CREW_DOCUMENT',
                                  resource_id: cd.id,
                                }),
                              `Approved crew credential ${cd.title}.`,
                            )
                          }
                        >
                          Approve Crew Doc
                        </LiquidGlassButton>
                      )}
                    </div>
                  </NeoInset>
                ))}

                {data.bases.map((b) => (
                  <NeoInset key={b.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <span className="text-white font-medium">
                        Base {b.airport_icao} — {b.airport_name}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <AuthoritativeStateText status={b.status} />
                      {b.status !== 'VERIFIED' && (
                        <LiquidGlassButton
                          mode="emerald"
                          size="xs"
                          onClick={() =>
                            runAdminAction(
                              () =>
                                occApi.adminDecision({
                                  action: 'VERIFY_BASE',
                                  resource_id: b.id,
                                }),
                              `Verified operating base ${b.airport_icao}.`,
                            )
                          }
                        >
                          Verify Base
                        </LiquidGlassButton>
                      )}
                    </div>
                  </NeoInset>
                ))}

                {data.aircraft.map((ac) => (
                  <NeoInset key={ac.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <span className="text-white font-medium">
                        {ac.registration} · {ac.manufacturer} {ac.model}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <AuthoritativeStateText label="Auth" status={ac.authorisation_status} />
                      <AuthoritativeStateText label="Maint" status={ac.maintenance_status} />
                      {ac.authorisation_status !== 'VERIFIED' && (
                        <LiquidGlassButton
                          mode="emerald"
                          size="xs"
                          onClick={() =>
                            runAdminAction(
                              () =>
                                occApi.adminDecision({
                                  action: 'VERIFY_AIRCRAFT',
                                  resource_id: ac.id,
                                }),
                              `Verified aircraft ${ac.registration}.`,
                            )
                          }
                        >
                          Verify Aircraft
                        </LiquidGlassButton>
                      )}
                      {ac.maintenance_status !== 'MAINTENANCE_READY' && (
                        <LiquidGlassButton
                          mode="emerald"
                          size="xs"
                          onClick={() =>
                            runAdminAction(
                              () =>
                                occApi.adminDecision({
                                  action: 'RELEASE_MAINTENANCE',
                                  resource_id: ac.id,
                                }),
                              `Released ${ac.registration} for service.`,
                            )
                          }
                        >
                          Release Maintenance
                        </LiquidGlassButton>
                      )}
                    </div>
                  </NeoInset>
                ))}
              </div>
            )}
          </NeoCard>
        )}

        {/* 3. Publish Charter Mission & Financial Settlement Controls */}
        {data && (
          <NeoCard className="space-y-4">
            <div className="font-display-syncopate text-xs text-white flex items-center gap-2">
              <Briefcase className="w-4 h-4 text-sky-300" />
              <span>Missions &amp; Financial Operations</span>
            </div>

            {data.organisations.length > 0 && (
              <NeoInset className="space-y-3">
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
                  <div className="lg:col-span-3 space-y-1">
                    <label className="block text-[11px] text-[#9E9CB5]">Target Operator</label>
                    <select
                      value={msnOrgId}
                      onChange={(e) => setMsnOrgId(e.target.value)}
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                    >
                      {data.organisations.map((o) => (
                        <option key={o.organisation.id} value={o.organisation.id}>
                          {o.organisation.legal_name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="lg:col-span-3">
                    <AirportSearchInput
                      label="Departure Airport (ICAO + Name)"
                      placeholder="Search departure (e.g. DNMM, Lagos)..."
                      onSelect={(airport) => {
                        setMsnDep(airport.icao_code);
                        setMsnDepName(airport.name);
                      }}
                    />
                  </div>
                  <div className="lg:col-span-3">
                    <AirportSearchInput
                      label="Arrival Airport (ICAO + Name)"
                      placeholder="Search arrival (e.g. EGLL, London)..."
                      onSelect={(airport) => {
                        setMsnArr(airport.icao_code);
                        setMsnArrName(airport.name);
                      }}
                    />
                  </div>
                  <div className="lg:col-span-1 space-y-1">
                    <label className="block text-[11px] text-[#9E9CB5]">Amount</label>
                    <input
                      value={msnAmount}
                      onChange={(e) => setMsnAmount(e.target.value)}
                      placeholder="Amount"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                    />
                  </div>
                  <div className="lg:col-span-2 flex justify-end">
                    <LiquidGlassButton
                      mode="blue"
                      disabled={!msnOrgId || msnDep.trim().length < 3 || msnArr.trim().length < 3}
                      onClick={() =>
                        runAdminAction(
                          async () => {
                            await occApi.adminCreateMission({
                              organisation_id: msnOrgId,
                              departure_airport: msnDep.trim().toUpperCase(),
                              ...(msnDepName ? { departure_airport_name: msnDepName } : {}),
                              arrival_airport: msnArr.trim().toUpperCase(),
                              ...(msnArrName ? { arrival_airport_name: msnArrName } : {}),
                              aircraft_category: 'HEAVY',
                              passenger_count: 8,
                              departure_date: new Date(Date.now() + 3 * 86400_000)
                                .toISOString()
                                .slice(0, 10),
                              disclosed_commercial_amount: msnAmount,
                              currency: msnCurrency,
                            });
                            setMsnDep('');
                            setMsnDepName('');
                            setMsnArr('');
                            setMsnArrName('');
                            setRouteClassification(null);
                          },
                          `Published charter mission ${msnDep} -> ${msnArr}.`,
                        )
                      }
                    >
                      Publish Mission
                    </LiquidGlassButton>
                  </div>
                </div>
                {(msnDep || msnArr || routeClassification) && (
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#9E9CB5] pt-1 border-t border-white/10">
                    {msnDep && (
                      <span>
                        From:{' '}
                        <span className="text-white font-mono-tabular">{msnDep}</span>
                        {msnDepName ? ` — ${msnDepName}` : ''}
                      </span>
                    )}
                    {msnArr && (
                      <span>
                        To:{' '}
                        <span className="text-white font-mono-tabular">{msnArr}</span>
                        {msnArrName ? ` — ${msnArrName}` : ''}
                      </span>
                    )}
                    {routeClassification && (
                      <span className="text-sky-300">
                        {routeClassification.jurisdiction_type}
                        {routeClassification.permit_required
                          ? ` · Permits required (${routeClassification.permit_deadline_hours}h)`
                          : ''}
                        {routeClassification.sovereign_countries.length > 0
                          ? ` · Countries: ${routeClassification.sovereign_countries.join(', ')}`
                          : ''}
                      </span>
                    )}
                  </div>
                )}
              </NeoInset>
            )}

            <div className="space-y-2">
              {data.missions.map((m) => (
                <NeoInset key={m.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <span className="text-white font-medium">
                      {m.mission_reference}: {m.departure_airport}
                      {m.departure_airport_name ? ` (${m.departure_airport_name})` : ''} →{' '}
                      {m.arrival_airport}
                      {m.arrival_airport_name ? ` (${m.arrival_airport_name})` : ''}
                    </span>{' '}
                    <span className="font-mono-tabular text-[#9E9CB5]">
                      · {m.disclosed_commercial_amount} {m.currency}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <AuthoritativeStateText status={m.status} />
                    {m.status === 'ACCEPTED' && (
                      <LiquidGlassButton
                        mode="emerald"
                        size="xs"
                        onClick={() =>
                          runAdminAction(
                            () =>
                              occApi.adminDecision({
                                action: 'COMPLETE_MISSION_AND_CREDIT',
                                resource_id: m.id,
                              }),
                            `Completed & settled ${m.mission_reference}.`,
                          )
                        }
                      >
                        Complete &amp; Settle Payout
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
              ))}

              {data.kyc_applications.map((k) => (
                <NeoInset key={k.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <span className="text-white font-medium">KYC: {k.legal_entity_name}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <AuthoritativeStateText status={k.status} />
                    {['SUBMITTED', 'PROVIDER_REVIEW', 'RESUBMITTED'].includes(k.status) && (
                      <LiquidGlassButton
                        mode="emerald"
                        size="xs"
                        onClick={() =>
                          runAdminAction(
                            () =>
                              occApi.adminDecision({
                                action: 'APPROVE_KYC',
                                resource_id: k.id,
                              }),
                            `Approved KYC for ${k.legal_entity_name}.`,
                          )
                        }
                      >
                        Approve KYC
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
              ))}

              {data.financial_accounts.map((fa) => (
                <NeoInset key={fa.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <span className="text-white font-medium">
                      Account Request: {fa.currency_code} ({fa.network})
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <AuthoritativeStateText status={fa.status} />
                    {fa.status !== 'ISSUED' && (
                      <LiquidGlassButton
                        mode="emerald"
                        size="xs"
                        onClick={() =>
                          runAdminAction(
                            () =>
                              occApi.adminDecision({
                                action: 'ISSUE_DVA',
                                resource_id: fa.id,
                              }),
                            'Issued financial account.',
                          )
                        }
                      >
                        Issue Account
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
              ))}

              {data.payout_destinations.map((dest) => (
                <NeoInset key={dest.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <span className="text-white font-medium">
                      Payout Destination: {dest.label} ({dest.account_identifier_masked})
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <AuthoritativeStateText status={dest.status} />
                    {dest.status !== 'VERIFIED' && (
                      <LiquidGlassButton
                        mode="emerald"
                        size="xs"
                        onClick={() =>
                          runAdminAction(
                            () =>
                              occApi.adminDecision({
                                action: 'VERIFY_DESTINATION',
                                resource_id: dest.id,
                              }),
                            `Verified destination ${dest.label}.`,
                          )
                        }
                      >
                        Verify Bank
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
              ))}

              {data.withdrawals.map((wd) => (
                <NeoInset key={wd.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <span className="text-white font-medium">
                      Withdrawal {wd.id}: {wd.amount} {wd.currency}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <AuthoritativeStateText status={wd.status} />
                    {['REQUESTED', 'PROCESSING'].includes(wd.status) && (
                      <LiquidGlassButton
                        mode="emerald"
                        size="xs"
                        onClick={() =>
                          runAdminAction(
                            () =>
                              occApi.adminDecision({
                                action: 'SETTLE_WITHDRAWAL',
                                resource_id: wd.id,
                              }),
                            `Settled withdrawal ${wd.id}.`,
                          )
                        }
                      >
                        Confirm Settlement
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
              ))}
            </div>
          </NeoCard>
        )}
      </main>
    </div>
  );
};
