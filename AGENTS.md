# AGENTS.md

Canonical local governance for coding agents in this repository. If repo instruction files disagree, follow this file.

## Startup Routine

1. Read the project orientation below.
2. Read `MEMORY.md` current state and any relevant durable lessons before meaningful work.
3. Inspect the requested scope and current worktree state before editing.
4. Load only the matching skills from the routing table.
5. Keep changes scoped to the user's current objective and existing repository patterns.

## Local Memory

- Use root `MEMORY.md` as the only local persistence file for agent continuity.
- Create `MEMORY.md` at the repository root if missing before meaningful work.
- Use it for durable project context only: architecture notes, real conventions, recurring pitfalls, decisions, validation state, and open risks that future agents need.
- Keep it under 80 lines and short, stable, and concrete; replace stale entries instead of appending history. Never store transcripts, daily chatter, completed release details, speculative notes, or detailed command logs.
- Append or revise concise notes after meaningful work so the current state stays useful.
- Do not create or maintain `doku/report.md` unless the user explicitly asks for a separate local report.
- `MEMORY.md` is local-only state. It must stay ignored and must not be staged, committed, or sent upstream unless the user explicitly requests that exact action.
- This replaces the previous conversation-persistence rule tied to `doku/APP_BEHAVIOR.md`.

## Project Orientation

- Product: MedAssist-ng is a medication planning app with stock tracking, reminders, refill history, sharing, and optional auth/SSO.
- Shared package: TypeScript contracts and helpers in `shared/`; build it before backend or frontend commands that depend on it.
- Frontend: React + TypeScript + Vite in `frontend/`.
- Backend: Fastify + TypeScript + Drizzle + SQLite in `backend/`.
- Frontend browser code calls `/api/*`; Vite proxies to backend routes under `backend/src/routes/`.
- Main DB tables live in `backend/src/db/schema.ts`: `users`, `medications`, `user_settings`, `dose_tracking`, `refill_history`, `share_tokens`.

Core backend areas:

- Auth/session/SSO: `backend/src/routes/auth.ts`, `backend/src/routes/oidc.ts`, `backend/src/plugins/auth.ts`.
- Medication CRUD: `backend/src/routes/medications.ts`.
- Notifications/reminders: `backend/src/services/reminder-scheduler.ts`, `backend/src/routes/planner.ts`, `backend/src/routes/settings.ts`.
- Export/import/sharing: `backend/src/routes/export.ts`, `backend/src/routes/share.ts`.

Core frontend areas:

- Pages: `frontend/src/pages/`.
- Shared orchestration: `frontend/src/context/AppContext.tsx`.
- Domain hooks: `frontend/src/hooks/`.
- Localization catalogs: `frontend/src/i18n/{en.json,de.json,pt-PT.json,es-ES.json}`; supported app locale IDs are `en-US`, `de-DE`, `pt-PT`, and `es-ES`.

## Hard Rules

- English only for code, comments, docs, and commit messages.
- Keep `AGENTS.md` as the single source of truth. Other instruction files should be short entry points that defer here.
- Do not automatically commit after implementation. Leave changes visible unless the user explicitly asks for a commit.
- When the user starts an unrelated task while the normal workspace has local changes, ask whether to commit/review those changes before starting.
- Do not default to a separate worktree just because the workspace is dirty. Use one only when asked, when parallel work must remain available, when current changes are unsafe to move, or when switching branches would mix unrelated work.
- Pure governance/documentation edits do not require branch switching unless they would be bundled into a product PR.

## Prohibited Remote Operations

Normal agents must never run commands that publish or modify remote repository state:

- `git push`, `git push -f`, or any `git push <remote> <branch>`.
- `gh pr create`, `gh pr merge`, `gh pr close`.
- `gh release create`, `gh release edit`.
- `git tag`, `git tag -a`.
- Any equivalent command that sends commits, branches, tags, releases, or PR metadata to a remote.

For explicit push, PR, merge, tag, or release requests, the normal agent's required action is to hand off to `@release-manager`. Do not treat quoting or summarizing these instructions as completion. Do not push even if the user says "push it".

The release manager may and should use the authenticated `gh` CLI when available, including OS-keyring authentication. Agent or skill guidance must not prohibit this transport. Missing MCP tools or token environment variables are not proof of missing GitHub access. An access blocker requires an actual failed operation and its error. For an authorized green PR, completion requires executing the merge and verifying `MERGED`; reporting merge readiness alone is not completion.

