# Phase 2 review

Status: implemented. Current checks, tests and production build pass; Docker-backed acceptance checks await a passing CI run.
Phase 3 security helpers have started; see [Phase 3 progress](phase-3.md). Review updated 2026-11-19.

## Delivered scope

- TypeScript monorepo: Next.js/Tailwind portal, Fastify API, BullMQ health worker.
- OIDC code sign-in with PKCE, state/nonce, verified email, opaque sessions,
  logout and CSRF checks.
- Organizations, four membership roles, store creation/listing with currency and
  timezone validation. Owner/admin write access; analyst/read-only view access.
- Forced PostgreSQL RLS derived from a valid session, separate runtime/auth roles.
- Docker Compose PostgreSQL, Redis, ClickHouse and Keycloak with health checks,
  loopback ports, persistent storage and generated local credentials.
- Checksum migrations for operational state and warehouse raw/staging/core/vertical
  tables, with deduplicated current-state views.
- Two sample organizations and five vertical sample stores; local-only seed data.
- Automated security, validation and database tests, plus a real-service/browser
  CI path.

## Phase boundaries

The worker runs platform health checks only. Jobs/outbox/checkpoint tables are
present; source orchestration starts in Phase 3. Member invitations and role
editing are not exposed. Live connectors, commerce metrics, advisory and AI remain
later phases. Changing vertical does not yet trigger historical remapping.

No unscoped warehouse access is exposed through the API. Tenant-aware warehouse
query credentials/policies remain mandatory before reporting is added.

## Review walkthrough

1. Sign in as the pilot sample account and see five sample vertical stores.
2. Add an art studio with its timezone and currency.
3. Sign out and verify that the session is invalidated.
4. Sign in as the other sample account; the first business's stores are absent.
5. Create an organization, then add its first store.
6. Run real-service and browser checks on a Docker-enabled machine.

## Historical verification record

Recorded in the original Phase 2 review:

- `npm run check`: backend and frontend TypeScript passed.
- `npm test`: 31 tests passed, including 14 actual PostgreSQL-engine security tests
  using PGlite, 12 API authentication/authorization tests and five contract/manifest
  checks. PGlite runs PostgreSQL semantics; it is not a claim that the Docker
  PostgreSQL service has been exercised.
- `npm run build`: Next.js production compilation and backend compilation passed.
- Dependency installation audit after upgrading the test runner: zero reported
  vulnerabilities.
- Browser inspection: unauthenticated workspace renders at desktop and 390px
  mobile width, with an explicit unavailable-services state and no horizontal
  overflow observed. Backend starts and exposes its liveness route.
- `.env` and the generated identity realm are ignored by Git.

Additional verification recorded after Docker installation:

- Docker Desktop 4.93.0 and WSL 3.0.1 are installed; all four containers are healthy.
- PostgreSQL and ClickHouse migrations succeeded; migration and seed replay both
  succeeded without duplicating the sample stores.
- `npm run test:services` passed PostgreSQL restricted-role and fail-closed scope,
  Redis connectivity, ClickHouse schema, duplicate/late-version/tenant-predicate/
  tombstone behavior, and OIDC discovery checks.
- The compiled background worker completed its scheduled health job successfully.
- `npm run test:e2e` passed real Keycloak sign-in, sample-store visibility,
  cross-tenant access rejection, store creation, logout, and session invalidation.
  Browser testing found and resolved a shared development port and a malformed
  empty sign-out request. Test-created stores remain in the local sample workspace.

## Current checkout verification — 2026-11-19

- `npm run check` passed.
- `npm test` passed all 35 tests across four files, including the Phase 3 security helpers.
- `npm run build` passed frontend and backend production compilation.
- The web preview returned HTTP 200 from `http://localhost:3000`.
- Docker-dependent migration, seed, service and OIDC browser checks remain pending
  on this computer because firmware virtualization is disabled.
- [GitHub Actions run 41972827677](https://github.com/shahniravc-dot/BizAnalyitcsApp/actions/runs/41972827677)
  passed checks, tests and build, then failed at `npm run infra:up`. Subsequent
  migration, seed, service and browser checks were skipped. The job log confirms
  `commerce-hub-keycloak-1` exited with code 1 while Redis became healthy. That run
  did not capture Keycloak container logs, so the underlying exit reason remains
  unconfirmed. The realm-file permission mismatch is a verified startup defect
  addressed by the local workflow change below.
- CI now assigns the private generated realm import to Keycloak's container UID
  before starting services. This corrects a Linux permission mismatch between the
  runner-owned mode-0600 file and Keycloak UID 1000. Startup failures now print
  container status and recent Keycloak logs. These workflow changes await a new CI run.

One tool-environment limitation was isolated: the restricted Windows execution
account could not resolve its user profile through the TypeScript development
loader. The same loader succeeded under the normal Windows user account, and
the compiled API starts normally. This does not require a source-code workaround.

Phase 2 acceptance still requires a passing CI run and review of the Docker-backed checks.
These development checks do not constitute approval for production deployment.
