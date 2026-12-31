> Replaced on December 31, 2026. The site is on Cloudflare now. Merged to `main` means live: `.github/workflows/publish-site.yml` tests, builds and publishes to Cloudflare, checks the live site, and puts the earlier version back if the check fails. Do not upload by hand. Settings: `publish.config.json`. Guide, undo and the PC backup: `oilgate-mcp/site-publisher/README.md`.

# GitHub Pages Deployment

Status: current production deployment path for Oilgate Realty Calculators.

## Source and build

- Repository: `oilgaterealty/oilgate-realty-calculators`
- Branch: `main`
- Workflow: `.github/workflows/pages.yml`
- Build output: `dist/`
- Project Pages URL: `https://oilgaterealty.github.io/oilgate-realty-calculators/`
- Production hostname: `realestatecalculators.oilgaterealty.com`
- `vite.config.ts` uses a relative base so the same build works at the GitHub
  project path and at the custom-domain root.

## Custom domain and certificate

The Pages custom domain is `realestatecalculators.oilgaterealty.com`. Its DNS
record must be a CNAME to `oilgaterealty.github.io` with Cloudflare proxying
disabled while GitHub provisions the certificate. Verify the authoritative
answer before expecting issuance. Once GitHub Pages reports the certificate as
ready, set `https_enforced` to `true` through the GitHub Pages API and verify an
HTTPS request to the custom hostname.

Before each DNS change, save the current DNS record JSON snapshot under
`C:\Users\vtae4\OilgateLocalTools\dns-snapshots\`.

## Rollback and legacy hosting

Netlify is retained as an inactive historical deployment and is not a rollback
target. If the Pages route fails, restore the pre-cutover DNS record from the
recorded snapshot and investigate before changing the route again. Do not
delete the Netlify project as part of this move.
