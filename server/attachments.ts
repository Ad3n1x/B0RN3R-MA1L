import path from 'node:path';
import type { LoadedConfig } from './config.js';
import type { AttachmentMeta, InboundAttachmentInput, MessageWarning } from './types.js';
import { newId, newPublicId } from './security.js';

/** Executable / active-content types that must never be stored for download. */
const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'bat', 'cmd', 'scr', 'msi', 'com', 'pif', 'ps1', 'vbs', 'vbe', 'js', 'jse',
  'wsf', 'wsh', 'jar', 'swf', 'hta', 'reg', 'lnk', 'iso', 'dmg', 'pkg', 'deb', 'rpm', 'sh',
  'bash', 'zsh', 'fish', 'html', 'htm', 'xhtml', 'shtml', 'svg', 'xml', 'xsl',
]);

export function sanitizeFilename(raw: string): string {
  // basename defeats path traversal (../../etc/passwd, C:\windows\...)
  const base = path.basename(raw.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._\- ()[\]]/g, '_').slice(0, 200);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'attachment';
}

export interface AttachmentVerdict {
  meta: AttachmentMeta;
  accepted: boolean;
  reason: string | null;
}

export function evaluateAttachment(
  input: InboundAttachmentInput,
  messageId: string,
  cfg: LoadedConfig,
  runningTotalBytes: number,
): AttachmentVerdict {
  const filename = sanitizeFilename(input.filename || 'attachment');
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  let reason: string | null = null;
  if (BLOCKED_EXTENSIONS.has(ext)) reason = `Blocked file type (.${ext})`;
  else if (input.content.length > cfg.MAX_ATTACHMENT_BYTES) reason = 'Attachment exceeds per-file size limit';
  else if (runningTotalBytes + input.content.length > cfg.MAX_MESSAGE_ATTACHMENTS_BYTES) reason = 'Message exceeds total attachment size limit';

  const meta: AttachmentMeta = {
    id: newId(), publicId: newPublicId(), messageId,
    filename,
    mimeType: input.mimeType || 'application/octet-stream',
    size: input.content.length,
    storageKey: `att-${newId()}`,
    contentId: input.contentId ? input.contentId.replace(/[<>]/g, '').trim() : null,
    isInline: Boolean(input.isInline),
    rejected: Boolean(reason),
    rejectReason: reason,
  };
  return { meta, accepted: !reason, reason };
}

export function attachmentWarnings(verdicts: AttachmentVerdict[]): MessageWarning[] {
  return verdicts
    .filter((v) => !v.accepted)
    .map((v) => ({ code: 'attachment_rejected', detail: `${v.meta.filename}: ${v.reason}` }));
}
