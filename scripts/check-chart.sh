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
#   - the Gateway and Sextant share the setup token from bifrost-setup-token
#   - Sextant runs $QUOTA_IMAGE (default: the chart's), reads the Gateway, names
#     its own host as PUBLIC_URL, and
#     serves quota.homelab.jonmast.com over TLS: /v1/quota, /v1/usage,
#     /v1/cache and /healthz with no middleware, everything else behind forward-auth
#   - both Meridian containers run $MERIDIAN_IMAGE (default: the chart's), our
#     patched image (ADR 0003)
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
secret_names="bifrost-secrets bifrost-postgres-credentials postgres-superuser bifrost-phoenix-key meridian-api-key meridian-claude-token quota-postgres-credentials bifrost-setup-token"
quota_image=${QUOTA_IMAGE:-}
meridian_image=${MERIDIAN_IMAGE:-}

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
	${quota_image:+--set quota-service.controllers.quota-service.containers.app.image.tag="${quota_image##*:}"} \
	${meridian_image:+--set meridian.controllers.meridian.containers.app.image.repository="${meridian_image%:*}"} \
	${meridian_image:+--set meridian.controllers.meridian.containers.app.image.tag="${meridian_image##*:}"} \
	${meridian_image:+--set meridian.controllers.meridian.containers.retention.image.repository="${meridian_image%:*}"} \
	${meridian_image:+--set meridian.controllers.meridian.containers.retention.image.tag="${meridian_image##*:}"} >"$out"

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

# The setup token: config.json reads it from the env, filled from bifrost-setup-token.
got=$(echo "$config" | yq -p json '.setup_token')
[ "$got" = "env.BIFROST_SETUP_TOKEN" ] || fail "config.json setup_token is '$got', want env.BIFROST_SETUP_TOKEN"
got=$(yq ea -N "$deploy | .spec.template.spec.containers[] | select(.name == \"bifrost\") | .env[] | select(.name == \"BIFROST_SETUP_TOKEN\") | .valueFrom.secretKeyRef.name" "$out")
[ "$got" = "bifrost-setup-token" ] || fail "Gateway BIFROST_SETUP_TOKEN comes from '$got', want Secret bifrost-setup-token"

# GitHub Copilot: config.json reads its token from the env, filled from bifrost-secrets.
got=$(echo "$config" | yq -p json '.providers["github-copilot"].keys[0].value')
[ "$got" = "env.GITHUB_COPILOT_TOKEN" ] || fail "github-copilot provider value is '$got', want env.GITHUB_COPILOT_TOKEN"
got=$(yq ea -N "$deploy | .spec.template.spec.containers[] | select(.name == \"bifrost\") | .env[] | select(.name == \"GITHUB_COPILOT_TOKEN\") | .valueFrom.secretKeyRef.name" "$out")
[ "$got" = "bifrost-secrets" ] || fail "Gateway GITHUB_COPILOT_TOKEN comes from '$got', want Secret bifrost-secrets"

