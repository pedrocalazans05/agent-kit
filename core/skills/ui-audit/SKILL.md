---
name: ui-audit
description: >-
  Deterministic Playwright UI/WCAG 2.2 AA accessibility and responsive overflow
  auditor (ui-audit). Captures compact plain-text accessibility tree snapshots,
  horizontal overflow, landmarks/headings, ARIA/focusables, target sizes,
  color contrast, and optional axe-core results in ~400-800 tokens without screenshots.
---

# Deterministic UI & Accessibility Audit (`ui-audit`)

Use `ui-audit` (fallback `C:\Users\Pedro\agent-kit\bin\ui-audit.cmd` if PATH hasn't refreshed in an existing shell) instead of dumping raw screenshots or DOM blobs when verifying a live `localhost` or preview UI.

## Command Usage

```powershell
# Default mobile (375x812) + desktop (1440x900) compact plain-text report (<= 3000 chars)
ui-audit http://127.0.0.1:3000

# Custom viewports, optional @axe-core/playwright pass, or JSON output
ui-audit http://localhost:5173 --viewports 375x812,768x1024,1440x900 --axe
ui-audit http://localhost:3000 --max-chars 4000 --json
```

## What It Checks

- **Accessibility snapshot:** Compact ARIA role/name tree (`locator('body').ariaSnapshot()`).
- **Horizontal overflow:** `scrollWidth > clientWidth` + top overflowing element selectors.
- **Landmarks & headings:** Presence of `<header>`/`<nav>`/`<main>`/`<footer>` landmarks and skipped heading levels / missing `<h1>`.
- **ARIA, focusables & WCAG 2.2 AA targets:** Unlabeled links/buttons, inputs missing `<label>`/`aria-label`, `<img>` missing `alt`, positive `tabindex`, and interactive targets `< 24x24px`.
- **Color contrast:** Samples visible leaf text elements for WCAG `4.5:1` (normal) / `3.0:1` (large text).
- **`--axe` (optional):** Runs `@axe-core/playwright` if installed locally or globally.

## Notes

- Only `http:` and `https:` URLs are accepted.
- Always start/stop any temporary dev server via `manage_task` before finishing.
