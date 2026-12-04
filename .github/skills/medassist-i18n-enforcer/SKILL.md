---
name: medassist-i18n-enforcer
description: Enforce translation-key-based UI copy across all supported MedAssist locales, including equivalent requests phrased in German.
---

# Skill Instructions

Use this skill when changing frontend UI text, form labels, alerts, dialogs, or page content.

## Rules

- Do not hardcode new user-facing strings in React components.
- Use translation keys via `t("...")`.
- Add or update matching keys in:
  - `frontend/src/i18n/en.json`
  - `frontend/src/i18n/de.json`
  - `frontend/src/i18n/pt-PT.json`
  - `frontend/src/i18n/es-ES.json`
- Preserve locale-specific plural forms and compatible interpolation variables.
- Keep semantic key naming consistent with existing namespaces.

## Validation

1. Every new UI string has a key.
2. Entries are present in all four catalogs, with locale-appropriate plural forms.
3. No fallback-to-English hardcoded text remains in JSX.

## Response Format

List:

- New keys added
- Files where keys were used
- Any intentionally unchanged text and reason