# Sextant: image, fixed Secret names, the Gateway it reads, and two Ingresses
# on one TLS host: Quota and /healthz open, everything else behind forward-auth.
quota='select(.metadata.labels["app.kubernetes.io/name"] == "quota-service")'
for kind in Deployment Service Ingress; do
	[ -n "$(yq ea -N "$quota | select(.kind == \"$kind\") | .metadata.name" "$out")" ] || fail "no Sextant $kind rendered"
done
qc="$quota | select(.kind == \"Deployment\") | .spec.template.spec.containers[0]"
got=$(yq ea -N "$qc | .image" "$out")
[ -z "$quota_image" ] || [ "$got" = "$quota_image" ] || fail "Sextant image is '$got', want '$quota_image'"
case "$got" in ghcr.io/jonmast/quota-service:*) ;; *) fail "Sextant image is '$got'" ;; esac
for pair in MERIDIAN_API_KEY:meridian-api-key OPENCODE_GO_API_KEY:bifrost-secrets COPILOT_TOKEN:bifrost-secrets BIFROST_SETUP_TOKEN:bifrost-setup-token PGUSER:quota-postgres-credentials PGPASSWORD:quota-postgres-credentials; do
	var=${pair%%:*}
	want=${pair#*:}
	got=$(yq ea -N "$qc | .env[] | select(.name == \"$var\") | .valueFrom.secretKeyRef.name" "$out")
	[ "$got" = "$want" ] || fail "Sextant $var comes from '$got', want Secret $want"
done
port=$(yq ea -N "$deploy | .spec.template.spec.containers[] | select(.name == \"bifrost\") | .ports[] | select(.name == \"http\") | .containerPort" "$out")
got=$(yq ea -N "$qc | .env[] | select(.name == \"BIFROST_URL\") | .value" "$out")
[ "$got" = "http://$svc:$port" ] || fail "Sextant BIFROST_URL is '$got', want the Gateway Service http://$svc:$port"
got=$(yq ea -N "$qc | .env[] | select(.name == \"BIFROST_DASHBOARD_URL\") | .value" "$out")
want="https://$(ingress bifrost-ui '.spec.rules[].host')"
[ "$got" = "$want" ] || fail "Sextant BIFROST_DASHBOARD_URL is '$got', want '$want' (routes.host)"
got=$(yq ea -N "$qc | .env[] | select(.name == \"PUBLIC_URL\") | .value" "$out")
want="https://$(ingress quota-service-ui '.spec.rules[].host')"
[ "$got" = "$want" ] || fail "Sextant PUBLIC_URL is '$got', want '$want' (its own Ingress host)"
for probe in livenessProbe readinessProbe; do
	got=$(yq ea -N "$qc | .$probe.httpGet.path" "$out")
	[ "$got" = "/healthz" ] || fail "Sextant $probe path is '$got', want /healthz"
done
for name in quota-service-app quota-service-ui; do
	got=$(ingress "$name" '.spec.rules[].host')
	[ "$got" = "quota.homelab.jonmast.com" ] || fail "$name host is '$got'"
	got=$(ingress "$name" '.spec.tls[] | select(.hosts[] == "quota.homelab.jonmast.com") | .secretName')
	[ "$got" = "quota-tls" ] || fail "$name has no TLS Secret quota-tls for quota.homelab.jonmast.com"
done
got=$(ingress quota-service-app '.spec.rules[].http.paths[] | .path + ":" + .pathType' | tr '\n' ' ')
[ "$got" = "/v1/quota:Prefix /v1/usage:Prefix /v1/cache:Prefix /healthz:Exact " ] || fail "quota-service-app paths are '$got', want /v1/quota, /v1/usage and /v1/cache (Prefix) and /healthz (Exact)"
got=$(ingress quota-service-app '.metadata.annotations // {} | keys | .[] | select(test("middleware|auth"))')
[ -z "$got" ] || fail "quota-service-app has auth/middleware annotations: $got"
got=$(ingress quota-service-app '.metadata.annotations["cert-manager.io/cluster-issuer"]')
[ "$got" = "cf-jonmast" ] || fail "quota-service-app cluster-issuer is '$got', want cf-jonmast"
got=$(ingress quota-service-ui '.spec.rules[].http.paths[].path')
[ "$got" = "/" ] || fail "quota-service-ui paths are '$got', want '/'"
got=$(ingress quota-service-ui '.metadata.annotations["traefik.ingress.kubernetes.io/router.middlewares"]')
[ "$got" = "bifrost-tinyauth@kubernetescrd" ] || fail "quota-service-ui middleware is '$got', want the site value"
got=$(ingress quota-service-ui '.metadata.annotations["cert-manager.io/cluster-issuer"]')
[ "$got" = "null" ] || fail "quota-service-ui also requests the certificate (issuer '$got'); only quota-service-app should"
if helm template bifrost-meridian "$chart" -n bifrost "$@" \
	--set 'quota-service.ingress.ui.annotations.traefik\.ingress\.kubernetes\.io/router\.middlewares=' >/dev/null 2>&1; then
	fail "chart renders Sextant's UI Ingress without a forward-auth middleware"
fi

# Meridian: the app and retention containers both run our patched image.
mc='select(.kind == "Deployment" and .metadata.labels["app.kubernetes.io/name"] == "meridian") | .spec.template.spec.containers[]'
for c in app retention; do
	got=$(yq ea -N "$mc | select(.name == \"$c\") | .image" "$out")
	[ -z "$meridian_image" ] || [ "$got" = "$meridian_image" ] || fail "Meridian $c image is '$got', want '$meridian_image'"
	case "$got" in ghcr.io/jonmast/meridian:*) ;; *) fail "Meridian $c image is '$got', want ghcr.io/jonmast/meridian" ;; esac
done

plugins=$(echo "$config" | yq -p json '.plugins // [] | .[] | select(.enabled) | .path // ""')
for path in $plugins; do
	docker run --rm --entrypoint test "$image" -f "$path" ||
		fail "enabled Plugin $path is not in $image"
done
echo "Enabled Plugin paths checked: ${plugins:-none}"

[ "$failed" -eq 0 ] || exit 1
echo "Chart checks passed."
