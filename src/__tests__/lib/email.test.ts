/**
 * @jest-environment node
 */

/**
 * Tests for the email utility (src/lib/email.ts)
 */

const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({ sendMail: mockSendMail }));

jest.mock("nodemailer", () => ({
  createTransport: mockCreateTransport,
}));

jest.mock("@/lib/prisma", () => ({
  prisma: {
    settings: {
      findFirst: jest.fn(),
    },
  },
}));

import {
  sendVerificationEmail,
  sendResetLinkEmail,
  isEmailEnabled,
  sendShareEmail,
  sendAccessNotificationEmail,
} from "@/lib/email";
import { prisma } from "@/lib/prisma";

const mockSettingsFindFirst = prisma.settings.findFirst as jest.Mock;

const smtpSettings = {
  smtpEnabled: true,
  smtpHost: "smtp.example.com",
  smtpPort: 587,
  smtpUser: "user@example.com",
  smtpPassword: "secret",
  smtpFrom: "noreply@example.com",
  smtpSecure: false,
  appName: "TestApp",
  shareEmailSubject: null,
  shareEmailHtml: null,
  shareEmailText: null,
  verifyEmailSubject: null,
  verifyEmailHtml: null,
  verifyEmailText: null,
  resetEmailSubject: null,
  resetEmailHtml: null,
  resetEmailText: null,
  emailTemplatesLocale: null,
};

