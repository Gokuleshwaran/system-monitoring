# Frontend design gate (E8-1, SMD-92)

Status: **approved on 2026-12-06 (all recommendations in section 3).** Recorded as section U of `.claude/OPEN_DECISIONS.md`. Stories SMD-93 onward build on it; a change to a decision needs a new approval.

## 1. Current agreed baseline (not reopened here)

- Next.js with React and TypeScript is the dashboard. No separate React app. The browser talks only to the Express API (`/api/v1`), never to agents, and never holds a Supabase service-role key (`pnpm check:bundle` scans the build).
- The selected machine is identified by its **IP address** everywhere: routes, API calls, query keys, links. No `machine_id`. A changed IP is a new machine record and is not merged; the machine detail carries an association history (decision Q) that the UI must show.
- Poll about every 5 seconds for latest data, paused when the tab is hidden. History windows 15m, 1h, 6h, 24h, 7d, 30d with server-side downsampling. No WebSockets, SSE or Realtime.
- Roles: `admin` and `viewer`, one team. The API enforces roles on every request; the UI only decides what to show, using the matrix in `packages/api-contracts/src/roles.ts`. Alerts are acknowledge-only and in-app.
- Unavailable metrics are `null` or `available: false` in the contract and must never be drawn as 0. Every machine view shows a last-updated time and a stale or offline state.
- Auth: Supabase Auth in the browser (anon key, sign-in only), the access token sent as a Bearer token; the API verifies it and loads the role (`GET /api/v1/me`, D13).
- What exists today in `apps/web`: Next.js 16 (App Router), React 19, zod, one `<h1>` page, `NEXT_PUBLIC_API_BASE_URL` validation, a Playwright smoke test that CI does not run. No styling, UI kit, chart library, Supabase client, API client or polling layer.

## 2. Facts found that shape the design

- **Next.js 16 renamed middleware to Proxy** (`proxy.ts`). `apps/web/AGENTS.md` says this version differs from older knowledge; each story reads the matching guide in `node_modules/next/dist/docs/` first.
- **`NEXT_PUBLIC_*` values are inlined at build time.** The API URL and the Supabase public settings are frozen into the built bundle, so one Docker image cannot serve two environments. This matters for E10 (packaging), not for E8, but the build must take them as build arguments.
- The Next docs ship guides for **SWR** and **TanStack Query** for client-side fetching.
- The API serves every contract endpoint except **S5** (`PATCH /alert-rules/{rule_key}`, no story yet). The settings screen therefore shows alert rules read-only (D12) and offers no tuning.
- `docs/HANDOFF.md` line 62 ("the live routes today are `/me` and M1 to M8") is stale: D1 to D13, S1 to S4 and M1 to M8 are served. It is corrected when E8 starts.
- The contract mocks (`packages/api-contracts/src/mocks.ts`) cover D1 to D13 and S1 to S4, so every page can be built and unit tested without a running API.

## 3. Decisions to approve

Each decision lists the options, the trade-off, and a recommendation.

### D1. Components and styling

| Option                                                       | For                                                                                        | Against                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| **A. CSS Modules plus CSS variables, hand-built components** | No dependency, no build config, theme tokens in one file, fully accessible by construction | We write the small component set ourselves                |
| B. Tailwind                                                  | Fast to write                                                                              | New dependencies and PostCSS config; utility noise        |
| C. Component library (Radix, shadcn, MUI)                    | Ready dialogs, menus, tabs                                                                 | New dependency tree, visual lock-in, approval per package |

**Recommend A.** The dashboard needs about ten primitives (table, tabs, badge, button, dialog, select, card, banner, skeleton, pagination). A native `<dialog>`, `<table>` and `<select>` already carry accessibility. Light and dark themes come from CSS variables and `prefers-color-scheme`.

### D2. Charts

