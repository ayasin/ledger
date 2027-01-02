# AI Agent Plan: Receipt Matching & Statement Import Enrichment

## Goal

Add two AI-assisted workflows on top of the existing Ollama Cloud / OpenAI-compatible configuration:

1. **Receipt matching** — upload a receipt image, extract its details with a vision model, deterministically find likely matching transactions, and let the user either attach the receipt to a match or create a new pre-filled transaction with the receipt attached.
2. **Statement enrichment** — when transactions are imported into an account, use deterministic historical analysis plus AI judgment to suggest/apply categories, tags, and missing multi-currency details.

## Guiding Principle: AI vs Deterministic Code

Use each for what it does best:

**AI (vision/interpreting ambiguity):**
- Read receipt images: merchant, date, totals, currency, line items, tip/tax, payment last-4, reference.
- Interpret messy/abbreviated merchant descriptions in statements.
- Choose category/tag suggestions from deterministic historical candidates when patterns are ambiguous.
- Interpret fee context: decide whether a fee-like transaction (e.g. Wise fee) applies to one of the deterministically provided nearby transactions, is standalone, or is uncertain — with rationale and confidence.
- Infer likely foreign currency intent from statement context and deterministic same-day rate evidence when explicit fields are missing.

**Deterministic code (search, matching, aggregation, math, writes):**
- Query and filter transactions, accounts, categories, tags.
- Normalize merchant/counterparty strings.
- Find and score receipt → transaction candidates.
- Aggregate historical category/tag patterns and example transactions.
- Find nearby transactions for fee association (e.g. Wise fees and nearby Wise transfers/charges).
- Find same-account/same-day rate evidence and perform all multi-currency arithmetic.
- Validate totals, currency fields, fee targets, and foreign-key/ID references.
- Apply suggestions, thresholds, no-overwrite rules, review state, transaction links, and all database writes.
- Create transactions/attachments in DB transactions where appropriate.

**AI never accesses the database directly.** The model receives compact, deterministic context and returns structured output via final tool call(s). No model-driven DB tool-calling loop is needed in v1.

## Provider & Model

- Use existing `ai_settings` (`enabled`, `base_url`, `model`) and env-only `AI_API_KEY`.
- Default endpoint: `https://ollama.com/v1` (Ollama Cloud, OpenAI-compatible).
- Recommended default model: **`deepseek-v4.1-flash:1214`**.
  - Ollama Cloud capabilities: `completion`, `thinking`, `tools`, `vision`.
  - Supports both receipt vision and tool-call structured output.
  - Flash tier is cost/latency-appropriate for per-transaction enrichment batches.
- Model remains user-configurable in Settings; do not hardcode it in services.
- Model naming depends on connection:
  - Direct cloud: use ID returned by `/v1/models` or `https://ollama.com/api/tags` (currently `deepseek-v4.1-flash:1214`).
  - Signed-in local Ollama server: use `:cloud` model naming.
  - Settings “Test Connection” should show available models and whether the configured model is present.

### Cloud constraints & capability handling

- Ollama Cloud currently **does not support structured outputs / `response_format` JSON schema**.
- Use **tool calling as the structured-output mechanism**: define a single final tool (`submit_receipt_extraction`, `submit_transaction_enrichment`) with Zod-validated arguments.
- Receipt analysis requires vision; both flows require tool calling.
- **No proactive capability pre-check** in v1. Attempt the request and map provider errors for vision/tool unsupported models to clear configuration errors. Settings Test Connection continues listing models only.
- Thinking/reasoning control can be added per flow later if default thinking latency/cost is too high for simple categorizations.

## 1. AI Service Extensions

Extend `src/lib/server/services/ai.ts`:

- Extend message types for OpenAI-compatible:
  - multimodal user content parts (`text`, base64 `image_url`)
  - assistant `tool_calls` and `tool` role messages
- Extend `chatCompletion()` options:
  - `tools` definitions
  - existing `model`, `temperature`, `maxTokens`, `timeoutMs`
