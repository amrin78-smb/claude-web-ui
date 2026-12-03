// Markdown for the chat view. Claude's replies and plans are markdown; the
// output is sanitized because it is model text (and through tool output, text
// from anywhere) going into innerHTML.
import { Marked } from 'marked';
import DOMPurify from 'dompurify';

const md = new Marked({ gfm: true, breaks: false });

// Links open outside the app: navigating the app's own tab away would drop
// the live session view (and, installed as an app, there is no back button).
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.getAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

const cache = new Map<string, string>();

export function renderMarkdown(text: string): string {
  const hit = cache.get(text);
  if (hit !== undefined) return hit;
  const html = DOMPurify.sanitize(md.parse(text, { async: false }) as string, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'img'],
    FORBID_ATTR: ['style'],
  });
  // Streaming text changes every 200 ms; only settled text is worth keeping.
  if (cache.size > 500) cache.clear();
  cache.set(text, html);
  return html;
}

// For streaming text, where every frame is new: no cache churn.
export function renderMarkdownLive(text: string): string {
  return DOMPurify.sanitize(md.parse(text, { async: false }) as string, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'img'],
    FORBID_ATTR: ['style'],
  });
}
