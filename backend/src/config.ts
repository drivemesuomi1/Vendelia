import { COMPANY } from "@vendelia/shared";
import type { VismaPayConfig } from "./integrations/payments/visma-pay";
import type { VismaBoardingConfig } from "./integrations/payments/visma-boarding";

/** Platform policy is server configuration until a settings table is introduced. */
export interface PlatformConfig {
  commissionBps: number;
  commissionVatBps: number;
  voucherValidityMonths: number;
  refundWindowDays: number;
}

export function platformConfig(env: NodeJS.ProcessEnv = process.env): PlatformConfig {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    if (env[key] !== undefined && !/^\d+$/.test(env[key]!)) throw new Error(`Invalid ${key}`);
    const value = env[key] === undefined ? fallback : Number(env[key]);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  return {
    commissionBps: integer("COMMISSION_BPS", 1500, 0, 10000),
    commissionVatBps: integer("COMMISSION_VAT_BPS", 2550, 0, 10000),
    voucherValidityMonths: integer("VOUCHER_VALIDITY_MONTHS", 3, 1, 120),
    refundWindowDays: integer("REFUND_WINDOW_DAYS", 14, 0, 365),
  };
}

/** Checkout, voucher and email settings, read from server environment. */
export interface OrderConfig {
  /**
   * TEMPORARY test checkout: when true, orders skip payment and are stored and emailed as
   * test/unpaid. Set PAYMENT_BYPASS=false (or remove it) once a payment provider is live.
   */
  paymentBypass: boolean;
  /** Optional guard for the bypass: only these emails or @domains may place test orders. */
  bypassAllowedEmails: string[];
  /** Public site origin used in QR codes and email links. */
  siteUrl: string;
  /** Real payments through the Visma Pay channel; null when PAYMENT_PROVIDER is not "visma". */
  visma: VismaPayConfig | null;
  mail: {
    from: string;
    replyTo: string;
    /** Reply-to and contact address for emails to businesses (sign-in details). */
    businessReplyTo: string;
    smtp: { host: string; port: number; secure: boolean; user?: string; pass?: string } | null;
    /** Without SMTP outside production, emails are written here instead of sent. */
    outboxDir: string | null;
  };
}

export function orderConfig(env: NodeJS.ProcessEnv = process.env): OrderConfig {
  const flag = (key: string) => {
    const value = env[key]?.trim().toLowerCase();
    if (!value || value === "false" || value === "0") return false;
    if (value === "true" || value === "1") return true;
    throw new Error(`Invalid ${key}`);
  };
  // Deployment dashboards can set an optional variable to an empty string.
  const port = Number(env.SMTP_PORT?.trim() || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SMTP_PORT");
  const host = env.SMTP_HOST?.trim();
  const siteUrl = (env.PUBLIC_SITE_URL?.trim() || "https://www.vendelia.fi").replace(/\/+$/, "");
  return {
    paymentBypass: flag("PAYMENT_BYPASS"),
    bypassAllowedEmails: (env.PAYMENT_BYPASS_ALLOWED_EMAILS ?? "")
      .split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean),
    siteUrl,
    visma: vismaConfig(env, siteUrl),
    mail: {
      from: env.MAIL_FROM?.trim() || `Vendelia <${COMPANY.customerEmail}>`,
      replyTo: env.MAIL_REPLY_TO?.trim() || COMPANY.customerEmail,
      businessReplyTo: env.MAIL_BUSINESS_REPLY_TO?.trim() || COMPANY.businessEmail,
      smtp: host ? {
        host, port, secure: env.SMTP_SECURE ? flag("SMTP_SECURE") : port === 465,
        user: env.SMTP_USER?.trim() || undefined, pass: env.SMTP_PASS || undefined,
      } : null,
      outboxDir: env.NODE_ENV === "production" ? null : (env.MAIL_OUTBOX_DIR?.trim() || ".data/outbox"),
    },
  };
}

/** "20/25.5=PRO-1, 20/13.5=PRO-2": commission % / VAT % of the service = Visma Pay level code. */
export function commissionLevels(value: string | undefined): Record<string, string> {
  const levels: Record<string, string> = {};
  for (const entry of (value ?? "").split(",").map((e) => e.trim()).filter(Boolean)) {
    const match = /^(\d{1,2}(?:\.\d{1,2})?)\/(\d{1,2}(?:\.\d{1,2})?)=([\w-]{1,64})$/.exec(entry);
    if (!match) throw new Error("Invalid VISMA_PAY_COMMISSION_LEVELS");
    const key = `${Math.round(Number(match[1]) * 100)}:${Math.round(Number(match[2]) * 100)}`;
    if (levels[key]) throw new Error("Duplicate rate in VISMA_PAY_COMMISSION_LEVELS");
    levels[key] = match[3]!;
  }
  return levels;
}

