# Herald CLI release notes

## 0.2.3 · 2026-12-31
- Guest workspaces now hold up to 10 GiB. If yours is full, remove files before uploading. Existing files are retained.
- A test pinned to one executor now reports when that executor is unavailable. Automatic selection remains available for regular tasks.

## 0.2.2 · 2026-12-31
- Use `herald --lang en help` or `herald --lang zh-CN help` to choose English or Simplified Chinese for commands, sign-in, status messages, errors and release notes.
- Set `HERALD_LANG` to keep a preferred language, or let the CLI detect the terminal locale. Command names, JSON fields and exit codes stay the same.
- The CLI now requires Node.js 26.15.1 or later.

## 0.2.1 · 2026-12-30
- `herald status <id> --json -t <seconds>` now reports `timedOut: true` even when it has already received progress. On timeout it prints the latest snapshot and exits with code 124. The task keeps running.
