import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Visma Pay payment channel ("Kauppapaikka") client, interface wm3.2 / wp3.2.
 * Docs: https://www.vismapay.com/docs/web_payments/?page=full-api-reference
 *
 * Every call uses the CHANNEL's own sub-merchant api key and private key. Each product names the business
 * that owns it (merchant_id = that business's sub-merchant ID) and the commission level (cp) Vendelia takes.
 */
export interface VismaPayConfig {
  /** Channel's own sub-merchant api key (Merchant Portal → Sub-merchants). */
  apiKey: string;
  /** Channel's own sub-merchant private key, used for every authcode. Server only. */
  privateKey: string;
  /** wm3.2: one payment may hold products of several businesses. wp3.2: one business per payment. */
  version: "wm3.2" | "wp3.2";
  /** Level code of the platform's default rate at the standard VAT rate (Merchant Portal → Settings). */
  defaultCommissionLevel: string;
  /** Level code per "commissionBps:vatBps" of the sale, e.g. { "2000:1350": "PRO-42650-3" }. */
  commissionLevels: Record<string, string>;
  /** Public origin Visma Pay calls back (return_url / notify_url). Must use the default port 443/80. */
  callbackBaseUrl: string;
  /** API base, overridable for tests. */
  apiBaseUrl: string;
}

export interface VismaProduct {
  id: string; title: string; count: number;
  /** Cents, VAT included / excluded. */
  price: number; pretax_price: number;
  /** VAT percent, e.g. 25.5. */
  tax: number;
  type: 1 | 2 | 3 | 4;
  merchant_id: number; cp: string;
}

export interface VismaCustomer { firstname?: string; lastname?: string; email?: string; phone?: string }

export interface PaymentTokenRequest {
  orderNumber: string; amountCents: number; email: string; lang: "fi" | "sv" | "en";
  /** Visma Pay method names for payment_method.selected, e.g. ["nordea"] or ["creditcards"]. */
  selected?: string[];
  customer?: VismaCustomer;
  products: VismaProduct[];
}

/** Query parameters on return_url and notify_url (both GET). */
export interface VismaCallback {
  RETURN_CODE?: string; ORDER_NUMBER?: string; SETTLED?: string; INCIDENT_ID?: string; AUTHCODE?: string;
}

export class VismaPayError extends Error {
  constructor(message: string, public readonly result?: number, public readonly errors: string[] = []) { super(message); }
}

type Fetch = typeof fetch;

export class VismaPayClient {
  constructor(private readonly config: VismaPayConfig, private readonly http: Fetch = fetch) {}

  get version() { return this.config.version; }
  get defaultCommissionLevel() { return this.config.defaultCommissionLevel; }
  get commissionLevels() { return this.config.commissionLevels; }

  /** HMAC-SHA256 of the '|'-joined values with the private key, uppercase hex. */
  authcode(...parts: (string | number)[]) {
    return vismaAuthcode(this.config.privateKey, parts);
  }

  paymentPageUrl(token: string) {
    return `${this.config.apiBaseUrl}/token/${encodeURIComponent(token)}`;
  }

  /** Creates the payment and returns the one-use token for the payment page. */
  async createPaymentToken(request: PaymentTokenRequest): Promise<string> {
    const base = this.config.callbackBaseUrl;
    const body = {
      version: this.config.version,
      api_key: this.config.apiKey,
      order_number: request.orderNumber,
      amount: request.amountCents,
      currency: "EUR",
      email: request.email,
      payment_method: {
        type: "e-payment",
        return_url: `${base}/api/payments/visma/return`,
        notify_url: `${base}/api/payments/visma/notify`,
        lang: request.lang,
        // Long enough for strong customer authentication at a bank; the order stays pending meanwhile.
        token_valid_until: String(Math.floor(Date.now() / 1000) + 60 * 60),
        ...(request.selected?.length ? { selected: request.selected } : {}),
      },
      authcode: this.authcode(this.config.apiKey, request.orderNumber),
      ...(request.customer ? { customer: request.customer } : {}),
      products: request.products,
    };
    const response = await this.post<{ result: number; token?: string; errors?: string[] }>("auth_payment", body);
    if (response.result !== 0 || !response.token) {
      throw new VismaPayError(`auth_payment failed (result ${response.result})`, response.result, response.errors);
    }
    return response.token;
  }

  /**
   * Server-side status of a payment by order number.
   * result: 0 paid, 1 invalid, 2 failed, 3 incoming (try later), 4 reversed, 10 maintenance.
   */
  async checkPaymentStatus(orderNumber: string): Promise<{ result: number; settled?: number }> {
    return this.post("check_payment_status", {
      version: this.config.version, api_key: this.config.apiKey, order_number: orderNumber,
      authcode: this.authcode(this.config.apiKey, orderNumber),
    });
  }

  /** Full payment, including Visma Pay's own product IDs needed for product refunds. */
  async getPayment(orderNumber: string): Promise<{ result: number; payment?: VismaPayment }> {
    return this.post("get_payment", {
      version: this.config.version, api_key: this.config.apiKey, order_number: orderNumber,
      authcode: this.authcode(this.config.apiKey, orderNumber),
    });
  }

  /**
   * Refunds products of a settled payment. Channel payments are refunded per product so the right
   * business is debited; the amount is deducted from that business's next settlement.
   */
  async createRefund(orderNumber: string, products: { product_id: number; count: number }[], email?: string) {
    const response = await this.post<{ result: number; type?: "instant" | "email"; refund_id?: number; errors?: string[] }>("create_refund", {
      version: this.config.version, api_key: this.config.apiKey, order_number: orderNumber,
      ...(email ? { email } : {}), products,
      authcode: this.authcode(this.config.apiKey, orderNumber),
    });
    if (response.result !== 0 || response.refund_id === undefined) {
      throw new VismaPayError(`create_refund failed (result ${response.result})`, response.result, response.errors);
    }
    return { refundId: String(response.refund_id), type: response.type ?? "instant" };
  }

  /** Checks AUTHCODE on return/notify: RETURN_CODE|ORDER_NUMBER[|SETTLED][|INCIDENT_ID]. */
  verifyCallback(query: VismaCallback): boolean {
    if (query.RETURN_CODE === undefined || !query.ORDER_NUMBER || !query.AUTHCODE) return false;
    const parts = [query.RETURN_CODE, query.ORDER_NUMBER];
    if (query.SETTLED !== undefined && query.SETTLED !== "") parts.push(query.SETTLED);
    if (query.INCIDENT_ID !== undefined && query.INCIDENT_ID !== "") parts.push(query.INCIDENT_ID);
    const expected = Buffer.from(this.authcode(...parts));
    const given = Buffer.from(query.AUTHCODE.toUpperCase());
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await this.http(`${this.config.apiBaseUrl}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new VismaPayError(`${path} HTTP ${response.status}`);
    return (await response.json()) as T;
  }
}

export interface VismaPayment {
  id: number; amount: number; order_number: string; status: number;
  payment_products?: { product_id: number; id?: string; title?: string; count?: number; merchant_id?: number }[];
}

export function vismaAuthcode(privateKey: string, parts: (string | number)[]) {
  return createHmac("sha256", privateKey).update(parts.map(String).join("|")).digest("hex").toUpperCase();
}

/** Bank name shown at checkout → Visma Pay payment_method.selected value. */
const BANK_METHODS: Record<string, string> = {
  OP: "osuuspankki", Nordea: "nordea", "Danske Bank": "danskebank", "S-Pankki": "spankki", Aktia: "aktia",
  "POP Pankki": "paikallisosuuspankki", "Säästöpankki": "saastopankki", "Oma Säästöpankki": "omasaastopankki",
  "Ålandsbanken": "alandsbanken",
};

/** Sends the customer straight to the method they picked; unknown banks get the bank list. */
export function selectedMethods(method: string, bank?: string): string[] {
  if (method === "mobilepay") return ["mobilepay"];
  if (method === "card") return ["creditcards"];
  return [BANK_METHODS[bank ?? ""] ?? "banks"];
}
