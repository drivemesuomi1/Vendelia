import { it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { buildApp } from "../src/app.js";
import { boardingConfig, orderConfig } from "../src/config.js";
import { applicationStatus, boardingAuthCode, VismaBoardingClient, type VismaBoardingConfig } from "../src/integrations/payments/visma-boarding.js";
import { hashSession } from "../src/modules/auth/service.js";

const config: VismaBoardingConfig = {
  pricePackage: "power", partnerCode: "vendelia", channelId: 456, channelName: "Vendelia", callbackSecret: "callback-secret-1",
  callbackUrl: "https://www.vendelia.fi/api/payments/visma/boarding", apiBaseUrl: "https://boarding.test/boardings", signupBaseUrl: "https://signup.vismapay.com",
};

function fakeBoarding(answers: Record<string, (body: unknown) => { status?: number; body?: unknown }>, settings = config) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace(settings.apiBaseUrl, "") || "/";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    const answer = answers[`${init?.method ?? "GET"} ${path}`];
    if (!answer) return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    const result = answer(body);
    return new Response(result.body === undefined ? "" : JSON.stringify(result.body), { status: result.status ?? 200 });
  }) as typeof fetch;
  return { client: new VismaBoardingClient(settings, http), calls };
}

it("verifies status callbacks exactly as in the Boarding API examples", () => {
  assert.equal(boardingAuthCode("callback-secret-1", ["id123123", "waitingForSignatures", 0]), "B0EA8B521FC5ED57E6CEF598EAC1BD97B742A44878FEFE44B7F2686A4FAF54F1");
  assert.equal(boardingAuthCode("callback-secret-1", ["id123123", "completed", 1, 456, 123]), "FFC91CE97C06907C44342FD56F8139CC315A33B96FFCF3454EC34E0F35A26FFC");
  const { client } = fakeBoarding({});
  const done = { id: "id123123", boardingStatus: "completed", merchantCreated: 1, channelId: 456, subMerchantId: 123,
    authCode: "FFC91CE97C06907C44342FD56F8139CC315A33B96FFCF3454EC34E0F35A26FFC" };
  assert.equal(client.verifyCallback(done), true);
  assert.equal(client.verifyCallback({ ...done, subMerchantId: 124 }), false);
  assert.equal(client.verifyCallback({ ...done, authCode: undefined }), false);
  assert.equal(client.verifyCallback({ id: "id123123", boardingStatus: "waitingForSignatures", merchantCreated: 0,
    authCode: "b0ea8b521fc5ed57e6cef598eac1bd97b742a44878fefe44b7f2686a4faf54f1" }), true);
});

it("maps Boarding API statuses to the application statuses", () => {
  assert.deepEqual(["pending", "waitingForSignatures", "signingError", "signingCancelled", "signed", "completed", "rejected"].map(applicationStatus),
    ["in_progress", "awaiting_signature", "signing_error", "signature_cancelled", "signed", "completed", "rejected"]);
  assert.equal(applicationStatus("toString"), null);
  assert.equal(applicationStatus("approved"), null);
});

it("prefills only details that match Visma Pay's formats and never sends personal IDs or bank details", () => {
  const { client } = fakeBoarding({});
  const body = client.createBody({
    businessId: "1234567-1", companyName: "Cleava Oy", marketingName: "Cleava Siivouspalvelut", contactName: "Maija Liisa Meikäläinen",
    supportEmail: "info@cleava.fi", supportPhone: "+358 40 123 4567", websiteUrl: "cleava.fi", merchantEmail: "owner@cleava.fi", lang: "fi",
  });
  assert.equal(body.pricePackage, "power");
  assert.equal(body.vatNumber, "1234567-1");
  assert.equal(body.partnerCode, "vendelia");
  assert.deepEqual(body.partnerCallback, { callbackSecret: "callback-secret-1", statusUpdate: { url: config.callbackUrl } });
  assert.deepEqual(body.options, { fetchCompanyDetails: true });
  assert.deepEqual(body.formData, {
    companyName: "Cleava Oy", marketingName: "Cleava Siivouspalvelut", customerRepresenterFirstname: "Maija",
    customerRepresenterLastname: "Liisa Meikäläinen", supportEmail: "info@cleava.fi", customerRepresenterEmail: "owner@cleava.fi",
    merchantEmail: "owner@cleava.fi", supportPhone: "+358 40 123 4567", customerRepresenterPhone: "+358 40 123 4567",
    companyPhone: "+358 40 123 4567", channelId: 456, channelName: "Vendelia",
  }, "website without a scheme is left for the form");
  for (const key of ["bankIban", "beneficialOwners", "signatories"]) assert.equal(key in body.formData, false);

  const local = fakeBoarding({}, { ...config, callbackUrl: null, partnerCode: null, channelId: null });
  const minimal = local.client.createBody({ businessId: "1234567-1", companyName: "<script>", marketingName: "", contactName: null,
    supportEmail: "bad", supportPhone: "call me", websiteUrl: null, merchantEmail: null, lang: "en" });
  assert.equal("partnerCallback" in minimal, false);
  assert.equal("partnerCode" in minimal, false);
  assert.deepEqual(minimal.formData, { channelName: "Vendelia" });
  assert.throws(() => local.client.createBody({ ...{ businessId: "12345", companyName: "x", marketingName: "x", contactName: null,
    supportEmail: null, supportPhone: null, websiteUrl: null, merchantEmail: null, lang: "fi" } }), /invalid business ID/);
});

