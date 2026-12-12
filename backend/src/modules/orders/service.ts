import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Sql } from "postgres";
import {
  COMPANY, TEST_PAYMENT_METHOD, demoAccount, uuidSchema, voucherCodeSchema, voucherQrPayload,
  type AdminFinanceDayDTO, type AdminFinanceDTO, type AdminFinanceMerchantDTO, type AdminOrderDTO, type AdminVoucherDTO, type CheckoutInput, type CreateOrderResponse, type Locale, type LocalizedList, type LocalizedText,
  type OrderDTO, type PaymentMethod, type RedeemLookupDTO, type VoucherDTO, type VoucherStatus, type MerchantPayoutPreviewDTO, type SessionUserDTO,
} from "@vendelia/shared";
import type { OrderConfig, PlatformConfig } from "../../config";
import { HttpProblem } from "../../errors";
import type { CatalogueService } from "../catalogue/service";
import { buildVoucherEmail } from "../vouchers/email";
import { buildRefundEmail } from "../vouchers/refund-email";
import { buildRefundRequestEmail } from "../vouchers/refund-request-email";
import type { Mailer } from "../vouchers/mailer";
import { selectedMethods, type VismaCallback, type VismaPayClient, type VismaProduct } from "../../integrations/payments/visma-pay";
import { renderVoucherPdf, type VoucherDocument } from "../vouchers/pdf";
import { pick, voucherText } from "../vouchers/text";

// No 0/O or 1/I/L, so codes read back unambiguously; a subset of VOUCHER_CODE_RE.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const randomChars = (n: number) => Array.from({ length: n }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
export const newVoucherCode = () => `VND-${randomChars(4)}-${randomChars(4)}`;
export const newOrderNumber = () => `VD-${randomChars(6)}`;
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Calendar date in Finland (where vouchers are used) as [year, monthIndex, day]. */
function helsinkiDate(date: Date): [number, number, number] {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    year: "numeric", month: "numeric", day: "numeric", timeZone: "Europe/Helsinki",
  }).formatToParts(date).map((part) => [part.type, Number(part.value)]));
  return [parts.year!, parts.month! - 1, parts.day!];
}

/**
 * Last moment of the voucher's final day, Helsinki time. Same rule as the site's expiryFromToday:
 * the same day of the month `months` later, clamped to that month's length (30 Nov + 3 → 28 Feb).
 */
export function voucherExpiry(issued: Date, months: number): Date {
  const [year, month, day] = helsinkiDate(issued);
  const last = new Date(Date.UTC(year, month + months + 1, 0)).getUTCDate();
  const target = new Date(Date.UTC(year, month + months, Math.min(day, last)));
  // 23:59:59.999 in Helsinki: start from UTC and subtract Helsinki's offset on that date (+2 or +3).
  const endUtc = Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate(), 23, 59, 59, 999);
  const offset = /GMT([+-]\d+)/.exec(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Helsinki", timeZoneName: "shortOffset" })
    .format(new Date(endUtc)))?.[1];
  return new Date(endUtc - Number(offset ?? 2) * 3_600_000);
}
/** Last moment (23:59:59.999, Helsinki time) of the calendar day the given instant falls on. */
export function endOfHelsinkiDay(date: Date): Date {
  const [year, month, day] = helsinkiDate(date);
  const endUtc = Date.UTC(year, month, day, 23, 59, 59, 999);
  const offset = /GMT([+-]\d+)/.exec(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Helsinki", timeZoneName: "shortOffset" })
    .format(new Date(endUtc)))?.[1];
  return new Date(endUtc - Number(offset ?? 2) * 3_600_000);
}
const itemTitleText = (v: AdminVoucherDTO, locale: Locale) =>
  [pick(v.title, locale), v.optionLabel ? pick(v.optionLabel, locale) : ''].filter(Boolean).join(' – ');
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);
/** Normalizes a timestamp read with to_json(...) to "…Z" ISO form. */
const iso = (value: string) => new Date(value).toISOString();
const isoOrNull = (value: string | null) => (value ? iso(value) : null);

interface OrderRow {
  id: string; number: string; status: OrderDTO["status"]; is_test: boolean; locale: Locale;
  email: string; first_name: string; last_name: string; payment_method: PaymentMethod;
  total_cents: number; created_at: string; email_status: OrderDTO["emailStatus"];
  gift_message: string | null;
}

interface VoucherRow {
  code: string; qr_payload: string; status: VoucherStatus; is_test: boolean; price_cents: number;
  recipient_name: string | null; issued_at: string; expires_at: string; cancellable_until: string | null;
  redeemed_at: string | null; refunded_at: string | null;
  title: LocalizedText; option_label: LocalizedText | null; vat_bps: number; merchant_name: string;
  slug: string; image_url: string; how_to: LocalizedList; terms: LocalizedList;
  street: string | null; zip: string | null; city_id: string; city_name: LocalizedText | null;
  meeting_point: boolean; service_area: LocalizedText | null; coverage: LocalizedText[];
  company_name: string; business_id: string; public_phone: string | null; public_email: string | null; website: string | null;
}

export class OrderService {
  constructor(
    private readonly sql: Sql,
    private readonly catalogue: CatalogueService,
    private readonly policy: PlatformConfig,
    private readonly config: OrderConfig,
    private readonly mailer: Mailer,
    /** Visma Pay channel client; null when real payments are switched off. */
    private readonly visma: VismaPayClient | null = null,
  ) {}

  /**
   * Checkout. With Visma Pay on, a pending order is stored and the customer is sent to the payment page;
   * vouchers are issued only when Visma Pay confirms the payment (markPaid). The temporary test checkout
   * (PAYMENT_BYPASS + method "test") still stores and emails test/unpaid vouchers straight away.
   */
  async create(input: CheckoutInput, locale: Locale, customerId: string | null = null): Promise<CreateOrderResponse> {
    const testCheckout = this.config.paymentBypass && input.payment.method === TEST_PAYMENT_METHOD;
    if (!testCheckout) {
      if (!this.visma || input.payment.method === TEST_PAYMENT_METHOD) throw new HttpProblem(503, "paymentUnavailable");
      return this.createPaid(input, locale, customerId);
    }
    const email = input.contact.email.toLowerCase();
    const allowed = this.config.bypassAllowedEmails;
    if (allowed.length && !allowed.some((entry) => entry.startsWith("@") ? email.endsWith(entry) : email === entry)) {
      throw new HttpProblem(403, "testCheckoutNotAllowed");
    }

    // Prices come from the database, never from the browser (same rules as cart quotes).
    const { quote: priced, merchantOf } = await this.catalogue.priceOrder(input.items);
    if (priced.unavailable.length || !priced.lines.length) throw new HttpProblem(409, "itemsUnavailable");

    const accessToken = randomBytes(32).toString("base64url");
    // Timestamps go in as ISO text too: the shared client is wrapped by Drizzle, which turns off
    // postgres.js date serialization, so Date objects would not be converted.
    const now = new Date();
    const issuedAt = now.toISOString();
    const expiresAt = voucherExpiry(now, this.policy.voucherValidityMonths).toISOString();
    const cancellableUntil = endOfHelsinkiDay(addDays(now, this.policy.refundWindowDays)).toISOString();
    const recipient = input.gift.enabled ? input.gift.recipientName : null;

    // JSON goes in as text for the same reason (Drizzle also turns off json/jsonb serialization).
    const order = await this.withUniqueRetry(() => this.sql.begin(async (tx) => {
      const [created] = await tx<{ id: string; number: string }[]>`
        INSERT INTO public.orders (number, status, is_test, locale, email, first_name, last_name, phone,
          gift_recipient_name, gift_message, newsletter, payment_method, total_cents, vat_by_rate, access_token_hash, created_at, customer_id)
        VALUES (${newOrderNumber()}, 'test_unpaid', true, ${locale}, ${email}, ${input.contact.firstName},
          ${input.contact.lastName}, ${input.contact.phone || null}, ${recipient},
          ${input.gift.enabled ? input.gift.message || null : null}, ${input.newsletter},
          ${TEST_PAYMENT_METHOD}, ${priced.totalCents}, ${JSON.stringify(priced.vatByRate)}, ${hashToken(accessToken)}, ${issuedAt}, ${customerId})
        RETURNING id, number`;
      for (const [index, line] of priced.lines.entries()) {
        const [item] = await tx<{ id: string }[]>`
          INSERT INTO public.order_items (order_id, line_no, deal_id, option_id, qty, unit_price_cents, total_cents,
            vat_bps, title, option_label, merchant_name, commission_bps, commission_vat_bps)
          VALUES (${created!.id}, ${index + 1}, ${line.dealId}, ${line.optionId}, ${line.qty}, ${line.unitPriceCents},
            ${line.totalCents}, ${line.vatBps}, ${JSON.stringify(line.baseTitle ?? line.title)},
            ${line.optionLabel ? JSON.stringify(line.optionLabel) : null}, ${line.merchantName},
            (SELECT coalesce(m.commission_bps, ${this.policy.commissionBps}::int) FROM public.merchants m WHERE m.id = ${merchantOf.get(line.dealId)!}),
            ${this.policy.commissionVatBps})
          RETURNING id`;
        // One voucher, code and QR per unit bought.
        for (let unit = 0; unit < line.qty; unit++) {
          const code = newVoucherCode();
          await tx`
            INSERT INTO public.vouchers (code, qr_payload, order_id, order_item_id, deal_id, option_id, merchant_id,
              is_test, price_cents, recipient_name, issued_at, expires_at, cancellable_until)
            VALUES (${code}, ${voucherQrPayload(this.config.siteUrl, code)}, ${created!.id}, ${item!.id}, ${line.dealId},
              ${line.optionId}, ${merchantOf.get(line.dealId)!}, true, ${line.unitPriceCents}, ${recipient},
              ${issuedAt}, ${expiresAt}, ${cancellableUntil})`;
        }
      }
      return created!;
    }));

    const emailSent = await this.sendVoucherEmail(order.id);
    return {
      orderId: order.id, number: order.number, accessToken, totalCents: priced.totalCents,
      payment: { provider: "test", action: "none" }, test: true, emailSent,
    };
  }

