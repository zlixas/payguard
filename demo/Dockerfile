# The PayGuard demo image: one image for the node, the agents, the panel, the corpus and the setup.
# Every base image is pinned by digest; wireproxy and wireguard-go are pinned by sha256 / commit.
# Built with the classic builder (no buildx needed): `demo/up.sh` runs `docker build` for you.

# ---- contracts: the same ChannelVault source as on testnet, built by forge 1.9.0
FROM ghcr.io/foundry-rs/foundry:v1.9.0@sha256:3a392c18f9b16e665e932de159fb6fa9ed972c4b4352f2f76a1a8c7ca9b57d39 AS contracts
USER root
WORKDIR /src
COPY contracts/ .
RUN forge build

# ---- wireguard-go: userspace WireGuard for Docker VMs without the kernel module
FROM golang:1.25-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437 AS wggo
RUN git clone https://github.com/WireGuard/wireguard-go.git /wg \
 && cd /wg && git checkout f333402bd9cbe0f3eeb02507bd14e23d7d639280 \
 && CGO_ENABLED=0 go build -o /wireguard-go .

# ---- app
FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68
RUN apt-get update \
 && apt-get install -y --no-install-recommends wireguard-tools nftables iproute2 netbase ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# wireproxy 1.1.3 (github.com/windtf/wireproxy, ISC), checked against pinned hashes
RUN set -eu; \
    case "$(uname -m)" in \
      aarch64) arch=arm64; sum=370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6 ;; \
      x86_64)  arch=amd64; sum=e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c ;; \
      *) echo "unsupported $(uname -m)"; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/wp.tgz "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_${arch}.tar.gz"; \
    echo "${sum}  /tmp/wp.tgz" | sha256sum -c -; \
    tar -xzf /tmp/wp.tgz -C /usr/local/bin wireproxy; rm /tmp/wp.tgz; wireproxy --version
COPY --from=wggo /wireguard-go /usr/local/bin/wireguard-go

RUN npm install -g --no-fund --no-audit pnpm@10.34.9
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
RUN pnpm install --frozen-lockfile --prod
COPY --from=contracts /src/out contracts/out
COPY deploy/ deploy/
COPY demo/agents.json demo/agents.json
COPY demo/provider/entrypoint.sh /usr/local/bin/provider-entrypoint
ENV PAYGUARD_WIREPROXY=/usr/local/bin/wireproxy
