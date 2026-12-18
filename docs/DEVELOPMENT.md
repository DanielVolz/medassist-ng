# Development

### Shoutrrr bridge
Docker builds the static bridge with Go 1.27.3 for AMD64/ARM64; no sidecar is needed. For local backend development, run `cd backend/tools/shoutrrr && go test -race ./... && CGO_ENABLED=0 go build -trimpath -o /tmp/medassist-shoutrrr .`, then set `SHOUTRRR_BINARY_PATH=/tmp/medassist-shoutrrr` for the backend process. A missing bridge produces an actionable error; there is no fallback. Tests use fictional credentials and injected loopback echo dialing only; never test against real notification destinations. URL/title/message go through stdin, never argv or environment.

The Docker development stack builds the `development` target of the backend
Dockerfile, which includes the same bridge and system CA certificates.
After changing the bridge, rebuild it with
`docker compose -p medassist-dev -f docker-compose.dev.yml build backend-dev`.
The native ntfy and email paths do not require the bridge.

## Start the Development Stack

```bash
docker compose -p medassist-dev -f docker-compose.dev.yml up
```

## Open the Local UI Sandbox

From the repository root, run:

```bash
npm run dev:ui
```

Once the API and Vite checks pass, the launcher prints a clickable
`http://127.0.0.1:5176/dashboard` URL by default for VS Code's integrated browser. It does
not open a system browser. The sandbox builds `shared/`, starts its own backend
on `127.0.0.1:5177`, and proxies the frontend on port `5176` to that
backend. If either fixed port is busy, startup fails rather than reusing or
changing another app.

This is an explicitly local, unauthenticated demo using the application's
existing anonymous identity. It is **not** a way to test registration,
passwords, sessions, SSO, or other authenticated flows. The launcher passes a
minimal backend environment and keeps the database and images under ignored
`.ui-dev/data/`. Backend dotenv loading remains disabled. For the optional
Settings test-email action only, the launcher parses the repository-root
`.env` and forwards only `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`,
`SMTP_TOKEN`, `SMTP_FROM`, and `SMTP_SECURE`. It never forwards
default email recipients, Shoutrrr/ntfy targets, auth values,
or database settings from that file or the parent environment. Startup reports
which SMTP keys are available, never their values. If `.env` is absent, the
sandbox retains its existing isolated environment.

For dose-action links, the launcher separately reads only the hostname of root
`.env`'s `PUBLIC_APP_URL`. All DNS answers must identify the same private IPv4
address assigned to a non-internal local interface. Only then does it construct
`http://<hostname>:5176/`, discarding the production scheme, port, path, query,
and fragment. This sandbox-only URL reaches both backend and Vite; CORS includes
its exact origin plus `http://127.0.0.1:5176`, and Vite allows the hostname.
The frontend binds only the validated private address, never all interfaces;
the backend remains loopback-only. This exposes the anonymous demo to that LAN,
so use a trusted network. Missing, malformed, credential-bearing, unresolvable,
public, or non-local URLs leave the sandbox loopback-only without an action URL.
Startup reports that fallback without printing the source URL or credentials.

Non-production backends, including this HTTP sandbox, omit Helmet's CSP
`upgrade-insecure-requests` directive and `Strict-Transport-Security` (HSTS)
header so notification-action form POSTs are not upgraded from HTTP to HTTPS
by these response headers. All other Helmet defaults remain enabled.
Production (`NODE_ENV=production`) keeps Helmet's unchanged default configuration,
including both HTTPS protections. This does not clear HSTS already cached by a
browser or inherited from a parent domain.

Sandbox schedulers remain disabled and startup does not send notifications.
The test-email and test-push actions require a destination to be deliberately
entered in the sandbox UI; no production recipient or push URL is populated.
Those actions can contact external services when explicitly used, so treat the
SMTP credentials as live credentials and enter only an intended test
destination. No production auth or database is used. Sample records use fictitious names and do not rely on external
images or catalog lookups.

Do not resend reminders until the restarted sandbox URL is reachable from the
intended device and mocked scheduler/renderer checks pass. Generic Settings
test-email/test-push messages are not proof of dose actions: a later explicitly
authorized resend must use the actual intake-reminder flow with one dose per
action context, and ntfy payloads must contain `Take`, `Skip`, and `View` actions
pointing only to port 5176. Do not enable background schedulers or use product
test endpoints for this validation. Opening a `Respond` link is read-only;
`Take`/`Skip` change sandbox dose state and require deliberate authorization.
Demo labels are intentionally playful (for example, "Sneezus Interruptus Deluxe"
for "Professor Wobble McNoodle"); they are fictional UI fixtures, not medical advice.

