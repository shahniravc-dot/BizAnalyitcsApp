# Unified Commerce Data Hub — Phase 1 architecture proposal

Status: APPROVED by the user for Phase 2 implementation. Later phases retain their review gates.
Date: 2026-09-29. Project: BizAnalyitcsApp.

## 1. Agreed scope and explicit assumptions

- SaaS with self-service business signup, organization membership and store connections.
- Interpret the latest answer “A” as option A for both earlier questions: 50 businesses, 100,000 orders per month across the platform, and a maximum $20/month of AI API usage per business. This interpretation remains reviewable.
- Assume one store per business initially; the model supports multiple stores. One-year business/store growth is unspecified. Load-test above launch scale before committing to a capacity promise.
- Local development on Windows with Git Bash; production on AWS.
- All three connectors are required for the first customer release: Shopify, Google Ads, Meta Marketing. Implement them in the requested sequence, with no public v1 launch until all three pass acceptance.
- Pilot: an art studio, using the Home Decor & Art vertical and an existing Shopify store. Verify whether the store is a development store before live integration testing.
- Preserve all five requested vertical definitions and sample stores. Other connectors are clearly labeled unsupported stubs, not working integrations.
- Optimize recurring infrastructure costs; do not interpret “minimal” as an approved dollar budget or a promise of high availability.
- Preserve the requested 10 phases and stop for review after each. This document contains design contracts, not implementation.

## 2. Recommended components

Use a TypeScript monorepo with Next.js/Tailwind for the portal, Fastify for the API, PostgreSQL for operational state, BullMQ/Redis for execution queues, and ClickHouse for analytics. Use versioned SQL with a dbt-compatible directory structure. Keep one backend codebase with modules, plus independently deployable web, API and worker processes. Avoid Kubernetes and a fleet of microservices at launch.

BullMQ keeps local and small AWS deployments simple. PostgreSQL owns durable job intent, cursors and a transactional outbox; Redis is not the only record of work. A reconciliation worker re-enqueues unfinished jobs after queue loss. Temporal can replace the execution adapter if workflow complexity later justifies its operational cost.

Authentication: standards-based OIDC through a provider adapter; production baseline is Amazon Cognito, with a local OIDC service for development. Application organization membership and permissions live in PostgreSQL. Do not build password storage. Use secure server-side sessions, CSRF protection and verified invitations.

```mermaid
flowchart TD
  U[Business users] --> W[Next.js portal]
  W --> API[Fastify API and authorization]
  ID[OIDC identity provider] --> API
  API --> PG[(PostgreSQL: tenants, jobs, settings)]
  API --> SEM[Semantic metrics service]
  API --> AI[AI provider adapter and budget ledger]
  AI --> TOOLS[Tenant-scoped tool executor]
  TOOLS --> SEM
  TOOLS --> ADV[Advisory findings]
  EXT[Shopify / Google Ads / Meta] --> IN[Verified webhook and OAuth endpoints]
  CUSTOM[Ingestion API / CSV] --> API
  IN --> PG
  PG --> OUT[Transactional outbox dispatcher]
  OUT --> Q[Redis / BullMQ]
  Q --> WORK[Connector and transformation workers]
  WORK <--> EXT
  WORK --> OBJ[(S3: short-lived payload archive and backups)]
  WORK --> CH[(ClickHouse raw, staging, core, vertical, marts)]
  SEM --> CH
  CH --> RULES[Deterministic rules engine]
  RULES --> ADV
  ADV --> PG
```

Production secrets use AWS KMS envelope encryption: a per-connection data key encrypts tokens with authenticated encryption, and KMS wraps the data key. Bind tenant and connection IDs as encryption context. Logs never contain tokens. Local development uses an explicitly development-only key outside source control.

## 3. Data flow, delivery and recovery