it("reads Boarding API settings and keeps the callback off non-public addresses", () => {
  assert.equal(boardingConfig({}), null);
  assert.throws(() => boardingConfig({ VISMA_BOARDING_PRICE_PACKAGE: "power" }), /CALLBACK_SECRET/);
  const env = { VISMA_BOARDING_PRICE_PACKAGE: "power", VISMA_BOARDING_CALLBACK_SECRET: "a".repeat(32), PUBLIC_SITE_URL: "https://www.vendelia.fi/" };
  const parsed = boardingConfig(env)!;
  assert.equal(parsed.callbackUrl, "https://www.vendelia.fi/api/payments/visma/boarding");
  assert.equal(parsed.apiBaseUrl, "https://boarding.vismapay.com/boardings");
  assert.equal(parsed.channelId, 42650, "applications are attached to Vendelia's live channel by default");
  assert.equal(boardingConfig({ ...env, VISMA_BOARDING_PRICE_PACKAGE: "Express-0" })!.pricePackage, "Express-0");
  assert.equal(boardingConfig({ ...env, PUBLIC_SITE_URL: "http://localhost:3000" })!.callbackUrl, null);
  assert.equal(boardingConfig({ ...env, PUBLIC_SITE_URL: "https://staging.vendelia.fi:8443" })!.callbackUrl, null);
  assert.throws(() => boardingConfig({ ...env, VISMA_BOARDING_CALLBACK_SECRET: "with spaces and !" }), /CALLBACK_SECRET/);
});