  /**
   * Real checkout through the Visma Pay channel. Every product carries the business's sub-merchant ID and
   * commission level, so Visma Pay settles each business directly and withholds Vendelia's commission.
   */
  private async createPaid(input: CheckoutInput, locale: Locale, customerId: string | null): Promise<CreateOrderResponse> {
    const visma = this.visma!;
    const { quote: priced, merchantOf } = await this.catalogue.priceOrder(input.items);
    if (priced.unavailable.length || !priced.lines.length) throw new HttpProblem(409, "itemsUnavailable");

    // Payments open per business only after Visma Pay has approved its merchant application.
    const merchantIds = [...new Set(priced.lines.map((line) => merchantOf.get(line.dealId)!))];
    const merchants = await this.sql<{ id: string; status: string; sub_id: number | null; app_status: string; cp: string | null; commission_bps: number }[]>`
      SELECT id, status, visma_sub_merchant_id AS sub_id, visma_application_status AS app_status, visma_commission_level AS cp,
        coalesce(commission_bps, ${this.policy.commissionBps}::int) AS commission_bps
      FROM public.merchants WHERE id IN ${this.sql(merchantIds)}`;
    const byId = new Map(merchants.map((m) => [m.id, m]));
    if (merchantIds.some((id) => {
      const m = byId.get(id);
      return !m || m.status !== "active" || m.app_status !== "completed" || !m.sub_id;
    })) throw new HttpProblem(409, "merchantPaymentsPending");
    // wp3.2 shows one business as the seller, so a payment may hold only that business's products.
    if (visma.version === "wp3.2" && merchantIds.length > 1) throw new HttpProblem(409, "oneBusinessPerOrder");
    // Visma Pay withholds exactly what the level says, so a rate without its own level is refused, never approximated.
    const levels = priced.lines.map((line) => {
      const m = byId.get(merchantOf.get(line.dealId)!)!;
      const level = commissionLevel(visma, this.policy, m, line.vatBps);
      if (!level) console.error(`No Visma Pay commission level for ${m.commission_bps} bps at VAT ${line.vatBps} bps (business ${m.id}); add it to VISMA_PAY_COMMISSION_LEVELS`);
      return level;
    });
    if (levels.some((level) => !level)) throw new HttpProblem(409, "merchantPaymentsPending");

    const email = input.contact.email.toLowerCase();
    const accessToken = randomBytes(32).toString("base64url");
    const recipient = input.gift.enabled ? input.gift.recipientName : null;
    const createdAt = new Date().toISOString();
    const order = await this.withUniqueRetry(() => this.sql.begin(async (tx) => {
      const [created] = await tx<{ id: string; number: string }[]>`
        INSERT INTO public.orders (number, status, is_test, locale, email, first_name, last_name, phone,
          gift_recipient_name, gift_message, newsletter, payment_method, payment_provider, total_cents, vat_by_rate,
          access_token_hash, created_at, customer_id)
        VALUES (${newOrderNumber()}, 'pending', false, ${locale}, ${email}, ${input.contact.firstName},
          ${input.contact.lastName}, ${input.contact.phone || null}, ${recipient},
          ${input.gift.enabled ? input.gift.message || null : null}, ${input.newsletter},
          ${input.payment.method}, 'visma', ${priced.totalCents}, ${JSON.stringify(priced.vatByRate)},
          ${hashToken(accessToken)}, ${createdAt}, ${customerId})
        RETURNING id, number`;
      const products: VismaProduct[] = [];
      for (const [index, line] of priced.lines.entries()) {
        const merchant = byId.get(merchantOf.get(line.dealId)!)!;
        const cp = levels[index]!;
        const [item] = await tx<{ id: string }[]>`
          INSERT INTO public.order_items (order_id, line_no, deal_id, option_id, qty, unit_price_cents, total_cents,
            vat_bps, title, option_label, merchant_name, visma_sub_merchant_id, visma_commission_level,
            commission_bps, commission_vat_bps)
          VALUES (${created!.id}, ${index + 1}, ${line.dealId}, ${line.optionId}, ${line.qty}, ${line.unitPriceCents},
            ${line.totalCents}, ${line.vatBps}, ${JSON.stringify(line.baseTitle ?? line.title)},
            ${line.optionLabel ? JSON.stringify(line.optionLabel) : null}, ${line.merchantName}, ${merchant.sub_id}, ${cp},
            ${merchant.commission_bps}, ${this.policy.commissionVatBps})
          RETURNING id`;
        products.push(vismaProduct(item!.id, line, locale, merchant.sub_id!, cp));
      }
      return { ...created!, products };
    }));

    let token: string;
    try {
      token = await visma.createPaymentToken({
        orderNumber: order.number, amountCents: priced.totalCents, email, lang: locale,
        selected: selectedMethods(input.payment.method, input.payment.bank),
        customer: { firstname: input.contact.firstName, lastname: input.contact.lastName, email },
        products: order.products,
      });
    } catch (error) {
      const detail = error instanceof Error ? `${error.message} ${(error as { errors?: string[] }).errors?.join("; ") ?? ""}` : String(error);
      console.error(`Visma Pay payment could not be created for order ${order.number}:`, detail);
      await this.sql`UPDATE public.orders SET status = 'failed', payment_failed_at = now() WHERE id = ${order.id} AND status = 'pending'`;
      throw new HttpProblem(502, "paymentUnavailable");
    }
    await this.sql`UPDATE public.orders SET payment_token = ${token} WHERE id = ${order.id}`;
    return {
      orderId: order.id, number: order.number, accessToken, totalCents: priced.totalCents,
      payment: { provider: "visma", action: "redirect", redirectUrl: visma.paymentPageUrl(token) },
      test: false, emailSent: false,
    };
  }

