# AI Agent Plan: Receipt Matching & Statement Import Enrichment

## Goal

Add two AI-agent workflows on top of the existing Ollama Cloud / OpenAI-compatible configuration:

1. **Receipt matching** — upload a receipt image, extract its details, use server-side tools to search existing transactions, and propose/confirm the matching transaction.
2. **Statement enrichment** — when transactions are imported into an account, analyze each one against historical patterns and suggest/apply categories, tags, and missing multi-currency details.

## Provider & Model

- Use the existing `ai_settings` (`enabled`, `base_url`, `model`) and env-only `AI_API_KEY`.
- Default endpoint: `https://ollama.com/v1` (Ollama Cloud, OpenAI-compatible).
- Recommended default model: **`deepseek-v4.1-flash:1214`**.
  - Ollama Cloud capabilities: `completion`, `thinking`, `tools`, `vision`.
  - Supports both receipt vision and agent tool calling.
  - Flash tier is cost/latency-appropriate for per-transaction enrichment batches.
- The model remains user-configurable in Settings; do not hardcode it in agent code.
- Model naming depends on the connection:
  - Direct cloud: use the ID returned by `/v1/models` or `https://ollama.com/api/tags` (currently `deepseek-v4.1-flash:1214`).
  - Signed-in local Ollama server: use the `:cloud` model naming.
  - The Settings “Test Connection” action should show available models and whether the configured model is present.

### Cloud constraints

- Ollama Cloud currently **does not support structured outputs / `response_format` JSON schema**.
- Use **tool calling for both retrieval and final structured output**:
  - Retrieval tools query the DB read-only.
  - A final tool (`submit_receipt_analysis`, `submit_transaction_enrichment`) carries the structured result, validated server-side with Zod.
- Receipt analysis requires a vision-capable model; both agents require tool calling. If the configured model lacks a required capability, return a clear configuration error rather than a cryptic provider failure.
- Thinking/reasoning control can be added per agent later if default thinking latency/cost is too high for simple categorizations.

## 1. Agent Runtime

Extend `src/lib/server/services/ai.ts` with tool-calling support and add a generic agent runner (e.g. `src/lib/server/agents/runner.ts`).

### AiService changes

- Extend chat message types to support OpenAI-compatible:
  - assistant messages with `tool_calls`
  - `tool` role messages with `tool_call_id`
  - multimodal user content parts (`text` and base64 `image_url`)
- Extend `chatCompletion()` options with:
  - `tools` definitions
  - `tool_choice` if supported
  - existing `model`, `temperature`, `maxTokens`, `timeoutMs`
- Keep provider errors sanitized; never log API keys or raw Authorization headers.

### Agent runner

Generic loop:

- Input: system prompt, initial user content, tool registry, final-result tool name, limits.
- Each step calls the model; if it returns tool calls:
  - Validate tool name and arguments with Zod.
  - Unknown tool or invalid args → return a tool error result to the model and allow limited retries.
  - Execute read-only tool handler against `Database`.
  - Append tool result to message history.
- Stop when the final tool is called; validate its arguments with Zod and return typed result.
- Limits: max ~8 tool rounds, max ~2 final-result validation retries, overall timeout, bounded/truncated tool outputs.
- No write tools in the agent loop. All DB mutations happen after explicit user confirmation/acceptance endpoints.
- Treat receipt text and transaction descriptions as untrusted data (prompt-injection resistant system prompt; tools are read-only and argument-validated).

## 2. Database Changes

Add migration `migrations/0003_ai_agents.sql` and update `src/lib/server/db/schema.ts` and `mappers.ts`.

### `receipts` (staging for uploaded receipts)

Columns:

- `id` integer primary key
- `filename` text
- `file_path` text
- `mime_type` text
- `file_size` integer
- `status` text: `uploaded | analyzed | confirmed | failed`
- `analysis_json` text nullable
- `matched_transaction_id` integer nullable (`ON DELETE SET NULL`)
- `error` text nullable
- `created_at`, `updated_at` timestamps

Receipt files are stored under `UPLOAD_DIR/receipts`. On confirm, create a regular `attachments` row referencing the stored file and mark the receipt confirmed; no duplicate file copy needed.

### `ai_transaction_analyses` (enrichment queue + suggestions)

Columns:

- `id` integer primary key
- `transaction_id` integer unique, FK to `transactions` (`ON DELETE CASCADE`)
- `status` text: `pending | processing | complete | failed`
- `suggestions_json` text nullable
- `model` text nullable
- `error` text nullable
- `created_at`, `updated_at` timestamps

This table serves as both the durable enrichment queue and the review record. Auto-applied suggestions are marked in `suggestions_json`; unresolved suggestions remain pending review.

Relevant indexes:

