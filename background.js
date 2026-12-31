/**
 * background.js — Inkpour service worker
 * Handles keyboard shortcut commands and context menus without needing the popup open.
 */

// ─── Shared utilities + secret scrubbing ──────────────────────────────────
// buildMarkdown/buildFilename/buildJSON/buildZip/... from src/utils.js and
// scanForSecrets/redactSecrets from src/redact.js.
//
// MV3's "background entry point" is not one single thing, and that matters
// here more than it looks:
//   - Chrome/Edge run this file as a SERVICE WORKER (manifest
//     `background.service_worker`), where `importScripts()` exists.
//   - Firefox MV3 and Orion (macOS *and* iOS) run it as a non-persistent
//     BACKGROUND PAGE / event page (manifest `background.scripts`), where
//     `importScripts()` does not exist at all — it is a WorkerGlobalScope
//     API, not a window one. Orion specifically ALWAYS prefers
//     `background.scripts` even when `service_worker` is also declared
//     (orionfeedback.org #13760, "Incorrect background environment
//     preference in extensions"), so the background-page path is what
//     actually runs on Orion, including Orion iOS.
// Calling `importScripts()` unconditionally therefore threw a ReferenceError
// on the *first statement of this file* in every background-page browser,
// which aborts the whole script before a single listener is registered — the
// failure mode is "the background script does nothing at all", not a partial
// one. Those browsers get utils.js/redact.js from manifest.json's
// `background.scripts` array instead (listed ahead of this file, same global
// scope, same load order), so the guard below simply skips.
if (typeof importScripts === 'function') {
  importScripts('src/utils.js');
  importScripts('src/redact.js');
}

const api = (typeof browser !== 'undefined') ? browser : chrome;

// The content script writes its "Loading older messages…" progress to
// storage.session for the popup to show. Content scripts can only use
// storage.session once the background opens it to them (Chrome default is
// trusted contexts only). Only those two progress keys ever live there.
try {
  api.storage?.session?.setAccessLevel?.({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' })?.catch?.(() => {});
} catch (_) { /* unsupported — the progress hint just doesn't show */ }

// ─── Background health beacon (Debug mode diagnostics) ────────────────────
// Remote-inspecting a background context on iOS needs a cabled Mac and
// Safari Web Inspector, which is not a realistic ask for someone running
// Orion on an iPhone — and on a browser where the background context may
// never have started at all, there is nothing to attach to anyway. So the
// background context reports its own vital signs into storage.local, where
// the popup's Debug mode UI can read them back with no tooling whatsoever
// (see getBackgroundHealth() in popup.js).
//
// Two independent signals, because they fail differently and the difference
// is the whole diagnosis:
//   1. The stored beacon below — "did this file ever finish evaluating, in
//      which context, and what has it done/thrown since". Survives the
//      service worker suspending, which live in-memory state cannot.
//   2. A live `bgPing` round-trip from the popup. If the beacon is missing
//      AND the ping fails, the background context never ran (the Orion
//      failure mode above). If the beacon exists but the ping times out, it
//      ran once and is now unreachable/suspended-without-wake — a different
//      bug entirely.
// Deliberately content-free, exactly like buildDebugReport(): API names,
// timestamps and error messages only, never chat text.

const BG_HEALTH_KEY = 'inkpour_bg_health';
const BG_CONTEXT    = (typeof importScripts === 'function') ? 'service_worker' : 'background_page';
const BG_BOOTED_AT  = new Date().toISOString();

/** Presence-only capability probe. Does not *call* anything (a probe with
 *  side effects would be worse than no probe), so it answers "is this API
 *  exposed by this browser build" — which is the question that actually
 *  differs between Chrome, Firefox, Orion macOS and Orion iOS. */
function probeBackgroundApis() {
  const has = (path) => {
    try {
      return path.split('.').reduce((o, k) => (o == null ? o : o[k]), api) != null;
    } catch { return false; }
  };
  return {
    'commands':             has('commands.onCommand'),
    'contextMenus':         has('contextMenus.create'),
    'downloads':            has('downloads.download'),
    'alarms':               has('alarms.create'),
    'action.setIcon':       has('action.setIcon'),
    'storage.local':        has('storage.local'),
    'storage.session':      has('storage.session'),
    'tabs.create':          has('tabs.create'),
    'tabs.onUpdated':       has('tabs.onUpdated'),
    'runtime.getManifest':  has('runtime.getManifest'),
    'i18n.getMessage':      has('i18n.getMessage'),
  };
}

/** Read-modify-write the beacon. Never throws and never blocks a caller:
 *  a diagnostic must not be able to break the thing it is diagnosing. */
async function writeBgHealth(patch) {
  try {
    const stored = (await api.storage.local.get(BG_HEALTH_KEY))?.[BG_HEALTH_KEY] ?? {};
    await api.storage.local.set({
      [BG_HEALTH_KEY]: { ...stored, context: BG_CONTEXT, bootedAt: BG_BOOTED_AT, ...patch },
    });
  } catch { /* storage itself may be unavailable — nothing useful to do */ }
}

/** Called from the handlers that represent "the background context actually
 *  woke up and did work", so `lastEvent`/`lastEventAt` answer "when did this
 *  thing last run" without needing it to be alive right now. */
function recordBgEvent(name) {
  writeBgHealth({ lastEvent: name, lastEventAt: new Date().toISOString() });
}

function recordBgError(where, err) {
  writeBgHealth({
    lastError: {
      where,
      message: (err && (err.message || String(err))) || 'unknown',
      at:      new Date().toISOString(),
    },
  });
}

// Catch anything that escapes a handler, so a crash is visible in the popup
// rather than only in a console nobody on iOS can open.
self.addEventListener?.('error', (e) => recordBgError('uncaught', e?.error || e?.message));
self.addEventListener?.('unhandledrejection', (e) => recordBgError('unhandledrejection', e?.reason));

// Boot record. Written once per background-context start; `bootCount` makes
// aggressive suspend/restart cycling (the other thing Orion is reported to
// do differently) visible as a number instead of a hunch.
(async () => {
  try {
    const stored = (await api.storage.local.get(BG_HEALTH_KEY))?.[BG_HEALTH_KEY] ?? {};
    await writeBgHealth({
      bootCount:   (stored.bootCount || 0) + 1,
      apiSupport:  probeBackgroundApis(),
      manifestVersion: api.runtime?.getManifest?.()?.version ?? null,
    });
  } catch { /* best-effort */ }
})();

// Liveness probe for the popup. Answers from live memory (not storage), so a
// successful reply proves the context is running *now*.
api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.action !== 'bgPing') return;
  sendResponse({
    ok:         true,
    context:    BG_CONTEXT,
    bootedAt:   BG_BOOTED_AT,
    aliveForMs: Date.now() - Date.parse(BG_BOOTED_AT),
    apiSupport: probeBackgroundApis(),
  });
  return true;
});

