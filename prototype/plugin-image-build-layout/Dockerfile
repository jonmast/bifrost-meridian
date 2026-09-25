# PROTOTYPE, throwaway. Answers ticket #8 "Plugin image build layout".
#
# One Dockerfile, one version pin, builds a dynamically-linked bifrost-http and
# a hello-world Plugin in the SAME Go module graph (go.work), so every shared
# package version is identical by construction.
#
# FLAVOR=alpine  -> musl builder + alpine runtime (upstream's distro)
# FLAVOR=debian  -> glibc builder + debian runtime
#
# UI is stubbed (a single index.html) to keep the prototype fast; the real
# image keeps upstream's node ui-builder stage.
ARG FLAVOR=alpine
ARG GO_VERSION=1.27.0

FROM docker.io/library/golang:${GO_VERSION}-alpine3.24 AS builder-alpine
RUN apk add --no-cache gcc musl-dev git

FROM docker.io/library/golang:${GO_VERSION}-trixie AS builder-debian

FROM builder-${FLAVOR} AS build
ARG BIFROST_REF=transports/v2.2.3
ARG STATIC=0
ARG PLUGIN_TRIMPATH=1
# PLUGIN_GOWORK=off builds the Plugin as a standalone module (own go.mod/go.sum)
ARG PLUGIN_GOWORK=on
# PLUGIN_DRIFT=1 bumps a shared transitive dep (DRIFT_MOD) in the Plugin only
ARG PLUGIN_DRIFT=0
ARG DRIFT_MOD=github.com/valyala/fasthttp@latest
WORKDIR /src
RUN git -c advice.detachedHead=false clone -q --depth 1 --filter=blob:none --sparse --branch "${BIFROST_REF}" https://github.com/maximhq/bifrost.git bifrost \
 && git -C bifrost sparse-checkout set transports
# stub UI so go:embed all:ui has something to embed
RUN mkdir -p bifrost/transports/bifrost-http/ui && echo '<html>proto</html>' > bifrost/transports/bifrost-http/ui/index.html
COPY plugins/ ./plugins/
RUN --mount=type=cache,target=/go/pkg/mod if [ "$PLUGIN_DRIFT" = 1 ]; then cd plugins/hello && GOWORK=off go get $DRIFT_MOD && grep -E 'fasthttp|gjson|x/sys' go.mod; fi
# Plugin and host share one module graph.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build go work init ./bifrost/transports ./plugins/hello \
 && go work edit -toolchain=none \
 && cat go.work
ENV CGO_ENABLED=1
# Upstream builds with -extldflags '-static'; STATIC=1 reproduces that to show
# a static host cannot dlopen.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build cd bifrost/transports && \
    if [ "$STATIC" = 1 ]; then EXT="-extldflags '-static'"; else EXT=""; fi; \
    eval go build -trimpath -tags sqlite_static \
      -ldflags \"-w -s -X main.Version=v-proto $EXT\" \
      -o /out/bifrost-http ./bifrost-http
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build cd plugins/hello && \
    if [ "$PLUGIN_TRIMPATH" = 1 ]; then TP=-trimpath; else TP=""; fi; \
    if [ "$PLUGIN_GOWORK" = off ]; then export GOWORK=off; fi; \
    go build -buildmode=plugin $TP -ldflags='-w -s' -o /out/plugins/hello.so .
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build go version -m /out/bifrost-http | grep -E 'go1|bifrost/core|fasthttp|x/sys' ; \
    go version -m /out/plugins/hello.so | grep -E 'go1|bifrost/core|fasthttp|x/sys'; \
    (ldd /out/bifrost-http || true)

FROM docker.io/library/alpine:3.23 AS runtime-alpine
RUN apk add --no-cache musl libgcc ca-certificates zlib \
 && adduser -D -u 1000 appuser

FROM docker.io/library/debian:trixie-slim AS runtime-debian
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1000 appuser

FROM runtime-${FLAVOR}
WORKDIR /app
ENV APP_PORT=8080 APP_HOST=0.0.0.0 LOG_LEVEL=info LOG_STYLE=json APP_DIR=/app/data
COPY --from=build /src/bifrost/transports/docker-entrypoint.sh /app/docker-entrypoint.sh
COPY --from=build /out/bifrost-http /app/main
COPY --from=build /out/plugins/ /app/plugins/
RUN mkdir -p /app/data/logs && chown -R 1000:0 /app/data && chmod -R g=rwX /app/data && chmod +x /app/docker-entrypoint.sh
USER 1000:0
EXPOSE 8080
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["/app/main"]