The initial sample records are created once. Subsequent starts retain the
sandbox database and UI edits. An incomplete first seed stops with an error
instead of silently reseeding data. Stop both owned processes with Ctrl+C
before starting another copy. If startup reports an existing launcher lock
after a crash, first confirm no sandbox process is running; only then remove
the stale `.ui-dev/launcher.lock`.

Sandbox tooling lives in `tools/ui-sandbox/`: `index.mjs` is the launcher,
`seed.mjs` defines the first-run fixtures, and `assets/` contains the bundled
original CC0 medication illustrations. Every seeded medication receives an
illustration, and seeded stock stays within package capacity with enough supply
that no medication starts as critical or empty. Verify fixture changes with:

```bash
npm --prefix frontend exec vitest run src/test/dev-ui-seed.test.ts
npm run test:dev-ui
```

`npm run test:dev-ui` needs free ports 5176 and 5177, so stop a running sandbox
first.

### Opt-in OIDC Sandbox

The anonymous `npm run dev:ui` command above is unchanged. For an isolated,
authenticated sandbox, explicitly choose:

```bash
npm run dev:ui:oidc
```

Open **`http://localhost:5176/dashboard`** (not the anonymous sandbox's
`127.0.0.1` URL). The exact callback URI is:

```text
http://localhost:5176/api/auth/oidc/callback
```

The launcher finds the original/primary worktree using `git worktree list`
(the first worktree), then reads its root `.env` locally. In a linked worktree,
this is deliberately **not** the linked worktree's `.env`. It parses only
`OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, and the explicit SMTP
allowlist: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`,
`SMTP_SECURE` (not `SMTP_TOKEN`). The three OIDC settings are required;
SMTP settings are optional. Selected settings use single-line dotenv assignments
(quoted values are supported); empty SMTP settings are not forwarded.
The issuer must be an HTTPS URL without embedded credentials. Missing or invalid
configuration fails before any service starts, reporting key names, never values.
The file is neither sourced nor copied, and variable expansion is not performed.
Only allowlisted lines are parsed, not the entire file into `process.env`.
No notification destinations, production JWT/cookie/API secrets, database
settings, optional OIDC settings, or LAN/public URL configuration are imported
from either `.env` or the invoking shell. The original `PUBLIC_APP_URL`
assignment is never selected or parsed; SMTP values are never logged.

After extraction, the launcher forces `AUTH_ENABLED=true`, `OIDC_ENABLED=true`,
`FORM_LOGIN_ENABLED=true`, `REGISTRATION_ENABLED=true`,
`OIDC_REDIRECT_URI=http://localhost:5176/api/auth/oidc/callback`, and
`CORS_ORIGINS=http://localhost:5176`. It also forces
`PUBLIC_APP_URL=http://localhost:5176/`, overriding any invoking-shell URL so
recovery links remain loopback-local. Backend dotenv loading remains disabled.
Both services bind only to `127.0.0.1`, on the same fixed ports 5176/5177.
OIDC mode never uses the anonymous mode's optional LAN binding.
It shares the launcher lock with anonymous mode, so the two cannot run together.
If another instance is running, leave it alone; arrange an intentional mode
switch separately rather than restarting or removing its lock.

OIDC mode stores its database and images only in ignored `.ui-dev/oidc-data/`;
it never seeds anonymous medication/person/image fixtures or writes the anonymous
seed marker. Schedulers remain disabled. Local JWT, refresh, and cookie secrets
are generated afresh in memory for each launch, not imported or written to disk:
restarting invalidates sandbox sessions and API keys. Local username/password login
and registration remain available alongside Pocket ID, including when users already
exist. This opt-in, loopback-only override does not change anonymous `dev:ui`,
production defaults, `.env`, or existing accounts. This mode does not change
production authentication or the identity provider's client configuration.
Only fictional test data should be entered. A successful live login also requires
the identity provider to already accept the exact callback URI above; the launcher
does not modify Pocket ID or any external client configuration.

