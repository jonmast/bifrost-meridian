#!/bin/sh
# Build, lint, render and validate the umbrella chart against a Gateway image,
# then assert on the render:
#   - the Gateway runs the image under test
#   - every Plugin the chart enables exists in that image
#   - no Secret objects are rendered
#   - Secret references use the fixed names
#   - the otel plugin traces to Phoenix as the chart intends
#   - the Quota Service runs $QUOTA_IMAGE (default: the chart's) and its
#     Ingress serves quota.homelab.jonmast.com over TLS with no middleware
# Extra values files (e.g. ones enabling Plugins) may follow the image.
# Needs helm, kubeconform, docker and mikefarah yq v4.
# Usage: scripts/check-chart.sh <repository:tag> [values.yaml...]
set -eu

image=${1:?usage: $0 <repository:tag> [values.yaml...]}
shift
repo=${image%:*}
tag=${image##*:}
root=$(cd "$(dirname "$0")/.." && pwd)
chart="$root/charts/bifrost-meridian"
secret_names="bifrost-secrets bifrost-postgres-credentials postgres-superuser bifrost-phoenix-key meridian-api-key quota-postgres-credentials"
quota_image=${QUOTA_IMAGE:-}

for f in "$@"; do
	set -- "$@" -f "$f"
	shift
done
set -- -f "$chart/ci/site-values.yaml" "$@"

# Helm 3 only builds dependencies from repos it knows about.
helm repo add bifrost https://maximhq.github.io/bifrost/helm-charts --force-update >/dev/null
helm repo add bjw-s https://bjw-s-labs.github.io/helm-charts --force-update >/dev/null
helm dependency build "$chart"
helm lint "$chart" "$@"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# kubeconform only reads files with a YAML extension.
out="$tmp/render.yaml"
helm template bifrost-meridian "$chart" -n bifrost "$@" \
	--set bifrost.image.repository="$repo" \
	--set bifrost.image.tag="$tag" \
	${quota_image:+--set quota-service.controllers.quota-service.containers.app.image.repository="${quota_image%:*}"} \
	${quota_image:+--set quota-service.controllers.quota-service.containers.app.image.tag="${quota_image##*:}"} >"$out"

kubeconform -strict -summary "$out"

failed=0
fail() {
	echo "FAIL: $*"
	failed=1
}

secrets=$(yq ea -N 'select(.kind == "Secret") | .metadata.name' "$out")
[ -z "$secrets" ] || fail "chart renders Secret objects: $secrets"

volumes=$(yq ea -N 'select(.kind == "PersistentVolumeClaim" or .kind == "StatefulSet") | .metadata.name' "$out")
[ -z "$volumes" ] || fail "chart renders a PVC or StatefulSet: $volumes"

deploy='select(.kind == "Deployment" and .metadata.labels["app.kubernetes.io/name"] == "bifrost")'
gateway_image=$(yq ea -N "$deploy | .spec.template.spec.containers[] | select(.name == \"bifrost\") | .image" "$out")
[ "$gateway_image" = "$image" ] || fail "Gateway image is '$gateway_image', want '$image'"

refs=$(yq ea -N '.. | select(tag == "!!map" and has("secretKeyRef")) | .secretKeyRef.name' "$out" | sort -u)
for r in $refs; do
	case " $secret_names " in
	*" $r "*) ;;
	*) fail "unexpected Secret reference '$r'" ;;
	esac
done
for want in $secret_names; do
	echo "$refs" | grep -qx "$want" || fail "no reference to Secret '$want'"
done

configmap='select(.kind == "ConfigMap" and .metadata.labels["app.kubernetes.io/name"] == "bifrost" and .data["config.json"] != null)'
config=$(yq ea -N "$configmap | .data[\"config.json\"]" "$out")
[ -n "$config" ] || fail "no Gateway config.json rendered"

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

# Phoenix tracing: the otel plugin's config, and its auth from bifrost-phoenix-key.
otel=$(echo "$config" | yq -p json -o json -I0 '.plugins // [] | .[] | select(.name == "otel" and .enabled)')
if [ -z "$otel" ]; then
	fail "otel plugin not enabled"
