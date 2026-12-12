# Visma Pay payments (marketplace channel)

Vendelia takes payments through a **Visma Pay payment channel** ("Kauppapaikka", custom marketplace model).
Customers pay once at Vendelia's checkout. Visma Pay settles each business directly to its own bank account and
keeps Vendelia's commission. Vendelia never holds the customer's money.

API reference: <https://www.vismapay.com/docs/web_payments/?page=full-api-reference> (interface `wm3.2`).

## Going live (status 12/2026)

Visma Pay approved Vendelia's channel application. The live channel is **42650**.

| Step | Who | Status |
|---|---|---|
| Live merchant account (merchant portal, login with Visma Connect at www.vismapay.com) | Visma Pay | Done |
| Partner Portal account (partner.vismapay.com, login info@vendelia.fi) | Visma Pay | Done. Change the temporary password |
| Live keys in production: the channel's own api key and private key (merchant portal → *Sub-merchants*) | Vendelia | To do |
| Commission levels: send the levels you want (euros, % or both) to Visma Pay; they create them and give the codes | Vendelia → Visma Pay | To do. `VISMA_PAY_COMMISSION_LEVEL` = the default code |
| Terms with *Maksupalvelutarjoaja* and *Maksutavat* sections, findable before purchase | Vendelia | Done (`/terms`, linked from checkout and footer) |
| First business attached to the channel (Partner Portal or Boarding API: price package **Express-0**, channel ID **42650**) | Vendelia + the business | To do |
| Tell Visma Pay that the terms are added and the payment service is installed | Vendelia | After the steps above |
| Visma Pay checks the site, then activates settlements and card payments | Visma Pay | After the notice |

Until Visma Pay has activated the channel, card payments and settlements are not on. Remove any test sub-merchant ID
(e.g. `49210`, VENDELIA TEST) from businesses before production uses the live keys: the live channel rejects it.

## How it works

```
Customer ── checkout ──▶ POST /api/orders
                          ├─ every business in the cart must be approved by Visma Pay, otherwise 409 merchantPaymentsPending
                          ├─ order saved as `pending` (no vouchers yet)
                          └─ auth_payment (wm3.2), one product per order line:
                               merchant_id = the business's sub-merchant ID
                               cp          = commission level (the business's own, or VISMA_PAY_COMMISSION_LEVEL)
Customer ◀── redirect ── https://www.vismapay.com/pbwapi/token/{token}   (bank / MobilePay / card)
Visma Pay ── GET /api/payments/visma/return  (browser)  ─┐  AUTHCODE checked (HMAC-SHA256, channel private key)
Visma Pay ── GET /api/payments/visma/notify  (server)   ─┤  anything but success is re-checked with check_payment_status
                                                           └▶ markPaid: vouchers issued + emailed exactly once
Success page polls GET /api/orders/:id while `pending` (this also asks Visma Pay directly, so it works without notify)
```

- **Vouchers are created only when the payment is confirmed.** The voucher's validity and the 14-day
  cancellation window start at payment time.
- Return and notify can arrive in any order and more than once. The order row is locked, so vouchers are issued and
  emailed once.
- A failed or cancelled payment sends the customer back to `/checkout?payment=failed` with the cart still there.
  A failed order that Visma Pay later reports as paid (a bank confirming late) still becomes paid.
- **Refunds** (admin → Refunds) are sent to Visma Pay as one unit of that order line (`create_refund` with Visma Pay's
  own `product_id` from `get_payment`). The voucher changes to refunded only after Visma Pay accepts. Visma Pay
  deducts the amount from that business's next settlement, and the commission is not returned (per Visma Pay's terms).
- Test checkout (`PAYMENT_BYPASS=true`) still works as before and moves no money.

## Business onboarding (per business)

Each business signs its **own** Visma Pay merchant application. AML and the Payment Institutions Act require this,
and Visma Pay cannot accept a signature made elsewhere. Until the application is approved, the business can sign in,
fill in its profile and prepare deals, but **customers cannot pay for its deals**.