## Scope And Branching

- One PR per logical change: one feature, one bug fix, one refactor, or one docs update.
- Do not mix product changes with unrelated test-infra, config, or refactor churn.
- Target review size: <= 500 changed lines.
- Hard stop: split work above about 800 changed lines or more than 3 top-level domains (`backend`, `frontend`, `docs`, `doku`, `.github`).
- If scope drift appears, stop adding to the current branch, keep only required changes, and move unrelated work to follow-up branches/PRs.
- Use broad thematic branches/worktrees for materially different work areas, for example `intake`, `refill`, `notifications`, `auth`, `sharing`.
- Reuse a theme branch for follow-ups in the same area instead of making one branch per micro-change.
- After a release is merged and published, `release-manager` must leave the local workspace on an up-to-date `main` and delete the merged local release branch. Never leave the workspace on a stale `chore/release-*` branch.
- If isolation is impractical because the workspace is already heavily dirty, keep edits tightly scoped and record why in `MEMORY.md`.

## Engineering Rules

- Security by default: never commit secrets; validate and sanitize external input; enforce auth/authz server-side.
- Fail fast and clearly; never swallow errors without actionable context.
- CI is a hard gate: no merge/release flow with failing required checks.
- Preserve API/DB contracts; avoid silent breaking changes.
- Keep health checks and structured operational logging intact.
- Keep lockfiles consistent; remove unused dependencies; prefer minimal maintained packages.
- Update docs when behavior, setup, config, operations, or user workflows change.
- When a change introduces a reusable development or validation workflow, update the relevant agent/skill guidance as well as user documentation. Keep policy in `AGENTS.md`, procedures in the owning skill, and detailed commands in `docs/DEVELOPMENT.md`; use references rather than copying the same instructions everywhere. Local `MEMORY.md` alone is not a shared handoff.
- Prefer explicit readable code. No nested ternaries. Favor early returns over deep nesting.
- Delete obsolete code when replacing a feature or fix path.
- Always clean up dead code from older or failed approaches before handoff. Do not leave unused fallback paths, duplicate logic, stale listeners, unreachable branches, commented-out implementations, or tests for behavior that is no longer part of the final fix.
- Reuse existing UI patterns and components such as `ConfirmModal`, `MedicationAvatar`, and the existing style system.

## Evidence And Delivery Integrity

- Tie progress and completion claims to observed results. Distinguish what was requested, attempted, actually created or changed, and verified; name any remaining gap before calling the task complete.
- Identify the origin and status of artifacts when presenting them: actual application capture, agent-generated mockup, local prototype, or artifact created in the requested external system. Never present a simulation or self-generated preview as evidence that the target system was changed.
- Verify delivery in the requested destination before claiming it exists there. A local screenshot, generated file, successful connection, or submitted request does not prove that an editable external artifact was created or persisted; inspect the resulting artifact and provide its reference when available.
- Do not silently replace the agreed deliverable with a more convenient substitute. Explain the limitation and obtain agreement before treating a fallback as fulfillment; exploratory alternatives must remain clearly labeled and must not obscure the unfinished original objective.
- Separate observations from interpretations and hypotheses. State when a cause is unknown; a later success does not establish why an earlier attempt failed. Correct unsupported claims explicitly rather than replacing them with another confident explanation.
- A tool missing from the current chat does not establish that the user's setup or authorization is wrong. Report the precise observed limitation, check available evidence, and avoid repeated configuration instructions without evidence that they address the problem.
- Report verification at its actual scope. Visual inspection of a static design is not functional, responsive, accessibility, or production validation. Instructions reduce risk but do not justify guarantees that mistakes cannot recur.

## Knip Audit

- Run `npm run check:knip` when changing dependencies or cleaning up unused code; `knip.jsonc` covers root, backend, frontend, and shared. The full audit runs in PR CI.
- Check each finding against imports, scripts, CSS, dynamically loaded plugins, tests, and public contracts before editing. An unused export may still be used inside its own file; remove only its `export` in that case.
- Do not use `knip --fix` or blanket ignores for unreviewed findings. Re-run the relevant Knip report and package checks after cleanup; document any intentional residual findings.

## MCP Tool Safety