/** Throwaway database called vendelia_test_boarding (filled with fixtures); Visma Pay is faked. */
const url = process.env.TEST_BOARDING_DATABASE_URL;
it("starts a business's application, follows its status and switches payments on when Visma Pay creates the account", { skip: !url }, async () => {
  assert.match(new URL(url!).pathname, /^\/vendelia_test_boarding(?:_[a-z0-9]+)?$/);
  const sql = postgres(url!, { prepare: false });
  const fixture = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  await sql.unsafe(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, deleted_at timestamptz, banned_until timestamptz);`);
  await sql.unsafe(await fixture("./fixtures/catalogue-schema.sql"));
  await sql.unsafe(await fixture("../sql/seed-catalogue.sql"));
  for (const file of ["001_orders_vouchers.sql", "002_profiles.sql", "003_auth_sessions.sql", "004_merchant_contact_and_classification.sql",
    "005_merchant_members.sql", "006_merchant_account_provisioning.sql", "007_deal_review.sql", "008_order_customers.sql",
    "009_voucher_redemption_actor.sql", "010_shared_business_ids.sql", "011_refund_requests.sql", "012_visma_pay.sql", "013_business_commission.sql"]) {
    await sql.begin(async (tx) => { await tx.unsafe("SET LOCAL client_min_messages = warning;\n" + await fixture(`../sql/migrations/${file}`)); });
  }
  const adminId = "00000000-0000-4000-8000-000000000001";
  const ownerId = "00000000-0000-4000-8000-000000000003";
  await sql`INSERT INTO auth.users(id, email, email_confirmed_at) VALUES (${adminId}, 'admin@example.com', now()), (${ownerId}, 'owner@example.com', now())`;
  await sql`INSERT INTO public.profiles(user_id, display_name, role) VALUES (${adminId}, 'Admin', 'admin'), (${ownerId}, 'Owner', 'merchant')`;
  await sql`INSERT INTO public.auth_sessions(token_hash,user_id,expires_at) VALUES
    (${hashSession("a".repeat(64))},${adminId},now()+interval '1 hour'), (${hashSession("c".repeat(64))},${ownerId},now()+interval '1 hour')`;
  const [merchant] = await sql<{ id: string }[]>`SELECT id FROM public.merchants WHERE status = 'active' ORDER BY id LIMIT 1`;
  await sql`INSERT INTO public.merchant_members(user_id, merchant_id) VALUES (${ownerId}, ${merchant!.id})`;
  const admin = { cookie: "vd_session=" + "a".repeat(64) };
  const owner = { cookie: "vd_session=" + "c".repeat(64) };

  let remoteStatus = "pending";
  const { client, calls } = fakeBoarding({
    "POST /": () => ({ body: { id: "brd-1" } }),
    "GET /brd-1": () => ({ body: { boardingStatus: remoteStatus } }),
    "POST /brd-1/remind": () => (remoteStatus === "waitingForSignatures" ? {} : { status: 403, body: { message: "wrong state" } }),
  });
  const app = buildApp(sql, { orders: orderConfig({}), boarding: client });
  const callback = (item: Record<string, unknown>, parts: (string | number)[]) => app.inject({
    method: "POST", url: "/api/payments/visma/boarding",
    payload: { callbackTimestamp: 1616416278, boardingItem: { ...item, authCode: boardingAuthCode(config.callbackSecret, parts) } },
  });
  const payments = async () => (await app.inject({ method: "GET", url: `/api/admin/merchants/${merchant!.id}`, headers: admin })).json().merchant.payments;
  try {
    // Admin only: a business cannot start or change its own application.
    assert.equal((await app.inject({ method: "POST", url: `/api/admin/merchants/${merchant!.id}/boarding`, headers: owner, payload: {} })).statusCode, 403);

    const started = await app.inject({ method: "POST", url: `/api/admin/merchants/${merchant!.id}/boarding`, headers: { ...admin, "x-locale": "fi" }, payload: {} });
    assert.equal(started.statusCode, 200);
    assert.deepEqual({ ...started.json().merchant.payments, statusUpdatedAt: null }, {
      applicationStatus: "in_progress", subMerchantId: null, commissionLevel: null, applicationId: "brd-1", statusUpdatedAt: null,
      ready: false, signupUrl: "https://signup.vismapay.com/brd-1",
    });
    const sent = calls[0]!.body as { vatNumber: string; lang: string; formData: Record<string, unknown> };
    assert.equal(sent.lang, "fi");
    assert.equal(sent.formData.merchantEmail, "owner@example.com", "the business's login email is prefilled");
    assert.match(sent.vatNumber, /^\d{7}-\d$/);

    // The business sees the form link on its own dashboard.
    const own = await app.inject({ method: "GET", url: "/api/merchant/payments", headers: owner });
    assert.deepEqual(own.json(), { applicationStatus: "in_progress", ready: false, signupUrl: "https://signup.vismapay.com/brd-1" });

    const again = await app.inject({ method: "POST", url: `/api/admin/merchants/${merchant!.id}/boarding`, headers: admin, payload: {} });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error, "boardingExists");
    assert.equal((await app.inject({ method: "POST", url: `/api/admin/merchants/${merchant!.id}/boarding/remind`, headers: admin, payload: {} })).json().error, "boardingWrongState");

    // Forged callback, or one for an unknown application, changes nothing.
    assert.equal((await app.inject({ method: "POST", url: "/api/payments/visma/boarding",
      payload: { boardingItem: { id: "brd-1", boardingStatus: "completed", merchantCreated: 1, subMerchantId: 9, authCode: "A".repeat(64) } } })).statusCode, 400);
    assert.equal((await callback({ id: "other", boardingStatus: "signed", merchantCreated: 0 }, ["other", "signed", 0])).statusCode, 400);
    assert.equal((await payments()).applicationStatus, "in_progress");

    assert.equal((await callback({ id: "brd-1", boardingStatus: "waitingForSignatures", merchantCreated: 0 }, ["brd-1", "waitingForSignatures", 0])).statusCode, 200);
    assert.equal((await payments()).applicationStatus, "awaiting_signature");
    assert.equal((await payments()).signupUrl, null);
    remoteStatus = "waitingForSignatures";
    assert.equal((await app.inject({ method: "POST", url: `/api/admin/merchants/${merchant!.id}/boarding/remind`, headers: admin, payload: {} })).statusCode, 200);

    // Refresh reads the status from Visma Pay when the callback could not reach us.
    remoteStatus = "signed";
    const refreshed = await app.inject({ method: "POST", url: `/api/admin/merchants/${merchant!.id}/boarding/refresh`, headers: admin, payload: {} });
    assert.equal(refreshed.json().merchant.payments.applicationStatus, "signed");

    // Approved, and Visma Pay created the sub-merchant: payments switch on with no manual step.
    assert.equal((await callback({ id: "brd-1", boardingStatus: "completed", merchantCreated: 1, channelId: 456, subMerchantId: 777 },
      ["brd-1", "completed", 1, 456, 777])).statusCode, 200);
    const done = await payments();
    assert.equal(done.applicationStatus, "completed");
    assert.equal(done.subMerchantId, 777);
    assert.equal(done.ready, true);
    assert.equal((await app.inject({ method: "GET", url: "/api/merchant/payments", headers: owner })).json().ready, true);
  } finally {
    await app.close();
  }
});
