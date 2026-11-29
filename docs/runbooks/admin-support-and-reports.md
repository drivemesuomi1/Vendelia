# Admin support page and reports

The Admin **Support and reports** page shows database-backed operational information and downloads CSV or PDF files. It is not a job scheduler or a full mail archive.

## Available information

- **Voucher email status:** sourced from all orders through `GET /api/admin/orders`. The report includes the order number, recipient email, order state, recorded email state, sent timestamp, amount, and payment method. `sent` is the application's recorded state; it does not prove inbox delivery. In local development, the mailer may write a message to the local outbox instead of delivering through SMTP.
- **Recorded refunds:** sourced from all refunded vouchers through `GET /api/admin/refunds`. A refund state in Vendelia is not itself proof that a payment provider returned funds; paid, non-test Visma refunds are requested from Visma Pay as part of the refund flow.
- **Open refund requests:** sourced from all open requests through `GET /api/admin/refund-requests`.

CSV files use UTF-8 and include customer email addresses. Treat downloads as confidential, store them only in approved locations, and delete local copies when they are no longer needed.

## Date filters

Reports can be filtered to all time, this month, last month, or a custom inclusive date range. Month boundaries and event dates use the Europe/Helsinki calendar. Each report uses its own event date: order creation for voucher email status, refund time for refunds, and request time for open refund requests. The selected range updates report counts and the email-status table, and is applied to both CSV and PDF downloads. Generated file names include the selected range; PDFs also print it in the report header. A custom range with a start date later than its end date cannot be downloaded.

## Not available yet

The page does not execute expiry jobs, send expiry reminders, run payouts, or create DAC7 reports. Those controls are not connected to backend job endpoints. Admin actions are also not written to a persistent audit-log table, so the page clearly reports that an audit trail is unavailable rather than showing sample activity.

The CSV and PDF exports are generated in the admin's browser from the current server-rendered data. They are point-in-time reports and are not durable exports or scheduled downloads.
