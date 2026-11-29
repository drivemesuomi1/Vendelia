# Admin list pagination

The Admin business, deal review, voucher, order, refund, refund-request, and support email lists use the shared `PaginationControls` component. Lists show 10 records per page by default. Admins can select 10, 20, 30, or 50 rows and move between numbered pages. Search and status filters apply to the complete list and return to page 1 when changed.

The backend list endpoints return the complete matching record set for these admin views, removing the former 25, 100, and 500 row caps. The current frontend paginates those results in memory; report CSV and PDF downloads likewise export the complete data loaded for that report. No database migration is required.

## Maintenance note

In-memory pagination keeps the controls consistent with the current admin screens and ensures older records are reachable. If order, voucher, or refund volume grows enough that loading complete histories becomes slow or memory intensive, add server-side `limit`/`offset` pagination and filtered count queries to the corresponding admin endpoints. Keep summary totals independent of the current page, and preserve the 10/20/30/50 choices and numbered navigation in the UI.
