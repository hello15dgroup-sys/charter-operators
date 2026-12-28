import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  FileCheck2,
  FileUp,
  Loader2,
  Radio,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { DocumentIntelligenceCard } from '../components/DocumentIntelligenceCard';
import MissionHeartbeatPanel from '../components/MissionHeartbeatPanel';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import { MissionIntelligencePanel } from '../components/MissionIntelligencePanel';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import { formatFileSize, validateDocumentFileSelection } from '../lib/fileValidation';
import { friendlyBackendMessage, humanizeDocumentType } from '../lib/plainLanguage';
import { occApi, type MissionOrmHeartbeat } from '../lib/api';
import type {
  AircraftRecord,
  MissionEngagement,
  MissionPayoutRecord,
  ResourceControls,
} from '../types/occ';

interface MissionsPivotViewProps {
  missions: Array<ResourceControls<MissionEngagement>>;
  fleet: Array<ResourceControls<AircraftRecord>>;
  missionPayouts: MissionPayoutRecord[];
  onSubmitQuote: (
    offerId: string,
    payload: { quoted_amount: string; currency: string; aircraft_id: string; notes: string },
  ) => Promise<void>;
  onAcknowledgeEngagement: (engagementId: string, payload: { aircraft_id: string }) => Promise<void>;
  onDeclineEngagement: (
    engagementId: string,
    payload: { reason_code: string; reason: string },
  ) => Promise<void>;
  onUploadMissionEvidenceFile: (missionRef: string, formData: FormData) => Promise<unknown>;
  onPreviewSignedFile: (signedPath: string, fileName: string) => void;
  onSimulateDeskWebhook: (eventType: string, resourceId: string) => Promise<void>;
  onSendHeartbeat: (
    missionRef: string,
    payload: { operational_status: string; location_reference: string },
  ) => Promise<void>;
  onReportIncident: (
    missionRef: string,
    payload: { incident_type: string; severity: string; reason: string },
  ) => Promise<void>;
  onRespondRecovery: (
    missionRef: string,
    payload: { recovery_request_id: string; response: string; reason: string },
  ) => Promise<void>;
  onSimulatePivotWebhook: (missionId: string, recoveryState: string) => Promise<void>;
  onNavigateFinance: () => void;
}

const READINESS_OPTIONS = [
  { value: 'PREPARING', label: 'Preparing aircraft & crew' },
  { value: 'HOT_READY', label: 'Ready for departure' },
  { value: 'NOT_READY', label: 'Not yet ready' },
  { value: 'DELAYED', label: 'Delayed' },
  { value: 'UNAVAILABLE', label: 'Unavailable' },
  { value: 'COMPLETED', label: 'Flight completed' },
];

