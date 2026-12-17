import React, { useState } from 'react';
import { Clock, FileCheck2, Loader2, Plus, Upload } from 'lucide-react';
import { DocumentIntelligenceCard } from '../components/DocumentIntelligenceCard';
import { OperatorSlePanel } from '../components/OperatorSlePanel';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import { formatFileSize, validateDocumentFileSelection } from '../lib/fileValidation';
import {
  friendlyBackendMessage,
  humanizeDocumentType,
  humanizeStatus,
  translateRestrictionToThreePart,
} from '../lib/plainLanguage';
import type {
  DocumentExpirationRecord,
  DocumentIntelligenceSummary,
  DocumentRequirement,
  OnboardingReadiness,
  OperatorDocument,
  ResourceControls,
} from '../types/occ';

interface ComplianceViewProps {
  organisationName: string;
  signerName: string;
  signerEmail: string;
  onSleAccepted: () => void;
  onboarding: OnboardingReadiness;
  requirements: DocumentRequirement[];
  documents: Array<ResourceControls<OperatorDocument>>;
  expirations: DocumentExpirationRecord[];
  permissions: string[];
  onUploadOperatorDocumentFile: (
    formData: FormData,
  ) => Promise<{ document_intelligence?: DocumentIntelligenceSummary } | undefined>;
  onReplaceDocumentFile: (
    id: string,
    formData: FormData,
  ) => Promise<{ document_intelligence?: DocumentIntelligenceSummary } | undefined>;
  onPreviewSignedFile: (signedPath: string, fileName: string) => void;
  onSimulateDeskWebhook: (eventType: string, resourceId: string) => Promise<void>;
}