- `receipts(status)`
- `ai_transaction_analyses(status)`

## 3. Tools & Historical Pattern Service

Add a read-only tool layer (e.g. `src/lib/server/agents/tools.ts` / `services/patterns.ts`) built on existing repositories / `Database` queries.

### Tools

- `search_transactions`
  - Filters: `account_id`, date range, amount exact/tolerance, counterparty/description/memo/reference text, category, tags, limit.
  - Returns compact summaries: id, date, account, counterparty, total/receipt amounts and currency, reference, memo, categories, tags, lines.
- `get_transaction(id)`
  - Full transaction with lines and tags.
- `list_accounts`, `list_categories`, `list_tags`
  - Existing IDs/names/currencies for validation and prompting.
- `get_historical_patterns(counterparty, description, account_id, date)`
  - Normalize transaction text (lowercase, punctuation/whitespace cleanup, strip card/reference noise).
  - Match similar historical transactions/lines and return:
    - category frequency + examples
    - tag frequency / co-occurrence + examples
    - recent matching examples
    - account currency
- `get_exchange_rate_history(base_currency, foreign_currency, account_id, counterparty, date)`
  - Aggregate prior multi-currency transactions: count, median/min/max rates, recent examples.
  - Used to infer missing multi-currency details and confidence.

All tool handlers validate arguments with Zod, clamp limits, and return compact JSON-serializable results.

## 4. Feature 1: Receipt Matching Agent

### Flow

1. User uploads a receipt image on a new **Receipts** page.
2. File is stored in `receipts` staging table with status `uploaded`.
3. Analyze runs `ReceiptMatcherAgent`:
   - Extracts merchant, transaction date, total, currency, line items, payment last-4 if present, reference, tip/tax.
   - Uses `list_accounts` / `search_transactions` to find candidate transactions (amount tolerance, date window, merchant similarity, account currency).
   - Uses `get_transaction` to inspect promising candidates.
   - Calls final tool `submit_receipt_analysis` with extracted fields + ranked matches (transaction_id, confidence, reasons, mismatches).
4. Server validates extracted fields and that candidate transaction IDs exist; stores `analysis_json` and marks status `analyzed`.
5. UI displays extracted data and candidate matches side by side.
6. User confirms a match:
   - Attach receipt file to selected transaction (create `attachments` row, mark receipt `confirmed`).
   - Optionally apply selected extracted field updates if checked by user.
   - No transaction is modified silently during analysis.

### Receipt agent output (final tool args)

- Extracted: merchant, date, total_cents, currency, line items, payment last4, reference, confidence.
- Matches: array of `{ transaction_id, confidence, reason, field_mismatches }`.

Server-side checks:

- Transaction IDs must exist.
- Amount/currency consistency; apply only validated fields through existing transaction/repo validation.

### APIs

- `POST /api/receipts` — upload image, validate MIME/size, store staging record.
- `GET /api/receipts`, `GET /api/receipts/[id]` — list/detail with analysis.
- `POST /api/receipts/[id]/analyze` — run receipt agent (synchronous with loading UI initially; can move to background queue if latency requires).
- `POST /api/receipts/[id]/confirm` — attach to transaction and optionally apply selected fields.
- `DELETE /api/receipts/[id]` — delete unconfirmed receipt/file.

### UI

- New `/receipts` page:
  - Upload area for receipt images (JPEG/PNG/WebP first).
  - Receipt cards showing extracted merchant/date/total/currency.
  - Candidate matches with confidence, amount/date differences, expandable transaction preview.
  - Confirm/attach, manual transaction picker when no good match, dismiss.
- Add **Receipts** link to `Navigation.svelte`.

### Initial scope

- Images only for v1. PDF receipts need page-to-image conversion (e.g. `pdfjs-dist`) and can be a follow-up phase.

## 5. Feature 2: Statement Import Enrichment

### Import flow

Extend existing CSV import (`CsvImportModal.svelte` + `POST /api/transactions/import`):

- Add “Auto-categorize and tag with AI” option; default on when AI is enabled.
- Existing deterministic parsing/insertion stays the same (category/tags/multi-currency columns in statement are kept).
- After each transaction is created, enqueue an `ai_transaction_analyses` row with status `pending` instead of blocking the import response.
- Import response remains backward-compatible, adding created transaction IDs and queued-enrichment count.

### Background processing

- Durable DB-backed queue: pending rows remain until processed.
- Process in batches (e.g. 10–20 transactions per model call) to limit latency/token cost; concurrency capped at 1–2.
- Triggered after import, resumed on server start/lazy trigger, with a retry/process endpoint for failures.
- Failures are recorded per transaction; remaining transactions continue.

### Enrichment agent

Input per transaction (batched): compact transaction details, existing category/tags/multi-currency fields, account currency.

Tools available:

