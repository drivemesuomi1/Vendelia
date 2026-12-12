import { it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { adminMerchantPaymentsSchema } from "@vendelia/shared";
import { buildApp } from "../src/app.js";
import { commissionLevels, orderConfig, vismaConfig } from "../src/config.js";
import { selectedMethods, vismaAuthcode, VismaPayClient, type VismaPayConfig } from "../src/integrations/payments/visma-pay.js";
import { commissionLevel, vismaProduct } from "../src/modules/orders/service.js";
import { hashSession } from "../src/modules/auth/service.js";
import type { Mailer } from "../src/modules/vouchers/mailer.js";

const config: VismaPayConfig = {
  apiKey: "channel-api-key", privateKey: "xad3b23s2a0d0328b4ea08yd95", version: "wm3.2",
  defaultCommissionLevel: "CP-DEFAULT", commissionLevels: { "2000:2550": "CP-20" }, callbackBaseUrl: "https://www.vendelia.fi", apiBaseUrl: "https://visma.test/pbwapi",
};

/**
 * Where the return page forwards the customer. It is a page on our own origin (not a 302), so the browser sends the
 * SameSite=Strict session cookie on the next request; it must forward by meta refresh, link and script alike.
 */
function nextPage(html: string) {
  const link = /data-next="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
  assert.equal(/<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1]?.replace(/&amp;/g, "&"), link);
  assert.equal(JSON.parse(/location\.replace\((".*?")\)/.exec(html)![1]!), link);
  return link;
}

/** Records every call to the Visma Pay API and answers with the given results. */
function fakeVisma(answers: Record<string, (body: Record<string, unknown>) => unknown>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).split("/").pop()!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path, body });
    const answer = answers[path];
    if (!answer) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(answer(body)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { client: new VismaPayClient(config, http), calls };
}

it("calculates authcodes exactly as in the Visma Pay documentation examples", () => {
  assert.equal(vismaAuthcode(config.privateKey, ["0", "12345", "1"]), "CCE582990AFB0BFF29A928E8B47E88403505AAF083181E8A7F93B7A42C306E77");
  assert.equal(vismaAuthcode(config.privateKey, ["1", "12345"]), "864F74A47EDEDE35FBD3676C4F41376157AD54D17164633E09A54C4BAD1E573F");
});

it("accepts only genuine return/notify calls", () => {
  const { client } = fakeVisma({});
  const ok = { RETURN_CODE: "0", ORDER_NUMBER: "12345", SETTLED: "1", AUTHCODE: "CCE582990AFB0BFF29A928E8B47E88403505AAF083181E8A7F93B7A42C306E77" };
  assert.equal(client.verifyCallback(ok), true);
  assert.equal(client.verifyCallback({ ...ok, AUTHCODE: ok.AUTHCODE.toLowerCase() }), true);
  assert.equal(client.verifyCallback({ ...ok, RETURN_CODE: "1" }), false);
  assert.equal(client.verifyCallback({ ...ok, ORDER_NUMBER: "12346" }), false);
  assert.equal(client.verifyCallback({ ...ok, SETTLED: undefined }), false);
  assert.equal(client.verifyCallback({ ...ok, AUTHCODE: "short" }), false);
  assert.equal(client.verifyCallback({ RETURN_CODE: "0", ORDER_NUMBER: "12345" }), false);
  const incident = { RETURN_CODE: "1", ORDER_NUMBER: "12345", INCIDENT_ID: "abc", AUTHCODE: vismaAuthcode(config.privateKey, ["1", "12345", "abc"]) };
  assert.equal(client.verifyCallback(incident), true);
});

