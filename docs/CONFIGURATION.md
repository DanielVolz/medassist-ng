# Configuration

Configure MedAssist with environment variables in `.env`. Start from `.env.example`.

## General

| Variable | Default | Description |
|----------|---------|-------------|
| `PUID` | `1000` | User ID for container file permissions |
| `PGID` | `1000` | Group ID for container file permissions |
| `PORT` | `3000` | Backend API port |
| `CORS_ORIGINS` | `http://localhost:5173,http://localhost:4174` | Allowed origins for CORS. The backend schema default covers local Vite development and the Docker Compose quickstart; `.env.example` sets only the Docker quickstart origin. |
| `TZ` | `Europe/Berlin` | Server default timezone for scheduled reminders. When unset, the operating system's time zone is used, then UTC. |
| `PUBLIC_APP_URL` | — | Public base URL for notification action and share links. Strongly recommended for any deployment used from another device; do not point this to `localhost` or an internal Docker hostname. Local Vite development also allows this hostname automatically. |
| `LOG_LEVEL` | `info` | Log level: `debug`, `info`, `warn`, `error`, or `silent` |
| `SENSITIVE_LOGGING_ENABLED` | `false` | Allows sensitive dose/person details only in debug logging paths. Leave disabled outside local troubleshooting. |
| `RATE_LIMIT_MAX` | `100` | Maximum requests per minute per IP |
| `MEDICATION_ENRICHMENT_STARTUP_REFRESH_ENABLED` | `auto` | Eagerly refresh the EMA medication catalog on backend startup. Defaults to `true` in production and `false` outside production; enrichment still refreshes lazily on request. |
| `OPENAPI_DOCS_ENABLED` | `auto` | Explicitly enable or disable `/docs` and `/docs/json` |
| `DOCS_AUTH_REQUIRED` | `auto` | Require authentication for enabled docs; defaults to `true` when `AUTH_ENABLED=true` |

API docs behavior:

- If `OPENAPI_DOCS_ENABLED` is unset, docs are enabled outside production and disabled in production.
- `OPENAPI_DOCS_ENABLED=true` enables `/docs` and `/docs/json`.
- `OPENAPI_DOCS_ENABLED=false` disables the docs only.
- If `DOCS_AUTH_REQUIRED` is unset, authenticated deployments require login/API authentication for `/docs` and `/docs/json`.
- Keep production docs disabled unless you specifically need them. If docs are enabled in public staging or production, protect them with authentication or a network boundary.

`CORS_ORIGINS` note:

- The `.env.example` file is optimized for the Docker Compose quickstart, where the frontend runs on `http://localhost:4174`.
- `http://localhost:4174` is the canonical local preview and Docker quickstart frontend origin.
- `npm --prefix frontend run preview` binds to port `4174` with strict port checking; it fails if that port is occupied instead of silently choosing another origin. Build the frontend first and run the backend separately. Preview retains the `/api/*` proxy and honors `BACKEND_URL`.
- Local frontend development uses the Vite dev server instead, so the backend schema defaults cover `http://localhost:5173` and `http://localhost:4174`.
- When copying `.env.example` for both local modes, add `http://localhost:5173` to its explicit `CORS_ORIGINS` value. Isolated Playwright port overrides are test-only and do not change these defaults.
- If you use a custom hostname or reverse proxy, include that origin in `CORS_ORIGINS`.

## Authentication