1. Vendelia checks the business beforehand (YTJ registration, Business ID, right to sign).
2. Admin → Businesses → *business* → **Visma Pay** panel → **Start Visma Pay application**. This calls the
   [Boarding API](https://boarding.vismapay.com/boardings) (`POST /boardings/`) with the Business ID, the price package
   and what Vendelia already knows: company and marketing name, contact person, emails, phone, channel ID and name.
   Visma Pay fetches the registered company details itself (`fetchCompanyDetails`). Fields that don't match Visma
   Pay's formats are left for the form. Bank account, beneficial owners, personal ID codes and signatories are
   **never** collected by Vendelia: the business enters them on Visma Pay's form.
3. The business opens the form at `https://signup.vismapay.com/{boarding ID}`, from the button on its dashboard or
   the link the admin copies, then fills it in and signs it. No login is needed.
4. Visma Pay posts every status change to `POST /api/payments/visma/boarding` (authCode = HMAC-SHA256 with
   `VISMA_BOARDING_CALLBACK_SECRET`, checked against the spec's examples). When the application is **completed** and
   Visma Pay created the account (`merchantCreated: 1`), the sub-merchant ID is stored automatically and payments
   switch on. **Refresh status** asks Visma Pay directly, for when the callback cannot reach the server (locally).
   **Resend signing email** works while the application waits for signatures.
5. Without the Boarding API (or for applications made in the Partner Portal), use *Set status by hand* in the same panel.

The statuses (Boarding API value in brackets):

   | Status in Vendelia | Visma Pay | Meaning |
   |---|---|---|
   | Not started | – | Nothing submitted yet |
   | In progress (`pending`) | Kesken | Still being filled in, or changed by the business |
   | Awaiting signature (`waitingForSignatures`) | Odottaa allekirjoitusta | Not yet signed by everyone authorised to sign |
   | Signing error (`signingError`) | – | Signing failed. The business can open the form again |
   | Signed (`signed`) | Allekirjoitettu | Visma Pay is processing it (about 3 business days) |
   | Completed (`completed`) | Valmis | Approved: payments can be switched on |
   | Signature cancelled (`signingCancelled`) | Allekirjoitus peruttu | Cancelled, or not signed within 30 days. Start a new application |
   | Rejected (`rejected`) | Hylätty | Rejected by Visma Pay |

If an application is **completed** but Visma Pay did not create the account automatically (`merchantCreated: 0`),
enter the **sub-merchant ID** by hand. You can find it in the merchant portal, signed in as the channel, under
*Settings → Payment Channel Merchants*. Payments open only when the status is Completed, the sub-merchant ID is
filled in and the business is active.

Commission level (cp): leave empty to use `VISMA_PAY_COMMISSION_LEVEL`. Visma Pay creates new levels on request
   (helpdesk@vismapay.com), and they must be agreed before launch. Levels can be euros, a percentage or both.

The business's own dashboard shows where its application stands.

When a business leaves Vendelia, tell Visma Pay so it can be removed from the channel. Visma Pay bills the channel
(Vendelia) for each connected business's monthly fee. The notice period is one month, and refunds must be made
before the service closes.

## Commission per business

Each business can have its own commission (Admin → Commission, `merchants.commission_bps`; empty = `COMMISSION_BPS`).
It is charged on the VAT-exclusive price, plus VAT on the commission. Visma Pay's percentage is assumed to apply to the
price the customer pays, so each rate needs one level per VAT rate: `commission × (1 + 25.5 %) / (1 + service VAT)`,
e.g. 20 % is 20.00 % at 25.5 % VAT and 22.11 % at 13.5 % VAT. Admin → Commission shows the percentage to ask for and which
levels are missing. A sale without a level is refused at checkout. A code typed in a business's Visma Pay panel is used for
all of its deals. Every sale stores its rates (`order_items.commission_bps`, `commission_vat_bps`), so a new rate applies
to new purchases only. Visma Pay may round a commission differently by a cent.

Apply `backend/sql/migrations/013_business_commission.sql` **before** deploying: business sign-in reads the new column.

## Configuration

| Variable | Value |
|---|---|
| `PAYMENT_PROVIDER` | `visma` to take real payments (default `none`) |
| `VISMA_PAY_API_KEY` | The **channel's own sub-merchant** api key (merchant portal → *Sub-merchants*) |
| `VISMA_PAY_PRIVATE_KEY` | The **channel's own sub-merchant** private key. Server only, never commit it |
| `VISMA_PAY_COMMISSION_LEVEL` | Default commission level code (merchant portal → *Settings*; the test channel has a 0 snt + 0 % level) |
| `VISMA_PAY_COMMISSION_LEVELS` | Level codes for all other rates: `commission %/VAT %=code`, comma separated, e.g. `20/25.5=PRO-42650-2,20/13.5=PRO-42650-3` |
| `VISMA_PAY_VERSION` | `wm3.2` (default: one payment may contain several businesses) or `wp3.2` (one business per payment, shown to the customer as the seller) |
| `VISMA_PAY_CALLBACK_URL` | Optional public origin for return/notify and the boarding callback, default `PUBLIC_SITE_URL`. Notify only reaches port 443/80 |
| `VISMA_BOARDING_PRICE_PACKAGE` | Turns the Boarding API on. Visma Pay's instruction for Vendelia's businesses: `Express-0` |
| `VISMA_BOARDING_CALLBACK_SECRET` | 16–64 letters/digits, made up by us (e.g. `openssl rand -hex 32`). Signs the status callbacks |
| `VISMA_BOARDING_PARTNER_CODE` | Partner code, if Visma Pay gives one |
| `VISMA_BOARDING_CHANNEL_ID` / `VISMA_BOARDING_CHANNEL_NAME` | Vendelia's channel ID, default `42650` (the live channel), and name, default "Vendelia". Without the right ID the business is not attached to the channel |

Apply `backend/sql/migrations/012_visma_pay.sql` **before** deploying this code (`npm run db:migrate -w backend`).
The admin business pages and refunds read the new columns.

## Testing with the test channel

The test IDs ("VENDELIA CHANNEL TEST" channel + "VENDELIA TEST" business) were sent to info@vendelia.fi.

1. Sign in to the merchant portal as the **channel**. Copy the channel's own sub-merchant api key and private key
   (*Sub-merchants*), the commission level code (*Settings*), and the sub-merchant ID of "VENDELIA TEST"
   (*Settings → Payment Channel Merchants*).
2. Set the variables above, run the migration, and set a business's Visma Pay panel to *Completed* with that sub-merchant ID.
3. Buy a deal. Test cards: Visa `4012888888881881`, Mastercard `5244024870672677` (any future expiry, any CVV).
   Declined: `4462030000000000`. Nordea's test bank lets you approve or cancel, and Osuuspankki always succeeds.
4. Locally, Visma Pay cannot call notify on `localhost`. The browser return and the success page's status check
   still confirm the payment.

Automated tests: `backend/tests/visma-pay.test.ts`. The authcode is checked against the examples in Visma Pay's docs.
The full flow (payment, duplicate callbacks, failure, late success, refund) runs when `TEST_PAYMENT_DATABASE_URL`
points to an empty database called `vendelia_test_payments`.

## Still to confirm with Visma Pay

Send these to the Visma Pay contact before going live:

1. **Authcode key:** the onboarding email mentions both a private interface key and an encryption key for wm3.2.
   The API reference only uses the private key (HMAC-SHA256). The code uses the private key, which the authcode test
   vectors confirm. Is the encryption key used anywhere?
2. **Refunds:** `create_refund` works on the test channel (tested 26.11.2026: refund accepted, shown in the portal).
   Please confirm it is also enabled for the production channel. The portal lists the refund under the sub-merchant
   VENDELIA_CHANNEL_TEST (the channel's own key). Please confirm a per-product refund is still deducted from the
   connected business's (VENDELIA_TEST's) next settlement.
3. **Boarding API:** the spec (1.0.6) defines no authentication. How does Visma Pay recognise Vendelia's requests
   (IP allow-list, `partnerCode`, a header)? Which `pricePackage` and `partnerCode` do we use, and what is Vendelia's
   `channelId`? There is no test environment, so every "Start application" creates a real application. Try the
   first one with a real pilot business.
4. **Order numbers:** our order numbers look like `VD-7H3KQP` (uppercase letters, digits, dash). The docs say
   "letters a-z". Please confirm uppercase is accepted.
5. Commission levels for launch, and the settlement schedule (T+2 / weekly / monthly) per business.
6. **Auto-settlement for cards and MobilePay must be on** (the merchant portal's default). Vendelia treats an
   authorised payment as paid and never calls `capture`.
