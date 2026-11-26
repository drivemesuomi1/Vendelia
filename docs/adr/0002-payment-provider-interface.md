# ADR 0002 – Payments behind a provider interface

**Status:** accepted · **Date:** 2026-10-29

## Decision
Checkout depends only on `PaymentProvider` (`backend/src/integrations/payments/payment-provider.ts`):
`createPayment()` and `refund()`. The provider is chosen with `PAYMENT_PROVIDER`.

- `mock` (default): no money moves. The frontend shows a simulated bank/MobilePay step and calls
  `POST /api/payments/:orderId/mock-confirm`, which plays the role of the provider webhook.
- `stripe`: **not implemented yet.** Planned: Stripe Connect (Express accounts), funds held on the platform
  and transferre d to the merchant after redemption; webhooks verified in `payments.routes.ts`, then `ordersService.markPaid()`.

## Why
Vendelia must not hold customers' money in its own bank account (payment-institution licence risk). A licensed
provider handles funds; the interface lets us choose Stripe or a Finnish provider (Paytrail) without touching checkout.

## Guarantees already in place
- `markPaid` is idempotent and row-locks the order, so duplicate webhooks cannot double-issue vouchers.
- Refunds call the provider inside the DB transaction; if the provider fails, the voucher stays active.

## Update 2026-11-26: Visma Pay chosen
Real payments use the **Visma Pay payment channel** (wm3.2) instead of Stripe; see `docs/visma-pay.md`.
The client lives in `backend/src/integrations/payments/visma-pay.ts` and is switched on with `PAYMENT_PROVIDER=visma`.
Each business is a Visma Pay sub-merchant with its own agreement, so Visma Pay settles businesses directly
(T+2 at the fastest) and keeps Vendelia's commission per product. There is no delayed payout and no funds are held for us.
Vouchers are issued when the payment is confirmed (`OrderService.markPaid`, idempotent and row-locked). Refunds are
sent to Visma Pay per product inside the DB transaction, and the voucher stays active if Visma Pay refuses.