For a new local account, use **Create account** on the login screen; the UI
registers and then signs in automatically. For API clients, registration uses
`POST /api/auth/register` with JSON fields `username`, `email`, and `password`;
the registration endpoint returns `201` without signing in. Then
`POST /api/auth/login` with `username`, `password`, and optional boolean
`rememberMe` establishes browser cookies. Use the same `http://localhost:5176`
origin for both. Usernames are 3–50 letters, digits, underscores or hyphens;
email must be valid (at most 255 characters), and passwords must be 8–128 characters.
Existing login/register limits remain five requests per 15 minutes. Local registration creates a
separate local identity, not a password for or a link to a Pocket ID account.
Do not reset data or recreate an existing test user. Leave an already-running
sandbox untouched; launcher changes take effect only on a later intentional restart.

**Missing Forgot password:** the login link follows the server's
`passwordResetEnabled` gate: auth and form login must be enabled, the public URL
must be safe, and SMTP host, user, and sender must be configured. Previously,
OIDC mode supplied neither SMTP nor a public URL. With the allowlist above and
the forced local URL, the existing gate can enable recovery for **local accounts
only**; Pocket ID/OIDC accounts remain barred server-side from both requesting
recovery and consuming reset tokens, including legacy accounts with stored hashes.
Use the identity provider for those accounts.

SMTP credentials may be live. Startup and the configuration checks send no email;
submitting a local recovery request can send one. Do not submit recovery/test-email
actions, edit account emails, or replace an existing `.invalid` recipient merely
to validate configuration. Delivery testing requires separate authorization for an
intended recipient; no recipient change is part of this setup.

The focused configuration checks below never start services, bind ports, contact
the provider, or read the real `.env`; fixtures are disposable:

```bash
npm run test:dev-ui:config
```

To run the pre-existing non-binding launcher checks as well, without running the
two occupied-port integration tests:

```bash
node --test --test-name-pattern='sandbox network|sandbox backend environment|direct backend entry|the UI Vite server' tools/ui-sandbox/launcher.test.mjs
```

### README Demo Media

README screenshots in `docs/screenshots/` and the auto-playing demo
`docs/gifs/MedAssist-demo.gif` are captured from the UI sandbox, never from real
data. Record read-only browser sessions only: do not submit forms or change
data. GitHub does not autoplay repository videos in a README, so convert the
recording to a looping GIF, for example:

```bash
ffmpeg -i demo.webm -filter_complex '[0:v]fps=20,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle' -loop 0 docs/gifs/MedAssist-demo.gif
```

If you changed `docker-compose.dev.yml`, added new bind mounts, or introduced a new local package like `shared/`, do not rely on `docker compose restart` alone. Restarting reuses the old containers and does not apply mount changes. Recreate the development services instead:

```bash
docker compose -p medassist-dev -f docker-compose.dev.yml up -d --force-recreate backend-dev frontend-dev
```

## Start the Medtest Domain Overlay

If you want the local dev stack to be reachable through `https://medtest.danielvolz.org`, start the stack with the medtest overlay as well. That overlay adds the required Caddy labels, joins the `caddy-proxy` network, and sets the frontend host/HMR values for the public domain.

```bash
docker compose -p medassist-dev -f docker-compose.dev.yml -f docker-compose.medtest-dev.yml up -d backend-dev frontend-dev
```

If you need to recreate the stack for medtest after config changes, use both files during recreation too:

```bash
docker compose -p medassist-dev -f docker-compose.dev.yml -f docker-compose.medtest-dev.yml up -d --force-recreate backend-dev frontend-dev
```

## Service Endpoints

- Frontend: `http://localhost:5173`
- Backend: `http://localhost:3000`
- API docs UI: `http://localhost:3000/docs` when docs are enabled
- OpenAPI JSON: `http://localhost:3000/docs/json` when docs are enabled
- Docs are open in no-auth local development; authenticated setups protect docs by default unless `DOCS_AUTH_REQUIRED=false` is set.

## Local Production-Build Preview

With the backend running separately on port `3000`:

```bash
npm --prefix frontend run build
npm --prefix frontend run preview
```

Preview serves `http://localhost:4174`; development stays on `http://localhost:5173`.
Both use strict port checking and proxy `/api/*` to the backend (`BACKEND_URL`
overrides the target). Preview fails if port `4174` is occupied. The backend's
default CORS allowlist includes both origins; a copied `.env.example` explicitly
allows only `4174`, so include `5173` when using the dev server too.