// ─── Safari downloads polyfill ────────────────────────────────────────────
// Safari does not implement browser.downloads — fall back to injecting a
// temporary <a download> click into the active tab via the content script.
const hasBrowserDownloads = !!(api.downloads && api.downloads.download);

// Turn a data: URL back into a Blob (base64 or percent-encoded payload).
function dataUrlToBlob(url) {
  const comma = url.indexOf(',');
  const meta  = url.slice(5, comma);           // after "data:"
  const body  = url.slice(comma + 1);
  const mime  = meta.replace(/;base64$/i, '');
  if (/;base64$/i.test(meta)) {
    const bin   = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(body)], { type: mime });
}

// Firefox refuses data: URLs in downloads.download() ("Access denied for
// URL data:…"), but runs this file as an event page where
// URL.createObjectURL exists — so hand it a blob: URL instead. Chrome's
// service worker has no createObjectURL and accepts data: URLs, so it keeps
// those. Failures are surfaced as a toast instead of vanishing.
function safeDownload(tabId, url, filename) {
  if (hasBrowserDownloads) {
    let dlUrl = url;
    if (url.startsWith('data:') && typeof URL.createObjectURL === 'function') {
      try { dlUrl = URL.createObjectURL(dataUrlToBlob(url)); } catch (_) { dlUrl = url; }
    }
    const revoke = () => {
      if (dlUrl !== url) setTimeout(() => { try { URL.revokeObjectURL(dlUrl); } catch (_) {} }, 60000);
    };
    Promise.resolve()
      .then(() => api.downloads.download({ url: dlUrl, filename, saveAs: false }))
      .then(revoke, err => {
        revoke();
        console.error('[Inkpour] download failed:', err);
        api.tabs.sendMessage(tabId, {
          action:  'showToast',
          text:    `${api.i18n.getMessage('contentStatusExportFailed')}: ${err?.message || err}`,
          variant: 'error',
        }).catch(() => {});
      });
  } else {
    // Safari path: ask content script to do the <a download> trick
    api.tabs.sendMessage(tabId, { action: 'safariDownload', url, filename });
    // Clean up object URL after a delay (content script may need a moment)
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 5000);
  }
}

// ─── Extraction failure feedback ──────────────────────────────────────────
// Shortcut, right-click and in-page exports have no status UI of their own:
// after the "Extracting…" toast, a failed or empty extraction (still
// generating, no chat open, content script missing) used to just stop. Say
// why instead. `err` is a thrown sendMessage error, `response` the content
// script's { error, streaming } reply.
function toastExtractFailure(tabId, response, err) {
  const text = response?.error || err?.message || api.i18n.getMessage('contentNoMessagesFound');
  api.tabs.sendMessage(tabId, { action: 'showToast', text: '✗ ' + text, variant: 'error' }).catch(() => {});
}

// ─── Downloads subfolder helper ───────────────────────────────────────────
// obsidianVault takes precedence over downloadSubfolder when set.
function withSubfolder(settings, filename) {
  const sub = ((settings.obsidianVault || settings.downloadSubfolder || '')).trim().replace(/\/+$/, '');
  return sub ? sub + '/' + filename : filename;
}

// ─── Local-export scrub helper ────────────────────────────────────────────
// Applies the opt-in "scrub local exports" setting (scrubLocalExports,
// default OFF) at the message level, once, before any builder runs. Returns
// { messages, title } — redacted copies when the setting is on, the
// originals untouched otherwise. Deliberately NOT used for the Gist/webhook
// upload paths, which are governed by the separate scrubSecrets setting
// (network upload = opt-out, local file = opt-in).
function applyLocalScrub(settings, messages, title) {
  if (!settings.scrubLocalExports) return { messages, title };
  return {
    messages: redactMessages(messages),
    title:    redactSecrets(title || '').cleaned,
  };
}

