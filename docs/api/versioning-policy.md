# API versioning policy

Applies to every contract in `packages/api-contracts` and to the routes under `/api/v1` (story SMD-24, E3-2). The endpoint design is in [contracts.md](contracts.md); this page says how that design may change.

## What counts as a change

| Kind                      | Examples                                                                                                                                                                                                                                                                                                                                             | What it needs                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Additive**              | a new endpoint; a new optional request field; a new field in a response; a new value in a request enumeration                                                                                                                                                                                                                                        | Allowed in `/api/v1`. Update `contracts.md` and the fixtures in the same pull request.             |
| **Breaking**              | removing or renaming a field; changing a field's type, unit or meaning; making an optional request field required; tightening a limit or a range (smaller maximum, narrower range); changing an HTTP status or the meaning of an error code; adding a value to a **response** enumeration that existing clients must handle; changing authentication | A new version path (`/api/v2`), or an agreed migration window (below). CI fails otherwise (E3-11). |
| **Not a contract change** | wording of a `detail` message; internal refactoring; a performance change; fixing a bug so behaviour matches the documented contract                                                                                                                                                                                                                 | Nothing.                                                                                           |

A relaxed limit (a larger maximum, a wider range) is additive. When unsure, treat the change as breaking.

## Rules that follow from this

1. **One definition.** The Zod schema in `packages/api-contracts` is the contract. The TypeScript type is inferred from it (`z.infer`); nobody writes a second interface. The agent, the API and the web app import the same schema, so they cannot disagree silently.
2. **Requests are strict.** Ingestion payloads reject unknown fields (privacy rule R3 in `contracts.md`). A newer agent must therefore never send a field the deployed API does not know yet.
3. **Responses are tolerant.** Clients (the agent and the web app) ignore response fields they do not know, which is what makes additive response changes safe.
4. **Deploy order.** For an additive change that agents will use: deploy the API first, then roll out agents. For a removal: stop sending it from every client first, then remove it from the API in a later release.
5. **Nothing is removed silently.** A field or endpoint that is going away is first documented as deprecated in `contracts.md` and in the pull request, and stays for the whole support window.

## Supporting old agents

- Agents are installed on machines the team does not redeploy every day, and self-update is out of release 1, so old agents stay in the field for a long time.
- Every agent sends its `agent_version` when it enrolls and in every heartbeat, so the API knows which versions are active.
- A version path (`/api/v1`) is retired only when **no active agent** still uses it, and only after an announced upgrade window (at least one release cycle). Until then the API keeps accepting the old shape.
- A breaking change that cannot wait is introduced as `/api/v2` served **next to** `/api/v1`; the API accepts both until the last `v1` agent is gone.
- An agent that can no longer be supported is told so through the heartbeat (`required_action`), not by silently failing its requests.

## How it is enforced

- **Types:** one inferred type per schema; TypeScript fails to compile when an app disagrees with the contract.
- **Browser safety:** the contract packages may not import Node.js modules or the server-only env entry point (an ESLint rule), and `pnpm check:bundle` checks the built packages and the web bundle in CI.
- **Breaking-change check (E3-11):** CI generates the JSON Schema of every contract, compares it with a committed baseline, and fails when a required field is removed or renamed, a type changes or a limit tightens, unless the version path is bumped.
- **Fixtures (E3-11):** valid and invalid examples for every payload, used by the agent, the API and the web tests, so a change that breaks them is visible in all three.
