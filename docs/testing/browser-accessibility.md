# Browser, accessibility and responsive audit (E11-11, SMD-151)

This audit needs the finished dashboard (E8, the collaborator's epic). Everything below is the plan and the checklist; it is executed after E8 is complete, against the local full stack with simulated and real agents so the pages show real data.

## 1. Scope

Pages (`CLAUDE.md` section 9): overview and machine inventory, machine detail, historical charts, process explorer, alerts, recommendations, machine and agent settings, sign-in. Roles: admin and viewer.

## 2. Browsers and sizes

| Browser                             | How                                                                                                                                                                                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chromium (current), Firefox, WebKit | Playwright projects (`apps/web/playwright.config.ts` has Chromium only; adding Firefox and WebKit uses the already installed Playwright, no new dependency) plus one manual pass on a real Chrome, Edge, Firefox and Safari if available |
| Sizes                               | 360, 768, 1024, 1440 px wide; portrait and landscape on a phone-sized viewport                                                                                                                                                           |

## 3. Checklist per page

| Area            | Check                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Function        | Polling about every 5 s and **paused when the tab is hidden**; the last-updated indicator moves; time windows 15m, 1h, 6h, 24h, 7d, 30d; the machine is always the IP in the URL                       |
| Honesty         | A metric the host cannot report shows as unavailable, never 0; an offline machine is marked stale, not shown with last values as current                                                               |
| Keyboard        | Every control reachable and operable with the keyboard; visible focus; logical order; no keyboard trap; skip link                                                                                      |
| Screen reader   | Landmarks and headings; names and roles of controls; charts have a text alternative or a table; alerts are announced without stealing focus                                                            |
| Colour          | Text contrast at least 4.5:1 (3:1 for large text and graphics); severity is never colour alone (icon or text too); works with forced colours and in dark mode if offered                               |
| Motion and zoom | Respects reduced motion; 200% zoom and 400% reflow without loss of content or horizontal scroll (apart from tables and charts, which scroll inside their container)                                    |
| Responsive      | Navigation collapses sensibly; tables stay usable (scroll or stack); charts resize; touch targets at least 24 px                                                                                       |
| Errors          | Network error, 401 (session expired), 403 (viewer on an admin action), 404, empty states and loading states are each shown clearly and in plain words                                                  |
| Security UX     | The enrollment token and the new credential are shown once with a clear warning; nothing secret appears in the URL, the page source or the console; CSP reports are reviewed before `CSP_MODE=enforce` |

Tooling: the Playwright accessibility snapshot and manual testing with a screen reader (NVDA on Windows, VoiceOver on macOS if available). An automated rule engine such as axe would be a **new dependency** and needs the owner's approval; this plan does not assume it.

## 4. Results (filled in during the consolidated phase)

| Page             | Chromium | Firefox | WebKit  | Keyboard | Screen reader | Contrast | Responsive | Defects |
| ---------------- | -------- | ------- | ------- | -------- | ------------- | -------- | ---------- | ------- |
| Sign-in          | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| Inventory        | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| Machine detail   | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| History          | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| Process explorer | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| Alerts           | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| Recommendations  | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |
| Settings         | Not run  | Not run | Not run | Not run  | Not run       | Not run  | Not run    |         |

## 5. Gaps (stated)

- Blocked on E8 completing; the frontend collaborator owns the fixes it finds.
- No automated accessibility engine without approval of a new dependency.
- Real Safari and a real screen reader need people and devices.