// ─── In-page Settings link ─────────────────────────────────────────────────
// chrome.runtime.openOptionsPage is NOT part of the API subset exposed to
// content scripts (only background/popup/options pages get it) — calling it
// from content.js is a silent no-op there, which is exactly what made the
// FAB's Settings button look broken. Route it through the background script,
// which always has it.
api.runtime.onMessage.addListener((message) => {
  if (message?.action !== 'openOptionsPage') return;
  api.runtime.openOptionsPage();
});

// ─── In-page button export requests ──────────────────────────────────────
// Content script sends { action: 'inPageExport', format: 'pdf'|'zip'|'docx'|'html' }
// Background handles it so the SW can download files / open tabs.

api.runtime.onMessage.addListener((message, sender) => {
  if (message.action !== 'inPageExport' || !sender.tab?.id) return;
  recordBgEvent('inPageExport:' + (message.format || '?'));

  (async () => {
    const tabId = sender.tab.id;
    let response;
    try {
      // In-page FAB export has no popup UI to show its own "Extracting…"
      // status (unlike the popup, which shows this inline) — the auto-scroll
      // lazy-loading step in extractMessages() can take a couple of seconds
      // on ChatGPT/Gemini/AI Studio, so without this the page just sits there
      // with no feedback. Fire-and-forget: if the toast fails to show for any
      // reason, the export itself must not be blocked by it.
      api.tabs.sendMessage(tabId, { action: 'showToast', text: api.i18n.getMessage('popupStatusExtracting') }).catch(() => {});
      response = await api.tabs.sendMessage(tabId, { action: 'extract' });
    } catch (err) { toastExtractFailure(tabId, null, err); return; }
    if (!response?.messages?.length) { toastExtractFailure(tabId, response); return; }

    const stored   = await api.storage.local.get('inkpour_settings');
    const settings = Object.assign(
      { yamlFrontMatter: false, generateTOC: false, filenameTemplate: '{platform}-{title}', downloadSubfolder: '', obsidianVault: '', obsidianTags: false, scrubSecrets: true, scrubLocalExports: false },
      stored?.inkpour_settings ?? {}
    );
    const sourceUrl = sender.tab.url || '';
    const wordCount = (response.messages || []).reduce((s, m) => s + m.content.trim().split(/\s+/).filter(Boolean).length, 0);
  const filename  = buildFilename(settings.filenameTemplate, response.platform, response.filename, sourceUrl, wordCount, (response.messages||[]).length);
    // Opt-in local-export scrub — all in-page FAB formats are local exports.
    const { messages: msgs, title } = applyLocalScrub(settings, response.messages, response.title);

    if (message.format === 'pdf') {
      const bodyContent = buildPrintBodyHTML(msgs, title, response.site, settings);
      await api.storage.local.set({ inkpour_print_pending: bodyContent });
      api.tabs.create({ url: api.runtime.getURL('print.html') });
    }

    if (message.format === 'zip') {
      const { files } = buildZipExport(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
      const zipBytes  = buildZip(files);
      const b64  = uint8ToBase64(zipBytes);
      const url  = 'data:application/zip;base64,' + b64;
      safeDownload(tabId, url, withSubfolder(settings, filename + '.zip'));
    }

    if (message.format === 'docx') {
      const docxBytes = buildDocx(msgs, title, response.site, settings, sourceUrl);
      const b64  = uint8ToBase64(docxBytes);
      const url  = 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,' + b64;
      safeDownload(tabId, url, withSubfolder(settings, filename + '.docx'));
    }

    if (message.format === 'html') {
      const html = buildStandaloneHTML(msgs, title, response.site, settings);
      const url  = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
      safeDownload(tabId, url, withSubfolder(settings, filename + '.html'));
    }
  })();
});

// ─── Batch export (Batch 8): sequential background-tab automation ────────
// popup.js sends { action: 'startBatchExport', conversations: [{title,url}],
// originTabId } after the user ticks conversations from the CURRENT tab's
// own history sidebar (populated via content.js's getConversationList() —
// see src/content.js and planning/TODOs.md Batch 8). Conversations are
// visited ONE AT A TIME in a hidden background tab (not parallel — avoids
// overwhelming per-platform lazy-load behavior and looks less bot-like than
// bursty parallel tab creation), extracted exactly like every other
// extraction path, then aggregated into a single ZIP (one .md file per
// conversation) via the existing buildZip()/buildFilename(). Runs entirely
// in this service worker so it keeps going even if the popup that started
// it gets closed.
//
// Known open questions, not yet resolved — see TODOs.md Batch 8 for detail:
// realistic per-platform load timeouts (the fixed values below are a
// reasonable starting guess, not measured against real slow-loading
// accounts) and how many conversations per run is safe before it risks
// looking bot-like or tripping a platform rate limit. Flagging this
// explicitly rather than silently guessing it away — needs live testing
// against a real account with enough history to matter before this is
// something to rely on for a large batch.

/** Resolve once tabId finishes loading, or reject after timeoutMs. */
function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      api.tabs.onUpdated.removeListener(listener);
      reject(new Error('tab load timeout'));
    }, timeoutMs);

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      api.tabs.onUpdated.removeListener(listener);
      resolve();
    }

    function listener(id, info) {
      if (id === tabId && info.status === 'complete') finish();
    }
    api.tabs.onUpdated.addListener(listener);

    // Race-safe: the tab may already be "complete" by the time we attach
    // (unlikely for a just-created tab, but cheap to guard against).
    api.tabs.get(tabId).then(t => { if (t.status === 'complete') finish(); }).catch(() => {});
  });
}

