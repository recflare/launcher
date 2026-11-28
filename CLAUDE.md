# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

RecFlare Launcher: a Windows x64 Electron app that installs and launches the RecFlare game and hosts RecFlare Studio (Unity Hub/editor setup, Studio template updates, project creation). The Studio half is built on a recovered PatchKit launcher framework that is checked in as editable source; the RecFlare half (`src/recflare`, `src/renderer`) is written from scratch on top of it.

## Commands

Needs Node >= 22.12, Python >= 3.12, the .NET 10 SDK; the installer also needs NSIS 3 and 7-Zip. `.npmrc` sets `ignore-scripts=true` and `save-exact=true`.

```powershell
npm ci
npm run fetch:runtime      # downloads Electron (version in config/runtime.json) into build/runtimes
npm run package            # dotnet publish updater + esbuild bundle + assemble dist/RecFlare Launcher
npm start                  # package, then launch the packaged exe (there is no dev server / hot reload)
npm run package:installer  # also builds dist/RecFlareLauncher-Setup.exe and .sha256 (NSIS)

npm test                                     # node --test tests/*.test.cjs
node --test tests/workflows.test.cjs         # one file
node --test --test-name-pattern "routing" tests/*.test.cjs   # one test by name
npm run test:managed       # .NET updater tests (updater/tests)
npm run test:installer     # Python unittest + installer validation
npm run check              # node --check syntax pass over renderer and src/recflare files
npm run validate           # smoke-launches the packaged exe in an isolated root (needs `npm run package` first)
npm run validate:updater   # same, against a local fixture distribution server
npm run check:source       # audits committable files for private paths, credentials, binaries
build.cmd                  # package + npm test + test:managed
```

`npm run assets` regenerates `src/renderer/icons.js` and `src/renderer/fonts/` (both gitignored) from `lucide-static` and fontsource; it runs as part of `npm run build`. To use a new Lucide icon, add its name to the `ICONS` list in `scripts/assets.js`.

## Architecture

### Build pipeline (`scripts/`)

- `build.mjs` bundles `src/bootstrap.cjs` with esbuild into `build/source-app/main.js` and copies `src/renderer` verbatim to `build/source-app/theme`. Its plugin does three non-obvious things:
  - **Vendor overlay**: any file loaded from `node_modules/<pkg>` is replaced by `src/vendor/<pkg>@<version>/<same relative path>` when that file exists. Edit `src/vendor`, never `node_modules`. The `troy-*` and `patchkit-launcher2-*` framework packages are `file:src/vendor/...` dependencies, and the build fails if any of them points at a registry.
  - **Aliases**: `@recovered/policy` → `src/policy.cjs`, `@recovered/network` → `src/network.cjs`, `@recovered/updater` → `src/updater/bridge.cjs`, `@recovered/marshal` → `src/updater/marshal.cjs`, `@recovered/routing-repair` → `src/platform/routing-repair.cjs`, `ps-list` → `src/platform/processes.cjs`, `electron-app-universal-protocol-client` → `src/platform/protocol.cjs`, `recroom-studio-launcher-api-foundation` → `src/api/$index.js`.
  - The build throws if a native Node addon (ffi-napi, ref-napi, …) ends up in the bundle. There are no native addons; keep it that way.
- `config/assets.json` holds SHA-256 hashes of everything under `assets/`; the build fails on mismatch, so update the hash when changing artwork.
- `package.mjs` publishes the .NET updater, runs the build, copies the hash-verified Electron runtime, stamps the exe with rcedit, packs `app.asar`, and writes `build-manifest.json` (per-file hashes consumed by the installer build). Debug artifacts (`.map`, `.pdb`) must not reach `dist`.
- `build-installer.py` generates the NSIS file lists from `build-manifest.json` and compiles `installer/setup.nsi`.

### Runtime layers

`src/bootstrap.cjs` is the entry point. Order matters: it pins the userData path, attaches `network.cjs`, decides portable vs. installed mode, runs routing repair, then loads `src/recflare/main.cjs` followed by `src/launcher/main.js`.