export const MissionsPivotView: React.FC<MissionsPivotViewProps> = ({
  missions,
  fleet,
  missionPayouts,
  onSubmitQuote,
  onAcknowledgeEngagement,
  onDeclineEngagement,
  onUploadMissionEvidenceFile,
  onPreviewSignedFile,
  onSimulateDeskWebhook,
  onSendHeartbeat,
  onReportIncident,
  onRespondRecovery,
  onSimulatePivotWebhook,
  onNavigateFinance,
}) => {
  const readyFleet = fleet.filter(
    (a) =>
      a.data.authorisation_status === 'VERIFIED' &&
      a.data.maintenance_status === 'MAINTENANCE_READY',
  );

  const [selectedAircraft, setSelectedAircraft] = useState<Record<string, string>>({});
  const [quoteAmount, setQuoteAmount] = useState<Record<string, string>>({});
  const [quoteNotes, setQuoteNotes] = useState<Record<string, string>>({});
  const [evidenceType, setEvidenceType] = useState<Record<string, string>>({});
  const [evidenceNumber, setEvidenceNumber] = useState<Record<string, string>>({});
  const [evidenceFileObj, setEvidenceFileObj] = useState<Record<string, File | null>>({});
  const [evidenceFileErr, setEvidenceFileErr] = useState<Record<string, string | null>>({});
  const [uploadingEvidenceId, setUploadingEvidenceId] = useState<string | null>(null);
  const [readinessState, setReadinessState] = useState<Record<string, string>>({});
  const [readinessLoc, setReadinessLoc] = useState<Record<string, string>>({});
  const [incidentReason, setIncidentReason] = useState<Record<string, string>>({});
  const [expandedTimeline, setExpandedTimeline] = useState<Record<string, boolean>>({});
  const [ormHeartbeats, setOrmHeartbeats] = useState<MissionOrmHeartbeat[]>([]);
  const [ormHeartbeatError, setOrmHeartbeatError] = useState<string | null>(null);

  const refreshOrmHeartbeats = async () => {
    try {
      const rows = await occApi.getOrmMissionHeartbeats();
      setOrmHeartbeats(rows || []);
      setOrmHeartbeatError(null);
    } catch (error) {
      setOrmHeartbeatError(error instanceof Error ? error.message : 'ORM heartbeat status unavailable.');
    }
  };

  useEffect(() => {
    void refreshOrmHeartbeats();
    const interval = window.setInterval(() => void refreshOrmHeartbeats(), 15000);
    return () => window.clearInterval(interval);
  }, []);

  return (
    <div className="space-y-6">
      {/* Calm Operational Reminder */}
      <NeoInset className="flex flex-wrap items-center justify-between gap-3 text-xs text-[#CBD5E1]">
        <span>
          Review available mission opportunities, confirm assignments, and upload flight documentation here. Your Captain always retains final flight-release authority.
        </span>
      </NeoInset>

      {missions.length === 0 ? (
        <NeoCard className="text-center py-12 space-y-2">
          <div className="font-display-syncopate text-xs text-white">No missions yet</div>
          <p className="text-xs text-[#9E9CB5]">
            Once your company is operationally eligible and matched with a charter request, opportunities will appear here.
          </p>
        </NeoCard>
      ) : (
        missions.map((env) => {
          const m = env.data;
          const canQuote = env.permitted_actions.includes('SUBMIT_QUOTE');
          const canAccept = env.permitted_actions.includes('ACCEPT_OFFER');
          const canDecline = env.permitted_actions.includes('DECLINE_OFFER');
          const canEvidence = env.permitted_actions.includes('SUBMIT_MISSION_EVIDENCE');
          const canHeartbeat = env.permitted_actions.includes('SEND_HEARTBEAT');
          const canIncident = env.permitted_actions.includes('REPORT_INCIDENT');

          const isOffer = ['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(m.status);
          const isActive = m.status === 'ACCEPTED';
          const isCompleted = ['COMPLETED', 'CONCLUDED'].includes(m.status);
          const missionOrmHeartbeats = ormHeartbeats.filter((row) => row.mission_id === m.id);
          const payout = missionPayouts.find(
            (p) => p.mission_id === m.id || p.mission_reference === m.mission_reference,
          );

          const chosenAircraft =
            selectedAircraft[m.id] || m.assigned_aircraft_id || readyFleet[0]?.data.id || '';
          const assignedPlane = fleet.find((f) => f.data.id === m.assigned_aircraft_id)?.data;
          const qAmt = quoteAmount[m.id] ?? m.disclosed_commercial_amount;
          const qNotes = quoteNotes[m.id] ?? 'Standard sector tariff & handling.';
          const evType = evidenceType[m.id] ?? 'CREW_MANIFEST';
          const evNum = evidenceNumber[m.id] ?? '';
          const selectedFile = evidenceFileObj[m.id] || null;
          const selectedFileErr = evidenceFileErr[m.id] || null;
          const isUploadingThisMission = uploadingEvidenceId === m.id;
          const hbStatus =
            readinessState[m.id] ?? m.latest_heartbeat?.operational_status ?? 'HOT_READY';
          const hbLoc =
            readinessLoc[m.id] ?? m.latest_heartbeat?.location_reference ?? m.departure_airport;
          const incText = incidentReason[m.id] ?? 'Minor technical check delaying readiness.';

          const reusableDocs = m.reusable_compliance_docs || [];

          const stageEyebrow = isOffer
            ? 'New opportunity'
            : isActive
            ? 'Engagement confirmed · Active mission'
            : isCompleted
            ? 'Mission completed'
            : 'Mission record';

          return (
            <NeoCard key={m.id} className="space-y-5">
              {/* Header */}
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="text-[11px] uppercase tracking-widest text-sky-300">
                    {stageEyebrow} · {m.mission_reference}
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="font-display-syncopate text-base text-white">
                      {m.departure_airport} → {m.arrival_airport}
                    </h2>
                    <span className="text-slate-500">·</span>
                    <span className="font-mono-tabular text-sm text-emerald-300">
                      {Number(m.disclosed_commercial_amount).toLocaleString()} {m.currency}
                    </span>
                  </div>
                  {(m.departure_airport_name || m.arrival_airport_name || m.route_classification) && (
                    <div className="text-[11px] text-[#9E9CB5] flex flex-wrap items-center gap-2">
                      {(m.departure_airport_name || m.arrival_airport_name) && (
                        <span>
                          {m.departure_airport_name || m.departure_airport} →{' '}
                          {m.arrival_airport_name || m.arrival_airport}
                        </span>
                      )}
                      {m.route_classification && (
                        <>
                          {(m.departure_airport_name || m.arrival_airport_name) && <span>·</span>}
                          <span>
                            {m.route_classification.jurisdiction_type === 'INTERNATIONAL'
                              ? `International · Permit required (${m.route_classification.permit_deadline_hours}h)`
                              : m.route_classification.jurisdiction_type === 'DOMESTIC'
                              ? 'Domestic sector'
                              : 'Route jurisdiction pending'}
                          </span>
                        </>
                      )}
                    </div>
                  )}
                  <p className="text-xs text-[#B4B2C8]">
                    {m.aircraft_category} · {m.passenger_count} passengers · {m.required_capability}
                  </p>
                  <div className="text-[11px] text-[#9E9CB5]">
                    Departure: <span className="font-mono-tabular text-slate-200">{m.departure_date}</span>
                    {isOffer && (
                      <>
                        {' · '}Response needed by{' '}
                        <span className="font-mono-tabular text-amber-300">
                          {new Date(m.response_deadline).toLocaleString()}
                        </span>
                      </>
                    )}
                    {assignedPlane && (
                      <>
                        {' · '}Assigned aircraft:{' '}
                        <span className="font-mono-tabular text-white">
                          {assignedPlane.registration} ({assignedPlane.model})
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 shrink-0">
                  <AuthoritativeStateText status={env.status} />
                  {isActive && (
                    <LiquidGlassButton
                      mode="blue"
                      size="xs"
                      onClick={() => onSimulatePivotWebhook(m.id, 'RECOVERY_REQUESTED')}
                    >
                      <Radio className="w-3.5 h-3.5" />
                      <span>Simulate Readiness Check</span>
                    </LiquidGlassButton>
                  )}
                </div>
              </div>

              {missionOrmHeartbeats.length > 0 && (
                <div className="space-y-2">
                  {missionOrmHeartbeats.map((heartbeat) => (
                    <MissionHeartbeatPanel
                      key={heartbeat.operator_quote_id}
                      heartbeat={heartbeat}
                      onRefresh={() => void refreshOrmHeartbeats()}
                    />
                  ))}
                </div>
              )}
              {ormHeartbeatError && isActive && (
                <NeoInset className="border-amber-400/30 text-xs text-amber-200">
                  ORM availability status is temporarily unavailable. Do not rely on a local countdown or assume that an aircraft remains available.
                </NeoInset>
              )}

              {/* Plain-Language Schedule / Readiness Update Banner */}
              {m.pivot_recovery_state !== 'NORMAL' && m.pivot_recovery_state !== 'CLOSED' && (
                <NeoInset className="space-y-3 border-amber-400/30">
                  <div className="flex items-start gap-3">
                    <ShieldAlert className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs">
                      <div className="text-amber-300 font-medium">
                        {m.pivot_recovery_state === 'HOLD_AND_VERIFY'
                          ? 'Your mission confirmation is being reviewed'
                          : 'Please confirm your readiness for this mission'}
                      </div>
                      <p className="text-[#CBD5E1]">
                        {m.pivot_operator_notice
                          ? friendlyBackendMessage(m.pivot_operator_notice)
                          : 'Please confirm your crew and aircraft can still operate as scheduled.'}
                      </p>
                    </div>
                  </div>
                  {m.recovery_requests
                    .filter((r) => !r.response)
                    .map((rr) => (
                      <div
                        key={rr.recovery_request_id}
                        className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10 text-xs"
                      >
                        <span className="text-white">{rr.prompt}</span>
                        <div className="flex gap-2">
                          <LiquidGlassButton
                            mode="emerald"
                            size="xs"
                            onClick={() =>
                              onRespondRecovery(m.mission_reference, {
                                recovery_request_id: rr.recovery_request_id,
                                response: 'RECOVERED',
                                reason: 'Crew and aircraft confirmed ready for schedule.',
                              })
                            }
                          >
                            Confirm we are ready
                          </LiquidGlassButton>
                          <LiquidGlassButton
                            mode="crimson"
                            size="xs"
                            onClick={() =>
                              onRespondRecovery(m.mission_reference, {
                                recovery_request_id: rr.recovery_request_id,
                                response: 'UNABLE_TO_RECOVER',
                                reason: 'Aircraft unavailable within requested window.',
                              })
                            }
                          >
                            Unable to operate
                          </LiquidGlassButton>
                        </div>
                      </div>
                    ))}
                </NeoInset>
              )}

              {/* Mission Opportunity Actions */}
              {isOffer && (
                <NeoInset className="space-y-4">
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-white">What would you like to do?</div>
                    <p className="text-xs text-[#B4B2C8]">
                      Select an approved aircraft and submit a quotation, accept the offer, or decline if unavailable.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <select
                      value={chosenAircraft}
                      onChange={(e) =>
                        setSelectedAircraft((p) => ({ ...p, [m.id]: e.target.value }))
                      }
                      className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                    >
                      {readyFleet.length === 0 ? (
                        <option value="">No cleared aircraft available</option>
                      ) : (
                        readyFleet.map((a) => (
                          <option key={a.data.id} value={a.data.id}>
                            {a.data.registration} · {a.data.model}
                          </option>
                        ))
                      )}
                    </select>
                    <input
                      type="number"
                      value={qAmt}
                      onChange={(e) => setQuoteAmount((p) => ({ ...p, [m.id]: e.target.value }))}
                      placeholder="Quotation amount"
                      className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                    />
                    <input
                      value={qNotes}
                      onChange={(e) => setQuoteNotes((p) => ({ ...p, [m.id]: e.target.value }))}
                      placeholder="Notes for this quotation"
                      className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {canQuote && (
                      <LiquidGlassButton
                        mode="blue"
                        disabled={!chosenAircraft}
                        onClick={() =>
                          onSubmitQuote(m.id, {
                            quoted_amount: qAmt,
                            currency: m.currency,
                            aircraft_id: chosenAircraft,
                            notes: qNotes,
                          })
                        }
                      >
                        Submit quotation
                      </LiquidGlassButton>
                    )}
                    {canAccept && (
                      <LiquidGlassButton
                        mode="emerald"
                        disabled={!chosenAircraft}
                        onClick={() =>
                          onAcknowledgeEngagement(m.id, { aircraft_id: chosenAircraft })
                        }
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Accept offer</span>
                      </LiquidGlassButton>
                    )}
                    {canDecline && (
                      <LiquidGlassButton
                        mode="crimson"
                        onClick={() =>
                          onDeclineEngagement(m.id, {
                            reason_code: 'AIRCRAFT_UNAVAILABLE',
                            reason: 'Aircraft unavailable for requested schedule.',
                          })
                        }
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        <span>Decline offer</span>
                      </LiquidGlassButton>
                    )}
                  </div>
                </NeoInset>
              )}

              {(isOffer || isActive) && (
                <MissionIntelligencePanel
                  missionReference={m.mission_reference}
                  aircraftId={chosenAircraft}
                />
              )}

              {/* Confirmed Active Mission */}
              {isActive && (
                <div className="space-y-4">
                  <NeoInset className="text-xs space-y-1.5">
                    <div className="text-white font-medium">You have been assigned this mission.</div>
                    <p className="text-[#B4B2C8]">
                      Your participation has been confirmed. Upload mission-specific permits or flight plans below — valid company and aircraft certificates are reused automatically.
                    </p>
                  </NeoInset>

                  {/* Reusable Valid Company & Aircraft Certificates */}
                  {reusableDocs.length > 0 && (
                    <NeoInset className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-emerald-300 font-medium flex items-center gap-1.5">
                          <FileCheck2 className="w-4 h-4" />
                          <span>Already on file (No re-upload needed)</span>
                        </span>
                        <span className="text-[11px] text-[#9E9CB5]">
                          Valid company &amp; aircraft certificates reused for this flight
                        </span>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {reusableDocs.map((rd) => (
                          <div
                            key={rd.source_document_id}
                            className="rounded-xl bg-black/30 border border-white/5 px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
                          >
                            <div className="min-w-0">
                              <div className="text-slate-200 font-medium truncate">
                                {humanizeDocumentType(rd.document_type)}
                              </div>
                              <div className="text-[#9E9CB5] font-mono-tabular">
                                {rd.document_number} · Valid until {rd.expires_at}
                              </div>
                            </div>
                            <AuthoritativeStateText status={rd.status} />
                          </div>
                        ))}
                      </div>
                    </NeoInset>
                  )}

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {/* Required Mission Documents (Real Multipart Upload) */}
                    <NeoInset className="space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-display-syncopate text-xs text-white">
                          Mission Documents &amp; Permits
                        </span>
                        <span className="text-[10px] text-[#9E9CB5]">PDF/Image · Max 20 MB</span>
                      </div>
                      <p className="text-[11px] text-[#9E9CB5]">
                        Upload only the evidence applicable to this route and operation. Permits, airport slots and ground-handling confirmations are conditional; they are not universal requirements.
                      </p>

                      <div className="space-y-2">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <select
                            value={evType}
                            onChange={(e) =>
                              setEvidenceType((p) => ({ ...p, [m.id]: e.target.value }))
                            }
                            className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                          >
                            <option value="CREW_MANIFEST">Crew Manifest (mission-specific)</option>
                            {m.passenger_count > 0 && <option value="PASSENGER_MANIFEST">Passenger Manifest (passenger missions)</option>}
                            {m.route_classification?.jurisdiction_type === 'INTERNATIONAL' && (
                              <>
                                <option value="OVERFLIGHT_PERMIT">Overflight Permit (if required)</option>
                                <option value="LANDING_PERMIT">Landing Permit (if required)</option>
                              </>
                            )}
                            <option value="FLIGHT_PLAN_FILING">Flight Plan Filing (when required)</option>
                            <option value="SLOT_CONFIRMATION">Airport Slot Confirmation (when required)</option>
                            <option value="GROUND_HANDLING_CONFIRMATION">Ground Handling Confirmation (when required)</option>
                          </select>
                          <input
                            value={evNum}
                            onChange={(e) =>
                              setEvidenceNumber((p) => ({ ...p, [m.id]: e.target.value }))
                            }
                            placeholder="Permit or ref number (optional)"
                            className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                          />
                        </div>

                        <div className="flex flex-wrap gap-2 items-center">
                          <label className="flex-1 bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer hover:border-sky-400/50 flex items-center justify-between gap-2 min-w-[180px]">
                            <span className="truncate">
                              {selectedFile
                                ? `${selectedFile.name} (${formatFileSize(selectedFile.size)})`
                                : 'Choose PDF or image file...'}
                            </span>
                            <FileUp className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                            <input
                              type="file"
                              accept=".pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                              className="hidden"
                              onChange={(e) => {
                                const f = e.target.files?.[0] || null;
                                setEvidenceFileObj((p) => ({ ...p, [m.id]: f }));
                                setEvidenceFileErr((p) => ({
                                  ...p,
                                  [m.id]: f ? validateDocumentFileSelection(f) : null,
                                }));
                              }}
                            />
                          </label>

                          <LiquidGlassButton
                            mode="blue"
                            size="xs"
                            disabled={
                              !canEvidence ||
                              isUploadingThisMission ||
                              !selectedFile ||
                              Boolean(selectedFileErr)
                            }
                            onClick={async () => {
                              const msg = validateDocumentFileSelection(selectedFile);
                              if (msg || !selectedFile) {
                                setEvidenceFileErr((p) => ({
                                  ...p,
                                  [m.id]: msg || 'Please choose a file.',
                                }));
                                return;
                              }
                              setUploadingEvidenceId(m.id);
                              try {
                                const fd = new FormData();
                                fd.append('file', selectedFile);
                                fd.append('evidence_type', evType);
                                fd.append('declared_doc_type', evType);
                                if (evNum) fd.append('document_number', evNum);
                                await onUploadMissionEvidenceFile(m.mission_reference, fd);
                                setEvidenceFileObj((p) => ({ ...p, [m.id]: null }));
                                setEvidenceNumber((p) => ({ ...p, [m.id]: '' }));
                              } finally {
                                setUploadingEvidenceId(null);
                              }
                            }}
                          >
                            {isUploadingThisMission ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>Reading...</span>
                              </>
                            ) : (
                              <>
                                <FileUp className="w-3.5 h-3.5" />
                                <span>Upload</span>
                              </>
                            )}
                          </LiquidGlassButton>
                        </div>

                        {selectedFileErr && (
                          <div className="text-xs text-rose-300">{selectedFileErr}</div>
                        )}
                      </div>

                      <div className="space-y-2 pt-2 border-t border-white/10">
                        {m.evidence.length === 0 ? (
                          <div className="text-xs text-[#9E9CB5]">
                            Awaiting required mission-specific documents.
                          </div>
                        ) : (
                          m.evidence.map((ev) => {
                            const canApproveEv = [
                              'SUBMITTED',
                              'VALIDATION_PASSED',
                              'REVIEW_REQUIRED',
                              'UNDER_REVIEW',
                            ].includes(ev.status);
                            return (
                              <div
                                key={ev.id}
                                className="rounded-xl bg-black/30 border border-white/5 p-2.5 space-y-2"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                  <span className="text-slate-200 truncate">
                                    {humanizeDocumentType(ev.evidence_type)} · {ev.file_name} (v
                                    {ev.version})
                                  </span>
                                  <div className="flex items-center gap-2">
                                    <AuthoritativeStateText status={ev.status} />
                                    {canApproveEv && (
                                      <LiquidGlassButton
                                        mode="emerald"
                                        size="xs"
                                        onClick={() =>
                                          onSimulateDeskWebhook(
                                            'AVIATION_DESK_APPROVE_MISSION_EVIDENCE',
                                            ev.id,
                                          )
                                        }
                                      >
                                        Simulate Approval
                                      </LiquidGlassButton>
                                    )}
                                  </div>
                                </div>
                                {ev.latest_intelligence && (
                                  <DocumentIntelligenceCard
                                    intelligence={ev.latest_intelligence}
                                    fileName={ev.file_name}
                                    onPreviewFile={onPreviewSignedFile}
                                  />
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    </NeoInset>

                    {/* Operational Status Updates & Issue Reporting */}
                    <NeoInset className="space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-display-syncopate text-xs text-white flex items-center gap-1.5">
                          <Activity className="w-3.5 h-3.5 text-sky-300" />
                          <span>Operational Progress Update · Separate from ORM Aircraft Availability</span>
                        </span>
                        {m.latest_heartbeat && (
                          <AuthoritativeStateText status={m.latest_heartbeat.operational_status} />
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <select
                          value={hbStatus}
                          onChange={(e) =>
                            setReadinessState((p) => ({ ...p, [m.id]: e.target.value }))
                          }
                          className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                        >
                          {READINESS_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <input
                          value={hbLoc}
                          onChange={(e) =>
                            setReadinessLoc((p) => ({ ...p, [m.id]: e.target.value }))
                          }
                          placeholder="Airport"
                          className="w-24 bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase"
                        />
                        <LiquidGlassButton
                          statusContext={hbStatus}
                          size="xs"
                          disabled={!canHeartbeat}
                          onClick={() =>
                            onSendHeartbeat(m.mission_reference, {
                              operational_status: hbStatus,
                              location_reference: hbLoc,
                            })
                          }
                        >
                          Send update
                        </LiquidGlassButton>
                      </div>

                      <div className="pt-2 border-t border-white/10 flex flex-wrap gap-2">
                        <input
                          value={incText}
                          onChange={(e) =>
                            setIncidentReason((p) => ({ ...p, [m.id]: e.target.value }))
                          }
                          placeholder="Report a delay or technical issue"
                          className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white flex-1"
                        />
                        <LiquidGlassButton
                          mode="crimson"
                          size="xs"
                          disabled={!canIncident}
                          onClick={() =>
                            onReportIncident(m.mission_reference, {
                              incident_type: 'AIRCRAFT_UNAVAILABLE',
                              severity: 'HIGH',
                              reason: incText,
                            })
                          }
                        >
                          <AlertOctagon className="w-3.5 h-3.5" />
                          <span>Report issue</span>
                        </LiquidGlassButton>
                      </div>
                    </NeoInset>
                  </div>
                </div>
              )}

              {/* Mission Completion (Separate from Payment Settlement) */}
              {isCompleted && (
                <NeoInset className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="space-y-1 text-xs">
                    <div className="text-emerald-300 font-medium">
                      Mission successfully completed.
                    </div>
                    <p className="text-[#CBD5E1]">
                      Your engagement has been closed. Mission completion and payment settlement are tracked separately.
                    </p>
                    <div className="flex flex-wrap items-center gap-4 pt-1">
                      <AuthoritativeStateText label="Mission" status={m.status} />
                      <AuthoritativeStateText
                        label="Payment"
                        status={payout ? payout.status : 'PROCESSING'}
                      />
                    </div>
                  </div>
                  <LiquidGlassButton mode="blue" size="xs" onClick={onNavigateFinance}>
                    View mission payment
                  </LiquidGlassButton>
                </NeoInset>
              )}

              {/* Concise Recent Updates */}
              <div className="pt-2 border-t border-white/10 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] uppercase tracking-wider text-[#9E9CB5]">
                    Recent mission updates
                  </span>
                  {m.activity_log.length > 2 && (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedTimeline((p) => ({ ...p, [m.id]: !p[m.id] }))
                      }
                      className="text-[11px] text-sky-300 hover:underline"
                    >
                      {expandedTimeline[m.id] ? 'Show fewer' : 'Show all updates'}
                    </button>
                  )}
                </div>
                {(expandedTimeline[m.id] ? m.activity_log : m.activity_log.slice(0, 2)).map(
                  (act) => (
                    <div
                      key={act.id}
                      className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#B4B2C8]"
                    >
                      <span>{friendlyBackendMessage(act.event)}</span>
                      <span className="font-mono-tabular text-[11px] text-[#9E9CB5]">
                        {new Date(act.timestamp).toLocaleString()}
                      </span>
                    </div>
                  ),
                )}
              </div>
            </NeoCard>
          );
        })
      )}
    </div>
  );
};
