# Release notes

## Unreleased

### CLI script updates

Update scripts from earlier releases: local `terminal new` is now `terminal create`, and `terminal end SESSION_ID` is now `terminal end --workspace W --session S`. Local lists and errors use the same readable text and `--json` envelopes as the remote CLI, replacing tab-separated lists and `code: message` errors. `inspect`, `wait --record-id`, and `snapshot --if-changed` have been removed. Use workspace/terminal list, root state waits, and snapshot or `wait --mode change` respectively. No aliases or old output formats remain. Remote send/end require explicit `--session`.

Scripts relying on the former quiet default must use explicit `terminal wait --mode quiet`. Continuations move from `result.verification` to the envelope's top-level `verification`. `create --wait` writes its session ID to stderr immediately, so keep stderr separate when parsing JSON stdout. See the [reference](guide/reference.en.md#terminals-and-workspaces) for current wait and result rules.
