# Lockstep release version, stamped from the git tag

A release is one git tag `vX.Y.Z`, and every artifact it produces carries that same version: the Gateway image `ghcr.io/jonmast/bifrost-with-plugins:X.Y.Z` and the chart `oci://ghcr.io/jonmast/charts/bifrost-meridian` `X.Y.Z`. The chart version is what `k8s-conf` pins, so this makes "which image does this chart run" answerable at a glance. Versions aren't committed. `Chart.yaml` stays at `version: 0.0.0` and the values hold a `dev` image tag. At release time CI stamps in `version`, `appVersion` (the Bifrost `transports/vX` version from the submodule) and `bifrost.image.tag: X.Y.Z@sha256:<digest>`, and only then packages the chart. A digest isn't known until the image is pushed, and stamping at release is the only way to pin it without a second commit.

## Considered Options

- **Image tag carries the Bifrost version (`2.2.3-1`), chart versioned separately:** rejected. `-1` is a semver prerelease, and Renovate's docker versioning treats a suffix as a compatibility marker, so ordering and bump PRs get messy.
- **Independent image and chart semvers:** rejected. The chart/image pair would be a second mapping to track.
- **Versions committed in a release PR:** rejected. It adds a release-PR step and can't include the digest.

## Consequences

- `Chart.yaml` and `values.yaml` on `main` never show the released version, which is deliberate. The tag and the GitHub Release are the record.
- Any other image this repo later ships (for example the Quota Service) is released at the same `X.Y.Z`.
- The Client Plugins (`@jonmast/opencode-bifrost` and the Pi extension `@jonmast/pi-bifrost`, on GitHub Packages npm) are released at the same `X.Y.Z`. Their `package.json` files on `main` stay at `0.0.0` and `private: true`; CI stamps both.
- Semver meaning: patch for mechanical bumps, minor for new Plugins or behaviour changes, major for breaking changes to the values or contract that `k8s-conf` relies on.

See [Plugin build and release pipeline](https://github.com/jonmast/bifrost-meridian/issues/13).
