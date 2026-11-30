# Commerce Hub · BizAnalyitcsApp

A multi-tenant commerce data workspace. Phase 2 provides OIDC sign-in,
organizations, enforced roles, store onboarding, local infrastructure, versioned
PostgreSQL/ClickHouse migrations and five sample vertical stores.

**Shopify source is unverified, and analytics remains a later phase.** Upcoming
features are labeled, and no fabricated revenue is shown. See the
[approved architecture](docs/architecture.md) and [Phase 2 review](docs/phase-2.md).

Phase 3 source now includes Shopify authorization, webhook receipt handling,
background synchronization, mappings, privacy handling and credential encryption.
The new implementation is untested, the worker defaults to disabled, and real
Shopify account configuration is pending. See the
[Phase 3 progress record](docs/phase-3.md) for implementation and acceptance status.

## Local development on Windows / Git Bash

Requirements: **Node.js 24 LTS**, npm, Git, and **Docker Desktop with Linux containers**.
Allow roughly 6–8 GB of available memory for local services. Web/API/worker processes
run on the host; PostgreSQL, Redis, ClickHouse and Keycloak run in containers.

```bash
npm ci
npm run setup
npm run infra:up
npm run db:migrate
npm run db:seed
npm run dev
```

Open **http://localhost:3000** (use `localhost`, not `127.0.0.1`, for browser sign-in).

For a later review session after restarting Windows, run
`powershell.exe -NoProfile -File scripts/start-local.ps1` from this folder.
It starts Docker, checks the services, and launches the built portal and API in
the background. Keep Docker Desktop running while using the portal. This command
does not rebuild an existing production build; use `npm run build` after code changes.
Background application logs are in `.local/logs`.

Choose **Sign in or create an account**. Local sample accounts:

| Account              | Workspace                                    |
| -------------------- | -------------------------------------------- |
| `pilot@example.test` | Five sample stores, including Atelier Studio |
| `other@example.test` | Separate business used to verify isolation   |

Both passwords are the generated `SEED_USER_PASSWORD` in local `.env`. Never commit
or share that file. No sample identity is an authentication bypass in the app.

`setup` is repeatable, preserving `.env` and generating a private Keycloak realm
import in `.local/`. Local Keycloak treats new accounts as unverified until an admin
verifies their email; SMTP is not configured. To test new signup locally, visit
http://localhost:8080/admin, sign in as `local-admin` with `KEYCLOAK_ADMIN_PASSWORD`,
and mark the new user's email verified in the commerce realm. Production must use
genuine email verification through the identity provider.

Stop services with `npm run infra:stop`; this preserves their volumes. Do not remove
volumes for routine startup errors. Credentials and realm imports initialize fresh
volumes only: changing `.env` does not rotate credentials inside existing services.

## Commands

| Command                 | Purpose                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `npm run dev`           | Portal, API and worker together; Ctrl+C stops the group                               |
| `npm run dev:web`       | Portal shell only                                                                     |
| `npm run check`         | Backend/frontend TypeScript validation                                                |
| `npm test`              | API/validation and actual PostgreSQL-engine RLS tests via PGlite                      |
| `npm run test:services` | Running PostgreSQL/Redis/ClickHouse/OIDC checks                                       |
| `npm run test:e2e`      | Real OIDC browser onboarding; requires services and `npx playwright install chromium` |
| `npm run build`         | Next.js production build and compiled API/worker                                      |
| `npm run infra:status`  | Container health                                                                      |
| `npm run format:check`  | Source formatting                                                                     |

In PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`. No global package
manager or Unix-only helper utilities are required on the host.

## Security boundaries

- OIDC authorization code + PKCE, state, nonce and browser-bound expiring flows.
- Opaque sessions hashed at rest, HTTP-only SameSite cookies, origin + CSRF checks.
  Identity is issuer + subject, never automatic linking by email.
- Distinct runtime and migration roles; forced PostgreSQL RLS validates session,
  tenant and write permissions. No role editing or invitations are exposed yet.
- Public signup creates a fresh organization; it grants no access to existing ones.
- Local ports are loopback-bound. Seeds and logs contain no live business data.
- No customer-facing ClickHouse query route exists in Phase 2. Local administrator
  access is for migrations/health only; restricted query users, row policies and
  semantic authorization are required before analytics launch.

The Compose stack is **not a production deployment**. AWS provisioning, TLS,
managed identity, restore drills and operational hardening remain release gates.

## Repository

```text
apps/web                  Next.js workspace portal
apps/api                  Fastify API and OIDC flow
apps/worker               Redis-backed health worker
packages/contracts        Store schemas and role rules
packages/database         PostgreSQL repository, RLS and migrations
packages/config           Environment validation and production guards
packages/verticals        Five JSON Schema definitions
warehouse/migrations      Raw, staging, core and vertical ClickHouse schema
infra/compose             Local services and identity provider
scripts                   Setup, migration, seed and service checks
tests                     Unit, PostgreSQL security and browser checks
```

## Migrations and deployment

Run from the repository root. PostgreSQL migrations are transactional and guarded
by an advisory lock. Checksums reject changes to applied migrations. Warehouse
statements are individually repeatable and recorded only after all succeed; the
same PostgreSQL lock serializes both. Add new migrations rather than regenerating
already-applied SQL. Source creation dates must stay immutable across replacement
rows so monthly partitions do not split versions of an entity.

Production runtime must not receive `DATABASE_ADMIN_URL`; migrations use a separate
job/identity. Use separate restricted ClickHouse runtime and migration credentials.

GitHub Actions runs real Docker services and browser checks after unit tests.
The existence of the workflow does not mean it has run successfully: inspect its
actual results before releasing.
