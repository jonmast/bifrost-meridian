# Gateway image: Bifrost (from the bifrost/ submodule) plus every Plugin in plugins/.
# Derived from bifrost/transports/Dockerfile. Differences from Bifrost's:
#   - the host is linked dynamically (no -extldflags '-static'), which Go
#     plugins need; sqlite_static is kept
#   - host and Plugins build in one stage, from go.work, with the same
#     toolchain and -trimpath, so their shared packages match exactly
#   - each plugins/<name>/ becomes /app/plugins/<name>.so
#   - sonic is patched to its pure-Go fallback (scripts/sonic-purego.sh) so
#     the image runs on CPUs without PCLMULQDQ
# Build from the repo root: docker build --build-arg BIFROST_VERSION=x.y.z .

# --- UI Build Stage: Build the React + Vite frontend ---
FROM docker.io/library/node:25-alpine3.23@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4 AS ui-builder
WORKDIR /app

RUN apk upgrade --no-cache

COPY bifrost/ui/package*.json ./
RUN npm ci

COPY bifrost/ui/ ./

# Bifrost 2.6.0's UI build exhausts Node's default ~2 GB heap.
RUN NODE_OPTIONS=--max-old-space-size=4096 npm run build-enterprise

# --- Go Build Stage: Compile the host binary and Plugins ---
FROM docker.io/library/golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS builder
WORKDIR /src

RUN apk upgrade --no-cache && \
  apk add --no-cache gcc musl-dev sqlite-dev binutils binutils-gold

ENV CGO_ENABLED=1 GOOS=linux GOFLAGS=-buildvcs=false

COPY go.work go.work.sum ./
COPY bifrost/transports/go.mod bifrost/transports/go.sum ./bifrost/transports/
COPY plugins/go.mod plugins/go.sum ./plugins/
RUN go mod download

COPY scripts/sonic-purego.sh ./scripts/
RUN scripts/sonic-purego.sh third_party/sonic

COPY bifrost/transports/ ./bifrost/transports/
COPY plugins/ ./plugins/

COPY --from=ui-builder /app/out ./bifrost/transports/bifrost-http/ui

ARG BIFROST_VERSION=unknown
# Go's build cache lives in a cache mount, not in the layers: it is ~1.8 GB,
# and CI would otherwise store it in its layer cache on every build. The
# Plugin builds below share the mount, so they reuse the host's packages.
RUN --mount=type=cache,target=/root/.cache/go-build \
  go build \
  -ldflags="-w -s -X main.Version=v${BIFROST_VERSION}" \
  -a -trimpath \
  -tags "sqlite_static sonic_purego" \
  -o /app/main \
  ./bifrost/transports/bifrost-http

RUN test -f /app/main || (echo "Build failed" && exit 1)

RUN --mount=type=cache,target=/root/.cache/go-build \
  mkdir -p /app/plugins && \
  for dir in plugins/*/; do \
    name=$(basename "$dir"); \
    [ "$name" = internal ] && continue; \
    echo "building Plugin $name"; \
    go build -buildmode=plugin -trimpath -tags "sqlite_static sonic_purego" \
      -o "/app/plugins/$name.so" "./$dir" || exit 1; \
  done && \
  ls /app/plugins/*.so

# --- Runtime Stage: Minimal runtime image ---
FROM docker.io/library/alpine:3.23.7@sha256:ff7f0c727dd796aa36787bfcd9a64bf35a6ce72a73451b3359fde849b6703d63
WORKDIR /app

RUN apk upgrade --no-cache && \
  apk add --no-cache musl libgcc ca-certificates zlib

COPY --from=builder /app/main .
COPY --from=builder /app/plugins ./plugins
COPY bifrost/transports/docker-entrypoint.sh .

ARG BIFROST_VERSION=unknown
LABEL org.opencontainers.image.source="https://github.com/jonmast/bifrost-meridian" \
  io.github.jonmast.bifrost.version="${BIFROST_VERSION}"

ARG ARG_APP_PORT=8080
ARG ARG_APP_HOST=0.0.0.0
ARG ARG_LOG_LEVEL=info
ARG ARG_LOG_STYLE=json
ARG ARG_APP_DIR=/app/data

ENV APP_PORT=$ARG_APP_PORT \
  APP_HOST=$ARG_APP_HOST \
  LOG_LEVEL=$ARG_LOG_LEVEL \
  LOG_STYLE=$ARG_LOG_STYLE \
  APP_DIR=$ARG_APP_DIR

ENV GOGC="" \
  GOMEMLIMIT=""

RUN mkdir -p "$APP_DIR/logs" && \
  adduser -D -s /bin/sh appuser && \
  chown -R appuser:appuser /app && \
  chown -R appuser:0 "$APP_DIR" && \
  { [ "$APP_DIR" = "/app" ] || chmod -R g=rwX "$APP_DIR"; } && \
  chmod +x /app/docker-entrypoint.sh
USER 1000:0

VOLUME ["${APP_DIR}"]
EXPOSE $APP_PORT

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:${APP_PORT}/health || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["/app/main"]