1. Signup creates an organization and owner membership. Store onboarding captures primary vertical, timezone, reporting currency, retention and selected connectors.
2. OAuth state is single-use, expires, and binds to the signed-in organization, member and intended connection. Verify provider signatures and callback destinations. Use least-privilege read scopes and serialize refresh-token updates.
3. Schedule a connection-specific backfill. Capture a start watermark and durably receive webhooks while backfill runs. Persist provider bulk-operation IDs, downloaded page/file offsets and checkpoints.
4. Persist a raw event with source identity, schema/API version, source timestamp, received timestamp and checksum. Parse and validate into staging; quarantine bad records without silently dropping them.
5. Map to canonical and vertical records. Write deterministic batches through the warehouse adapter, then advance the committed checkpoint only after acknowledgment. A crash between write and checkpoint causes a safe replay.
6. Refresh affected mart partitions from deduplicated current state, publish the new generation atomically, invalidate tenant-scoped caches and evaluate advisory rules.
7. Incremental polling uses a configurable overlap window and stable pagination. Webhook-triggered refetches, retries and late events use the same identity/version rules as backfill. Daily reconciliation detects gaps.

Delivery is at least once. The user-visible guarantee is idempotent current state and metrics, not a claim of exactly-once transport. Raw delivery history can contain repeated deliveries; current entity rows and analytics cannot double-count them.

Use exponential backoff with jitter, Retry-After support, per-provider and per-connection concurrency limits, and fair scheduling across tenants. Move exhausted jobs to a dead-letter state with a redacted error and replay action. Use leases/fencing to prevent stale workers from advancing checkpoints. Full re-sync uses a new dataset generation and swaps it into reports only after validation; it does not double existing facts.

## 4. Canonical model and entity relationships

Every tenant-owned record includes tenant_id. Store-specific records also include store_id. Foreign keys in PostgreSQL include tenant identity where needed to prevent cross-tenant references. Source identity is unique on (tenant_id, store_id, source_connection_id, entity_type, external_id). Two independent source connections may legitimately use the same external ID.

```mermaid
erDiagram
  TENANT ||--o{ MEMBERSHIP : authorizes
  USER ||--o{ MEMBERSHIP : joins
  TENANT ||--o{ STORE : owns
  TENANT ||--o{ SOURCE_CONNECTION : connects
  SOURCE_CONNECTION ||--o{ CONNECTION_STORE : allocates
  STORE ||--o{ CONNECTION_STORE : receives
  STORE ||--o{ CUSTOMER : serves
  STORE ||--o{ PRODUCT : offers
  PRODUCT ||--o{ VARIANT : has
  PRODUCT ||--o{ PRODUCT_COLLECTION : belongs
  COLLECTION ||--o{ PRODUCT_COLLECTION : contains
  VARIANT ||--o{ INVENTORY_SNAPSHOT : measures
  LOCATION ||--o{ INVENTORY_SNAPSHOT : holds
  CUSTOMER o|--o{ ORDER : places
  STORE ||--o{ ORDER : records
  ORDER ||--|{ ORDER_LINE_ITEM : contains
  VARIANT o|--o{ ORDER_LINE_ITEM : references
  ORDER ||--o{ PAYMENT : receives
  ORDER ||--o{ REFUND : returns
  REFUND ||--o{ REFUND_LINE_ITEM : allocates
  ORDER ||--o{ FULFILLMENT : ships
  FULFILLMENT ||--o{ FULFILLMENT_LINE_ITEM : contains
  ORDER ||--o{ DISCOUNT_ALLOCATION : applies
  DISCOUNT ||--o{ DISCOUNT_ALLOCATION : describes
  AD_CAMPAIGN ||--o{ AD_DAILY_PERFORMANCE : measures
  ORDER ||--o{ ATTRIBUTION_TOUCHPOINT : attributes
  PRODUCT ||--o{ PRODUCT_VERTICAL_EXTENSION : enriches
  VARIANT ||--o{ VARIANT_VERTICAL_EXTENSION : enriches
  ORDER ||--o{ ORDER_VERTICAL_EXTENSION : enriches
```

