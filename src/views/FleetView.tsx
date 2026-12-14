import React, { useState } from 'react';
import { FileUp, Loader2, MapPin, Plane, Plus, Users, Wrench } from 'lucide-react';
import { AirportSearchInput } from '../components/AirportSearchInput';
import { DocumentIntelligenceCard } from '../components/DocumentIntelligenceCard';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import { formatFileSize, validateDocumentFileSelection } from '../lib/fileValidation';
import { friendlyBackendMessage, humanizeDocumentType } from '../lib/plainLanguage';
import type {
  AircraftRecord,
  AircraftModelOption,
  OnboardingReadiness,
  OperatingBase,
  OperatorDocument,
  PersonnelRecord,
  ResourceControls,
} from '../types/occ';

interface FleetViewProps {
  onboarding: OnboardingReadiness;
  bases: Array<ResourceControls<OperatingBase>>;
  fleet: Array<ResourceControls<AircraftRecord>>;
  aircraftModels: AircraftModelOption[];
  fleetDocuments: Array<ResourceControls<OperatorDocument>>;
  personnel: PersonnelRecord[];
  permissions: string[];
  onSubmitBase: (payload: {
    airport_icao: string;
    airport_iata?: string;
    airport_name: string;
    country: string;
    jurisdiction: string;
    base_type: string;
    operational_contact: { name: string; email: string; phone: string };
  }) => Promise<void>;
  onRegisterAircraft: (payload: {
    registration: string;
    manufacturer: string;
    model: string;
    aircraft_category: string;
    manufacturing_year: number;
    serial_number: string;
    passenger_capacity: number;
    ownership_type: string;
    home_base_id: string;
    home_base_icao: string;
  }) => Promise<void>;
  onUploadAircraftMedia: (aircraftId: string, formData: FormData) => Promise<unknown>;
  onSubmitMaintenance: (
    aircraftId: string,
    payload: { release_ref: string; next_inspection_due: string; notes: string },
  ) => Promise<void>;
  onUploadAircraftDocFile: (aircraftId: string, formData: FormData) => Promise<unknown>;
  onUploadMaintenanceFile: (aircraftId: string, formData: FormData) => Promise<unknown>;
  onRegisterPersonnel: (payload: {
    full_name: string;
    role: string;
    licence_number: string;
    issuing_authority: string;
    qualifications: string[];
  }) => Promise<void>;
  onUploadCrewDocFile: (personnelId: string, formData: FormData) => Promise<unknown>;
  onPreviewSignedFile: (signedPath: string, fileName: string) => void;
  onSimulateDeskWebhook: (eventType: string, resourceId: string) => Promise<void>;
}