## Playwright Runtime Isolation

Local Playwright runs start their own backend and frontend servers instead of reusing the always-on development stack:

- Frontend: `http://localhost:4174`
- Backend: `http://localhost:4175`
- Backend data: `frontend/test-results/e2e-data`

This keeps `npm --prefix frontend run test:e2e` from colliding with the Docker dev stack on `3000`/`5173` or mutating the normal local SQLite data. Override these defaults with `PLAYWRIGHT_BASE_URL`, `PLAYWRIGHT_API_BASE_URL`, `PLAYWRIGHT_FRONTEND_PORT`, or `PLAYWRIGHT_DATA_DIR` when an E2E run must target a specific external server.

The Chromium core project retains a trace on failure even with zero retries.
Traces can contain disposable test credentials and request data; treat them as
sensitive debugging artifacts, not sanitized logs.

## Playwright CI Selection

The PR test workflow triggers for every changed path so an unknown root-level
file cannot bypass the E2E selector. Existing backend/frontend lint, type,
unit, and build gates still use job-level path filters. After those gates pass,
`.github/workflows/e2e.yml` selects groups from the complete PR diff
(`base...head`), not just the latest commit. This is deterministic path scoping,
not semantic risk inference; deleted and renamed paths are included.

Examples: dashboard layout selects core-b plus planning data; changes to the
shared data table select all groups because it is used across product screens.
Medication backend changes select both core shards plus medication and planning
data because CRUD behavior is exercised by dashboard/planner/export/sharing
flows;
planner/schedule changes select both core shards plus planning data; editor,
modal-history, and editor-style changes select both core shards, medication
data, and authenticated editor UI. Shared contracts, auth, schema,
dependencies, build/workflow configuration, and unknown paths select all
groups. Documentation-only changes select none, with an explicit aggregate
skip.

Groups are `core-a`, `core-b`, `medication-data`, `planning-data`, `ui`, and
`performance`. `.github/scripts/select-e2e.mjs` owns the spec inventory, and the
runner consumes that same list. Inventory tests reject missing/stale mappings;
unknown paths select the full suite.
Validate selector changes with:

```bash
node --test .github/scripts/select-e2e.test.mjs
```

Run `E2E Tests` manually from Actions on `main` and choose `full` or a
comma-separated group list. Manual and scheduled runs check out the trusted
default branch; pull-request runs check out the exact PR commit. The summary
prints the target SHA and selected groups. `full` includes every spec and
performance. A complete scheduled run, including performance, runs weekly on
Sunday at 03:23 UTC. Runtime savings have not yet been measured on GitHub.

`npm --prefix frontend run test:e2e:all` owns its server URLs and runs Chromium core and data tests together, then runs Firefox and WebKit in separate Playwright processes. Each browser batch receives fresh backend data, an isolated authentication-state file, and temporary result output, so sensitive authentication route limits do not accumulate across browsers and existing report/results directories are not cleared. Successful runs remove their temporary workspace; failed runs print and retain its path for diagnostics. Use the direct Playwright CLI when targeting an externally managed server.

## Workspace MCP Servers

Repository MCP connections are defined in `.mcp.json`. Start MCP-capable editors
from the repository workspace so the configured `scripts/` launchers resolve.
The GitHub launcher requires authenticated `gh` CLI access and Docker; it reads
the credential through `gh auth token` and starts the pinned official server.
The SQLite launcher uses `data/medassist-ng.db` by default, creates a temporary
read-only snapshot, and exposes read-only query/schema tools. It can also be
given a different database path as its first argument. Treat local database
contents as private; use only authorized queries and never use private records
to test connectivity (`SELECT 1` is sufficient).

For the focused authenticated medication-editor UI regressions, run:

```bash
npm --prefix frontend run test:e2e:ui:docker
```

This functional/accessibility gate is required after a medication-editor change
or a shared style/component change that affects the editor, and must pass or be
reported as blocked before handoff. It uses disposable authenticated data and
fictional sample records; it does not touch `data/`, `.ui-dev/`, or the normal
E2E auth profile. The suite checks desktop/mobile layout and scroll/action
reachability, keyboard behavior, save/validation errors, and scoped accessibility
findings in light and dark themes. Pixel comparisons and screenshot baselines
are not CI gates. Failure screenshots and videos are diagnostic artifacts only.
Unrelated frontend changes do not require this editor-specific gate.

