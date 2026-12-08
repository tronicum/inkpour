# Inkpour TODOs — scored backlog

Single consolidated backlog (merged from `planning.md`'s old Known limitations /
Next ideas + the 2026-07-17 competitive-research chat,
`planning/googlesearch-inkpour-chat.md`). Batches are sized so one AI session
can read the batch's files once and do the whole batch — pick a batch, not a
random item.

Complexity: **XS** single function, <30 min · **S** one file, well-understood,
<2 h · **M** 2–4 files or one new subsystem, a focused session · **L** touches
core extraction/build pipeline or new integration surface, multi-session ·
**XL** new packaging/distribution surface or genuinely uncertain scope.

## Batch 1 — Settings page UX (quick win; files: settings.html, settings.js)
Save button is below the fold — 4 sections / 17 fields before the single
`#saveBtn`; easy to change something and navigate away unsaved. The whole save
path is one self-contained click handler (settings.js:138–162) building one
`prefs` object → single `storage.local.set` — nothing blocks autosave.
- [x] **S** Autosave: move the click-handler body into `save()`; call from a
  `change` listener on every field; debounce ~400–500 ms on `input` for text
  fields (filenameTemplate, subfolder, webhookUrl, gistTags, githubToken). Keep
  the `#saveStatus` toast; keep the button as redundant, not load-bearing.
  Done — verified with a JSDOM smoke test (discrete fields save on `change`,
  text fields debounce, Save button flushes a pending debounce immediately).
- [x] **XS** Sticky save bar: `.save-row { position: sticky; bottom: 0; }` +
  background/top border. Do alongside autosave — it becomes the toast's home.
- [x] **S** (optional) Collapsible sections: `<details>` per `<section>`
  (4 sections, settings.html:193–392). Scannability only — doesn't fix
  "forgot to save" by itself; skip if session budget is tight.
  Done — all 5 sections (Language, Export, Direct-to-vault, Integrations,
  Advanced — one more than the original note counted, since Direct-to-vault
  landed later in Batch 6) converted from `<section><h2>` to
  `<details class="settings-section" open><summary><h2>`, all starting
  `open` so the default view is pixel-identical to before. Custom chevron
  marker (rotates on open/close) replaces the native `::marker` triangle.
  The Direct-to-vault section's existing `hidden`/`style.display` Chrome-
  only feature-detect toggle (settings.js `initVaultSection()`) is
  untouched and confirmed still correct — `hidden`/`display` and `<details
  open>` are independent concerns, verified via a quick JSDOM parse (5
  `details.settings-section` elements, correct open/hidden state each, zero
  leftover `<section>` tags). No JS or test file referenced the `<section>`
  tag name, so nothing else needed updating; full suite still 281 passed,
  0 failed.

## Batch 2 — Google AI Mode turn-duplication bug (dedicated session; src/content.js + new fixture)
- [x] **M** Extractor duplicates every turn: each exchange appears twice (once
  bled into the tail of the previous Gemini message with page furniture like
  `Show allCopiedCopyEditYou said: ...`, once as its own proper turn). Front
  matter said "20 messages" — really 10 unique turns. Also leaks "Share public
  link" / feedback-widget / related-search blocks into bodies. Likely a
  boundary issue in `extractGoogleAiModeTurnsByGeometry()`
  (src/content.js:1258): the Y-position cut between answers isn't tight enough,
  or duplicate a11y nodes both pass `isVisibleForExtraction()`. M not S: single
  function, but needs live reproduction on google.com AI Mode + a captured
  fixture + dedup logic with judgment about which copy to keep.
  Done — root-caused live via Chrome: the old code only checked each
  candidate element's top position, never its bottom, so a coarse-grained
  wrapper whose top happened to sit just inside a turn's band but whose
  bottom spilled hundreds/thousands of pixels past it got cloned whole,
  dragging in the next turn's heading + answer + "CopiedCopyEdit" chrome.
  Fixed with three checks: reject candidates whose bottom exceeds the turn
  boundary (forces the walk to drill into smaller children instead), exclude
  fragments of ANY turn heading (not just the current one), and exclude
  anything containing/contained-by the page's actual input controls (the
  follow-up textarea is always opacity:0 on this page — a styled decoy draws
  the visible placeholder — so its wrapping toolbar wasn't being excluded by
  visibility alone). Added a disclaimer-text cutoff as a safety net for the
  last turn specifically (no next heading to bound it), which also closes
  most of the "Share public link"/related-search leak. Verified live against
  a real 2-turn AI Mode conversation (google.com/search?...&udm=50) with the
  exact literal function copied from the file, then added a JSDOM regression
  fixture (`test/fixtures/google-ai-mode-geometry.html` — real getBoundingClientRect
  is mocked per-element-id since JSDOM has no layout engine) with 5 leak
  assertions; confirmed 4 of them fail against the pre-fix code and all pass
  after. Known residual: a small icon-button label inside the follow-up
  toolbar can still leak a few words if it's a *sibling* of the real
  textarea rather than an ancestor — the input-containment check only
  excludes ancestors/descendants of the actual control, not neighbor icon
  buttons that don't share a stable class name. Minor (a handful of words of
  UI-label text, not a duplicated turn); revisit only if it turns out to
  recur often.

## Batch 3 — Markdown quality (one session; src/content.js md-conversion + src/utils.js buildMarkdown + tests)
- [x] **S** Footnote continuity: `_footnotes` array resets per message
  (content.js ~line 30–38), so `[^N]` numbers restart and collide in multi-turn
  Perplexity exports. Carry a running offset across messages (or namespace
  per-message). Fully covered by JSDOM tests.
  Done — added a module-level `_footnoteOffset` that persists across every
  `htmlToMarkdown()` call within one extraction pass (reset once in
  `extractMessages()`), so both the inline `[^N]` references and the trailing
  `[^N]: url` definitions stay unique document-wide instead of every message
  restarting at 1. Added a dedicated regression test (two synthetic messages,
  each with their own citation) confirmed to fail against the pre-fix code
  and pass after.
- [x] **S** Obsidian-flavor markdown toggle: Dataview-friendly front-matter keys
  (e.g. `type: ai-chat`) layered on the existing YAML/tags support in
  `buildMarkdown()`; maybe `[[wikilink]]`s. Mechanical — the YAML block and the
  settings-toggle pattern (gistTags etc.) both already exist.
  Done, simplified — `type: ai-chat` is now always included whenever YAML
  front matter is on, no separate settings toggle. Rationale: it's a single
  harmless line useful to any Obsidian/Dataview user and not worth a new
  per-locale settings string across all 26 shipped locales (the i18n
  consistency test requires every locale file to have the exact same key
  set, so a new toggle would've meant translating strings for all of them).
  Skipped `[[wikilink]]`s — no clear, non-speculative target to link to.

## Batch 4 — Quick-win grab bag (short session; three small independent items)
- [x] **S** Context menu on supported pages only: pass `documentUrlPatterns`
  built from `supported-sites.json` when creating the parent menu item
  (background.js, the `api.contextMenus.create({ id: 'inkpour-parent', ... })`
  block starting ~line 92).
  Done, simplified — reused `api.runtime.getManifest().content_scripts[0].matches`
  directly instead of `supported-sites.json` (which turned out to be stale:
  still listed `phind.com`, missing `www.meta.ai`/`arena.ai` — same drift found
  in `SUPPORTED_HOSTS` below, fixed both while in there). Reading the manifest
  at runtime means this can't drift out of sync again — one source of truth
  instead of a second list to maintain. Only the parent menu item needs
  `documentUrlPatterns`; children are only reachable through its submenu.
- [x] **S** Streaming/auto-scroll progress: popup already shows "Extracting…"
  (popup.js:349) — the gap is the shortcut/FAB path, which shows nothing while
  auto-scroll runs. Reuse the existing `showToast` action from content.js.
  Done — all three non-popup export triggers (in-page FAB, right-click menu,
  keyboard shortcut) go through background.js sending `{action:'extract'}`
  directly to the content script with zero UI feedback; added a
  fire-and-forget `{action:'showToast', text: ...}` message right before each,
  reusing the existing `popupStatusExtracting` i18n string (already "Extracting…"
  in all 26 locales, so no new translation work needed).
- [x] **S** Lifetime stats: persist cumulative counters (exports, words,
  per-platform/format) at history-write time so stats survive the 20-entry
  rolling window; render in the history.html stats bar.
  Already done — this was fully shipped in an earlier session and just never
  got crossed off: `popup.js` `saveLastExport()` already accumulates
  `inkpour_lifetime_stats` (exports + words) on every export, and
  `history.js`'s `renderLifetimeStats()` already reads and displays it in the
  footer, wired up and i18n'd across all locales (`historyLifetimeStatsOne`/
  `historyLifetimeStatsOther`). No code changed for this item.

