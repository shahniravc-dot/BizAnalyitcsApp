# Phase 3 — Shopify connector

Status: implementation drafted locally; acceptance pending.
Shopify app/store/account configuration and all testing are deferred at the user's request.
Updated 2026-11-26.

## Implementation

| Area                                                                    | Code status                |
| ----------------------------------------------------------------------- | -------------------------- |
| Official Shopify SDK and pinned Admin API version                       | Added; API version 2026-10 |
| Canonical shop domains and callback validation                          | Added                      |
| Owner/admin, CSRF and session/organization/store binding                | Added                      |
| Expiring single-use authorization flows                                 | Added                      |
| Offline credential persistence and audit records                        | Added                      |
| Development encryption and AWS KMS envelope provider                    | Added                      |
| Authorization and task-status controls in Integrations                  | Added                      |
| Generation-bound operational webhook subscriptions                      | Added                      |
| App-level mandatory privacy receiver                                    | Added                      |
| Raw-byte HMAC, duplicate/conflict handling and secret rotation window   | Added                      |
| Transactional webhook receipts, jobs and outbox records                 | Added                      |
| Separate worker database identity and connection leases/fences          | Added                      |
| Recovery of pending/expired jobs and saved progress                     | Added                      |
| Bulk-operation recovery and resumable JSONL downloads                   | Added                      |
| Initial historical import, overlapping polling and daily reconciliation | Added                      |
| Core and vertical mappings, source versions and quarantine              | Added                      |
| Delete tombstones and suppression of redacted customer data             | Added                      |
| Uninstall credential revocation and stale-installation isolation        | Added                      |
| Customer data export, customer redaction and shop redaction             | Added                      |
| Private export downloads and failed-task retry                          | Added                      |
| Shopify app configuration template                                      | Added; real values pending |

These statuses describe source implementation. No tests, type checks, builds,
database migrations, browser checks, live Shopify calls or AWS calls were run for
these Phase 3 changes. Formatting and manual source review were performed.

The existing security-helper tests passed as part of the 35-test suite before
this implementation was expanded. That earlier result does not verify the new code.

## Data flow

1. An owner/admin selects a Commerce Hub store and supplies its canonical Shopify
   domain. The API saves a short-lived flow tied to the current application session,
   organization and store. Shopify's SDK validates the signed browser cookie and callback.
2. The API persists a tenant/connection-bound encrypted offline credential and a
   durable initialization job. Each successful authorization changes the operational
   webhook generation so earlier installation deliveries cannot deactivate the new one.
3. The worker reads actual scopes, shop currency and timezone, then registers operational
   subscriptions. Mandatory compliance subscriptions use the app-level URL in the template.
4. PostgreSQL jobs are the source of truth. The worker recovers pending work directly,
   marks outbox dispatch on claim, and uses per-connection leases and fencing.
   Warehouse writes hold the guarded database transaction lock.
5. A bulk operation is identified by its saved operation ID and named query.
   Downloads stream in bounded chunks and persist byte offsets after acknowledged writes.
6. Imports publish raw/staging/core records and optional configured vertical fields.
   Orders, line items, payments, refunds, fulfillment records, discounts, products,
   variants, product/collection links, customers, inventory, locations and collections
   have mappings. Invalid source records go to quarantine.
7. Polling overlaps the committed watermark by ten minutes. Normal polling is scheduled
   every fifteen minutes, with a daily full reconciliation. Webhook updates request
   an earlier pass. Source-created dates remain fixed for partitioned facts.
   Undated dimensions keep their first observation date.
8. Uninstall removes credentials immediately. Privacy work remains processable after
   uninstall. Customer redaction suppresses replay and removes related warehouse data.
   An encrypted deletion plan is saved before mutations and cleared on completion so interrupted deletions can resume. Raw/staging caches for that connection are cleared during redaction because their
   payloads can contain nested personal data.
9. Customer exports are encrypted, downloadable by organization owners/admins and
   expire after twenty-four hours. The scheduler removes expired exports.
   Delivery to the requesting customer remains an operator action.

## Configuration pending

All real account details remain pending. The synchronization worker defaults to
disabled through `SHOPIFY_SYNC_ENABLED=false`.