/**
 * Run the actual batch: visit each conversation in a hidden tab, extract,
 * collect into one ZIP, download it, then report a { succeeded, skipped,
 * total } summary. Never throws — per-conversation failures are caught and
 * counted as skipped, matching the "errors are per-conversation, not fatal
 * to the run" design.
 */
async function runBatchExport(conversations, originTabId) {
  const stored   = await api.storage.local.get('inkpour_settings');
  const settings = Object.assign(
    { yamlFrontMatter: false, generateTOC: false, filenameTemplate: '{platform}-{title}', downloadSubfolder: '', obsidianVault: '', obsidianTags: false, scrubSecrets: true, scrubLocalExports: false },
    stored?.inkpour_settings ?? {}
  );

  function toast(text, variant) {
    if (!originTabId) return;
    api.tabs.sendMessage(originTabId, { action: 'showToast', text, variant }).catch(() => {});
  }

  const files      = [];
  const usedNames  = new Set();
  let   succeeded  = 0;
  let   skipped    = 0;

  for (let i = 0; i < conversations.length; i++) {
    const { title: sidebarTitle, url } = conversations[i];
    toast(api.i18n.getMessage('popupBatchExportProgress', [String(i + 1), String(conversations.length), sidebarTitle || '']));

    let tab = null;
    try {
      tab = await api.tabs.create({ url, active: false });
      await waitForTabLoad(tab.id, 20000);
      // Give the SPA a moment to hydrate/render turns after the browser's
      // own "complete" event fires — chatgpt/gemini/aistudio are already
      // known to be slow lazy-loaders elsewhere in this codebase (see the
      // streaming/auto-scroll progress work). Not yet tuned per platform.
      await new Promise(r => setTimeout(r, 1500));

      const response = await Promise.race([
        api.tabs.sendMessage(tab.id, { action: 'extract' }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('extract timeout')), 15000)),
      ]);

      if (!response?.messages?.length) {
        throw new Error(response?.error || 'empty extraction');
      }

      const sourceUrl = url;
      const wordCount = response.messages.reduce((s, m) => s + m.content.trim().split(/\s+/).filter(Boolean).length, 0);
      let name = buildFilename(settings.filenameTemplate, response.platform, response.filename, sourceUrl, wordCount, response.messages.length);
      let unique = name, n = 2;
      while (usedNames.has(unique)) unique = `${name}-${n++}`; // two conversations can share a title
      usedNames.add(unique);

      // Opt-in local-export scrub — the batch ZIP is a local download.
      const scrubbed = applyLocalScrub(settings, response.messages, response.title);
      const md = buildMarkdown(scrubbed.messages, scrubbed.title, response.site, settings, sourceUrl, response.shareUrl);
      files.push({ name: unique + '.md', content: md });
      succeeded++;
    } catch {
      skipped++;
    } finally {
      if (tab) api.tabs.remove(tab.id).catch(() => {});
      await new Promise(r => setTimeout(r, 800)); // don't hammer the site between tabs
    }
  }

  if (files.length) {
    const zipBytes = buildZip(files);
    const b64      = uint8ToBase64(zipBytes);
    const url      = 'data:application/zip;base64,' + b64;
    const stamp    = new Date().toISOString().slice(0, 10);
    safeDownload(originTabId, url, withSubfolder(settings, `inkpour-batch-${stamp}.zip`));
  }

  toast(
    api.i18n.getMessage('popupBatchExportDone', [String(succeeded), String(skipped)]),
    skipped > 0 && succeeded === 0 ? 'error' : (skipped > 0 ? 'info' : 'success')
  );

  return { succeeded, skipped, total: conversations.length };
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action !== 'startBatchExport' || !Array.isArray(message.conversations)) return;
  recordBgEvent('startBatchExport');
  const originTabId = message.originTabId ?? sender.tab?.id;
  runBatchExport(message.conversations, originTabId)
    .then(result => sendResponse({ ok: true, ...result }))
    .catch(err => { recordBgError('runBatchExport', err); sendResponse({ ok: false, error: err.message }); });
  return true; // async
});

// ─── Context menu setup ───────────────────────────────────────────────────

