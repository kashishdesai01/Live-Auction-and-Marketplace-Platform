# BidVault

### Discover rare finds. Follow the action. Place your bid.

A live auction marketplace that brings item discovery, competitive bidding, and seller operations into one application. Buyers explore listings, follow auctions, and track their wins. Sellers manage inventory, schedule auctions, and monitor sales from a dedicated workspace.

Built with **Next.js 16 · React 19 · Express · PostgreSQL · Redis · Socket.IO**.

[Getting started](#getting-started) · [Architecture](#architecture) · [Explore the application](#explore-the-application)

## One marketplace, two workspaces

| For buyers                                                             | For sellers                                                                   |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Discover listings through category, condition, price, and text filters | Create listings with descriptions, categories, condition, and starting prices |
| Follow live prices through auction-specific Socket.IO rooms            | Schedule auctions and manage listing inventory                                |
| Place quick or custom bids with immediate UI feedback                  | Review revenue, sales, and category performance                               |
| Save auctions to a watchlist and review bid history                    | Track orders and record shipment tracking numbers                             |
| Track won auctions, payment state, and shipping progress               | Present a public storefront with active auctions                              |

The interface includes a dark theme, responsive listing grids, auction countdowns, loading states, and dedicated account areas. Discovery combines a trending feed with category-affinity ranking. Buyer preferences and activity influence personalized results.

## Architecture

```mermaid
flowchart LR
    Buyer[Buyer browser] --> Web[Next.js application]
    Seller[Seller browser] --> Web
    Web -->|REST requests| API[Express API]
    Web <-->|Auction rooms| WS[Socket.IO]
    API --> DB[(PostgreSQL)]
    API --> Redis[(Redis)]
    API -->|Bid broadcasts| WS
    Jobs[In-process cron jobs] --> DB
    Jobs -->|Auction ended events| WS
    API -.->|Optional payment integration| Stripe[Stripe / Connect]
    Stripe -.->|Signed webhooks| API
```

**PostgreSQL holds marketplace state.** Users, role-specific profiles, category interests, items, auctions, bids, orders, watchlists, and notifications are stored in relational tables. Listing search uses a generated PostgreSQL `tsvector` with a GIN index.

**Bids are serialized with database locks.** The bid service locks the auction row, checks auction status, seller ownership, the minimum increment, and the existing highest bidder, then updates the auction and inserts the bid inside a transaction. Accepted bids are broadcast to the auction room after commit; outbid notifications are recorded in the same transaction as the bid. UUID request keys replay successful bids without changing state. Conflicting reuse is rejected, and the database deadline is checked after lock acquisition.

**Redis supports sessions and discovery.** It stores refresh-token records, caches the category tree, and keeps recent bid timestamps for velocity calculations. Socket.IO uses in-memory auction rooms and viewer presence. Clients reconcile price, bid history, and final state after reconnect and periodically while viewing an auction.

**Background jobs advance the auction lifecycle.** Scheduled auctions are checked every 10 seconds, live auctions close on a 5-second schedule, watcher reminders run every minute, and category affinity decays daily. These jobs execute inside the API process. PostgreSQL enforces one open auction per item; closing an auction enforces the seller’s reserve and creates at most one order.

### Auction lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft: Create item
    Draft --> Scheduled: Schedule auction
    Scheduled --> Live: Start job
    Live --> Ended: Close job
    Ended --> Sold: Winning bid creates an order
    Ended --> Unsold: No bids
```

`Draft`, `Sold`, and `Unsold` describe item outcomes; the auction table itself uses `scheduled`, `live`, and `ended`. Payment and shipping have separate order states.

## Getting started

### Prerequisites

- Node.js and npm. Local build and review checks were run with Node **22.23.2** and npm **10.9.8**.
- Docker with Compose for PostgreSQL 16 and Redis 7.
- Free local ports: `3000`, `5000`, `5433`, and `6380`.

### 1. Clone and install

```bash
git clone https://github.com/kashishdesai01/Live-Auction-and-Marketplace-Platform.git
cd Live-Auction-and-Marketplace-Platform
npm ci
```

### 2. Configure the API

```bash
cp server/.env.example server/.env
```

Set these values in `server/.env`:

```dotenv
PORT=5000
NODE_ENV=development
DATABASE_URL=postgresql://auction:auction_dev@localhost:5433/auction_db
REDIS_URL=redis://localhost:6380
JWT_SECRET=replace_with_a_random_local_secret
JWT_REFRESH_SECRET=replace_with_a_different_random_local_secret
JWT_ACCESS_EXPIRES=15m
CORS_ORIGIN=http://localhost:3000
UPLOAD_PROVIDER=local
PAYMENT_PROVIDER=demo
API_PUBLIC_URL=http://localhost:5000
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
```

Use independent random values for the two JWT secrets; `openssl rand -hex 32` generates a suitable local value. Keep payment keys empty for the basic demo. Demo payment is a server setting and startup rejects it in production or alongside Stripe credentials.

### 3. Configure the web application

Create `client/.env.local`:

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:5000/api
NEXT_PUBLIC_WS_URL=http://localhost:5000
```

Both source defaults use API port `5000`; set these values explicitly when using a different origin. Leave `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` unset for the basic demo.

### 4. Start infrastructure and prepare a fresh database

```bash
docker compose up -d --wait
npm run migrate
npm run seed
npm run seed:demo
```

**Use a disposable development database.** `seed:demo` truncates marketplace data before inserting synthetic users, listings, bids, orders, and notifications. The category seed upserts its taxonomy and can be rerun without deleting listings.

The demo generator creates 98 users, 86 items, and 56 auctions across live, scheduled, and ended states. Prices, bid counts, and other generated details vary between runs. Seeded imagery uses an external image service.

### 5. Run the application

```bash
npm run dev
```

- Web application: [localhost:3000](http://localhost:3000)
- API liveness endpoint: [localhost:5000/health](http://localhost:5000/health)

## Explore the application

1. Open **Browse** to inspect seeded inventory and search for a listing.
2. Register a buyer account, choose interests or skip onboarding, and open a live auction.
3. Open the same auction in a second browser session to observe accepted bid broadcasts.
4. Add an auction to the watchlist and review **My Bids** and **My Wins**.
5. Register a seller account to create a listing, upload images, edit drafts, and schedule auctions. Review orders and analytics after an auction closes.

Uploaded images are persisted through the API and remain available to other sessions. Buyer and seller profiles persist across reloads. Sellers can add or update shipment tracking after payment is confirmed.

## API at a glance

| Area             | Representative endpoints                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| Authentication   | `POST /api/auth/register/buyer`, `POST /api/auth/register/seller`, `POST /api/auth/login`, `POST /api/auth/refresh` |
| Discovery        | `GET /api/categories`, `GET /api/browse`, `GET /api/buyer/feed`                                                     |
| Auctions         | `GET /api/auctions/:id`, `POST /api/auctions/:id/bid`                                                               |
| Buyer workspace  | `GET /api/buyer/watchlist`, `GET /api/buyer/bids`, `GET /api/buyer/wins`, `GET /api/buyer/notifications`            |
| Seller workspace | `GET /api/seller/items`, `POST /api/seller/auctions`, `GET /api/seller/dashboard`, `GET /api/seller/analytics`      |
| Fulfillment      | `GET /api/seller/orders`, `PATCH /api/seller/orders/:id/ship`                                                       |
| Storefronts      | `GET /api/sellers`, `GET /api/sellers/:id`                                                                          |

Protected API requests use a bearer access token. Refresh tokens are stored in an HTTP-only cookie, with refresh-token records held in Redis. Routes enforce buyer or seller role membership; switching the active role is a separate account operation.

### Live event contract

| Direction       | Event           | Payload                                  |
| --------------- | --------------- | ---------------------------------------- |
| Client → server | `join_auction`  | Auction ID string                        |
| Client → server | `leave_auction` | Auction ID string                        |
| Server → client | `bid_placed`    | `auctionId`, `newPrice`, `bid`           |
| Server → client | `auction_ended` | `winner_id`, `final_price`, `item_title` |

Bids are submitted through HTTP. Socket.IO distributes accepted bid updates to connected viewers.

## Payment integration

Buyer card setup uses Stripe SetupIntents; seller onboarding uses Stripe Connect. Auction close commits the order before attempting an off-session charge on the saved card. Destination charges transfer funds to the connected seller account and calculate a 5% application fee. A transfer into a Stripe balance is distinct from a bank payout.

Payment behavior is selected by the server:

| Configuration                                          | Behavior                                                                                |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `PAYMENT_PROVIDER=demo`, no Stripe key, non-production | Records a simulated payment through the durable order workflow; no card is charged      |
| `PAYMENT_PROVIDER=stripe` with Stripe credentials      | Uses saved cards and connected seller accounts; supports additional card authentication |
| Stripe provider without credentials                    | Payment actions report that payments are unavailable                                    |

Clients cannot override payment mode or choose test-card scenarios. Each payment attempt has a durable ID, an immutable request snapshot, and a Stripe idempotency key. Recovery retains the same operation after uncertain responses. Unresolved attempts older than the retry window require operator reconciliation rather than creating another charge. Webhooks verify signatures, validate amount/currency and attempt correlation, deduplicate events, and prevent an obsolete failure from overwriting a paid order.

For Stripe sandbox use, set `PAYMENT_PROVIDER=stripe`, configure test keys and the webhook signing secret in `server/.env`, and set `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` in `client/.env.local`. `API_PUBLIC_URL` and `CORS_ORIGIN` define the onboarding callback origins. Connect onboarding returns to `/seller/settings`.

Local tests cover success, decline, authentication-required, timeout-after-acceptance, retry, and stale webhook behavior with a deterministic gateway substitute. Actual Stripe-hosted onboarding, card authentication, transfers, and bank payouts require a separate vendor sandbox run; local simulation does not establish those outcomes.

## Repository structure

```text
client/
  src/app/             Next.js pages for discovery, buyers, and sellers
  src/components/      Auction, account, notification, and UI components
  src/contexts/        Authentication state
  src/stores/          Live auction state and Socket.IO client
  src/lib/             API client and shared utilities
server/
  src/routes/          REST endpoints and Stripe webhook
  src/services/        Auction, identity, discovery, and analytics logic
  src/db/              SQL migrations and synthetic seed generators
  src/jobs/            Auction lifecycle and notification schedules
  src/sockets.js       Active Socket.IO server
  tests/integration/   API, concurrency, payment recovery, and authorization tests
tests/e2e/             Fresh-account browser journeys
playwright.config.ts   Browser test and local server configuration
docker-compose.yml     Local PostgreSQL and Redis
```

## Development checks

```bash
npm run lint --workspace=client
npx tsc --noEmit --project client/tsconfig.json
npm run build --workspace=client
```

To run isolated workflow tests:

```bash
docker compose -p bidvault-tests -f docker-compose.test.yml up -d --wait
npm run test:setup
npm run test:integration
npx playwright install chromium
E2E_PRODUCTION=true npm run test:e2e
```

The test configuration uses separate PostgreSQL/Redis ports (`55439` and `56389`), a database name ending in `_test`, and synthetic accounts. Chromium tests cover fresh registration, onboarding, profile reloads, image persistence, draft editing/deletion, scheduling, bidding across sessions, reconnect recovery, wins, shipment tracking, and mobile discovery. The GitHub workflow runs these checks; a workflow definition does not itself establish that remote CI has passed.

## Operating boundaries

Run one API process for the current in-memory socket presence and job scheduling setup. PostgreSQL is authoritative; socket events are refreshed from snapshots and are not a durable event log. Horizontal deployment requires shared socket delivery and coordinated scheduling. Local uploads need persistent storage or `UPLOAD_PROVIDER=cloudinary` with Cloudinary credentials for a hosted deployment.

Before upgrading a populated database, resolve any existing duplicate open auctions, duplicate orders, or multiple active bids: the integrity migration intentionally rejects inconsistent data instead of deleting it. Apply migrations before starting the API.