- Add a small helper for “single structured tool-call response”:
  - Sends prompt + one final tool definition.
  - Expects a tool call with arguments; validates with Zod.
  - Malformed/invalid args or missing tool call → send one corrective retry message; retry once.
  - Still invalid → throw typed error; caller marks receipt/analysis `failed` (retryable by user/worker).
  - For batch enrichment: output must cover every requested transaction ID. Missing IDs are retried individually (bounded attempts), then marked `failed`.
  - Returns typed result.
  - Sanitized errors; never logs API keys or headers.
- No generic DB tool loop in v1.

## 2. Database Changes

Add migration `migrations/0003_ai_agents.sql` and update `src/lib/server/db/schema.ts` and `mappers.ts`.

### `receipts` (durable receipt record)

Columns:

- `id` integer primary key
- `filename` text
- `file_path` text
- `mime_type` text
- `file_size` integer
- `status` text: `uploaded | analyzed | confirmed | failed`
- `extracted_json` text nullable (AI extraction result)
- `matches_json` text nullable (deterministic ranked matches snapshot)
- `matched_transaction_id` integer nullable (`ON DELETE SET NULL`)
- `error` text nullable
- `created_at`, `updated_at` timestamps

Files stored under `UPLOAD_DIR/receipts`. Receipt records are durable, including after confirmation; on confirm/create, create a regular `attachments` row referencing the same stored file path.

**File/record lifecycle decisions:**

- Add authenticated preview endpoint `GET /api/receipts/[id]/file`.
- Keep confirmed receipt records (`status=confirmed`, `matched_transaction_id`) and their analysis history; Receipts page can show pending and confirmed.
- Dismissed/unconfirmed receipts delete their file and record.
- Attachment deletion must **not** unlink a file still referenced by a receipt. Deleting a confirmed receipt requires first unlinking/deleting its attachment (or explicitly confirming both removal); confirmed receipt deletion must not leave an attachment pointing at a deleted file.

**Upload validation defaults:** JPEG/PNG/WebP only, max 10 MB, verify MIME + image magic bytes, store under `UPLOAD_DIR/receipts`.

### `ai_transaction_analyses` (enrichment queue + suggestions)

Columns:

- `id` integer primary key
- `transaction_id` integer unique, FK to `transactions` (`ON DELETE CASCADE`)
- `status` text: `pending | processing | complete | failed`
- `suggestions_json` text nullable
- `model` text nullable
- `error` text nullable
- `attempts` integer NOT NULL DEFAULT 0
- `processing_started_at` integer nullable
- `next_attempt_at` integer nullable
- `created_at`, `updated_at` timestamps

Serves as durable enrichment queue and review record. Auto-applied suggestions are marked in `suggestions_json`; unresolved suggestions remain for review.

### `transaction_links` (accepted associations such as fee-for)

Columns:

- `id` integer primary key
- `transaction_id` integer NOT NULL, FK to `transactions` (`ON DELETE CASCADE`) — e.g. the fee transaction
- `related_transaction_id` integer NOT NULL, FK to `transactions` (`ON DELETE CASCADE`) — e.g. the principal transaction the fee applies to
- `relationship` text NOT NULL: `fee_for | refund_for | transfer_pair | other`
- `source` text: `ai | manual`
- `created_at`, `updated_at` timestamps
- Constraints: `transaction_id != related_transaction_id`; unique `(transaction_id, related_transaction_id, relationship)`

Only created by deterministic accept/confirm paths after validation, never directly by the model.

Indexes:

- `receipts(status)`
- `ai_transaction_analyses(status)`
- `ai_transaction_analyses(next_attempt_at)`
- `transaction_links(transaction_id)`
- `transaction_links(related_transaction_id)`

## 3. Deterministic Services

### ReceiptMatchingService (deterministic)

Given extracted receipt data `{ merchant, date, total_cents, currency, line_items, payment_last4, reference }`:

