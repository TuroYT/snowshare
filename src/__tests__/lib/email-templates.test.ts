/**
 * @jest-environment node
 */

/**
 * Tests for email template rendering utilities (src/lib/email-templates.ts)
 */

import {
  renderTemplate,
  renderShareEmail,
  renderVerifyEmail,
  renderResetEmail,
  sanitizeEmailHtml,
  DEFAULT_RESET_SUBJECT,
  DEFAULT_RESET_HTML,
  DEFAULT_RESET_TEXT,
  DEFAULT_SHARE_SUBJECT,
  DEFAULT_SHARE_HTML,
  DEFAULT_SHARE_TEXT,
  DEFAULT_VERIFY_SUBJECT,
  DEFAULT_VERIFY_HTML,
  DEFAULT_VERIFY_TEXT,
  getDefaultTemplates,
  resolveEmailLocale,
  renderAccessNotificationEmail,
} from "@/lib/email-templates";
import { SUPPORTED_LOCALES } from "@/lib/i18n-server";

describe("email-templates", () => {
  // ─── renderTemplate ─────────────────────────────────────────────────────────

  describe("renderTemplate", () => {
    it("replaces known placeholders", () => {
      expect(renderTemplate("Hello {{name}}!", { name: "World" }, false)).toBe("Hello World!");
    });

    it("leaves unknown placeholders unchanged", () => {
      expect(renderTemplate("{{unknown}}", { name: "World" }, false)).toBe("{{unknown}}");
    });

    it("HTML-escapes values when escapeVars=true (default)", () => {
      const result = renderTemplate("<p>{{val}}</p>", { val: "<script>alert(1)</script>" });
      expect(result).toContain("&lt;script&gt;");
      expect(result).not.toContain("<script>");
    });

    it("does NOT HTML-escape values when escapeVars=false", () => {
      const result = renderTemplate("{{val}}", { val: "<b>bold</b>" }, false);
      expect(result).toBe("<b>bold</b>");
    });

    it("replaces multiple occurrences of the same placeholder", () => {
      const result = renderTemplate("{{x}} and {{x}}", { x: "foo" }, false);
      expect(result).toBe("foo and foo");
    });

    it("escapes ampersands in HTML mode", () => {
      const result = renderTemplate("{{val}}", { val: "A&B" }, true);
      expect(result).toBe("A&amp;B");
    });

    it("escapes double quotes in HTML mode", () => {
      const result = renderTemplate('href="{{val}}"', { val: 'say "hi"' }, true);
      expect(result).toBe('href="say &quot;hi&quot;"');
    });
  });

  // ─── renderShareEmail ────────────────────────────────────────────────────────

  describe("renderShareEmail", () => {
    const vars = {
      appName: "TestApp",
      shareTitle: "my-file.pdf",
      shareUrl: "https://example.com/f/abc",
    };

    it("returns rendered subject using default template when no custom template provided", () => {
      const { subject } = renderShareEmail(vars);
      expect(subject).toContain("my-file.pdf");
      expect(subject).toContain("TestApp");
    });

    it("returns rendered HTML using default template", () => {
      const { html } = renderShareEmail(vars);
      expect(html).toContain("https://example.com/f/abc");
      expect(html).toContain("TestApp");
    });

    it("returns rendered text using default template", () => {
      const { text } = renderShareEmail(vars);
      expect(text).toContain("https://example.com/f/abc");
    });

    it("uses custom subject template when provided", () => {
      const { subject } = renderShareEmail(vars, {
        subject: "Download {{shareTitle}} from {{appName}}",
      });
      expect(subject).toBe("Download my-file.pdf from TestApp");
    });

    it("uses custom HTML template when provided", () => {
      const { html } = renderShareEmail(vars, { html: "<a href='{{shareUrl}}'>Get it</a>" });
      expect(html).toContain("https://example.com/f/abc");
    });

    it("uses custom text template when provided", () => {
      const { text } = renderShareEmail(vars, { text: "URL: {{shareUrl}}" });
      expect(text).toBe("URL: https://example.com/f/abc");
    });

    it("HTML-escapes shareTitle in HTML template", () => {
      const xssVars = { ...vars, shareTitle: "<script>alert(1)</script>" };
      const { html } = renderShareEmail(xssVars);
      expect(html).toContain("&lt;script&gt;");
      expect(html).not.toContain("<script>alert");
    });

    it("does NOT HTML-escape shareTitle in text template", () => {
      const xssVars = { ...vars, shareTitle: "<script>" };
      const { text } = renderShareEmail(xssVars);
      expect(text).toContain("<script>");
    });

    it("falls back to defaults when templates are null", () => {
      const { subject, html, text } = renderShareEmail(vars, {
        subject: null,
        html: null,
        text: null,
      });
      expect(subject).toBeTruthy();
      expect(html).toBeTruthy();
      expect(text).toBeTruthy();
    });
  });

  // ─── renderVerifyEmail ───────────────────────────────────────────────────────

  describe("renderVerifyEmail", () => {
    const vars = {
      appName: "TestApp",
      verifyUrl: "https://example.com/auth/verify-email?token=abc&email=u%40e.com",
    };

    it("returns rendered subject using default template", () => {
      const { subject } = renderVerifyEmail(vars);
      expect(subject).toContain("TestApp");
    });

    it("returns rendered HTML containing verifyUrl", () => {
      const { html } = renderVerifyEmail(vars);
      // URL has & escaped to &amp; in HTML mode
      expect(html).toContain("https://example.com/auth/verify-email?token=abc");
      expect(html).toContain("u%40e.com");
    });

    it("returns rendered text containing verifyUrl", () => {
      const { text } = renderVerifyEmail(vars);
      expect(text).toContain(vars.verifyUrl);
    });

    it("uses custom subject when provided", () => {
      const { subject } = renderVerifyEmail(vars, { subject: "Confirm {{appName}} account" });
      expect(subject).toBe("Confirm TestApp account");
    });

    it("uses custom HTML when provided", () => {
      const { html } = renderVerifyEmail(vars, { html: "URL: {{verifyUrl}}" });
      // verifyUrl is HTML-escaped in HTML mode - & becomes &amp;
      expect(html).toContain("https://example.com/auth/verify-email?token=abc");
    });

    it("falls back to defaults when templates are null", () => {
      const { subject, html, text } = renderVerifyEmail(vars, {
        subject: null,
        html: null,
        text: null,
      });
      expect(subject).toBeTruthy();
      expect(html).toBeTruthy();
      expect(text).toBeTruthy();
    });
  });

  // ─── Default template constants ───────────────────────────────────────────────

  describe("default template constants", () => {
    it("DEFAULT_SHARE_SUBJECT contains expected placeholders", () => {
      expect(DEFAULT_SHARE_SUBJECT).toContain("{{shareTitle}}");
      expect(DEFAULT_SHARE_SUBJECT).toContain("{{appName}}");
    });

    it("DEFAULT_SHARE_HTML contains expected placeholders", () => {
      expect(DEFAULT_SHARE_HTML).toContain("{{shareUrl}}");
      expect(DEFAULT_SHARE_HTML).toContain("{{appName}}");
    });

    it("DEFAULT_SHARE_TEXT contains expected placeholders", () => {
      expect(DEFAULT_SHARE_TEXT).toContain("{{shareTitle}}");
      expect(DEFAULT_SHARE_TEXT).toContain("{{shareUrl}}");
    });

    it("DEFAULT_VERIFY_SUBJECT contains expected placeholders", () => {
      expect(DEFAULT_VERIFY_SUBJECT).toContain("{{appName}}");
    });

    it("DEFAULT_VERIFY_HTML contains expected placeholders", () => {
      expect(DEFAULT_VERIFY_HTML).toContain("{{verifyUrl}}");
      expect(DEFAULT_VERIFY_HTML).toContain("{{appName}}");
    });

    it("DEFAULT_VERIFY_TEXT contains expected placeholders", () => {
      expect(DEFAULT_VERIFY_TEXT).toContain("{{verifyUrl}}");
      expect(DEFAULT_VERIFY_TEXT).toContain("{{appName}}");
    });
  });

  // ─── sanitizeEmailHtml ────────────────────────────────────────────────────────

  describe("sanitizeEmailHtml", () => {
    it("removes <script> blocks", () => {
      const result = sanitizeEmailHtml("<p>Hi</p><script>alert(1)</script>");
      expect(result).not.toContain("<script>");
      expect(result).not.toContain("alert(1)");
      expect(result).toContain("<p>Hi</p>");
    });

    it("removes <script> blocks with attributes", () => {
      const result = sanitizeEmailHtml('<script type="text/javascript">evil()</script>');
      expect(result).not.toContain("evil");
    });

    it("removes inline event handlers", () => {
      const result = sanitizeEmailHtml('<a href="x" onclick="evil()">click</a>');
      expect(result).not.toContain("onclick");
      expect(result).not.toContain("evil()");
      expect(result).toContain("<a");
      expect(result).toContain("click</a>");
    });

    it("removes javascript: protocol in href", () => {
      const result = sanitizeEmailHtml('<a href="javascript:alert(1)">link</a>');
      expect(result).not.toContain("javascript:");
    });

    it("removes javascript: in mixed case", () => {
      const result = sanitizeEmailHtml('<a href="JavaScript:void(0)">x</a>');
      expect(result).not.toContain("JavaScript:");
    });

    it("preserves safe HTML untouched", () => {
      const safe = '<div style="color:red"><p>Hello <strong>World</strong></p></div>';
      expect(sanitizeEmailHtml(safe)).toBe(safe);
    });

    it("share email with malicious HTML template has script stripped", () => {
      const { html } = renderShareEmail(
        { appName: "App", shareTitle: "file", shareUrl: "https://example.com/f/x" },
        { html: "<p>{{shareTitle}}</p><script>steal()</script>" }
      );
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("steal()");
      expect(html).toContain("<p>file</p>");
    });

    it("verify email with event-handler template has handler stripped", () => {
      const { html } = renderVerifyEmail(
        { appName: "App", verifyUrl: "https://example.com/verify" },
        { html: '<a href="{{verifyUrl}}" onmouseover="evil()">Verify</a>' }
      );
      expect(html).not.toContain("onmouseover");
      expect(html).not.toContain("evil()");
    });
  });

  // ─── renderResetEmail ───────────────────────────────────────────────────────

  describe("renderResetEmail", () => {
    const vars = {
      appName: "My <App>",
      resetUrl: "https://example.com/auth/reset-password?token=a&b=c",
    };

    it("renders the defaults with the app name and the link", () => {
      const { subject, html, text } = renderResetEmail(vars);
      expect(subject).toBe("Reset your password – My <App>");
      expect(html).toContain('href="https://example.com/auth/reset-password?token=a&amp;b=c"');
      expect(html).toContain("My &lt;App&gt;");
      expect(text).toContain("https://example.com/auth/reset-password?token=a&b=c");
      expect(text).toContain("My <App>");
    });

    it("exposes the defaults used by the admin editor", () => {
      expect(DEFAULT_RESET_SUBJECT).toContain("{{appName}}");
      expect(DEFAULT_RESET_HTML).toContain("{{resetUrl}}");
      expect(DEFAULT_RESET_TEXT).toContain("{{resetUrl}}");
    });

    it("uses the custom templates and falls back per field", () => {
      const { subject, html, text } = renderResetEmail(vars, {
        subject: "Custom {{appName}}",
        html: null,
        text: "Go: {{resetUrl}}",
      });
      expect(subject).toBe("Custom My <App>");
      expect(html).toContain("Set a new password");
      expect(text).toBe("Go: https://example.com/auth/reset-password?token=a&b=c");
    });

    it("strips scripts from a custom template", () => {
      const { html } = renderResetEmail(vars, {
        html: '<a href="{{resetUrl}}" onclick="evil()">Go</a><script>steal()</script>',
      });
      expect(html).not.toContain("onclick");
      expect(html).not.toContain("<script>");
    });
  });

  // ─── translated default templates ───────────────────────────────────────────

  describe("default templates by language", () => {
    const shareVars = { appName: "App", shareTitle: "report.pdf", shareUrl: "https://x.test/f/a" };
    const verifyVars = { appName: "App", verifyUrl: "https://x.test/v?token=t" };
    const resetVars = { appName: "App", resetUrl: "https://x.test/r?token=t" };
    const URL_VAR = { share: "shareUrl", verify: "verifyUrl", reset: "resetUrl" } as const;

    it("keeps the English output byte-identical to the historical constants", () => {
      const en = getDefaultTemplates("en");
      expect(en.share.subject).toBe(`Someone shared "{{shareTitle}}" with you – {{appName}}`);
      expect(en.share.html)
        .toBe(`<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
  <h2 style="color: #111827;">You received a share</h2>
  <p style="color: #374151;">Someone shared <strong>{{shareTitle}}</strong> with you via <strong>{{appName}}</strong>.</p>
  <a href="{{shareUrl}}"
     style="display: inline-block; margin: 16px 0; padding: 12px 24px; background: #3B82F6; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600;">
    Access the share
  </a>
  <hr style="border: none; border-top: 1px solid #E5E7EB; margin: 24px 0;" />
  <p style="color: #9CA3AF; font-size: 12px;">Or copy this URL: {{shareUrl}}</p>
</div>`);
      expect(en.verify.html).toContain("If you didn&#39;t create an account on {{appName}}");
      expect(en.reset.text).toContain("If you didn't ask for this");
      expect(DEFAULT_SHARE_HTML).toBe(en.share.html);
      expect(DEFAULT_VERIFY_TEXT).toBe(en.verify.text);
      expect(DEFAULT_RESET_SUBJECT).toBe(en.reset.subject);
    });

    it("renders an English e-mail when no language is given and the env default is English", () => {
      const result = renderVerifyEmail(verifyVars);
      expect(result.subject).toBe("Verify your email – App");
      expect(result.text).toContain("This link expires in 24 hours.");
    });

    it("renders subject, HTML and text in the chosen language", () => {
      const result = renderVerifyEmail(verifyVars, undefined, "it");
      expect(result.subject).toBe("Verifica la tua e-mail – App");
      expect(result.html).toContain("Verifica dell'indirizzo e-mail");
      expect(result.html).toContain("https://x.test/v?token=t");
      expect(result.text).toContain("Questo link scade tra 24 ore.");
      expect(result.text).toContain("https://x.test/v?token=t");
    });

    it("translates the share and reset e-mails too", () => {
      expect(renderShareEmail(shareVars, undefined, "fr").subject).toBe(
        "Quelqu'un a partagé « report.pdf » avec vous – App"
      );
      expect(renderResetEmail(resetVars, undefined, "de").subject).toBe(
        "Passwort zurücksetzen – App"
      );
    });

    it("never touches a customised template, whatever the language", () => {
      const result = renderShareEmail(
        shareVars,
        {
          subject: "Custom {{shareTitle}}",
          html: "<p>Custom {{shareUrl}}</p>",
          text: "Custom text",
        },
        "fr"
      );
      expect(result.subject).toBe("Custom report.pdf");
      expect(result.html).toBe("<p>Custom https://x.test/f/a</p>");
      expect(result.text).toBe("Custom text");
    });

    it("translates only the fields that are not customised", () => {
      const result = renderShareEmail(shareVars, { subject: "Custom" }, "fr");
      expect(result.subject).toBe("Custom");
      expect(result.html).toContain("Accéder au partage");
      expect(result.text).toContain("Quelqu'un a partagé");
    });

    it.each([null, undefined, "xx", "", "FR", "fr-FR"])(
      "falls back to the instance default for an unsupported language (%p)",
      (value) => {
        expect(resolveEmailLocale(value)).toBe("en");
        expect(getDefaultTemplates(value)).toEqual(getDefaultTemplates("en"));
        expect(renderResetEmail(resetVars, undefined, value).subject).toBe(
          "Reset your password – App"
        );
      }
    );

    it("resolves every supported language to itself", () => {
      for (const locale of SUPPORTED_LOCALES) expect(resolveEmailLocale(locale)).toBe(locale);
    });

    describe.each(SUPPORTED_LOCALES)("locale %s", (locale) => {
      const defaults = getDefaultTemplates(locale);

      it.each(["share", "verify", "reset"] as const)("%s keeps its placeholders", (type) => {
        const urlVar = `{{${URL_VAR[type]}}}`;
        expect(defaults[type].subject).toContain("{{appName}}");
        expect(defaults[type].html).toContain("{{appName}}");
        expect(defaults[type].text).toContain(urlVar);
        // the URL is the button target and the copy-paste fallback
        expect(defaults[type].html.split(urlVar)).toHaveLength(3);
        expect(defaults[type].html).toContain(`<a href="${urlVar}"`);
        if (type === "share") {
          expect(defaults.share.subject).toContain("{{shareTitle}}");
          expect(defaults.share.html).toContain("{{shareTitle}}");
          expect(defaults.share.text).toContain("{{shareTitle}}");
        }
      });

      it.each(["share", "verify", "reset"] as const)(
        "%s HTML is well formed and has no missing translation",
        (type) => {
          const html = defaults[type].html;
          // no untranslated key leaking through
          expect(html).not.toMatch(/email\.(share|verify|reset)\./);
          // only the layout's own tags: no stray angle bracket from the copy
          const tags = html.match(/<\/?[a-z0-9]+/g) ?? [];
          const opened = tags.filter((t) => !t.startsWith("</") && t !== "<hr").length;
          const closed = tags.filter((t) => t.startsWith("</")).length;
          expect(opened).toBe(closed);
          // quotes inside text nodes are written as entities, never raw
          const textNodes = html.replace(/<[^>]*>/g, "|");
          expect(textNodes).not.toContain("'");
          expect(textNodes).not.toMatch(/&(?!#39;|amp;|lt;|gt;|quot;)/);
          // the sanitiser must not alter the default layout
          expect(sanitizeEmailHtml(html)).toContain("<h2");
        }
      );

      it("renders all three e-mails with the variables filled in", () => {
        const share = renderShareEmail(shareVars, undefined, locale);
        const verify = renderVerifyEmail(verifyVars, undefined, locale);
        const reset = renderResetEmail(resetVars, undefined, locale);
        for (const mail of [share, verify, reset]) {
          expect(mail.subject).not.toContain("{{");
          expect(mail.html).not.toContain("{{");
          expect(mail.text).not.toContain("{{");
          expect(mail.subject).toContain("App");
        }
        expect(share.html).toContain("report.pdf");
        expect(share.text).toContain("https://x.test/f/a");
        expect(verify.text).toContain("https://x.test/v?token=t");
        expect(reset.text).toContain("https://x.test/r?token=t");
      });

      it("renders the access notification", () => {
        const mail = renderAccessNotificationEmail(
          { appName: "App", shareUrl: "https://x.test/f/a?x=$&y", when: "2026-12-03 10:00 UTC" },
          locale
        );
        expect(mail.subject).toContain("App");
        expect(mail.text).toContain("https://x.test/f/a?x=$&y");
        expect(mail.text).toContain("2026-12-03 10:00 UTC");
        expect(mail.text).not.toContain("{{");
      });
    });

    it("has distinct copy per language (no locale silently falls back to English)", () => {
      const en = getDefaultTemplates("en");
      for (const locale of SUPPORTED_LOCALES.filter((l) => l !== "en")) {
        const d = getDefaultTemplates(locale);
        for (const type of ["share", "verify", "reset"] as const) {
          expect(d[type].subject).not.toBe(en[type].subject);
          expect(d[type].text).not.toBe(en[type].text);
        }
      }
    });
  });
});