it("creates the channel payment token with the channel key, sub-merchant IDs and commission levels", async () => {
  const { client, calls } = fakeVisma({ auth_payment: () => ({ result: 0, token: "tok123", type: "e-payment" }) });
  const line = { qty: 2, unitPriceCents: 8900, vatBps: 2550, title: { fi: "Kotisiivous", sv: "Hemstädning", en: "Home cleaning" },
    baseTitle: null, optionLabel: { fi: "3 h", sv: "", en: "3 h" } };
  const product = vismaProduct("item-1", line, "en", 123, "CP1");
  assert.deepEqual(product, { id: "item-1", title: "Home cleaning – 3 h", count: 2, type: 1, price: 8900, pretax_price: 7092, tax: 25.5, merchant_id: 123, cp: "CP1" });
  assert.equal(vismaProduct("item-1", line, "sv", 123, "CP1").title, "Hemstädning – 3 h", "an empty option label falls back to Finnish");

  const token = await client.createPaymentToken({
    orderNumber: "VD-ABC234", amountCents: 17800, email: "a@example.com", lang: "fi", selected: ["nordea"], products: [product],
  });
  assert.equal(token, "tok123");
  assert.equal(client.paymentPageUrl(token), "https://visma.test/pbwapi/token/tok123");
  const body = calls[0]!.body as Record<string, any>;
  assert.equal(calls[0]!.path, "auth_payment");
  assert.equal(body.version, "wm3.2");
  assert.equal(body.api_key, "channel-api-key");
  assert.equal(body.authcode, vismaAuthcode(config.privateKey, ["channel-api-key", "VD-ABC234"]));
  assert.equal(body.currency, "EUR");
  assert.equal(body.amount, body.products.reduce((sum: number, p: { price: number; count: number }) => sum + p.price * p.count, 0));
  assert.deepEqual(body.payment_method.selected, ["nordea"]);
  assert.equal(body.payment_method.return_url, "https://www.vendelia.fi/api/payments/visma/return");
  assert.equal(body.payment_method.notify_url, "https://www.vendelia.fi/api/payments/visma/notify");
  assert.equal(JSON.stringify(body).includes(config.privateKey), false, "the private key is never sent");

  const failing = fakeVisma({ auth_payment: () => ({ result: 1, errors: ["The product.price sum does not match with the total amount."] }) });
  await assert.rejects(failing.client.createPaymentToken({ orderNumber: "VD-X", amountCents: 1, email: "a@b.fi", lang: "fi", products: [] }),
    (error: { errors: string[] }) => error.errors[0]!.includes("price sum"));
});

it("maps the checkout's payment choice to Visma Pay methods", () => {
  assert.deepEqual(selectedMethods("bank", "OP"), ["osuuspankki"]);
  assert.deepEqual(selectedMethods("bank", "POP Pankki"), ["paikallisosuuspankki"]);
  assert.deepEqual(selectedMethods("bank", "Handelsbanken"), ["banks"]);
  assert.deepEqual(selectedMethods("mobilepay"), ["mobilepay"]);
  assert.deepEqual(selectedMethods("card"), ["creditcards"]);
});

it("picks the Visma Pay level by the business's commission and the deal's VAT rate, and never guesses", () => {
  const levels = commissionLevels(" 20/25.5=PRO-2, 20/13.5=PRO-3,12.5/25.5=PRO-4 ");
  assert.deepEqual(levels, { "2000:2550": "PRO-2", "2000:1350": "PRO-3", "1250:2550": "PRO-4" });
  assert.deepEqual(commissionLevels(undefined), {});
  for (const bad of ["20=PRO-2", "20/25.5", "20%/25.5=PRO-2", "20/25.5=PRO-2,20/25.5=PRO-3"]) assert.throws(() => commissionLevels(bad), /VISMA_PAY_COMMISSION_LEVELS/);
  const visma = { commissionLevels: levels, defaultCommissionLevel: "PRO-1" };
  const policy = { commissionBps: 1500, commissionVatBps: 2550 };
  const pick = (bps: number, vat: number, cp: string | null = null) => commissionLevel(visma, policy, { cp, commission_bps: bps }, vat);
  assert.equal(pick(1500, 2550), "PRO-1");
  assert.equal(pick(1500, 1350), null, "the default level is not right for another VAT rate");
  assert.equal(pick(2000, 2550), "PRO-2");
  assert.equal(pick(2000, 1350), "PRO-3");
  assert.equal(pick(1000, 2550), null);
  assert.equal(pick(1000, 2550, "FIXED"), "FIXED");
});

it("reads Visma Pay settings only when PAYMENT_PROVIDER=visma and requires its keys", () => {
  assert.equal(vismaConfig({}, "https://www.vendelia.fi"), null);
  assert.equal(orderConfig({}).visma, null);
  assert.throws(() => vismaConfig({ PAYMENT_PROVIDER: "stripe" }, "x"), /Invalid PAYMENT_PROVIDER/);
  assert.throws(() => vismaConfig({ PAYMENT_PROVIDER: "visma", VISMA_PAY_API_KEY: "k" }, "x"), /Missing VISMA_PAY_PRIVATE_KEY/);
  const env = { PAYMENT_PROVIDER: "visma", VISMA_PAY_API_KEY: "k", VISMA_PAY_PRIVATE_KEY: "p", VISMA_PAY_COMMISSION_LEVEL: "c" };
  const parsed = vismaConfig(env, "https://www.vendelia.fi/")!;
  assert.equal(parsed.version, "wm3.2");
  assert.equal(parsed.callbackBaseUrl, "https://www.vendelia.fi");
  assert.equal(parsed.apiBaseUrl, "https://www.vismapay.com/pbwapi");
  assert.throws(() => vismaConfig({ ...env, VISMA_PAY_VERSION: "w3.2" }, "x"), /Invalid VISMA_PAY_VERSION/);
});