| Option            | For                                                              | Against                                               |
| ----------------- | ---------------------------------------------------------------- | ----------------------------------------------------- |
| **A. Recharts**   | React-native, SVG (accessible, testable), enough for time series | Heavier bundle; fine because the server bounds points |
| B. uPlot          | Tiny and very fast                                               | Canvas (weak accessibility), imperative API           |
| C. Hand-built SVG | No dependency                                                    | We maintain axes, tooltips and scales                 |

**Recommend A for line and area charts**, plus hand-built SVG for sparklines and gauges. Point counts are bounded by server-side downsampling, so SVG performance is not a concern. A chart never receives a `null` as 0: gaps stay gaps. One new dependency, approved before it is installed.

### D3. Data fetching and polling

| Option                                 | For                                                                                                          | Against                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| **A. SWR over a typed `fetch` client** | Interval refresh, pause when hidden, de-duplication, retry and keyed cache are built in; keys include the IP | One small dependency                                |
| B. TanStack Query                      | More features (mutations, devtools)                                                                          | Larger than needed                                  |
| C. Own `usePolling` hook               | No dependency                                                                                                | We re-implement visibility, dedupe, retry and races |

**Recommend A.** `refreshInterval` of 5 s for latest data, `refreshWhenHidden: false`, and a request abort on unmount. Cache keys are `[path, ip, params]`. Errors are problem+json with the request id, which the UI shows so a user can quote it.

### D4. Authentication in the browser

| Option                                                               | For                                                                | Against                                                                                      |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| **A. `@supabase/supabase-js`, session client-side, token as Bearer** | Matches decision R; the Express API stays the only backend, no BFF | Token in browser storage (XSS exposure); brief unauthenticated flash while the session loads |
| B. `@supabase/ssr` cookies plus `proxy.ts` redirects                 | No flash, server-side redirect                                     | Pulls Next server code into auth; the API needs the token as Bearer anyway                   |