  /**
   * Visma Pay return (browser) and notify (server) calls. The AUTHCODE proves Visma Pay sent it; anything but
   * a plain success is checked again with check_payment_status, because a failed payment can still succeed later.
   * Returns null when the call is not genuine or names no Vendelia order.
   */
  async handleVismaCallback(query: VismaCallback): Promise<{ orderId: string; locale: Locale; outcome: "paid" | "pending" | "failed" } | null> {
    if (!this.visma || !this.visma.verifyCallback(query)) return null;
    const [order] = await this.sql<{ id: string; locale: Locale; status: string }[]>`
      SELECT id, locale, status FROM public.orders WHERE number = ${query.ORDER_NUMBER!} AND payment_provider = 'visma'`;
    if (!order) return null;
    const code = Number(query.RETURN_CODE);
    const outcome = code === 0 ? "paid" as const : await this.providerOutcome(query.ORDER_NUMBER!, code === 1 || code === 10 ? "failed" : "pending");
    await this.applyOutcome(order.id, outcome, query.SETTLED === "1", query.INCIDENT_ID || null);
    // An order that was already paid stays paid, whatever a late callback says.
    const [current] = await this.sql<{ status: string }[]>`SELECT status FROM public.orders WHERE id = ${order.id}`;
    return { orderId: order.id, locale: order.locale, outcome: current?.status === "paid" ? "paid" : outcome };
  }

  /** Asks Visma Pay for a pending order's status, e.g. when the notify call cannot reach this server. */
  private async refreshPending(orderId: string) {
    if (!this.visma) return;
    const [order] = await this.sql<{ number: string }[]>`
      SELECT number FROM public.orders WHERE id = ${orderId} AND status = 'pending' AND payment_provider = 'visma'`;
    if (!order) return;
    const outcome = await this.providerOutcome(order.number, "pending");
    // Only a definite answer changes the order; an abandoned payment page stays pending until its token expires.
    if (outcome !== "pending") await this.applyOutcome(orderId, outcome, null, null);
  }

  private async providerOutcome(orderNumber: string, otherwise: "pending" | "failed"): Promise<"paid" | "pending" | "failed"> {
    try {
      const status = await this.visma!.checkPaymentStatus(orderNumber);
      if (status.result === 0) return "paid";
      if (status.result === 2 || status.result === 4) return "failed";
      if (status.result === 3) return "pending";
    } catch (error) {
      console.error(`Visma Pay status check failed for order ${orderNumber}:`, error instanceof Error ? error.message : error);
    }
    return otherwise;
  }

  private async applyOutcome(orderId: string, outcome: "paid" | "pending" | "failed", settled: boolean | null, incidentId: string | null) {
    if (outcome === "paid") await this.markPaid(orderId, settled);
    if (outcome === "failed") {
      await this.sql`UPDATE public.orders SET status = 'failed', payment_failed_at = now(), payment_incident_id = ${incidentId}
        WHERE id = ${orderId} AND status = 'pending'`;
    }
  }

  /**
   * Issues the vouchers of a paid order and emails them, once. The order row is locked, so the return and notify
   * calls arriving together cannot both issue vouchers. A failed order can still turn paid (late bank confirmation).
   */
  async markPaid(orderId: string, settled: boolean | null = null): Promise<boolean> {
    const issued = await this.withUniqueRetry(() => this.sql.begin(async (tx) => {
      const [order] = await tx<{ status: string; gift_recipient_name: string | null }[]>`
        SELECT status, gift_recipient_name FROM public.orders WHERE id = ${orderId} FOR UPDATE`;
      if (!order || (order.status !== "pending" && order.status !== "failed")) return false;
      const items = await tx<{ id: string; deal_id: string; option_id: string; qty: number; unit_price_cents: number; merchant_id: string }[]>`
        SELECT oi.id, oi.deal_id, oi.option_id, oi.qty, oi.unit_price_cents, d.merchant_id
        FROM public.order_items oi JOIN public.deals d ON d.id = oi.deal_id
        WHERE oi.order_id = ${orderId} ORDER BY oi.line_no`;
      // Validity and the cancellation window start when the payment is confirmed.
      const now = new Date();
      const issuedAt = now.toISOString();
      const expiresAt = voucherExpiry(now, this.policy.voucherValidityMonths).toISOString();
      const cancellableUntil = addDays(now, this.policy.refundWindowDays).toISOString();
      for (const item of items) {
        for (let unit = 0; unit < item.qty; unit++) {
          const code = newVoucherCode();
          await tx`
            INSERT INTO public.vouchers (code, qr_payload, order_id, order_item_id, deal_id, option_id, merchant_id,
              is_test, price_cents, recipient_name, issued_at, expires_at, cancellable_until)
            VALUES (${code}, ${voucherQrPayload(this.config.siteUrl, code)}, ${orderId}, ${item.id}, ${item.deal_id},
              ${item.option_id}, ${item.merchant_id}, false, ${item.unit_price_cents}, ${order.gift_recipient_name},
              ${issuedAt}, ${expiresAt}, ${cancellableUntil})`;
        }
      }
      await tx`UPDATE public.orders SET status = 'paid', paid_at = ${issuedAt}, payment_settled = ${settled},
        payment_failed_at = NULL WHERE id = ${orderId}`;
      return true;
    }));
    if (issued) await this.sendVoucherEmail(orderId);
    return issued;
  }