1. Query candidate transactions deterministically:
   - Date window around receipt date: **±10 days** (configurable).
   - Amount proximity: match `total_cents` and/or multi-currency `receipt_total_cents`; tolerance **max($2, 2%)** to allow tips/rounding; expose exact difference.
   - Merchant/counterparty text matching: normalized tokens and SQL `LIKE`/candidate prefilter; no full-table AI scan.
   - `payment_last4` matching uses `accounts.code` as the card/account last-4 signal, **excluding reserved codes `1000–1003`**. Extracted last-4 is still shown as info if no account match.
   - Include lines/tags/attachments summary; indicate if candidate already has an attachment.
2. Deterministic scoring/ranking:
   - Amount match strength (exact > small delta; base or receipt amount).
   - Date proximity.
   - Merchant token similarity (normalized overlap / simple string similarity).
   - Currency compatibility (account/receipt currency).
   - Reference match bonus; account-code/payment last-4 bonus when known (except reserved codes).
   - Penalize/annotate already-has-attachment or mismatched currency.
3. Return **top 10** candidates with:
   - transaction summary
   - score/confidence band (high/medium/low)
   - human-readable reason list and mismatch details (e.g. amount differs by $0.50, date +1 day, merchant similarity)
   - existing attachment flag
4. No AI calls and no writes; matching runs after AI extraction (and can be re-run without re-reading the image).

### PatternService (deterministic historical context)

Used for statement enrichment:

- Normalize counterparty/description text (lowercase, punctuation/whitespace cleanup, strip card/reference noise).
- Exact/token matching against historical transactions/lines.
- Return compact context per transaction:
  - top category frequencies + example transaction IDs/descriptions
  - top tag frequencies / co-occurrence + examples
  - recent similar examples (bounded count)
  - account currency
- Only existing category/tag IDs/names are offered as auto-applicable candidates.

### ExchangeRateService (deterministic same-day/same-account evidence)

- **Rate must come from a transaction on the same account and same day** with multi-currency fields/rates.
  - Look for same-account transactions on the same date that have `receipt_currency`/`receipt_total_cents`/`exchange_rate_thousandths`.
  - A consistent rate must exist; multiple conflicting same-day rates are not reliable.
- If no consistent same-account/same-day rate exists:
  - **Do not produce any multi-currency suggestion** (leave transaction untouched).
  - Do not use broader-history rates to propose multi-currency.
- If available, provide the same-day rate/currency context to AI/deterministic validation.
- Provide arithmetic helpers matching app convention:
  - `exchange_rate_thousandths = round(receipt_total_cents / total_cents * 1000)` (receipt currency per account currency).
  - Compute/validate line-level original amounts with `AccountingService`.

### MultiCurrencyValidationService (deterministic)

- Validate suggestions against existing validation rules and DB references.
- Reject inconsistent totals/rates; mark inferred values as `estimated`.
- Explicit statement values are trusted only after deterministic reconciliation.
- Inferred multi-currency changes line amounts deterministically (proportionally rewrite line `amount_cents` so lines sum to `receipt_total_cents` per existing multi-currency shape); never let AI do arithmetic.
- Auto-apply of inferred multi-currency requires all of:
  - same-account/same-day rate evidence,
  - AI confidence >= 0.90,
  - exact arithmetic reconciliation,
  - marked `estimated`.

### FeeAssociationService (deterministic)

Handles fees such as Wise transfer fees, FX fees, ATM fees, service charges, etc.

- **Identify fee candidates deterministically:**
  - Counterparty/description/memo/reference matches fee-related terms (`fee`, `wise`, `fx fee`, `transfer fee`, `service charge`, `commission`, `atm fee`, `interest charge`, etc.).
  - Also flag small-amount transactions near Wise/transfer-like transactions when they look fee-shaped.
  - Candidate detection is a prefilter/context builder, not the final decision; AI can classify ambiguous rows and may return `is_fee` even if no link is found.
- **Gather nearby context deterministically** for each fee candidate:
  - **Date window ±14 days** around the fee.
  - Same-account transactions in that window plus **cross-account Wise/transfer-like transactions across all accounts**, since principal and fee may appear in different statements.
  - Include compact details: id, date, account, counterparty, amount/currency/receipt fields, reference/memo, normalized merchant tokens, existing category/tags, existing links.
  - Deterministic ranking hints: same/close date, matching reference/transfer ID, similar counterparty, plausible fee size relative to principal, same currency or known multi-currency relationship.
  - Bound candidates to **top 10**.
