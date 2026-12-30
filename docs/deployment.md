# Vercel deployment

Demand PR is hosted only in the dedicated Vercel team `demandprltd-8340s-projects` under the project `demandpr`.

- Project URL: `https://demandpr.vercel.app`
- Project ID: `prj_HggbtLdbdaJcuvDu89kGscjs5AlT`
- Team ID: `team_M5iRNyEcNZHaREmgnyWgJgI1`
- Framework: Next.js
- Runtime: Node.js 22.x
- Production branch policy: merging a Rex-approved pull request into `main` triggers the controlled production workflow; pull-request previews use the separate workflow described below
- Canonical custom domain: pending stakeholder approval

## Access and secret handling

Use a Vercel Access Token scoped to the dedicated Demand PR account/team. Supply it as `DEMANDPR_VERCEL_TOKEN` from an external secret store; never commit the token, `.vercel/`, `.env.local`, or downloaded OIDC credentials.

Do not use an AI Gateway API key for deployments. Vercel REST API and CLI deployment operations require a Vercel Access Token.

### Contact delivery environment

The contact form posts only to the same-origin `/api/contact` server route. Configure the following encrypted Vercel environment values for Preview and Production; none may use the `NEXT_PUBLIC_` prefix:

- `BREVO_API_KEY`: Brevo transactional API credential.
- `BREVO_SENDER_EMAIL`: a sender verified in the Demand PR Brevo account.
- `BREVO_SENDER_NAME`: the public sender name, normally `Demand PR Ltd`.
- `DEMANDPR_CONTACT_RECIPIENT`: the internal enquiry mailbox, `customercare@demandpr.org`.

The route revalidates all fields, escapes enquiry content before HTML rendering, rejects cross-origin/oversized/fast/honeypot submissions, applies a bounded per-instance rate limit, returns no-store responses and never logs contact data, credentials or raw provider errors. The in-memory limit is defence in depth rather than a globally consistent serverless quota; add a managed distributed limiter or challenge service if abuse volume outgrows this launch profile.

Each Brevo call writes one `contact_delivery` line to the Vercel runtime log with the email (`internal` or `acknowledgement`), outcome, HTTP status and either Brevo's message ID or a fixed failure label. Check it first when enquiries stop arriving:

- `ip_not_authorised`: Brevo is blocking the server's address. Vercel's outgoing addresses change, and Brevo can switch on blocking for API keys by itself after 30 days without a new address. In Brevo, open **Settings > Security > Authorized IPs** and deactivate blocking for API keys, or give the project a static outgoing address and authorise it. Deactivating blocking means the API key alone protects the account, so rotate the key if it is ever exposed.
- `api_key_rejected`: `BREVO_API_KEY` is wrong, deleted or expired.
- `no_credits` or `account_not_active`: the Brevo account needs credits or activation.
- `sender_rejected`: `BREVO_SENDER_EMAIL` or its domain is not verified in that Brevo account.
- `rejected`: Brevo refused the request for another reason; use the HTTP status and Brevo's own logs.
- `rate_limited`, `provider_unavailable`, `timeout` or `network_error`: usually temporary. After a timeout, check Brevo's logs, because it may still have accepted the email.

An `accepted` line means Brevo took the message, not that it reached an inbox. Look up its message ID in Brevo's transactional logs to confirm delivery.

The acknowledgement is only sent once Brevo has accepted the internal notification. If only the acknowledgement fails, the visitor is told that the enquiry was sent without a confirmation email, so they do not submit it twice.

After changing contact delivery configuration, submit a controlled test enquiry and verify both Brevo provider acceptances: the internal notification and the user acknowledgement. Do not print the API key, request body, personal data or raw provider response in deployment logs or CI.

## Deployment safety

`SITE_INDEXABLE=false` is configured for development, preview, and production. Keep it false until all launch dependencies are approved, including the canonical domain, contact destination, official contact details, legal-page destinations, final content fact-check, and publication approval.

Do not set `SITE_INDEXABLE=true` until `NEXT_PUBLIC_SITE_URL` is configured as the approved HTTPS production origin. The application fails closed when production indexing is enabled without that origin.

## Manual deployment

Use the tested Vercel CLI version `55.0.0`. From a fresh checkout, explicitly link and verify the existing dedicated project before deploying; `--scope` alone does not select the project.