  /** Builds the PDF from what was saved, emails it, and records the outcome on the order. */
  async sendVoucherEmail(orderId: string): Promise<boolean> {
    const loaded = await this.load(orderId);
    if (!loaded) return false;
    const { order } = loaded;
    try {
      const pdf = await this.pdfFor(loaded);
      const message = buildVoucherEmail({
        locale: order.locale, firstName: order.first_name, orderNumber: order.number,
        vouchers: loaded.documents, supportEmail: this.config.mail.replyTo, siteUrl: this.config.siteUrl,
      });
      await this.mailer.send({
        to: order.email, ...message,
        attachments: [{ filename: pdf.filename, content: pdf.bytes, contentType: "application/pdf" }],
      });
      await this.sql`UPDATE public.orders SET email_status = 'sent', email_sent_at = now(), email_error = NULL WHERE id = ${orderId}`;
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`Voucher email failed for order ${order.number}:`, reason);
      await this.sql`UPDATE public.orders SET email_status = 'failed', email_error = ${reason.slice(0, 500)} WHERE id = ${orderId}`;
      return false;
    }
  }

  /** Order with its vouchers, for the guest holding the order's access token. */
  async get(orderId: string, token: string | undefined): Promise<OrderDTO | null> {
    let loaded = await this.authorized(orderId, token);
    if (!loaded) return null;
    if (loaded.order.status === "pending") {
      await this.refreshPending(orderId);
      loaded = (await this.load(orderId)) ?? loaded;
    }
    return this.toDto(loaded);
  }

  private toDto(loaded: NonNullable<Awaited<ReturnType<OrderService["load"]>>>): OrderDTO {
    const { order, rows } = loaded;
    return {
      id: order.id, number: order.number, status: order.status, test: order.is_test, emailStatus: order.email_status,
      email: order.email, totalCents: order.total_cents, paymentMethod: order.payment_method,
      createdAt: iso(order.created_at),
      vouchers: rows.map((row): VoucherDTO => ({
        code: row.code, status: row.status, dealSlug: row.slug, title: row.title, optionLabel: row.option_label,
        merchantName: row.merchant_name, street: row.street ?? "", zip: row.zip ?? "", cityId: row.city_id,
        meetingPoint: row.meeting_point, howTo: howToText(row.how_to), priceCents: row.price_cents,
        issuedAt: iso(row.issued_at), expiresAt: iso(row.expires_at),
        redeemedAt: isoOrNull(row.redeemed_at), refundedAt: isoOrNull(row.refunded_at),
        cancellableUntil: isoOrNull(row.cancellable_until), recipientName: row.recipient_name,
        orderNumber: order.number, imageUrl: row.image_url, qrPayload: row.qr_payload, test: row.is_test,
      })),
    };
  }

  /** Account ID owns linked purchases. Confirmed email can also access unlinked guest/legacy orders. */
  async forCustomer(user: Pick<SessionUserDTO, 'id' | 'email'>): Promise<VoucherDTO[]> {
    const orders = await this.sql<{ id: string }[]>`
      SELECT id FROM public.orders WHERE customer_id = ${user.id}
        OR (customer_id IS NULL AND lower(email) = ${user.email.toLowerCase()}) ORDER BY created_at DESC`;
    const vouchers: VoucherDTO[] = [];
    for (const order of orders) {
      const loaded = await this.load(order.id);
      if (loaded) vouchers.push(...this.toDto(loaded).vouchers);
    }
    if (!vouchers.length) return vouchers;
    const pending = await this.sql<{ code: string; created_at: string }[]>`
      SELECT v.code, to_json(r.created_at) AS created_at FROM public.refund_requests r
      JOIN public.vouchers v ON v.id = r.voucher_id
      WHERE r.status = 'pending' AND v.code IN ${this.sql(vouchers.map((v) => v.code))}`;
    const requested = new Map(pending.map((r) => [r.code, iso(r.created_at)]));
    return vouchers.map((v) => ({ ...v, refundRequestedAt: requested.get(v.code) ?? null }));
  }

  /**
   * A customer asks for a refund; nothing is refunded here. Stores one pending request per voucher, emails
   * customer service and leaves the decision to an admin (see refundForAdmin).
   */
  async requestRefund(user: Pick<SessionUserDTO, 'id' | 'email' | 'name'>, rawCode: string, rawReason?: unknown): Promise<VoucherDTO> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) throw new HttpProblem(400, 'invalidVoucherCode');
    const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 1000) : '';
    const [row] = await this.sql<{ id: string; order_id: string; status: VoucherStatus; redeemed_at: string | null;
      refunded_at: string | null; cancellable_until: string | null }[]>`
      SELECT v.id, v.order_id, v.status, to_json(v.redeemed_at) AS redeemed_at, to_json(v.refunded_at) AS refunded_at,
        to_json(v.cancellable_until) AS cancellable_until
      FROM public.vouchers v JOIN public.orders o ON o.id = v.order_id
      WHERE v.code = ${parsed.data} AND (o.customer_id = ${user.id}
        OR (o.customer_id IS NULL AND lower(o.email) = ${user.email.toLowerCase()}))`;
    if (!row) throw new HttpProblem(404, 'voucher_not_found');
    if (row.status !== 'active' || row.redeemed_at || row.refunded_at) throw new HttpProblem(409, 'refundNotEligible');
    // The page shows only the date, so the window runs to the end of that day (also for vouchers bought before this rule).
    if (!row.cancellable_until || endOfHelsinkiDay(new Date(row.cancellable_until)).getTime() < Date.now()) throw new HttpProblem(409, 'refundWindowClosed');
    const [created] = await this.sql<{ id: string }[]>`
      INSERT INTO public.refund_requests (voucher_id, requested_by, reason)
      VALUES (${row.id}, ${user.id}, ${reason || null}) ON CONFLICT DO NOTHING RETURNING id`;
    const voucher = (await this.forCustomer(user)).find((v) => v.code === parsed.data);
    if (!voucher) throw new HttpProblem(404, 'voucher_not_found');
    if (created) {
      const mail = buildRefundRequestEmail({ code: voucher.code, orderNumber: voucher.orderNumber, deal: pick(voucher.title, 'fi'),
        amountCents: voucher.priceCents, customerName: user.name, customerEmail: user.email, reason, test: voucher.test });
      try { await this.mailer.send({ to: COMPANY.customerEmail, replyTo: user.email, attachments: [], ...mail }); }
      catch (error) { console.error(`Refund request email failed for ${voucher.code}:`, error instanceof Error ? error.message : error); }
    }
    return voucher;
  }

  /** Open customer refund requests for the admin refunds screen, oldest first. */
  async adminRefundRequests() {
    // Close requests whose voucher was refunded in the meantime, however that happened.
    await this.sql`UPDATE public.refund_requests r SET status = 'approved', resolved_at = now()
      FROM public.vouchers v WHERE v.id = r.voucher_id AND r.status = 'pending'
        AND (v.status = 'refunded' OR v.refunded_at IS NOT NULL)`;
    const [countRows, rows] = await Promise.all([
      this.sql<{ total: number }[]>`SELECT count(*)::int AS total
        FROM public.refund_requests r JOIN public.vouchers v ON v.id = r.voucher_id
        WHERE r.status = 'pending' AND v.status IN ('active', 'expired')
          AND v.redeemed_at IS NULL AND v.refunded_at IS NULL`,
      this.sql<{ code: string; reason: string | null; created_at: string; title: LocalizedText;
      option_label: LocalizedText | null; price_cents: number; number: string; email: string; first_name: string; last_name: string }[]>`
      SELECT v.code, r.reason, to_json(r.created_at) AS created_at, oi.title, oi.option_label, v.price_cents,
        o.number, o.email, o.first_name, o.last_name
      FROM public.refund_requests r
      JOIN public.vouchers v ON v.id = r.voucher_id JOIN public.order_items oi ON oi.id = v.order_item_id
      JOIN public.orders o ON o.id = v.order_id
      WHERE r.status = 'pending' AND v.status IN ('active', 'expired') AND v.redeemed_at IS NULL AND v.refunded_at IS NULL
      ORDER BY r.created_at`,
    ]);
    return { total: countRows[0]?.total ?? 0, requests: rows.map((r) => ({ code: r.code, reason: r.reason, requestedAt: iso(r.created_at), title: r.title,
      optionLabel: r.option_label, priceCents: r.price_cents, orderNumber: r.number, email: r.email,
      name: `${r.first_name} ${r.last_name}`.trim() })) };
  }

  /** Same account ownership rule as the portal; another account's linked order never falls back to email. */
  async customerVoucherPdf(user: Pick<SessionUserDTO, 'id' | 'email'>, rawCode: string) {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) return null;
    const [row] = await this.sql<{ order_id: string }[]>`
      SELECT v.order_id FROM public.vouchers v JOIN public.orders o ON o.id = v.order_id
      WHERE v.code = ${parsed.data} AND (o.customer_id = ${user.id}
        OR (o.customer_id IS NULL AND lower(o.email) = ${user.email.toLowerCase()}))`;
    const loaded = row ? await this.load(row.order_id) : null;
    if (!loaded) return null;
    const documents = loaded.documents.filter((d) => d.code === parsed.data);
    const bytes = await renderVoucherPdf(documents, this.pdfOptions(loaded.order.locale));
    return { bytes, filename: `${voucherText(loaded.order.locale).fileName}-${parsed.data}.pdf` };
  }

  /** A sample voucher's PDF for the demo account, drawn by the same renderer as real vouchers. */
  async demoVoucherPdf(rawCode: string, locale: Locale) {
    const { vouchers, user } = demoAccount(this.config.siteUrl);
    const v = vouchers.find((x) => x.code === rawCode.trim().toUpperCase());
    if (!v) return null;
    const city = pick(v.cityName, locale);
    const doc: VoucherDocument = {
      code: v.code, qrPayload: v.qrPayload, title: v.title, optionLabel: v.optionLabel, merchant: v.merchant,
      address: `${v.street}, ${v.zip} ${city}`, serviceArea: null, cities: [city],
      howTo: v.howToSteps, terms: v.terms, dealUrl: `${this.config.siteUrl}/${locale}/deals/${v.dealSlug}`,
      priceCents: v.priceCents, vatBps: v.vatBps, issuedAt: v.issuedAt, expiresAt: v.expiresAt,
      orderNumber: v.orderNumber, buyerName: user.name, recipientName: v.recipientName, giftMessage: null,
    };
    const bytes = await renderVoucherPdf([doc], this.pdfOptions(locale));
    return { bytes, filename: `${voucherText(locale).fileName}-${v.code}.pdf` };
  }

  /** The same PDF that was emailed, for downloading from the confirmation page. */
  async pdf(orderId: string, token: string | undefined) {
    const loaded = await this.authorized(orderId, token);
    return loaded ? this.pdfFor(loaded) : null;
  }

  /**
   * Marks one of the business's own vouchers as used. A single conditional UPDATE does it, so the voucher must
   * still be active and unexpired at that moment and two tills cannot both redeem it. Refusals return why,
   * with the same results as the lookup. The payout uses the commission the voucher was sold at.
   */
  async redeemForMerchant(rawCode: string, merchantId: string, actorId: string): Promise<{ redeemed: boolean; voucher: RedeemLookupDTO }> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) return { redeemed: false, voucher: { code: rawCode.trim().toUpperCase(), result: 'not_found' } };
    const [row] = await this.sql<(Rates & { price_cents: number; vat_bps: number })[]>`
      UPDATE public.vouchers v SET status = 'redeemed', redeemed_at = now(),
        redeemed_by = ${actorId}, redeemed_by_role = 'merchant'
      FROM public.order_items oi
      WHERE oi.id = v.order_item_id AND v.code = ${parsed.data} AND v.merchant_id = ${merchantId}
        AND v.status = 'active' AND v.expires_at > now() AND v.redeemed_at IS NULL AND v.refunded_at IS NULL
      RETURNING v.price_cents, oi.vat_bps, coalesce(oi.commission_bps, ${this.policy.commissionBps}::int) AS commission_bps, coalesce(oi.commission_vat_bps, ${this.policy.commissionVatBps}::int) AS commission_vat_bps`;
    const voucher = await this.lookupForMerchant(parsed.data, merchantId);
    if (!row) return { redeemed: false, voucher };
    return { redeemed: true, voucher: { ...voucher, payoutCents: payoutCents(row.price_cents, row.vat_bps, ratesOf(row)) } };
  }

  /** Admin support redemption: same single-use/expiry rules, attributed to the verified admin. */
  async redeemForAdmin(rawCode: string, actorId: string): Promise<AdminVoucherDTO> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) throw new HttpProblem(400, 'invalidVoucherCode');
    const [updated] = await this.sql<{ code: string }[]>`
      UPDATE public.vouchers SET status = 'redeemed', redeemed_at = now(),
        redeemed_by = ${actorId}, redeemed_by_role = 'admin'
      WHERE code = ${parsed.data} AND status = 'active' AND expires_at > now()
        AND redeemed_at IS NULL AND refunded_at IS NULL
      RETURNING code`;
    if (updated) await this.sql`UPDATE public.refund_requests SET status = 'approved', resolved_at = now()
      WHERE status = 'pending' AND voucher_id = (SELECT id FROM public.vouchers WHERE code = ${parsed.data})`;
    const voucher = await this.adminVoucher(parsed.data);
    if (!voucher) throw new HttpProblem(404, 'voucher_not_found');
    if (!updated) throw new HttpProblem(409, voucher.refundedAt || voucher.status === 'refunded'
      ? 'redeem_refunded' : voucher.redeemedAt || voucher.status === 'redeemed' ? 'redeem_redeemed' : 'redeem_expired');
    return voucher;
  }

  /** Earnings preview for the session's merchant, each sale at its own rate, with no buyer contact information. */
  async merchantPayoutPreview(merchantId: string): Promise<MerchantPayoutPreviewDTO> {
    const [current] = await this.sql<{ commission_bps: number | null }[]>`SELECT commission_bps FROM public.merchants WHERE id = ${merchantId}`;
    const rows = await this.sql<{
      commission_bps: number; commission_vat_bps: number;
      code: string; title: LocalizedText; option_label: LocalizedText | null; slug: string; number: string;
      redeemed_at: string; issued_at: string; is_test: boolean; price_cents: number; vat_bps: number;
    }[]>`
      SELECT v.code, oi.title, oi.option_label, d.slug, o.number,
        to_json(v.redeemed_at) AS redeemed_at, to_json(v.issued_at) AS issued_at,
        (v.is_test OR o.is_test) AS is_test, v.price_cents, oi.vat_bps, coalesce(oi.commission_bps, ${this.policy.commissionBps}::int) AS commission_bps, coalesce(oi.commission_vat_bps, ${this.policy.commissionVatBps}::int) AS commission_vat_bps
      FROM public.vouchers v
      JOIN public.order_items oi ON oi.id = v.order_item_id
      JOIN public.orders o ON o.id = v.order_id
      JOIN public.deals d ON d.id = v.deal_id
      WHERE v.merchant_id = ${merchantId} AND v.status = 'redeemed' AND v.redeemed_at IS NOT NULL
      ORDER BY v.redeemed_at DESC, v.id DESC LIMIT 201`;
    return {
      preview: true, commissionBps: current?.commission_bps ?? this.policy.commissionBps, commissionVatBps: this.policy.commissionVatBps,
      hasMore: rows.length > 200,
      rows: rows.slice(0, 200).map(r => ({
        code: r.code, title: r.title, optionLabel: r.option_label, dealSlug: r.slug, orderNumber: r.number,
        redeemedAt: iso(r.redeemed_at), issuedAt: iso(r.issued_at), test: r.is_test, vatBps: r.vat_bps,
        commissionBps: r.commission_bps, commissionVatBps: r.commission_vat_bps,
        ...voucherSplit(r.price_cents, r.vat_bps, ratesOf(r)),
      })),
    };
  }

  /**
   * Support can refund an unused voucher even after cancellation/expiry. A paid, non-test Visma Pay voucher is
   * refunded there first (one product unit, so the right business is debited from its next settlement); if Visma
   * Pay refuses, the voucher stays active. Test/unpaid and non-Visma orders only change voucher state.
   */
  async refundForAdmin(rawCode: string): Promise<AdminVoucherDTO> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) throw new HttpProblem(400, 'invalidVoucherCode');
    const [updated] = await this.sql.begin(async (tx) => {
      const [eligible] = await tx<{ id: string; order_item_id: string; number: string; email: string; provider: string | null; is_test: boolean }[]>`
        SELECT v.id, v.order_item_id, o.number, o.email, o.payment_provider AS provider, (v.is_test OR o.is_test) AS is_test
        FROM public.vouchers v JOIN public.orders o ON o.id = v.order_id
        WHERE v.code = ${parsed.data} AND v.status IN ('active', 'expired') AND v.redeemed_at IS NULL AND v.refunded_at IS NULL
        FOR UPDATE OF v`;
      if (!eligible) return [];
      let refundId: string | null = null;
      if (eligible.provider === 'visma' && !eligible.is_test) {
        if (!this.visma) throw new HttpProblem(503, 'paymentUnavailable');
        refundId = await this.refundAtVisma(eligible.number, eligible.order_item_id, eligible.email);
      }
      return tx<{ code: string }[]>`
        UPDATE public.vouchers SET status = 'refunded', refunded_at = now(), provider_refund_id = ${refundId}
        WHERE id = ${eligible.id} RETURNING code`;
    });
    const voucher = await this.adminVoucher(parsed.data);
    if (!voucher) throw new HttpProblem(404, 'voucher_not_found');
    if (!updated) throw new HttpProblem(409, voucher.status === 'redeemed' || voucher.redeemedAt
      ? 'refundAlreadyRedeemed' : voucher.status === 'refunded' || voucher.refundedAt ? 'refundAlreadyRefunded' : 'refundNotEligible');
    await this.sendRefundEmail(voucher);
    return voucher;
  }

  /** Tells the customer their refund was recorded. A mail failure is logged and never undoes the refund. */
  private async sendRefundEmail(voucher: AdminVoucherDTO) {
    try {
      const [order] = await this.sql<{ locale: Locale }[]>`
        SELECT o.locale FROM public.orders o JOIN public.vouchers v ON v.order_id = o.id WHERE v.code = ${voucher.code}`;
      const locale = order?.locale ?? 'fi';
      const mail = buildRefundEmail({ locale, name: voucher.order.name, code: voucher.code,
        deal: itemTitleText(voucher, locale), amountCents: voucher.priceCents });
      await this.mailer.send({ to: voucher.order.email, attachments: [], ...mail });
    } catch (error) {
      console.error(`Refund email failed for ${voucher.code}:`, error instanceof Error ? error.message : error);
    }
  }

  /** One unit of the order line the voucher belongs to; Visma Pay's own product ID comes from get_payment. */
  private async refundAtVisma(orderNumber: string, orderItemId: string, email: string): Promise<string> {
    try {
      const { result, payment } = await this.visma!.getPayment(orderNumber);
      const product = result === 0 ? payment?.payment_products?.find((p) => p.id === orderItemId) : undefined;
      if (!product) throw new Error(`product ${orderItemId} not found in payment (result ${result})`);
      const refund = await this.visma!.createRefund(orderNumber, [{ product_id: product.product_id, count: 1 }], email);
      return refund.refundId;
    } catch (error) {
      const detail = error instanceof Error ? `${error.message} ${(error as { errors?: string[] }).errors?.join("; ") ?? ""}` : String(error);
      console.error(`Visma Pay refund failed for order ${orderNumber}:`, detail);
      throw new HttpProblem(502, 'refundProviderFailed');
    }
  }

  async adminRefunds() {
    const rows = await this.adminVouchersWhere(this.sql`v.status = 'refunded' AND v.refunded_at IS NOT NULL`,
      this.sql`v.refunded_at DESC, v.id DESC`);
    return { refunds: rows, hasMore: false };
  }

  /** Full detail of one voucher for admins (support questions, disputes). */
  async adminVoucher(rawCode: string): Promise<AdminVoucherDTO | null> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) return null;
    const [row] = await this.adminVouchersWhere(this.sql`v.code = ${parsed.data}`, this.sql`v.issued_at DESC`, 1);
    return row ?? null;
  }

  /** The latest orders across all businesses, newest first, with their lines. */
  async adminOrders(): Promise<AdminOrderDTO[]> {
    const rows = await this.sql<{
      id: string; number: string; status: string; email: string; payment_method: string; total_cents: number;
      created_at: string; paid_at: string | null; email_status: 'pending' | 'sent' | 'failed'; email_sent_at: string | null;
      vouchers: number; refunded: number;
      items: { qty: number; title: LocalizedText; option_label: LocalizedText | null; merchant_name: string }[];
    }[]>`
      SELECT o.id, o.number, o.status, o.email, o.payment_method, o.total_cents, o.email_status,
        to_json(o.created_at) AS created_at, to_json(o.paid_at) AS paid_at, to_json(o.email_sent_at) AS email_sent_at,
        (SELECT count(*)::int FROM public.vouchers v WHERE v.order_id = o.id) AS vouchers,
        (SELECT count(*)::int FROM public.vouchers v WHERE v.order_id = o.id AND v.status = 'refunded') AS refunded,
        coalesce((SELECT jsonb_agg(jsonb_build_object('qty', oi.qty, 'title', oi.title, 'option_label', oi.option_label,
          'merchant_name', oi.merchant_name) ORDER BY oi.line_no)
          FROM public.order_items oi WHERE oi.order_id = o.id), '[]'::jsonb) AS items
      FROM public.orders o
      ORDER BY o.created_at DESC, o.id`;
    return rows.map((r) => ({
      id: r.id, number: r.number,
      status: r.status === 'test_unpaid' ? 'test'
        : r.status === 'paid' && r.vouchers > 0 && r.refunded === r.vouchers ? 'refunded'
        : r.status as 'paid' | 'pending' | 'failed',
      email: r.email, paymentMethod: r.payment_method, totalCents: r.total_cents,
      createdAt: iso(r.created_at), paidAt: isoOrNull(r.paid_at),
      emailStatus: r.email_status, emailSentAt: isoOrNull(r.email_sent_at),
      items: r.items.map((i) => ({ qty: i.qty, title: i.title, optionLabel: i.option_label, merchantName: i.merchant_name })),
    }));
  }

  /**
   * Platform money from the database: sold vouchers per Helsinki day (last ~13 months), what each business has earned,
   * and refunds. A sale is a voucher on a paid order that was not refunded; test orders only when `includeTest`.
   * Each voucher is split on its own (same rounding as the business payout view), at the commission it was sold at.
   */
  async adminFinance(includeTest: boolean): Promise<AdminFinanceDTO> {
    const sold = includeTest
      ? this.sql`(o.status = 'paid' OR o.status = 'test_unpaid')`
      : this.sql`(o.status = 'paid' AND NOT o.is_test AND NOT v.is_test)`;
    const [dayRows, merchantRows, [refunded]] = await Promise.all([
      this.sql<(Rates & { day: string; vat_bps: number; price_cents: number; n: number })[]>`
        SELECT to_char((v.issued_at AT TIME ZONE 'Europe/Helsinki')::date, 'YYYY-MM-DD') AS day,
          oi.vat_bps, v.price_cents, coalesce(oi.commission_bps, ${this.policy.commissionBps}::int) AS commission_bps, coalesce(oi.commission_vat_bps, ${this.policy.commissionVatBps}::int) AS commission_vat_bps, count(*)::int AS n
        FROM public.vouchers v
        JOIN public.order_items oi ON oi.id = v.order_item_id
        JOIN public.orders o ON o.id = v.order_id
        WHERE ${sold} AND v.status <> 'refunded' AND v.issued_at >= now() - interval '400 days'
        GROUP BY 1, 2, 3, 4, 5 ORDER BY 1`,
      this.sql<(Rates & { merchant_id: string; name: string; state: 'redeemed' | 'open'; vat_bps: number; price_cents: number; n: number; last_redeemed_at: string | null })[]>`
        SELECT v.merchant_id, m.display_name AS name,
          CASE WHEN v.status = 'redeemed' THEN 'redeemed' ELSE 'open' END AS state,
          oi.vat_bps, v.price_cents, coalesce(oi.commission_bps, ${this.policy.commissionBps}::int) AS commission_bps, coalesce(oi.commission_vat_bps, ${this.policy.commissionVatBps}::int) AS commission_vat_bps, count(*)::int AS n, to_json(max(v.redeemed_at)) AS last_redeemed_at
        FROM public.vouchers v
        JOIN public.order_items oi ON oi.id = v.order_item_id
        JOIN public.orders o ON o.id = v.order_id
        JOIN public.merchants m ON m.id = v.merchant_id
        WHERE ${sold} AND (v.status = 'redeemed' OR (v.status = 'active' AND v.expires_at > now()))
        GROUP BY 1, 2, 3, 4, 5, 6, 7`,
      this.sql<{ n: number; gross: number }[]>`
        SELECT count(*)::int AS n, coalesce(sum(v.price_cents), 0)::int AS gross
        FROM public.vouchers v JOIN public.orders o ON o.id = v.order_id
        WHERE v.status = 'refunded' AND ${includeTest ? this.sql`true` : this.sql`NOT o.is_test AND NOT v.is_test`}`,
    ]);

    const days = new Map<string, AdminFinanceDayDTO>();
    for (const r of dayRows) {
      const day = days.get(r.day) ?? { date: r.day, vouchers: 0, grossCents: 0, netCents: 0, saleVatCents: 0,
        commissionCents: 0, commissionVatCents: 0, feeCents: 0, payoutCents: 0 };
      const split = voucherSplit(r.price_cents, r.vat_bps, ratesOf(r));
      for (const k of ['grossCents', 'netCents', 'saleVatCents', 'commissionCents', 'commissionVatCents', 'feeCents', 'payoutCents'] as const) {
        day[k] += split[k] * r.n;
      }
      day.vouchers += r.n;
      days.set(r.day, day);
    }

    const merchants = new Map<string, AdminFinanceMerchantDTO>();
    for (const r of merchantRows) {
      const m = merchants.get(r.merchant_id) ?? { merchantId: r.merchant_id, name: r.name, redeemedVouchers: 0,
        redeemedPayoutCents: 0, openVouchers: 0, openPayoutCents: 0, lastRedeemedAt: null };
      const payout = payoutCents(r.price_cents, r.vat_bps, ratesOf(r)) * r.n;
      if (r.state === 'redeemed') {
        m.redeemedVouchers += r.n;
        m.redeemedPayoutCents += payout;
        const last = isoOrNull(r.last_redeemed_at);
        if (last && (!m.lastRedeemedAt || last > m.lastRedeemedAt)) m.lastRedeemedAt = last;
      } else {
        m.openVouchers += r.n;
        m.openPayoutCents += payout;
      }
      merchants.set(r.merchant_id, m);
    }

    return {
      commissionBps: this.policy.commissionBps, commissionVatBps: this.policy.commissionVatBps, includesTest: includeTest,
      days: [...days.values()],
      merchants: [...merchants.values()].sort((a, b) => b.redeemedPayoutCents - a.redeemedPayoutCents || b.openPayoutCents - a.openPayoutCents),
      refunded: { vouchers: refunded?.n ?? 0, grossCents: refunded?.gross ?? 0 },
    };
  }

  /** The latest vouchers bought, redeemed or refunded, across all businesses. */
  adminVouchers(view: 'bought' | 'used' | 'refunded'): Promise<AdminVoucherDTO[]> {
    if (view === 'used') return this.adminVouchersWhere(this.sql`v.redeemed_at IS NOT NULL`, this.sql`v.redeemed_at DESC, v.id`);
    // Same rule as the refunds list: only vouchers whose status is refunded.
    if (view === 'refunded') {
      return this.adminVouchersWhere(this.sql`v.status = 'refunded' AND v.refunded_at IS NOT NULL`, this.sql`v.refunded_at DESC, v.id DESC`);
    }
    return this.adminVouchersWhere(this.sql`true`, this.sql`v.issued_at DESC, v.id`);
  }

  private async adminVouchersWhere(where: ReturnType<Sql>, order: ReturnType<Sql>, limit?: number): Promise<AdminVoucherDTO[]> {
    const rows = await this.sql<{
      commission_bps: number; commission_vat_bps: number;
      code: string; status: VoucherStatus; is_test: boolean; price_cents: number; vat_bps: number;
      title: LocalizedText; option_label: LocalizedText | null; recipient_name: string | null;
      issued_at: string; expires_at: string; cancellable_until: string | null; redeemed_at: string | null; refunded_at: string | null;
      merchant_id: string; merchant_name: string; deal_id: string; slug: string;
      redeemed_by: string | null; redeemed_by_role: 'admin' | 'merchant' | null; redeemed_by_name: string | null;
      order_id: string; number: string; order_status: string; email: string; first_name: string; last_name: string; phone: string | null;
      payment_method: string; total_cents: number; created_at: string; paid_at: string | null; email_status: string;
    }[]>`
      SELECT v.code, v.status, v.is_test, v.price_cents, oi.vat_bps, coalesce(oi.commission_bps, ${this.policy.commissionBps}::int) AS commission_bps, coalesce(oi.commission_vat_bps, ${this.policy.commissionVatBps}::int) AS commission_vat_bps, oi.title, oi.option_label, v.recipient_name,
        to_json(v.issued_at) AS issued_at, to_json(v.expires_at) AS expires_at, to_json(v.cancellable_until) AS cancellable_until,
        to_json(v.redeemed_at) AS redeemed_at, to_json(v.refunded_at) AS refunded_at,
        v.redeemed_by, v.redeemed_by_role, actor.display_name AS redeemed_by_name,
        v.merchant_id, m.display_name AS merchant_name, v.deal_id, d.slug,
        o.id AS order_id, o.number, o.status AS order_status, o.email, o.first_name, o.last_name, o.phone,
        o.payment_method, o.total_cents, to_json(o.created_at) AS created_at, to_json(o.paid_at) AS paid_at, o.email_status
      FROM public.vouchers v
      JOIN public.order_items oi ON oi.id = v.order_item_id
      JOIN public.orders o ON o.id = v.order_id
      JOIN public.merchants m ON m.id = v.merchant_id
      JOIN public.deals d ON d.id = v.deal_id
      LEFT JOIN public.profiles actor ON actor.user_id = v.redeemed_by
      WHERE ${where} ORDER BY ${order} ${limit ? this.sql`LIMIT ${limit}` : this.sql``}`;
    return rows.map((r) => ({
      code: r.code,
      // An active voucher past its date is shown as expired, as the lookup does.
      status: r.status === 'active' && Date.parse(r.expires_at) < Date.now() ? 'expired' : r.status,
      test: r.is_test, title: r.title, optionLabel: r.option_label,
      priceCents: r.price_cents, vatBps: r.vat_bps, payoutCents: payoutCents(r.price_cents, r.vat_bps, ratesOf(r)),
      issuedAt: iso(r.issued_at), expiresAt: iso(r.expires_at), cancellableUntil: isoOrNull(r.cancellable_until),
      redeemedAt: isoOrNull(r.redeemed_at), refundedAt: isoOrNull(r.refunded_at), recipientName: r.recipient_name,
      redeemedByRole: r.redeemed_by_role,
      redeemedBy: r.redeemed_by ? { id: r.redeemed_by, name: r.redeemed_by_name } : null,
      merchant: { id: r.merchant_id, name: r.merchant_name }, deal: { id: r.deal_id, slug: r.slug },
      order: {
        id: r.order_id, number: r.number, status: r.order_status, email: r.email, name: `${r.first_name} ${r.last_name}`.trim(),
        phone: r.phone, paymentMethod: r.payment_method, totalCents: r.total_cents,
        createdAt: iso(r.created_at), paidAt: isoOrNull(r.paid_at), emailStatus: r.email_status,
      },
    }));
  }

  /** Business lookup is scoped to the merchant from the verified membership. */
  async lookupForMerchant(rawCode: string, merchantId: string): Promise<RedeemLookupDTO> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    if (!parsed.success) return { code: rawCode.trim().toUpperCase(), result: 'not_found' };
    const [row] = await this.sql<{ merchant_id: string }[]>`SELECT merchant_id FROM public.vouchers WHERE code = ${parsed.data}`;
    if (!row) return { code: parsed.data, result: 'not_found' };
    if (row.merchant_id !== merchantId) return { code: parsed.data, result: 'other_merchant' };
    return this.lookup(parsed.data);
  }

  /** Verification for the merchant redemption page, reached by scanning the QR code. */
  async lookup(rawCode: string): Promise<RedeemLookupDTO> {
    const parsed = voucherCodeSchema.safeParse(rawCode);
    const code = parsed.success ? parsed.data : rawCode.trim().toUpperCase();
    if (!parsed.success) return { code, result: "not_found" };
    const [row] = await this.sql<{
      status: VoucherStatus; is_test: boolean; expires_at: string; redeemed_at: string | null;
      title: LocalizedText; option_label: LocalizedText | null;
    }[]>`
      SELECT v.status, v.is_test, to_json(v.expires_at) AS expires_at, to_json(v.redeemed_at) AS redeemed_at,
        oi.title, oi.option_label
      FROM public.vouchers v JOIN public.order_items oi ON oi.id = v.order_item_id
      WHERE v.code = ${code}`;
    if (!row) return { code, result: "not_found" };
    const result: RedeemLookupDTO["result"] = row.status === "redeemed" ? "redeemed"
      : row.status === "refunded" ? "refunded"
      : row.status === "expired" || Date.parse(row.expires_at) < Date.now() ? "expired" : "valid";
    return {
      code, result, test: row.is_test, title: row.title, optionLabel: row.option_label,
      expiresAt: iso(row.expires_at), redeemedAt: isoOrNull(row.redeemed_at),
    };
  }

  private async authorized(orderId: string, token: string | undefined) {
    if (!token || !uuidSchema.safeParse(orderId).success) return null;
    const loaded = await this.load(orderId);
    return loaded && loaded.tokenHash === hashToken(token) ? loaded : null;
  }

  private async load(orderId: string) {
    const [order] = await this.sql<(OrderRow & { access_token_hash: string })[]>`
      SELECT id, number, status, is_test, locale, email, first_name, last_name, payment_method,
        total_cents, to_json(created_at) AS created_at, email_status, gift_message, access_token_hash
      FROM public.orders WHERE id = ${orderId}`;
    if (!order) return null;
    const rows = await this.sql<VoucherRow[]>`
      SELECT v.code, v.qr_payload, v.status, v.is_test, v.price_cents, v.recipient_name,
        to_json(v.issued_at) AS issued_at, to_json(v.expires_at) AS expires_at,
        to_json(v.cancellable_until) AS cancellable_until, to_json(v.redeemed_at) AS redeemed_at,
        to_json(v.refunded_at) AS refunded_at,
        oi.title, oi.option_label, oi.vat_bps, oi.merchant_name,
        d.slug, d.image_url, d.how_to, d.terms, d.street, d.zip, d.city_id, d.meeting_point, d.service_area,
        c.name AS city_name,
        coalesce((SELECT jsonb_agg(cc.name ORDER BY cc.sort_order, cc.id) FROM public.deal_cities dc
          JOIN public.cities cc ON cc.id = dc.city_id WHERE dc.deal_id = d.id), '[]'::jsonb) AS coverage,
        m.company_name, m.business_id, m.public_phone, m.public_email, m.website
      FROM public.vouchers v
      JOIN public.order_items oi ON oi.id = v.order_item_id
      JOIN public.deals d ON d.id = v.deal_id
      JOIN public.merchants m ON m.id = v.merchant_id
      LEFT JOIN public.cities c ON c.id = d.city_id
      WHERE v.order_id = ${orderId}
      ORDER BY oi.line_no, v.code`;
    const L = order.locale;
    const documents = rows.map((row): VoucherDocument => ({
      code: row.code, qrPayload: row.qr_payload, title: row.title, optionLabel: row.option_label,
      merchant: {
        name: row.merchant_name, companyName: row.company_name, businessId: row.business_id,
        phone: row.public_phone ?? "", email: row.public_email ?? undefined, website: row.website ?? undefined,
      },
      address: row.street ? `${row.street}${row.zip || row.city_name ? "," : ""} ${[row.zip, pick(row.city_name, L)].filter(Boolean).join(" ")}`.trim() : null,
      serviceArea: row.service_area, cities: row.coverage.map((name) => pick(name, L)),
      howTo: row.how_to, terms: row.terms, dealUrl: `${this.config.siteUrl}/${L}/deals/${row.slug}`,
      priceCents: row.price_cents, vatBps: row.vat_bps,
      issuedAt: iso(row.issued_at), expiresAt: iso(row.expires_at),
      orderNumber: order.number, buyerName: `${order.first_name} ${order.last_name}`,
      recipientName: row.recipient_name, giftMessage: row.recipient_name ? order.gift_message : null,
    }));
    return { order, rows, documents, tokenHash: order.access_token_hash };
  }

  private async pdfFor(loaded: NonNullable<Awaited<ReturnType<OrderService["load"]>>>) {
    const bytes = await renderVoucherPdf(loaded.documents, this.pdfOptions(loaded.order.locale));
    return { bytes, filename: `${voucherText(loaded.order.locale).fileName}-${loaded.order.number}.pdf` };
  }

  private pdfOptions(locale: Locale) {
    return {
      locale, validityMonths: this.policy.voucherValidityMonths, refundWindowDays: this.policy.refundWindowDays,
      supportEmail: this.config.mail.replyTo, siteUrl: this.config.siteUrl,
    };
  }

  /** Order numbers and voucher codes are random; on the rare clash the whole order is retried. */
  private async withUniqueRetry<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const clash = (error as { code?: string }).code === "23505";
        if (!clash || attempt >= attempts) throw error;
      }
    }
  }
}

