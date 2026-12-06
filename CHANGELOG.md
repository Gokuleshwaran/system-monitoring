# Changelog

All notable changes to the System Monitoring Dashboard. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/). A release is the Git tag `vX.Y.Z` on `main` (`docs/cicd/design.md`); its section here becomes the release notes.

## [Unreleased]

First release in preparation (no version has been tagged yet). Built so far, by epic:

### Added

- **Agent** for Windows and Linux: collectors for CPU, memory, disk, network, system details, processes and NVIDIA GPUs; a bounded local queue with retry and backoff; enrollment with one-time tokens; credential rotation.
- **API** (Express): agent ingestion, machine registry, latest and historical metrics, process explorer, alerts and recommendations, enrollment and credential administration, audit view.
- **Alert worker**: sustained-breach rules with escalation, offline detection and transparent recommendations.
- **Packaging and deployment**: versioned agent archives with a pinned runtime, Windows Service and systemd installers, a Docker agent, a Compose stack with TLS, upgrade and rollback procedures.
- **Testing and release tooling**: synthetic data, an agent simulator and load generator, failure and accuracy checks, security scanning, and this release pipeline.

### Known limits

See `docs/testing/acceptance.md` for what has and has not been verified; the Windows service account's DPAPI use, GPU in Docker and real-host results are verified only in the consolidated test phase.