export const ComplianceView: React.FC<ComplianceViewProps> = ({
  organisationName,
  signerName,
  signerEmail,
  onSleAccepted,
  onboarding,
  requirements,
  documents,
  expirations,
  permissions,
  onUploadOperatorDocumentFile,
  onReplaceDocumentFile,
  onPreviewSignedFile,
  onSimulateDeskWebhook,
}) => {
  const [replacingDocId, setReplacingDocId] = useState<string | null>(null);
  const [replaceSelectedFile, setReplaceSelectedFile] = useState<File | null>(null);
  const [replaceNumber, setReplaceNumber] = useState('');
  const [replaceExpiry, setReplaceExpiry] = useState('2027-12-31');
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [uploadingReplace, setUploadingReplace] = useState(false);

  const [showNewDoc, setShowNewDoc] = useState(false);
  const [newDocType, setNewDocType] = useState('INSURANCE_CERTIFICATE');
  const [newDocTitle, setNewDocTitle] = useState('Aviation Insurance Certificate');
  const [newDocAuthority, setNewDocAuthority] = useState('Civil Aviation Authority');
  const [newDocNumber, setNewDocNumber] = useState('POL-2026-9910');
  const [newDocExpiry, setNewDocExpiry] = useState('2027-11-30');
  const [newSelectedFile, setNewSelectedFile] = useState<File | null>(null);
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [uploadingNew, setUploadingNew] = useState(false);

  const canSubmitDoc = permissions.includes('SUBMIT_DOCUMENTS');
  const docRestrictions = onboarding.restrictions.filter((r) =>
    r.domain === 'AVIATION' && r.code.startsWith('DOC_'),
  );
  const operatorDocs = documents.filter((d) => d.data.scope === 'operator' && d.data.stakeholder_type === 'operator');
  const coreCompanyRequirements = requirements.filter((req) =>
    req.scope === 'operator' &&
    req.requirement_level === 'MANDATORY' &&
    ['AIR_OPERATOR_CERTIFICATE', 'OPERATIONS_SPECIFICATIONS', 'INSURANCE_CERTIFICATE'].includes(req.document_type),
  );
  const urgentExpirations = expirations.filter((e) =>
    ['EXPIRED', 'WITHIN_24H', 'WITHIN_7D', 'WITHIN_30D'].includes(e.alert_tier),
  );

  return (
    <div className="space-y-6">
      <OperatorSlePanel organisationName={organisationName} signerName={signerName} signerEmail={signerEmail} onAccepted={onSleAccepted} />
      {/* Heading */}
      <NeoCard className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-[11px] text-[#9E9CB5] uppercase tracking-widest">
            Company Documents &amp; Approvals
          </div>
          <h2 className="font-display-syncopate text-sm sm:text-base text-white mt-1">
            Let&apos;s get your operations ready.
          </h2>
          <p className="text-xs text-[#B4B2C8] mt-1">
            Upload PDF or image copies of your Air Operator Certificate, operating approvals, and insurance. Accepted company documents are reused automatically for missions.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <AuthoritativeStateText label="Documents" status={onboarding.sections.documents} />
          <LiquidGlassButton
            mode={canSubmitDoc ? 'blue' : 'locked'}
            disabled={!canSubmitDoc}
            onClick={() => setShowNewDoc((v) => !v)}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Upload document</span>
          </LiquidGlassButton>
        </div>
      </NeoCard>

      {/* Expiry Alerts */}
      {urgentExpirations.length > 0 && (
        <NeoCard className="space-y-3 border-amber-400/20">
          <div className="text-xs font-medium text-amber-300 flex items-center gap-2">
            <Clock className="w-4 h-4" />
            <span>Document validity reminders</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {urgentExpirations.map((exp) => (
              <NeoInset
                key={exp.id}
                className="flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="text-white font-medium truncate">{exp.title}</div>
                  <div className="text-[11px] text-[#B4B2C8]">
                    {exp.days_remaining <= 0
                      ? `Expired on ${exp.expires_at}`
                      : `Expires in ${exp.days_remaining} day${exp.days_remaining === 1 ? '' : 's'} (${exp.expires_at})`}
                  </div>
                </div>
                <AuthoritativeStateText
                  status={exp.alert_tier === 'EXPIRED' ? 'EXPIRED' : 'REQUIRES_RESUBMISSION'}
                />
              </NeoInset>
            ))}
          </div>
        </NeoCard>
      )}

      {/* What Needs Attention */}
      {docRestrictions.length > 0 && (
        <NeoCard className="space-y-3">
          <div className="text-xs font-medium text-amber-300">Needs your attention</div>
          <div className="space-y-3">
            {docRestrictions.map((r) => {
              const explained = translateRestrictionToThreePart(
                r.reason,
                r.title,
                r.required_action,
              );
              return (
                <NeoInset
                  key={r.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs"
                >
                  <div className="space-y-1">
                    <div className="text-white font-medium">{explained.whatHappened}</div>
                    <div className="text-[#B4B2C8]">{explained.whatItMeans}</div>
                    <div className="text-amber-300">{explained.whatToDoNext}</div>
                  </div>
                  <LiquidGlassButton
                    mode="amber"
                    size="xs"
                    disabled={!canSubmitDoc}
                    onClick={() => setReplacingDocId(r.affected_resource_id)}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload replacement document</span>
                  </LiquidGlassButton>
                </NeoInset>
              );
            })}
          </div>
        </NeoCard>
      )}

      {/* Real Multipart Upload Form */}
      {showNewDoc && (
        <NeoCard className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs text-white font-medium">Submit a company certificate</div>
            <span className="text-[11px] text-[#9E9CB5]">PDF, JPG, PNG, WEBP, HEIC · Max 20 MB</span>
          </div>
          <NeoInset className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <select
                value={newDocType}
                onChange={(e) => {
                  setNewDocType(e.target.value);
                  setNewDocTitle(humanizeDocumentType(e.target.value));
                }}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              >
                <option value="AIR_OPERATOR_CERTIFICATE">Air Operator Certificate (AOC)</option>
                <option value="OPERATIONS_SPECIFICATIONS">Operations Specifications</option>
                <option value="INSURANCE_CERTIFICATE">Aviation Insurance Certificate</option>
              </select>
              <input
                value={newDocTitle}
                onChange={(e) => setNewDocTitle(e.target.value)}
                placeholder="Document name"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <input
                value={newDocAuthority}
                onChange={(e) => setNewDocAuthority(e.target.value)}
                placeholder="Issuing authority"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <input
                value={newDocNumber}
                onChange={(e) => setNewDocNumber(e.target.value)}
                placeholder="Certificate number"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
              <input
                type="date"
                value={newDocExpiry}
                onChange={(e) => setNewDocExpiry(e.target.value)}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <label className="bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer hover:border-sky-400/50 transition-colors flex items-center justify-between gap-2">
                <span className="truncate">
                  {newSelectedFile
                    ? `${newSelectedFile.name} (${formatFileSize(newSelectedFile.size)})`
                    : 'Choose PDF or image file...'}
                </span>
                <Upload className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                <input
                  type="file"
                  accept=".pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0] || null;
                    setNewSelectedFile(f);
                    setNewFileError(f ? validateDocumentFileSelection(f) : null);
                  }}
                />
              </label>

              <div className="flex justify-end">
                <LiquidGlassButton
                  mode="blue"
                  disabled={uploadingNew || !newSelectedFile || Boolean(newFileError)}
                  onClick={async () => {
                    const validationMsg = validateDocumentFileSelection(newSelectedFile);
                    if (validationMsg || !newSelectedFile) {
                      setNewFileError(validationMsg || 'Please choose a file.');
                      return;
                    }
                    setUploadingNew(true);
                    try {
                      const fd = new FormData();
                      fd.append('file', newSelectedFile);
                      fd.append('declared_doc_type', newDocType);
                      fd.append('title', newDocTitle);
                      fd.append('issuing_authority', newDocAuthority);
                      fd.append('document_number', newDocNumber);
                      fd.append('expires_at', newDocExpiry);
                      await onUploadOperatorDocumentFile(fd);
                      setShowNewDoc(false);
                      setNewSelectedFile(null);
                      setNewFileError(null);
                    } finally {
                      setUploadingNew(false);
                    }
                  }}
                >
                  {uploadingNew ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>We are reading your document...</span>
                    </>
                  ) : (
                    <span>Upload &amp; Check Document</span>
                  )}
                </LiquidGlassButton>
              </div>
            </div>

            {newFileError && <div className="text-xs text-rose-300">{newFileError}</div>}
          </NeoInset>
        </NeoCard>
      )}

      {/* Required Documents Checklist */}
      <NeoCard className="space-y-3">
        <div className="text-xs text-white font-medium">Required certificates for approval</div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {coreCompanyRequirements.map((req) => {
            const matchingDoc = operatorDocs.find((d) => d.data.document_type === req.document_type);
            return (
              <NeoInset key={req.document_type} className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-white font-medium">
                    {humanizeDocumentType(req.document_type)}
                  </span>
                  <AuthoritativeStateText status={matchingDoc ? matchingDoc.status : 'NOT_STARTED'} />
                </div>
                <p className="text-[#9E9CB5] text-[11px]">{req.description}</p>
              </NeoInset>
            );
          })}
        </div>
      </NeoCard>

      {/* Uploaded Company Documents */}
      <NeoCard className="space-y-4">
        <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
          <FileCheck2 className="w-4 h-4 text-sky-300" />
          <span>Submitted Company Certificates</span>
        </h3>

        {operatorDocs.length === 0 ? (
          <NeoInset className="text-xs text-[#9E9CB5]">
            No company certificates uploaded yet. Upload your Air Operator Certificate and Insurance Certificate to get started.
          </NeoInset>
        ) : (
          <div className="space-y-3">
            {operatorDocs.map((env) => {
              const doc = env.data;
              const allowReplace = env.permitted_actions.includes('UPLOAD_REPLACEMENT_DOCUMENT');
              const needsReviewSim = [
                'SUBMITTED',
                'UNDER_REVIEW',
                'VALIDATION_PASSED',
                'REVIEW_REQUIRED',
              ].includes(env.status);
              const latestVersion = doc.versions[doc.versions.length - 1];

              return (
                <NeoInset key={doc.id} className="space-y-3">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm text-white">
                        <span className="font-medium">{doc.title}</span>
                        <span className="text-slate-500">·</span>
                        <span className="font-mono-tabular text-xs text-slate-300">
                          {doc.document_number}
                        </span>
                        <span className="text-slate-500">·</span>
                        <span className="text-xs text-sky-300">Version {doc.current_version}</span>
                      </div>
                      <div className="text-xs text-[#9E9CB5]">
                        {doc.issuing_authority} · Valid until{' '}
                        <span className="font-mono-tabular text-slate-200">{doc.expires_at}</span>
                      </div>
                      {env.operator_actionable_reason && (
                        <div className="text-xs text-[#CBD5E1]">
                          {friendlyBackendMessage(env.operator_actionable_reason)}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 shrink-0">
                      <AuthoritativeStateText status={env.status} />
                      {doc.latest_intelligence?.extraction_status === 'FAILED' &&
                        doc.latest_intelligence.persistence_status === 'PERSISTED' && (
                          <span className="text-[10px] text-amber-200 border border-amber-400/25 rounded-full px-2 py-1">
                            ICC manual review
                          </span>
                        )}
                      <LiquidGlassButton
                        statusContext={env.status}
                        disabled={!allowReplace}
                        onClick={() => {
                          setReplacingDocId(replacingDocId === doc.id ? null : doc.id);
                          setReplaceNumber(doc.document_number);
                          setReplaceExpiry(doc.expires_at);
                          setReplaceSelectedFile(null);
                          setReplaceError(null);
                        }}
                      >
                        Upload replacement
                      </LiquidGlassButton>
                      {needsReviewSim && (
                        <LiquidGlassButton
                          mode="emerald"
                          size="xs"
                          onClick={() =>
                            onSimulateDeskWebhook('AVIATION_DESK_APPROVE_DOCUMENT', doc.id)
                          }
                        >
                          Simulate Approval
                        </LiquidGlassButton>
                      )}
                    </div>
                  </div>

                  {doc.latest_intelligence && (
                    <DocumentIntelligenceCard
                      intelligence={doc.latest_intelligence}
                      fileName={latestVersion?.file_name}
                      onPreviewFile={onPreviewSignedFile}
                    />
                  )}

                  {replacingDocId === doc.id && (
                    <div className="pt-3 border-t border-white/10 space-y-2.5">
                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-center">
                        <label className="bg-[#09090D] border border-dashed border-white/20 rounded-xl px-3 py-2 text-xs text-[#B4B2C8] cursor-pointer hover:border-sky-400/50 transition-colors flex items-center justify-between gap-2 sm:col-span-2">
                          <span className="truncate">
                            {replaceSelectedFile
                              ? `${replaceSelectedFile.name} (${formatFileSize(replaceSelectedFile.size)})`
                              : 'Select replacement PDF or image (max 20 MB)...'}
                          </span>
                          <Upload className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                          <input
                            type="file"
                            accept=".pdf,image/jpeg,image/png,image/webp,image/heic,image/heif"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0] || null;
                              setReplaceSelectedFile(f);
                              setReplaceError(f ? validateDocumentFileSelection(f) : null);
                            }}
                          />
                        </label>
                        <input
                          value={replaceNumber}
                          onChange={(e) => setReplaceNumber(e.target.value)}
                          placeholder="Certificate number"
                          className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                        />
                        <input
                          type="date"
                          value={replaceExpiry}
                          onChange={(e) => setReplaceExpiry(e.target.value)}
                          className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                        />
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        {replaceError ? (
                          <span className="text-xs text-rose-300">{replaceError}</span>
                        ) : (
                          <span className="text-[11px] text-[#9E9CB5]">
                            Previous versions remain stored in your compliance history.
                          </span>
                        )}
                        <LiquidGlassButton
                          mode="blue"
                          disabled={
                            uploadingReplace || !replaceSelectedFile || Boolean(replaceError)
                          }
                          onClick={async () => {
                            const validationMsg = validateDocumentFileSelection(replaceSelectedFile);
                            if (validationMsg || !replaceSelectedFile) {
                              setReplaceError(validationMsg || 'Please choose a replacement file.');
                              return;
                            }
                            setUploadingReplace(true);
                            try {
                              const fd = new FormData();
                              fd.append('file', replaceSelectedFile);
                              fd.append('declared_doc_type', doc.document_type);
                              if (replaceNumber) fd.append('document_number', replaceNumber);
                              if (replaceExpiry) fd.append('expires_at', replaceExpiry);
                              await onReplaceDocumentFile(doc.id, fd);
                              setReplacingDocId(null);
                              setReplaceSelectedFile(null);
                            } finally {
                              setUploadingReplace(false);
                            }
                          }}
                        >
                          {uploadingReplace ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>We are reading your document...</span>
                            </>
                          ) : (
                            <span>Submit Version {doc.current_version + 1}</span>
                          )}
                        </LiquidGlassButton>
                      </div>
                    </div>
                  )}

                  <div className="pt-2 border-t border-white/5 flex flex-wrap gap-4 text-[11px] text-[#9E9CB5]">
                    {doc.versions.map((v) => (
                      <span key={v.version}>
                        Version {v.version}: {v.file_name}
                        {v.file_size ? ` (${formatFileSize(v.file_size)})` : ''} ·{' '}
                        {humanizeStatus(v.status).label}
                      </span>
                    ))}
                  </div>
                </NeoInset>
              );
            })}
          </div>
        )}
      </NeoCard>
    </div>
  );
};