Operational tables: tenants, users, memberships, stores, sources/connections, connection_store allocations, encrypted_credentials, sync_runs, sync_checkpoints, webhook_receipts, jobs, outbox, api_keys, ingestion_batches, audit_events, deletion_requests, vertical_registry_versions, mappings, advisory_findings/actions, conversations/messages, saved_widgets and ai_usage_reservations.

Warehouse core tables cover customers, products, variants, collections/membership, locations, inventory_snapshots, orders/line_items, payments/payment_events, refunds/refund_lines, fulfillments/fulfillment_lines, discounts/allocations, ad_accounts, campaigns, ad_groups/ad_sets, ads, ad_daily_performance, attribution_touchpoints, custom_events and checkout snapshots when accessible. Include effective-dated costs, fees, FX rates and subscription facts for metrics that need them.

Store the original source identifiers and lineage even after mapping. Money uses fixed-precision decimals and ISO currency codes, never floating point. Preserve original currency, reporting currency, FX date/rate/source and conversion status. Missing rates produce an unavailable converted metric, not a guessed rate. Keep UTC instants plus store timezone; daily reporting uses store-local dates. Combined views use an explicitly selected reporting timezone/currency and disclose exclusions.

Keep order-line amounts and product descriptors as sold, even if a product is deleted. Refunds are independent dated facts linked to orders/lines. Anonymous customers remain anonymous. Do not merge customers across businesses; cross-store identity linkage within a business requires an explicit policy.

## 5. Warehouse layers and correctness

| Layer | Purpose | Retention proposal |
|---|---|---|
| raw_* | Original source payload plus immutable ingestion envelope; tightly restricted PII access | 30 days, configurable |
| staging_* | Typed validation results, provenance, quarantine status | 30 days; retain durable error summaries |
| core_* | Latest canonical entities and immutable event facts | 24 months initially, configurable |
| vertical_* | Versioned typed extension entities | Match associated core retention |
| mart_* | Daily sales, products, cohorts/LTV, marketing, inventory and vertical metrics | Match supported report history |

Untouched payloads remain untouched except when a deletion obligation requires removal. S3 exports follow the same retention/deletion policy; they are not a permanent hidden copy. Retention and warehouse capacity must be reviewed after pilot measurement.

Use ReplacingMergeTree(version, is_deleted) where current-state replacement is appropriate. ORDER BY starts with tenant_id, then stable store/source/entity identity. Partition dated facts by an immutable creation/event month; mutable dimensions use stable partitions rather than update month. Moving an entity between partitions must never leave two current versions.

