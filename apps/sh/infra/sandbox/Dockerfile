# smithers.sh CitC sandbox container:
# Debian trixie + bash + git + jj + curl + Node + pnpm + Bun + zmux + pure-Zig sfs/sfsd + smithers-mcp.
# Zero Rust. Static musl `sfs`/`sfsd` (~500 KB) mounts `/s` against Layer 1 CitC Hub over
# the Cloudflare Container outbound HTTP intercept (`http://169.254.1.1:80`).
FROM debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f
ARG TARGETARCH
ARG NODE_VERSION=26.15.1
ARG NODE_SHA256_AMD64=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd
ARG NODE_SHA256_ARM64=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5
ARG SMITHERS_VERSION=1.0.0-rc.29
ARG PNPM_VERSION=11.25.0
ARG JJ_VERSION=0.39.0
ARG JJ_SHA256_AMD64=8da8d96e9c8696c21ad47847a63d533e249acb0449d9af0f0562b5ea7b024f04
ARG JJ_SHA256_ARM64=15bbb0199adf57929d1e3cd90ae0b47356858cbe374814769815a1fb87d5ad1d
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256_AMD64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
ARG BUN_SHA256_ARM64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
ARG ZMUX_VERSION=v0.5.0
ARG ZMUX_SDK_REV=c1ca3a3b691a09618f4bbb6b850161afdcaa3b7d
ARG ZMUX_SDK_SHA256=7d7cd8dead1c845c246fb8a01496add3d9b2096962bcff42ca6cdcb318e3e801
ARG ZMUX_SHA256_AMD64=6e51f4612da23087186253bfa34ea80632f5679adc5c3316cfbd3a48638aedfe
ARG ZMUX_SHA256_ARM64=19bc7017aef6ac1996374ae398ac964b0c5e6bc4ce92ad6518010c5740df9c24

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates curl fuse3 git less libatomic1 openssh-client tini unzip \
  && rm -rf /var/lib/apt/lists/* \
  && case "$TARGETARCH" in \
       amd64) arch=x64; sum=$NODE_SHA256_AMD64; jjarch=x86_64; jjsum=$JJ_SHA256_AMD64; bunarch=x64; bunsum=$BUN_SHA256_AMD64; zmux_arch=linux-x64; zmux_sum=$ZMUX_SHA256_AMD64 ;; \
       arm64) arch=arm64; sum=$NODE_SHA256_ARM64; jjarch=aarch64; jjsum=$JJ_SHA256_ARM64; bunarch=aarch64; bunsum=$BUN_SHA256_ARM64; zmux_arch=linux-arm64; zmux_sum=$ZMUX_SHA256_ARM64 ;; \
       *) echo "unsupported arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSLo /tmp/node.tar.gz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$arch.tar.gz" \
  && echo "$sum  /tmp/node.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 --no-same-owner \
  && rm /tmp/node.tar.gz \
  && curl -fsSLo /tmp/jj.tar.gz "https://github.com/jj-vcs/jj/releases/download/v$JJ_VERSION/jj-v$JJ_VERSION-$jjarch-unknown-linux-musl.tar.gz" \
  && echo "$jjsum  /tmp/jj.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/jj.tar.gz -C /usr/local/bin --no-same-owner ./jj \
  && rm /tmp/jj.tar.gz \
  && curl -fsSLo /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-$bunarch.zip" \
  && echo "$bunsum  /tmp/bun.zip" | sha256sum -c - \
  && unzip -q /tmp/bun.zip -d /tmp/bun-dist \
  && install -m 0755 "/tmp/bun-dist/bun-linux-$bunarch/bun" /usr/local/bin/bun \
  && ln -s bun /usr/local/bin/bunx \
  && rm -rf /tmp/bun.zip /tmp/bun-dist \
  && npm install -g "pnpm@$PNPM_VERSION" "smthrs@$SMITHERS_VERSION" \
  && npm cache clean --force \
  && curl -fsSLo /tmp/zmux.tar.gz "https://github.com/smithersai/zmux/releases/download/$ZMUX_VERSION/zmux-$zmux_arch.tar.gz" \
  && echo "$zmux_sum  /tmp/zmux.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/zmux.tar.gz -C /usr/local/bin --no-same-owner zmux zmuxd zmux-connect \
  && rm /tmp/zmux.tar.gz \
  && curl -fsSLo /tmp/zmux-sdk.tar.gz "https://codeload.github.com/smithersai/zmux/tar.gz/$ZMUX_SDK_REV" \
  && echo "$ZMUX_SDK_SHA256  /tmp/zmux-sdk.tar.gz" | sha256sum -c - \
  && mkdir -p /usr/local/lib/zmux-sdk \
  && tar -xzf /tmp/zmux-sdk.tar.gz -C /usr/local/lib/zmux-sdk --strip-components=3 --no-same-owner "zmux-$ZMUX_SDK_REV/sdk/ts/src" "zmux-$ZMUX_SDK_REV/sdk/ts/package.json" \
  && rm /tmp/zmux-sdk.tar.gz \
  && useradd --create-home --shell /bin/bash --uid 1000 smithers \
  && install -d -o smithers -g smithers -m 0775 /workspace /s /usr/local/share/smithers-hooks

COPY bin/sfs-${TARGETARCH} /usr/local/bin/sfs
COPY smithers-cache.mjs /usr/local/bin/smithers-cache.mjs
COPY sfs-boot /usr/local/bin/sfs-boot
COPY smithers-hub-hook /usr/local/share/smithers-hooks/post-commit
COPY smithers-mcp.mjs /usr/local/bin/smithers-mcp
COPY smithers-terminal-attach.mjs /usr/local/bin/smithers-terminal-attach
COPY smithers-terminal-shell /usr/local/bin/smithers-terminal-shell
RUN chmod 0755 /usr/local/bin/sfs /usr/local/bin/sfs-boot /usr/local/share/smithers-hooks/post-commit /usr/local/bin/smithers-mcp /usr/local/bin/smithers-terminal-attach /usr/local/bin/smithers-terminal-shell \
  && ln -s /usr/local/bin/sfs /usr/local/bin/sfsd \
  && git config --system safe.directory '*' \
  && git config --system core.hooksPath /usr/local/share/smithers-hooks

ENV HOME=/home/smithers USER=smithers LOGNAME=smithers SHELL=/bin/bash LANG=C.UTF-8 TERM=xterm-256color
USER smithers
WORKDIR /workspace
# Session.create inherits zmuxd's environment. The provider exec environment is
# unrelated, so allowlist here before the daemon can spawn any retained shell.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/bin/env", "-i", "HOME=/home/smithers", "USER=smithers", "LOGNAME=smithers", "SHELL=/bin/bash", "PATH=/usr/local/bin:/usr/bin:/bin", "TERM=xterm-256color", "LANG=C.UTF-8", "/usr/local/bin/zmuxd", "--idle-seconds", "0"]
