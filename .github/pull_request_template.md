## Jira ticket

<!-- Required. Example: SMD-6 (https://pragatheeshwaran79.atlassian.net/browse/SMD-6) -->

Jira key: SMD-

## Summary

<!-- What changed and why. Keep the PR small and focused on one ticket. -->

## Checks run

- [ ] format (`pnpm format:check`)
- [ ] lint (`pnpm lint`)
- [ ] typecheck (`pnpm typecheck`)
- [ ] test (`pnpm test`)
- [ ] build (`pnpm build`)

## Not tested / risks

<!-- Anything you could not test, and any follow-ups. -->

## Definition of Done

- [ ] Implementation completed
- [ ] Relevant tests passed
- [ ] Code reviewed and merged (squash merge, title `SMD-<number>: summary`)
- [ ] Documentation updated where required (same pull request; `docs/style.md`; run `pnpm check:docs`)
- [ ] Acceptance Criteria verified
- [ ] No secrets, `.env` files or tokens committed
