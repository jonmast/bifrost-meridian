# Cutting a release

A release is one git tag `vX.Y.Z`. [`release.yml`](../../.github/workflows/release.yml) publishes every artifact at exactly `X.Y.Z` ([ADR 0002](../adr/0002-lockstep-release-version-stamped-from-tag.md)):

- Gateway image `ghcr.io/jonmast/bifrost-with-plugins:X.Y.Z`. No `latest`, `X.Y` or `sha-` tags.
- Quota Service image `ghcr.io/jonmast/quota-service:X.Y.Z`, same tag rules.
- Chart `oci://ghcr.io/jonmast/charts/bifrost-meridian` version `X.Y.Z`, with `appVersion` set to the Bifrost version of the `bifrost/` submodule, `bifrost.image.tag: X.Y.Z@sha256:<digest>` and the Quota Service image tag pinned the same way.
- A GitHub Release listing the Bifrost version and both image digests.

Nothing is committed. `main` keeps `version: 0.0.0` and the `dev` image tag, and merges to `main` publish nothing.

## Steps

1. Make sure `main` is green and the `bifrost/` submodule is at a stable `transports/vX.Y.Z` tag (the release fails otherwise).
2. Pick the version (see below) and tag `main`, either way:

   ```sh
   git tag v1.4.0 origin/main && git push origin v1.4.0
   # or
   gh release create v1.4.0 --target main --title v1.4.0 --notes ""
   ```

3. Watch the Release workflow. It runs the shared checks, pushes both images, stamps, checks and pushes the chart, then writes the release notes (replacing any notes given to `gh release create`).
4. Bump the chart version in `k8s-conf`.

A failed release can be retried by re-running the workflow. Don't reuse a version once its image or chart has been pushed; cut the next patch instead.

## Choosing the version

- **Patch:** mechanical bumps (Bifrost, dependencies, the upstream chart).
- **Minor:** new Plugins or behaviour changes.
- **Major:** a breaking change to the values or contract `k8s-conf` relies on.

## One-time: make the packages public

GHCR creates packages as private on first push. After the first release, make them public so `k8s-conf` can pull without credentials: on GitHub, go to your profile → Packages, open `bifrost-with-plugins`, `quota-service` and `charts/bifrost-meridian`, then Package settings → Change visibility → Public. Later artifacts need the same once.
