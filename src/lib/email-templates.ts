import sanitizeHtml from "sanitize-html";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  translate,
  type SupportedLocale,
} from "@/lib/i18n-server";

export type EmailType = "share" | "verify" | "reset";

/** Variables available inside share-email templates. */
export interface ShareTemplateVars {
  appName: string;
  shareTitle: string;
  shareUrl: string;
}

/** Variables available inside verification-email templates. */
export interface VerifyTemplateVars {
  appName: string;
  verifyUrl: string;
}

/** Variables available inside password-reset email templates. */
export interface ResetTemplateVars {
  appName: string;
  resetUrl: string;
}

/** The subject, HTML and plain-text bodies of one default template. */
export interface DefaultTemplate {
  subject: string;
  html: string;
  text: string;
}

const BUTTON_STYLE =
  "display: inline-block; margin: 16px 0; padding: 12px 24px; background: #3B82F6; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600;";

/**
 * The one HTML layout shared by every default template and every language. The `email.<type>.*`
 * strings of the locale files are trusted HTML fragments (apostrophes written as `&#39;`);
 * `{{vars}}` stay in them and are filled later by `renderTemplate`.
 */
function buildDefaultHtml(
  locale: SupportedLocale,
  type: EmailType,
  urlVar: string,
  notes: readonly string[]
): string {
  const t = (field: string) => translate(locale, `email.${type}.${field}`);
  const noteParagraphs = notes
    .map((field) => `  <p style="color: #6B7280; font-size: 14px;">${t(field)}</p>\n`)
    .join("");
  return `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
  <h2 style="color: #111827;">${t("heading")}</h2>
  <p style="color: #374151;">${t("body")}</p>
  <a href="{{${urlVar}}}"
     style="${BUTTON_STYLE}">
    ${t("button")}
  </a>
${noteParagraphs}  <hr style="border: none; border-top: 1px solid #E5E7EB; margin: 24px 0;" />
  <p style="color: #9CA3AF; font-size: 12px;">${t("copy_url")} {{${urlVar}}}</p>
</div>`;
}

/**
 * Locale used for default templates: the admin's choice when it is a supported language,
 * otherwise the instance default (`NEXT_PUBLIC_DEFAULT_LOCALE`, then English).
 */
export function resolveEmailLocale(locale?: string | null): SupportedLocale {
  return isSupportedLocale(locale) ? locale : DEFAULT_LOCALE;
}

/** Default share, verification and password-reset templates, in the given language. */
export function getDefaultTemplates(locale?: string | null): Record<EmailType, DefaultTemplate> {
  const l = resolveEmailLocale(locale);
  const tr = (type: EmailType, field: string) => translate(l, `email.${type}.${field}`);
  return {
    share: {
      subject: tr("share", "subject"),
      html: buildDefaultHtml(l, "share", "shareUrl", []),
      text: tr("share", "text"),
    },
    verify: {
      subject: tr("verify", "subject"),
      html: buildDefaultHtml(l, "verify", "verifyUrl", ["expires", "ignore"]),
      text: tr("verify", "text"),
    },
    reset: {
      subject: tr("reset", "subject"),
      html: buildDefaultHtml(l, "reset", "resetUrl", ["expires", "ignore"]),
      text: tr("reset", "text"),
    },
  };
}

// English defaults, kept as constants for callers that do not care about the language.
const EN_DEFAULTS = getDefaultTemplates("en");

export const DEFAULT_SHARE_SUBJECT = EN_DEFAULTS.share.subject;
export const DEFAULT_SHARE_HTML = EN_DEFAULTS.share.html;
export const DEFAULT_SHARE_TEXT = EN_DEFAULTS.share.text;
export const DEFAULT_VERIFY_SUBJECT = EN_DEFAULTS.verify.subject;
export const DEFAULT_VERIFY_HTML = EN_DEFAULTS.verify.html;
export const DEFAULT_VERIFY_TEXT = EN_DEFAULTS.verify.text;
export const DEFAULT_RESET_SUBJECT = EN_DEFAULTS.reset.subject;
export const DEFAULT_RESET_HTML = EN_DEFAULTS.reset.html;
export const DEFAULT_RESET_TEXT = EN_DEFAULTS.reset.text;