- Read `.mcp.json` for the intended workspace MCP servers when a task needs external tools; confirm runtime tool discovery before claiming a server is available. Other profile/session tools may exist outside this file.
- GitHub MCP uses the official Docker/stdio server through `scripts/mcp-github.mjs`, which passes the GitHub CLI's locally stored credential only into the server environment. Do not shadow it with an unverified workspace HTTP connection or store tokens in repository files. Only `project-bot` and `release-manager` are explicitly granted `github/*`; tool availability is not authorization to mutate remote state.
- Treat MCP integrations as read-only by default. Use the narrowest available permissions and only connect servers needed for the current task.
- Do not invoke write-capable MCP actions without an explicit user request for that mutation. Existing specialist ownership and prohibited remote operations still apply; MCP is not a bypass for release or project workflows.
- Inspect SQLite or other databases read-only unless the user explicitly requests a data change. Never use MCP to bypass application authorization or modify production data as a side effect of diagnosis.
- The workspace SQLite launcher opens the source read-only and exposes only read tools on a private temporary snapshot. Restart that server to refresh its snapshot. Do not point `db-mcp --sqlite-native` directly at the original database: it enables WAL on startup.
- Do not put credentials, tokens, private keys, or database contents in prompts, memory, committed configuration, or shared logs. Use local secret storage or environment variables for server credentials and avoid exposing sensitive tool output.
- For CI use GitHub read tools; for browser verification follow the CI Triage and Authenticated UI Verification rules below.

## CI Triage

- Do not open a local browser, Chrome, or a browser automation session to inspect GitHub Actions, pull-request checks, workflow failures, logs, or artifacts.
- Use `gh` or the GitHub API/MCP for CI triage, including check status, failed-job logs, artifacts, reruns, and PR metadata.
- Open a browser only when validating a rendered product UI state that cannot be established from code, tests, or CI logs. A GitHub Actions URL is not a product UI validation target.

## Local UI Sandbox

- For general frontend layout, styling, and interaction work, use `npm run dev:ui` from the repository root and open `http://127.0.0.1:5176/dashboard`. See `docs/DEVELOPMENT.md` for the setup procedure.
- This starts a frontend (5176) and loopback-only backend (5177), automatically seeds fictitious medication/person data on first startup, and uses the existing anonymous identity without registration or login. The frontend defaults to loopback; only a root `PUBLIC_APP_URL` hostname resolving exclusively to private IPv4 addresses on local non-internal interfaces permits binding to one validated address and rewriting action links to `http://<hostname>:5176/`. See `docs/DEVELOPMENT.md`; never forward the production port/path or notification destination defaults.
- First-run fixtures are defined in `tools/ui-sandbox/seed.mjs`; bundled original CC0 illustrations live in `tools/ui-sandbox/assets/` and are stored locally through the sandbox API. Keep fixture stock within package capacity and verify image availability plus the app's calculated stock status.
- Data lives in ignored `.ui-dev/data/`, persists across restarts, and must remain separate from real `data/` and repository `.env` settings. Do not reset demo edits or delete a launcher lock without checking its owning process.
- Check whether the sandbox is already running before starting it. A busy port is not proof that the service is the sandbox; never seed or modify an unidentified instance.
- Implementation, review, and testing agents should inspect the affected rendered state before changing UI and verify it afterward. Obtain browser evidence directly rather than routinely asking the user for screenshots.
- The sandbox is not an authenticated test user or a replacement for authenticated verification. Account/profile, password, session, permissions, and SSO flows require the authenticated procedure below. Use the existing isolated E2E setup for automated authenticated tests.

## UI Regression Validation

- Medication-editor functional and accessibility regressions run with `npm --prefix frontend run test:e2e:ui:docker`. This is separate from the exploratory sandbox and uses disposable authenticated data, not `.ui-dev/` or real `data/`.
- At planning, decide whether the change edits the medication editor or a shared style/component that affects it. Only those scopes require this editor-specific gate; unrelated frontend changes do not.
- For applicable UI work, inspect the affected screen in the Local UI Sandbox before editing and again after editing. Then have `testing-manager` run the canonical Docker functional/accessibility suite after the editor or shared style/component change and before handoff. Use `medassist-test-design` for coverage changes and `medassist-test-local-validation` for execution.
- Before handoff, report the gate as passed with its command/result, or explicitly blocked with the reason and next owner; do not silently omit it. The testing agent does not ask the user to run shell commands. `release-manager` monitors the actual GitHub CI result.
- The suite checks desktop/mobile editor layout and scroll/action reachability, keyboard behavior, save/validation errors, and scoped accessibility findings in light and dark themes. It is functional/accessibility regression coverage, not a full accessibility audit.
- Pixel comparisons and screenshot baselines are not CI gates. Failure screenshots are diagnostic artifacts only; do not add screenshot-baseline assertions to this suite. See `docs/DEVELOPMENT.md` for Docker, shard, report, and artifact details.
- Do not increase workers on shared-user/data fixtures without isolation. Diagnose failed tests and timeouts before treating an in-progress notification as a performance problem; retain measured single-shard defaults unless benchmarks justify a change.
- Browser traces and linked HTML reports can contain test credentials. Follow the documented artifact policy; sanitized diagnostic counts do not make trace archives safe to share.