- **AI decides from provided candidates only:**
  - Whether the row is a fee.
  - Which candidate transaction (if any) it applies to; `null` = standalone/no matching principal.
  - Confidence and rationale; may reference principal currency/rate context for the fee's multi-currency handling.
- **Deterministic validation before accepting/outputting:**
  - Target transaction ID must be in the provided nearby candidate set, must not be self, no cycles/contradictory links, and no conflicting existing link.
  - Duplicate links are idempotent; one fee may link to at most one principal per relationship in v1.
  - Accepting a `fee_for` suggestion inserts a `transaction_links` row; manual link/unlink API/UI deferred.
  - Fee rows also receive normal category/tag enrichment suggestions.
- **UX:**
  - Review suggestions show “Wise fee $4.50 on Jan 5 → likely applies to Wise transfer $1,000 on Jan 4 (confidence 0.92, rationale…)”.
  - If no plausible nearby match: “No related transaction found; treat as standalone fee.”
  - Transaction detail/list displays linked fees/related transactions; manual link/unlink later.

## 4. Feature 1: Receipt Matching Workflow

### Flow

1. User uploads receipt image on new **Receipts** page.
2. File stored in `receipts` table (`status = uploaded`, file under `UPLOAD_DIR/receipts`).
3. **AI extraction** (`ReceiptExtractionService`):
   - Sends image (base64 data URL) to configured vision model with final tool `submit_receipt_extraction`.
   - Strict tool call + one corrective retry; still invalid → `failed` status with retry UI.
   - Returns typed extracted fields with confidence (merchant, date, total, currency, line items, tip/tax, last4, reference).
   - Server validates/normalizes extraction (integer cents, ISO date, currency code); stores `extracted_json`.
4. **Deterministic matching** (`ReceiptMatchingService`):
   - Runs immediately against existing transactions.
   - Stores ranked `matches_json` and returns receipt + matches.
5. UI presents receipt extraction and ranked matches:
   - Each match shows transaction date/account/counterparty/total/currency, score/confidence, deterministic match reasons/mismatches, existing-receipt indicator.
   - User can choose:
     - **Attach to match** — attaches receipt file to selected transaction (`attachments` row), marks receipt confirmed/linked.
     - **Create new transaction** — opens a prefilled transaction form using receipt extraction; receipt file is attached on create.
     - **Dismiss/delete** — remove unconfirmed receipt.

### Create new transaction from receipt

- Prefilled form/modal:
  - Account selector (required; can suggest likely account from deterministic hints if available).
  - Prefilled: transaction date, counterparty/merchant, total/receipt currency & total, line items (fallback single line summing to total if extraction line items don’t reconcile), memo/reference from receipt.
  - User can edit all fields; existing validation rules apply.
- Submission uses dedicated endpoint `POST /api/receipts/[id]/create-transaction`:
  - Validates transaction payload with existing Zod schemas.
  - **Mirrors current manual flow (sequential, not atomic):** create transaction + lines via existing transaction creation logic, then create attachment row for the existing receipt file and mark receipt confirmed/matched.
  - Returns created transaction and receipt state.
  - If attachment confirmation fails after transaction creation, the transaction remains; UI must show a clear partial-failure state and allow retrying receipt attachment/linking without duplicating the transaction.
  - Plan does not promise all-or-nothing atomicity for this path.

### Attach to existing match

- `POST /api/receipts/[id]/confirm` with `transaction_id`:
  - Validate transaction exists.
  - Create attachment row pointing at stored receipt file; mark receipt confirmed.
  - No transaction fields silently modified. (Optional field updates, if ever added, must be explicit user-selected and validated.)

### APIs

