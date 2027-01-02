# AGENTS.md

Guidance for coding agents working in this repository.

## Project Overview

Personal accounting/spending ledger application built with **SvelteKit 2**, **Svelte 5 (runes)**, **TypeScript (strict)**, and **SQLite via Node's built-in `node:sqlite`**. It includes a REST API, multi-currency transaction support, CSV import, receipt attachments, authentication, and local/S3 backups.

Requires **Node.js 22.13+** (`node:sqlite` is built in). Docker uses `node:24-alpine`.

## Commands

```bash
npm run dev              # Dev server on 0.0.0.0 (port 1815)
npm run build            # Production build (adapter-node)
npm run preview          # Preview production build
npm run check            # svelte-check + TypeScript type checking
npm run check:watch      # Type checking in watch mode
npm test                 # Vitest backend test suite
npm run test:watch       # Vitest watch mode
npm run test:coverage    # Tests with V8 coverage report
npm run db:migrate       # Apply pending SQL migrations to DATABASE_URL
npm run user-cli add-user
npm run user-cli change-password
npm run backup           # Backup current DB locally
npm run backup:daemon    # Scheduled local/S3 backup daemon
npm run backup:offline   # Offline backup + S3 upload
```

Use `npm run check` and `npm test` after backend changes. Use `npm run build` when touching routing, bundling, or server imports.

## Architecture

```
src/routes/                  SvelteKit pages and API endpoints (+server.ts)
src/lib/components/          Svelte UI components
src/lib/server/
  db/
    index.ts                 node:sqlite wrapper (Database class, getDb/closeDb)
    schema.ts                Domain interfaces + enum constants (no ORM)
    mappers.ts               Row -> domain mappers (timestamps/booleans)
    migrations.ts            SQL migration runner (_migrations table)
  repositories/              Raw SQL data access, one class per table/area
  services/                  Business logic, validation, auth
src/hooks.server.ts          Attaches DB, auth middleware, timing/logging, errors
migrations/                  Numbered SQL migrations (*.sql)
scripts/                    Migration, user CLI, backup, S3 utilities
tests/                      Vitest tests + helpers
```

### Request flow

1. `src/routes/api/**/+server.ts` parses/validates request with Zod.
2. Route creates repository with `locals.db` and/or calls a service.
3. Repositories execute raw SQL through the `Database` wrapper and map rows.
4. Routes return the standard JSON envelope.

**Server hooks** (`src/hooks.server.ts`):
- Attaches `event.locals.db = getDb()`.
- Requires `Authorization: Bearer <token>` for all `/api/*` routes except `/api/auth/login` and `/api/health`.
- Adds `X-Request-Id` and `X-Response-Time` headers and logs API requests.
- `handleError` hides internal details for 500 responses.

## Database

- **Driver:** Node built-in `node:sqlite` (`DatabaseSync`) wrapped by `Database` in `src/lib/server/db/index.ts`. Do **not** reintroduce `better-sqlite3`, Drizzle, or other native SQLite packages that require per-Node-version rebuilds.
- **Connection setup:** WAL mode, `PRAGMA foreign_keys = ON`, `busy_timeout = 5000`.
- **Repositories:** Keep methods `async` even though the driver is synchronous; routes/services rely on that interface. Use `this.db.all/all/get/run/transaction` helpers.
- **Transactions:** Use `this.db.transaction(() => { ... })`; it wraps `BEGIN`/`COMMIT`/`ROLLBACK` and rolls back on thrown errors.
- **Row mapping:** Query rows as `*Row` types from `mappers.ts`, then map with `mapAccount`, `mapTransaction`, etc. Timestamps are Unix **seconds** in SQLite and `Date` objects in app code; booleans (`is_active`) are stored as `0/1`. Update methods should explicitly set `updated_at = unixepoch()`.
- **SQL parameters:** Only pass SQLite-safe values (`string`, `number`, `null`, `bigint`, `Uint8Array`). Convert `undefined` -> `null`, `Date` -> Unix seconds, booleans -> `0/1`.
- **No ORM:** Types/enums live in `src/lib/server/db/schema.ts`. Schema SQL lives in `migrations/`.

### Adding a schema change