## Authenticated UI Verification

When fixing or reviewing UI that lives behind login or depends on authenticated app state:

- Open the real in-app screen in a logged-in browser session before editing.
- Verify the actual rendered state; do not stop at the login page or infer from code alone.
- If credentials or session access are unavailable, ask the user for the required login context instead of making blind UI changes.

## App Boundaries

| Concern | Allowed locations | Do not place changes in |
|---|---|---|
| Shared contracts and helpers | `shared/**` | Duplicated backend/frontend definitions |
| HTTP routes and request validation | `backend/src/routes/**` | `frontend/**`, service modules as route entrypoints |
| Business logic and scheduling | `backend/src/services/**` | React components, page files, bloated route handlers |
| Persistence schema and migrations | `backend/src/db/schema.ts`, `backend/src/db/client.ts`, `backend/drizzle/**` | Frontend models, destructive DB rewrites |
| Auth/session/OIDC server concerns | `backend/src/plugins/auth.ts`, `backend/src/routes/auth.ts`, `backend/src/routes/oidc.ts` | Frontend-only guards |
| Frontend pages and UI flows | `frontend/src/pages/**`, `frontend/src/components/**` | Backend presentation code |
| Frontend orchestration and hooks | `frontend/src/context/**`, `frontend/src/hooks/**` | Backend services/routes |
| Localization strings | `frontend/src/i18n/{en.json,de.json,pt-PT.json,es-ES.json}` | Hardcoded user-facing TS/TSX copy |
| E2E tests | `frontend/e2e/**` | Product runtime code |
| Unit tests | `backend/src/test/**`, `frontend/src/test/**` | Production modules |

## Project Guardrails

- DB changes must be backward-compatible for existing SQLite files:
  1. Add columns in `backend/src/db/schema.ts` with defaults.
  2. Add alter migrations in `backend/src/db/client.ts` `runAlterMigrations()`.
  3. Read new fields null-safe with `?? defaultValue`.
- Never remove or rename existing DB columns.
- Drizzle migrations must use descriptive names: `NNNN_<what_changes>.sql`.
- Keep `backend/drizzle/meta/_journal.json` tags aligned with migration filenames, without `.sql`.
- If renaming a migration, keep its `idx` and `when` unchanged.
- New API fields belong end-to-end: route DTO/parsing, domain behavior if needed, DB compatibility path, frontend usage through `/api/*`.
- Notification changes must update both `backend/src/services/reminder-scheduler.ts` and `backend/src/routes/planner.ts`.
- Medication edit UI changes must update both `MedicationsPage.tsx` and `MobileEditModal`.
- Every `frontend/e2e/*.spec.ts` file must belong to a Playwright CI group in `.github/scripts/select-e2e.mjs`. Update and run its inventory tests when adding, renaming, or removing a spec; unknown product paths select the full suite.

## No-Touch Zones

Do not hand-edit, stage, commit, or treat these as product changes unless the user explicitly requests that exact artifact:

- Generated reports/output: `frontend/playwright-report/**`, `frontend/test-results/**`, `frontend/coverage/**`, `backend/coverage/**`.
- Local Spec Kit state: `.specify/**`, `specs/**`, `docs/SPEC_KIT.md`, `.github/agents/medassist-feature-orchestrator.agent.md`, `.github/agents/speckit.*.agent.md`, `.github/prompts/speckit.*.prompt.md`.
- Runtime/local data: `data/**`.
- Build outputs and local runtime folders.

## Mandatory Parity Rules

- Desktop + mobile edit parity: medication edit has two paths, `MedicationsPage.tsx` and `MobileEditModal`; update both for form fields, sections, or UI elements.
- Notification dual paths: reminders flow through scheduler and manual/planner paths; update both for notification format, text, styling, or logic.

## Skills

Before each task, infer applicable skills from intent and touched paths, then read only the matching `SKILL.md` files. Do not preload unrelated skills.