Browser cookie, CORS, CSRF, Bearer token, and API-key security behavior is documented in [SECURITY.md](SECURITY.md).

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTH_ENABLED` | `false` | Enable user authentication. Required for public production deployments. |
| `ALLOW_UNAUTHENTICATED` | `false` | Explicit local/private-only escape hatch that allows production startup with `AUTH_ENABLED=false` |
| `REGISTRATION_ENABLED` | `false` | Allow new user registrations |
| `FORM_LOGIN_ENABLED` | `true` | Enable username/password login |
| `JWT_SECRET` | — | Access token signing key; required when auth is enabled |
| `REFRESH_SECRET` | — | Refresh token signing key; required when auth is enabled |
| `COOKIE_SECRET` | — | Cookie signing key; required when auth is enabled |
| `ACCESS_TOKEN_TTL_MINUTES` | `15` | Access token lifetime |
| `REFRESH_TOKEN_TTL_DAYS` | `7` | Refresh token lifetime |
| `API_KEY_PEPPER` | — | Optional dedicated pepper for API key hashes. Strongly recommended for production; if omitted, production requires a strong `JWT_SECRET` or `REFRESH_SECRET` for API key hashing. Generate with `openssl rand -hex 32`. |
| `API_KEY_LAST_USED_WRITE_INTERVAL_MINUTES` | `15` | Minimum interval between API key `lastUsedAt` database writes per key |
| `SHARE_TOKEN_TTL_DAYS` | `90` | Default lifetime for newly generated public share links |

Only the opt-in loopback `npm run dev:ui:oidc` sandbox overrides both
`FORM_LOGIN_ENABLED` and `REGISTRATION_ENABLED` to `true`, allowing local forms
and their existing API flows alongside Pocket ID. Ordinary anonymous `dev:ui`
and production defaults above are unchanged; no `.env` or provider changes are
needed. See [the OIDC sandbox workflow](DEVELOPMENT.md#opt-in-oidc-sandbox) for
isolation, account creation, and restart/data precautions.

That OIDC sandbox also imports only `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
`SMTP_PASS`, `SMTP_FROM`, and `SMTP_SECURE` from the primary worktree's `.env`
(not `SMTP_TOKEN` or recipients), and forces `PUBLIC_APP_URL=http://localhost:5176/`
without selecting or parsing the original URL. **Forgot password** requires auth,
form login, a safe public URL, and SMTP host/user/from. Recovery remains local-account
only; OIDC accounts cannot request recovery or consume reset tokens. No production
recovery policy changes, startup email, or recipient changes are implied.

Generate secrets with `openssl rand -hex 32`.

API key hashes depend on the selected pepper: `API_KEY_PEPPER`, then `JWT_SECRET`,
then `REFRESH_SECRET`. Keep that value stable for existing keys. Adding a dedicated
pepper to an installation that previously used an auth secret, changing the selected
secret, or changing which fallback is selected invalidates existing API keys.
Plan such a rotation explicitly: update the configuration, restart the backend,
sign in through browser authentication, and create replacement API keys. Update
each client and revoke obsolete keys; existing hashes cannot be converted to a
new pepper without the original key.

Production startup fails fast when `NODE_ENV=production`, `AUTH_ENABLED=false`, and `ALLOW_UNAUTHENTICATED` is not `true`. This protects health-related personal data from accidental unauthenticated public deployments.

For public deployments, enable `AUTH_ENABLED=true` and configure local form login or OIDC SSO. If you run a private local-only instance without authentication, set `ALLOW_UNAUTHENTICATED=true` deliberately and keep the app off untrusted networks.

When a local user's password is changed, all existing refresh tokens for that user are revoked. The current browser session receives a newly issued access/refresh token pair, while other sessions must sign in again.

## Backend Exposure

The default Docker Compose stack exposes only the frontend. The backend listens on the internal Docker network and is reached through the frontend `/api` proxy.

Do not publish the backend directly to the Internet. For local debugging only, create a local `docker-compose.override.yml` with a loopback-only binding:

```yaml
services:
  backend:
    ports:
      - "127.0.0.1:4000:3000"
```

## Medication Schedule Compatibility

Medication rows still retain legacy schedule columns (`usage_json`, `every_json`, `start_json`) next to the unified `intakes_json` column so existing SQLite files and imports keep working without a migration.

Backend code should consume medication schedules through the canonical normalization helpers in `backend/src/utils/scheduler-utils.ts` (`normalizeMedicationSchedule()` or `normalizeMedicationIntakes()`). Direct legacy parsing should stay inside that utility boundary until a reviewed migration policy can remove the old columns safely.

## Unscheduled Medications and Record Now

### Schedule state and eligibility

The desktop and mobile medication editors both support **No regular schedule**. This stores an explicit empty schedule rather than a placeholder or zero-dose entry. Removing the last schedule requires confirmation. A schedule-only transition to or from this state preserves the medication, its existing history, and the full current stock; it does not create past or future doses.

**Record now** is available only to the authenticated owner for a medication that is active and currently has no regular schedule. It is unavailable when the medication has a schedule, has ended, or is obsolete. A no-schedule medication creates no scheduled dose rows or intake reminders.

