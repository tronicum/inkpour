# Changelog

All notable changes to Inkpour are documented here, one section per released
version (matching `manifest.json`'s `version` field and the `vX.Y.Z.W` git
tag). Loosely follows [Keep a Changelog](https://keepachangelog.com/).

This file is the single source of truth for "what's new" release-note text:
Batch 10 (automated store publishing, see `planning/TODOs.md`) will read the
section matching the tag being published and pass it as the release notes /
"recent changes" text for the Firefox (AMO) and Chrome Web Store listings.
**Keep each entry short and user-facing** — this is what an end user reviewing
an update sees, not an engineering changelog. When cutting a release, add a
new section here in the same commit as the version bump.

## [Unreleased]

### Fixed
- Numbered lists in HTML, PDF and Word exports count 1, 2, 3 again (they
  all showed "1."), and nested lists stay nested.
- Chats with Japanese, Chinese, Russian, Arabic or other non-Latin titles
  get their real title as the filename instead of "chatgpt-export";
  umlauts are no longer cut out.
- Saving to your vault folder no longer overwrites an existing note with
  the same name — it adds "-2", "-3", ….
- Keyboard-shortcut and right-click exports work on Firefox, and show an
  error if a download fails instead of doing nothing.
- HTML, PDF and Word exports no longer mangle `i++`, emphasis inside inline
  code, Wikipedia links with parentheses, C++/C# code blocks, or quotes and
  thinking blocks with several paragraphs.
- Code that itself contains ``` no longer breaks out of its code block;
  nested lists and table cells with line breaks come through intact.
- "Copy debug info" / "Report a bug" no longer include short page text such
  as chat titles, and the bug-report link fits GitHub's length limit.
- "Scrub local exports" now also covers "Copy as plain text" and the
  in-page button's Markdown export and copy.
- Shortcut, right-click and in-page exports say why they failed (e.g. the
  AI is still answering) instead of stopping silently.
- Links in exports are full URLs (relative page links used to be dead), and
  "javascript:" links are dropped.
- "**Note:** text" keeps its space after bold/italic text.
- Secret scrubbing no longer hides `git@github.com:…` remotes or code like
  `token = process.env.API_TOKEN`.
- The toolbar icon lights up on exactly the supported sites (now including
  duck.ai and Qwen, no longer every Google page).
- Smaller fixes: Word exports keep literal `&lt;` text, Obsidian front matter
  handles backslashes in titles, Google AI Mode no longer labels some answers
  as "You", the "Loading older messages…" hint works, and export history
  copes with a full browser storage.

## [0.4.35.3] - 2026-11-19

### Changed
- "Export All (MD + DOCX + ZIP)" is now "MD + DOCX as ZIP": one ZIP holding
  chat.md, chat.docx and the code files, instead of three separate
  downloads. The plain ZIP button is now labelled "MD as ZIP".

### Fixed
- Citation numbers in exported chats now link to their sources in HTML,
  PDF and DOCX, and source lists show page titles instead of bare URLs.

## [0.4.35.2] - 2026-11-18

### Fixed
- ChatGPT export failed with "No messages found" on ChatGPT's new page
  layout. Both the new and the previous layout now export normally.
- Debug mode's "Copy debug info" report showed deeply nested page parts as
  empty instead of saying they were cut off; it now goes deeper and marks
  anything it leaves out.

## [0.4.35.1] - 2026-10-15

### Fixed
- ChatGPT citation links in the exported Sources list were plain text, not
  clickable — a real URL was there, but some Markdown viewers only turn a
  proper `[text](url)` link into something you can click, not a bare URL on
  its own. Every citation's Sources entry across every platform is now a
  real Markdown link.

## [0.4.35.0] - 2026-10-11

### Added
- Debug mode gains a **Background health** check: tells you on the spot
  whether Inkpour's background script is running in your browser, when it
  last did anything, and which browser APIs it is missing. The result is
  shown right in the popup (no developer tools or connected computer needed)
  and is included automatically in "Copy debug info" and "Report bug".

### Fixed
- Keyboard shortcuts, the right-click export menu, the in-page export button
  and batch export now work in Firefox and in Orion (macOS and iOS). Those
  browsers run the background script in a different environment than Chrome
  does, and one line of Chrome-only setup code stopped the whole script from
  starting there — so nothing outside the popup worked at all.
- ChatGPT's web-search citation pills (e.g. "DOI, 2 sources") are no longer
  dropped from exports. They're a button with no real link, not the `<a>`
  footnote markers other citation styles use — now resolved from the
  structured source data ChatGPT already embeds on the button itself, into
  the same `[^N]` footnote format every other platform's citations use.

## [0.4.34.0] - 2026-10-04

### Added
- Full local export archive (on by default, new "Keep a full local export
  archive" setting): every export is now also kept, full content included, in
  an uncapped local archive on your computer — nothing ages out after 20
  exports anymore. The History page shows and searches the whole archive
  (older entries appear under a new "Archive" section) and has a "Clear
  archive" button to reclaim disk space. The archive never leaves your
  machine. The existing last-20 quick list is unchanged.
- Exports from Gemini and Google AI Mode now include a `share_url` YAML
  frontmatter field when Google's own native "Share" public link has already
  been generated on the page (e.g. you clicked Share yourself earlier).
  Passive only — Inkpour never clicks Share on your behalf, so exporting
  never creates a new public link as a side effect.

### Fixed
- **Security:** the Alt+Shift+G "upload to Gist" hotkey now only responds to a
  real keypress. Previously a script running on the chat page could fake the
  key combination and upload the whole conversation to your GitHub account
  without you touching the keyboard.
- **Security:** uploading a Gist from the popup now strips likely secrets
  (API keys, tokens, email addresses) the same way the keyboard-shortcut and
  right-click paths always did. "Scrub secrets before upload" is on by
  default, but this one path ignored it.
- **Security:** webhooks now require an `https://` URL (plain `http://` is
  still allowed for `localhost`, for local automation) and the payload —
  including the conversation text, when "Include content in webhook" is on —
  passes through the same secret scrubbing as every other upload.
