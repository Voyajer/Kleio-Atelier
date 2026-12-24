import { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import katex from 'katex';
import 'katex/dist/katex.min.css';

/**
 * Stage 3b item 1: Markdown rendering for assistant messages.
 *
 * Per DESIGN.md section 3 and STAGE-3.md part 3b:
 * - GitHub-flavoured markdown (tables, task lists, strikethrough, autolinks)
 * - Headings, lists, quotes
 * - Reasoning and tool output stay plain monospace
 * - User messages are plain text except fenced and inline code
 * - Per-message "render as markdown / show raw" toggle that persists
 *
 * Security (item 5):
 * - No raw HTML from the model is interpreted (DOM-based sanitization)
 * - Remote images blocked by default, click to load that one image
 * - Links open only http/https/mailto in external browser
 * - file:// and local paths shown as inert chips
 *
 * Streaming (item 2):
 * - Render completed blocks once, unclosed fences/tables stay plain
 * - Test with stream split at every character
 */

// Configure marked with GFM support.
// Item 5: raw HTML is never interpreted — sanitizeHtml() strips every
// element and attribute that is not on the allowlist after parsing.
marked.setOptions({
  gfm: true,
  breaks: true,
});

/**
 * Escape HTML to prevent XSS.
 * Stage 3b item 5: No raw HTML from the model is ever interpreted.
 */
function escapeHtml(text: string): string {
  const map: Record<string, string> = {
    '&': '&',
    '<': '<',
    '>': '>',
    '"': '"',
    "'": '&#039;',
  };
  return text.replace(/[&<>"']/g, (m) => map[m] ?? m);
}

/**
 * Sanitize HTML using DOM parser (more secure than regex).
 * Item 5: no raw HTML is interpreted; unsafe links become inert chips;
 * remote images become click-to-load placeholders.
 *
 * Belt-and-braces on top of marked's html:false: even if raw HTML ever
 * reached this point, every element and attribute not on the allowlist is
 * stripped, so a hostile sample can never inject a script, an event handler
 * or a navigation.
 */
const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'hr',
  'strong',
  'em',
  'del',
  's',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'a',
  'img',
  'input',
  'span',
  'sup',
  'sub',
]);
const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title', 'target', 'rel', 'data-kleio-link']),
  img: new Set(['src', 'alt', 'title', 'data-src']),
  input: new Set(['type', 'checked', 'disabled']),
  span: new Set(['class', 'title', 'data-src', 'role', 'tabindex', 'data-lang']),
  pre: new Set(['class', 'data-lang']),
  code: new Set(['class']),
};

function sanitizeHtml(html: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  // Walk every element; strip anything not allowed.
  const all = Array.from(doc.body.querySelectorAll('*'));
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      // Replace with its text content (hostile markup becomes inert text)
      el.replaceWith(doc.createTextNode(el.textContent ?? ''));
      continue;
    }
    const allowed = ALLOWED_ATTRS[tag] ?? new Set<string>();
    for (const attr of Array.from(el.attributes)) {
      if (!allowed.has(attr.name) || attr.name.startsWith('on')) {
        el.removeAttribute(attr.name);
      }
    }
  }

  // Item 5: links open only http, https or mailto. Anything else (javascript:,
  // data:, file:, local paths) becomes an inert text chip that never navigates.
  const links = doc.querySelectorAll('a');
  links.forEach((link) => {
    const href = link.getAttribute('href') ?? '';
    const url = href.trim();
    const isExternal = /^(https?:|mailto:)/i.test(url) && !/[\n\r]/.test(url);
    if (isExternal) {
      link.setAttribute('href', url);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      // Item 5: show the real destination on hover
      link.setAttribute('title', url);
      link.setAttribute('data-kleio-link', 'external');
    } else {
      // Inert chip: file://, local paths, javascript:, data:, anything else
      const chip = doc.createElement('span');
      chip.className = 'link-chip';
      chip.textContent = url || link.textContent || '';
      chip.setAttribute('title', `Blocked link: ${url}`);
      link.replaceWith(chip);
    }
  });

  // Item 5: remote images are not loaded by default; click loads that one image.
  const images = doc.querySelectorAll('img');
  images.forEach((img) => {
    const src = img.getAttribute('src') ?? '';
    const placeholder = doc.createElement('span');
    placeholder.className = 'image-placeholder';
    placeholder.textContent = '[Image not loaded]';
    placeholder.setAttribute('title', `Click to load: ${src}`);
    placeholder.setAttribute('data-src', src);
    placeholder.setAttribute('role', 'button');
    placeholder.setAttribute('tabindex', '0');
    img.replaceWith(placeholder);
  });

  return doc.body.innerHTML;
}