it("requires a sub-merchant ID before a business's application can be marked completed", () => {
  const base = { applicationStatus: "completed", subMerchantId: null, commissionLevel: "", applicationId: "" };
  assert.equal(adminMerchantPaymentsSchema.safeParse(base).success, false);
  assert.deepEqual(adminMerchantPaymentsSchema.parse({ ...base, subMerchantId: 123 }), { ...base, subMerchantId: 123, commissionLevel: null, applicationId: null });
  assert.equal(adminMerchantPaymentsSchema.safeParse({ ...base, applicationStatus: "signed" }).success, true);
  assert.equal(adminMerchantPaymentsSchema.safeParse({ ...base, applicationStatus: "approved" }).success, false);
});

it("refuses forged Visma Pay callbacks without touching the database", async () => {
  const database = postgres({ host: "127.0.0.1", port: 1 });
  await database.end();
  const { client } = fakeVisma({});
  const app = buildApp(database, { orders: orderConfig({}), visma: client });
  try {
    const forged = "RETURN_CODE=0&ORDER_NUMBER=VD-ABC234&SETTLED=1&AUTHCODE=" + "A".repeat(64);
    const back = await app.inject({ method: "GET", url: `/api/payments/visma/return?${forged}` });
    assert.equal(back.statusCode, 200);
    assert.equal(nextPage(back.body), "/fi/checkout?payment=error");
    assert.equal((await app.inject({ method: "GET", url: `/api/payments/visma/notify?${forged}` })).statusCode, 400);
  } finally { await app.close(); }
});

/**
 * Full flow against a throwaway database: TEST_PAYMENT_DATABASE_URL must name a database called
 * vendelia_test_payments (it is filled with fixtures). Visma Pay itself is faked.
 */
