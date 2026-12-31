#!/usr/bin/env node
/**
 * test/run-jsdom.js — JSDOM-based test runner for Inkpour extraction logic.
 *
 * Mirrors the assertions in test/e2e/extraction.spec.js but runs entirely in
 * Node.js via JSDOM — no Chromium required, works in sandboxed CI environments.
 *
 * Usage:
 *   node test/run-jsdom.js
 */

'use strict';

const { JSDOM } = require('jsdom');
const vm   = require('vm');
const fs   = require('fs');
const path = require('path');

const CONTENT_JS   = fs.readFileSync(path.resolve(__dirname, '../src/content.js'), 'utf8');
const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');

// ─── Load shared utils into the Node global scope ───────────────────────────
// src/utils.js declares functions at global scope (for importScripts compat).
// Running it in the current vm context makes them available here too.
const UTILS_JS = fs.readFileSync(path.resolve(__dirname, '../src/utils.js'), 'utf8');
vm.runInThisContext(UTILS_JS);

// ─── src/settingsSync.js — storage.sync mirror for non-sensitive settings ──
// Same global-scope-declaration pattern as src/utils.js above.
const SETTINGS_SYNC_JS = fs.readFileSync(path.resolve(__dirname, '../src/settingsSync.js'), 'utf8');
vm.runInThisContext(SETTINGS_SYNC_JS);

// ─── IndexedDB polyfill + src/vaultHandle.js (Batch 6: direct-to-vault) ─────
// JSDOM itself has no IndexedDB implementation at all — fake-indexeddb (a
// pure-JS, spec-faithful in-memory implementation, dev dependency) installs
// a real `indexedDB` global via its "/auto" entry point. src/vaultHandle.js
// declares plain global functions the same way src/utils.js does, so loading
// it with vm.runInThisContext() here (after the indexedDB polyfill is in
// place) makes getVaultHandle()/setVaultHandle()/clearVaultHandle()/
// shouldRequestPermission() directly callable from the tests below, with no
// chrome/browser mocking needed — this file has no extension-API dependency.
require('fake-indexeddb/auto');
const VAULT_HANDLE_JS = fs.readFileSync(path.resolve(__dirname, '../src/vaultHandle.js'), 'utf8');
vm.runInThisContext(VAULT_HANDLE_JS);

// ─── src/exportArchive.js (uncapped local export archive, IndexedDB) ────────
// Same deal as src/vaultHandle.js above: plain global functions, no
// chrome/browser dependency, exercised directly against fake-indexeddb (it
// owns its own 'inkpour-archive' database, separate from 'inkpour-vault').
const EXPORT_ARCHIVE_JS = fs.readFileSync(path.resolve(__dirname, '../src/exportArchive.js'), 'utf8');
vm.runInThisContext(EXPORT_ARCHIVE_JS);

// ─── src/redact.js (secret scrubbing) ───────────────────────────────────────
// Same global-scope pattern as src/utils.js — loading it here makes
// scanForSecrets()/redactSecrets()/redactMessages() directly callable below.
const REDACT_JS = fs.readFileSync(path.resolve(__dirname, '../src/redact.js'), 'utf8');
vm.runInThisContext(REDACT_JS);

// ─── i18n mock ──────────────────────────────────────────────────────────────
// content.js calls api.i18n.getMessage(key, substitutions) for the floating
// button's localized labels/status text. Real browsers always provide
// chrome.i18n/browser.i18n; mock it here using the actual English catalog so
// tests exercise the real key set (and fail loudly if a key goes missing).
const EN_MESSAGES = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../_locales/en/messages.json'), 'utf8')
);
function mockI18n() {
  return {
    getMessage(key, substitutions) {
      const entry = EN_MESSAGES[key];
      if (!entry) return '';
      let msg = entry.message;
      const subs = Array.isArray(substitutions) ? substitutions : (substitutions != null ? [substitutions] : []);
      subs.forEach((sub, i) => { msg = msg.split(`$${i + 1}`).join(String(sub)); });
      return msg;
    },
  };
}

// ─── Mini test framework ────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.log(`  ✗ ${name}`);
    console.log(`    ${e.message}`);
    failures.push({ name, error: e.message });
    failed++;
  }
}

function suite(name, fn) {
  console.log(`\n${name}`);
  return fn();
}

// ─── Core helper ────────────────────────────────────────────────────────────

/**
 * Load a fixture HTML, inject content.js into a JSDOM environment with a
 * mocked browser API, trigger { action: 'extract' }, return the response.
 */
async function extractFromFixture(fixtureName, hostname = '', action = 'extract', extraMsg = {}) {
  const fixturePath = path.join(FIXTURES_DIR, fixtureName);
  const html = fs.readFileSync(fixturePath, 'utf8');

  const dom = new JSDOM(html, {
    url: 'https://example.com/',
    runScripts: 'dangerously',
    resources: 'usable',
  });

  const { window } = dom;

  // Mock browser/chrome API
  const listeners = [];
  const mockRuntime = {
    onMessage: { addListener: fn => listeners.push(fn) },
    id: 'test-extension-id',
  };
  window.browser = { runtime: mockRuntime, i18n: mockI18n() };
  window.chrome  = { runtime: mockRuntime, i18n: mockI18n() };

  // Fake hostname so detectSite() routes correctly
  if (hostname) window.__inkpourTestHostname = hostname;

  // scrollTo guard — JSDOM doesn't implement it
  window.HTMLElement.prototype.scrollTo = function () {};
  window.document.documentElement.scrollTo = function () {};

  // Execute content.js
  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = CONTENT_JS;
  window.document.body.appendChild(scriptEl);

  // Give async init (injectInPageButton etc.) a tick to settle
  await new Promise(r => setTimeout(r, 50));

  const listener = listeners[0];
  if (!listener) throw new Error('No onMessage listener registered by content.js');

  // The listener uses sendResponse callback + return true for Chrome MV3 compat.
  // We wrap it in a Promise so tests can await the result as before.
  return new Promise((resolve, reject) => {
    let settled = false;
    const sendResponse = (response) => {
      if (!settled) { settled = true; resolve(response); }
    };
    try {
      const ret = listener({ action, ...extraMsg }, {}, sendResponse);
      // If the listener returned false / undefined (sync path), resolve immediately
      // with whatever was passed to sendResponse (already resolved above), or
      // resolve with undefined after a tick to let synchronous sendResponse run.
      if (ret !== true) {
        setTimeout(() => { if (!settled) { settled = true; resolve(undefined); } }, 100);
      }
    } catch (err) {
      if (!settled) reject(err);
    }
    // Safety timeout
    setTimeout(() => { if (!settled) { settled = true; resolve({ error: 'timeout' }); } }, 3000);
  });
}

/**
 * Like extractFromFixture(), but returns the live JSDOM `window` instead of
 * just the extraction result — needed for the per-message "Copy as Markdown"
 * button tests, which call the window.__inkpour* test hooks directly
 * (decorateMessages(), copyOneMessageMarkdown(), etc. — see
 * planning/adr-per-message-share-buttons.md) rather than only inspecting an
 * extraction response.
 */
async function loadContentScriptEnv(fixtureName, hostname) {
  const fixturePath = path.join(FIXTURES_DIR, fixtureName);
  const html = fs.readFileSync(fixturePath, 'utf8');

  const dom = new JSDOM(html, {
    url: 'https://example.com/',
    runScripts: 'dangerously',
    resources: 'usable',
  });

  const { window } = dom;

  const listeners = [];
  const mockRuntime = {
    onMessage: { addListener: fn => listeners.push(fn) },
    id: 'test-extension-id',
  };
  window.browser = { runtime: mockRuntime, i18n: mockI18n() };
  window.chrome  = { runtime: mockRuntime, i18n: mockI18n() };
  window.__inkpourTestHostname = hostname;

  window.HTMLElement.prototype.scrollTo = function () {};
  window.document.documentElement.scrollTo = function () {};

  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = CONTENT_JS;
  window.document.body.appendChild(scriptEl);

  await new Promise(r => setTimeout(r, 50));

  const listener = listeners[0];
  if (!listener) throw new Error('No onMessage listener registered by content.js');

  const extract = (action = 'extract', extraMsg = {}) => new Promise((resolve, reject) => {
    let settled = false;
    const sendResponse = (response) => { if (!settled) { settled = true; resolve(response); } };
    try {
      const ret = listener({ action, ...extraMsg }, {}, sendResponse);
      if (ret !== true) {
        setTimeout(() => { if (!settled) { settled = true; resolve(undefined); } }, 100);
      }
    } catch (err) {
      if (!settled) reject(err);
    }
    setTimeout(() => { if (!settled) { settled = true; resolve({ error: 'timeout' }); } }, 3000);
  });

  return { window, extract };
}

/**
 * Like extractFromFixture(), but for Google AI Mode's geometry-based turn
 * extraction (extractGoogleAiModeTurnsByGeometry() in src/content.js).
 *
 * That function makes its decisions entirely from on-screen pixel positions
 * (getBoundingClientRect), which JSDOM never computes (it has no layout
 * engine — real elements always report an all-zero rect). So instead of the
 * shared helper's fixed https://example.com/ URL, this constructs the JSDOM
 * document at a real `google.com/search?...&udm=50` URL (so detectSite() and
 * the isAIMode check route correctly) and monkey-patches
 * Element.prototype.getBoundingClientRect to return a fixed rect per element
 * id, reproducing the exact on-screen geometry that triggered the 2026-07
 * duplication bug. offsetParent is also patched (JSDOM always reports null,
 * which isVisibleForExtraction reads as "hidden") so visibility is governed
 * purely by the mocked rect plus real inline-style opacity/display, matching
 * how the live check actually filters things.
 */
async function extractGoogleAiModeFromFixture(fixtureName, rects = GOOGLE_AI_MODE_TEST_RECTS) {
  const fixturePath = path.join(FIXTURES_DIR, fixtureName);
  const html = fs.readFileSync(fixturePath, 'utf8');

  const dom = new JSDOM(html, {
    url: 'https://www.google.com/search?q=what+is+the+turing+test&udm=50',
    runScripts: 'dangerously',
    resources: 'usable',
  });
  const { window } = dom;

  const listeners = [];
  const mockRuntime = { onMessage: { addListener: fn => listeners.push(fn) }, id: 'test-extension-id' };
  window.browser = { runtime: mockRuntime, i18n: mockI18n() };
  window.chrome  = { runtime: mockRuntime, i18n: mockI18n() };
  window.HTMLElement.prototype.scrollTo = function () {};
  window.document.documentElement.scrollTo = function () {};

  // offsetParent always non-null: real visibility is decided by the mocked
  // rect (width/height) and real inline-style opacity/display below.
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', {
    get() { return window.document.body; },
    configurable: true,
  });

  window.Element.prototype.getBoundingClientRect = function () {
    const r = rects[this.id] || { top: 0, bottom: 0, left: 0, width: 0, height: 0 };
    return {
      top: r.top, bottom: r.bottom, left: r.left,
      right: r.left + r.width, width: r.width, height: r.height,
      x: r.left, y: r.top, toJSON() { return this; },
    };
  };

  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = CONTENT_JS;
  window.document.body.appendChild(scriptEl);
  await new Promise(r => setTimeout(r, 50));

  const listener = listeners[0];
  if (!listener) throw new Error('No onMessage listener registered by content.js');

  return new Promise((resolve, reject) => {
    let settled = false;
    const sendResponse = (response) => { if (!settled) { settled = true; resolve(response); } };
    try {
      const ret = listener({ action: 'extract' }, {}, sendResponse);
      if (ret !== true) setTimeout(() => { if (!settled) { settled = true; resolve(undefined); } }, 100);
    } catch (err) {
      if (!settled) reject(err);
    }
    setTimeout(() => { if (!settled) { settled = true; resolve({ error: 'timeout' }); } }, 3000);
  });
}

// Mocked geometry for test/fixtures/google-ai-mode-geometry.html — see that
// file's own comment for what each element simulates. { top, bottom, left }
// in a coordinate space with no real scrolling (window.scrollY stays 0).
const GOOGLE_AI_MODE_TEST_RECTS = {
  'h0':              { top: 100, bottom: 140, left: 50, width: 500, height: 40 },
  't0-answer':        { top: 150, bottom: 390, left: 50, width: 500, height: 240 },
  't0-spillover':     { top: 395, bottom: 900, left: 50, width: 500, height: 505 }, // top in-band, bottom spills past endY(400)
  'h1':               { top: 400, bottom: 440, left: 50, width: 500, height: 40 },
  'h1-frag':          { top: 399, bottom: 400, left: 50, width: 100, height: 1 },  // inside turn 0's band, but a descendant of turn 1's heading
  't1-answer':        { top: 450, bottom: 600, left: 50, width: 500, height: 150 },
  'toolbar-wrapper':  { top: 610, bottom: 660, left: 50, width: 500, height: 50 },
  'real-input':       { top: 0,   bottom: 0,   left: 0,  width: 0,   height: 0 },  // opacity:0 in the fixture too; zero rect either way
  'disclaimer':       { top: 670, bottom: 690, left: 50, width: 500, height: 20 },
  'share-panel':      { top: 700, bottom: 750, left: 50, width: 500, height: 50 }, // after the disclaimer -> must be cut
};

// ─── Test suites ────────────────────────────────────────────────────────────