api.runtime.onInstalled.addListener(() => {
  // Same reasoning as the `api.commands` guard further down: `contextMenus`
  // has no meaning on a touch-only iOS browser and may simply not be part of
  // Orion's ported API surface. Without this guard the whole onInstalled
  // handler throws on the first create() call.
  if (!api.contextMenus?.create) {
    recordBgError('contextMenus', new Error('chrome.contextMenus unavailable in this browser'));
    return;
  }
  // Parent item only appears on supported AI chat pages — reuse the exact
  // match patterns from manifest.json's content_scripts entry (read via the
  // manifest itself, not a separately maintained list) so this can't drift
  // out of sync (the toolbar icon's own host list once did; it now uses the
  // same patterns, see CONTENT_SCRIPT_PATTERNS). Only the parent item
  // needs documentUrlPatterns: the child items below are only reachable
  // through its submenu, so if the parent doesn't match, they never show.
  const documentUrlPatterns = api.runtime.getManifest()?.content_scripts?.[0]?.matches;

  api.contextMenus.create({
    id:       'inkpour-parent',
    title:    'Export with Inkpour',
    contexts: ['page'],
    ...(documentUrlPatterns ? { documentUrlPatterns } : {}),
  });
  api.contextMenus.create({
    id:       'inkpour-md',
    parentId: 'inkpour-parent',
    title:    'Export Markdown',
    contexts: ['page'],
  });
  api.contextMenus.create({
    id:       'inkpour-copy',
    parentId: 'inkpour-parent',
    title:    'Copy Markdown',
    contexts: ['page'],
  });
  api.contextMenus.create({
    id:       'inkpour-json',
    parentId: 'inkpour-parent',
    title:    'Export JSON',
    contexts: ['page'],
  });
  api.contextMenus.create({
    id:       'inkpour-zip',
    parentId: 'inkpour-parent',
    title:    'Export ZIP (chat + code files)',
    contexts: ['page'],
  });
  api.contextMenus.create({
    id:       'inkpour-docx',
    parentId: 'inkpour-parent',
    title:    'Export Word document (.docx)',
    contexts: ['page'],
  });
  api.contextMenus.create({
    id:       'inkpour-gist',
    parentId: 'inkpour-parent',
    title:    'Upload to GitHub Gist',
    contexts: ['page'],
  });
});