describe("email utility", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSendMail.mockResolvedValue({ messageId: "test-id" });
    process.env.NEXTAUTH_URL = "http://localhost:3000";
  });

  afterEach(() => {
    delete process.env.NEXTAUTH_URL;
  });

  // ─── isEmailEnabled ─────────────────────────────────────────────────────────

  describe("isEmailEnabled", () => {
    it("should return true when SMTP is enabled and host is configured", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      const result = await isEmailEnabled();

      expect(result).toBe(true);
    });

    it("should return false when SMTP is disabled", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpEnabled: false });

      const result = await isEmailEnabled();

      expect(result).toBe(false);
    });

    it("should return false when smtpHost is missing", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpHost: null });

      const result = await isEmailEnabled();

      expect(result).toBe(false);
    });

    it("should return false when settings are not found", async () => {
      mockSettingsFindFirst.mockResolvedValue(null);

      const result = await isEmailEnabled();

      expect(result).toBe(false);
    });
  });

  // ─── sendVerificationEmail ───────────────────────────────────────────────────

  describe("sendVerificationEmail", () => {
    it("should return false when SMTP is not configured", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpEnabled: false });

      const result = await sendVerificationEmail("user@example.com", "my-token");

      expect(result).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it("should return false when smtpHost is missing", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpHost: null });

      const result = await sendVerificationEmail("user@example.com", "my-token");

      expect(result).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it("should create a transporter with the correct SMTP settings", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendVerificationEmail("user@example.com", "my-token");

      expect(mockCreateTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          host: "smtp.example.com",
          port: 587,
          secure: false,
          auth: { user: "user@example.com", pass: "secret" },
        })
      );
    });

    it("should send an email to the recipient", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendVerificationEmail("recipient@example.com", "my-token");

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: "recipient@example.com" })
      );
    });

    it("should include the verification link in the email body", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendVerificationEmail("user@example.com", "abc123");

      const callArgs = mockSendMail.mock.calls[0][0];
      // HTML body HTML-escapes & to &amp; (correct HTML in attributes/text)
      expect(callArgs.html).toContain("/auth/verify-email?token=abc123");
      expect(callArgs.html).toContain("user%40example.com");
      expect(callArgs.html).toContain("&amp;email="); // & is escaped in HTML
      expect(callArgs.html).not.toMatch(/[^;]&email=/); // raw & must not appear (except as &amp;)
      // Plain text body keeps raw URL
      expect(callArgs.text).toContain("/auth/verify-email?token=abc123&email=user%40example.com");
    });

    it("should use the appName in the email subject", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, appName: "MySnowShare" });

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: expect.stringContaining("MySnowShare") })
      );
    });

    it("should use the smtpFrom address as the sender", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: expect.stringContaining("noreply@example.com") })
      );
    });

    it("should fall back to smtpUser as sender when smtpFrom is absent", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpFrom: null });

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: expect.stringContaining("user@example.com") })
      );
    });

    it("should create a transporter without auth when smtpUser/smtpPassword are absent", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        smtpUser: null,
        smtpPassword: null,
      });

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockCreateTransport).toHaveBeenCalledWith(
        expect.objectContaining({ auth: undefined })
      );
    });

    it("should use NEXTAUTH_URL as the base URL in the verification link", async () => {
      process.env.NEXTAUTH_URL = "https://myapp.example.com";
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendVerificationEmail("user@example.com", "tok123");

      const callArgs = mockSendMail.mock.calls[0][0];
      expect(callArgs.html).toContain("https://myapp.example.com/auth/verify-email");
    });

    it("should return true on successful send", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      const result = await sendVerificationEmail("user@example.com", "tok");

      expect(result).toBe(true);
    });

    it("should propagate errors thrown by nodemailer sendMail", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);
      mockSendMail.mockRejectedValue(new Error("SMTP connection refused"));

      await expect(sendVerificationEmail("user@example.com", "tok")).rejects.toThrow(
        "SMTP connection refused"
      );
    });

    it("should use smtpSecure: true when configured", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpSecure: true });

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockCreateTransport).toHaveBeenCalledWith(expect.objectContaining({ secure: true }));
    });

    it("should use default port 587 when smtpPort is null", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpPort: null });

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockCreateTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587 }));
    });
  });

  // ─── sendShareEmail ────────────────────────────────────────────────────────────

  describe("sendResetLinkEmail", () => {
    it("returns false without sending when SMTP is not enabled", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpEnabled: false });
      expect(await sendResetLinkEmail("a@b.co", "tok")).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it("sends a link to the reset page carrying only the token", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);
      expect(await sendResetLinkEmail("a@b.co", "tok en/1")).toBe(true);
      const mail = mockSendMail.mock.calls[0][0];
      expect(mail.to).toBe("a@b.co");
      expect(mail.subject).toBe("Reset your password – TestApp");
      expect(mail.text).toContain("http://localhost:3000/auth/reset-password?token=tok%20en%2F1");
      expect(mail.text).not.toContain("a@b.co");
    });

    it("uses the custom reset template of the admin", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        resetEmailSubject: "Nouveau mot de passe",
        resetEmailText: "Lien : {{resetUrl}}",
      });
      await sendResetLinkEmail("a@b.co", "tok");
      const mail = mockSendMail.mock.calls[0][0];
      expect(mail.subject).toBe("Nouveau mot de passe");
      expect(mail.text).toBe("Lien : http://localhost:3000/auth/reset-password?token=tok");
    });
  });

  describe("sendShareEmail", () => {
    it("should return false when SMTP is not configured", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, smtpEnabled: false });

      const result = await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", [
        "alice@example.com",
      ]);

      expect(result).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it("should send one email per recipient", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", [
        "alice@example.com",
        "bob@example.com",
      ]);

      expect(mockSendMail).toHaveBeenCalledTimes(2);
    });

    it("should include the share URL in the email body", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      const callArgs = mockSendMail.mock.calls[0][0];
      expect(callArgs.html).toContain("https://app.example.com/f/abc");
      expect(callArgs.text).toContain("https://app.example.com/f/abc");
    });

    it("should include the share title in the email body", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      const callArgs = mockSendMail.mock.calls[0][0];
      expect(callArgs.html).toContain("photo.jpg");
    });

    it("should address the email to the correct recipient", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: "alice@example.com" })
      );
    });

    it("should use the appName in the subject", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, appName: "MyApp" });

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: expect.stringContaining("MyApp") })
      );
    });

    it("should return true on success", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      const result = await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", [
        "alice@example.com",
      ]);

      expect(result).toBe(true);
    });

    it("should return false when recipients array is empty", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      const result = await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", []);

      expect(result).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it("should send to each recipient individually", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", [
        "alice@example.com",
        "bob@example.com",
      ]);

      expect(mockSendMail).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ to: "alice@example.com" })
      );
      expect(mockSendMail).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ to: "bob@example.com" })
      );
    });

    it("should propagate errors thrown by nodemailer sendMail", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);
      mockSendMail.mockRejectedValue(new Error("SMTP connection refused"));

      await expect(
        sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"])
      ).rejects.toThrow("SMTP connection refused");
    });
  });

  // ─── Custom templates ──────────────────────────────────────────────────────────

  describe("custom templates", () => {
    it("should use custom share email subject when configured", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        shareEmailSubject: "Custom: {{shareTitle}} via {{appName}}",
      });

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: "Custom: photo.jpg via TestApp" })
      );
    });

    it("should use custom share email HTML when configured", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        shareEmailHtml: "<p>Download: {{shareUrl}}</p>",
      });

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      const callArgs = mockSendMail.mock.calls[0][0];
      expect(callArgs.html).toBe("<p>Download: https://app.example.com/f/abc</p>");
    });

    it("should use custom verify email subject when configured", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        verifyEmailSubject: "Confirm your {{appName}} account",
      });

      await sendVerificationEmail("user@example.com", "tok123");

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: "Confirm your TestApp account" })
      );
    });

    it("should HTML-escape variables in HTML templates", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        shareEmailHtml: "<p>{{shareTitle}}</p>",
        shareEmailSubject: null,
        shareEmailText: null,
      });

      await sendShareEmail("https://app.example.com/f/abc", "<script>alert(1)</script>", [
        "alice@example.com",
      ]);

      const callArgs = mockSendMail.mock.calls[0][0];
      expect(callArgs.html).toContain("&lt;script&gt;");
      expect(callArgs.html).not.toContain("<script>");
    });

    it("should NOT HTML-escape variables in text templates", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        shareEmailText: "Get it here: {{shareUrl}}",
      });

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["alice@example.com"]);

      const callArgs = mockSendMail.mock.calls[0][0];
      expect(callArgs.text).toBe("Get it here: https://app.example.com/f/abc");
    });
  });

  // ─── language of the default templates ──────────────────────────────────────

  describe("emailTemplatesLocale", () => {
    it("sends the verification e-mail in Italian when the admin picked it", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, emailTemplatesLocale: "it" });

      await sendVerificationEmail("user@example.com", "tok");

      const args = mockSendMail.mock.calls[0][0];
      expect(args.subject).toBe("Verifica la tua e-mail – TestApp");
      expect(args.html).toContain("Verifica dell'indirizzo e-mail");
      expect(args.text).toContain("Questo link scade tra 24 ore.");
      expect(args.html).toContain("http://localhost:3000/auth/verify-email?token=tok");
      expect(args.text).toContain("http://localhost:3000/auth/verify-email?token=tok");
    });

    it("sends the reset and share e-mails in the chosen language", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, emailTemplatesLocale: "fr" });

      await sendResetLinkEmail("user@example.com", "tok");
      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["a@example.com"]);

      expect(mockSendMail.mock.calls[0][0].subject).toBe(
        "Réinitialisez votre mot de passe – TestApp"
      );
      expect(mockSendMail.mock.calls[1][0].subject).toBe(
        "Quelqu'un a partagé « photo.jpg » avec vous – TestApp"
      );
    });

    it("keeps a customised template when the language is set", async () => {
      mockSettingsFindFirst.mockResolvedValue({
        ...smtpSettings,
        emailTemplatesLocale: "fr",
        shareEmailSubject: "Custom {{shareTitle}}",
        shareEmailText: "Custom text {{shareUrl}}",
      });

      await sendShareEmail("https://app.example.com/f/abc", "photo.jpg", ["a@example.com"]);

      const args = mockSendMail.mock.calls[0][0];
      expect(args.subject).toBe("Custom photo.jpg");
      expect(args.text).toBe("Custom text https://app.example.com/f/abc");
      expect(args.html).toContain("Accéder au partage");
    });

    it("sends English when no language is stored", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockSendMail.mock.calls[0][0].subject).toBe("Verify your email – TestApp");
    });

    it("treats a stored language that is no longer supported as unset", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, emailTemplatesLocale: "xx" });

      await sendVerificationEmail("user@example.com", "tok");

      expect(mockSendMail.mock.calls[0][0].subject).toBe("Verify your email – TestApp");
    });

    it("translates the access notification", async () => {
      mockSettingsFindFirst.mockResolvedValue({ ...smtpSettings, emailTemplatesLocale: "de" });

      await sendAccessNotificationEmail(
        "owner@example.com",
        "https://app.example.com/f/abc",
        new Date("2026-12-03T10:05:00Z")
      );

      const args = mockSendMail.mock.calls[0][0];
      expect(args.subject).toBe("Ihre Freigabe wurde geöffnet – TestApp");
      expect(args.text).toContain("https://app.example.com/f/abc");
      expect(args.text).toContain("2026-12-03 10:05 UTC");
    });

    it("keeps the English access notification unchanged", async () => {
      mockSettingsFindFirst.mockResolvedValue(smtpSettings);

      await sendAccessNotificationEmail(
        "owner@example.com",
        "https://app.example.com/f/abc",
        new Date("2026-12-03T10:05:00Z")
      );

      const args = mockSendMail.mock.calls[0][0];
      expect(args.subject).toBe("Your share was opened – TestApp");
      expect(args.text).toBe(
        "Your share https://app.example.com/f/abc was opened on 2026-12-03 10:05 UTC.\n\nYou get at most one such e-mail per share per hour. You can turn these e-mails off in your profile."
      );
    });
  });
});