/**
 * Split content into blocks, detecting unclosed fences and tables.
 * Returns array of {type, content, complete} objects.
 */
interface ContentBlock {
  type: 'paragraph' | 'fence' | 'table' | 'other';
  content: string;
  complete: boolean;
}

function splitIntoBlocks(text: string): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const lines = text.split('\n');
  let currentBlock = '';
  let inFence = false;
  let inTable = false;
  let fenceMarker = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    // Detect fence start/end
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const marker = trimmed.slice(0, 3);
      if (!inFence) {
        // Start fence
        inFence = true;
        fenceMarker = marker;
        if (currentBlock) {
          blocks.push({ type: 'other', content: currentBlock, complete: true });
          currentBlock = '';
        }
      } else if (trimmed.startsWith(fenceMarker)) {
        // End fence
        inFence = false;
        fenceMarker = '';
        blocks.push({ type: 'fence', content: `${currentBlock}\n${line}`, complete: true });
        currentBlock = '';
        continue;
      }
    }

    // Detect table start/end (simplified: look for | at start and end)
    if (!inFence && trimmed.startsWith('|') && trimmed.endsWith('|')) {
      if (!inTable) {
        inTable = true;
        if (currentBlock) {
          blocks.push({ type: 'other', content: currentBlock, complete: true });
          currentBlock = '';
        }
      }
    } else if (inTable && (!trimmed.startsWith('|') || !trimmed.endsWith('|'))) {
      inTable = false;
      blocks.push({ type: 'table', content: `${currentBlock}\n${line}`, complete: true });
      currentBlock = '';
      continue;
    }

    currentBlock += (currentBlock ? '\n' : '') + line;
  }

  // Add remaining content
  if (currentBlock) {
    blocks.push({
      type: inFence ? 'fence' : inTable ? 'table' : 'other',
      content: currentBlock,
      complete: !inFence && !inTable,
    });
  }

  return blocks;
}

/**
 * Render math expressions with KaTeX, respecting code fences.
 * Only $$...$$, \(...\), and \[...\] are math.
 * Single $ is never math (prices, shell variables).
 * Math inside code fences is NOT rendered.
 */
function renderMath(content: string): string {
  // Split by code fences to avoid rendering math inside them
  const parts = content.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);

  return parts
    .map((part) => {
      // If this is a code fence, return as-is (no math rendering)
      if (part.startsWith('```') || part.startsWith('~~~')) {
        return part;
      }

      let result = part;

      // Render block math: $$...$$
      result = result.replace(/\$\$([\s\S]*?)\$\$/g, (_match, math) => {
        try {
          return katex.renderToString(math, { displayMode: true, throwOnError: false });
        } catch {
          return `<span class="math-error">$$${escapeHtml(math)}$$</span>`;
        }
      });

      // Render inline math: \(...\)
      result = result.replace(/\\\(([\s\S]*?)\\\)/g, (_match, math) => {
        try {
          return katex.renderToString(math, { displayMode: false, throwOnError: false });
        } catch {
          return `<span class="math-error">\\(${escapeHtml(math)}\\)</span>`;
        }
      });

      // Render block math: \[...\]
      result = result.replace(/\\\[([\s\S]*?)\\\]/g, (_match, math) => {
        try {
          return katex.renderToString(math, { displayMode: true, throwOnError: false });
        } catch {
          return `<span class="math-error">\\[${escapeHtml(math)}\\]</span>`;
        }
      });

      return result;
    })
    .join('');
}

interface MarkdownRendererProps {
  content: string;
  messageId?: string;
  isStreaming?: boolean;
}