1. Add a new numbered file in `migrations/`, e.g. `migrations/0002_add_budget.sql`. Do not edit already-applied migrations.
2. Update interfaces in `src/lib/server/db/schema.ts` and any row types/mappers in `mappers.ts`.
3. Update repositories/queries and tests.
4. Run `npm run db:migrate` (tracks applied files in `_migrations`). The initial migration is idempotent for legacy databases.

### Core tables

- `accounts` — chart of accounts (`asset|liability|equity|revenue|expense`)
- `transactions` — headers (date, account, counterparty, totals, optional multi-currency fields, status)
- `transaction_lines` — line items with `amount_cents` and optional original currency fields
- `categories` — hierarchical categories
- `tags` / `transaction_tags` — flexible tagging
- `attachments` — receipt/document metadata (files on disk under `UPLOAD_DIR`, default `./data/uploads`)
- `users` — auth users (`is_active`, bcrypt hash)
- `ai_settings` — single-row AI provider configuration (`enabled`, `base_url`, `model`)
- `receipts` — durable uploaded receipt files (`status`, legacy analysis columns)
- `receipt_items` — one row per extracted receipt within an upload (`extracted_json`, `matches_json`, `matched_transaction_id`, `status`) for multi-receipt PDFs/images
- `ai_transaction_analyses` — durable enrichment queue + review suggestions (`suggestions_json`, `attempts`, retry fields)
- `transaction_links` — accepted related-transaction associations (`fee_for`, `refund_for`, `transfer_pair`, `other`)

## API Conventions

Response envelopes:

```ts
// Success
{ data: T }

// Paginated
{ data: T[], meta: { total, page, limit, pages } }

// Error
{ error: { message: string, code?: string, details?: unknown } }
```

Endpoints live under `src/routes/api/`:
- `GET /api/health`
- `POST /api/auth/login`
- CRUD: `/api/accounts`, `/api/categories`, `/api/tags`, `/api/transactions`
- `PUT /api/transactions/[id]/tags`
- `/api/transactions/[id]/attachments`, `/api/attachments`, `/api/attachments/[id]`
- `POST /api/transactions/import` — CSV import; accepts optional `enrichWithAi`; applies immediate deterministic historical category/tag defaults (`ImportAutoClassification`), queues AI enrichment without blocking import, matches each row against pending receipt items (`ImportMatchService`: fuzzy counterparty + ±10 day date; amount must also match within max($2, 2%) when the imported account and receipt share a currency, otherwise counterparty/date only), and returns likely matches for review/attachment; matching failures never fail the import
- `POST /api/transactions/import/check` — previews parsed CSV rows and likely pending-receipt matches before import
- `POST /api/transactions/import/pdf/extract` — uploads a bank/credit card statement PDF (max 10 MB, 30 pages, 1000 transactions), reads it with the configured vision model (`StatementExtractionService`, strict tool call), and returns extracted rows with likely existing-transaction matches (`ExistingTransactionMatchService`) and pending-receipt matches
- `POST /api/transactions/import/pdf/extract/stream` — same as above but streams SSE `status`/`token`/`result`/`error` events while the model reads the PDF (used by the import modal to show live progress)
- `POST /api/transactions/import/pdf/commit` — commits selected extracted statement transactions through the shared import pipeline (auto-classification, AI enrichment queue, receipt matching/attachment flow)
- `GET/PUT /api/settings/ai` and `POST /api/settings/ai/test` — authenticated AI provider settings (OpenAI-compatible endpoint, model, optional API key) and connection test
- `/api/receipts` + `/api/receipts/[id]` (`file`, `analyze`, `confirm`, `create-transaction`) — receipt upload, vision extraction, deterministic matching, attach/create flows
- `/api/ai/reviews`, `/api/ai/reviews/[id]/accept|reject` — per-suggestion review actions
- `/api/ai/enrichment/status` and `/api/ai/enrichment/process` — queue status and worker trigger/retry

Validation schemas are in `src/lib/server/services/validation.ts`. All route handlers catch `ZodError` and return `400` with message `Validation failed` or `Invalid query parameters`; missing records return `404`; unexpected errors return `500`.