ClickHouse background merges are eventual. Therefore latest-state views explicitly deduplicate with FINAL or argMax-based logic before joins and aggregation. Apply tombstone filtering after choosing the latest version. Do not build additive revenue materialized views over a stream of replacement rows. Recompute affected date partitions and use a versioned publication manifest so consumers see a complete dataset generation. Engine replacement behavior is documented in [ClickHouse ReplacingMergeTree guidance](https://clickhouse.com/docs/concepts/features/operations/update/replacing-merge-tree).

Provider timestamps determine source freshness, supplemented by deterministic payload versions. Serialize/refetch entities when timestamps cannot resolve event order. Arrival time alone cannot make an old webhook newer than a current record. Inventory observations have an explicit observation grain; current inventory and inventory history are different datasets.

Destination adapters declare capabilities: replacing writes, transactional publication, delete support, migration and query dialect. Future destinations must pass the same duplicate, deletion and metric-equivalence suite; swapping a connection string alone is insufficient.

## 6. Vertical registry

Each registry entry has ID/version, label, JSON Schemas by entity, PII annotations, unit/enumeration definitions, source mapping rules, metric availability requirements and advisory thresholds. A restricted mapping language supports field paths, options/tags, coercion, lookup and priority; it cannot execute arbitrary code.

Generic registry tooling validates schemas and creates reviewed, typed extension-table migrations and mapping plans. Adding a vertical requires a registry definition and migration, not connector code changes. Runtime merchant input cannot create arbitrary SQL tables. Common extension metadata includes tenant/store/entity ID, vertical_version, mapping_version, effective time and provenance.

| Vertical | Extension examples | Starter metrics |
|---|---|---|
| Home Decor & Art — pilot | artist, medium, dimensions/weight, edition type/number, unique-piece flag, framing, freight, commission status, consignment split | Revenue by artist/medium, originals/prints mix, commission pipeline, days to first sale |
| Clothing & Fashion | size, color, fit, material, season/drop date, return reason, markdown events | Size/color sell-through, first-72-hour drop performance, return rate by size |
| Beauty & Wellness | shade, skin type, ingredients, lot/expiry, replenishment cycle, claims, samples | Replenishment rate, supported subscription churn, expiring inventory |
| Food & Drink | lot/expiry, cold-chain, allergens, nutrition, pack size, cadence, age restriction, zones | Expiry risk, supported subscription retention, perishable refund/spoilage rate |
| Jewelry & Accessories | metal/purity, gemstone/carat, dimensions, certification, personalization, insurance, service-order type | Metal/gem revenue, personalization attach rate, high-value share |

Read existing Shopify fields and definitions using a merchant-approved mapping. This analytics integration does not write fields to the merchant's store. Any later optional app-owned field authoring follows definitions first, then value writes, then reads, with separate scope and product review.

Changing vertical creates a versioned assignment, remaps retained core/source attributes into a new extension generation, validates it, then switches active KPIs. Preserve prior assignments for audit. If raw retention has elapsed and the required attributes were not retained, schedule a source reread; show mapping incomplete until it finishes. Do not invent attributes or imply unavailable historical facts can be reconstructed.

Art-specific distinction: unsold commission enquiries may not exist in Shopify orders. Accept a commission pipeline dataset through custom events/CSV or a later source. Average days to sell requires a reliable listing/availability date; order creation alone cannot supply it.

## 7. Connector and destination contracts

These are design signatures; concrete API operations and dependency versions are selected during implementation.

```typescript
interface Connector {
  authenticate(context: AuthContext): Promise<ConnectionAuth>;
  discoverSchema(context: ConnectionContext): Promise<SchemaCapabilities>;
  backfill(context: SyncContext, since: Instant, checkpoint?: Checkpoint): AsyncIterable<SyncBatch>;
  incrementalSync(context: SyncContext, cursor?: Cursor): AsyncIterable<SyncBatch>;
  handleWebhook(context: VerifiedWebhookContext, event: ProviderEvent): Promise<SyncIntent[]>;
  healthCheck(context: ConnectionContext): Promise<ConnectionHealth>;
}

interface Destination {
  capabilities(): DestinationCapabilities;
  migrate(plan: ReviewedMigrationPlan): Promise<void>;
  writeRaw(context: TenantContext, batch: RawBatch): Promise<WriteReceipt>;
  upsertCanonical(context: TenantContext, batch: CanonicalBatch): Promise<WriteReceipt>;
  publishMarts(context: TenantContext, generation: ValidatedGeneration): Promise<void>;
  queryMetric(context: AuthorizedQueryContext, query: SemanticQuery): Promise<MetricResult>;
  deleteSubject(context: TenantContext, request: DeletionRequest): Promise<DeletionReceipt>;
  healthCheck(): Promise<DestinationHealth>;
}
```

SyncBatch carries stable batch ID, records, schema version, next checkpoint and completion flag. Context is created by trusted server code, not accepted as tenant authority from provider payloads or the model. The coordinator, not the connector, controls checkpoint commits and retries.

**Shopify:** scaffold app registration with Shopify CLI during Phase 3. Pin and test an Admin GraphQL version; use supported Bulk Operations for historical reads and stream JSONL. Register requested order/product/refund/uninstall and mandatory privacy webhooks, plus applicable inventory/deletion topics. Verify HMAC against raw request bytes, durably record before acknowledging, dedupe by delivery ID and re-fetch latest entities where appropriate. Use cost-aware throttling and incremental overlap polling. A 12-month backfill requires read_all_orders beyond the default 60-day window; protected customer fields require appropriate access. Missing access is visible in the UI and blocks the relevant acceptance criterion. [Shopify access scopes](https://shopify.dev/docs/api/usage/access-scopes)

**Google Ads:** ingest campaign structure and daily metrics at a declared grain, preserving account currency, timezone and attribution window. Re-fetch a rolling configurable window for late conversion adjustments. Treat production API access as an onboarding dependency and verify the current access level/quota with the project's credentials. [Google Ads access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels)

**Meta:** use a reporting-only connector with reviewed permissions and supported insights endpoints, including asynchronous report execution where useful. Verify current app review/business verification requirements before onboarding external customers. Meta documentation retrieval was unavailable during this proposal, so no exact approval, field or quota promise is made here. Raw pixel/CAPI events are not assumed retrievable as a historical event stream; ingest available conversion aggregates, and accept first-party events through our Ingestion API if needed.

For both ad providers, retain provider-reported attribution separately from our order-linked attribution. Never add Google and Meta claimed revenue together as if it were deduplicated store revenue. Map shared ad accounts to stores explicitly; allocation must not charge the same spend multiple times in combined reporting. Without trustworthy campaign/touchpoint links, campaign order ROAS is unavailable; platform-reported ROAS is labeled separately.

## 8. Ingestion API and CSV

Versioned /v1 endpoints cover stores, products, variants, inventory, customers, orders, transactions/payments, refunds and custom_events. Canonical resource schemas are strict JSON Schema and generate OpenAPI documentation. Proposed initial limits: 1,000 records or 5 MB per JSON batch, configurable per plan. CSV uploads stream in bounded chunks, with preview/mapping, size/row limits and per-record errors; never load an entire unbounded file into memory.

Keys are generated once, shown once, hashed at rest and scoped to tenant, optional store, source and allowed resources/actions. Rotation/revocation is audited. Key-derived identity overrides any payload tenant_id. Rate-limit keys and tenants; return retry guidance.

Idempotency keys bind tenant/key/endpoint to a payload hash; same key and body returns the original batch receipt, same key with different content returns conflict. Row upserts also use durable source identity, so duplicates remain prevented after request-idempotency retention expires. Return 202 with batch ID for asynchronous uploads and expose accepted/rejected row results. Schema-invalid rows do not mutate data. CSV downloads neutralize spreadsheet formula injection.

## 9. Semantic layer and dashboard

The semantic registry defines each metric's ID/version, formula, grain, permitted dimensions/filters, required fields, monetary/timezone policy, null rules, attribution model, freshness target and access policy. Dashboard, chat and advisory rules all call the same query service. Results include value/status, date interval, comparison, coverage, freshness, metric version and calculation trace. Missing input produces Unavailable with the missing field/source and a fix link; observed zero remains zero.

Initial definitions for approval:

- Gross revenue: merchandise sales before discounts/returns, excluding tax/shipping. Net revenue: gross less allocated discounts and merchandise refunds; refunds are booked on refund date, with order-cohort analysis offered separately.
- Orders: distinct eligible placed orders, excluding test and canceled orders under a documented status policy. AOV: net merchandise value attributed to the selected order cohort / its order count. Show this cohort basis to avoid confusing refund-date revenue with cohort AOV.
- Gross margin: net revenue minus effective sale-time COGS. Contribution margin additionally subtracts known fulfillment/shipping costs, payment fees and allocated ad spend; show cost coverage and withhold a full-margin claim if required costs are missing.
- MER: net revenue / total included ad spend; ROAS: attributed revenue / spend under the selected attribution model. Zero denominator is undefined. CAC uses newly acquired customers with stated attribution and identity coverage; CPA names its conversion event.
- LTV: realized cohort revenue/margin over an explicit observation window, not a forecast. Repeat rate and retention declare customer eligibility and observation windows.
- Inventory: current snapshot valuation with COGS coverage; days cover from a declared trailing demand window. One-of-a-kind art is treated separately from replenishable stock.
- Conversion/cart abandonment: require session/checkout denominators with matching time and source scope. Shopify order data alone cannot produce a store conversion rate.

Store and combined dashboard views include date range, prior period/year, channel/source/product filters, definitions, sources, freshness and coverage. Leap days, daylight saving, currencies, partial syncs and incomplete comparison history have explicit tests. Combined ratios are recomputed from totals, not averaged across stores.

## 10. Advisory and AI chat

Versioned deterministic rules evaluate data gaps, operational risk, marketing efficiency, growth and vertical setup after successful publication and daily. Each finding stores rule version, evidence query/result, severity, confidence/coverage, action, optional impact estimate with method, and destination link. Configuration controls thresholds and applicability; an art studio is not penalized for lacking a replenishment subscription.

Stable finding fingerprints preserve dismiss/snooze/done history. A resolved problem can recur as a new episode; dismissal is not permanent suppression of materially new critical evidence. AI may summarize verified findings, but cannot create their underlying facts. Missing inputs suppress unsupported claims such as break-even ROAS without margin data.

Provider adapter supports Anthropic initially as requested in the brief, with OpenAI/configurable providers later. The $20 allowance is an application-managed API cost allowance, not access to a consumer Plus subscription or a promise of equal question counts. Business subscription pricing is separate and undecided.

Tools: query_metric, get_advisory_findings, get_store_profile, get_sync_status, and restricted run_readonly_sql. Prefer semantic queries. SQL escape hatch accepts only parsed single SELECTs over allowlisted tenant-scoped mart views, with server-injected scope, denied external/table functions and system catalogs, bounded execution time/rows and a read-only credential. String matching is not a security boundary; keep this tool disabled until adversarial isolation tests pass.

All tools recheck tenant membership, role and store access. The model cannot choose an authoritative tenant ID. Tool content is untrusted data; no tool grants write capability. Mask PII before model submission, with explicit server-side entitlement checks for any allowed exception. Answers show date range, numbers, freshness, semantic version and an expandable calculation trace; missing data produces a concrete explanation and fix link. Return validated table/chart specifications and pin saved query definitions, not arbitrary executable HTML.

Cost controls: an atomic PostgreSQL ledger reserves worst-case call cost before dispatch, reconciles actual usage after completion, and limits concurrency, tokens, tool rounds and context. Add per-user burst limits, tenant-aware result caching, alerts at 80% and a hard application stop at the approved budget. Daily advisory summaries share the same AI budget. Track provider prices with effective dates; reserve conservatively and record provider billing adjustments. Local development uses a fake provider by default. At 50 fully used allowances, AI exposure is approximately $1,000/month, separate from infrastructure.

Store per-user conversation history, feedback and saved widgets with tenant permissions and retention. CI evaluates about 50 fixed questions per vertical against seeded expected results, plus adversarial cross-tenant prompts, absent inputs, injection attempts, chart safety and cost-cap concurrency.

## 11. Tenant isolation, privacy and operations

- Owner manages organization/billing/deletion; admin manages stores/connections/keys; analyst queries/exports/pins within policy; read-only views permitted reports. PII access is a separate entitlement rather than automatically available to every analyst.
- PostgreSQL uses forced row-level policies with a non-owner application role and transaction-local tenant context. Background tasks resolve their own trusted scope. Test connection-pool context resets.
- ClickHouse uses tenant policies/scoped credentials plus mandatory query-service scoping. Users and LLMs never receive warehouse credentials. Validate both reads and worker writes. Reserve database-per-tenant as an adapter/deployment option for larger customers.
- Cache keys include tenant, authorized store set, access policy, metric/query version and dataset generation. Never share result caches across tenants.
- Deletion workflow resolves subject IDs across raw/staging/core/marts, archives, caches and chat traces; suppresses them immediately, verifies physical deletion, and maintains a minimal non-PII audit receipt. Rebuild derived metrics where needed. Restores replay deletion tombstones before serving traffic; backups expire on a documented schedule.
- Disconnect stops scheduling and refresh, handles token revocation where supported, and executes the chosen retention policy subject to mandatory platform privacy requirements. Uninstall and privacy callbacks are idempotent.
- Structured logs include trace/tenant/connection/run identifiers, not payloads or credentials. Monitor ingestion lag, queue age, retries, dead letters, freshness, reconciliation variance, warehouse disk/memory, query latency and AI spend.
- Alert on repeated failures, stalled backfill, storage thresholds and missed backups. Provide tested restore and incident runbooks. Keep a separate staging environment or isolated test deployment before releasing schema/connector changes.

## 12. Deployment and budget options

These are engineering planning envelopes in USD/month, not vendor quotes or approved spend. Region, storage, availability, traffic and taxes change the bill. Measure actual bytes per entity/update during the pilot. 100,000 orders/month implies roughly 1.2 million orders for a full 12-month backfill, but line items, ad breakdowns, payload versions and inventory can dominate storage.

| Option | Topology | Infrastructure planning envelope | Tradeoff |
|---|---|---|---|
| Local development | Docker Compose PostgreSQL, Redis, ClickHouse and local OIDC; web/API/workers on local runtime | No AWS spend; live AI optional | Development only |
| Small controlled AWS pilot | One app/worker/Redis host, a separate ClickHouse host, encrypted PostgreSQL service or separate DB host; S3 backups, KMS and basic monitoring | $150–$300/month | Single points of failure, operator maintenance, limited concurrency |
| Lean SaaS launch | Separate app/worker capacity, managed encrypted PostgreSQL with restore support, dedicated warehouse, durable queues/outbox and monitored backups | $300–$600/month | Recommended budgeting target for launch; still requires restore/load validation and explicit downtime tolerance |
| Higher availability | Redundant app/workers, HA PostgreSQL/Redis and replicated or managed warehouse | $700–$1,500+/month | Select when uptime commitments justify it |

Recommendation: build locally, validate with the art-studio pilot, then choose the smallest measured configuration inside the lean SaaS envelope. AWS Lightsail provides a useful bundled-price baseline; EC2/RDS or managed ClickHouse may be a better deployment fit after measurement. Current bundle pricing is available at [AWS Lightsail pricing](https://aws.amazon.com/lightsail/pricing/). Do not select an unencrypted database tier just to meet a price target. Final production choice requires a region-specific bill of materials, backup/restore trial and load test before spending approval.

Production network: only HTTPS ingress is public; warehouse, PostgreSQL and Redis stay private. Use TLS, least-privilege service roles, encrypted volumes/backups, KMS, automated security updates and GitHub Actions deployment through short-lived AWS identity. Terraform describes production resources; Docker Compose remains the local/pilot execution path. Avoid a NAT-heavy topology solely by habit; calculate network costs and preserve required isolation.

Initial performance objectives to validate, not promises: Shopify webhook changes visible within five minutes at p95 under normal provider operation; polling safety net every 15 minutes; ad data refreshed every six hours with rolling corrections; common dashboard queries p95 under two seconds on warm marts. Benchmark 20 simultaneous report requests, 50 active connections and a 10x normal ingestion burst while backfill runs. Propose pilot restore targets RPO 24 hours/RTO 8 hours; production must improve and validate these or explicitly accept them before launch.

## 13. Proposed repository layout

```text
apps/
  web/                 Next.js portal
  api/                 Fastify, OAuth, ingestion, query endpoints
  worker/              Sync, transformations, rules, deletion
packages/
  auth/                OIDC and role enforcement
  contracts/           JSON Schema and OpenAPI sources
  connectors/          shopify, google-ads, meta, unsupported stubs
  destinations/        ClickHouse and shared contract
  canonical/           Entity types, identity and money rules
  verticals/           Five versioned registry definitions
  semantic/            Metric definitions and query compiler
  advisory/            Versioned deterministic rules
  ai/                  Providers, tools, budgets and evaluation
  observability/       Redaction, logs and metrics
warehouse/
  migrations/
  models/{staging,core,vertical,marts}/
infra/{compose,terraform}/
tests/{unit,integration,security,e2e,load,evals,fixtures}/
scripts/               Portable Node scripts; Git Bash-friendly commands
docs/                  Architecture, decisions, runbooks, connector checklist
```

## 14. Phases and approval gates

| Phase | Deliverable | Required review evidence |
|---|---|---|
| 1 — current | Architecture, ERD, interfaces, vertical/semantic design, budget and repo plan | User approves or revises this proposal |
| 2 | Monorepo, OIDC, organizations/roles/stores, local Compose, migrations and seeded verticals | Local bootstrap on Windows; cross-tenant access denied; schema/migration smoke checks |
| 3 | Shopify OAuth, resumable backfill, verified webhooks, polling, core/vertical mapping | 12-month accessible-history reconciliation; duplicate/out-of-order/restart tests; privacy callback tests |
| 4 | Integrations catalog, settings, freshness, history, retry/pause/disconnect | Real status/error flows; unsupported connectors visibly labeled |
| 5 | Scoped ingestion API, OpenAPI, CSV preview/import/results | Same batch replay does not duplicate; invalid rows explained; revoked key rejected |
| 6 | Google Ads and Meta plus attribution mart | Provider fixtures and authorized live smoke tests; late conversions corrected; no duplicated shared-account spend |
| 7 | Data quality, alerting, marts and semantic registry | Source reconciliation; time/currency/refund/duplicate tests; recorded metric definitions |
| 8 | Store/combined business dashboard and vertical KPIs | Seed-verified numbers, comparisons, missing-data/freshness states, accessibility checks |
| 9 | Advisory rules and action history | Deterministic evidence fixtures; missing-data findings; dismiss/snooze/recurrence tests |
| 10 | Grounded AI chat, provider adapter, charts/pins, costs and evaluations | Dashboard/chat parity; roughly 250 vertical questions; isolation/injection/budget-cap tests |

Stop after each phase for review. Production onboarding is a release gate after the agreed v1 scope, not an automatic side effect of a coding phase. Begin provider application/access preparation early so external review does not unexpectedly block connector completion.

## 15. Extension checklists and unresolved decisions

New connector: declare capabilities/scopes/grains; implement common contract; supply recorded sanitized fixtures and mappings; verify rate limits/replay/deletion; register catalog/health/freshness; document provider access requirements; pass tenant-isolation and reconciliation tests.

New vertical: add versioned schemas/mappings/units; generate reviewed extension migration; add metric prerequisites and rules; provide seed/test data; verify vertical-switch remapping and unavailable states. No connector changes should be required for already discoverable source fields.

New destination: implement capabilities/migrations/upsert/publication/deletion/query compilation; run the common conformance suite; benchmark and document tenant-isolation guarantees.

Decisions that can remain open until their phase: AWS region/data residency; precise business pricing and signup billing provider; approved production budget/uptime target; growth forecast; source API approvals; first-party attribution/FX provider; exact art-store attribute mappings; whether customers may bring their own AI keys. No credentials, customer data or live-store changes are required to approve this architecture.

Approval requested: confirm the two option-A assumptions, the recommended component stack, local-first build, art pilot, and phase gates. Phase 2 starts only after approval.
