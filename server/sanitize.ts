import sanitizeHtml from 'sanitize-html';

/**
 * Server-side sanitization of incoming HTML mail.
 * - Strips scripts, iframes, forms, event handlers, styles, javascript: URLs.
 * - Removes remote (http/https) images entirely: they are tracking pixels and
 *   leak the reader's IP. Inline cid:/data:image images are kept; the API
 *   layer rewrites cid: references to authenticated attachment URLs.
 * - Links are kept only for http/https/mailto and forced to rel=noopener.
 */
export function sanitizeEmailHtml(html: string): string {
  const strippedRemote = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim();
    if (/^(cid:|data:image\/(png|jpeg|gif|webp);base64,)/i.test(src)) return tag;
    const altMatch = tag.match(/\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = (altMatch?.[1] ?? altMatch?.[2] ?? '').replace(/[<>"']/g, '');
    return alt ? `[image: ${alt}]` : '';
  });

  return sanitizeHtml(strippedRemote, {
    allowedTags: [
      'a', 'b', 'blockquote', 'br', 'code', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 'q', 's', 'small', 'span', 'strong',
      'sub', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
    ],
    allowedAttributes: {
      a: ['href', 'title'],
      img: ['src', 'alt', 'title', 'width', 'height'],
      td: ['colspan', 'rowspan'],
      th: ['colspan', 'rowspan'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'cid', 'data'],
    allowedSchemesByTag: { img: ['cid', 'data'] },
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, rel: 'noopener noreferrer nofollow', target: '_blank' },
      }),
    },
    disallowedTagsMode: 'discard',
  }).trim();
}

export function makePreview(text: string, max = 180): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
