#!/bin/sh
# Build, lint, render and validate the umbrella chart against a Gateway image,
# then assert on the render:
#   - the Gateway runs the image under test
#   - every Plugin the chart enables exists in that image
#   - no Secret objects are rendered
#   - Secret references use the fixed names
# Extra values files (e.g. ones enabling Plugins) may follow the image.
# Needs helm, kubeconform, docker and mikefarah yq v4.
# Usage: scripts/check-chart.sh <repository:tag> [values.yaml...]
set -eu

image=${1:?usage: $0 <repository:tag> [values.yaml...]}
shift
repo=${image%:*}
tag=${image##*:}
chart=charts/bifrost-meridian

extra=""
for f in "$@"; do
	extra="$extra -f $f"
done

helm dependency build "$chart"
# shellcheck disable=SC2086
helm lint "$chart" -f "$chart/ci/site-values.yaml" $extra

out=$(mktemp --suffix=.yaml)
trap 'rm -f "$out"' EXIT
# shellcheck disable=SC2086
helm template bifrost-meridian "$chart" -n bifrost \
	-f "$chart/ci/site-values.yaml" $extra \
	--set bifrost.image.repository="$repo" \
	--set bifrost.image.tag="$tag" >"$out"

kubeconform -strict -summary "$out"

failed=0
fail() {
	echo "FAIL: $*"
	failed=1
}

secrets=$(yq ea -N 'select(.kind == "Secret") | .metadata.name' "$out")
[ -z "$secrets" ] || fail "chart renders Secret objects: $secrets"

[ -z "$(yq ea -N 'select(.kind == "PersistentVolumeClaim" or .kind == "StatefulSet") | .metadata.name' "$out")" ] ||
	fail "chart renders a PVC or StatefulSet"

deploy='select(.kind == "Deployment" and .metadata.labels["app.kubernetes.io/name"] == "bifrost")'
got=$(yq ea -N "$deploy | .spec.template.spec.containers[] | select(.name == \"bifrost\") | .image" "$out")
[ "$got" = "$image" ] || fail "Gateway image is '$got', want '$image'"

refs=$(yq ea -N '.. | select(has("secretKeyRef")) | .secretKeyRef.name' "$out" | sort -u)
for r in $refs; do
	case $r in
	bifrost-secrets | bifrost-postgres-credentials | postgres-superuser) ;;
	*) fail "unexpected Secret reference '$r'" ;;
	esac
done
for want in bifrost-secrets bifrost-postgres-credentials postgres-superuser; do
	echo "$refs" | grep -qx "$want" || fail "no reference to Secret '$want'"
done

config=$(yq ea -N 'select(.kind == "ConfigMap" and .metadata.labels["app.kubernetes.io/name"] == "bifrost" and has("data") and (.data | has("config.json"))) | .data["config.json"]' "$out")

initenv="$deploy | .spec.template.spec.initContainers[] | select(.name == \"postgres-init\") | .env[]"
for pair in INIT_POSTGRES_HOST:host INIT_POSTGRES_USER:user INIT_POSTGRES_DBNAME:db_name; do
	var=${pair%%:*}
	key=${pair#*:}
	init=$(yq ea -N "$initenv | select(.name == \"$var\") | .value" "$out")
	for store in config_store logs_store; do
		cfg=$(echo "$config" | yq -p json ".$store.config.$key")
		[ "$init" = "$cfg" ] || fail "postgres-init $var='$init' but $store.$key='$cfg'"
	done
done

plugins=$(echo "$config" | yq -p json '.plugins // [] | .[] | select(.enabled) | .path // ""')
for path in $plugins; do
	docker run --rm --entrypoint test "$image" -f "$path" ||
		fail "enabled Plugin $path is not in $image"
done
echo "Enabled Plugin paths checked: ${plugins:-none}"

[ "$failed" -eq 0 ] || exit 1
echo "Chart checks passed."