- **Security:** exported `.html` files and the print preview now escape
  message text, so markup inside a conversation is shown as text instead of
  being rendered. `javascript:` links are dropped, and the exported file
  carries a Content-Security-Policy that blocks anything from loading.
- Word documents no longer come out corrupt when a conversation contains a
  link with `&` in it (most citation links do) or text pasted from a
  terminal. Word previously reported "unreadable content" for those exports.
- The extension no longer advertises its internal print/history pages to every
  website, which made it detectable by any page you visited.
- The floating button's Settings link still did nothing when clicked, despite
  0.4.33.0's changelog entry below claiming this was fixed — the actual code
  change never made it into that release (a squash-merge picked up an older
  version of the branch than intended). Re-applied for real this time, with a
  test that would have caught the gap: `chrome.runtime.openOptionsPage()`
  isn't available to content scripts, so the FAB's Settings click now relays
  through a message to the background script, which does have it.
- Claude exports could silently cut off long conversations: claude.ai
  renders long chats as a virtualized list, so only the messages near the
  viewport were ever actually in the page at once. Exporting now sweeps the
  whole conversation first so every message is captured, no matter how long
  the chat is.

## [0.4.33.0] - 2026-09-22

### Added
- New opt-out setting "Show floating export button" (on by default, matching
  existing behavior for everyone already using it): turns off the small "ip"
  button that appears on supported chat pages, for anyone who finds it
  distracting. The floating button's own menu also gained a Settings shortcut,
  so Settings is reachable without going through the toolbar popup.
- New opt-in setting "Copy button on each message" (off by default): shows a
  small button on every message in ChatGPT, Claude, and Gemini — the three
  fully-supported platforms — that copies just that one message as Markdown
  to the clipboard, without opening the popup or exporting the whole
  conversation. Honors the existing "Scrub secrets in local exports" setting.
- Popup: a new "Debug options" footer link (shown only when Debug mode is on,
  alongside the other debug tools) opens Settings scrolled directly to the
  debug section, instead of the top of the page.

### Fixed
- The floating button's new Settings shortcut did nothing when clicked —
  `chrome.runtime.openOptionsPage()` isn't available to content scripts, only
  to the background/popup/options pages, so the call was a silent no-op.
  It now relays through a message to the background script instead.

