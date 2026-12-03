import nodemailer from "nodemailer";
import { getSettingsCached } from "@/lib/settings";
import {
  renderAccessNotificationEmail,
  renderResetEmail,
  renderShareEmail,
  renderVerifyEmail,
} from "@/lib/email-templates";

async function getSmtpConfig() {
  const settings = await getSettingsCached();

  if (!settings?.smtpEnabled || !settings.smtpHost) {
    return null;
  }

  return settings;
}

function createSmtpTransporter(config: NonNullable<Awaited<ReturnType<typeof getSmtpConfig>>>) {
  return nodemailer.createTransport({
    host: config.smtpHost!,
    port: config.smtpPort ?? 587,
    secure: config.smtpSecure,
    auth:
      config.smtpUser && config.smtpPassword
        ? { user: config.smtpUser, pass: config.smtpPassword }
        : undefined,
  });
}

export async function isEmailEnabled(): Promise<boolean> {
  const config = await getSmtpConfig();
  return config !== null;
}

export async function sendVerificationEmail(email: string, token: string): Promise<boolean> {
  const config = await getSmtpConfig();
  if (!config) return false;

  const baseUrl = process.env.NEXTAUTH_URL || "http://localhost:3000";
  const verifyUrl = `${baseUrl}/auth/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
  const appName = config.appName || "SnowShare";

  const transporter = createSmtpTransporter(config);

  const fromAddress = config.smtpFrom || config.smtpUser || `noreply@snowshare`;

  const { subject, html, text } = renderVerifyEmail(
    { appName, verifyUrl },
    {
      subject: config.verifyEmailSubject,
      html: config.verifyEmailHtml,
      text: config.verifyEmailText,
    },
    config.emailTemplatesLocale
  );

  await transporter.sendMail({
    from: `"${appName}" <${fromAddress}>`,
    to: email,
    subject,
    html,
    text,
  });

  return true;
}

export async function sendResetLinkEmail(email: string, token: string): Promise<boolean> {
  const config = await getSmtpConfig();
  if (!config) return false;

  const baseUrl = process.env.NEXTAUTH_URL || "http://localhost:3000";
  const resetUrl = `${baseUrl}/auth/reset-password?token=${encodeURIComponent(token)}`;
  const appName = config.appName || "SnowShare";
  const fromAddress = config.smtpFrom || config.smtpUser || `noreply@snowshare`;

  const { subject, html, text } = renderResetEmail(
    { appName, resetUrl },
    {
      subject: config.resetEmailSubject,
      html: config.resetEmailHtml,
      text: config.resetEmailText,
    },
    config.emailTemplatesLocale
  );

  await createSmtpTransporter(config).sendMail({
    from: `"${appName}" <${fromAddress}>`,
    to: email,
    subject,
    html,
    text,
  });

  return true;
}

export async function sendShareEmail(
  shareUrl: string,
  shareTitle: string,
  recipients: string[]
): Promise<boolean> {
  const config = await getSmtpConfig();
  if (!config) return false;

  if (recipients.length === 0) return false;

  const appName = config.appName || "SnowShare";
  const fromAddress = config.smtpFrom || config.smtpUser || `noreply@snowshare`;

  const transporter = createSmtpTransporter(config);

  const { subject, html, text } = renderShareEmail(
    { appName, shareTitle, shareUrl },
    {
      subject: config.shareEmailSubject,
      html: config.shareEmailHtml,
      text: config.shareEmailText,
    },
    config.emailTemplatesLocale
  );

  for (const recipient of recipients) {
    await transporter.sendMail({
      from: `"${appName}" <${fromAddress}>`,
      to: recipient,
      subject,
      html,
      text,
    });
  }

  return true;
}

export async function sendAccessNotificationEmail(
  to: string,
  shareUrl: string,
  accessedAt: Date
): Promise<boolean> {
  const config = await getSmtpConfig();
  if (!config) return false;

  const appName = config.appName || "SnowShare";
  const fromAddress = config.smtpFrom || config.smtpUser || `noreply@snowshare`;
  const when = accessedAt.toISOString().replace("T", " ").slice(0, 16) + " UTC";

  const { subject, text } = renderAccessNotificationEmail(
    { appName, shareUrl, when },
    config.emailTemplatesLocale
  );

  await createSmtpTransporter(config).sendMail({
    from: `"${appName}" <${fromAddress}>`,
    to,
    subject,
    text,
  });

  return true;
}
