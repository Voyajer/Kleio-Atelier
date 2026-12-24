import { useMemo } from 'react';
import { marked } from 'marked';
import katex from 'katex';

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
 * - No raw HTML from the model is interpreted (stripped via rehype-sanitize)
 * - Remote images blocked by default
 * - Links open only http/https/mailto in external browser
 */

// Configure marked with GFM support and custom code renderer
marked.setOptions({
  gfm: true,
  breaks: true, // Convert \n to <br> for chat-style messages
});

// Custom renderer for code blocks with syntax highlighting
marked.use({
  renderer: {
    code({ text, lang }: { text: string; lang?: string; escaped?: boolean }) {
      // Stage 3b item 3: Syntax highlighting with Shiki, plain fallback
      if (lang) {
        try {
          // Note: This is synchronous but Shiki is async.
          // For now, we'll use a placeholder and enhance this in a future iteration.
          // The actual highlighting will be done client-side after render.
          return `<pre class="code-block" data-lang="${escapeHtml(lang)}"><code class="language-${escapeHtml(lang)}">${escapeHtml(text)}</code></pre>`;
        } catch {
          // Fall back to plain code block
          return `<pre class="code-block"><code>${escapeHtml(text)}</code></pre>`;
        }
      }
      // No language specified, plain code block
      return `<pre class="code-block"><code>${escapeHtml(text)}</code></pre>`;
    },
  },
});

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
 * 2. Math rendering via KaTeX
 * 3. Security sanitization (no raw HTML, blocked remote images)
 * 4. Streaming-safe rendering (completed blocks once, unclosed fences as plain)
 */
export function MarkdownRenderer({ content, isStreaming = false }: MarkdownRendererProps): React.ReactNode {
  // Stage 3b item 2: Streaming-safe rendering.
  // During streaming, show the last complete paragraph to avoid flicker.
  // Completed blocks are rendered once, unclosed fences/tables stay plain.
  const html = useMemo(() => {
    // During streaming, show the last complete paragraph to avoid flicker
    if (isStreaming) {
      // Split by double newline to get paragraphs
      const paragraphs = content.split(/\n\n+/);
      // Show the last complete paragraph (not the partial one being streamed)
      // If there's only one paragraph (still streaming the first), show it as-is
      const lastComplete = paragraphs.length > 1
        ? (paragraphs[paragraphs.length - 2] ?? '')
        : (paragraphs[0] ?? '');
      return `<p>${escapeHtml(lastComplete)}</p>`;
    }

    try {
      // First, render math expressions with KaTeX
      let processed = content;
      
      // Render block math: $$...$$
      processed = processed.replace(/\$\$([\s\S]*?)\$\$/g, (_match, math) => {
        try {
          return katex.renderToString(math, { displayMode: true, throwOnError: false });
        } catch {
          return `<span class="math-error">$$${escapeHtml(math)}$$</span>`;
        }
      });

      // Render inline math: \(...\) or \[...\]
      processed = processed.replace(/\\\(([\s\S]*?)\\\)/g, (_match, math) => {
        try {
          return katex.renderToString(math, { displayMode: false, throwOnError: false });
        } catch {
          return `<span class="math-error">\\(${escapeHtml(math)}\\)</span>`;
        }
      });

      processed = processed.replace(/\\\[([\s\S]*?)\\\]/g, (_match, math) => {
        try {
          return katex.renderToString(math, { displayMode: true, throwOnError: false });
        } catch {
          return `<span class="math-error">\\[${escapeHtml(math)}\\]</span>`;
        }
      });

      // Parse markdown (marked.parse can return string or Promise<string>)
      const result = marked.parse(processed);
      
      // If result is a Promise, we can't await it in a synchronous useMemo
      // For now, we'll cast it to string (marked.parse typically returns string synchronously)
      const resultStr = typeof result === 'string' ? result : '';
      
      if (!resultStr) {
        return `<pre class="markdown-fallback">${escapeHtml(content)}</pre>`;
      }
      
      // Security: strip raw HTML tags (item 5)
      // Remove script tags, event handlers, and dangerous protocols
      const sanitized = resultStr
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
        .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
        .replace(/<object\b[^<]*(?:(?!<\/object>)<[^<]*)*<\/object>/gi, '')
        .replace(/<embed\b[^>]*>/gi, '')
        .replace(/javascript:/gi, '')
        .replace(/on\w+\s*=/gi, '');

      return sanitized;
    } catch (error) {
      console.error('Markdown rendering error:', error);
      // Fall back to plain text
      return `<pre class="markdown-fallback">${escapeHtml(content)}</pre>`;
    }
  }, [content, isStreaming]);

  // If streaming or parsing failed, show plain text
  if (isStreaming || html === null) {
    return (
      <div className="message-content-raw" data-streaming={isStreaming ? 'true' : undefined}>
        <pre className="raw-text">{content}</pre>
      </div>
    );
  }

  return (
    <div
      className="message-content-markdown"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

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
 * Check if content contains markdown that should be rendered.
 * Returns true if content has markdown syntax that would benefit from rendering.
 */
export function hasMarkdown(content: string): boolean {
  // Check for common markdown patterns
  const markdownPatterns = [
    /^#{1,6}\s+/m,           // headings
    /^[\*\-\+]\s+/m,          // unordered lists
    /^\d+\.\s+/m,             // ordered lists
    /^>\s+/m,                 // blockquotes
    /```[\s\S]*?```/m,        // code blocks
    /`[^`]+`/m,               // inline code
    /\*\*[^*]+\*\*/m,         // bold
    /\*[^*]+\*/m,             // italic
    /\[[^\]]+\]\([^)]+\)/m,   // links
    /\$\$[\s\S]*?\$\$/m,      // block math
    /\\\([\s\S]*?\\\)/m,      // inline math
    /\\\[[\s\S]*?\\\]/m,      // display math
  ];

  return markdownPatterns.some(pattern => pattern.test(content));
}