- `POST /api/receipts` — upload image; validate JPEG/PNG/WebP, max 10 MB, MIME + magic bytes; store record/file.
- `GET /api/receipts`, `GET /api/receipts/[id]` — list/detail with extraction + deterministic matches.
- `GET /api/receipts/[id]/file` — authenticated preview/download of staged/confirmed receipt file.
- `POST /api/receipts/[id]/analyze` — run extraction + deterministic matching (or run automatically on upload); guard concurrent analysis.
- `POST /api/receipts/[id]/confirm` — attach receipt to an existing transaction.
- `POST /api/receipts/[id]/create-transaction` — create pre-filled transaction then attach receipt (sequential semantics above).
- `DELETE /api/receipts/[id]` — delete unconfirmed receipt/file; confirmed deletion follows shared-file lifecycle rules.

### UI

- New `/receipts` page:
  - Upload area for receipt images.
  - Receipt detail card: extracted merchant/date/total/currency/line items, with preview.
  - Ranked match list with deterministic reasons/differences and “Attach” action.
  - “Create new transaction” action opens prefilled form modal.
  - Empty-match state prompts create new transaction.
  - Failed extraction state shows error + retry.
- Add **Receipts** link to `Navigation.svelte`.

### Upload formats

- Images (JPEG/PNG/WebP) and PDFs are supported.
- PDFs are rendered to page images via `pdf-to-img` (max 10 pages) and sent to the vision model as page images.
- A PDF/image may contain multiple separate receipts (e.g. Uber batches): extraction returns a `receipts[]` array, each stored as a `receipt_items` row with its own matching results, status, and matched transaction. `/receipts` displays each item separately; confirm/create require `item_id` when an upload contains multiple receipts.

## 5. Feature 2: Statement Import Enrichment

### Import flow

Extend CSV import (`CsvImportModal.svelte` + `POST /api/transactions/import`):

- Add “Auto-categorize and tag with AI” option; default on when AI enabled.
- Existing deterministic parsing/insertion remains authoritative for explicit CSV fields (category/tags/multi-currency columns kept).
- **Import never blocks/fails because of AI:**
  - If AI is disabled → no queue rows created; import succeeds normally.
  - If AI is enabled → after each transaction is created, enqueue `ai_transaction_analyses` row (`pending`) without blocking import response.
  - Provider/model failures are recorded on the analysis (`failed`, retryable); import still succeeds.
- Import response remains backward-compatible and adds created transaction IDs + queued count.

### Background processing (in-process worker + DB queue)

- **In-process singleton worker + durable DB queue**, no separate daemon/process in v1.
- Triggered after import and via lazy/process endpoint; UI polls status endpoint.
- Single worker loop with DB-backed claiming/locking (avoid duplicate processing from concurrent requests/dev HMR); concurrency 1–2 batches.
- Process in batches of 10–20 transactions per AI call to limit latency/token cost.
- Stale `processing` rows: reset after timeout using `processing_started_at`; retry with backoff (`next_attempt_at`), max attempts, then `failed` with error.
- Missing batch transaction IDs are retried individually (bounded attempts), then marked `failed`; other items continue.
- Failures recorded per transaction; remaining rows continue.

### Enrichment pipeline per batch (deterministic context → AI judgment → deterministic apply)

1. **Deterministic context building:**
   - Load pending transactions (with account currency, existing lines/categories/tags/multi-currency fields).
   - `PatternService` computes historical category/tag candidates and examples per transaction.
   - `ExchangeRateService` checks for same-account/same-day multi-currency rate evidence and passes only valid context (no broader-history rate inference).
   - `FeeAssociationService` identifies fee-like rows and builds nearby transaction candidate context (±14 days; same-account + cross-account Wise/transfer candidates, top 10).
   - `list_categories` / `list_tags` gives allowed IDs/names.
2. **Single AI batch call:**
   - Sends compact transaction batch + deterministic context + schema via final tool `submit_transaction_enrichment`.
   - Strict final tool call + one corrective retry; batch must cover requested IDs.
   - Prompt explicitly instructs fee handling: examine nearby Wise/transfer transactions around fee rows, decide whether the fee applies to a candidate transaction or is standalone, use references/date/amount/merchant patterns, and avoid guessing when evidence is weak.
   - AI returns per transaction:
     - line-level category suggestions (existing category_id + confidence + rationale)
     - existing-tag suggestions (tag_id + confidence + rationale)
     - optional new-tag name suggestions (review-only; never auto-created)
     - multi-currency suggestions with confidence/source (`statement`/`inferred`) and rationale — only when deterministic same-day/same-account rate evidence exists
     - optional fee suggestion: `{ is_fee, applies_to_transaction_id: number | null, confidence, rationale }`
