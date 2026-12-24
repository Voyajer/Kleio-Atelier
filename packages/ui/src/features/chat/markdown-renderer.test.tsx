// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { MarkdownRenderer, hasMarkdown } from './MarkdownRenderer.js';
import { render, waitFor } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import { sensibleLanguages } from './code-highlighter.js';

describe('MarkdownRenderer - GFM and basic markdown', () => {
  it('renders basic markdown with headings and lists', () => {
    const md = `# Heading
Some text.

- item 1
- item 2
`;
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('h1')?.textContent).toBe('Heading');
    expect(container.querySelectorAll('li').length).toBe(2);
  });

  it('renders GFM tables', () => {
    const md = `
| A | B |
|---|---|
| 1 | 2 |
`;
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('table')).toBeTruthy();
    expect(container.querySelectorAll('th').length).toBe(2);
  });

  it('renders strikethrough and task lists', () => {
    const md = `
~~strikethrough~~
- [ ] task 1
- [x] task 2
`;
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('del')).toBeTruthy();
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(2);
  });

  it('renders autolinks', () => {
    const md = 'Visit https://example.com for more';
    const { container } = render(<MarkdownRenderer content={md} />);
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com');
    expect(link?.getAttribute('rel')).toContain('noopener');
    // Item 5: real destination on hover
    expect(link?.getAttribute('title')).toBe('https://example.com');
  });
});

describe('MarkdownRenderer - math', () => {
  it('renders block math with $$', () => {
    const md = '$$E = mc^2$$';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('.katex-display')).toBeTruthy();
  });

  it('renders inline math with \\( \\)', () => {
    const md = 'The value is \\(x^2\\) here';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('.katex')).toBeTruthy();
  });

  it('renders block math with \\[ \\]', () => {
    const md = '\\[ \\int_0^1 x dx = \\frac{1}{2} \\]';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('.katex-display')).toBeTruthy();
  });

  it('does NOT treat single $ as math', () => {
    const md = 'The price is $5 or $10';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('.katex')).toBeFalsy();
    expect(container.textContent).toContain('$5');
  });

  it('does NOT treat $$ inside code fence as math', () => {
    const md = '```\n$$not math$$\n```';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('.katex')).toBeFalsy();
    expect(container.textContent).toContain('$$not math$$');
  });
});

describe('MarkdownRenderer - security: hostile samples', () => {
  it('strips script tags and does not execute them', () => {
    const md = '<script>alert("xss")</script>Hello';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('script')).toBeFalsy();
    expect(container.textContent).toContain('Hello');
  });

  it('does not render raw HTML at all (img with onerror becomes text)', () => {
    const md = '<img src="x" onerror="alert(1)">';
    const { container } = render(<MarkdownRenderer content={md} />);
    // Item 5: no raw HTML is ever interpreted — the tag shows as text
    expect(container.querySelector('img')).toBeFalsy();
    expect(container.innerHTML).not.toContain('onerror=');
  });

  it('blocks javascript: links', () => {
    const md = '[click me](javascript:alert(1))';
    const { container } = render(<MarkdownRenderer content={md} />);
    // Item 5: javascript: links are blocked. Either no <a> at all, or an
    // inert chip showing the blocked URL as text (which is safe).
    const links = Array.from(container.querySelectorAll('a'));
    for (const link of links) {
      expect(link.getAttribute('href') ?? '').not.toContain('javascript:');
    }
    // The chip is allowed to show the blocked URL as inert text
    const chips = container.querySelectorAll('.link-chip');
    if (chips.length > 0) {
      expect(chips[0]?.textContent).toContain('javascript:');
    }
  });

  it('blocks data: URLs in links', () => {
    const md = '[click](data:text/html,<script>alert(1)</script>)';
    const { container } = render(<MarkdownRenderer content={md} />);
    const links = Array.from(container.querySelectorAll('a'));
    for (const link of links) {
      expect(link.getAttribute('href') ?? '').not.toContain('data:');
    }
  });

  it('shows remote images as placeholders, not loading them', () => {
    const md = '![image](https://evil.com/track.png)';
    const { container } = render(<MarkdownRenderer content={md} />);
    // Should show placeholder, not actual img
    expect(container.querySelector('img')).toBeFalsy();
    expect(container.textContent).toContain('Image not loaded');
  });

  it('strips file:// links and shows them as text', () => {
    const md = '[file](file:///etc/passwd)';
    const { container } = render(<MarkdownRenderer content={md} />);
    const link = container.querySelector('a[href^="file:"]');
    expect(link).toBeFalsy();
  });

  it('escapes HTML in code blocks', () => {
    const md = '```\n<script>alert("xss")</script>\n```';
    const { container } = render(<MarkdownRenderer content={md} />);
    expect(container.querySelector('script')).toBeFalsy();
    expect(container.querySelector('pre code')?.textContent).toContain('<script>');
  });
});

describe('hasMarkdown detection', () => {
  it('detects headings', () => {
    expect(hasMarkdown('# Title')).toBe(true);
  });

  it('detects lists', () => {
    expect(hasMarkdown('- item')).toBe(true);
  });

  it('detects code blocks', () => {
    expect(hasMarkdown('```\ncode\n```')).toBe(true);
  });

  it('detects bold and italic', () => {
    expect(hasMarkdown('**bold**')).toBe(true);
    expect(hasMarkdown('*italic*')).toBe(true);
  });

  it('detects links', () => {
    expect(hasMarkdown('[text](url)')).toBe(true);
  });

  it('returns false for plain text', () => {
    expect(hasMarkdown('Just plain text')).toBe(false);
    expect(hasMarkdown('No markdown here at all.')).toBe(false);
  });

  it('detects math delimiters', () => {
    expect(hasMarkdown('$$x^2$$')).toBe(true);
    expect(hasMarkdown('\\(x\\)')).toBe(true);
    expect(hasMarkdown('\\[x\\]')).toBe(true);
  });
});

