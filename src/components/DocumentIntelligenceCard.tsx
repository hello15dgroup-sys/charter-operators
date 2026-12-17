import React from 'react';
import { Eye, FileSearch, ShieldAlert, ShieldCheck } from 'lucide-react';
import { LiquidGlassButton } from './LiquidGlassButton';
import { humanizeValidationFeedback } from '../lib/plainLanguage';
import type { DocumentIntelligenceSummary } from '../types/occ';

interface DocumentIntelligenceCardProps {
  intelligence?: DocumentIntelligenceSummary | null;
  fileName?: string;
  onPreviewFile?: (signedPath: string, fileName: string) => void;
}

export const DocumentIntelligenceCard: React.FC<DocumentIntelligenceCardProps> = ({
  intelligence,
  fileName,
  onPreviewFile,
}) => {
  if (!intelligence) return null;

  const extracted = intelligence.structured_extraction;
  const manualReviewQueued =
    intelligence.extraction_status === 'FAILED' && intelligence.persistence_status === 'PERSISTED';
  const feedback = manualReviewQueued
    ? 'Automated review unavailable — routed to ICC manual review'
    : humanizeValidationFeedback(intelligence.validation_decision);
  const isConsistent = intelligence.validation_decision === 'CONSISTENT_WITH_SUBMITTED_DETAILS';
  const isFlagged =
    intelligence.validation_decision === 'MISMATCH_FOUND' ||
    intelligence.validation_decision === 'REJECTED_INVALID_DOCUMENT' ||
    intelligence.extraction_status === 'FAILED';

  return (
    <div className="rounded-xl border border-white/10 bg-[#09090D]/70 p-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isConsistent ? (
            <ShieldCheck className="w-3.5 h-3.5 text-sky-300 shrink-0" />
          ) : isFlagged ? (
            <ShieldAlert className="w-3.5 h-3.5 text-amber-300 shrink-0" />
          ) : (
            <FileSearch className="w-3.5 h-3.5 text-[#9E9CB5] shrink-0" />
          )}
          <span className={isFlagged ? 'text-amber-300 font-medium' : 'text-slate-200'}>
            {feedback}
          </span>
        </div>

        {intelligence.signed_view_path && onPreviewFile && (
          <LiquidGlassButton
            mode="blue"
            size="xs"
            onClick={() =>
              onPreviewFile(intelligence.signed_view_path!, fileName || 'operator-document')
            }
          >
            <Eye className="w-3 h-3" />
            <span>View file</span>
          </LiquidGlassButton>
        )}
      </div>

      {extracted && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-[11px] text-[#B4B2C8]">
          {extracted.document_number && (
            <div>
              <span className="text-[#9E9CB5]">Number read: </span>
              <span className="font-mono-tabular text-slate-200">{extracted.document_number}</span>
            </div>
          )}
          {extracted.issuing_authority && (
            <div>
              <span className="text-[#9E9CB5]">Authority: </span>
              <span className="text-slate-200">{extracted.issuing_authority}</span>
            </div>
          )}
          {extracted.expiry_date && (
            <div>
              <span className="text-[#9E9CB5]">Expiry read: </span>
              <span className="font-mono-tabular text-slate-200">{extracted.expiry_date}</span>
            </div>
          )}
          {extracted.aircraft_registration && (
            <div>
              <span className="text-[#9E9CB5]">Aircraft read: </span>
              <span className="font-mono-tabular text-slate-200">
                {extracted.aircraft_registration}
              </span>
            </div>
          )}
        </div>
      )}

      {manualReviewQueued && (
        <div className="rounded-lg border border-amber-400/20 bg-amber-400/5 px-3 py-2 text-[11px] text-amber-100">
          Your file has been securely retained and placed in the ICC manual-review queue. No automated approval has been made. You do not need to upload it again.
        </div>
      )}

      {intelligence.validation_reasons && intelligence.validation_reasons.length > 0 && isFlagged && (
        <div className="text-[11px] text-amber-200/90">
          {intelligence.validation_reasons[0]}
        </div>
      )}

      <div className="text-[11px] text-[#9E9CB5]">
        {intelligence.authenticity_status === 'REGULATORY_AUTHORITY_VERIFIED'
          ? 'Verified against the issuing regulatory authority.'
          : intelligence.authenticity_status === 'MANUALLY_REVIEWED'
          ? 'Reviewed and approved by an authorised ICC compliance reviewer.'
          : 'Document check complete — final compliance approval is handled by the review team.'}
      </div>
    </div>
  );
};