/**
 * Render markdown content safely.
 *
 * This component handles:
 * 1. GFM parsing (tables, task lists, strikethrough, autolinks)
 * 2. Math rendering via KaTeX (only $$, \(, \[ delimiters)
 * 3. Security sanitization (no raw HTML, blocked remote images)
 * 4. Streaming-safe rendering (completed blocks once, unclosed fences as plain)
 */
export function MarkdownRenderer({
  content,
  isStreaming = false,
}: MarkdownRendererProps): React.ReactNode {
  const [loadedImages, setLoadedImages] = useState<Set<string>>(new Set());
  const imageClickRef = useRef<HTMLDivElement>(null);

  const html = useMemo(() => {
    try {
      // Split into blocks for streaming-safe rendering
      const blocks = splitIntoBlocks(content);

      // During streaming, render completed blocks and show partial as plain
      if (isStreaming) {
        let result = '';
        for (const block of blocks) {
          if (block.complete) {
            // Render completed blocks normally
            const processed = renderMath(block.content);
            const parsed = marked.parse(processed);
            const parsedStr = typeof parsed === 'string' ? parsed : '';
            result += sanitizeHtml(parsedStr);
          } else {
            // Unclosed fence/table - show as plain escaped text
            result += `<pre class="streaming-plain">${escapeHtml(block.content)}</pre>`;
          }
        }
        return result;
      }

      // Non-streaming: render all blocks
      const processed = renderMath(content);
      const result = marked.parse(processed);
      const resultStr = typeof result === 'string' ? result : '';

      if (!resultStr) {
        return `<pre class="markdown-fallback">${escapeHtml(content)}</pre>`;
      }

      return sanitizeHtml(resultStr);
    } catch (error) {
      console.error('Markdown rendering error:', error);
      // Fall back to plain text
      return `<pre class="markdown-fallback">${escapeHtml(content)}</pre>`;
    }
  }, [content, isStreaming]);

  // Handle click-to-load for image placeholders
  useEffect(() => {
    const container = imageClickRef.current;
    if (!container) return;

    const handleClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (target.classList.contains('image-placeholder')) {
        const src = target.getAttribute('data-src');
        if (src && !loadedImages.has(src)) {
          // Create actual image
          const img = document.createElement('img');
          img.src = src;
          img.className = 'loaded-image';
          target.replaceWith(img);
          setLoadedImages((prev) => new Set([...prev, src]));
        }
      }
    };

    container.addEventListener('click', handleClick);
    return () => container.removeEventListener('click', handleClick);
  }, [loadedImages]);

  return (
    <div
      ref={imageClickRef}
      className="message-content-markdown"
      // Stage 3b item 5: the HTML is produced by `sanitizeHtml()`, a DOM-based
      // allowlist pass that strips every element and attribute not explicitly
      // permitted, rewrites unsafe links to inert chips, and replaces images
      // with click-to-load placeholders. This is the "sanitize it first" path
      // the noDangerouslySetInnerHtml rule itself recommends; rendering
      // sanitised markdown as HTML is the whole point of the renderer, so the
      // suppression is intentional and scoped to this one element.
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised above
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/**
 * Check if content contains markdown that should be rendered.
 * Returns true if content has markdown syntax that would benefit from rendering.
 */
export function hasMarkdown(content: string): boolean {
  // Check for common markdown patterns
  const markdownPatterns = [
    /^#{1,6}\s+/m, // headings
    /^[*\-+]\s+/m, // unordered lists
    /^\d+\.\s+/m, // ordered lists
    /^>\s+/m, // blockquotes
    /```[\s\S]*?```/m, // code blocks
    /`[^`]+`/m, // inline code
    /\*\*[^*]+\*\*/m, // bold
    /\*[^*]+\*/m, // italic
    /\[[^\]]+\]\([^)]+\)/m, // links
    /!\[[^\]]*\]\([^)]+\)/m, // images
    /\$\$[\s\S]*?\$\$/m, // block math
    /\\\([\s\S]*?\\\)/m, // inline math
    /\\\[[\s\S]*?\\\]/m, // display math
  ];

  return markdownPatterns.some((pattern) => pattern.test(content));
}