/** PAYMENT_PROVIDER=visma turns on Visma Pay; its keys are then required. */
export function vismaConfig(env: NodeJS.ProcessEnv, siteUrl: string): VismaPayConfig | null {
  const provider = env.PAYMENT_PROVIDER?.trim().toLowerCase() || "none";
  if (provider === "none") return null;
  if (provider !== "visma") throw new Error("Invalid PAYMENT_PROVIDER");
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`Missing ${key}`);
    return value;
  };
  const version = env.VISMA_PAY_VERSION?.trim() || "wm3.2";
  if (version !== "wm3.2" && version !== "wp3.2") throw new Error("Invalid VISMA_PAY_VERSION");
  const callbackBaseUrl = (env.VISMA_PAY_CALLBACK_URL?.trim() || siteUrl).replace(/\/+$/, "");
  // The browser return works on any address; Visma Pay's server-side notify only reaches a public
  // host on port 443/80, so locally the success page asks Visma Pay for the status instead.
  return {
    apiKey: required("VISMA_PAY_API_KEY"),
    privateKey: required("VISMA_PAY_PRIVATE_KEY"),
    version,
    defaultCommissionLevel: required("VISMA_PAY_COMMISSION_LEVEL"),
    commissionLevels: commissionLevels(env.VISMA_PAY_COMMISSION_LEVELS),
    callbackBaseUrl,
    apiBaseUrl: (env.VISMA_PAY_API_URL?.trim() || "https://www.vismapay.com/pbwapi").replace(/\/+$/, ""),
  };
}

/**
 * Visma Pay Boarding API: on when VISMA_BOARDING_PRICE_PACKAGE and VISMA_BOARDING_CALLBACK_SECRET are set.
 * Status callbacks need a public https address on port 443; elsewhere admins refresh the status instead.
 */
export function boardingConfig(env: NodeJS.ProcessEnv = process.env): VismaBoardingConfig | null {
  const pricePackage = env.VISMA_BOARDING_PRICE_PACKAGE?.trim();
  if (!pricePackage) return null;
  if (!/^[a-zA-Z\d_-]+$/.test(pricePackage)) throw new Error("Invalid VISMA_BOARDING_PRICE_PACKAGE");
  const callbackSecret = env.VISMA_BOARDING_CALLBACK_SECRET?.trim() ?? "";
  if (!/^[a-zA-Z\d]{16,64}$/.test(callbackSecret)) throw new Error("VISMA_BOARDING_CALLBACK_SECRET must be 16-64 letters or digits");
  const partnerCode = env.VISMA_BOARDING_PARTNER_CODE?.trim() || null;
  if (partnerCode && !/^[a-zA-Z\d_-]+$/.test(partnerCode)) throw new Error("Invalid VISMA_BOARDING_PARTNER_CODE");
  // Vendelia's live payment channel (Visma Pay, 12/2026). Applications without it are not attached to the channel.
  const channel = env.VISMA_BOARDING_CHANNEL_ID?.trim() || "42650";
  if (channel && !/^\d{1,9}$/.test(channel)) throw new Error("Invalid VISMA_BOARDING_CHANNEL_ID");
  const site = (env.VISMA_PAY_CALLBACK_URL?.trim() || env.PUBLIC_SITE_URL?.trim() || "https://www.vendelia.fi").replace(/\/+$/, "");
  const callback = `${site}/api/payments/visma/boarding`;
  return {
    pricePackage, partnerCode, callbackSecret,
    channelId: Number(channel),
    channelName: env.VISMA_BOARDING_CHANNEL_NAME?.trim() || "Vendelia",
    callbackUrl: /^https:\/\/[^/:]+\//.test(callback) && !/^https:\/\/(localhost|127\.)/.test(callback) ? callback : null,
    apiBaseUrl: (env.VISMA_BOARDING_API_URL?.trim() || "https://boarding.vismapay.com/boardings").replace(/\/+$/, ""),
    signupBaseUrl: "https://signup.vismapay.com",
  };
}
