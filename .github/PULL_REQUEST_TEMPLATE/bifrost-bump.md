Weekly Bifrost bump, opened by `.github/workflows/bump-bifrost.yml` via `scripts/bump-bifrost.sh`.
It moves the Gateway to the newest stable Bifrost release and pairs it with the newest upstream `bifrost` chart.

Merging releases nothing; releases stay manual tags (see `docs/runbooks/release.md`).
If CI fails because the chart has moved ahead of this release's config schema, fix it by hand on this branch.

- [ ] CI (`ci.yml`) passed on this branch: drift check, smoke test, chart render and kubeconform, e2e
- [ ] Did bifrost#6818/#7052 land? See the tracking issue (#66).
