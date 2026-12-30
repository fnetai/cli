# Flownet CLI preflight image: the same Bun as CI (1.5.0), pinned Node 24 LTS,
# and a stable Rust toolchain, so the full suite (fast, rust e2e, conformance, compares)
# can run on Linux locally before pushing.
FROM oven/bun:1.5.0
LABEL com.fnet.preflight=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git build-essential pkg-config xz-utils python3 procps \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev \
 && rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION=24.24.0
ARG NODE_SHA256_ARM64=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31
ARG NODE_SHA256_X64=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      arm64) node_arch="arm64"; expected_sha="$NODE_SHA256_ARM64" ;; \
      amd64) node_arch="x64"; expected_sha="$NODE_SHA256_X64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    tarball="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${tarball}" -o "/tmp/${tarball}"; \
    echo "${expected_sha}  /tmp/${tarball}" | sha256sum -c -; \
    tar -xJf "/tmp/${tarball}" -C /usr/local --strip-components=1; \
    rm -f "/tmp/${tarball}"; \
    node --version

ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
 && rustup target add x86_64-pc-windows-gnu \
 && rustc --version && cargo --version
