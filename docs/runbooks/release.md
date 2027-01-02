# Cutting a release

A release is one git tag `vX.Y.Z`. [`release.yml`](../../.github/workflows/release.yml) publishes every artifact at exactly `X.Y.Z` ([ADR 0002](../adr/0002-lockstep-release-version-stamped-from-tag.md)):

- Gateway image `ghcr.io/jonmast/bifrost-with-plugins:X.Y.Z`. No `latest`, `X.Y` or `sha-` tags.
- Quota Service image `ghcr.io/jonmast/quota-service:X.Y.Z`, same tag rules.
- Blood Meridian image `ghcr.io/jonmast/blood-meridian:X.Y.Z`, same tag rules.
- Chart `oci://ghcr.io/jonmast/charts/bifrost-meridian` version `X.Y.Z`, with `appVersion` set to the Bifrost version of the `bifrost/` submodule, `bifrost.image.tag: X.Y.Z@sha256:<digest>` and the Quota Service and Blood Meridian image tags pinned the same way.
- Client Plugin `@jonmast/opencode-bifrost@X.Y.Z` on GitHub Packages npm (`npm.pkg.github.com`). `package.json` is stamped in CI only; `main` keeps `0.0.0` and `private: true`.
- Pi extension `@jonmast/pi-bifrost@X.Y.Z` on GitHub Packages npm, stamped the same way.
- A GitHub Release listing the Bifrost version, every image digest and both npm package versions.

Nothing is committed. `main` keeps `version: 0.0.0` and the `dev` image tag, and merges to `main` publish nothing.

## Steps

1. Make sure the PRs merged since the last release passed CI and the `bifrost/` submodule is at a stable `transports/vX.Y.Z` tag (the release fails otherwise). Merges to `main` don't run CI; to check `main` itself, run CI there with `gh workflow run ci.yml --ref main`. If the last merge changed the Gateway image's inputs, wait for its Main cache run on `main` to finish, or the release's Gateway check takes ~16 min longer.
2. Pick the version (see below) and push a signed tag on `main`:

   ```sh
   git tag -s v1.4.0 -m v1.4.0 origin/main && git push origin v1.4.0
   ```

3. Watch the Release workflow. It runs every shared check, whatever changed, pushes the images, stamps, checks and pushes the chart, stamps, builds and publishes the Client Plugin and the Pi extension, then creates the GitHub Release and writes its notes.
4. Bump the chart version in `k8s-conf`.

A failed release can be retried by re-running the workflow. A re-run skips publishing an npm package version that already exists. Don't reuse a version once its image, chart or npm package has been pushed; cut the next patch instead.

## Choosing the version

- **Patch:** mechanical bumps (Bifrost, dependencies, the upstream chart).
- **Minor:** new Plugins or behaviour changes.
- **Major:** a breaking change to the values or contract `k8s-conf` relies on.

The first release without Meridian is a major one: upgrading to it deletes the `meridian` Deployment, Service, ConfigMap and PVC, and the chart ignores `meridian.*` and `anthropicUpstream` values. Say so in its release notes and follow the chart README's [upgrade notes](../../charts/bifrost-meridian/README.md#upgrading-from-a-release-with-meridian) in `k8s-conf`. The old `ghcr.io/jonmast/meridian` package gets no new versions; leave its published versions in place for rollbacks.

## One-time: make the packages public

GHCR creates packages as private on first push. After the first release, make them public so `k8s-conf` can pull without credentials: on GitHub, go to your profile → Packages, open `bifrost-with-plugins`, `quota-service`, `blood-meridian` and `charts/bifrost-meridian`, then Package settings → Change visibility → Public. Later artifacts need the same once.

Making the npm packages public doesn't remove the need for a token: GitHub Packages npm always wants one with `read:packages` (see [client-plugin/README.md](../../client-plugin/README.md#install)).

## One-time: archive `@jonmast/opencode-cliproxyapi`

Once the first release with the Client Plugin is installed everywhere, retire the old plugin by hand (not automated):

1. If it was published to npmjs.com, `npm deprecate @jonmast/opencode-cliproxyapi "Replaced by @jonmast/opencode-bifrost from jonmast/bifrost-meridian"`. GitHub Packages doesn't support `npm deprecate`; there, leave the versions in place (or delete them from the package settings once nothing installs them).
2. Point its README at `@jonmast/opencode-bifrost`, then archive its repository (Settings → Archive this repository).