```bash
npx vercel@55.0.0 link \
  --yes \
  --project demandpr \
  --scope demandprltd-8340s-projects \
  --token "$DEMANDPR_VERCEL_TOKEN"

node -e '
  const project = require("./.vercel/project.json");
  if (
    project.projectId !== "prj_HggbtLdbdaJcuvDu89kGscjs5AlT" ||
    project.orgId !== "team_M5iRNyEcNZHaREmgnyWgJgI1"
  ) process.exit(1);
'
```

Deploy only committed source from a clean tree. Until the GitHub connection is enabled, use an exact Git archive so an unrelated Git author/team-membership check cannot block an otherwise authorised CLI deployment:

```bash
test -z "$(git status --porcelain)"
DEPLOY_COMMIT="$(git rev-parse HEAD)"
DEPLOY_DIR="$(mktemp -d)"
trap 'rm -rf "$DEPLOY_DIR"' EXIT

git archive "$DEPLOY_COMMIT" | tar -x -C "$DEPLOY_DIR"
mkdir -p "$DEPLOY_DIR/.vercel"
cp .vercel/project.json "$DEPLOY_DIR/.vercel/project.json"

npx vercel@55.0.0 deploy \
  --yes \
  --cwd "$DEPLOY_DIR" \
  --scope demandprltd-8340s-projects \
  --token "$DEMANDPR_VERCEL_TOKEN"

printf 'Deployed commit: %s\n' "$DEPLOY_COMMIT"
```

A manual production deployment additionally requires Rex's recorded approval, a clean `main` checkout at the approved merged commit, and the explicit `--prod` flag. Merging an approved pull request into `main` is the production authorization for that exact merged commit; do not issue a separate manual deployment unless recovering or retrying that same current `main` commit. Verify the deployment URL, `/robots.txt`, `/sitemap.xml`, response security headers, browser console, and responsive layout after every production-facing deployment.

## Automatic production deployment

Every push to `main`, including an approved pull-request merge, triggers `.github/workflows/vercel-production.yml`. The workflow checks out the exact merged commit from `github.sha`, verifies a clean source tree, runs the security audit plus complete checkpoint gate, verifies the dedicated Demand PR Vercel team/project IDs, pulls production settings, builds a prebuilt production artifact and deploys it with `--prod`. A failed gate prevents promotion.

Production runs share one concurrency group and cancel superseded work. Immediately before promotion, the workflow fetches `origin/main` and refuses to deploy when `main` has advanced beyond the run's exact SHA. This prevents an older, slower build from replacing a newer merge. Git author metadata is removed only from the ephemeral runner artifact, preserving the controlled workaround for Vercel's unstable author-membership gate.

After promotion, the workflow verifies that `https://demandpr.vercel.app` responds successfully and retains the required `X-Robots-Tag: noindex` guard. A failed or cancelled run does not authorize deploying a different commit: recover by rerunning the workflow only after confirming the target is still the current `main` SHA.

## Pull-request preview automation

Vercel's native Git-triggered deployment can block a valid commit before build when its contributor-access gate no longer recognizes the Git author as a Vercel team member. Demand PR therefore uses `.github/workflows/vercel-preview.yml` as the authoritative PR-preview path for same-repository, non-draft, non-Dependabot pull requests.

The workflow:

1. checks out the exact pull-request head SHA;
2. uses the dedicated encrypted `DEMANDPR_VERCEL_TOKEN` GitHub Actions secret;
3. pins Vercel CLI `55.0.0` and verifies the exact Demand PR team/project IDs;
4. builds the preview while the exact Git head is still available, then removes `.git` only in the ephemeral runner so Vercel cannot reapply its unstable author-membership gate to the authorized prebuilt artifact;
5. deploys the verified prebuilt output without `--prod` and publishes the resulting `demandpr-*.vercel.app` URL in the GitHub Actions job summary.

The repository secret must contain only the dedicated Demand PR Vercel access token. Fork and Dependabot pull requests intentionally do not receive it. Preview automation never promotes production; production is owned by the exact-`main` workflow above after Rex approves and merges a pull request.

The native Vercel Git integration is disabled through `vercel.json` (`git.deploymentEnabled: false`) so it cannot emit a second blocked deployment beside the controlled workflow. The authoritative preview readiness signal is the **Vercel Preview** GitHub Actions workflow plus a verified Ready deployment for the exact PR head.

## GitHub integration

The dedicated Vercel project remains connected to `Rexdomine/DemandPR` for deployment metadata. PR preview execution is intentionally owned by the controlled GitHub Actions workflow above rather than relying on Vercel's Git-author membership inference.
