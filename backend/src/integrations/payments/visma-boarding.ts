import { createHmac, timingSafeEqual } from "node:crypto";
import type { VismaApplicationStatus } from "@vendelia/shared";

/**
 * Visma Pay Boarding API 1.0.6 (https://boarding.vismapay.com/boardings): starts a business's own Visma Pay
 * merchant application. Vendelia prefills what it already knows; the business finishes and signs the form at
 * https://signup.vismapay.com/{id} without logging in. Status changes come back to the partner callback.
 * There is no test environment for this API, so every call creates a real application.
 */
export interface VismaBoardingConfig {
  /** Price package code agreed with Visma Pay: "power" or "express". */
  pricePackage: string;
  /** Optional partner code from Visma Pay. */
  partnerCode: string | null;
  /** Vendelia's channel ID, prefilled so the business is attached to the Vendelia channel. */
  channelId: number | null;
  channelName: string;
  /** Secret for the callback authCode (letters and digits, up to 64). */
  callbackSecret: string;
  /** Public https URL (port 443) of POST /api/payments/visma/boarding; null when not reachable (local). */
  callbackUrl: string | null;
  apiBaseUrl: string;
  signupBaseUrl: string;
}

/** Status values of the Boarding API. */
export type BoardingStatus = "pending" | "waitingForSignatures" | "signingError" | "signingCancelled" | "signed" | "completed" | "rejected";

const STATUS: Record<BoardingStatus, VismaApplicationStatus> = {
  pending: "in_progress",
  waitingForSignatures: "awaiting_signature",
  signingError: "signing_error",
  signingCancelled: "signature_cancelled",
  signed: "signed",
  completed: "completed",
  rejected: "rejected",
};

export function applicationStatus(status: string): VismaApplicationStatus | null {
  return Object.hasOwn(STATUS, status) ? STATUS[status as BoardingStatus] : null;
}

/** The business details Vendelia already holds; anything that fails Visma Pay's format is left for the form. */
export interface BoardingPrefill {
  businessId: string;
  companyName: string;
  marketingName: string;
  contactName: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  websiteUrl: string | null;
  merchantEmail: string | null;
  lang: "fi" | "en";
}

/** Body of the status callback (callbackRequestModel). */
export interface BoardingCallback {
  callbackTimestamp?: number;
  boardingItem?: {
    id?: string; boardingStatus?: string; merchantCreated?: number;
    channelId?: number; subMerchantId?: number; authCode?: string;
  };
}

export class VismaBoardingError extends Error {
  constructor(message: string, public readonly status?: number, public readonly errors: { field: string; error: string }[] = []) { super(message); }
}

