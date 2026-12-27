# bifrost-meridian

## Testing

Run checks with `scripts/check.sh [part...]` (`--help` lists the parts). CI runs the same parts, and the README's Checks section has the full table. The script sets up the toolchain, `GOWORK=off` and rootless Podman for you, so prefer it to raw `go test` or `bun test`. Here is what it handles:

- Missing tools (Go isn't installed globally here): it re-runs itself in `nix develop`.
- The `bifrost/` submodule: if it isn't checked out, `go.work` breaks Go commands. Run `git submodule update --init`.
- Docker is rootless Podman: it sets `DOCKER_HOST` and `TESTCONTAINERS_RYUK_DISABLED` for testcontainers.

For a single Go test, enter the dev shell (`nix develop`) and run the test with the env vars from the module's README.

## Releases

Use annotated tags with `-m` (`git tag -s vX.Y.Z -m vX.Y.Z`), or git hangs in an editor.

## Agent skills

### Blood

`.opencode/skills/blood/` is Blood's own skill, copied from anomalyco/blood at `v0.0.25` (MIT, its `LICENSE` alongside). Load it before touching `blood-meridian/`. When the pinned Blood version in `blood-meridian/scripts/blood` changes, copy the skill from the matching tag.

### Issue tracker

Issues live in GitHub Issues on `jonmast/bifrost-meridian`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