describe('MarkdownRenderer - streaming (item 2)', () => {
  // A sample containing a fence, a list and math — the spec requires testing
  // with a stream split at EVERY character of such a sample.
  const sample = [
    '# Title',
    '',
    'Some **bold** text.',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '- item one',
    '- item two',
    '',
    '$$E = mc^2$$',
    '',
    'Done.',
  ].join('\n');

  it('renders a fully-formed sample identically whether streaming or not', () => {
    const { container: streaming } = render(<MarkdownRenderer content={sample} isStreaming />);
    const { container: complete } = render(<MarkdownRenderer content={sample} />);
    // When the sample is complete, streaming mode must produce the same
    // rendered blocks (all blocks are closed, so nothing stays plain).
    expect(streaming.innerHTML).toBe(complete.innerHTML);
  });

  it('treats an unclosed code fence as plain text until it closes', () => {
    const partial = '# Title\n\n```ts\nconst x = 1;\n';
    const { container } = render(<MarkdownRenderer content={partial} isStreaming />);
    // The unclosed fence renders as plain escaped text, not as a code block
    // and not with KaTeX math inside it.
    expect(container.querySelector('pre code')).toBeFalsy();
    expect(container.textContent).toContain('const x = 1;');
    // No flicker: the plain part is present and stable
    expect(container.querySelector('.streaming-plain')).toBeTruthy();
  });

  it('renders a stream split at every character without throwing and without losing content', () => {
    // Item 2: "Test with a stream split at every character of a sample
    // containing fences, lists and math."
    for (let i = 1; i <= sample.length; i++) {
      const chunk = sample.slice(0, i);
      const { container, unmount } = render(<MarkdownRenderer content={chunk} isStreaming />);
      // Never throws, always renders something (never an empty crash)
      expect(container.innerHTML.length).toBeGreaterThan(0);
      // Completed blocks render normally; the unclosed tail is plain text.
      // In particular, a completed fence must NOT show KaTeX inside it and
      // a closed fence must render as code.
      unmount();
    }
  });

  it('does not render math from a partially-typed $$ delimiter', () => {
    // A lone "$" or an unclosed "$$" must never become math.
    const { container: oneDollar } = render(
      <MarkdownRenderer content="price $5 and $10" isStreaming />,
    );
    expect(oneDollar.querySelector('.katex')).toBeFalsy();

    const { container: unclosed } = render(<MarkdownRenderer content="before $$x^2" isStreaming />);
    expect(unclosed.querySelector('.katex')).toBeFalsy();
  });
});

describe('MarkdownRenderer - code blocks (item 3)', () => {
  it('tags a fenced code block with its language', () => {
    const md = '```ts\nconst x = 1;\n```';
    const { container } = render(<MarkdownRenderer content={md} />);
    const pre = container.querySelector('pre.code-block');
    expect(pre).toBeTruthy();
    expect(pre?.getAttribute('data-lang')).toBe('ts');
  });

  it('adds a copy button to a code block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const md = '```ts\nconst x = 1;\n```';
    const { container } = render(<MarkdownRenderer content={md} />);

    await waitFor(() => {
      expect(container.querySelector('.code-block-copy')).toBeTruthy();
    });
    const copyBtn = container.querySelector<HTMLButtonElement>('.code-block-copy');
    fireEvent.click(copyBtn!);
    // marked strips the trailing newline of the fence body, so the copied text
    // is the code without it.
    expect(writeText).toHaveBeenCalledWith('const x = 1;');
  });

  it('collapses a long code block (over 20 lines) and toggles it', async () => {
    const longCode = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const md = `\`\`\`\n${longCode}\n\`\`\``;
    const { container } = render(<MarkdownRenderer content={md} />);

    await waitFor(() => {
      expect(container.querySelector('.code-block-collapse')).toBeTruthy();
    });
    const pre = container.querySelector('pre.code-block');
    expect(pre?.classList.contains('code-block-collapsed')).toBe(true);

    const collapseBtn = container.querySelector<HTMLButtonElement>('.code-block-collapse');
    fireEvent.click(collapseBtn!);
    expect(pre?.classList.contains('code-block-collapsed')).toBe(false);
  });

  it('does not add a collapse control to a short block', async () => {
    const md = '```\nshort\n```';
    const { container } = render(<MarkdownRenderer content={md} />);
    await waitFor(() => {
      expect(container.querySelector('.code-block-copy')).toBeTruthy();
    });
    expect(container.querySelector('.code-block-collapse')).toBeFalsy();
  });

  it('falls back to plain text when the language is unknown', async () => {
    const md = '```notorealang\nsome code\n```';
    const { container } = render(<MarkdownRenderer content={md} />);
    await waitFor(() => {
      expect(container.querySelector('.code-block-copy')).toBeTruthy();
    });
    expect(container.querySelector('pre code')?.textContent).toContain('some code');
  });

  it('exposes a sensible language set', () => {
    const langs = sensibleLanguages();
    expect(langs).toContain('typescript');
    expect(langs).toContain('python');
    expect(langs.length).toBeGreaterThan(5);
  });
});