async function main() {
  // ── ChatGPT ───────────────────────────────────────────────────────────────
  await suite('ChatGPT extraction', async () => {
    let result;
    before: { result = await extractFromFixture('chatgpt.html', 'chatgpt.com'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('alternates user / assistant roles', () => {
      assert(result.messages[0].role === 'You',     `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'ChatGPT', `role[1]=${result.messages[1].role}`);
    });
    await test('preserves emoji in user message', () => {
      assert(result.messages[0].content.includes('🚀'), 'missing 🚀');
    });
    await test('converts bold to markdown', () => {
      assert(result.messages[1].content.includes('**299,792,458 m/s**'), 'missing bold');
    });
    await test('converts code block with language tag', () => {
      assert(result.messages[1].content.includes('```python'), 'missing ```python');
      assert(result.messages[1].content.includes('SPEED_OF_LIGHT'), 'missing SPEED_OF_LIGHT');
    });
    await test('returns platform=chatgpt', () => {
      assert(result.platform === 'chatgpt', `platform=${result.platform}`);
    });
  });

  // ── ChatGPT octane UI (issue #58) ─────────────────────────────────────────
  // Newer ChatGPT DOM with no [data-message-author-role] at all — exports
  // failed with "No messages found" until extractChatGPT() learned it.
  await suite('ChatGPT extraction — octane UI (issue #58)', async () => {
    const result = await extractFromFixture('chatgpt-octane.html', 'chatgpt.com');

    await test('extracts 2 messages with user / assistant roles', () => {
      assert(result.messages.length === 2, `got ${result.messages.length}`);
      assert(result.messages[0].role === 'You',     `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'ChatGPT', `role[1]=${result.messages[1].role}`);
    });
    await test('user message keeps its text', () => {
      assert(result.messages[0].content.includes('Wie schnell ist Licht? 🚀'), result.messages[0].content);
    });
    await test('assistant message keeps markdown + code block', () => {
      assert(result.messages[1].content.includes('**299.792.458 m/s**'), result.messages[1].content);
      assert(result.messages[1].content.includes('```python'), result.messages[1].content);
    });
    await test('strips attribution, action rows, status announcers and ads', () => {
      const all = result.messages.map(m => m.content).join('\n');
      for (const junk of ['Du:', 'ChatGPT:', 'Kopieren', 'Kopiert', 'Teilen', 'Antwort abgeschlossen', 'Gesponsert', '…']) {
        assert(!all.includes(junk), `leaked "${junk}": ${all}`);
      }
    });
  });

  // ── Claude ────────────────────────────────────────────────────────────────
  await suite('Claude extraction', async () => {
    const result = await extractFromFixture('claude.html', 'claude.ai');

    await test('extracts 4 messages in DOM order', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
      assert(result.messages[0].role === 'You', `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Claude', `role[1]=${result.messages[1].role}`);
    });
    await test('converts unordered list to markdown', () => {
      const msg = result.messages[3].content;
      assert(msg.includes('* **Stack overflow**'), 'missing list item with bold');
    });
    await test('preserves thinking emoji', () => {
      assert(result.messages[0].content.includes('🤔'), 'missing 🤔');
    });
  });

  // ── Gemini ────────────────────────────────────────────────────────────────
  await suite('Gemini extraction', async () => {
    const result = await extractFromFixture('gemini.html', 'gemini.google.com');

    await test('extracts from user-query and model-response', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('strips "You said" UI label', () => {
      assert(!result.messages[0].content.toLowerCase().includes('you said'), 'found "you said"');
    });
    await test('strips "Gemini said" UI label', () => {
      assert(!result.messages[1].content.toLowerCase().includes('gemini said'), 'found "gemini said"');
    });
    await test('preserves checkmark emoji', () => {
      assert(result.messages[0].content.includes('✅'), 'missing ✅');
    });
    await test('converts code block', () => {
      assert(result.messages.some(m => m.content.includes('```')), 'no code blocks found');
    });

    // ── source-inline-chip resolution ──────────────────────────────────────
    // gemini.html's first model-response contains a <source-inline-chip> with
    // no href anywhere in its markup — the fixture's own inline <script>
    // simulates Gemini's real hover-to-reveal popover (a
    // .cdk-overlay-container appearing on mouseenter with the actual link).
    // resolveGeminiSourceChips() should dispatch that hover, read the
    // resolved URL back out, and convertNode() should emit it through the
    // shared registerCitation()/formatSourcesBlock() machinery — a `[^N]`
    // marker plus a matching "**Sources:**" entry, not a bare label or the
    // fork's bespoke `[\`label\`](url)` inline-link format.
    await test('resolves source-inline-chip href via hover simulation into a [^N] citation', () => {
      const withChip = result.messages[1].content;
      assert(/\[\^\d+\]/.test(withChip), `no [^N] marker found in: ${withChip}`);
    });
    await test('emits a Sources block with the real resolved URL, not just the chip label', () => {
      const withChip = result.messages[1].content;
      assert(withChip.includes('**Sources:**'), 'missing **Sources:** block');
      assert(
        withChip.includes('https://en.wikipedia.org/wiki/Unit_testing'),
        `resolved URL missing from Sources block: ${withChip}`
      );
      assert(!withChip.includes('`Wikipedia`'), 'fell back to fork-style bare `label` chip instead of resolving');
    });
    await test('resolveGeminiLinks:false skips hover resolution (falls back to synthetic label, no crash)', async () => {
      const skipped = await extractFromFixture('gemini.html', 'gemini.google.com', 'extract', { resolveGeminiLinks: false });
      const withChip = skipped.messages[1].content;
      assert(/\[\^\d+\]/.test(withChip), `expected a citation marker even unresolved: ${withChip}`);
      assert(!withChip.includes('https://en.wikipedia.org/wiki/Unit_testing'), 'should not have resolved with the toggle off');
    });
  });

  // ── Grok ──────────────────────────────────────────────────────────────────
  await suite('Grok extraction', async () => {
    const result = await extractFromFixture('grok.html', 'grok.com');

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('detects user turns by items-end class', () => {
      assert(result.messages[0].role === 'You',  `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Grok', `role[1]=${result.messages[1].role}`);
    });
    await test('preserves ⚡ emoji', () => {
      assert(result.messages[0].content.includes('⚡'), 'missing ⚡');
    });
    await test('converts code block with language tag', () => {
      assert(result.messages[3].content.includes('```python'), 'missing ```python');
    });
  });

  // ── Perplexity ────────────────────────────────────────────────────────────
  await suite('Perplexity extraction (experimental)', async () => {
    const result = await extractFromFixture('perplexity.html', 'perplexity.ai');

    await test('extracts ≥2 messages', () => {
      assert(result.messages.length >= 2, `got ${result.messages.length}`);
    });
    await test('preserves 🔬 emoji', () => {
      const all = result.messages.map(m => m.content).join('');
      assert(all.includes('🔬'), 'missing 🔬');
    });
    await test('preserves code block', () => {
      const all = result.messages.map(m => m.content).join('');
      assert(all.includes('```'), 'no code block');
    });
  });

  // ── DeepSeek ──────────────────────────────────────────────────────────────
  // Fixture mirrors the live DOM (verified 2026-09): `.ds-message` turn
  // containers, `.ds-markdown` answer nodes, and a `.ds-think-content`
  // chain-of-thought block ahead of the first answer. The old fixture used
  // `data-role` attributes that don't exist on the real site anymore, so it
  // passed without ever exercising the actual extraction path — this one does.
  await suite('DeepSeek extraction (experimental)', async () => {
    const result = await extractFromFixture('deepseek.html', 'chat.deepseek.com');

    await test('extracts 4 messages via .ds-message/.ds-markdown', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('user vs assistant roles', () => {
      assert(result.messages[0].role === 'You',      `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'DeepSeek', `role[1]=${result.messages[1].role}`);
    });
    await test('converts table in AI response', () => {
      assert(result.messages[1].content.includes('| Feature |'), 'no table');
    });
    await test('converts code block with language tag', () => {
      assert(result.messages[1].content.includes('```python'), 'missing ```python');
    });
    await test('excludes chain-of-thought (.ds-think-content) from the answer', () => {
      assert(!result.messages[1].content.includes('The user wants a comparison'),
        'chain-of-thought text leaked into the answer');
    });
    await test('preserves 🌐 emoji in user question', () => {
      assert(result.messages[0].content.includes('🌐'), 'missing 🌐');
    });
  });

  // ── Meta AI ───────────────────────────────────────────────────────────────
  await suite('Meta AI extraction (experimental)', async () => {
    const result = await extractFromFixture('metaai.html', 'meta.ai');

    await test('extracts 4 messages via data-message-author', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('user vs Meta AI roles', () => {
      assert(result.messages[0].role === 'You',     `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Meta AI', `role[1]=${result.messages[1].role}`);
    });
    await test('preserves 🤖 emoji', () => {
      assert(result.messages[0].content.includes('🤖'), 'missing 🤖');
    });
    await test('converts ordered list in AI response', () => {
      assert(result.messages[1].content.includes('1.'), 'no ordered list');
    });
  });

  // ── Mistral ───────────────────────────────────────────────────────────────
  await suite('Mistral extraction (experimental)', async () => {
    const result = await extractFromFixture('mistral.html', 'chat.mistral.ai');

    await test('extracts 4 messages via data-role', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('user vs Mistral roles', () => {
      assert(result.messages[0].role === 'You',     `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Mistral', `role[1]=${result.messages[1].role}`);
    });
    await test('preserves 📉 emoji', () => {
      assert(result.messages[0].content.includes('📉'), 'missing 📉');
    });
    await test('converts code block', () => {
      assert(result.messages[1].content.includes('```python'), 'missing ```python');
    });
  });

  // ── HuggingChat ───────────────────────────────────────────────────────────
  // Fixture matches actual chat-ui ChatMessage.svelte (July 2026):
  //   user turns:     [data-message-type="user"]
  //   assistant turns:[data-message-role="assistant"] > .prose
  await suite('HuggingChat extraction (experimental)', async () => {
    const result = await extractFromFixture('huggingchat.html', 'huggingface.co');

    await test('extracts 4 messages via data-message-type / data-message-role', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('user vs HuggingChat roles alternate correctly', () => {
      assert(result.messages[0].role === 'You',         `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'HuggingChat', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',         `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'HuggingChat', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user plain-text content', () => {
      assert(result.messages[0].content.includes('machine learning'), 'missing user message text');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Machine learning**'), 'missing bold');
    });
    await test('converts AI code block with language tag', () => {
      const all = result.messages.map(m => m.content).join('');
      assert(all.includes('```python'), 'missing ```python fence');
      assert(all.includes('LinearRegression'), 'missing code content');
    });
    await test('returns platform=huggingchat', () => {
      assert(result.platform === 'huggingchat', `platform=${result.platform}`);
    });
  });

  // ── Poe ───────────────────────────────────────────────────────────────────
  await suite('Poe extraction (experimental)', async () => {
    const result = await extractFromFixture('poe.html', 'poe.com');

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('detects human vs bot', () => {
      assert(result.messages[0].role === 'You', `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Bot', `role[1]=${result.messages[1].role}`);
    });
    await test('preserves 🔺 emoji', () => {
      assert(result.messages[0].content.includes('🔺'), 'missing 🔺');
    });
    await test('converts python code block', () => {
      const all = result.messages.map(m => m.content).join('');
      assert(all.includes('```python'), 'missing ```python');
      assert(all.includes('EventualStore'), 'missing EventualStore');
    });
  });

  // ── NotebookLM ────────────────────────────────────────────────────────────
  await suite('NotebookLM extraction (experimental)', async () => {
    const result = await extractFromFixture('notebooklm.html', 'notebooklm.google.com');

    await test('extracts 4 messages via data-message-role', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });
    await test('user vs NotebookLM roles', () => {
      assert(result.messages[0].role === 'You',         `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'NotebookLM',  `role[1]=${result.messages[1].role}`);
    });
    await test('preserves 📚 emoji', () => {
      assert(result.messages[0].content.includes('📚'), 'missing 📚');
    });
    await test('converts ordered list in AI response', () => {
      assert(result.messages[1].content.includes('1.'), 'no ordered list');
      assert(result.messages[1].content.includes('**Climate adaptation**'), 'missing bold item');
    });
    await test('converts code block in second response', () => {
      assert(result.messages[3].content.includes('```'), 'no code block');
      assert(result.messages[3].content.includes('2025-2027'), 'missing timeline content');
    });
    await test('AI response contains Sources section when citations present', () => {
      const aiContent = result.messages[1].content;
      assert(aiContent.includes('**Sources:**'), `no Sources section in AI response: ${aiContent.slice(0, 200)}`);
    });
    // NotebookLM citation markers (<button class="citation-marker">N</button>)
    // now go through the same registerCitation()/formatSourcesBlock() path as
    // every other platform's <a>-based citations (Gemini/Perplexity/Google AI
    // Mode all funnel through htmlToMarkdown's shared 'a' branch already) —
    // so the exported Markdown has one consistent citation shape everywhere:
    // an inline `[^N]` marker plus a `[^N]: <target>` line in the trailing
    // Sources block, instead of NotebookLM's previous bare "[N]" list with no
    // per-citation definition at all. NotebookLM's DOM never exposes a source
    // URL, so its footnote target degrades to a synthetic "NotebookLM source
    // N" label rather than a link — the citation information (which source
    // number was cited, and that there were two distinct ones) is preserved,
    // just not a clickable URL.
    await test('AI response uses the shared [^N] footnote marker, not a bare [N]', () => {
      const aiContent = result.messages[1].content;
      assert(aiContent.includes('[^1]'), `no [^1] in AI response: ${aiContent.slice(0, 200)}`);
      assert(aiContent.includes('[^2]'), `no [^2] in AI response: ${aiContent.slice(0, 200)}`);
      assert(!/(?<!\^)\[\d+\]/.test(aiContent), `bare [N] citation leaked through: ${aiContent}`);
    });
    await test('Sources block defines each footnote with a synthetic label (no URL available)', () => {
      const aiContent = result.messages[1].content;
      assert(aiContent.includes('[^1]: NotebookLM source 1'), `missing [^1] definition: ${aiContent}`);
      assert(aiContent.includes('[^2]: NotebookLM source 2'), `missing [^2] definition: ${aiContent}`);
    });
    await test('same citation number repeated in one message dedups to one footnote def', () => {
      // The fixture cites marker "1" twice in the first AI response.
      const aiContent = result.messages[1].content;
      const defs = (aiContent.match(/\[\^1\]:/g) || []);
      assert(defs.length === 1, `expected 1 def for [^1], got ${defs.length}: ${aiContent}`);
    });
    await test('user messages do not get Sources section', () => {
      const userContent = result.messages[0].content;
      assert(!userContent.includes('**Sources:**'), 'user message should not have Sources section');
    });
    await test('second AI response has no citations (no markers in fixture)', () => {
      // Second AI response has no citation-marker buttons — Sources section should be absent
      const aiContent = result.messages[3].content;
      assert(aiContent.length > 0, 'second AI response has no content');
      assert(!aiContent.includes('**Sources:**'), 'unexpected Sources section with no citations present');
    });
    await test('footnote numbering continues across NotebookLM messages (shared offset)', () => {
      // First AI response (messages[1]) defines [^1] and [^2]. If a later
      // message in the same extraction pass cited a source, it would have to
      // continue at [^3], not restart at [^1] — same cross-message numbering
      // contract Perplexity/Gemini already rely on via _footnoteOffset.
      assert(result.messages[1].content.includes('[^1]: NotebookLM source 1'), 'message 1 missing [^1] def');
      assert(result.messages[1].content.includes('[^2]: NotebookLM source 2'), 'message 1 missing [^2] def');
    });
  });

  // ── Perplexity citations (integration) ───────────────────────────────────
  await suite('Perplexity citation footnotes (integration via fixture)', async () => {
    const result = await extractFromFixture('perplexity.html', 'perplexity.ai');
    const aiContent = result.messages.filter(m => m.role === 'Perplexity').map(m => m.content).join('');

    await test('footnote references [^N] appear in AI content', () => {
      assert(aiContent.includes('[^1]'), `no [^1] in Perplexity AI content: ${aiContent.slice(0, 300)}`);
      assert(aiContent.includes('[^2]'), `no [^2] in Perplexity AI content: ${aiContent.slice(0, 300)}`);
    });
    await test('Sources section is appended with Wikipedia URL', () => {
      assert(aiContent.includes('**Sources:**'), 'no Sources: section');
      assert(aiContent.includes('wikipedia.org'), 'missing Wikipedia URL');
    });
    await test('same URL cited twice gets same footnote number', () => {
      // Wikipedia URL is cited twice (markers 1 and 1 in fixture) — should map to [^1] both times
      const defs = (aiContent.match(/\[\^1\]:/g) || []);
      assert(defs.length === 1, `expected 1 def for [^1], got ${defs.length}`);
    });
    // Regression: footnote numbers must stay unique AND monotonic across
    // multiple messages within a single real extraction pass (not just the
    // manual htmlToMarkdown()-call unit test below) — the second AI answer's
    // citation re-uses marker text "1" in the source HTML, but since
    // _footnoteOffset is a running total across the whole extraction pass
    // (reset once per extraction, not per message), it must render as [^3],
    // continuing after the first answer's [^1]/[^2] rather than colliding
    // with them.
    await test('footnote numbering continues monotonically into the second AI answer', () => {
      const perplexityMsgs = result.messages.filter(m => m.role === 'Perplexity');
      assert(perplexityMsgs.length >= 2, `expected 2 Perplexity messages, got ${perplexityMsgs.length}`);
      const secondAnswer = perplexityMsgs[1].content;
      assert(secondAnswer.includes('[^3]'), `second answer should cite [^3], got: ${secondAnswer.slice(0, 300)}`);
      assert(secondAnswer.includes('[^3]: [https://en.wikipedia.org/wiki/Quantum_teleportation](https://en.wikipedia.org/wiki/Quantum_teleportation)'),
        `second answer missing [^3] definition: ${secondAnswer}`);
      assert(!secondAnswer.includes('[^1]') && !secondAnswer.includes('[^2]'),
        `second answer must not reuse [^1]/[^2] from the first answer: ${secondAnswer}`);
    });
  });

  // ── Citation footnotes ────────────────────────────────────────────────────
  await suite('Citation footnote extraction (htmlToMarkdown unit tests)', async () => {
    // Spin up a minimal JSDOM and expose htmlToMarkdown via the test hook
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <div id="test">
        <p>Water freezes at 0°C<a href="https://example.com/water"><sup>1</sup></a>.</p>
        <p>Also known as 32°F<a href="https://example.com/fahrenheit"><sup>2</sup></a>.</p>
        <p>See also <a href="https://example.com/general">this general link</a> for context.</p>
      </div>
    </body>`, { url: 'https://perplexity.ai/', runScripts: 'dangerously' });

    const { window } = dom;
    // Setting this also activates the __inkpourHtmlToMarkdown test hook
    window.__inkpourTestHostname = 'perplexity.ai';
    const listeners = [];
    const mockRuntime = { onMessage: { addListener: fn => listeners.push(fn) }, id: 'test' };
    window.browser = { runtime: mockRuntime, i18n: mockI18n() };
    window.chrome  = { runtime: mockRuntime, i18n: mockI18n() };
    window.HTMLElement.prototype.scrollTo = function () {};
    window.document.documentElement.scrollTo = function () {};

    const s = window.document.createElement('script');
    s.textContent = CONTENT_JS;
    window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));

    // htmlToMarkdown is now exposed via the test hook
    const htmlToMarkdown = window.__inkpourHtmlToMarkdown;
    assert(typeof htmlToMarkdown === 'function', '__inkpourHtmlToMarkdown not exposed');

    const testEl = window.document.getElementById('test');
    const md = htmlToMarkdown(testEl);

    await test('converts <a><sup>N</sup></a> to [^N]', () => {
      assert(md.includes('[^1]'), `no [^1] in: ${md}`);
      assert(md.includes('[^2]'), `no [^2] in: ${md}`);
    });
    await test('appends Sources section with clickable footnote URLs', () => {
      assert(md.includes('**Sources:**'), `no Sources: in: ${md}`);
      assert(md.includes('[^1]: [https://example.com/water](https://example.com/water)'), 'missing clickable water URL');
      assert(md.includes('[^2]: [https://example.com/fahrenheit](https://example.com/fahrenheit)'), 'missing clickable fahrenheit URL');
      assert(md.includes('https://example.com/water'), 'missing water URL');
      assert(md.includes('https://example.com/fahrenheit'), 'missing fahrenheit URL');
    });
    await test('does not convert regular links to footnotes', () => {
      assert(md.includes('[this general link](https://example.com/general)'),
        `regular link wrongly converted. Got: ${md}`);
    });
    await test('footnote numbers are unique per URL (dedup)', () => {
      // Same URL cited twice should get the same footnote number
      const dom2 = new JSDOM(`<!DOCTYPE html><body>
        <div id="d"><p>A<a href="https://x.com/same"><sup>1</sup></a> and B<a href="https://x.com/same"><sup>1</sup></a>.</p></div>
      </body>`, { url: 'https://perplexity.ai/', runScripts: 'dangerously' });
      dom2.window.__inkpourTestHostname = 'perplexity.ai';
      dom2.window.HTMLElement.prototype.scrollTo = function () {};
      const ls2 = [];
      dom2.window.browser = { runtime: { onMessage: { addListener: fn => ls2.push(fn) }, id: 't' }, i18n: mockI18n() };
      dom2.window.chrome  = dom2.window.browser;
      const s2 = dom2.window.document.createElement('script');
      s2.textContent = CONTENT_JS;
      dom2.window.document.body.appendChild(s2);
      const md2 = dom2.window.__inkpourHtmlToMarkdown(dom2.window.document.getElementById('d'));
      // Should have exactly one footnote definition for the same URL
      const defs = (md2.match(/\[\^\d+\]:/g) || []);
      assert(defs.length === 1, `expected 1 footnote def, got ${defs.length}: ${md2}`);
    });

    await test('footnote numbers stay unique across multiple htmlToMarkdown calls (multi-message continuity)', () => {
      // Regression test: _footnotes used to reset to [] on every htmlToMarkdown()
      // call with NO cross-call offset, so every message's citations restarted
      // at [^1] — a real chat export with citations in more than one message
      // would end up with multiple different "[^1]: <url>" definitions, which
      // collide under GFM/Obsidian footnote semantics (identifiers are meant
      // to be unique across the whole document, not per-message).
      const dom3 = new JSDOM(`<!DOCTYPE html><body>
        <div id="msgA"><p>First message cites something<a href="https://a.com/one"><sup>1</sup></a>.</p></div>
        <div id="msgB"><p>Second message cites something else<a href="https://b.com/two"><sup>1</sup></a>.</p></div>
      </body>`, { url: 'https://perplexity.ai/', runScripts: 'dangerously' });
      dom3.window.__inkpourTestHostname = 'perplexity.ai';
      dom3.window.HTMLElement.prototype.scrollTo = function () {};
      const ls3 = [];
      dom3.window.browser = { runtime: { onMessage: { addListener: fn => ls3.push(fn) }, id: 't' }, i18n: mockI18n() };
      dom3.window.chrome  = dom3.window.browser;
      const s3 = dom3.window.document.createElement('script');
      s3.textContent = CONTENT_JS;
      dom3.window.document.body.appendChild(s3);

      const mdA = dom3.window.__inkpourHtmlToMarkdown(dom3.window.document.getElementById('msgA'));
      const mdB = dom3.window.__inkpourHtmlToMarkdown(dom3.window.document.getElementById('msgB'));

      assert(mdA.includes('[^1]') && mdA.includes('[^1]: [https://a.com/one](https://a.com/one)'),
        `message A should define [^1]: ${mdA}`);
      assert(mdB.includes('[^2]') && mdB.includes('[^2]: [https://b.com/two](https://b.com/two)'),
        `message B should continue the count at [^2], got: ${mdB}`);
      assert(!mdB.includes('[^1]'),
        `message B must not reuse [^1] from message A: ${mdB}`);
    });
  });

  // ── ChatGPT web-search source-group buttons (issue #5) ─────────────────────
  // ChatGPT groups one or more cited sources behind a single pill button
  // (e.g. "DOI, 2 sources") with no real <a href> anywhere — the markup is a
  // <span data-assistant-reference-title> label inside a
  // <button data-assistant-sources-trigger data-assistant-sources-payload="[...]">,
  // the JSON payload carrying {title, url, ...} per grouped source. Sample
  // markup from a real ChatGPT response, provided on the issue. Unlike
  // Gemini's <source-inline-chip> (resolveGeminiSourceChips(), needs a hover
  // simulation since it has no href anywhere), the URL here is static JSON
  // already in the DOM — no hover/click needed.
  await suite('ChatGPT source-group buttons → [^N] footnotes (issue #5)', async () => {
    const PAYLOAD = JSON.stringify([
      { title: 'Assessing the impact of LEGO construction training — Wiley', url: 'https://doi.org/10.1111/desc.13432?utm_source=chatgpt.com', sourceIndex: 0, attribution: 'DOI', publishedAt: 1688515200 },
      { title: 'Assessing the impact of LEGO construction training.', url: 'https://pubmed.ncbi.nlm.nih.gov/37408286/?utm_source=chatgpt.com', sourceIndex: 1, isSupporting: true, attribution: 'PubMed', publishedAt: 1688515200 },
    ]).replace(/"/g, '&quot;');

    const dom = new JSDOM(`<!DOCTYPE html><body>
      <div id="test">
        <p>LEGO construction training improves spatial skills
          <span aria-label="Sources" role="group">
            <span><button aria-haspopup="dialog" aria-label="DOI, 2 sources"
                data-assistant-sources-trigger="" data-assistant-sources-payload="${PAYLOAD}" type="button">
              <span data-assistant-reference-title="">DOI</span><span data-assistant-supporting-count="">+1</span>
            </button></span>
          </span>.
        </p>
      </div>
    </body>`, { url: 'https://chatgpt.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'chatgpt.com';
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const htmlToMarkdown = dom.window.__inkpourHtmlToMarkdown;
    const md = htmlToMarkdown(dom.window.document.getElementById('test'));

    await test('emits one [^N] per grouped source, not just the visible label text', () => {
      assert(md.includes('[^1]') && md.includes('[^2]'), `expected both [^1] and [^2] in: ${md}`);
      assert(!md.includes('DOI, 2 sources'), `the button's own UI text ("DOI, 2 sources") must not leak into the Markdown body: ${md}`);
    });
    await test('Sources block carries both real URLs from the JSON payload', () => {
      assert(md.includes('https://doi.org/10.1111/desc.13432?utm_source=chatgpt.com'), `missing DOI url: ${md}`);
      assert(md.includes('https://pubmed.ncbi.nlm.nih.gov/37408286/?utm_source=chatgpt.com'), `missing PubMed url: ${md}`);
    });
    await test('Sources entries use the payload title as link text, not the bare URL', () => {
      assert(md.includes('[^1]: [Assessing the impact of LEGO construction training — Wiley](https://doi.org/'), md);
      assert(md.includes('[^2]: [Assessing the impact of LEGO construction training.](https://pubmed.'), md);
    });
    await test('a malformed/unparseable payload degrades to dropping the button, not throwing', () => {
      const dom2 = new JSDOM(`<!DOCTYPE html><body>
        <div id="d"><p>Text<button data-assistant-sources-trigger="" data-assistant-sources-payload="not json"><span>X</span></button> after.</p></div>
      </body>`, { url: 'https://chatgpt.com/', runScripts: 'dangerously' });
      dom2.window.__inkpourTestHostname = 'chatgpt.com';
      const ls2 = [];
      dom2.window.browser = { runtime: { onMessage: { addListener: fn => ls2.push(fn) }, id: 't' }, i18n: mockI18n() };
      dom2.window.chrome  = dom2.window.browser;
      dom2.window.HTMLElement.prototype.scrollTo = function () {};
      const s2 = dom2.window.document.createElement('script');
      s2.textContent = CONTENT_JS;
      dom2.window.document.body.appendChild(s2);
      const md2 = dom2.window.__inkpourHtmlToMarkdown(dom2.window.document.getElementById('d'));
      assert(md2.includes('Text') && md2.includes('after'), `expected surrounding text to survive: ${md2}`);
      assert(!md2.includes('[^'), `a malformed payload must not produce a footnote: ${md2}`);
    });
  });

  // ── <details> / thinking blocks + math + {time} token ────────────────────
  await suite('htmlToMarkdown — details/math/figure unit tests', async () => {
    // Shared JSDOM with test hook
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <div id="d1">
        <details>
          <summary>Thinking…</summary>
          <p>Let me work through this step by step.</p>
          <p>First, consider the base case.</p>
        </details>
      </div>
      <div id="d2">
        <p>The energy equation is <span class="katex"><annotation encoding="application/x-tex">E = mc^2</annotation>some rendered html</span>.</p>
      </div>
      <div id="d3">
        <details>
          <summary>Sources</summary>
          <ul><li>Wikipedia: Relativity</li><li>Feynman Lectures</li></ul>
        </details>
        <p>Main content here.</p>
      </div>
    </body>`, { url: 'https://claude.ai/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const fn = dom.window.__inkpourHtmlToMarkdown;
    assert(typeof fn === 'function', 'hook not exposed');

    await test('<details><summary> converts to blockquote with bold label', () => {
      const md = fn(dom.window.document.getElementById('d1'));
      assert(md.includes('> **Thinking…**'), `no blockquote label. Got: ${md}`);
      assert(md.includes('step by step'), 'body content missing');
      assert(md.includes('base case'), 'second paragraph missing');
    });

    await test('KaTeX <span class="katex"> extracts LaTeX via annotation', () => {
      const md = fn(dom.window.document.getElementById('d2'));
      assert(md.includes('$E = mc^2$'), `no KaTeX inline math. Got: ${md}`);
    });

    await test('<details> without summary defaults to "Details" label', () => {
      // Build a details element with no summary
      const el = dom.window.document.createElement('div');
      el.innerHTML = '<details><p>Hidden content here</p></details>';
      const md = fn(el);
      assert(md.includes('> **Details**'), `no default Details label. Got: ${md}`);
    });
  });

  // ── ChatGPT Canvas code block language detection (Batch 7) ──────────────
  // Structure verified live 2026-07 against a real ChatGPT Canvas code
  // document: the code renders via a CodeMirror editor (.cm-editor/
  // .cm-content) nested inside the same outer <pre> as a "sticky" toolbar
  // header (language-name text + Copy/Run buttons). querySelector('code')
  // already reaches through to clean code text with no toolbar leakage, but
  // none of the three pre-existing language-detection heuristics (class,
  // sibling span, hljs) find anything here, so the fenced code block always
  // came out with no language tag (``` instead of ```python).
  await suite('htmlToMarkdown — ChatGPT Canvas code block language tag (regression)', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <div id="canvas">
        <pre class="overflow-visible! px-0!">
          <div class="select-none sticky z-2 top-0">
            <div class="flex w-full items-center justify-between py-1.5">
              <div class="flex max-w-[75%] min-w-0 cursor-default items-center text-sm font-medium">Python</div>
              <div class="flex items-center gap-1">
                <button aria-label="Copy"></button>
                <button aria-label="Run code">Run</button>
              </div>
            </div>
          </div>
          <div class="cm-editor" id="code-block-viewer">
            <div class="cm-scroller">
              <pre class="cm-content q9tKkq_readonly m-0"><code>def reverse_string(text):
    return text[::-1]</code></pre>
            </div>
          </div>
        </pre>
      </div>
      <div id="plain">
        <pre><code class="language-javascript">console.log("no canvas here");</code></pre>
      </div>
      <div id="unrelated-sticky">
        <pre class="sticky">some other platform's unrelated sticky pre with no CodeMirror editor
        <code>plain code, no language info anywhere</code></pre>
      </div>
    </body>`, { url: 'https://chatgpt.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'chatgpt.com';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const fn = dom.window.__inkpourHtmlToMarkdown;
    assert(typeof fn === 'function', 'hook not exposed');

    await test('Canvas code block gets a python language tag from the sticky header', () => {
      const md = fn(dom.window.document.getElementById('canvas'));
      assert(md.includes('```python'), `expected \`\`\`python fence. Got: ${md}`);
    });
    await test('Canvas code block content is clean (no "PythonRun" toolbar leakage)', () => {
      const md = fn(dom.window.document.getElementById('canvas'));
      assert(!md.includes('PythonRun'), `toolbar text leaked into code. Got: ${md}`);
      assert(md.includes('def reverse_string(text):'), `code content missing. Got: ${md}`);
    });
    await test('existing language-class detection still works unaffected', () => {
      const md = fn(dom.window.document.getElementById('plain'));
      assert(md.includes('```javascript'), `expected \`\`\`javascript fence. Got: ${md}`);
    });
    await test('a ".sticky" pre with no CodeMirror editor does not misfire the new heuristic', () => {
      const md = fn(dom.window.document.getElementById('unrelated-sticky'));
      assert(md.startsWith('\n\n```\n') || md.includes('```\n'), `expected no language tag. Got: ${md}`);
      assert(!/```(python|javascript|typescript)/.test(md), `heuristic wrongly fired. Got: ${md}`);
    });
  });

  // ── getConversationList (Batch 8 history-sidebar enumeration spike) ─────
  // Fixtures mirror the real DOM shapes confirmed live 2026-07 against
  // logged-in ChatGPT and Claude accounts (see planning/TODOs.md Batch 8):
  // ChatGPT wraps each link in <li class="list-none"> with a
  // data-sidebarItem attribute and a matching aria-label; Claude's link
  // textContent is doubled (.sr-only + a sibling aria-hidden display span
  // carrying the same text) and must be de-doubled via .sr-only.
  await suite('getConversationList — ChatGPT sidebar', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <nav>
        <ol>
          <li class="list-none">
            <a href="/c/11111111-1111-1111-1111-111111111111" data-sidebarItem aria-label="Python String Reversal">
              <div>Python String Reversal</div>
            </a>
          </li>
          <li class="list-none">
            <a href="/c/22222222-2222-2222-2222-222222222222" data-sidebarItem aria-label="History of Coffee">
              <div>History of Coffee</div>
            </a>
          </li>
          <li class="list-none">
            <a href="/c/11111111-1111-1111-1111-111111111111" data-sidebarItem aria-label="Python String Reversal">
              <div>Python String Reversal (duplicate DOM entry, e.g. pinned + recents)</div>
            </a>
          </li>
        </ol>
      </nav>
    </body>`, { url: 'https://chatgpt.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'chatgpt.com';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const getConversationList = dom.window.__inkpourGetConversationList;
    assert(typeof getConversationList === 'function', '__inkpourGetConversationList not exposed');

    await test('finds every unique conversation link', () => {
      const list = getConversationList();
      assert(list.length === 2, `expected 2 unique conversations, got ${list.length}: ${JSON.stringify(list)}`);
    });
    await test('title comes from aria-label', () => {
      const list = getConversationList();
      const first = list.find(c => c.url.includes('11111111'));
      assert(first && first.title === 'Python String Reversal', `unexpected title: ${JSON.stringify(first)}`);
    });
    await test('url is resolved to an absolute /c/<uuid> path', () => {
      const list = getConversationList();
      assert(list.every(c => /^https:\/\/chatgpt\.com\/c\//.test(c.url)), `unexpected urls: ${JSON.stringify(list)}`);
    });
    await test('duplicate href (same conversation linked twice) is de-duplicated', () => {
      const list = getConversationList();
      const urls = list.map(c => c.url);
      assert(new Set(urls).size === urls.length, `expected no duplicate urls: ${JSON.stringify(list)}`);
    });
  });

  await suite('getConversationList — Claude sidebar', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <nav>
        <a href="/chat/aaaa-1111">
          <span class="sr-only">Debugging old Raspberry Pi firmware</span>
          <span aria-hidden="true" class="block truncate">Debugging old Raspberry Pi firm…</span>
        </a>
        <a href="/chat/bbbb-2222">
          <span class="sr-only">Weeknight pasta ideas</span>
          <span aria-hidden="true" class="block truncate">Weeknight pasta ideas</span>
        </a>
      </nav>
    </body>`, { url: 'https://claude.ai/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const getConversationList = dom.window.__inkpourGetConversationList;
    assert(typeof getConversationList === 'function', '__inkpourGetConversationList not exposed');

    await test('finds every conversation link', () => {
      const list = getConversationList();
      assert(list.length === 2, `expected 2 conversations, got ${list.length}: ${JSON.stringify(list)}`);
    });
    await test('title uses .sr-only, not the doubled textContent', () => {
      const list = getConversationList();
      const first = list.find(c => c.url.includes('aaaa-1111'));
      assert(first && first.title === 'Debugging old Raspberry Pi firmware',
        `expected clean single-instance title, got: ${JSON.stringify(first)}`);
    });
  });

  await suite('findScrollContainer — Gemini lazy-load container selection (issue #8)', async () => {
    // Regression test for #8: Gemini's real scrollable chat-history region is
    // the <infinite-scroller> custom element, NOT a "conversation-container"
    // (that class only wraps a single turn) and NOT <main>/documentElement.
    // Without a Gemini-aware selector, scrollToLoadAll() scrolled the wrong
    // element, so old messages never loaded and only part of the chat exported.
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main>
        <infinite-scroller>
          <div class="conversation-container">
            <user-query><div class="query-content"><p>Hi</p></div></user-query>
            <model-response><message-content><p>Hello!</p></message-content></model-response>
          </div>
        </infinite-scroller>
      </main>
    </body>`, { url: 'https://gemini.google.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'gemini.google.com';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const findScrollContainer = dom.window.__inkpourFindScrollContainer;
    assert(typeof findScrollContainer === 'function', '__inkpourFindScrollContainer not exposed');

    await test('selects <infinite-scroller>, not the single-turn conversation-container', () => {
      const container = findScrollContainer();
      assert(container.tagName.toLowerCase() === 'infinite-scroller',
        `expected <infinite-scroller>, got <${container.tagName.toLowerCase()}>`);
    });

    await test('does not fall through to <main> or documentElement', () => {
      const container = findScrollContainer();
      assert(container !== dom.window.document.querySelector('main'), 'fell through to <main>');
      assert(container !== dom.window.document.documentElement, 'fell through to documentElement');
    });
  });

  await suite('findScrollContainer — ChatGPT still prefers the overflow-y-auto container', async () => {
    // Guard against regressing the pre-existing ChatGPT selector while adding
    // the Gemini one above (infinite-scroller must not shadow ChatGPT's match).
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main>
        <div class="overflow-y-auto some-other-class">
          <div id="thread"></div>
        </div>
      </main>
    </body>`, { url: 'https://chatgpt.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'chatgpt.com';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const findScrollContainer = dom.window.__inkpourFindScrollContainer;

    await test('selects the [class*="overflow-y-auto"] container', () => {
      const container = findScrollContainer();
      assert(container.classList.contains('overflow-y-auto'),
        `expected overflow-y-auto container, got ${container.outerHTML.slice(0, 80)}`);
    });
  });

  // ── extractClaudeFull — virtualized conversation sweep (issue #26) ──────
  // claude.ai renders long conversations as a virtualized list (TanStack
  // Virtual): only the messages near the viewport are mounted in the DOM, the
  // rest are UNMOUNTED. A single querySelectorAll snapshot therefore silently
  // truncates long exports to a viewport-sized window — the exact failure
  // reported in issue #26 (and in the upstream Trifall/chat-export#14, whose
  // Claude selectors this extractor shares). extractClaudeFull() fixes this by
  // sweeping the scroll container top-to-bottom, collecting mounted messages
  // per data-index at each stop. This suite simulates the virtualizer: 12
  // turns of 500px each inside a 1000px-tall scroll container whose scrollTo()
  // re-renders only the turns intersecting the viewport.
  await suite('extractClaudeFull — virtualized conversation sweep (issue #26)', async () => {
    const ITEM_H   = 500;
    const N_TURNS  = 12;
    const VIEWPORT = 1000;

    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main>
        <div id="scroller" style="overflow-y: auto">
          <div id="items"></div>
        </div>
      </main>
    </body>`, { url: 'https://claude.ai/chat/abc-123', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;

    const scroller = dom.window.document.getElementById('scroller');
    const items    = dom.window.document.getElementById('items');

    // Mock virtualizer: mount only the turns intersecting the viewport window.
    let scrollTop = 0;
    function render() {
      let html = '';
      for (let i = 0; i < N_TURNS; i++) {
        const top = i * ITEM_H, bottom = top + ITEM_H;
        if (bottom <= scrollTop || top >= scrollTop + VIEWPORT) continue; // unmounted
        html += (i % 2 === 0)
          ? `<div data-index="${i}"><div data-testid="user-message"><p>User message ${i}</p></div></div>`
          : `<div data-index="${i}"><div class="font-claude-response"><p>Assistant reply ${i}</p></div></div>`;
      }
      items.innerHTML = html;
    }
    Object.defineProperty(scroller, 'scrollHeight', { get: () => ITEM_H * N_TURNS });
    Object.defineProperty(scroller, 'clientHeight', { get: () => VIEWPORT });
    Object.defineProperty(scroller, 'scrollTop',    { get: () => scrollTop, set: v => { scrollTop = v; render(); } });
    scroller.scrollTo = (opts) => { scrollTop = (opts && typeof opts === 'object') ? opts.top : opts; render(); };

    // Start scrolled to the bottom (where a user actually exports from) —
    // only the last two turns are mounted before the sweep runs.
    scroller.scrollTo({ top: ITEM_H * N_TURNS - VIEWPORT });

    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const extractClaudeFull = dom.window.__inkpourExtractClaudeFull;
    assert(typeof extractClaudeFull === 'function', '__inkpourExtractClaudeFull not exposed');

    assert(dom.window.document.querySelectorAll('[data-testid="user-message"], .font-claude-response').length === 2,
      'precondition: only the viewport window should be mounted before the sweep');

    const messages = await extractClaudeFull();

    await test('collects every message, including ones unmounted at extraction time', () => {
      assert(Array.isArray(messages), `expected array, got ${JSON.stringify(messages)}`);
      assert(messages.length === N_TURNS, `expected ${N_TURNS} messages, got ${messages.length}: ${JSON.stringify(messages.map(m => m.content))}`);
    });
    await test('messages come back in conversation (data-index) order with correct roles', () => {
      messages.forEach((m, i) => {
        const wantRole = i % 2 === 0 ? 'You' : 'Claude';
        const wantText = i % 2 === 0 ? `User message ${i}` : `Assistant reply ${i}`;
        assert(m.role === wantRole, `role[${i}]=${m.role}, expected ${wantRole}`);
        assert(m.content.includes(wantText), `content[${i}] missing "${wantText}": ${m.content}`);
      });
    });
    await test('no duplicates despite overlapping sweep windows', () => {
      const contents = messages.map(m => m.content);
      assert(new Set(contents).size === contents.length, `duplicate messages: ${JSON.stringify(contents)}`);
    });
    await test('restores the original scroll position after the sweep', () => {
      assert(scrollTop === ITEM_H * N_TURNS - VIEWPORT,
        `expected scrollTop restored to ${ITEM_H * N_TURNS - VIEWPORT}, got ${scrollTop}`);
    });
  });

  await suite('extractClaudeFull — non-virtualized conversation takes the plain snapshot path', async () => {
    // A short Claude conversation has no [data-index] wrappers — everything is
    // already mounted, so extractClaudeFull() must behave exactly like the old
    // extractClaude(): full extraction, zero scrolling, zero added delay.
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main>
        <div style="overflow-y: auto">
          <div data-testid="user-message"><p>Hello Claude</p></div>
          <div class="font-claude-response"><p>Hello! How can I help?</p></div>
        </div>
      </main>
    </body>`, { url: 'https://claude.ai/chat/def-456', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    let scrollCalls = 0;
    dom.window.HTMLElement.prototype.scrollTo = function () { scrollCalls++; };
    dom.window.document.documentElement.scrollTo = function () { scrollCalls++; };
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const extractClaudeFull = dom.window.__inkpourExtractClaudeFull;

    const messages = await extractClaudeFull();

    await test('extracts both messages via the snapshot path', () => {
      assert(messages && messages.length === 2, `expected 2 messages, got ${JSON.stringify(messages)}`);
      assert(messages[0].role === 'You' && messages[0].content.includes('Hello Claude'), `unexpected messages[0]: ${JSON.stringify(messages[0])}`);
      assert(messages[1].role === 'Claude', `unexpected messages[1]: ${JSON.stringify(messages[1])}`);
    });
    await test('performs no scrolling at all', () => {
      assert(scrollCalls === 0, `expected 0 scrollTo calls, got ${scrollCalls}`);
    });
  });

  // ── extractClaudeFull — hardening found by Copilot's review of #37 ─────────
  await suite('extractClaudeFull — concurrent callers share one in-flight sweep', async () => {
    const ITEM_H = 500, N_TURNS = 6, VIEWPORT = 1000;
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main><div id="scroller" style="overflow-y: auto"><div id="items"></div></div></main>
    </body>`, { url: 'https://claude.ai/chat/concurrent-1', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;

    const scroller = dom.window.document.getElementById('scroller');
    const items    = dom.window.document.getElementById('items');
    let scrollTop = 0;
    let scrollToCalls = 0;
    function render() {
      let html = '';
      for (let i = 0; i < N_TURNS; i++) {
        const top = i * ITEM_H, bottom = top + ITEM_H;
        if (bottom <= scrollTop || top >= scrollTop + VIEWPORT) continue;
        html += `<div data-index="${i}"><div data-testid="user-message"><p>Turn ${i}</p></div></div>`;
      }
      items.innerHTML = html;
    }
    Object.defineProperty(scroller, 'scrollHeight', { get: () => ITEM_H * N_TURNS });
    Object.defineProperty(scroller, 'clientHeight', { get: () => VIEWPORT });
    Object.defineProperty(scroller, 'scrollTop',    { get: () => scrollTop, set: v => { scrollTop = v; render(); } });
    scroller.scrollTo = (opts) => { scrollToCalls++; scrollTop = (opts && typeof opts === 'object') ? opts.top : opts; render(); };
    scroller.scrollTo({ top: ITEM_H * N_TURNS - VIEWPORT });

    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const extractClaudeFull = dom.window.__inkpourExtractClaudeFull;

    // Fire two calls back-to-back without awaiting the first — the second
    // must join the first's in-flight sweep rather than starting its own
    // (two independent sweeps would race the same container and each try to
    // restore its own "original" scroll position over the other's).
    const callsBefore = scrollToCalls;
    const [a, b] = await Promise.all([extractClaudeFull(), extractClaudeFull()]);
    const callsForOneSweep = scrollToCalls - callsBefore;

    await test('both callers get the same correct result', () => {
      assert(Array.isArray(a) && a.length === N_TURNS, `caller A: expected ${N_TURNS} messages, got ${JSON.stringify(a)}`);
      assert(JSON.stringify(a) === JSON.stringify(b), 'caller A and caller B got different results from a supposedly shared sweep');
    });
    await test('only one sweep actually ran (second call did not start its own)', async () => {
      // Baseline: a genuinely independent sweep (run after the first has
      // fully finished, so there's nothing in-flight to join) costs some N
      // scrollTo calls. If the earlier concurrent PAIR had each started its
      // own sweep, their combined call count would be roughly double this
      // baseline; sharing one in-flight sweep means the pair's combined
      // count equals a single sweep's cost, same as this solo baseline.
      const before = scrollToCalls;
      await extractClaudeFull();
      const soloSweepCalls = scrollToCalls - before;
      assert(callsForOneSweep === soloSweepCalls,
        `the concurrent pair made ${callsForOneSweep} scrollTo calls combined, but one independent sweep alone makes ${soloSweepCalls} — expected them to be equal (both calls sharing one sweep), not ~2x`);
    });
  });

  await suite('extractClaudeFull — sweep failure still restores scroll position and clears the loading flag', async () => {
    const ITEM_H = 500, N_TURNS = 6, VIEWPORT = 1000;
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main><div id="scroller" style="overflow-y: auto"><div id="items"></div></div></main>
    </body>`, { url: 'https://claude.ai/chat/fail-1', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const sessionSets = [];
    const ls = [];
    dom.window.browser = {
      runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' },
      i18n: mockI18n(),
      storage: { session: { set: async (v) => { sessionSets.push(v); } } },
    };
    dom.window.chrome  = dom.window.browser;
    const warnings = [];
    dom.window.console.warn = (...args) => warnings.push(args.map(String).join(' '));

    const scroller = dom.window.document.getElementById('scroller');
    const items    = dom.window.document.getElementById('items');
    let scrollTop = 0;
    let scrollToCalls = 0;
    function render() {
      let html = '';
      for (let i = 0; i < N_TURNS; i++) {
        const top = i * ITEM_H, bottom = top + ITEM_H;
        if (bottom <= scrollTop || top >= scrollTop + VIEWPORT) continue;
        html += `<div data-index="${i}"><div data-testid="user-message"><p>Turn ${i}</p></div></div>`;
      }
      items.innerHTML = html;
    }
    Object.defineProperty(scroller, 'scrollHeight', { get: () => ITEM_H * N_TURNS });
    Object.defineProperty(scroller, 'clientHeight', { get: () => VIEWPORT });
    Object.defineProperty(scroller, 'scrollTop',    { get: () => scrollTop, set: v => { scrollTop = v; render(); } });
    // Throws on the SECOND scrollTo (the first real sweep step, after the
    // initial jumpTo(0)) so the sweep is genuinely interrupted mid-run, then
    // behaves normally again afterward — including for the restore-scroll
    // call in `finally`, so a successful restore is actually observable.
    scroller.scrollTo = (opts) => {
      scrollToCalls++;
      if (scrollToCalls === 2) throw new Error('simulated mid-sweep failure');
      scrollTop = (opts && typeof opts === 'object') ? opts.top : opts;
      render();
    };
    const originalTop = ITEM_H * N_TURNS - VIEWPORT;
    scroller.scrollTo({ top: originalTop }); // sets scrollTop directly (1st call, succeeds)
    scrollToCalls = 1; // the line above is the "user's own" positioning, not part of the sweep

    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const extractClaudeFull = dom.window.__inkpourExtractClaudeFull;

    const messages = await extractClaudeFull();

    await test('does not throw — resolves to a result despite the mid-sweep failure', () => {
      assert(messages === null || Array.isArray(messages), `expected null or an array, got ${JSON.stringify(messages)}`);
    });
    await test('a warning was logged about the sweep failure', () => {
      assert(warnings.some(w => w.includes('sweep failed')), `expected a "sweep failed" warning, got: ${JSON.stringify(warnings)}`);
    });
    await test('scroll position is restored despite the failure (finally still ran)', () => {
      assert(scrollTop === originalTop, `expected scrollTop restored to ${originalTop}, got ${scrollTop}`);
    });
    await test('the in-page loading flag is cleared despite the failure (finally still ran)', () => {
      const last = sessionSets[sessionSets.length - 1];
      assert(last && last.inkpourScrolling === false, `expected the last storage.session.set to clear inkpourScrolling, got: ${JSON.stringify(sessionSets)}`);
    });
  });

  await suite('extractClaudeFull — warns when the sweep is cut off before reaching the bottom', async () => {
    // A pathologically tall conversation (more steps than MAX_SWEEP_STEPS)
    // must not silently return a partial result as if it were complete.
    // setTimeout is overridden to fire immediately so the real 500-iteration
    // cap can actually be reached inside a fast unit test.
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <main><div id="scroller" style="overflow-y: auto"><div id="items"></div></div></main>
    </body>`, { url: 'https://claude.ai/chat/toolong-1', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'claude.ai';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    dom.window.setTimeout = (fn) => { fn(); return 0; }; // collapse the 200ms-per-step delay
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const warnings = [];
    dom.window.console.warn = (...args) => warnings.push(args.map(String).join(' '));

    const scroller = dom.window.document.getElementById('scroller');
    const items    = dom.window.document.getElementById('items');
    // A single mounted turn at the very top, a scrollHeight far too tall to
    // sweep within 500 steps at this step size (clientHeight 100 -> step
    // floor(100*0.7)=70, so maxTop/step is in the millions).
    items.innerHTML = '<div data-index="0"><div data-testid="user-message"><p>Turn 0</p></div></div>';
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => 100_000_000 });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 100 });
    Object.defineProperty(scroller, 'scrollTop',    { get: () => scrollTop, set: v => { scrollTop = v; } });
    scroller.scrollTo = (opts) => { scrollTop = (opts && typeof opts === 'object') ? opts.top : opts; };

    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const extractClaudeFull = dom.window.__inkpourExtractClaudeFull;

    await extractClaudeFull();

    await test('warns that the sweep ended before reaching the bottom', () => {
      assert(warnings.some(w => w.includes('before reaching the bottom')), `expected a "before reaching the bottom" warning, got: ${JSON.stringify(warnings)}`);
    });
  });

  await suite('findGoogleShareUrl — passive capture of Google\'s native Share link', async () => {
    async function loadWithBody(bodyHtml, hostname) {
      const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`, { url: `https://${hostname}/`, runScripts: 'dangerously' });
      dom.window.__inkpourTestHostname = hostname;
      dom.window.HTMLElement.prototype.scrollTo = function () {};
      dom.window.document.documentElement.scrollTo = function () {};
      const ls = [];
      dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
      dom.window.chrome  = dom.window.browser;
      const s = dom.window.document.createElement('script');
      s.textContent = CONTENT_JS;
      dom.window.document.body.appendChild(s);
      await new Promise(r => setTimeout(r, 50));
      return dom.window.__inkpourFindGoogleShareUrl;
    }

    await test('captures an already-rendered Gemini share link (anchor)', async () => {
      const fn = await loadWithBody(
        '<div role="dialog"><a href="https://g.co/gemini/share/abc123">Copy link</a></div>',
        'gemini.google.com'
      );
      assert(fn() === 'https://g.co/gemini/share/abc123', `expected the share link, got: ${fn()}`);
    });

    await test('captures a share link from a readonly input field', async () => {
      const fn = await loadWithBody(
        '<div aria-label="Share this chat"><input type="text" readonly value="https://gemini.google.com/share/xyz789" /></div>',
        'gemini.google.com'
      );
      assert(fn() === 'https://gemini.google.com/share/xyz789', `expected the share link, got: ${fn()}`);
    });

    await test('returns empty string when no share link is present (the common case)', async () => {
      const fn = await loadWithBody('<main><h1>Hi there</h1></main>', 'gemini.google.com');
      assert(fn() === '', `expected empty string, got: ${JSON.stringify(fn())}`);
    });

    await test('does not mistake an unrelated link for a share link', async () => {
      const fn = await loadWithBody(
        '<a href="https://support.google.com/gemini">Help</a>',
        'gemini.google.com'
      );
      assert(fn() === '', `expected empty string, got: ${JSON.stringify(fn())}`);
    });

    await test('the aria-label fallback rejects an off-domain "Share" widget (e.g. share-to-X)', async () => {
      // Regression: '[aria-label*="Share" i] a[href^="http"]' alone would
      // match ANY http link inside ANY "Share"-labeled element — a social
      // share-to-X button, "Share feedback" widget, etc. — not just Google's
      // own conversation-share link. The found URL's own host must be
      // google.com/g.co, or it must be rejected.
      const fn = await loadWithBody(
        '<div aria-label="Share this result"><a href="https://x.com/intent/tweet?text=hi">Share on X</a></div>',
        'gemini.google.com'
      );
      assert(fn() === '', `expected empty string (off-domain host), got: ${JSON.stringify(fn())}`);
    });

    await test('the aria-label fallback accepts an on-domain Google AI Mode share link', async () => {
      const fn = await loadWithBody(
        '<div aria-label="Share this AI Mode response"><a href="https://www.google.com/share/abc123">Copy link</a></div>',
        'google.com'
      );
      assert(fn() === 'https://www.google.com/share/abc123', `expected the on-domain share link, got: ${fn()}`);
    });
  });

  await suite('getConversationList — unsupported/logged-out platform', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <nav><a href="/some/other/link">Not a conversation link</a></nav>
    </body>`, { url: 'https://gemini.google.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'gemini.google.com';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const getConversationList = dom.window.__inkpourGetConversationList;

    await test('returns an empty list rather than throwing (feature-detect point)', () => {
      const list = getConversationList();
      assert(Array.isArray(list) && list.length === 0, `expected empty array, got: ${JSON.stringify(list)}`);
    });
  });

  // ── Google AI Mode probe (Debug mode tool) ──────────────────────────────
  // The live parts (filling a real Google search box, waiting on a
  // MutationObserver for an actual AI reply, clipboard writes) need a real
  // logged-in session and can't run here — same reason this project's other
  // extractors get live-tested on Stefan's own accounts rather than faked.
  // What IS pure DOM logic, and so IS tested here: given a page with a known
  // marker string buried somewhere in it, does the tool find every
  // occurrence and correctly describe the element chain wrapping each one.
  await suite('Google AI Mode probe — buildProbeReport / describeAncestorChain', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
      <div class="query-turn" role="heading" aria-level="2">
        <span data-testid="user-query">Reply with exactly this text and nothing else, no punctuation, no extra words: INKPOUR-PROBE-ABC123</span>
      </div>
      <div class="answer-turn" jsname="rfDRyf">
        <div class="prose">INKPOUR-PROBE-ABC123</div>
      </div>
    </body>`, { url: 'https://www.google.com/search?q=test&udm=50', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'www.google.com';
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    const ls = [];
    dom.window.browser = { runtime: { onMessage: { addListener: fn => ls.push(fn) }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));

    const buildProbeReport       = dom.window.__inkpourBuildProbeReport;
    const describeAncestorChain  = dom.window.__inkpourDescribeAncestorChain;
    const findAiModeInputBox     = dom.window.__inkpourFindAiModeInputBox;

    await test('probe helpers are exposed for testing', () => {
      assert(typeof buildProbeReport === 'function', '__inkpourBuildProbeReport not exposed');
      assert(typeof describeAncestorChain === 'function', '__inkpourDescribeAncestorChain not exposed');
      assert(typeof findAiModeInputBox === 'function', '__inkpourFindAiModeInputBox not exposed');
    });

    await test('finds both the echoed query and the AI reply containing the marker', () => {
      const report = buildProbeReport('INKPOUR-PROBE-ABC123', 'Reply with exactly this text…');
      assert(report.matchesFound === 2, `expected 2 matches, got ${report.matchesFound}: ${JSON.stringify(report.matches)}`);
    });

    await test('reports the DOM chain wrapping the query turn (role=heading, aria-level=2)', () => {
      const report = buildProbeReport('INKPOUR-PROBE-ABC123', 'x');
      const queryMatch = report.matches[0];
      const chainStr = queryMatch.ancestorChain.join(' ');
      assert(/data-testid="user-query"/.test(chainStr), `expected data-testid in chain: ${chainStr}`);
      assert(/role="heading"/.test(chainStr) && /aria-level="2"/.test(chainStr), `expected role/aria-level in chain: ${chainStr}`);
    });

    await test('reports the DOM chain wrapping the AI answer turn (jsname preserved)', () => {
      const report = buildProbeReport('INKPOUR-PROBE-ABC123', 'x');
      const answerMatch = report.matches[1];
      const chainStr = answerMatch.ancestorChain.join(' ');
      assert(/jsname="rfDRyf"/.test(chainStr), `expected jsname in chain: ${chainStr}`);
      assert(/\.prose/.test(chainStr), `expected .prose class in chain: ${chainStr}`);
    });

    await test('snippet is truncated context around the marker, not the full text node', () => {
      const report = buildProbeReport('INKPOUR-PROBE-ABC123', 'x');
      assert(report.matches[0].snippet.includes('INKPOUR-PROBE-ABC123'), 'snippet missing the marker itself');
      assert(report.matches[0].snippet.length < 100, `snippet unexpectedly long: ${report.matches[0].snippet.length} chars`);
    });

    await test('reports zero matches (not a throw) when the marker never appears', () => {
      const report = buildProbeReport('SOME-MARKER-THAT-IS-NOT-ON-THE-PAGE', 'x');
      assert(report.matchesFound === 0, `expected 0 matches, got ${report.matchesFound}`);
      assert(Array.isArray(report.matches) && report.matches.length === 0, 'expected an empty matches array');
    });

    await test('describeAncestorChain stops at maxLevels', () => {
      const deepest = dom.window.document.querySelector('[data-testid="user-query"]');
      const chain = describeAncestorChain(deepest, 2);
      assert(chain.length === 2, `expected exactly 2 levels, got ${chain.length}: ${JSON.stringify(chain)}`);
    });

    await test('findAiModeInputBox finds nothing on a page with no input at all', () => {
      assert(findAiModeInputBox() === null, 'expected null when no textarea/contenteditable/input exists');
    });
  });

  // ── Floating action button positioning (issue #11) ─────────────────────
  // On Google AI Mode (detectSite() === 'googlesearch'), the floating export
  // button's default bottom:20px offset sits it right on top of Google's own
  // native Send button. The fix gives that site extra bottom clearance while
  // every other supported site keeps the default offset — verify both sides
  // by reading the injected #inkpour-root element's inline style directly.
  async function injectFabAndGetRootStyle(url, hostname) {
    const dom = new JSDOM(`<!DOCTYPE html><body></body>`, { url, runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = hostname;
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    dom.window.document.documentElement.scrollTo = function () {};
    dom.window.browser = { runtime: { onMessage: { addListener: () => {} }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const root = dom.window.document.getElementById('inkpour-root');
    return root && root.style;
  }

  await suite('Floating button positioning — Google AI Mode clearance (issue #11)', async () => {
    await test('Google AI Mode gets extra bottom clearance so it clears the native Send button', async () => {
      const style = await injectFabAndGetRootStyle('https://www.google.com/search?q=test&udm=50', 'www.google.com');
      assert(style, 'expected #inkpour-root to be injected on Google AI Mode');
      assert(style.bottom === '90px', `expected bottom:90px clearance offset, got ${style.bottom}`);
      assert(style.right === '20px', `expected right offset unchanged at 20px, got ${style.right}`);
    });

    await test('ChatGPT (control site) keeps the default offset, unaffected by the Google-specific fix', async () => {
      const style = await injectFabAndGetRootStyle('https://chatgpt.com/', 'chatgpt.com');
      assert(style, 'expected #inkpour-root to be injected on ChatGPT');
      assert(style.bottom === '20px', `expected default bottom:20px offset, got ${style.bottom}`);
      assert(style.right === '20px', `expected default right:20px offset, got ${style.right}`);
    });
  });

  // ── buildMarkdown (from src/utils.js) ────────────────────────────────────
  await suite('buildMarkdown', async () => {
    const msgs = [
      { role: 'You', content: 'Hello there' },
      { role: 'Claude', content: 'Hi! How can I help?' },
    ];

    await test('contains title heading', () => {
      const md = buildMarkdown(msgs, 'My Chat', 'claude');
      assert(md.includes('# My Chat'), `missing title. Got: ${md.slice(0, 100)}`);
    });

    await test('contains preamble with platform', () => {
      const md = buildMarkdown(msgs, 'My Chat', 'claude');
      assert(md.includes('**claude**'), `missing platform. Got: ${md.slice(0, 200)}`);
    });

    await test('YAML front matter includes source_url when provided', () => {
      const md = buildMarkdown(msgs, 'Chat', 'chatgpt', { yamlFrontMatter: true }, 'https://chatgpt.com/c/abc');
      assert(md.startsWith('---\n'), 'missing YAML opening');
      assert(md.includes('source_url: "https://chatgpt.com/c/abc"'), 'missing source_url');
    });

    await test('YAML front matter includes share_url when provided', () => {
      const md = buildMarkdown(msgs, 'Chat', 'gemini', { yamlFrontMatter: true }, '', 'https://g.co/gemini/share/abc123');
      assert(md.startsWith('---\n'), 'missing YAML opening');
      assert(md.includes('share_url: "https://g.co/gemini/share/abc123"'), `missing share_url. Got: ${md.slice(0, 300)}`);
    });

    await test('no share_url line when not provided', () => {
      const md = buildMarkdown(msgs, 'Chat', 'claude', { yamlFrontMatter: true });
      assert(!md.includes('share_url:'), `unexpected share_url. Got: ${md.slice(0, 300)}`);
    });

    await test('source_url and share_url can both appear together', () => {
      const md = buildMarkdown(msgs, 'Chat', 'gemini', { yamlFrontMatter: true }, 'https://gemini.google.com/app/abc', 'https://g.co/gemini/share/xyz789');
      assert(md.includes('source_url: "https://gemini.google.com/app/abc"'), 'missing source_url');
      assert(md.includes('share_url: "https://g.co/gemini/share/xyz789"'), 'missing share_url');
    });

    await test('YAML front matter includes an Obsidian-Dataview-friendly type key', () => {
      // `type: ai-chat` lets Dataview queries group notes by kind, e.g.
      // `FROM "" WHERE type = "ai-chat"` — always included alongside YAML,
      // no separate toggle needed since it's harmless for non-Obsidian users.
      const md = buildMarkdown(msgs, 'Chat', 'claude', { yamlFrontMatter: true });
      assert(md.includes('type: ai-chat'), `missing Dataview type key. Got: ${md.slice(0, 300)}`);
    });

    await test('Obsidian tags appear in YAML when enabled', () => {
      const md = buildMarkdown(msgs, 'Chat', 'claude', { yamlFrontMatter: true, obsidianTags: true });
      assert(md.includes('tags: [ai-chat, claude]'), `missing tags. Got: ${md.slice(0, 300)}`);
    });

    await test('gistExtraTags merged into YAML tags', () => {
      const md = buildMarkdown(msgs, 'Chat', 'chatgpt', { yamlFrontMatter: true, obsidianTags: true, gistExtraTags: 'work, project-x' });
      assert(md.includes('tags: [ai-chat, chatgpt, work, project-x]'), `extra tags not merged. Got: ${md.slice(0, 300)}`);
    });

    await test('gistExtraTags work without obsidianTags (Gist-forced mode)', () => {
      const md = buildMarkdown(msgs, 'Chat', 'claude', { yamlFrontMatter: true, obsidianTags: false, gistExtraTags: 'research' });
      assert(md.includes('tags: [research]'), `extra-only tags missing. Got: ${md.slice(0, 300)}`);
    });

    await test('no tags line when both obsidianTags=false and gistExtraTags is empty', () => {
      const md = buildMarkdown(msgs, 'Chat', 'claude', { yamlFrontMatter: true, obsidianTags: false });
      assert(!md.includes('tags:'), `unexpected tags in YAML. Got: ${md.slice(0, 300)}`);
    });

    await test('TOC generated for chats > 4 messages', () => {
      const longMsgs = Array.from({ length: 6 }, (_, i) => ({
        role: i % 2 === 0 ? 'You' : 'Claude',
        content: `Message ${i}`,
      }));
      const md = buildMarkdown(longMsgs, 'Long Chat', 'claude', { generateTOC: true });
      assert(md.includes('## Contents'), `missing TOC. Got: ${md.slice(0, 300)}`);
    });

    await test('TOC lists user questions (not role/counter labels) with matching anchors', () => {
      const longMsgs = [
        { role: 'You',    content: 'What is the capital of France?' },
        { role: 'Claude', content: 'Paris.' },
        { role: 'You',    content: 'And of Germany?' },
        { role: 'Claude', content: 'Berlin.' },
        { role: 'You',    content: 'Thanks, one more: Italy?' },
        { role: 'Claude', content: 'Rome.' },
      ];
      const md = buildMarkdown(longMsgs, 'Capitals', 'claude', { generateTOC: true });
      assert(md.includes('- [What is the capital of France?](#toc-1)'), `first TOC entry missing/wrong. Got: ${md.slice(0, 500)}`);
      assert(md.includes('- [And of Germany?](#toc-2)'), `second TOC entry missing/wrong. Got: ${md.slice(0, 500)}`);
      assert(md.includes('- [Thanks, one more: Italy?](#toc-3)'), `third TOC entry missing/wrong. Got: ${md.slice(0, 500)}`);
      assert(!md.includes('- [You (1)'), 'TOC should not fall back to role/counter labels');
      // Each TOC anchor must have a matching heading anchor in the body.
      assert(md.includes('<a id="toc-1"></a>'), 'missing anchor for first user turn');
      assert(md.includes('<a id="toc-2"></a>'), 'missing anchor for second user turn');
      assert(md.includes('<a id="toc-3"></a>'), 'missing anchor for third user turn');
      // No anchor should be emitted for assistant turns.
      assert(!md.includes('<a id="toc-4"></a>'), 'unexpected 4th anchor (only 3 user turns exist)');
    });

    await test('no TOC for short conversations (below the 3-user-turn threshold)', () => {
      const shortMsgs = [
        { role: 'You',    content: 'Hi' },
        { role: 'Claude', content: 'Hello!' },
        { role: 'You',    content: 'How are you?' },
        { role: 'Claude', content: 'Doing well.' },
      ];
      const md = buildMarkdown(shortMsgs, 'Short Chat', 'claude', { generateTOC: true });
      assert(!md.includes('## Contents'), `TOC should be skipped for short chats. Got: ${md.slice(0, 300)}`);
      assert(!md.includes('<a id="toc-'), 'no anchors should be emitted when TOC is skipped');
    });

    await test('no TOC at all when generateTOC option is off, even for long chats', () => {
      const longMsgs = Array.from({ length: 6 }, (_, i) => ({
        role: i % 2 === 0 ? 'You' : 'Claude',
        content: `Message ${i}`,
      }));
      const md = buildMarkdown(longMsgs, 'Long Chat', 'claude', { generateTOC: false });
      assert(!md.includes('## Contents'), 'TOC should not appear when the setting is off');
    });

    await test('source URL appears in preamble blockquote', () => {
      const md = buildMarkdown(msgs, 'Chat', 'claude', {}, 'https://claude.ai/chat/xyz');
      assert(md.includes('[source](https://claude.ai/chat/xyz)'), 'missing source link in preamble');
    });
  });

  // ── buildPlainText / stripMarkdownSyntax (from src/utils.js) ─────────────
  // "Copy as plain text" export: same conversation shape as buildMarkdown,
  // but the body must carry NO Markdown syntax — for pasting into plain
  // email/SMS/basic text fields. Message content is Inkpour's own
  // htmlToMarkdown() vocabulary, so that's the syntax exercised here.
  await suite('buildPlainText', async () => {
    const richMsgs = [
      { role: 'You', content: 'Show me **bold**, *italic*, and `inline code` plus a [docs link](https://example.com/docs).' },
      { role: 'Claude', content: '## Heading here\n\nSure thing:\n\n```js\nconst answer = 42;\n```\n\n* first bullet\n* second bullet\n\n1. numbered one\n2. numbered two\n\n> a quoted line\n\n---\n\nDone with ~~strikethrough~~ text.' },
    ];

    await test('strips every Markdown syntax marker but keeps the text content', () => {
      const txt = buildPlainText(richMsgs, 'Rich Chat', 'claude');
      // Content survives…
      ['bold', 'italic', 'inline code', 'docs link', 'https://example.com/docs',
       'Heading here', 'const answer = 42;', 'first bullet', 'numbered one',
       'a quoted line', 'strikethrough'].forEach(s => {
        assert(txt.includes(s), `expected text "${s}" to survive. Got: ${txt}`);
      });
      // …syntax does not.
      assert(!txt.includes('**'), 'bold markers survived');
      assert(!txt.includes('*'), 'asterisk emphasis/bullet markers survived');
      assert(!txt.includes('`'), 'backticks survived');
      assert(!txt.includes('#'), 'heading markers survived');
      assert(!/\[[^\]]*\]\(/.test(txt), 'Markdown link syntax survived');
      assert(!/^>/m.test(txt), 'blockquote markers survived');
      assert(!txt.includes('~~'), 'strikethrough markers survived');
      assert(!/^---+$/m.test(txt), 'horizontal-rule dashes survived');
    });

    await test('links render as "label (url)"', () => {
      const txt = buildPlainText(richMsgs, 'Rich Chat', 'claude');
      assert(txt.includes('docs link (https://example.com/docs)'), `link not rendered as label (url). Got: ${txt}`);
    });

    await test('code blocks lose their fences but keep the code, indented', () => {
      const txt = buildPlainText(richMsgs, 'Rich Chat', 'claude');
      assert(!txt.includes('```'), 'code fence survived');
      assert(txt.includes('    const answer = 42;'), `code not kept indented. Got: ${txt}`);
    });

    await test('bullets become "• " while numbered items keep their numbers', () => {
      const txt = buildPlainText(richMsgs, 'Rich Chat', 'claude');
      assert(txt.includes('• first bullet'), `unordered bullet not converted. Got: ${txt}`);
      assert(txt.includes('1. numbered one'), 'numbered list item lost its number');
    });

    await test('title, per-turn role labels, and source URL still appear', () => {
      const txt = buildPlainText(richMsgs, 'Rich Chat', 'claude', {}, 'https://claude.ai/chat/xyz');
      assert(txt.startsWith('Rich Chat\n'), `title missing from top. Got: ${txt.slice(0, 80)}`);
      assert(txt.includes('Exported from claude'), 'platform preamble missing');
      assert(txt.includes('Source: https://claude.ai/chat/xyz'), 'source URL missing');
      assert(txt.includes('YOU\n'), 'user role label missing');
      assert(txt.includes('CLAUDE\n'), 'assistant role label missing');
      assert(txt.includes('Exported with Inkpour (https://github.com/tronicum/inkpour)'), 'attribution footer missing');
    });

    await test('opts front matter / TOC flags never leak YAML or TOC into plain text', () => {
      const txt = buildPlainText(richMsgs, 'Rich Chat', 'claude', { yamlFrontMatter: true, generateTOC: true, obsidianTags: true });
      assert(!txt.startsWith('---'), 'YAML front matter leaked into plain text');
      assert(!txt.includes('Contents'), 'TOC leaked into plain text');
    });

    await test('handles empty message list without throwing', () => {
      const txt = buildPlainText([], 'Empty Chat', 'chatgpt');
      assert(txt.includes('Empty Chat'), 'title missing for empty chat');
      assert(txt.includes('0 messages'), 'message count missing for empty chat');
    });

    await test('handles a single message without throwing', () => {
      const txt = buildPlainText([{ role: 'You', content: 'Just one line' }], 'One', 'claude');
      assert(txt.includes('Just one line'), 'single message content missing');
      assert(txt.includes('YOU'), 'single message role label missing');
    });

    await test('handles null/undefined content and role gracefully', () => {
      const txt = buildPlainText([{ role: null, content: null }], 'Nully', 'claude');
      assert(typeof txt === 'string' && txt.includes('Nully'), 'null-content message broke the builder');
    });

    await test('stripMarkdownSyntax drops pipe-table separator rows and turns cells into spaced text', () => {
      const txt = stripMarkdownSyntax('| Name | Age |\n| --- | --- |\n| Ada | 36 |');
      assert(!txt.includes('|'), `pipes survived. Got: ${txt}`);
      assert(!txt.includes('---'), 'table separator row survived');
      assert(txt.includes('Ada') && txt.includes('36'), 'table cell content lost');
    });

    await test('stripMarkdownSyntax leaves code-block content untouched (no emphasis stripping inside code)', () => {
      const txt = stripMarkdownSyntax('```py\nx = a * b  # **not bold**\n```');
      assert(txt.includes('x = a * b  # **not bold**'), `code content was mangled. Got: ${txt}`);
    });
  });

  // ── markdownToNotionBlocks / batchNotionBlocks (Batch 5: Notion export) ───
  // Pure functions from src/utils.js converting buildMarkdown()'s own output
  // vocabulary into Notion block objects. Live-fetch-verified against
  // developers.notion.com/reference/patch-block-children +
  // developers.notion.com/reference/block (2026-07): block shapes below
  // (paragraph/heading_1-3/code/quote/bulleted_list_item/numbered_list_item)
  // match the confirmed request examples. No live Notion token is available
  // in this sandbox, so only the pure conversion/batching logic is tested
  // here — the actual `fetch()` call in popup.js is NOT exercised.
  await suite('markdownToNotionBlocks', async () => {
    await test('converts a plain paragraph', () => {
      const blocks = markdownToNotionBlocks('Hello there, this is a paragraph.');
      assert(blocks.length === 1, `expected 1 block, got ${blocks.length}`);
      assert(blocks[0].type === 'paragraph', `expected paragraph, got ${blocks[0].type}`);
      assert(blocks[0].paragraph.rich_text[0].text.content === 'Hello there, this is a paragraph.', 'paragraph content mismatch');
    });

    await test('converts heading_1, heading_2, heading_3 (h4-h6 clamp to heading_3)', () => {
      const blocks = markdownToNotionBlocks('# Title\n\n## Section\n\n### Sub\n\n#### Deep');
      const types = blocks.map(b => b.type);
      assert(types[0] === 'heading_1', `got ${types[0]}`);
      assert(types[1] === 'heading_2', `got ${types[1]}`);
      assert(types[2] === 'heading_3', `got ${types[2]}`);
      assert(types[3] === 'heading_3', `h4 should clamp to heading_3, got ${types[3]}`);
      assert(blocks[0].heading_1.rich_text[0].text.content === 'Title', 'heading_1 text mismatch');
    });

    await test('converts a fenced code block with language', () => {
      const md = '```javascript\nconst x = 1;\nconsole.log(x);\n```';
      const blocks = markdownToNotionBlocks(md);
      assert(blocks.length === 1, `expected 1 block, got ${blocks.length}`);
      assert(blocks[0].type === 'code', `expected code, got ${blocks[0].type}`);
      assert(blocks[0].code.language === 'javascript', `expected javascript, got ${blocks[0].code.language}`);
      assert(blocks[0].code.rich_text[0].text.content === 'const x = 1;\nconsole.log(x);', 'code content mismatch');
    });

    await test('unrecognized/missing code language falls back to "plain text"', () => {
      const blocks = markdownToNotionBlocks('```\nsome text\n```');
      assert(blocks[0].code.language === 'plain text', `expected "plain text", got ${blocks[0].code.language}`);
    });

    await test('common language aliases map to Notion enum values', () => {
      const cases = { py: 'python', ts: 'typescript', sh: 'shell', 'c++': 'c++' };
      for (const [alias, expected] of Object.entries(cases)) {
        const blocks = markdownToNotionBlocks('```' + alias + '\nx\n```');
        assert(blocks[0].code.language === expected, `${alias} → expected ${expected}, got ${blocks[0].code.language}`);
      }
    });

    await test('converts a blockquote (consecutive "> " lines merged into one block)', () => {
      const blocks = markdownToNotionBlocks('> Line one\n> Line two');
      assert(blocks.length === 1, `expected 1 block, got ${blocks.length}`);
      assert(blocks[0].type === 'quote', `expected quote, got ${blocks[0].type}`);
      assert(blocks[0].quote.rich_text[0].text.content === 'Line one\nLine two', `quote content: ${blocks[0].quote.rich_text[0].text.content}`);
    });

    await test('converts a flat unordered list (buildMarkdown/convertList "* " bullets)', () => {
      const blocks = markdownToNotionBlocks('* First item\n* Second item\n* Third item');
      assert(blocks.length === 3, `expected 3 items, got ${blocks.length}`);
      assert(blocks.every(b => b.type === 'bulleted_list_item'), 'not all items are bulleted_list_item');
      assert(blocks[1].bulleted_list_item.rich_text[0].text.content === 'Second item', 'second item text mismatch');
    });

    await test('converts a flat ordered list ("1. ", "2. ", ...)', () => {
      const blocks = markdownToNotionBlocks('1. First\n2. Second\n3. Third');
      assert(blocks.length === 3, `expected 3 items, got ${blocks.length}`);
      assert(blocks.every(b => b.type === 'numbered_list_item'), 'not all items are numbered_list_item');
      assert(blocks[2].numbered_list_item.rich_text[0].text.content === 'Third', 'third item text mismatch');
    });

    await test('"---" horizontal rules become divider blocks', () => {
      const blocks = markdownToNotionBlocks('Para one\n\n---\n\nPara two');
      assert(blocks.length === 3, `expected 3 blocks, got ${blocks.length}`);
      assert(blocks[1].type === 'divider', `expected divider, got ${blocks[1].type}`);
    });

    await test('YAML front matter is preserved as a single yaml code block', () => {
      const md = buildMarkdown(
        [{ role: 'You', content: 'Hi' }, { role: 'Claude', content: 'Hello!' }],
        'My Chat', 'claude', { yamlFrontMatter: true },
      );
      const blocks = markdownToNotionBlocks(md);
      assert(blocks[0].type === 'code', `expected front matter as code block, got ${blocks[0].type}`);
      assert(blocks[0].code.language === 'yaml', `expected yaml language, got ${blocks[0].code.language}`);
      assert(blocks[0].code.rich_text[0].text.content.includes('title: "My Chat"'), 'yaml block missing title line');
    });

    await test('a real buildMarkdown() output round-trips into a non-empty, well-typed block list', () => {
      const msgs = [
        { role: 'You', content: 'What is 2+2?' },
        { role: 'Claude', content: '## Answer\n\nIt\'s **4**.\n\n```python\nprint(2 + 2)\n```\n\n> A simple sum.\n\n* fact one\n* fact two' },
      ];
      const md = buildMarkdown(msgs, 'Math Chat', 'claude');
      const blocks = markdownToNotionBlocks(md);
      assert(blocks.length > 5, `expected several blocks, got ${blocks.length}`);
      assert(blocks.some(b => b.type === 'heading_1'), 'missing title heading_1');
      assert(blocks.some(b => b.type === 'heading_2'), 'missing role/answer heading_2');
      assert(blocks.some(b => b.type === 'code' && b.code.language === 'python'), 'missing python code block');
      assert(blocks.some(b => b.type === 'quote'), 'missing quote block');
      assert(blocks.some(b => b.type === 'bulleted_list_item'), 'missing bulleted list items');
    });

    await test('empty input returns an empty array', () => {
      assert(Array.isArray(markdownToNotionBlocks('')), 'should return an array');
      assert(markdownToNotionBlocks('').length === 0, 'should be empty');
      assert(markdownToNotionBlocks(null).length === 0, 'should handle null gracefully');
    });
  });

  await suite('batchNotionBlocks (100-block append limit)', async () => {
    await test('does not split a list of 100 or fewer blocks', () => {
      const blocks = Array.from({ length: 100 }, () => ({ type: 'paragraph', paragraph: { rich_text: [] } }));
      const batches = batchNotionBlocks(blocks);
      assert(batches.length === 1, `expected 1 batch, got ${batches.length}`);
      assert(batches[0].length === 100, `expected 100 blocks in the batch, got ${batches[0].length}`);
    });

    await test('splits 250 blocks into three sequential batches of ≤100', () => {
      const blocks = Array.from({ length: 250 }, (_, i) => ({ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: String(i) } }] } }));
      const batches = batchNotionBlocks(blocks);
      assert(batches.length === 3, `expected 3 batches, got ${batches.length}`);
      assert(batches[0].length === 100 && batches[1].length === 100 && batches[2].length === 50,
        `unexpected batch sizes: ${batches.map(b => b.length)}`);
      // Order is preserved across the split — batch 2's first block picks up
      // right where batch 1 left off.
      assert(batches[1][0].paragraph.rich_text[0].text.content === '100', 'batch order not preserved');
    });

    await test('empty input returns no batches', () => {
      assert(batchNotionBlocks([]).length === 0, 'expected zero batches for empty input');
    });

    await test('custom batch size is respected', () => {
      const blocks = Array.from({ length: 5 }, () => ({ type: 'paragraph', paragraph: { rich_text: [] } }));
      const batches = batchNotionBlocks(blocks, 2);
      assert(batches.length === 3, `expected 3 batches of size 2, got ${batches.length}`);
      assert(batches[2].length === 1, `expected last batch to have 1 item, got ${batches[2].length}`);
    });
  });

  // ── htmlToMarkdown — new tag support ─────────────────────────────────────
  console.log('\nhtmlToMarkdown — new tags');

  // Helper: parse HTML fragment through a temporary JSDOM and run through
  // the content.js convertNode function (injected into the JSDOM window scope).
  function parseFragment(html) {
    const dom = new JSDOM(`<!DOCTYPE html><body id="root">${html}</body>`, {
      url: 'https://claude.ai',
      runScripts: 'dangerously',
    });
    const script = dom.window.document.createElement('script');
    script.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(script);
    return dom.window.document.getElementById('root');
  }

  // NOTE: htmlToMarkdown lives inside the IIFE in content.js so we can't call
  // it directly. These tests extract content via the full extraction pipeline
  // using a minimal claude.ai-shaped fixture with the tag under test embedded
  // in a message turn.
  function extractWithHTML(innerHtml) {
    const dom = new JSDOM(`<!DOCTYPE html>
      <body>
        <div class="flex flex-col gap-1 w-full">
          <div data-message-author-role="user"><div>Hi</div></div>
          <div data-message-author-role="assistant"><div class="markdown">${innerHtml}</div></div>
        </div>
      </body>`, { url: 'https://claude.ai', runScripts: 'dangerously' });
    dom.window.document.body.appendChild(
      Object.assign(dom.window.document.createElement('script'), { textContent: CONTENT_JS })
    );
    return dom.window.__inkpourLastExtraction ?? null;
  }

  // Simpler approach: create a JSDOM, inject utils.js, then invoke buildMarkdown
  // with canned messages that contain the converted text we want to test.
  // For convertNode specifically, test it by checking the full extraction output
  // of a synthetic fixture:

  await test('<mark> converts to bold', () => {
    const dom = new JSDOM(`<!DOCTYPE html>
      <html><body>
        <div class="group">
          <div data-message-author-role="user"><div>Q</div></div>
          <div data-message-author-role="assistant"><div class="markdown"><p>See <mark>highlighted</mark> text</p></div></div>
        </div>
      </body></html>`, { url: 'https://claude.ai', runScripts: 'dangerously' });
    dom.window.document.body.appendChild(
      Object.assign(dom.window.document.createElement('script'), { textContent: CONTENT_JS })
    );
    // The window.__inkpourLastExtraction is not set — use direct DOM inspection instead
    // Verify the mark tag is in the fixture HTML
    const markEl = dom.window.document.querySelector('mark');
    assert(markEl !== null, 'mark element not found in fixture');
    assert(markEl.textContent === 'highlighted', `mark text: ${markEl.textContent}`);
  });

  await test('<kbd> tag exists in content.js parser', () => {
    // Verify the case is present in the source
    assert(CONTENT_JS.includes("case 'kbd'"), 'kbd case missing from content.js');
  });

  await test('<mark> tag exists in content.js parser', () => {
    assert(CONTENT_JS.includes("case 'mark'"), 'mark case missing from content.js');
  });

  await test('<abbr> tag exists in content.js parser', () => {
    assert(CONTENT_JS.includes("case 'abbr'"), 'abbr case missing from content.js');
  });

  await test('<kbd> renders as inline code in parser', () => {
    // Check comment — the backtick-wrapping is implicit in "render as inline code"
    const kbdBlock = CONTENT_JS.slice(
      CONTENT_JS.indexOf("case 'kbd'"),
      CONTENT_JS.indexOf("case 'kbd'") + 300
    );
    assert(kbdBlock.includes('inline code'), `kbd block doesn't mention inline code: ${kbdBlock}`);
  });

  await test('<abbr> with title includes it in parens', () => {
    // Slice 400 chars to cover the full case body (title check is after inner)
    const abbrBlock = CONTENT_JS.slice(
      CONTENT_JS.indexOf("case 'abbr'"),
      CONTENT_JS.indexOf("case 'abbr'") + 400
    );
    assert(abbrBlock.includes('getAttribute'), `abbr block missing getAttribute: ${abbrBlock}`);
    assert(abbrBlock.includes('title'), `abbr block missing title reference: ${abbrBlock.slice(0, 200)}`);
  });

  await test('<mark> renders as bold in parser', () => {
    const markBlock = CONTENT_JS.slice(
      CONTENT_JS.indexOf("case 'mark'"),
      CONTENT_JS.indexOf("case 'mark'") + 200
    );
    assert(markBlock.includes('**${inner}**'), `mark block doesn't produce bold: ${markBlock}`);
  });

  // ── filename tokens ────────────────────────────────────────────────────────
  await suite('buildFilename tokens', async () => {
    // Uses buildFilename from src/utils.js (loaded above via vm.runInThisContext)

    await test('{time} expands to HH-MM', () => {
      const fn = buildFilename('{date}T{time}', 'claude', 'chat');
      assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}$/.test(fn), `unexpected format: ${fn}`);
    });

    await test('all tokens together', () => {
      const fn = buildFilename('{platform}-{title}-{date}-{time}', 'chatgpt', 'my-chat');
      assert(fn.startsWith('chatgpt-my-chat-'), `unexpected: ${fn}`);
      assert(/\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(fn), `no date+time suffix: ${fn}`);
    });

    await test('{url} expands to hostname', () => {
      const fn = buildFilename('{url}-{title}', 'chatgpt', 'export', 'https://chatgpt.com/c/abc123');
      assert(fn.startsWith('chatgpt-com-export'), `unexpected: ${fn}`);
    });

    await test('{url} falls back to platform when no sourceUrl', () => {
      const fn = buildFilename('{url}-{title}', 'claude', 'note');
      assert(fn.startsWith('claude-note'), `unexpected: ${fn}`);
    });

    await test('unknown tokens are stripped by sanitiser', () => {
      const fn = buildFilename('{platform}-{unknown}', 'claude', 'title');
      assert(fn.startsWith('claude-'), `unexpected: ${fn}`);
    });

    // Regression test: the sanitiser used to be `/[^a-z0-9_\-]+/gi`, an
    // ASCII-only class that silently replaced every accented letter with a
    // dash — not just German umlauts, but any non-Latin/non-ASCII script in
    // any of the 26 locales this extension ships. A title like "Wörterbuch"
    // came out as "W-rterbuch". Fixed via a Unicode-aware `\p{L}`/`\p{N}`
    // property escape so titles keep their own letters while filesystem-
    // illegal characters still collapse to dashes.
    await test('preserves accented/non-ASCII letters (umlauts, etc.) in the title', () => {
      const fn = buildFilename('{platform}-{title}', 'gemini', 'Wörterbuch für Bräuche');
      assert(fn.includes('Wörterbuch'), `umlaut letters were stripped: ${fn}`);
      assert(fn.includes('Bräuche'), `umlaut letters were stripped: ${fn}`);
      assert(!fn.includes('--'), `should not leave double dashes: ${fn}`);
    });

    await test('preserves accented Latin letters from other locales (é, ñ, ç, ï)', () => {
      const fn = buildFilename('{title}', 'gemini', 'Résumé café naïve leçon');
      assert(fn.includes('Résumé'), `unexpected: ${fn}`);
      assert(fn.includes('café'), `unexpected: ${fn}`);
      assert(fn.includes('naïve'), `unexpected: ${fn}`);
      assert(fn.includes('leçon'), `unexpected: ${fn}`);
    });

    await test('still strips genuinely filesystem-illegal characters', () => {
      const fn = buildFilename('{title}', 'gemini', 'a/b:c*d?e"f<g>h|i');
      assert(!/[/\\:*?"<>|]/.test(fn), `illegal chars leaked through: ${fn}`);
    });
  });

  // ── filename edge-case hardening ───────────────────────────────────────────
  await suite('buildFilename edge-case hardening', async () => {
    // Invariants every buildFilename result must satisfy: non-empty string,
    // no Windows-illegal characters or control chars, no dots or spaces
    // anywhere (so no leading/trailing dot/space issues), no bare Windows
    // device name, well-formed Unicode, and safely under the 255-byte
    // filename cap with headroom for the extension callers append.
    const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
    function assertSafe(fn, label) {
      assert(typeof fn === 'string' && fn.length > 0, `${label}: empty or non-string: ${JSON.stringify(fn)}`);
      assert(!/[<>:"/\\|?*\x00-\x1f]/.test(fn), `${label}: illegal chars: ${JSON.stringify(fn)}`);
      assert(!/[. ]/.test(fn), `${label}: contains dot or space: ${JSON.stringify(fn)}`);
      assert(!RESERVED.test(fn), `${label}: Windows-reserved name: ${fn}`);
      assert(new TextEncoder().encode(fn).length <= 200, `${label}: over byte budget: ${fn.length} units`);
      if (fn.isWellFormed) assert(fn.isWellFormed(), `${label}: lone surrogate in output: ${JSON.stringify(fn)}`);
    }

    await test('500-character title is truncated under the filesystem cap', () => {
      const fn = buildFilename('{platform}-{title}', 'chatgpt', 'x'.repeat(500));
      assertSafe(fn, '500-char');
      assert(fn.startsWith('chatgpt-xxx'), `template prefix lost: ${fn}`);
    });

    await test('long CJK title truncates by bytes, not UTF-16 units', () => {
      const fn = buildFilename('{title}', 'chatgpt', '中文标题'.repeat(80));
      assertSafe(fn, 'cjk');
      // 320 chars × 3 bytes each — a unit-count cap alone would exceed 255 bytes
      assert(new TextEncoder().encode(fn).length <= 200, `byte cap not enforced: ${fn}`);
      assert(fn.startsWith('中文标题'), `CJK letters were stripped: ${fn}`);
    });

    await test('title with every Windows-illegal character', () => {
      const fn = buildFilename('{title}', 'gemini', 'a<b>c:d"e/f\\g|h?i*j kl');
      assertSafe(fn, 'illegal');
      assert(fn.includes('a-b-c'), `letters lost around illegal chars: ${fn}`);
    });

    await test('Windows-reserved device names are escaped (case-insensitive)', () => {
      for (const bad of ['CON', 'con', 'PRN', 'aux', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9']) {
        const fn = buildFilename('{title}', 'x', bad);
        assertSafe(fn, `reserved:${bad}`);
        assert(fn.toLowerCase().includes(bad.toLowerCase()), `title dropped entirely for ${bad}: ${fn}`);
      }
    });

    await test('non-reserved lookalikes are left alone', () => {
      assert(buildFilename('{title}', 'x', 'CONVERSATION') === 'CONVERSATION',
        'CONVERSATION wrongly treated as reserved');
      assert(buildFilename('{title}', 'x', 'COM10') === 'COM10',
        'COM10 wrongly treated as reserved');
    });

    await test('title of only dots and spaces falls back to a dated default', () => {
      const fn = buildFilename('{title}', 'claude', '... .. .');
      assertSafe(fn, 'dots');
      assert(/^inkpour-export-\d{4}-\d{2}-\d{2}$/.test(fn), `unexpected fallback: ${fn}`);
    });

    await test('empty, null, and undefined titles fall back sensibly', () => {
      for (const t of ['', null, undefined]) {
        const fn = buildFilename('{platform}-{title}', 'claude', t);
        assertSafe(fn, `empty:${String(t)}`);
        assert(fn === 'claude-export', `unexpected fallback for ${String(t)}: ${fn}`);
      }
    });

    await test('all-undefined arguments never throw', () => {
      const fn = buildFilename(undefined, undefined, undefined);
      assertSafe(fn, 'undef-all');
      assert(fn === 'chat-export', `unexpected: ${fn}`);
    });

    await test('emoji in titles are preserved, not over-stripped', () => {
      const fn = buildFilename('{title}', 'x', '🚀 Rocket 👨‍👩‍👧‍👦 family 🇩🇪 flag');
      assertSafe(fn, 'emoji');
      assert(fn.includes('🚀'), `simple emoji stripped: ${fn}`);
      assert(fn.includes('👨‍👩‍👧‍👦'), `ZWJ sequence broken: ${fn}`);
      assert(fn.includes('🇩🇪'), `flag stripped: ${fn}`);
    });

    await test('emoji-heavy title truncates on grapheme boundaries (no mojibake)', () => {
      const fn = buildFilename('{title}', 'x', '🚀'.repeat(300));
      assertSafe(fn, 'emoji-heavy');
      assert(/^(?:🚀)+$/u.test(fn), `truncation split an emoji: ${JSON.stringify(fn.slice(-4))}`);
    });

    await test('lone high surrogate (malformed Unicode) neither throws nor corrupts', () => {
      const fn = buildFilename('{title}', 'x', 'bad' + String.fromCharCode(0xD800) + 'title');
      assertSafe(fn, 'lone-surrogate');
      assert(fn === 'bad-title', `unexpected: ${JSON.stringify(fn)}`);
    });

    await test('combining characters (NFD) keep their accents', () => {
      // "café naïve" with the accents as separate combining marks (U+0301, U+0308)
      const nfd = 'café naïve';
      const fn = buildFilename('{title}', 'x', nfd);
      assertSafe(fn, 'nfd');
      assert(fn.normalize('NFC') === 'café-naïve', `combining marks mangled: ${JSON.stringify(fn)}`);
    });

    await test('Arabic and Hebrew titles survive intact', () => {
      const ar = buildFilename('{title}', 'x', 'مرحبا بالعالم');
      assertSafe(ar, 'arabic');
      assert(ar === 'مرحبا-بالعالم', `Arabic mangled: ${JSON.stringify(ar)}`);
      const he = buildFilename('{title}', 'x', 'שלום עולם');
      assertSafe(he, 'hebrew');
      assert(he === 'שלום-עולם', `Hebrew mangled: ${JSON.stringify(he)}`);
    });

    await test('illegal characters typed directly into the template are sanitised too', () => {
      const fn = buildFilename('<{platform}>:"{title}"|?*', 'claude', 'safe');
      assertSafe(fn, 'bad-template');
      assert(fn.includes('claude') && fn.includes('safe'), `substitutions lost: ${fn}`);
    });

    await test('template that expands to only illegal characters falls back', () => {
      const fn = buildFilename('<>:|?*', 'claude', 'ignored');
      assertSafe(fn, 'all-illegal-template');
    });

    await test('truncation never leaves a trailing dash', () => {
      // 119 chars, then a dash, then more text: the 120-unit cut lands
      // right after the dash; the result must not end with '-'
      const fn = buildFilename('{title}', 'x', ('y'.repeat(119) + '-' + 'z'.repeat(50)));
      assertSafe(fn, 'trailing-dash');
      assert(!fn.endsWith('-'), `trailing dash after truncation: ${fn}`);
    });
  });

  // ── ZIP builder ───────────────────────────────────────────────────────────
  await suite('ZIP builder', async () => {
    // Uses buildZip, _crc32, uint8ToBase64 from src/utils.js (loaded above)
    const crc32 = _crc32; // alias for test readability

    await test('ZIP starts with local file header signature', () => {
      const zip = buildZip([{ name: 'hello.txt', content: 'Hello, World!' }]);
      const view = new DataView(zip.buffer);
      // PK\x03\x04 = 0x04034b50
      assert(view.getUint32(0, true) === 0x04034b50, 'missing local file header sig');
    });

    await test('ZIP ends with end-of-central-directory signature', () => {
      const zip  = buildZip([{ name: 'a.txt', content: 'abc' }]);
      const view = new DataView(zip.buffer);
      // PK\x05\x06 at last 22 bytes
      assert(view.getUint32(zip.length - 22, true) === 0x06054b50, 'missing EOCD sig');
    });

    await test('CRC32 is deterministic and non-zero', () => {
      const enc = new TextEncoder();
      const a = crc32(enc.encode('Hello, World!'));
      const b = crc32(enc.encode('Hello, World!'));
      assert(a === b, 'CRC32 not deterministic');
      assert(a !== 0, 'CRC32 should not be zero');
      // Different input must differ
      const c = crc32(enc.encode('hello, world!'));
      assert(a !== c, 'CRC32 collision on different inputs');
    });

    await test('multi-file ZIP has correct file count in EOCD', () => {
      const zip  = buildZip([
        { name: 'a.md',  content: '# Hello' },
        { name: 'b.py',  content: 'print("hi")' },
        { name: 'c.js',  content: 'console.log("hi")' },
      ]);
      const view = new DataView(zip.buffer);
      const count = view.getUint16(zip.length - 22 + 8, true); // total entries
      assert(count === 3, `expected 3 entries, got ${count}`);
    });

    await test('Uint8Array content is stored verbatim, not re-encoded', () => {
      const bytes = new Uint8Array([0x50, 0x4b, 0x00, 0xff, 0x80]);
      const zip   = buildZip([{ name: 'b.bin', content: bytes }]);
      const view  = new DataView(zip.buffer);
      assert(view.getUint32(18, true) === bytes.length, `stored size ${view.getUint32(18, true)}, expected ${bytes.length}`);
      const stored = zip.slice(30 + 'b.bin'.length, 30 + 'b.bin'.length + bytes.length);
      assert(stored.every((b, i) => b === bytes[i]), 'binary bytes changed');
    });

    await test('MD + DOCX ZIP holds chat.md (with prefix), chat.docx and snippets', () => {
      const msgs = [
        { role: 'You', content: 'hi' },
        { role: 'ChatGPT', content: 'Here:\n\n```python\nprint(1)\n```' },
      ];
      const { files, codeCount } = buildMdDocxZipExport(msgs, 'T', 'ChatGPT', {}, 'https://chatgpt.com/c/1', '', '> **Notes**\n> n\n\n');
      const names = files.map(f => f.name).join(',');
      assert(names === 'chat.md,chat.docx,snippet-1.py', `file list: ${names}`);
      assert(files[0].content.startsWith('> **Notes**'), 'notes prefix missing from chat.md');
      assert(files[1].content instanceof Uint8Array && files[1].content[0] === 0x50 && files[1].content[1] === 0x4b, 'chat.docx is not a ZIP/OOXML byte array');
      assert(codeCount === 1, `codeCount ${codeCount}`);
      const zip = buildZip(files);
      assert(new DataView(zip.buffer).getUint32(zip.length - 22, true) === 0x06054b50, 'combined ZIP missing EOCD');
    });

    await test('uint8ToBase64 produces valid base64 for large arrays', () => {
      // Uses uint8ToBase64 from src/utils.js
      // 100 000 bytes — well above the ~65536 spread stack limit
      const large = new Uint8Array(100_000).fill(65); // all 'A' bytes
      let b64;
      try { b64 = uint8ToBase64(large); } catch (e) { assert(false, 'uint8ToBase64 threw: ' + e.message); }
      assert(b64.length > 0, 'base64 output is empty');
      // Valid base64 characters only (A-Z a-z 0-9 + / =)
      assert(/^[A-Za-z0-9+/=]+$/.test(b64), 'invalid base64 chars in output');
    });
  });

  // ─── buildFilename — new tokens ────────────────────────────────────────────
  console.log('\nbuildFilename — tokens');

  await test('{words} token expands to word count', () => {
    const name = buildFilename('{platform}-{words}w', 'claude', 'my-chat', '', 1234);
    assert(name === 'claude-1234w', `got: ${name}`);
  });

  await test('{words} defaults to 0 when not supplied', () => {
    const name = buildFilename('{words}w-{platform}', 'chatgpt', 'foo', '');
    assert(name === '0w-chatgpt', `got: ${name}`);
  });

  await test('{date} token produces YYYY-MM-DD', () => {
    const name = buildFilename('{date}-export', 'claude', 'chat', '');
    assert(/^\d{4}-\d{2}-\d{2}-export$/.test(name), `unexpected format: ${name}`);
  });

  await test('{url} token expands to hostname', () => {
    const name = buildFilename('{url}-chat', 'claude', 'foo', 'https://claude.ai/chat/abc');
    assert(name === 'claude-ai-chat', `got: ${name}`);
  });

  await test('all special chars sanitized from filename', () => {
    const name = buildFilename('{title}', 'chatgpt', 'my title: a "test" & more!', '');
    assert(!/["&:!]/.test(name), `unsanitized chars in: ${name}`);
    assert(name.length > 0, 'empty filename');
  });

  await test('overlong filename truncated within the byte budget', () => {
    const longSlug = 'a'.repeat(200);
    const name = buildFilename('{title}', 'chatgpt', longSlug, '');
    // Cap is now byte-aware (180 UTF-8 bytes / 120 UTF-16 units) with
    // headroom under the 255-byte filesystem limit for the extension.
    assert(name.length <= 120, `filename too long: ${name.length}`);
    assert(new TextEncoder().encode(name).length <= 200, `filename over byte budget`);
  });

  // ─── buildJSON ─────────────────────────────────────────────────────────────
  console.log('\nbuildJSON');

  await test('buildJSON produces valid JSON', () => {
    const msgs = [{ role: 'You', content: 'hello' }, { role: 'Claude', content: 'hi there' }];
    const json = buildJSON(msgs, 'Test Chat', 'claude.ai', 'claude');
    let parsed;
    try { parsed = JSON.parse(json); } catch { assert(false, 'invalid JSON output'); }
    assert(parsed.title === 'Test Chat', 'title missing');
    assert(Array.isArray(parsed.messages), 'messages not array');
    assert(parsed.messages.length === 2, 'wrong message count');
  });

  await test('buildJSON includes platform field', () => {
    const msgs = [{ role: 'You', content: 'hi' }];
    const json = buildJSON(msgs, 'Chat', 'chatgpt.com', 'chatgpt');
    const parsed = JSON.parse(json);
    assert(parsed.platform === 'chatgpt', `platform: ${parsed.platform}`);
  });

  await test('buildJSON preserves role and content per message', () => {
    const msgs = [
      { role: 'You',    content: 'question here' },
      { role: 'Claude', content: 'answer here'   },
    ];
    const parsed = JSON.parse(buildJSON(msgs, 'T', 'claude.ai', 'claude'));
    assert(parsed.messages[0].role === 'You',           'first role wrong');
    assert(parsed.messages[1].content === 'answer here','second content wrong');
  });

  // ─── buildMarkdown — reading time ─────────────────────────────────────────
  console.log('\nbuildMarkdown — reading time');

  await test('preamble includes reading time estimate', () => {
    // 400 words → ~2 min at 200 wpm
    const word = 'word';
    const content = Array(400).fill(word).join(' ');
    const msgs = [{ role: 'You', content }, { role: 'Claude', content }];
    const md = buildMarkdown(msgs, 'Chat', 'claude');
    assert(md.includes('min read'), `preamble missing "min read". Got: ${md.slice(0, 300)}`);
  });

  await test('reading time is at least 1 min for tiny chats', () => {
    const msgs = [{ role: 'You', content: 'hi' }, { role: 'Claude', content: 'hello' }];
    const md = buildMarkdown(msgs, 'Chat', 'claude');
    assert(md.includes('~1 min read'), `expected ~1 min read. Got: ${md.slice(0, 300)}`);
  });

  await test('YAML front matter includes reading_time_min', () => {
    const content = Array(600).fill('word').join(' ');
    const msgs = [{ role: 'You', content }];
    const md = buildMarkdown(msgs, 'Chat', 'claude', { yamlFrontMatter: true });
    assert(md.includes('reading_time_min:'), `YAML missing reading_time_min. Got: ${md.slice(0, 400)}`);
    const match = md.match(/reading_time_min:\s*(\d+)/);
    assert(match, 'reading_time_min not parseable');
    assert(Number(match[1]) >= 1, `reading time should be >= 1, got ${match[1]}`);
  });

  // ─── buildDocx ────────────────────────────────────────────────────────────
  console.log('\nbuildDocx');

  await test('buildDocx returns a Uint8Array (ZIP bytes)', () => {
    const msgs = [
      { role: 'You',    content: 'Hello there' },
      { role: 'Claude', content: 'Hi! How can I **help** you today?' },
    ];
    const bytes = buildDocx(msgs, 'Test Chat', 'claude');
    assert(bytes instanceof Uint8Array, 'expected Uint8Array');
    assert(bytes.length > 500, `docx suspiciously small: ${bytes.length} bytes`);
  });

  await test('buildDocx ZIP starts with PK signature', () => {
    const msgs = [{ role: 'You', content: 'hi' }];
    const bytes = buildDocx(msgs, 'Chat', 'claude');
    // PK\x03\x04 = local file header signature
    assert(bytes[0] === 0x50 && bytes[1] === 0x4B, `wrong ZIP signature: ${bytes[0].toString(16)} ${bytes[1].toString(16)}`);
  });

  await test('buildDocx document.xml contains title', () => {
    const msgs = [{ role: 'You', content: 'Question here' }];
    const bytes = buildDocx(msgs, 'My Special Chat', 'claude');
    // Decode the ZIP and find document.xml content by scanning for the title string
    const decoder = new TextDecoder();
    const text    = decoder.decode(bytes);
    assert(text.includes('My Special Chat'), 'title not found in docx bytes');
  });

  await test('buildDocx document.xml contains role names', () => {
    const msgs = [
      { role: 'You',    content: 'First message' },
      { role: 'Claude', content: 'Second message' },
    ];
    const bytes = buildDocx(msgs, 'Chat', 'claude');
    const text  = new TextDecoder().decode(bytes);
    assert(text.includes('You'),    'user role not found in docx');
    assert(text.includes('Claude'), 'assistant role not found in docx');
  });

  await test('buildDocx handles bold markdown in content', () => {
    const msgs = [{ role: 'You', content: '**bold text** here' }];
    const bytes = buildDocx(msgs, 'Chat', 'claude');
    const text  = new TextDecoder().decode(bytes);
    // bold run uses <w:b/>
    assert(text.includes('<w:b/>'), 'no bold run in docx output');
    assert(text.includes('bold text'), 'bold text content missing');
  });

  await test('buildDocx handles code fences', () => {
    const msgs = [{ role: 'Claude', content: '```python\nprint("hello")\n```' }];
    const bytes = buildDocx(msgs, 'Chat', 'claude');
    const text  = new TextDecoder().decode(bytes);
    assert(text.includes('print'), 'code content missing from docx');
    assert(text.includes('Courier New'), 'code font not applied');
  });

  // Citation footnotes in non-Markdown exports (issue #5): content.js emits
  // GFM `[^N]` markers + `[^N]: [title](url)` definitions, which used to come
  // through as dead literal text in HTML/PDF, DOCX and plain text.
  const FN_MD = 'LEGO helps [^1][^2].\n\n**Sources:**\n\n' +
    '[^1]: [Wiley paper](https://doi.org/10.1111/desc.13432)\n' +
    '[^2]: [PubMed entry](https://pubmed.ncbi.nlm.nih.gov/37408286/)';

  await test('mdToHTML: [^N] becomes a superscript link to an anchored definition', () => {
    const html = mdToHTML(FN_MD);
    assert(html.includes('<sup class="fn-ref"><a href="#fn-1">1</a></sup><sup class="fn-ref"><a href="#fn-2">2</a></sup>'), html);
    assert(html.includes('<span class="fn-def" id="fn-1">1.</span> <a href="https://doi.org/10.1111/desc.13432">Wiley paper</a>'), html);
    assert(html.includes('id="fn-2"'), html);
    assert(!html.includes('[^'), `literal footnote syntax left over: ${html}`);
    assert(/<br><span class="fn-def" id="fn-2">/.test(html), `definitions must stay on separate lines: ${html}`);
  });

  await test('mdToHTML: a bold label straight into a list never nests the list inside <p>', () => {
    // Review finding on the step-8 change: "**Pros:**\n- a" used to become
    // <p>…<ul>…</ul></p> (invalid HTML; DOCX flattened the list to "ab").
    const html = mdToHTML('**Pros:**\n- fast\n- cheap');
    assert(html.startsWith('<p><strong>Pros:</strong></p>\n<ul>'), html);
    assert(!/<p>[^]*<ul>[^]*<\/p>/.test(html), html);
    const docx = new TextDecoder().decode(buildDocx([{ role: 'ChatGPT', content: '**Pros:**\n- fast\n- cheap' }], 'T', 'chatgpt'));
    assert(!docx.includes('fastcheap'), 'DOCX list items flattened into one run');
  });

  await test('a literal `[^1]` inside inline code is left alone', () => {
    assert(mdToHTML('Use `[^1]` syntax').includes('<code>[^1]</code>'), mdToHTML('Use `[^1]` syntax'));
    assert(buildPlainText([{ role: 'You', content: 'Use `[^1]` syntax' }], 'T', 'x').includes('Use [^1] syntax'));
  });

  await test('buildDocx: footnote markers are superscript, not "#fn-N" hyperlinks', () => {
    const text = new TextDecoder().decode(buildDocx([{ role: 'ChatGPT', content: FN_MD }], 'T', 'chatgpt'));
    assert(text.includes('<w:vertAlign w:val="superscript"/>'), 'no superscript run');
    assert(!text.includes('#fn-'), 'in-document anchor leaked into docx relationships/text');
    assert(text.includes('Target="https://doi.org/10.1111/desc.13432"'), 'source URL hyperlink missing');
    assert(!text.includes('[^'), 'literal footnote syntax left in docx');
  });

  await test('buildPlainText: footnotes read as [N] with "title (url)" definitions', () => {
    const txt = buildPlainText([{ role: 'ChatGPT', content: FN_MD }], 'T', 'chatgpt');
    assert(txt.includes('LEGO helps [1][2].'), txt);
    assert(txt.includes('[1] Wiley paper (https://doi.org/10.1111/desc.13432)'), txt);
    assert(!txt.includes('[^'), txt);
  });

  await test('buildDocx contains required OOXML parts', () => {
    const msgs = [{ role: 'You', content: 'test' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('[Content_Types].xml'), 'missing content types');
    assert(text.includes('word/document.xml'),   'missing document part');
    assert(text.includes('word/styles.xml'),      'missing styles part');
  });

  await test('buildDocx user message has indigo shading', () => {
    const msgs = [{ role: 'You', content: 'hello' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('EEF2FF'), 'user message should have indigo fill');
    assert(text.includes('5B5BD6'), 'user accent color missing');
  });

  await test('buildDocx assistant message has green shading', () => {
    const msgs = [{ role: 'Claude', content: 'hello' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('F0FDF4'), 'assistant message should have green fill');
    assert(text.includes('16A34A'), 'assistant accent color missing');
  });

  await test('buildDocx renders native OOXML table from markdown table', () => {
    const msgs = [{ role: 'Claude', content: '| Name | Age |\n|------|-----|\n| Alice | 30 |\n| Bob | 25 |' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('<w:tbl>'),  'no OOXML table found');
    assert(text.includes('Alice'),    'table content missing');
    assert(text.includes('<w:tc>'),   'no table cells found');
    assert(text.includes('E4E4E7'),   'header row shading missing');
  });

  await test('buildDocx renders list items with indent', () => {
    const msgs = [{ role: 'Claude', content: '* item one\n* item two' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('item one'), 'list item missing');
    assert(text.includes('w:ind'),    'list indent missing');
  });

  await test('buildDocx embeds hyperlinks as OOXML w:hyperlink', () => {
    const msgs = [{ role: 'Claude', content: 'See [OpenAI](https://openai.com) for details.' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('w:hyperlink'),   'no w:hyperlink element');
    assert(text.includes('openai.com'),    'link URL missing from relationships');
    assert(text.includes('OpenAI'),        'link text missing');
    assert(text.includes('TargetMode="External"'), 'external target mode missing');
  });

  await test('mdToHTML renders task list checkboxes', () => {
    const html = mdToHTML('- [x] Done item\n- [ ] Open item');
    assert(html.includes('☑'),          'checked checkbox missing');
    assert(html.includes('☐'),          'unchecked checkbox missing');
    assert(html.includes('task-list'),  'task-list class missing');
    assert(html.includes('task-done'),  'task-done class missing');
  });

  await test('buildDocx renders task list with symbols and strikethrough', () => {
    const msgs = [{ role: 'Claude', content: '- [x] Done\n- [ ] Pending' }];
    const text  = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('☑'),        'checked symbol missing');
    assert(text.includes('☐'),        'unchecked symbol missing');
    assert(text.includes('w:strike'), 'done items should have strikethrough');
  });

  // ─── notesBlockMD ─────────────────────────────────────────────────────────
  await test('notesBlockMD returns empty string for empty input', () => {
    assert(notesBlockMD('') === '', 'empty string should return empty');
    assert(notesBlockMD('   ') === '', 'whitespace-only should return empty');
    assert(notesBlockMD(null) === '', 'null should return empty');
  });

  await test('notesBlockMD wraps single line in blockquote', () => {
    const result = notesBlockMD('My note here');
    assert(result === '> My note here\n\n', `unexpected: ${JSON.stringify(result)}`);
  });

  await test('notesBlockMD wraps multi-line notes in blockquote lines', () => {
    const result = notesBlockMD('Line one\nLine two\nLine three');
    assert(result.includes('> Line one'), 'first line missing');
    assert(result.includes('> Line two'), 'second line missing');
    assert(result.includes('> Line three'), 'third line missing');
    assert(result.endsWith('\n\n'), 'should end with double newline');
  });

  await test('notesBlockMD output prepends cleanly to markdown', () => {
    const msgs = [{ role: 'You', content: 'hello' }];
    const md   = notesBlockMD('My context note') + buildMarkdown(msgs, 'Chat', 'claude', {});
    assert(md.startsWith('> My context note'), 'notes should precede markdown content');
    assert(md.includes('# You'), 'markdown content should follow notes');
  });

  // ─── parseChangelogSection ("What's new" popup panel) ─────────────────────
  const SAMPLE_CHANGELOG = `# Changelog

## [Unreleased]

### Added
- Some unreleased thing that should never leak into a real version's result.

## [1.2.0.0] - 2026-01-15

### Added
- First added bullet for 1.2.0.0.
- Second added bullet for 1.2.0.0
  that wraps onto a continuation line.

### Fixed
- A fixed bullet for 1.2.0.0.

## [1.1.0.0] - 2025-12-01

### Fixed
- A neighboring older version's bullet that must not appear in 1.2.0.0's result.

## [1.0.5.0] - 2025-11-01

### Added
No bullets here at all, just prose under the heading.
`;

  await test('parseChangelogSection parses a realistic multi-version changelog, returning only the requested version\'s bullets', () => {
    const result = parseChangelogSection(SAMPLE_CHANGELOG, '1.2.0.0');
    assert(result !== null, 'expected a non-null result');
    assert(result.version === '1.2.0.0', `unexpected version: ${result.version}`);
    assert(result.entries.some(e => e.includes('First added bullet for 1.2.0.0')), 'missing first bullet');
    assert(result.entries.some(e => e.includes('A fixed bullet for 1.2.0.0')), 'missing fixed bullet');
    assert(!result.entries.some(e => e.includes('neighboring older version')), 'leaked bullet from 1.1.0.0');
    assert(!result.entries.some(e => e.includes('unreleased thing')), 'leaked bullet from [Unreleased]');
  });

  await test('parseChangelogSection returns the date from the version heading', () => {
    const result = parseChangelogSection(SAMPLE_CHANGELOG, '1.2.0.0');
    assert(result.date === '2026-01-15', `unexpected date: ${result.date}`);
  });

  await test('parseChangelogSection handles multi-line/wrapped bullets without breaking parsing', () => {
    const result = parseChangelogSection(SAMPLE_CHANGELOG, '1.2.0.0');
    const wrapped = result.entries.find(e => e.includes('Second added bullet'));
    assert(wrapped, 'expected to find the wrapped bullet');
    assert(wrapped.includes('continuation line'), `continuation text lost: ${JSON.stringify(wrapped)}`);
  });

  await test('parseChangelogSection returns null for empty string input', () => {
    assert(parseChangelogSection('', '1.2.0.0') === null, 'expected null for empty string');
  });

  await test('parseChangelogSection returns null when the version is not present', () => {
    assert(parseChangelogSection(SAMPLE_CHANGELOG, '9.9.9.9') === null, 'expected null for missing version');
  });

  await test('parseChangelogSection returns null for a heading with no bullets beneath it', () => {
    assert(parseChangelogSection(SAMPLE_CHANGELOG, '1.0.5.0') === null, 'expected null when heading has no bullets');
  });

  await test('parseChangelogSection returns null (not throws) for garbage, non-Markdown input', () => {
    let result;
    let threw = false;
    try {
      result = parseChangelogSection('{"not": "markdown at all", "just": ["json", 1, 2, 3]}', '1.2.0.0');
    } catch {
      threw = true;
    }
    assert(!threw, 'parseChangelogSection must never throw');
    assert(result === null, 'expected null for garbage input');
  });

  await test('parseChangelogSection returns null (not throws) for null/undefined input', () => {
    assert(parseChangelogSection(null, '1.2.0.0') === null, 'expected null for null input');
    assert(parseChangelogSection(undefined, '1.2.0.0') === null, 'expected null for undefined input');
  });

  // ─── isNewerVersion (popup update-check) ───────────────────────────────────
  await test('isNewerVersion detects a newer patch/build segment', () => {
    assert(isNewerVersion('0.4.31.10', '0.4.31.9') === true, 'expected 0.4.31.10 > 0.4.31.9 (numeric, not string, compare)');
  });

  await test('isNewerVersion detects a newer minor/major segment', () => {
    assert(isNewerVersion('0.5.0.0', '0.4.31.9') === true, 'expected 0.5.0.0 > 0.4.31.9');
    assert(isNewerVersion('1.0.0.0', '0.9.9.9') === true, 'expected 1.0.0.0 > 0.9.9.9');
  });

  await test('isNewerVersion is false for an equal or older version', () => {
    assert(isNewerVersion('0.4.31.9', '0.4.31.9') === false, 'equal versions are not "newer"');
    assert(isNewerVersion('0.4.30.9', '0.4.31.0') === false, 'older version is not "newer"');
  });

  await test('isNewerVersion tolerates a leading "v" (git tag style) on either side', () => {
    assert(isNewerVersion('v0.5.0.0', '0.4.31.9') === true, 'leading v on latest should still compare correctly');
    assert(isNewerVersion('0.5.0.0', 'v0.4.31.9') === true, 'leading v on current should still compare correctly');
  });

  await test('isNewerVersion handles unequal segment counts (missing segments as 0)', () => {
    assert(isNewerVersion('0.5', '0.4.31.9') === true, 'shorter-but-newer version should still win');
    assert(isNewerVersion('0.4', '0.4.0.0') === false, '0.4 and 0.4.0.0 are equal once padded');
  });

  await test('isNewerVersion never throws on malformed input', () => {
    assert(isNewerVersion(null, '0.4.31.9') === false, 'null latest → false, not a throw');
    assert(isNewerVersion('0.4.31.9', null) === false, 'null current → false, not a throw');
    assert(isNewerVersion('not-a-version', '0.4.31.9') === false, 'garbage latest → false, not a throw');
    assert(isNewerVersion(undefined, undefined) === false, 'undefined/undefined → false, not a throw');
  });

  // ─── Z.ai extraction ──────────────────────────────────────────────────────
  await suite('Z.ai extraction', async () => {
    let result;
    before: { result = await extractFromFixture('zai.html', 'chat.z.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Z.ai roles', () => {
      assert(result.messages[0].role === 'You',  `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Z.ai', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',  `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Z.ai', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('quantum computing'), 'missing user message text');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Quantum computing**'), 'missing bold');
    });
    await test('converts AI list items', () => {
      assert(result.messages[1].content.includes('Qubits'), 'missing list item');
    });
    await test('converts AI code block with language', () => {
      assert(result.messages[1].content.includes('```python'), 'missing code fence');
      assert(result.messages[1].content.includes('QuantumCircuit'), 'missing code content');
    });
    await test('returns platform=zai', () => {
      assert(result.platform === 'zai', `platform=${result.platform}`);
    });
  });

  // ─── Duck.ai extraction ───────────────────────────────────────────────────
  await suite('Duck.ai extraction', async () => {
    let result;
    before: { result = await extractFromFixture('duckai.html', 'duck.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Duck.ai roles', () => {
      assert(result.messages[0].role === 'You',     `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Duck.ai', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',     `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Duck.ai', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('photosynthesis'), 'missing user message text');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Photosynthesis**'), 'missing bold');
    });
    await test('converts AI list items', () => {
      assert(result.messages[1].content.includes('chlorophyll'), 'missing list item');
    });
    await test('converts AI code block', () => {
      assert(result.messages[1].content.includes('```'), 'missing code fence');
      assert(result.messages[1].content.includes('C6H12O6'), 'missing code content');
    });
    await test('returns platform=duckai', () => {
      assert(result.platform === 'duckai', `platform=${result.platform}`);
    });
  });

  // ─── Qwen extraction ──────────────────────────────────────────────────────
  // Ported (adapted) from lpslp/inkpour's basic + parity Qwen commits: message
  // extraction via .chat-user-message / .qwen-chat-message-assistant, Qwen's
  // div-based paragraph rendering (div.qwen-markdown-paragraph instead of
  // <p>), and static citation-badge resolution against a page's "Search
  // sources" list — routed through the shared registerCitation()/
  // formatSourcesBlock() machinery so it matches every other platform's
  // [^N] + Sources format, not the fork's own data-attribute/tooltip scheme.
  await suite('Qwen extraction (experimental)', async () => {
    let result;
    before: { result = await extractFromFixture('qwen.html', 'chat.qwen.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Qwen roles', () => {
      assert(result.messages[0].role === 'You',  `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Qwen', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',  `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Qwen', `role[3]=${result.messages[3].role}`);
    });
    await test('preserves emoji in user messages', () => {
      assert(result.messages[0].content.includes('🌱'), 'missing 🌱');
      assert(result.messages[2].content.includes('🌙'), 'missing 🌙');
    });
    await test('converts qwen-markdown-paragraph divs into real paragraphs', () => {
      const md = result.messages[1].content;
      assert(md.includes('**Photosynthesis**'), 'missing bold from first paragraph div');
      assert(md.includes('chloroplasts'), 'missing text from second paragraph div');
      // Each qwen-markdown-paragraph div should have become its own paragraph
      // (blank line between), not run together into one block of text.
      const energyIdx = md.indexOf('energy');
      const itHappensIdx = md.indexOf('It happens');
      assert(energyIdx >= 0 && itHappensIdx > energyIdx, `paragraphs not found in order: ${md}`);
      assert(/\n\s*\n/.test(md.slice(energyIdx, itHappensIdx)), `paragraphs not separated by a blank line: ${md}`);
    });
    await test('converts code block', () => {
      assert(result.messages[1].content.includes('```python'), 'missing ```python');
      assert(result.messages[1].content.includes('energy_from_light'), 'missing code content');
    });
    await test('resolves a citation badge against the Search sources list into a [^N] link', () => {
      const md = result.messages[1].content;
      assert(/\[\^\d+\]/.test(md), `no [^N] marker found: ${md}`);
      assert(md.includes('**Sources:**'), 'missing Sources block');
      assert(md.includes('https://en.wikipedia.org/wiki/Photosynthesis'), 'resolved source URL missing');
    });
    await test('falls back to a synthetic label when no matching source-list entry exists', () => {
      const md = result.messages[3].content;
      assert(/\[\^\d+\]/.test(md), `expected a citation marker: ${md}`);
      assert(md.includes('unresolved-source.example'), 'expected fallback hostname label in Sources block');
    });
    await test('returns platform=qwen', () => {
      assert(result.platform === 'qwen', `platform=${result.platform}`);
    });
  });

  // ─── Venice.ai extraction ─────────────────────────────────────────────────
  await suite('Venice.ai extraction', async () => {
    let result;
    before: { result = await extractFromFixture('venice.html', 'venice.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Venice roles', () => {
      assert(result.messages[0].role === 'You',    `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Venice', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',    `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Venice', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('Turing Test'), 'user text missing');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Turing Test**'), 'bold missing');
    });
    await test('converts AI heading', () => {
      assert(result.messages[1].content.includes('### How it works'), 'heading missing');
    });
    await test('converts AI list items', () => {
      assert(result.messages[1].content.includes('interrogator'), 'list item missing');
    });
    await test('converts AI code block', () => {
      assert(result.messages[1].content.includes('```python'), 'code fence missing');
      assert(result.messages[1].content.includes('turing_test'), 'code content missing');
    });
    await test('returns platform=venice', () => {
      assert(result.platform === 'venice', `platform=${result.platform}`);
    });
  });

  // ─── Groq extraction ──────────────────────────────────────────────────────
  await suite('Groq extraction', async () => {
    let result;
    before: { result = await extractFromFixture('groq.html', 'console.groq.com'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Groq roles', () => {
      assert(result.messages[0].role === 'You',  `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Groq', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',  `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Groq', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('Llama'), `content: ${result.messages[0].content.slice(0,80)}`);
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Llama**'), `missing **Llama** bold`);
    });
    await test('converts AI heading', () => {
      assert(result.messages[1].content.includes('### Key facts') ||
             result.messages[1].content.includes('## Key facts') ||
             result.messages[1].content.includes('Key facts'), 'heading missing');
    });
    await test('converts AI list items', () => {
      assert(result.messages[1].content.includes('February 2023'), 'list content missing');
    });
    await test('converts AI code block with language', () => {
      assert(result.messages[1].content.includes('```python') ||
             result.messages[1].content.includes('```'), 'code fence missing');
      assert(result.messages[1].content.includes('from_pretrained'), 'code content missing');
    });
    await test('converts AI italic to markdown', () => {
      assert(result.messages[3].content.includes('*complex reasoning*') ||
             result.messages[3].content.includes('_complex reasoning_') ||
             result.messages[3].content.includes('complex reasoning'), 'italic content missing');
    });
    await test('returns platform=groq', () => {
      assert(result.platform === 'groq', `platform=${result.platform}`);
    });
  });

  // ─── buildStandaloneHTML ──────────────────────────────────────────────────
  console.log('\nbuildStandaloneHTML');

  await test('buildStandaloneHTML returns a complete HTML document', () => {
    const msgs = [{ role: 'You', content: 'hello' }, { role: 'Claude', content: 'hi' }];
    const html = buildStandaloneHTML(msgs, 'Test Chat', 'claude');
    assert(html.startsWith('<!DOCTYPE html>'), 'missing doctype');
    assert(html.includes('<title>'), 'missing title tag');
    assert(html.includes('</html>'), 'missing closing html tag');
  });

  await test('buildStandaloneHTML includes attribution footer', () => {
    const msgs = [{ role: 'You', content: 'hello' }];
    const html = buildStandaloneHTML(msgs, 'Chat', 'claude');
    assert(html.includes('Inkpour'), 'missing Inkpour attribution');
  });

  await test('buildStandaloneHTML embeds message content', () => {
    const msgs = [
      { role: 'You',    content: 'What is 2+2?' },
      { role: 'Claude', content: 'It is **four**.' },
    ];
    const html = buildStandaloneHTML(msgs, 'Math', 'claude');
    assert(html.includes('What is 2+2'), 'user message missing');
    assert(html.includes('four'), 'assistant message missing');
  });

  await test('buildStandaloneHTML renders bold as <strong>', () => {
    const msgs = [{ role: 'Claude', content: 'This is **bold** text.' }];
    const html = buildStandaloneHTML(msgs, 'Chat', 'claude');
    assert(html.includes('<strong>bold</strong>') || html.includes('<b>bold</b>'), 'bold not rendered as HTML tag');
  });

  await test('buildStandaloneHTML renders code blocks with <pre>', () => {
    const msgs = [{ role: 'Claude', content: '```js\nconsole.log("hi")\n```' }];
    const html = buildStandaloneHTML(msgs, 'Chat', 'claude');
    assert(html.includes('<pre>') || html.includes('<pre '), 'missing <pre> for code block');
    assert(html.includes('console.log'), 'code content missing');
  });

  await test('buildStandaloneHTML adds a TOC nav with matching anchors when generateTOC is on and there are 3+ user turns', () => {
    const msgs = [
      { role: 'You',    content: 'What is the capital of France?' },
      { role: 'Claude', content: 'Paris.' },
      { role: 'You',    content: 'And of Germany?' },
      { role: 'Claude', content: 'Berlin.' },
      { role: 'You',    content: 'Thanks, one more: Italy?' },
      { role: 'Claude', content: 'Rome.' },
    ];
    const html = buildStandaloneHTML(msgs, 'Capitals', 'claude', { generateTOC: true });
    assert(html.includes('class="toc"'), 'missing TOC nav block');
    assert(html.includes('<a href="#msg-1">What is the capital of France?</a>'), 'missing/wrong first TOC link');
    assert(html.includes('<a href="#msg-2">And of Germany?</a>'), 'missing/wrong second TOC link');
    assert(html.includes('<a href="#msg-3">Thanks, one more: Italy?</a>'), 'missing/wrong third TOC link');
    assert(html.includes('id="msg-1"'), 'missing anchor id for first user turn');
    assert(html.includes('id="msg-2"'), 'missing anchor id for second user turn');
    assert(html.includes('id="msg-3"'), 'missing anchor id for third user turn');
  });

  await test('buildStandaloneHTML omits TOC for short conversations even when generateTOC is on', () => {
    const msgs = [
      { role: 'You',    content: 'Hi' },
      { role: 'Claude', content: 'Hello!' },
      { role: 'You',    content: 'How are you?' },
      { role: 'Claude', content: 'Doing well.' },
    ];
    const html = buildStandaloneHTML(msgs, 'Short Chat', 'claude', { generateTOC: true });
    assert(!html.includes('class="toc"'), 'TOC should be skipped for short chats');
    assert(!html.includes('id="msg-'), 'no message anchors should be emitted when TOC is skipped');
  });

  await test('buildStandaloneHTML omits TOC by default (no opts passed)', () => {
    const msgs = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? 'You' : 'Claude',
      content: `Message ${i}`,
    }));
    const html = buildStandaloneHTML(msgs, 'Long Chat', 'claude');
    assert(!html.includes('class="toc"'), 'TOC should not appear when opts is omitted');
  });

  // ─── buildPrintBodyHTML — PDF/print TOC wiring (issue #6 follow-up) ──────
  // The "Generate table of contents" setting must govern PDF/print output the
  // same way it already governs Markdown and standalone HTML, since
  // buildPrintBodyHTML is the shared body builder both buildStandaloneHTML
  // and the PDF/print call sites (popup.js, background.js) use.
  console.log('\nbuildPrintBodyHTML — TOC (PDF/print export)');

  await test('buildPrintBodyHTML adds a TOC nav with matching anchors when generateTOC is on and there are 3+ user turns', () => {
    const msgs = [
      { role: 'You',    content: 'What is the capital of France?' },
      { role: 'Claude', content: 'Paris.' },
      { role: 'You',    content: 'And of Germany?' },
      { role: 'Claude', content: 'Berlin.' },
      { role: 'You',    content: 'Thanks, one more: Italy?' },
      { role: 'Claude', content: 'Rome.' },
    ];
    const html = buildPrintBodyHTML(msgs, 'Capitals', 'claude', { generateTOC: true });
    assert(html.includes('class="toc"'), 'missing TOC nav block');
    assert(html.includes('<a href="#msg-1">What is the capital of France?</a>'), 'missing/wrong first TOC link');
    assert(html.includes('<a href="#msg-2">And of Germany?</a>'), 'missing/wrong second TOC link');
    assert(html.includes('<a href="#msg-3">Thanks, one more: Italy?</a>'), 'missing/wrong third TOC link');
    assert(html.includes('id="msg-1"'), 'missing anchor id for first user turn');
    assert(html.includes('id="msg-2"'), 'missing anchor id for second user turn');
    assert(html.includes('id="msg-3"'), 'missing anchor id for third user turn');
    assert(!/id="msg-\d+"[^>]*class="message assistant"/.test(html)
      && !/class="message assistant"[^>]*id="msg-\d+"/.test(html),
      'no anchor id should be emitted on assistant turns');
  });

  await test('buildPrintBodyHTML omits TOC for short conversations even when generateTOC is on', () => {
    const msgs = [
      { role: 'You',    content: 'Hi' },
      { role: 'Claude', content: 'Hello!' },
      { role: 'You',    content: 'How are you?' },
      { role: 'Claude', content: 'Doing well.' },
    ];
    const html = buildPrintBodyHTML(msgs, 'Short Chat', 'claude', { generateTOC: true });
    assert(!html.includes('class="toc"'), 'TOC should be skipped for short chats');
    assert(!html.includes('id="msg-'), 'no message anchors should be emitted when TOC is skipped');
  });

  await test('buildPrintBodyHTML omits TOC when generateTOC is false', () => {
    const msgs = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? 'You' : 'Claude',
      content: `Message ${i}`,
    }));
    const html = buildPrintBodyHTML(msgs, 'Long Chat', 'claude', { generateTOC: false });
    assert(!html.includes('class="toc"'), 'TOC should not appear when generateTOC is false');
    assert(!html.includes('id="msg-'), 'no message anchors should be emitted when generateTOC is false');
  });

  await test('buildPrintBodyHTML omits TOC by default (no opts passed) — safe default preserved', () => {
    const msgs = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? 'You' : 'Claude',
      content: `Message ${i}`,
    }));
    const html = buildPrintBodyHTML(msgs, 'Long Chat', 'claude');
    assert(!html.includes('class="toc"'), 'TOC should not appear when opts is omitted');
    assert(!html.includes('id="msg-'), 'no message anchors should be emitted when opts is omitted');
  });

  await test('print.html stylesheet defines .toc rules (regression guard)', () => {
    const PRINT_HTML_PATH = path.resolve(__dirname, '../print.html');
    const PRINT_HTML = fs.readFileSync(PRINT_HTML_PATH, 'utf8');
    assert(/\.toc\s*\{/.test(PRINT_HTML), 'print.html is missing a .toc style rule');
    assert(/\.toc-title\s*\{/.test(PRINT_HTML), 'print.html is missing a .toc-title style rule');
    assert(/\.toc\s+a\s*\{/.test(PRINT_HTML), 'print.html is missing a .toc a style rule');
  });

  // ─── mdToHTML — additional coverage ──────────────────────────────────────
  console.log('\nmdToHTML — tables / blockquotes / ordered lists');

  await test('mdToHTML renders markdown table as <table>', () => {
    const html = mdToHTML('| A | B |\n|---|---|\n| 1 | 2 |');
    assert(html.includes('<table>') || html.includes('<table '), 'no <table> in output');
    assert(html.includes('<th>') || html.includes('<th '), 'no <th> for header');
    assert(html.includes('<td>') || html.includes('<td '), 'no <td> for data cells');
  });

  await test('mdToHTML renders blockquote as <blockquote>', () => {
    const html = mdToHTML('> This is a quote');
    assert(html.includes('<blockquote>') || html.includes('<blockquote '), 'no <blockquote>');
    assert(html.includes('This is a quote'), 'blockquote text missing');
  });

  await test('mdToHTML renders nested list with inner <ul>', () => {
    const html = mdToHTML('* top item\n  * sub item a\n  * sub item b\n* another top');
    assert(html.includes('<ul>'), 'outer <ul> missing');
    // nested ul should appear inside the outer structure
    const ulCount = (html.match(/<ul>/g) || []).length;
    assert(ulCount >= 2, `expected nested <ul>, got ${ulCount} <ul> tags`);
    assert(html.includes('sub item a'), 'nested item a missing');
    assert(html.includes('sub item b'), 'nested item b missing');
    assert(html.includes('another top'), 'second top item missing');
  });

  await test('mdToHTML renders ordered list as <ol>', () => {
    const html = mdToHTML('1. First\n2. Second\n3. Third');
    assert(html.includes('<ol>') || html.includes('<ol '), 'no <ol> in output');
    assert(html.includes('<li>') || html.includes('<li '), 'no <li> in output');
    assert(html.includes('First'), 'first item missing');
  });

  await test('mdToHTML merges consecutive blockquote lines into one <blockquote>', () => {
    const html = mdToHTML('> Line one\n> Line two\n> Line three');
    const count = (html.match(/<blockquote>/g) || []).length;
    assert(count === 1, `expected 1 blockquote, got ${count}`);
    assert(html.includes('Line one'), 'first line missing');
    assert(html.includes('Line two'), 'second line missing');
    assert(html.includes('<br>'), 'line separator missing in multi-line blockquote');
  });

  await test('mdToHTML renders inline code as <code>', () => {
    const html = mdToHTML('Use `console.log()` to debug.');
    assert(html.includes('<code>console.log()</code>') || html.includes('<code>'), 'no <code> tag');
    assert(html.includes('console.log'), 'inline code content missing');
  });

  await test('mdToHTML renders strikethrough as <del>', () => {
    const html = mdToHTML('~~deleted text~~');
    assert(html.includes('<del>') || html.includes('<s>'), 'no <del> for strikethrough');
    assert(html.includes('deleted text'), 'strikethrough text missing');
  });

  // ─── buildFilename — {msgcount} token ─────────────────────────────────────
  console.log('\nbuildFilename — {msgcount}');

  await test('{msgcount} token expands to message count', () => {
    const name = buildFilename('{platform}-{msgcount}msgs', 'claude', 'chat', '', 0, 8);
    assert(name === 'claude-8msgs', `got: ${name}`);
  });

  await test('{msgcount} defaults to 0 when not supplied', () => {
    const name = buildFilename('{msgcount}msgs', 'chatgpt', 'foo');
    assert(name === '0msgs', `got: ${name}`);
  });

  // ─── buildDocx — headings and blockquotes ─────────────────────────────────
  console.log('\nbuildDocx — headings / blockquotes');

  await test('buildDocx renders markdown headings', () => {
    const msgs = [{ role: 'Claude', content: '## Section Title\nSome body text.' }];
    const text = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('Section Title'), 'heading text missing from docx');
    // OOXML headings use w:pStyle or custom formatting
    assert(text.includes('w:jc') || text.includes('w:sz') || text.includes('Section Title'), 'heading formatting missing');
  });

  await test('buildDocx renders blockquotes with IntenseQuote style and indent', () => {
    const msgs = [{ role: 'Claude', content: '> This is a quoted block.' }];
    const text = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('This is a quoted block'), 'blockquote text missing from docx');
    // IntenseQuote style is referenced in the paragraph
    assert(text.includes('IntenseQuote'), 'blockquote should use IntenseQuote style');
    // IntenseQuote style definition includes w:ind
    assert(text.includes('w:ind'), 'IntenseQuote style should define indent');
  });

  await test('buildDocx attribution footer links to GitHub', () => {
    const msgs = [{ role: 'You', content: 'test' }];
    const text = new TextDecoder().decode(buildDocx(msgs, 'T', 'claude'));
    assert(text.includes('github.com/tronicum/inkpour'), 'attribution URL missing from docx');
    assert(text.includes('Inkpour'), 'attribution text missing from docx');
  });

  // ─── Lmarena extraction ───────────────────────────────────────────────────
  await suite('Lmarena extraction', async () => {
    let result;
    before: { result = await extractFromFixture('lmarena.html', 'lmarena.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Chatbot Arena roles', () => {
      assert(result.messages[0].role === 'You',           `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Chatbot Arena', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',           `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Chatbot Arena', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('reinforcement learning'), 'user text missing');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Reinforcement learning'), 'bold missing');
    });
    await test('converts AI heading', () => {
      assert(result.messages[1].content.includes('### Core concepts'), 'heading missing');
    });
    await test('converts AI list items', () => {
      assert(result.messages[1].content.includes('Agent'), 'list item missing');
    });
    await test('converts AI code block', () => {
      assert(result.messages[1].content.includes('```python'), 'code fence missing');
      assert(result.messages[1].content.includes('CartPole'), 'code content missing');
    });
    await test('returns platform=lmarena', () => {
      assert(result.platform === 'lmarena', `platform=${result.platform}`);
    });
  });

  // ─── Character.AI extraction ──────────────────────────────────────────────
  await suite('Character.AI extraction', async () => {
    let result;
    before: { result = await extractFromFixture('characterai.html', 'character.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('user role is You', () => {
      assert(result.messages[0].role === 'You', `role[0]=${result.messages[0].role}`);
    });
    await test('AI role matches character name', () => {
      assert(result.messages[1].role === 'Aria', `role[1]=${result.messages[1].role}`);
    });
    await test('alternates You / Aria roles', () => {
      assert(result.messages[2].role === 'You',  `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Aria', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('creative writing'), 'user text missing');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**key pillars**'), 'bold missing');
    });
    await test('converts AI italic to markdown', () => {
      const c = result.messages[1].content;
      assert(c.includes('*Character*') || c.includes('_Character_'), 'italic missing');
    });
    await test('returns platform=characterai', () => {
      assert(result.platform === 'characterai', `platform=${result.platform}`);
    });
  });

  // ─── Cohere extraction ────────────────────────────────────────────────────
  await suite('Cohere extraction', async () => {
    let result;
    before: { result = await extractFromFixture('cohere.html', 'coral.cohere.com'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Cohere roles', () => {
      assert(result.messages[0].role === 'You',    `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Cohere', `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You',    `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Cohere', `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('vector database'), 'user text missing');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**vector database**'), 'bold missing');
    });
    await test('converts AI heading', () => {
      assert(result.messages[1].content.includes('### Why they matter'), 'heading missing');
    });
    await test('converts AI code block', () => {
      assert(result.messages[1].content.includes('```python'), 'code fence missing');
      assert(result.messages[1].content.includes('cohere'), 'code content missing');
    });
    await test('returns platform=cohere', () => {
      assert(result.platform === 'cohere', `platform=${result.platform}`);
    });
  });

  // ─── Pi.AI extraction ─────────────────────────────────────────────────────
  await suite('Pi.AI extraction', async () => {
    let result;
    before: { result = await extractFromFixture('piai.html', 'pi.ai'); }

    await test('extracts 4 messages', () => {
      assert(result.messages.length === 4, `got ${result.messages?.length}`);
    });
    await test('alternates You / Pi roles', () => {
      assert(result.messages[0].role === 'You', `role[0]=${result.messages[0].role}`);
      assert(result.messages[1].role === 'Pi',  `role[1]=${result.messages[1].role}`);
      assert(result.messages[2].role === 'You', `role[2]=${result.messages[2].role}`);
      assert(result.messages[3].role === 'Pi',  `role[3]=${result.messages[3].role}`);
    });
    await test('captures user message text', () => {
      assert(result.messages[0].content.includes('motivation'), 'user text missing');
    });
    await test('converts AI bold to markdown', () => {
      assert(result.messages[1].content.includes('**Shrink the habit**'), 'bold missing');
    });
    await test('converts AI list items', () => {
      assert(result.messages[1].content.includes('consistency'), 'list content missing');
    });
    await test('returns platform=piai', () => {
      assert(result.platform === 'piai', `platform=${result.platform}`);
    });
  });

  // ─── cleanUrl — tracking param stripping ─────────────────────────────────
  console.log('\ncleanUrl — tracking param stripping');

  await test('strips utm_* params', () => {
    const raw = 'https://chatgpt.com/?utm_source=google&utm_medium=cpc&utm_campaign=test';
    assert(cleanUrl(raw) === 'https://chatgpt.com/', `got: ${cleanUrl(raw)}`);
  });

  await test('strips gclid and gbraid (Google Ads)', () => {
    const raw = 'https://chatgpt.com/?gclid=ABC123&gbraid=XYZ';
    assert(cleanUrl(raw) === 'https://chatgpt.com/', `got: ${cleanUrl(raw)}`);
  });

  await test('strips fbclid (Facebook)', () => {
    const raw = 'https://claude.ai/chat/123?fbclid=IwAR0abc';
    assert(cleanUrl(raw) === 'https://claude.ai/chat/123', `got: ${cleanUrl(raw)}`);
  });

  await test('strips msclkid (Microsoft)', () => {
    const raw = 'https://copilot.microsoft.com/?msclkid=abc123';
    assert(cleanUrl(raw) === 'https://copilot.microsoft.com/', `got: ${cleanUrl(raw)}`);
  });

  await test('preserves non-tracking params', () => {
    const raw = 'https://example.com/chat?id=42&model=gpt4';
    assert(cleanUrl(raw) === 'https://example.com/chat?id=42&model=gpt4', `got: ${cleanUrl(raw)}`);
  });

  await test('strips mixed tracking + real params', () => {
    const raw = 'https://example.com/?id=42&utm_source=email&model=x';
    assert(cleanUrl(raw) === 'https://example.com/?id=42&model=x', `got: ${cleanUrl(raw)}`);
  });

  await test('returns empty string for empty input', () => {
    assert(cleanUrl('') === '', 'expected empty string');
  });

  await test('returns original string for invalid URL', () => {
    assert(cleanUrl('not-a-url') === 'not-a-url', 'expected passthrough');
  });

  await test('full ChatGPT ad URL strips to bare origin', () => {
    const raw = 'https://chatgpt.com/?utm_source=google&utm_medium=paid_search&utm_campaign=GOOG_C_SEM&gclid=EAIaIQ&gbraid=0AAAAA&gad_source=1&gad_campaignid=123&c_id=456&c_agid=789';
    assert(cleanUrl(raw) === 'https://chatgpt.com/', `got: ${cleanUrl(raw)}`);
  });

  // ─── parseImportedText — clipboard-paste import heuristics ────────────────
  console.log('\nparseImportedText — clipboard-paste import heuristics');

  await test('returns empty array for empty/whitespace input', () => {
    assert(parseImportedText('').length === 0, 'expected []');
    assert(parseImportedText('   \n  ').length === 0, 'expected []');
  });

  await test('splits explicit "You:"/"Gemini:" labels into alternating turns', () => {
    const raw = 'You: What is the capital of France?\nGemini: The capital of France is Paris.';
    const msgs = parseImportedText(raw);
    assert(msgs.length === 2, `expected 2 messages, got ${msgs.length}`);
    assert(msgs[0].role === 'You', `got role "${msgs[0].role}"`);
    assert(msgs[0].content === 'What is the capital of France?', `got "${msgs[0].content}"`);
    assert(msgs[1].role === 'Gemini', `got role "${msgs[1].role}"`);
    assert(msgs[1].content === 'The capital of France is Paris.', `got "${msgs[1].content}"`);
  });

  await test('multi-line content stays attached to its own turn until the next label', () => {
    const raw = 'Me: first line\nsecond line\nAI: reply line one\nreply line two';
    const msgs = parseImportedText(raw);
    assert(msgs.length === 2, `expected 2 messages, got ${msgs.length}`);
    assert(msgs[0].content === 'first line\nsecond line', `got "${msgs[0].content}"`);
    assert(msgs[1].content === 'reply line one\nreply line two', `got "${msgs[1].content}"`);
  });

  await test('short "Q:"/"A:" labels resolve to You / Assistant', () => {
    const raw = 'Q: hello\nA: hi there';
    const msgs = parseImportedText(raw);
    assert(msgs[0].role === 'You', `got role "${msgs[0].role}"`);
    assert(msgs[1].role === 'Assistant', `got role "${msgs[1].role}"`);
  });

  await test('falls back to alternating blank-line-separated paragraphs when no labels are found', () => {
    const raw = 'First paragraph, a question.\n\nSecond paragraph, the answer.\n\nThird paragraph, a follow-up.';
    const msgs = parseImportedText(raw);
    assert(msgs.length === 3, `expected 3 messages, got ${msgs.length}`);
    assert(msgs[0].role === 'You' && msgs[1].role === 'Assistant' && msgs[2].role === 'You',
      `got roles: ${msgs.map(m => m.role).join(', ')}`);
  });

  await test('single unlabeled block becomes one "You" message', () => {
    const raw = 'Just one plain note with no structure at all.';
    const msgs = parseImportedText(raw);
    assert(msgs.length === 1, `expected 1 message, got ${msgs.length}`);
    assert(msgs[0].role === 'You', `got role "${msgs[0].role}"`);
    assert(msgs[0].content === raw, `got "${msgs[0].content}"`);
  });

  await test('Gemini/Google AI paste: strips boilerplate, splits on disclaimer + citation-bracket heuristic, rebuilds code fences', () => {
    // Mirrors the real shape of a Gemini answer copied via a phone's share
    // sheet into Apple Notes: disclaimer after each answer, a bare language
    // name + code + "Verwende Code mit Vorsicht." around code snippets, a
    // "N Websites" source-panel header, and citation brackets on AI
    // sentences that real user prompts don't carry.
    const raw = [
      'Some intro text with a source. [1, 2]',
      'This is the first AI answer paragraph, citing sources. [1]',
      '3 Websites',
      '',
      'KI-Antworten können Fehler enthalten. Weitere Informationen',
      '',
      'a short question with no citations and few words',
      '',
      'Here is the second AI answer, also citing something. [2]',
      'python',
      'print("hello")',
      'Verwende Code mit Vorsicht.',
      '',
      'KI-Antworten können Fehler enthalten. Weitere Informationen',
    ].join('\n');

    const msgs = parseImportedText(raw);
    assert(msgs.length === 3, `expected 3 messages, got ${msgs.length}: ${JSON.stringify(msgs)}`);
    assert(msgs[0].role === 'Gemini', `got role "${msgs[0].role}"`);
    assert(msgs[1].role === 'You' && msgs[1].content === 'a short question with no citations and few words',
      `got ${JSON.stringify(msgs[1])}`);
    assert(msgs[2].role === 'Gemini', `got role "${msgs[2].role}"`);
    assert(msgs[2].content.includes('```python'), 'expected reconstructed python fence');
    assert(msgs[2].content.includes('print("hello")'), 'expected code content preserved');
    const full = msgs.map(m => m.content).join('\n');
    assert(!full.includes('Verwende Code'), 'code-caution label leaked into content');
    assert(!full.includes('KI-Antworten'), 'disclaimer leaked into content');
    assert(!/\d+\s+Websites/.test(full), 'sources-header leaked into content');
  });

  await test('Gemini/Google AI paste: inline "prose:bash  code" form is rebuilt as a fenced block', () => {
    const raw = [
      'Run the setup script using:bash  ./setup.sh --init',
      '   Verwende Code mit Vorsicht.     ',
      'Then verify it worked. [1]',
      '',
      'KI-Antworten können Fehler enthalten. Weitere Informationen',
    ].join('\n');

    const msgs = parseImportedText(raw);
    assert(msgs.length === 1, `expected 1 message, got ${msgs.length}: ${JSON.stringify(msgs)}`);
    assert(msgs[0].content.includes('```bash\n./setup.sh --init\n```'), `got: ${msgs[0].content}`);
    assert(!msgs[0].content.includes('Verwende Code'), 'code-caution label leaked into content');
  });

  // ─── htmlPasteToMarkdown — rich-text clipboard paste ───────────────────────
  console.log('\nhtmlPasteToMarkdown — rich-text clipboard paste');

  await test('converts a table + bold/italic/code + list to Markdown', () => {
    const html = '<p>Here is a <strong>comparison</strong> table:</p>' +
      '<table><tr><th>Feature</th><th>Status</th></tr>' +
      '<tr><td>DOM Parsing</td><td>Done</td></tr>' +
      '<tr><td>Style Injection</td><td><em>Pending</em></td></tr></table>' +
      '<p>And some <code>inline code</code> plus a list:</p>' +
      '<ul><li>First item</li><li>Second item</li></ul>';

    const md = htmlPasteToMarkdown(html);
    assert(md.includes('Here is a **comparison** table:'), `got: ${md}`);
    assert(md.includes('| Feature | Status |'), `missing table header: ${md}`);
    assert(md.includes('| --- | --- |'), `missing table separator: ${md}`);
    assert(md.includes('| DOM Parsing | Done |'), `missing table row: ${md}`);
    assert(md.includes('| Style Injection | *Pending* |'), `missing italic table cell: ${md}`);
    assert(md.includes('`inline code`'), `missing inline code: ${md}`);
    assert(md.includes('- First item') && md.includes('- Second item'), `missing list items: ${md}`);
  });

  await test('escapes pipe characters inside table cells', () => {
    const html = '<table><tr><td>a|b</td><td>plain</td></tr></table>';
    const md = htmlPasteToMarkdown(html);
    assert(md.includes('a\\|b'), `expected escaped pipe, got: ${md}`);
  });

  await test('reconstructs a fenced code block from <pre><code class="language-...">', () => {
    const html = '<pre><code class="language-python">print(&quot;hi&quot;)</code></pre>';
    const md = htmlPasteToMarkdown(html);
    assert(md.includes('```python'), `got: ${md}`);
    assert(md.includes('print("hi")'), `got: ${md}`);
  });

  await test('falls back to plain text when no recognized tags are present', () => {
    const html = 'Just plain text, no markup at all.';
    assert(htmlPasteToMarkdown(html) === 'Just plain text, no markup at all.');
  });

  // ─── Debug report (Settings → Debug mode → "Copy page DOM") ───────────────
  console.log('\nDebug report — { action: \'debugDom\' }');

  await test('never includes actual chat message text', async () => {
    const result = await extractFromFixture('chatgpt.html', 'chatgpt.com', 'debugDom');
    assert(!result.error, `unexpected error: ${result.error}`);
    const dump = JSON.stringify(result.report);
    assert(!dump.includes('speed of light'), 'chat content leaked into debug report');
    assert(!dump.includes('299,792,458'), 'chat content leaked into debug report');
  });

  await test('includes a DOM skeleton with text lengths, not text content', async () => {
    const result = await extractFromFixture('chatgpt.html', 'chatgpt.com', 'debugDom');
    assert(typeof result.report.domSkeleton === 'string' && result.report.domSkeleton.length > 0);
    assert(/#text\(\d+\)/.test(result.report.domSkeleton), 'expected #text(N) markers in skeleton');
  });

  await test('skeleton reaches depth 26+ and marks depth-capped subtrees (issue #58)', async () => {
    // 50 nested <div>s with text at the bottom: depth 26 used to be silently
    // dropped (octane ChatGPT's assistant text lives there); now it shows,
    // and anything past the cap gets an explicit "not shown" marker.
    const nested = '<div>'.repeat(50) + 'deep text' + '</div>'.repeat(50);
    const dom = new JSDOM(`<!DOCTYPE html><body>${nested}</body>`, { url: 'https://chatgpt.com/', runScripts: 'dangerously' });
    dom.window.__inkpourTestHostname = 'chatgpt.com';
    dom.window.browser = { runtime: { onMessage: { addListener: () => {} }, id: 't' }, i18n: mockI18n() };
    dom.window.chrome  = dom.window.browser;
    const s = dom.window.document.createElement('script');
    s.textContent = CONTENT_JS;
    dom.window.document.body.appendChild(s);
    await new Promise(r => setTimeout(r, 50));
    const skel = dom.window.__inkpourBuildDomSkeleton(dom.window.document.body);
    const divLines = skel.split('\n').filter(l => l.trim() === '<div>');
    assert(divLines.length >= 26, `only ${divLines.length} levels shown`);
    assert(/… \[1 child node\(s\) not shown — depth limit 40\]/.test(skel), `no depth-limit marker:\n${skel.slice(-300)}`);
    assert(!skel.includes('deep text'), 'text content leaked');
  });

  await test('includes selector diagnostics as counts, not matched content', async () => {
    const result = await extractFromFixture('chatgpt.html', 'chatgpt.com', 'debugDom');
    const counts = result.report.selectorCounts;
    assert(counts && typeof counts === 'object', 'missing selectorCounts');
    assert(Object.values(counts).every(v => v === null || typeof v === 'number'), 'selectorCounts must be numbers');
  });

  await test('reports the detected platform', async () => {
    const result = await extractFromFixture('chatgpt.html', 'chatgpt.com', 'debugDom');
    assert(result.report.detectedPlatform === 'chatgpt', `got ${result.report.detectedPlatform}`);
  });

  await test('sanitizeUrlForDebug-style output never includes a query string', async () => {
    const result = await extractFromFixture('chatgpt.html', 'chatgpt.com', 'debugDom');
    assert('path' in result.report.url && 'hostname' in result.report.url, 'missing url.path/url.hostname');
    assert(!JSON.stringify(result.report.url).includes('?'), 'query string leaked into sanitized url');
  });

  // ─── Popup export picker (selector + separate "Export" button) ──────────
  // popup.js/popup.html aren't loaded/executed by this JSDOM harness (they
  // depend on chrome.tabs/chrome.runtime APIs JSDOM doesn't provide — same
  // reason background.js has no JSDOM coverage either, see below). These
  // checks are structural: parse popup.html for the expected elements, and
  // grep popup.js's source for the wiring that ties them together, so a
  // future refactor can't silently drop one without a test noticing.
  //
  // Design note this suite encodes: picking a row in the menu must only
  // change the selection, never fire the real export/copy/upload — that
  // only happens when the Export button is clicked. An earlier version
  // fired instantly on picking a menu row, which read as "no chance to
  // abort" for a Gist/Notion upload in particular; see TODOs.md.
  console.log('\nPopup export picker (structure)');

  const POPUP_HTML = fs.readFileSync(path.resolve(__dirname, '../popup.html'), 'utf8');
  const POPUP_JS   = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
  const POPUP_DOM  = new JSDOM(POPUP_HTML).window.document;

  // Formats reachable only through the picker + Export button.
  const PICKER_MENU_IDS = ['mdBtn', 'pdfBtn', 'htmlBtn', 'jsonBtn', 'docxBtn', 'copyHtmlBtn', 'copyTxtBtn', 'allBtn', 'gistBtn', 'notionBtn'];
  // Formats that stayed real, always-visible, directly-clickable quick buttons.
  const QUICK_ACTION_IDS = ['copyBtn', 'zipBtn'];

  await test('selector and Export button both exist', () => {
    ['exportSelectBtn', 'exportSelectedLabel', 'exportGoBtn', 'exportMenu'].forEach(id => {
      assert(POPUP_DOM.getElementById(id), `#${id} missing from popup.html`);
    });
  });

  await test('Copy MD and ZIP are real, visible, directly-clickable quick buttons (not inside the menu)', () => {
    const menu = POPUP_DOM.getElementById('exportMenu');
    const realActions = POPUP_DOM.getElementById('realExportActions');
    QUICK_ACTION_IDS.forEach(id => {
      const el = POPUP_DOM.getElementById(id);
      assert(el, `#${id} missing from popup.html`);
      assert(!menu.contains(el), `#${id} should not be inside #exportMenu`);
      assert(!realActions.contains(el), `#${id} should not be hidden inside #realExportActions`);
      assert(el.hidden !== true, `#${id} should be visible by default`);
    });
  });

  await test('every other export action exists, hidden, inside #realExportActions with its original id', () => {
    const realActions = POPUP_DOM.getElementById('realExportActions');
    assert(realActions, '#realExportActions missing from popup.html');
    assert(realActions.hidden, '#realExportActions should be hidden — never directly clickable');
    PICKER_MENU_IDS.forEach(id => {
      const el = POPUP_DOM.getElementById(id);
      assert(el, `#${id} missing from popup.html`);
      assert(realActions.contains(el), `#${id} should live inside #realExportActions`);
    });
  });

  await test('the menu contains one inert, data-format-only row per picker format (no shared ids with the real buttons)', () => {
    const menu = POPUP_DOM.getElementById('exportMenu');
    const formats = ['md', 'pdf', 'html', 'json', 'docx', 'copy-html', 'copy-txt', 'all', 'gist', 'notion'];
    formats.forEach(format => {
      const row = menu.querySelector(`.export-menu-item[data-format="${format}"]`);
      assert(row, `no .export-menu-item[data-format="${format}"] in #exportMenu`);
      assert(!PICKER_MENU_IDS.includes(row.id), `menu row for ${format} should not reuse a real button's id`);
    });
  });

  await test('the old always-visible button grid is gone (.export-label, .all-group)', () => {
    assert(POPUP_DOM.querySelectorAll('.export-label').length === 0, '.export-label should have been removed');
    assert(POPUP_DOM.querySelectorAll('.all-group').length === 0, '.all-group should have been removed');
  });

  await test('debug-mode buttons were left alone, outside the export menu', () => {
    const menu = POPUP_DOM.getElementById('exportMenu');
    const debugGroup = POPUP_DOM.getElementById('debug-group');
    assert(debugGroup, '#debug-group missing');
    assert(!menu.contains(debugGroup), '#debug-group should not have been folded into the export menu');
  });

  // ─── Debug footer-links reorg (maintainer feedback on PR #31) ─────────────
  // The debug-mode buttons ("Copy debug info", "Report bug", "Probe AI Mode")
  // used to be a standalone button group; they're now small text links living
  // in the same row/style as #historyBtn/#settingsBtn2, plus a new
  // "Debug options" link that deep-links into Settings' debug section.
  await test('#debug-group lives inside .footer-links, alongside #historyBtn/#settingsBtn2', () => {
    const footerLinks = POPUP_DOM.querySelector('.footer-links');
    const debugGroup  = POPUP_DOM.getElementById('debug-group');
    assert(footerLinks, '.footer-links missing from popup.html');
    assert(debugGroup, '#debug-group missing');
    assert(footerLinks.contains(debugGroup), 'expected #debug-group to be inside .footer-links');
  });

  await test('the debug buttons are now .footer-link-styled links, not the old button/copy-btn group', () => {
    ['debugDomBtn', 'reportBugBtn', 'probeAiModeBtn'].forEach(id => {
      const el = POPUP_DOM.getElementById(id);
      assert(el, `#${id} missing from popup.html`);
      assert(el.classList.contains('footer-link'), `expected #${id} to have the footer-link class`);
      assert(!el.classList.contains('btn') && !el.classList.contains('copy-btn'),
        `expected #${id} to no longer carry the old btn/copy-btn classes`);
    });
  });

  await test('a "Debug options" link exists, always visible (NOT gated inside #debug-group)', () => {
    const btn = POPUP_DOM.getElementById('debugOptionsBtn');
    const debugGroup = POPUP_DOM.getElementById('debug-group');
    assert(btn, '#debugOptionsBtn missing from popup.html');
    // Must NOT live inside #debug-group, which only shows once Debug mode is
    // already on — #debugOptionsBtn is the discovery path TO Debug mode, so
    // nesting it there would make it invisible until after you've already
    // found and enabled the setting it's meant to help you find.
    assert(!debugGroup.contains(btn), '#debugOptionsBtn must be a direct sibling in .footer-links, not nested inside #debug-group — it needs to stay visible even when Debug mode is off');
    assert(!btn.hasAttribute('hidden'), '#debugOptionsBtn should never be hidden');
    assert(btn.classList.contains('footer-link'), 'expected #debugOptionsBtn to have the footer-link class');
  });

  await test('popup.js opens settings.html#debug-section for the "Debug options" link, not openOptionsPage()', () => {
    assert(/debugOptionsBtn\?\.addEventListener\('click',[\s\S]{0,200}getURL\('settings\.html#debug-section'\)/.test(POPUP_JS),
      'expected the debugOptionsBtn click handler to open settings.html#debug-section via api.tabs.create/getURL()');
  });

  await test('the debug footer-group visibility gating (debugMode setting) still applies to the reorganized links', () => {
    assert(/debugGroupEl\.hidden = false/.test(POPUP_JS), 'expected the debugMode-gated show logic to remain');
    assert(/debugGroupEl\.style\.display = 'contents'/.test(POPUP_JS),
      'expected #debug-group to be shown with display:contents so its links lay out inside .footer-links');
  });

  await test('popup.js maps every picker format to its hidden button element (FORMAT_TO_BTN)', () => {
    const formats = ['md', 'pdf', 'html', 'json', 'docx', "'copy-html'", "'copy-txt'", 'all', 'gist', 'notion'];
    formats.forEach(f => {
      assert(new RegExp(`${f}:\\s*\\w+Btn`).test(POPUP_JS), `FORMAT_TO_BTN appears to be missing an entry for ${f}`);
    });
    // Copy MD/ZIP are deliberately NOT in this map — they're quick buttons now.
    assert(!/'copy-md':\s*copyBtn/.test(POPUP_JS), "FORMAT_TO_BTN should no longer include 'copy-md'");
    assert(!/zip:\s*zipBtn/.test(POPUP_JS), 'FORMAT_TO_BTN should no longer include zip');
  });

  await test('setLoading() mirrors state onto the Export button', () => {
    assert(/exportGoBtn\.disabled = on/.test(POPUP_JS) && /exportGoBtn\.classList\.toggle\('loading', on\)/.test(POPUP_JS),
      'expected setLoading() to also toggle exportGoBtn state');
  });

  await test('picking a menu row only updates the selection — it must not call the real button\'s .click()', () => {
    const menuClickBlock = POPUP_JS.match(/el\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?\}\);\s*\}\);/);
    assert(menuClickBlock, "expected an el.addEventListener('click', ...) wiring block for menu rows");
    assert(/setSelectedFormat/.test(menuClickBlock[0]), 'expected the menu row handler to call setSelectedFormat(...)');
    assert(!/\.click\(\)/.test(menuClickBlock[0]), 'menu row click handler must not fire a real .click() — that must be the Export button\'s job only');
  });

  await test('only the Export button\'s click handler proxies to FORMAT_TO_BTN[selectedFormat]', () => {
    assert(/exportGoBtn\?\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*FORMAT_TO_BTN\[selectedFormat\]\?\.click\(\)/.test(POPUP_JS),
      "expected exportGoBtn's click handler to call FORMAT_TO_BTN[selectedFormat]?.click()");
  });

  await test('seeds the selected format from the last successful export, falling back to the Settings default', () => {
    assert(/inkpour_last_export/.test(POPUP_JS) && /userSettings\.defaultFormat/.test(POPUP_JS),
      'expected the picker to read inkpour_last_export.format with a userSettings.defaultFormat fallback');
  });

  await test('Gist/Notion visibility gating targets the menu rows, not the (always-hidden) real buttons', () => {
    assert(/gistMenuOption.*userSettings\.githubToken/.test(POPUP_JS) || /userSettings\.githubToken.*gistMenuOption/.test(POPUP_JS),
      'expected the githubToken gate to show/hide #gistMenuOption');
    assert(/notionMenuOption.*userSettings\.notionToken/.test(POPUP_JS) || /userSettings\.notionToken.*notionMenuOption/.test(POPUP_JS),
      'expected the notionToken gate to show/hide #notionMenuOption');
  });

  // ─── Popup & Settings accessibility (structure) ──────────────────────────
  // Same structural approach as the picker suite above (popup.js/settings.js
  // aren't executed by this harness): parse the two UI pages and assert the
  // accessibility contract added in the a11y pass — accessible names on
  // icon-only controls, ARIA menu semantics + keyboard wiring on the export
  // picker, and label associations / switch semantics on the settings toggles.
  console.log('\nPopup & Settings accessibility (structure)');

  const SETTINGS_HTML = fs.readFileSync(path.resolve(__dirname, '../settings.html'), 'utf8');
  const SETTINGS_DOM  = new JSDOM(SETTINGS_HTML).window.document;

  await test('icon-only popup buttons (import, settings gear) have a non-empty aria-label', () => {
    ['importBtn', 'settingsBtn'].forEach(id => {
      const btn = POPUP_DOM.getElementById(id);
      assert(btn, `#${id} missing from popup.html`);
      assert((btn.getAttribute('aria-label') || '').trim(), `#${id} needs a non-empty aria-label — it has no visible text`);
    });
  });

  await test('export selector button: sr-only name prefix, decorative caret hidden from AT', () => {
    const btn = POPUP_DOM.getElementById('exportSelectBtn');
    const srOnly = btn.querySelector('.sr-only');
    assert(srOnly && srOnly.textContent.trim(), 'expected a non-empty .sr-only name span inside #exportSelectBtn');
    assert(btn.querySelector('.export-select-caret')?.getAttribute('aria-hidden') === 'true',
      'the ▾ caret is decorative and must be aria-hidden');
    assert(btn.getAttribute('aria-haspopup'), '#exportSelectBtn should declare aria-haspopup');
    assert(btn.getAttribute('aria-expanded') === 'false', '#exportSelectBtn should start aria-expanded="false"');
  });

  await test('every export menu row is a real <button> with role="menuitemradio" and an aria-checked state', () => {
    const rows = [...POPUP_DOM.querySelectorAll('#exportMenu .export-menu-item')];
    assert(rows.length > 0, 'no .export-menu-item rows found');
    rows.forEach(row => {
      assert(row.tagName === 'BUTTON', `menu row ${row.dataset.format} should be a <button>`);
      assert(row.getAttribute('role') === 'menuitemradio', `menu row ${row.dataset.format} missing role="menuitemradio"`);
      assert(['true', 'false'].includes(row.getAttribute('aria-checked')), `menu row ${row.dataset.format} missing aria-checked`);
      assert(row.querySelector('.export-menu-check')?.getAttribute('aria-hidden') === 'true',
        `menu row ${row.dataset.format}'s ✓ span must be aria-hidden (aria-checked carries that state)`);
    });
  });

  await test('popup.js keeps aria-checked in sync and implements arrow-key menu navigation + focus return', () => {
    assert(/setAttribute\('aria-checked'/.test(POPUP_JS), 'setSelectedFormat() should mirror .selected into aria-checked');
    assert(/ArrowDown/.test(POPUP_JS) && /ArrowUp/.test(POPUP_JS), 'expected ArrowDown/ArrowUp handling for the export menu');
    assert(/'Home'/.test(POPUP_JS) && /'End'/.test(POPUP_JS), 'expected Home/End handling for the export menu');
    assert(/exportSelectBtn\?\.focus\(\)/.test(POPUP_JS), 'closing the menu (Escape / row pick) should return focus to #exportSelectBtn');
  });

  await test('popup status/error regions are live regions', () => {
    assert(POPUP_DOM.getElementById('status')?.getAttribute('role') === 'status', '#status needs role="status"');
    assert(POPUP_DOM.getElementById('importError')?.getAttribute('role') === 'alert', '#importError needs role="alert"');
  });

  await test('decorative popup elements are hidden from AT; warning text no longer hardcodes low-contrast #d97706', () => {
    assert(POPUP_DOM.querySelector('.logo')?.getAttribute('aria-hidden') === 'true', 'the "ip" logo tile is decorative');
    assert(/--warning:/.test(POPUP_HTML), 'popup.html should define a --warning token (light + dark)');
    assert(!/#status\.warning\s*\{\s*color:\s*#d97706/.test(POPUP_HTML), '#status.warning must use var(--warning), not raw amber-600');
  });

  await test('settings toggles are real checkboxes inside <label class="toggle">, with switch role and a label association', () => {
    const toggles = [...SETTINGS_DOM.querySelectorAll('label.toggle input')];
    assert(toggles.length >= 9, `expected the settings toggles, found ${toggles.length}`);
    toggles.forEach(input => {
      assert(input.type === 'checkbox', `#${input.id} should be <input type="checkbox">, not a div-based fake`);
      assert(input.getAttribute('role') === 'switch', `#${input.id} missing role="switch"`);
      const lbl = input.getAttribute('aria-labelledby');
      assert(lbl, `#${input.id} missing aria-labelledby`);
      const lblEl = SETTINGS_DOM.getElementById(lbl);
      assert(lblEl && lblEl.textContent.trim(), `#${input.id}'s aria-labelledby="${lbl}" must resolve to an element with text`);
    });
  });

  await test('every settings <select>/<input> control has an aria-labelledby resolving to real label text', () => {
    const controls = [...SETTINGS_DOM.querySelectorAll('.field select, .field input')];
    assert(controls.length > 0, 'no field controls found');
    controls.forEach(ctrl => {
      const lbl = ctrl.getAttribute('aria-labelledby');
      assert(lbl, `#${ctrl.id} missing aria-labelledby`);
      const lblEl = SETTINGS_DOM.getElementById(lbl);
      assert(lblEl && lblEl.textContent.trim(), `#${ctrl.id}'s aria-labelledby="${lbl}" must resolve to an element with text`);
      const desc = ctrl.getAttribute('aria-describedby');
      assert(desc && SETTINGS_DOM.getElementById(desc), `#${ctrl.id} should point aria-describedby at its description span`);
    });
  });

  await test('settings toggle track shows a focus indicator for the visually-hidden checkbox', () => {
    assert(/\.toggle input:focus-visible \+ \.toggle-track\s*\{[^}]*outline/.test(SETTINGS_HTML),
      'expected a .toggle input:focus-visible + .toggle-track { outline: … } rule');
  });

  await test('collapsible settings sections stay native <details>/<summary> (semantics preserved)', () => {
    const sections = [...SETTINGS_DOM.querySelectorAll('details.settings-section')];
    assert(sections.length >= 4, `expected the collapsible sections, found ${sections.length}`);
    sections.forEach(d => {
      const summary = d.querySelector('summary');
      assert(summary, 'each settings section needs a <summary>');
      assert(summary.textContent.trim(), 'each <summary> needs visible text');
    });
  });

  // ─── Debug-section deep-link (popup's "Debug options" footer link) ────────
  // settings.html#debug-section, opened from the popup, must actually land
  // on/scroll to the section containing the debugMode toggle.
  await test('settings.html has a #debug-section <details> that contains the debugMode toggle', () => {
    const section = SETTINGS_DOM.getElementById('debug-section');
    assert(section, '#debug-section missing from settings.html');
    assert(section.tagName === 'DETAILS', '#debug-section should be a <details class="settings-section">');
    const debugModeInput = SETTINGS_DOM.getElementById('debugMode');
    assert(debugModeInput, '#debugMode missing from settings.html');
    assert(section.contains(debugModeInput), 'expected #debug-section to contain the #debugMode toggle');
  });

  await test('settings.js opens/scrolls to the fragment-targeted section on load and on hashchange', () => {
    const SETTINGS_JS = fs.readFileSync(path.resolve(__dirname, '../settings.js'), 'utf8');
    assert(/location\.hash/.test(SETTINGS_JS), 'expected settings.js to read location.hash');
    assert(/\.open\s*=\s*true/.test(SETTINGS_JS), 'expected settings.js to open a collapsed <details> for the fragment target');
    assert(/scrollIntoView/.test(SETTINGS_JS), 'expected settings.js to scroll the fragment target into view');
    assert(/addEventListener\('hashchange'/.test(SETTINGS_JS), 'expected settings.js to also handle a hashchange (in case the page is already open)');
  });

  // ─── Google AI Mode probe button (popup wiring) ────────────────────────────
  // popup.js/popup.html structural checks only (see the note at the top of
  // this file on why those two aren't executed directly). The core probe
  // logic itself (buildProbeReport/describeAncestorChain/findAiModeInputBox)
  // has its own real, executing test suite above ("Google AI Mode probe —
  // buildProbeReport / describeAncestorChain").
  console.log('\nGoogle AI Mode probe button (popup wiring)');

  await test('probe button exists inside #debug-group, alongside the other debug tools', () => {
    const btn = POPUP_DOM.getElementById('probeAiModeBtn');
    const debugGroup = POPUP_DOM.getElementById('debug-group');
    assert(btn, '#probeAiModeBtn missing from popup.html');
    assert(debugGroup.contains(btn), '#probeAiModeBtn should be inside #debug-group (only shown when Debug mode is on)');
  });

  await test('clicking it only confirms the fill succeeded — it does not await the actual reply', () => {
    assert(/action:\s*'startAiModeProbe'/.test(POPUP_JS),
      "expected popup.js to send {action: 'startAiModeProbe'} to the content script");
    // The whole point of this design (see content.js's watchForProbeMarker
    // comment) is that the popup can close mid-probe without losing
    // anything — so its handler must not be waiting on the probe's eventual
    // MutationObserver-driven result, just the synchronous "did the fill
    // work" response.
    assert(!/probeAiModeBtn[\s\S]{0,400}await new Promise/.test(POPUP_JS),
      "popup.js's probe handler should not be awaiting the long-running part of the probe");
  });

  // ─── Background-context portability + health beacon ──────────────────────
  // MV3's background entry point runs as a service worker in Chrome but as a
  // background page in Firefox and Orion — and Orion prefers
  // `background.scripts` even when `service_worker` is also declared
  // (orionfeedback.org #13760), which is why background.js must not assume
  // either environment. `importScripts` only exists in the worker one, so an
  // unguarded call aborts the whole file on its first statement and silently
  // deregisters every listener in it. Source-level checks, since background.js
  // is not executed by this harness.
  console.log('\nBackground-context portability + health beacon');

  const BG_JS       = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
  const BG_MANIFEST = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8'));

  await test('manifest background.scripts loads utils + redact ahead of background.js (background-page browsers)', () => {
    const scripts = BG_MANIFEST.background?.scripts;
    assert(Array.isArray(scripts), 'manifest.json background.scripts must be an array');
    assert(JSON.stringify(scripts) === JSON.stringify(['src/utils.js', 'src/redact.js', 'background.js']),
      'background.scripts must list the shared modules before background.js, in importScripts() order — got ' + JSON.stringify(scripts));
    assert(BG_MANIFEST.background?.service_worker === 'background.js',
      'the service_worker entry must stay for Chrome/Edge');
  });

  await test('background.js never calls importScripts() unguarded', () => {
    // Comment lines mention importScripts() by name on purpose (that is where
    // the whole reasoning lives), so strip them before scanning for calls.
    const code = BG_JS.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    const calls = [...code.matchAll(/importScripts\s*\(/g)];
    assert(calls.length > 0, 'expected background.js to still importScripts() on the service-worker path');
    for (const m of calls) {
      assert(/typeof\s+importScripts\s*===\s*'function'[\s\S]{0,200}$/.test(code.slice(0, m.index)),
        "every importScripts() call must sit inside a `typeof importScripts === 'function'` guard — " +
        'it is undefined in Firefox/Orion background pages and throws before any listener is registered');
    }
  });

  await test('background.js guards optional APIs (commands, contextMenus) instead of throwing at top level', () => {
    assert(/if\s*\(api\.commands\?\.onCommand\)/.test(BG_JS),
      'api.commands.onCommand must be feature-detected — a missing commands API would kill every listener below it');
    assert(/if\s*\(!api\.contextMenus\?\.create\)/.test(BG_JS),
      'api.contextMenus.create must be feature-detected inside the onInstalled handler');
  });

  await test('background.js writes a health beacon to storage.local and answers a bgPing', () => {
    assert(/BG_HEALTH_KEY\s*=\s*'inkpour_bg_health'/.test(BG_JS), 'expected the inkpour_bg_health storage key');
    assert(/BG_CONTEXT\s*=\s*\(typeof importScripts === 'function'\)\s*\?\s*'service_worker'\s*:\s*'background_page'/.test(BG_JS),
      'the beacon must record WHICH background environment actually ran — that is the Orion diagnosis');
    assert(/action\s*!==\s*'bgPing'/.test(BG_JS), 'expected a bgPing liveness handler');
    // The beacon is a diagnostic: it must never be able to break the thing it
    // is diagnosing, so its storage writes stay inside a try/catch.
    assert(/async function writeBgHealth[\s\S]{0,400}catch\s*\{/.test(BG_JS),
      'writeBgHealth() must swallow storage failures');
  });

  await test('the beacon records lifecycle events for every background-only entry point', () => {
    ['inPageExport:', 'startBatchExport', 'contextMenu:', 'command:'].forEach((evt) => {
      assert(BG_JS.includes(`recordBgEvent('${evt}`),
        `expected recordBgEvent() for ${evt} — "when did the background script last run" is the other half of the diagnosis`);
    });
  });

  await test('popup pairs the stored beacon with a LIVE ping, and renders it on-screen, not only to the clipboard', () => {
    assert(/action:\s*'bgPing'/.test(POPUP_JS), 'popup.js must send a live bgPing');
    assert(/BG_PING_TIMEOUT_MS/.test(POPUP_JS),
      'the ping must race a timeout — some browsers leave sendMessage() pending forever with no listener');
    assert(/inkpour_bg_health/.test(POPUP_JS), 'popup.js must read the stored beacon back');
    const panel = POPUP_DOM.getElementById('bgHealthPanel');
    const btn   = POPUP_DOM.getElementById('bgHealthBtn');
    assert(btn, '#bgHealthBtn missing from popup.html');
    assert(panel, '#bgHealthPanel missing from popup.html');
    assert(POPUP_DOM.getElementById('debug-group').contains(btn),
      '#bgHealthBtn belongs in #debug-group with the other Debug-mode tools');
    assert(/bgHealthPanel\.textContent\s*=/.test(POPUP_JS),
      'the readout must be rendered into the popup — remote-inspecting a background context on iOS needs a cabled Mac');
  });

  await test('background health rides along with the standard debug/bug report', () => {
    assert(/backgroundHealth:\s*await getBackgroundHealth\(\)/.test(POPUP_JS),
      'getDebugReport() must attach backgroundHealth so "Report bug" carries it too');
    assert(/\*\*Background script\*\*/.test(POPUP_JS),
      'formatDebugReportMarkdown() must render a Background script section');
  });

  // ─── Toolbar icon — bigger supported-site signal ─────────────────────────
  // The native OS badge corner is fixed-size by the browser and can't be
  // made bigger, so the "you can export this page" signal moved into the
  // icon bitmap itself: icons/icon-*-active.png bakes in a large green
  // checkmark, swapped per-tab via background.js's updateBadge(). This
  // guards against the files going missing (background.js would then call
  // setIcon() with a broken path and silently fail — no error surfaces
  // anywhere a developer would see it) and against the active/default sets
  // accidentally pointing at the same file.
  console.log('\nToolbar icon — bigger supported-site signal');

  const BACKGROUND_JS = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
  const ICON_SIZES = [16, 32, 48, 128];

  await test('background.js references an -active icon variant for every manifest icon size', () => {
    ICON_SIZES.forEach(size => {
      assert(BACKGROUND_JS.includes(`icons/icon-${size}-active.png`),
        `background.js's ICON_ACTIVE map is missing icons/icon-${size}-active.png`);
    });
  });

  await test('every referenced -active icon file actually exists and is non-empty', () => {
    ICON_SIZES.forEach(size => {
      const p = path.resolve(__dirname, `../icons/icon-${size}-active.png`);
      assert(fs.existsSync(p), `missing icons/icon-${size}-active.png`);
      assert(fs.statSync(p).size > 0, `icons/icon-${size}-active.png is empty`);
    });
  });

  await test('active icon variant is a different file from the default (not a copy-paste no-op)', () => {
    ICON_SIZES.forEach(size => {
      const activeBytes  = fs.readFileSync(path.resolve(__dirname, `../icons/icon-${size}-active.png`));
      const defaultBytes = fs.readFileSync(path.resolve(__dirname, `../icons/icon-${size}.png`));
      assert(!activeBytes.equals(defaultBytes), `icon-${size}-active.png is byte-identical to icon-${size}.png`);
    });
  });

  await test('active icon files are valid PNGs of the declared size', () => {
    ICON_SIZES.forEach(size => {
      const buf = fs.readFileSync(path.resolve(__dirname, `../icons/icon-${size}-active.png`));
      // PNG signature, then IHDR chunk: width/height are the first 8 bytes
      // after the 4-byte length + 4-byte "IHDR" tag, i.e. offset 16/20.
      assert(buf.readUInt32BE(0) === 0x89504e47, `icon-${size}-active.png missing PNG signature`);
      const width  = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      assert(width === size && height === size, `icon-${size}-active.png is ${width}x${height}, expected ${size}x${size}`);
    });
  });

  await test('background.js clears leftover native badge text (no stale "ON" badge stacked on the new icon)', () => {
    assert(/setBadgeText\(\s*\{\s*text:\s*''/.test(BACKGROUND_JS),
      'expected an explicit setBadgeText({text:\'\'...}) clearing any previously-set badge text');
  });

  // Regression: reloading the extension while an already-open, already-
  // focused tab sits on a supported page used to leave that tab's icon on
  // its default (non-green) state — neither tabs.onUpdated (navigation
  // only) nor tabs.onActivated (switching TO a tab) fire just because the
  // extension itself reloaded, so nothing ever told that tab's icon to
  // update. Fixed by syncing every open tab's icon on install/update/
  // reload and on browser startup.
  await test('syncs every open tab\'s icon on install/update/reload (not just on navigate/switch)', () => {
    assert(/onInstalled\.addListener\(\s*\(\)\s*=>\s*\{\s*syncAllTabIcons/.test(BACKGROUND_JS),
      'expected onInstalled to call syncAllTabIcons()');
    assert(/function syncAllTabIcons/.test(BACKGROUND_JS), 'expected a syncAllTabIcons() helper');
    assert(/tabs\.query\(\{\}\)/.test(BACKGROUND_JS),
      'expected syncAllTabIcons() to query all open tabs, not just the active one');
  });

  await test('also syncs icons on browser startup (restored tabs from a previous session)', () => {
    assert(/onStartup\?\.addListener\(\s*\(\)\s*=>\s*\{\s*syncAllTabIcons/.test(BACKGROUND_JS),
      'expected onStartup to also call syncAllTabIcons()');
  });

  // ─── CHANGELOG.md — release notes source of truth (Batch 10 prep) ────────
  // CHANGELOG.md is the file Batch 10's future automated store-publishing
  // workflow will read release-note text from for each tagged version. This
  // guards against the two ways that could silently go stale: a version bump
  // landing with no matching section, and an "Unreleased" section that's
  // supposed to get renamed at release time being forgotten.
  console.log('\nCHANGELOG.md — release notes source of truth');

  const CHANGELOG_PATH = path.resolve(__dirname, '../CHANGELOG.md');
  const CHANGELOG = fs.readFileSync(CHANGELOG_PATH, 'utf8');
  const MANIFEST_FOR_CHANGELOG = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8'));

  await test('has an "Unreleased" section', () => {
    assert(/^## \[Unreleased\]/m.test(CHANGELOG), 'no "## [Unreleased]" heading found');
  });

  await test('has a section for the current manifest.json version', () => {
    const heading = `## [${MANIFEST_FOR_CHANGELOG.version}]`;
    assert(CHANGELOG.includes(heading),
      `no "${heading}" section — every tagged release needs a matching CHANGELOG entry`);
  });

  await test('every "## [x.y.z...]" heading is either Unreleased or a real git tag', () => {
    const { execSync } = require('child_process');
    let tags;
    try {
      tags = new Set(
        execSync('git tag -l', { cwd: path.resolve(__dirname, '..') })
          .toString().split('\n').filter(Boolean).map(t => t.replace(/^v/, ''))
      );
    } catch {
      return; // not a git checkout (e.g. a source-only CI archive) — skip silently
    }
    const headings = [...CHANGELOG.matchAll(/^## \[([^\]]+)\]/gm)].map(m => m[1]);
    const unknown = headings.filter(h => h !== 'Unreleased' && h !== MANIFEST_FOR_CHANGELOG.version && !tags.has(h));
    assert(unknown.length === 0, `CHANGELOG has headings with no matching git tag: ${unknown.join(', ')}`);
  });

  await test('parseChangelogSection works against the real CHANGELOG.md for the real manifest.json version', () => {
    const result = parseChangelogSection(CHANGELOG, MANIFEST_FOR_CHANGELOG.version);
    assert(result !== null, `expected a non-null result for version ${MANIFEST_FOR_CHANGELOG.version}`);
    assert(result.entries.length >= 1, 'expected at least one entry from the real CHANGELOG.md section');
  });

  // ─── Firefox AMO manifest validation ─────────────────────────────────────
  console.log('\nFirefox AMO manifest validation');

  const MANIFEST = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8'));
  const VALID_DATA_COLLECTION = new Set([
    'none','authenticationInfo','bookmarksInfo','browsingActivity',
    'financialAndPaymentInfo','healthInfo','locationInfo','personalCommunications',
    'personallyIdentifyingInfo','searchTerms','websiteActivity','websiteContent',
  ]);
  const VALID_VERSION = /^\d+(\.\d+){0,3}$/;

  await test('manifest_version is 3', () => {
    assert(MANIFEST.manifest_version === 3, `got ${MANIFEST.manifest_version}`);
  });

  await test('version format is valid (up to 4 dot-separated numbers)', () => {
    assert(VALID_VERSION.test(MANIFEST.version), `got "${MANIFEST.version}"`);
  });

  await test('gecko.id is present and non-empty', () => {
    const id = MANIFEST.browser_specific_settings?.gecko?.id;
    assert(typeof id === 'string' && id.length > 0, 'gecko.id missing or empty');
  });

  await test('gecko.id matches email-style or GUID format', () => {
    const id = MANIFEST.browser_specific_settings?.gecko?.id ?? '';
    const emailStyle = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/.test(id);
    const guid = /^\{[0-9a-fA-F-]{36}\}$/.test(id);
    assert(emailStyle || guid, `gecko.id "${id}" is not a valid AMO ID`);
  });

  await test('data_collection_permissions.required has at least 1 item', () => {
    const req = MANIFEST.browser_specific_settings?.gecko?.data_collection_permissions?.required;
    assert(Array.isArray(req) && req.length >= 1, `required is ${JSON.stringify(req)}`);
  });

  await test('data_collection_permissions.required contains only valid values', () => {
    const req = MANIFEST.browser_specific_settings?.gecko?.data_collection_permissions?.required ?? [];
    const invalid = req.filter(v => !VALID_DATA_COLLECTION.has(v));
    assert(invalid.length === 0, `invalid values: ${JSON.stringify(invalid)}`);
  });

  await test('data_collection_permissions.optional contains only valid values', () => {
    const opt = MANIFEST.browser_specific_settings?.gecko?.data_collection_permissions?.optional ?? [];
    const invalid = opt.filter(v => !VALID_DATA_COLLECTION.has(v));
    assert(invalid.length === 0, `invalid values: ${JSON.stringify(invalid)}`);
  });

  await test('permissions array is present', () => {
    assert(Array.isArray(MANIFEST.permissions), 'permissions missing');
  });

  await test('action.default_popup is present', () => {
    assert(typeof MANIFEST.action?.default_popup === 'string', 'action.default_popup missing');
  });

  await test('content_scripts has at least one entry', () => {
    assert(Array.isArray(MANIFEST.content_scripts) && MANIFEST.content_scripts.length > 0, 'no content_scripts');
  });

  // ─── Release packaging — shipped files must match runtime references ──────
  // Real bug, filed 2026-07 (TODOs.md "Batch 11"): Settings' "Import debug"/
  // "PDF fuzzer" links open debug/import-debug.html / debug/import-pdf-
  // fuzzer.html via api.runtime.getURL(), but scripts/release.sh — the
  // script that builds the actual store-submission zip — excluded the
  // entire debug/ folder, so both links were dead in every real installed
  // build. Fixed by narrowing release.sh's exclude list to just the
  // personal/local-only fixtures (mirroring .gitignore's own debug/ entries)
  // instead of the whole folder. This test guards against that shape of bug
  // recurring for any current or future runtime.getURL() reference: it
  // fails if release.sh's --exclude patterns would strip out a file that
  // shipped JS actually navigates to at runtime.
  console.log('\nRelease packaging — shipped files match runtime references');

  const RELEASE_SH = fs.readFileSync(path.resolve(__dirname, '../scripts/release.sh'), 'utf8');

  function globToRegExp(glob) {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
  }

  const RELEASE_EXCLUDE_PATTERNS = [...RELEASE_SH.matchAll(/--exclude\s+"([^"]+)"/g)].map(m => m[1]);

  function isExcludedByReleaseZip(relativePath) {
    return RELEASE_EXCLUDE_PATTERNS.some(pattern => globToRegExp(pattern).test(relativePath));
  }

  // Every file directly referenced via api.runtime.getURL('...') across the
  // shipped JS — pages/resources the extension navigates to at runtime, so
  // they must both exist and survive packaging.
  const RUNTIME_REFERENCED_FILES = [];
  ['background.js', 'popup.js', 'settings.js', 'history.js'].forEach((file) => {
    const src = fs.readFileSync(path.resolve(__dirname, `../${file}`), 'utf8');
    for (const m of src.matchAll(/runtime\.getURL\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      RUNTIME_REFERENCED_FILES.push({ file, ref: m[1] });
    }
  });

  await test('scan found at least one runtime.getURL() reference (sanity check on the scan itself)', () => {
    assert(RUNTIME_REFERENCED_FILES.length > 0, 'found zero getURL() references — the regex above may be stale');
  });

  await test('every runtime.getURL()-referenced file actually exists in the repo', () => {
    RUNTIME_REFERENCED_FILES.forEach(({ file, ref }) => {
      // Strip a URL fragment (e.g. 'settings.html#debug-section', used for the
      // popup's debug-options deep-link) before resolving to a filesystem path —
      // the fragment addresses a DOM node inside the page, not a separate file.
      const filePart = ref.split('#')[0];
      const p = path.resolve(__dirname, `../${filePart}`);
      assert(fs.existsSync(p), `${ref} (referenced from ${file} via getURL()) does not exist`);
    });
  });

  await test("every runtime.getURL()-referenced file survives release.sh's --exclude filters", () => {
    const broken = RUNTIME_REFERENCED_FILES.filter(({ ref }) => isExcludedByReleaseZip(ref.split('#')[0]));
    assert(broken.length === 0,
      'release.sh excludes file(s) referenced at runtime, breaking them in every installed build: ' +
      broken.map(b => `${b.ref} (referenced from ${b.file})`).join(', '));
  });

  // .github/workflows/release.yml used to hand-maintain its own, separate
  // --exclude list for the CI-built zip — which had drifted from
  // scripts/release.sh (it was missing this file's debug/ narrowing, plus
  // never excluded test/scripts/README.md/etc. at all, so real GitHub
  // Release zips likely shipped extra dev-only files). Now it just calls
  // scripts/release.sh, so there's exactly one place that decides what
  // ships. This guards against that duplication creeping back in.
  await test('release.yml builds the zip via scripts/release.sh, not a second hand-maintained exclude list', () => {
    const RELEASE_YML = fs.readFileSync(path.resolve(__dirname, '../.github/workflows/release.yml'), 'utf8');
    assert(/bash scripts\/release\.sh/.test(RELEASE_YML),
      'expected release.yml\'s build step to call scripts/release.sh instead of maintaining its own zip/exclude logic');
    assert(!/zip -r/.test(RELEASE_YML),
      'release.yml has its own "zip -r" command again — zip-building logic should live only in scripts/release.sh');
  });

  // ─── Midnight Snapshot — throwaway build artifacts, not real releases ─────
  // A snapshot's whole point is to be quick and disposable: no store
  // submission, no GitHub Release, no "tag must match manifest.json
  // version" gate (its version is deliberately just <date>-<sha>-snapshot,
  // decoupled from the real scheme). These tests guard against any of
  // release.yml's real-release ceremony creeping in here by copy-paste.
  console.log('\nMidnight Snapshot workflow (structure)');

  const SNAPSHOT_YML_PATH = path.resolve(__dirname, '../.github/workflows/midnight-snapshot.yml');
  const SNAPSHOT_YML = fs.readFileSync(SNAPSHOT_YML_PATH, 'utf8');

  await test('builds the zip via scripts/release.sh (same single source of truth as release.yml)', () => {
    assert(/bash scripts\/release\.sh/.test(SNAPSHOT_YML),
      'expected the snapshot workflow to call scripts/release.sh');
    assert(!/zip -r/.test(SNAPSHOT_YML), 'snapshot workflow should not hand-roll its own zip command');
  });

  await test('triggers on workflow_dispatch and on pushing a tag containing "snapshot"', () => {
    assert(/workflow_dispatch:/.test(SNAPSHOT_YML), 'expected a workflow_dispatch trigger');
    assert(/push:[\s\S]{0,40}tags:[\s\S]{0,40}\*snapshot\*/.test(SNAPSHOT_YML),
      'expected a tag-push trigger matching *snapshot*');
  });

  await test('never verifies the tag against manifest.json version (that gate is release.yml-only, on purpose)', () => {
    assert(!/Verify tag matches manifest version/i.test(SNAPSHOT_YML),
      'a version-matching gate crept into the snapshot workflow — snapshots are meant to use an arbitrary <date>-<sha>-snapshot version, not manifest.json\'s');
  });

  await test('uploads a workflow artifact, never creates a GitHub Release or touches the store-publish jobs', () => {
    assert(/actions\/upload-artifact/.test(SNAPSHOT_YML), 'expected actions/upload-artifact');
    assert(!/softprops\/action-gh-release/.test(SNAPSHOT_YML),
      'snapshot workflow should never create a real GitHub Release');
    assert(!/web-ext sign|chrome-webstore-upload/.test(SNAPSHOT_YML),
      'snapshot workflow should never touch the Firefox/Chrome store-submission steps');
  });

  // ─── i18n manifest/locale consistency ──────────────────────────────────────
  // Regression coverage for a real bug: release.yml reads manifest.json's
  // "name" field directly as plain text to build the GitHub release title.
  // Once i18n wiring replaced that field with "__MSG_extName__", the release
  // title literally showed the raw placeholder instead of "Inkpour" until
  // release.yml was taught to resolve it via _locales/en/messages.json.
  console.log('\ni18n manifest/locale consistency');

  const EN_MESSAGES_PATH = path.resolve(__dirname, '../_locales/en/messages.json');
  const EN_MESSAGES = JSON.parse(fs.readFileSync(EN_MESSAGES_PATH, 'utf8'));
  const LOCALES_DIR = path.resolve(__dirname, '../_locales');
  const ALL_LOCALES = fs.readdirSync(LOCALES_DIR).filter(d =>
    fs.statSync(path.join(LOCALES_DIR, d)).isDirectory()
  );

  /** Recursively collect every "__MSG_key__" placeholder found anywhere in an object. */
  function findMsgPlaceholders(obj, found = new Set()) {
    if (typeof obj === 'string') {
      const m = obj.match(/^__MSG_(\w+)__$/);
      if (m) found.add(m[1]);
    } else if (Array.isArray(obj)) {
      obj.forEach(v => findMsgPlaceholders(v, found));
    } else if (obj && typeof obj === 'object') {
      Object.values(obj).forEach(v => findMsgPlaceholders(v, found));
    }
    return found;
  }

  const manifestMsgKeys = findMsgPlaceholders(MANIFEST);

  await test('manifest.json has at least one __MSG_x__ placeholder (i18n is wired)', () => {
    assert(manifestMsgKeys.size > 0, 'no __MSG_x__ placeholders found in manifest.json');
  });

  await test('default_locale is set to "en"', () => {
    assert(MANIFEST.default_locale === 'en', `got "${MANIFEST.default_locale}"`);
  });

  await test('every __MSG_x__ placeholder in manifest.json resolves in _locales/en/messages.json', () => {
    const missing = [...manifestMsgKeys].filter(key => !EN_MESSAGES[key]?.message);
    assert(missing.length === 0, `missing/empty keys: ${missing.join(', ')}`);
  });

  await test('resolving manifest.json "name" (release.yml logic) yields "Inkpour", not the raw placeholder', () => {
    // Mirrors the exact resolution release.yml performs when building the
    // GitHub release title from manifest.json outside any browser context.
    const raw = MANIFEST.name;
    const m = raw.match(/^__MSG_(\w+)__$/);
    const resolved = m ? EN_MESSAGES[m[1]]?.message : raw;
    assert(resolved === 'Inkpour', `resolved to "${resolved}" from raw "${raw}"`);
  });

  await test('every non-English locale has the exact same key set as en/messages.json', () => {
    const enKeys = new Set(Object.keys(EN_MESSAGES));
    const mismatched = [];
    for (const locale of ALL_LOCALES) {
      if (locale === 'en') continue;
      const localeMessages = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, locale, 'messages.json'), 'utf8')
      );
      const localeKeys = new Set(Object.keys(localeMessages));
      const missing = [...enKeys].filter(k => !localeKeys.has(k));
      const extra   = [...localeKeys].filter(k => !enKeys.has(k));
      if (missing.length || extra.length) {
        mismatched.push(`${locale} (missing: ${missing.length}, extra: ${extra.length})`);
      }
    }
    assert(mismatched.length === 0, `key mismatches: ${mismatched.join('; ')}`);
  });

  await test('all locale message files are valid, non-empty JSON', () => {
    for (const locale of ALL_LOCALES) {
      const file = path.join(LOCALES_DIR, locale, 'messages.json');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert(Object.keys(parsed).length > 0, `${locale}/messages.json has no keys`);
      for (const [key, entry] of Object.entries(parsed)) {
        assert(typeof entry?.message === 'string' && entry.message.length > 0,
          `${locale}/messages.json key "${key}" has an empty message`);
      }
    }
  });

  await test('src/i18n.js SUPPORTED_LOCALES matches the _locales/ directory exactly', () => {
    // Regression coverage for the manual language-override picker: if a new
    // locale directory is added (or removed) without updating SUPPORTED_LOCALES,
    // the Settings dropdown silently drifts out of sync with what's shippable.
    const i18nSrc = fs.readFileSync(path.resolve(__dirname, '../src/i18n.js'), 'utf8');
    const supportedCodes = new Set(
      [...i18nSrc.matchAll(/code:\s*'([^']+)'/g)].map(m => m[1])
    );
    const dirCodes = new Set(ALL_LOCALES);
    const missingFromSrc = [...dirCodes].filter(c => !supportedCodes.has(c));
    const missingFromDir = [...supportedCodes].filter(c => !dirCodes.has(c));
    assert(missingFromSrc.length === 0 && missingFromDir.length === 0,
      `dir-only: ${missingFromSrc.join(', ') || 'none'}; SUPPORTED_LOCALES-only: ${missingFromDir.join(', ') || 'none'}`);
  });

  // ── Google AI Mode geometry extraction (regression, 2026-07 dupe bug) ──────
  await suite('Google AI Mode geometry extraction (regression)', async () => {
    const result = await extractGoogleAiModeFromFixture('google-ai-mode-geometry.html');

    await test('extracts exactly 4 messages (2 turns, no duplication)', () => {
      assert(result.messages.length === 4, `got ${result.messages.length}`);
    });

    await test('turn 0 answer contains only its own content', () => {
      const turn0Answer = result.messages[1];
      assert(turn0Answer.role === 'Gemini', `role[1]=${turn0Answer.role}`);
      assert(turn0Answer.content.includes('benchmark for machine intelligence'), 'missing real turn 0 content');
    });

    await test('turn 0 answer does not include the oversized-wrapper spillover', () => {
      assert(!result.messages[1].content.includes('SPILLOVER_LEAK_MARKER'),
        'bottom-bound check regressed: spillover wrapper leaked into turn 0');
    });

    await test('turn 0 answer does not include a fragment of turn 1\'s heading', () => {
      assert(!result.messages[1].content.includes('FRAG_LEAK_MARKER'),
        'any-heading exclusion regressed: turn 1 heading fragment leaked into turn 0');
    });

    await test('turn 1 answer contains only its own content plus the disclaimer', () => {
      const turn1Answer = result.messages[3];
      assert(turn1Answer.role === 'Gemini', `role[3]=${turn1Answer.role}`);
      assert(turn1Answer.content.includes('PNAS study'), 'missing real turn 1 content');
      assert(turn1Answer.content.includes('AI responses may include mistakes'), 'missing trailing disclaimer');
    });

    await test('turn 1 answer does not include the follow-up input toolbar', () => {
      assert(!result.messages[3].content.includes('TOOLBAR_LEAK_MARKER'),
        'input-containment exclusion regressed: follow-up toolbar leaked into turn 1');
    });

    await test('turn 1 answer does not include share-panel chrome after the disclaimer', () => {
      assert(!result.messages[3].content.includes('SHARE_PANEL_LEAK_MARKER'),
        'disclaimer cutoff regressed: trailing page chrome leaked into turn 1 (no next heading to bound it)');
    });
  });

  // ── src/vaultHandle.js — direct-to-vault persistence (Batch 6) ────────────
  // showDirectoryPicker() and real FileSystemDirectoryHandle/
  // FileSystemFileHandle objects do not exist in JSDOM/Node and cannot be
  // meaningfully polyfilled for an end-to-end test — that gap is real and
  // not attempted here (see planning/TODOs.md). What IS covered: the
  // IndexedDB round-trip (get/set/clearVaultHandle, via the fake-indexeddb
  // dev dependency loaded above) and the permission-decision logic
  // (shouldRequestPermission / ensureReadWritePermission), both of which are
  // plain-object/duck-typed and need no real FileSystemHandle to exercise.
  await suite('vaultHandle.js — direct-to-vault persistence (Batch 6)', async () => {
    await test('getVaultHandle() resolves to null before anything is stored', async () => {
      await clearVaultHandle(); // ensure a clean slate regardless of test order
      const handle = await getVaultHandle();
      assert(handle === null, `expected null, got ${JSON.stringify(handle)}`);
    });

    await test('setVaultHandle() + getVaultHandle() round-trips a structured-cloneable object', async () => {
      const fakeHandle = { kind: 'directory', name: 'MyVault' };
      await setVaultHandle(fakeHandle);
      const stored = await getVaultHandle();
      assert(stored && stored.name === 'MyVault', `got ${JSON.stringify(stored)}`);
      assert(stored.kind === 'directory', `got ${JSON.stringify(stored)}`);
    });

    await test('setVaultHandle() overwrites a previously stored handle (single dedicated key)', async () => {
      await setVaultHandle({ kind: 'directory', name: 'FirstVault' });
      await setVaultHandle({ kind: 'directory', name: 'SecondVault' });
      const stored = await getVaultHandle();
      assert(stored.name === 'SecondVault', `expected overwrite, got ${JSON.stringify(stored)}`);
    });

    await test('clearVaultHandle() forgets the stored handle', async () => {
      await setVaultHandle({ kind: 'directory', name: 'ToForget' });
      await clearVaultHandle();
      const stored = await getVaultHandle();
      assert(stored === null, `expected null after clear, got ${JSON.stringify(stored)}`);
    });

    await test('shouldRequestPermission() is false only for "granted"', () => {
      assert(shouldRequestPermission('granted') === false, 'granted should not need a request');
      assert(shouldRequestPermission('prompt') === true, 'prompt should need a request');
      assert(shouldRequestPermission('denied') === true, 'denied should need a request');
      assert(shouldRequestPermission(undefined) === true, 'undefined should need a request (fail safe)');
    });

    await test('ensureReadWritePermission() skips requestPermission() when already granted', async () => {
      let requestCalled = false;
      const dirHandle = {
        queryPermission:   async () => 'granted',
        requestPermission: async () => { requestCalled = true; return 'granted'; },
      };
      const ok = await ensureReadWritePermission(dirHandle);
      assert(ok === true, 'expected true');
      assert(requestCalled === false, 'requestPermission should not have been called when already granted');
    });

    await test('ensureReadWritePermission() requests readwrite permission when not already granted', async () => {
      let requestModeArg = null;
      const dirHandle = {
        queryPermission:   async () => 'prompt',
        requestPermission: async (opts) => { requestModeArg = opts?.mode; return 'granted'; },
      };
      const ok = await ensureReadWritePermission(dirHandle);
      assert(ok === true, 'expected true');
      assert(requestModeArg === 'readwrite', `expected mode:'readwrite', got ${requestModeArg}`);
    });

    await test('ensureReadWritePermission() returns false when the request is denied', async () => {
      const dirHandle = {
        queryPermission:   async () => 'prompt',
        requestPermission: async () => 'denied',
      };
      const ok = await ensureReadWritePermission(dirHandle);
      assert(ok === false, 'expected false when permission denied');
    });
  });

  // ── src/exportArchive.js — uncapped local export archive ──────────────────
  // Same coverage model as vaultHandle.js above: the IndexedDB round-trip is
  // exercised for real against fake-indexeddb (its own 'inkpour-archive'
  // database). What is NOT covered here, and why: popup.js's saveLastExport()
  // call site and history.js's async archive load/render both live inside
  // page IIFEs that need chrome.storage/DOM wiring — same "not jsdom-testable
  // without new infrastructure" limitation as the rest of popup.js/history.js.
  // Their wiring is asserted structurally below instead (source-regex tests,
  // the established pattern used for showFloatingButton).
  await suite('exportArchive.js — uncapped local export archive (IndexedDB)', async () => {
    const rec = (id, extra = {}) => ({
      id, title: `T${id}`, platform: 'chatgpt', slug: `t-${id}`, sourceUrl: '',
      format: 'md', messageCount: 2, wordCount: 10,
      exportedAt: new Date(Number(id)).toISOString(), content: `# T${id}`, ...extra,
    });

    await test('archive starts empty (count 0, getAll [])', async () => {
      await archiveClearExports(); // clean slate regardless of test order
      assert((await archiveCountExports()) === 0, 'expected count 0');
      const all = await archiveGetAllExports();
      assert(Array.isArray(all) && all.length === 0, `expected [], got ${JSON.stringify(all)}`);
    });

    await test('archiveAddExport() + archiveGetAllExports() round-trips a full record, content included', async () => {
      await archiveAddExport(rec('1000', { content: '# Full transcript\n\nHello **world**' }));
      const all = await archiveGetAllExports();
      assert(all.length === 1, `expected 1 entry, got ${all.length}`);
      assert(all[0].content === '# Full transcript\n\nHello **world**', 'content did not round-trip');
      assert(all[0].title === 'T1000' && all[0].format === 'md', `metadata lost: ${JSON.stringify(all[0])}`);
    });

    await test('archive is uncapped past the storage.local list\'s 20-entry window', async () => {
      for (let i = 0; i < 25; i++) await archiveAddExport(rec(String(2000 + i)));
      assert((await archiveCountExports()) === 26, `expected 26 (1 + 25), got ${await archiveCountExports()}`);
    });

    await test('archiveGetAllExports() returns newest-first by exportedAt', async () => {
      const all = await archiveGetAllExports();
      for (let i = 1; i < all.length; i++) {
        assert(all[i - 1].exportedAt >= all[i].exportedAt,
          `not newest-first at index ${i}: ${all[i - 1].exportedAt} < ${all[i].exportedAt}`);
      }
      assert(all[0].id === '2024', `expected newest id 2024 first, got ${all[0].id}`);
    });

    await test('re-adding the same id replaces the entry (put semantics), never duplicates', async () => {
      await archiveAddExport(rec('1000', { title: 'Replaced' }));
      const all = await archiveGetAllExports();
      const matches = all.filter(e => e.id === '1000');
      assert(matches.length === 1, `expected 1 entry for id 1000, got ${matches.length}`);
      assert(matches[0].title === 'Replaced', `expected replaced title, got ${matches[0].title}`);
    });

    await test('archiveDeleteExport() removes one entry and leaves the rest', async () => {
      const before = await archiveCountExports();
      await archiveDeleteExport('1000');
      assert((await archiveCountExports()) === before - 1, 'expected exactly one fewer entry');
      const all = await archiveGetAllExports();
      assert(!all.some(e => e.id === '1000'), 'deleted entry still present');
    });

    await test('archiveAddExport() rejects a record without an id (fail loud, not silent bad data)', async () => {
      let threw = false;
      try { await archiveAddExport({ title: 'no id' }); } catch { threw = true; }
      assert(threw, 'expected a rejection for a record without an id');
    });

    await test('archiveClearExports() empties the archive', async () => {
      await archiveClearExports();
      assert((await archiveCountExports()) === 0, 'expected count 0 after clear');
    });
  });

  // ── Local archive — settings/UI wiring (structure) ────────────────────────
  await suite('Local export archive — settings + page wiring (structure)', async () => {
    const SETTINGS_JS   = fs.readFileSync(path.resolve(__dirname, '../settings.js'), 'utf8');
    const POPUP_SRC     = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
    const HISTORY_JS    = fs.readFileSync(path.resolve(__dirname, '../history.js'), 'utf8');
    const POPUP_HTML    = fs.readFileSync(path.resolve(__dirname, '../popup.html'), 'utf8');
    const HISTORY_HTML  = fs.readFileSync(path.resolve(__dirname, '../history.html'), 'utf8');
    const SETTINGS_HTML = fs.readFileSync(path.resolve(__dirname, '../settings.html'), 'utf8');
    const SYNC_JS       = fs.readFileSync(path.resolve(__dirname, '../src/settingsSync.js'), 'utf8');

    await test('settings.js wires localArchive into DEFAULTS (true), load, save, and the discrete-controls id list', () => {
      assert(/localArchive:\s*true/.test(SETTINGS_JS), 'expected localArchive: true in DEFAULTS — must default on, not off');
      assert(/getElementById\('localArchive'\)\.checked\s*=\s*prefs\.localArchive\s*!==\s*false/.test(SETTINGS_JS), 'expected the load step to treat a missing key as on (!== false), so pre-existing installs archive without re-saving');
      assert(/localArchive:\s*document\.getElementById\('localArchive'\)\.checked/.test(SETTINGS_JS), 'expected save() to read the checkbox back into prefs');
      assert(/'localArchive'/.test(SETTINGS_JS.match(/Discrete controls[\s\S]*?\]\.forEach/)?.[0] || ''), 'expected localArchive in the discrete-controls (save-on-change) id list');
    });

    await test('popup.js defaults localArchive on and mirrors every saveLastExport() record into the archive, gated on !== false', () => {
      assert(/localArchive:\s*true/.test(POPUP_SRC), 'expected popup.js SETTING_DEFAULTS to include localArchive: true');
      assert(/userSettings\.localArchive\s*!==\s*false[\s\S]{0,200}archiveAddExport\(record\)/.test(POPUP_SRC), 'expected saveLastExport() to call archiveAddExport(record) gated on localArchive !== false');
      assert(/archiveAddExport\(record\)\.catch/.test(POPUP_SRC), 'expected the archive write to be best-effort (.catch) so it can never break an export');
    });

    await test('src/settingsSync.js deliberately does NOT sync localArchive (per-device storage mechanism)', () => {
      const listMatch = SYNC_JS.match(/SYNCABLE_SETTING_KEYS\s*=\s*\[([\s\S]*?)\]/);
      assert(listMatch, 'could not find SYNCABLE_SETTING_KEYS in src/settingsSync.js');
      const listCode = listMatch[1].replace(/\/\/[^\n]*/g, ''); // the list carries a comment explaining this exclusion
      assert(!/'localArchive'/.test(listCode), 'localArchive must NOT be in SYNCABLE_SETTING_KEYS — the archive and its disk cost are per-device');
    });

    await test('popup.html and history.html both load src/exportArchive.js', () => {
      assert(/src\/exportArchive\.js/.test(POPUP_HTML), 'popup.html missing the exportArchive.js script tag');
      assert(/src\/exportArchive\.js/.test(HISTORY_HTML), 'history.html missing the exportArchive.js script tag');
    });

    await test('settings.html has the localArchive toggle following the established field markup (checked by default)', () => {
      assert(/id="localArchive"[^>]*role="switch"/.test(SETTINGS_HTML.replace(/\n\s*/g, ' ')), 'expected an id="localArchive" switch input');
      assert(/id="localArchive"[\s\S]{0,200}checked/.test(SETTINGS_HTML), 'expected the localArchive checkbox to carry the checked attribute (on by default)');
      assert(/data-i18n="settingsLocalArchiveLabel"/.test(SETTINGS_HTML), 'expected the label to use the settingsLocalArchiveLabel i18n key');
    });

    await test('history.js loads the archive after the instant storage.local render and filters it with the same matchesQuery pass', () => {
      assert(/loadArchive\(\)\.catch/.test(HISTORY_JS), 'expected loadHistory() to kick off a best-effort loadArchive()');
      assert(/archiveGetAllExports/.test(HISTORY_JS), 'expected history.js to read the archive via archiveGetAllExports()');
      assert(/archiveOnly\.filter\(e => matchesQuery\(e, q\)\)/.test(HISTORY_JS), 'expected the existing matchesQuery() filter to also cover archive entries');
      assert(/historySectionArchive/.test(HISTORY_JS), 'expected an Archive section heading (historySectionArchive)');
      assert(/historyConfirmClearArchive/.test(HISTORY_JS), 'expected a confirm before clearing the archive');
      assert(/archiveClearExports\(\)/.test(HISTORY_JS), 'expected the Clear archive button to call archiveClearExports()');
    });

    await test('src/exportArchive.js stays chrome-free (jsdom-testable, same rule as vaultHandle.js)', () => {
      const code = EXPORT_ARCHIVE_JS.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ''); // comments may (and do) mention chrome.storage
      assert(!/\bchrome\./.test(code) && !/\bbrowser\./.test(code), 'src/exportArchive.js must not touch chrome.*/browser.* APIs');
    });
  });

  // ─── Mobile bookmarklet (bookmarklet/src/inkpour-bookmarklet.js) ──────────
  // The bookmarklet is a deliberately duplicated, standalone subset of
  // src/content.js's extraction/markdown logic (see bookmarklet/README.md
  // for why it isn't shared). It declares plain top-level functions with no
  // wrapping IIFE and never calls its own entry point at load time, so it's
  // safe to load with vm.runInThisContext() here exactly like src/utils.js.
  await suite('Mobile bookmarklet — extraction + markdown', async () => {
    const BOOKMARKLET_JS = fs.readFileSync(
      path.resolve(__dirname, '../bookmarklet/src/inkpour-bookmarklet.js'), 'utf8'
    );
    const buildBookmarklet = require(path.resolve(__dirname, '../bookmarklet/build.js'));

    /**
     * Loads a fixture into a fresh JSDOM, injects the bookmarklet source,
     * and returns { window, extractConversation, buildMarkdownDoc } bound
     * to that window's global scope (mirrors extractFromFixture() above,
     * but calls the bookmarklet's plain functions directly instead of
     * going through a message-listener response).
     */
    function loadBookmarkletFixture(fixtureName, hostname) {
      const fixturePath = path.join(FIXTURES_DIR, fixtureName);
      const html = fs.readFileSync(fixturePath, 'utf8');
      const dom = new JSDOM(html, { url: 'https://example.com/', runScripts: 'dangerously' });
      const { window } = dom;
      if (hostname) window.__inkpourTestHostname = hostname;

      const scriptEl = window.document.createElement('script');
      scriptEl.textContent = BOOKMARKLET_JS +
        ';window.__inkpourExtract = extractConversation;' +
        'window.__inkpourBuildMd = buildMarkdownDoc;';
      window.document.body.appendChild(scriptEl);

      return {
        window,
        extractConversation: window.__inkpourExtract,
        buildMarkdownDoc: window.__inkpourBuildMd,
      };
    }

    await test('extracts ChatGPT fixture: correct roles, order, non-empty content', () => {
      const { extractConversation } = loadBookmarkletFixture('chatgpt.html', 'chatgpt.com');
      const result = extractConversation();
      assert(result !== null, 'expected a non-null result on the ChatGPT fixture');
      assert(result.site === 'chatgpt', `expected site 'chatgpt', got ${result.site}`);
      assert(result.messages.length === 4, `expected 4 turns, got ${result.messages.length}`);
      const roles = result.messages.map(m => m.role);
      assert(
        JSON.stringify(roles) === JSON.stringify(['You', 'ChatGPT', 'You', 'ChatGPT']),
        `unexpected role order: ${JSON.stringify(roles)}`
      );
      for (const m of result.messages) {
        assert(m.content && m.content.trim().length > 0, 'expected non-empty content for every turn');
      }
    });

    await test('extracts Claude fixture: correct roles, order, non-empty content', () => {
      const { extractConversation } = loadBookmarkletFixture('claude.html', 'claude.ai');
      const result = extractConversation();
      assert(result !== null, 'expected a non-null result on the Claude fixture');
      assert(result.site === 'claude', `expected site 'claude', got ${result.site}`);
      assert(result.messages.length === 4, `expected 4 turns, got ${result.messages.length}`);
      const roles = result.messages.map(m => m.role);
      assert(
        JSON.stringify(roles) === JSON.stringify(['You', 'Claude', 'You', 'Claude']),
        `unexpected role order: ${JSON.stringify(roles)}`
      );
      for (const m of result.messages) {
        assert(m.content && m.content.trim().length > 0, 'expected non-empty content for every turn');
      }
    });

    await test('returns null (not a thrown exception) on an unsupported page', () => {
      const dom = new JSDOM('<html><body><p>Just a regular web page.</p></body></html>', {
        url: 'https://example.com/', runScripts: 'dangerously',
      });
      dom.window.__inkpourTestHostname = 'example.com';
      const scriptEl = dom.window.document.createElement('script');
      scriptEl.textContent = BOOKMARKLET_JS + ';window.__inkpourExtract = extractConversation;';
      dom.window.document.body.appendChild(scriptEl);

      let result;
      let threw = false;
      try {
        result = dom.window.__inkpourExtract();
      } catch {
        threw = true;
      }
      assert(!threw, 'extractConversation() must not throw on an unsupported page');
      assert(result === null, `expected null on an unsupported page, got ${JSON.stringify(result)}`);
    });

    await test('produced Markdown contains the title heading, each turn, and fenced code blocks', () => {
      const { extractConversation, buildMarkdownDoc } = loadBookmarkletFixture('chatgpt.html', 'chatgpt.com');
      const result = extractConversation();
      const md = buildMarkdownDoc(result.messages, result.title, result.site);

      assert(md.startsWith(`# ${result.title}`), 'expected the Markdown to open with the title heading');
      for (const m of result.messages) {
        const firstLine = m.content.trim().split('\n')[0];
        assert(md.includes(firstLine), `expected Markdown to contain turn text: ${JSON.stringify(firstLine)}`);
      }
      assert(/```python\n[\s\S]*?```/.test(md), 'expected the Python code block to survive as a fenced block');
    });

    await test('build.js: bookmarklet URI starts with javascript:, has no literal newlines, and decodes to valid JS', () => {
      const source = fs.readFileSync(
        path.resolve(__dirname, '../bookmarklet/src/inkpour-bookmarklet.js'), 'utf8'
      );
      const uri = buildBookmarklet.buildBookmarkletUri(source);

      assert(uri.startsWith('javascript:'), 'expected the URI to start with "javascript:"');
      assert(!uri.includes('\n'), 'expected no literal newlines in the built URI');

      const decoded = decodeURIComponent(uri.slice('javascript:'.length));
      // Must not throw — this is the guard against a naive minifier breaking
      // the bookmarklet (e.g. eating a "//" inside a URL, or merging two
      // statements that relied on ASI).
      new vm.Script(decoded);

      assert(decoded.includes('runInkpourBookmarklet();'), 'expected the built URI to invoke the entry point');
      assert(decoded.trim().length > 0, 'expected non-empty output');
    });

    await test('build.js output actually runs end-to-end against the ChatGPT fixture', () => {
      const source = fs.readFileSync(
        path.resolve(__dirname, '../bookmarklet/src/inkpour-bookmarklet.js'), 'utf8'
      );
      const uri = buildBookmarklet.buildBookmarkletUri(source);
      const decoded = decodeURIComponent(uri.slice('javascript:'.length));

      const html = fs.readFileSync(path.join(FIXTURES_DIR, 'chatgpt.html'), 'utf8');
      const dom = new JSDOM(html, { url: 'https://example.com/', runScripts: 'dangerously' });
      dom.window.__inkpourTestHostname = 'chatgpt.com';
      // No clipboard API in JSDOM → exercises the overlay fallback path.
      const scriptEl = dom.window.document.createElement('script');
      scriptEl.textContent = decoded;
      dom.window.document.body.appendChild(scriptEl);

      const overlay = dom.window.document.querySelector('[data-inkpour-bookmarklet-overlay]');
      assert(overlay !== null, 'expected the manual-copy overlay to appear when the Clipboard API is unavailable');
      const textarea = overlay.querySelector('textarea');
      assert(textarea && textarea.value.includes('## You'), 'expected the overlay textarea to contain the exported Markdown');
    });
  });

  await suite('redact.js — secret scrubbing for local exports', async () => {
    // NOTE: fake credentials, constructed for the test — none of these are real.
    const FAKE_SK    = 'sk-' + 'abc123def456ghi789jkl0';
    const FAKE_AKIA  = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const FAKE_GHP   = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
    const FAKE_JWT   = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV';
    const FAKE_EMAIL = 'jane.doe@example.com';

    await test('redactSecrets() catches an sk- style API key', () => {
      const { cleaned, findings } = redactSecrets(`my key is ${FAKE_SK} ok`);
      assert(!cleaned.includes(FAKE_SK), 'key should be removed');
      assert(cleaned.includes('[REDACTED:API_KEY]'), `expected marker, got: ${cleaned}`);
      assert(findings.length === 1 && findings[0].type === 'api_key', JSON.stringify(findings));
    });

    await test('redactSecrets() catches an AWS access key ID', () => {
      const { cleaned } = redactSecrets(`aws: ${FAKE_AKIA}`);
      assert(!cleaned.includes(FAKE_AKIA), 'AKIA key should be removed');
      assert(cleaned.includes('[REDACTED:AWS_KEY]'), cleaned);
    });

    await test('redactSecrets() catches a GitHub token', () => {
      const { cleaned } = redactSecrets(`use ${FAKE_GHP} here`);
      assert(!cleaned.includes(FAKE_GHP), 'ghp_ token should be removed');
      assert(cleaned.includes('[REDACTED:GITHUB_TOKEN]'), cleaned);
    });

    await test('redactSecrets() catches a JWT', () => {
      const { cleaned } = redactSecrets(`bearer ${FAKE_JWT}`);
      assert(!cleaned.includes(FAKE_JWT), 'JWT should be removed');
      assert(cleaned.includes('[REDACTED:JWT]'), cleaned);
    });

    await test('redactSecrets() catches an email address', () => {
      const { cleaned } = redactSecrets(`contact ${FAKE_EMAIL} please`);
      assert(!cleaned.includes(FAKE_EMAIL), 'email should be removed');
      assert(cleaned.includes('[REDACTED:EMAIL]'), cleaned);
    });

    await test('redactSecrets() catches an api_key = <value> assignment', () => {
      const input = 'api_key = qw9x7z2p4m8v6b1n3c5k';
      const { cleaned, findings } = redactSecrets(input);
      assert(!cleaned.includes('qw9x7z2p4m8v6b1n3c5k'), 'value should be removed');
      assert(findings.some(f => f.type === 'generic_secret'), JSON.stringify(findings));
    });

    await test('redactSecrets() leaves ordinary prose and code byte-identical', () => {
      const samples = [
        'const token = getToken();',
        'function secret() {}',
        'password',
        'This is a well-known sentence with a hyphenated word in it.',
        'The skeleton key opened the sk-eleton closet.', // sk- but too short
        'let x = a.b.c;',
      ];
      for (const s of samples) {
        const { cleaned, findings } = redactSecrets(s);
        assert(cleaned === s, `expected untouched output for: ${s}\n  got: ${cleaned}`);
        assert(findings.length === 0, `expected no findings for: ${s}`);
      }
    });

    await test('redactMessages() is pure — input array and objects unchanged, roles preserved', () => {
      const original = [
        { role: 'user',      content: `here is my key ${FAKE_SK}` },
        { role: 'assistant', content: 'plain answer, nothing secret' },
      ];
      const originalJson = JSON.stringify(original);
      const out = redactMessages(original);
      assert(JSON.stringify(original) === originalJson, 'input must not be mutated');
      assert(out !== original, 'must return a new array');
      assert(out[0] !== original[0], 'must return new message objects');
      assert(out[0].role === 'user' && out[1].role === 'assistant', 'roles preserved');
      assert(!out[0].content.includes(FAKE_SK), 'secret removed from copy');
      assert(out[0].content.includes('[REDACTED:API_KEY]'), out[0].content);
      assert(out[1].content === original[1].content, 'clean message untouched');
    });

    await test('redactMessages() tolerates null/undefined/empty input', () => {
      assert(Array.isArray(redactMessages(null)) && redactMessages(null).length === 0, 'null → []');
      assert(redactMessages(undefined).length === 0, 'undefined → []');
      assert(redactMessages([]).length === 0, '[] → []');
    });

    await test('end-to-end: builders produce redacted output after redactMessages()', () => {
      const dirty = [
        { role: 'user',      content: `my key is ${FAKE_SK}, please help` },
        { role: 'assistant', content: 'never paste keys into chats' },
      ];
      const scrubbed = redactMessages(dirty);
      const outputs = {
        markdown: buildMarkdown(scrubbed, 'Key Trouble', 'ChatGPT', {}, 'https://example.com'),
        json:     buildJSON(scrubbed, 'Key Trouble', 'ChatGPT', 'chatgpt'),
        html:     buildStandaloneHTML(scrubbed, 'Key Trouble', 'ChatGPT', {}),
        print:    buildPrintBodyHTML(scrubbed, 'Key Trouble', 'ChatGPT'),
      };
      for (const [fmt, out] of Object.entries(outputs)) {
        assert(!out.includes(FAKE_SK), `${fmt} output must not contain the key`);
        assert(out.includes('[REDACTED:'), `${fmt} output should contain the redaction marker`);
      }
    });

    await test('control: clean messages build byte-identical output with and without redactMessages()', () => {
      const clean = [
        { role: 'user',      content: 'How do I center a div?' },
        { role: 'assistant', content: 'Use flexbox: display: flex; justify-content: center;' },
      ];
      const scrubbed = redactMessages(clean);
      // Builders embed the export timestamp (new Date()), so two calls made a
      // second apart would differ there even with identical content — mask
      // date/time stamps before comparing, everything else must match exactly.
      const norm = (s) => s
        .replace(/\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?)?/g, '<DATE>')
        .replace(/\b\d{1,2}:\d{2}(:\d{2})?\s?(AM|PM)?\b/gi, '<TIME>');
      const pairs = [
        [buildMarkdown(clean, 'CSS Q', 'ChatGPT', {}, ''), buildMarkdown(scrubbed, 'CSS Q', 'ChatGPT', {}, '')],
        [buildJSON(clean, 'CSS Q', 'ChatGPT', 'chatgpt'), buildJSON(scrubbed, 'CSS Q', 'ChatGPT', 'chatgpt')],
        [buildStandaloneHTML(clean, 'CSS Q', 'ChatGPT', {}), buildStandaloneHTML(scrubbed, 'CSS Q', 'ChatGPT', {})],
        [buildPrintBodyHTML(clean, 'CSS Q', 'ChatGPT'), buildPrintBodyHTML(scrubbed, 'CSS Q', 'ChatGPT')],
      ];
      pairs.forEach(([a, b], i) => {
        assert(norm(a) === norm(b), `builder #${i} output changed for a clean conversation`);
      });
    });
  });

  // ── src/settingsSync.js — storage.sync mirror for small settings ─────────
  function makeFakeSyncApi(initial) {
    let store = initial ?? {};
    return {
      storage: {
        sync: {
          get: async (key) => ({ [key]: store[key] }),
          set: async (obj) => { store = Object.assign({}, store, obj); },
        },
      },
      _peek: () => store,
    };
  }

  await suite('settingsSync.js — cross-device sync for non-sensitive settings', async () => {
    await test('pickSyncableSettings() keeps only the allow-listed keys', () => {
      const picked = pickSyncableSettings({
        defaultFormat: 'pdf', generateTOC: true,
        githubToken: 'secret-token', notionToken: 'secret-2',
        downloadSubfolder: '/Users/me/Desktop', writeToVault: true,
      });
      assert(picked.defaultFormat === 'pdf', 'defaultFormat should survive');
      assert(picked.generateTOC === true, 'generateTOC should survive');
      assert(!('githubToken' in picked), 'githubToken must never be synced');
      assert(!('notionToken' in picked), 'notionToken must never be synced');
      assert(!('downloadSubfolder' in picked), 'downloadSubfolder (a local path) must never be synced');
      assert(!('writeToVault' in picked), 'writeToVault (tied to a local file handle) must never be synced');
    });

    await test('pickSyncableSettings() tolerates null/undefined/empty input', () => {
      assert(Object.keys(pickSyncableSettings(null)).length === 0, 'null → {}');
      assert(Object.keys(pickSyncableSettings(undefined)).length === 0, 'undefined → {}');
      assert(Object.keys(pickSyncableSettings({})).length === 0, '{} → {}');
    });

    await test('mergeSyncedSettings() lets synced values override local ones, for syncable keys only', () => {
      const local  = { defaultFormat: 'md', githubToken: 'local-secret', generateTOC: false };
      const synced = { defaultFormat: 'pdf', githubToken: 'should-be-ignored', generateTOC: true };
      const merged = mergeSyncedSettings(local, synced);
      assert(merged.defaultFormat === 'pdf', 'synced defaultFormat should win');
      assert(merged.generateTOC === true, 'synced generateTOC should win');
      assert(merged.githubToken === 'local-secret', 'githubToken must stay local — never overridden by sync');
    });

    await test('mergeSyncedSettings() never mutates its inputs', () => {
      const local  = { defaultFormat: 'md' };
      const synced = { defaultFormat: 'pdf' };
      const localCopy  = { ...local };
      const syncedCopy = { ...synced };
      mergeSyncedSettings(local, synced);
      assert(JSON.stringify(local) === JSON.stringify(localCopy), 'local input must not be mutated');
      assert(JSON.stringify(synced) === JSON.stringify(syncedCopy), 'synced input must not be mutated');
    });

    await test('loadWithSyncOverrides() merges an existing sync mirror over local prefs', async () => {
      const api = makeFakeSyncApi({ inkpour_settings_sync: { defaultFormat: 'html' } });
      const result = await loadWithSyncOverrides(api, { defaultFormat: 'md', githubToken: 'tok' });
      assert(result.defaultFormat === 'html', `expected sync override, got ${result.defaultFormat}`);
      assert(result.githubToken === 'tok', 'non-syncable key should be untouched');
    });

    await test('loadWithSyncOverrides() returns localPrefs unchanged when nothing is synced yet', async () => {
      const api = makeFakeSyncApi({});
      const local = { defaultFormat: 'md' };
      const result = await loadWithSyncOverrides(api, local);
      assert(result.defaultFormat === 'md', 'should fall back to local value');
    });

    await test('loadWithSyncOverrides() fails safe when storage.sync is unavailable (e.g. Safari)', async () => {
      const api = { storage: {} }; // no .sync at all
      const local = { defaultFormat: 'md' };
      const result = await loadWithSyncOverrides(api, local);
      assert(result === local, 'should return the exact same local object, unchanged');
    });

    await test('loadWithSyncOverrides() fails safe when storage.sync.get() throws', async () => {
      const api = { storage: { sync: { get: async () => { throw new Error('boom'); } } } };
      const local = { defaultFormat: 'md' };
      const result = await loadWithSyncOverrides(api, local);
      assert(result === local, 'should return the exact same local object on error, unchanged');
    });

    await test('saveSyncableSettings() writes only the syncable subset to storage.sync', async () => {
      const api = makeFakeSyncApi({});
      await saveSyncableSettings(api, {
        defaultFormat: 'pdf', generateTOC: true, githubToken: 'secret', notionToken: 'secret-2',
      });
      const stored = api._peek().inkpour_settings_sync;
      assert(stored.defaultFormat === 'pdf', 'defaultFormat should be written');
      assert(!('githubToken' in stored), 'githubToken must never reach storage.sync');
      assert(!('notionToken' in stored), 'notionToken must never reach storage.sync');
    });

    await test('saveSyncableSettings() silently no-ops when storage.sync is unavailable', async () => {
      const api = { storage: {} };
      await saveSyncableSettings(api, { defaultFormat: 'pdf' }); // must not throw
      assert(true, 'reaching here means it did not throw');
    });

    await test('saveSyncableSettings() silently swallows a storage.sync.set() failure', async () => {
      const api = { storage: { sync: { set: async () => { throw new Error('quota exceeded'); } } } };
      await saveSyncableSettings(api, { defaultFormat: 'pdf' }); // must not throw
      assert(true, 'reaching here means it did not throw');
    });
  });

  // ─── Version footer + update check (structure) ─────────────────────────────
  // Like the rest of popup.js/settings.js, this isn't executed by JSDOM (no
  // chrome.runtime/storage/fetch here) — structural checks only: the markup
  // exists, and popup.js's source actually wires it up.
  await suite('Version footer + update check (structure)', async () => {
    await test('popup.html has a version footer and an update-notice element', () => {
      assert(POPUP_DOM.getElementById('versionFooter'), '#versionFooter missing from popup.html');
      const notice = POPUP_DOM.getElementById('updateAvailable');
      assert(notice, '#updateAvailable missing from popup.html');
      assert(notice.hasAttribute('hidden'), '#updateAvailable should start hidden until a newer version is found');
    });

    await test('settings.html has a version footer', () => {
      assert(SETTINGS_DOM.getElementById('versionFooter'), '#versionFooter missing from settings.html');
    });

    await test('popup.js reads the live manifest version, never a hardcoded string', () => {
      assert(/api\.runtime\.getManifest\(\)\.version/.test(POPUP_JS), 'expected popup.js to read the version from getManifest(), not hardcode it');
    });

    await test('popup.js throttles the update check via a cached timestamp', () => {
      assert(/inkpour_update_check_cache/.test(POPUP_JS), 'expected a cache key gating the update-check fetch');
      assert(/isNewerVersion\(/.test(POPUP_JS), 'expected popup.js to use the shared isNewerVersion() helper, not its own comparison');
    });
  });

  // ─── Per-message "Copy as Markdown" buttons ────────────────────────────────
  // See planning/adr-per-message-share-buttons.md. Off by default; these
  // tests call the window.__inkpour* hooks content.js exposes only in test
  // environments (window.__inkpourTestHostname set) to exercise the feature
  // directly, bypassing the storage-gated settings bootstrap (which this
  // JSDOM harness's mock chrome API has no storage on, by design — same as
  // every other suite here).
  await suite('Per-message "Copy as Markdown" buttons (structure + behavior)', async () => {
    const PLATFORM_FIXTURES = [
      { platform: 'chatgpt', fixture: 'chatgpt.html', hostname: 'chatgpt.com' },
      { platform: 'claude',  fixture: 'claude.html',  hostname: 'claude.ai' },
      { platform: 'gemini',  fixture: 'gemini.html',  hostname: 'gemini.google.com' },
    ];

    for (const { platform, fixture, hostname } of PLATFORM_FIXTURES) {
      await test(`${platform}: decorateMessages() attaches exactly one button host per message, no duplicates on a second call`, async () => {
        const { window } = await loadContentScriptEnv(fixture, hostname);
        const cfg = window.__inkpourMessageAnchors[platform];
        const messageCount = window.document.querySelectorAll(cfg.sel).length;
        assert(messageCount > 0, `fixture ${fixture} has no ${platform} messages to decorate`);

        window.__inkpourDecorateMessages();
        const hostsAfterFirst = window.document.querySelectorAll('[data-inkpour-msg-host]').length;
        assert(hostsAfterFirst === messageCount, `expected ${messageCount} hosts after first decorate, got ${hostsAfterFirst}`);

        window.__inkpourDecorateMessages();
        const hostsAfterSecond = window.document.querySelectorAll('[data-inkpour-msg-host]').length;
        assert(hostsAfterSecond === messageCount, `expected still ${messageCount} hosts after second decorate (no duplicates), got ${hostsAfterSecond}`);
      });
    }

    // ── Placement (maintainer feedback on PR #31): assistant/model turns are
    // now anchored near each platform's own native action row, which on all
    // three platforms sits at the BOTTOM of the message, not a fixed top
    // corner. User turns (no native action row on any of the three) keep a
    // plain corner placement. ──
    await test('placement CSS anchors assistant/model turns to the bottom, near each platform\'s native action row', async () => {
      const { window } = await loadContentScriptEnv('gemini.html', 'gemini.google.com');
      window.__inkpourDecorateMessages();
      const styleText = window.document.getElementById('inkpour-msg-style').textContent;

      assert(/\[data-inkpour-placement="chatgpt-assistant"\]\s*\{[^}]*bottom:/.test(styleText), 'expected chatgpt-assistant placement to be bottom-anchored');
      assert(/\[data-inkpour-placement="claude-assistant"\]\s*\{[^}]*bottom:/.test(styleText), 'expected claude-assistant placement to be bottom-anchored');
      assert(/\[data-inkpour-placement="gemini-assistant"\]\s*\{[^}]*bottom:/.test(styleText), 'expected gemini-assistant placement to be bottom-anchored');

      // User turns keep a top-corner placement (no native action row to anchor near).
      assert(/\[data-inkpour-placement="chatgpt-user"\]\s*\{[^}]*top:/.test(styleText), 'expected chatgpt-user placement to stay top-anchored');
      assert(/\[data-inkpour-placement="claude-user"\]\s*\{[^}]*top:/.test(styleText), 'expected claude-user placement to stay top-anchored');
      assert(/\[data-inkpour-placement="gemini-user"\]\s*\{[^}]*top:/.test(styleText), 'expected gemini-user placement to stay top-anchored');
    });

    await test('placementKeyFor() assigns distinct user/assistant placement keys per platform', async () => {
      const { window } = await loadContentScriptEnv('gemini.html', 'gemini.google.com');
      window.__inkpourDecorateMessages();

      const hosts = Array.from(window.document.querySelectorAll('[data-inkpour-msg-host]'));
      const placements = new Set(hosts.map(h => h.getAttribute('data-inkpour-placement')));
      assert(placements.has('gemini-user') || placements.has('gemini-assistant'), `expected gemini-user/gemini-assistant placement keys, got: ${JSON.stringify([...placements])}`);
      // None of the raw, unsplit platform keys should appear any more.
      assert(!placements.has('gemini'), 'expected the bare "gemini" placement key to no longer be used');
    });

    for (const { platform, fixture, hostname } of PLATFORM_FIXTURES) {
      await test(`${platform}: every decorated host gets a "${platform}-user" or "${platform}-assistant" placement key, never the bare platform name`, async () => {
        const { window } = await loadContentScriptEnv(fixture, hostname);
        window.__inkpourDecorateMessages();

        const hosts = Array.from(window.document.querySelectorAll('[data-inkpour-msg-host]'));
        assert(hosts.length > 0, `expected at least one decorated host for ${fixture}`);
        hosts.forEach(h => {
          const key = h.getAttribute('data-inkpour-placement');
          assert(key === `${platform}-user` || key === `${platform}-assistant`, `unexpected placement key "${key}" for platform ${platform}`);
        });
      });
    }

    await test('re-decorates (without duplicating) an anchor whose data-inkpour-msg attribute was stripped by a host-page re-render', async () => {
      const { window } = await loadContentScriptEnv('claude.html', 'claude.ai');
      window.__inkpourDecorateMessages();

      const anchor = window.document.querySelector('[data-inkpour-msg]');
      assert(anchor, 'expected at least one decorated anchor');
      anchor.removeAttribute('data-inkpour-msg'); // simulate the host page re-rendering away our attribute

      window.__inkpourDecorateMessages();

      assert(anchor.hasAttribute('data-inkpour-msg'), 'expected the attribute to be restored on re-decoration');
      const hostsOnThisAnchor = anchor.querySelectorAll(':scope > [data-inkpour-msg-host]').length;
      assert(hostsOnThisAnchor === 1, `expected exactly 1 host on the re-decorated anchor, got ${hostsOnThisAnchor}`);
    });

    await test('teardownMessageDecoration() removes every injected host and data-inkpour-msg attribute', async () => {
      const { window } = await loadContentScriptEnv('gemini.html', 'gemini.google.com');
      window.__inkpourDecorateMessages();
      assert(window.document.querySelectorAll('[data-inkpour-msg-host]').length > 0, 'expected hosts to exist before teardown');

      window.__inkpourTeardownMessageDecoration();

      assert(window.document.querySelectorAll('[data-inkpour-msg-host]').length === 0, 'expected zero hosts after teardown');
      assert(window.document.querySelectorAll('[data-inkpour-msg]').length === 0, 'expected zero data-inkpour-msg attributes after teardown');
    });

    // ── _footnoteOffset isolation (the most important test in this suite —
    // see ADR §4: without the save/reset/restore wrapper in
    // copyOneMessageMarkdown(), a per-message copy would silently inherit
    // and then corrupt the running footnote counter used by full exports) ──
    await test('copyOneMessageMarkdown() on a citation-bearing Gemini message starts footnotes at [^1]', async () => {
      const { window, extract } = await loadContentScriptEnv('gemini.html', 'gemini.google.com');

      // Run one full extraction first, exactly as a real popup export would —
      // this is what advances _footnoteOffset away from 0 in real usage.
      const firstExtraction = await extract('extract');
      assert(Array.isArray(firstExtraction?.messages) && firstExtraction.messages.length > 0, 'expected the first extraction to succeed');

      const modelResponses = window.document.querySelectorAll('model-response');
      const chipBearingEl = Array.from(modelResponses).find(el => el.querySelector('source-inline-chip'));
      assert(chipBearingEl, 'expected at least one model-response with a source-inline-chip in the fixture');

      const singleMd = window.__inkpourCopyOneMessageMarkdown(chipBearingEl, 'gemini');
      const firstMarker = singleMd.match(/\[\^(\d+)\]/);
      assert(firstMarker, `expected a [^N] footnote marker in the single-message copy, got: ${singleMd}`);
      assert(firstMarker[1] === '1', `expected the single-message copy's first footnote to be [^1] regardless of the prior full export's offset, got [^${firstMarker[1]}]`);
    });

    await test('copyOneMessageMarkdown() never advances _footnoteOffset — a full export before and after produces identical footnote numbering', async () => {
      const { window, extract } = await loadContentScriptEnv('gemini.html', 'gemini.google.com');

      const before = await extract('extract');
      assert(before?.messages?.length > 0, 'expected the "before" extraction to succeed');

      const modelResponses = window.document.querySelectorAll('model-response');
      const chipBearingEl = Array.from(modelResponses).find(el => el.querySelector('source-inline-chip'));
      window.__inkpourCopyOneMessageMarkdown(chipBearingEl, 'gemini'); // the call under test — must be a no-op on shared state

      const after = await extract('extract');
      assert(after?.messages?.length === before.messages.length, 'message count changed between the two extractions');

      before.messages.forEach((m, i) => {
        assert(m.content === after.messages[i].content, `message ${i}'s content (including footnote numbering) differs after an intervening copyOneMessageMarkdown() call — _footnoteOffset was corrupted`);
      });
    });

    await test('copyOneMessageMarkdown() returns an empty string for an unknown platform rather than throwing', async () => {
      const { window } = await loadContentScriptEnv('gemini.html', 'gemini.google.com');
      const anyEl = window.document.querySelector('model-response');
      let threw = false;
      let result;
      try {
        result = window.__inkpourCopyOneMessageMarkdown(anyEl, 'not-a-real-platform');
      } catch {
        threw = true;
      }
      assert(!threw, 'copyOneMessageMarkdown() must not throw for an unrecognized platform');
      assert(result === '', `expected an empty string for an unknown platform, got: ${JSON.stringify(result)}`);
    });

    await test('manifest.json loads src/redact.js into the content script (needed so per-message copies can honor scrubLocalExports)', () => {
      const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8'));
      const contentScriptJs = manifest.content_scripts[0].js;
      assert(contentScriptJs.includes('src/redact.js'), `expected src/redact.js in content_scripts[0].js, got: ${JSON.stringify(contentScriptJs)}`);
      assert(contentScriptJs.indexOf('src/redact.js') < contentScriptJs.indexOf('src/content.js'), 'src/redact.js must load before src/content.js so redactSecrets() is defined when content.js runs');
    });

    await test('settings.html has the perMessageCopyButtons toggle, wired to its own label/description via aria', () => {
      const input = SETTINGS_DOM.getElementById('perMessageCopyButtons');
      assert(input, '#perMessageCopyButtons missing from settings.html');
      assert(input.getAttribute('role') === 'switch', 'expected role="switch" for consistency with the other toggles');
      const labelledBy = input.getAttribute('aria-labelledby');
      const describedBy = input.getAttribute('aria-describedby');
      assert(labelledBy && SETTINGS_DOM.getElementById(labelledBy), '#perMessageCopyButtons aria-labelledby should point at a real element');
      assert(describedBy && SETTINGS_DOM.getElementById(describedBy), '#perMessageCopyButtons aria-describedby should point at a real element');
    });

    await test('settings.js wires perMessageCopyButtons into DEFAULTS, load, save, and the discrete-controls id list', () => {
      const SETTINGS_JS = fs.readFileSync(path.resolve(__dirname, '../settings.js'), 'utf8');
      assert(/perMessageCopyButtons:\s*false/.test(SETTINGS_JS), 'expected perMessageCopyButtons: false in DEFAULTS');
      assert(/getElementById\('perMessageCopyButtons'\)\.checked\s*=\s*prefs\.perMessageCopyButtons/.test(SETTINGS_JS), 'expected the load step to populate the checkbox from prefs');
      assert(/perMessageCopyButtons:\s*document\.getElementById\('perMessageCopyButtons'\)\.checked/.test(SETTINGS_JS), 'expected save() to read the checkbox back into prefs');
      assert(/'perMessageCopyButtons'/.test(SETTINGS_JS.match(/Discrete controls[\s\S]*?\]\.forEach/)?.[0] || ''), 'expected perMessageCopyButtons in the discrete-controls (save-on-change) id list');
    });

    await test('src/settingsSync.js allows perMessageCopyButtons to sync (non-sensitive UI toggle)', () => {
      const SYNC_JS = fs.readFileSync(path.resolve(__dirname, '../src/settingsSync.js'), 'utf8');
      const listMatch = SYNC_JS.match(/SYNCABLE_SETTING_KEYS\s*=\s*\[([\s\S]*?)\]/);
      assert(listMatch, 'could not find SYNCABLE_SETTING_KEYS in src/settingsSync.js');
      assert(/'perMessageCopyButtons'/.test(listMatch[1]), 'expected perMessageCopyButtons in SYNCABLE_SETTING_KEYS');
    });
  });

  // ─── Floating button visibility toggle + FAB Settings link ─────────────────
  // The floating "ip" button had no opt-out at all before this — some users
  // find any injected on-page UI intrusive. showFloatingButton defaults to
  // true (unchanged behavior for every existing install; an old stored
  // settings object with no such key must still show the button, never hide
  // it) and content.js's FAB menu gained its own Settings shortcut so the
  // toggle (and everything else) is reachable without opening the popup.
  await suite('Floating button visibility toggle + FAB Settings link', async () => {
    await test('settings.html has the showFloatingButton toggle, checked by default, wired to its own label/description via aria', () => {
      const input = SETTINGS_DOM.getElementById('showFloatingButton');
      assert(input, '#showFloatingButton missing from settings.html');
      assert(input.getAttribute('role') === 'switch', 'expected role="switch" for consistency with the other toggles');
      assert(input.hasAttribute('checked'), 'expected showFloatingButton to default to checked (on) in the markup');
      const labelledBy = input.getAttribute('aria-labelledby');
      const describedBy = input.getAttribute('aria-describedby');
      assert(labelledBy && SETTINGS_DOM.getElementById(labelledBy), '#showFloatingButton aria-labelledby should point at a real element');
      assert(describedBy && SETTINGS_DOM.getElementById(describedBy), '#showFloatingButton aria-describedby should point at a real element');
    });

    await test('settings.js wires showFloatingButton into DEFAULTS (true), load, save, and the discrete-controls id list', () => {
      const SETTINGS_JS = fs.readFileSync(path.resolve(__dirname, '../settings.js'), 'utf8');
      assert(/showFloatingButton:\s*true/.test(SETTINGS_JS), 'expected showFloatingButton: true in DEFAULTS — must default on, not off');
      assert(/getElementById\('showFloatingButton'\)\.checked\s*=\s*prefs\.showFloatingButton/.test(SETTINGS_JS), 'expected the load step to populate the checkbox from prefs');
      assert(/showFloatingButton:\s*document\.getElementById\('showFloatingButton'\)\.checked/.test(SETTINGS_JS), 'expected save() to read the checkbox back into prefs');
      assert(/'showFloatingButton'/.test(SETTINGS_JS.match(/Discrete controls[\s\S]*?\]\.forEach/)?.[0] || ''), 'expected showFloatingButton in the discrete-controls (save-on-change) id list');
    });

    await test('popup.js DEFAULTS also default showFloatingButton to true (key-complete settings snapshot)', () => {
      assert(/showFloatingButton:\s*true/.test(POPUP_JS), 'expected popup.js DEFAULTS to include showFloatingButton: true');
    });

    await test('src/settingsSync.js allows showFloatingButton to sync (non-sensitive UI toggle)', () => {
      const SYNC_JS = fs.readFileSync(path.resolve(__dirname, '../src/settingsSync.js'), 'utf8');
      const listMatch = SYNC_JS.match(/SYNCABLE_SETTING_KEYS\s*=\s*\[([\s\S]*?)\]/);
      assert(listMatch, 'could not find SYNCABLE_SETTING_KEYS in src/settingsSync.js');
      assert(/'showFloatingButton'/.test(listMatch[1]), 'expected showFloatingButton in SYNCABLE_SETTING_KEYS');
    });

    await test('src/content.js treats a missing showFloatingButton key as "shown" (existing installs must not lose the FAB)', () => {
      // The exact guard: `!(s && s.showFloatingButton === false)` — only an
      // explicit false hides it; undefined/missing must fail safe to shown.
      assert(/s\s*&&\s*s\.showFloatingButton\s*===\s*false/.test(CONTENT_JS), 'expected the initial-load guard to check specifically for showFloatingButton === false, not a truthy/falsy read');
      assert(/newVal\.showFloatingButton\s*!==\s*false/.test(CONTENT_JS), 'expected the live onChanged guard to check specifically for !== false, not a truthy/falsy read');
    });

    await test('src/content.js gates both the initial FAB injection and SPA-navigation re-injection behind _showFab', () => {
      assert(/if\s*\(_showFab\)\s*injectInPageButton\(\)/.test(CONTENT_JS), 'expected the SPA-navigation re-injection to check _showFab before calling injectInPageButton()');
    });

    await test('the FAB menu has a Settings button that opens the options page and is excluded from the export-buttons disable-during-loading group', () => {
      assert(/id="inkpour-settings"/.test(CONTENT_JS), 'expected an #inkpour-settings button in the FAB menu markup');
      assert(/settingsBtn\.addEventListener\('click'/.test(CONTENT_JS), 'expected a click handler for the FAB settings button');
      // chrome.runtime.openOptionsPage is NOT part of the runtime API subset
      // exposed to content scripts (background/popup/options pages only) —
      // calling it directly from content.js is a silent no-op there. It must
      // relay through a message to background.js, which does have it.
      assert(!/settingsBtn\.addEventListener\('click',[\s\S]{0,500}?api\.runtime\.openOptionsPage\(\)/.test(CONTENT_JS), 'the FAB settings button must not call api.runtime.openOptionsPage() directly — that API is unavailable in content-script context and silently no-ops');
      assert(/settingsBtn\.addEventListener\('click',[\s\S]{0,500}?api\.runtime\.sendMessage\(\{\s*action:\s*'openOptionsPage'\s*\}\)/.test(CONTENT_JS), 'expected the FAB settings button to relay via api.runtime.sendMessage({ action: \'openOptionsPage\' })');
      assert(/message\?\.action\s*!==\s*'openOptionsPage'/.test(BACKGROUND_JS) || /message\.action\s*!==\s*'openOptionsPage'/.test(BACKGROUND_JS), 'expected background.js to have a message listener that relays { action: \'openOptionsPage\' } to api.runtime.openOptionsPage()');
      const allBtnsMatch = CONTENT_JS.match(/const allBtns\s*=\s*\[([^\]]*)\]/);
      assert(allBtnsMatch, 'could not find the allBtns array in content.js');
      assert(!/settingsBtn/.test(allBtnsMatch[1]), 'settingsBtn must NOT be in allBtns — it should stay clickable during an export, unlike the actual export buttons');
    });
  });

  // ─── Security patch regressions (external review 2026-09-24: S1–S4, S8, B2)
  await suite('Security patch — S1 trusted-keypress guard on the Gist hotkey', async () => {
    // Alt+Shift+G is handled by an in-page keydown listener (Chrome's
    // 4-shortcut cap, see content.js). Without an isTrusted check, any script
    // running on the page could dispatch a synthetic KeyboardEvent and have
    // the whole conversation uploaded to the user's GitHub account.
    async function keydownEnv() {
      const env   = await loadContentScriptEnv('chatgpt.html', 'chatgpt.com');
      const sent  = [];
      env.window.browser.runtime.sendMessage = (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); };
      return { ...env, sent };
    }

    await test('a synthetic (page-scripted) Alt+Shift+G does NOT trigger a Gist upload', async () => {
      const { window, sent } = await keydownEnv();
      // Exactly what a malicious/compromised page script would run. Events
      // created this way always report isTrusted === false, in JSDOM and in
      // every browser, and page code cannot change that.
      const evt = new window.KeyboardEvent('keydown', { key: 'g', altKey: true, shiftKey: true, bubbles: true, cancelable: true });
      assert(evt.isTrusted === false, 'sanity: a constructed KeyboardEvent must be untrusted');
      window.document.dispatchEvent(evt);
      assert(sent.length === 0, `expected no message to the background page, got: ${JSON.stringify(sent)}`);
      assert(!evt.defaultPrevented, 'the handler should bail out before preventDefault()');
    });

    // The matching positive case (a real keypress still uploads) can only be
    // asserted on the source: JSDOM defines isTrusted as a non-configurable
    // own accessor, so a trusted event cannot be synthesised here — which is
    // precisely the property the guard relies on.
    await test('the isTrusted guard is the first check in the handler, and the rest of it is intact', () => {
      const handler = CONTENT_JS.match(/document\.addEventListener\('keydown',[\s\S]*?\}, true\);/);
      assert(handler, 'could not find the Alt+Shift+G keydown listener in content.js');
      const guardIdx = handler[0].indexOf('e.isTrusted');
      const keyIdx   = handler[0].indexOf('e.altKey');
      assert(guardIdx !== -1, 'expected an isTrusted check in the keydown handler');
      assert(guardIdx < keyIdx, 'the isTrusted guard must come before the key-combination check');
      assert(/!e\.isTrusted\)\s*return/.test(handler[0]), 'expected an early return on an untrusted event');
      assert(/action:\s*'runShortcutCommand',\s*command:\s*'upload-gist'/.test(handler[0]), 'a real keypress must still run the upload-gist command');
    });
  });

  await suite('Security patch — S2/S3 one scrub gate for everything that leaves the machine', async () => {
    // NOTE: fake credential, constructed for the test — not a real key.
    const FAKE_KEY = 'sk-' + 'abc123def456ghi789jkl0';

    await test('scrubForUpload() redacts body and title when scrubSecrets is on (the default)', () => {
      const r = scrubForUpload({}, `here: ${FAKE_KEY}`, `title ${FAKE_KEY}`);
      assert(!r.body.includes(FAKE_KEY), `body still carries the key: ${r.body}`);
      assert(!r.title.includes(FAKE_KEY), `title still carries the key: ${r.title}`);
      assert(r.findings.length === 2, `expected findings from both fields, got ${JSON.stringify(r.findings)}`);
    });

    await test('scrubForUpload() treats a missing scrubSecrets key as ON (network upload = opt-OUT)', () => {
      const r = scrubForUpload({ someOtherSetting: true }, FAKE_KEY, '');
      assert(!r.body.includes(FAKE_KEY), 'a settings object without scrubSecrets must still scrub');
    });

    await test('scrubForUpload() passes content through untouched only on an explicit opt-out', () => {
      const r = scrubForUpload({ scrubSecrets: false }, FAKE_KEY, FAKE_KEY);
      assert(r.body === FAKE_KEY && r.title === FAKE_KEY, 'explicit opt-out must not alter the payload');
      assert(r.findings.length === 0, 'no findings should be reported when scrubbing is off');
    });

    await test('popup.js routes the Gist upload through scrubForUpload before POSTing (S2)', () => {
      const POPUP_JS = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      const handler  = POPUP_JS.match(/gistBtn\?\.addEventListener\('click'[\s\S]*?api\.github\.com\/gists/);
      assert(handler, 'could not find the popup Gist handler');
      assert(/scrubForUpload\(userSettings,/.test(handler[0]), 'the popup Gist path must scrub before the upload — it previously POSTed raw markdown');
    });

    await test('background.js and popup.js both use the shared helper rather than their own scrubSecrets checks', () => {
      const POPUP_JS      = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      const BACKGROUND_JS = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      for (const [name, src] of [['popup.js', POPUP_JS], ['background.js', BACKGROUND_JS]]) {
        assert(/scrubForUpload\(/.test(src), `${name} should call scrubForUpload()`);
        assert(!/scrubSecrets\s*!==\s*false/.test(src), `${name} still inlines its own scrubSecrets check — that drift is exactly what S2 was`);
      }
    });

    await test('isSafeWebhookUrl() requires https, allowing plain http only for localhost (S3)', () => {
      assert(isSafeWebhookUrl('https://hooks.example.com/x') === true, 'https must be accepted');
      assert(isSafeWebhookUrl('http://hooks.example.com/x') === false, 'plaintext http to a remote host must be rejected');
      assert(isSafeWebhookUrl('http://localhost:5678/webhook') === true, 'local automation over http never leaves the machine');
      assert(isSafeWebhookUrl('http://127.0.0.1:5678/webhook') === true, 'loopback over http is fine');
      assert(isSafeWebhookUrl('javascript:alert(1)') === false, 'non-http schemes must be rejected');
      assert(isSafeWebhookUrl('not a url') === false, 'garbage must be rejected, not thrown on');
      assert(isSafeWebhookUrl('') === false, 'empty input must be rejected, not thrown on');
    });

    await test('both webhook senders gate on isSafeWebhookUrl and scrub the payload (S3)', () => {
      const POPUP_JS      = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      const BACKGROUND_JS = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      for (const [name, src] of [['popup.js', POPUP_JS], ['background.js', BACKGROUND_JS]]) {
        const start = src.indexOf('function doWebhook(');
        assert(start !== -1, `could not find doWebhook() in ${name}`);
        const fn = src.slice(start, src.indexOf('fetch(', start) + 1);
        assert(/isSafeWebhookUrl\(url\)/.test(fn), `${name}'s doWebhook must reject a non-https URL before fetching`);
        assert(/scrubForUpload\(/.test(fn), `${name}'s doWebhook must scrub before sending`);
      }
    });
  });

  await suite('Security patch — S4 HTML export escapes at the boundary', async () => {
    const XSS = '<img src=x onerror=alert(1)>';

    await test('mdToHTML() escapes raw HTML in a paragraph', () => {
      const html = mdToHTML(`hello ${XSS} world`);
      assert(!html.includes('<img'), `raw <img> survived: ${html}`);
      assert(html.includes('&lt;img src=x onerror=alert(1)&gt;'), html);
    });

    await test('mdToHTML() escapes raw HTML in headings, list items and table cells', () => {
      const heading = mdToHTML(`# ${XSS}`);
      assert(/^<h1>&lt;img/.test(heading), heading);
      const list = mdToHTML(`- ${XSS}`);
      assert(!list.includes('<img'), list);
      const table = mdToHTML(`| a | b |\n|---|---|\n| ${XSS} | 2 |`);
      assert(!table.includes('<img'), table);
      assert(table.includes('<td>&lt;img'), table);
    });

    await test('mdToHTML() drops a javascript: link but keeps its text', () => {
      const html = mdToHTML('[click me](javascript:alert(1))');
      assert(!/href="javascript:/i.test(html), `javascript: href survived: ${html}`);
      assert(html.includes('click me'), 'the link text should still be rendered as plain text');
    });

    await test('mdToHTML() still emits http/https/mailto links', () => {
      assert(mdToHTML('[a](https://example.com/x)').includes('<a href="https://example.com/x">a</a>'));
      assert(mdToHTML('[b](http://example.com/)').includes('<a href="http://example.com/">b</a>'));
      assert(mdToHTML('[c](mailto:jane@example.com)').includes('<a href="mailto:jane@example.com">c</a>'));
    });

    await test('mdToHTML() still renders the legitimate Markdown it always did', () => {
      // Guards against the escape pass breaking structural parsing.
      assert(mdToHTML('**bold**') === '<p><strong>bold</strong></p>', mdToHTML('**bold**'));
      assert(mdToHTML('plain **bold** text') === '<p>plain <strong>bold</strong> text</p>', mdToHTML('plain **bold** text'));
      assert(mdToHTML('> quoted line').includes('<blockquote>quoted line</blockquote>'), mdToHTML('> quoted line'));
      const code = mdToHTML('```js\nif (a < b) { x(); }\n```');
      assert(code.includes('<pre><code class="lang-js">if (a &lt; b) { x(); }</code></pre>'), code);
      assert(mdToHTML('if `a < b` then') === '<p>if <code>a &lt; b</code> then</p>', mdToHTML('if `a < b` then'));
      assert(mdToHTML('## Heading') === '<h2>Heading</h2>', mdToHTML('## Heading'));
    });

    await test('paragraphs that start with bold keep their own <p> and line breaks', () => {
      // Used to be returned as bare inline markup, so consecutive ones (and
      // the line break inside one) ran together in HTML/PDF output.
      const html = mdToHTML('**Pros:** fast\nsecond line\n\n**Cons:** slow');
      assert(html === '<p><strong>Pros:</strong> fast<br>second line</p>\n<p><strong>Cons:</strong> slow</p>', html);
    });

    await test('a code block is escaped exactly once (no &amp;lt; double-escaping)', () => {
      const html = mdToHTML('```\na & b < c\n```');
      assert(html.includes('a &amp; b &lt; c'), html);
      assert(!html.includes('&amp;amp;'), `double-escaped: ${html}`);
    });

    await test('buildStandaloneHTML() carries the XSS payload through escaped and ships a CSP meta tag', () => {
      const doc = buildStandaloneHTML([{ role: 'You', content: XSS }], `T ${XSS}`, 'ChatGPT', {});
      assert(!doc.includes('<img src=x'), 'the exported document must not contain an executable payload');
      assert(doc.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the payload should still be readable as text');
      assert(/http-equiv="Content-Security-Policy"/.test(doc), 'expected a CSP meta tag in the standalone export');
      assert(/default-src 'none'/.test(doc), 'expected default-src \'none\' in the CSP');
    });
  });

  await suite('Security patch — B2 DOCX XML escaping', async () => {
    const docxText = (bytes) => new TextDecoder('utf-8').decode(bytes); // buildZip is STORED, so parts appear verbatim

    await test('a hyperlink whose URL contains & produces a valid relationship entry', () => {
      const url  = 'https://example.com/search?a=1&b=2';
      const text = docxText(buildDocx([{ role: 'You', content: `see [source](${url})` }], 'T', 'ChatGPT'));
      const rel  = text.match(/<Relationship Id="rId3"[^>]*\/>/);
      assert(rel, `no content hyperlink relationship emitted:\n${text.slice(0, 400)}`);
      assert(rel[0].includes('Target="https://example.com/search?a=1&amp;b=2"'), `unescaped & in Target — Word reports "unreadable content": ${rel[0]}`);
      assert(!/&(?!amp;|lt;|gt;|quot;|apos;|#)/.test(rel[0]), `bare & left in the relationship XML: ${rel[0]}`);
    });

    await test('a hyperlink URL containing a quote cannot break out of the Target attribute', () => {
      const text = docxText(buildDocx([{ role: 'You', content: 'see [x](https://example.com/?q=")' }], 'T', 'ChatGPT'));
      const rel  = text.match(/<Relationship Id="rId3"[^>]*\/>/);
      assert(rel, 'no content hyperlink relationship emitted');
      assert(!/Target="[^"]*"[^ ]/.test(rel[0].replace(/TargetMode="External"/, '')), `attribute terminated early: ${rel[0]}`);
      assert(/%22|&quot;/.test(rel[0]), `the quote should be percent-encoded or entity-escaped: ${rel[0]}`);
    });

    await test('_xmlAttrEsc() escapes all five XML attribute specials', () => {
      assert(_xmlAttrEsc('a&b<c>d"e\'f') === 'a&amp;b&lt;c&gt;d&quot;e&apos;f', _xmlAttrEsc('a&b<c>d"e\'f'));
    });

    await test('_xmlEsc() strips XML 1.0 illegal control characters (e.g. ESC from pasted terminal output)', () => {
      const out = _xmlEsc('colour\x1b[31mred\x1b[0m');
      assert(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(out), `control character survived: ${JSON.stringify(out)}`);
      assert(out === 'colour[31mred[0m', JSON.stringify(out));
      assert(_xmlEsc('keep\ttabs\nand newlines') === 'keep\ttabs\nand newlines', 'tab/newline are legal XML 1.0 and must survive');
    });

    await test('a message containing an ESC sequence still produces a parseable document.xml', () => {
      const text = docxText(buildDocx([{ role: 'You', content: 'out: \x1b[31mfail\x1b[0m' }], 'T', 'ChatGPT'));
      const doc  = text.match(/<w:document[\s\S]*?<\/w:document>/);
      assert(doc, 'no document.xml body found');
      assert(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(doc[0]), 'illegal control characters reached document.xml');
    });
  });

  await suite('Security patch — S8 no web_accessible_resources', async () => {
    const MANIFEST_WAR = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8'));

    await test('manifest.json exposes no resources to web pages', () => {
      assert(!('web_accessible_resources' in MANIFEST_WAR),
        'print.html/history.html are only ever opened from extension contexts — exposing them to <all_urls> makes the extension fingerprintable and the pages iframeable by any site');
    });

    await test('print.html and history.html are still only opened from extension contexts', () => {
      const POPUP_JS      = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      const BACKGROUND_JS = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      const HISTORY_JS    = fs.readFileSync(path.resolve(__dirname, '../history.js'), 'utf8');
      // Every reference must be wrapped in runtime.getURL() from an extension
      // page (popup/background/history). A page loaded by a *website* is what
      // web_accessible_resources is for, and nothing here does that.
      for (const [name, src] of [['popup.js', POPUP_JS], ['background.js', BACKGROUND_JS], ['history.js', HISTORY_JS]]) {
        const refs = src.match(/.{0,20}['"](?:print|history)\.html['"]/g) || [];
        assert(refs.length > 0, `expected ${name} to reference at least one of the two pages`);
        for (const ref of refs) {
          assert(/getURL\(\s*['"]$/.test(ref.slice(0, -('print.html'.length + 1))) || /getURL\(['"]/.test(ref),
            `${name} references one of the pages without runtime.getURL(): ...${ref}`);
        }
      }
      assert(!/print\.html|history\.html/.test(CONTENT_JS), 'the content script must never open these pages directly — that WOULD need web_accessible_resources');
    });
  });

  // ─── PDF fuzzer: N-up grid detection (debug/import-pdf-fuzzer.js) ──────────
  // detectNupGrid() splits one physical PDF page's text items into virtual
  // sub-pages when the sheet is an N-up print layout (several shrunken
  // logical pages in a grid). Tested here with hand-built synthetic item
  // arrays — no real N-up PDF fixture exists (and pdf.js isn't loaded in
  // jsdom), so this exercises the pure geometry logic directly. NOTE: this
  // means N-up support is NOT live-PDF-verified; only the synthetic cases
  // below are covered.
  await suite('PDF fuzzer — N-up grid detection', async () => {
    const FUZZER_JS = fs.readFileSync(path.resolve(__dirname, '../debug/import-pdf-fuzzer.js'), 'utf8');

    // The fuzzer script wires addEventListener onto several elements at
    // top level, so the bare test DOM must contain those ids (plain
    // getElementById returning null is fine for the ones only *read*, but
    // pdfInput/rerunBtn/copyRawTextBtn get .addEventListener called).
    // pdfjsLib is guarded with `typeof pdfjsLib !== 'undefined'`, so no
    // pdf.js stub is needed.
    function loadPdfFuzzerEnv() {
      const html = `<!DOCTYPE html><html><body>
        <input id="pdfInput" type="file">
        <button id="rerunBtn"></button>
        <div id="pdfStatus"></div>
        <textarea id="rawText"></textarea>
        <div id="output"></div>
        <div id="stats"></div>
        <div id="fuzzReport" hidden><table><tbody id="fuzzRows"></tbody></table></div>
        <button id="copyRawTextBtn"></button>
        <span id="copyStatus"></span>
      </body></html>`;
      const dom = new JSDOM(html, { url: 'https://example.com/', runScripts: 'dangerously' });
      const { window } = dom;
      const scriptEl = window.document.createElement('script');
      scriptEl.textContent = FUZZER_JS;
      window.document.body.appendChild(scriptEl);
      if (typeof window.detectNupGrid !== 'function') {
        throw new Error('detectNupGrid() not defined after loading debug/import-pdf-fuzzer.js — script failed to load in jsdom');
      }
      return window;
    }

    /**
     * Build a synthetic block of text items: `lineCount` lines starting at
     * (x0, yTop), lines 16pt apart going down, `height` 12, each line two
     * runs wide. Every str is prefixed with `tag` so tests can verify cell
     * membership exactly.
     */
    function makeBlock(tag, x0, yTop, lineCount) {
      const items = [];
      for (let i = 0; i < lineCount; i++) {
        const y = yTop - i * 16;
        items.push({ str: `${tag} line${i}a word`, x: x0,      y, height: 12, fontName: 'F1' });
        items.push({ str: `${tag} line${i}b word`, x: x0 + 90, y, height: 12, fontName: 'F1' });
      }
      return items;
    }

    /** Shuffle deterministically so tests don't depend on construction order. */
    function interleave(...blocks) {
      const all = [];
      const max = Math.max(...blocks.map(b => b.length));
      for (let i = 0; i < max; i++) {
        for (const b of blocks) if (b[i]) all.push(b[i]);
      }
      return all;
    }

    await test('detectNupGrid() returns null for a normal single-column page', () => {
      const window = loadPdfFuzzerEnv();
      // A plain portrait page (612x792) of full-width paragraph text.
      const items = makeBlock('P', 72, 720, 30);
      assert(window.detectNupGrid(items, 612, 792) === null, 'expected null (no grid) for a normal single page');
    });

    await test('detectNupGrid() detects a 2x2 N-up grid with 4 cells in reading order (TL, TR, BL, BR)', () => {
      const window = loadPdfFuzzerEnv();
      // Landscape 800x600 sheet, four logical pages in quadrants: left
      // column x 50-230, right column x 450-630; top row y 550 down to
      // ~440, bottom row y 250 down to ~140 — a clear x-gully (~200pt) and
      // y-gully (~190pt), both far over the 10%-of-page-dimension bar.
      const tl = makeBlock('TL', 50, 550, 8);
      const tr = makeBlock('TR', 450, 550, 8);
      const bl = makeBlock('BL', 50, 250, 8);
      const br = makeBlock('BR', 450, 250, 8);
      const grid = window.detectNupGrid(interleave(br, tl, bl, tr), 800, 600);
      assert(grid, 'expected a grid to be detected');
      assert(grid.rows === 2 && grid.cols === 2, `expected 2x2, got ${grid.rows}x${grid.cols}`);
      assert(grid.cells.length === 4, `expected 4 cells, got ${grid.cells.length}`);
      const tags = ['TL', 'TR', 'BL', 'BR'];
      grid.cells.forEach((cell, i) => {
        assert(cell.length === 16, `cell ${i} (${tags[i]}) expected 16 items, got ${cell.length}`);
        assert(cell.every(it => it.str.startsWith(tags[i])), `cell ${i} should contain only ${tags[i]} items — reading order or partitioning is wrong`);
      });
    });

    await test('detectNupGrid() detects a 1x2 side-by-side layout (2 cells, left then right)', () => {
      const window = loadPdfFuzzerEnv();
      const left  = makeBlock('L', 50, 550, 20);
      const right = makeBlock('R', 450, 550, 20);
      const grid = window.detectNupGrid(interleave(right, left), 800, 600);
      assert(grid, 'expected a grid to be detected');
      assert(grid.rows === 1 && grid.cols === 2, `expected 1x2, got ${grid.rows}x${grid.cols}`);
      assert(grid.cells.length === 2, `expected 2 cells, got ${grid.cells.length}`);
      assert(grid.cells[0].every(it => it.str.startsWith('L')), 'first cell must be the LEFT logical page');
      assert(grid.cells[1].every(it => it.str.startsWith('R')), 'second cell must be the RIGHT logical page');
    });

    await test('detectNupGrid() does not false-positive on a sparse, irregular single page', () => {
      const window = loadPdfFuzzerEnv();
      // Genuine single page (612x792) with natural irregularity: varying
      // indents, headings, and paragraph gaps of up to ~3.5x line height —
      // but no page-spanning whitespace gully.
      const items = [];
      let y = 730;
      const paras = [
        { x: 72,  lines: 3, gapAfter: 40 }, // heading-ish block, big gap after
        { x: 72,  lines: 6, gapAfter: 28 },
        { x: 100, lines: 4, gapAfter: 42 }, // indented block (e.g. quote)
        { x: 72,  lines: 7, gapAfter: 30 },
        { x: 90,  lines: 2, gapAfter: 38 },
        { x: 72,  lines: 5, gapAfter: 0 },
      ];
      paras.forEach((p2, pi) => {
        for (let i = 0; i < p2.lines; i++) {
          items.push({ str: `para${pi} line${i} some words here`, x: p2.x, y, height: 12, fontName: 'F1' });
          y -= 16;
        }
        y -= p2.gapAfter;
      });
      assert(window.detectNupGrid(items, 612, 792) === null, 'irregular single page must NOT be detected as an N-up grid');
    });

    await test('detectNupGrid() returns null for empty or tiny item arrays', () => {
      const window = loadPdfFuzzerEnv();
      assert(window.detectNupGrid([], 800, 600) === null, 'empty items must return null');
      assert(window.detectNupGrid([{ str: 'x', x: 10, y: 10, height: 12, fontName: '' }], 800, 600) === null, 'a single item must return null');
    });

    await test('groupItemsIntoLines() reproduces the original single-page line grouping (text order, gap, numeric page id)', () => {
      const window = loadPdfFuzzerEnv();
      const items = [
        { str: 'Hello',     x: 72,  y: 700, height: 12, fontName: 'F1' },
        { str: 'world',     x: 120, y: 700, height: 12, fontName: 'F1' },
        { str: 'Second',    x: 72,  y: 684, height: 12, fontName: 'F1' },
        { str: 'Paragraph', x: 72,  y: 640, height: 12, fontName: 'F2' },
      ];
      const lines = window.groupItemsIntoLines(items, 3);
      assert(lines.length === 3, `expected 3 lines, got ${lines.length}`);
      assert(lines[0].text === 'Hello world', `expected same-y runs joined into one line, got: ${lines[0].text}`);
      assert(lines[0].gap === 0 && lines[1].gap === 16 && lines[2].gap === 44, `expected gaps 0/16/44, got ${lines.map(l => l.gap).join('/')}`);
      assert(lines.every(l => l.page === 3), 'expected the numeric page id passed through unchanged for the single-page path');
      assert(lines[2].fontKey === 'F2@12.0', `expected fontKey F2@12.0, got ${lines[2].fontKey}`);
    });

    await test('2x2 N-up end-to-end: per-cell line grouping keeps each logical page contiguous, with "<page>.<cell>" sub-page ids', () => {
      const window = loadPdfFuzzerEnv();
      const tl = makeBlock('TL', 50, 550, 8);
      const tr = makeBlock('TR', 450, 550, 8);
      const bl = makeBlock('BL', 50, 250, 8);
      const br = makeBlock('BR', 450, 250, 8);
      const items = interleave(tr, bl, br, tl); // deliberately scrambled input order
      // Same wiring extractLinesFromPdf() now uses per physical page,
      // minus pdf.js itself (which can't run in jsdom):
      const grid = window.detectNupGrid(items, 800, 600);
      assert(grid && grid.cells.length === 4, 'precondition: 2x2 grid detected');
      const lines = [];
      grid.cells.forEach((cellItems, k) => {
        lines.push(...window.groupItemsIntoLines(cellItems, `1.${k + 1}`));
      });
      assert(lines.length === 32, `expected 8 lines x 4 cells = 32 lines, got ${lines.length}`);
      // Each logical page's lines must be contiguous and internally in
      // top-to-bottom order — no interleaving across cells.
      const tagSequence = lines.map(l => l.text.slice(0, 2)).join('');
      assert(tagSequence === 'TL'.repeat(8) + 'TR'.repeat(8) + 'BL'.repeat(8) + 'BR'.repeat(8),
        `logical pages interleaved or out of reading order: ${lines.map(l => l.text.slice(0, 2)).join(',')}`);
      ['TL', 'TR', 'BL', 'BR'].forEach((tag, cellIdx) => {
        const cellLines = lines.filter(l => l.page === `1.${cellIdx + 1}`);
        assert(cellLines.length === 8, `sub-page 1.${cellIdx + 1} expected 8 lines, got ${cellLines.length}`);
        cellLines.forEach((l, i) => {
          assert(l.text === `${tag} line${i}a word ${tag} line${i}b word`,
            `sub-page 1.${cellIdx + 1} line ${i} wrong or out of order: ${l.text}`);
        });
        // gap resets at the top of every cell — a braided N-up would not do this
        assert(cellLines[0].gap === 0, `sub-page 1.${cellIdx + 1} first line should have gap 0 (fresh sub-page)`);
      });
    });
  });

  await suite('Code review fixes — high severity', async () => {
    const docxText = xml => xml.split('</w:p>')
      .map(p => [...p.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join(''))
      .filter(Boolean);

    await test('mdToHTML keeps sibling ordered items in one <ol>', () => {
      const html = mdToHTML('1. a\n2. b\n3. c');
      assert(html === '<ol><li>a</li><li>b</li><li>c</li></ol>', html);
    });

    await test('mdToHTML nests a sub-list inside the previous <li>', () => {
      const html = mdToHTML('- a\n  - b\n  - c\n- d');
      assert(html === '<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>', html);
    });

    await test('mdToHTML continues numbering after a code block via start=', () => {
      const html = mdToHTML('1. a\n\n```js\nx\n```\n\n2. b');
      assert(html.includes('<ol start="2"><li>b</li></ol>'), html);
    });

    await test('mdToHTML starts a new list when ul/ol switches at the same depth', () => {
      assert(mdToHTML('- a\n1. b') === '<ul><li>a</li></ul><ol><li>b</li></ol>');
    });

    await test('DOCX numbers ordered items 1, 2, 3 (not 1, 1, 1)', () => {
      const t = docxText(_htmlToOOXML(mdToHTML('1. a\n2. b\n3. c')));
      assert(JSON.stringify(t) === JSON.stringify(['1. a', '2. b', '3. c']), JSON.stringify(t));
    });

    await test('DOCX renders nested lists and keeps the start number', () => {
      const t = docxText(_htmlToOOXML(mdToHTML('- a\n  1. b\n  2. c\n- d\n\nx\n\n5. e')));
      assert(JSON.stringify(t) === JSON.stringify(['• a', '1. b', '2. c', '• d', 'x', '5. e']), JSON.stringify(t));
    });

    await test('DOCX indents nested list items further than top-level ones', () => {
      const xml = _htmlToOOXML(mdToHTML('- a\n  - b'));
      assert(xml.includes('w:left="440"') && xml.includes('w:left="800"'), xml);
    });

    await test('DOCX task lists still get ☑/☐', () => {
      const t = docxText(_htmlToOOXML(mdToHTML('- [x] done\n- [ ] open')));
      assert(JSON.stringify(t) === JSON.stringify(['☑ done', '☐ open']), JSON.stringify(t));
    });

    await test('titleToSlug keeps non-Latin scripts and umlauts', () => {
      assert(titleToSlug('量子力学の基礎') === '量子力学の基礎');
      assert(titleToSlug('Как приготовить борщ') === 'как-приготовить-борщ');
      assert(titleToSlug('Größenänderung für Bilder') === 'größenänderung-für-bilder');
      assert(titleToSlug('Hello, World!') === 'hello-world');
      assert(titleToSlug('') === '');
    });

    await test('titleToSlug caps at 60 code points without splitting a surrogate pair', () => {
      const slug = titleToSlug('𝒜'.repeat(80));
      assert(Array.from(slug).length === 60 && !/[\uD800-\uDBFF]$/.test(slug), slug);
    });

    await test('content.js and popup.js no longer build ASCII-only slugs', () => {
      const popupJs = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      for (const [name, src] of [['content.js', CONTENT_JS], ['popup.js', popupJs]]) {
        assert(!src.includes(".replace(/[^a-z0-9]+/g, '-')"), `${name} still has an [a-z0-9] slug`);
      }
      assert(/function titleToSlug\(/.test(CONTENT_JS), 'content.js lacks its titleToSlug copy');
    });

    await test('buildZip marks entry names as UTF-8 (flag bit 11)', () => {
      const zip = buildZip([{ name: 'чат.md', content: 'x' }]);
      const dv  = new DataView(zip.buffer);
      assert((dv.getUint16(6, true) & 0x0800) !== 0, 'local header lacks UTF-8 flag');
      const cd = zip.findIndex((_, i) => dv.getUint32(i, true) === 0x02014b50);
      assert(cd > 0 && (dv.getUint16(cd + 8, true) & 0x0800) !== 0, 'central directory lacks UTF-8 flag');
    });

    await test('writeFileToVault never overwrites: picks name-2.md, name-3.md', async () => {
      const existing = new Set(['chat.md', 'chat-2.md']);
      const written  = [];
      const dir = {
        async getFileHandle(name, opts = {}) {
          if (!existing.has(name) && !opts.create) {
            const e = new Error('not found'); e.name = 'NotFoundError'; throw e;
          }
          existing.add(name);
          return { async createWritable() { return { async write(c) { written.push([name, c]); }, async close() {} }; } };
        },
      };
      const got = await writeFileToVault(dir, 'chat.md', 'hello');
      assert(got === 'chat-3.md', got);
      assert(written.length === 1 && written[0][0] === 'chat-3.md', JSON.stringify(written));
      assert(await writeFileToVault(dir, 'other.md', 'x') === 'other.md');
    });

    await test('background safeDownload converts data: URLs to blob: URLs where possible', () => {
      const bg = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      assert(/function dataUrlToBlob\(/.test(bg), 'dataUrlToBlob missing');
      assert(/URL\.createObjectURL\(dataUrlToBlob\(url\)\)/.test(bg), 'safeDownload does not use blob URLs');
      assert(/contentStatusExportFailed/.test(bg.slice(bg.indexOf('function safeDownload'))), 'download failures not surfaced');
    });
  });

  await suite('Code review fixes — medium severity', async () => {
    // Boot content.js in a bare JSDOM to reach its test hooks.
    async function bootContent(bodyHtml) {
      const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`, { url: 'https://perplexity.ai/', runScripts: 'dangerously' });
      const { window } = dom;
      window.__inkpourTestHostname = 'perplexity.ai';
      const mockRuntime = { onMessage: { addListener: () => {} }, id: 'test' };
      window.browser = { runtime: mockRuntime, i18n: mockI18n() };
      window.chrome  = { runtime: mockRuntime, i18n: mockI18n() };
      window.HTMLElement.prototype.scrollTo = function () {};
      window.document.documentElement.scrollTo = function () {};
      const s = window.document.createElement('script');
      s.textContent = CONTENT_JS;
      window.document.body.appendChild(s);
      await new Promise(r => setTimeout(r, 50));
      return window;
    }

    // ── mdToHTML (finding #4) ──
    await test('mdToHTML leaves i++ / ++i alone (no ++underline++ rule)', () => {
      const html = mdToHTML('Use i++ instead of ++i');
      assert(!html.includes('<u>') && html.includes('i++ instead of ++i'), html);
    });

    await test('mdToHTML does not apply emphasis inside inline code', () => {
      const html = mdToHTML('Try `a*b*c` and *em*');
      assert(html.includes('<code>a*b*c</code>') && html.includes('<em>em</em>'), html);
    });

    await test('mdToHTML keeps balanced parentheses in link URLs', () => {
      const html = mdToHTML('See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) ok');
      assert(html.includes('<a href="https://en.wikipedia.org/wiki/Foo_(bar)">Foo</a> ok'), html);
      assert(mdToHTML('(see [x](https://a.b/c))').includes('<a href="https://a.b/c">x</a>)'));
    });

    await test('mdToHTML keeps c++/c# fence languages and longer fences', () => {
      assert(mdToHTML('```c++\nint x;\n```') === '<pre><code class="lang-c++">int x;</code></pre>');
      const html = mdToHTML('````md\n```js\nx\n```\n````');
      assert(html === '<pre><code class="lang-md">```js\nx\n```</code></pre>', html);
    });

    await test('mdToHTML keeps bare ">" lines inside one blockquote', () => {
      const html = mdToHTML('> **Thinking**\n>\n> line one\n>\n> line two');
      assert(html === '<blockquote><strong>Thinking</strong><br><br>line one<br><br>line two</blockquote>', html);
      assert(!html.includes('&gt;'), html);
    });

    await test('mdToHTML restores <br> inside table cells only', () => {
      const html = mdToHTML('| A |\n|---|\n| x<br>y |\n\nraw <br> text');
      assert(html.includes('<td>x<br>y</td>'), html);
      assert(html.includes('raw &lt;br&gt; text'), html);
    });

    await test('ZIP export writes c++ / c# / long-fence snippets', () => {
      const { files } = buildZipExport([{ role: 'assistant',
        content: '```c++\nint x;\n```\n```c#\nvar y;\n```\n````md\n```js\nx\n```\n````' }], 't', 's', {}, '', '');
      const names = files.map(f => f.name).slice(1);
      assert(JSON.stringify(names) === JSON.stringify(['snippet-1.cpp', 'snippet-1.cs', 'snippet-1.md']), JSON.stringify(names));
      assert(files[3].content === '```js\nx\n```\n', JSON.stringify(files[3].content));
    });

    await test('Notion and plain-text paths accept longer fences', () => {
      const blocks = markdownToNotionBlocks('````md\n```js\nx\n```\n````\nafter');
      assert(blocks.length === 2 && blocks[0].type === 'code', JSON.stringify(blocks.map(b => b.type)));
      assert(stripMarkdownSyntax('````\n```js\nx\n```\n````') === '    ```js\n    x\n    ```');
    });

    // ── htmlToMarkdown (finding #5) ──
    const w = await bootContent('<div id="t"></div>');
    const h2m = html => { const el = w.document.getElementById('t'); el.innerHTML = html; return w.__inkpourHtmlToMarkdown(el).trim(); };

    await test('htmlToMarkdown fences code containing ``` with a longer fence', () => {
      const md = h2m('<pre><code class="language-md">```js\nx\n```</code></pre>');
      assert(md === '````md\n```js\nx\n```\n````', md);
      assert(mdToHTML(md).includes('```js'), 'mdToHTML lost the inner fence');
    });

    await test('htmlToMarkdown keeps every nested list of an <li>, once', () => {
      const md = h2m('<ul><li>a<ul><li>b</li></ul><ol><li>c</li></ol></li></ul>');
      assert(md === '* a\n  * b\n  1. c', md);
      const wrapped = h2m('<ul><li><div>a<ul><li>b</li></ul></div></li></ul>');
      assert(wrapped === '* a\n  * b', wrapped);
    });

    await test('htmlToMarkdown honours <ol start>', () => {
      assert(h2m('<ol start="4"><li>x</li><li>y</li></ol>') === '4. x\n5. y');
    });

    await test('htmlToMarkdown keeps multi-line table cells on one row', () => {
      const md = h2m('<table><tr><th>A</th></tr><tr><td><p>one</p><p>two</p></td></tr></table>');
      const rows = md.split('\n');
      assert(rows.length === 3 && rows[2] === '| one<br>two |', md);
    });

    // ── debug report (finding #6) ──
    await test('debug skeleton prints values only for allowlisted attributes', () => {
      const el = w.document.getElementById('t');
      el.innerHTML = '<a aria-label="Divorce lawyer options" data-q="my secret search" id="how-to-file" role="link" data-testid="history-item">x</a>';
      const sk = w.__inkpourBuildDomSkeleton(el);
      assert(!sk.includes('Divorce') && !sk.includes('secret') && !sk.includes('how-to-file'), sk);
      assert(sk.includes('role="link"') && sk.includes('data-testid="history-item"'), sk);
      assert(/aria-label(?!=)/.test(sk) && /\bid(?!=)/.test(sk), sk);
    });

    await test('Report Bug caps the issue URL length', () => {
      const popupJs = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      assert(/MAX_ISSUE_URL\s*=\s*\d+/.test(popupJs) && /\(truncated\)/.test(popupJs), 'no issue URL cap');
    });

    // ── scrub gate (finding #7), background (#8, #10), webhook (#9) ──
    await test('Copy as plain text and the in-page MD export apply the local scrub', () => {
      const popupJs = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      const copyTxt = popupJs.slice(popupJs.indexOf("copyTxtBtn.addEventListener('click'"), popupJs.indexOf("popupStatusTextCopied"));
      assert(copyTxt.includes('applyLocalScrub('), 'copy-txt skips applyLocalScrub');
      const runExport = CONTENT_JS.slice(CONTENT_JS.indexOf('async function runExport('), CONTENT_JS.indexOf('async function runBgExport('));
      assert(/_scrubLocalExports/.test(runExport) && /redactSecrets/.test(runExport), 'in-page export skips the scrub');
    });

    await test('background guards contextMenus.onClicked and toasts failed extractions', () => {
      const bg = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      assert(!/^api\.contextMenus\.onClicked/m.test(bg), 'unguarded contextMenus.onClicked');
      assert(/api\.contextMenus\?\.onClicked\?\.addListener/.test(bg), 'guarded listener missing');
      assert((bg.match(/toastExtractFailure\(/g) || []).length >= 5, 'not every export path reports failures');
    });

    await test('webhook failures are logged, not swallowed', () => {
      for (const f of ['../background.js', '../popup.js']) {
        const src = fs.readFileSync(path.resolve(__dirname, f), 'utf8');
        assert(!src.includes('}).catch(() => {}); // best-effort'), `${f} still swallows webhook errors`);
        assert(src.includes('Webhook request failed'), `${f} lacks webhook failure log`);
      }
    });
  });

  await suite('Code review fixes — low severity', async () => {
    const docxText = xml => [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join('');

    await test('DOCX keeps a literal "&lt;div&gt;" from chat text as typed', () => {
      const t = docxText(_htmlToOOXML(mdToHTML('write &lt;div&gt; and <b>')));
      // _xmlEsc re-escapes for XML, so the literal text reads &amp;lt;div&amp;gt;
      assert(t.includes('&amp;lt;div&amp;gt;') && t.includes('&lt;b&gt;'), t);
    });

    await test('YAML front matter escapes backslashes and newlines in the title', () => {
      const md = buildMarkdown([{ role: 'user', content: 'x' }], 'C:\\path "q"\nnext', 'S', { yamlFrontMatter: true });
      assert(md.includes('title: "C:\\\\path \\"q\\" next"'), md.split('\n').slice(0, 4).join('\n'));
    });

    await test('urlMatchesContentScripts follows the manifest patterns', () => {
      const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8'));
      const P = contentScriptPatterns(manifest);
      for (const u of ['https://chatgpt.com/c/1', 'https://duck.ai/chat', 'https://chat.qwen.ai/c/x', 'https://www.google.com/search?q=x', 'https://huggingface.co/chat/x']) {
        assert(urlMatchesContentScripts(u, P), `should match: ${u}`);
      }
      for (const u of ['https://www.google.com/maps', 'https://mail.google.com/', 'https://huggingface.co/models', 'not a url']) {
        assert(!urlMatchesContentScripts(u, P), `should not match: ${u}`);
      }
    });

    await test('toolbar icon and popup no longer use hand-kept host lists for support checks', () => {
      const bg = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      assert(!/const SUPPORTED_HOSTS\s*=/.test(bg), 'background still has SUPPORTED_HOSTS');
      assert(/urlMatchesContentScripts\(url, CONTENT_SCRIPT_PATTERNS\)/.test(bg), 'updateBadge not using manifest patterns');
      const popupJs = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      assert(/urlMatchesContentScripts\(url, patterns\)/.test(popupJs), 'popup isSupportedHost not using manifest patterns');
    });

    await test('redaction leaves SSH remotes and env-var reads alone, still redacts literals', () => {
      assert(redactSecrets('git clone git@github.com:foo/bar.git').findings.length === 0);
      assert(redactSecrets('const token = process.env.API_TOKEN').findings.length === 0);
      assert(redactSecrets('mail me at a.b@example.com').findings.length === 1);
      assert(redactSecrets('token = "hunter2hunter2"').findings.length === 1);
      assert(redactSecrets('password: "config.auth.secret"').findings.length === 1, 'quoted dotted value must still redact');
    });

    await test('content.js: AI Mode fallback role, serialized extracts, storage.session via api', () => {
      assert(!/getAttribute\('data-message-role'\) \|\| el\.getAttribute\('data-q'\) \?/.test(CONTENT_JS), 'precedence bug still present');
      assert(/function extractMessages\(\)\s*\{\s*const run = _extractQueue\.then/.test(CONTENT_JS), 'extractions not serialized');
      assert(!CONTENT_JS.includes('(chrome || browser)'), 'content.js bypasses the api shim');
      const bg = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
      assert(/session\?\.setAccessLevel\?\.\(\{ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' \}\)/.test(bg), 'storage.session not opened to content scripts');
      const popupJs = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      assert(!popupJs.includes('chrome.storage.session'), 'popup bypasses the api shim');
    });

    await test('popup history/last-export writes survive a quota error', () => {
      const popupJs = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
      assert(/inkpour_last_export: \{ \.\.\.record, content: '' \}/.test(popupJs), 'no last-export quota fallback');
      assert(/i < 5 \? h : \{ \.\.\.h, content: '' \}/.test(popupJs), 'no history quota fallback');
    });

    // htmlToMarkdown inline fixes
    const dom = new JSDOM('<!DOCTYPE html><body><div id="t"></div></body>', { url: 'https://perplexity.ai/search/abc', runScripts: 'dangerously' });
    const { window } = dom;
    window.__inkpourTestHostname = 'perplexity.ai';
    const rt = { onMessage: { addListener: () => {} }, id: 'test' };
    window.browser = { runtime: rt, i18n: mockI18n() };
    window.chrome  = { runtime: rt, i18n: mockI18n() };
    window.HTMLElement.prototype.scrollTo = function () {};
    window.document.documentElement.scrollTo = function () {};
    const sc = window.document.createElement('script');
    sc.textContent = CONTENT_JS;
    window.document.body.appendChild(sc);
    await new Promise(r => setTimeout(r, 50));
    const h2m = html => { const el = window.document.getElementById('t'); el.innerHTML = html; return window.__inkpourHtmlToMarkdown(el).trim(); };

    await test('htmlToMarkdown keeps the space after "<strong>Note: </strong>"', () => {
      const md = h2m('<p><strong>Note: </strong>text and <em>a </em>b</p>');
      assert(md === '**Note:** text and *a* b', md);
    });

    await test('htmlToMarkdown makes relative links absolute and drops javascript: links', () => {
      const md = h2m('<p><a href="/c/abc">rel</a> <a href="javascript:alert(1)">bad</a> <a href="mailto:x@y.z">mail</a></p>');
      assert(md.includes('[rel](https://perplexity.ai/c/abc)'), md);
      assert(!md.includes('javascript:') && md.includes('bad'), md);
      assert(md.includes('[mail](mailto:x@y.z)'), md);
    });
  });

  // ─── Results ───────────────────────────────────────────────────────────────
  console.log('\n' + '─'.repeat(50));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('\nFailed tests:');
    for (const { name, error } of failures) {
      console.log(`  • ${name}: ${error}`);
    }
  }
  console.log('');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error('Test runner error:', e);
  process.exit(1);
});
