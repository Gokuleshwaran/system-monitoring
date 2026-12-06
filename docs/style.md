# Documentation style and upkeep (E12-13)

## Rules

1. **Same pull request.** A change that alters behaviour, a setting, an endpoint, a table, a command or a procedure updates the documentation in the **same pull request** (the pull request template asks). A decision updates `.claude/OPEN_DECISIONS.md` and its design page.
2. **True before pretty.** Say what was verified and what was not. A step nobody has run is marked "not verified" (see the run books). Never claim a result that was not produced.
3. **No secrets, no real names.** No tokens, keys, passwords, connection strings, real host names, user names or real addresses. Examples use the documentation address ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), `example.test` domains and obvious placeholders (`<domain>`, `<token-file>`). The documentation check scans for this.
4. **Plain words.** Short sentences, active voice, the user's task first. Define a term once, then use it the same way. The machine is always identified by its **IP address**, never a "machine id".
5. **Commands that work.** Every command can be pasted; paths are real; placeholders are in angle brackets and listed. Secrets travel as files, never as command-line values.
6. **Tables for facts, numbered steps for procedures, a short "why" for every restriction.** Link to the source (a file path) instead of repeating a long table.
7. **Links are relative** and checked in CI (`pnpm check:docs`).
8. **Each page states its scope and its gaps** ("Not verified", "Not covered"), as the existing pages do.

## Page templates

**Guide:** purpose and audience; prerequisites; numbered steps with the expected result of each; how to verify; upgrade, rollback and removal where they apply; what can go wrong (link to the troubleshooting guide); not verified.

**Design page:** current baseline; open decisions; options with trade-offs; recommendation; the decision and its date; what it changes.

**Run book:** purpose; environment; steps; pass criteria; results table (all "Not run" until run); gaps.

## Checks

`pnpm check:docs` (CI job `docs`): relative links resolve; the generated API reference is current (`pnpm docs:api` rewrites it); every database table in the migrations appears in the data dictionary; no secret-looking value or non-documentation address in the documentation. Formatting is Prettier (`pnpm format:check`).