3. **Deterministic validation + apply:**
   - Validate IDs, confidence bounds, line/transaction totals, multi-currency arithmetic (`MultiCurrencyValidationService`).
   - Validate fee target IDs against the deterministic nearby candidate set and link rules.
   - Apply auto-apply policy below.
   - Store suggestions JSON with stable per-suggestion keys and applied/pending/rejected statuses; set status complete.

### Auto-apply policy

- Confidence threshold: **≥ 0.85** for category/tags/fee links; **≥ 0.90** for inferred multi-currency.
- **Category:** auto-apply only when `line.category_id` is null.
- **Tags:** add high-confidence **existing** tags when not already present (additive, even if transaction already has tags; never remove tags/existing data).
- **Never overwrite** explicit statement data or user edits; conflicts go to review.
- **New tags:** review-only (never auto-created); accepting creates tag with duplicate-name handling.
- **Fee association (`fee_for`):** auto-apply only when confidence ≥ 0.85, target is unique/validated among nearby candidates, and no existing conflicting link.
- **Multi-currency:**
  - Explicit statement fields are kept/applied deterministically.
  - Inferred multi-currency auto-applies only when: consistent rate exists from a transaction on the **same account and same day**; confidence ≥ 0.90; deterministic arithmetic reconciles exactly; mark clearly as `estimated`.
  - If no same-account/same-day rate exists, or rates conflict: **no multi-currency suggestion** (leave untouched). No broader-history rate inference.
- **Fee edges:**
  - Low/medium-confidence or ambiguous fee associations go to review.
  - If no nearby candidate plausibly matches, record fee as standalone (no link); never force a match.

### Review UI

- New `/review` page:
  - Suggestions grouped by transaction, with **per-suggestion selection** for: category, tags, multi-currency, fee link, new tag.
  - Each suggestion has a stable key/status (`pending | applied | rejected`) in `suggestions_json`; rejecting one does not dismiss the others.
  - Shows transaction, current values, suggested values, confidence, rationale, historical examples, and fee candidate principal(s)/“no related transaction” state.
  - Actions: accept selected suggestion(s), reject selected suggestion(s), apply-all pending for the transaction.
  - Accepting fee suggestion creates validated `transaction_links` row; accepting new tag creates/reuses tag and applies.
- Transactions list/detail shows “AI review” indicator for pending suggestions and linked fees/related transactions (manual link/unlink later).
- Import flow shows enrichment progress and links to Review.

### APIs

- `GET /api/ai/reviews` — list suggestions with transaction context, including fee candidate context and stable suggestion keys/status.
- `POST /api/ai/reviews/[id]/accept` — body selects specific pending suggestion keys (or apply-all); applies via existing validation/update logic; creates validated `transaction_links` for accepted fee associations.
- `POST /api/ai/reviews/[id]/reject` — body selects specific suggestion keys (or all) and marks them dismissed without affecting other suggestions.
- `GET /api/ai/enrichment/status` — queue counts/status.
- `POST /api/ai/enrichment/process` — process/retry pending rows.
- Optional later: `POST /api/transactions/[id]/links` / `DELETE` for manual fee/related-transaction links.

## 6. Suggested Task Model Overrides (Future)

Single configured model for both flows initially. Add optional per-task model settings only if measured quality/latency requires:

- `vision_model` for receipt extraction
- `enrichment_model` for statement enrichment
- Optional low-confidence escalation to stronger cloud models (e.g. `kimi-k3.1-pro`, `glm-5.4`, `deepseek-v4-pro:0813` for text/tool tasks)

## 7. Testing & Verification

Maintain existing high coverage standard.

### Tests