## Batch 4b — Bigger "you can export this" toolbar signal (Stefan's UX feedback, 2026-07)
- [x] **S** Stefan compared the existing "ON" badge to uBlock Origin/Bitwarden's
  much more noticeable toolbar badges and asked for something bigger — but
  explicitly not a number, and no click/interaction needed on supported
  pages (it should stay a passive state signal, same as today).
  Done — the native OS badge corner (`action.setBadgeText`) is fixed-size by
  the browser itself; no manifest/API setting can make its text or
  background any bigger, so that lever was a dead end. First attempt baked
  a green checkmark badge into the icon's corner — Stefan flagged (live,
  looking at the real 32px rendering) that it visibly overlapped/clipped
  the logo's arrow at that size, which is a real regression in a different
  direction (legible size fixed, but now covering the brand mark). Replaced
  with a full-icon recolor instead: `icons/icon-{16,32,48,96,128}-active.png`
  (generated via Pillow) is the *same* logo art, hue-shifted from its
  original purple/blue gradient to green (`#16a34a`'s hue, ≈142°) — nothing
  drawn on top, so the arrow/lines stay 100% intact and legible at every
  size including 16px, confirmed by inspecting a 16x nearest-neighbor
  upscale of the 16px output. Implementation: convert to HSV, shift the H
  channel to the target hue only for pixels above a saturation threshold
  (~30/255 — cleanly separates the colorful background gradient, sat.
  ~146-148, from the pure-white glyph pixels, sat. 0), leaving S/V
  untouched so the original gradient's shading/highlight pattern is
  preserved, just in green instead of purple/blue. Swapped in per-tab via
  `api.action.setIcon()` in `background.js`'s existing `updateBadge()` —
  same passive, no-click mechanism as before, just operating on the icon
  bitmap (which we fully control) instead of the OS-constrained badge
  overlay. Dropped the native `setBadgeText('ON', …)` call entirely for the
  supported case (would otherwise sit on top of the recolored icon) but
  kept an explicit `setBadgeText({text:''})` call to clear out any stale
  "ON" text a previous version of the extension may have left behind on an
  already-open tab after updating. 5 new JSDOM tests guard against this
  silently regressing: all 4 manifest icon sizes have a matching `-active`
  file referenced in `background.js`, every referenced file exists/is
  non-empty, each active variant is confirmed to actually differ from its
  default counterpart (byte comparison — catches an accidental
  copy-paste-without-editing mistake), each is a structurally valid PNG at
  its declared size (parsed the IHDR chunk directly, no dependency added),
  and the stale-badge-clearing call is still present. Also added the 4
  active icon files to the CI "required files" check
  (`.github/workflows/ci.yml`) alongside the existing icon-48/icon-96
  entries. Full suite 281→286 passed, 0 failed (unchanged by the recolor
  rework — same 5 tests, same file names, just different pixel content).
  **Real bug found and fixed after Stefan reloaded the unpacked extension
  and didn't see the green icon at all**: `updateBadge()` only ran from
  `tabs.onUpdated` (fires on navigation) and `tabs.onActivated` (fires on
  switching TO a tab) — reloading the extension itself, while an
  already-open tab was already the focused one, triggers neither, so that
  tab's icon just never got told to update. Fixed with a new
  `syncAllTabIcons()` that queries every open tab and runs the same
  `updateBadge()` on each, wired to both `runtime.onInstalled` (fires on
  install/update/every unpacked-reload) and `runtime.onStartup` (browser
  restart, restoring previously-open tabs). 2 more JSDOM tests added (288
  total, 0 failed) checking both listeners are wired and that the sync
  queries *all* tabs, not just the active one. Still **not yet verified**:
  how the green actually reads in a real Chrome/Firefox toolbar (dark vs.
  light toolbar theme, native DPI) — image generation and JSDOM-level
  checks were done in this sandbox, but there's no way to render an actual
  browser toolbar here. The corner-badge version was already caught and
  rejected this way (Stefan looking at the real rendering, not something a
  screenshot in this sandbox could have caught either), so the same live
  look is worth a second glance after reloading again with this fix.

## Batch 4c — Popup layout: split export button replaces the button grid (Stefan's UX feedback, 2026-07)
- [x] **M** Stefan flagged the popup as crowded — a screenshot showed up to
  11 buttons visible at once (MD/PDF/HTML/JSON/DOCX, Copy MD/Copy HTML/ZIP,
  Gist↑/Notion↑ once configured, Export All). Brainstormed three directions
  (overflow menu / format-selector + single button / just tighten spacing);
  Stefan picked a synthesis: a GitHub-style split button (primary face +
  caret) where the caret opens a menu holding everything else, including
  folding Gist/Notion into that same menu instead of separate always-there
  buttons. Design choices settled during the brainstorm: the primary face
  remembers the most recently used format (not a static setting), Copy MD/
  Copy HTML stay as plain menu rows (no separate copy-vs-download icon
  toggle), and the other popup sections (batch export, select-messages,
  notes) were explicitly left out of scope.
  Done — `popup.html`'s "Export as" label + three `.btn-group` rows
  (formats / copy+zip+gist+notion / Export All) replaced with a
  `.split-export` control (`#exportPrimaryBtn` + `#exportCaretBtn`) and a
  collapsible `#exportMenu`. Critically, **the menu contains the exact same
  11 button elements, same ids** (`mdBtn`, `pdfBtn`, …, `gistBtn`,
  `notionBtn`) that used to sit directly in the grid — only their
  container/CSS class changed from `.btn` grid cells to `.export-menu-item`
  rows — so every existing click handler in `popup.js` (extraction,
  vault-write branching, Gist/Notion upload, webhook firing, history
  persistence, etc.) keeps running completely unmodified. The redesign
  only adds a thin layer on top:
  - `FORMAT_TO_BTN` maps each format string to its (now-hidden-until-
    opened) button element.
  - `exportPrimaryBtn`'s click just does
    `FORMAT_TO_BTN[preferredFormat]?.click()` — a proxy dispatch to the
    real, unmodified handler.
  - Each of the 11 buttons gets one extra lightweight listener (alongside
    its pre-existing real handler — multiple listeners on one element
    don't interfere with each other) that updates `preferredFormat` and
    closes the menu; the real export logic is untouched.
  - `preferredFormat` is seeded on popup open from `inkpour_last_export`
    .format — a field `saveLastExport()` already wrote on every successful
    export, reused as-is, no new storage key needed — falling back to the
    existing "Default format" setting before anything's ever been
    exported. Nested inside the existing settings-load callback so the
    fallback value is guaranteed to be the real configured default, not
    the synchronous placeholder.
  - `setLoading()` (the one shared helper every handler already calls) got
    one additive line mirroring its disabled/spinner state onto
    `exportPrimaryBtn`, so the visible button shows progress regardless of
    whether the action was triggered via the primary face or by opening
    the menu and clicking a row directly.
  - Gist/Notion's existing show-only-when-configured gating
    (`gistBtn.hidden`/`notionBtn.hidden`) is completely unchanged — they
    just now toggle visibility of a menu row instead of a grid button.
  - Menu closes on: picking any item, clicking anywhere outside
    `.split-export`/`.export-menu`, or pressing Escape.
  - 2 new i18n keys (`popupExportMoreOptions` — the caret's tooltip;
    `popupBtnAllShort` — a short "All" label for the primary face when the
    preferred format is Export All, since its real button's full label
    "⬇ Export All (MD + DOCX + ZIP)" is too long for the compact face),
    translated to all 26 locales (25 via subagent, matching each locale's
    existing `popupBtnExportAll` tone, spot-checked + full key-set diff —
    zero mismatches). Every other menu label reuses its pre-existing i18n
    key verbatim — zero new translation work needed for those.
  - 8 new structural JSDOM tests (popup.js/popup.html aren't executed by
    this harness — same `chrome.tabs`/`chrome.runtime`-dependency reason
    background.js has none either — so these parse popup.html and grep
    popup.js's source instead): primary face/caret/menu all exist, all 11
    original buttons still exist *inside* the menu with their original
    ids, the old grid/label classes are gone, debug-mode buttons were left
    alone outside the menu, `FORMAT_TO_BTN` covers all 11 formats,
    `setLoading()` mirrors onto the primary face, the primary face proxies
    to the preferred format, and the preferred-format seeding logic is
    present. Full suite 288→296 passed, 0 failed.
  - Updated the 5 Playwright e2e tests that referenced the old grid
    directly (`#mdBtn`/`.export-label` visible-by-default assertions) to
    match the new structure, and added 5 new ones covering the menu
    open/close/pick behavior specifically. **Not run in this sandbox** —
    same Playwright Chromium-binary-download network restriction as the
    batch-export toggle test earlier; syntax-verified via `node -c` only.
    Needs a real run in CI or on Stefan's machine.
  - **Not yet verified**: actual visual/spacing rendering in a real
    browser popup (320px wide) — CSS was written to reuse existing
    variables/patterns (`.btn`'s spinner/loading convention, the existing
    accent color scheme) and reviewed for cascade-order correctness (the
    `.export-menu-item` overrides are deliberately placed after `.btn` in
    the stylesheet so they win at equal specificity — verified by parsing
    popup.html, not by rendering it), but there's no way to screenshot a
    real popup in this sandbox. Please take a look after reloading.

## Batch 4d — Popup export picker rework (real usage feedback on Batch 4c, 2026-07)
- [x] **M** Stefan reloaded the split-button popup from Batch 4c and reported
  real usage feedback: the design felt "puristic"/unintuitive; Copy MD and
  ZIP were his two most-used actions and got buried in the collapsed menu
  when they used to be one click away; and, most importantly, picking a
  format in the menu fired the real export/upload *instantly* — no chance
  to reconsider, which he flagged as a real risk for the Gist/Notion upload
  case in particular ("this automagic export might annoy people if they
  just selected something and it fires without any chance to abort").
  Also floated, not yet scoped/built: a Settings option letting each user
  choose which 1-2 formats act as their own quick-access default(s) (e.g.
  "MD+PDF" vs "MD+DOCX") — flagged below as a good follow-up, deliberately
  not bundled into this pass.
  Done — reworked the picker into two decoupled pieces:
  - **Quick-actions row** (`#copyBtn`, `#zipBtn`): Copy MD and ZIP moved
    back out of the menu into their own always-visible, directly-clickable
    buttons — ordinary one-click actions, unchanged handlers, matching how
    they worked before Batch 4c.
  - **Picker + Export button** (`#exportSelectBtn` + `#exportGoBtn`) for
    everything else (MD/PDF/HTML/JSON/DOCX/Copy HTML/Export All/Gist/
    Notion): clicking a row in `#exportMenu` now only calls
    `setSelectedFormat()` — updates the selector's label and the row's
    `.selected` highlight — and does **not** touch the real button at all.
    The real export/copy/upload logic still lives, byte-for-byte
    unchanged, in the original `mdBtn`/`pdfBtn`/…/`gistBtn`/`notionBtn`
    elements, just relocated into a permanently-`hidden` container
    (`#realExportActions`) so they can no longer be reached by a direct
    user click — the *only* thing that ever fires one now is
    `exportGoBtn`'s click handler, which proxies `FORMAT_TO_BTN
    [selectedFormat]?.click()`. This is a stronger decoupling than "add an
    extra listener" (Batch 4c's approach): the menu rows are brand-new
    inert elements (`data-format` attribute only, no shared ids with the
    real buttons), so there's no event-ordering subtlety to reason about —
    a menu-row click structurally cannot reach a real handler.
  - Gist/Notion's show-only-when-configured gating moved from
    `gistBtn.hidden`/`notionBtn.hidden` (now moot — those live inside the
    unconditionally-hidden `#realExportActions`) to the new menu stand-ins
    `#gistMenuOption`/`#notionMenuOption`.
  - Selection seeding logic unchanged in spirit (still reads
    `inkpour_last_export.format`, falls back to Settings' default format)
    but now falls back further to a hardcoded `'md'` if the last-used
    format was `copy-md` or `zip` — formats no longer in `FORMAT_TO_BTN`
    since they're quick buttons, not picker options.
  - 1 new i18n key (`popupExportGoBtn`, "Export" — the button's label),
    translated to all 26 locales (25 via subagent, verified via full
    key-set diff + JSON validity check on all 25 files). Reused
    `popupBtnAllShort` as-is for the picker's "All" label, same as before.
  - Rewrote the JSDOM structural suite (now "Popup export picker
    (structure)") to match: real buttons live hidden inside
    `#realExportActions`; Copy MD/ZIP are visible outside both the menu
    and that hidden container; menu rows are inert and share no ids with
    the real buttons; `FORMAT_TO_BTN` explicitly excludes `copy-md`/`zip`;
    picking a menu row calls `setSelectedFormat()` and never `.click()`;
    only `exportGoBtn`'s handler proxies to the real button. Full suite:
    300 passed, 0 failed.
  - Rewrote/added Playwright e2e coverage to match (still **not run in
    this sandbox** — Playwright Chromium download blocked, same as every
    prior e2e change this project; `node -c` syntax-checked only): quick
    buttons + picker visible by default, real buttons hidden, menu opens
    with correctly-labelled rows and hidden Gist/Notion rows, picking a
    row updates the label/closes the menu *without* changing `#status`,
    and a separate test confirms clicking Export afterward is what
    actually fires the (now-erroring, blank-context) real action.
  - **Not yet built, follow-up idea**: a Settings-page option for
    configurable quick-access formats (which 1-2 formats besides Copy MD/
    ZIP get their own always-visible button, per-user). Needs its own
    design pass — how many slots, which formats are eligible, UI for
    picking them, migration for existing installs — deliberately left out
    of this pass rather than bolted on.
  - **Not yet verified**: real browser rendering of the new layout (quick
    row + picker + Export button stacked), same sandbox limitation as
    Batch 4c. Please take a look after reloading.
- [x] **XS** Follow-up from live screenshot review: "copy md vs copy html
  via dropdown also feels very counter intuitive" — Copy MD sat as an
  always-visible quick button while Copy HTML was buried in the menu under
  an unrelated "copy" grouping, with no visible reason for the split.
  Considered dropping Copy HTML outright (Stefan's initial reaction — "why
  would you want this for html? maybe even drop it as it exists as a file
  anyway") but he asked to keep it, reframed as the clipboard alternative
  to the HTML *file* export ("export to clipboard sounds pretty self
  explaining").
  Done — moved the `copy-html` row in `#exportMenu` to sit directly under
  the `html` row (no longer separated from it by the old copy-cluster
  divider), gave it a `.sub-item` CSS treatment (indented, slightly
  smaller/muted) so it visually reads as "HTML, plus its clipboard
  variant" rather than an unrelated peer action, and renamed the label
  from "Copy HTML" to "Copy to clipboard" (same `popupBtnCopyHtml` i18n
  key, just a new message — no new key needed). Translated the new wording
  to all 26 locales (25 via subagent, full-suite + JSON-validity checked).
  Copy MD's quick-button position is unchanged — it already reads clearly
  on its own. Full suite still 300 passed, 0 failed (no test hardcoded the
  old label or menu ordering, so nothing needed rewriting there).
- [x] **S** Two more rounds of feedback on the same screenshot: the export
  selector's caret was "tiny, hard to understand how to un-dropdown it",
  and singling out "Copy to clipboard" with destination wording made the
  *other* rows' silent destination (a downloaded file, or an upload) feel
  unexplained by contrast — "not really clear where the exports goes for
  the other formats". Brainstormed icon-only vs. label-everything vs.
  revert-the-one-row; Stefan picked a symbol/icon language matching what
  Gist/Notion's "↑" already implied, plus explicitly asked to make it
  future-proof: icons as separate elements, not baked into translated
  strings, so a future wording change never again means touching 26
  locale files just to move a symbol around.
  Done:
  - Selector caret: bigger (10px → 15px) and now rotates 180° when the
    menu is open (`.export-select-btn[aria-expanded="true"]
    .export-select-caret`), so the same glyph visibly signals both "open"
    and "click to close".
  - Added a small non-translated inline SVG icon to every quick button and
    every menu row: a download-arrow-into-a-tray icon for anything saved
    as a file (MD/PDF/HTML/JSON/DOCX/Export All/ZIP), a two-squares copy
    icon for anything clipboard-bound (Copy MD, HTML's "Copy" sub-item),
    and an upload-arrow-out-of-a-tray icon for anything sent to an
    external service (Gist, Notion). These are plain `<svg>` markup in
    popup.html, entirely outside any `data-i18n` span — no locale file
    references them at all.
  - Because the icons now carry the destination meaning, stripped the
    symbols that used to be baked into the *translated* strings
    themselves: `popupBtnExportAll` lost its leading "⬇ ", `popupBtnGist`/
    `popupBtnNotion` lost their trailing " ↑", and `popupBtnCopyHtml`
    shortened from "Copy to clipboard" (this session's earlier fix) down
    to just "Copy" — the copy icon now says what the wording used to say.
    Also fixed `settingsNotionTokenDesc`'s description text, which quoted
    the old "Notion ↑" button name.
  - All 5 changed keys' values re-translated across all 26 locales (25 via
    subagent, verified: full suite passes, no leftover ⬇/↑ characters in
    any of the 4 button-label keys via grep, spot-checked JSON validity).
  - Full suite: 300 passed, 0 failed. Same sandbox caveat as always for
    the actual rendered look — please take a look after reloading.

## Batch 5 — Notion export (dedicated session; background.js + settings.html/.js + popup.js)
- [x] **M → implemented, pending live test** BYO integration token + target
  page ID in settings, client-side `fetch` to the Notion API. Verified live
  against Notion's real docs this session (developers.notion.com/reference/
  patch-block-children + .../reference/block, 2026-07) — the endpoint is
  `PATCH https://api.notion.com/v1/blocks/{block_id}/children` with headers
  `Authorization: Bearer <token>` + `Notion-Version: 2026-03-11`, body
  `{ children: [...] }`, capped at 100 block objects per request (confirmed:
  "There is a limit of 100 block children that can be appended by a single
  API request"). Block shapes for paragraph/heading_1-3/code (language
  enum, confirmed values include "plain text" with a literal space)/quote/
  bulleted_list_item/numbered_list_item all confirmed against the live docs.
  Followed the popup.js `gistBtn` shape (popup.js:872–930) rather than
  background.js's `doGistUpload`, per the batch note's own primary
  recommendation: new `notionBtn` in popup.html/popup.js builds markdown →
  scrubs secrets via `redactSecrets()` (added `src/redact.js` to popup.html's
  script tags, which it wasn't loading before) → PATCHes in ≤100-block
  batches → opens the page (URL built from the configured page ID — Notion's
  append response has no `html_url` equivalent) → toast, mirroring
  `saveLastExport()` conventions (added a `'notion'` format alongside
  `'gist'` in history.js/history.html for parity). `markdownToNotionBlocks()`
  + `batchNotionBlocks()` added as pure functions in src/utils.js — v1 scope
  exactly as sized: paragraphs, heading_1/2/3 (h4-h6 clamp down), fenced code
  with language-alias mapping, blockquotes, flat (non-nested) bulleted/
  numbered lists, plus "---" → divider and YAML front matter → a single
  preserved `yaml` code block. Known v1 limitations (by design, matching the
  original scope note): nested lists flatten to top-level items, tables are
  not attempted, and inline formatting (**bold**, links, etc.) is kept as
  literal markdown text rather than converted to Notion rich-text
  annotations — full fidelity there was explicitly out of scope for v1.
  Settings gained `notionToken` (password field, same plaintext-storage
  fineprint as the GitHub token field, plus a note that the token must be
  connected to the target page via Notion's page ••• → Connections menu or
  every upload 404s) and `notionPageId`, both free-text/debounced-autosave
  per settings.js's existing pattern; background.js needed no changes since
  Notion, unlike Gist, doesn't have a background.js/context-menu path — only
  the popup button. 16 new JSDOM tests added (paragraphs, each heading
  level, code+language incl. alias mapping and fallback, quotes, flat
  ordered/unordered lists, dividers, YAML front matter, a full
  buildMarkdown() round-trip, and the ≤100-block batching logic including
  exact-100/250-split/empty/custom-size cases) — full suite 243→259 passed,
  0 failed, before and after. All 26 locale files updated with real
  (non-English-stub) translations for the 14 new i18n keys, verified with
  identical key sets across all locales. **Not yet verified**: the actual
  `fetch()` PATCH call end-to-end against a real Notion workspace — no live
  integration token was available in this sandbox. Needs Stefan's real
  Notion token before this can be marked fully done (flagged, as
  anticipated by the original note).
- [x] **S → v1 limitations lifted 2026-12** Inline markdown now converts to
  real rich-text annotations (bold/italic/strikethrough/code) and links
  (http/https/mailto only; anything else stays readable text so Notion
  doesn't reject the request), footnote refs read as "[N]"; nested lists
  become `children` (capped at Notion's two nesting levels per request,
  ≤100 children per parent); GFM tables become `table` blocks (split every
  99 body rows or ~100KB, header repeated). Over-long text continues in
  follow-on blocks instead of being truncated. `batchNotionBlocks()` now
  keeps each request ≤1000 blocks (counting nested children) and ≤450KB of
  JSON (cap is 500KB). Limits re-checked against
  developers.notion.com request-limits + patch-block-children. Still **not
  verified against a real Notion workspace** — same caveat as above.

## Batch 6 — Direct-to-vault saving via File System Access API (dedicated session)
- [x] **M → implemented, pending live click-through test** `showDirectoryPicker()`
  from Settings (settings.html/.js — the "page context, real user gesture"
  location the original note called for; content scripts on arbitrary
  third-party chat pages never touch this), persisting the
  `FileSystemDirectoryHandle` via a new dedicated IndexedDB helper
  (`src/vaultHandle.js`, database `inkpour-vault`), with a synchronous
  `queryPermission`/`requestPermission({mode:'readwrite'})` re-request right
  at the top of every write-triggering click handler — before any other
  `await` — so it never gets stranded outside the click's transient user
  activation. Chrome-only, as scoped: feature-detected once via
  `'showDirectoryPicker' in window`; when false (Firefox/Safari) the entire
  new Settings section is `hidden` (not just disabled), so those browsers see
  and get exactly the same Export section as before this feature existed —
  the existing `obsidianVault` free-text Downloads-subfolder field is
  untouched and still the only option there, additive not replaced.
  Settings gained a "Direct-to-vault (Chrome only)" section: a "Choose vault
  folder…" button (requests `mode:'readwrite'` up front so there's nothing
  left to request right after picking), a folder-name display, a "Forget
  folder" button (`clearVaultHandle()`), and a "Write exports directly to
  this folder" checkbox that stays hidden until a folder has actually been
  chosen — mirrors every other setting's autosave-on-`change` pattern, plus a
  new `writeToVault` field in settings.js's `DEFAULTS`/load/`save()` (all
  three, same as every other persisted setting). popup.js's `mdBtn`, `docxBtn`,
  and `zipBtn` handlers (chose these three — direct file-producing buttons —
  over `jsonBtn`/`htmlBtn`, out of scope for v1) each resolve the vault handle
  and re-check its permission as literally the first thing in the click
  handler via a shared `resolveVaultHandleForWrite()`, before `extractFromPage()`
  (a message round-trip to the content script) can consume the gesture; when
  a handle is granted, `getFileHandle(name,{create:true})` →
  `createWritable()` → `.write()` → `.close()` (`writeFileToVault()` in
  `src/vaultHandle.js`) runs *instead of* the existing
  Blob-URL-download/`chrome.downloads.download()` path for that button, never
  both — on any failure (denied permission, missing/stale handle, quota,
  whatever) a distinct toast (`popupVaultWriteFailed`/`popupVaultPermissionDenied`)
  is shown and the handler returns immediately, deliberately not falling
  through to a Downloads write the user wasn't told about. 14 new i18n keys
  (8 settings-page strings, 3 popup status/error strings, 1 section header,
  plus 2 with `$1` placeholders) added with real (non-English-stub)
  translations to all 26 locale files, verified with identical key sets
  across all of them. 8 new JSDOM tests added for `src/vaultHandle.js`: the
  IndexedDB round-trip (get/set/clear, overwrite-on-reuse) via the
  `fake-indexeddb` dev dependency (added — JSDOM has no real IndexedDB at
  all), and the permission-decision logic factored out as pure/duck-typed
  functions (`shouldRequestPermission()`, `ensureReadWritePermission()`) so
  they're testable without a real `FileSystemHandle` object — full suite
  259→267 passed, 0 failed, before and after. **Known hard limit, not
  skipped out of laziness**: `showDirectoryPicker()` and real
  `FileSystemDirectoryHandle`/`FileSystemFileHandle` objects do not exist in
  JSDOM/Node and cannot be meaningfully polyfilled, so the actual
  `writeFileToVault()` call chain and the real native folder-picker dialog
  are NOT exercised by any automated test here — only a human clicking
  through Chrome for real (pick a folder, toggle the checkbox, export MD/DOCX/
  ZIP, restart the browser and confirm the permission-reprompt path, deny
  permission and confirm the error toast) can verify that end-to-end. Needs
  that live click-through before this is marked fully done. Did not touch
  Gist/webhook code, and specifically did not touch any Notion-related lines
  in settings.html/settings.js/popup.js (verified via `git diff` — the batch
  landed immediately before this one on `main`).

## Batch 7 — New extraction surfaces (needs live logged-in pages — Stefan's browser; flag before starting)
- [x] **L → smaller than scoped, fixed** ChatGPT Canvas export — investigated
  live 2026-07 against a real logged-in ChatGPT account, both Canvas variants:
  - **Code canvas** (asked ChatGPT to "open canvas and write a python script"):
    turned out NOT to need the non-linear side-panel handling the original
    note assumed. The code renders via a CodeMirror editor (`.cm-editor`/
    `.cm-content`) nested inside the SAME `<pre>` that's already a normal
    direct child of the turn's `.markdown` div — no separate panel, no new
    turn-enumeration logic needed. The existing `case 'pre':` handler in
    `convertNode()` already extracts CLEAN code (its `querySelector('code')`
    happens to reach straight through the CodeMirror markup), so there was no
    "PythonRun" toolbar-text leakage as initially suspected from a raw
    `textContent` check — that was a red herring from comparing the wrong
    thing (plain DOM `textContent` vs. what `htmlToMarkdown()` actually
    produces). The one real, confirmed gap: none of the three existing
    language-detection heuristics (class, sibling span, hljs) find anything
    for Canvas blocks, because the language name ("Python") sits as plain text
    in a `.sticky` toolbar header alongside Copy/Run `<button>`s inside the
    same `<pre>` — so every Canvas code export shipped with no language tag on
    the fence. Fixed with a 4th heuristic, scoped to only fire when a
    CodeMirror editor is actually present (`.cm-editor`/`.cm-content`/
    `#code-block-viewer`) so it can't misfire on some other platform's
    unrelated `.sticky` element: find the toolbar's non-button text label and
    use it as the language. 4 new JSDOM tests added (language tag applied,
    code stays clean, existing language-class path unaffected, false-positive
    guard for an unrelated `.sticky` pre with no CodeMirror editor) — all 4
    confirmed to fail pre-fix (missing language tag) and pass post-fix; full
    suite 267→271 passed, 0 failed, before and after.
  - **Text/document canvas** (asked ChatGPT to "open a text canvas document
    and write a note about coffee"): could NOT be verified — on this Free-plan
    account, the model's canvas tool call itself misfired and leaked as raw
    JSON text directly into the chat bubble (`{"name":"...","type":"document",
    "content":"..."}`) instead of opening a real canvas UI. This looks like a
    ChatGPT-side degradation (possibly free-tier/model-specific), not
    something to build extraction around — a real text-canvas document was
    never actually observed. Needs a retry (ideally on a paid plan) before
    concluding anything about that variant's DOM.
- [ ] **L → investigated live, still L, not implemented** Claude Artifacts —
  investigated live 2026-07 against a real logged-in Claude account, creating
  two artifacts (Python + JS) in one conversation. Unlike ChatGPT Canvas, this
  one really does need the multi-session/side-panel handling the original
  note assumed — confirmed structure:
  - Each artifact shows as a small preview card in the chat column
    (`.artifact-block-cell`, matched 2/2 as expected) with just a title +
    filetype badge (e.g. "Reverse string · PY") — **no code inside it at all**.
    This is exactly why the CURRENT `artifactSuffix` logic in `extractClaude()`
    (`clone.querySelectorAll('.artifact-block-cell, [class*="artifact-block"]')`
    then `artEl.querySelector('code, pre, .cm-content, ...')`) silently
    extracts nothing today — that querySelector has nothing to find inside the
    card. Confirmed live: Claude Artifacts exports currently ship with ZERO
    artifact content, only whatever prose summary the model writes alongside
    the card (e.g. "Here's a simple script that reverses a string...").
  - The actual code lives in a completely separate right-side panel, anchored
    by a distinctive, likely-stable id: `#wiggle-file-content` (confirmed
    outside any `[data-testid="user-message"]`/`[data-testid="assistant-message"]`
    turn — `.closest()` on those returns nothing). Its `textContent` is clean
    code but each line is prefixed with a line-number gutter baked into the
    same text flow (`"  1 def reverse_string(s: str) -> str:\n  2     return..."`)
    — needs a per-line strip (e.g. `/^\s*\d+\s?/` per line) before use.
  - **Only one artifact's content is ever mounted in the DOM at a time** —
    confirmed with 2 real artifacts open in one conversation: `.artifact-block-cell`
    count was 2, but `#wiggle-file-content` count stayed 1, showing whichever
    artifact was created/opened most recently. Getting ALL artifacts in a
    multi-artifact conversation requires clicking each preview card in turn,
    reading the panel after each click, same click-through requirement found
    for NotebookLM citations — but proportionally far less disruptive here
    (a conversation typically has a handful of artifacts, not up to 192).
  - **Real implementation gotcha confirmed live**: a bare `cardEl.click()` via
    injected JS did NOT swap the panel (tried it, panel didn't change) — only
    a genuine synthetic mouse click (dispatched via the browser's real input
    pipeline, not the DOM `.click()` method) actually triggered the swap.
    A real fix will need to dispatch a proper `MouseEvent` sequence
    (mousedown/mouseup/click, `bubbles: true`) rather than `el.click()`.
  - Not attempted as a fix this session: this needs (a) the synthetic-click
    mechanism above validated more rigorously, (b) correctly associating each
    extracted artifact's content back to the message/turn that created it
    (the panel is conversation-wide, not turn-scoped, so this needs tracking
    which card belongs to which turn), and (c) testing across Claude's other
    artifact types (React components, HTML, SVG, Mermaid, plain markdown) —
    which likely render very differently inside `#wiggle-file-content` than
    the plain-code case tested here. Genuinely multi-session work, matching
    the original L estimate — unlike Canvas, this one didn't shrink.
  - **Synthetic-click mechanism — conclusively ruled out 2026-07, downgrading
    this item's viability**: re-tested live against the same 2-artifact
    conversation with a much more thorough synthetic sequence than a bare
    `.click()` — `pointerdown` → `mousedown` → `pointerup` → `mouseup` →
    `click`, all `bubbles:true, cancelable:true`, with real `clientX/clientY`
    coordinates from the card's actual `getBoundingClientRect()` (i.e.
    everything a real click event carries, not just a bare `.click()` call).
    Confirmed via before/after `#wiggle-file-content` text comparison: still
    NO swap. Only a genuinely OS-level input event (dispatched through
    Chrome's real input pipeline, e.g. what the `computer`/CDP tool used in
    the original investigation, or equivalently `chrome.debugger`'s
    `Input.dispatchMouseEvent`) triggers it. This means the gap isn't "using
    the wrong DOM event type" as first hoped — it's that Claude's frontend
    (likely a Radix/shadcn-style component checking real pointer capture or
    `event.isTrusted`) rejects any JS-dispatched event regardless of how
    complete the sequence is. A content script has no way to produce a
    trusted input event; the only extension-side mechanism that can is the
    `chrome.debugger` API, which requires the `debugger` permission — a
    heavy, scary ask (Chrome shows a persistent "Inkpour is debugging this
    browser" banner the whole time it's attached) for what should be a
    read-only export feature, and a plausible Chrome Web Store review
    friction point. Each artifact card also has its own "Download" button
    (confirmed present, not clicked live to avoid triggering a real file
    save on Stefan's machine) that likely goes through the same
    click-handler gating, so it's probably not a viable synthetic-click
    workaround either — not tested further given the download side effect.
    **Recommendation: don't pursue the click-through approach further.**
    Either accept the current zero-content-artifact limitation as a known
    gap (document it plainly for users instead), or revisit only if a
    non-click extraction path turns up (e.g. Claude ships a stable
    public/internal API for artifact content, or a future DOM version
    embeds all artifacts' content up front instead of swapping one panel).
    Downgrading from "L, not implemented" to effectively blocked pending a
    non-click approach — not purely a matter of more engineering time.
- [x] **M → investigated, not implemented** NotebookLM inline source citations —
  investigated live 2026-07 against a real 54-source notebook. `extractCitations()`
  already pulls the correct citation numbers from `button.citation-marker`
  elements (192 found on a real page); the gap was resolving number → actual
  source name. Checked every static-DOM angle first: `aria-label`, `title`,
  `dialoglabel`, `triggerdescription`, `aria-describedby` target, and `jslog`
  all carry generic/no source-identifying data. Tested the hypothesis that
  citation numbers map 1:1 to the left-sidebar "Quellen" list's DOM order
  (`.source-title`, 54 items) — falsified: clicking citation marker "1" opened
  a source titled "README.md" that isn't even in that 54-item list (which is
  entirely different, unrelated content). So citation numbers reference some
  internal NotebookLM index, not the visible sidebar order — no static mapping
  exists. The only way to resolve a name is to click the marker open, which
  (a) requires one click+wait per unique citation (up to 192 on a large
  notebook), (b) visibly changes the left sidebar/source-viewer panel the user
  currently has open — a real side effect for what should be a read-only
  export — and (c) is timing-dependent (real Angular CDK overlay, not
  synchronous). Given the cost/disruption, decided against implementing
  click-through resolution. Current bare `[N]` output is left as-is: it's
  honest (matches the number the user sees in NotebookLM's own UI) and
  non-disruptive. Not pursuing further unless a cheaper resolution path turns up.
- [ ] **M** AI Studio hardening: edit-mode clicks misfire on complex prompts;
  needs live sessions to reproduce, then defensive rewrite of the async
  edit-mode flow.
- [x] **XS** Verify temporary/incognito chats export cleanly — confirmed live
  2026-07 on ChatGPT's Temporary Chat (`chatgpt.com/?temporary-chat=true`):
  `[data-message-author-role]` finds both turns with correct roles and full
  text, identical to a normal chat's DOM, and `location.hostname` still
  resolves to `chatgpt.com` so `detectSite()` routes normally. No code needed.
  Passed — see README claim added under Non-code below.

## Batch 8 — Batch export (multi-session; design-first)
- [ ] **L** Pick multiple conversations from a platform's history sidebar → one
  ZIP. Everything today is single-active-tab (popup.js eager extraction;
  "Export All" at popup.js:764 is formats-not-conversations), so this needs a
  new orchestration layer. Start with ChatGPT + Claude only.

  **Goal, precisely stated:** this is retroactive — you open a platform's own
  history sidebar, tick several *past* conversations there, and get one ZIP.
  It is not about exporting multiple currently-open tabs.

  **Critical constraint (must not regress):** a history sidebar with multiple
  past conversations only exists when logged in. Inkpour's core function —
  exporting the one conversation on screen right now — works fine logged out
  (verified live for ChatGPT's Temporary Chat, Batch 7 XS above). Batch export
  must be a strictly additive layer on top of that: if there's no history
  sidebar / the platform looks logged out, the batch-export entry point simply
  doesn't appear (or no-ops) — it must never gate, wrap, or otherwise risk
  breaking the existing single-conversation extraction path, which has to keep
  working identically whether or not the user is logged in.

  **Chosen mechanism: sequential background tab automation** (over same-tab
  navigation, which would hijack the user's active tab for the whole run and
  can't be interrupted or later parallelized). Tradeoff accepted: hidden tabs
  will briefly flash open/close in the tab bar.

  **Orchestration sketch (background.js, new):**
  1. Entry point (new popup.js section, following the existing "Export All"
     checkbox-list convention at popup.js:764) reads the *current* tab's
     history sidebar via a new content-script message that returns
     `{title, url}` pairs — this is also the natural logged-in feature-detect
     point: if the sidebar query finds nothing, don't show the entry point.
  2. User ticks N conversations from that list.
  3. On "Start batch export", background.js iterates the selected URLs
     **sequentially** (not parallel — avoids overwhelming per-platform
     lazy-load/scroll behavior and looks less bot-like than bursty parallel
     tab creation):
     a. `chrome.tabs.create({url, active:false})`
     b. wait for the content script to be ready, then send `{action:'extract'}`
        — identical to the three existing non-popup trigger paths — reusing
        the existing `showToast` for progress ("Exporting 3 of 12…")
     c. collect `{title, markdown}` from the response
     d. `chrome.tabs.remove(tabId)`
     e. small delay before the next tab (don't hammer the site)
  4. Aggregate through the **existing** `buildZip()` (already used by "Export
     All" formats) — one file per conversation, named via the existing
     `buildFilename()` template.
  5. Errors are per-conversation, not fatal to the run: a tab that fails to
     load or returns empty extraction is skipped and counted in a final
     "N succeeded, M skipped" summary toast.

  **ChatGPT sidebar selectors — confirmed live 2026-07** (Claude still
  unverified, no logged-in Claude tab was available this session):
  `a[href^="/c/"]` reliably finds every conversation link, each wrapped in
  `<li class="list-none">` and carrying a `data-sidebarItem` attribute — a
  stable marker that isn't part of a generated/obfuscated class name, so it's
  a solid extraction anchor. `aria-label` matches the link's visible title
  text exactly (redundant with `textContent`, but a good fallback if the link
  ever gets an icon/nested-span structure that muddies `textContent`). The
  `href` gives the conversation's `/c/<uuid>` path directly — exactly the
  `{title, url}` pair the orchestration sketch above needs. The scrollable
  container is the `<nav>` with `overflow-y: auto/scroll` where
  `scrollHeight > clientHeight` (class name includes `scrollport`, but that's
  not guaranteed stable — detect by computed style + scroll dimensions instead
  of hardcoding the class). **Lazy-load behavior — confirmed live via
  bulk-create test 2026-07**: an earlier test that set `nav.scrollTop =
  nav.scrollHeight` as an instant jump reached the correct max scroll position
  but triggered ZERO additional loading, which was wrongly read as "nothing
  more to load." Bulk-creating extra test conversations and retrying showed
  the real mechanism: a loop of small incremental `scrollTop += 40-60` steps,
  each followed by `nav.dispatchEvent(new Event('scroll', {bubbles:true}))`
  and a short (150-300ms) wait, DOES trigger real lazy-loading — count jumped
  28 → 56, then stabilized exactly at `scrollTop === scrollHeight -
  clientHeight` (true max) with no further growth. This means the lazy-load
  trigger is very likely an IntersectionObserver-style sentinel that only
  fires on genuine progressive scroll events, not an instant `scrollTop`
  assignment. **Implementation implication for Batch 8 orchestration code**:
  the background-tab scroll-to-load-more step must simulate real incremental
  scrolling (small steps + dispatched scroll events + waits between them),
  not a single jump to max scrollTop, or it will silently under-collect
  conversations on accounts with more history than fits in the initial page.

  **Claude sidebar selectors — confirmed live 2026-07**: `a[href^="/chat/"]`
  reliably finds every conversation link. Unlike ChatGPT, the visible/`textContent`
  title is DOUBLED (e.g. `"Debugging old Raspberry Pi firmwareDebugging old
  Raspberry Pi firmware"`) — confirmed why: each link contains both a
  `.sr-only` span (screen-reader-only, full clean title) and a sibling
  `aria-hidden="true"` `.block.truncate` span (the visually-truncated display
  copy) with the same text, so naive `textContent` concatenates both. Use
  `link.querySelector('.sr-only')?.textContent` for a clean single-instance
  title instead. More importantly: Claude has a dedicated, separate
  **`/recents` page** ("Chats" in the sidebar nav) with a full searchable/
  filterable list, distinct from the abbreviated sidebar preview — it even
  ships its own native "Select chats" multi-select button already, and is a
  much better enumeration target for Batch 8 than scraping the sidebar
  (search, filter-by, and timestamps are all already there for free). Same
  lazy-load caveat as ChatGPT: this account only has 7 conversations total, so
  no pagination could be observed either way.
  - Realistic per-tab load timeout per platform (chatgpt/gemini/aistudio are
    already known to be slow lazy-loaders from the streaming-toast work).
  - How many conversations per run before it risks looking bot-like or
    tripping a platform rate limit — no data yet, needs real-account testing.

  Spend the first coding session on the sidebar-enumeration spike (step 1
  above) against a real logged-in account, not on the full orchestration.

  **Step 1 spike — implemented and verified live 2026-07**: added
  `getConversationList()` to `src/content.js` (right after `detectSite()`)
  plus a new `{action:'getConversationList'}` message handler, returning
  `{conversations: [{title, url}]}`. Encodes exactly the selectors confirmed
  above (ChatGPT: `a[href^="/c/"]`, title from `aria-label`; Claude:
  `a[href^="/chat/"]`, title from `.sr-only`), de-duplicated by resolved
  absolute URL. Returns `[]` (not an error) for any unsupported/logged-out
  page — this is the feature's natural feature-detect point, so popup.js's
  future entry point can just check `conversations.length` to decide whether
  to show the batch-export UI at all, never gating the existing
  single-conversation extraction path. Exposed via the existing test-hook
  pattern (`window.__inkpourGetConversationList`, gated on
  `window.__inkpourTestHostname`, same as `__inkpourHtmlToMarkdown`). 7 new
  JSDOM tests added (ChatGPT: finds every unique link, title from
  aria-label, absolute-URL resolution, de-dup of a same-href double DOM
  entry; Claude: finds every link, `.sr-only`-based de-doubled title;
  unsupported platform: returns `[]` without throwing) — full suite
  271→278 passed, 0 failed. **Live-verified against the real open
  ChatGPT/Claude tabs from this session's earlier cleanup work**: re-ran the
  equivalent selector logic directly in both tabs via injected JS — ChatGPT
  returned the correct 28 conversations (back to baseline post-cleanup) with
  clean titles and correct `/c/<uuid>` paths; Claude returned 8 conversations
  with correctly de-doubled titles (e.g. "Debugging old Raspberry Pi
  firmware", not the doubled textContent). Not yet done: the popup.js picker
  UI and the background.js tab-cycling orchestration itself (steps 2-5 of
  the sketch above) — this session only covered step 1 as scoped.

  **Steps 2-5 — implemented 2026-07, pending live test (same status as
  Batch 5/6 when they landed)**:
  - `popup.html`/`popup.js`: a new "Batch export past conversations…" toggle
    (styled/behaving exactly like the existing "Select messages" toggle)
    appears only when `getConversationList()` returns a non-empty list for
    the current tab — `initBatchExport()` queries it once at popup open,
    alongside the existing `runPeek()`, and simply does nothing (stays
    silent, toggle stays `hidden`) on any page where it's empty. Ticking
    conversations and clicking "Export selected as ZIP" sends
    `{action:'startBatchExport', conversations, originTabId}` to
    background.js and shows the returned `{succeeded, skipped}` summary.
  - `background.js`: new `runBatchExport()` — the actual sequential
    background-tab loop, living entirely in the service worker so it
    survives the popup closing (this was the whole reason the design sketch
    chose background-tab automation over hijacking the active tab). Per
    conversation: `tabs.create({active:false})` → `waitForTabLoad()` (new
    helper, 20s timeout) → a fixed 1.5s settle delay → `{action:'extract'}`
    with a 15s race-timeout → on success, `buildMarkdown()` + `buildFilename()`
    (both already `importScripts`-loaded here, same as every other
    background.js export path) into one `.md` file per conversation, with a
    `-2`/`-3` suffix if two conversations resolve to the same filename →
    `tabs.remove()` in a `finally`, then an 800ms pause before the next tab.
    Failures are caught per-conversation (counted as skipped, never abort
    the run — matches the original "errors are per-conversation, not fatal"
    design). All conversations' `.md` files are aggregated into one ZIP via
    the existing `buildZip()` and downloaded via the existing
    `safeDownload()`/`withSubfolder()` helpers, named
    `inkpour-batch-<YYYY-MM-DD>.zip`. Progress and the final summary are
    sent as toasts to the *originating* tab (`originTabId`, captured by
    popup.js before sending the message) via the existing `showToast`
    content-script action — reused exactly as-is, no new toast mechanism.
  - 9 new i18n keys (`popupBatchExportToggle`/`StartBtnTitle`/`StartBtn`/
    `Count`/`NoneSelected`/`Starting`/`Progress`/`Done`/`Failed`), added with
    real (non-stub) translations to all 26 locales — 25 done by parallel
    subagents, then spot-checked directly (`de`/`ar` samples) plus a full
    programmatic key-set diff against `en/messages.json` across all 26
    files (zero mismatches). Full suite 281 passed, 0 failed throughout
    (content.js's own 7 Batch-8 tests from the step-1 spike are unaffected;
    no JSDOM coverage was attempted for popup.js/background.js themselves —
    see below for why).
  - One new Playwright e2e test added (`test/e2e/popup.spec.js`, "batch
    export toggle stays hidden with no chat page open") asserting the
    single most safety-critical property: the feature never appears where
    it can't work. **Not run in this sandbox** — Playwright's Chromium
    binary download failed here (network-restricted sandbox, `502` from
    both of Playwright's CDN mirrors); the test's syntax was verified
    (`node -c`) and it follows the exact pattern of the existing adjacent
    test ("shows error when no chat page is open"), but it needs a real run
    in CI or Stefan's machine to confirm it actually passes.
  - **Why no JSDOM coverage of popup.js/background.js**: consistent with
    how this whole file already works — `test/run-jsdom.js` has never
    loaded either file (both depend on `chrome.tabs`/`chrome.runtime` APIs
    that don't exist in JSDOM, unlike `src/content.js`/`src/utils.js` which
    are pure-DOM/pure-function and get full JSDOM coverage). This isn't a
    gap specific to this feature.
  - **Known gaps / explicitly NOT resolved by this pass** (matches the
    design sketch's own open questions, still open): the 20s tab-load
    timeout, 1.5s settle delay, and 15s extract timeout are reasonable
    starting guesses, not measured against real slow-loading accounts
    (ChatGPT/Gemini/AI Studio are already known to be slow lazy-loaders
    elsewhere in this codebase); how many conversations per run is safe
    before it risks looking bot-like or tripping a platform rate limit is
    still completely unmeasured — no data existed before this pass and none
    was generated now, since generating it would mean running a large real
    batch against a live account, which needs an explicit go-ahead (this
    repo's session history shows real caution here: Stefan explicitly
    scoped an earlier bulk-conversation-creation test to "ChatGPT only", so
    a large-N live batch-export test should get the same explicit scoping
    before anyone runs one). **This needs a real, watched, small-N (e.g.
    3-5 conversations) live test on Stefan's own ChatGPT and Claude
    accounts before being considered done** — same "implemented, pending
    live test" status Batch 5 (Notion) and Batch 6 (vault) shipped in, not
    a claim that this is fully verified.

  **Pre-live-test code review (2026-09-24)**: orchestration core (tab
  cleanup, the extract/timeout race, filename collision suffixing,
  sequential-not-parallel iteration, origin-tab toast safety, all-fail
  summary) all verified correct — no tab leaks, no race bugs, no ordering
  bugs. Two real, non-critical risks to specifically watch for during the
  live test, both **silent-success** failure modes (no error, just wrong
  output) rather than crashes:
  1. A background tab is never focused, and Chrome throttles timers there —
     ChatGPT's lazy-load-older-messages step (`scrollToLoadAll()`) leans on
     `scrollTo({behavior:'smooth'})` + a `setInterval` poll, which may not
     run reliably unfocused. A long (multi-screen) conversation could
     silently export truncated, counted as a success. Check message counts
     against a normal foreground export of the same conversation, not just
     "did a ZIP appear."
  2. `getConversationList()` (the sidebar picker) does no scroll-to-load —
     it only sees whatever's rendered on initial sidebar open. This repo's
     own earlier live testing (see the ChatGPT sidebar notes above) already
     found the sidebar lazy-loads and needs incremental-scroll simulation
     or it silently under-collects; that was never carried into
     `getConversationList()`. Accounts with more than ~25-30 past
     conversations will likely see only the first batch in the picker, with
     no indication anything was cut off.

## Batch 11 — PDF-import debug tools: release-packaging bug + N-up layout support
- [x] **XS, high priority — real user-facing bug, filed 2026-07** Settings →
  Advanced → Debug mode exposes two links ("Import debug", "PDF fuzzer")
  that open `debug/import-debug.html` / `debug/import-pdf-fuzzer.html`
  directly (`settings.js` lines ~133-141, via
  `api.tabs.create({ url: api.runtime.getURL(...) })`). But
  `scripts/release.sh` — the script that builds the actual Chrome Web
  Store / Firefox AMO submission zip — explicitly does
  `--exclude "debug/*"`. Net effect: anyone who installs Inkpour from
  either store, turns on Debug mode, and clicks either link gets a
  broken/missing-file result, since `debug/import-debug.html`,
  `debug/import-pdf-fuzzer.html`, `debug/import-pdf-fuzzer.js`, and the
  bundled `debug/vendor/pdf.min.js` + `pdf.worker.min.js` all simply
  aren't in their installed package. Only works when running unpacked
  from a git checkout. GitHub issue drafted (couldn't file it directly —
  no GitHub auth available in this sandbox, no `gh` CLI, and no connected
  GitHub MCP found in the connector registry; also not something to sign
  into on Stefan's behalf). Handed Stefan a pre-filled
  `github.com/tronicum/inkpour/issues/new?title=...&body=...` link instead
  — GitHub preserves the query string through its login redirect, so he
  just needs to sign in once and submit.
  Needs a product decision before a fix: either (a) stop excluding
  `debug/` from the release zip so these tools ship for real (they're
  already gated behind an opt-in toggle, which may have been the original
  intent), or (b) keep `debug/` dev-only and instead hide/disable these
  two Settings links whenever running from a packaged/installed build.
  **Resolved (a)** — checked the actual size cost first: the git-tracked
  debug/ files (fuzzer + pdf.js vendor bundle) total ~1.4MB against a
  ~1.6MB non-debug shippable size, so shipping them roughly doubles the
  package to ~3MB. Small enough, and the code only ever loads if someone
  opts into Debug mode, so: narrowed `release.sh`'s exclude from the
  blanket `"debug/*"` down to just the three personal/local-only fixtures
  `.gitignore` already excludes from git itself (`debug/input/*`,
  `debug/playonwords`, `debug/rendertest.pdf`) — those stay out (they're
  real, private chat exports, never meant to leave Stefan's machine),
  everything else in `debug/` now ships. Verified with a real
  `bash scripts/release.sh` dry-run build + `unzip -l`: the fuzzer/vendor
  files are in the zip, the personal fixtures are not.
  Added a permanent regression test ("Release packaging — shipped files
  match runtime references" in `test/run-jsdom.js`): scans
  background.js/popup.js/settings.js/history.js for every
  `api.runtime.getURL('...')` call, and fails if `release.sh`'s
  `--exclude` patterns would strip out any referenced file — catches this
  exact bug shape for any current or future getURL() reference, not just
  these two links. Full suite: 303 passed, 0 failed.
- [x] **M — shipped 2026-09-29 (#36)** `detectNupGrid()` +
  `groupItemsIntoLines()` in `debug/import-pdf-fuzzer.js` split an N-up
  sheet into per-cell logical sub-pages (`"<page>.<cell>"` ids) before line
  grouping; covered by the "PDF fuzzer — N-up grid detection" suite in
  `test/run-jsdom.js` (synthetic coordinates — still no real N-up PDF
  fixture in the repo). Original scoping notes below.
  N-up PDF support: can the PDF-import
  debug fuzzer (`debug/import-pdf-fuzzer.js`) handle a PDF where multiple
  logical pages are printed onto one physical landscape sheet at reduced
  scale (a common "N-up" print layout, e.g. 8 pages arranged in a grid)?
  Investigated 2026-07 (research only, no code changes): **no** — today's
  `extractLinesFromPdf()` pulls every text item's raw `x`/`y` per physical
  PDF page via pdf.js, sorts them by descending Y then ascending X (a
  single-column, top-to-bottom assumption), and never reads page
  geometry/orientation or clusters items into columns/cells at all. Pages
  stay in page-number order relative to *each other* (good — no cross-page
  Y-sort), but within an N-up sheet every cell's text would get
  interleaved into one nonsense reading order, braiding unrelated logical
  pages together.
  This is a real, bounded addition, not a tweak: needs a grid-detection
  pre-pass — cluster each page's text items into row/column bands from
  their coordinates, infer the N-up grid shape, then virtually split that
  one physical page into N logical sub-pages — inserted *before* the
  existing per-page line-grouping logic runs. Downstream, `parseImportedText()`
  (`src/utils.js`) needs zero changes — it's pure text heuristics with no
  coordinate awareness, so it doesn't care how the PDF got sliced up
  upstream. Entirely contained to `debug/import-pdf-fuzzer.js`. Needs a
  real N-up test fixture (an actual multi-page-per-sheet PDF export) before
  implementation — none exists in the repo yet.

## Batch 12 — Google AI Mode probe (Debug mode tool, 2026-07)
- [x] **M** Real bug report: Stefan tested extraction on a logged-in Google
  AI Mode session (Fedora 42) and it "did not catch items" — likely a
  DOM-shape difference between logged-in and logged-out sessions, on top
  of AI Mode's selectors already having changed twice before (see the
  existing `extractGoogleAiModeTurnsByGeometry` comments). Couldn't
  reproduce directly — this sandbox has no Google login, Playwright's
  Chromium download is still network-blocked here, and logging into an
  account isn't something to automate regardless.
  Brainstormed a fix-finding tool instead of guessing from a generic DOM
  dump: fill a unique, known marker string into the query box, let the
  known text tell us exactly which DOM elements to look at once it shows
  up in the reply, rather than hunting through a real conversation by eye.
  Scoped to two decisions before building: (1) semi-automated (auto-fill
  the marker, a real person clicks send) over fully-automated (auto-fill
  *and* auto-submit) — a synthetic submit risks the same silent no-op that
  sank the synthetic-click approach for Claude Artifacts earlier this
  project; a real click always works. (2) Google AI Mode only for now, not
  a general "probe any site" tool — smallest surface to get right first.
  Done — new Debug-mode popup button "Probe AI Mode" (next to "Copy debug
  info"/"Report bug"):
  - `src/content.js`: `startGoogleAiModeProbe()` validates the page is
    actually AI Mode (`?udm=50`), finds a best-guess input box
    (`findAiModeInputBox()` — Google exposes no stable documented hook for
    this, so it's a prioritized selector-guess list), and fills a prompt
    like "Reply with exactly this text and nothing else: INKPOUR-PROBE-
    xxxxxx" via `fillProbeInput()` — the native-setter-plus-real-event
    technique (plain `.value =` is silently ignored by React/Angular-style
    UIs), the same class of technique that's reliable where synthetic
    *clicks* aren't.
  - Deliberately does **not** submit the query itself — see above.
  - `watchForProbeMarker()` sets a `MutationObserver` on `document.body`
    that fires once the marker text shows up anywhere on the page (no need
    to know Google's send-button selector at all — sidesteps needing yet
    another fragile hook), plus a 60s timeout. On success, walks up from
    every text node containing the marker (`buildProbeReport()` /
    `describeAncestorChain()`) and reports the tag/class/role/aria/jsname
    chain around each — in a real turn this is exactly two matches (the
    echoed query, then the AI's reply), which is what tells us both "user
    turn" and "AI turn" shapes from one probe.
  - **Popup-lifetime problem, solved**: the popup closes the instant you
    click the actual page to press send, which would kill any pending
    response the popup was waiting on. So the popup's click handler only
    confirms the *fill* succeeded (fast, synchronous) and returns
    immediately; the whole wait-for-reply-and-report part runs
    independently inside the content script, unaffected by the popup's
    lifetime, surfacing the result via `navigator.clipboard.writeText()` +
    an in-page toast (both already proven to work from a non-click-handler
    context elsewhere in this file) instead of a message response.
  - 8 new executing JSDOM tests for the actual probe logic (marker-finding,
    ancestor-chain description, truncated snippets, zero-match handling,
    `maxLevels` bound) against a synthetic fixture with a known marker —
    this is genuinely pure DOM logic and needed no live-page faking. Plus 2
    structural tests for the popup wiring. 3 new i18n keys, translated to
    all 26 locales. Full suite: 314 passed, 0 failed.
  - **Not yet verified live** — same as every DOM-interacting tool in this
    project, needs Stefan to actually run it against his logged-in Fedora
    session to confirm the input-box heuristic finds the real box and the
    reported chain matches reality.
  - **Deliberately not built**: the bigger idea floated alongside this —
    a "? messages not processed" in-page hint, guided debug capture with a
    transparent redacted preview, and a pre-filled "submit to GitHub"
    form (modeled on how github.com/OhMyGuus/I-Still-Dont-Care-About-Cookies
    crowdsources broken-selector reports) — Stefan is reconsidering whether
    it's worth it given how small the current user base is. Noting it here
    rather than scoping it as an active backlog item; revisit if/when it
    comes up again. (The existing "Report bug" button already covers a good
    chunk of the same idea — pre-filled GitHub issue from a debug report,
    optional secret-Gist attachment for the full payload — just without the
    DOM-change-specific hint or a redaction-preview step.)

## Batch 13 — Midnight Snapshot: throwaway build artifacts (2026-07)
- [x] **S** Stefan wanted a way to build the extension on one machine (e.g.
  a laptop on a train), then grab a working zip on a completely different
  machine/OS/browser to test with — without going through the real release
  pipeline (which validates the tag against manifest.json's version and
  publishes to the stores) or needing both machines to share a git remote
  session.
  Done — `.github/workflows/midnight-snapshot.yml`, deliberately kept
  separate from `release.yml` rather than reusing it, since the two have
  opposite requirements (snapshots need to skip every guard a real release
  needs): triggers on `workflow_dispatch` (pick any branch/commit from the
  Actions tab, optional custom label input) or on pushing any tag
  containing "snapshot" (`*snapshot*`) from any branch — e.g. `git tag
  20260729-<sha>-snapshot && git push origin 20260729-<sha>-snapshot`. No
  tag-vs-manifest-version check (a snapshot's version is deliberately just
  `<date>-<short-sha>-snapshot`, decoupled from the real scheme on
  purpose), no GitHub Release, no Firefox/Chrome submission — just a zip
  uploaded as a 14-day workflow artifact, built via the same
  `scripts/release.sh` every other build path already uses.
  4 new structural tests (mirroring the same guards written for
  `release.yml`'s zip-building) confirming the snapshot workflow never
  grows a real release's ceremony by copy-paste: no "tag must match
  manifest" gate, no `action-gh-release`, no store-submission steps. Also
  dry-run verified for real: computed a version the same way the workflow
  does (`date -u +%Y%m%d`-`git rev-parse --short HEAD`-snapshot) and ran
  `scripts/release.sh` with it directly — builds cleanly. 318 passed, 0
  failed.
  A dedicated branch (e.g. `dev`) for this kind of WIP work was floated
  but turned out not to be necessary: `workflow_dispatch` already lets you
  pick any branch/commit when triggering manually, and a tag push works
  regardless of which branch it's sitting on — so nothing here required
  adding new branch structure. Not built; can revisit if Stefan wants a
  conventional home for this kind of work anyway.

## Batch 14 — Developer docs: AGENTS.md + DEVELOPING.md (2026-07)
- [x] **S** Stefan asked whether `AGENTS.md` was current — it didn't exist
  at all (confirmed via a full-repo glob, not just repo root). Rather than
  a single file trying to serve two different readers, wrote two:
  `AGENTS.md` (dense, agent-facing reference — file map, the Debug-mode
  tooling, testing/release commands, and the DOM-manipulation conventions
  established this session) and `DEVELOPING.md` (a human ~5-minute guided
  tour — architecture in 90 seconds, the three debug tools and when to
  reach for each, then a numbered "fixing something that broke" loop
  covering DOM/browser/OS breakage with copy-pasteable commands, ending
  with cutting a Midnight Snapshot to verify on another machine before a
  real release).
  Real, previously-undocumented finding surfaced while mapping the
  architecture for these docs: `src/extractors/`, `src/exporters/`, and
  `src/browser/` are dead code — an earlier modular-refactor attempt that
  nothing actually loads (confirmed via `manifest.json`'s `content_scripts`
  list and a repo-wide grep for anything importing those paths outside
  themselves). Only `src/content.js`'s `extract<Platform>()` functions are
  real. Flagged prominently in both new docs as a trap for a future
  contributor (or agent) to avoid; left the dead folders in place since
  removing them is a separate, unrelated cleanup.
  Also added `AGENTS.md`/`DEVELOPING.md` to `scripts/release.sh`'s exclude
  list (same treatment as `README.md`/`PRIVACY.md` already got) — verified
  with a real dry-run build + `unzip -l` that neither ships. 318 passed, 0
  failed, unaffected by doc-only changes.

## Batch 15 — Playwright e2e suite was fully broken; Orion (macOS) documented (2026-09)
- [x] **M** Running `npx playwright test test/e2e` (asked for explicitly, alongside
  `npm test`) turned up something the JSDOM suite alone couldn't catch: the
  *entire* e2e suite failed to even collect, crashing on
  `fs.readFileSync('../../tests/gemini-output.md')` at module load time in
  `test/e2e/markdown-output.spec.js`. Root cause: commit `74ce7d1` ("chore:
  remove unused tests/ scratch folder", 2026-07-17) deleted `tests/
  gemini-output.md` believing it was dead scratch material — its own commit
  message says "not referenced by the automated suite" — but that was
  wrong; the spec still imports it by a hardcoded relative path. Nobody
  caught it because this suite couldn't run in this sandbox anyway
  (Chromium wasn't installed), so the collection-time crash went unnoticed
  until Stefan asked to actually run it.
  Fixed: restored `tests/gemini-output.md` from git history (`git show
  74ce7d1^:tests/gemini-output.md`) — confirmed byte-identical to a copy
  that had separately survived in an old session's scratch output. Left
  `tests/gemini-copied.txt` (the other file that commit deleted) alone;
  confirmed via grep it's genuinely unreferenced by anything.
- [x] **S** With the fixture back, a second real bug surfaced: "code block
  is properly closed" failed (expected 1, got 2). `/^```\w*/gm`'s `\w*` is
  zero-or-more, so it also matches a bare closing fence, double-counting it
  as an "open." Fixed to `/^```\w+/gm` (require at least one word char) so
  it only counts fences that actually carry a language tag. All 19
  `markdown-output.spec.js` tests pass now.
- [x] **XS** Re-verified the "Chromium can't run here" limitation is still
  real, but narrower than previously thought: `npx playwright install
  chromium` actually succeeded this time (110MB downloaded fine — the
  `502` from Playwright's CDN mirrors noted earlier this session was
  apparently transient, not a standing block). The remaining blocker is
  `sudo npx playwright install-deps` needing root (`libxdamage1` and other
  shared libs for headless Chromium) — this sandbox has no root access and
  the "no new privileges" flag blocks any `sudo`. So: extraction.spec.js
  and popup.spec.js (28 tests needing a real launched browser) still can't
  run here, but purely for this reason, not a download/network block.
  Genuinely needs a real machine (Stefan's, or a Midnight Snapshot
  environment with root) to run to completion.
- [x] **S** Stefan asked to also document Orion (Kagi's WebKit-based macOS
  browser) as a target. Researched via Kagi's own docs
  (help.kagi.com/orion/browser-extensions/macos-extensions.html): unlike
  Safari, Orion runs Chrome/Firefox extensions directly through its own
  WebExtensions implementation — no Xcode conversion needed — but only
  covers ~70% of the WebExtensions API surface as of this writing, so some
  things may not work identically to Chrome/Firefox. Added a row to
  README's "Supported browsers" table (Settings → Advanced → enable 3rd-
  party Chrome extensions, then Tools → Extensions → Manage Extensions →
  Add Extension → load the folder), a comment block in
  `playwright.config.js` explaining why there's no Orion project (it's not
  a Playwright-automatable browser channel — not Chromium, not Firefox,
  not Playwright's own WebKit build, no CDP hook), and a mention in
  `DEVELOPING.md`'s "one browser flavor only" diagnosis step (a
  symptom that only shows up in Orion might just be an unimplemented
  WebExtensions API there, not an Inkpour bug). Explicitly marked
  untested — this sandbox is Linux-only, no way to actually launch Orion
  and verify; needs Stefan (or a future session) on a real Mac.

## Batch 16 — Linux Orion smoke harness via Docker (planned, not started, 2026-09)
- [ ] **M** Goal: automated smoke coverage for Orion on Linux (Flatpak,
  beta, x86_64 + ARM64 per orionbrowser.com/platforms/linux), asserting
  only "does the extension actually load and show up" — not extraction
  logic, which stays in the JSDOM suite.
- [ ] **M** Why not Playwright: same root cause as the macOS/iOS Orion gap
  already documented in `playwright.config.js` and
  `planning/adr-orion-ios-automation.md` — Orion doesn't expose CDP or
  Playwright's own WebKit/Firefox automation protocol. It being WebKit-
  based doesn't help; Playwright can only drive its own patched WebKit
  build, not Kagi's. This holds regardless of OS or container use —
  Docker solves "no physical display," not "no automation protocol."
- [ ] **M** Proposed approach: Dockerfile installing Orion via Flatpak,
  running under Xvfb (virtual display for the GUI app), driven by an
  OS-level UI automation layer instead of Playwright — AT-SPI/dogtail
  (Linux accessibility-tree automation, name/role-based, more robust
  than raw coordinate clicks) rather than xdotool/wmctrl. Roughly the
  same shape as Appium/XCUITest driving Orion iOS by accessibility
  hooks, not a debugging protocol.
- [ ] **S** Scope for a first pass: container boots Orion, loads Inkpour
  as an unpacked extension, confirms the toolbar icon renders and the
  popup opens on a supported site. Stop there — a thin smoke layer, not
  a rebuild of the e2e suite.
- [ ] **XS** Open question before starting: confirm Flatpak's sandboxing
  doesn't block the unpacked-extension load path (file picker access to
  an arbitrary host folder) — untested, flag early if it's a blocker.
- Not started; picked up only when Linux Orion coverage becomes a real
  priority (parallel gap to the Orion-iOS Simulator blocker in
  `planning/adr-orion-ios-automation.md` — both stuck on "no automation
  protocol," different platforms).
- Note (2026-09-24): a starting scaffold now exists at
  `docker/orion-linux-smoke/` (Dockerfile, `smoke-test.py`, README) —
  written but never built or run (no Docker/GUI available in the sandbox
  that produced it). It documents its own unverified assumptions
  (Flathub app ID, unpacked-extension load flag, dogtail role/name
  selectors) and restates the Flatpak-sandbox open question above with a
  manual check to run first. Nothing here is checked off because nothing
  has actually been executed — this just gives the next session something
  concrete to build/debug instead of a blank page.

## Batch 17 — Per-message buttons don't render on live claude.ai (bug, 2026-09-22)
GitHub issue: https://github.com/tronicum/inkpour/issues/34
- [ ] **M** `perMessageCopyButtons` (off by default) passes 12/12 against a
  saved static Playwright fixture of claude.ai but produces 0 button hosts on
  the real live site — `cfg.sel` matches 18 message elements, `[data-inkpour-
  msg]`/`[data-inkpour-msg-host]` stay at 0, no console error.
  **Original "ancestor-walk returns null" theory is REFUTED** (2026-10-04 on
  the issue): `MESSAGE_ANCHORS.claude.anchor` is just `el => el` — identity,
  no DOM walk at all — so it cannot be the cause on Claude. The decisive live
  probe instead found `#inkpour-msg-style` (a page-level `<style>` tag
  `ensureMsgStyleTag()` injects *before* touching any individual message)
  completely absent on the live page despite 18 matching anchors — meaning
  `decorateMessages()` never even started running, not "ran and silently
  failed per node." Current leading theory: `_perMessageCopy` read `false`
  at content-script boot time in that browser/profile, and the live
  `storage.onChanged` listener (which should flip decoration on immediately,
  no reload needed) never fired when the setting was toggled — i.e. a
  wrong-profile or stale-unpacked-build issue, not a code bug in the
  decoration path itself.
- [ ] **S** Needs a live-browser confirm: in the SAME Chrome profile/window
  running Inkpour, `chrome://extensions` → Reload, confirm the version bumped,
  re-open Settings → confirm "Copy button on each message" is actually
  checked (not just clicked once previously), hard-reload the claude.ai tab,
  check whether `#inkpour-msg-style` now appears. A 2026-10-04 `@copilot` ping
  on the issue asking it to test went unanswered (no comment, no PR) — Copilot
  has no live browser either, so this still needs a human with the real
  profile open, not another agent.
- [ ] **XS** Once fixed: re-verify all three platforms (ChatGPT/Claude/Gemini)
  live, not just via the harness, before re-marking
  `planning/adr-per-message-share-buttons.md` as "Accepted — verified working"
  again — that status was set prematurely off the isolated-harness result alone
  and has been walked back.
- Not started. Low urgency for existing users (setting defaults off), but
  blocks the feature actually working for anyone who turns it on.

## Batch 9 — Distribution (XL; blocked on Stefan — accounts, fees, listing assets)
- [x] **XL** Submit to Firefox Add-ons (AMO) + Chrome Web Store — in progress,
  Stefan is doing this directly (developer accounts, listing copy/screenshots,
  review-policy pass; PRIVACY.md already exists).

## Batch 10 — Automated store publishing (M–XL; blocked on Batch 9 landing first + Stefan gathering secrets)
Reference: [Trifall/chat-export's release.yml](https://github.com/Trifall/chat-export/blob/main/.github/workflows/release.yml)
(MIT — already an attributed inspiration in README's "Standing on the shoulders
of giants"). Confirmed by reading the actual workflow: it's `on: workflow_dispatch`
only (a manual "Run workflow" button in the Actions tab) — NOT triggered
automatically by push or tag, so it wouldn't replace Inkpour's existing
tag-triggered `release.yml`, it'd add two new jobs that run *after* a release is
cut. It also auto-versions daily via `fregante/daily-version-action` — that's a
different philosophy than Inkpour's current manual-bump-then-tag flow (which
Stefan controls deliberately); don't copy that part, just the two upload jobs,
triggered off the existing tag-driven release instead of on a schedule.

**Release notes source — `CHANGELOG.md` added 2026-07**: rather than
inventing a release-notes format when this batch actually gets built, a
`CHANGELOG.md` now exists at repo root, one `## [x.y.z.w]` section per
tagged version (backfilled for the full history, `v0.2.0` through the
current `v0.4.28.1`), plus an `## [Unreleased]` section at the top that
should get renamed to the new version heading in the same commit as every
future version bump. A JSDOM test (`test/run-jsdom.js`, "CHANGELOG.md —
release notes source of truth") guards against drift: fails if the current
`manifest.json` version has no matching section, if the `Unreleased` heading
ever goes missing, or if a heading doesn't correspond to either
`Unreleased`, the current version, or a real git tag. When Batch 10's
workflow job runs, it should extract the section between the tag's own
`## [x.y.z.w]` heading and the next `## [` heading and pass that text as:
  - AMO's `release_notes` field (per-locale in the submission API's
    `--amo-metadata` JSON — English text is enough for v1, matching this
    repo's English-first i18n rollout elsewhere)
  - the Chrome Web Store listing has no real per-version "what's new" API
    field as of this writing (unlike AMO) — store the same extracted text
    as the GitHub Release body instead (already generated via
    `generate_release_notes: true` in `release.yml`; consider swapping that
    for this file's text once Batch 10 lands, since it'll read better than
    GitHub's auto-generated commit-list) and skip trying to push it to CWS.

Both store CLIs need one-time credentials that only exist once the extension
is *first* submitted manually — this is why it's blocked on Batch 9 actually
landing, not just started:

- [x] **M — implemented 2026-07, needs Stefan's secrets + a live run** Firefox
  (AMO) auto-submit. Added a `publish-firefox` job to `.github/workflows/
  release.yml`, `needs: release` (only runs after the GitHub Release job
  succeeds), gated behind a GitHub Environment named `Firefox` (auto-created
  on first run if it doesn't exist; add required reviewers under Settings →
  Environments → Firefox for a manual-approval gate, since AMO submission is
  otherwise irreversible). It rebuilds the zip via `scripts/release.sh` (same
  script as the release job, so the submitted package is byte-identical to
  what's on the GitHub Release — no second copy of the file list to keep in
  sync), unzips it into a plain directory (`web-ext sign` needs a source
  directory, not a zip), then runs `npx web-ext sign --source-dir unpacked
  --channel listed --use-submission-api --api-key "$WEB_EXT_API_KEY"
  --api-secret "$WEB_EXT_API_SECRET"`, with the signed output uploaded as a
  workflow artifact for inspection regardless of pass/fail.
  **Stefan still needs to, before the first tag+push relying on this**: (1)
  get `WEB_EXT_API_KEY` + `WEB_EXT_API_SECRET` from addons.mozilla.org →
  Developer Hub → Manage API Keys (needs an existing AMO developer account
  — Batch 9), (2) add them as repo secrets scoped to the `Firefox`
  environment (Settings → Environments → Firefox → Environment secrets — not
  the repo-wide Secrets tab, so `publish-chrome` below can't see them once it
  exists), (3) treat the first real tag push as a live dry run per the item
  below — this has never actually been run.
  **Bonus fix found while wiring this up**: `release.yml`'s "Build extension
  zip" step used to hand-maintain its *own* separate `zip -r ... --exclude`
  list, independent of `scripts/release.sh` — and it had drifted: it never
  excluded `test/`, `scripts/`, `README.md`, `PRIVACY.md`, `package*.json`,
  or `playwright.config.js` the way `release.sh` does, so real past GitHub
  Release zips likely shipped extra dev-only files that were never meant to
  be there. Now `release.yml` just calls `bash scripts/release.sh` — one
  source of truth for what ships, guarded by a new test ("release.yml builds
  the zip via scripts/release.sh, not a second hand-maintained exclude
  list", `test/run-jsdom.js`, 304 passed 0 failed).
- [x] **L — implemented and verified live 2026-09-14** Chrome Web Store
  auto-submit. Added a `publish-chrome` job to `.github/workflows/
  release.yml`, `needs: release`, gated behind a GitHub Environment named
  `Chrome` (same pattern as `Firefox`). Rebuilds the zip via
  `scripts/release.sh` (byte-identical to the GitHub Release asset), then
  runs `npx chrome-webstore-upload-cli@3 upload` followed by `... publish`
  against `EXTENSION_ID` / `CLIENT_ID` / `CLIENT_SECRET` / `REFRESH_TOKEN`.
  Confirmed working end-to-end on the v0.4.31.2 test release (all three
  jobs — GitHub Release, Firefox AMO, Chrome Web Store — succeeded).
  **Stefan needed to, and did**: (1) create a Google Cloud project, enable
  the Chrome Web Store API, link a billing account (required by Google
  Cloud to enable most APIs — this one has no per-call cost), (2) create an
  OAuth 2.0 client (type "Desktop app" — not "Chrome Extension", a different
  mechanism tied to `chrome.identity`), (3) run the one-time
  authorization-code → refresh-token exchange via a loopback redirect
  (`http://localhost:PORT` — the old copy-paste "OOB" flow was fully killed
  by Google in 2023, see
  [migration guide](https://developers.google.com/identity/protocols/oauth2/resources/oob-migration)),
  (4) add all four secrets scoped to the `Chrome` environment (Settings →
  Environments → Chrome → Environment secrets), (5) note the refresh token
  can expire/get revoked — re-minting means repeating step 3, no code change
  needed. Bigger setup surface than Firefox's single API-key pair, and
  unlike AMO, the Chrome Web Store has no "what's new" release-notes API
  field — `CHANGELOG.md` extraction (see above) only feeds AMO for now.
- [x] **XS — done 2026-11-18 (missed the deadline; #56)** Consent screen
  published to Production, new non-expiring `REFRESH_TOKEN` minted
  (loopback flow) and a new `CLIENT_SECRET` set in the `Chrome`
  environment — the old secret was rejected. v0.4.35.2 then published via
  a re-run of its Chrome job. Original note below.
  The OAuth consent screen backing the
  Chrome publishing client is still in "Testing" status, so the current
  `REFRESH_TOKEN` expires in 7 days (`refresh_token_expires_in: 604799`) —
  a hard Google-imposed cap for apps not yet published to production,
  unrelated to normal token inactivity/revocation. Before it expires:
  (1) OAuth consent screen → Publish App → production (shouldn't need
  Google's verification review; the `chromewebstore` scope isn't in the
  sensitive/restricted list, but confirm when actually doing this), (2)
  redo the one-time authorization-code → refresh-token exchange (same
  loopback-redirect steps as above) to mint a new, non-capped token, (3)
  `gh secret set REFRESH_TOKEN --env Chrome --repo tronicum/inkpour` to
  replace the short-lived one. Miss this window and Chrome auto-publish
  silently starts failing on the next release after 2026-09-21.
- [x] **S** Wire both into a new job in `.github/workflows/release.yml` (or a
  separate `publish.yml` triggered by the same tag push), gated behind GitHub
  [Environments](https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment)
  (`Firefox` / `Chrome`) the way the reference workflow does — lets each store's
  secrets be scoped separately and optionally gated behind a manual approval
  step before publishing goes live, which is worth keeping given "auto-publish"
  is otherwise irreversible.
  Done — `publish-chrome`/`publish-edge` jobs exist in `release.yml`, each
  gated behind their own Environment.
- [x] **XS** First real run needs to be watched live and treated as a dry run
  even though the CLIs don't offer one — can't fully verify secrets/permissions
  are right without actually attempting a submission.
  Done — multiple real tagged releases (v0.4.31.0 onward) have run live;
  Firefox and (when the token is current) Chrome publish for real. Chrome's
  OAuth token currently needs re-minting again — see the item above, still
  unchecked and genuinely overdue as of this release.
- [x] **M — implemented 2026-09-15, needs Stefan's Partner Center secrets +
  a live run** Microsoft Edge Add-ons auto-submit. Added a `publish-edge`
  job to `.github/workflows/release.yml`, `needs: release`, gated behind a
  new `Edge` GitHub Environment (created). Edge accepts the same Manifest
  V3 package Chrome does, so it rebuilds via `scripts/release.sh` like the
  other two publish jobs — no separate build. Uses the
  [Microsoft Edge Add-ons submission API](https://learn.microsoft.com/en-us/microsoft-edge/extensions-chromium/publish/api/using-addons-api)
  directly via `curl` (no maintained CLI exists for this one, unlike
  `web-ext`/`chrome-webstore-upload-cli`): upload the zip to
  `/v1/products/$PRODUCT_ID/submissions/draft/package`, poll the returned
  operation ID until `Succeeded`/`Failed`, then POST
  `/v1/products/$PRODUCT_ID/submissions` to publish, and poll that
  operation too. Uses the newer v1.1 (`ApiKey` + `X-ClientID` header) auth,
  not the older v1 OAuth-token flow.
  **Stefan still needs to, before the first tag+push relying on this**:
  (1) sign in at the [Partner Center developer dashboard](https://partner.microsoft.com/dashboard/microsoftedge/public/login),
  Microsoft Edge → Publish API → **Create API credentials** to get a
  `Client ID` + `API key` (v1.1), (2) note the extension's **Product ID**
  from its Extension Overview page, (3) **there is no create-product API
  endpoint** — Edge requires the very first submission to happen manually
  in Partner Center before this job can run at all; automation only takes
  over from the second submission onward, (4) add `EDGE_PRODUCT_ID` /
  `EDGE_CLIENT_ID` / `EDGE_API_KEY` as secrets scoped to the `Edge`
  environment, (5) **the API key expires roughly every 72 days** — re-minting
  means repeating step 1 and updating the `EDGE_API_KEY` secret, no code
  change needed; worth a calendar reminder since a silent expiry means the
  next release's Edge publish just starts failing.
- [ ] **XS — blocked on Microsoft account verification (2026-11-18, #56)**
  Edge has never actually published: `publish-edge` (v0.4.35.2 release run)
  and the daily credential check both get HTTP 404, consistent with step (3)
  above never having happened — a draft exists in Partner Center but can't
  be submitted until the account verification clears. Once it does: upload
  the Edge-patched zip (`release.sh` output with `background.scripts`
  deleted from `manifest.json`, same as the workflow's patch step) to the
  draft and submit, then steps (1)/(2)/(4) above, set the
  `EDGE_API_KEY_ROTATED_AT` repo variable, and re-run
  `check-credentials.yml` to confirm before closing #56.
- GitHub issue drafted 2026-07 condensing the above into a tracked ticket
  (same no-GitHub-auth-in-this-sandbox situation as Batch 11's debug/ bug —
  handed Stefan a pre-filled `issues/new?title=...&body=...` link to sign
  in and submit himself, rather than filing it directly).

## Deferred (don't pick up without a trigger)
- [ ] **XL** Safari App Store: `xcrun safari-web-extension-converter`, open
  `safari/Inkpour-Safari/` in Xcode, sign with an Apple Developer account
  (paid) — scaffold already in `safari/`. Deferred: Xcode maintenance overhead
  isn't worth it speculatively. Tracked at
  [github.com/tronicum/inkpour/issues/3](https://github.com/tronicum/inkpour/issues/3)
  (linked from the README) — pick up only once that issue shows real demand.
- [ ] **M** RTL layout pass for ar/fa locales — CSS assumes LTR everywhere.
  Wait for a usage signal from those locales.

## Non-code
Positioning (reference, not work items):
- Angle: free, open-source, local-first, BYO-API-key — directly undercuts
  YourAIScroll's paywalled Notion sync / batch export / PDF-DOCX ($4.49/mo).
- Competitors: YourAIScroll (multi-platform + KB sync), Pactify (ChatGPT-only),
  Tactiq (voice transcripts), SaveGPT/ChatGPT Exporter (single-site),
  Gumloop/n8n (API automation — existing webhook already covers that niche).
- Their "multi-site tools break when sites change UI" critique = keep the JSDOM
  fixture suite growing and selectors re-verified.

Stefan's action items (not code):
- [x] README "Workflows: exporting to knowledge bases" section — Obsidian
  (drag-and-drop, or point Downloads-subfolder at the vault); Notion once
  Batch 5 ships; temp-chat support once Batch 7's verification passes.
  Done 2026-09-24: README now has a "## Workflows" section covering Obsidian
  (subfolder + direct-to-vault + `type: ai-chat` Dataview key), Notion setup,
  Gist, webhook (brief — may be superseded by fix/webhook-payload-consistency
  docs), temp-chat note (ChatGPT-verified only), and the mobile bookmarklet
  pointer.
- [ ] Decisions needed before their batches: Notion test token (Batch 5),
  logged-in browser time (Batch 7), store/dev accounts (Batch 9).
