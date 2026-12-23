# ZariKhata

**Your Agro Business, Accounts & Stock in One Place.**

An agrochemical shop management system: inventory, credit sales to farmers,
supplier payables, cash/bank accounting, and reports. Runs as a web app -
the frontend on Cloudflare Pages, the API and MySQL on Oracle Cloud's Always
Free tier.

## Architecture

```
  Browser
     |  https
     v
  Cloudflare Pages  ---->  Oracle Always Free VM  ---->  MySQL HeatWave
  (React, static)   https  (Caddy -> Express API)  VCN   (Always Free)
```

Caddy terminates TLS and proxies to the API on localhost; the database has no
public IP and is reachable only over the private VCN subnet. See
`docs/DEPLOYMENT.md` for the full step-by-step.

The interface ships in both light and dark, switchable from the top bar (or
left to follow the operating system). Both are hand-built palettes rather than
one inverted into the other - see `brand/README.md`.

## Repository layout

| Path | What |
|---|---|
| `backend/` | Express + TypeScript + Prisma API. Business logic, auth, reports, backup/restore, tests. |
| `frontend/` | React + Vite + TypeScript UI, deployed to Cloudflare Pages. |
| `brand/` | Brand identity: the mark, colour scale, type stack, icon exports. See `brand/README.md`. |
| `docs/` | `DEPLOYMENT.md` (deploying to Cloudflare Pages + Oracle Cloud). |
| `docker-compose.yml` | Local dev MySQL. Production uses Oracle MySQL HeatWave. |

## Local development setup

### Prerequisites
- Node.js 20+
- Docker (for local MySQL) - or your own MySQL 8 server
- `mysql-client` / `default-mysql-client` package if you want to run `npm run backup` / `npm run restore` locally (not required for normal development)

### 1. Install and start the database

```bash
docker compose up -d
```

Starts a MySQL 8 container on port 3306 (database `zarikhata`, user `zarikhata` / `zarikhata_dev_password`).

### 2. Backend

```bash
cd backend
cp .env.example .env
# Edit .env: set SESSION_SECRET to a random 48+ char string, e.g.:
#   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
npm install
npx prisma migrate deploy
npm run dev
```

Backend runs on http://localhost:4000. To add demo data for manual testing:

```bash
OWNER_USERNAME=owner OWNER_PASSWORD=ChangeMe123! OWNER_NAME="Shop Owner" \
SHOP_NAME="My Shop" SEED_DEMO_DATA=true npx tsx prisma/seed.ts
```

### 3. Frontend

```bash
cd frontend
npm install
npm run dev
```

Opens on http://localhost:5173, talking to the backend at `http://localhost:4000` by default.

### 4. Tests

```bash
npm test          # both suites
```

Or one at a time:

```bash
npm run test:backend    # API + accounting, against an auto-migrated zarikhata_test database
npm run test:frontend   # browser logic and components, in jsdom - no database needed
```

Layout is checked separately, in a real browser:

```bash
npm run test:e2e        # every page at eight widths, 320px to 1920px
```

It starts the dev servers itself (reusing them if they are already running),
signs in once, and needs the local MySQL up. The first run downloads Chromium:
`npx playwright install chromium`.

The backend suite covers the accounting: balances, allocations, stock and the
rules that keep them consistent. The frontend suite exists because the server
cannot catch everything the browser gets wrong - it faithfully stores whatever
it is sent, so a total that displays a discount twice, or a date read in the
wrong timezone, reaches production unchallenged. It therefore concentrates on
the arithmetic and date handling behind the forms, and runs with `TZ=UTC`
pinned so a timezone bug cannot hide behind the local clock agreeing with
Asia/Karachi.

The Playwright suite exists because neither of the other two can see a layout.
jsdom has no layout engine, so it cannot tell you a button has been rendered
past the right edge of a phone screen - which is how the Reports period picker
shipped with its "Custom..." option unreachable on any phone narrower than
about 420px, while types checked and every test passed. It asserts two things
on every page at eight widths: that the page never scrolls sideways, and that
no control ends up off the side of the screen, with only table cells and the
phone's navigation strip exempt.

## Data safety

- **Settings > System** reports the state of the installation to the owner and
  the super admin, in three short cards: when the last backup succeeded and what
  room it has, how much data there is against the 50 GB allowance, and the
  server's memory. Backups were being recorded faithfully and shown to nobody,
  which meant a backup job that stopped would have gone unnoticed until a
  restore was needed. Every figure states its own limits: backup size is counted
  from the folder on the server rather than by adding up every record ever
  written - retention deletes files and the records outlive them, so the two
  answer different questions.
- Business data lives in MySQL HeatWave, which takes automatic backups.
  For a copy you control, see `backend/src/backup/` for `npm run backup` (mysqldump → gzip →
  checksum → retention policy) and `npm run restore` (safe by default:
  restores into a fresh verification database and checks row counts,
  never overwrites the live database without `--overwrite-existing`).
- Run `npm run reconcile --workspace backend` at any time to independently
  recompute every balance (stock, farmer receivables, supplier payables,
  cash/bank) from source transactions and flag any drift.

## Accounting model

Transaction-ledger-based with verifiable derived balances (not full
double-entry bookkeeping) - see the top of `backend/prisma/schema.prisma`
for the full rationale.

### Company (supplier) money

The **Company Ledger** page is a view over that same ledger, not a second set
of books. Two figures are deliberately reported separately, because treating
them as one is how supplier accounting goes wrong:

| Figure | What it means |
|---|---|
| Advance / credit balance | The ledger answer: opening + debits - credits. Negative means the company is holding our money. |
| Unapplied payments | The allocation answer: money paid that is not yet matched to any invoice - the pool a purchase can draw on. |

They agree whenever an account started at zero, and diverge when there was an
opening balance (an opening balance is not an invoice, so nothing can be
allocated to it). Applying credit to a purchase writes an allocation row and
nothing else - no second ledger entry, no second account transaction - because
the money left the drawer when the payment was recorded. See
`backend/src/lib/supplierCredit.ts`.

Operating expenses can name a company (freight, loading, delivery). They are
listed on that company's ledger for context and are **never** part of its
balance: they are running costs, not money owed to the supplier.

## Status

Built and tested locally: automated test suites on both sides, plus manual
browser testing of the full UI. `docs/DEPLOYMENT.md` covers the production
deployment to Cloudflare Pages and Oracle Cloud Always Free.