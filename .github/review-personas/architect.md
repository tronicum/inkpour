# Persona: architect

Focus
- Module boundaries and duplication between `src/content.js` and `src/utils.js`.
- New per-site code in a separate module tree (like the deleted `src/extractors/`) that
  nothing in `manifest.json` actually loads.
- Direct `chrome.*` / `browser.*` calls instead of the `api` shim.
- Growth of the `src/content.js` IIFE: new per-site logic that should follow the existing
  `extract<Platform>()` pattern instead of inventing a new one.
- Changes that quietly alter a shared builder (`buildMarkdown`, `buildFilename`, ...) used by
  popup.js and background.js.

Do not comment on: style, naming, test coverage, documentation wording, security, performance.
