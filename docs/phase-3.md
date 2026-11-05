# Phase 3 — Shopify connector

Status: started, not complete. Phase 2 remains the last completed phase.

## First implementation

- Canonical Shopify hostname validation to restrict outbound destinations.
- Raw-byte webhook HMAC verification with constant-time signature comparison.
- Local AES-256-GCM credential envelopes bound to tenant and connection identity.
- Tests for payload tampering, invalid hosts, cross-tenant credential substitution,
  wrong keys and modified ciphertext.

These modules are not wired into public routes or the worker yet. No live Shopify
connection is enabled, no tokens have been requested and no store data imported.
Production encryption still requires a KMS-backed provider.

Verification on November 4, 2026: `npm run check` passed and `npm test` passed
all 35 tests across four files. This verifies the first modules, not live Shopify
authorization, ingestion, or the remaining Phase 3 acceptance criteria.

## Remaining phase scope

1. Register/configure the Shopify app with the official CLI and a development store.
2. Add session/organization/store-bound, expiring single-use OAuth flows using an
   official Shopify authentication library; persist encrypted offline credentials.
3. Persist verified webhook receipts and durable jobs before acknowledging delivery,
   including mandatory privacy topics, uninstall and deletion handling.
4. Add bulk-operation backfill, saved operation IDs/download checkpoints, fenced
   workers, outbox recovery, cost-aware retries and overlapping incremental polling.
5. Map core entities and vertical attributes, quarantine invalid records and preserve
   immutable source creation dates and deterministic source versions.
6. Verify duplicate/out-of-order/restart/privacy behavior and reconcile twelve
   months of accessible pilot history. Missing history permissions must be visible.

## Live-test prerequisites

- Pilot's canonical `.myshopify.com` domain and confirmation of development-store status.
- Registered app credentials stored privately, with a stable HTTPS callback/webhook URL.
- Approved read scopes, including `read_all_orders` for history beyond the default
  order-access window and any required protected customer data access.

## References

- https://shopify.dev/docs/apps/build/webhooks/verify-deliveries
- https://shopify.dev/docs/apps/build/authentication-authorization
- https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries

Stop for review when Phase 3 acceptance evidence is complete; do not begin Phase 4
or production onboarding as a side effect.
