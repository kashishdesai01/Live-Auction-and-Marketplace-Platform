# Marketplace workflow verification

Verified locally on December 22, 2026 against the unpublished changes based on `3c44658`. These results supersede the earlier partial December 14 validation. GitHub `main` was still `3c44658` when checked; local verification does not mean the changes are published or that remote CI has passed.

## Results

| Check                                                                       | Result                                         |
| --------------------------------------------------------------------------- | ---------------------------------------------- |
| All eight migrations on a fresh PostgreSQL 16 database                      | Passed                                         |
| Category setup                                                              | Passed                                         |
| TypeScript (`npx tsc --noEmit --project client/tsconfig.json`)              | Passed                                         |
| ESLint (`npm run lint --workspace=client`)                                  | Passed with 29 warnings, zero errors           |
| API and recovery regressions (`npm run test:integration`)                   | 27 passed                                      |
| Production-build Chromium journeys                                          | 6 passed against a fresh production build      |
| Actual Stripe-hosted onboarding, card authentication, transfers and payouts | Not run; no vendor test credentials configured |
| Remote CI                                                                   | Not run for these unpublished changes          |

Tests used disposable services bound to loopback ports 55439 and 56389, and a database named `auction_test`. Existing application databases were not used. The local Docker custom-network pool was exhausted, so these services used the existing bridge rather than pruning any networks belonging to other projects.

## Double-charge recovery

`endAuction` now commits the winning bid, ended auction, order and winner notification before making any payment request. It releases the database connection before calling the payment service.

The payment service creates and commits a durable payment attempt first. It snapshots the complete Stripe request before submission, uses the attempt UUID as the Stripe idempotency key, and fences worker updates with a claim token. An uncertain response keeps the same attempt and request; an unresolved attempt beyond the bounded retry window requires reconciliation instead of creating another charge.

The regression suite exercises:

- A timeout after gateway acceptance, followed by concurrent recovery.
- Changed seller details after a timeout; the original request snapshot is retained.
- A database trigger that rejects the order update after gateway success. Recovery uses the original attempt and the gateway ledger records exactly one charge.
- A stale worker returning a decline after losing its claim; it cannot change the order.
- Decline, authentication-required, stale failure events, duplicate events, invalid signatures, amount/currency correlation and unmatched event retention.

These are PostgreSQL-backed tests with a deterministic Stripe gateway substitute and locally signed webhook payloads. They do not establish a successful real Stripe transaction or bank payout.

## Other workflow coverage

API tests cover fresh registration, login, onboarding and skip, buyer/seller profile persistence, role and order ownership, watchlists, bid history, outbid notifications, UUID bid replay and conflicting reuse, equal-price contention, admission after a lock wait crosses the deadline, reserve/no-bid close, concurrent scheduling, image persistence/content checks, unpaid shipping rejection, paid shipping, analytics, refresh consumption and logout revocation.

The Chromium suite uses fresh accounts and separate browser sessions for onboarding, profile reload/login, seller image upload and scheduling, draft editing/deletion, competing bids, missed-bid recovery after reconnect, seller live monitoring, wins and shipment tracking, mobile discovery and failed login feedback.

## Reproduce

```bash
npm ci
docker compose -p bidvault-tests -f docker-compose.test.yml up -d --wait
npm run test:setup
npm run test:integration
npx playwright install chromium
E2E_PRODUCTION=true npm run test:e2e
```

The standalone `docker-compose` executable can be used when the Docker CLI Compose plugin is unavailable. Test environment defaults are in `tests/environment.cjs`; the database name must end in `_test`.

Apply the migrations before starting the changed API. A populated database with duplicate open auctions, duplicate orders or multiple active bids must be reconciled before the integrity indexes can be created. The migrations do not silently delete conflicting data.
