# Herald CLI release notes

## 0.2.1 · 2026-12-30
- `herald status <id> --json -t <seconds>` now reports `timedOut: true` even when it has already received progress. On timeout it prints the latest snapshot and exits with code 124. The task keeps running.
