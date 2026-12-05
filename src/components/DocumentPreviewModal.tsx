import React, { useEffect, useState } from 'react';
import { FileText, Loader2, ShieldCheck, X } from 'lucide-react';
import { LiquidGlassButton } from './LiquidGlassButton';
import { NeoCard, NeoInset } from './NeumorphicPrimitives';
import { occApi } from '../lib/api';

interface DocumentPreviewModalProps {
  target: { signedPath: string; fileName: string } | null;
  onClose: () => void;
}

export const DocumentPreviewModal: React.FC<DocumentPreviewModalProps> = ({ target, onClose }) => {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [mimeType, setMimeType] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) {
      setBlobUrl(null);
      setError(null);
      return;
    }

    let active = true;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);

    occApi
      .fetchSignedDocumentBlob(target.signedPath)
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setMimeType(blob.type || '');
        setBlobUrl(createdUrl);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Could not open this document right now.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [target]);

  if (!target) return null;

  const isPdf =
    mimeType.includes('pdf') || target.fileName.toLowerCase().endsWith('.pdf');

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
    >
      <NeoCard className="w-full max-w-4xl max-h-[90vh] flex flex-col gap-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileText className="w-4 h-4 text-sky-300 shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-medium text-white truncate">{target.fileName}</div>
              <div className="text-[11px] text-[#9E9CB5] flex items-center gap-1.5">
                <ShieldCheck className="w-3 h-3 text-emerald-300" />
                <span>Private operator file · Temporary secure view</span>
              </div>
            </div>
          </div>
          <LiquidGlassButton mode="locked" size="xs" onClick={onClose}>
            <X className="w-3.5 h-3.5" />
            <span>Close</span>
          </LiquidGlassButton>
        </div>

        <NeoInset className="flex-1 min-h-[360px] max-h-[70vh] overflow-auto flex items-center justify-center p-2">
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-[#B4B2C8]">
              <Loader2 className="w-4 h-4 animate-spin text-sky-300" />
              <span>Opening your private document...</span>
            </div>
          ) : error ? (
            <div className="text-xs text-rose-300 text-center px-4">{error}</div>
          ) : blobUrl && isPdf ? (
            <iframe
              src={blobUrl}
              title={target.fileName}
              className="w-full h-[64vh] rounded-xl bg-white"
            />
          ) : blobUrl ? (
            <img
              src={blobUrl}
              alt={target.fileName}
              className="max-w-full max-h-[64vh] rounded-xl object-contain"
            />
          ) : null}
        </NeoInset>
      </NeoCard>
    </div>
  );
};