// Guarded like contextMenus.create above: Firefox Android and Safari iOS
// have no contextMenus, and an unguarded access here threw at top level,
// so every listener registered after it (commands, shortcut relay, icon
// updates) was never added.
api.contextMenus?.onClicked?.addListener(async (info, tab) => {
  if (!tab?.id || !info.menuItemId.startsWith('inkpour-')) return;
  if (info.menuItemId === 'inkpour-parent') return;
  recordBgEvent('contextMenu:' + info.menuItemId);

  let response;
  try {
    // Same "Extracting…" feedback as the in-page FAB path above — the
    // right-click menu has no status UI of its own either.
    api.tabs.sendMessage(tab.id, { action: 'showToast', text: api.i18n.getMessage('popupStatusExtracting') }).catch(() => {});
    response = await api.tabs.sendMessage(tab.id, { action: 'extract' });
  } catch (err) {
    toastExtractFailure(tab.id, null, err);
    return;
  }
  if (!response?.messages?.length) { toastExtractFailure(tab.id, response); return; }

  const stored   = await api.storage.local.get('inkpour_settings');
  const settings = Object.assign(
    { yamlFrontMatter: false, generateTOC: false, filenameTemplate: '{platform}-{title}', downloadSubfolder: '', obsidianVault: '', obsidianTags: false, scrubSecrets: true, scrubLocalExports: false },
    stored?.inkpour_settings ?? {}
  );
  const sourceUrl = tab?.url || '';
  const wordCount = (response.messages || []).reduce((s, m) => s + m.content.trim().split(/\s+/).filter(Boolean).length, 0);
  const filename  = buildFilename(settings.filenameTemplate, response.platform, response.filename, sourceUrl, wordCount, (response.messages||[]).length);
  // Opt-in local-export scrub — applied to the local context-menu formats
  // only; the Gist path below keeps its own scrubSecrets handling untouched.
  const { messages: msgs, title } = applyLocalScrub(settings, response.messages, response.title);

  if (info.menuItemId === 'inkpour-md') {
    const md  = buildMarkdown(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
    const url = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(md);
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.md'));
  }

  if (info.menuItemId === 'inkpour-copy') {
    const md = buildMarkdown(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
    await api.tabs.sendMessage(tab.id, { action: 'copyToClipboard', text: md });
  }

  if (info.menuItemId === 'inkpour-json') {
    const json = buildJSON(msgs, title, response.site, response.platform);
    const url  = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.json'));
  }

  if (info.menuItemId === 'inkpour-zip') {
    const { files } = buildZipExport(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
    const zipBytes  = buildZip(files);
    const b64  = uint8ToBase64(zipBytes);
    const url  = 'data:application/zip;base64,' + b64;
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.zip'));
  }

  if (info.menuItemId === 'inkpour-docx') {
    const docxBytes = buildDocx(msgs, title, response.site, settings, sourceUrl);
    const b64  = uint8ToBase64(docxBytes);
    const url  = 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,' + b64;
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.docx'));
  }

  if (info.menuItemId === 'inkpour-gist') {
    await doGistUpload(tab, settings, response, sourceUrl, filename);
    doWebhook(settings, 'gist', response, wordCount, tab.id);
    return;
  }

  // Fire webhook after context-menu exports
  const menuFormatMap = {
    'inkpour-md':   'md',
    'inkpour-copy': 'copy-md',
    'inkpour-json': 'json',
    'inkpour-zip':  'zip',
    'inkpour-docx': 'docx',
  };
  const fmt = menuFormatMap[info.menuItemId];
  if (fmt) doWebhook(settings, fmt, response, wordCount, tab.id);
});

// ─── Webhook helper ───────────────────────────────────────────────────────

async function doWebhook(settings, format, response, wordCount, tabId) {
  const url = (settings.webhookUrl || '').trim();
  if (!url) return;
  if (!isSafeWebhookUrl(url)) {
    console.warn('[Inkpour] Webhook skipped — the URL must be https:// (http:// is only allowed for localhost). Configured:', url);
    return;
  }

  // Scrub likely secrets from any free-text fields before they leave the
  // machine. background.js's webhook payload doesn't carry full chat content
  // today (see below), but the title can be arbitrary text copied from the
  // page, so it's still worth passing through the scrubber.
  const scrubbed = scrubForUpload(settings, '', response.title);
  const title    = scrubbed.title;
  if (scrubbed.findings.length > 0 && tabId != null) {
    const types = [...new Set(scrubbed.findings.map(f => f.type))].join(', ');
    const key   = scrubbed.findings.length === 1 ? 'contentToastRedactedOne' : 'contentToastRedactedOther';
    api.tabs.sendMessage(tabId, {
      action:  'showToast',
      text:    api.i18n.getMessage(key, [String(scrubbed.findings.length), types]),
      variant: 'info',
    }).catch(() => {});
  }

  const record = {
    source:       'inkpour',
    id:           Date.now().toString(),
    title,
    platform:     response.platform,
    format,
    messageCount: (response.messages || []).length,
    wordCount,
    exportedAt:   new Date().toISOString(),
  };
  // Optionally include the content — background.js doesn't have the built
  // markdown/json at this point in all branches, so we omit content here.
  // Content-inclusive webhooks should be configured via the popup export buttons.
  fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(record),
  })
    // Best-effort, but not silent: a rejected fetch is usually CORS (the
    // endpoint must answer the preflight, as there is no host permission
    // for arbitrary webhook hosts) and an HTTP error is the endpoint's.
    .then(res => { if (!res.ok) console.warn('[Inkpour] Webhook returned HTTP', res.status, url); })
    .catch(err => console.warn('[Inkpour] Webhook request failed (network or CORS):', err?.message || err, url));
}

// ─── GitHub Gist upload helper ────────────────────────────────────────────

async function doGistUpload(tab, settings, response, sourceUrl, filename) {
  const token = settings.githubToken || '';
  if (!token) {
    api.runtime.openOptionsPage();
    return;
  }
  // Gist exports always carry YAML front matter + base tags for GitHub search.
  const gistSettings = { ...settings, yamlFrontMatter: true, obsidianTags: true, gistExtraTags: settings.gistTags || '' };
  let md = buildMarkdown(response.messages, response.title, response.site, gistSettings, sourceUrl, response.shareUrl);
  let description = response.title;
  const gistFilename = filename + '.md';

  // Scrub likely secrets (API keys, tokens, emails, ...) before the content
  // leaves the machine, unless the user has explicitly disabled this.
  // Same gate popup.js's Gist/Notion buttons use — see scrubForUpload().
  const scrubbed = scrubForUpload(settings, md, description);
  md          = scrubbed.body;
  description = scrubbed.title;
  if (scrubbed.findings.length > 0) {
    const types = [...new Set(scrubbed.findings.map(f => f.type))].join(', ');
    const key   = scrubbed.findings.length === 1 ? 'contentToastRedactedOne' : 'contentToastRedactedOther';
    await api.tabs.sendMessage(tab.id, {
      action:  'showToast',
      text:    api.i18n.getMessage(key, [String(scrubbed.findings.length), types]),
      variant: 'info',
    }).catch(() => {});
  }

  let res;
  try {
    res = await fetch('https://api.github.com/gists', {
      method:  'POST',
      headers: {
        'Authorization': `token ${token}`,
        'Accept':        'application/vnd.github.v3+json',
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        description,
        public:      settings.gistPublic === true,
        files: { [gistFilename]: { content: md } },
      }),
    });
  } catch {
    await api.tabs.sendMessage(tab.id, {
      action: 'showToast', text: api.i18n.getMessage('contentToastGistFailedNetwork'), variant: 'error',
    }).catch(() => {});
    return;
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody.message || `HTTP ${res.status}`;
    await api.tabs.sendMessage(tab.id, {
      action: 'showToast', text: api.i18n.getMessage('contentToastGistFailed', [msg]), variant: 'error',
    }).catch(() => {});
    return;
  }
  const gist = await res.json();
  api.tabs.create({ url: gist.html_url });
  await api.tabs.sendMessage(tab.id, {
    action: 'showToast', text: api.i18n.getMessage('contentToastGistCreated'), variant: 'success',
  }).catch(() => {});
}

// ─── Keyboard shortcuts ───────────────────────────────────────────────────
// Chrome caps manifest.json's "commands" to 4 entries with a pre-suggested
// default keybinding (5+ triggers "Too many shortcuts specified... Could not
// load manifest" and the WHOLE extension fails to load in Chrome — unlike
// Firefox, which has no such cap). "upload-gist" lost its suggested_key for
// that reason. Its Alt+Shift+G hotkey still works via a content-script
// keydown listener (src/content.js) that sends a 'runShortcutCommand'
// runtime message here instead of going through chrome.commands — see
// runCommand() below, shared by both paths.

async function runCommand(command) {
  recordBgEvent('command:' + command);
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  let response;
  try {
    // Same "Extracting…" feedback as the in-page FAB and context-menu paths
    // — keyboard shortcuts fire the export instantly with no visible UI at
    // all otherwise.
    api.tabs.sendMessage(tab.id, { action: 'showToast', text: api.i18n.getMessage('popupStatusExtracting') }).catch(() => {});
    response = await api.tabs.sendMessage(tab.id, { action: 'extract' });
  } catch {
    return; // not a supported page (no content script to show a toast either)
  }

  if (!response?.messages?.length) { toastExtractFailure(tab.id, response); return; }

  // Load user settings so keyboard shortcuts respect all preferences
  const stored   = await api.storage.local.get('inkpour_settings');
  const settings = Object.assign(
    { yamlFrontMatter: false, generateTOC: false, filenameTemplate: '{platform}-{title}', downloadSubfolder: '', obsidianVault: '', obsidianTags: false, scrubSecrets: true, scrubLocalExports: false },
    stored?.inkpour_settings ?? {}
  );

  const sourceUrl = tab.url || '';
  const wordCount = (response.messages || []).reduce((s, m) => s + m.content.trim().split(/\s+/).filter(Boolean).length, 0);
  const filename  = buildFilename(settings.filenameTemplate, response.platform, response.filename, sourceUrl, wordCount, (response.messages||[]).length);
  // Opt-in local-export scrub — applied to the local shortcut formats only;
  // the upload-gist path below keeps its own scrubSecrets handling untouched.
  const { messages: msgs, title } = applyLocalScrub(settings, response.messages, response.title);

  if (command === 'export-markdown') {
    const md  = buildMarkdown(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
    const url = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(md);
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.md'));
  }

  if (command === 'export-pdf') {
    // SW has no localStorage — store in storage.local, print.js reads both
    const bodyContent = buildPrintBodyHTML(msgs, title, response.site, settings);
    await api.storage.local.set({ inkpour_print_pending: bodyContent });
    api.tabs.create({ url: api.runtime.getURL('print.html') });
  }

  if (command === 'copy-markdown') {
    // Service workers don't have clipboard access — send to content script to copy
    const md = buildMarkdown(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
    await api.tabs.sendMessage(tab.id, { action: 'copyToClipboard', text: md });
  }

  if (command === 'copy-html') {
    // Copy full standalone HTML to clipboard via content script (no clipboard in SW)
    const html = buildStandaloneHTML(msgs, title, response.site, settings);
    await api.tabs.sendMessage(tab.id, { action: 'copyToClipboard', text: html });
  }

  if (command === 'export-json') {
    const json = buildJSON(msgs, title, response.site, response.platform);
    const url  = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.json'));
  }

  if (command === 'export-zip') {
    const { files } = buildZipExport(msgs, title, response.site, settings, sourceUrl, response.shareUrl);
    const zipBytes  = buildZip(files);
    // base64-encode for data: URL (no createObjectURL in SW)
    const b64  = uint8ToBase64(zipBytes);
    const url  = 'data:application/zip;base64,' + b64;
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.zip'));
  }

  if (command === 'export-docx') {
    const docxBytes = buildDocx(msgs, title, response.site, settings, sourceUrl);
    const b64  = uint8ToBase64(docxBytes);
    const url  = 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,' + b64;
    safeDownload(tab.id, url, withSubfolder(settings, filename + '.docx'));
  }

  if (command === 'upload-gist') {
    await doGistUpload(tab, settings, response, sourceUrl, filename);
    doWebhook(settings, 'gist', response, wordCount, tab.id);
    return; // gist handler already opened a tab + toasted
  }

  // Fire webhook after non-gist commands (best-effort)
  const formatMap = {
    'export-markdown': 'md',
    'export-pdf':      'pdf',
    'export-docx':     'docx',
    'copy-markdown':   'copy-md',
    'copy-html':       'copy-html',
    'export-json':     'json',
    'export-zip':      'zip',
  };
  const fmt = formatMap[command];
  if (fmt) doWebhook(settings, fmt, response, wordCount, tab.id);
}

// `chrome.commands` is not universally present — Orion's WebExtensions
// support is a ~70%-coverage port and keyboard shortcuts are meaningless on
// iOS/iPadOS without a hardware keyboard, so this API is a realistic
// candidate for being absent there. Unguarded, a missing `api.commands`
// throws at TOP level and silently kills every listener registered BELOW
// this line (the action-icon badge logic and the "What's new" hook), which
// would look like an unrelated bug. The content-script fallback path
// (`runShortcutCommand`, registered above) keeps working regardless.
if (api.commands?.onCommand) {
  api.commands.onCommand.addListener((command) => { runCommand(command); });
} else {
  recordBgError('commands', new Error('chrome.commands unavailable in this browser'));
}

// Fallback trigger for commands that don't fit Chrome's 4-shortcut cap
// (see comment above runCommand). content.js listens for the raw key
// combo itself and just tells us which command to run.
api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.action === 'runShortcutCommand' && msg.command) {
    runCommand(msg.command);
    sendResponse({ ok: true });
    return true;
  }
});