The local runner builds a small Linux AMD64 image from the pinned Playwright
`1.66.0` browser image and Node `22.23.5`/npm `10.9.9`; CI uses Node 22.
Keep the browser image version aligned with the exact `@playwright/test` version
in `frontend/package.json`; Playwright requires a matching browser image.
Each run uses a new result directory under ignored `frontend/test-results/`.
The default is one container. Use `--shards=2` to opt into two separate
containers, each running one Playwright shard (`PLAYWRIGHT_UI_SHARDS=2` is also
available for scripted runs); each container has its own temporary filesystem,
auth state, database, shared build output, test results, and HTML report.
Shard count is bounded to one or two, and both containers keep Playwright
workers at one. Preserve repeat runs with `--repeat-each=N`, for example:

```bash
npm --prefix frontend run test:e2e:ui:docker -- --shards=1 --repeat-each=2
npm --prefix frontend run test:e2e:ui:docker -- --shards=2 --repeat-each=2
```

Dependencies are reused in local Docker volumes named `medassist-ui-deps-*`.
The cache key includes all three package manifests and lockfiles, the pinned
image, and target architecture; changed dependencies trigger fresh installation.
Installation is locked per shard and marked complete only after all packages
install successfully. No auth state, database, or test results are cached.
Use `--no-cache` to install into disposable filesystems instead.

The generated HTML reports are stored in ignored
`frontend/playwright-report/ui-e2e-*` directories. Trace archives
record network activity and can contain cookies, authorization headers,
request/response bodies, and URL queries; the HTML report may link to those
traces. Treat both as sensitive local artifacts; do not share or upload them.
Authentication state is kept under ignored
`frontend/e2e/.auth/` for ordinary local runs (the Docker runner uses `/tmp`).

The dedicated CI job uploads failure PNG images, WebM failure video, and a
diagnostic containing event counts and HTTP status codes. Those artifacts are
for debugging functional test failures and are not compared to reference images.
It does not upload trace archives, HTML reports, auth state, or database files.
CI uses disposable test credentials and fictional records. The medication UI
suite runs only through its dedicated `chromium-ui` project; ordinary E2E,
headed, and cross-browser runs exclude the UI spec. The UI job runs in the test
workflow's reusable Playwright E2E path: editor/modal/shared-style changes
select it after the existing backend-test and frontend-build gates succeed.
Its failure fails the reusable Playwright E2E result and legacy
`Playwright E2E` commit status. Frontend specs, fixtures, Playwright
configuration, UI runner, and frontend lockfile changes are included by the
frontend path filter. The release manager monitors the GitHub check;
developers do not need to run shell commands to monitor CI.

The scoped axe audit checks the editor subtree, including its inputs, buttons,
and tabs; it records exact existing rule/target findings, not full compliance.
Only reviewed exact findings are allowed; new ones fail. UI repairs remain
with the implementation owner.

## Browser MCP Access

The workspace MCP servers `playwright` (Chrome) and `playwright-firefox`, plus the global user Playwright and Chrome DevTools servers, default to headless, isolated browser sessions. Headless mode prevents visible windows and focus theft; use a headed session only when the task cannot be completed headlessly, and announce the visible browser launch to the user beforehand. Isolated sessions avoid profile lock collisions but do not persist across browser close or server restart; existing browser profiles are not deleted. After editing MCP configs, restart the existing modified servers through VS Code's `MCP: List Servers` command or reload VS Code for the new flags to take effect.

## Frontend Dev Server Behind a Proxy

If the frontend dev server runs behind a reverse proxy or on a remote host, set these frontend-only environment variables before starting Vite:

These development overrides are documented here intentionally and are not part of the standard operator-focused `.env.example` surface.

## API Proxy Contract

- Frontend browser code should call `/api/*`, not hardcoded backend hostnames.
- Vite rewrites `/api/*` to the backend target configured by `BACKEND_URL` or the built-in default for the current environment.
- Default backend target:
	- local dev outside Docker: `http://localhost:3000`
	- dev stack inside Docker: `http://backend-dev:3000`