When account configuration resumes:

- Register/link the app with Shopify CLI and confirm the pilot's development-store
  status. Use `shopify.app.example.toml` for the public identifiers, callback,
  required read scopes and mandatory compliance subscriptions.
- Put the client ID and secret in the ignored local `.env`. Add approved
  `read_all_orders` to both the app configuration and `SHOPIFY_SCOPES` when available.
- Set a stable HTTPS `PUBLIC_ORIGIN`. The Shopify callback is
  `/api/shopify/callback`; the compliance receiver is `/api/webhooks/shopify`.
  Operational subscription addresses include the saved connection and generation.
- Permit the same origin's Commerce Hub sign-in callback in the identity provider.
  Setup generates that origin for a fresh local realm. Existing realm configuration
  needs to be updated separately.
- Local setup generates a private 32-byte `SHOPIFY_TOKEN_KEY`.
  Production uses `SHOPIFY_KMS_KEY_ID` and an AWS identity allowed to generate and
  decrypt data keys for that key and the tenant/connection encryption context.
- Provision the restricted `commerce_worker` identity and `DATABASE_WORKER_URL`.
  Local setup/migration supports existing Phase 2 databases. Production login
  credentials and TLS settings must be provisioned separately.
- Apply PostgreSQL migrations 002/003 and warehouse migration 002 before enabling
  the worker. They have not been applied on this computer.
- Choose merchant-approved metafield mappings using the owner/admin mapping endpoint.
  Unmapped attributes remain unavailable. Mappings can target products, variants,
  orders or customers. Personal attributes require an order/customer association
  so that privacy requests can export and erase them.
- Enable synchronization only when setup and verification are ready.

Default read scopes cover the normal sixty-day order window. The worker requests
twelve months when `read_all_orders` is actually granted. The UI records limited
history. Twelve-month reconciliation remains an acceptance requirement.

Bulk records are bounded at 4 MiB per line. Privacy exports are bounded at 16 MiB;
larger exports fail visibly for operator handling. These limits require pilot
validation before release.

## API entry points

| Method | Path                                                   | Access                                    |
| ------ | ------------------------------------------------------ | ----------------------------------------- |
| GET    | `/api/shopify/configuration`                           | Signed-in user                            |
| POST   | `/api/tenants/:tenant/stores/:store/shopify/authorize` | Owner/admin and CSRF                      |
| GET    | `/api/shopify/callback`                                | Matching signed-in session and valid flow |
| POST   | `/api/webhooks/shopify/:connection/:generation`        | Verified Shopify delivery                 |
| POST   | `/api/webhooks/shopify`                                | Verified mandatory compliance delivery    |
| POST   | `/api/tenants/:tenant/shopify/:connection/mapping`     | Owner/admin and CSRF                      |
| POST   | `/api/tenants/:tenant/shopify/jobs/:job/retry`         | Owner/admin and CSRF                      |
| GET    | `/api/tenants/:tenant/shopify/privacy/:delivery`       | Owner/admin, unexpired export             |

## Verification still pending

- TypeScript, production build and automated coverage for all new modules.
- Migration replay, old Phase 2 data, restricted-role permissions and rollback behavior.
- OAuth expiration/replay, role revocation, cross-tenant/store substitution and scopes.
- Raw-body signatures, duplicate/conflicting deliveries, stale installations and rotation.
- Subscription registration, dropped responses, bulk API fields and grouped JSONL shape.
- Interrupted downloads, expired operations, lease loss, concurrent workers and outbox recovery.
- Decimal values, immutable dates, late/deleted entities, all core mappings and all five verticals.
- Quarantine behavior and visible incomplete-history/data-quality states.
- Customer export/redaction, uninstall, shop deletion and replay suppression.
- KMS/IAM configuration and decryption behavior.
- Authorized development-store ingestion and twelve-month history reconciliation.

Phase 3 remains unverified until its acceptance checks pass.
Phase 4 and production onboarding require a later review.

## References

- https://shopify.dev/docs/apps/build/authentication-authorization/authenticate-standalone-apps
- https://shopify.dev/docs/apps/build/webhooks/verify-deliveries
- https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance
- https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries
