/**
 * popup.js — Inkpour
 * Coordinates extraction (via content script) and export (MD download / PDF tab).
 */

(function () {
  'use strict';

  const api = (typeof browser !== 'undefined') ? browser : chrome;
  const t = (key, subs) => (typeof InkpourI18n !== 'undefined' ? InkpourI18n : window.InkpourI18n).t(key, subs);
  (typeof InkpourI18n !== 'undefined' ? InkpourI18n : window.InkpourI18n).applyI18n(document);
  (typeof InkpourI18n !== 'undefined' ? InkpourI18n : window.InkpourI18n).applyDirection(document);

  const mdBtn       = document.getElementById('mdBtn');
  const pdfBtn      = document.getElementById('pdfBtn');
  const htmlBtn     = document.getElementById('htmlBtn');
  const copyBtn     = document.getElementById('copyBtn');
  const copyHtmlBtn = document.getElementById('copyHtmlBtn');
  const copyTxtBtn  = document.getElementById('copyTxtBtn');
  const jsonBtn     = document.getElementById('jsonBtn');
  const docxBtn     = document.getElementById('docxBtn');
  const zipBtn      = document.getElementById('zipBtn');
  const gistBtn     = document.getElementById('gistBtn');
  const notionBtn   = document.getElementById('notionBtn');
  const debugGroupEl = document.getElementById('debug-group');
  const debugDomBtn  = document.getElementById('debugDomBtn');
  const reportBugBtn = document.getElementById('reportBugBtn');
  const probeAiModeBtn = document.getElementById('probeAiModeBtn');
  const bgHealthBtn    = document.getElementById('bgHealthBtn');
  const bgHealthPanel  = document.getElementById('bgHealthPanel');
  const debugOptionsBtn = document.getElementById('debugOptionsBtn');
  const allBtn      = document.getElementById('allBtn');
  const exportSelectBtn    = document.getElementById('exportSelectBtn');
  const exportSelectedLabel = document.getElementById('exportSelectedLabel');
  const exportGoBtn       = document.getElementById('exportGoBtn');
  const exportMenu        = document.getElementById('exportMenu');
  const gistMenuOption    = document.getElementById('gistMenuOption');
  const notionMenuOption  = document.getElementById('notionMenuOption');
  const settingsBtn  = document.getElementById('settingsBtn');
  const historyBtn   = document.getElementById('historyBtn');
  const settingsBtn2 = document.getElementById('settingsBtn2');
  const status        = document.getElementById('status');
  const titleInput    = document.getElementById('titleInput');
  const notesToggle   = document.getElementById('notesToggle');
  const notesSection  = document.getElementById('notes-section');
  const notesInput    = document.getElementById('notesInput');
  const gistLinkEl    = document.getElementById('gist-link');
  const lastExportEl  = document.getElementById('last-export');
  const newMsgsHint   = document.getElementById('new-msgs-hint');
  const whatsNewPanel      = document.getElementById('whats-new-panel');
  const whatsNewTitle      = document.getElementById('whatsNewTitle');
  const whatsNewList       = document.getElementById('whatsNewList');
  const whatsNewDismissBtn = document.getElementById('whatsNewDismissBtn');
  const incrementalHint    = document.getElementById('incrementalHint');
  const incrementalExportBtn = document.getElementById('incrementalExportBtn');
  const selectToggle  = document.getElementById('selectToggle');
  const selectSection = document.getElementById('select-section');
  const selectCount   = document.getElementById('selectCount');
  const msgCheckboxes = document.getElementById('msgCheckboxes');
  const selectAllBtn  = document.getElementById('selectAll');
  const selectNoneBtn = document.getElementById('selectNone');
  const selectUserBtn = document.getElementById('selectUser');
  const selectAIBtn   = document.getElementById('selectAI');
  const batchExportToggle      = document.getElementById('batchExportToggle');
  const batchExportSection     = document.getElementById('batch-export-section');
  const batchExportCount       = document.getElementById('batchExportCount');
  const batchExportCheckboxes  = document.getElementById('batchExportCheckboxes');
  const batchExportSelectAllBtn  = document.getElementById('batchExportSelectAll');
  const batchExportSelectNoneBtn = document.getElementById('batchExportSelectNone');
  const batchExportStartBtn   = document.getElementById('batchExportStartBtn');
  const batchExportStatus     = document.getElementById('batchExportStatus');
  const importBtn         = document.getElementById('importBtn');
  const importSection     = document.getElementById('import-section');
  const importText        = document.getElementById('importText');
  const importTitleInput  = document.getElementById('importTitleInput');
  const importError       = document.getElementById('importError');
  const importSubmitBtn   = document.getElementById('importSubmitBtn');
  const importCancelBtn   = document.getElementById('importCancelBtn');

  // ─── Load user settings ───────────────────────────────────────────────────

  // ─── Extraction cache ─────────────────────────────────────────────────────
  // Populated by the eager peek on popup open. All export buttons reuse this
  // so the DOM is only crawled once per popup session.
  let cachedData = null;

  // Most recent history entry matching the current tab's URL, when the
  // conversation has grown since that export (see checkNewMessagesSince).
  // Used by the "Export new only" button to know where to slice from.
  let incrementalPrevEntry = null;

  // Storage key for a pending clipboard import (see "Import from clipboard"
  // below). Declared here, ahead of the pending-import-restore IIFE further
  // down that reads it via loadImportState()/clearImportState() — those are
  // hoisted function declarations so they're callable early, but this `const`
  // is not: reading it before this line executes throws "Cannot access
  // 'PENDING_IMPORT_KEY' before initialization", which the try/catch inside
  // loadImportState() was silently swallowing, making the whole
  // restore-pending-import-on-reopen feature a no-op on every popup load.
  const PENDING_IMPORT_KEY = 'inkpour_pending_import';

  const SETTING_DEFAULTS = {
    defaultFormat:      'md',
    yamlFrontMatter:    false,
    generateTOC:        false,
    filenameTemplate:   '{platform}-{title}',
    downloadSubfolder:  '',   // e.g. "AI Chats" or "Obsidian/Exports"
    obsidianTags:       false, // add tags: [ai-chat, {platform}] to YAML
    githubToken:           '',
    gistPublic:            false,
    gistTags:              '', // comma-separated extra tags for Gist YAML (e.g. "work, project-x")
    notionToken:           '',
    notionPageId:          '',
    scrubSecrets:          true,
    scrubLocalExports:     false,
    perMessageCopyButtons: false,
    showFloatingButton:    true,
    localArchive:          true,
    webhookUrl:            '',
    webhookIncludeContent: false,
    writeToVault:          false,
    debugMode:             false,
    debugAttachGist:       false,
    resolveGeminiLinks:    true,
  };
  let userSettings = { ...SETTING_DEFAULTS };

  api.storage.local.get('inkpour_settings', async (result) => {
    userSettings = Object.assign({}, SETTING_DEFAULTS, result?.inkpour_settings ?? {});
    // Merge in any preferences synced from another device (small UI/behavior
    // toggles only — see src/settingsSync.js), then write the merged result
    // back to storage.local so background.js (which only ever reads
    // storage.local, never storage.sync) sees them too from this point on,
    // without needing the user to open Settings again on this device.
    userSettings = await loadWithSyncOverrides(api, userSettings);
    api.storage.local.set({ inkpour_settings: userSettings });
    // Highlight default format on the always-visible ZIP quick button; the
    // rest of the formats live behind the picker now, where the "selected"
    // state (see setSelectedFormat()) already communicates this.
    if (userSettings.defaultFormat === 'zip') zipBtn?.classList.add('default-format');
    // Show the Gist/Notion picker rows only when configured. The real
    // gistBtn/notionBtn stay hidden unconditionally now (they live inside
    // #realExportActions and are only ever .click()-proxied) — it's their
    // menu stand-ins that need the token gating.
    if (gistMenuOption && userSettings.githubToken) gistMenuOption.hidden = false;
    if (notionMenuOption && userSettings.notionToken && userSettings.notionPageId) notionMenuOption.hidden = false;
    // Debug-mode buttons — "Copy debug info" needs no token (opens/copies
    // locally); "Report bug" also works without one (opens a pre-filled
    // GitHub issue the user reviews and submits themselves), so both show
    // together under the same Debug mode toggle regardless of token state.
    // Seed the picker's selection: prefer the most recently used format
    // (persisted by saveLastExport() further below on every successful
    // export), falling back to this "Default format" setting before
    // anything has ever been exported. Nested inside this same callback
    // (rather than a separate storage.local.get call) so
    // userSettings.defaultFormat is guaranteed to already be the real
    // configured value, not the synchronous SETTING_DEFAULTS placeholder,
    // by the time it's used as the fallback.
    api.storage.local.get('inkpour_last_export', (lastResult) => {
      const lastFormat = lastResult?.inkpour_last_export?.format;
      const fallback = FORMAT_TO_BTN[userSettings.defaultFormat] ? userSettings.defaultFormat : 'md';
      setSelectedFormat(lastFormat && FORMAT_TO_BTN[lastFormat] ? lastFormat : fallback);
    });
    if (debugGroupEl && userSettings.debugMode) {
      debugGroupEl.hidden = false;
      // 'contents' (not 'flex'/'block'): this <span> only exists to group the
      // debug links for one hidden/shown toggle — its children must lay out
      // as direct items of the surrounding .footer-links flex row, not as a
      // nested box of their own (see the comment above #debug-group in
      // popup.html).
      debugGroupEl.style.display = 'contents';
    }
  });

  // ─── Platform indicator — single line replacing the old chip list ────────

  const CHIP_HOSTS = {
    'ChatGPT':        ['chatgpt.com', 'chat.openai.com'],
    'Claude':         ['claude.ai'],
    'Gemini':         ['gemini.google.com'],
    'AI Studio':      ['aistudio.google.com'],
    'Google Search':  ['www.google.com', 'google.com'],
    'Copilot':        ['copilot.microsoft.com', 'copilot.com'],
    'Grok':           ['grok.com'],
    'Groq':           ['console.groq.com'],
    'Perplexity':     ['perplexity.ai'],
    'DeepSeek':       ['chat.deepseek.com'],
    'Meta AI':        ['meta.ai'],
    'Mistral':        ['chat.mistral.ai'],
    'HuggingChat':    ['huggingface.co'],
    'Poe':            ['poe.com'],
    'Phind':          ['phind.com'],
    'NotebookLM':     ['notebooklm.google.com'],
    'Kagi':           ['kagi.com'],
    'Z.ai':           ['chat.z.ai'],
    'Venice':         ['venice.ai'],
    'Chatbot Arena':  ['lmarena.ai', 'chat.lmsys.org'],
    'Character.AI':   ['character.ai', 'www.character.ai'],
    'Cohere Coral':   ['coral.cohere.com'],
    'Pi':             ['pi.ai'],
    'Duck.ai':        ['duck.ai', 'www.duck.ai'],
  };

  // Flat set of all supported hostnames — used to distinguish "wrong site" from
  // "right site but content script not loaded yet" when extraction fails.
  const SUPPORTED_HOST_FLAT = Object.values(CHIP_HOSTS).flat();

  function isSupportedHost(url) {
    // manifest.json's content-script patterns are the source of truth; the
    // chip host list is a fallback if the manifest can't be read.
    const patterns = contentScriptPatterns(api.runtime.getManifest?.());
    if (patterns.length) return urlMatchesContentScripts(url, patterns);
    try {
      const { hostname } = new URL(url);
      return SUPPORTED_HOST_FLAT.some(h => hostname === h || hostname.endsWith('.' + h));
    } catch { return false; }
  }

  const platformIndicator = document.getElementById('platformIndicator');

  (async () => {
    try {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url || !platformIndicator) return;
      const url = new URL(tab.url);
      for (const [name, hosts] of Object.entries(CHIP_HOSTS)) {
        if (hosts.some(h => url.hostname === h || url.hostname.endsWith('.' + h))) {
          platformIndicator.textContent = t('popupPlatformDetected', [name]);
          platformIndicator.classList.add('detected');
          return;
        }
      }
      // Not a supported page — show subtle count
      platformIndicator.textContent = t('popupPlatformCount', [String(Object.keys(CHIP_HOSTS).length)]);
    } catch {
      // permission error or non-URL tab — leave blank
    }
  })();

  // ─── Last export hint ─────────────────────────────────────────────────────
  // Show the most recent successful export as a subtle footer hint.

  (async () => {
    try {
      const result = await api.storage.local.get('inkpour_last_export');
      const last = result?.inkpour_last_export;
      if (!last || !lastExportEl) return;
      const when = formatRelativeTime(last.exportedAt);
      const fmt  = last.format ? ` · ${last.format.toUpperCase()}` : '';
      lastExportEl.textContent = t('popupLastExport', [last.platform, String(last.messageCount), fmt, when]);
    } catch {
      // storage unavailable — ignore
    }
  })();

  // ─── "What's new" panel (post-update, shown once per version) ─────────────
  // background.js's onInstalled listener stashes inkpour_whats_new_pending
  // (version + parsed CHANGELOG.md entries) the moment an update installs.
  // Here we just compare that against inkpour_last_seen_version: if they
  // differ, render the panel; dismissing it (or, per the once-shown choice
  // below, simply having rendered it) writes inkpour_last_seen_version so it
  // never reappears for that version.
  (async () => {
    try {
      if (!whatsNewPanel || !whatsNewTitle || !whatsNewList) return;
      const result = await api.storage.local.get(['inkpour_whats_new_pending', 'inkpour_last_seen_version']);
      const pending = result?.inkpour_whats_new_pending;
      if (!pending?.version || !Array.isArray(pending.entries) || pending.entries.length === 0) return;
      if (pending.version === result?.inkpour_last_seen_version) return;

      whatsNewTitle.textContent = t('popupWhatsNewTitle', [pending.version]);
      whatsNewList.textContent = '';
      pending.entries.forEach((entry) => {
        const li = document.createElement('li');
        li.textContent = entry;
        whatsNewList.appendChild(li);
      });
      whatsNewPanel.hidden = false;
      whatsNewPanel.style.display = 'block';

      // Shown-once semantics: mark it seen as soon as it's rendered, rather
      // than only on an explicit dismiss click — a popup that's opened and
      // then closed without clicking anything should still count as "seen",
      // otherwise the same panel would keep reappearing on every open.
      api.storage.local.set({ inkpour_last_seen_version: pending.version });

      whatsNewDismissBtn?.addEventListener('click', () => {
        whatsNewPanel.hidden = true;
        whatsNewPanel.style.display = 'none';
      });
    } catch {
      // storage/parse failure — silently skip, never block the rest of the popup
    }
  })();

  // ─── Version footer + update check ─────────────────────────────────────────
  // Always show the installed version (read live from the manifest, never
  // hardcoded, so it can't go stale). Separately — throttled to once per
  // ~20h via inkpour_update_check_cache, so normal popup-opening frequency
  // doesn't hammer GitHub's API or its unauthenticated rate limit — check
  // GitHub Releases for a newer published version and show a persistent
  // (not one-time-dismiss, since it stays actionable) link to update.
  (async () => {
    const installedVersion = api.runtime.getManifest().version;
    const versionFooter = document.getElementById('versionFooter');
    if (versionFooter) versionFooter.textContent = t('popupVersionFooter', [installedVersion]);

    const updateEl = document.getElementById('updateAvailable');
    if (!updateEl) return;

    try {
      const CHECK_INTERVAL_MS = 20 * 60 * 60 * 1000; // ~20h
      const { inkpour_update_check_cache: cache } = await api.storage.local.get('inkpour_update_check_cache');

      let latestVersion = cache?.latestVersion;
      const isStale = !cache?.checkedAt || (Date.now() - cache.checkedAt) > CHECK_INTERVAL_MS;

      if (isStale) {
        try {
          const res = await fetch('https://api.github.com/repos/tronicum/inkpour/releases/latest');
          if (res.ok) {
            const data = await res.json();
            if (typeof data?.tag_name === 'string') latestVersion = data.tag_name;
          }
        } catch {
          // Offline, rate-limited, GitHub down, etc. — keep whatever the
          // last successful check found (if anything) and try again later.
        }
        // Record the attempt regardless of success so a persistent failure
        // (e.g. no network) can't force a retry on every single popup open.
        await api.storage.local.set({
          inkpour_update_check_cache: { checkedAt: Date.now(), latestVersion },
        });
      }

      if (latestVersion && isNewerVersion(latestVersion, installedVersion)) {
        const cleanVersion = String(latestVersion).replace(/^v/i, '');
        updateEl.textContent = t('popupUpdateAvailable', [cleanVersion]);
        updateEl.href = 'https://github.com/tronicum/inkpour/releases/latest';
        updateEl.hidden = false;
        updateEl.style.display = 'block';
      }
    } catch {
      // Never let an update-check failure affect the rest of the popup.
    }
  })();

  // ─── Message count peek ───────────────────────────────────────────────────
  // Eagerly extract on popup open, cache the result, show chat stats.
  // All export buttons reuse cachedData — no duplicate DOM crawl per popup session.

  function updatePeekStatus(data) {
    const msgs  = data.messages;
    const n     = msgs.length;
    const words = countWords(msgs);
    const readMin    = Math.max(1, Math.round(words / 200));
    const userCount  = msgs.filter(m => m.role === 'user').length;
    const aiCount    = msgs.filter(m => m.role !== 'user').length;
    const codeBlocks = msgs.reduce((sum, m) => {
      const matches = m.content.match(/```[\s\S]*?```/g);
      return sum + (matches ? matches.length : 0);
    }, 0);
    const roleNote = ` · ${userCount}u/${aiCount}a`;
    const codeNote = codeBlocks > 0
      ? t(codeBlocks === 1 ? 'popupCodeBlockOne' : 'popupCodeBlockOther', [String(codeBlocks)])
      : '';
    const key = n === 1 ? 'popupMsgCountOne' : 'popupMsgCountOther';
    setStatus(t(key, [String(n), roleNote, words.toLocaleString(), String(readMin), codeNote]));
  }

  function showTitleInput(title) {
    if (!titleInput) return;
    titleInput.value = title;
    titleInput.style.display = 'block';
    titleInput.hidden = false;
  }

  function hideTitleInput() {
    if (!titleInput) return;
    titleInput.style.display = 'none';
    titleInput.hidden = true;
  }

  /** Show the notes toggle button (appears after extraction). */
  function showNotesToggle() {
    if (!notesToggle) return;
    notesToggle.style.display = 'block';
    notesToggle.hidden = false;
  }

  /** Return user-entered notes (empty string if none). */
  function getExportNotes() {
    return (notesInput?.value || '').trim();
  }

  // ─── Selective export ────────────────────────────────────────────────────────

  /** Show the "Select messages" toggle after extraction. */
  function showSelectToggle() {
    if (!selectToggle) return;
    selectToggle.style.display = 'block';
    selectToggle.hidden = false;
  }

  /** Populate the checkbox list from the current cachedData messages. */
  function buildMessageSelector(messages) {
    if (!msgCheckboxes) return;
    msgCheckboxes.textContent = '';
    messages.forEach((msg, i) => {
      const isUser = msg.role.toLowerCase() === 'you' || msg.role.toLowerCase() === 'user';
      const preview = msg.content.replace(/\s+/g, ' ').slice(0, 72);

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.idx = String(i);
      checkbox.checked = true;
      checkbox.addEventListener('change', updateSelectCount);

      const roleSpan = document.createElement('span');
      roleSpan.className = `msg-role ${isUser ? 'user' : 'ai'}`;
      roleSpan.textContent = msg.role.slice(0, 6); // role text comes from the extracted page, not UI chrome

      const previewSpan = document.createElement('span');
      previewSpan.className = 'msg-preview';
      previewSpan.textContent = preview;

      const row = document.createElement('label');
      row.className = 'msg-row';
      row.append(checkbox, roleSpan, previewSpan);
      msgCheckboxes.appendChild(row);
    });
    updateSelectCount();
  }

  function updateSelectCount() {
    if (!msgCheckboxes || !selectCount) return;
    const all     = msgCheckboxes.querySelectorAll('input[type=checkbox]');
    const checked = msgCheckboxes.querySelectorAll('input[type=checkbox]:checked');
    selectCount.textContent = t('popupSelectCount', [String(checked.length), String(all.length)]);
  }

  /**
   * Return the subset of messages currently checked.
   * Falls back to all messages if the selector is hidden or all are checked.
   */
  function getSelectedMessages(allMessages) {
    if (!selectSection || selectSection.hidden) return allMessages;
    const boxes = msgCheckboxes?.querySelectorAll('input[type=checkbox]') ?? [];
    if (!boxes.length) return allMessages;
    const selected = [];
    boxes.forEach((box, i) => {
      if (box.checked && allMessages[i]) selected.push(allMessages[i]);
    });
    return selected.length ? selected : allMessages;
  }

  /**
   * Apply the opt-in local-export scrub (Settings → "Scrub secrets in local
   * exports", `scrubLocalExports`, default OFF). Returns redacted copies of
   * the messages and the conversation title when the setting is on, or the
   * originals untouched when it is off.
   *
   * Deliberately NOT applied to:
   * - the user's own export notes (they typed those intentionally this session),
   * - the Gist/Notion upload paths, which are governed by the separate
   *   `scrubSecrets` setting (network upload = opt-out, local file = opt-in).
   */
  function applyLocalScrub(msgs, title) {
    if (!userSettings.scrubLocalExports) return { msgs, title };
    return {
      msgs:  redactMessages(msgs),
      title: redactSecrets(title || '').cleaned,
    };
  }

  // Quick-select helpers
  function setCheckboxes(predicate, messages) {
    const boxes = msgCheckboxes?.querySelectorAll('input[type=checkbox]') ?? [];
    boxes.forEach((box, i) => {
      box.checked = predicate(messages[i], i);
    });
    updateSelectCount();
  }

  selectToggle?.addEventListener('click', () => {
    const open = selectSection && !selectSection.hidden;
    if (selectSection) {
      selectSection.hidden = open;
      selectSection.style.display = open ? 'none' : 'block';
    }
    if (selectToggle) selectToggle.textContent = t(open ? 'popupSelectToggleOpen' : 'popupSelectToggleClose');
  });

  selectAllBtn?.addEventListener('click',  () => setCheckboxes(() => true,  cachedData?.messages ?? []));
  selectNoneBtn?.addEventListener('click', () => setCheckboxes(() => false, cachedData?.messages ?? []));
  selectUserBtn?.addEventListener('click', () => setCheckboxes(m => {
    const r = (m.role || '').toLowerCase();
    return r === 'you' || r === 'user';
  }, cachedData?.messages ?? []));
  selectAIBtn?.addEventListener('click',   () => setCheckboxes(m => {
    const r = (m.role || '').toLowerCase();
    return r !== 'you' && r !== 'user';
  }, cachedData?.messages ?? []));

  // Wire the toggle
  notesToggle?.addEventListener('click', () => {
    const open = notesSection && !notesSection.hidden;
    if (notesSection) {
      notesSection.hidden = !open ? false : true;
      notesSection.style.display = !open ? 'block' : 'none';
    }
    if (notesToggle) notesToggle.textContent = t(!open ? 'popupNotesToggleHide' : 'popupNotesToggleAdd');
  });

  /** Return user-edited title if the field is visible, otherwise the original. */
  function getEffectiveTitle(originalTitle) {
    if (titleInput && !titleInput.hidden && titleInput.value.trim()) {
      return titleInput.value.trim();
    }
    return originalTitle;
  }

  // ─── Batch export (Batch 8) ─────────────────────────────────────────────
  // Picks multiple PAST conversations from the current tab's own history
  // sidebar (ChatGPT/Claude only for now) and exports them all as one ZIP.
  // This is strictly additive: getConversationList() (src/content.js)
  // returns [] on any unsupported/logged-out page, so batchExportToggle
  // simply never appears there — the single-conversation export flow above
  // is completely untouched either way.

  let batchExportConversations = [];

  /** Ask the current tab for its history-sidebar conversation list and, if
   *  any are found, reveal the batch-export toggle button. Best-effort and
   *  silent on failure — this must never interfere with the main peek/export
   *  flow above, which already ran (or is running) independently. */
  async function initBatchExport() {
    if (!batchExportToggle) return;
    try {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return;
      const response = await api.tabs.sendMessage(tab.id, { action: 'getConversationList' });
      const conversations = response?.conversations ?? [];
      if (!conversations.length) return;
      batchExportConversations = conversations;
      batchExportToggle.hidden = false;
      batchExportToggle.style.display = 'block';
    } catch {
      // Not a supported page, or content script not ready — stay silent,
      // same as runPeek()'s own catch above.
    }
  }

  function renderBatchExportCheckboxes() {
    if (!batchExportCheckboxes) return;
    batchExportCheckboxes.textContent = '';
    batchExportConversations.forEach((conv, i) => {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.idx = String(i);
      checkbox.checked = false; // opt-in, not opt-out — this fires N background tabs
      checkbox.addEventListener('change', updateBatchExportCount);

      const titleSpan = document.createElement('span');
      titleSpan.className = 'msg-preview';
      titleSpan.textContent = conv.title;

      const row = document.createElement('label');
      row.className = 'msg-row';
      row.append(checkbox, titleSpan);
      batchExportCheckboxes.appendChild(row);
    });
    updateBatchExportCount();
  }

  function updateBatchExportCount() {
    if (!batchExportCheckboxes || !batchExportCount) return;
    const checked = batchExportCheckboxes.querySelectorAll('input[type=checkbox]:checked').length;
    batchExportCount.textContent = t('popupBatchExportCount', [String(checked), String(batchExportConversations.length)]);
  }

  function getSelectedBatchExportConversations() {
    const boxes = batchExportCheckboxes?.querySelectorAll('input[type=checkbox]') ?? [];
    const selected = [];
    boxes.forEach((box, i) => {
      if (box.checked && batchExportConversations[i]) selected.push(batchExportConversations[i]);
    });
    return selected;
  }

  batchExportToggle?.addEventListener('click', () => {
    const open = batchExportSection && !batchExportSection.hidden;
    if (!open) renderBatchExportCheckboxes(); // (re-)populate on every open, list may be stale
    if (batchExportSection) {
      batchExportSection.hidden = open;
      batchExportSection.style.display = open ? 'none' : 'block';
    }
  });

  batchExportSelectAllBtn?.addEventListener('click', () => {
    batchExportCheckboxes?.querySelectorAll('input[type=checkbox]').forEach(b => { b.checked = true; });
    updateBatchExportCount();
  });
  batchExportSelectNoneBtn?.addEventListener('click', () => {
    batchExportCheckboxes?.querySelectorAll('input[type=checkbox]').forEach(b => { b.checked = false; });
    updateBatchExportCount();
  });

  batchExportStartBtn?.addEventListener('click', async () => {
    if (!batchExportStatus) return;
    const selected = getSelectedBatchExportConversations();
    if (!selected.length) {
      batchExportStatus.textContent = t('popupBatchExportNoneSelected');
      return;
    }
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    setLoading(batchExportStartBtn, true);
    batchExportStatus.textContent = t('popupBatchExportStarting', [String(selected.length)]);
    try {
      // background.js owns the actual tab-cycling loop so the run survives
      // this popup closing; it reports back once every conversation has
      // been tried (success or skip), not incrementally — see
      // background.js's runBatchExport() for the per-conversation progress
      // toasts it fires on this same origin tab in the meantime.
      const result = await api.runtime.sendMessage({
        action: 'startBatchExport',
        conversations: selected,
        originTabId: tab?.id,
      });
      if (result?.ok) {
        batchExportStatus.textContent = t('popupBatchExportDone', [String(result.succeeded), String(result.skipped)]);
      } else {
        batchExportStatus.textContent = result?.error || t('popupBatchExportFailed');
      }
    } catch (err) {
      batchExportStatus.textContent = err?.message || t('popupBatchExportFailed');
    } finally {
      setLoading(batchExportStartBtn, false);
    }
  });

  async function runPeek() {
    try {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return;
      setStatus(t('popupStatusExtracting'));
      hideTitleInput();
      if (newMsgsHint) { newMsgsHint.hidden = true; newMsgsHint.style.display = 'none'; }
      hideIncrementalHint();
      const response = await api.tabs.sendMessage(tab.id, {
        action: 'extract',
        resolveGeminiLinks: userSettings.resolveGeminiLinks !== false,
      });
      if (response?.error && !response.streaming) {
        setStatus(response.error, 'error');
        return;
      }
      if (response?.streaming) {
        setStatus(t('popupStatusAiStillGenerating'), 'warning');
        return;
      }
      if (response?.messages?.length) {
        response.sourceUrl = tab.url || '';
        cachedData = response;
        updatePeekStatus(response);
        showTitleInput(response.title);
        showNotesToggle();
        showSelectToggle();
        buildMessageSelector(response.messages);
        checkNewMessagesSince(tab.url, response.messages.length);
      } else {
        clearStatus();
      }
    } catch {
      // Not a supported page or content script not ready — stay silent
      clearStatus();
    }
  }

  // Status bar acts as a "Refresh" button — click to re-extract. An explicit
  // refresh means "give up on the pending import, get me the live page"
  // (there's nothing else it could mean if the popup is showing imported
  // data on a page that isn't a supported chat), so drop the persisted
  // import state too.
  status?.addEventListener('click', async () => {
    cachedData = null;
    await clearImportState();
    await runPeek();
  });

  // A pending import survives popup close/reopen (see "Import from
  // clipboard" below) purely so a quick focus-loss right after pasting
  // (switching windows, taking a screenshot) doesn't wipe out unsaved work.
  // It must NEVER outrank a live, supported chat tab — otherwise, once you've
  // ever imported anything, every future popup open on ChatGPT/Gemini/Google/
  // etc. would keep re-showing that same stale imported chat forever instead
  // of the page you're actually looking at (this exact regression is what
  // broke every export across every site after the History-persistence fix
  // made this restore path actually fire for the first time — previously a
  // TDZ bug silently no-op'd it, which is why it went unnoticed until now).
  // So: only fall back to a pending import when the current tab is NOT
  // itself a live chat page Inkpour can extract from.
  (async () => {
    let onSupportedHost = false;
    try {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      onSupportedHost = !!(tab?.url && isSupportedHost(tab.url));
    } catch { /* ignore — treat as not-supported */ }

    if (onSupportedHost) {
      await clearImportState(); // live page wins; drop any stale pending import
      runPeek();
      initBatchExport();
      return;
    }

    const pending = await loadImportState();
    if (pending?.messages?.length) {
      restoreImportState(pending);
    } else {
      runPeek();
    }
  })();

  // ─── Settings ────────────────────────────────────────────────────────────

  settingsBtn.addEventListener('click', () => {
    if (api.runtime.openOptionsPage) api.runtime.openOptionsPage();
  });

  settingsBtn2?.addEventListener('click', () => {
    if (api.runtime.openOptionsPage) api.runtime.openOptionsPage();
  });

  historyBtn?.addEventListener('click', () => {
    api.tabs.create({ url: api.runtime.getURL('history.html') });
  });

  // Deep-links into settings.html's Advanced/debug section (id="debug-section")
  // instead of the top of the page. api.runtime.openOptionsPage() (used by
  // settingsBtn/settingsBtn2 above) has no cross-browser way to carry a URL
  // fragment, so this opens settings.html directly as a plain tab — the
  // fragment is picked up by openAndScrollToFragment() in settings.js.
  debugOptionsBtn?.addEventListener('click', () => {
    api.tabs.create({ url: api.runtime.getURL('settings.html#debug-section') });
  });

  // ─── Import from clipboard ────────────────────────────────────────────────
  // Low-tech alternative to live capture: paste a conversation copied from
  // elsewhere (e.g. a mobile chat app's text, saved via Apple Notes/iCloud)
  // and it's parsed into the same {role, content} shape a live extraction
  // produces, then dropped into cachedData so every existing export button —
  // and History, once something is actually exported — works on it unchanged.
  //
  // Unlike a live page capture (which can always be re-extracted by simply
  // reopening the popup on the same tab), an imported conversation has no
  // other source to fall back to — and WebExtension popups are ephemeral,
  // closing the instant they lose focus (clicking away, switching windows,
  // even taking a screenshot). Without persisting it, the imported data would
  // vanish the moment the popup closes, forcing a re-paste. So it's also
  // written to storage.local and restored on the next popup open, taking
  // priority over a fresh live-page peek until the user explicitly imports
  // something new or clicks the status bar to force a live refresh.

  async function saveImportState(data) {
    try { await api.storage.local.set({ [PENDING_IMPORT_KEY]: data }); } catch { /* ignore */ }
  }

  async function loadImportState() {
    try {
      const result = await api.storage.local.get(PENDING_IMPORT_KEY);
      return result?.[PENDING_IMPORT_KEY] || null;
    } catch { return null; }
  }

  async function clearImportState() {
    try { await api.storage.local.remove(PENDING_IMPORT_KEY); } catch { /* ignore */ }
  }

  function restoreImportState(data) {
    cachedData = data;
    updatePeekStatus(cachedData);
    showTitleInput(cachedData.title);
    showNotesToggle();
    showSelectToggle();
    buildMessageSelector(cachedData.messages);
  }

  function openImportPanel() {
    if (!importSection) return;
    importSection.hidden = false;
    importSection.style.display = 'block';
    if (importError) importError.textContent = '';
    importText?.focus();
  }

  function closeImportPanel() {
    if (!importSection) return;
    importSection.hidden = true;
    importSection.style.display = 'none';
    if (importText) importText.value = '';
    if (importTitleInput) importTitleInput.value = '';
    if (importError) importError.textContent = '';
  }

  importBtn?.addEventListener('click', () => {
    const isOpen = importSection && !importSection.hidden;
    if (isOpen) closeImportPanel();
    else openImportPanel();
  });

  importCancelBtn?.addEventListener('click', closeImportPanel);

  // Prefer a rich-text (HTML) clipboard payload when one is present — copying
  // directly out of a browser tab (or any source that writes real markup to
  // the pasteboard) carries actual <table>/<strong>/<em> tags, which convert
  // to a proper Markdown table instead of the flattened, structure-less text
  // you get from a plain-text-only paste. Falls through to the browser's
  // normal plain-text paste when no HTML payload is available.
  importText?.addEventListener('paste', (event) => {
    const html = event.clipboardData?.getData('text/html');
    if (!html || !html.trim()) return; // let the default plain-text paste happen
    event.preventDefault();
    const converted = htmlPasteToMarkdown(html);
    const el    = importText;
    const start = el.selectionStart ?? el.value.length;
    const end   = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, start) + converted + el.value.slice(end);
    const caret = start + converted.length;
    el.setSelectionRange(caret, caret);
  });

  importSubmitBtn?.addEventListener('click', () => {
    const raw = importText?.value || '';
    if (!raw.trim()) {
      if (importError) importError.textContent = t('popupImportEmptyError');
      return;
    }

    const messages = parseImportedText(raw);
    if (!messages.length) {
      if (importError) importError.textContent = t('popupImportEmptyError');
      return;
    }

    const title = importTitleInput?.value.trim() || t('popupImportDefaultTitle');
    const filenameSlug = titleToSlug(title) || 'imported-chat';

    cachedData = {
      messages,
      title,
      site:      'Imported',
      platform:  'generic',
      filename:  filenameSlug,
      sourceUrl: '',
    };

    closeImportPanel();
    hideIncrementalHint();
    if (newMsgsHint) { newMsgsHint.hidden = true; newMsgsHint.style.display = 'none'; }

    updatePeekStatus(cachedData);
    showTitleInput(cachedData.title);
    showNotesToggle();
    showSelectToggle();
    buildMessageSelector(cachedData.messages);
    saveImportState(cachedData); // survive the popup closing before you export it

    // Land it in History immediately, the same moment a live capture would
    // if you'd clicked an export button — otherwise "appears in History" (the
    // whole point of choosing to save imports there instead of a one-shot
    // download) silently doesn't happen until you separately click a format
    // button, which isn't obvious and isn't what was promised.
    const md = buildMarkdown(cachedData.messages, cachedData.title, cachedData.site, userSettings, cachedData.sourceUrl, cachedData.shareUrl);
    saveLastExport('md', cachedData, md);

    const count = messages.length;
    setStatus(t(count === 1 ? 'popupStatusImportedOne' : 'popupStatusImportedOther', [String(count)]), 'success');
  });

  // ─── Direct-to-vault (File System Access API — Chrome/Edge only) ─────────
  // The folder itself is chosen once in Settings (settings.html/.js), which
  // persists the FileSystemDirectoryHandle via src/vaultHandle.js
  // (IndexedDB). Here we only ever *reuse* an already-chosen handle.
  //
  // Handles don't retain write permission across browser restarts, so every
  // write re-checks it via ensureReadWritePermission() (queryPermission then,
  // if needed, requestPermission()) — and that call MUST happen before any
  // other `await` in the click handler, because requestPermission() needs the
  // "transient activation" this click just created. extractFromPage() below
  // messages the content script and can easily take long enough to consume
  // it, so this resolves the handle/permission FIRST, synchronously at the
  // top of each handler, before extraction ever starts.
  //
  // Returns the granted handle, or null if vault writing isn't enabled/
  // supported (normal Downloads-API path applies). Throws if it IS enabled
  // but the handle is missing or permission was refused — callers must show
  // a clear error and must NOT silently fall back to a Downloads write the
  // user didn't ask for.
  async function resolveVaultHandleForWrite() {
    const vaultSupported = typeof window.showDirectoryPicker === 'function'
      && typeof getVaultHandle === 'function';
    if (!userSettings.writeToVault || !vaultSupported) return null;

    const handle = await getVaultHandle();
    if (!handle) throw new Error('no-vault-handle');
    const granted = await ensureReadWritePermission(handle);
    if (!granted) throw new Error('vault-permission-denied');
    return handle;
  }

  // ─── Markdown export ─────────────────────────────────────────────────────

  mdBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(mdBtn, true);

    let vaultHandle;
    try {
      vaultHandle = await resolveVaultHandleForWrite();
    } catch {
      setStatus(t('popupVaultPermissionDenied'), 'error');
      setLoading(mdBtn, false);
      return;
    }

    try {
      const data = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const notes = getExportNotes();
      const md   = notesBlockMD(notes) + buildMarkdown(msgs, title, data.site, userSettings, data.sourceUrl, data.shareUrl);
      const filename = buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length) + '.md';

      if (vaultHandle) {
        try {
          await writeFileToVault(vaultHandle, filename, md);
          setStatus(t('popupStatusSavedToVault'), 'success');
        } catch (err) {
          setStatus(t('popupVaultWriteFailed', [err?.message || String(err)]), 'error');
          setLoading(mdBtn, false);
          return; // do NOT fall through to a Downloads-API write the user wasn't told about
        }
      } else {
        downloadFile(md, filename, 'text/markdown;charset=utf-8');
        setStatus(t('popupStatusSavedCheckDownloads'), 'success');
      }
      saveLastExport('md', { ...data, messages: msgs }, md);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(mdBtn, false);
    }
  });

  // ─── PDF export ──────────────────────────────────────────────────────────

  pdfBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(pdfBtn, true);
    try {
      const data        = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const bodyContent = buildPrintBodyHTML(msgs, title, data.site, userSettings);
      localStorage.setItem('inkpour_print', bodyContent);
      await api.tabs.create({ url: api.runtime.getURL('print.html') });
      saveLastExport('pdf', { ...data, messages: msgs }, bodyContent);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      // Every other export handler clears loading state in a `finally` so it
      // fires on success too, not just errors — this one only cleared it in
      // `catch`, so a *successful* PDF export left the button permanently
      // disabled/spinning until the popup was closed and reopened. Found via
      // a codebase audit, not a user report — reload the extension to pick
      // this up before it becomes one.
      setLoading(pdfBtn, false);
    }
  });

  // ─── HTML export ─────────────────────────────────────────────────────────

  htmlBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(htmlBtn, true);
    try {
      const data     = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const fullHTML = buildStandaloneHTML(msgs, title, data.site, userSettings);
      downloadFile(fullHTML, buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length) + '.html', 'text/html;charset=utf-8');
      setStatus(t('popupStatusSavedCheckDownloads'), 'success');
      saveLastExport('html', { ...data, messages: msgs }, fullHTML);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(htmlBtn, false);
    }
  });

  // ─── Copy to clipboard ───────────────────────────────────────────────────

  copyBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(copyBtn, true);
    try {
      const data  = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const notes = getExportNotes();
      const md    = notesBlockMD(notes) + buildMarkdown(msgs, title, data.site, userSettings, data.sourceUrl, data.shareUrl);
      await navigator.clipboard.writeText(md);
      setStatus(t('popupStatusMarkdownCopied'), 'success');
      saveLastExport('copy-md', data, md);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(copyBtn, false);
    }
  });

  // ─── Copy as HTML ─────────────────────────────────────────────────────────

  copyHtmlBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(copyHtmlBtn, true);
    try {
      const data     = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const fullHTML = buildStandaloneHTML(msgs, title, data.site, userSettings);
      await navigator.clipboard.writeText(fullHTML);
      setStatus(t('popupStatusHtmlCopied'), 'success');
      saveLastExport('copy-html', data, fullHTML);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(copyHtmlBtn, false);
    }
  });

  // ─── Copy as plain text ───────────────────────────────────────────────────
  // Markdown syntax stripped entirely (buildPlainText in src/utils.js) — for
  // pasting into places that don't render Markdown. Notes go through the same
  // strip so the blockquote "> " markers don't leak into plain text.

  copyTxtBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(copyTxtBtn, true);
    try {
      const data  = await extractFromPage();
      // Same "Scrub local exports" gate as every other local export path.
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const notes = getExportNotes();
      const txt   = stripMarkdownSyntax(notesBlockMD(notes)) + buildPlainText(msgs, title, data.site, userSettings, data.sourceUrl);
      await navigator.clipboard.writeText(txt);
      setStatus(t('popupStatusTextCopied'), 'success');
      saveLastExport('copy-txt', { ...data, messages: msgs }, txt);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(copyTxtBtn, false);
    }
  });

  // ─── JSON export ─────────────────────────────────────────────────────────

  jsonBtn.addEventListener('click', async () => {
    clearStatus();
    setLoading(jsonBtn, true);
    try {
      const data  = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const notes = getExportNotes();
      let json = buildJSON(msgs, title, data.site, data.platform);
      // Inject notes field after the top-level exportedAt key if present
      if (notes) {
        try {
          const obj = JSON.parse(json);
          obj.notes = notes;
          json = JSON.stringify(obj, null, 2);
        } catch { /* leave json as-is if parse fails */ }
      }
      downloadFile(json, buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length) + '.json', 'application/json;charset=utf-8');
      setStatus(t('popupStatusSavedCheckDownloads'), 'success');
      saveLastExport('json', { ...data, messages: msgs }, json);
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(jsonBtn, false);
    }
  });

  // ─── DOCX export ─────────────────────────────────────────────────────────

  docxBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(docxBtn, true);

    let vaultHandle;
    try {
      vaultHandle = await resolveVaultHandleForWrite();
    } catch {
      setStatus(t('popupVaultPermissionDenied'), 'error');
      setLoading(docxBtn, false);
      return;
    }

    try {
      const data  = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const bytes = buildDocx(msgs, title, data.site, userSettings, data.sourceUrl);
      const filename = buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length) + '.docx';

      if (vaultHandle) {
        try {
          await writeFileToVault(vaultHandle, filename, bytes);
          setStatus(t('popupStatusSavedToVault'), 'success');
        } catch (err) {
          setStatus(t('popupVaultWriteFailed', [err?.message || String(err)]), 'error');
          setLoading(docxBtn, false);
          return;
        }
      } else {
        const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
        const url  = URL.createObjectURL(blob);
        const a    = Object.assign(document.createElement('a'), {
          href:     url,
          download: withSubfolder(filename),
        });
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus(t('popupStatusSavedCheckDownloads'), 'success');
      }
      saveLastExport('docx', { ...data, messages: msgs }, '');
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(docxBtn, false);
    }
  });

  // ─── ZIP export ──────────────────────────────────────────────────────────

  zipBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(zipBtn, true);

    let vaultHandle;
    try {
      vaultHandle = await resolveVaultHandleForWrite();
    } catch {
      setStatus(t('popupVaultPermissionDenied'), 'error');
      setLoading(zipBtn, false);
      return;
    }

    try {
      const data = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const { files, codeCount } = buildZipExport(
        msgs, title, data.site, userSettings, data.sourceUrl, data.shareUrl
      );
      const zipBytes = buildZip(files);
      const filename = buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length) + '.zip';
      const note = codeCount > 0
        ? t(codeCount === 1 ? 'popupCodeFileOne' : 'popupCodeFileOther', [String(codeCount)])
        : '';

      if (vaultHandle) {
        try {
          await writeFileToVault(vaultHandle, filename, zipBytes);
          setStatus(t('popupStatusSavedToVault') + note, 'success');
        } catch (err) {
          setStatus(t('popupVaultWriteFailed', [err?.message || String(err)]), 'error');
          setLoading(zipBtn, false);
          return;
        }
      } else {
        const blob = new Blob([zipBytes], { type: 'application/zip' });
        const url  = URL.createObjectURL(blob);
        const a    = Object.assign(document.createElement('a'), {
          href:     url,
          download: withSubfolder(filename),
        });
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus(t('popupStatusZipSaved') + note, 'success');
      }
      saveLastExport('zip', { ...data, messages: msgs }, ''); // content not stored (binary)
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(zipBtn, false);
    }
  });

  // ─── MD + DOCX as ZIP (chat.md + chat.docx + code files) ──────────────────
  // One download. Used to be "Export All (MD + DOCX + ZIP)", firing three
  // separate downloads whose ZIP held only chat.md + snippets — which read as
  // "the ZIP is missing the DOCX".

  allBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(allBtn, true);
    try {
      const data  = await extractFromPage();
      const { msgs, title } = applyLocalScrub(getSelectedMessages(data.messages), data.title);
      const notes = getExportNotes();
      const slug  = buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length);

      const { files, codeCount } = buildMdDocxZipExport(
        msgs, title, data.site, userSettings, data.sourceUrl, data.shareUrl, notesBlockMD(notes)
      );
      const zipBytes  = buildZip(files);
      const zipBlob   = new Blob([zipBytes], { type: 'application/zip' });
      const zipUrl    = URL.createObjectURL(zipBlob);
      const zipA      = Object.assign(document.createElement('a'), {
        href:     zipUrl,
        download: withSubfolder(slug + '.zip'),
      });
      document.body.appendChild(zipA);
      zipA.click();
      document.body.removeChild(zipA);
      setTimeout(() => URL.revokeObjectURL(zipUrl), 1000);

      const note = codeCount > 0
        ? t(codeCount === 1 ? 'popupCodeFileOne' : 'popupCodeFileOther', [String(codeCount)])
        : '';
      setStatus(t('popupStatusExportAllSaved') + note, 'success');
      saveLastExport('all', { ...data, messages: msgs }, '');
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(allBtn, false);
    }
  });

  // ─── GitHub Gist upload ───────────────────────────────────────────────────

  /**
   * Renders the created gist's URL as a clickable link, plus a "Copy link"
   * button (works everywhere) and, where the platform actually supports it,
   * a "Share…" button using the standard Web Share API — this invokes the
   * real native OS share sheet (macOS NSSharingServicePicker on Safari, the
   * Windows Share flyout on Chrome/Edge) for exactly this kind of "hand off
   * a URL" case, no native messaging host or browser fork required. Desktop
   * Firefox doesn't implement navigator.share() at all, so the button is
   * simply omitted there — Copy link still covers it.
   */
  function renderGistLink(url, title) {
    if (!gistLinkEl) return;
    gistLinkEl.textContent = '';

    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = url;
    gistLinkEl.appendChild(a);

    const actions = document.createElement('div');
    actions.className = 'gist-link-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'gist-link-btn';
    copyBtn.textContent = t('popupGistCopyLinkBtn');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        setStatus(t('popupStatusGistLinkCopied'), 'success');
      } catch {
        setStatus(t('popupStatusGistUploadFailed'), 'error');
      }
    });
    actions.appendChild(copyBtn);

    if (typeof navigator.share === 'function') {
      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'gist-link-btn';
      shareBtn.textContent = t('popupGistShareBtn');
      shareBtn.addEventListener('click', () => {
        // Must be called synchronously inside the click handler — browsers
        // require an active user gesture (transient activation) or this
        // throws NotAllowedError.
        navigator.share({ title, url }).catch(() => { /* user cancelled, or unsupported — ignore */ });
      });
      actions.appendChild(shareBtn);
    }

    gistLinkEl.appendChild(actions);
  }

  gistBtn?.addEventListener('click', async () => {
    if (!userSettings.githubToken) {
      setStatus(t('popupStatusGistTokenMissing'), 'warning');
      return;
    }
    if (gistLinkEl) gistLinkEl.innerHTML = '';
    clearStatus();
    setLoading(gistBtn, true);
    try {
      const data  = await extractFromPage();
      const msgs  = getSelectedMessages(data.messages);
      const notes = getExportNotes();
      // Gist exports always include YAML front matter with searchable tags so the
      // user can find them later via GitHub search (user:you "ai-chat" etc.).
      const gistSettings = {
        ...userSettings,
        yamlFrontMatter: true,
        obsidianTags:    true,
        gistExtraTags:   userSettings.gistTags || '',
      };
      const rawMd = notesBlockMD(notes) + buildMarkdown(msgs, data.title, data.site, gistSettings, data.sourceUrl, data.shareUrl);
      const slug  = buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(msgs), msgs.length);
      const filename = slug + '.md';

      // Scrub likely secrets before anything leaves the machine, unless the
      // user has explicitly disabled it — the same gate background.js's
      // context-menu/shortcut Gist path runs. This path used to skip it
      // entirely, so whether secrets were stripped depended on which button
      // the user pressed.
      const { body: md, title: description } = scrubForUpload(userSettings, rawMd, data.title);

      setStatus(t('popupStatusGistUploading'));
      const res = await fetch('https://api.github.com/gists', {
        method: 'POST',
        headers: {
          'Authorization': `token ${userSettings.githubToken}`,
          'Accept':        'application/vnd.github.v3+json',
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({
          description,
          public: userSettings.gistPublic === true,
          files: { [filename]: { content: md } },
        }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || `GitHub API error ${res.status}`);
      }

      const gist = await res.json();
      setStatus(t('popupStatusGistCreated'), 'success');
      if (gistLinkEl) renderGistLink(gist.html_url, data.title);
      saveLastExport('gist', { ...data, messages: msgs }, md, { gistUrl: gist.html_url });
    } catch (err) {
      setStatus(err.message || t('popupStatusGistUploadFailed'), 'error');
    } finally {
      setLoading(gistBtn, false);
    }
  });

  // ─── Notion export ─────────────────────────────────────────────────────────
  // BYO integration token + target page ID (Settings → Integrations). Follows
  // the Gist button's shape above: build markdown → scrub secrets → upload →
  // toast → open the result in a new tab. Notion's append-children endpoint
  // (PATCH /v1/blocks/{block_id}/children) has no equivalent of a Gist's
  // returned `html_url`, so the opened URL is constructed from the
  // user-configured page ID rather than the API response — verified against
  // Notion's docs (developers.notion.com/reference/patch-block-children):
  // requires `Authorization: Bearer <token>` + `Notion-Version: 2026-03-11`
  // headers, a `{ children: [...] }` body, and rejects more than 100 block
  // objects per request (batchNotionBlocks below sends one request per batch,
  // sequentially, since a page may need more than one call).
  notionBtn?.addEventListener('click', async () => {
    if (!userSettings.notionToken || !userSettings.notionPageId) {
      setStatus(t('popupStatusNotionConfigMissing'), 'warning');
      return;
    }
    clearStatus();
    setLoading(notionBtn, true);
    try {
      const data  = await extractFromPage();
      const msgs  = getSelectedMessages(data.messages);
      const notes = getExportNotes();
      const rawMd = notesBlockMD(notes) + buildMarkdown(msgs, data.title, data.site, userSettings, data.sourceUrl, data.shareUrl);

      // Scrub likely secrets (API keys, tokens, emails, ...) before anything
      // leaves the machine, unless the user has explicitly disabled this —
      // same pass background.js's doGistUpload runs before a Gist upload.
      const { body: md } = scrubForUpload(userSettings, rawMd, data.title);

      const pageId  = userSettings.notionPageId.trim();
      const blocks  = markdownToNotionBlocks(md);
      const batches = batchNotionBlocks(blocks, 100);

      setStatus(t('popupStatusNotionUploading'));
      for (const batch of batches) {
        const res = await fetch(`https://api.notion.com/v1/blocks/${pageId}/children`, {
          method:  'PATCH',
          headers: {
            'Authorization':  `Bearer ${userSettings.notionToken}`,
            'Notion-Version': '2026-03-11',
            'Content-Type':   'application/json',
          },
          body: JSON.stringify({ children: batch }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || `Notion API error ${res.status}`);
        }
      }

      // Notion page URLs are just https://www.notion.so/<32-char-id-no-dashes>
      // (title-less form still resolves) — built from the configured page ID
      // rather than the append response, which only returns the new blocks.
      const pageUrl = `https://www.notion.so/${pageId.replace(/-/g, '')}`;
      setStatus(t('popupStatusNotionCreated'), 'success');
      api.tabs.create({ url: pageUrl });
      saveLastExport('notion', { ...data, messages: msgs }, md, { notionPageUrl: pageUrl });
    } catch (err) {
      setStatus(err.message || t('popupStatusNotionUploadFailed'), 'error');
    } finally {
      setLoading(notionBtn, false);
    }
  });

  // ─── Debug mode (Settings → Advanced → Debug mode) ────────────────────────
  // Both buttons below only ever handle the content-free report content.js
  // builds in buildDebugReport() — page structure, selector-hit counts, and a
  // generalized URL. Never the chat content itself. Inkpour stays local-first
  // even for its own bug reports.

  const INKPOUR_REPO = 'tronicum/inkpour'; // matches manifest.json's homepage_url

  async function getDebugReport() {
    let tab;
    try {
      [tab] = await api.tabs.query({ active: true, currentWindow: true });
    } catch {
      throw new Error(t('popupStatusCannotAccessTab'));
    }
    const response = await api.tabs.sendMessage(tab.id, { action: 'debugDom' }).catch(() => null);
    if (!response) throw new Error(t('popupStatusRefreshTab'));
    if (response.error) throw new Error(response.error);
    // Background health rides along with every debug report and bug report.
    // "The background script never started" is invisible in a DOM/selector
    // report but explains a whole class of symptoms (dead keyboard shortcuts,
    // dead context menu, dead batch export), so it belongs in the first
    // artefact anyone pastes into an issue, not behind a second button.
    return { ...response.report, backgroundHealth: await getBackgroundHealth() };
  }

  // ─── Background health ──────────────────────────────────────────────────
  // See the matching "Background health beacon" block in background.js for
  // why this exists and why it is two signals rather than one. Short version:
  // on Orion (and Orion iOS especially) the background context may never run
  // at all, and there is no console on the device to find that out from.
  //
  // `runtime.sendMessage()` is the live half. When no background context is
  // listening, Chrome rejects with "Could not establish connection. Receiving
  // end does not exist." and Firefox with a similar message — but some
  // browsers instead leave the promise pending forever, hence the race with a
  // timeout rather than a bare await.

  const BG_PING_TIMEOUT_MS = 2000;

  async function getBackgroundHealth() {
    let ping = null, pingError = null;
    try {
      ping = await Promise.race([
        api.runtime.sendMessage({ action: 'bgPing' }),
        new Promise((_, rej) => setTimeout(
          () => rej(new Error(`no reply within ${BG_PING_TIMEOUT_MS}ms`)), BG_PING_TIMEOUT_MS)),
      ]);
    } catch (err) {
      pingError = err?.message || String(err);
    }
    // Other listeners in background.js return undefined for messages they
    // don't handle, so an empty reply is not a healthy one.
    if (!ping?.ok) { ping = null; pingError = pingError || 'background replied without {ok:true}'; }

    let stored = null, storedError = null;
    try {
      stored = (await api.storage.local.get('inkpour_bg_health'))?.inkpour_bg_health ?? null;
    } catch (err) {
      storedError = err?.message || String(err);
    }
    return { alive: !!ping, ping, pingError, stored, storedError };
  }

  function formatBackgroundHealth(health) {
    const lines = [];
    const beacon = health.stored;

    // The headline is the actual diagnosis, not a raw dump — the three cases
    // below are genuinely different bugs and the distinction is the point.
    if (health.alive) {
      lines.push(`status: RUNNING (${health.ping.context}, up ${Math.round((health.ping.aliveForMs || 0) / 1000)}s)`);
    } else if (beacon) {
      lines.push('status: NOT RESPONDING — it started at least once before, but is not reachable now');
      lines.push(`  ping: ${health.pingError}`);
    } else {
      lines.push('status: NEVER STARTED — no reply and no stored beacon; this browser');
      lines.push('        appears not to run the extension background script at all');
      lines.push(`  ping: ${health.pingError}`);
    }

    if (beacon) {
      lines.push(`context: ${beacon.context || '?'}   boots: ${beacon.bootCount ?? '?'}   version: ${beacon.manifestVersion || '?'}`);
      lines.push(`last boot: ${beacon.bootedAt || '?'}`);
      lines.push(`last event: ${beacon.lastEvent || '(none recorded)'}${beacon.lastEventAt ? ' @ ' + beacon.lastEventAt : ''}`);
      if (beacon.lastError) {
        lines.push(`last error: [${beacon.lastError.where}] ${beacon.lastError.message} @ ${beacon.lastError.at}`);
      } else {
        lines.push('last error: (none)');
      }
      const support = beacon.apiSupport || (health.ping && health.ping.apiSupport);
      if (support) {
        const missing = Object.keys(support).filter(k => !support[k]);
        lines.push(`APIs present: ${Object.keys(support).length - missing.length}/${Object.keys(support).length}`);
        lines.push(`APIs missing: ${missing.length ? missing.join(', ') : '(none)'}`);
      }
    } else if (health.storedError) {
      lines.push(`beacon read failed: ${health.storedError}`);
    }
    return lines.join('\n');
  }

  bgHealthBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(bgHealthBtn, true);
    try {
      const health = await getBackgroundHealth();
      if (bgHealthPanel) {
        bgHealthPanel.textContent   = formatBackgroundHealth(health);
        bgHealthPanel.hidden        = false;
        bgHealthPanel.style.display = 'block';
      }
      // Clipboard too, so the same readout can go straight into an issue —
      // but never as a substitute for showing it, since on the browser this
      // was built for, clipboard access is itself something that may fail.
      await navigator.clipboard.writeText(
        '```\n' + formatBackgroundHealth(health) + '\n```'
      ).catch(() => {});
      setStatus(health.alive ? t('popupStatusBgHealthOk') : t('popupStatusBgHealthDown'),
                health.alive ? 'success' : 'error');
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      setLoading(bgHealthBtn, false);
    }
  });

  function formatDebugReportMarkdown(report) {
    const counts = Object.entries(report.selectorCounts)
      .map(([sel, n]) => `| \`${sel}\` | ${n === null ? 'error' : n} |`)
      .join('\n');
    return [
      `**Platform detected:** ${report.detectedPlatform || '(none)'}`,
      `**URL:** ${report.url.hostname}${report.url.path}`,
      `**Timestamp:** ${report.timestamp}`,
      '',
      '**Background script**',
      '',
      '```',
      report.backgroundHealth ? formatBackgroundHealth(report.backgroundHealth) : '(not collected)',
      '```',
      '',
      '**Selector diagnostics**',
      '| selector | matches |',
      '| --- | --- |',
      counts,
      '',
      '<details><summary>DOM skeleton (structure only — tag/class names, no chat content)</summary>',
      '',
      '```',
      report.domSkeleton,
      '```',
      '</details>',
    ].join('\n');
  }

  debugDomBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(debugDomBtn, true);
    try {
      const report = await getDebugReport();
      await navigator.clipboard.writeText(formatDebugReportMarkdown(report));
      setStatus(t('popupStatusDomCopied'), 'success');
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      setLoading(debugDomBtn, false);
    }
  });

  reportBugBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(reportBugBtn, true);
    try {
      const report = await getDebugReport();
      const title  = `Extraction issue: ${report.detectedPlatform || 'unknown platform'} (${report.url.hostname})`;
      let   body   = formatDebugReportMarkdown(report);

      // "For developers" — attach the full report as a secret Gist and swap
      // the inline skeleton for a link, keeping the issue body short (GitHub's
      // new-issue URL has a practical length ceiling around 8k characters).
      if (userSettings.debugAttachGist && userSettings.githubToken) {
        try {
          setStatus(t('popupStatusGistUploading'));
          const res = await fetch('https://api.github.com/gists', {
            method: 'POST',
            headers: {
              'Authorization': `token ${userSettings.githubToken}`,
              'Accept':        'application/vnd.github.v3+json',
              'Content-Type':  'application/json',
            },
            body: JSON.stringify({
              description: title,
              public:      false,
              files: { 'inkpour-debug-report.json': { content: JSON.stringify(report, null, 2) } },
            }),
          });
          if (res.ok) {
            const gist = await res.json();
            body = formatDebugReportMarkdown({ ...report, domSkeleton: `(full report: ${gist.html_url})` });
          }
          // A failed Gist upload isn't fatal here — the issue still opens with
          // the inline (truncated-by-length, not content) report either way.
        } catch { /* fall through with the inline report */ }
      }

      // GitHub rejects new-issue URLs much past ~8k characters, and a real
      // page's skeleton is far bigger. Over the limit, cut the skeleton to
      // what fits and put the full report on the clipboard to paste in.
      const MAX_ISSUE_URL = 7500;
      const issueUrl = b => `https://github.com/${INKPOUR_REPO}/issues/new`
        + `?title=${encodeURIComponent(title)}`
        + `&body=${encodeURIComponent(b)}`;
      let url = issueUrl(body);
      if (url.length > MAX_ISSUE_URL) {
        let copied = false;
        try { await navigator.clipboard.writeText(formatDebugReportMarkdown(report)); copied = true; } catch { /* no clipboard */ }
        const note = copied
          ? '_The DOM skeleton was too long for the issue link and is cut short above. The full report is on your clipboard: please paste it below._'
          : '_The DOM skeleton was too long for the issue link and is cut short above. Please use "Copy debug info" and paste the full report below._';
        const bodyWith = n => formatDebugReportMarkdown({
          ...report, domSkeleton: report.domSkeleton.slice(0, n) + '\n… (truncated)',
        }) + '\n\n' + note;
        let lo = 0, hi = report.domSkeleton.length;
        while (lo < hi) { // longest skeleton prefix that still fits
          const mid = Math.ceil((lo + hi) / 2);
          if (issueUrl(bodyWith(mid)).length <= MAX_ISSUE_URL) lo = mid; else hi = mid - 1;
        }
        body = bodyWith(lo);
        url  = issueUrl(body);
      }
      await api.tabs.create({ url });
      clearStatus();
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      setLoading(reportBugBtn, false);
    }
  });

  // Fires off the AI Mode DOM probe (see src/content.js's
  // startGoogleAiModeProbe/watchForProbeMarker for the full design and why
  // this deliberately doesn't wait for the actual reply): this only confirms
  // the marker prompt was filled into the query box. The eventual report
  // (once you press send and the AI replies) arrives via clipboard + an
  // in-page toast on the actual tab, not back through this popup — the popup
  // closes the instant you click the page to hit send, which would tear
  // down any pending response here along with it.
  probeAiModeBtn?.addEventListener('click', async () => {
    clearStatus();
    setLoading(probeAiModeBtn, true);
    try {
      let tab;
      try {
        [tab] = await api.tabs.query({ active: true, currentWindow: true });
      } catch {
        throw new Error(t('popupStatusCannotAccessTab'));
      }
      const response = await api.tabs.sendMessage(tab.id, { action: 'startAiModeProbe' }).catch(() => null);
      if (!response) throw new Error(t('popupStatusRefreshTab'));
      if (response.error) throw new Error(response.error);
      setStatus(t('popupStatusProbeStarted'), 'success');
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      setLoading(probeAiModeBtn, false);
    }
  });

  // ─── Shared extraction helper ─────────────────────────────────────────────

  async function extractFromPage() {
    // Return cached extraction if available, applying any user title edit
    if (cachedData) {
      const effectiveTitle = getEffectiveTitle(cachedData.title);
      if (effectiveTitle !== cachedData.title) {
        // Re-derive filename slug from custom title
        const customSlug = titleToSlug(effectiveTitle);
        return { ...cachedData, title: effectiveTitle, filename: customSlug };
      }
      return cachedData;
    }

    let tab;
    try {
      [tab] = await api.tabs.query({ active: true, currentWindow: true });
    } catch {
      throw new Error(t('popupStatusCannotAccessTab'));
    }

    let response;
    // Show progress hint — auto-scroll can take up to 4 s on long chats
    setStatus(t('popupStatusExtractingMessages'));
    let scrollPollInterval = null;
    if (api.storage && api.storage.session) {
      scrollPollInterval = setInterval(async () => {
        try {
          const data = await api.storage.session.get(['inkpourScrolling', 'inkpourScrollMsg']);
          if (data.inkpourScrolling) setStatus(data.inkpourScrollMsg || t('popupStatusLoadingOlder'), 'info');
        } catch (_) {}
      }, 600);
    }
    try {
      response = await api.tabs.sendMessage(tab.id, {
        action: 'extract',
        resolveGeminiLinks: userSettings.resolveGeminiLinks !== false,
      });
    } catch {
      if (scrollPollInterval) { clearInterval(scrollPollInterval); scrollPollInterval = null; }
      if (!isSupportedHost(tab?.url || '')) {
        throw new Error(t('popupStatusNotSupportedPage'));
      }
      throw new Error(t('popupStatusRefreshTab'));
    }
    if (scrollPollInterval) { clearInterval(scrollPollInterval); scrollPollInterval = null; }
    clearStatus();

    if (!response)              throw new Error(t('popupStatusNoResponse'));
    if (response.streaming)     throw Object.assign(new Error(response.error), { streaming: true });
    if (response.error)         throw new Error(response.error);
    if (!response.messages?.length) throw new Error(t('popupStatusNoMessagesFound'));

    // Attach the source tab URL so exports can include it
    response.sourceUrl = tab.url || '';
    cachedData = response;
    showTitleInput(response.title);
    response.title = getEffectiveTitle(response.title);
    return response; // { messages, title, site, filename, sourceUrl }
  }

  // ─── Utilities ────────────────────────────────────────────────────────────
  // buildMarkdown, buildFilename, buildJSON, buildPrintBodyHTML,
  // buildStandaloneHTML, esc, mdToHTML, buildZip, buildZipExport,
  // uint8ToBase64, _CRC32_TABLE, _crc32, _dosDateTime, _CODE_EXT
  // → all provided by src/utils.js (loaded before this script in popup.html)
  // InkpourDiff.sliceNewMessages → provided by src/diff.js (loaded before
  // this script in popup.html), used for the "export new only" hint above.

  /**
   * Prepend the configured downloads subfolder (if any) to a bare filename.
   * The browser's Downloads API interprets slashes as subdirectory separators.
   */
  /** Approximate word count across all messages. */
  function countWords(messages) {
    return messages.reduce((sum, m) => sum + m.content.trim().split(/\s+/).filter(Boolean).length, 0);
  }

  /**
   * Wrap user notes as a Markdown blockquote block.
   * Multi-line notes get each line prefixed with "> ".
   * Returns an empty string when there are no notes.
   */
  function notesBlockMD(notes) {
    if (!notes) return '';
    const lines = notes.split('\n').map(l => `> ${l}`).join('\n');
    return `> **Notes**\n${lines}\n\n`;
  }

  function withSubfolder(filename) {
    const sub = (userSettings.downloadSubfolder || '').trim().replace(/\/+$/, '');
    return sub ? `${sub}/${filename}` : filename;
  }

  function downloadFile(text, filename, mimeType) {
    const blob = new Blob([text], { type: mimeType });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = withSubfolder(filename);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function setLoading(btn, on) {
    btn.disabled = on;
    btn.classList.toggle('loading', on);
    // Mirror onto the visible Export button (see "Export picker" below) —
    // the real buttons this proxies to live hidden in #realExportActions,
    // so their own spinner isn't visible on its own.
    if (exportGoBtn && Object.values(FORMAT_TO_BTN).includes(btn)) {
      exportGoBtn.disabled = on;
      exportGoBtn.classList.toggle('loading', on);
    }
  }

  // ─── Export picker (selector + separate "Export" button) ───────────────
  // Replaces the old instant-fire split button (TODOs.md "Popup layout"
  // item). Picking a row in the menu only changes the selection — nothing
  // runs until the Export button is pressed. This decouples "choose" from
  // "commit" so a stray click while browsing the menu can't fire a Gist/
  // Notion upload (or any other export) with no chance to back out.
  //
  // Menu rows are plain UI (data-format attribute only, no handler of their
  // own); the actual export/copy/upload logic lives, completely unchanged,
  // in the hidden buttons in #realExportActions — this map is how the
  // Export button finds which one to .click()-proxy to. Copy MD and ZIP
  // aren't in this map: they stayed real, directly-clickable, always-
  // visible buttons in the quick-actions row (see popup.html), since the
  // instant-fire concern was specifically about picking from a dropdown.
  const FORMAT_TO_BTN = {
    md:          mdBtn,
    pdf:         pdfBtn,
    html:        htmlBtn,
    json:        jsonBtn,
    docx:        docxBtn,
    'copy-html': copyHtmlBtn,
    'copy-txt':  copyTxtBtn,
    all:         allBtn,
    gist:        gistBtn,
    notion:      notionBtn,
  };

  let selectedFormat = 'md';

  function menuItemFor(format) {
    return exportMenu?.querySelector(`.export-menu-item[data-format="${format}"]`) || null;
  }

  /** Label for the selector face — reuses the menu row's own (already-
   *  localized) span text, except 'all' which has its own dedicated
   *  string (popupBtnAllShort). */
  function labelFor(format) {
    if (format === 'all') return t('popupBtnAllShort');
    return menuItemFor(format)?.querySelector('span:last-child')?.textContent || format.toUpperCase();
  }

  function setSelectedFormat(format) {
    if (!FORMAT_TO_BTN[format]) return; // unknown/stale format string — ignore
    selectedFormat = format;
    if (exportSelectedLabel) exportSelectedLabel.textContent = labelFor(format);
    exportMenu?.querySelectorAll('.export-menu-item').forEach((el) => {
      const on = el.dataset.format === format;
      el.classList.toggle('selected', on);
      // Rows are role="menuitemradio" — mirror the visual .selected state
      // into aria-checked so screen readers hear which format is current.
      el.setAttribute('aria-checked', String(on));
    });
  }

  /** The menu rows a keyboard user can currently reach (Gist/Notion rows
   *  stay hidden until their tokens are configured). */
  function visibleExportMenuItems() {
    return exportMenu
      ? [...exportMenu.querySelectorAll('.export-menu-item')].filter((el) => !el.hidden)
      : [];
  }

  function closeExportMenu() {
    if (!exportMenu || exportMenu.hidden) return;
    exportMenu.hidden = true;
    exportMenu.style.display = 'none';
    exportSelectBtn?.setAttribute('aria-expanded', 'false');
  }

  function openExportMenu() {
    if (!exportMenu) return;
    exportMenu.hidden = false;
    exportMenu.style.display = 'flex';
    exportMenu.style.flexDirection = 'column';
    exportSelectBtn?.setAttribute('aria-expanded', 'true');
    // Standard menu behavior: move focus into the menu, onto the currently
    // selected row (fall back to the first), so arrow keys work immediately.
    const items = visibleExportMenuItems();
    const current = menuItemFor(selectedFormat);
    (current && !current.hidden ? current : items[0])?.focus();
  }

  exportSelectBtn?.addEventListener('click', () => {
    if (exportMenu?.hidden) openExportMenu(); else closeExportMenu();
  });

  // ArrowDown/ArrowUp on the (closed) selector also opens the menu, like a
  // native <select>.
  exportSelectBtn?.addEventListener('keydown', (e) => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && exportMenu?.hidden) {
      e.preventDefault();
      openExportMenu();
    }
  });

  // Roving arrow-key navigation between the visible menu rows. Enter/Space
  // already activate rows natively (they're real <button>s); Escape is
  // handled at the document level below.
  exportMenu?.addEventListener('keydown', (e) => {
    const items = visibleExportMenuItems();
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    }
  });

  // Picking a row only updates the selection and closes the menu — it never
  // touches the real (hidden) button, so nothing fires yet.
  exportMenu?.querySelectorAll('.export-menu-item').forEach((el) => {
    el.addEventListener('click', () => {
      setSelectedFormat(el.dataset.format);
      closeExportMenu();
      // Focus would otherwise be dropped on <body> (the focused row just got
      // hidden with the menu) — hand it back to the selector button.
      exportSelectBtn?.focus();
    });
  });

  // The one and only place a picker-selected format actually fires: proxy a
  // real .click() to whichever hidden button matches the current selection.
  exportGoBtn?.addEventListener('click', () => {
    FORMAT_TO_BTN[selectedFormat]?.click();
  });

  document.addEventListener('click', (e) => {
    if (!exportMenu || exportMenu.hidden) return;
    const withinPicker = e.target.closest('.export-picker, .export-menu');
    if (!withinPicker) closeExportMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const wasOpen = exportMenu && !exportMenu.hidden;
    closeExportMenu();
    // Escape while the menu (and thus possibly a focused row) was open:
    // return focus to the selector button instead of dropping it on <body>.
    if (wasOpen) exportSelectBtn?.focus();
  });

  // ─── Export persistence (last hint + rolling history) ─────────────────────

  /**
   * Persists the most recent export as a compact hint AND prepends a full
   * entry (including content) to the rolling inkpour_history array (max 20).
   *
   * @param {string} format   - 'md', 'pdf', 'html', 'json', 'copy-md', 'copy-html', 'gist'
   * @param {object} data     - { messages, title, platform, filename }
   * @param {string} content  - the actual exported string (for re-download)
   * @param {object} extras   - optional extra fields (e.g. { gistUrl })
   */
  function saveLastExport(format, data, content = '', extras = {}) {
    const wordCount = data.messages
      .map(m => m.content.trim().split(/\s+/).filter(Boolean).length)
      .reduce((a, b) => a + b, 0);

    const record = {
      id:           Date.now().toString(),
      title:        data.title,
      platform:     data.platform,
      slug:         data.filename,
      sourceUrl:    data.sourceUrl || '',
      format,
      messageCount: data.messages.length,
      wordCount,
      exportedAt:   new Date().toISOString(),
      content,      // may be empty for PDF (handled separately via localStorage)
      ...extras,    // e.g. { gistUrl: 'https://gist.github.com/...' }
    };

    // Update last-export hint
    // storage.local is quota-limited and shared with settings: if a large
    // export doesn't fit, keep the hint without its content.
    api.storage.local.set({ inkpour_last_export: record })
      .catch(() => api.storage.local.set({ inkpour_last_export: { ...record, content: '' } }))
      .catch(err => console.warn('[Inkpour] Could not save last export:', err?.message || err));
    if (lastExportEl) {
      const fmtLabel = format.toUpperCase().replace('-', ' ');
      lastExportEl.textContent = t('popupLastExportJustNow', [data.platform, String(data.messages.length), fmtLabel]);
    }

    // Prepend to rolling history (max 20 entries)
    api.storage.local.get(['inkpour_history', 'inkpour_lifetime_stats']).then((result) => {
      const history = result?.inkpour_history ?? [];
      history.unshift(record);
      if (history.length > 20) history.splice(20);

      // Accumulate lifetime stats — survive rolling window truncation
      const prev  = result?.inkpour_lifetime_stats ?? { exports: 0, words: 0 };
      const stats = {
        exports: (prev.exports || 0) + 1,
        words:   (prev.words   || 0) + (record.wordCount || 0),
      };

      // Over quota: keep content for the 5 newest entries only, so the
      // history (and settings sharing the same storage) keeps working.
      return api.storage.local.set({ inkpour_history: history, inkpour_lifetime_stats: stats })
        .catch(() => api.storage.local.set({
          inkpour_history: history.map((h, i) => (i < 5 ? h : { ...h, content: '' })),
          inkpour_lifetime_stats: stats,
        }));
    }).catch(err => console.warn('[Inkpour] Could not save export history:', err?.message || err));

    // Also mirror the full record into the uncapped IndexedDB archive (see
    // src/exportArchive.js) so exports survive past the 20-entry rolling
    // window above. Best-effort and strictly additive: the storage.local
    // quick list stays the source the popup and History page load first, and
    // an archive failure must never break the export itself. Gated on the
    // "Keep a full local export archive" setting (default on) — `!== false`
    // so existing installs whose saved settings object predates the key keep
    // archiving without re-saving Settings.
    if (userSettings.localArchive !== false && typeof archiveAddExport === 'function') {
      archiveAddExport(record).catch(() => {});
    }

    // Fire webhook (best-effort, non-blocking)
    doWebhook(record);
  }

  /**
   * POST export metadata (and optionally content) to the configured webhook URL.
   * Runs best-effort — errors are silently swallowed so they never break the export.
   */
  function doWebhook(record) {
    const url = (userSettings.webhookUrl || '').trim();
    if (!url) return;
    if (!isSafeWebhookUrl(url)) {
      console.warn('[Inkpour] Webhook skipped — the URL must be https:// (http:// is only allowed for localhost). Configured:', url);
      return;
    }
    let payload = userSettings.webhookIncludeContent
      ? record
      : (({ content, ...rest }) => rest)(record); // omit content if not requested

    // Scrub likely secrets before the payload leaves the machine — same gate
    // the Gist/Notion uploads use. Matters most with "include content" on,
    // but the title is arbitrary page text either way.
    const scrubbed = scrubForUpload(userSettings, payload.content || '', payload.title || '');
    payload = { ...payload, title: scrubbed.title };
    if ('content' in payload) payload.content = scrubbed.body;

    fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ source: 'inkpour', ...payload }),
    })
      // Best-effort, but not silent: a rejected fetch is usually CORS (the
      // endpoint must answer the preflight, as there is no host permission
      // for arbitrary webhook hosts) and an HTTP error is the endpoint's.
      .then(res => { if (!res.ok) console.warn('[Inkpour] Webhook returned HTTP', res.status, url); })
      .catch(err => console.warn('[Inkpour] Webhook request failed (network or CORS):', err?.message || err, url));
  }

  /**
   * Compare the current extraction against history entries for the same URL.
   * If a prior export exists for this URL, show how many messages are new.
   *
   * @param {string} currentUrl   - tab.url of the active page
   * @param {number} currentCount - message count from the fresh extraction
   */
  async function checkNewMessagesSince(currentUrl, currentCount) {
    if (!newMsgsHint || !currentUrl) return;
    try {
      const result  = await api.storage.local.get('inkpour_history');
      const history = result?.inkpour_history ?? [];
      // Find the most recent entry whose sourceUrl matches the current page
      // (history is stored newest-first, see saveLastExport, so the first
      // match is the most recent prior export for this conversation).
      const prev = history.find(e => e.sourceUrl && e.sourceUrl === currentUrl);
      if (!prev || prev.messageCount >= currentCount) {
        newMsgsHint.hidden = true;
        newMsgsHint.style.display = 'none';
        hideIncrementalHint();
        return;
      }
      const diff = currentCount - prev.messageCount;
      const when = formatRelativeTime(prev.exportedAt);
      newMsgsHint.textContent = t(diff === 1 ? 'popupNewMessageOne' : 'popupNewMessageOther', [String(diff), when]);
      newMsgsHint.hidden = false;
      newMsgsHint.style.display = 'block';

      showIncrementalHint(prev, diff, when);
    } catch {
      // storage unavailable — ignore
    }
  }

  // ─── Incremental ("export new only") hint ─────────────────────────────────

  function hideIncrementalHint() {
    incrementalPrevEntry = null;
    if (!incrementalHint) return;
    incrementalHint.hidden = true;
    incrementalHint.style.display = 'none';
  }

  function showIncrementalHint(prevEntry, diff, when) {
    incrementalPrevEntry = prevEntry;
    if (!incrementalHint) return;
    const hintText = incrementalHint.querySelector('[data-role="text"]') || incrementalHint;
    hintText.textContent = t(diff === 1 ? 'popupIncrementalHintOne' : 'popupIncrementalHintOther', [String(diff), when]);
    incrementalHint.hidden = false;
    incrementalHint.style.display = 'block';
  }

  incrementalExportBtn?.addEventListener('click', async () => {
    if (!incrementalPrevEntry || !cachedData) return;
    clearStatus();
    setLoading(incrementalExportBtn, true);
    try {
      const data = cachedData;
      const newOnly = (typeof InkpourDiff !== 'undefined' ? InkpourDiff : window.InkpourDiff).sliceNewMessages(data.messages, incrementalPrevEntry.messageCount);
      if (!newOnly.length) {
        setStatus(t('popupStatusNoNewMessages'), 'warning');
        return;
      }
      const notes = getExportNotes();
      const scrubbed = applyLocalScrub(newOnly, data.title);
      const md = notesBlockMD(notes) + buildMarkdown(scrubbed.msgs, scrubbed.title, data.site, userSettings, data.sourceUrl, data.shareUrl);
      const slug = buildFilename(userSettings.filenameTemplate, data.platform, data.filename, data.sourceUrl, countWords(newOnly), newOnly.length);
      downloadFile(md, slug + '-continued.md', 'text/markdown;charset=utf-8');
      setStatus(t(newOnly.length === 1 ? 'popupSavedNewMessagesOne' : 'popupSavedNewMessagesOther', [String(newOnly.length)]), 'success');
      // Record the checkpoint against the FULL cumulative message count (not
      // just the new slice) — future incremental diffs compare against this
      // messageCount, so it must reflect the whole conversation as it stands
      // now, even though `md`/`content` here is only the incremental export.
      saveLastExport('md', data, md);
      hideIncrementalHint();
      if (newMsgsHint) { newMsgsHint.hidden = true; newMsgsHint.style.display = 'none'; }
    } catch (err) {
      setStatus(err.message, err.streaming ? 'warning' : 'error');
    } finally {
      setLoading(incrementalExportBtn, false);
    }
  });

  /**
   * Returns a human-friendly relative time string ("just now", "5m ago", "2h ago", "3d ago").
   */
  function formatRelativeTime(isoString) {
    const diff    = Date.now() - new Date(isoString).getTime();
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 1)  return t('timeJustNow');
    if (minutes < 60) return t('timeMinutesAgo', [String(minutes)]);
    const hours = Math.floor(minutes / 60);
    if (hours < 24)   return t('timeHoursAgo', [String(hours)]);
    const days  = Math.floor(hours / 24);
    return t('timeDaysAgo', [String(days)]);
  }

  // ─── Status helpers ───────────────────────────────────────────────────────

  function setStatus(message, type) {
    status.textContent = message;
    status.className   = type; // '', 'success', or 'error'
  }

  function clearStatus() {
    setStatus('', '');
  }

})();