The dialog accepts one of the medication's current people or **None / self**. The selected value is stored with the event. The service, not the browser, supplies the acceptance time for both the occurrence and recording time; the UI displays that absolute instant in the user's saved app timezone.

### Quantity and stock behavior

The app derives the quantity unit and valid step from the current medication package profile:

| Medication/package profile | Record now quantity | Current-stock effect |
|---|---|---|
| Tablet in a blister or bottle | Pills in half-pill steps | Subtract the accepted quantity |
| Capsule in a blister or bottle | Whole pills | Subtract the accepted quantity |
| Liquid container | Millilitres, with a 0.1 ml UI step | Subtract the accepted quantity |
| Inhaler | Whole puffs | Subtract the accepted quantity |
| Injection | Whole injections | Subtract the accepted quantity |
| Tube or topical medication | Exactly one application | No measurable reduction; package stock remains unchanged |

Measurable events are rejected atomically when current stock is zero, insufficient, or cannot be resolved safely. No event or partial stock change is retained. Check the real supply, use a stock correction to set the physical count, or add a refill before starting a new intent.

A stock correction treats the submitted stock as the new physical baseline. A refill first adds its quantity to the complete transaction-visible current stock and then establishes that result as the baseline. Active as-needed effects already included in either physical count remain factual history but receive a durable zero stock effect, so they are not subtracted twice. A topical application remains zero-effect throughout these operations.

In automatic mode, a marked dose scheduled after a same-day correction is counted from its mark until the scheduled time, and then by the schedule. Consequently, a physical correction before that scheduled time can temporarily display the submitted count minus that marked dose.

### Retries, reversal, and journals

Each opened Record now intent uses one idempotency key. A double tap, a same-intent concurrent submission, or a retry after an interrupted response resolves to the same event and stock effect. Retry the still-open intent when the result is uncertain; closing it and deliberately starting another Record now action creates a new intent. There is no persistent offline submission queue.

Reversing an event restores only its stored stock effect and leaves a durable reversed audit entry. Retrying the same reversal cannot restore stock again. A correction is deliberately two operations: reverse the original event, then confirm a separate replacement. If the replacement is cancelled or fails, the original remains reversed and no replacement is invented.

An active event's journal supports add, edit, and delete actions. After reversal, an existing journal remains visible in history, reports, and backups but becomes read-only.

### Reports, sharing, and backups

Reports keep scheduled intake results separate from as-needed data. Active as-needed events contribute to active counts and quantity totals grouped by unit. Both active and reversed events remain in the audit section with their stored quantity, person, source, stock effect, correction relationship, and journal context; reversed events do not contribute to active consumption or mood totals.

The report date range is picked in the browser's local time. Scheduled doses are stored per calendar day, so the report modal also sends the picked calendar days (`fromDay` inclusive, `untilDay` exclusive, `YYYY-MM-DD`) with `POST /medications/report-data`, and the server filters scheduled doses by those days regardless of the account time zone. As-needed events and refills use the instant range (`startDate`/`endDate`). API clients may omit the days; the server then derives them from the instants in the account time zone.

Public share links do not expose as-needed event history, journals, Record now, reversal, or correction actions. When the medication overview is enabled for a share, its aggregate current-stock value includes active as-needed stock effects for medications already visible under the existing share rules. Existing shared scheduled-dose permissions do not grant as-needed mutation access.

The medication overview shows the same current stock the owner sees, including the owner's stock calculation mode, even for a link limited to one person; only schedule-derived details such as the next intake and days left are scoped to that person. Shared scheduled intakes use the owner's current stock even when the optional medication overview is hidden or the link includes only one person's schedule. Empty medications use the dashboard's empty-state styling and disable **Take** without disabling permitted undo, skip, or note actions. If stock runs out after the page loads, a rejected intake refreshes the stock state and asks the recipient to contact the organizer named in the shared-page footer, or the organizer generically when no name is available.