- **`src/recflare/`** — RecFlare-specific main-process code. `main.cjs` (device sign-in with tokens in Electron `safeStorage`, rooms, window controls, migration from old launchers), `game.cjs` (game install/patch/play), `update.cjs` (self-update from GitHub Releases, verified by SHA-256). Handlers are registered with `handle('name', fn)` as IPC channel `RecFlareLauncher.<name>` and reply `{execResult}` or `{execErrorInfo}` — the same envelope the PatchKit framework uses.
- **`src/launcher/` + `src/api/`** — the Studio engine: compiled-TypeScript-style CommonJS (one function per file) on the PatchKit Launcher2 framework. Each function has a contract in `src/api/<name>-def.js` (`defineManagedFunc`), an implementation in `src/launcher/<name>.js` (`declareManagedFunc().def(...).execute(...)`), and must be registered with `exportApiFunc` in `src/launcher/main.js`. These are callable from the page as `RecroomStudioLauncher.<name>`; framework built-ins are `PatchKitLauncher2.<name>`.
- **`src/renderer/`** — the page: plain HTML/CSS/JS, no framework and no bundling. `app.js` owns the shell and the RecFlare views; `studio.js` owns the Studio view. Both reach the main process only through `window.sendPatchKitLauncher2ApiFuncRequest(fullname, args)` (wrapped as `call`) and receive pushes via `window.onRecFlareLauncherEvent`. The window and preload script come from `src/vendor/patchkit-launcher2-base`.
- **`src/policy.cjs`, `src/network.cjs`** — routing. `network.cjs` redirects Rec Room hostnames to the matching `recflare.net` host and blocks the original telemetry hosts. `policy.cjs` reroutes PatchKit API/cache URLs to the Studio distribution origin **only** for the app whose secret hash matches the manifest, reads overrides from `services.ini` (`RECROOM_STUDIO_PATCH_CONFIG`), and validates Studio template files against the approved hashes in `config/template-manifest.json` / `config/template-releases.json` before project creation.
- **`src/platform/`** — Windows specifics: Unity discovery, process listing, protocol registration, install detection, and `routing-repair.cjs` (rewrites Studio project/profile routing; runs at startup and before opening a project).
- **Updater (`src/updater/`, `src/managed/`, `updater/`)** — the PatchKit update engine is C# compiled from `src/managed/**` by `updater/RecFlare.Updater.csproj` into a self-contained `RecFlare.Updater.exe`. `src/updater/bridge.cjs` spawns it and speaks JSON-lines RPC over stdin/stdout (`{id, method, args}`), presenting the result to the framework through a Proxy shaped like the original native binding. NuGet restore is in locked mode; regenerate `updater/packages.lock.json` explicitly when changing packages.

### Portable vs. installed mode

Unless the exe sits in an integrated install (or `--register-integration` is passed), the launcher runs portable: state lives in a `data` directory beside the exe and registry/protocol integration is skipped (`STUDIO_LAUNCHER_PORTABLE_ROOT`). `STUDIO_LAUNCHER_VALIDATION_ROOT` forces an isolated root for `npm run validate`.

### Compatibility identifiers

Many internal names are deliberately still the originals — `recroom-studio-launcher` (config id, protocol, bundled package name), `RecroomStudioLauncher.*` API namespace, `RECROOM_STUDIO_PATCH_CONFIG`, registry keys, metadata filenames, version `3.0.0` in the bundled `package.json`/manifest. Installed launchers and the Studio SDK depend on them; do not rename without adding a migration. The user-visible launcher version is `version` in the root `package.json`.

## Tests

`tests/harness.cjs` loads a single source file in a `vm` context with a mocked `require`: relative and `@recovered/*` imports must be supplied explicitly (otherwise `Unmocked dependency: …`), and `framework()` fakes the `./$` PatchKit module. New `src/launcher` functions are tested this way rather than by booting Electron. Test fixtures are written under `validation/` (gitignored).

## Releasing

Bump `version` in `package.json`, commit, then push a `v<version>` tag. `.github/workflows/release.yml` builds the installer, runs `npm test` and `test:managed`, and publishes a GitHub release with `RecFlareLauncher-Setup.exe` and its `.sha256` (it fails if the tag does not match `package.json`). It can also be started manually from the Actions tab, which tags the chosen ref itself. Installed launchers self-update from the latest release of the repo named by `REPO` in `src/recflare/update.cjs`, looking for exactly those two asset names.

## Notes

- `docs/architecture.md` is partly out of date: it describes a React/TSX renderer, `updater/Recovered.Updater.csproj`, and a `test:renderer` script, none of which exist now. Trust the code and this file over it. `docs/configuration.md` covers `config/` and `services.ini`.
- Local-only inputs are gitignored and must stay out of commits: `services.ini`, `*.local.json`, `*.local.ini`, `/inputs/`, `/tools/`, `/.local/`. `npm run check:source` enforces this.
