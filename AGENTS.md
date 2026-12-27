# Repository Guidelines

## Project Structure

Kiteline is a pnpm workspace using strict TypeScript and ESM:

- `packages/server/src/`: HTTP/WebSocket service and SQLite storage.
- `packages/agent/src/`: device operations; `packages/terminal-recorder/src/`: tmux recording.
- `packages/cli/src/`: remote `kiteline` CLI.
- `packages/shared/src/`: protocols and platform helpers.
- `packages/web/src/`: React/Vite/Tailwind workbench; `packages/web/public/`: static assets.
- `native/`, `installer/`, `scripts/`, `release/`, `deploy/`: native components, installation, builds, release inputs, deployment examples.

The browser communicates through the server; agents initiate outbound connections. Start with [the documentation map](docs/README.md). Follow [architecture](docs/design/architecture.md) and [protocol](docs/design/protocol.md) when changing RPC, events, channels, or routes.

## Build, Test, and Development Commands

Develop on Linux x64/arm64 using Node and pnpm versions from `package.json`. [Setup](docs/development/setup.md) lists native prerequisites. Run from the repository root:

- `corepack enable pnpm`; `pnpm install --frozen-lockfile`: enable pnpm and install dependencies.
- `pnpm native:build`: prepare native tools in `dist/native/`.
- `pnpm build`: compile packages and build the web app.
- `KITELINE_DATA_DIR=/var/tmp/kiteline-dev/server pnpm dev`: start watchers, server, and Vite at `http://localhost:5173`.
- `pnpm typecheck`, `pnpm lint`, `pnpm format:check`: check types, ESLint rules, and formatting; `pnpm format` rewrites files.

Run the agent separately per the setup guide, using `KITELINE_AGENT_HOME=/var/tmp/kiteline-dev/agent` to keep development identity separate.

## Coding Style & Naming Conventions

Use two-space indentation, double quotes, semicolons, and Prettier's 100-column width with trailing commas. Follow existing kebab-case filenames, PascalCase components, and `useX` hooks. Reuse `packages/web/src/components/ui/`; do not regenerate with shadcn CLI. Keep `en.ts` and `zh-CN.ts` synchronized in `packages/web/src/i18n/`. Preserve Chromium 111 compatibility. Follow [UI copy rules](docs/design/interaction.md#界面文字).

Use braces for every control statement body and declare one variable per statement. Separate top-level declarations and logical steps with blank lines, including around multiline declarations and expressions. Avoid nested ternaries and give magic numbers meaningful constant names. Run `pnpm lint --fix` before `pnpm format`.

## Testing Guidelines

Vitest test locations are defined in [vitest.config.ts](vitest.config.ts); `packages/web/test/*.typecheck.ts` are checked by `pnpm typecheck`. Add focused behavior tests for changed contracts. Run `pnpm test` after `pnpm native:build` and `pnpm build`, with Git >=2.25; target files with `pnpm test packages/agent/test/git-read.test.ts`. After changing workbench layout, focus, scrolling or a [covered flow](scripts/browser/workbench.test.ts), and before releases, also run [`pnpm test:browser`](docs/development/setup.md#检查与测试). See [GitHub Actions](docs/development/release.md#github-actions) for CI coverage. Check UI changes in current Chrome and Chromium 111 at desktop/mobile sizes; verify terminal input on Android Chrome. For installer/native changes, test final [release packages](docs/development/release.md) on affected platforms.

## Commit & Pull Request Guidelines

Use English Conventional Commit subjects, e.g. `fix(agent): reject unknown CLI arguments`. Keep changes focused. Describe behavior and verification in PRs; include relevant issues and UI screenshots where useful.

## Documentation

Most changes need no documentation change. Add prose only when you can name a reader who would otherwise do the wrong thing. Prefer replacing or shortening existing text to adding a sentence.

- **User guides** (`README`, `docs/guide/`) help readers act and decide. Cover prerequisites, data loss, security exposure, irreversible effects and recovery. Leave out implementation details, rare cases that fail safely and what the interface, `--help` or an error explains in time to act.
- **[Reference](docs/guide/reference.md)** covers exit codes, environment variables, configuration, limits, file locations and who runs each maintenance command. `--help` owns command options and result fields.
- **Design docs** (`docs/design/`) cover contracts between components, ownership of state, invariants and reasons for trade-offs. Keep rules that only make sense when both ends are read together. Leave out step-by-step descriptions, field lists, constants and single-module behavior a test already asserts.
- **Code comments** explain a non-obvious reason for a local implementation in one or two lines of English.
- **Tests** specify exact behavior, thresholds, ordering and edge cases.

Describe only the current version. Leave changelogs, release notes, migration notes and comparisons with older behavior to Git history.

State each full rule once and link to it. Repeat a short warning where the reader acts if needed. Fix text that becomes wrong and delete text that becomes unnecessary. Keep each guide aligned with its `.en.md` counterpart. The web app links to guide headings (search `docs/guide/` in `packages/web/src/`). Update those links when renaming or moving a heading. Keep license notices and source attribution.