| Trigger | Skills to load |
|---|---|
| Backend route/auth/input changes | `Architecture Guard`, `Security Sanity` |
| DB/schema/persisted data changes | `DB Compatibility` plus `Architecture Guard` if API/DTO touched |
| Frontend UI/text changes | `UI Consistency`, `i18n Enforcer` |
| Visual polish only | `UI Consistency`, then `Frontend Polish` |
| Notification behavior/scheduler/startup/error paths | `Observability Guard` plus `Security Sanity` if external input/auth involved |
| Env/Docker/proxy/runtime config or MCP connections | `Config Change Guard` |
| Behavior/setup/workflow docs | `Doc Sync Guard` |
| Broad test planning, test writing, test execution, or CI test failure request | `Testing Handoff` |
| Test planning, test writing, or changing tests | `Test Design` |
| Local test, lint, type-check, or build execution | `Test Local Validation` |
| Failures in `test.yml` or `e2e.yml` | `Test CI Triage` |
| Push, PR, merge, tag, or release requests | `Release Handoff` |
| SemVer decision or release branch/PR preparation | `Release Preflight` |
| Existing PR CI monitoring or merge readiness | `Release CI Monitoring` |
| GitHub release-note drafting, review, or editing | `Release Notes` |
| Merged release tag, publishing, or post-release assets | `Release Publish` |
| Changes under `.github/skills/**` | `Skill Quality Review` |
| Ambiguous or scope-sensitive non-trivial implementation tasks | `Karpathy Core` |

Skill files:

| Skill | File |
|---|---|
| Architecture Guard | `.github/skills/medassist-architecture-guard/SKILL.md` |
| DB Compatibility | `.github/skills/medassist-db-compat-check/SKILL.md` |
| i18n Enforcer | `.github/skills/medassist-i18n-enforcer/SKILL.md` |
| UI Consistency | `.github/skills/medassist-ui-consistency/SKILL.md` |
| Frontend Polish | `.github/skills/medassist-frontend-polish/SKILL.md` |
| Security Sanity | `.github/skills/medassist-security-sanity/SKILL.md` |
| Observability Guard | `.github/skills/medassist-observability-guard/SKILL.md` |
| Config Change Guard | `.github/skills/medassist-config-change-guard/SKILL.md` |
| Doc Sync Guard | `.github/skills/medassist-doc-sync-guard/SKILL.md` |
| Testing Handoff | `.github/skills/medassist-testing-handoff/SKILL.md` |
| Test Design | `.github/skills/medassist-test-design/SKILL.md` |
| Test Local Validation | `.github/skills/medassist-test-local-validation/SKILL.md` |
| Test CI Triage | `.github/skills/medassist-test-ci-triage/SKILL.md` |
| Release Handoff | `.github/skills/medassist-release-handoff/SKILL.md` |
| Release Preflight | `.github/skills/medassist-release-preflight/SKILL.md` |
| Release CI Monitoring | `.github/skills/medassist-release-ci-monitoring/SKILL.md` |
| Release Notes | `.github/skills/medassist-release-notes/SKILL.md` |
| Release Publish | `.github/skills/medassist-release-publish/SKILL.md` |
| Skill Quality Review | `.github/skills/medassist-skill-quality-review/SKILL.md` |
| Karpathy Core | `.github/skills/medassist-karpathy-core/SKILL.md` |

## Routing And Ownership

