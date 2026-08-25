# Coolify candidate and rollback runbook

Status: source preparation only. This document does not authorize or record a
Coolify, DNS, TLS, or Netlify mutation.

## Release identity

- Application: Oilgate Realty Calculators
- Repository: `oilgaterealty/oilgate-realty-calculators`
- Container port: `8080`
- Planned candidate hostname:
  `realestatecalculators-candidate.oilgaterealty.com`
- Production hostname: `realestatecalculators.oilgaterealty.com`
- Current rollback service: the existing Netlify production deployment
- Source baseline before this preparation:
  `0ea673e1970fdf3e4658f1bd31fe1c397438c8a9`
- Paid infrastructure decision: use existing Oilgate Coolify capacity; do not
  add a paid service without separate owner approval

Every candidate must be deployed from a clean, reviewed, immutable Git commit.
Record the full 40-character commit SHA and the resulting immutable image
identifier before acceptance. A branch name or successful container start is
not release provenance.

## Runtime and health contract

| Route | Success | Meaning |
| --- | --- | --- |
| `GET /live` | `200`, body `live` | The unprivileged Nginx process can answer HTTP. |
| `GET /ready` | `200` | The built `/usr/share/nginx/html/index.html` exists and can be served. Missing build output returns `503`. |
| `GET /healthz` | `200`, body `ok` | Compatibility route retained for the prior staging contract. |
| `GET /` | `200` HTML | The SPA entry point is available. |
| `GET /unknown-client-route` | `200` HTML | SPA fallback is working. |

Coolify must use `/ready` as its health-check path. Expose only the HTTPS route
through the platform proxy; do not publish a database, admin, debug, metrics,
Docker, or direct container port. Configure `on-failure` restart behavior with
at most three retries (or the platform's documented bounded equivalent) and
initial limits of 0.25 CPU and 128 MiB memory, then adjust only from observed
candidate resource evidence. If a bounded equivalent cannot be configured,
stop before deployment and record the platform limitation.

The container needs no environment variables, credentials, writable volume, or
external service connection. If a future revision introduces any of those,
stop and redo the security, state, backup, and restore classification before
deployment.

## State and backup classification

Classification: `STATELESS_STATIC`.

The tracked application is a Vite-built React SPA. Calculator inputs live only
in component memory and disappear on refresh. The source contains no backend,
database, authentication, API client, browser persistence, serverless function,
or runtime write path. Nginx serves immutable files copied into the image.

Consequences:

- No application data volume may be attached.
- Runtime-data backup and restore are `NOT_APPLICABLE` for this release.
- Git history, the committed lockfile, and the immutable built image are the
  recovery sources.
- Restore acceptance is a clean redeploy of the exact reviewed commit followed
  by the health and calculator checks below.
- Any ambiguous or newly discovered persistent state is a fail-closed blocker;
  do not deploy until its owner, backup target, retention, and restore test are
  defined.

## Candidate gates

Before creating or changing a Coolify resource:

1. Confirm the reviewed full commit SHA is still the intended candidate and
   that the repository worktree is clean.
2. Perform a read-only Coolify inventory to avoid creating a duplicate app.
3. Perform a read-only DNS check for the planned candidate hostname. If it is
   already in use or its ownership is unclear, stop; do not overwrite it.
4. Verify the Docker build, `/live`, `/ready`, `/healthz`, `/`, and SPA fallback
   locally or in an isolated candidate.
5. Record the exact source SHA, image identifier, candidate URL, protected
   configuration (expected: none), resource limits, and rollback target.
6. Prepare the Control Plane registration for Oilgate Realty scope, Coolify as
   executor, `/live` and `/ready` checks, `STATELESS_STATIC` backup status,
   candidate/owner URLs, and a sanitized status reason. Do not mark it deployed
   or healthy before live evidence exists.
7. Obtain the required independent review before source publication or live
   deployment.

Candidate acceptance requires HTTPS with a valid certificate, no mixed
content, the expected security headers, no unexpected external requests, and a
visual smoke at desktop and mobile widths. Exercise all seven calculators and
at minimum verify these deterministic examples:

- Mortgage: `$300,000`, 20% down, 7%, 30 years produces about `$1,596` monthly
  principal and interest.
- Cash-on-cash: `$50,000` invested and `$400` monthly cash flow produces
  `$4,800` annual cash flow and `9.6%` return.
- Cash-out refinance: `$300,000` value, 75% LTV, `$120,000` payoff, and `$4,500`
  closing costs produces a `$225,000` loan and `$100,500` cash out.

Production and Netlify remain untouched until the candidate passes every gate.

## Rollback

Before production DNS cutover, rollback means leaving the existing Netlify
production route unchanged and removing the failed candidate from traffic.

Immediately before any later DNS change, capture the exact current production
record type, name, value, TTL, authoritative response, source SHA, Coolify image
identifier, and Netlify health. If that snapshot is absent or ambiguous, do not
cut over.

During the rollback window:

1. Keep the existing Netlify site and its immutable deploy available.
2. On a candidate-only failure, remove candidate traffic or redeploy the last
   independently accepted Coolify image; production remains on Netlify.
3. On a post-cutover failure, restore the exact pre-cutover DNS record from the
   captured snapshot, verify authoritative and public resolution, then verify
   the Netlify `/` route and all seven calculators.
4. Preserve the failed Coolify deployment logs and identifiers in sanitized
   evidence; do not force-push or rewrite Git history to simulate rollback.

Netlify retirement is a separate mutation. It may occur only after production
HTTPS, calculator behavior, monitoring, resource stability, and rollback have
passed for the owner-approved observation window.