Transaction list filters support `status`, `from_date`, `to_date`, `category`, `tag`, `account`, `counterparty`, `line_level_filter`, and `filter_expr` (JSON filter tree). The query parser (`src/lib/utils/queryParser.ts`) supports `field:value`, quoted values, `-` for empty, `field:-value` for negation, `and`/`or`, parentheses, and `between MM/DD/YYYY and MM/DD/YYYY`.

### Multi-currency

All amounts are integer minor units; exchange rates are integer thousandths.

Transaction-level: `total_cents` (base/USD), `receipt_currency`, `receipt_total_cents` (foreign total), `exchange_rate_thousandths`.
Line-level: `amount_cents` (base), `original_amount_cents`, `original_currency`, `exchange_rate_thousandths`.

If any multi-currency field is present, all required fields must be present. For multi-currency transactions, line amounts sum to `receipt_total_cents`; otherwise they sum to `total_cents`. Helpers: `AccountingService.calculateExchangeRate()` and `convertCurrency()`.

## AI Configuration

- The Settings page (`/settings`) uses Ollama's OpenAI-compatible API; default base URL is `https://ollama.com/v1` (Ollama Cloud, requires `AI_API_KEY`), model e.g. `gemma4:31b`. For local Ollama use `http://localhost:11434/v1` (API key optional).
- Settings stored in DB (`ai_settings` row `id = 1`): `enabled`, `base_url`, `model`. `AiSettingsService` normalizes base URLs (appends `/v1` when path is empty).
- **API key is env-only:** `AI_API_KEY` is read at runtime via `getAiApiKey()` in `src/lib/server/env.ts` and sent as `Authorization: Bearer <key>` when non-empty. It is required for Ollama Cloud and optional for local Ollama. The API returns only `hasApiKey` (boolean status); the key is never stored in the DB or returned. Restart the app after changing it.
- `AiService` (`src/lib/server/services/ai.ts`) is the entry point for future AI features: `listModels()`, `chatCompletion(messages, options)`, `testConnection()`. It reads settings from the DB, uses `fetch` with a 30s default timeout, and throws `AiConfigError` (config/disabled) or `AiProviderError` (network/provider errors).
- Settings endpoints are available to any authenticated user (all current users share full access; there is no role system).
- **Receipt workflow:** JPEG/PNG/WebP images and PDF uploads (PDF max 10 pages, rendered to page images via `pdf-to-img`; up to 25 receipts per PDF). `ReceiptExtractionService` (vision final tool `submit_receipt_extraction` returning a `receipts[]` array so batched PDFs like Uber receipts are split into separate entries) + `ReceiptMatchingService` (deterministic ±10 day/top-10/tolerance max($2,2%), account code last-4 except 1000–1003, attachment penalty). Extraction results are stored as `receipt_items` rows; `/receipts` UI shows each extracted receipt separately and attaches to a match or creates a prefilled transaction per item (sequential create then attach; partial failure retry; `item_id` required when a file has multiple receipts). Confirmed receipts remain durable; attachments sharing a receipt file must not unlink it.
- **Statement enrichment:** CSV import queues `ai_transaction_analyses`; in-process singleton worker + DB queue processes batches (up to 20) with stale-claim recovery/retries. Deterministic services: `PatternService`, `ExchangeRateService` (same-account/same-day rate evidence only), `MultiCurrencyValidationService`, `FeeAssociationService` (±14 days, same/cross-account Wise candidates, top 10). AI final tool `submit_transaction_enrichment`; strict tool-call validation with one corrective retry.
- **Auto-apply:** confidence ≥0.85 for missing line categories, additive existing tags, and validated `fee_for` links; new tags/conflicts review-only; inferred multi-currency auto-applies only with consistent same-account/same-day rate evidence, confidence ≥0.90, exact reconciliation, marked `estimated`. Review UI (`/review`) shows all unapproved imported-transaction analyses (even with no suggestions) until explicitly approved; it supports per-suggestion accept/reject, shows a before/after change preview, offers **Edit manually** (transaction edit dialog prefilled with pending category/tag/new-tag/multi-currency suggestions; pending non-fee suggestions are dismissed after manual save), and provides **Approve** / **Approve All** actions (`POST /api/ai/reviews/[id]/approve`, `POST /api/ai/reviews/approve-all`). Approval marks `ai_transaction_analyses.approved_at`, dismisses pending suggestions, and removes the item from the queue. Suggestions that would not change anything (standalone fee classifications, duplicate tags/categories, already-existing fee links) are not surfaced.
- Tests mock `fetch` and use `AiSettingsService`/`AiService` against a test DB; keep API keys out of logs and API responses.