- **AiService structured tool call:** tool-call response parsing, multimodal content, Zod validation retry, failure after retry, timeout/provider errors, provider-error mapping for missing vision/tools.
- **Receipt extraction:** mocked vision model response → normalized typed extraction; malformed response retry/failure.
- **Receipt matching (deterministic):** scoring/ranking by amount/date/merchant/currency/reference/attachment state; ±10 day window; max($2, 2%) tolerance; account-code last-4 signal excluding 1000–1003; top 10; mismatch reporting; no matches; re-run without AI.
- **Receipt confirm/create:** attach to existing match creates attachment/link; create-transaction sequential flow creates transaction then attachment/receipt confirmation; partial failure leaves transaction and exposes retry; validation errors; receipt/transaction ID checks; shared-file deletion rules; upload validation (type/size/magic bytes).
- **PatternService:** normalization/token matching, category/tag frequencies, examples, bounded output.
- **FeeAssociationService:** fee candidate detection, ±14 day same-account/cross-account Wise candidate gathering, top 10 bound, target validation (in candidate set, no self-link/cycles/conflicts), standalone no-match, fee rows get category/tag suggestions.
- **ExchangeRateService / MultiCurrencyValidationService:** same-account/same-day rate lookup, no broader-history inference, conflict/no-rate behavior, arithmetic convention, line rewriting, inconsistent rate rejection, explicit vs inferred handling, `estimated` marking.
- **Enrichment pipeline:** in-process queue claiming/locking, stale `processing` recovery, attempts/backoff, strict tool-call retry, batch missing-ID retries, context preparation including fee nearby context → AI suggestions → validation → auto-apply policy (category missing only; additive tags; high-confidence fee link; inferred multi-currency auto-apply only with same-day/same-account rate, confidence ≥0.90, reconciled, estimated); no overwrite; new tags review-only; per-suggestion accept/reject.
- **Import integration:** AI disabled vs enabled, queue enqueue, provider failure doesn't fail import, backward-compatible response.
- **APIs/DB:** auth required, validation/401/404/500, receipt file preview, migration, repos/mappers, cascade/queue states, review accept/reject per-suggestion keys.
- Update existing tests for `AiService` message/tool extensions and migration count/table expectations; update `AGENTS.md`.

### Verification commands

- `npm test`
- `npm run test:coverage`
- `npm run check`
- `npm run build`
- Manual smoke on test DB:
  - configure model + `AI_API_KEY`, test connection
  - upload receipt image; verify extracted fields, deterministic matches/reasons (including account code last-4 except 1000–1003); attach to a match; create new transaction prefilled + receipt attached; test attach partial-failure/retry
  - import CSV with AI enrichment enabled, including a Wise transfer + separate Wise fee transaction; verify fee candidate context includes nearby transfer, AI proposes fee-for link or standalone with rationale, accepted link appears in transaction details/review; verify queue progress, auto-applied missing category/tags, per-suggestion review accept/reject, same-day/same-account inferred multi-currency auto-apply marked estimated, and no multi-currency suggestion when no same-day rate; explicit statement data never overwritten

## 8. Decisions Log