/** One order line as a Visma Pay channel product. Prices are per unit; price × count sums to the order total. */
export function vismaProduct(id: string, line: { qty: number; unitPriceCents: number; vatBps: number; title: LocalizedText; baseTitle?: LocalizedText | null; optionLabel: LocalizedText | null },
  locale: Locale, subMerchantId: number, commissionLevel: string): VismaProduct {
  const option = line.optionLabel ? pick(line.optionLabel, locale) : "";
  const title = [pick(line.baseTitle ?? line.title, locale), option].filter(Boolean).join(" – ");
  return {
    id, title: title.slice(0, 120), count: line.qty, type: 1,
    price: line.unitPriceCents,
    pretax_price: Math.round((line.unitPriceCents * 10000) / (10000 + line.vatBps)),
    tax: line.vatBps / 100,
    merchant_id: subMerchantId, cp: commissionLevel,
  };
}

/** The voucher card shows the booking steps as one paragraph. */
function howToText(list: LocalizedList): LocalizedText | null {
  const join = (items: string[]) => items.join(" ");
  return list.fi.length ? { fi: join(list.fi), sv: join(list.sv), en: join(list.en) } : null;
}

/** What the business receives for one voucher: commission is charged on the VAT-exclusive price, with VAT on it. */
function payoutCents(grossCents: number, vatBps: number, rates: CommissionRates) {
  return voucherSplit(grossCents, vatBps, rates).payoutCents;
}

