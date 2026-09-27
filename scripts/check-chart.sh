#!/bin/sh
# Build, lint, render and validate the umbrella chart against a Gateway image,
# then assert on the render:
#   - the Gateway runs the image under test
#   - every Plugin the chart enables exists in that image
#   - no Secret objects are rendered, and Meridian's PVC is the only volume
#   - Secret references use the fixed names
#   - the otel plugin traces to Phoenix as the chart intends
#   - Virtual Keys are enforced and none are rendered into config.json
#   - the bifrost-inference and bifrost-ui Ingresses route as intended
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
secret_names="bifrost-secrets bifrost-postgres-credentials postgres-superuser bifrost-phoenix-key meridian-api-key meridian-claude-token"

for f in "$@"; do
	set -- "$@" -f "$f"
	shift
done
set -- -f "$chart/ci/site-values.yaml" "$@"

# Helm 3 only builds dependencies from repos it knows about.
helm repo add bifrost https://maximhq.github.io/bifrost/helm-charts --force-update >/dev/null
helm dependency build "$chart"
helm lint "$chart" "$@"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# kubeconform only reads files with a YAML extension.
out="$tmp/render.yaml"
helm template bifrost-meridian "$chart" -n bifrost "$@" \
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

# Meridian's $HOME PVC is the only volume.
volumes=$(yq ea -N 'select((.kind == "PersistentVolumeClaim" and .metadata.name != "meridian") or .kind == "StatefulSet") | .metadata.name' "$out")
[ -z "$volumes" ] || fail "chart renders an unexpected PVC or StatefulSet: $volumes"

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

# Virtual Keys: enforced on inference, and none in config.json, so keys made
# in the dashboard live only in the DB and are never pruned.
enforce=$(echo "$config" | yq -p json '.client.enforce_auth_on_inference')
[ "$enforce" = "true" ] || fail "client.enforce_auth_on_inference is '$enforce', want true"
vks=$(echo "$config" | yq -p json '.governance.virtual_keys')
[ "$vks" = "null" ] || fail "config.json renders governance.virtual_keys"

# LAN routes: every inference prefix with no middleware, and / behind forward-auth.
# The prefix list is repeated on purpose, so an edit to the default is deliberate.
ingress() { yq ea -N "select(.kind == \"Ingress\" and .metadata.name == \"$1\") | $2" "$out"; }
inference_prefixes="/v1/ /openai/ /anthropic/ /genai/ /litellm/ /langchain/ /pydanticai/ /bedrock/ /cohere/ /typesafe/ /cursor/ /anthropic_passthrough/ /openai_passthrough/ /azure_passthrough/ /genai_passthrough/ /runware_passthrough/ /chatgpt_passthrough/"
got=$(ingress bifrost-inference '.spec.rules[].http.paths[].path' | tr '\n' ' ')
[ "$got" = "$inference_prefixes " ] || fail "bifrost-inference paths are '$got', want '$inference_prefixes'"
got=$(ingress bifrost-inference '.metadata.annotations["traefik.ingress.kubernetes.io/router.middlewares"]')
[ "$got" = "null" ] || fail "bifrost-inference has middleware '$got', want none"
got=$(ingress bifrost-ui '.spec.rules[].http.paths[].path')
[ "$got" = "/" ] || fail "bifrost-ui paths are '$got', want '/'"
got=$(ingress bifrost-ui '.metadata.annotations["traefik.ingress.kubernetes.io/router.middlewares"]')
[ "$got" = "bifrost-tinyauth@kubernetescrd" ] || fail "bifrost-ui middleware is '$got', want the site value"
got=$(ingress bifrost-ui '.metadata.annotations["cert-manager.io/cluster-issuer"]')
[ "$got" = "cf-jonmast" ] || fail "bifrost-ui cluster-issuer is '$got', want cf-jonmast"
got=$(ingress bifrost-inference '.metadata.annotations["cert-manager.io/cluster-issuer"]')
[ "$got" = "null" ] || fail "bifrost-inference also requests the certificate (issuer '$got'); only bifrost-ui should"
svc=$(yq ea -N 'select(.kind == "Service" and .metadata.labels["app.kubernetes.io/name"] == "bifrost") | .metadata.name' "$out" | head -1)
for name in bifrost-inference bifrost-ui; do
	for pair in '.spec.rules[].host:bifrost.homelab.jonmast.com' '.spec.tls[].secretName:bifrost-tls'; do
		path=${pair%%:*}
		want=${pair#*:}
		got=$(ingress "$name" "$path")
		[ "$got" = "$want" ] || fail "$name $path is '$got', want '$want'"
	done
	other=$(ingress "$name" ".spec.rules[].http.paths[].backend.service.name | select(. != \"$svc\")")
	[ -z "$other" ] || fail "$name routes to '$other', want the Gateway Service '$svc'"
done

plugins=$(echo "$config" | yq -p json '.plugins // [] | .[] | select(.enabled) | .path // ""')
for path in $plugins; do
	docker run --rm --entrypoint test "$image" -f "$path" ||
		fail "enabled Plugin $path is not in $image"
done
echo "Enabled Plugin paths checked: ${plugins:-none}"

[ "$failed" -eq 0 ] || exit 1
echo "Chart checks passed."