else
	for pair in \
		'.config.collector_url:http://phoenix-svc.phoenix.svc.cluster.local:6006/v1/traces' \
		'.config.protocol:http' \
		'.config.trace_type:genai_extension' \
		'.config.headers.Authorization:env.PHOENIX_OTLP_AUTH' \
		'.config.headers["x-project-name"]:bifrost' \
		'.config.group_traces_by_session:true' \
		'.config.plugin_span_filter.mode:include' \
		'.config.plugin_span_filter.plugins | length:0' \
		'.config.export_overhead_spans:false'; do
		path=${pair%%:*}
		want=${pair#*:}
		got=$(echo "$otel" | yq -p json "$path")
		[ "$got" = "$want" ] || fail "otel $path is '$got', want '$want'"
	done
fi
auth=$(yq ea -N "$deploy | .spec.template.spec.containers[] | select(.name == \"bifrost\") | .env[] | select(.name == \"PHOENIX_OTLP_AUTH\") | .valueFrom.secretKeyRef.name" "$out")
[ "$auth" = "bifrost-phoenix-key" ] || fail "PHOENIX_OTLP_AUTH comes from '$auth', want Secret bifrost-phoenix-key"

# Quota Service: image, fixed Secret names, and an Ingress with TLS and no auth.
quota='select(.metadata.labels["app.kubernetes.io/name"] == "quota-service")'
for kind in Deployment Service Ingress; do
	[ -n "$(yq ea -N "$quota | select(.kind == \"$kind\") | .metadata.name" "$out")" ] || fail "no Quota Service $kind rendered"
done
qc="$quota | select(.kind == \"Deployment\") | .spec.template.spec.containers[0]"
got=$(yq ea -N "$qc | .image" "$out")
[ -z "$quota_image" ] || [ "$got" = "$quota_image" ] || fail "Quota Service image is '$got', want '$quota_image'"
case "$got" in ghcr.io/jonmast/quota-service:*) ;; *) fail "Quota Service image is '$got'" ;; esac
for pair in MERIDIAN_API_KEY:meridian-api-key OPENCODE_GO_API_KEY:bifrost-secrets PGUSER:quota-postgres-credentials PGPASSWORD:quota-postgres-credentials; do
	var=${pair%%:*}
	want=${pair#*:}
	got=$(yq ea -N "$qc | .env[] | select(.name == \"$var\") | .valueFrom.secretKeyRef.name" "$out")
	[ "$got" = "$want" ] || fail "Quota Service $var comes from '$got', want Secret $want"
done
for probe in livenessProbe readinessProbe; do
	got=$(yq ea -N "$qc | .$probe.httpGet.path" "$out")
	[ "$got" = "/healthz" ] || fail "Quota Service $probe path is '$got', want /healthz"
done
qi="$quota | select(.kind == \"Ingress\")"
got=$(yq ea -N "$qi | .spec.rules[].host" "$out")
[ "$got" = "quota.homelab.jonmast.com" ] || fail "Quota Service Ingress host is '$got'"
got=$(yq ea -N "$qi | .spec.tls[] | select(.hosts[] == \"quota.homelab.jonmast.com\") | .secretName" "$out")
[ -n "$got" ] || fail "Quota Service Ingress has no TLS for quota.homelab.jonmast.com"
got=$(yq ea -N "$qi | .metadata.annotations[\"cert-manager.io/cluster-issuer\"]" "$out")
[ "$got" = "cf-jonmast" ] || fail "Quota Service Ingress cluster-issuer is '$got', want cf-jonmast"
got=$(yq ea -N "$qi | .metadata.annotations // {} | keys | .[] | select(test(\"middleware|auth\"))" "$out")
[ -z "$got" ] || fail "Quota Service Ingress has auth/middleware annotations: $got"

plugins=$(echo "$config" | yq -p json '.plugins // [] | .[] | select(.enabled) | .path // ""')
for path in $plugins; do
	docker run --rm --entrypoint test "$image" -f "$path" ||
		fail "enabled Plugin $path is not in $image"
done
echo "Enabled Plugin paths checked: ${plugins:-none}"

[ "$failed" -eq 0 ] || exit 1
echo "Chart checks passed."