const url = process.env.TEST_PAYMENT_DATABASE_URL;
it("takes a channel payment, issues vouchers once, handles failures and refunds per product", { skip: !url }, async () => {
  assert.match(new URL(url!).pathname, /^\/vendelia_test_payments(?:_[a-z0-9]+)?$/);
  const sql = postgres(url!, { prepare: false });
  const fixture = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  await sql.unsafe(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, deleted_at timestamptz, banned_until timestamptz);`);
  await sql.unsafe(await fixture("./fixtures/catalogue-schema.sql"));
  await sql.unsafe(await fixture("../sql/seed-catalogue.sql"));
  for (const file of ["001_orders_vouchers.sql", "002_profiles.sql", "003_auth_sessions.sql", "004_merchant_contact_and_classification.sql",
    "005_merchant_members.sql", "006_merchant_account_provisioning.sql", "007_deal_review.sql", "008_order_customers.sql",
    "009_voucher_redemption_actor.sql", "010_shared_business_ids.sql", "011_refund_requests.sql", "012_visma_pay.sql", "012_visma_pay.sql", "013_business_commission.sql"]) {
    await sql.begin(async (tx) => { await tx.unsafe("SET LOCAL client_min_messages = warning;\n" + await fixture(`../sql/migrations/${file}`)); });
  }
  const adminId = "00000000-0000-4000-8000-000000000001";
  await sql`INSERT INTO auth.users(id, email, email_confirmed_at) VALUES (${adminId}, 'admin@example.com', now())`;
  await sql`INSERT INTO public.profiles(user_id, display_name, role) VALUES (${adminId}, 'Admin', 'admin')`;
  await sql`INSERT INTO public.auth_sessions(token_hash,user_id,expires_at) VALUES (${hashSession("a".repeat(64))},${adminId},now()+interval '1 hour')`;
  const adminCookie = "vd_session=" + "a".repeat(64);

  const sent: string[] = [];
  const mailer: Mailer = { send: async (message) => { sent.push(message.to); return { id: "test" }; } };
  let statusResult = 0;
  const { client, calls } = fakeVisma({
    auth_payment: (body) => ({ result: 0, token: `tok-${String(body.order_number)}` }),
    check_payment_status: () => ({ result: statusResult, settled: 1 }),
    get_payment: (body) => ({ result: 0, payment: { id: 1, amount: 0, order_number: "x", status: 4,
      payment_products: (calls.find((c) => c.path === "auth_payment" && c.body.order_number === body.order_number)!.body.products as { id: string; count: number }[]).map((p, i) => ({ product_id: 500 + i, id: p.id, count: p.count })) } }),
    create_refund: () => ({ result: 0, type: "instant", refund_id: 9876 }),
  });
  const lastProducts = () => (calls.filter((c) => c.path === "auth_payment").at(-1)!.body.products as { id: string; count: number }[]);
  const app = buildApp(sql, { orders: { ...orderConfig({}), visma: config }, visma: client, mailer });

  const [deal] = await sql<{ id: string; option_id: string; merchant_id: string }[]>`
    SELECT d.id, o.id AS option_id, d.merchant_id FROM public.deals d JOIN public.deal_options o ON o.deal_id = d.id
    WHERE d.status = 'live' AND o.active ORDER BY d.id, o.sort_order LIMIT 1`;
  const order = (method = "bank") => app.inject({
    method: "POST", url: "/api/orders", headers: { "x-locale": "en" },
    payload: {
      items: [{ dealId: deal!.id, optionId: deal!.option_id, qty: 2 }],
      contact: { email: "Buyer@Example.com", firstName: "Testi", lastName: "Ostaja" },
      gift: { enabled: false }, payment: method === "bank" ? { method, bank: "Nordea" } : { method }, acceptTerms: true,
    },
  });
  const callback = (path: "return" | "notify", code: string, number: string, settled?: string) => {
    const parts = [code, number, ...(settled ? [settled] : [])];
    const query = new URLSearchParams({ RETURN_CODE: code, ORDER_NUMBER: number, ...(settled ? { SETTLED: settled } : {}),
      AUTHCODE: vismaAuthcode(config.privateKey, parts) });
    return app.inject({ method: "GET", url: `/api/payments/visma/${path}?${query}` });
  };

  try {
    // Not approved by Visma Pay yet: deals can exist, but nobody can pay for them.
    const blocked = await order();
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.json().error, "merchantPaymentsPending");
    assert.equal(calls.length, 0);

    const save = await app.inject({ method: "POST", url: `/api/admin/merchants/${deal!.merchant_id}/payments`, headers: { cookie: adminCookie },
      payload: { applicationStatus: "completed", subMerchantId: 123, commissionLevel: null, applicationId: "APP-1" } });
    assert.equal(save.statusCode, 200);
    assert.equal(save.json().merchant.payments.ready, true);

    const created = await order();
    assert.equal(created.statusCode, 201);
    const body = created.json();
    assert.equal(body.payment.action, "redirect");
    assert.equal(body.payment.redirectUrl, `https://visma.test/pbwapi/token/tok-${body.number}`);
    const sentProducts = lastProducts() as unknown as { merchant_id: number; cp: string; price: number; count: number }[];
    assert.deepEqual(sentProducts.map((p) => [p.merchant_id, p.cp, p.count]), [[123, "CP-DEFAULT", 2]]);
    const [pending] = await sql`SELECT status, payment_provider, payment_token, (SELECT count(*)::int FROM public.vouchers v WHERE v.order_id = o.id) AS vouchers
      FROM public.orders o WHERE id = ${body.orderId}`;
    assert.deepEqual({ ...pending }, { status: "pending", payment_provider: "visma", payment_token: `tok-${body.number}`, vouchers: 0 });

    // Notify and return can arrive in any order and more than once: vouchers are issued and emailed once.
    assert.equal((await callback("notify", "0", body.number, "1")).statusCode, 200);
    assert.equal((await callback("notify", "0", body.number, "1")).statusCode, 200);
    const back = await callback("return", "0", body.number, "1");
    assert.equal(nextPage(back.body), `/en/checkout/success?order=${body.orderId}`);
    const [paid] = await sql`SELECT status, payment_settled, paid_at IS NOT NULL AS has_paid_at,
      (SELECT count(*)::int FROM public.vouchers v WHERE v.order_id = o.id AND NOT v.is_test) AS vouchers FROM public.orders o WHERE id = ${body.orderId}`;
    assert.deepEqual({ ...paid }, { status: "paid", payment_settled: true, has_paid_at: true, vouchers: 2 });
    assert.deepEqual(sent, ["buyer@example.com"]);
    const view = await app.inject({ method: "GET", url: `/api/orders/${body.orderId}`, headers: { "x-order-token": body.accessToken } });
    assert.equal(view.json().status, "paid");
    assert.equal(view.json().vouchers.length, 2);

    // The business moves to a commission without a Visma Pay level: refused. With a level: its code and rate go on the sale.
    const setRate = (commissionBps: number | null, cookie = adminCookie) => app.inject({ method: "PUT", url: `/api/admin/merchants/${deal!.merchant_id}/commission`, headers: { cookie }, payload: { commissionBps } });
    assert.equal((await setRate(2000, "")).statusCode, 401);
    assert.equal((await setRate(9000)).statusCode, 400);
    const business = (body: { businesses: { id: string }[] }) => body.businesses.find((b) => b.id === deal!.merchant_id);
    assert.deepEqual((business((await setRate(1800)).json()) as unknown as { levels: unknown }).levels, [{ vatBps: 2550, grossBps: 1800, configured: false }]);
    const before = calls.length;
    assert.equal((await order()).json().error, "merchantPaymentsPending");
    assert.equal(calls.length, before);
    assert.equal((await setRate(2000)).statusCode, 200);
    const atTwenty = (await order()).json();
    assert.equal((lastProducts() as unknown as { cp: string }[])[0]!.cp, "CP-20");
    await callback("notify", "0", atTwenty.number, "1");
    assert.equal((await setRate(null)).statusCode, 200);
    const [old] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM public.order_items WHERE commission_bps = 2000 AND commission_vat_bps = 2550`;
    assert.equal(old!.n, 1, "the sale keeps its own rate after the business changes back");
    const finance = (await app.inject({ method: "GET", url: "/api/admin/finance", headers: { cookie: adminCookie } })).json();
    const price = (await sql<{ p: number }[]>`SELECT unit_price_cents AS p FROM public.order_items LIMIT 1`)[0]!.p;
    const net = Math.round(price * 10000 / 12550);
    assert.equal(finance.days[0].commissionCents, 2 * Math.round(net * 0.15) + 2 * Math.round(net * 0.2));
    sent.length = 1;

    // A refund goes to Visma Pay as one unit of that product; the voucher only changes once Visma Pay accepts.
    const [voucher] = await sql<{ code: string }[]>`SELECT code FROM public.vouchers WHERE order_id = ${body.orderId} ORDER BY code LIMIT 1`;
    const refund = await app.inject({ method: "POST", url: "/api/admin/refunds", headers: { cookie: adminCookie }, payload: { code: voucher!.code } });
    assert.equal(refund.statusCode, 200);
    const refundCall = calls.find((c) => c.path === "create_refund")!;
    assert.deepEqual(refundCall.body.products, [{ product_id: 500, count: 1 }]);
    assert.equal(refundCall.body.order_number, body.number);
    const [refunded] = await sql`SELECT status, provider_refund_id FROM public.vouchers WHERE code = ${voucher!.code}`;
    assert.deepEqual({ ...refunded }, { status: "refunded", provider_refund_id: "9876" });

    // Cancelled at the bank: the order fails, the customer goes back to checkout, and no vouchers exist.
    const second = (await order("card")).json();
    assert.deepEqual(calls.filter((c) => c.path === "auth_payment").at(-1)!.body.payment_method, {
      ...(calls.filter((c) => c.path === "auth_payment").at(-1)!.body.payment_method as object), selected: ["creditcards"] });
    statusResult = 2;
    const failed = await callback("return", "1", second.number);
    assert.equal(nextPage(failed.body), "/en/checkout?payment=failed");
    const [failedRow] = await sql`SELECT status, (SELECT count(*)::int FROM public.vouchers v WHERE v.order_id = o.id) AS vouchers
      FROM public.orders o WHERE id = ${second.orderId}`;
    assert.deepEqual({ ...failedRow }, { status: "failed", vouchers: 0 });
    // A bank confirming late still turns it into a paid order.
    statusResult = 0;
    await callback("notify", "0", second.number, "1");
    assert.equal((await sql`SELECT status FROM public.orders WHERE id = ${second.orderId}`)[0]!.status, "paid");

    // Visma Pay could not create the payment: the order is marked failed and the customer is told, nothing charged.
    const broken = fakeVisma({ auth_payment: () => ({ result: 1, errors: ["bad"] }) });
    const app2 = buildApp(sql, { orders: { ...orderConfig({}), visma: config }, visma: broken.client, mailer });
    try {
      const response = await app2.inject({ method: "POST", url: "/api/orders", payload: {
        items: [{ dealId: deal!.id, optionId: deal!.option_id, qty: 1 }],
        contact: { email: "c@example.com", firstName: "C", lastName: "D" }, gift: { enabled: false }, payment: { method: "card" }, acceptTerms: true,
      } });
      assert.equal(response.statusCode, 502);
      assert.equal(response.json().error, "paymentUnavailable");
      assert.equal((await sql`SELECT status FROM public.orders WHERE email = 'c@example.com'`)[0]!.status, "failed");
    } finally { await app2.close(); }
  } finally {
    await app.close();
  }
});