// ─── Action badge/icon — signal "you can export this page" ────────────────
// Canonical source of truth is supported-sites.json — this flat array is
// derived from it (service workers can't fetch local extension files at runtime).
//
// The signal used to be a small native "ON" text badge (setBadgeText) in
// the toolbar icon's bottom-right corner. Feedback from real usage: that
// corner is fixed-size by the browser chrome itself — no manifest/API
// setting can make native badge text or its background any bigger, so it
// read as "a tiny green dot" next to other extensions (uBlock Origin,
// Bitwarden) that show a much more noticeable count badge. Since the badge
// canvas itself can't grow, the fix moves the signal into the icon bitmap
// instead, which we fully control: icons/icon-*-active.png (generated once,
// checked into the repo — see icons/ directory) is the same logo art with
// its background hue-shifted from purple/blue to green (a first attempt
// that overlaid a corner checkmark badge instead was tried and rejected —
// it visibly clipped/overlapped the logo at 32px, so a full-icon recolor
// replaced it: the whole shape stays intact and legible at every size,
// down to 16px, since nothing is drawn on top of it). Swapped in via
// api.action.setIcon() per-tab. This is still a purely passive, no-click
// state change — same mechanism as the old badge, just a bigger, more
// legible visual result. No native badge text is set any more for the
// supported case, to avoid stacking an indicator on top of the recolored icon.

const ICON_DEFAULT = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png', 128: 'icons/icon-128.png' };
const ICON_ACTIVE  = { 16: 'icons/icon-16-active.png', 32: 'icons/icon-32-active.png', 48: 'icons/icon-48-active.png', 128: 'icons/icon-128-active.png' };

// Same patterns the content script is injected on (manifest.json), not a
// separately kept host list — that one drifted (see urlMatchesContentScripts).
const CONTENT_SCRIPT_PATTERNS = contentScriptPatterns(api.runtime.getManifest?.());

function updateBadge(tabId, url) {
  if (!api.action) return; // not available in all browsers/contexts
  let isSupported = false;
  isSupported = urlMatchesContentScripts(url, CONTENT_SCRIPT_PATTERNS);

  if (api.action.setIcon) {
    // Firefox MV3 support for per-tab setIcon is recent-ish and some very
    // old browser builds may reject an unknown tabId (already-closed tab
    // raced with this callback) — best-effort, never throw.
    api.action.setIcon({ tabId, path: isSupported ? ICON_ACTIVE : ICON_DEFAULT }).catch(() => {});
  }
  // No native badge text any more (see comment above) — the icon itself
  // carries the signal now. Still clear any leftover text from a version
  // that set it previously (e.g. right after an extension update), so
  // nobody gets stuck with a stale "ON" badge sitting on top of the new icon.
  if (api.action.setBadgeText) {
    api.action.setBadgeText({ text: '', tabId }).catch(() => {});
  }
}

// Update badge when a tab finishes loading
api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    updateBadge(tabId, tab.url);
  }
});

// Update badge when user switches tabs
api.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await api.tabs.get(tabId);
    if (tab?.url) updateBadge(tabId, tab.url);
  } catch { /* tab may be gone */ }
});

// Sync every already-open tab's icon on install/update/reload, and on
// browser startup. Without this, a tab that was already open and already
// the active tab BEFORE the extension loaded/reloaded never gets an icon
// update — neither onUpdated (only fires on navigation) nor onActivated
// (only fires on switching TO a tab) fire just because the extension
// itself reloaded. Confirmed live: reloading the unpacked extension while
// sitting on an already-open, already-focused ChatGPT/Claude tab left the
// icon on its default (non-green) state until the page was reloaded or the
// user switched away and back — this closes that gap.
async function syncAllTabIcons() {
  try {
    const tabs = await api.tabs.query({});
    for (const tab of tabs) {
      if (tab.id != null && tab.url) updateBadge(tab.id, tab.url);
    }
  } catch { /* best-effort */ }
}
api.runtime.onInstalled.addListener(() => { syncAllTabIcons(); });
api.runtime.onStartup?.addListener(() => { syncAllTabIcons(); });

// ─── "What's new" popup panel (post-update only) ──────────────────────────
// On an actual update (never a fresh install — a new user has no "what's
// new"), stash the just-installed version so the next popup open can show a
// short "What's new in vX.Y.Z.W" panel sourced from the bundled CHANGELOG.md
// (parseChangelogSection(), src/utils.js — the same file imported above).
// Popup.js compares inkpour_whats_new_pending against inkpour_last_seen_version
// and renders/dismisses accordingly; this listener only ever writes the
// pending key. Wrapped in try/catch throughout: a parse or fetch hiccup here
// should never surface as a visible error, it should just silently skip the
// panel for that version.
api.runtime.onInstalled.addListener((details) => {
  if (details?.reason !== 'update') return;
  (async () => {
    try {
      const version = api.runtime.getManifest()?.version;
      if (!version) return;
      const changelogText = await fetch(api.runtime.getURL('CHANGELOG.md')).then(r => r.text());
      const section = parseChangelogSection(changelogText, version);
      if (!section) return; // no matching/parseable section — nothing to show
      await api.storage.local.set({
        inkpour_whats_new_pending: { version: section.version, entries: section.entries },
      });
    } catch {
      // best-effort only — never block or surface an error from an update event
    }
  })();
});