1. **Worker:** in-process singleton worker + durable DB queue; triggered by import and lazy/process endpoint; UI polls status; stale `processing` reset after timeout; attempts + backoff; DB-backed claiming/locking; no separate worker process in v1.
2. **AI output contract:** strict final tool call with Zod validation; one corrective retry on invalid/missing tool call; then `failed` (retryable). Batch output must cover all requested transaction IDs; missing IDs retried individually bounded then failed.
3. **Receipt create semantics:** mirror current manual flow — sequential create transaction + lines, then attach receipt and mark confirmed; not atomic. UI handles partial failure with retry/link without duplicating transaction.
4. **Receipt file lifecycle:** durable receipt record + shared file after confirm; authenticated preview endpoint; attachment delete never unlinks file referenced by a receipt; confirmed receipt deletion requires unlinking/deleting attachment first; unconfirmed delete removes file. Uploads: JPEG/PNG/WebP/PDF, 10 MB max, MIME + magic bytes, `UPLOAD_DIR/receipts`. PDF receipts up to 10 pages; multi-receipt PDFs create one `receipt_items` row per distinct receipt; uploads require `item_id` per confirm/create when multiple items exist.
5. **Auto-apply:** threshold ≥0.85 for category/tags/fees; category only if line category null; existing tags additive (even on tagged transactions, never remove); fee link high-confidence validated; conflicts/new tags review-only; inferred multi-currency auto-applies only under same-day/same-account rate rule + confidence ≥0.90 + exact reconcile + marked `estimated`; explicit statement fields deterministic.
6. **Model capability checks:** no proactive pre-check; rely on provider errors mapped to clear vision/tools configuration errors; Settings test connection lists models only.
7. **Receipt matching defaults:** ±10 days; tolerance max($2, 2%); match `total_cents` and/or `receipt_total_cents`; normalized merchant similarity, currency compatibility, reference bonus, existing-attachment penalty; top 10; `accounts.code` as last-4 signal excluding reserved 1000–1003; single-line create fallback when extracted line items don’t reconcile.
8. **Fee association:** ±14 days; fee keywords/heuristics; same-account + cross-account Wise/transfer-like candidates, top 10 ranked by date/reference/counterparty/plausible fee size; AI decides only from provided candidates; fee rows also get normal category/tag suggestions; high-confidence validated `fee_for` link auto-applies, ambiguous review, standalone no-link allowed; target must be in candidates, no self/cycles/conflicts, one principal per fee v1; manual link/unlink deferred.
9. **Multi-currency inference:** rate must come from a transaction on the same account and same day; no consistent same-day/same-account rate → no multi-currency suggestion at all; no broader-history rate inference. Inferred auto-apply conditions as in #5; line amounts rewritten deterministically.
10. **Review granularity:** suggestions grouped by transaction but individually selectable by stable key (category, tags, multi-currency, fee link, new tag); accept/reject specific keys or apply-all; rejecting one doesn’t affect others; accepting new tag creates/reuses tag; accepting fee link creates `transaction_links`.
11. **Import resilience:** AI disabled or provider/model failure never blocks import; disabled → no queue rows; failures recorded as `failed`/retryable with UI status; import response backward-compatible plus created transaction IDs/queued count.
12. **Statements/Receipts scope:** CSV import enrichment plus PDF bank/credit card statement import are supported. PDF statements are rendered to page images (up to 15 pages), read by the vision model into transactions, previewed with likely existing-transaction and pending-receipt matches, and committed through the shared import pipeline. PDF receipt uploads are supported (rendered page images; up to 10 pages) and multi-receipt PDF batches are split into separate `receipt_items` with per-item matching/confirm/create.
13. **Model:** single configured model (`deepseek-v4.1-flash:1214` recommended) initially; per-task model overrides/escalation deferred.
14. **AI scope:** vision extraction + ambiguous interpretation/suggestions only; no AI database tools; deterministic code handles search, matching/scoring, history aggregation, arithmetic, validation, writes.
15. **Receipt UX:** present deterministic ranked matches; user either attaches to a match or creates a new pre-filled transaction with receipt pre-attached; no silent field edits to existing transactions.
16. **Import → receipt matching:** during CSV import, deterministic code matches each imported row to pending receipt items using date (±10 days) and fuzzy counterparty. When the imported account currency equals the receipt currency, amounts must also match within max($2, 2%); when currencies differ, match on counterparty and date only. Multiple candidates are returned as ranked "likely matches" in the import preview/results UI with attach actions, and receipt match snapshots are refreshed without ever blocking the import.
17. **Import auto-categorization/tagging:** both CSV and PDF statement imports apply deterministic historical category/tag defaults immediately when clear majority historical patterns exist (even if AI is disabled), then queue the existing AI enrichment pipeline when enabled. High-confidence AI suggestions auto-apply to missing line categories and existing tags; new tags/conflicts remain review-only.
18. **PDF statement matching:** extracted statement rows are matched deterministically against existing transactions (fuzzy counterparty, ±5 day date window; amount/tolerance required when currencies match) and pending receipts. High-confidence existing matches are skipped by default in the import preview to avoid duplicates, while users can override selection before commit.