type CommissionRates = Pick<PlatformConfig, "commissionBps" | "commissionVatBps">;
/** Commission columns of a sale: the rates saved at purchase, or the platform's for sales made before they were saved. */
interface Rates { commission_bps: number; commission_vat_bps: number }
const ratesOf = (row: Rates): CommissionRates => ({ commissionBps: row.commission_bps, commissionVatBps: row.commission_vat_bps });

/**
 * Visma Pay commission level (cp) for a business's rate at a deal's VAT rate; null when there is none. A code set by
 * hand on the business wins. The default level stands only for the platform rate at the VAT rate of the commission.
 */
export function commissionLevel(visma: Pick<VismaPayClient, "commissionLevels" | "defaultCommissionLevel">, policy: CommissionRates,
  merchant: { cp: string | null; commission_bps: number }, vatBps: number): string | null {
  return merchant.cp || visma.commissionLevels[`${merchant.commission_bps}:${vatBps}`]
    || (merchant.commission_bps === policy.commissionBps && vatBps === policy.commissionVatBps ? visma.defaultCommissionLevel : null);
}

function voucherSplit(grossCents: number, vatBps: number, policy: CommissionRates) {
  const netCents = Math.round((grossCents * 10000) / (10000 + vatBps));
  const commissionCents = Math.round((netCents * policy.commissionBps) / 10000);
  const commissionVatCents = Math.round((commissionCents * policy.commissionVatBps) / 10000);
  const feeCents = commissionCents + commissionVatCents;
  return { grossCents, netCents, saleVatCents: grossCents - netCents, commissionCents,
    commissionVatCents, feeCents, payoutCents: grossCents - feeCents };
}
