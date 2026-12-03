---
title: "Translate default e-mail templates and let the admin pick their language (#384)"
type: feature
ticket: ""
created: "2026-12-03"
status: built
baseline_revision: "9a14ec42445b8ac0f4d5cede1225f61308c07485"
route: full
route_source: auto
risk: medium
review: quick
review_source: pinned
lenses_ran: [quick]
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The default share, verification and password-reset e-mails (and the access notification) are hard-coded in English, so users of a French, Italian, etc. instance get English e-mails unless the admin rewrites every template. GitHub issue #384.

**Approach:** Move the default copy into the 7 locale files and build the default templates from it. A new admin setting "e-mail templates language" picks which language the default templates use. Customised templates are never touched.

## Boundaries & Constraints

**Always:** Same HTML layout and placeholders (`{{appName}}`, `{{shareTitle}}`, `{{shareUrl}}`, `{{verifyUrl}}`, `{{resetUrl}}`) in every language; English output stays byte-identical to today; a template saved by the admin always wins over defaults; unset language falls back to `NEXT_PUBLIC_DEFAULT_LOCALE`, then `en`; all 7 locales (en, fr, es, de, nl, pl, it) updated; user-facing admin text added to all locales.

**Never:** No per-recipient language (users have no stored language); no automatic rewrite of templates the admin already customised; no new dependency.

## I/O & Edge-Case Matrix

| Scenario                    | Input / State                                                | Expected Output / Behavior                   | Error Handling                   |
| --------------------------- | ------------------------------------------------------------ | -------------------------------------------- | -------------------------------- |
| Default, no setting         | `emailTemplatesLocale` null, env unset, template column null | English e-mail, identical to today           | None                             |
| Language chosen             | `emailTemplatesLocale = "fr"`, template null                 | French subject, HTML and text                | None                             |
| Customised template         | column non-null, language `fr`                               | Custom text rendered, not the French default | None                             |
| Invalid language            | PATCH `emailTemplatesLocale: "xx"`                           | 400                                          | `INVALID_REQUEST`, nothing saved |
| Clear language              | PATCH `emailTemplatesLocale: null`                           | Falls back to env default                    | None                             |
| Stored locale later removed | DB holds an unsupported code                                 | Behaves as unset                             | None                             |
| Quote in copy               | French/Italian text with `'`                                 | Valid HTML, no broken markup                 | None                             |

</frozen-after-approval>

## Code Map

- `src/lib/email-templates.ts` -- English `DEFAULT_*` constants, `render*Email`, sanitiser. Keep exports; build defaults from locale strings; `render*Email` take an optional `locale`.
- `src/lib/i18n-server.ts` -- `translate()`, `SUPPORTED_LOCALES`; reuse, do not duplicate.
- `src/lib/email.ts` -- senders pass the settings locale; `sendAccessNotificationEmail` hard-codes English subject/body.
- `src/app/api/admin/email-templates/route.ts` (+ `preview/`, `test/`) -- GET returns `defaults` for the chosen language; PATCH validates the language; preview/test render with it.
- `src/components/admin/EmailTemplatesTab.tsx` -- add language `Select` (`src/components/ui/Select.tsx`); labels from `languages` in `src/i18n/client.ts`.
- `prisma/schema.prisma` Settings "Email Templates" block -- new `emailTemplatesLocale String?`, plus a migration.
- `src/i18n/locales/*.json` -- new `email.*` copy and `admin.email_templates.*` keys. The parity test (`src/__tests__/i18n`) checks keys and placeholders.
- Tests to extend: `src/__tests__/lib/email-templates.test.ts`, `email.test.ts`.

## Tasks & Acceptance

**Execution:**

- [x] `prisma/schema.prisma`, `prisma/migrations/<ts>_add_email_templates_locale/migration.sql` -- add nullable column -- stores the admin's choice
- [x] `src/i18n/locales/*.json` -- add `email.{share,verify,reset,access}` copy (subject, heading, body, button, copy_url, expires, ignore, text) and admin UI keys, translated in all 7 locales -- single source for defaults
- [x] `src/lib/email-templates.ts` -- `getDefaultTemplates(locale)`, `resolveEmailLocale()`, optional `locale` on `render*Email`; keep English `DEFAULT_*` -- one HTML builder, per-locale strings
- [x] `src/lib/email.ts` -- read the locale from settings for all four senders, translate the access notification -- real e-mails follow the setting
- [x] `src/app/api/admin/email-templates/{route,preview/route,test/route}.ts` -- expose, validate and use the language -- admin preview matches what is sent
- [x] `src/components/admin/EmailTemplatesTab.tsx` -- language select with a hint that "Reset to defaults" applies it to a customised template -- the issue's UI ask
- [x] tests -- one per I/O row, every locale keeps all placeholders, HTML has no unescaped breakage

**Acceptance Criteria:**

- Given language `it` and no custom template, when a verification e-mail is sent, then subject, HTML and text are Italian and contain the verify URL.
- Given a customised share template, when the language changes, then the next share e-mail still uses the custom text.
- Given the admin picks a language in the tab, when they press "Reset to defaults" on a template, then the editor shows that language's default.

## Implementation Notes

## Plan Change Log

## Review Triage Log

Pass 1 (quick lens). Verdict counts: high 0, medium 1, low 1, false 0.

- medium / patch -- Changing the language discarded unsaved edits in `EmailTemplatesTab.tsx`. Verified in the browser: the defaults reload reset all three fields. Fixed: unsaved fields survive a language change (`keptEditsRef`); "Reset to defaults" still overrides them. Re-tested in the browser.
- low / patch -- Save and reset kept a stale language and defaults when another admin changed them. Verified from the responses: both now carry `emailTemplatesLocale` and `defaults`. Fixed: both handlers merge them. Re-tested in the browser.

## Design Notes

Copy lives in the locale JSON so the existing parity test guards placeholders. `{{vars}}` stay in the strings and are filled by `renderTemplate`, not by `translate()` params. Apostrophes and `<strong>` in copy are written as HTML-safe fragments.

Existing installs with `NEXT_PUBLIC_DEFAULT_LOCALE` set will now get default e-mails in that language, which matches their UI; others stay English.

## Verification

**Commands:**

- `npx prisma generate && npx tsc --noEmit` -- expected: no errors
- `npm test -- --testPathPattern="email|i18n"` -- expected: all pass
- `npm run lint` -- expected: no errors

**Manual checks (if no CLI):**

- In a browser: admin → E-mail templates, switch language, check live preview, "Reset to defaults", and a test e-mail against a local SMTP sink.