**Recommend A**, with a strict Content-Security-Policy in E10 to reduce XSS risk. The browser holds only the anon key (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`). Route protection is client-side (a guard component that waits for the session and `/me`); the API enforces access regardless, so a bypassed guard shows an empty shell and no data.

### D5. Rendering model

All dashboard data is fetched in the browser from the Express API. Layouts and shells are Server Components; pages that poll are Client Components. No Next.js route handlers proxy the API (no backend-for-frontend), and the API's CORS allowlist (`WEB_ORIGINS`) must contain the web origin. **Recommend this** because it keeps one backend and one place for authorization.

### D6. Route tree

```text
/login
/                              machine inventory (D1)
/machines/[ip]                 overview: latest metrics, state, association history (D2, D3, D5)
/machines/[ip]/history         historical charts with range picker (D4)
/machines/[ip]/processes       process explorer: top, inventory (D5, D6)
/machines/[ip]/alerts          alerts of this machine (D8)
/machines/[ip]/settings        agent configuration (S1, S2), agent actions (M5 to M7), admin only
/alerts                        all alerts (D7)
/recommendations               all recommendations (D10); per machine tab uses D11
/admin/tokens                  enrollment tokens (M1 to M3)
/admin/agents                  agents (M4)
/admin/defaults                default agent configuration (S3, S4)
/admin/audit                   audit events (M8)
```

The `[ip]` segment is always the percent-encoded canonical IP (`encodeIpForPath`); the page decodes and validates it with `ipPathParamSchema` before any request. IPv6 is not accepted by the API in release 1, so an IPv6 address shows an "unsupported address" notice instead of a request.

### D7. Machine selector

The URL is the single source of truth for the selected machine. A selector in the header lists machines (D1, search by IP or hostname); choosing one navigates to the same sub-page for the new IP (`/machines/<new>/history` stays on history). There is no hidden or stored selection, so links and reloads always show the same machine.

**Implemented in SMD-98:** `components/machine-scope` (wraps `/machines/[ip]`: invalid-address, IPv6-unsupported and not-found pages, a notice for replaced, revoked or stale records, and `useSelectedMachine()`), `components/machine-selector` (top bar, loads D1 only while open) and `machinePathFor` / `parseMachineSegment` in `components/app-shell/machine-path.ts`. **Implemented in SMD-99:** `components/machine-overview` (identity and system details, status, offline banner, address history, cards for CPU, memory, GPU, disk and network from D3, polled every 5 s). A group the machine does not report shows "not available" with its reason (the GPU reason comes from `capabilities.gpu_status`), never a 0. **Gap:** the story lists uptime and agent version, but neither is in D2 or D3 (they are only in the agent heartbeat and the admin agent list), so they are not shown; adding them needs an additive contract change that the owner has to approve. The `*_bps` fields are bytes per second (the agent derives them from byte counters), shown as kB/s and similar. **Implemented in SMD-100:** CPU and memory cards of the overview now show a level meter (normal, warning, critical as text and colour; thresholds of decision J in `components/metric-charts/thresholds.ts`, shown for the value on screen, while alert rules additionally require it to be sustained), memory available, and a 15-minute trend (D4, refreshed every 15 s) built with `recharts` (`components/metric-charts`). Gaps in history are gaps in the line (`toSeries`). Each chart has a text alternative (latest, lowest, highest) and shows exact value and UTC time on hover. **Gap:** the story lists a per-core CPU view, but D3 and D4 carry only total, user and system CPU and a load average, so it is not built; it needs an additive contract change and agent support. **Implemented in SMD-101:** the GPU card is now `machine-overview/gpu-panel.tsx`: one card per NVIDIA GPU (usage meter with the 90 % warning level, memory, temperature), and an explicit reason when there is nothing to show (no GPU detected, a non-NVIDIA GPU, permission denied, agent not reporting). Values older than 30 s (six missed samples), or from an offline machine, are labelled "not current". **Implemented in SMD-102:** `machine-overview/disk-network-panel.tsx`: each volume with used, total and share (level meter, warning 85 %, critical 95 %, as text and colour; a volume with an unknown size has no share, not 0 %), and throughput per interface in a table. A value the agent could not measure, for example after a counter reset (the agent drops it), is "n/a" and a history gap. **Gap:** the story wants the default-route interface highlighted, but no contract field says which interface that is, so none is highlighted; it needs an additive contract change. **Implemented in SMD-103:** `/machines/[ip]/history` (`components/machine-history`): range buttons 15m, 1h, 6h, 24h, 7d, 30d kept in the URL (`?range=`, default 1h, an unknown value falls back), eight charts from one D4 request (CPU, memory, GPU, fullest disk, disk read and write, network receive and send), gaps as gaps, a marker where the address changed, a text alternative per chart, and the bucket size and data source stated on the page. The request is on demand, not polled; changing the range changes the request key, so SWR drops the old answer and a slow old response cannot overwrite the new one (the client does not abort the old HTTP request). The API's server-side downsampling bounds the points per window. Machine pages now have tabs (`machine-scope/machine-tabs.tsx`: Overview, History). **Implemented in SMD-104:** `/machines/[ip]/processes` (`components/machine-processes`, tab "Processes"): top by CPU and by memory (D5, polled every 5 s) and the full inventory (D6) with server-side sorting (name, PID, CPU, memory) and cursor paging; the chosen view is in the URL (`?view=all`). Only name, PID, CPU, memory and start time are shown, with a privacy note; unreadable values are "n/a". **Polling and paging:** only the first inventory page is refreshed (every 30 s); a later page is not refreshed behind the reader, the last good page stays visible while loading, and `cursor_expired` offers "Reload list" (back to the first page). **Gap:** the story asks for a name filter, but D6 has no name parameter, so the filter only hides rows of the page shown and says so; a server-side name filter needs an additive contract change. **Implemented in SMD-105:** `/alerts` (D7, all machines) and `/machines/[ip]/alerts` (D8) from `components/alerts`: state (default active), severity, rule and, on the all-machines page, machine filters kept in the URL; each alert opens a detail with the triggering values (evidence), the current thresholds of its rule (D12) and a timeline; Acknowledge (D9) is shown to admins only, for open alerts only, and surfaces the request id of a failure and `alert_already_cleared`. No mute or escalation. The first page refreshes every 5 s, a later page does not. The menu entry Alerts and the machine tab Alerts are on. The role gate is mutation-tested. **Gap:** the story lists a time filter, but D7 and D8 have no time parameter (the list is newest first with paging), so it is not offered; it needs an additive contract change. The thresholds shown are the rule's current ones, not those at the moment the alert opened (the alert carries only a rule version). **Implemented in SMD-106:** `/recommendations` (D10) and `/machines/[ip]/recommendations` (D11) from `components/recommendations`: each recommendation opens to its advice, the values behind it (evidence), its history (created, resolved) and the alert that triggered it; a state filter (current by default, resolved as the history view, all) is kept in the URL. The pages say they are advice only and have no action that changes a host; the menu entry and the machine tab are on. **Implemented in SMD-107:** `/machines/[ip]/settings` (`components/machine-settings`, tab Settings for admins only): agent status and last heartbeat, agent version (from M4, first 100 agents), capabilities, the collection settings (S1, S2) as a form where every box is an override (empty means the default), shows the current value and the allowed floor and ceiling (read from the contract schema), checks the whole object against that schema before sending, and says a save is applied on the agent's next heartbeat; alert rules are shown read-only (D12). Both role gates (the page wrapper and the tab) are mutation-tested. **Gaps:** (1) the story says viewers see read-only values, but S1 and S2 are admin-only in the contract, so a viewer gets the administrators-only page; (2) queue depth and the configuration version the agent has applied are not exposed by any contract, so the page shows the saved version only; (3) the agent version is found by searching the first page of M4 (100 agents), which is enough for release 1 and says so otherwise; (4) alert rules stay read-only although S5 is now served, because tuning them is not in the approved design. **Implemented in SMD-108:** the four admin pages (`components/admin`, behind the admin layout's `AdminOnly`): `/admin/tokens` (M1 create with expiry, label and the required network, shown once with a copy button; M2 list with state filter and paging; M3 revoke after confirmation), `/admin/agents` (M4 list; M5 revoke, M6 rotate now, M7 ask to rotate, each after a native `<dialog>` confirmation; a new credential is shown once), `/admin/audit` (M8, filters by action, machine and actor, request id and details per event) and `/admin/defaults` (S3, S4, every value required within the contract limits). A token or credential lives only in component state while it is on screen: never in storage, the URL, the data cache or a log (tested). The four menu entries are on. **Gaps:** the address history of a machine stays on its overview page (linked from the agent list by address) and is not duplicated; the audit log has no `from` and `to` filter in the UI although M8 supports them. **Implemented in SMD-109 (states style guide).** Every screen uses the shared pieces in `components/states`:

- **Loading:** `Skeleton label="Loading …"`: grey bars hidden from assistive technology, one spoken status line, `aria-busy`. The pulse stops under reduced motion.
- **Empty:** `EmptyState title` plus the reason in one sentence. Say why it is empty (no machines yet, or nothing matches the filters), never show 0 for missing data.
- **Error:** `ErrorPanel title error onRetry`: a `role="alert"` with what failed, the server message, the request id and a Try again button. Used for every failed read; form-field and action failures stay next to the control they belong to.
- **Offline:** `OfflineBanner` in the shell (browser offline): the values on screen are the last ones received.
- State is always text first; colour only repeats it.

Gap: the existing short empty-state lines of the lists were left as they are (their wording is tested); new screens should use `EmptyState`.

**Implemented in SMD-110 (responsive layout and accessibility).**

- **Layout:** the shell collapses below 48 rem (Menu button, `aria-expanded`). Every wide table sits in `ScrollRegion` (a named, keyboard-focusable scroll area), card grids use `minmax(min(Nrem, 100%), 1fr)`, and the machine tabs wrap. Checked at 375 px: no page scrolls sideways (e2e `responsive.spec.ts`).
- **Keyboard and focus:** skip link is the first Tab stop; a 3 px focus ring from the tokens; dialogs are native `<dialog>` (focus trap and Escape from the browser); the chart drawing is hidden from assistive technology with its text alternative in the figure caption, and its keyboard layer is off.
- **Contrast:** all text and state colours are at least 6:1 on both surfaces in both themes (computed from the tokens); form controls use `--color-control-border` (at least 3:1) while `--color-border` stays for dividers. State is never colour alone.
- **Motion:** `prefers-reduced-motion` removes animation globally and the skeleton pulse.
- **Automated check:** `@axe-core/playwright` (WCAG 2.0 and 2.1 A and AA) scans the login page and 12 dashboard and admin pages, light and dark, at 1280 px and 375 px (`e2e/a11y.spec.ts`, 52 scans, no violations). Axe finds roughly a third of the possible problems: a manual screen-reader pass is still open and has not been done.

**Implemented in SMD-111 (test suite).**

- **Vitest** (`pnpm --filter @smd/web test`): components against contract mocks, role gates mutation-checked, secrets, dialogs, paging, states. Statement coverage of `apps/web` is about 94% (`test:coverage`).
- **Playwright** (`pnpm --filter @smd/web test:e2e`): the real dashboard with its real Content-Security-Policy, run against a fake Supabase and a fake API that the tests answer inside the browser (`e2e/support/backend.ts`, responses built from the `@smd/api-contracts` mocks, so they cannot drift from the contracts). Specs: `smoke.spec.ts` (sign-in, inventory, machine by IP, viewer and admin menus, a failing API with request id and retry, offline banner, IPv6 and malformed addresses refused without an API call), `responsive.spec.ts` (skip link, phone menu, no sideways scrolling, reduced motion) and `a11y.spec.ts` (axe, see SMD-110).
- The tests run against mock data only. Nothing has been verified against the real API or a real Supabase sign-in.
- **Gap:** a CI job for the Playwright suite is not set up yet (it needs a change to `.github/workflows`, which needs approval). The axe run takes about 8 minutes on a development server; a CI job should run it against `next build` and `next start`.

**Query key convention:** every machine request goes through `useApi`, whose cache key holds the contract id and the `{ ip }` path parameter, so a page never shows another machine's data; the scope subtree is also re-mounted when the IP changes.

### D8. Roles in the UI

`GET /api/v1/me` gives the role. The admin navigation group, settings, acknowledge buttons, token and agent actions render only for `admin`; a viewer who opens an admin URL sees a clear "admin only" page. The API still answers 403, and tests assert both sides.

### D9. Tests and CI

Vitest unit tests with the contract mocks for components and hooks (React Testing Library needs approval as a dev dependency). Playwright runs against the mock data, not the real API. **Recommend adding a Playwright CI job in SMD-111** (E8-20), not before: today no CI job runs `test:e2e`.

### Dependencies this design would add (each needs approval before install)

| Package                           | Used for                 | First story |
| --------------------------------- | ------------------------ | ----------- |
| `@supabase/supabase-js`           | Browser sign-in (D4)     | SMD-95      |
| `swr`                             | Polling and caching (D3) | SMD-94      |
| `recharts`                        | Time-series charts (D2)  | SMD-100     |
| `@testing-library/react`, `jsdom` | Component tests (D9)     | SMD-93      |

## 4. Layout and wireframes (text)

```text
+--------------------------------------------------------------------------+
| System Monitoring   [ machine: 10.0.0.11 v ]            admin  [Sign out] |
+----------------+---------------------------------------------------------+
| Machines       |  10.0.0.11  web-01   Linux   ONLINE   updated 3 s ago    |
| Alerts (2)     |  [Overview] [History] [Processes] [Alerts] [Settings]    |
| Recommendations|  +--------------+ +--------------+ +------------------+  |
| -- admin --    |  | CPU 12.5 %   | | Memory 50 %  | | GPU  n/a (not    |  |
| Tokens         |  | sparkline    | | 6 / 12 GB    | | supported)       |  |
| Agents         |  +--------------+ +--------------+ +------------------+  |
| Defaults       |  Disks: C: 5/10 GB   Network: eth0 rx 20 kB/s tx 6 kB/s  |
| Audit          |  Earlier addresses of this host: 10.0.0.7 (until ...)    |
+----------------+---------------------------------------------------------+
```

- **Inventory:** table of machines (IP, hostname, OS, state, last seen, open alerts); stale and offline rows are marked with text, not only colour.
- **Overview:** cards per metric group; an unavailable group shows "not available" and a reason, never a zero; a stale banner appears when the last sample is older than the stale threshold.
- **History:** range buttons (15m to 30d), one chart per group, gaps for missing buckets, markers where the association history shows an IP change.
- **Processes:** two tabs, top by CPU and memory, and the full inventory with sorting and paging (cursor-bound to its capture time; a `cursor_expired` answer shows "reload list").
- **Alerts:** list with severity and state, filter by machine, an Acknowledge button for admins only.

## 5. State and polling design

- One typed client (`lib/api`): `get(contract, params)` builds the path from the contract, parses the response with the contract's zod schema, and turns a problem+json body into a typed `ApiProblem` (code, status, request id). A failed parse is shown as an error, never silently rendered.
- Hooks per resource (`useLatestMetrics(ip)`, `useMachines()`) wrap SWR with the polling interval and the paused-when-hidden rule. Time-bounded history is fetched on demand per range, not polled at 5 s.
- Stale logic: a machine is stale when its newest sample time is older than a multiple of the configured interval (the exact threshold is read from the contract fields in SMD-97 and documented there).
- The access token is read from the Supabase session on every request; a `401 session_invalid` signs the user out.

## 6. Accessibility and responsive rules

- Semantic HTML first (landmarks, `<table>` with headers, `<dialog>`), keyboard reachable controls, visible focus, no colour-only state (state also has text or an icon label), `prefers-reduced-motion` respected, contrast checked in both themes.
- Charts have a text summary and a data table alternative.
- Layout works from 360 px: the sidebar collapses into a menu, tables scroll horizontally inside their container.

## 7. Risks

- Browser-stored token and XSS: mitigated by the API enforcing everything, no dangerous HTML rendering, and a CSP in E10.
- `NEXT_PUBLIC_*` frozen at build: build arguments in E10.
- IPv6 addresses are rejected by the API in release 1; the UI refuses them early.
- S5 is unserved: no rule tuning in the UI.
- The backend e2e for a real agent is still open (see `docs/HANDOFF.md`); dashboard Playwright tests use mock data.

## 8. Story order after approval

Batch 1: SMD-93 setup, SMD-94 typed client and polling, SMD-95 auth. Batch 2: SMD-96 layout, SMD-97 inventory, SMD-98 selector and routing, SMD-99 overview. Batch 3: SMD-100 to SMD-103 (charts). Batch 4: SMD-104 to SMD-107 (processes, alerts, recommendations, settings). Batch 5: SMD-108 to SMD-111 (admin, states, responsive and accessibility, test suite).

## 9. As built: typed client and polling (E8-3, SMD-94)

Code is in `apps/web/src/lib/api`.

- `createApiClient({ baseUrl, getToken, onUnauthorized })` takes an endpoint contract from `@smd/api-contracts`: path and method come from the contract, the machine IP goes through `encodeIpForPath`, the token is sent only on `session` contracts, and the answer is parsed with the contract's own schema. Every failure is an `ApiProblem` (`code`, `status`, `requestId`, `retryable`, `fieldErrors`): a problem+json answer, `network_error`, `timeout`, `invalid_response` (field paths only, never data), `unexpected_response` (a non-problem error body, retryable only for 5xx) or `invalid_request` (bad IP or missing parameter, no request is made). `401 session_invalid` calls `onUnauthorized` once.
- `ApiClientProvider` gives screens one client and a fresh SWR cache; the token source is read through a ref (E8-4 puts the Supabase session behind it). `useApi(contract, { params, query } | null, { pollMs })` wraps SWR: the key contains the contract and all parameters (so the IP), `refreshWhenHidden` and `refreshWhenOffline` are off, `LATEST_POLL_MS` is 5000, and a failure marked not retryable is not retried.
- **Deviation from section 5:** SWR does not hand a signal to the fetcher, so a request is not aborted when a component unmounts; its answer just lands in the cache. Instead every request has a 30 second timeout (`AbortSignal.timeout`), and a caller can pass its own `signal` to the client. Only reads go through `useApi`; writes (acknowledge, settings, admin actions) call the client directly in their own stories.
- Not verified here: a real request from the browser to the running API (CORS needs `WEB_ORIGINS` to include the web origin). Unit tests use a fake `fetch`.

## 10. As built: authentication (E8-4, SMD-95)

Code is in `apps/web/src/lib/auth`, `src/app/login` and the route group `src/app/(dashboard)`.

- Supabase sits behind a small `AuthClient` interface (`getSession`, `onChange`, `signIn`, `signOut`). The Supabase adapter exposes only the access token (never the refresh token), maps wrong credentials (400, 422) to one `invalid_credentials` reason, and signs out locally even when the remote call fails. A fake `AuthClient` is used in tests.
- `AuthProvider` is in the root layout. It reads `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` on the server and passes them down as props (a dynamic `process.env` read would not be inlined into the browser bundle). Both settings are optional and must be set together; without them the status is `unconfigured` and the screens say so. It gives the API client a token source (read on every request) and signs out on `401 session_invalid`. Everything below it is remounted on every sign-in or sign-out, so cached data never reaches the next session.
- `RequireAuth` wraps every page in `(dashboard)`: no page renders until there is a session and `/me` (D13) has answered. Signed out goes to `/login`; `403 forbidden` (disabled profile) shows a message and no page; other failures show the request id and a retry button. `useCurrentMe()` gives pages the role. This is a convenience only; the API enforces access on every request.
- The login form shows one message for any wrong credential, clears the password field after a failed attempt, and has labelled fields with autocomplete attributes.
- **Not verified here:** a real sign-in against Supabase Auth (the local and CI stacks run without the Auth container and no project settings exist in the repo) and a real `/me` call from the browser (needs `WEB_ORIGINS` to contain the web origin). Unit tests use the fake `AuthClient` and a fake `fetch`. The Playwright smoke test checks the not-configured states only.
- Known limit: the token lives in the Supabase client's browser storage, as decided in D4; a strict Content-Security-Policy is planned for E10.

## 11. As built: layout and navigation (E8-5, SMD-96)

Code is in `apps/web/src/components/app-shell`; the guarded route group `src/app/(dashboard)` renders every page inside it.

- **Shell:** a top bar (menu button below 48 rem, brand, machine in context, global last-updated indicator, user menu with Sign out), a sidebar with the primary navigation, and the `main` landmark (`id="main"`) that the skip link targets. Pages no longer render their own `main`.
- **Role-aware navigation:** each item names the contract endpoint behind its page, and `navItemsFor(role)` keeps it only if `roleMatrix()` of `@smd/api-contracts` allows that role to call it. A viewer sees no administration group. An item also needs `built: true`, switched on by the story that adds the page, so the menu never links to a page that does not exist yet (today only Machines is built). `/admin/*` is wrapped in `AdminOnly`: a viewer sees "Administrators only" and none of the content; the API still answers 403.
- **Machine in context:** read only from the URL (`/machines/<ip>/...`, design decision D7) with `decodeIpFromPath`; an address that does not decode counts as no machine. SMD-98 adds the selector itself.
- **Last updated:** pages call `useReportLastUpdated(date)`; the shell shows the newest report as "3 s ago" (ticks every second) or "no data yet". Nothing reports yet; the data pages (E8-8 onward) will.
- **Themes:** light and dark follow the operating system through the CSS variables (decision D1). There is no manual theme switch; that would be an addition to the approved design and needs a decision.
- **Current page** is marked with `aria-current="page"`, bold and underlined (not colour alone). Responsive behaviour is finished in E8-19.
- **Not verified here:** the shell in a real signed-in browser session (no Supabase Auth available, see section 10); tests render it with a fake session and a fake `/me`.
