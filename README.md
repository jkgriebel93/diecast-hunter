# Diecast Hunter

Desktop app (Windows 11) for managing a NASCAR diecast collection. Imports
your collection from [diecastregistry.com](https://diecastregistry.com),
tracks saved listings on eBay, and compares listing prices against the
registry's retail/wholesale values.

## Install

Download the current installer from the [latest
release](https://github.com/jkgriebel93/diecast-hunter/releases/latest). Take
the file ending in `-setup.exe`, or the `.msi` if that is what you installed
from before. Running it over an existing install updates the app and keeps your
data.

The installers are not signed, so Windows SmartScreen warns the first time:
choose **More info**, then **Run anyway**.

Every build of `main` is published there, and [older
builds](https://github.com/jkgriebel93/diecast-hunter/releases) are kept. The
version and commit in a release's name are the ones the app shows in its title
bar.

## Stack

- **Tauri 2** shell with a Rust backend
- **React 18 + TypeScript + Vite** frontend, styled with Tailwind CSS
- **SQLite** via `sqlx` for local storage
- **OS keyring** (Windows Credential Manager on Win11) for secrets

## Building from source: prerequisites (Windows 11)

1. **Rust toolchain** — install via [rustup](https://rustup.rs/) (1.78+).
2. **Node.js 20+**.
3. **pnpm 10+** — `npm install -g pnpm` (or follow https://pnpm.io/installation).
4. **Microsoft Edge WebView2 runtime** — preinstalled on Windows 11.
5. **Visual Studio Build Tools 2022** with the *Desktop development with C++*
   workload (needed by the Rust linker).

## Getting started

```powershell
pnpm install
pnpm tauri dev
```

The first build is slow (Rust deps); subsequent builds are fast.

## Project layout

```
.
├── src/                  # React + TypeScript frontend
│   ├── components/       # Shared UI (Sidebar, etc.)
│   ├── pages/            # Dashboard, Collection, Listings, Settings
│   └── lib/tauri.ts      # Typed wrappers around Tauri invoke()
├── src-tauri/
│   ├── src/
│   │   ├── lib.rs        # Tauri builder + setup
│   │   ├── commands.rs   # #[tauri::command] handlers exposed to JS
│   │   ├── db.rs         # sqlx pool + migration runner
│   │   ├── settings.rs   # KV settings (DB) + secrets (keyring)
│   │   ├── error.rs      # AppError, serializable to the frontend
│   │   ├── dcr/          # diecastregistry.com client + parsers
│   │   └── sync/         # Sync orchestration (collection, registry enrich)
│   ├── migrations/       # SQL migrations applied at startup
│   ├── fixtures/         # Test fixtures for HTML parsers
│   ├── icons/            # App icons (placeholder; replace before release)
│   ├── capabilities/     # Tauri capability/permission config
│   └── tauri.conf.json
├── worker/               # Cloudflare Worker — eBay deletion-notification compliance
└── package.json
```

The SQLite database is created at:

- Windows: `%APPDATA%\DiecastHunter\DiecastHunter\data\diecast-hunter.sqlite`

## Replacing placeholder icons

`src-tauri/icons/` ships with solid-blue placeholders. To regenerate from a
real source PNG (≥1024px square):

```powershell
pnpm tauri icon path\to\source.png
```

## Documentation

User-facing docs live in Confluence: [Diecast Hunter — User
Guide](https://thistlegrow.atlassian.net/wiki/spaces/DCH/pages/51609624). Setup on a new
machine, everyday use, what the valuation numbers mean, the browser extension, and
troubleshooting.

`CLAUDE.md` is the developer-facing counterpart — conventions, architecture, and the
constraints that aren't obvious from the code.

## Roadmap

This is milestone 1 of 6. See conversation history for the full plan.

- [x] **M1**: Scaffold — Tauri shell, SQLite, settings screen.
- [x] **M2**: diecastregistry.com collection sync.
- [x] **M3**: Lazy-enrich registry entries from detail pages.
- [x] **M4**: eBay direct integration (Browse API, watchlist sync, deal score, registry-search dialog for manual listing↔registry linking).
- [x] **M5**: Facebook Marketplace browser extension (Firefox + Chrome) —
  built, then removed for now.
- [ ] **M6**: Bid / Buy It Now actions (gated; requires eBay Buy API approval).