function escapeHtml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Strips scripts, inline event handlers and `javascript:` URIs from an admin-supplied HTML
 * template, so DB-stored templates cannot carry active payloads.
 */
export function sanitizeEmailHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.filter(
      (tag) => tag !== "script" && tag !== "style"
    ),
    allowedAttributes: {
      a: ["href", "name", "target", "rel", "style"],
      div: ["style"],
      p: ["style"],
      h1: ["style"],
      h2: ["style"],
      h3: ["style"],
      h4: ["style"],
      h5: ["style"],
      h6: ["style"],
      span: ["style"],
      strong: ["style"],
      em: ["style"],
      hr: ["style"],
      "*": ["style"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesAppliedToAttributes: ["href", "src", "cite"],
    allowProtocolRelative: false,
  });
}

/** Replaces `{{variable}}` placeholders. Pass `escapeVars = false` for plain-text templates so URLs stay intact. */
export function renderTemplate(
  template: string,
  vars: Record<string, string>,
  escapeVars = true
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (Object.hasOwn(vars, key)) {
      const value = vars[key];
      return escapeVars ? escapeHtml(value) : value;
    }
    return match;
  });
}

/** Admin-saved templates; a missing or empty field falls back to the default of the chosen language. */
export interface EmailTemplateOverrides {
  subject?: string | null;
  html?: string | null;
  text?: string | null;
}

/** Render a share email from raw template strings (or the defaults of `locale`). */
export function renderShareEmail(
  vars: ShareTemplateVars,
  templates?: EmailTemplateOverrides,
  locale?: string | null
): { subject: string; html: string; text: string } {
  const defaults = getDefaultTemplates(locale).share;
  const varMap: Record<string, string> = {
    appName: vars.appName,
    shareTitle: vars.shareTitle,
    shareUrl: vars.shareUrl,
  };

  const subjectTpl = templates?.subject || defaults.subject;
  const htmlTpl = sanitizeEmailHtml(templates?.html || defaults.html);
  const textTpl = templates?.text || defaults.text;

  return {
    subject: renderTemplate(subjectTpl, varMap, false),
    html: renderTemplate(htmlTpl, varMap, true),
    text: renderTemplate(textTpl, varMap, false),
  };
}

/** Render a verification email from raw template strings (or defaults). */
export function renderVerifyEmail(
  vars: VerifyTemplateVars,
  templates?: EmailTemplateOverrides,
  locale?: string | null
): { subject: string; html: string; text: string } {
  const defaults = getDefaultTemplates(locale).verify;
  const varMap: Record<string, string> = {
    appName: vars.appName,
    verifyUrl: vars.verifyUrl,
  };

  const subjectTpl = templates?.subject || defaults.subject;
  const htmlTpl = sanitizeEmailHtml(templates?.html || defaults.html);
  const textTpl = templates?.text || defaults.text;

  return {
    subject: renderTemplate(subjectTpl, varMap, false),
    html: renderTemplate(htmlTpl, varMap, true),
    text: renderTemplate(textTpl, varMap, false),
  };
}

/** Render a password-reset email from raw template strings (or defaults). */
export function renderResetEmail(
  vars: ResetTemplateVars,
  templates?: EmailTemplateOverrides,
  locale?: string | null
): { subject: string; html: string; text: string } {
  const defaults = getDefaultTemplates(locale).reset;
  const varMap: Record<string, string> = {
    appName: vars.appName,
    resetUrl: vars.resetUrl,
  };

  const subjectTpl = templates?.subject || defaults.subject;
  const htmlTpl = sanitizeEmailHtml(templates?.html || defaults.html);
  const textTpl = templates?.text || defaults.text;

  return {
    subject: renderTemplate(subjectTpl, varMap, false),
    html: renderTemplate(htmlTpl, varMap, true),
    text: renderTemplate(textTpl, varMap, false),
  };
}

/** Render the "your share was opened" notification (plain text, no admin-editable template). */
export function renderAccessNotificationEmail(
  vars: { appName: string; shareUrl: string; when: string },
  locale?: string | null
): { subject: string; text: string } {
  const l = resolveEmailLocale(locale);
  const varMap: Record<string, string> = { ...vars };
  return {
    subject: renderTemplate(translate(l, "email.access.subject"), varMap, false),
    text: renderTemplate(translate(l, "email.access.text"), varMap, false),
  };
}