- If your backend runs on a different host or service name, set `BACKEND_URL` explicitly before starting Vite.

- `BACKEND_URL`: backend target used by the Vite `/api` proxy; default `http://localhost:3000` outside Docker and `http://backend-dev:3000` in Docker
- `VITE_ALLOWED_HOSTS`: comma-separated hostnames allowed to connect to the dev server; default `localhost,127.0.0.1` plus the hostname from `PUBLIC_APP_URL` when configured
- `VITE_HMR_HOST`: public hostname for HMR websocket connections
- `VITE_HMR_PROTOCOL`: websocket protocol override (`ws` or `wss`)
- `VITE_HMR_CLIENT_PORT`: public websocket port exposed to the browser
- `VITE_HMR_PORT`: server-side websocket port for the Vite process

## Useful Commands

When running commands directly on the host instead of through Docker, install dependencies in all local packages first:

```bash
cd shared && npm install
cd ../backend && npm install
cd ../frontend && npm install
```

```bash
npm run lint
npm run check
npm run build
cd backend && npm run test:run
cd frontend && npm run test:run
```

Recommended local maintenance preflight before opening or updating a PR:

```bash
npm run check
npm run build
```

Use the root-level commands for full-stack validation when a change spans backend and frontend. Keep using the package-local commands when you are validating only one slice.

The frontend `check` command type-checks application code, Vite, Vitest, and Playwright config files, and the separate E2E TypeScript project. To check only E2E types from the repository root, run:

```bash
cd frontend && npx tsc --noEmit -p e2e/tsconfig.json
```

## Knip Audit

From the repository root, run the same full audit used by the PR CI Knip job across the root, backend, frontend, and shared packages:

```bash
npm run check:knip
```

To review only dependencies during local triage:

```bash
npm exec --yes --package=knip@6.38.0 -- knip --dependencies --reporter compact
```

Review each finding against imports, scripts, CSS, dynamic consumers, tests, and public contracts. An unused export may still be locally used: remove only the `export` keyword in that case. Remove declarations only after checking references and side effects; do not run `--fix` without review. Keep `knip.jsonc` exceptions narrow and rerun Knip and the affected package checks after changes. The Knip job fails on new findings in PRs that touch its source, dependency, or configuration paths.

## Release Workflow Safeguards

Agent-assisted repair-and-merge work follows the ownership and completion rules
in `AGENTS.md` and the procedure in
`.github/skills/medassist-release-ci-monitoring/SKILL.md`. Check PR dependencies
before broad validation, reproduce and repair the smallest failing check locally,
then require full upstream gates on the final head. Specialist handoffs and
pending CI are intermediate states, not a completed merge.

Validate agent governance changes from the repository root:

```bash
npm run test:agent-harness
npm run validate:agent-harness
```

These checks validate instruction contracts, not actual future agent compliance.
If a terminal returns unrelated output, follow the bounded fallback in
`AGENTS.md`; do not treat stale output as a passed check.

- README-only PRs emit the required backend, frontend, and Playwright statuses as successful no-op checks; package tests and browser suites run only for relevant source or workflow changes.
- PR validation is enforced through `.github/workflows/test.yml`, `.github/workflows/e2e.yml`, and `.github/workflows/container-smoke.yml`.
- On PRs to `main` that change `.github/workflows/**`, Workflow Validation runs `actionlint` and the release preflight contract tests. Its trigger is the only path filter; do not make `Actionlint` a required check while other PRs skip the workflow.
- External actions called directly by `.github/workflows/workflow-validation.yml`, `.github/workflows/docker-build.yml`, and `.github/workflows/dependabot-automerge.yml` use full upstream commit SHAs with version comments. Verify the commit against the upstream tag when updating a pin.
- CodeQL scans both `javascript-typescript` source code and GitHub Actions workflow changes under `.github/workflows/**` / `.github/actions/**`.
- Within product-relevant PRs, required product checks still emit their stable names and report a no-op success when a backend/frontend lane is not relevant inside that product scope.
- Workflow-only edits run `Workflow Validation / Actionlint` and CodeQL `actions`; Test job filters determine the additional lanes, including smoke for changes to its caller, callee, or Docker publisher.
- Release-relevant PRs call `.github/workflows/container-smoke.yml` through Test DAG dependencies after backend, frontend, and reusable E2E success. No runner polls checks. The stable `Container Smoke` result fails for blocked relevant smoke and explicitly reports a no-op for irrelevant changes.
- Dependabot auto-merge for safe updates is gated by `.github/workflows/dependabot-automerge.yml` and currently allows `npm`, `npm_and_yarn`, and `github_actions` ecosystems for semver minor/patch updates only. It uses `pull_request` because GitHub blocks `pull_request_target` by default in affected public repositories; the workflow runs no PR code and limits auto-merge to Dependabot-authored requests.
- The default-branch ruleset requires the stable CodeQL context `Analyze (javascript-typescript)`, so workflow changes must keep the CodeQL job name aligned with that exact required-check context.
- Docker publishing is handled by `.github/workflows/docker-build.yml`.
- The reusable container smoke workflow is used in two places:
  - from Test for local AMD64 builds on smoke-relevant PRs
  - from `docker-build.yml` for the exact digest-only GHCR candidates, before consumer tags move