### Changed
- The per-message "Copy as Markdown" button now sits near where each
  platform's own native message actions (thumbs up/down, copy, regenerate)
  actually render — bottom-right of the message on assistant/model turns for
  ChatGPT, Claude, and Gemini — instead of a fixed top corner. User turns
  (which have no persistent native action row on any of the three platforms)
  keep a plain corner placement. This is a CSS positioning change only; the
  button remains a fully standalone overlay, not inserted into any platform's
  own toolbar (see `planning/adr-per-message-share-buttons.md`'s addendum).
- Popup: the debug-mode tools ("Copy debug info", "Report bug", "Probe AI
  Mode") moved from their own button group into small text links in the same
  footer row as History/Settings, matching that row's style. Same Debug-mode
  visibility gating as before.

## [0.4.32.1] - 2026-09-15

### Fixed
- `scripts/release.sh` (a plain exclude-list zip build) could pick up
  developer-machine scratch directories (`tmp/`, `.firecrawl/`, `.claude/`,
  `.DS_Store`) if run locally outside a clean checkout — CI's fresh
  `actions/checkout` was never affected, so no past published release was
  contaminated, but the script itself was permanently patched so a local
  build can't leak clutter into a release zip again.

## [0.4.32.0] - 2026-09-15

### Added
- The popup and Settings pages now show the installed version, and the
  popup checks GitHub Releases (throttled to roughly once a day) for a
  newer published version, showing a persistent "Update available" link
  when one exists.
- "Copy Text" export in the format picker: copies the conversation as plain
  text with all Markdown syntax stripped — no `**bold**`, `#` headings, code
  fences, or `[link](url)` markup — for pasting into plain email, SMS, or any
  field that doesn't render Markdown.
- Mobile bookmarklet (`bookmarklet/`): a standalone `javascript:` bookmarklet
  for mobile Safari (iOS) and Android Chrome, which can't install the
  WebExtension at all. Works on ChatGPT and Claude only, and copies the
  visible conversation to the clipboard as Markdown (falling back to a
  manual copy-from-overlay when the browser blocks the automatic clipboard
  write). No PDF/HTML/JSON/DOCX/ZIP export, no settings, no scroll-to-load —
  see `bookmarklet/README.md` for install steps and full limitations.
- Popup now shows a short "What's new in vX.Y.Z.W" panel, sourced from this
  file, the first time it opens after an update — once per version, then
  never again for that version.
- New opt-in setting "Scrub secrets in local exports": redacts likely API
  keys, tokens, and email addresses from files you save or copy locally
  (Markdown, PDF, HTML, JSON, DOCX, ZIP, clipboard) — handy before sharing
  an export or dropping it into a synced folder. Off by default; the
  existing upload scrubbing for Gist/Notion/webhooks is unchanged.
- The "Generate table of contents" setting now also applies to PDF exports
  and the print/preview page, matching Markdown and HTML exports. Previously
  PDF output was unaffected by this setting despite the feature having
  shipped in 0.4.31.0 (#6).
- Settings now follow you across signed-in devices for a small set of
  non-sensitive preferences (default export format, table of contents,
  YAML front matter, etc.) via browser sync. Tokens, local file paths,
  and vault handles always stay local-only on each machine.
- Experimental support for Qwen (chat.qwen.ai): message extraction, Qwen's
  div-based paragraph rendering, and citation-badge resolution against a
  page's "Search sources" list. Adapted from lpslp/inkpour's Qwen commits
  — the fork's Monaco-editor code-block reconstruction and collapsible
  "thinking" side-panel extraction were left out as out-of-scope follow-ups.
- Gemini's inline citation "chips" (`<source-inline-chip>`, no real link
  until hovered) now resolve to a real URL: Inkpour briefly hovers each chip
  during export and reads the link Gemini reveals, emitting it as a `[^N]`
  footnote with a `**Sources:**` entry — the same format every other
  platform's citations use. Adapted from lpslp/inkpour's chip-resolution
  commit (routed through Inkpour's existing citation-footnote machinery
  instead of the fork's own inline-link format). New Settings toggle
  "Resolve Gemini source links" (on by default) lets you skip this on chats
  with many citations, where hovering each one can add noticeable time.

### Changed
- NotebookLM citations now export in the same `[^N]` footnote format used by
  Gemini, Perplexity, and Google AI Mode, with a `**Sources:**` block listing
  each one — instead of NotebookLM's own bare `[N]` list with no per-citation
  entry. NotebookLM's UI doesn't expose a source URL, so each footnote
  degrades to a plain "NotebookLM source N" label rather than a link, but no
  citation is dropped.

### Fixed
- Accessibility pass on the popup and Settings pages: the export-format menu
  is now fully keyboard-navigable (arrow keys, Home/End, Escape returns focus)
  and announces the selected format to screen readers; every Settings control
  and toggle switch now has a proper accessible name; toggles show a visible
  focus ring when tabbed to; export status messages are announced as they
  appear; and several low-contrast text colors (muted grey and amber warning
  text in light mode) were darkened to meet WCAG AA.
- Export filenames now handle edge cases that previously produced broken or
  invalid names: very long titles could exceed the 255-byte filesystem
  filename limit (the old 100-character cut counted UTF-16 units, so CJK or
  emoji-heavy titles blew past it) and could split an emoji or accented
  character in half at the cut point; titles matching Windows-reserved device
  names (CON, PRN, AUX, NUL, COM1–9, LPT1–9) produced files Windows refuses
  to create; emoji and decomposed accents (combining marks) in titles were
  stripped to dashes instead of being preserved; and a truncated name could
  end in a stray dash.
- Microsoft Edge Add-ons auto-submit wired into `release.yml`'s new
  `publish-edge` job — no extension code changed. Edge's package validator
  is stricter than Chrome's about the manifest's dual `background`
  keys (`service_worker` + `scripts`, the latter a fallback for older
  Firefox versions) — the Edge submission zip has `scripts` stripped
  before upload; Firefox and Chrome are unaffected.

## [0.4.31.2] - 2026-09-14

### Added
- Chrome Web Store auto-submit wired into `release.yml`'s `publish-chrome`
  job — no extension code changed from 0.4.31.1. This release exists to
  exercise that pipeline end-to-end for the first time.

## [0.4.31.1] - 2026-09-14

### Fixed
- `release.yml`'s Firefox (AMO) submission step passed `--use-submission-api`
  to `web-ext sign`, a flag removed in web-ext v8+ (folded into default
  behavior) — v0.4.31.0's AMO auto-submit failed as a result. Dropped the
  flag and pinned `web-ext@10` to avoid the same drift again. No extension
  code changed from 0.4.31.0.

## [0.4.31.0] - 2026-09-14

### Added
- Table of contents for Markdown and HTML exports (closes #6): when
  "Generate table of contents" is enabled and a chat has 3+ user turns,
  a clickable "Contents" block is prepended listing each user question
  (short, plain-text label) linking down to that turn — mirroring
  ChatGPT's own in-chat conversation navigator. Skipped for short chats
  where a TOC would just be noise. PDF output is unaffected.
- Debug mode: a "Probe AI Mode" button that fills a test prompt into
  Google AI Mode and reports which page elements end up wrapping it —
  for diagnosing why extraction sometimes finds nothing there.
- Experimental export support for duck.ai (closes #10).

### Fixed
- DeepSeek export was broken after a site DOM redesign; extractor
  rewritten against the current markup (closes #9).
- Gemini's lazy-loaded long chats only captured part of the
  conversation on export; scroll-to-load now recognizes Gemini's
  scroll container (closes #8).
- The floating export button overlapped Google AI Mode's own Send
  button; given extra clearance on that surface only (closes #11).

## [0.4.30.1] - 2026-07-27

### Fixed
- Settings' "Import debug" and "PDF fuzzer" links were dead in every
  installed build — the release zip was accidentally excluding the whole
  `debug/` folder those pages live in. Fixed; personal test fixtures stay
  excluded as before.

## [0.4.30.0] - 2026-07-23

### Added
- Notion export — send a conversation straight to a Notion page (bring your
  own integration token + page ID).
- Direct-to-vault saving (Chrome/Edge) — write exports straight to a folder
  on disk instead of downloading, via a one-time folder picker.
- Batch export (ChatGPT + Claude) — tick several past conversations from
  the platform's own history sidebar and export them all as one ZIP.
  **Pending a live end-to-end test before this is fully verified.**

### Fixed
- ChatGPT Canvas code blocks now get a language tag on the code fence.
- Google AI Mode: fixed every turn appearing duplicated in exports.
- Footnote numbering no longer collides across messages in the same export.
- Missing `api.notion.com` permission needed for the new Notion export.

### Changed
- Settings now autosave (no more losing changes by navigating away before
  hitting Save).
- Settings page sections are now collapsible, for easier scanning.
- Context-menu export entries only appear on supported chat sites.
- Obsidian-flavored front matter now always includes a `type: ai-chat` key.
- The toolbar icon now turns green on supported AI chat sites, replacing
  the old small "ON" badge — much easier to spot at a glance.
- The popup's export buttons are now a compact picker: Copy MD and ZIP stay
  one click away as before, and every other format is chosen from a
  dropdown, then run with a separate Export button — picking a format no
  longer fires it immediately, so there's always a chance to change your
  mind before a Gist/Notion upload (or any other export) actually runs.
- Renamed "Copy HTML" to "Copy" and moved it directly under the HTML
  option in that dropdown, so it reads as the clipboard version of the
  HTML export rather than an unrelated action.
- The export dropdown's caret is now bigger and flips direction while
  open, and every option now shows a small icon (download / copy / upload)
  indicating where it goes, instead of a few options spelling that out
  in words.

## [0.4.28.1] - 2026-07-17
### Fixed
- Google AI Mode turn-duplication bug.
### Added
- Settings page autosave + sticky save bar.
### Docs
- README links to the published Firefox/Chrome store listings.

## [0.4.28.0] - 2026-07-17
### Fixed
- Verified and corrected several experimental extractors (Perplexity,
  NotebookLM, Venice); dropped Phind (site changed); added meta.ai/arena.ai
  domains.

## [0.4.27.4] - 2026-07-16
### Fixed
- Minor fixes from the PDF-import debug pass.

## [0.4.27.3] - 2026-07-16
### Fixed
- Small stability fixes.

## [0.4.27.2] - 2026-07-16
### Added
- Debug-mode PDF import: paste a printed/exported PDF of an AI chat back in
  through the import button.

## [0.4.27.1] - 2026-07-13
### Fixed
- A stale pending import no longer overrides a live, currently-open
  supported chat tab.

## [0.4.27.0] - 2026-07-12
### Added
- Clipboard-paste import — paste a copied chat transcript in and Inkpour
  reconstructs the conversation.
- Gist exports now include copy/share links.
### Fixed
- An i18n locale-override bug; a History-persistence bug.

## [0.4.26.1] - 2026-07-12
### Fixed
- Resolved an unresolved `__MSG_x__` placeholder appearing in release
  titles.

## [0.4.26.0] - 2026-07-12
### Added
- Full interface translation: 26 locales, with right-to-left layout support
  for Arabic/Persian.

## [0.4.25.0] - 2026-07-11
### Fixed
- Manifest cleanup (resolved leftover merge-conflict markers).

## [0.4.24.2] - 2026-07-11
### Fixed
- Replaced unsafe `innerHTML` assignments with safe DOM APIs; fixed the
  Perplexity, Mistral, Pi.ai, Character.AI, Venice, and lmarena extractors.

## [0.4.24.1] - 2026-07-11
### Fixed
- Release script housekeeping.

## [0.4.24.0] - 2026-07-07
### Added
- In-page scroll progress indicator during export.
- Obsidian vault path setting.
- NotebookLM inline citation numbers in exports.

## [0.4.23.4] - 2026-07-07
### Fixed
- Replaced an `innerHTML` assignment for the Gist URL with a safe DOM API;
  hardened history's stored Gist URL handling.

## [0.4.23.3] - 2026-07-07
### Fixed
- Firefox AMO manifest: corrected `data_collection_permissions` to
  `required: ["none"]` per spec.

## [0.4.23.2] - 2026-07-07
### Fixed
- Firefox AMO manifest: added required `data_collection_permissions` field.

## [0.4.23.1] - 2026-07-07
### Fixed
- Firefox AMO (Manifest V3) compliance: added the required
  `browser_specific_settings` Gecko ID.

## [0.4.2] - 2026-07-06
### Added
- Four new extractors: lmarena, Character.AI, Cohere, Pi.ai.
- Safari scaffold (manual Xcode build, not store-published).
- Fuzzy search in export history; parallel multi-format export; DOCX
  polish (nested lists, tables, hyperlinks); HTML export from the in-page
  floating button.
### Fixed
- Tracking parameters (UTM, gclid, fbclid, msclkid, …) are now stripped
  from the recorded source URL.
- Safari downloads polyfill for browsers without the native downloads API.

## [0.2.3] - 2026-07-05
### Added
- DOCX export, export history with search, GitHub Gist upload, webhook-on-
  export, a personal notes field, reading-time estimate, lifetime export
  stats.
- New extractors: z.ai, Google AI Search, Groq Playground.
- Smart export-title fallback; filename tokens (`{msgcount}`, `{words}`,
  `{time}`).

## [0.2.0] - 2026-07-05
### Added
- Initial public release (as "Babelfish Exporter", renamed to Inkpour
  shortly after). Cross-browser support (Chrome/Edge/Brave), settings page,
  Markdown/PDF/HTML export of AI chat conversations.
