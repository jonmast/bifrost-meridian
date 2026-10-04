# Meridian image: upstream's, plus a patch so OpenCode subagent requests use a
# 5m prompt cache (ADR 0003). Build from meridian/: docker build meridian
FROM ghcr.io/rynfar/meridian:1.77.1@sha256:0de78ce88161643b610a4fa7617dd026ceaba9a452f1cce08b7875808f7f706d

# Fails the build if the patch anchor is missing, e.g. after a Meridian bump.
RUN --mount=type=bind,source=patch-subagent-cache-ttl.mjs,target=/tmp/patch-subagent-cache-ttl.mjs \
    node /tmp/patch-subagent-cache-ttl.mjs /app/dist

LABEL org.opencontainers.image.source="https://github.com/jonmast/bifrost-meridian"