- `get_historical_patterns`
- `search_transactions`
- `get_exchange_rate_history`
- `list_categories`, `list_tags`, `list_accounts`

Final tool `submit_transaction_enrichment` returns per transaction:

- line-level category suggestion(s) with confidence + rationale
- transaction tag suggestions (existing tags) with confidence + rationale
- optional new-tag suggestions (review only; not auto-created)
- multi-currency suggestions with confidence/source (`statement` vs `inferred`) and rationale

### Validation and auto-apply policy

Server-side validation:

- Categories/tags must exist; new tags are stored as review suggestions only.
- Multi-currency math must match existing app conventions:
  - `exchange_rate_thousandths = round(receipt_total_cents / total_cents * 1000)` (receipt currency per account currency), consistent with import/UI.
  - Line-level original amount/currency/rate fields must reconcile with `AccountingService` validation.
- Reject inconsistent totals/rates; never post a foreign amount/rate that does not reconcile.

Auto-apply rules:

- **Auto-apply only missing fields at high confidence (e.g. ≥ 0.85):**
  - Missing line category from strong historical pattern.
  - Missing transaction tags from existing tags with strong co-occurrence.
- **Never overwrite** explicit statement data or user edits; conflicting suggestions go to review.
- **New tags** are review-only, never auto-created.
- **Multi-currency:**
  - Explicit statement fields are kept/applied deterministically.
  - Inferred currency/rate/receipt totals are review-only unless confidence is very high; mark them clearly as estimated. This avoids posting incorrect financial values.

### Review UI

- New `/review` page (or Review section) listing pending enrichment suggestions and auto-applied changes:
  - Shows transaction, current values, suggested category/tags/multi-currency, confidence, rationale, historical examples.
  - Actions: accept, reject, accept all high-confidence.
- Transactions list shows an “AI review” indicator for pending suggestions.
- Import flow shows enrichment progress and links to Review.

### APIs

- `GET /api/ai/reviews` — list suggestions with transaction context.
- `POST /api/ai/reviews/[id]/accept` — apply selected suggestions via existing transaction/tag update paths.
- `POST /api/ai/reviews/[id]/reject` — dismiss suggestions.
- `GET /api/ai/enrichment/status` — queue counts/status.
- `POST /api/ai/enrichment/process` — process/retry pending rows.

## 6. Suggested Task Model Overrides (Future)

The configured model is used for both agents initially. If quality/latency requires it, add optional per-task model settings:

- `vision_model` for receipt extraction
- `enrichment_model` for statement classification
- Optional escalation of low-confidence cases to a stronger cloud model (e.g. `kimi-k3.1-pro`, `glm-5.4`, `deepseek-v4-pro:0813` for text/tools)

Do not add this complexity until measured on real data.

## 7. Testing & Verification

Maintain the existing high coverage standard.

### Tests

- **Agent runner:** tool-call loop, multiple tool calls, max rounds, invalid tool arguments retry, timeout/provider errors, final-tool validation.
- **Tool service:** transaction search filters, historical pattern aggregation/normalization, exchange-rate history, ID validation, result truncation.
- **Receipt agent:** mocked LLM tool-call sequence, image content formatting, candidate ranking, confirm attaches file and validates updates, missing vision capability error.
- **Enrichment agent:** mocked historical patterns → suggestions; auto-apply only missing/high-confidence fields; no overwrite of explicit data; multi-currency reconciliation/validation; new tag review-only; batch queue success/failure/retry.
- **Import integration:** AI disabled vs enabled, queue creation, backward-compatible response.
- **APIs:** auth required, validation, 401/404/500 paths.
- **DB:** migration, repositories/mappers, queue states, cascades.
- Update existing tests as needed for `AiService` tool-calling extensions.

### Verification commands

- `npm test`
- `npm run test:coverage`
- `npm run check`
- `npm run build`
- Manual smoke against a copy/test DB:
  - configure model + `AI_API_KEY`, test connection
  - upload receipt image, verify extracted fields and candidate matches, confirm attach/apply
  - import CSV with AI enrichment enabled, verify queue processing, auto-applied missing category/tags, review page for uncertain/multi-currency suggestions
  - verify explicit statement categories/tags/multi-currency values are never overwritten

## 8. Decisions / Assumptions

1. **Statements:** First phase enriches transactions imported through the existing CSV import flow. PDF/image bank statement extraction is a separate follow-up phase.
2. **Auto-apply:** High-confidence missing category/tags auto-apply; conflicts, new tags, and inferred multi-currency estimates go to review.
3. **Receipts:** Image receipts first (JPEG/PNG/WebP); PDF receipts later.
4. **Model:** Single configured model (`deepseek-v4.1-flash:1214` recommended) for both agents initially; per-task model overrides deferred.