// Formats from the Boarding API schema; JavaScript's \w matches the schema's ASCII word characters.
const NAME = /^[\wÀ-ʒЀ-ӿ ,.'-]{1,50}$/u;
const COMPANY = /^[-'\w@&/()?!+£$#€.,:* %À-ʒЀ-ӿ]{1,100}$/u;
const PHONE = /^([+]?[\d() -]){1,25}$/;
const VAT = /^((FI)?\d{8}|\d{7}-?\d)$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Fetch = typeof fetch;

export class VismaBoardingClient {
  constructor(private readonly config: VismaBoardingConfig, private readonly http: Fetch = fetch) {}

  signupUrl(id: string) {
    return `${this.config.signupBaseUrl}/${encodeURIComponent(id)}`;
  }

  /** The create body: required pricePackage + vatNumber, the partner callback and whatever prefill is valid. */
  createBody(prefill: BoardingPrefill) {
    const vatNumber = prefill.businessId.trim();
    if (!VAT.test(vatNumber)) throw new VismaBoardingError("invalid business ID");
    const [firstname, ...rest] = (prefill.contactName ?? "").trim().split(/\s+/);
    const lastname = rest.join(" ");
    const formData: Record<string, unknown> = {};
    const put = (key: string, value: string | null | undefined, format: RegExp) => {
      const v = value?.trim();
      if (v && format.test(v)) formData[key] = v;
    };
    put("companyName", prefill.companyName, COMPANY);
    put("marketingName", prefill.marketingName, COMPANY);
    put("customerRepresenterFirstname", firstname, NAME);
    if (lastname) put("customerRepresenterLastname", lastname, NAME);
    put("supportEmail", prefill.supportEmail, EMAIL);
    put("customerRepresenterEmail", prefill.merchantEmail ?? prefill.supportEmail, EMAIL);
    put("merchantEmail", prefill.merchantEmail, EMAIL);
    put("supportPhone", prefill.supportPhone, PHONE);
    put("customerRepresenterPhone", prefill.supportPhone, PHONE);
    put("companyPhone", prefill.supportPhone, PHONE);
    put("websiteUrl", prefill.websiteUrl && /^https?:\/\//.test(prefill.websiteUrl) ? prefill.websiteUrl : null, /^\S+$/);
    if (this.config.channelId) formData.channelId = this.config.channelId;
    put("channelName", this.config.channelName, COMPANY);
    return {
      pricePackage: this.config.pricePackage,
      vatNumber,
      lang: prefill.lang,
      ...(this.config.partnerCode ? { partnerCode: this.config.partnerCode } : {}),
      ...(this.config.callbackUrl ? {
        partnerCallback: { callbackSecret: this.config.callbackSecret, statusUpdate: { url: this.config.callbackUrl } },
      } : {}),
      // Visma Pay fills in the company's registered details (address etc.) from the trade register.
      options: { fetchCompanyDetails: true },
      formData,
    };
  }

  /** Creates the application and returns its boarding ID. */
  async create(prefill: BoardingPrefill): Promise<string> {
    const response = await this.request<{ id?: string }>("POST", "/", this.createBody(prefill));
    if (!response.id) throw new VismaBoardingError("boarding created without an id");
    return response.id;
  }

  /** Current status of an application. */
  async status(id: string): Promise<BoardingStatus> {
    const response = await this.request<{ boardingStatus?: BoardingStatus }>("GET", `/${encodeURIComponent(id)}`);
    if (!response.boardingStatus) throw new VismaBoardingError("boarding status missing");
    return response.boardingStatus;
  }

  /** Re-sends the signing email to the signatories (only while waiting for signatures). */
  async remind(id: string): Promise<void> {
    await this.request("POST", `/${encodeURIComponent(id)}/remind`);
  }

  /** authCode = HMAC-SHA256(callbackSecret, id|boardingStatus|merchantCreated[|channelId][|subMerchantId]), uppercase. */
  verifyCallback(item: NonNullable<BoardingCallback["boardingItem"]>): boolean {
    if (!item.id || !item.boardingStatus || item.merchantCreated === undefined || !item.authCode) return false;
    const parts: (string | number)[] = [item.id, item.boardingStatus, item.merchantCreated];
    if (item.channelId !== undefined && item.channelId !== null) parts.push(item.channelId);
    if (item.subMerchantId !== undefined && item.subMerchantId !== null) parts.push(item.subMerchantId);
    const expected = Buffer.from(boardingAuthCode(this.config.callbackSecret, parts));
    const given = Buffer.from(String(item.authCode).toUpperCase());
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.http(`${this.config.apiBaseUrl}${path}`, {
      method,
      headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) as T & { validationErrorMessages?: { field: string; error: string }[] } : {} as T & { validationErrorMessages?: { field: string; error: string }[] };
    if (!response.ok) {
      throw new VismaBoardingError(`boarding ${method} ${path} HTTP ${response.status}`, response.status, data.validationErrorMessages ?? []);
    }
    return data;
  }
}

export function boardingAuthCode(secret: string, parts: (string | number)[]) {
  return createHmac("sha256", secret).update(parts.map(String).join("|")).digest("hex").toUpperCase();
}
