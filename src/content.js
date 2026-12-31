/**
 * content.js — Inkpour
 * Extracts messages from AI chat pages as structured data.
 * Responds to { action: 'extract' } with { messages, title, site, platform, filename }.
 *
 * Supported: ChatGPT, Claude, Gemini, Google AI Studio, Copilot (microsoft + copilot.com),
 *            Grok, Perplexity (experimental), DeepSeek (experimental),
 *            Meta AI (experimental), Mistral Le Chat (experimental),
 *            HuggingChat (experimental), Poe (experimental), Qwen (experimental)
 *
 * Features:
 *   - Citation footnote extraction: <a href="..."><sup>N</sup></a> → [^N] + Sources section
 *   - In-page floating export button (Shadow DOM, dark-mode aware)
 *   - SPA navigation detection (MutationObserver)
 *   - Streaming guard, lazy-load scroll, filename template
 */

(function () {
  'use strict';

  const api = (typeof browser !== 'undefined') ? browser : chrome;

  // ─── Per-message "Copy as Markdown" buttons — settings bootstrap ──────────
  // See planning/adr-per-message-share-buttons.md §7. This is the content
  // script's first-ever direct chrome.storage read: every other setting
  // arrives as a field on the { action: 'extract' } message from the popup,
  // but per-message buttons must exist at page load, before any popup
  // interaction, so the setting has to be read here instead. storage.local
  // is the single source of truth (never storage.sync — that's a convenience
  // mirror for the settings/popup UI only, see src/settingsSync.js).
  let _perMessageCopy = false;
  let _scrubLocalExports = false;
  // Default true (shown) even before the async storage read below completes —
  // an existing settings object with no showFloatingButton key at all (every
  // installed version before this one) must be treated as "on", never as
  // "off", or this opt-out toggle would silently hide the button for every
  // existing user on their next page load. Only an explicit `false` hides it.
  let _showFab = true;

  try {
    if (api && api.storage && api.storage.local && typeof api.storage.local.get === 'function') {
      api.storage.local.get('inkpour_settings', (res) => {
        const s = res && res.inkpour_settings;
        _perMessageCopy = !!(s && s.perMessageCopyButtons);
        _scrubLocalExports = !!(s && s.scrubLocalExports);
        const showFab = !(s && s.showFloatingButton === false);
        if (showFab !== _showFab) {
          _showFab = showFab;
          if (!_showFab) document.getElementById('inkpour-root')?.remove();
        }
        if (_perMessageCopy) startMessageDecoration();
      });
    }
    if (api && api.storage && api.storage.onChanged && typeof api.storage.onChanged.addListener === 'function') {
      api.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.inkpour_settings) return;
        const newVal = changes.inkpour_settings.newValue || {};
        _scrubLocalExports = !!newVal.scrubLocalExports;
        const next = !!newVal.perMessageCopyButtons;
        if (next !== _perMessageCopy) {
          _perMessageCopy = next;
          if (next) startMessageDecoration(); else teardownMessageDecoration();
        }
        const nextShowFab = newVal.showFloatingButton !== false;
        if (nextShowFab !== _showFab) {
          _showFab = nextShowFab;
          if (_showFab) injectInPageButton();
          else document.getElementById('inkpour-root')?.remove();
        }
      });
    }
  } catch (err) {
    // Environments with no chrome.storage (unit tests, unusual embeds) simply
    // never get per-message buttons or the FAB-visibility setting — never
    // break the rest of the content script over this (fails safe to the FAB
    // showing, its long-standing default behavior).
    console.warn('[Inkpour] Could not wire up per-message copy / FAB-visibility settings:', err);
  }

  // ─── HTML → Markdown ──────────────────────────────────────────────────────

  /**
   * Footnote accumulator — reset per htmlToMarkdown() call (each call handles
   * one message's citations). `_footnoteOffset` is NOT reset per call: it's a
   * running total across every message in one extraction pass (reset once in
   * extractMessages(), see below), so `[^N]` numbers stay unique across the
   * whole exported document instead of restarting at 1 in every message —
   * multiple messages each defining "[^1]: ..." collides under GFM/Obsidian
   * footnote semantics, where identifiers are expected to be document-wide.
   * Populated by the <a> branch of convertNode when a citation link is detected.
   * Each entry is a URL string; offset + index+1 is the footnote number.
   * `_footnoteTitles` maps a target to a human-readable title when the
   * platform supplies one (ChatGPT's sources payload), used as link text.
   */
  let _footnotes = [];
  let _footnoteTitles = new Map();
  let _footnoteOffset = 0;

  /**
   * Register a citation target (a URL, or — for platforms that expose only a
   * citation number with no href, e.g. NotebookLM — a synthetic label string)
   * and return the `[^N]` footnote marker text for it. Shared by every
   * platform's citation detection so the resulting Markdown has one shape
   * everywhere: an inline `[^N]` plus a `[^N]: <target>` entry in the
   * trailing Sources block. Same target string cited twice within one
   * message dedups to the same number (dedup is per-message, matching
   * `_footnotes` being reset per htmlToMarkdown() call below).
   */
  function registerCitation(target, title = '') {
    let idx = _footnotes.indexOf(target);
    if (idx < 0) { _footnotes.push(target); idx = _footnotes.length - 1; }
    // Brackets/backslashes/newlines would break the `[title](url)` link syntax.
    const clean = String(title).replace(/[\[\]\\]/g, '').replace(/\s+/g, ' ').trim();
    if (clean && !_footnoteTitles.has(target)) _footnoteTitles.set(target, clean);
    return `[^${_footnoteOffset + idx + 1}]`;
  }

  /** Render the trailing "**Sources:**" block for whatever got registered this call. */
  function formatSourcesBlock() {
    if (!_footnotes.length) return '';
    const block = '\n\n**Sources:**\n\n' +
      _footnotes.map((target, i) => {
        const num = `[^${_footnoteOffset + i + 1}]`;
        if (/^https?:\/\//i.test(target)) {
          return `${num}: [${_footnoteTitles.get(target) || target}](${target})`;
        }
        return `${num}: ${target}`;
      }).join('\n');
    _footnoteOffset += _footnotes.length;
    return block;
  }

  function htmlToMarkdown(element) {
    if (!element) return '';
    _footnotes = [];
    _footnoteTitles = new Map();
    let md = convertNode(element).replace(/\n{3,}/g, '\n\n').trim();
    md += formatSourcesBlock();
    return md;
  }

  function convertNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();

    if (['script', 'style', 'svg', 'nav', 'header', 'footer'].includes(tag)) {
      return '';
    }
    // <button> is dropped like the tags above, EXCEPT for citation buttons
    // with no real href that platforms route through a click/data-attribute
    // instead of an <a> — NotebookLM's citation-marker buttons, and ChatGPT's
    // web-search source-group buttons (`data-assistant-sources-trigger`,
    // issue #5) — those are citations, not UI chrome, so they go through the
    // shared citation path below instead of being discarded.
    if (tag === 'button' && !/citation-marker/.test(node.className || '') &&
        !node.hasAttribute('data-assistant-sources-trigger')) {
      return '';
    }

    const children = () => Array.from(node.childNodes).map(convertNode).join('');

    switch (tag) {
      case 'h1': return `\n\n# ${children().trim()}\n\n`;
      case 'h2': return `\n\n## ${children().trim()}\n\n`;
      case 'h3': return `\n\n### ${children().trim()}\n\n`;
      case 'h4': return `\n\n#### ${children().trim()}\n\n`;
      case 'h5': return `\n\n##### ${children().trim()}\n\n`;
      case 'h6': return `\n\n###### ${children().trim()}\n\n`;

      case 'p': return `\n\n${children()}\n\n`;
      case 'br': return '\n';
      case 'hr': return '\n\n---\n\n';

      // Edge whitespace goes outside the markers: "<strong>Note: </strong>x"
      // must become "**Note:** x", not "**Note:**x".
      case 'strong':
      case 'b': return wrapInline(children(), '**');

      case 'em':
      case 'i': return wrapInline(children(), '*');

      case 'del':
      case 's': return wrapInline(children(), '~~');

      case 'mark': {
        // Highlighted text — render as bold (no universal MD highlight syntax)
        const inner = children().trim();
        return inner ? `**${inner}**` : '';
      }

      case 'kbd': {
        // Keyboard key — render as inline code
        const inner = children().trim();
        return inner ? `\`${inner}\`` : '';
      }

      case 'abbr': {
        // Abbreviation — include title in parens if present
        const inner = children().trim();
        const title = node.getAttribute('title');
        return title ? `${inner} (${title})` : inner;
      }

      case 'sup': {
        // NotebookLM (older build): <sup data-source-index="N"> with no
        // wrapping <a> and no href — a citation number only. 0-based index,
        // displayed 1-based. Route through the shared citation registry like
        // every other platform's markers, degrading to a synthetic label
        // instead of a URL since NotebookLM's DOM exposes no source link.
        const srcIdx = node.getAttribute('data-source-index');
        if (srcIdx !== null && /^\d+$/.test(srcIdx)) {
          const displayNum = Number(srcIdx) + 1;
          return registerCitation(`NotebookLM source ${displayNum}`);
        }
        const inner = children().trim();
        return inner ? `^${inner}^` : '';
      }

      case 'button': {
        // ChatGPT web-search source-group button (issue #5): groups one or
        // more cited sources behind a single pill (e.g. "DOI, 2 sources").
        // Unlike Gemini's <source-inline-chip> (no href anywhere, needs a
        // hover simulation to reveal the real URL — see
        // resolveGeminiSourceChips()), ChatGPT bakes the title/url/attribution
        // for every grouped source directly into a JSON-encoded
        // data-assistant-sources-payload attribute — synchronous, no DOM
        // interaction needed. Emits one [^N] per source in the group.
        if (node.hasAttribute('data-assistant-sources-trigger')) {
          const raw = node.getAttribute('data-assistant-sources-payload');
          if (raw) {
            try {
              const sources = JSON.parse(raw);
              if (Array.isArray(sources) && sources.length) {
                return sources
                  .filter(s => s && typeof s.url === 'string' && s.url)
                  .map(s => registerCitation(s.url, typeof s.title === 'string' ? s.title : ''))
                  .join('');
              }
            } catch (_) { /* malformed payload — fall through to dropping the button */ }
          }
          return '';
        }
        // NotebookLM citation-marker button — see the tag-filter note above.
        // The button's own text is already the 1-based source number.
        const numText = node.textContent.trim();
        if (/^\d+$/.test(numText)) {
          return registerCitation(`NotebookLM source ${numText}`);
        }
        return '';
      }

      case 'sub': {
        const inner = children().trim();
        return inner ? `~${inner}~` : '';
      }

      case 'code': {
        if (node.closest('pre')) return node.textContent;
        return `\`${node.textContent}\``;
      }

      case 'pre': {
        const codeEl = node.querySelector('code');
        // Language from class like "language-typescript" or from a sibling/parent span
        let lang = (codeEl?.className || '').match(/language-(\w+)/)?.[1] ?? '';
        // Some platforms (Grok, Gemini) put the language in a sibling span
        if (!lang) {
          const langSpan = node.querySelector('[class*="lang"], [class*="language"], .hljs-keyword') ??
                           node.previousElementSibling?.querySelector('span');
          if (langSpan) {
            const t = langSpan.textContent.trim().toLowerCase();
            if (/^[a-z][a-z0-9+#.-]{0,20}$/.test(t)) lang = t;
          }
        }
        // ChatGPT Canvas code blocks: rendered via a CodeMirror editor
        // (.cm-editor/.cm-content) nested inside this same <pre>, with the
        // language name sitting as plain text in a "sticky" toolbar header
        // alongside Copy/Run buttons — no "language-x" class or preceding
        // sibling span exists here, so the two checks above always miss it.
        // Verified live 2026-07: codeEl.textContent is already clean (this
        // querySelector('code') call reaches through the CodeMirror markup
        // correctly), so the only actual gap is the missing language tag.
        // Scoped to only fire when a CodeMirror editor is actually present,
        // so it can't misfire on some other platform's unrelated ".sticky".
        if (!lang && node.querySelector('.cm-editor, .cm-content, #code-block-viewer')) {
          const header = node.querySelector('.sticky');
          const labelEl = header && Array.from(header.querySelectorAll('div, span'))
            .find(el => el.children.length === 0 && el.textContent.trim() && !el.closest('button'));
          if (labelEl) {
            const t = labelEl.textContent.trim().toLowerCase();
            if (/^[a-z][a-z0-9+#.-]{0,20}$/.test(t)) lang = t;
          }
        }
        const code = (codeEl ?? node).textContent;
        // Fence longer than the longest backtick run inside the code, so code
        // that itself contains ``` (e.g. a Markdown sample) can't close the
        // block early. utils.js's fence regexes accept any length ≥ 3.
        const longestRun = Math.max(0, ...(code.match(/`+/g) || []).map(r => r.length));
        const fence = '`'.repeat(Math.max(3, longestRun + 1));
        return `\n\n${fence}${lang}\n${code.trimEnd()}\n${fence}\n\n`;
      }

      case 'blockquote': {
        const inner = children().trim().split('\n').map(l => `> ${l}`).join('\n');
        return `\n\n${inner}\n\n`;
      }

      case 'ul': return `\n\n${convertList(node, false)}\n\n`;
      case 'ol': return `\n\n${convertList(node, true)}\n\n`;
      case 'li': return children();

      case 'a': {
        const rawHref = (node.getAttribute('href') || '').trim();
        const innerText = children();
        if (!rawHref || rawHref.startsWith('#')) return innerText;
        // Absolute URL (a relative "/c/abc" is dead outside the page), and
        // only web/mail links: a javascript:/data: href must not travel into
        // the Markdown, Gist, Notion or JSON exports.
        let href = rawHref;
        try { href = new URL(rawHref, document.baseURI).href; } catch (_) { /* keep raw */ }
        if (!/^(?:https?|mailto):/i.test(href)) return innerText;

        // ── Citation detection ────────────────────────────────────────────
        // Pattern 1: <a href="..."><sup>N</sup></a>   (Perplexity, academic)
        const onlyChild = node.children.length === 1 ? node.children[0] : null;
        if (onlyChild?.tagName.toLowerCase() === 'sup') {
          const numText = onlyChild.textContent.trim();
          if (/^\d+$/.test(numText)) {
            return registerCitation(href);
          }
        }
        // Pattern 2: <a href="...">[1]</a>  (bracket-style inline citation)
        const trimmed = innerText.trim();
        if (/^\[\d+\]$/.test(trimmed)) {
          return registerCitation(href);
        }

        return `[${innerText}](${href})`;
      }

      case 'img': {
        const alt = node.getAttribute('alt') || '';
        let src   = node.getAttribute('src') || '';
        // Skip embedded data URIs (too large for Markdown) and ephemeral blob URLs
        if (src.startsWith('data:')) src = '[embedded image]';
        else if (src.startsWith('blob:'))  src = '[blob image — not persistent]';
        if (!src && !alt) return '';
        return `![${alt}](${src})`;
      }

      case 'table': return convertTable(node);

      // ── Collapsible sections ─────────────────────────────────────────────
      // <details><summary>Thinking…</summary>…</details>
      // Used by Claude's extended thinking, and some platforms for footnotes/sources.
      // Rendered as a labelled blockquote so content is visible in all MD renderers.
      case 'details': {
        const summaryEl = node.querySelector(':scope > summary');
        const label = summaryEl ? summaryEl.textContent.trim() : 'Details';
        // Process child nodes directly, skipping <summary> — avoids recursive loop
        const body = Array.from(node.childNodes)
          .filter(n => !(n.nodeType === Node.ELEMENT_NODE &&
                         n.tagName.toLowerCase() === 'summary'))
          .map(convertNode)
          .join('')
          .trim();
        if (!body) return '';
        const lines = body.split('\n').map(l => `> ${l}`).join('\n');
        return `\n\n> **${label}**\n>\n${lines}\n\n`;
      }

      // Qwen (chat.qwen.ai) renders paragraphs as
      // <div class="qwen-markdown-paragraph"> instead of <p>.
      case 'div': {
        if (node.classList.contains('qwen-markdown-paragraph')) {
          return `\n\n${children()}\n\n`;
        }
        return children();
      }

      case 'summary': return ''; // handled inside <details>

      // Gemini: <source-inline-chip> — a rendered "source pill" citation with
      // no real href in the DOM until hovered (Gemini reveals it via a
      // .cdk-overlay-container popover on hover). resolveGeminiSourceChips()
      // (see below, invoked from extractGemini() before htmlToMarkdown() runs
      // on each message) programmatically hovers each chip and stashes the
      // resolved URL in a data attribute on the chip itself, so this
      // synchronous converter can just read it back. Routed through the same
      // registerCitation()/formatSourcesBlock() machinery every other
      // platform's citations use, so it produces the same `[^N]` + trailing
      // "**Sources:**" entry as ChatGPT/Perplexity/NotebookLM/etc — not a
      // bespoke inline-link format.
      case 'source-inline-chip': {
        const resolvedUrl = node.getAttribute('data-inkpour-resolved-url');
        if (resolvedUrl) return registerCitation(resolvedUrl);
        // No resolved URL (hover resolution was skipped or timed out) —
        // degrade to a synthetic label like NotebookLM's numberless markers
        // above, using the chip's own visible text as the target.
        const label = node.textContent.trim();
        return label ? registerCitation(`Gemini source: ${label}`) : '';
      }

      // ── Math ────────────────────────────────────────────────────────────
      // KaTeX renders <span class="katex">…</span> with an <annotation> holding
      // the LaTeX source. MathJax uses <mjx-container> with a similar pattern.
      case 'span': {
        // Qwen (chat.qwen.ai): a search-citation badge with no href of its
        // own — just a hostname (e.g. "example.com"). The full URL usually
        // appears elsewhere on the page in a "Search sources" list
        // (`.host-name-text` elements); look it up statically (no hover
        // simulation needed here, unlike Gemini's chips) and route through
        // the shared citation registry so it gets the same `[^N]` + Sources
        // treatment as every other platform.
        if (node.classList.contains('qwen-markdown-citation')) {
          const hostnameEl = node.querySelector('.qwen-chat-markdown-tokens-hostname');
          const hostname = hostnameEl ? hostnameEl.textContent.trim() : '';
          if (!hostname) return '';
          const sourceLink = Array.from(document.querySelectorAll('.host-name-text'))
            .map(el => el.textContent.trim())
            .find(url => url.includes(hostname));
          return registerCitation(sourceLink || hostname);
        }
        // KaTeX inline math: extract LaTeX from <annotation encoding="application/x-tex">
        if (node.classList?.contains('katex') || node.classList?.contains('katex-display')) {
          const annotation = node.querySelector('annotation[encoding="application/x-tex"]');
          if (annotation) {
            const tex = annotation.textContent.trim();
            const isDisplay = node.classList.contains('katex-display');
            return isDisplay ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
          }
        }
        return children();
      }

      // MathJax container
      case 'mjx-container': {
        const annotation = node.querySelector('annotation[encoding="application/x-tex"]') ||
                           node.querySelector('annotation');
        if (annotation) {
          const tex = annotation.textContent.trim();
          const isBlock = node.getAttribute('display') === 'true';
          return isBlock ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
        }
        return children();
      }

      // ── Figures ──────────────────────────────────────────────────────────
      case 'figure': {
        const caption = node.querySelector('figcaption');
        const imgEl   = node.querySelector('img');
        const captionText = caption ? caption.textContent.trim() : '';
        if (imgEl) {
          const alt  = imgEl.getAttribute('alt') || captionText;
          const src  = imgEl.getAttribute('src') || '';
          const md   = `![${alt}](${src})`;
          return captionText ? `\n\n${md}\n*${captionText}*\n\n` : `\n\n${md}\n\n`;
        }
        return children();
      }
      case 'figcaption': return ''; // handled inside <figure>

      default: return children();
    }
  }

  function wrapInline(text, marker) {
    const inner = text.trim();
    if (!inner) return text.replace(/\S/g, '') ? ' ' : '';
    const lead  = /^\s/.test(text) ? ' ' : '';
    const trail = /\s$/.test(text) ? ' ' : '';
    return `${lead}${marker}${inner}${marker}${trail}`;
  }

  function convertList(listEl, ordered, depth = 0) {
    const indent = '  '.repeat(depth);
    const start  = ordered ? (parseInt(listEl.getAttribute('start'), 10) || 1) : 1;
    return Array.from(listEl.children)
      .filter(el => el.tagName.toLowerCase() === 'li')
      .map((li, i) => {
        const bullet = ordered ? `${start + i}.` : '*';
        // Split the item into its inline text and every nested list, in
        // order. Wrappers that contain a list (li > div > ul) are walked
        // through rather than converted whole — converting them would emit
        // the list a second time inside the item text.
        const inlineParts = [];
        const nestedLists = [];
        const walk = nodes => {
          for (const n of nodes) {
            if (n.nodeType === Node.ELEMENT_NODE) {
              const tag = n.tagName.toLowerCase();
              if (tag === 'ul' || tag === 'ol') { nestedLists.push(n); continue; }
              if (n.querySelector('ul, ol')) { walk(n.childNodes); continue; }
            }
            inlineParts.push(convertNode(n));
          }
        };
        walk(li.childNodes);
        let result = `${indent}${bullet} ${inlineParts.join('').trim()}`;
        for (const nested of nestedLists) {
          result += '\n' + convertList(nested, nested.tagName.toLowerCase() === 'ol', depth + 1);
        }
        return result;
      })
      .join('\n');
  }

  function convertTable(table) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const toRow = tr =>
      Array.from(tr.querySelectorAll('th, td')).map(c => convertNode(c).replace(/\|/g, '\\|').trim()
        // A cell with <br> or several <p> would put raw newlines in the row
        // and break the table: keep the breaks as <br> (GFM-compatible).
        .replace(/[ \t]*\n+[ \t]*/g, '<br>'));
    const header = toRow(rows[0]);
    const body   = rows.slice(1).map(toRow);
    // Detect numeric columns: if every non-empty body cell in a column looks like a number → right-align
    const isNumeric = header.map((_, ci) =>
      body.length > 0 &&
      body.every(r => !r[ci] || /^-?[\d,]+(\.\d+)?%?$/.test(r[ci].replace(/,/g, '')))
    );
    const sep = header.map((_, ci) => isNumeric[ci] ? '--:' : '---');
    return `\n\n${[
      `| ${header.join(' | ')} |`,
      `| ${sep.join(' | ')} |`,
      ...body.map(r => `| ${r.join(' | ')} |`),
    ].join('\n')}\n\n`;
  }

  // ─── Site detection ───────────────────────────────────────────────────────

  function detectSite() {
    // Allow test harness to inject a fake hostname without touching window.location
    const host = window.__inkpourTestHostname ?? location.hostname;
    if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) return 'chatgpt';
    if (host.includes('claude.ai'))                                         return 'claude';
    if (host.includes('copilot.microsoft.com') ||
        host.includes('www.copilot.com') ||
        host.includes('copilot.com'))                                       return 'copilot';
    if (host.includes('gemini.google.com'))                                 return 'gemini';
    if (host.includes('aistudio.google.com'))                               return 'aistudio';
    if ((host === 'www.google.com' || host === 'google.com') &&
        location.pathname === '/search')                                     return 'googlesearch';
    if (host.includes('grok.com'))                                          return 'grok';
    if (host.includes('console.groq.com'))                                  return 'groq';
    if (host.includes('chat.z.ai'))                                         return 'zai';
    if (host.includes('perplexity.ai'))                                     return 'perplexity';
    if (host.includes('chat.deepseek.com'))                                 return 'deepseek';
    if (host.includes('meta.ai'))                                           return 'metaai';
    if (host.includes('chat.mistral.ai'))                                   return 'mistral';
    if (host.includes('huggingface.co'))                                    return 'huggingchat';
    if (host.includes('poe.com'))                                           return 'poe';
    if (host.includes('notebooklm.google.com'))                             return 'notebooklm';
    if (host.includes('kagi.com'))                                          return 'kagi';
    if (host.includes('venice.ai'))                                         return 'venice';
    // lmarena.ai now redirects to arena.ai ("Arena AI" rebrand, verified live
    // 2026-07) — host.includes('arena.ai') alone would already cover both
    // domains (it's a substring of "lmarena.ai" too), but both are kept
    // explicit for clarity.
    if (host.includes('lmarena.ai') || host.includes('arena.ai') || host.includes('chat.lmsys.org')) return 'lmarena';
    if (host.includes('character.ai'))                                       return 'characterai';
    if (host.includes('coral.cohere.com'))                                   return 'cohere';
    if (host.includes('pi.ai'))                                              return 'piai';
    if (host.includes('duck.ai'))                                            return 'duckai';
    if (host.includes('chat.qwen.ai'))                                       return 'qwen';
    return 'generic';
  }

  // ─── Batch export: history sidebar enumeration (Batch 8 spike) ────────────
  // Reads the CURRENT tab's own history sidebar and returns the list of past
  // conversations as { title, url } pairs — the popup's batch-export picker
  // list. Returns [] when the platform isn't supported for this yet, or when
  // no sidebar is present (e.g. logged out) — this is also the feature's
  // natural logged-in detection point: an empty list means "don't show the
  // batch-export entry point," never an error.
  //
  // Selectors confirmed live against real accounts 2026-07 (see planning/
  // TODOs.md Batch 8 for the investigation notes):
  //  - ChatGPT: `a[href^="/c/"]`, title from `aria-label` (falls back to
  //    textContent — aria-label matches visible title exactly today, but a
  //    future icon/nested-span change to the link could muddy textContent
  //    without touching aria-label).
  //  - Claude: `a[href^="/chat/"]`; textContent is DOUBLED (a `.sr-only`
  //    span plus a sibling `aria-hidden` display span both carry the same
  //    text), so `.sr-only` must be preferred when present.
  // Only currently wired for chatgpt/claude, per the batch's own scope note
  // ("Start with ChatGPT + Claude only").
  function getConversationList() {
    const site = detectSite();
    const seen = new Set();
    const out  = [];

    function pushUnique(href, rawTitle) {
      if (!href) return;
      let url;
      try {
        url = new URL(href, location.origin).href;
      } catch {
        return;
      }
      if (seen.has(url)) return;
      const title = (rawTitle || '').replace(/\s+/g, ' ').trim();
      if (!title) return;
      seen.add(url);
      out.push({ title, url });
    }

    if (site === 'chatgpt') {
      document.querySelectorAll('a[href^="/c/"]').forEach(a => {
        pushUnique(a.getAttribute('href'), a.getAttribute('aria-label') || a.textContent);
      });
    } else if (site === 'claude') {
      document.querySelectorAll('a[href^="/chat/"]').forEach(a => {
        const srOnly = a.querySelector('.sr-only');
        pushUnique(a.getAttribute('href'), srOnly ? srOnly.textContent : a.textContent);
      });
    }

    return out;
  }

  // ─── Per-site extractors ──────────────────────────────────────────────────

  /** Sort two { el } objects by DOM order */
  function sortByDOMOrder(a, b) {
    const pos = a.el.compareDocumentPosition(b.el);
    return (pos & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
  }

  // ─── Per-message anchors (shared by extraction AND the per-message "Copy as
  // Markdown" buttons — see planning/adr-per-message-share-buttons.md §1/§9).
  // `sel` is the same selector the extractor below already uses to find each
  // message; `anchor(el)` maps a message element to the DOM node the button
  // overlay attaches to (usually the message element itself — for ChatGPT,
  // the enclosing <article> turn wrapper, with a same-element fallback if
  // that wrapper isn't present).
  // ChatGPT turn elements across both of its current DOMs: the classic React
  // UI ([data-message-author-role]) and the newer "octane" UI (issue #58,
  // seen logged-out on chatgpt.com/uc/<id>), where each turn is an
  // <li data-message-role="user|assistant"> in ol[data-conversation-transcript].
  const CHATGPT_TURN_SEL = '[data-message-author-role], li[data-message-role]';

  function chatgptRoleOf(el) {
    return (el.getAttribute('data-message-author-role') ||
            el.getAttribute('data-message-role') || '').toLowerCase();
  }

  const MESSAGE_ANCHORS = {
    chatgpt: {
      sel: CHATGPT_TURN_SEL,
      anchor: el => el.closest('article[data-testid^="conversation-turn-"]') ?? el,
    },
    claude: {
      sel: '[data-testid="user-message"], .font-claude-message:not(#markdown-artifact), ' +
           '.font-claude-response:not(#markdown-artifact), [data-testid="assistant-message"]',
      anchor: el => el,
    },
    gemini: {
      sel: 'user-query, model-response',
      anchor: el => el,
    },
  };

  // ChatGPT / OpenAI

  /**
   * Converts one ChatGPT turn element (a CHATGPT_TURN_SEL node) to its
   * Markdown body. Extracted out of extractChatGPT()'s per-message logic
   * so both the full extractor and the per-message "Copy as Markdown" button
   * (copyOneMessageMarkdown()) share exactly one implementation.
   */
  function chatgptMessageToMarkdown(turn) {
    const contentEl = (turn.querySelector(
      '[data-assistant-markdown-root], [data-user-message-bubble], .markdown, [class*="prose"], .text-message'
    ) ?? turn).cloneNode(true);

    // Octane UI: per-turn chrome that lives inside the turn element — the
    // visually-hidden "You:"/"ChatGPT:" heading, copy/share action rows,
    // ad supplement, streaming placeholder, and aria-live announcers.
    contentEl.querySelectorAll(
      '[data-message-attribution], [data-message-actions], [data-message-intervention], ' +
      '[data-conversation-ads-supplement], [data-assistant-placeholder-slot], [role="status"]'
    ).forEach(n => n.remove());

    // ChatGPT Canvas: canvas documents appear as embedded components.
    // Extract the code/text from them before stripping.
    const canvasSuffix = [];
    contentEl.querySelectorAll('[class*="canvas"], [data-testid*="canvas"]').forEach(cvEl => {
      const codeEl = cvEl.querySelector('code, pre, textarea, [class*="content-editable"]');
      if (codeEl) {
        const code = codeEl.textContent.trim();
        if (code) canvasSuffix.push(`\`\`\`\n${code}\n\`\`\``);
      }
      cvEl.remove();
    });

    let content = htmlToMarkdown(contentEl);
    if (canvasSuffix.length) content = (content ? content + '\n\n' : '') + canvasSuffix.join('\n\n');
    return content;
  }

  function extractChatGPT() {
    // Outermost matches only, in case a turn ever carries both shapes nested.
    const turns = Array.from(document.querySelectorAll(CHATGPT_TURN_SEL))
      .filter(el => !el.parentElement?.closest(CHATGPT_TURN_SEL));
    if (!turns.length) return null;
    return turns.map(turn => {
      const label = chatgptRoleOf(turn) === 'user' ? 'You' : 'ChatGPT';
      return { role: label, content: chatgptMessageToMarkdown(turn) };
    }).filter(m => m.content);
  }

  // Claude.ai

  /**
   * Converts one Claude message element (a user or assistant turn, matched by
   * MESSAGE_ANCHORS.claude.sel) to its Markdown body. Extracted out of
   * extractClaude()'s per-message logic so both the full extractor and the
   * per-message "Copy as Markdown" button (copyOneMessageMarkdown()) share
   * exactly one implementation.
   */
  function claudeMessageToMarkdown(el) {
    const clone = el.cloneNode(true);

    // Extract artifact code before removing the artifact block.
    // Claude renders artifacts as isolated code editors — the code source is
    // inside a <code> element or a [class*="ace_text"] / .cm-content block.
    // We inject it as a fenced code block so the export is complete.
    const artifactSuffix = [];
    clone.querySelectorAll('.artifact-block-cell, [class*="artifact-block"]').forEach(artEl => {
      // Try to grab the artifact's code content
      const codeEl = artEl.querySelector('code, pre, .cm-content, [class*="ace_text-layer"]');
      if (codeEl) {
        // Detect language from sibling header or code class
        let lang = '';
        const header = artEl.querySelector('[class*="lang"], [data-artifacttype]');
        if (header) {
          const t = (header.textContent || header.getAttribute('data-artifacttype') || '').trim().toLowerCase();
          if (/^[a-z][a-z0-9+#.-]{0,20}$/.test(t)) lang = t;
        }
        if (!lang) {
          const cls = codeEl.className || '';
          const m = cls.match(/language-(\w+)/);
          if (m) lang = m[1];
        }
        const code = codeEl.textContent.trim();
        if (code) artifactSuffix.push(`\`\`\`${lang}\n${code}\n\`\`\``);
      }
      artEl.remove();
    });
    // Also strip remaining artifact-related UI elements (buttons, badges)
    clone.querySelectorAll('[class*="artifact"]').forEach(n => n.remove());

    let content = htmlToMarkdown(clone);
    if (artifactSuffix.length) {
      content = (content ? content + '\n\n' : '') + artifactSuffix.join('\n\n');
    }
    return content;
  }

  // Queries the currently-mounted Claude message elements in DOM order.
  // Shared by extractClaude() (single snapshot) and extractClaudeFull()'s
  // virtualized-list sweep below, so both always use the same selectors.
  function claudeMessageElements() {
    // Use updated selector that covers both old and new Claude DOM
    const userEls = Array.from(document.querySelectorAll('[data-testid="user-message"]'))
      .map(el => ({ el, role: 'You' }));

    const assistantEls = Array.from(document.querySelectorAll(
      '.font-claude-message:not(#markdown-artifact), ' +
      '.font-claude-response:not(#markdown-artifact), ' +
      '[data-testid="assistant-message"]'
    )).map(el => ({ el, role: 'Claude' }));

    return [...userEls, ...assistantEls].sort(sortByDOMOrder);
  }

  function extractClaude() {
    const combined = claudeMessageElements();
    if (!combined.length) return null;
    return combined.map(({ el, role }) => ({ role, content: claudeMessageToMarkdown(el) })).filter(m => m.content);
  }

  // Walks up from a message element to the nearest scrollable ancestor —
  // used by extractClaudeFull() to find the real chat scroll container without
  // hardcoding a Claude class name (their Tailwind classes churn).
  function findScrollableAncestor(el) {
    try {
      for (let n = el && el.parentElement; n; n = n.parentElement) {
        if (n.scrollHeight > n.clientHeight && typeof n.scrollTo === 'function') {
          let oy = '';
          try { oy = window.getComputedStyle(n).overflowY; } catch (_) {}
          if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return n;
        }
      }
    } catch (_) {}
    return null;
  }

  // In-flight sweep, shared across concurrent callers (e.g. the popup's
  // eager runPeek() and an explicit export firing close together) — without
  // this, two sweeps would independently scroll the same container and each
  // restore its own "original" position on top of the other's, leaving the
  // page scrolled somewhere neither caller expected (found in Copilot's
  // review of #37).
  let _claudeFullSweepPromise = null;

  /**
   * Full-conversation Claude extraction (issue #26).
   *
   * claude.ai renders long conversations as a virtualized list (TanStack
   * Virtual): only the messages near the viewport are mounted in the DOM —
   * everything else is UNMOUNTED, not merely off-screen. A single
   * querySelectorAll snapshot (extractClaude()) therefore only ever sees a
   * viewport-sized window of a long chat, and scrollToLoadAll()'s
   * "scroll, then snapshot at the end" model can't help either, because
   * messages unload again as you scroll away from them.
   *
   * The only DOM-based way to get everything is a sweep: step the scroll
   * container from top to bottom, collecting whatever is mounted at each stop,
   * keyed by the virtualizer's own data-index attribute, then reassemble in
   * index order. Short conversations (no [data-index] wrapper on any message)
   * take the plain-snapshot path unchanged — no scrolling, no delay.
   */
  async function extractClaudeFull() {
    const initial = claudeMessageElements();
    if (!initial.length) return null;

    // No virtualization markers → the whole conversation is already mounted.
    const virtualized = initial.some(({ el }) => el.closest('[data-index]'));
    if (!virtualized) return extractClaude();

    if (_claudeFullSweepPromise) return _claudeFullSweepPromise;
    _claudeFullSweepPromise = runClaudeFullSweep(initial);
    try {
      return await _claudeFullSweepPromise;
    } finally {
      _claudeFullSweepPromise = null;
    }
  }

  async function runClaudeFullSweep(initial) {
    const container = findScrollableAncestor(initial[0].el);
    if (!container) return extractClaude();

    const MAX_SWEEP_STEPS = 500;   // circuit breaker for pathological cases
    const SETTLE_MS       = 200;   // per-step wait for React to mount the new window
    // background.js's batch export races each extraction against a 15s
    // timeout (runBatchExport()) — stay comfortably under that so a slow
    // sweep is reported as incomplete by this function, not silently
    // dropped as a skipped conversation by the caller (found in Copilot's
    // review of #37).
    const MAX_SWEEP_MS    = 11000;

    const byKey = new Map();       // "idx|role" → { idx, role, content }
    const collect = () => {
      for (const { el, role } of claudeMessageElements()) {
        const item = el.closest('[data-index]');
        if (!item) continue;
        const idx = parseInt(item.getAttribute('data-index'), 10);
        if (!Number.isFinite(idx)) continue;
        const content = claudeMessageToMarkdown(el);
        if (!content) continue;
        const key  = `${idx}|${role}`;
        const prev = byKey.get(key);
        // Keep the longest capture per message — a turn can be collected
        // mid-render at one stop and fully rendered at the next.
        if (!prev || content.length > prev.content.length) byKey.set(key, { idx, role, content });
      }
    };

    // Instant jumps are fine here: TanStack Virtual reacts to the container's
    // scroll offset, unlike the IntersectionObserver-sentinel lazy loaders
    // that need incremental scrolling (see planning/TODOs.md Batch 8). The
    // explicit dispatched scroll event after each jump covers listeners that
    // only react to real events.
    const jumpTo = (top) => {
      container.scrollTo({ top, behavior: 'instant' });
      try { container.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (_) {}
    };

    const originalTop = container.scrollTop;
    let reachedBottom = false;
    let sweepFailed = false;

    await setScrollProgress(true);

    try {
      jumpTo(0);
      await new Promise(r => setTimeout(r, SETTLE_MS));
      collect();

      // Overlapping steps (70% of the viewport) so every message is fully
      // mounted at at least one stop; re-read scrollHeight each iteration
      // because the virtualizer refines its size estimate as items mount.
      const step = Math.max(200, Math.floor(container.clientHeight * 0.7));
      let top = 0;
      const deadline = Date.now() + MAX_SWEEP_MS;
      for (let i = 0; i < MAX_SWEEP_STEPS; i++) {
        const maxTop = container.scrollHeight - container.clientHeight;
        if (top >= maxTop) { reachedBottom = true; break; }
        if (Date.now() >= deadline) break; // time budget exhausted, not a real failure
        top = Math.min(top + step, maxTop);
        jumpTo(top);
        await new Promise(r => setTimeout(r, SETTLE_MS));
        collect();
      }

      if (!reachedBottom) {
        console.warn('[Inkpour] extractClaudeFull(): sweep ended (step or time budget exhausted) before reaching the bottom of the conversation — export may be missing the oldest messages.');
      }
    } catch (err) {
      // Sweep failure must never break the export — fall back to the plain
      // snapshot of whatever is currently mounted, not a possibly-partial
      // byKey collection. Scroll/flag cleanup below (in `finally`) still
      // runs either way.
      sweepFailed = true;
      console.warn('[Inkpour] extractClaudeFull(): sweep failed, falling back to snapshot:', err);
    } finally {
      // Always restore the user's scroll position and clear the in-page
      // "loading" indicator, even on a thrown error — previously a mid-sweep
      // exception skipped both, leaving the page scrolled wherever the sweep
      // had reached and the indicator stuck on (found in Copilot's review of #37).
      try { jumpTo(originalTop); } catch (_) {}
      await setScrollProgress(false);
    }

    if (sweepFailed || !byKey.size) return extractClaude();
    return Array.from(byKey.values())
      .sort((a, b) => a.idx - b.idx || (a.role === 'You' ? -1 : 1))
      .map(({ role, content }) => ({ role, content }));
  }

  // Microsoft Copilot (copilot.microsoft.com + www.copilot.com)
  function extractCopilot() {
    // New copilot.com uses Tailwind group classes
    const newUserEls = Array.from(document.querySelectorAll('.group\\/user-message'))
      .map(el => ({ el, role: 'You' }));
    const newBotEls  = Array.from(document.querySelectorAll('.group\\/ai-message'))
      .map(el => ({ el, role: 'Copilot' }));

    if (newUserEls.length || newBotEls.length) {
      return [...newUserEls, ...newBotEls]
        .sort(sortByDOMOrder)
        .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
        .filter(m => m.content);
    }

    // Legacy copilot.microsoft.com (cib-chat-turn custom elements)
    const turnEls = document.querySelectorAll('cib-chat-turn');
    if (turnEls.length) {
      return Array.from(turnEls).map(turn => {
        const source = turn.getAttribute('source') ?? '';
        const role   = source === 'user' ? 'You' : 'Copilot';
        return { role, content: htmlToMarkdown(turn) };
      }).filter(m => m.content);
    }

    // Generic fallback
    const userEls = Array.from(document.querySelectorAll('[data-testid="user-message"], .user-message'))
      .map(el => ({ el, role: 'You' }));
    const botEls  = Array.from(document.querySelectorAll('[data-testid="bot-message"], .bot-message'))
      .map(el => ({ el, role: 'Copilot' }));
    const combined = [...userEls, ...botEls].sort(sortByDOMOrder);
    return combined.length
      ? combined.map(({ el, role }) => ({ role, content: htmlToMarkdown(el) })).filter(m => m.content)
      : null;
  }

  // Google Gemini (gemini.google.com)
  //
  // Whether extractGemini() should spend the time resolving source-inline-chip
  // hrefs (see resolveGeminiSourceChips() below) before converting each
  // message to Markdown. Defaults on; can be disabled per-export via the
  // { action: 'extract', resolveGeminiLinks: false } message (wired to a
  // Settings toggle — resolveGeminiLinks — since hovering every chip on a
  // long chat with many citations can noticeably slow an export down).
  let _resolveGeminiLinks = true;

  // Gemini renders inline citation "chips" (<source-inline-chip>) with no
  // real href in the DOM — the actual URL only appears in a
  // `.cdk-overlay-container` popover after the chip is hovered. This
  // programmatically dispatches synthetic mouseenter/mouseover on each
  // chip's inner button, polls briefly for the popover's resolved link to
  // appear, stashes it in a data attribute on the chip (read back
  // synchronously by convertNode()'s 'source-inline-chip' case above), then
  // dispatches mouseleave/mouseout to close the popover again. Best-effort:
  // a chip that never resolves (timeout) is left without the data attribute,
  // and convertNode() degrades to a synthetic label for it.
  async function resolveGeminiSourceChips(container) {
    const chips = Array.from(container.querySelectorAll('source-inline-chip'));
    for (const chip of chips) {
      if (chip.hasAttribute('data-inkpour-resolved-url')) continue;
      try {
        const button = chip.querySelector('button') || chip;
        button.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));

        let resolvedUrl = '';
        for (let i = 0; i < 20; i++) {
          await new Promise(resolve => setTimeout(resolve, 50));
          const overlay = document.querySelector('.cdk-overlay-container');
          const link = overlay ? overlay.querySelector('a[href]') : null;
          if (link) { resolvedUrl = link.getAttribute('href'); break; }
        }

        button.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        button.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));

        if (resolvedUrl) chip.setAttribute('data-inkpour-resolved-url', resolvedUrl);
      } catch (e) {
        console.warn('[Inkpour] Error resolving Gemini source chip:', e);
      }
    }
  }

  /**
   * Converts one Gemini message element (a <user-query> or <model-response>
   * custom element, matched by MESSAGE_ANCHORS.gemini.sel) to its Markdown
   * body. Extracted out of extractGemini()'s per-message logic so both the
   * full extractor and the per-message "Copy as Markdown" button
   * (copyOneMessageMarkdown()) share exactly one implementation.
   */
  function geminiMessageToMarkdown(el) {
    const tag = el.tagName.toLowerCase();
    let contentEl;

    if (tag === 'user-query') {
      // Use the inner query-content div — this skips "You said" UI label
      contentEl = el.querySelector('div.query-content') ?? el;
    } else {
      // Use the inner message-content element — skips "Gemini said" UI label
      contentEl = el.querySelector('message-content') ?? el;
    }

    return htmlToMarkdown(contentEl);
  }

  async function extractGemini() {
    const userEls  = Array.from(document.querySelectorAll('user-query')).map(el => ({ el, role: 'You' }));
    const modelEls = Array.from(document.querySelectorAll('model-response')).map(el => ({ el, role: 'Gemini' }));
    if (!userEls.length && !modelEls.length) return null;

    if (_resolveGeminiLinks) {
      const container = document.querySelector('infinite-scroller.chat-history') || document;
      await resolveGeminiSourceChips(container);
    }

    return [...userEls, ...modelEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: geminiMessageToMarkdown(el) }))
      .filter(m => m.content);
  }

  // ─── Per-message "Copy as Markdown" — single source of truth for the three
  // supported platforms, keyed the same way detectSite() names them.
  const MESSAGE_TO_MD = {
    chatgpt: chatgptMessageToMarkdown,
    claude:  claudeMessageToMarkdown,
    gemini:  geminiMessageToMarkdown,
  };

  /**
   * Converts a single message element to Markdown for the per-message "Copy
   * as Markdown" button — see planning/adr-per-message-share-buttons.md §4.
   *
   * `_footnoteOffset` is a module-level running total normally reset only at
   * the start of a full extractMessages() pass (see the comment above that
   * variable's declaration). A per-message copy calling htmlToMarkdown()
   * outside such a pass would otherwise silently inherit whatever offset the
   * last full export left behind — starting its footnotes from wherever that
   * export ended instead of [^1] — and then advance the counter further.
   * Saving/zeroing/restoring it here isolates every per-message copy so it
   * always numbers its own citations from [^1], with zero effect on any
   * extraction pass before or after it.
   */
  function copyOneMessageMarkdown(el, platform) {
    const toMd = MESSAGE_TO_MD[platform];
    if (!toMd) return '';
    const saved = _footnoteOffset;
    _footnoteOffset = 0;
    try {
      let md = toMd(el);
      if (_scrubLocalExports && typeof redactSecrets === 'function') {
        md = redactSecrets(md).cleaned;
      }
      return md;
    } finally {
      _footnoteOffset = saved;
    }
  }

  // Alibaba Qwen (chat.qwen.ai). Ported from a fork's basic + parity commits
  // (see CHANGELOG); scope here is intentionally narrower than the fork's —
  // just message extraction, Qwen's div-based paragraph rendering, and
  // static (non-hover) citation-badge resolution. NOT ported: the fork's
  // Monaco-editor code-block line reconstruction and "thinking" side-panel
  // extraction — both deep, DOM-fragile, and unverified against the current
  // live site; left as a follow-up if requested.
  function extractQwen() {
    const userEls = Array.from(document.querySelectorAll('.chat-user-message'))
      .map(el => ({ el, role: 'You' }));
    const assistantEls = Array.from(document.querySelectorAll('.qwen-chat-message-assistant'))
      .map(el => ({ el, role: 'Qwen' }));

    if (!userEls.length && !assistantEls.length) {
      const container = document.getElementById('chat-message-container') ||
                        document.querySelector('.chat-container');
      if (!container) return null;

      const messages = container.querySelectorAll('[class*="chat-message"]');
      if (!messages.length) return null;

      return Array.from(messages)
        .map(el => {
          const isUser = el.classList.contains('chat-user-message');
          const role = isUser ? 'You' : 'Qwen';
          return { role, content: htmlToMarkdown(el) };
        })
        .filter(m => m.content);
    }

    return [...userEls, ...assistantEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Google AI Studio — async (uses edit-mode to get raw prompt text)
  async function extractAIStudio() {
    const turns = document.querySelectorAll('ms-chat-turn');
    if (!turns.length) return null;

    const messages = [];

    for (const turn of turns) {
      const container = turn.querySelector('.chat-turn-container, .turn-container, [class*="chat-turn"]');
      const hasEditBtn = !!turn.querySelector('.toggle-edit-button, [aria-label*="Edit message" i]');
      const isUser = hasEditBtn ||
                     container?.classList.contains('user-turn') ||
                     container?.classList.contains('user');

      if (isUser) {
        const editBtn = turn.querySelector('.toggle-edit-button, [aria-label*="Edit message" i]');
        if (editBtn) {
          editBtn.click();

          const rawText = await new Promise(resolve => {
            const deadline = Date.now() + 2500;
            const poll = () => {
              const ta = document.querySelector('ms-autosize-textarea[data-value]') ||
                         turn.querySelector('ms-autosize-textarea[data-value]');
              if (ta) {
                resolve(ta.getAttribute('data-value') || ta.value || '');
              } else if (Date.now() > deadline) {
                resolve('');
              } else {
                requestAnimationFrame(poll);
              }
            };
            poll();
          });

          const stopBtn = document.querySelector('[aria-label*="stop editing" i], .stop-editing-button');
          if (stopBtn) {
            stopBtn.click();
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Escape', bubbles: true, cancelable: true,
            }));
          }

          await new Promise(r => setTimeout(r, 120));

          if (rawText.trim()) {
            messages.push({ role: 'You', content: rawText.trim() });
            continue;
          }
        }
      }

      const role    = isUser ? 'You' : 'Gemini';
      const content = htmlToMarkdown(turn);
      if (content) messages.push({ role, content });
    }

    return messages.length ? messages : null;
  }

  // Grok (grok.com)
  // Selectors sourced from revivalstack/ai-chat-exporter (MIT)
  function extractGrok() {
    const items = document.querySelectorAll('div[id^="response-"]');
    if (!items.length) return null;

    return Array.from(items).map(item => {
      // User messages have items-end alignment class
      const isUser = item.classList.contains('items-end') ||
                     item.querySelector('.items-end') !== null;
      const role   = isUser ? 'You' : 'Grok';

      // Target the markdown content wrapper; fall back to the whole item
      const contentEl = item.querySelector('.response-content-markdown') ?? item;
      return { role, content: htmlToMarkdown(contentEl) };
    }).filter(m => m.content);
  }

  // Groq Playground (console.groq.com/playground) — experimental
  // GroqCloud's playground is an OpenAI-compatible chat UI built on Next.js/Tailwind.
  // Roles are "user" and "assistant" (displayed with the active model name).
  function extractGroq() {
    // Primary: role data attributes (most stable if present)
    const byRole = document.querySelectorAll('[data-role], [data-message-role]');
    if (byRole.length) {
      return Array.from(byRole).map(el => {
        const raw  = el.getAttribute('data-role') || el.getAttribute('data-message-role') || '';
        const role = raw.toLowerCase() === 'user' ? 'You' : 'Groq';
        return { role, content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Secondary: look for alternating user / assistant containers.
    // Groq's playground renders a label element ("user" / model name) immediately
    // before each message bubble, so we walk sibling pairs.
    const labelEls = document.querySelectorAll(
      '[class*="role-label"], [class*="message-role"], [class*="chat-role"]'
    );
    if (labelEls.length) {
      return Array.from(labelEls).map(label => {
        const raw  = label.textContent.trim().toLowerCase();
        const role = raw === 'user' ? 'You' : 'Groq';
        const contentEl = label.nextElementSibling ?? label.parentElement?.nextElementSibling;
        const content   = contentEl ? htmlToMarkdown(contentEl) : '';
        return { role, content };
      }).filter(m => m.content);
    }

    // Tertiary: generic message containers — Groq's chat bubbles are typically
    // flex rows; user messages are right-aligned, assistant left-aligned.
    const bubbles = document.querySelectorAll(
      '[class*="message-bubble"], [class*="chat-bubble"], [class*="chat-message"]'
    );
    if (bubbles.length) {
      return Array.from(bubbles).map(el => {
        const isUser = el.classList.toString().includes('user') ||
                       window.getComputedStyle(el).justifyContent === 'flex-end';
        return { role: isUser ? 'You' : 'Groq', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Quaternary: prose blocks — AI responses are wrapped in .prose / .markdown
    // and user messages appear in a plain text container above each one.
    const proseEls = document.querySelectorAll('.prose, .markdown-body, [class*="prose"]');
    if (proseEls.length) {
      // Each .prose is an AI response; look for the user message immediately before it.
      const messages = [];
      proseEls.forEach(prose => {
        const prev = prose.closest('[class*="message"], [class*="turn"]')?.previousElementSibling;
        if (prev) messages.push({ role: 'You',  content: htmlToMarkdown(prev) });
        messages.push({ role: 'Groq', content: htmlToMarkdown(prose) });
      });
      if (messages.length) return messages.filter(m => m.content);
    }

    return null;
  }

  // Perplexity (perplexity.ai) — experimental
  function extractPerplexity() {
    // User queries: verified live DOM (July 2026) uses a Tailwind "group/query"
    // marker class — [class*="group/query"] — on the query bubble itself.
    // Older guessed selectors kept as fallback in case Perplexity A/B-tests UI.
    let userEls = Array.from(document.querySelectorAll('[class*="group/query"]'))
      .map(el => ({ el, role: 'You' }));
    if (!userEls.length) {
      userEls = Array.from(document.querySelectorAll(
        '[data-testid="query-text"], .break-words.whitespace-pre-line, ' +
        'div[class*="UserQuery"] p, div[class*="userQuery"] p'
      )).map(el => ({ el, role: 'You' }));
    }

    // AI answers: re-verified live (2026-07) — the old answer-container
    // wrappers ([data-testid="answer"], AnswerBody/answerContent classes) no
    // longer exist at all (0 matches), so go straight to the bare .prose
    // elements that were previously only a fallback; they're the only thing
    // that still matches.
    const answerEls = Array.from(document.querySelectorAll('.prose'))
      .map(el => ({ el, role: 'Perplexity' }));

    if (!userEls.length && !answerEls.length) return null;
    return [...userEls, ...answerEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // DeepSeek (chat.deepseek.com) — experimental
  function extractDeepSeek() {
    // Verified live DOM (2026-09): each turn (user or assistant) is wrapped in a
    // `.ds-message` container — that class name is semantic/stable, unlike the
    // auto-generated hashed classes DeepSeek's React bundler assigns everywhere
    // else. Assistant turns contain a `.ds-markdown` node with the rendered
    // answer; when the model reasons first, a `.ds-think-content` sub-block
    // (which also nests its own `.ds-markdown`) holds the chain-of-thought and
    // must be excluded so it isn't mistaken for the answer. User turns have no
    // `.ds-markdown` at all — their question text sits in a hashed, per-deploy
    // class (e.g. `.fbb737a4`, `._9663006` — seen to differ across builds), so
    // we identify a user turn by *absence* of `.ds-markdown` rather than by
    // matching that class name directly.
    const turns = document.querySelectorAll('.ds-message');
    if (turns.length) {
      const messages = Array.from(turns).map(el => {
        const answer = Array.from(el.querySelectorAll('.ds-markdown'))
          .find(md => !md.closest('.ds-think-content'));
        if (answer) return { role: 'DeepSeek', content: htmlToMarkdown(answer) };
        return { role: 'You', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
      if (messages.length) return messages;
    }

    // Fallback: older guessed selectors (data-role attributes / message class
    // patterns), kept in case DeepSeek reverts to a simpler DOM or serves a
    // cached older build.
    const legacy = document.querySelectorAll(
      '[class*="user_message"], [class*="assistant_message"], ' +
      '[data-role="user"], [data-role="assistant"], ' +
      'div[class*="r-message-bubble"]'
    );
    if (legacy.length) {
      const messages = Array.from(legacy).map(el => {
        const cls = el.className || '';
        const dataRole = el.getAttribute('data-role') || '';
        const isUser = dataRole === 'user' ||
                       cls.includes('user_message') ||
                       cls.includes('user-message');
        return { role: isUser ? 'You' : 'DeepSeek', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
      if (messages.length) return messages;
    }

    // Last resort: DeepSeek renders the whole conversation as a flat list of
    // sibling blocks under a scroll container. If none of the class-based
    // selectors above matched at all, fall back to alternating direct
    // children of that container, alternating starting with the user.
    const root = document.querySelector(
      '.ds-virtual-list-visible-items, [class*="chat"][class*="container"], [class*="conversation"], main'
    );
    if (!root) return null;
    const blocks = Array.from(root.children).filter(el => el.textContent.trim());
    if (!blocks.length) return null;
    return blocks.map((el, i) => ({
      role: i % 2 === 0 ? 'You' : 'DeepSeek',
      content: htmlToMarkdown(el)
    })).filter(m => m.content);
  }

  // Meta AI (meta.ai) — experimental
  // Meta's DOM uses React with obfuscated classes; these selectors target stable attributes.
  function extractMetaAI() {
    // Try data-role / data-message-author first (most stable)
    const byRole = document.querySelectorAll('[data-message-author], [data-author]');
    if (byRole.length) {
      return Array.from(byRole).map(el => {
        const author = el.getAttribute('data-message-author') || el.getAttribute('data-author') || '';
        const isUser = author === 'human' || author === 'user' || author === 'you';
        return { role: isUser ? 'You' : 'Meta AI', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Fallback: class-name patterns seen in Meta AI's React output
    const userEls = Array.from(document.querySelectorAll(
      '[class*="UserMessage"], [class*="user-message"], [aria-label*="You said"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      '[class*="AssistantMessage"], [class*="BotMessage"], ' +
      '[class*="assistant-message"], [aria-label*="Meta AI"]'
    )).map(el => ({ el, role: 'Meta AI' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Mistral Le Chat (chat.mistral.ai) — experimental
  function extractMistral() {
    // Verified live DOM (July 2026): each turn is a [class*="group/message"]
    // wrapper. Assistant turns contain a [data-testid="text-message-part"]
    // node; user turns don't have that testid but their bubble carries a
    // right-aligned [class*="ms-auto"] wrapper instead.
    const groups = Array.from(document.querySelectorAll('[class*="group/message"]'));
    if (groups.length) {
      const messages = groups.map(g => {
        const textPart = g.querySelector('[data-testid="text-message-part"]');
        if (textPart) return { role: 'Mistral', content: htmlToMarkdown(textPart) };
        const bubble = g.querySelector('[class*="ms-auto"]') ?? g;
        return { role: 'You', content: htmlToMarkdown(bubble) };
      }).filter(m => m.content);
      if (messages.length) return messages;
    }

    // Fallback: older guessed selectors, kept in case the UI changes again.
    const userEls = Array.from(document.querySelectorAll(
      '[data-role="user"], [class*="human"], [class*="Human"], ' +
      'div[class*="UserTurn"], div[class*="user-turn"], ' +
      'div[class*="HumanMessage"], div[class*="UserMessage"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      '[data-role="assistant"], [class*="assistant"], [class*="Assistant"], ' +
      'div[class*="AssistantTurn"], div[class*="assistant-turn"], ' +
      'div[class*="BotMessage"], div[class*="AssistantMessage"]'
    )).map(el => ({ el, role: 'Mistral' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // HuggingChat (huggingface.co/chat) — experimental
  // Confirmed against chat-ui source (ChatMessage.svelte, July 2026):
  //   User turn:     [data-message-type="user"]     → text in p.disabled or p.whitespace-break-spaces
  //   Assistant turn:[data-message-role="assistant"] → rendered markdown in .prose child
  function extractHuggingChat() {
    // Primary: verified data attributes from chat-ui open-source Svelte component
    const userEls = Array.from(document.querySelectorAll('[data-message-type="user"]'));
    const aiEls   = Array.from(document.querySelectorAll('[data-message-role="assistant"]'));

    if (userEls.length || aiEls.length) {
      const combined = [
        ...userEls.map(el => ({ el, role: 'You' })),
        ...aiEls.map(el => ({ el, role: 'HuggingChat' })),
      ].sort(sortByDOMOrder);

      return combined.map(({ el, role }) => {
        if (role === 'You') {
          // User text lives in a plain <p> (no markdown rendering)
          const p = el.querySelector('p.disabled, p[class*="whitespace-break-spaces"], p[class*="whitespace-pre"]');
          return { role, content: (p ?? el).textContent.trim() };
        }
        // AI response: grab the .prose child (rendered markdown); fall back to full element
        const prose = el.querySelector('.prose') ?? el;
        return { role, content: htmlToMarkdown(prose) };
      }).filter(m => m.content);
    }

    // Fallback: older chat-ui versions used class patterns
    const fallbackUser = Array.from(document.querySelectorAll(
      '[class*="from-user"], [class*="human-message"], .message-wrapper.user'
    )).map(el => ({ el, role: 'You' }));

    const fallbackAI = Array.from(document.querySelectorAll(
      '[class*="from-assistant"], [class*="from-model"], .message-wrapper.assistant'
    )).map(el => ({ el, role: 'HuggingChat' }));

    if (!fallbackUser.length && !fallbackAI.length) return null;
    return [...fallbackUser, ...fallbackAI]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Poe (poe.com) — experimental
  // Poe is a multi-model platform (Claude, GPT-4, Gemini, etc.)
  // Its Next.js UI renders messages with role-based attributes
  function extractPoe() {
    // Primary: data-testid attributes (most stable across Poe UI versions)
    const byTestId = document.querySelectorAll(
      '[class*="Message_humanMessageBubble"], [class*="Message_botMessageBubble"], ' +
      '[class*="humanMessage"], [class*="botMessage"]'
    );
    if (byTestId.length) {
      return Array.from(byTestId).map(el => {
        const cls = el.className || '';
        const isUser = cls.includes('human') || cls.includes('Human');
        return { role: isUser ? 'You' : 'Bot', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Fallback: alternating message containers with role indicators
    const userEls = Array.from(document.querySelectorAll(
      '[data-author-type="human"], [class*="UserMessage"], ' +
      'section[class*="human"]'
    )).map(el => ({ el, role: 'You' }));

    const botEls = Array.from(document.querySelectorAll(
      '[data-author-type="bot"], [class*="BotMessage"], ' +
      'section[class*="bot"]'
    )).map(el => {
      // Try to get the bot name from a label element near the message
      const nameEl = el.closest('[class*="ChatMessage"]')
        ?.querySelector('[class*="botName"], [class*="displayName"], h2');
      const role = nameEl?.textContent?.trim() || 'Bot';
      return { el, role };
    });

    if (!userEls.length && !botEls.length) return null;
    return [...userEls, ...botEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // NotebookLM (notebooklm.google.com) — experimental
  // Rebranded "Gemini Notebook" (still same domain) — re-verified live DOM,
  // 2026-07. NotebookLM renders a "chat" panel where you ask questions and
  // get responses grounded in your uploaded sources. The panel is a sidebar,
  // not a full-page chat.
  function extractNotebookLM() {
    /**
     * Citation markers in NotebookLM's AI responses — either
     * `<button class="citation-marker">N</button>` (current live DOM,
     * 2026-07; the button's own text IS the 1-based source number, no
     * offset needed) or the older `<sup data-source-index="N">` (0-based,
     * kept as a fallback in case of a UI rollback) — are now handled inline
     * by the shared `button`/`sup` cases in convertNode(), which route them
     * through the same registerCitation()/formatSourcesBlock() machinery
     * every other platform's `<a>`-based citations use. That keeps the
     * exported "**Sources:**" block one consistent shape across platforms
     * instead of NotebookLM emitting its own bare "[N]" list with no URL —
     * htmlToMarkdown(el) alone is now sufficient; no separate pass needed.
     * NotebookLM's DOM never exposes a source URL, so its footnote
     * definitions degrade to a synthetic "NotebookLM source N" label rather
     * than a link — no citation information is lost, it's just not a URL.
     */
    function buildContentWithCitations(el, _isUser) {
      return htmlToMarkdown(el);
    }

    // Primary (verified live, 2026-07): each turn is a <chat-message> custom
    // element (class "individual-message"), paired inside a
    // ".chat-message-pair" wrapper; role comes from an inner container div
    // rather than the old data-message-role attribute (which no longer
    // exists at all — 0 matches, confirmed live).
    const chatMessages = Array.from(document.querySelectorAll('chat-message'));
    if (chatMessages.length) {
      return chatMessages.map(el => {
        const isUser = !!el.querySelector('div.from-user-container');
        const contentEl = el.querySelector('div.from-user-container, div.to-user-container') ?? el;
        return { role: isUser ? 'You' : 'NotebookLM', content: buildContentWithCitations(contentEl, isUser) };
      }).filter(m => m.content);
    }

    // Fallback (older build): chat message containers with role data attributes
    const byRole = document.querySelectorAll('[data-message-role], [class*="ChatMessage"]');
    if (byRole.length) {
      return Array.from(byRole).map(el => {
        const role = el.getAttribute('data-message-role') ||
                     (el.className.toLowerCase().includes('user') ? 'user' : 'assistant');
        const isUser = role === 'user' || role === 'human';
        return { role: isUser ? 'You' : 'NotebookLM', content: buildContentWithCitations(el, isUser) };
      }).filter(m => m.content);
    }

    // Fallback: Angular Material or Lit-based components Google tends to use
    const userEls = Array.from(document.querySelectorAll(
      '[class*="user-query"], [class*="userQuery"], ' +
      '[class*="human-message"], [aria-label*="Your question"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      '[class*="model-response"], [class*="modelResponse"], ' +
      '[class*="assistant-message"], [class*="ai-response"], ' +
      'notebook-lm-response, [class*="notebooklm"]'
    )).map(el => ({ el, role: 'NotebookLM' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => {
        const isUser = role === 'You';
        return { role, content: buildContentWithCitations(el, isUser) };
      })
      .filter(m => m.content);
  }

  // Kagi Assistant (kagi.com/assistant) — experimental
  // Kagi is a privacy-first search engine with an AI assistant feature.
  function extractKagi() {
    // Kagi's assistant uses a clean chat UI similar to Claude
    const byRole = document.querySelectorAll('[data-role], [data-message-type]');
    if (byRole.length) {
      return Array.from(byRole).map(el => {
        const role = el.getAttribute('data-role') || el.getAttribute('data-message-type') || '';
        const isUser = role === 'user' || role === 'human';
        return { role: isUser ? 'You' : 'Kagi', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Kagi assistant chat message selectors (inferred from Kagi's typical DOM)
    const userEls = Array.from(document.querySelectorAll(
      '[class*="user-message"], [class*="userMessage"], ' +
      '[class*="human-turn"], .prompt-text, [class*="query-bubble"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      '[class*="assistant-message"], [class*="assistantMessage"], ' +
      '[class*="kagi-response"], [class*="ai-message"], ' +
      '[class*="response-bubble"]'
    )).map(el => ({ el, role: 'Kagi' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Venice.ai (venice.ai) — Chakra UI chat, re-verified live 2026-07. Venice
  // now has TWO distinct live UI variants:
  //   Agent UI (default, /chat/agent): AI = ".assistant .prose"; user bubbles
  //     ALSO sit inside an ".assistant-content" wrapper, but one that has no
  //     ".assistant" ancestor — that's what tells the two apart.
  //   Classic UI (/chat/classic): user = [data-testid="user-message"];
  //     AI is the same ".assistant .prose" pattern as the agent UI.
  // The previous "two disjoint subtrees, zip by index" model (a virtuoso
  // sidebar list for user turns) was wrong — that selector actually matches
  // the conversation-HISTORY sidebar (every past chat's title), not the
  // current conversation's own messages, on either current UI.
  function extractVenice() {
    const aiEls = Array.from(document.querySelectorAll('.assistant .prose'))
      .map(el => ({ el, role: 'Venice' }));

    let userEls = Array.from(document.querySelectorAll('.assistant-content .prose'))
      .filter(el => !el.closest('.assistant')) // exclude AI bubbles (also under .assistant-content)
      .map(el => ({ el, role: 'You' }));

    if (!userEls.length) {
      // Classic UI
      userEls = Array.from(document.querySelectorAll('[data-testid="user-message"]'))
        .map(el => ({ el, role: 'You' }));
    }

    if (userEls.length || aiEls.length) {
      return [...userEls, ...aiEls]
        .sort(sortByDOMOrder)
        .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
        .filter(m => m.content);
    }

    // Fallback: scan the chakra scroll root for alternating blocks (older/unverified layout)
    const root = document.querySelector('.minds-chat-scroll-root, [class*="chakra-stack"]');
    if (!root) return null;
    const children = Array.from(root.children);
    const combined = [];
    for (const child of children) {
      const isAI = child.classList.contains('assistant') ||
                   child.querySelector('.assistant-content, .prose');
      const prose = isAI && (child.querySelector('.prose') ?? child);
      if (isAI && prose) {
        combined.push({ el: prose, role: 'Venice' });
      } else if (!isAI && child.textContent.trim()) {
        combined.push({ el: child, role: 'You' });
      }
    }
    return combined.map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
                   .filter(m => m.content);
  }

  // Lmsys Chatbot Arena (lmarena.ai, chat.lmsys.org) — experimental
  // Gradio-based multi-model comparison UI. We extract the first model column only.
  function extractLmarena() {
    const userElsNew = Array.from(document.querySelectorAll('.justify-end .prose'))
      .map(el => ({ el, role: 'You' }));
    const colAHeader = Array.from(document.querySelectorAll('span'))
      .find(s => s.textContent.trim() === 'Assistant A');
    const colA = colAHeader?.closest('[class*="overflow"], [class*="flex-col"]');
    const aiElsNew = colA
      ? Array.from(colA.querySelectorAll('.prose')).filter(el => !el.closest('.justify-end')).map(el => ({ el, role: 'Chatbot Arena' }))
      : [];
    if (userElsNew.length || aiElsNew.length) {
      const messages = [...userElsNew, ...aiElsNew]
        .sort(sortByDOMOrder)
        .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
        .filter(m => m.content);
      if (messages.length) return messages;
    }

    // Fallback: Gradio-era selectors, kept only in case an old cached
    // build is ever served again.
    // Primary: Gradio data-testid attributes
    const userEls = Array.from(document.querySelectorAll(
      '[data-testid="user-message"] > p, [data-testid="user-message"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      '[data-testid="bot-message"] .prose, [data-testid="bot-message"]'
    )).map(el => ({ el, role: 'Chatbot Arena' }));

    if (userEls.length || aiEls.length) {
      return [...userEls, ...aiEls]
        .sort(sortByDOMOrder)
        .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
        .filter(m => m.content);
    }

    // Secondary: Gradio .user/.bot class pattern; grab first model column
    const userClassEls = Array.from(document.querySelectorAll('.user > p, .user'))
      .map(el => ({ el, role: 'You' }));
    const botClassEls = Array.from(document.querySelectorAll('.bot > p, .bot'))
      .map(el => ({ el, role: 'Chatbot Arena' }));

    // Deduplicate: arena shows two model columns — keep only first occurrence per DOM position
    const seenPositions = new Set();
    const deduped = [...userClassEls, ...botClassEls]
      .sort(sortByDOMOrder)
      .filter(({ el }) => {
        const key = el.getBoundingClientRect().top.toFixed(0);
        if (seenPositions.has(key)) return false;
        seenPositions.add(key);
        return true;
      });

    // Fallback: generic message containers
    if (!deduped.length) {
      const fallbackUser = Array.from(document.querySelectorAll('div.message.user'))
        .map(el => ({ el, role: 'You' }));
      const fallbackBot = Array.from(document.querySelectorAll('div.message.bot'))
        .map(el => ({ el, role: 'Chatbot Arena' }));
      const combined = [...fallbackUser, ...fallbackBot].sort(sortByDOMOrder);
      return combined.length
        ? combined.map(({ el, role }) => ({ role, content: htmlToMarkdown(el) })).filter(m => m.content)
        : null;
    }

    return deduped.map(({ el, role }) => ({ role, content: htmlToMarkdown(el) })).filter(m => m.content);
  }

  // Character.AI (character.ai) — experimental
  // React-based SPA; class names are obfuscated but data-author-name is stable.
  function extractCharacterAI() {
    const msgEls = Array.from(document.querySelectorAll('[data-testid="completed-message"]'));
    if (msgEls.length) {
      const messages = msgEls.map(msgEl => {
        let cur = msgEl, role = null;
        for (let i = 0; i < 10 && cur; i++) {
          const cls = (cur.className || '').toString();
          if (cls.includes('items-end')) { role = 'You'; break; }
          if (cls.includes('items-start') && cls.includes('flex-col')) { role = 'Character.AI'; break; }
          cur = cur.parentElement;
        }
        return role ? { role, content: htmlToMarkdown(msgEl) } : null;
      }).filter(Boolean);
      if (messages.length) return messages;
    }

    // Fallback: older guessed selectors, kept in case the UI changes again.
    const byAuthor = document.querySelectorAll('[data-author-name]');
    if (byAuthor.length) {
      return Array.from(byAuthor).map(el => {
        const author = el.getAttribute('data-author-name') || '';
        const isUser = author.toLowerCase() === 'user' || author.toLowerCase() === 'you';
        const role = isUser ? 'You' : (author || 'Character.AI');
        const p = el.querySelector('p') ?? el;
        return { role, content: htmlToMarkdown(p) };
      }).filter(m => m.content);
    }

    const userEls = Array.from(document.querySelectorAll(
      'div[class*="UserMessage"] p, div[class*="UserMessage"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      'div[class*="CharacterMessage"] p, div[class*="CharacterMessage"], ' +
      '[class*="character-response"]'
    )).map(el => ({ el, role: 'Character.AI' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Cohere Coral / Command R+ chat (coral.cohere.com) — experimental
  function extractCohere() {
    // Primary: data-testid attributes
    const userEls = Array.from(document.querySelectorAll('[data-testid="user-message"]'))
      .map(el => ({ el, role: 'You' }));
    const aiEls = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'))
      .map(el => ({ el, role: 'Cohere' }));

    if (userEls.length || aiEls.length) {
      return [...userEls, ...aiEls]
        .sort(sortByDOMOrder)
        .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
        .filter(m => m.content);
    }

    // Secondary: class-name patterns
    const fallbackUser = Array.from(document.querySelectorAll(
      'div[class*="userMessage"], div[class*="user-message"]'
    )).map(el => ({ el, role: 'You' }));

    const fallbackAI = Array.from(document.querySelectorAll(
      'div[class*="assistantMessage"] .prose, div[class*="assistantMessage"], ' +
      'div[class*="assistant-message"]'
    )).map(el => ({ el, role: 'Cohere' }));

    if (!fallbackUser.length && !fallbackAI.length) return null;
    return [...fallbackUser, ...fallbackAI]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Pi.ai (pi.ai) — experimental
  // SPA with human/pi role indicators; uses data-role or class-name patterns.
  function extractPiAI() {
    const candidates = Array.from(document.querySelectorAll('div.space-y-6'));
    const turnsContainer = candidates.find(c => {
      const kids = Array.from(c.children);
      return kids.some(k => /justify-end/.test(k.className) && k.textContent.trim())
          && kids.some(k => !/justify-end/.test(k.className) && k.textContent.trim());
    });

    if (turnsContainer) {
      const messages = Array.from(turnsContainer.children)
        .filter(el => el.textContent.trim())
        .map(turn => {
          const isUser = /justify-end/.test(turn.className);
          const contentEl = isUser
            ? (turn.querySelector('[class*="rounded-10"][class*="bg-sec"]') || turn)
            : (turn.querySelector(':scope > div:first-child') || turn);
          return { role: isUser ? 'You' : 'Pi', content: htmlToMarkdown(contentEl) };
        })
        .filter(m => m.content);
      if (messages.length) return messages;
    }

    // Fallback: older guessed selectors, kept in case the UI changes again.
    const byRole = document.querySelectorAll('[data-role="human"], [data-role="pi"]');
    if (byRole.length) {
      return Array.from(byRole).map(el => {
        const role = el.getAttribute('data-role') === 'human' ? 'You' : 'Pi';
        return { role, content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    const userEls = Array.from(document.querySelectorAll(
      'div[class*="human"] p, div[class*="human"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      'div[class*="pi"] p, div[class*="pi"]'
    )).map(el => ({ el, role: 'Pi' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Duck.ai (duck.ai) — DuckDuckGo's account-free AI chat aggregator — experimental
  // No live authenticated DOM access at write time, so this is best-effort:
  // layered selector guesses based on DuckDuckGo's general engineering
  // conventions (data-testid attributes) plus generic class-name fallbacks,
  // in the same defensive style as extractMetaAI/extractMistral above.
  function extractDuckAI() {
    // Guess 1: data-testid hooks (DuckDuckGo's usual pattern elsewhere on
    // duckduckgo.com, e.g. search result testids).
    const byTestId = Array.from(document.querySelectorAll(
      '[data-testid="user-message"], [data-testid="chat-message-user"], ' +
      '[data-testid="ai-message"], [data-testid="chat-message-assistant"], ' +
      '[data-testid="assistant-message"]'
    ));
    if (byTestId.length) {
      return byTestId.map(el => {
        const testId = el.getAttribute('data-testid') || '';
        const isUser = /user/i.test(testId);
        return { role: isUser ? 'You' : 'Duck.ai', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Guess 2: data-role / role-ish attributes some chat UIs expose.
    const byRole = Array.from(document.querySelectorAll(
      '[data-message-author-role], [data-role="user"], [data-role="assistant"]'
    ));
    if (byRole.length) {
      return byRole.map(el => {
        const roleAttr = (el.getAttribute('data-message-author-role') ||
                           el.getAttribute('data-role') || '').toLowerCase();
        const isUser = roleAttr === 'user' || roleAttr === 'human';
        return { role: isUser ? 'You' : 'Duck.ai', content: htmlToMarkdown(el) };
      }).filter(m => m.content);
    }

    // Guess 3: class-name patterns seen in other React chat UIs (UserMessage /
    // AssistantMessage style naming), as a last resort before the generic
    // fallback in extractGeneric().
    const userEls = Array.from(document.querySelectorAll(
      '[class*="UserMessage"], [class*="user-message"], [class*="userMessage"], ' +
      '[aria-label*="You said"]'
    )).map(el => ({ el, role: 'You' }));

    const aiEls = Array.from(document.querySelectorAll(
      '[class*="AssistantMessage"], [class*="assistant-message"], ' +
      '[class*="assistantMessage"], [class*="BotMessage"], [aria-label*="Duck"]'
    )).map(el => ({ el, role: 'Duck.ai' }));

    if (!userEls.length && !aiEls.length) return null;
    return [...userEls, ...aiEls]
      .sort(sortByDOMOrder)
      .map(({ el, role }) => ({ role, content: htmlToMarkdown(el) }))
      .filter(m => m.content);
  }

  // Z.ai (chat.z.ai) — Zhipu AI / GLM-5, Svelte-based chat UI
  // Selectors confirmed by live DOM inspection:
  //   .chat-user    — user turn wrapper (plain text in whitespace-pre-wrap div)
  //   .chat-assistant — AI turn wrapper (rendered markdown in #response-content-container)
  //   .dot inside .chat-assistant — streaming indicator (pulsing dots)
  function extractZAI() {
    const userEls     = Array.from(document.querySelectorAll('.chat-user'))
      .map(el => ({ el, role: 'You' }));
    const assistantEls = Array.from(document.querySelectorAll('.chat-assistant'))
      .map(el => ({ el, role: 'Z.ai' }));

    const combined = [...userEls, ...assistantEls].sort(sortByDOMOrder);
    if (!combined.length) return null;

    return combined.map(({ el, role }) => {
      if (role === 'You') {
        // User text lives in a whitespace-pre-wrap container — grab plain text
        const textEl = el.querySelector('[class*="whitespace-pre-wrap"], [class*="whitespace"]');
        const content = (textEl ?? el).textContent.trim();
        return { role, content };
      }
      // AI response: prefer #response-content-container, fall back to whole element
      const contentEl = el.querySelector('#response-content-container') ?? el;
      return { role, content: htmlToMarkdown(contentEl) };
    }).filter(m => m.content);
  }

  // ─── Google AI Mode: geometry-based turn extraction ───────────────────────
  // AI Mode's own CSS classes and jsname hooks have already changed at least
  // twice in the short time this extension has tracked them (confirmed live,
  // 2026-07: every old selector below returned zero matches). Chasing new
  // obfuscated names every time Google ships a build is a losing game, so
  // this instead locates turns by structure that's expensive for Google to
  // casually break:
  //   - Every user turn (the original query AND any follow-ups) renders as
  //     an accessible heading, `[role="heading"][aria-level="2"]` — an a11y
  //     attribute Google has real reason to keep for screen readers, unlike
  //     a styling class hash.
  //   - Each turn's answer is bounded by actual on-screen position (Y band
  //     from just below its heading to just above the next turn/follow-up
  //     box), not DOM tree order — this page's tree order does NOT reliably
  //     match reading order (confirmed live: the follow-up input box sits
  //     earlier in the tree than a later turn's own heading), almost
  //     certainly from hidden/duplicate a11y nodes and portal-style
  //     rendering, so tree-order walking overshoots unpredictably.
  //   - The right-hand sources sidebar can vertically overlap an answer's Y
  //     band (two-column layout), so an X-position budget relative to the
  //     first turn's own left edge keeps it out without hardcoding pixels.
  //   - The real "ask a follow-up" box is picked by position (bottommost
  //     visible textarea/input/contenteditable) rather than by placeholder
  //     text, since placeholder text is locale-specific and this page also
  //     has decoy per-answer "give more detail" boxes above the real one.
  function isVisibleForExtraction(el) {
    if (!(el instanceof Element)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    if (el.offsetParent === null && cs.position !== 'fixed') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // Matches the "AI responses may include mistakes" disclaimer that always
  // sits at the very end of a real AI Mode answer, right before page chrome
  // (share-link panel, feedback widget, related-search sidebar spill). Used
  // as a hard stop for collection — see the 2026-07 dupe-bug comment below.
  const AI_MODE_DISCLAIMER_RE = /ai responses (?:may|can) include mistakes|ki-antworten k.nnen fehler enthalten/i;

  /**
   * Best-effort, passive capture of Google's own native "Share" public link
   * (Gemini's "Create public link" / AI Mode's share dialog) — only picks up
   * a link that's already generated and present somewhere in the DOM (the
   * user clicked Google's own Share button themselves, earlier in this
   * session, and the dialog/field is still mounted). Never clicks anything
   * or triggers link generation itself: doing that as a side effect of an
   * export would silently make a private conversation publicly accessible,
   * which is not something an export action should ever do on its own.
   * Returns '' when nothing is found — this is best-effort, not required.
   */
  function findGoogleShareUrl() {
    try {
      // Domain-specific: any match here IS the share link, no further check needed.
      const strict = [
        'a[href*="g.co/gemini/share/"]',
        'a[href*="gemini.google.com/share/"]',
        'input[readonly][value*="g.co/gemini/share/"]',
        'input[readonly][value*="gemini.google.com/share/"]',
      ];
      for (const sel of strict) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const url = el.tagName === 'INPUT' ? el.value : el.getAttribute('href');
        if (url && /^https?:\/\//.test(url)) return url;
      }

      // Broader fallback for Google AI Mode, which has no known dedicated
      // share-link domain to match on — but "[aria-label*='Share']" alone
      // is too loose (matches "Share feedback", social share-to-X buttons,
      // etc.), so the found URL's own host must still point at Google.
      const fallback = [
        '[aria-label*="Share" i] a[href^="http"]',
        '[aria-label*="Share" i] input[readonly][value^="http"]',
      ];
      for (const sel of fallback) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const url = el.tagName === 'INPUT' ? el.value : el.getAttribute('href');
        if (!url) continue;
        try {
          const host = new URL(url).hostname;
          if (/(^|\.)(google\.com|g\.co)$/.test(host)) return url;
        } catch { /* not a parseable absolute URL — skip it */ }
      }
    } catch { /* best-effort — a lookup failure here must never break extraction */ }
    return '';
  }

  function extractGoogleAiModeTurnsByGeometry() {
    const turnHeadings = Array.from(document.querySelectorAll('[role="heading"][aria-level="2"]'))
      .filter(isVisibleForExtraction);
    if (!turnHeadings.length) return null;

    // NOT filtered by isVisibleForExtraction here on purpose: the real
    // follow-up textarea renders with opacity:0 (a styled decoy element
    // drawn on top shows the visible placeholder), so the visibility filter
    // always excludes it — but its wrapping toolbar (mic/attach/send
    // buttons) is very much visible and needs to be excluded from answer
    // content below regardless of the textarea's own opacity.
    const allInputEls  = Array.from(document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]'));
    const inputCandidates = allInputEls.filter(isVisibleForExtraction);
    const top    = el => el.getBoundingClientRect().top + window.scrollY;
    const bottom = el => el.getBoundingClientRect().bottom + window.scrollY;
    const left   = el => el.getBoundingClientRect().left;

    // Bottommost visible input wins — locale-independent, and the real
    // follow-up box is always positioned below every per-answer decoy box.
    const followUpBox = inputCandidates.length
      ? inputCandidates.reduce((a, b) => (top(b) > top(a) ? b : a))
      : null;

    const colLeft      = left(turnHeadings[0]);
    const colRightEdge = colLeft + 500; // conversation column width budget — keeps the sources sidebar out
    const boundaries   = turnHeadings.slice(1).map(top).concat([followUpBox ? top(followUpBox) : Infinity]);

    const messages = [];
    turnHeadings.forEach((headingEl, i) => {
      const userText = htmlToMarkdown(headingEl).trim();
      if (userText) messages.push({ role: 'You', content: userText });

      const startY = bottom(headingEl);
      const endY   = boundaries[i];

      // Collect visible top-level blocks in this turn's on-screen band,
      // skipping any element whose ancestor was already collected (avoids
      // pulling both a wrapper and its own children in separately).
      //
      // 2026-07 dupe bug: a real export showed every exchange duplicated,
      // with the previous answer's tail bleeding into "CopiedCopyEdit" page
      // furniture followed by the NEXT turn's full question+answer inline.
      // Root cause, confirmed live: some coarse-grained container's own top
      // edge falls inside this turn's band (often within a couple dozen
      // pixels of `startY`), but its bottom edge — and therefore its entire
      // cloned subtree — extends hundreds or thousands of pixels past
      // `endY`, straight through the next turn's heading and answer. The
      // old code only checked each candidate's top position, never its
      // bottom, so it happily grabbed that oversized wrapper whole. Three
      // fixes, all confirmed against a live multi-turn page:
      //   1. Reject any candidate whose bottom spills past `endY` — this
      //      forces the walk to drill into that wrapper's own children
      //      instead (still enumerated by the same `body *` pass), which
      //      are naturally paragraph/heading-sized and DO fit the band.
      //   2. Exclude fragments belonging to ANY turn heading, not just the
      //      current one — otherwise a heading's own inline `<span>` can
      //      sneak into the PREVIOUS turn's band by a pixel or two.
      //   3. Exclude anything that contains, or is contained by, one of the
      //      page's actual input controls (see allInputEls above) — the
      //      "ask a follow-up" toolbar is structurally nested inside the
      //      conversation column on this page and otherwise gets swept in
      //      as answer content.
      const wrapper = document.createElement('div');
      let collected = [];
      document.querySelectorAll('body *').forEach((el) => {
        if (allInputEls.some(inp => inp === el || el.contains(inp) || inp.contains(el))) return;
        if (headingEl.contains(el) || el.contains(headingEl)) return;
        if (turnHeadings.some(h => h !== headingEl && (h.contains(el) || el.contains(h)))) return;
        if (!isVisibleForExtraction(el)) return;
        const rect = el.getBoundingClientRect();
        const y       = rect.top + window.scrollY;
        const yBottom = rect.bottom + window.scrollY;
        if (y < startY || y >= endY) return;
        if (yBottom > endY + 2) return; // spills past this turn's boundary — too coarse, let a smaller descendant match instead
        if (left(el) > colRightEdge) return; // right-column sources sidebar
        if (collected.some(prev => prev.contains(el))) return;
        collected.push(el);
      });

      // Extra safety net, mainly for the last turn (no next heading to stop
      // at, so `endY` is the follow-up box or Infinity): once we hit the
      // trailing disclaimer, drop anything at or after it — that's always
      // share-link/feedback/related-search chrome, never answer content.
      const disclaimerEl = collected.find(el => AI_MODE_DISCLAIMER_RE.test(el.textContent.trim()));
      if (disclaimerEl) {
        const disclaimerY = top(disclaimerEl);
        collected = collected.filter(el => el === disclaimerEl || top(el) < disclaimerY);
      }

      collected.forEach(el => wrapper.appendChild(el.cloneNode(true)));

      const answer = htmlToMarkdown(wrapper).trim();
      if (answer) messages.push({ role: 'Gemini', content: answer });
    });

    return messages.length ? messages : null;
  }

  // Google Search — AI Overviews and AI Mode (google.com/search)
  // Handles two variants:
  //   - Standard search with AI Overview (appears above organic results)
  //   - AI Mode (?udm=50): full conversational interface
  function extractGoogleAISearch() {
    const sp    = new URLSearchParams(location.search);
    const query = sp.get('q') || document.title.replace(/\s*-\s*Google\s+(Search|Search Labs|AI)?$/i, '').trim();
    const isAIMode = sp.get('udm') === '50';

    const messages = [];

    if (isAIMode) {
      // AI Mode: multi-turn conversational interface.
      // Legacy selectors first, kept in case Google reverts/A-B-tests an
      // older build — but these have already gone stale once (2026-07), so
      // don't rely on them alone.
      const userEls = document.querySelectorAll(
        '[data-turn-query], [jsname="IWGqac"], .user-query-text, [aria-label*="Your question"]'
      );
      const aiEls = document.querySelectorAll(
        '[data-turn-response], [jsname="rfDRyf"], .ai-response-container, [aria-label*="AI response"]'
      );

      if (userEls.length || aiEls.length) {
        const maxTurns = Math.max(userEls.length, aiEls.length);
        for (let i = 0; i < maxTurns; i++) {
          if (userEls[i]) {
            const c = htmlToMarkdown(userEls[i]).trim();
            if (c) messages.push({ role: 'You', content: c });
          }
          if (aiEls[i]) {
            const c = htmlToMarkdown(aiEls[i]).trim();
            if (c) messages.push({ role: 'Gemini', content: c });
          }
        }
      }

      // Current build (2026-07): geometry-based extraction — see comment
      // block above extractGoogleAiModeTurnsByGeometry() for why.
      if (!messages.length) {
        try {
          const geo = extractGoogleAiModeTurnsByGeometry();
          if (geo) messages.push(...geo);
        } catch { /* fall through to the generic fallback below */ }
      }

      // Last-resort fallback: look for any message-like containers inside the AI Mode UI
      if (!messages.length) {
        const turns = document.querySelectorAll('[data-q], [data-message-role], [class*="conversation-turn"]');
        turns.forEach(el => {
          // (was `a || b ? 'You' : 'Gemini'`, which labelled every turn that
          // had any data-message-role — assistant ones included — as "You")
          const msgRole = el.getAttribute('data-message-role');
          const isUser  = msgRole ? /^(user|human|query)$/i.test(msgRole) : el.hasAttribute('data-q');
          const role    = isUser ? 'You' : 'Gemini';
          const c = htmlToMarkdown(el).trim();
          if (c) messages.push({ role, content: c });
        });
      }

      if (messages.length) return messages;
    }

    // Standard search with AI Overview
    // Insert user query as the first "turn"
    if (query) messages.push({ role: 'You', content: query });

    // Try multiple selectors for the AI Overview block — Google changes these frequently
    const aiEl = (
      // Custom element (most stable if present)
      document.querySelector('ai-overview') ||
      // Aria-labeled region
      document.querySelector('[role="region"][aria-label*="AI Overview"]') ||
      document.querySelector('[role="region"][aria-label*="AI overview"]') ||
      // Data attributes used by Google's component framework
      document.querySelector('[data-attrid*="description"]') ||
      // Class-based (less stable, ordered roughly newest → oldest)
      document.querySelector('.Lfqih') ||
      document.querySelector('.xBhz3e') ||
      document.querySelector('.AX8yFf') ||
      document.querySelector('.LLtSOc') ||
      // Broad fallback: first element with "AI Overview" in its visible text label
      (() => {
        const sections = document.querySelectorAll('[class*="overview"], [class*="Overview"]');
        return sections[0] || null;
      })()
    );

    if (aiEl) {
      const content = htmlToMarkdown(aiEl).trim();
      if (content) messages.push({ role: 'Gemini', content });
    }

    // Only return if we found an AI response (not just the bare query)
    return messages.length >= 2 ? messages : null;
  }

  // Generic best-effort fallback
  function extractGeneric() {
    const candidates = [
      '[data-message-author-role]',
      '[class*="message-bubble"]',
      '[class*="chat-bubble"]',
      '[class*="ChatMessage"]',
      '[class*="message-content"]',
    ];
    for (const sel of candidates) {
      const els = document.querySelectorAll(sel);
      if (els.length) {
        return Array.from(els)
          .map(el => ({ role: 'Message', content: htmlToMarkdown(el) }))
          .filter(m => m.content);
      }
    }
    return [];
  }

  // ─── Auto-scroll to load lazy messages ───────────────────────────────────

  /**
   * Scrolls the chat container to the top to trigger lazy-loading of older
   * messages (ChatGPT, Gemini). Waits until the DOM stabilises, then scrolls
   * back to the bottom so the user sees the latest message again.
   *
   * Only runs on platforms known to lazy-load (chatgpt, gemini, aistudio).
   */
  // Picks the actual scrollable chat container for the current site. Pulled out
  // of scrollToLoadAll() as a pure, synchronous helper so it can be unit tested
  // without dealing with timers/async — see window.__inkpourFindScrollContainer
  // below and test/run-jsdom.js.
  function findScrollContainer() {
    return (
      document.querySelector('main [class*="overflow-y-auto"]') ??   // ChatGPT
      document.querySelector('infinite-scroller') ??                 // Gemini — the real scrollable chat-history
      // element wrapping <user-query>/<model-response> turns; NOT
      // "conversation-container" below, which only matches a single
      // turn's wrapper and never grows/scrolls the whole history.
      document.querySelector('[class*="conversation-container"]') ??
      document.querySelector('main') ??
      document.documentElement
    );
  }

  async function scrollToLoadAll() {
    const site = detectSite();
    if (!['chatgpt', 'gemini', 'aistudio'].includes(site)) return;

    try {
      // Prefer a specific scroll container; fall back to document.documentElement
      const container = findScrollContainer();

      // Bail if the container doesn't support scrolling (e.g. test environment)
      if (typeof container.scrollTo !== 'function') return;

      await setScrollProgress(true);

      container.scrollTo({ top: 0, behavior: 'smooth' });

      // Wait until scrollHeight is stable (no new nodes loaded) or 4 s max
      let prevHeight = container.scrollHeight;
      await new Promise(resolve => {
        let stableCount = 0;
        const STABLE_NEEDED = 3;   // three consecutive 350 ms checks with same height
        const check = setInterval(() => {
          const h = container.scrollHeight;
          if (h === prevHeight) {
            if (++stableCount >= STABLE_NEEDED) { clearInterval(check); resolve(); }
          } else {
            stableCount = 0;
            prevHeight  = h;
            setScrollProgress(true);
            container.scrollTo({ top: 0, behavior: 'smooth' }); // keep scrolling as content loads
          }
        }, 350);
        setTimeout(() => { clearInterval(check); resolve(); }, 4000);
      });

      await setScrollProgress(false);

      // Restore scroll position so the user still sees the bottom of the chat
      container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
    } catch {
      // Scroll not supported in this environment — proceed without it
    }
  }

  // ─── Streaming / generation detection ────────────────────────────────────

  /**
   * Returns true if the AI appears to be mid-generation right now.
   * Checks platform-specific streaming indicators so we can warn before export.
   */
  function isStreaming() {
    const site = detectSite();

    // ChatGPT: a "stop" button is visible while generating
    if (site === 'chatgpt') {
      return !!(
        document.querySelector('[data-testid="stop-button"]') ||
        document.querySelector('button[aria-label*="Stop"]')
      );
    }

    // Claude: streaming indicator / "stop generating" button
    if (site === 'claude') {
      return !!(
        document.querySelector('[aria-label*="Stop"]') ||
        document.querySelector('[data-testid="stop-response-button"]') ||
        // Claude also shows a pulsing dot while streaming
        document.querySelector('.streaming-indicator, [class*="streaming"]')
      );
    }

    // Gemini: a stop/pause button appears during generation
    if (site === 'gemini') {
      return !!(
        document.querySelector('button[aria-label*="Stop"]') ||
        document.querySelector('[class*="stop-button"]') ||
        document.querySelector('mat-icon[fonticon="stop_circle"]')
      );
    }

    // Z.ai: pulsing dot animation inside the assistant container means streaming
    if (site === 'zai') {
      return !!document.querySelector('.chat-assistant .dot');
    }

    // Venice.ai: Chakra spinner or aria-busy on the assistant container
    if (site === 'venice') {
      return !!(
        document.querySelector('.assistant [aria-busy="true"]') ||
        document.querySelector('[class*="chakra-spinner"]') ||
        document.querySelector('.assistant-content [class*="loading"], .assistant-content [class*="thinking"]')
      );
    }

    // Lmsys Chatbot Arena: Gradio shows aria-busy on the bot message or a loading spinner
    if (site === 'lmarena') {
      return !!(
        document.querySelector('[data-testid="bot-message"][aria-busy="true"]') ||
        document.querySelector('.loading, [class*="loading-spinner"]')
      );
    }

    // Character.AI: loading indicator while generating
    if (site === 'characterai') {
      return !!(
        document.querySelector('[class*="CharacterMessage"] [class*="loading"]') ||
        document.querySelector('[aria-busy="true"]')
      );
    }

    // Cohere Coral: aria-busy or loading spinner
    if (site === 'cohere') {
      return !!(
        document.querySelector('[data-testid="assistant-message"][aria-busy="true"]') ||
        document.querySelector('[class*="loading-spinner"], [class*="loadingSpinner"]')
      );
    }

    // Pi.ai: loading indicator while generating
    if (site === 'piai') {
      return !!(
        document.querySelector('[data-role="pi"][aria-busy="true"]') ||
        document.querySelector('[class*="pi"] [class*="loading"], [class*="typing-indicator"]')
      );
    }

    // Generic fallback: look for any visible "Stop generating" button
    const stopBtns = document.querySelectorAll(
      'button[aria-label*="stop" i], button[title*="stop" i], ' +
      '[class*="stop-button"], [class*="stopButton"]'
    );
    return Array.from(stopBtns).some(btn => {
      const style = window.getComputedStyle(btn);
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
  }

  // "Loading older messages…" progress for the popup, via storage.session
  // (opened to content scripts by background.js). Best-effort: never throws
  // or leaves an unhandled rejection.
  function setScrollProgress(scrolling) {
    try {
      const p = api.storage?.session?.set({
        inkpourScrolling: !!scrolling,
        inkpourScrollMsg: scrolling ? 'Loading older messages…' : '',
      });
      return Promise.resolve(p).catch(() => {});
    } catch (_) {
      return Promise.resolve();
    }
  }

  // ─── Main extraction dispatcher ───────────────────────────────────────────

  // Overlapping extractions (popup + shortcut, or a double click) shared the
  // module-level _footnoteOffset and scroll sweep, so the second one numbered
  // its footnotes after the first's. Run them one at a time.
  let _extractQueue = Promise.resolve();
  function extractMessages() {
    const run = _extractQueue.then(() => extractMessagesNow());
    _extractQueue = run.catch(() => {});
    return run;
  }

  async function extractMessagesNow() {
    // Reset the cross-message footnote counter for this extraction pass (see
    // _footnoteOffset above htmlToMarkdown) so [^N] numbers stay unique across
    // the whole exported document without carrying over from a previous
    // extraction earlier in the same page session (e.g. re-extract after the
    // AI finishes generating).
    _footnoteOffset = 0;

    // Scroll to top to trigger lazy-loading of older messages before we read the DOM
    await scrollToLoadAll();

    const site = detectSite();
    let messages = null;

    switch (site) {
      case 'chatgpt':     messages = extractChatGPT();          break;
      case 'claude':      messages = await extractClaudeFull();  break;
      case 'copilot':     messages = extractCopilot();           break;
      case 'gemini':      messages = await extractGemini();      break;
      case 'aistudio':    messages = await extractAIStudio();    break;
      case 'grok':        messages = extractGrok();              break;
      case 'groq':        messages = extractGroq();              break;
      case 'zai':         messages = extractZAI();               break;
      case 'perplexity':  messages = extractPerplexity();        break;
      case 'deepseek':    messages = extractDeepSeek();          break;
      case 'metaai':      messages = extractMetaAI();            break;
      case 'mistral':     messages = extractMistral();           break;
      case 'huggingchat': messages = extractHuggingChat();       break;
      case 'poe':         messages = extractPoe();               break;
      case 'notebooklm':  messages = extractNotebookLM();        break;
      case 'kagi':        messages = extractKagi();              break;
      case 'venice':      messages = extractVenice();            break;
      case 'lmarena':     messages = extractLmarena();           break;
      case 'characterai': messages = extractCharacterAI();       break;
      case 'cohere':      messages = extractCohere();            break;
      case 'piai':        messages = extractPiAI();              break;
      case 'duckai':      messages = extractDuckAI();            break;
      case 'qwen':        messages = extractQwen();              break;
      case 'googlesearch': messages = extractGoogleAISearch();   break;
      default:            break;
    }

    if (!messages || !messages.length) messages = extractGeneric();
    return messages;
  }

  // ─── Title helpers ────────────────────────────────────────────────────────

  // Same as titleToSlug() in src/utils.js (not loaded into content scripts):
  // Unicode-aware, so non-Latin titles don't all collapse to "".
  function titleToSlug(title) {
    const slug = String(title || '').toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
      .replace(/^-+|-+$/g, '');
    return Array.from(slug).slice(0, 60).join('').replace(/-+$/g, '');
  }

  function getCleanTitle() {
    const rawTitle = document.title.replace(/[<>:"/\\|?*\n]/g, ' ').trim() || 'Chat Export';
    return rawTitle
      .replace(/\s[-–]\s*(ChatGPT|Claude|Gemini|Copilot|Grok|Perplexity|DeepSeek|Meta AI|Mistral|HuggingChat|NotebookLM|Kagi|Duck\.?ai|Google Search|Google AI|Google)$/i, '')
      .trim();
  }

  /**
   * If the page title is generic (e.g. "New chat", "Untitled"), derive a
   * better title from the first user message (first 8 significant words).
   * Returns the improved title, or the original if it already looks specific.
   */
  const GENERIC_TITLE_RE = /^(new\s+chat|new\s+conversation|untitled|chat|conversation|claude|gemini|chatgpt|gpt|copilot|grok|perplexity|deepseek|meta\s*ai|mistral|poe|duck\s*\.?\s*ai|assistant|chat\s+export|start\s+a\s+new\s+chat)$/i;

  function smartenTitle(title, messages) {
    const clean = (title || '').trim();
    // Keep it if it's specific enough
    if (clean.length > 10 && !GENERIC_TITLE_RE.test(clean)) return clean;

    // Find first user/human message
    const firstUser = messages.find(m => {
      const r = (m.role || '').toLowerCase();
      return r === 'you' || r === 'user' || r === 'human';
    });
    if (!firstUser) return clean || 'Chat Export';

    const words = firstUser.content
      .replace(/```[\s\S]*?```/g, '')        // strip code fences
      .replace(/[#*`_~\[\]()>|\\]/g, '')     // strip markdown syntax chars
      .replace(/https?:\/\/\S+/g, '')         // strip bare URLs
      .trim()
      .split(/\s+/)
      .filter(w => w.length > 1)              // skip single-char tokens
      .slice(0, 8)
      .join(' ');

    return words.length > 4 ? words : (clean || 'Chat Export');
  }

  // ─── In-page Markdown builder ─────────────────────────────────────────────

  function buildMarkdownInPage(messages, title, hostname) {
    const date = new Date().toISOString().replace('T', ' ').slice(0, 19);
    let md = `# ${title}\n\n> Exported from **${hostname}** on ${date}\n\n---\n\n`;
    for (const { role, content } of messages) {
      md += `## ${role}\n\n${content.trim()}\n\n---\n\n`;
    }
    return md;
  }

  // ─── In-page download helper ──────────────────────────────────────────────

  function downloadInPage(text, filename, mime) {
    const blob = new Blob([text], { type: mime });
    const url  = URL.createObjectURL(blob);
    const a    = Object.assign(document.createElement('a'), { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ─── In-page floating button ──────────────────────────────────────────────

  function injectInPageButton() {
    const site = detectSite();
    if (site === 'generic') return;                  // unsupported page
    if (document.getElementById('inkpour-root')) return; // already injected

    const root = document.createElement('div');
    root.id = 'inkpour-root';
    // The widget's own label text follows the extension's UI language (not
    // the host page's direction, which is arbitrary third-party content) —
    // mirror the menu for the two RTL locales this extension ships.
    try {
      const uiLang = (api.i18n.getUILanguage() || 'en').toLowerCase();
      if (uiLang.startsWith('ar') || uiLang.startsWith('fa')) root.dir = 'rtl';
    } catch { /* default ltr */ }
    // Google's "AI Mode" search surface (detectSite() === 'googlesearch') has
    // its own native Send button anchored in the same lower-right corner —
    // the default 20px offset sits the two controls right on top of each
    // other (issue #11). Give this site extra bottom clearance so they don't
    // visually collide; every other supported site keeps the default offset.
    const bottomOffset = site === 'googlesearch' ? '90px' : '20px';
    root.style.cssText = [
      'position:fixed',
      `bottom:${bottomOffset}`,
      'right:20px',
      'z-index:2147483647',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif',
    ].join(';');

    const shadow = root.attachShadow({ mode: 'open' });

    // Localized label text is applied via textContent/property assignment
    // AFTER the (purely literal, non-interpolated) shadow markup is inserted
    // below — never interpolated into the innerHTML string itself, to avoid
    // dynamic-value-into-innerHTML lint/security flags.
    shadow.innerHTML = `
<style>
  :host { all: initial; }

  .widget { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }

  .fab {
    width: 38px; height: 38px;
    background: #5b5bd6;
    color: #fff;
    border: none; border-radius: 50%;
    cursor: pointer;
    display: flex; align-items: center; justify-content: center;
    font-size: 12px; font-weight: 700; letter-spacing: -0.5px;
    box-shadow: 0 2px 12px rgba(91,91,214,0.45);
    transition: transform 0.15s, box-shadow 0.15s, opacity 0.15s;
    opacity: 0.82;
    flex-shrink: 0;
    font-family: inherit;
  }
  .fab:hover { transform: scale(1.08); box-shadow: 0 4px 18px rgba(91,91,214,0.55); opacity: 1; }
  .fab.active { opacity: 1; transform: scale(1.04); }

  .menu {
    display: flex; flex-direction: column; gap: 4px;
    background: #fff;
    border: 1px solid #e4e4e7;
    border-radius: 10px;
    padding: 5px;
    box-shadow: 0 4px 20px rgba(0,0,0,0.12);
    min-width: 130px;
  }
  .menu[hidden] { display: none; }

  .menu-btn {
    display: flex; align-items: center; gap: 7px;
    padding: 7px 10px;
    border: none; border-radius: 7px;
    background: transparent;
    color: #18181b;
    font-size: 12.5px; font-weight: 500;
    cursor: pointer;
    text-align: left;
    width: 100%;
    font-family: inherit;
    transition: background 0.12s;
    white-space: nowrap;
  }
  .menu-btn:hover { background: #f4f4f5; }
  .menu-btn:disabled { opacity: 0.45; cursor: default; }
  .menu-btn .icon { font-size: 14px; line-height: 1; flex-shrink: 0; }

  .status-msg {
    font-size: 11px; color: #71717a;
    padding: 3px 10px 4px;
    border-radius: 6px;
    text-align: center;
  }
  .status-msg.ok  { color: #16a34a; }
  .status-msg.err { color: #dc2626; }

  @media (prefers-color-scheme: dark) {
    .menu { background: #27272a; border-color: #3f3f46; box-shadow: 0 4px 20px rgba(0,0,0,0.4); }
    .menu-btn { color: #fafafa; }
    .menu-btn:hover { background: #3f3f46; }
    .fab { background: #818cf8; box-shadow: 0 2px 12px rgba(129,140,248,0.45); }
  }
</style>

<div class="widget">
  <div class="menu" hidden id="inkpour-menu">
    <button class="menu-btn" id="inkpour-md">
      <span class="icon">⤓</span> <span id="inkpour-md-label"></span>
    </button>
    <button class="menu-btn" id="inkpour-copy">
      <span class="icon">⎘</span> <span id="inkpour-copy-label"></span>
    </button>
    <button class="menu-btn" id="inkpour-html">
      <span class="icon">🌐</span> <span id="inkpour-html-label"></span>
    </button>
    <button class="menu-btn" id="inkpour-docx">
      <span class="icon">📄</span> <span id="inkpour-docx-label"></span>
    </button>
    <button class="menu-btn" id="inkpour-pdf">
      <span class="icon">🖨</span> <span id="inkpour-pdf-label"></span>
    </button>
    <button class="menu-btn" id="inkpour-zip">
      <span class="icon">📦</span> <span id="inkpour-zip-label"></span>
    </button>
    <button class="menu-btn" id="inkpour-settings">
      <span class="icon">⚙</span> <span id="inkpour-settings-label"></span>
    </button>
    <div class="status-msg" id="inkpour-status"></div>
  </div>
  <button class="fab" id="inkpour-fab">ip</button>
</div>`;

    document.body.appendChild(root);

    const fab     = shadow.getElementById('inkpour-fab');
    const menu    = shadow.getElementById('inkpour-menu');
    const mdBtn   = shadow.getElementById('inkpour-md');
    const cpBtn   = shadow.getElementById('inkpour-copy');
    const htmlBtn = shadow.getElementById('inkpour-html');
    const docxBtn = shadow.getElementById('inkpour-docx');
    const pdfBtn  = shadow.getElementById('inkpour-pdf');
    const zipBtn  = shadow.getElementById('inkpour-zip');
    const settingsBtn = shadow.getElementById('inkpour-settings');
    const status  = shadow.getElementById('inkpour-status');
    // settingsBtn deliberately excluded: it's not an export action, so it
    // must stay clickable even while an export is in progress and every
    // button in allBtns gets disabled.
    const allBtns = [mdBtn, cpBtn, htmlBtn, docxBtn, pdfBtn, zipBtn];

    // Apply localized text via property/textContent assignment — never via
    // innerHTML interpolation (see comment above).
    fab.title = api.i18n.getMessage('contentFabTitle') || 'Inkpour — Export this chat';
    shadow.getElementById('inkpour-md-label').textContent   = api.i18n.getMessage('contentMenuExportMd');
    shadow.getElementById('inkpour-copy-label').textContent = api.i18n.getMessage('contentMenuCopyMd');
    shadow.getElementById('inkpour-html-label').textContent = api.i18n.getMessage('contentMenuExportHtml');
    shadow.getElementById('inkpour-docx-label').textContent = api.i18n.getMessage('contentMenuExportDocx');
    shadow.getElementById('inkpour-pdf-label').textContent  = api.i18n.getMessage('contentMenuExportPdf');
    shadow.getElementById('inkpour-zip-label').textContent  = api.i18n.getMessage('contentMenuExportZip');
    shadow.getElementById('inkpour-settings-label').textContent = api.i18n.getMessage('contentMenuSettings') || 'Settings';

    // Toggle menu
    fab.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !menu.hidden;
      menu.hidden = open;
      fab.classList.toggle('active', !open);
      setStatus('', '');
    });

    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.hidden = true;
      fab.classList.remove('active');
      // api.runtime.openOptionsPage is not part of the runtime API subset
      // exposed to content scripts (extension pages only) — relay through
      // the background script, which always has it.
      api.runtime.sendMessage({ action: 'openOptionsPage' }).catch(() => {});
    });

    // Close on outside click
    document.addEventListener('click', () => {
      if (!menu.hidden) {
        menu.hidden = true;
        fab.classList.remove('active');
      }
    });

    menu.addEventListener('click', e => e.stopPropagation());

    function setStatus(msg, type) {
      status.textContent = msg;
      status.className   = 'status-msg' + (type ? ` ${type}` : '');
    }

    function disableAll() { allBtns.forEach(b => { b.disabled = true; }); }
    function enableAll()  { allBtns.forEach(b => { b.disabled = false; }); }

    async function runExport(action) {
      disableAll();
      setStatus(api.i18n.getMessage('popupStatusExtracting'), '');
      try {
        const messages = await extractMessages();
        if (!messages.length) throw new Error(api.i18n.getMessage('contentNoMessagesFound'));
        // "Scrub local exports" applies here too, same as the popup and the
        // per-message copy buttons (redact.js is loaded ahead of this file).
        const scrub    = s => (_scrubLocalExports && typeof redactSecrets === 'function') ? redactSecrets(s).cleaned : s;
        const title    = scrub(smartenTitle(getCleanTitle(), messages));
        const platform = detectSite();
        const slug     = titleToSlug(title);
        const filename = `${platform}-${slug}`;
        const md       = scrub(buildMarkdownInPage(messages, title, location.hostname));

        if (action === 'md') {
          downloadInPage(md, `${filename}.md`, 'text/markdown;charset=utf-8');
          setStatus(api.i18n.getMessage('contentStatusSaved'), 'ok');
        } else {
          await navigator.clipboard.writeText(md);
          setStatus(api.i18n.getMessage('contentStatusCopied'), 'ok');
        }
      } catch (err) {
        setStatus('✗ ' + err.message.slice(0, 50), 'err');
      } finally {
        enableAll();
      }
    }

    // PDF and ZIP require the background service worker (can't open tabs / build ZIP here)
    async function runBgExport(format) {
      disableAll();
      setStatus(api.i18n.getMessage('contentStatusExporting'), '');
      try {
        await api.runtime.sendMessage({ action: 'inPageExport', format });
        setStatus(api.i18n.getMessage('contentStatusExportStarted', [format.toUpperCase()]), 'ok');
      } catch (err) {
        setStatus('✗ ' + (err.message || api.i18n.getMessage('contentStatusExportFailed')).slice(0, 50), 'err');
      } finally {
        enableAll();
      }
    }

    mdBtn.addEventListener('click', () => runExport('md'));
    cpBtn.addEventListener('click', () => runExport('copy'));
    htmlBtn.addEventListener('click', () => runBgExport('html'));
    docxBtn.addEventListener('click', () => runBgExport('docx'));
    pdfBtn.addEventListener('click', () => runBgExport('pdf'));
    zipBtn.addEventListener('click', () => runBgExport('zip'));
  }

  // ─── Per-message "Copy as Markdown" buttons ────────────────────────────────
  // See planning/adr-per-message-share-buttons.md. Off by default
  // (perMessageCopyButtons setting, bootstrapped near the top of this file);
  // when on, ChatGPT/Claude/Gemini messages each get a small overlay button
  // that copies just that one message as Markdown. Everything below is
  // additive — the floating FAB above, the popup, and buildMarkdown() are
  // untouched.

  const MAX_DECORATED = 400; // circuit breaker for pathologically long chats (§8)

  let _msgObserver         = null;
  let _decorated           = new WeakSet(); // anchors we've attached a host to
  let _decoratedCount      = 0;
  let _maxDecoratedWarned  = false;
  let _rafPending          = false;
  let _msgIdCounter        = 0;
  let _msgSharedSheet      = null; // undefined-until-computed CSSStyleSheet, or `false` if unsupported

  const MSG_BTN_CSS = `
    :host { all: initial; }
    .inkpour-msg-btn {
      width: 22px; height: 22px;
      background: #5b5bd6;
      color: #fff;
      border: none; border-radius: 6px;
      cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      font-size: 12px; line-height: 1;
      box-shadow: 0 1px 4px rgba(91,91,214,0.4);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      padding: 0;
      transition: transform 0.12s, background 0.12s;
    }
    .inkpour-msg-btn:hover { transform: scale(1.08); }
    .inkpour-msg-btn.copied { background: #16a34a; }
    @media (prefers-color-scheme: dark) {
      .inkpour-msg-btn { background: #818cf8; box-shadow: 0 1px 4px rgba(129,140,248,0.4); }
      .inkpour-msg-btn.copied { background: #16a34a; }
    }
  `;

  /**
   * One document-level <style> providing the CSS this feature needs on the
   * host page itself (as opposed to inside each button's own shadow root):
   * the position:relative container-block fix (applied only to anchors whose
   * computed position was already 'static' — see the guard in decorateOne()),
   * the hover/focus-reveal opacity rule, and each platform's fixed
   * top/right placement (§1). No layout reads here — purely declarative CSS,
   * per the §8 performance guardrails.
   */
  function ensureMsgStyleTag() {
    if (document.getElementById('inkpour-msg-style')) return;
    const style = document.createElement('style');
    style.id = 'inkpour-msg-style';
    style.textContent = `
      [data-inkpour-pos-rel] { position: relative; }
      [data-inkpour-msg-host] {
        position: absolute;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.15s ease;
        z-index: 2147483000;
      }
      [data-inkpour-msg]:hover [data-inkpour-msg-host],
      [data-inkpour-msg]:focus-within [data-inkpour-msg-host] {
        opacity: 1;
        pointer-events: auto;
      }

      /* Maintainer feedback (post-PoC review of PR #31): the button read as
         floating in a corner disconnected from each platform's own message
         actions. It's now anchored near where that platform's native
         thumbs-up/down / copy / regenerate row actually renders, instead of
         a fixed top corner — still a fully standalone overlay (§1 of the
         ADR: we do NOT insert into the native row itself, only sit near it).
         User turns on all three platforms have no persistent native action
         row (ChatGPT/Claude only show a hover-only inline edit icon; Gemini
         shows none on <user-query>), so those stay top-corner, which is the
         least likely spot to cover the first line of a short prompt. */

      /* ChatGPT: the copy/regenerate/thumbs row renders directly under the
         assistant's prose, at the bottom of the turn article
         (article[data-testid^="conversation-turn-"], MESSAGE_ANCHORS.chatgpt) —
         confirmed by the extractor's own anchor choice, which exists
         precisely because the turn wrapper spans the full turn including
         that trailing action row. Bottom-right sits beside it. */
      [data-inkpour-placement="chatgpt-user"]      { top: 4px;    right: 4px; }
      [data-inkpour-placement="chatgpt-assistant"] { bottom: 4px; right: 4px; }

      /* Claude: the assistant's copy/retry/thumbs row renders immediately
         below .font-claude-response (the same element MESSAGE_ANCHORS.claude
         anchors on for assistant turns), so bottom-right places the button
         right next to it without touching Claude's own DOM. User turns stay
         a free-floating bubble with no action row — keep the existing
         outside-the-bubble negative offset so the button never sits on top
         of prompt text. */
      [data-inkpour-placement="claude-user"]      { top: 2px;    right: -30px; }
      [data-inkpour-placement="claude-assistant"] { bottom: 0;   right: 0; }

      /* Gemini: <message-actions> (thumbs/copy/share) is documented (see the
         comment above extractGemini()/MESSAGE_ANCHORS.gemini) to sit at the
         BOTTOM of each <model-response> — that's exactly why the original PoC
         placement was safe from collision. Move to bottom-right so the two
         controls read as a pair instead of ending up at opposite corners.
         <user-query> has no action row, so keep it top-right. */
      [data-inkpour-placement="gemini-user"]      { top: 6px;    right: 6px; }
      [data-inkpour-placement="gemini-assistant"] { bottom: 6px; right: 6px; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  /** One parsed CSSStyleSheet, built once and adopted by every button's shadow root (§3) — falls back to a cloned <style> node where adoptedStyleSheets isn't supported. */
  function getMsgSharedSheet() {
    if (_msgSharedSheet !== null) return _msgSharedSheet;
    try {
      if (typeof CSSStyleSheet === 'function' && CSSStyleSheet.prototype && 'replaceSync' in CSSStyleSheet.prototype) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(MSG_BTN_CSS);
        _msgSharedSheet = sheet;
        return sheet;
      }
    } catch { /* fall through to the cloned-<style> fallback below */ }
    _msgSharedSheet = false;
    return false;
  }

  /** offscreen-textarea + execCommand('copy') fallback for when navigator.clipboard.writeText() rejects (non-secure context, lost focus, older WebKit — see §5). */
  function fallbackCopyToClipboard(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  /**
   * 'chatgpt-user' | 'chatgpt-assistant' | 'claude-user' | 'claude-assistant' |
   * 'gemini-user' | 'gemini-assistant' — drives the placement CSS in
   * ensureMsgStyleTag(). Each platform is split into a user/assistant variant
   * because, per maintainer feedback, assistant turns are now anchored near
   * that platform's own native action row (which only assistant turns have on
   * all three platforms), while user turns keep a plain corner placement.
   */
  function placementKeyFor(platform, el) {
    if (platform === 'claude') {
      return (el.matches && el.matches('[data-testid="user-message"]')) ? 'claude-user' : 'claude-assistant';
    }
    if (platform === 'chatgpt') {
      const role = el.getAttribute ? chatgptRoleOf(el) : '';
      return role === 'user' ? 'chatgpt-user' : 'chatgpt-assistant';
    }
    if (platform === 'gemini') {
      const tag = (el.tagName || '').toLowerCase();
      return tag === 'user-query' ? 'gemini-user' : 'gemini-assistant';
    }
    return platform;
  }

  /**
   * Builds the shadow-DOM host + button for one message. `anchor` is where it
   * gets attached in the DOM (see MESSAGE_ANCHORS); `el` is the actual
   * message element passed to copyOneMessageMarkdown() — for ChatGPT these
   * differ (anchor may be the enclosing <article>), for Claude/Gemini they're
   * the same element.
   */
  function makeMessageButton(anchor, el, platform) {
    const host = document.createElement('div');
    host.setAttribute('data-inkpour-msg-host', '');
    host.setAttribute('data-inkpour-placement', placementKeyFor(platform, el));

    const shadow = host.attachShadow({ mode: 'open' });
    const sheet = getMsgSharedSheet();
    if (sheet && 'adoptedStyleSheets' in shadow) {
      shadow.adoptedStyleSheets = [sheet];
    } else {
      const styleEl = document.createElement('style');
      styleEl.textContent = MSG_BTN_CSS;
      shadow.appendChild(styleEl);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'inkpour-msg-btn';
    btn.textContent = '⎘';
    const title = api.i18n.getMessage('contentMsgCopyTitle') || 'Copy this message as Markdown';
    btn.title = title;
    btn.setAttribute('aria-label', title);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();

      let md;
      try {
        md = copyOneMessageMarkdown(el, platform);
      } catch (err) {
        console.warn('[Inkpour] Per-message copy failed:', err);
        showToast('Copy failed', 'error');
        return;
      }
      if (!md) return;

      const onCopySuccess = () => {
        showToast(api.i18n.getMessage('contentMsgCopied') || 'Message copied as Markdown', 'success');
        btn.textContent = '✓';
        btn.classList.add('copied');
        setTimeout(() => { btn.textContent = '⎘'; btn.classList.remove('copied'); }, 1200);
      };
      const onCopyFailure = () => showToast('Copy failed', 'error');

      // Must call writeText() synchronously within this click handler, before
      // any other await — Safari/WebKit revokes the clipboard permission the
      // instant user-gesture activation is lost (§5).
      try {
        const p = navigator.clipboard.writeText(md);
        if (p && typeof p.then === 'function') {
          p.then(onCopySuccess, () => { (fallbackCopyToClipboard(md) ? onCopySuccess : onCopyFailure)(); });
        } else {
          onCopySuccess();
        }
      } catch {
        (fallbackCopyToClipboard(md) ? onCopySuccess : onCopyFailure)();
      }
    });

    shadow.appendChild(btn);
    return host;
  }

  /**
   * Decorates (or re-decorates) one message's anchor. Belt-and-braces
   * duplicate prevention (§2): the `data-inkpour-msg` attribute survives our
   * own code re-running, and the `_decorated` WeakSet survives the host page
   * stripping that attribute off during a re-render. An anchor that's in the
   * WeakSet AND still physically has its host is left alone (attribute just
   * gets restored if missing); an anchor whose host actually disappeared is
   * re-attached from scratch.
   */
  function decorateOne(anchor, el, platform) {
    const existingHost = anchor.querySelector(':scope > [data-inkpour-msg-host]');

    if (_decorated.has(anchor) && existingHost) {
      if (!anchor.hasAttribute('data-inkpour-msg')) {
        anchor.setAttribute('data-inkpour-msg', String(++_msgIdCounter));
      }
      return;
    }

    if (existingHost) existingHost.remove(); // orphaned host with no WeakSet entry — shouldn't happen, but don't duplicate

    if (_decoratedCount >= MAX_DECORATED) {
      if (!_maxDecoratedWarned) {
        _maxDecoratedWarned = true;
        console.warn('[Inkpour] Per-message copy buttons: reached the 400-message cap, no longer decorating new messages on this page.');
      }
      return;
    }

    anchor.setAttribute('data-inkpour-msg', String(++_msgIdCounter));

    // position:relative container-block fix — only when the anchor doesn't
    // already have its own positioning (§1). Runs once per anchor, only at
    // first decoration, never on re-passes (§8 guardrail #2).
    try {
      if (getComputedStyle(anchor).position === 'static') {
        anchor.setAttribute('data-inkpour-pos-rel', '');
      }
    } catch { /* getComputedStyle unavailable in this environment — skip the guard */ }

    _decorated.add(anchor);
    anchor.appendChild(makeMessageButton(anchor, el, platform));
    _decoratedCount++;
  }

  /**
   * Idempotent, cheap, safe to call any number of times (§8 guardrail #2) —
   * one querySelectorAll for the current platform's messages, then a
   * decorateOne() dedupe check per node. No layout reads. The last message is
   * skipped while isStreaming() is true (attaching mid-stream is pointless
   * and would fight the ongoing mutation storm); the next pass after
   * streaming ends picks it up. Wrapped in try/catch end-to-end — a selector
   * change on any of the three platforms must degrade to "no buttons", never
   * throw into the host page (§8 guardrail #5).
   */
  function decorateMessages() {
    try {
      const platform = detectSite();
      const cfg = MESSAGE_ANCHORS[platform];
      if (!cfg) return;

      const nodes = Array.from(document.querySelectorAll(cfg.sel));
      if (!nodes.length) return;

      ensureMsgStyleTag();

      const skipLast = isStreaming();
      nodes.forEach((el, i) => {
        if (skipLast && i === nodes.length - 1) return;
        const anchor = cfg.anchor(el);
        if (!anchor || typeof anchor.querySelector !== 'function') return;
        decorateOne(anchor, el, platform);
      });
    } catch (err) {
      console.warn('[Inkpour] decorateMessages() failed — per-message buttons skipped for this pass:', err);
    }
  }

  /** rAF-coalesced: the mutation observer below can fire hundreds of times per second during streaming; this guarantees at most one decorateMessages() call per animation frame (§8 guardrail #1). */
  function scheduleDecorate() {
    if (_rafPending) return;
    _rafPending = true;
    const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : (fn => setTimeout(fn, 16));
    raf(() => { _rafPending = false; decorateMessages(); });
  }

  /** Turns the feature on for this tab: an immediate decorate pass, plus a MutationObserver scoped to the chat scroll container (falling back to document.body only when findScrollContainer() can't find anything more specific — see §2). */
  function startMessageDecoration() {
    scheduleDecorate();
    if (_msgObserver) return; // already observing
    try {
      const container = findScrollContainer();
      const target = (container && container !== document.documentElement) ? container : document.body;
      _msgObserver = new MutationObserver(scheduleDecorate);
      _msgObserver.observe(target, { childList: true, subtree: true });
    } catch (err) {
      console.warn('[Inkpour] Could not start the per-message decoration observer:', err);
    }
  }

  /** Turns the feature off: disconnects the observer and removes every trace of decoration from the DOM (§7). */
  function teardownMessageDecoration() {
    if (_msgObserver) {
      try { _msgObserver.disconnect(); } catch { /* already disconnected */ }
      _msgObserver = null;
    }
    document.querySelectorAll('[data-inkpour-msg]').forEach(anchor => {
      anchor.querySelectorAll(':scope > [data-inkpour-msg-host]').forEach(h => h.remove());
      anchor.removeAttribute('data-inkpour-msg');
      anchor.removeAttribute('data-inkpour-pos-rel');
    });
    _decorated = new WeakSet();
    _decoratedCount = 0;
    _maxDecoratedWarned = false;
  }

  // ─── SPA navigation: reinject button on URL change ────────────────────────

  (function watchNavigation() {
    let lastUrl = location.href;
    const observer = new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        document.getElementById('inkpour-root')?.remove();
        if (_perMessageCopy) teardownMessageDecoration();
        setTimeout(() => {
          if (_showFab) injectInPageButton();
          // Re-attach after teardown: the scroll container is a different
          // element on the new route, so the observer needs re-creating too.
          if (_perMessageCopy) startMessageDecoration();
        }, 900);
      }
    });
    // Watching document.body for child changes catches most SPA routers
    observer.observe(document.body, { subtree: false, childList: true });
  })();

  // Inject on load
  injectInPageButton();

  // ─── Chrome shortcut-cap workaround ────────────────────────────────────────
  // manifest.json's "upload-gist" command has no suggested_key because Chrome
  // hard-fails to load the whole extension past 4 pre-suggested shortcuts
  // (Firefox has no such cap). Alt+Shift+G still works via this in-page
  // keydown listener — it only fires while this tab has focus (unlike a real
  // chrome.commands global shortcut), which is an acceptable trade-off for a
  // 5th+ hotkey. background.js's runCommand() handles the actual upload.
  document.addEventListener('keydown', (e) => {
    // Only a real keypress may trigger this. Without the guard, any script on
    // the page (a compromised third-party bundle, a userscript, an XSS) could
    // dispatch a synthetic KeyboardEvent and have the whole conversation
    // uploaded to the user's GitHub account — publicly, if gistPublic is on.
    // Synthesised events always report isTrusted === false and cannot fake it.
    if (!e.isTrusted) return;
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      e.stopPropagation();
      api.runtime.sendMessage({ action: 'runShortcutCommand', command: 'upload-gist' }).catch(() => {});
    }
  }, true);

  // ─── Test hook — expose internals for JSDOM unit tests ───────────────────
  // Only active in test environments (window.__inkpourTestHostname is set).
  // Never used by real extension code.
  if (typeof window !== 'undefined' && window.__inkpourTestHostname !== undefined) {
    window.__inkpourHtmlToMarkdown = htmlToMarkdown;
    window.__inkpourBuildDomSkeleton = buildDomSkeleton;
    window.__inkpourGetConversationList = getConversationList;
    window.__inkpourDescribeAncestorChain = describeAncestorChain;
    window.__inkpourBuildProbeReport = buildProbeReport;
    window.__inkpourFindAiModeInputBox = findAiModeInputBox;
    window.__inkpourFindScrollContainer = findScrollContainer;
    window.__inkpourExtractClaudeFull = extractClaudeFull;
    window.__inkpourFindGoogleShareUrl = findGoogleShareUrl;
    window.__inkpourDecorateMessages = decorateMessages;
    window.__inkpourCopyOneMessageMarkdown = copyOneMessageMarkdown;
    window.__inkpourStartMessageDecoration = startMessageDecoration;
    window.__inkpourTeardownMessageDecoration = teardownMessageDecoration;
    window.__inkpourMessageAnchors = MESSAGE_ANCHORS;
  }

  // ─── In-page toast notification ───────────────────────────────────────────

  function showToast(text, variant = 'info') {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:2147483647;pointer-events:none;';
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });

    const colors = {
      success: { bg: '#16a34a', text: '#fff' },
      error:   { bg: '#dc2626', text: '#fff' },
      info:    { bg: '#5b5bd6', text: '#fff' },
    };
    const c = colors[variant] || colors.info;

    const styleEl = document.createElement('style');
    styleEl.textContent = `
      .toast {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        padding: 9px 16px;
        border-radius: 10px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
        font-size: 13px;
        font-weight: 600;
        box-shadow: 0 4px 20px rgba(0,0,0,0.22);
        opacity: 1;
        transform: translateY(0);
        transition: opacity 0.4s ease, transform 0.4s ease;
        white-space: nowrap;
      }
      .toast.fade { opacity: 0; transform: translateY(8px); }
    `;
    shadow.appendChild(styleEl);

    const toastEl = document.createElement('div');
    toastEl.className = 'toast';
    toastEl.style.background = c.bg;
    toastEl.style.color = c.text;
    toastEl.textContent = text;
    shadow.appendChild(toastEl);

    setTimeout(() => {
      toastEl.classList.add('fade');
      setTimeout(() => document.body.removeChild(host), 450);
    }, 2800);
  }

  // ─── Debug info (Settings → Debug mode) ───────────────────────────────────
  // Produces a diagnostic report to help fix extraction bugs on sites Inkpour
  // doesn't yet recognize correctly ("No messages found" etc.) — deliberately
  // NEVER includes chat content. Inkpour is local-first: nothing leaves your
  // machine on its own, and a debug report is no exception. It contains only:
  // page structure (tag/class/attribute names, no text), counts of how many
  // elements match each selector the real extractors already look for, and a
  // generalized URL (hostname + path with ID-like segments blanked out, query
  // string dropped entirely — a Google search URL's "?q=" IS the search text).

  /** Curated list of selectors used across the real extractors in this file, for diagnostics. */
  const DEBUG_SELECTOR_CHECKLIST = [
    '[data-message-author-role]', '[data-message-role]', '[data-role]', '[data-message-type]',
    '[data-author-name]', '[data-message-author]', '[data-author]', '[data-testid]',
    'user-query', 'model-response', 'ai-overview', '[data-turn-query]', '[data-turn-response]',
    '[jsname="IWGqac"]', '[jsname="rfDRyf"]', '.user-query-text', '.ai-response-container',
    '[aria-label*="Your question"]', '[aria-label*="AI response"]',
    '.prose', '.markdown-body', '.chat-user', '.chat-assistant', '.bot', '.user',
    'div.message.user', 'div.message.bot', 'cib-chat-turn', 'ms-chat-turn',
    '[class*="conversation-turn"]', '[class*="message-bubble"]', '[class*="chat-bubble"]',
    '[class*="ChatMessage"]', '[class*="message-content"]',
    '[role="region"][aria-label*="AI Overview"]', '[data-attrid*="description"]',
    '[class*="overview"]', '[class*="Overview"]',
  ];

  /** hostname + path only, with opaque/long ID-like segments blanked — never the query string. */
  function sanitizeUrlForDebug(urlStr) {
    try {
      const u = new URL(urlStr);
      const path = u.pathname.split('/').map((seg) => {
        if (!seg) return seg;
        if (seg.length > 20 || /^[0-9a-f-]{8,}$/i.test(seg)) return '<id>';
        return seg;
      }).join('/');
      return { hostname: u.hostname, path };
    } catch {
      return { hostname: '', path: '' };
    }
  }

  /**
   * Structural skeleton of the DOM: tag names, class names, and a safe subset
   * of attributes (data-, aria-, role, id — the kind of thing selectors match
   * against), printing a value only for the DEBUG_VALUE_ATTRS allowlist (and
   * only when short and not sentence-like), and every text node
   * reduced to a bare character count. No message content, ever. Depth- and
   * size-capped so pasting it somewhere (or a future bot parsing it) stays
   * manageable on very long chats.
   */
  // maxDepth was 25 until ChatGPT's octane UI (issue #58) put assistant text
  // at depth 26 — the report showed its wrapper as an empty element. Cut-off
  // subtrees are now marked explicitly so a cap can't pass for "empty".
  // Attributes whose VALUE the debug report may print. Everything else
  // (aria-label, id, other data-*) shows its name only: a length/punctuation
  // heuristic let short content through — ChatGPT's sidebar puts chat titles
  // in aria-label, markdown renderers derive heading ids from heading text,
  // and sites stash queries in data-*. These are enumerations or app-defined
  // hooks, never user text.
  const DEBUG_VALUE_ATTRS = new Set([
    'role', 'jsname', 'data-testid', 'data-message-author-role',
    'data-message-role', 'data-message-type', 'data-role', 'data-state',
    'aria-hidden', 'aria-expanded', 'aria-level', 'aria-live', 'aria-busy',
    'aria-selected', 'aria-haspopup', 'aria-current', 'aria-pressed',
    'aria-checked', 'aria-disabled', 'aria-modal', 'aria-orientation',
  ]);

  function debugAttr(attr) {
    const name = attr.name.toLowerCase();
    const show = DEBUG_VALUE_ATTRS.has(name) && attr.value &&
      attr.value.length <= 40 && !/\s{2,}|[.!?](?:\s|$)/.test(attr.value);
    return show ? `${attr.name}="${attr.value}"` : attr.name;
  }

  function buildDomSkeleton(root, maxDepth = 40, maxChars = 150000) {
    let out = '';
    let truncated = false;

    function safeAttrs(el) {
      const parts = [];
      for (const attr of el.attributes) {
        if (attr.name === 'class') continue; // handled separately below
        if (!/^(data-|aria-|role$|id$)/i.test(attr.name)) continue;
        parts.push(debugAttr(attr));
      }
      return parts.join(' ');
    }

    function walk(node, depth) {
      if (truncated) return;
      if (out.length > maxChars) { truncated = true; return; }

      if (node.nodeType === Node.TEXT_NODE) {
        const len = node.textContent.trim().length;
        if (len) out += '  '.repeat(depth) + `#text(${len})\n`;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg') {
        out += '  '.repeat(depth) + `<${tag} />\n`;
        return;
      }

      const cls = (typeof node.className === 'string' && node.className.trim())
        ? '.' + node.className.trim().split(/\s+/).slice(0, 6).join('.')
        : '';
      const attrs = safeAttrs(node);
      out += '  '.repeat(depth) + `<${tag}${cls}${attrs ? ' ' + attrs : ''}>\n`;

      if (depth < maxDepth) {
        for (const child of node.childNodes) walk(child, depth + 1);
      } else if (node.childElementCount || node.textContent.trim()) {
        out += '  '.repeat(depth + 1) + `… [${node.childNodes.length} child node(s) not shown — depth limit ${maxDepth}]\n`;
      }
    }

    walk(root, 0);
    if (truncated) out += '\n… [truncated]\n';
    return out;
  }

  function buildDebugReport() {
    const selectorCounts = {};
    for (const sel of DEBUG_SELECTOR_CHECKLIST) {
      try { selectorCounts[sel] = document.querySelectorAll(sel).length; } catch { selectorCounts[sel] = null; }
    }
    return {
      url:               sanitizeUrlForDebug(location.href),
      detectedPlatform:  detectSite(),
      timestamp:         new Date().toISOString(),
      selectorCounts,
      domSkeleton:       buildDomSkeleton(document.body),
    };
  }

  // ─── Google AI Mode probe (Debug mode) ─────────────────────────────────────
  // Diagnosing extraction breakage from a generic full-page DOM skeleton
  // means hunting through a real conversation for the right nodes by eye.
  // This is more surgical: fill a known marker string into the query box, wait
  // for it to show up in the page (once you press send yourself — this tool
  // deliberately never submits for you, see the comment on watchForProbeMarker
  // below for why), then report the exact tag/class/role/aria chain wrapping
  // every place that marker landed. Since the marker is unique, whichever
  // occurrences show up ARE the current "user turn" and "AI turn" DOM shapes —
  // no guessing, and it self-heals across Google's own markup changes instead
  // of needing a person to notice and go digging every time.
  //
  // Scoped to Google AI Mode only for now (that's the platform with an actual
  // reported bug — logged-in sessions apparently render differently enough
  // that extraction finds nothing). Generalizing to every supported site is a
  // reasonable follow-up once this shape is proven, not before.

  /** Best-effort search box finder — Google doesn't expose a stable, documented
   *  hook for this, so this is a prioritized guess list, most-specific first. */
  function findAiModeInputBox() {
    const candidates = [
      'textarea[aria-label]',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
      '[contenteditable="true"]',
      'input[type="text"]',
    ];
    for (const sel of candidates) {
      const el = Array.from(document.querySelectorAll(sel)).find(isVisibleForExtraction);
      if (el) return el;
    }
    return null;
  }

  /** Sets text into a real <textarea>/<input> or a contenteditable box using
   *  the framework-safe "native setter + dispatch a real event" technique —
   *  a plain `el.value = x` is silently ignored by React/Angular-style UIs
   *  (they only listen for actual input events), which is exactly the kind
   *  of thing that made synthetic clicks a dead end for Claude Artifacts
   *  earlier — text input via the native setter is a much more reliable
   *  technique than synthetic clicks are, which is why this tool fills the
   *  box this way but still leaves the actual *submit* step to a real user
   *  action (see watchForProbeMarker). */
  function fillProbeInput(el, text) {
    el.focus();
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      const proto  = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
  }

  /** Walks up from a node capturing tag/class/safe-attrs at each level — same
   *  "safe" filtering as buildDomSkeleton's safeAttrs, plus jsname (Google's
   *  own stable-ish hook, already referenced by the legacy AI Mode selectors
   *  above) since that's exactly the kind of attribute this tool exists to
   *  surface. */
  function describeAncestorChain(el, maxLevels) {
    const chain = [];
    let node = el;
    let levels = 0;
    while (node && node.nodeType === Node.ELEMENT_NODE && levels < maxLevels) {
      const tag = node.tagName.toLowerCase();
      const cls = (typeof node.className === 'string' && node.className.trim())
        ? '.' + node.className.trim().split(/\s+/).slice(0, 6).join('.')
        : '';
      const attrs = [];
      for (const attr of node.attributes) {
        if (attr.name === 'class') continue;
        if (!/^(data-|aria-|role$|id$|jsname$)/i.test(attr.name)) continue;
        attrs.push(debugAttr(attr));
      }
      chain.push(`<${tag}${cls}${attrs.length ? ' ' + attrs.join(' ') : ''}>`);
      node = node.parentElement;
      levels++;
    }
    return chain;
  }

  /** Finds every text node containing the marker and reports the DOM chain
   *  around each — in a real AI Mode turn there should be exactly two: the
   *  echoed query (since the prompt itself contains the marker) and the AI's
   *  reply, in that DOM order, which is what tells us both "user turn" and
   *  "AI turn" shapes from a single marker. */
  function buildProbeReport(marker, prompt) {
    const matches = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && matches.length < 6) {
      const text = node.textContent;
      if (!text || !text.includes(marker)) continue;
      const idx = text.indexOf(marker);
      const start = Math.max(0, idx - 20);
      const end = Math.min(text.length, idx + marker.length + 20);
      matches.push({
        snippet:       (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : ''),
        ancestorChain: describeAncestorChain(node.parentElement, 10),
      });
    }
    return {
      url:              sanitizeUrlForDebug(location.href),
      detectedPlatform: detectSite(),
      timestamp:        new Date().toISOString(),
      marker,
      promptSent:       prompt,
      matchesFound:     matches.length,
      matches,
    };
  }

  function formatProbeReportForClipboard(report) {
    const lines = [
      'Inkpour — Google AI Mode probe',
      `URL: ${report.url.hostname}${report.url.path}`,
      `Timestamp: ${report.timestamp}`,
      `Marker: ${report.marker}`,
      `Prompt sent: ${report.promptSent}`,
      `Matches found: ${report.matchesFound}`,
      '',
    ];
    report.matches.forEach((m, i) => {
      lines.push(`--- Match ${i + 1} ---`);
      lines.push(`Text: ${m.snippet}`);
      lines.push('DOM chain (innermost → outermost):');
      m.ancestorChain.forEach((c) => lines.push(`  ${c}`));
      lines.push('');
    });
    if (!report.matches.length) {
      lines.push('(no matches — the marker never showed up anywhere on the page)');
    }
    return lines.join('\n');
  }

  /** Waits for the marker to land, then copies the report to the clipboard
   *  and shows an in-page toast — deliberately NOT something the popup
   *  awaits (see startGoogleAiModeProbe's message handler): the popup closes
   *  the instant you click anywhere on the actual page to press send, which
   *  would tear down any pending response callback along with it. Running
   *  entirely here in the content script, independent of the popup's
   *  lifetime, and surfacing the result via clipboard + an in-page toast
   *  (both of which already work today from a non-click-handler context —
   *  see the 'copyToClipboard' message handler below) sidesteps that
   *  entirely. */
  function watchForProbeMarker(marker, prompt) {
    const TIMEOUT_MS = 60000;
    let settled = false;

    function finish(result, err) {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      observer.disconnect();
      if (err) {
        showToast(`Inkpour probe: ${err.message}`, 'error');
        return;
      }
      const text = formatProbeReportForClipboard(result);
      navigator.clipboard.writeText(text)
        .then(() => showToast('Inkpour probe complete — report copied to clipboard.', 'success'))
        .catch(() => showToast('Inkpour probe complete, but could not copy automatically — check the console (window.__inkpourLastProbe).', 'warning'));
      window.__inkpourLastProbe = result; // last-resort manual fallback, see above
    }

    const timeoutId = setTimeout(() => {
      finish(null, new Error(`timed out after ${TIMEOUT_MS / 1000}s waiting for the reply — did you press send?`));
    }, TIMEOUT_MS);

    const observer = new MutationObserver(() => {
      if (settled || !document.body.textContent.includes(marker)) return;
      // Give the DOM a beat to finish rendering the rest of the turn before
      // walking it, rather than reacting to the very first partial mutation.
      setTimeout(() => {
        try { finish(buildProbeReport(marker, prompt)); }
        catch (err) { finish(null, err); }
      }, 500);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  /** Kicks the probe off: validates the page, fills the marker prompt into
   *  the query box, and hands off to watchForProbeMarker. Deliberately does
   *  NOT submit the query itself — auto-filling text via the native setter
   *  is reliable (see fillProbeInput), but synthesizing the actual send
   *  action would mean either faking a click (already proven unreliable for
   *  React-style UIs elsewhere in this codebase, see the Claude Artifacts
   *  investigation notes in TODOs.md) or hard-coding yet another Google
   *  selector for the send button — exactly the kind of fragile dependency
   *  this tool exists to avoid needing. A real keypress/click from you is
   *  both simpler and more reliable. */
  function startGoogleAiModeProbe(customMarker) {
    const sp = new URLSearchParams(location.search);
    if (detectSite() !== 'googlesearch' || sp.get('udm') !== '50') {
      throw new Error('This probe only works on a Google AI Mode page (google.com/search?udm=50).');
    }
    const input = findAiModeInputBox();
    if (!input) {
      throw new Error("Could not find a query input box on this page — Google's AI Mode markup may have changed.");
    }
    const marker = customMarker || `INKPOUR-PROBE-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const prompt = `Reply with exactly this text and nothing else, no punctuation, no extra words: ${marker}`;
    fillProbeInput(input, prompt);
    watchForProbeMarker(marker, prompt);
    return { marker, prompt };
  }

  // ─── Message listener ─────────────────────────────────────────────────────

  // Chrome requires the sendResponse + return true pattern for async handlers.
  // Returning a Promise works in Firefox but is unreliable in Chrome MV3.
  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'debugDom') {
      try {
        sendResponse({ report: buildDebugReport() });
      } catch (err) {
        sendResponse({ error: err.message });
      }
      return;
    }

    // Kicks off the AI Mode probe and responds immediately (just "did the
    // fill succeed"), deliberately not waiting for the actual reply — see
    // watchForProbeMarker's comment on why the popup can't stay around for
    // that part.
    if (msg.action === 'startAiModeProbe') {
      try {
        sendResponse(startGoogleAiModeProbe(msg.marker));
      } catch (err) {
        sendResponse({ error: err.message });
      }
      return;
    }

    if (msg.action === 'showToast') {
      showToast(msg.text, msg.variant);
      sendResponse({ ok: true });
      return;
    }

    // Batch export (Batch 8): popup asks the current tab for its own history
    // sidebar's conversation list, to populate the picker checkbox list.
    if (msg.action === 'getConversationList') {
      try {
        sendResponse({ conversations: getConversationList() });
      } catch (err) {
        sendResponse({ error: err.message, conversations: [] });
      }
      return;
    }

    if (msg.action === 'copyToClipboard') {
      navigator.clipboard.writeText(msg.text)
        .then(() => sendResponse({ ok: true }))
        .catch(err => sendResponse({ error: err.message }));
      return true; // async
    }

    // Safari downloads polyfill: background SW sends data URL + filename here
    // when browser.downloads API is unavailable (Safari).
    if (msg.action === 'safariDownload') {
      try {
        const a = Object.assign(document.createElement('a'), {
          href:     msg.url,
          download: msg.filename,
        });
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ error: err.message });
      }
      return;
    }

    if (msg.action !== 'extract') return;

    _resolveGeminiLinks = msg.resolveGeminiLinks !== false;

    if (isStreaming()) {
      sendResponse({
        error: 'The AI is still generating. Wait for it to finish, then export.',
        streaming: true,
      });
      return;
    }

    extractMessages().then(messages => {
      if (!messages.length) {
        sendResponse({ error: 'No messages found. Make sure a chat is open and fully loaded.' });
        return;
      }
      const cleanTitle = smartenTitle(getCleanTitle(), messages);
      const slug = titleToSlug(cleanTitle);
      const platform = detectSite();
      // Passive Google share-link capture — only meaningful on Gemini/AI
      // Mode, where Google's own native "Share" button lives. See
      // findGoogleShareUrl() for why this never triggers link generation.
      const shareUrl = (platform === 'gemini' || platform === 'googlesearch') ? findGoogleShareUrl() : '';
      sendResponse({
        messages,
        title:    cleanTitle,
        site:     location.hostname,
        platform,
        filename: slug,
        shareUrl,
      });
    }).catch(err => {
      sendResponse({ error: `Extraction failed: ${err.message}` });
    });

    return true; // keep message channel open for async response
  });

})();
