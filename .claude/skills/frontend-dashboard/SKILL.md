---
name: frontend-dashboard
description: Use when implementing the Next.js monitoring dashboard, machine selector, charts, process explorer, alerts, or recommendations.
---

# Frontend dashboard skill

## Stack and boundaries

- Next.js + React + TypeScript.
- The browser communicates with the Express API, not directly with monitoring agents.
- Do not expose Supabase service-role secrets or agent credentials in browser code.
- Keep API access, UI components, chart transformations, and domain types separated.

## Machine identity

- The selected machine is identified by its IP address.
- Do not introduce a hidden machine UUID or machine_id.
- Machine-specific requests, links, filters, and query keys must consistently use the selected IP.
- Display hostname and OS as helpful labels, but do not treat them as identity keys.
- A changed IP is a new machine record under current policy; do not automatically merge old and new histories.

## Proposed pages

- Overview / machine inventory.
- Machine detail with latest CPU, RAM, GPU where supported, disk and network metrics.
- Historical charts.
- Process explorer: top CPU/RAM and full process list.
- Alerts.
- Recommendations.
- Machine/agent settings.

## UX requirements

- Show last-updated time and stale/offline state.
- Distinguish unavailable metrics from zero.
- Use bounded time windows and server-side pagination for large datasets.
- Avoid fetching all 30 days of raw high-frequency metrics for a chart; use aggregation/downsampling.
- Keep machine selection consistent across all machine-specific widgets.
- Handle IPv6 safely in URL routing/API calls.
- Approved: poll about every 5 seconds, paused when the tab is hidden. Chart ranges 15m/1h/6h/24h/7d/30d with server-side downsampling.
- Do not add WebSockets/SSE/Realtime without a new approval. Alerts are acknowledge-only and in-app.

## Before coding

Confirm navigation, wireframes, machine selector behavior, chart ranges, polling strategy, alert interactions, and accessibility expectations.