- `engineering-orchestrator` is the default entry point and routes once per task. It must name `model-router`, `engineering-reviewer`, `testing-manager`, `release-manager`, and `project-bot`.
- Implementation work goes through `model-router` to exactly one of `fast-task`, `standard-task`, or `complex-task`; route specialist work directly: testing, release, and project metadata go directly to their specialists.
- `engineering-reviewer` provides independent engineering review when material risk justifies it.
- Keep one implementation owner and one writer per file set. Use parallel agents only for independent read-only work, limit normal fan-out to three independent read-only workers. Do not delegate recursively.
- For VS Code Copilot-managed agents in `.github/agents/`, omit the `agents` frontmatter property: the GitHub Copilot agent schema does not accept `agents`. Routing, fan-out, and no-recursive-delegation rules are instructions, not runtime restrictions; the harness validator checks repository contracts and rejects this unsupported property but does not enforce runtime delegation. Local Codex supports its own agents configuration; `.codex/agents/*.toml` uses a separate harness and is outside this validator.
- Allow at most one focused repair pass. Escalate only when a focused check fails or evidence expands the risk.
- Keep one compact task context: objective, controlling files, evidence, falsifying check, and next action. Refresh only changed facts.
- `release-manager` owns PRs, merges, releases, and workflow monitoring. `testing-manager` owns test design, execution, and test CI triage.
- The top-level coordinator retains end-to-end ownership across specialist returns. For an authorized repair-and-merge request, coordinate repair, focused local validation, push, current-head CI, verified merge, and requested local synchronization through the owning specialists. Only `release-manager` executes remote shipping operations. A specialist handoff, draft status, failed check, or running check is not completion.
- Inspect PR base/head relationships, conflicts, and dependency order before expensive validation. Reconcile an obsolete base before broad tests, and revalidate dependent PRs after predecessor merges. A merge-only request does not authorize unrelated product changes or bypassing review requirements.
- Apply the existing focused-repair and CI-watch bounds. When exhausted, report the exact unresolved blocker, attempted repair or watch, current head, and next owner as incomplete; do not imply success. Continue authorized operational fixes such as draft readiness and base reconciliation without requesting the same authorization again.
- If a command returns unrelated, stale, or malformed output, do not treat it as execution evidence. Allow at most one discriminating retry, then change the execution session or transport, or use an independent read-only source. Do not interrupt unidentified user jobs or send pager input blindly. Report an evidence gap if no reliable alternative exists.

## Task Complexity Routing

This routing policy applies to Codex and GitHub Copilot. Classify the task before choosing an agent or delegation path. Start with the lowest capable tier and escalate only when concrete evidence requires it. Let the active runtime select the model and reasoning settings; do not pin them in managed agent definitions.

For implementation work, classify the change through `model-router` before delegating to `fast-task`, `standard-task`, or `complex-task`. Route testing, release, and project-metadata work directly to their specialists without a generic tier hop. Read-only discovery and small governance edits may use the fast tier directly when no specialist action is required.

| Tier | Use for | Required agent role |
|---|---|---|
| Fast | Targeted questions, read-only lookups, one-file copy or documentation edits, formatting, and deterministic commands | `fast-task` |
| Standard | Normal bug fixes, small multi-file changes, and routine refactors | `standard-task` |
| Complex | Data migrations, auth/security, production incidents, multi-domain behavior changes, architecture decisions, difficult root-cause analysis, or a scoped failure after one standard-tier attempt | `complex-task` |

- Do not choose the complex tier merely because a task is broad, unfamiliar, or inconvenient. Split independent work first and keep each slice at the lowest viable tier.
- Escalate exactly one tier when the current tier cannot establish a safe path, a focused check fails, or new evidence expands the scope. Record the evidence in the handoff; do not silently retry on an expensive model.
- Model selection never relaxes security, testing, approval, or release rules.
- PR creation, upstream push, release coordination, and workflow monitoring bypass generic task tiers and run directly through `@release-manager`.

## GitHub Project And Traceability

- Ensure a related issue exists and is labeled (`enhancement`, `bug`, `triage`) when GitHub/project tooling is available.
- Move project items to In progress when project tooling is available.
- If GitHub/project tooling is unavailable, continue local implementation and note the missing handoff in the final summary.
- When a PR closes an issue, keep `Closes #N` in the PR body and add an issue comment linking the PR and summarizing the fix.
- Release notes use short commit hashes, not PR numbers.

## Delivery

1. Confirm scope, current worktree state, and the cheapest falsifying check.
2. Load only skills triggered by the touched domain.
3. Route once, make the smallest change, and run the focused check immediately after editing.
4. Widen validation only for shared or cross-domain risk. Hand remote operations to `release-manager`.

## Local Commands

```bash
npm run lint
npm run lint:fix
npm run check
npm run build
npm run dev:ui
```

## Instruction Layout

- `AGENTS.md`: canonical local governance, skill routing, and ownership.
- `.github/copilot-instructions.md`: committed entry point for Copilot/cloud agents; it should stay short and defer to `AGENTS.md` when present.
- `.github/skills/*/SKILL.md`: detailed skill rules, read only when triggered.
- `.github/agents/*.agent.md`: thin VS Code Copilot coordinators, workers, and specialists; use only frontmatter supported by the GitHub Copilot schema. Ignored Spec Kit definitions are local generated integrations.
- `.codex/agents/*.toml`: local Codex custom-agent definitions; these are intentionally local-only.
