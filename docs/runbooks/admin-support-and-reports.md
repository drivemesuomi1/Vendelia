# Admin support page and reports

The Admin **Support and reports** page shows database-backed operational information and downloads CSV files. It is not a job scheduler or a full mail archive.

## Available information

- **Voucher email status:** sourced from the latest 500 orders through `GET /api/admin/orders`. The report includes the order number, recipient email, order state, recorded email state, sent timestamp, amount, and payment method. `sent` is the application's recorded state; it does not prove inbox delivery. In local development, the mailer may write a message to the local outbox instead of delivering through SMTP.
- **Recorded refunds:** sourced from `GET /api/admin/refunds`, which returns at most the latest 100 refunded voucher records. A refund state in Vendelia is not itself proof that a payment provider returned funds; paid, non-test Visma refunds are requested from Visma Pay as part of the refund flow.
- **Open refund requests:** sourced from `GET /api/admin/refund-requests`. The export contains the oldest 100 currently listed open requests; the endpoint's `total` can be larger than the returned list.

CSV files use UTF-8 and include customer email addresses. Treat downloads as confidential, store them only in approved locations, and delete local copies when they are no longer needed.

## Not available yet

The page does not execute expiry jobs, send expiry reminders, run payouts, or create DAC7 reports. Those controls are not connected to backend job endpoints. Admin actions are also not written to a persistent audit-log table, so the page clearly reports that an audit trail is unavailable rather than showing sample activity.

The CSV exports are generated in the admin's browser from the current server-rendered data. They are point-in-time reports and are not durable exports or scheduled downloads.
