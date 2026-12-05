export const MAX_CLIENT_DOCUMENT_BYTES = 20 * 1024 * 1024;

const ALLOWED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'];
const ALLOWED_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

export function validateDocumentFileSelection(file: File | null | undefined): string | null {
  if (!file) {
    return 'Please select a PDF or image file to upload.';
  }
  if (file.size === 0) {
    return 'The selected file is empty. Please choose a valid document.';
  }
  if (file.size > MAX_CLIENT_DOCUMENT_BYTES) {
    return 'This file is larger than 20 MB. Please upload a smaller PDF or image.';
  }
  const lowerName = file.name.toLowerCase();
  const hasAllowedExt = ALLOWED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
  const mime = (file.type || '').toLowerCase();
  if (!hasAllowedExt && (!mime || !ALLOWED_MIMES.has(mime))) {
    return 'Supported file formats are PDF, JPG, PNG, WEBP, and HEIC.';
  }
  return null;
}

export function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
