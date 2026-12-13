import sanitizeHtml from 'sanitize-html';

// Mail template bodies are staff-written HTML sent to guests: allowlist only (notification policy 4.4).
const LAYOUT_ATTRS = ['width', 'height', 'align', 'valign', 'bgcolor', 'border', 'cellspacing', 'cellpadding', 'colspan', 'rowspan'];
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'hr', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre',
    'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'font', 'ul', 'ol', 'li', 'a', 'img',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  ],
  allowedAttributes: {
    '*': ['style', 'data-if', 'role', 'title', ...LAYOUT_ATTRS],
    a: ['href', 'target', 'rel'],
    img: ['src', 'alt'],
    font: ['color', 'size', 'face'],
  },
  // `[[manage_url]]`-style variables have no scheme and pass as relative URLs; they are checked again at send time.
  allowedSchemes: ['http', 'https', 'mailto'],
  allowProtocolRelative: false,
};

export function sanitizeTemplateHtml(html: string): string {
  return sanitizeHtml(html, OPTIONS);
}
