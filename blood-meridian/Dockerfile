# Blood Meridian image. Build from blood-meridian/: docker build blood-meridian
# linux/amd64 only: the Claude Code CLI below is the linux-x64 build.

# Debian trixie ships Clang and lld 19 (Blood needs Clang 16+).
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl clang lld git \
 && rm -rf /var/lib/apt/lists/*

FROM tools AS build
ENV BLOOD_MERIDIAN_TOOLCHAINS=/opt/blood
# The wrapper pins the Blood release and checks its SHA-256.
COPY scripts/blood /usr/local/bin/blood
RUN blood --install-only
WORKDIR /src
COPY package.blood package.lock ./
RUN blood pkg fetch
COPY src/ ./src/
# Portable x86-64 code: some k3s nodes have no AVX2, and Blood defaults to x86-64-v3.
ENV BLOOD_CPU=generic
RUN blood build blood_meridian.main -o /out/blood-meridian

# The Claude Code CLI, a self-contained binary from npm's linux-x64 package. Its version decides
# which models `/v1/models` lists.
FROM tools AS claude
ARG CLAUDE_CODE_VERSION=2.1.358
ARG CLAUDE_CODE_SHA256=2da49c7c61ec87f27789f9f2e0cbd40b39a1dffa156f10df74c3e674cd83368a
RUN curl -fsSL --retry 3 -o /tmp/claude.tgz \
      "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-${CLAUDE_CODE_VERSION}.tgz" \
 && echo "${CLAUDE_CODE_SHA256}  /tmp/claude.tgz" | sha256sum -c - \
 && tar -xzf /tmp/claude.tgz -C /tmp package/claude \
 && install -D -m 0755 /tmp/package/claude /out/claude \
 && rm -rf /tmp/claude.tgz /tmp/package

FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 claude \
 && useradd --uid 1000 --gid 1000 --home-dir /home/claude --create-home --shell /usr/sbin/nologin claude

COPY --from=claude /out/claude /usr/local/bin/claude
COPY --from=build /out/blood-meridian /usr/local/bin/blood-meridian

LABEL org.opencontainers.image.source="https://github.com/jonmast/bifrost-meridian"

ENV HOME=/home/claude
ENV BLOOD_MERIDIAN_CLAUDE_PATH=/usr/local/bin/claude
USER 1000:1000
WORKDIR /home/claude
EXPOSE 3456

# tini reaps processes Claude Code's tools leave behind.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/blood-meridian"]