- Docker builds each AMD64/ARM64 candidate once with SBOM/provenance, uploads it without consumer tags, and smokes its digest on AMD64 only. ARM64 runtime behavior is not smoke-tested.
- After smoke, single-source `imagetools create --prefer-index=false` copies the tested indexes without rebuilding; every promoted tag is verified against its source digest. Main moves `main`; stable semver tags move version aliases and `latest`; prereleases never move `latest`. Manual runs retain explicit tag/release controls and reject prerelease-to-`latest` promotion.
- Docker Buildx cache export is allowed to fail in smoke/publish builds (`ignore-error=true`) because cache reservation is an optimization; container build, startup, health, static asset, and proxy checks remain the required signal.
- Releases also run `npm run release:preflight` in two stages:
  - static validation of tag, package versions, release policy, compose tags, and DAG/digest contracts before candidate builds or uploads
  - late validation of generated changelog and `docker-compose.pinned.yml` before GitHub Release creation
- The release version policy is documented in `docs/release-policy.md` and enforced by `release-policy.json`:
  - `backend`, `frontend` and `shared` must all match the release tag
  - backend and frontend must keep consuming `@medassist/shared` through `file:../shared`
  - Docker builds must copy and build the intended shared package from source
- Container smoke covers:
  - backend shared-runtime import plus backend `/health` startup check
  - frontend container boot, static asset serving, and `/api/health` proxy wiring
- Published release images also carry OCI SBOM/provenance attestations.

## Project Automation Configuration

GitHub Project automation expects these repository settings:

- `vars.PROJECT_URL`: GitHub Project v2 URL in the form `https://github.com/users/<owner>/projects/<number>` or `https://github.com/orgs/<owner>/projects/<number>`
- `vars.PROJECT_AUTOMATION_APP_ID`: GitHub App ID for Project automation
- `secrets.PROJECT_AUTOMATION_APP_PRIVATE_KEY`: private key for that GitHub App installation
- optional transitional fallback: `secrets.ADD_TO_PROJECT_PAT`

The project workflows now prefer a GitHub App token and only fall back to `ADD_TO_PROJECT_PAT` with an explicit warning while the App rollout is incomplete. They also parse `PROJECT_URL` as either a user-owned or organization-owned project and query the correct GraphQL root explicitly instead of probing both and risking false failures.

The project workflows resolve project and field IDs dynamically from `PROJECT_URL`.

Required fields:

- `Status` with a `Done` option
- `Type`
- `Priority`

Recommended deterministic routing fields:

- `Area`: `backend`, `frontend`, `shared`, `ci`, `docker`, `release`, `security`, `docs`, `project-automation`
- `Risk`: `low`, `medium`, `high`, `release-blocking`
- `Agent`: `project-bot`, `implementation-agent`, `ci-surgeon`, `security-reviewer`, `testing-manager`, `release-manager`, `frontend-refactor-agent`
- `Validation`: `unit`, `domain`, `coverage`, `e2e-smoke`, `e2e-full`, `container-smoke`, `security`, `release-preflight`

Label-to-field sync currently supports:

- `priority/high`, `priority/medium`, `priority/low`
- `area/*`
- `risk/*`
- `agent/*`
- `validation/*`

If the configured project is inaccessible or missing required field/options, the workflows fail clear. Missing optional routing fields currently warn and skip instead of breaking issue intake during project-schema rollout.