export const FleetView: React.FC<FleetViewProps> = ({
  onboarding,
  bases,
  fleet,
  aircraftModels,
  fleetDocuments,
  personnel,
  permissions,
  onSubmitBase,
  onRegisterAircraft,
  onUploadAircraftMedia,
  onSubmitMaintenance,
  onUploadAircraftDocFile,
  onUploadMaintenanceFile,
  onRegisterPersonnel,
  onUploadCrewDocFile,
  onPreviewSignedFile,
  onSimulateDeskWebhook,
}) => {
  const [showNewBase, setShowNewBase] = useState(false);
  const [icao, setIcao] = useState('');
  const [iata, setIata] = useState('');
  const [airportName, setAirportName] = useState('');
  const [country, setCountry] = useState('');

  const [showNewAircraft, setShowNewAircraft] = useState(false);
  const [reg, setReg] = useState('');
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [manufacturingYear, setManufacturingYear] = useState(String(new Date().getUTCFullYear()));
  const [serialNumber, setSerialNumber] = useState('');
  const [passengerCapacity, setPassengerCapacity] = useState('');
  const [ownershipType, setOwnershipType] = useState('OWNED');
  const [homeBase, setHomeBase] = useState('');
  const [homeBaseLabel, setHomeBaseLabel] = useState('');
  const [mediaTargetId, setMediaTargetId] = useState<string | null>(null);
  const [aircraftMediaType, setAircraftMediaType] = useState<'IMAGE' | 'VIDEO' | 'VIRTUAL_TOUR'>('IMAGE');
  const [aircraftMediaFile, setAircraftMediaFile] = useState<File | null>(null);
  const [uploadingAircraftMedia, setUploadingAircraftMedia] = useState(false);
  const selectedAircraftModel = aircraftModels.find((item) => `${item.manufacturer}::${item.model}` === selectedModelKey);
  const selectedHomeBase = bases.find((item) => item.data.airport_icao.toUpperCase() === homeBase.toUpperCase())?.data;

  // Maintenance Release form state
  const [maintAircraftId, setMaintAircraftId] = useState<string | null>(null);
  const [maintDocType, setMaintDocType] = useState('MAINTENANCE_RELEASE');
  const [maintRef, setMaintRef] = useState('CRS-PART145-2026-901');
  const [maintExpiry, setMaintExpiry] = useState('2027-06-01');
  const [maintNotes, setMaintNotes] = useState(
    'Scheduled inspection completed and signed by certifying engineer.',
  );
  const [maintFile, setMaintFile] = useState<File | null>(null);
  const [maintFileError, setMaintFileError] = useState<string | null>(null);
  const [uploadingMaint, setUploadingMaint] = useState(false);

  // Aircraft Document upload form state
  const [acDocTargetId, setAcDocTargetId] = useState<string | null>(null);
  const [acDocType, setAcDocType] = useState('CERTIFICATE_OF_AIRWORTHINESS');
  const [acDocNum, setAcDocNum] = useState('COA-2026-8842');
  const [acDocExpiry, setAcDocExpiry] = useState('2027-10-15');
  const [acDocFile, setAcDocFile] = useState<File | null>(null);
  const [acDocError, setAcDocError] = useState<string | null>(null);
  const [uploadingAcDoc, setUploadingAcDoc] = useState(false);

  // Personnel & Crew Credential upload state
  const [showNewPersonnel, setShowNewPersonnel] = useState(false);
  const [crewName, setCrewName] = useState('Capt. Musa Abdullahi');
  const [crewRole, setCrewRole] = useState('PIC_CAPTAIN');
  const [crewLicence, setCrewLicence] = useState('NCAA-ATPL-55120');

  const [crewUploadId, setCrewUploadId] = useState<string | null>(null);
  const [crewDocType, setCrewDocType] = useState('PILOT_LICENCE');
  const [crewDocNum, setCrewDocNum] = useState('');
  const [crewDocExpiry, setCrewDocExpiry] = useState('2027-12-31');
  const [crewDocFile, setCrewDocFile] = useState<File | null>(null);
  const [crewDocError, setCrewDocError] = useState<string | null>(null);
  const [uploadingCrewDoc, setUploadingCrewDoc] = useState(false);

  const canManageBases = permissions.includes('MANAGE_BASES');
  const canManageFleet = permissions.includes('MANAGE_FLEET');
  const canSubmitMaint = permissions.includes('SUBMIT_MAINTENANCE');
  const canManagePersonnel = permissions.includes('MANAGE_PERSONNEL');

  return (
    <div className="space-y-6">
      {/* Overview Header */}
      <NeoCard className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-[11px] text-[#9E9CB5] uppercase tracking-widest">
            Aircraft, Operating Bases &amp; Crew Credentials
          </div>
          <h2 className="font-display-syncopate text-sm sm:text-base text-white mt-1">
            Let&apos;s get your operations ready.
          </h2>
          <p className="text-xs text-[#B4B2C8] mt-1">
            Register operating bases, upload aircraft certificates and maintenance releases, and keep individual crew licences current.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <AuthoritativeStateText label="Bases" status={onboarding.sections.bases} />
          <AuthoritativeStateText label="Fleet" status={onboarding.sections.fleet} />
          <AuthoritativeStateText label="Maintenance" status={onboarding.sections.maintenance} />
        </div>
      </NeoCard>

      {/* 1. Aircraft & Maintenance Readiness */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="font-display-syncopate text-xs sm:text-sm text-white flex items-center gap-2">
              <Plane className="w-4 h-4 text-sky-300" />
              <span>Aircraft &amp; Maintenance Readiness</span>
            </h3>
            <p className="text-xs text-[#9E9CB5] mt-0.5">
              Each aircraft has its own document vault. Approved airworthiness and radio licences are automatically reused on assigned missions.
            </p>
          </div>
          <LiquidGlassButton
            mode={canManageFleet ? 'blue' : 'locked'}
            disabled={!canManageFleet}
            onClick={() => setShowNewAircraft((v) => !v)}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add aircraft</span>
          </LiquidGlassButton>
        </div>

        {showNewAircraft && (
          <NeoInset className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <input value={reg} onChange={(e) => setReg(e.target.value.toUpperCase())}
                placeholder="Tail registration (e.g. 5N-WNG)"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase" />
              <select value={selectedModelKey} onChange={(e) => {
                  const key = e.target.value;
                  setSelectedModelKey(key);
                  const selected = aircraftModels.find((item) => `${item.manufacturer}::${item.model}` === key);
                  setPassengerCapacity(selected ? String(selected.max_passengers) : '');
                }}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                <option value="">Select approved aircraft model...</option>
                {aircraftModels.map((item) => (
                  <option key={`${item.manufacturer}::${item.model}`} value={`${item.manufacturer}::${item.model}`}>
                    {item.manufacturer} — {item.model}
                  </option>
                ))}
              </select>
              <input value={selectedAircraftModel?.manufacturer || ''} readOnly placeholder="Manufacturer from catalogue"
                className="bg-[#09090D] border border-white/10 rounded-xl px-3 py-2 text-xs text-[#9E9CB5]" />
              <input type="number" min="1900" max={new Date().getUTCFullYear()} value={manufacturingYear}
                onChange={(e) => setManufacturingYear(e.target.value)} placeholder="Manufacturing year"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white" />
              <input value={serialNumber} onChange={(e) => setSerialNumber(e.target.value.toUpperCase())}
                placeholder="Manufacturer serial number"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular" />
              <input type="number" min="1" max={selectedAircraftModel?.max_passengers || undefined}
                value={passengerCapacity} onChange={(e) => setPassengerCapacity(e.target.value)}
                placeholder={selectedAircraftModel ? `Seat count (catalogue max ${selectedAircraftModel.max_passengers})` : 'Select model first'}
                disabled={!selectedAircraftModel}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white disabled:opacity-40" />
              <select value={ownershipType} onChange={(e) => setOwnershipType(e.target.value)}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                <option value="OWNED">Owned aircraft</option>
                <option value="DRY_LEASE">Dry lease</option>
                <option value="ACMI_MANAGED">ACMI / managed aircraft</option>
              </select>
              <select value={selectedHomeBase?.id || ''} onChange={(e) => {
                  const base = bases.find((item) => item.data.id === e.target.value)?.data;
                  setHomeBase(base?.airport_icao || '');
                  setHomeBaseLabel(base ? `${base.airport_icao} — ${base.airport_name}` : '');
                }}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                <option value="">Select registered home base...</option>
                {bases.map((item) => <option key={item.data.id} value={item.data.id}>{item.data.airport_icao} — {item.data.airport_name}</option>)}
              </select>
            </div>
            {selectedAircraftModel && (
              <div className="text-[11px] text-[#9E9CB5]">
                Catalogue classification: {selectedAircraftModel.model_type || selectedAircraftModel.category}.
                Maximum certified model capacity in catalogue: {selectedAircraftModel.max_passengers} seats.
                Range: {selectedAircraftModel.range_nm ? `${selectedAircraftModel.range_nm.toLocaleString()} NM` : 'not listed'}.
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[11px] text-sky-300">{homeBaseLabel || 'A registered operating base is required.'}</span>
              <LiquidGlassButton mode="blue"
                disabled={!reg.trim() || !selectedAircraftModel || !serialNumber.trim()
                  || !Number.isInteger(Number(manufacturingYear)) || Number(manufacturingYear) < 1900
                  || !Number.isInteger(Number(passengerCapacity)) || Number(passengerCapacity) < 1
                  || Number(passengerCapacity) > (selectedAircraftModel?.max_passengers || 0) || !selectedHomeBase}
                onClick={async () => {
                  if (!selectedAircraftModel || !selectedHomeBase) return;
                  await onRegisterAircraft({
                    registration: reg.trim().toUpperCase(),
                    manufacturer: selectedAircraftModel.manufacturer,
                    model: selectedAircraftModel.model,
                    aircraft_category: selectedAircraftModel.model_type,
                    manufacturing_year: Number(manufacturingYear),
                    serial_number: serialNumber.trim().toUpperCase(),
                    passenger_capacity: Number(passengerCapacity),
                    ownership_type: ownershipType,
                    home_base_id: selectedHomeBase.id,
                    home_base_icao: selectedHomeBase.airport_icao,
                  });
                  setReg(''); setSelectedModelKey(''); setSerialNumber(''); setPassengerCapacity('');
                  setHomeBase(''); setHomeBaseLabel(''); setShowNewAircraft(false);
                }}>
                Save aircraft
              </LiquidGlassButton>
            </div>
          </NeoInset>
        )}

        <div className="space-y-3">
          {fleet.map((env) => {
            const ac = env.data;
            const allowMaint = env.permitted_actions.includes('SUBMIT_MAINTENANCE_RELEASE');
            const matchedBase = bases.find(
              (b) => b.data.airport_icao.toUpperCase() === ac.home_base_icao.toUpperCase(),
            )?.data;
            const docsForAircraft = fleetDocuments.filter(
              (d) => d.data.aircraft_id === ac.id || d.data.aircraft_uuid === ac.uuid,
            );

            return (
              <NeoInset key={ac.id} className="space-y-3">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <div className="w-10 h-10 rounded-full airframe-badge flex items-center justify-center text-sky-300 shrink-0">
                      <Plane className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-sm text-white">
                        <span className="font-display-syncopate text-xs">{ac.registration}</span>
                        <span className="text-slate-500">·</span>
                        <span>
                          {ac.manufacturer} {ac.model}
                        </span>
                        <span className="text-slate-500">·</span>
                        <span className="font-mono-tabular text-xs text-[#B4B2C8]">
                          Base {ac.home_base_icao}
                          {matchedBase ? ` (${matchedBase.airport_name})` : ''} · {ac.passenger_capacity} seats
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-4 text-xs mt-1.5">
                        <AuthoritativeStateText label="Approval" status={ac.authorisation_status} />
                        <AuthoritativeStateText
                          label="Maintenance"
                          status={ac.maintenance_status}
                        />
                      </div>
                      {env.operator_actionable_reason && (
                        <p className="text-xs text-[#B4B2C8] mt-1">
                          {friendlyBackendMessage(env.operator_actionable_reason)}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                    <LiquidGlassButton
                      mode={canManageFleet ? 'blue' : 'locked'}
                      size="xs"
                      disabled={!canManageFleet}
                      onClick={() => {
                        setMediaTargetId(mediaTargetId === ac.id ? null : ac.id);
                        setAircraftMediaFile(null);
                        setAircraftMediaType('IMAGE');
                      }}
                    >
                      <FileUp className="w-3.5 h-3.5" />
                      <span>Aircraft media</span>
                    </LiquidGlassButton>
                    <LiquidGlassButton
                      mode={canManageFleet ? 'blue' : 'locked'}
                      size="xs"
                      disabled={!canManageFleet}
                      onClick={() => {
                        setAcDocTargetId(acDocTargetId === ac.id ? null : ac.id);
                        setAcDocFile(null);
                        setAcDocError(null);
                      }}
                    >
                      <FileUp className="w-3.5 h-3.5" />
                      <span>Upload aircraft doc</span>
                    </LiquidGlassButton>
                    <LiquidGlassButton
                      statusContext={ac.maintenance_status}
                      disabled={!allowMaint || !canSubmitMaint}
                      onClick={() => {
                        setMaintAircraftId(maintAircraftId === ac.id ? null : ac.id);
                        setMaintDocType('MAINTENANCE_RELEASE');
                        setMaintFile(null);
                        setMaintFileError(null);
                      }}
                    >
                      <Wrench className="w-3.5 h-3.5" />
                      <span>Submit maintenance update</span>
                    </LiquidGlassButton>
                    {ac.maintenance_status === 'PENDING_RELEASE' && (
                      <LiquidGlassButton
                        mode="emerald"
                        size="xs"
                        onClick={() =>
                          onSimulateDeskWebhook('MAINTENANCE_DESK_RELEASE_AIRCRAFT', ac.id)
                        }
                      >
                        Simulate Clearance Approved
                      </LiquidGlassButton>
                    )}
                  </div>
                </div>

                {mediaTargetId === ac.id && (
                  <div className="pt-3 border-t border-white/10 space-y-3">
                    <div className="text-xs font-medium text-white">Aircraft images, videos and virtual tours</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <select value={aircraftMediaType} onChange={(e) => {
                        setAircraftMediaType(e.target.value as 'IMAGE' | 'VIDEO' | 'VIRTUAL_TOUR');
                        setAircraftMediaFile(null);
                      }} className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
                        <option value="IMAGE">Aircraft image</option>
                        <option value="VIDEO">Aircraft video</option>
                        <option value="VIRTUAL_TOUR">Virtual tour / 360° video</option>
                      </select>
                      <label className="bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer flex items-center justify-between gap-2">
                        <span className="truncate">{aircraftMediaFile ? `${aircraftMediaFile.name} (${formatFileSize(aircraftMediaFile.size)})` : 'Choose media (max 50 MB)'}</span>
                        <FileUp className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                        <input type="file" className="hidden"
                          accept={aircraftMediaType === 'IMAGE' ? 'image/jpeg,image/png,image/webp,image/heic,image/heif' : 'video/mp4,video/quicktime,video/webm'}
                          onChange={(e) => setAircraftMediaFile(e.target.files?.[0] || null)} />
                      </label>
                      <LiquidGlassButton mode="blue" size="xs" disabled={!aircraftMediaFile || uploadingAircraftMedia}
                        onClick={async () => {
                          if (!aircraftMediaFile) return;
                          setUploadingAircraftMedia(true);
                          try {
                            const fd = new FormData();
                            fd.append('file', aircraftMediaFile);
                            fd.append('media_type', aircraftMediaType);
                            await onUploadAircraftMedia(ac.id, fd);
                            setAircraftMediaFile(null);
                            setMediaTargetId(null);
                          } finally { setUploadingAircraftMedia(false); }
                        }}>
                        {uploadingAircraftMedia ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <span>Upload media</span>}
                      </LiquidGlassButton>
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                      {(ac.media || []).map((media) => (
                        <div key={media.id} className="rounded-xl border border-white/10 bg-black/25 overflow-hidden">
                          {media.media_type === 'IMAGE' && media.signed_url
                            ? <img src={media.signed_url} alt={media.file_name} className="w-full h-24 object-cover" />
                            : <a href={media.signed_url || undefined} target="_blank" rel="noreferrer" className="h-24 flex flex-col items-center justify-center gap-1 text-sky-300 text-[10px]">
                                <FileUp className="w-5 h-5" /><span>{media.media_type.replace('_',' ')}</span>
                              </a>}
                          <div className="p-2 text-[10px] text-[#B4B2C8] truncate">{media.file_name}</div>
                          <div className="px-2 pb-2 text-[9px] text-[#9E9CB5]">{media.review_status.replace('_',' ')}</div>
                        </div>
                      ))}
                    </div>
                    <p className="text-[10px] text-[#9E9CB5]">Private storage. Links expire after one hour. New uploads remain pending review until accepted by the 15D operations desk.</p>
                  </div>
                )}

                {/* Aircraft Document Upload Drawer */}
                {acDocTargetId === ac.id && (
                  <div className="pt-3 border-t border-white/10 space-y-2.5">
                    <div className="text-xs text-white font-medium">
                      Upload certificate for {ac.registration} (PDF or image, max 20 MB)
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                      <select
                        value={acDocType}
                        onChange={(e) => setAcDocType(e.target.value)}
                        className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                      >
                        <option value="CERTIFICATE_OF_AIRWORTHINESS">
                          Certificate of Airworthiness
                        </option>
                        <option value="AIRCRAFT_REGISTRATION_CERT">
                          Aircraft Registration Certificate
                        </option>
                        <option value="AIRWORTHINESS_REVIEW_CERTIFICATE">
                          Airworthiness Review Certificate
                        </option>
                        <option value="RADIO_LICENCE">Aircraft Radio Licence</option>
                      </select>
                      <input
                        value={acDocNum}
                        onChange={(e) => setAcDocNum(e.target.value)}
                        placeholder="Certificate number"
                        className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                      />
                      <input
                        type="date"
                        value={acDocExpiry}
                        onChange={(e) => setAcDocExpiry(e.target.value)}
                        className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                      />
                      <label className="bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer hover:border-sky-400/50 flex items-center justify-between gap-2">
                        <span className="truncate">
                          {acDocFile
                            ? `${acDocFile.name} (${formatFileSize(acDocFile.size)})`
                            : 'Choose PDF/image...'}
                        </span>
                        <FileUp className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                        <input
                          type="file"
                          accept=".pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0] || null;
                            setAcDocFile(f);
                            setAcDocError(f ? validateDocumentFileSelection(f) : null);
                          }}
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {acDocError ? (
                        <span className="text-xs text-rose-300">{acDocError}</span>
                      ) : (
                        <span className="text-[11px] text-[#9E9CB5]">
                          Stored securely under this airframe record.
                        </span>
                      )}
                      <LiquidGlassButton
                        mode="blue"
                        size="xs"
                        disabled={uploadingAcDoc || !acDocFile || Boolean(acDocError)}
                        onClick={async () => {
                          const msg = validateDocumentFileSelection(acDocFile);
                          if (msg || !acDocFile) {
                            setAcDocError(msg || 'Please select a file.');
                            return;
                          }
                          setUploadingAcDoc(true);
                          try {
                            const fd = new FormData();
                            fd.append('file', acDocFile);
                            fd.append('declared_doc_type', acDocType);
                            fd.append(
                              'title',
                              `${humanizeDocumentType(acDocType)} — ${ac.registration}`,
                            );
                            fd.append('document_number', acDocNum);
                            fd.append('expires_at', acDocExpiry);
                            await onUploadAircraftDocFile(ac.id, fd);
                            setAcDocTargetId(null);
                            setAcDocFile(null);
                          } finally {
                            setUploadingAcDoc(false);
                          }
                        }}
                      >
                        {uploadingAcDoc ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>We are reading your document...</span>
                          </>
                        ) : (
                          <span>Upload &amp; Check</span>
                        )}
                      </LiquidGlassButton>
                    </div>
                  </div>
                )}

                {/* Aircraft Maintenance Evidence Drawer */}
                {maintAircraftId === ac.id && (
                  <div className="pt-3 border-t border-white/10 space-y-3">
                    <div className="text-xs font-medium text-white">
                      Maintenance evidence for {ac.registration}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                      <select
                        value={maintDocType}
                        onChange={(e) => {
                          setMaintDocType(e.target.value);
                          setMaintFile(null);
                          setMaintFileError(null);
                        }}
                        className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                      >
                        <option value="MAINTENANCE_RELEASE">Maintenance release / CRS</option>
                        <option value="AIRCRAFT_MEL">Approved aircraft MEL</option>
                        <option value="LATEST_MAINTENANCE_LOG">Latest maintenance log</option>
                        <option value="DEFERRED_DEFECT_REGISTER">Deferred defect register (if separate)</option>
                      </select>
                      <input
                        value={maintRef}
                        onChange={(e) => setMaintRef(e.target.value)}
                        placeholder="Reference / revision (optional)"
                        className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                      />
                      {maintDocType === 'MAINTENANCE_RELEASE' && (
                        <input
                          type="date"
                          value={maintExpiry}
                          onChange={(e) => setMaintExpiry(e.target.value)}
                          className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                          aria-label="Next inspection due"
                        />
                      )}
                      <input
                        value={maintNotes}
                        onChange={(e) => setMaintNotes(e.target.value)}
                        placeholder="Short note for the reviewer (optional)"
                        className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                      />
                      <label className="bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer hover:border-sky-400/50 flex items-center justify-between gap-2">
                        <span className="truncate">
                          {maintFile
                            ? `${maintFile.name} (${formatFileSize(maintFile.size)})`
                            : 'Choose PDF/image evidence...'}
                        </span>
                        <FileUp className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                        <input
                          type="file"
                          accept=".pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0] || null;
                            setMaintFile(file);
                            setMaintFileError(file ? validateDocumentFileSelection(file) : null);
                          }}
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {maintFileError ? (
                        <span className="text-xs text-rose-300">{maintFileError}</span>
                      ) : maintDocType === 'MAINTENANCE_RELEASE' && !maintFile ? (
                        <span className="text-[11px] text-amber-200">
                          No file attached: this records a maintenance status update only and will not satisfy the maintenance release evidence requirement in Mission Intelligence.
                        </span>
                      ) : (
                        <span className="text-[11px] text-[#9E9CB5]">
                          Upload the current approved MEL and the latest maintenance log once. They remain on the aircraft record and are reused for later missions; upload again when the department issues a new revision or log.
                        </span>
                      )}
                      <LiquidGlassButton
                        mode="blue"
                        disabled={uploadingMaint || Boolean(maintFileError) || (!maintFile && maintDocType !== 'MAINTENANCE_RELEASE')}
                        onClick={async () => {
                          setUploadingMaint(true);
                          try {
                            if (maintFile) {
                              const fd = new FormData();
                              fd.append('file', maintFile);
                              fd.append('declared_doc_type', maintDocType);
                              if (maintRef.trim()) fd.append('document_number', maintRef.trim());
                              if (maintDocType === 'MAINTENANCE_RELEASE') {
                                fd.append('release_ref', maintRef);
                                fd.append('next_inspection_due', maintExpiry);
                                fd.append('expires_at', maintExpiry);
                              }
                              fd.append('notes', maintNotes);
                              await onUploadMaintenanceFile(ac.id, fd);
                            } else {
                              await onSubmitMaintenance(ac.id, {
                                release_ref: maintRef,
                                next_inspection_due: maintExpiry,
                                notes: maintNotes,
                              });
                            }
                            setMaintAircraftId(null);
                            setMaintFile(null);
                          } finally {
                            setUploadingMaint(false);
                          }
                        }}
                      >
                        {uploadingMaint ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Reviewing document...</span>
                          </>
                        ) : (
                          <span>{maintFile ? 'Submit maintenance evidence' : 'Record status update only'}</span>
                        )}
                      </LiquidGlassButton>
                    </div>
                  </div>
                )}

                {/* Fleet Documents linked to this Aircraft */}
                {docsForAircraft.length > 0 && (
                  <div className="pt-3 border-t border-white/10 space-y-2">
                    <div className="text-[11px] uppercase tracking-wider text-[#9E9CB5]">
                      Aircraft documents ({docsForAircraft.length})
                    </div>
                    <div className="space-y-2">
                      {docsForAircraft.map((dEnv) => {
                        const d = dEnv.data;
                        const canApproveDoc = [
                          'VALIDATION_PASSED',
                          'REVIEW_REQUIRED',
                          'SUBMITTED',
                          'UNDER_REVIEW',
                        ].includes(dEnv.status);
                        return (
                          <div
                            key={d.id}
                            className="rounded-xl bg-black/30 border border-white/5 p-2.5 space-y-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div>
                                <span className="text-white font-medium">{d.title}</span>{' '}
                                <span className="font-mono-tabular text-[#9E9CB5]">
                                  · {d.document_number} · Valid until {d.expires_at}
                                </span>
                              </div>
                              <div className="flex items-center gap-2">
                                <AuthoritativeStateText status={dEnv.status} />
                                {canApproveDoc && (
                                  <LiquidGlassButton
                                    mode="emerald"
                                    size="xs"
                                    onClick={() =>
                                      onSimulateDeskWebhook('AVIATION_DESK_APPROVE_DOCUMENT', d.id)
                                    }
                                  >
                                    Simulate Approval
                                  </LiquidGlassButton>
                                )}
                              </div>
                            </div>
                            {d.latest_intelligence && (
                              <DocumentIntelligenceCard
                                intelligence={d.latest_intelligence}
                                fileName={d.versions[d.versions.length - 1]?.file_name}
                                onPreviewFile={onPreviewSignedFile}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </NeoInset>
            );
          })}
        </div>
      </NeoCard>

      {/* 2. Operating Bases & Crew Personnel */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <NeoCard className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
                <MapPin className="w-4 h-4 text-sky-300" />
                <span>Operating Bases</span>
              </h3>
              <p className="text-[11px] text-[#9E9CB5] mt-0.5">
                Airports your company operates from
              </p>
            </div>
            <LiquidGlassButton
              mode={canManageBases ? 'blue' : 'locked'}
              size="xs"
              disabled={!canManageBases}
              onClick={() => setShowNewBase((v) => !v)}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add base</span>
            </LiquidGlassButton>
          </div>

          {showNewBase && (
            <NeoInset className="space-y-3">
              <AirportSearchInput
                label="Search airfield directory"
                placeholder="Search ICAO, IATA, airport name, or city (min 2 chars)..."
                onSelect={(airport) => {
                  setIcao(airport.icao_code.slice(0, 4));
                  setIata(airport.iata_code || '');
                  setAirportName(airport.name);
                  setCountry(airport.country || '');
                }}
              />
              <div className="grid grid-cols-3 gap-2">
                <input
                  value={icao}
                  onChange={(e) => setIcao(e.target.value.toUpperCase())}
                  maxLength={4}
                  placeholder="ICAO (4 chars)"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase"
                />
                <input
                  value={airportName}
                  onChange={(e) => setAirportName(e.target.value)}
                  placeholder="Airport name"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white col-span-2"
                />
              </div>
              <div className="flex gap-2">
                <input
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  placeholder="Country (e.g. NG, GB)"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white flex-1"
                />
                <LiquidGlassButton
                  mode="blue"
                  size="xs"
                  disabled={icao.trim().length !== 4 || !airportName.trim()}
                  onClick={async () => {
                    await onSubmitBase({
                      airport_icao: icao.trim().toUpperCase(),
                      ...(iata ? { airport_iata: iata } : {}),
                      airport_name: airportName.trim(),
                      country: country.trim() || 'International',
                      jurisdiction: 'ICAO',
                      base_type: 'SECONDARY',
                      operational_contact: {
                        name: 'Base Dispatch',
                        email: 'ops@operator.aero',
                        phone: '+2348000000000',
                      },
                    });
                    setIcao('');
                    setIata('');
                    setAirportName('');
                    setCountry('');
                    setShowNewBase(false);
                  }}
                >
                  Submit base
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          <div className="space-y-2.5">
            {bases.map((env) => {
              const b = env.data;
              return (
                <NeoInset key={b.id} className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs text-white">
                      <span className="font-display-syncopate mr-2">{b.airport_icao}</span>
                      {b.airport_name}
                    </div>
                    <div className="text-[11px] text-[#9E9CB5] mt-0.5">
                      {b.country} ·{' '}
                      {b.base_type === 'PRIMARY' ? 'Primary base' : 'Secondary base'}
                    </div>
                  </div>
                  <AuthoritativeStateText status={env.status} />
                </NeoInset>
              );
            })}
          </div>
        </NeoCard>

        {/* Flight Crew & Individual Credentials */}
        <NeoCard className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
                <Users className="w-4 h-4 text-sky-300" />
                <span>Flight Crew &amp; Credentials</span>
              </h3>
              <p className="text-[11px] text-[#9E9CB5] mt-0.5">
                Crew readiness is tracked per individual and stays separate from company approvals
              </p>
            </div>
            <LiquidGlassButton
              mode={canManagePersonnel ? 'blue' : 'locked'}
              size="xs"
              disabled={!canManagePersonnel}
              onClick={() => setShowNewPersonnel((v) => !v)}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add crew</span>
            </LiquidGlassButton>
          </div>

          {showNewPersonnel && (
            <NeoInset className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={crewName}
                  onChange={(e) => setCrewName(e.target.value)}
                  placeholder="Full name"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                />
                <select
                  value={crewRole}
                  onChange={(e) => setCrewRole(e.target.value)}
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                >
                  <option value="PIC_CAPTAIN">Captain (Pilot in Command)</option>
                  <option value="FIRST_OFFICER">First Officer</option>
                  <option value="DISPATCHER">Flight Dispatcher</option>
                  <option value="CERTIFYING_ENGINEER">Certifying Engineer</option>
                </select>
              </div>
              <div className="flex gap-2">
                <input
                  value={crewLicence}
                  onChange={(e) => setCrewLicence(e.target.value)}
                  placeholder="Licence number"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular flex-1"
                />
                <LiquidGlassButton
                  mode="blue"
                  size="xs"
                  onClick={async () => {
                    await onRegisterPersonnel({
                      full_name: crewName,
                      role: crewRole,
                      licence_number: crewLicence,
                      issuing_authority: 'NCAA',
                      qualifications: ['Type Rated'],
                    });
                    setShowNewPersonnel(false);
                  }}
                >
                  Save crew
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          <div className="space-y-3">
            {personnel.length === 0 ? (
              <NeoInset className="text-xs text-[#9E9CB5]">No crew records added yet.</NeoInset>
            ) : (
              personnel.map((p) => {
                const crewDocs = p.crew_documents || [];
                return (
                  <NeoInset key={p.id} className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="text-xs text-white font-medium">{p.full_name}</div>
                        <div className="font-mono-tabular text-[11px] text-[#9E9CB5] mt-0.5">
                          {p.licence_number} · {p.qualifications.join(', ')}
                        </div>
                        {p.credential_summary && (
                          <div className="text-[11px] text-[#B4B2C8] mt-0.5">
                            {p.credential_summary}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <AuthoritativeStateText
                          label="Crew readiness"
                          status={p.credential_readiness || p.status}
                        />
                        <LiquidGlassButton
                          mode={canManagePersonnel ? 'blue' : 'locked'}
                          size="xs"
                          disabled={!canManagePersonnel}
                          onClick={() => {
                            setCrewUploadId(crewUploadId === p.id ? null : p.id);
                            setCrewDocNum(p.licence_number);
                            setCrewDocFile(null);
                            setCrewDocError(null);
                          }}
                        >
                          <FileUp className="w-3 h-3" />
                          <span>Upload credential</span>
                        </LiquidGlassButton>
                      </div>
                    </div>

                    {crewUploadId === p.id && (
                      <div className="pt-2.5 border-t border-white/10 space-y-2">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <select
                            value={crewDocType}
                            onChange={(e) => setCrewDocType(e.target.value)}
                            className="bg-[#09090D] border border-white/15 rounded-xl px-2.5 py-1.5 text-xs text-white"
                          >
                            <option value="PILOT_LICENCE">Pilot Licence (ATPL / CPL)</option>
                            <option value="MEDICAL_CERTIFICATE">Class 1 Aviation Medical</option>
                            <option value="TYPE_RATING_ENDORSEMENT">Type Rating &amp; Proficiency</option>
                            <option value="ENGINEER_LICENCE">Maintenance Engineer Licence</option>
                          </select>
                          <input
                            value={crewDocNum}
                            onChange={(e) => setCrewDocNum(e.target.value)}
                            placeholder="Licence / medical no."
                            className="bg-[#09090D] border border-white/15 rounded-xl px-2.5 py-1.5 text-xs text-white font-mono-tabular"
                          />
                          <input
                            type="date"
                            value={crewDocExpiry}
                            onChange={(e) => setCrewDocExpiry(e.target.value)}
                            className="bg-[#09090D] border border-white/15 rounded-xl px-2.5 py-1.5 text-xs text-white"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="flex-1 bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-1.5 text-xs text-[#B4B2C8] cursor-pointer hover:border-sky-400/50 flex items-center justify-between gap-2">
                            <span className="truncate">
                              {crewDocFile
                                ? `${crewDocFile.name} (${formatFileSize(crewDocFile.size)})`
                                : 'Choose PDF or image (max 20 MB)...'}
                            </span>
                            <FileUp className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                            <input
                              type="file"
                              accept=".pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                              className="hidden"
                              onChange={(e) => {
                                const f = e.target.files?.[0] || null;
                                setCrewDocFile(f);
                                setCrewDocError(f ? validateDocumentFileSelection(f) : null);
                              }}
                            />
                          </label>
                          <LiquidGlassButton
                            mode="blue"
                            size="xs"
                            disabled={uploadingCrewDoc || !crewDocFile || Boolean(crewDocError)}
                            onClick={async () => {
                              const msg = validateDocumentFileSelection(crewDocFile);
                              if (msg || !crewDocFile) {
                                setCrewDocError(msg || 'Please choose a file.');
                                return;
                              }
                              setUploadingCrewDoc(true);
                              try {
                                const fd = new FormData();
                                fd.append('file', crewDocFile);
                                fd.append('declared_doc_type', crewDocType);
                                fd.append('title', `${humanizeDocumentType(crewDocType)} — ${p.full_name}`);
                                fd.append('document_number', crewDocNum);
                                fd.append('expires_at', crewDocExpiry);
                                fd.append('issuing_authority', p.issuing_authority);
                                await onUploadCrewDocFile(p.id, fd);
                                setCrewUploadId(null);
                                setCrewDocFile(null);
                              } finally {
                                setUploadingCrewDoc(false);
                              }
                            }}
                          >
                            {uploadingCrewDoc ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                <span>Reading...</span>
                              </>
                            ) : (
                              <span>Submit credential</span>
                            )}
                          </LiquidGlassButton>
                        </div>
                        {crewDocError && <div className="text-xs text-rose-300">{crewDocError}</div>}
                      </div>
                    )}

                    {crewDocs.length > 0 && (
                      <div className="pt-2 border-t border-white/5 space-y-2">
                        {crewDocs.map((cd) => {
                          const canApproveCrewDoc = [
                            'VALIDATION_PASSED',
                            'REVIEW_REQUIRED',
                            'SUBMITTED',
                            'UNDER_REVIEW',
                          ].includes(cd.status);
                          return (
                            <div
                              key={cd.id}
                              className="rounded-xl bg-black/30 border border-white/5 p-2 space-y-1.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                <span className="text-slate-200">
                                  {cd.title} · <span className="font-mono-tabular">{cd.document_number}</span> (Valid until {cd.expires_at})
                                </span>
                                <div className="flex items-center gap-2">
                                  <AuthoritativeStateText status={cd.status} />
                                  {canApproveCrewDoc && (
                                    <LiquidGlassButton
                                      mode="emerald"
                                      size="xs"
                                      onClick={() =>
                                        onSimulateDeskWebhook('AVIATION_DESK_APPROVE_CREW_DOCUMENT', cd.id)
                                      }
                                    >
                                      Simulate Approval
                                    </LiquidGlassButton>
                                  )}
                                </div>
                              </div>
                              {cd.latest_intelligence && (
                                <DocumentIntelligenceCard
                                  intelligence={cd.latest_intelligence}
                                  fileName={cd.versions[cd.versions.length - 1]?.file_name}
                                  onPreviewFile={onPreviewSignedFile}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </NeoInset>
                );
              })
            )}
          </div>
        </NeoCard>
      </div>
    </div>
  );
};