## Testing

- **Runner:** Vitest (`vitest.config.ts`), Node environment, setup in `tests/setup.ts` (sets test JWT secret and `DATABASE_URL=:memory:`).
- **Helpers:**
  - `tests/helpers/db.ts` — `createTestDb()` in-memory or `createTestDbAt(path)` file DB; applies migrations.
  - `tests/helpers/api.ts` — `callHandler()` invokes route handlers directly with fake events.
  - `tests/helpers/seed.ts` — repository-based fixtures.
- **Layout:** `tests/unit/`, `tests/repositories/`, `tests/api/`, `tests/scripts/`, `tests/db/`, `tests/hooks.test.ts`.
- **Conventions:** Create a fresh test DB per test (`beforeEach`/`afterEach`), clean temp dirs, and exercise both success and error paths. For upload tests set `process.env.UPLOAD_DIR` to a temp directory. For route tests pass `db: null` or a throwing fake to cover 500 paths.
- Current suite is ~300 tests with very high backend coverage (99%+ statements/lines/functions); preserve or extend it when changing behavior.

## Environment

`.env` (see `.env.example`):
- `DATABASE_URL` (default `./data/accounting.db`)
- `JWT_SECRET` (**required, min 32 chars**), `JWT_EXPIRES_IN` (default `7d`)
- `AI_API_KEY` (required for Ollama Cloud, optional for local Ollama; sent as Bearer token to the configured OpenAI-compatible provider)
- `UPLOAD_DIR` (optional, default `./data/uploads`)
- Backup: `BACKUP_DIR`, `BACKUP_MAX_BACKUPS`, `BACKUP_SCHEDULE`, `BACKUP_ON_START`
- S3: `S3_REGION`, `S3_BUCKET`, `S3_PREFIX`, `S3_ENDPOINT`, `S3_MAX_BACKUPS`

`src/lib/server/env.ts` throws at import time if `JWT_SECRET` is missing/short. Tests set a valid secret before importing server modules.

## Scripts & Operations

- `scripts/user-cli.ts` — interactive add-user / change-password using `getDb()`/`closeDb()`.
- `scripts/backup-lib.ts` — WAL checkpoint (`node:sqlite`), file copy backup, verification (read-only open), hash-based change detection, rotation.
- `scripts/s3-lib.ts` — upload/rotate backups in S3 (AWS SDK).
- `scripts/migrate.ts` — applies `migrations/*.sql`; run via `npm run db:migrate`.

## Frontend Notes

- Svelte 5 runes: `$props()`, `$state()`, `{@render children()}`.
- Use `$lib` alias; API/database types live in `src/lib/types/`.
- `src/routes/` uses SvelteKit file-based routing; pages fetch `/api/*` endpoints.
- `/receipts` handles receipt upload/extraction/matching/attach/create; `/review` handles AI enrichment suggestions; `/settings` configures the AI provider.
- The service worker (`static/sw.js`) is registered **only in production**. In dev, the layout unregisters old registrations and clears caches; `sw.js` also skips Vite/dev module URLs to avoid serving stale source modules.

## Pitfalls

- `node:sqlite` is imported as `node:sqlite`; SvelteKit's adapter-node treats it as an external builtin (the build may warn, which is expected).
- In-memory DBs ignore WAL mode; file DBs use WAL.
- Don't bypass repositories from routes unless doing a trivial raw query like health/tag links; keep business SQL in repositories.
- `tags.name`, `users.email`, and `accounts.code` are unique; duplicate inserts throw SQLite constraint errors (routes map these to 500).
- Foreign keys are enforced: deleting an account referenced by transactions is restricted; deleting transactions cascades lines/tags/attachments; deleting categories sets line `category_id` to null.
- Svelte/TS path aliases (`$lib`, `$env/*`) are configured through SvelteKit; standalone scripts under `scripts/` should use relative `.ts` imports.