The backend is the single source of truth for current stock. `GET /api/doses/taken` additionally returns `stock`, one `{ medicationId, currentStock, currentStockExact }` entry for each of the signed-in user's medications, computed from one database snapshot of the response's dose rows, the medications, the owner's stock calculation mode and the active as-needed effects, so a refill or stock correction committing while the request runs never yields a stock that mixes two baselines; the stock is evaluated at the time of the request. `currentStock` is the floored whole-unit value; `currentStockExact` is the unfloored value rounded to 1e-6, for exact days-left calculations with fractional doses. The public share response (`GET /api/share/:token`) adds the same `currentStockExact` next to `currentStock` for each medication visible to that link. Both fields are additive: existing clients can ignore them.

The shared schedule receives each visible medication's `dailyUsage` for the link's recipient scope; the stock itself remains owner-wide. The optional overview uses the same scoped rate. Shared stock inputs are read from one database snapshot, overview entries include `medicationId` so same-named medications stay distinct, and scoped intakes retain their original `scheduleIndex` for dose actions.

JSON exports use format version `1.9` and store as-needed events, active/reversed state, replacement links, exact stock effects, and linked journals separately from scheduled dose history. Import preview validates and counts these events before the existing all-or-nothing replacement. Backups from versions `1.0` through `1.8` remain importable and are treated as containing no as-needed events; restoring one therefore replaces any current as-needed history along with the other current account data.

## Refill Retries (Idempotency-Key)

`POST /api/medications/:id/refill` accepts an optional `Idempotency-Key` header so a refill can be retried safely when the outcome is unknown (network error, timeout, gateway error, double click).

- The key is 16-128 characters from `A-Z`, `a-z`, `0-9`, `_` and `-` (a UUID fits). Any other value, including several comma-joined values, is rejected with `400` and code `INVALID_IDEMPOTENCY_KEY`.
- The first request with a key applies the refill as usual. A repeat with the same key, the same medication and the same body returns the first request's `200` response (same refill id and stock figures) with an `Idempotent-Replay: true` header and does not change stock, prescription refills, or refill history. The replay is resolved before the current medication is validated, so it still succeeds after the first request used the last prescription refill.
- A repeat with the same key and the same medication but a different body returns `409` with code `IDEMPOTENCY_KEY_REUSED` and changes nothing. The same key on another medication is a separate request, because keys are scoped to the user and the medication.
- A request that is rejected (`400`, `404`, `409`) stores nothing, so a key that has not yet been used for an applied refill stays free for a corrected request. A rejection never releases an existing reservation: after `IDEMPOTENCY_KEY_REUSED` the key stays tied to the original request, and a different refill needs a new key.
- Only a SHA-256 hash of the key is stored, never the key itself. Stored replay data is not part of JSON exports or imports.
- Without the header the endpoint behaves as before: every request is a new refill.

The web app sends one key per refill attempt in the open refill dialog. Submitting the same amounts again in that dialog after an unknown outcome reuses the key; changing the amounts, reopening the dialog, or a successful refill starts a new attempt. The unknown-outcome message still asks the user to check stock and history first, which stays correct when the amounts are changed or the dialog is reopened.

## Docker Image Pinning

The default `docker-compose.yml` uses readable versioned image tags. Each GitHub release also attaches `docker-compose.pinned.yml` with the same release tags plus immutable image digests for deployments that need stricter reproducibility.

Release images also publish OCI SBOM/provenance attestations through the Docker build workflow. Use the pinned compose file when you want immutable deployment references, and use the published attestations when you need supply-chain metadata for the exact shipped image.

## API Keys

When `AUTH_ENABLED=true`, authenticated users can create API keys and call protected endpoints with:

```text
Authorization: Bearer ma_...
```

Available scopes:

- `read`: read-only access (`GET`, `HEAD`, `OPTIONS`)
- `write`: read and write access

Notes:

- The token is shown only once after creation.
- Creating a new key deactivates previously active keys for the same user.
- API keys are stored hashed in the database.

API reference:

- Interactive docs: `/docs`
- OpenAPI JSON: `/docs/json`
- Key management endpoints:
  - `GET /auth/api-keys`
  - `POST /auth/api-keys`
  - `DELETE /auth/api-keys/:id`

## OIDC / SSO

| Variable | Default | Description |
|----------|---------|-------------|
| `OIDC_ENABLED` | `false` | Enable OIDC authentication |
| `OIDC_ISSUER_URL` | — | OIDC provider URL |
| `OIDC_CLIENT_ID` | — | OIDC client ID |
| `OIDC_CLIENT_SECRET` | — | OIDC client secret |
| `OIDC_REDIRECT_URI` | — | OIDC callback URL |
| `OIDC_SCOPES` | `openid profile email` | Requested scopes |
| `OIDC_USERNAME_CLAIM` | `preferred_username` | Username claim |
| `OIDC_AUTO_CREATE_USERS` | `true` | Auto-create users on first SSO login |
| `OIDC_PROVIDER_NAME` | `SSO` | Login button label |

SSO profiles show the provider's email read-only only when `email_verified` is
the boolean `true`. The address is refreshed at each SSO login and cleared when
the provider no longer supplies a verified email. It is stored separately from
local password-recovery addresses and never links accounts by matching email.
SSO accounts cannot use, change, or reset local passwords, even if a legacy
password hash exists. Notification recipient settings remain independent.

The standard UserInfo `picture` claim is refreshed at each SSO login. Only valid
HTTPS URLs without embedded credentials are accepted; missing or invalid values
clear the provider fallback. A locally uploaded avatar always takes precedence.
Without a local upload, the header and profile load the provider image directly
in the browser (without a referrer); MedAssist never downloads it server-side.
Unavailable images fall back to initials. Image loading may still disclose the
browser's IP address to the image host. A successful login does not guarantee
that the provider supplies `picture` or permits browser access to that image.
The bundled frontend CSP permits HTTPS image sources; custom reverse-proxy CSP
headers must also allow the provider's image host.

## Email (SMTP)

| Variable | Default | Description |
|----------|---------|-------------|
| `SMTP_HOST` | — | SMTP server hostname |
| `SMTP_PORT` | `587` | SMTP server port |
| `SMTP_USER` | — | SMTP username |
| `SMTP_PASS` | — | SMTP password |
| `SMTP_TOKEN` | — | OAuth2 or app token; takes precedence over `SMTP_PASS` |
| `SMTP_FROM` | — | Sender email address |
| `SMTP_SECURE` | `false` | Use TLS |

## Reminders

| Variable | Default | Description |
|----------|---------|-------------|
| `REMINDER_DAYS_BEFORE` | `7` | Days before stock runs out to send reminder |
| `REMINDER_HOUR` | `6` | Hour to send daily reminders (24h format) |
| `REMINDER_MINUTES_BEFORE` | `15` | Minutes before intake to send reminder |
| `EXPIRY_WARNING_DAYS` | `30` | Days before expiry warning |

Reminder timing uses IANA timezones. `TZ` is the server default (falling back to the operating system's time zone, then UTC). Users can override it in Settings.

### Time zone for "today" checks on doses

Dose IDs carry the calendar day of the browser that created them, and the server rejects doses of a later day (`FUTURE_DOSE`) and share requests outside the link's schedule window. The server resolves "today" for these checks in this order:

1. The explicit time zone saved in Settings.
2. The browser's IANA time zone, sent by the web app as the `X-Client-Timezone` request header (for example `Pacific/Auckland`). API clients may send it too.
3. The server default (`TZ`, then the operating system's time zone, then UTC).

The header is untrusted input: values that are not one valid IANA zone name of at most 64 characters are ignored. It is used only for these day checks, is never stored, and does not change reminder times; notification action links have no browser and use steps 1 and 3. Cross-origin deployments need no extra CORS configuration for it.

These values are runtime defaults. User-specific settings can override reminder behavior after first save.

## Push Notifications

Push notification setup, provider support, and URL examples are documented in [PUSH_NOTIFICATIONS.md](PUSH_NOTIFICATIONS.md).

Recommended provider: `ntfy`, especially for intake reminders with direct actions.

Notification action and share links should use `PUBLIC_APP_URL` as their reachable base URL. For self-hosted setups, this should normally be your externally reachable HTTPS address, for example `https://med.example.com`.

If `PUBLIC_APP_URL` is missing in a remote deployment, reminder links can still be generated from local origins that are unreachable from phones or external browsers.

## Default User Settings

Default values for newly created users are documented in [DEFAULT_USER_SETTINGS.md](DEFAULT_USER_SETTINGS.md).
