# The branch sandbox's image (decision 0013 §9): Debian trixie with git, tmux, bash and CA certificates, the Node and
# pnpm the repository pins (.node-version, package.json's packageManager), Bun, Go, Python with pip and venv, and a C and C++
# toolchain for native packages, so most repositories install and build in a branch's, a TODO's or a check job's box
# (ruling ARCH-15). It holds no credentials: the forge proxy (worker/BranchSandboxes.ts) adds the read token outside the
# box, and the box reaches only the package registries, through its egress (worker/branch/RegistryEgress.ts), whose
# HTTPS is signed by the container's CA the wake trusts (worker/secrets/SandboxEgress.ts `TRUST`). No Rust: rustup's
# host isn't among the registries.
#
# Users: `smithers` checks the branch out; each person's shell runs as their own user, made on first use in the
# `workspace` group (worker/branch/Users.ts), so one person's tmux server is closed to another's shell. The checkout is
# shared through the group: /workspace is group-owned and setgid, every shell's umask is 002, and git trusts the
# checkout whoever owns it. The ids are fixed (`smithers` 1000, `workspace` 2000; worker/branch/Users.ts): a deployed
# container runs a command as a numeric uid:gid, never a name.
#
# Pins: the base by digest; Node from nodejs.org's release tarball for the build's architecture, checked against the
# release's SHASUMS256.txt; Go from go.dev's release tarball, checked against the sha256 go.dev publishes for it; pnpm by
# exact version from npm, whose registry checks its integrity; Python, pip and the C toolchain are trixie's. Node 26
# ships without corepack, and a container's exec passes only PATH, so a corepack cache keyed by each user's HOME would
# download pnpm on first use: pnpm is installed globally instead. For the same reason `go` and `gofmt` are linked into
# /usr/local/bin, on the default PATH. Alchemy pins the built image by its own digest. Claude Code and Codex are the
# vendors' own, unmodified, by exact version from npm: a person's subscription runs them (decision 0132,
# worker/personal/Agents.ts), and neither ever updates itself in a box.
#
# A repository's overflow box (decision 0144, worker/runners/Overflow.ts) runs `smthrs runner serve` on this image: jj
# from its GitHub release tarball for the build's architecture, checked against the sha256 GitHub publishes for it; the
# Claude Agent ACP adapter by exact version from npm, the agent an overflow profile usually runs; and `smthrs` from
# `cli/`, the tarballs `pack-cli.mjs` packed from the commit this deploy builds (`pnpm dev`, `plan` and `deploy` run it
# first), so the box's runner is the host's own version, pinned by content rather than by a registry version. npm
# installs them together under /opt/smthrs, their third-party dependencies from the registry.
FROM debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f
ARG TARGETARCH
ARG NODE_VERSION=26.15.1
ARG NODE_SHA256_AMD64=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd
ARG NODE_SHA256_ARM64=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5
ARG PNPM_VERSION=11.25.0
ARG CLAUDE_CODE_VERSION=2.1.310
ARG CODEX_VERSION=0.166.0
ARG GO_VERSION=1.27.3
ARG GO_SHA256_AMD64=65efbc80fdc1fa2cd2631cad5b481777a68e8725f34e89f50fc6ac714e379b40
ARG GO_SHA256_ARM64=a06e99309dbcbdca1a8ccd2282c3ee146e55930886e26b4f1193269587165f49
ARG JJ_VERSION=0.39.0
ARG JJ_SHA256_AMD64=8da8d96e9c8696c21ad47847a63d533e249acb0449d9af0f0562b5ea7b024f04
ARG JJ_SHA256_ARM64=15bbb0199adf57929d1e3cd90ae0b47356858cbe374814769815a1fb87d5ad1d
ARG CLAUDE_AGENT_ACP_VERSION=0.23.1
ARG UPHILL_VERSION=0.0.11
ARG UPHILL_SHA256_AMD64=63a1fe1220dc773274eb12d0ebff766f12de40d018c6de0c43fddf8da81e8c98
ARG UPHILL_SHA256_ARM64=d96def9046f75bfc3679ed571a02239e825582a54c917b69d61f7770767440ef
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash bubblewrap build-essential ca-certificates curl git less libatomic1 \
       python3 python3-pip python3-venv tini tmux \
  && rm -rf /var/lib/apt/lists/* \
  && case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
       amd64) arch=x64; sum=$NODE_SHA256_AMD64; goarch=amd64; gosum=$GO_SHA256_AMD64; jjarch=x86_64; jjsum=$JJ_SHA256_AMD64; uphillsum=$UPHILL_SHA256_AMD64 ;; \
       arm64) arch=arm64; sum=$NODE_SHA256_ARM64; goarch=arm64; gosum=$GO_SHA256_ARM64; jjarch=aarch64; jjsum=$JJ_SHA256_ARM64; uphillsum=$UPHILL_SHA256_ARM64 ;; \
       *) echo "no Node or Go build for this architecture" >&2; exit 1 ;; \
     esac \
  && curl -fsSLo /tmp/node.tar.gz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$arch.tar.gz" \
  && echo "$sum  /tmp/node.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 --no-same-owner \
  && rm /tmp/node.tar.gz \
  && curl -fsSLo /tmp/go.tar.gz "https://go.dev/dl/go$GO_VERSION.linux-$goarch.tar.gz" \
  && echo "$gosum  /tmp/go.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/go.tar.gz -C /usr/local --no-same-owner \
  && rm /tmp/go.tar.gz \
  && ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/ \
  && curl -fsSLo /tmp/jj.tar.gz "https://github.com/jj-vcs/jj/releases/download/v$JJ_VERSION/jj-v$JJ_VERSION-$jjarch-unknown-linux-musl.tar.gz" \
  && echo "$jjsum  /tmp/jj.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/jj.tar.gz -C /usr/local/bin --no-same-owner ./jj \
  && rm /tmp/jj.tar.gz \
  && curl -fsSLo /tmp/uphill.tar.gz "https://github.com/wevm/uphill/releases/download/v$UPHILL_VERSION/uphill-$jjarch-unknown-linux-musl.tar.gz" \
  && echo "$uphillsum  /tmp/uphill.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/uphill.tar.gz -C /usr/local/bin --no-same-owner uphill \
  && rm /tmp/uphill.tar.gz \
  && npm install -g "pnpm@$PNPM_VERSION" "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" "@openai/codex@$CODEX_VERSION" \
       "@zed-industries/claude-agent-acp@$CLAUDE_AGENT_ACP_VERSION" \
  && npm cache clean --force \
  && groupadd --gid 2000 workspace \
  && useradd --create-home --shell /bin/bash --uid 1000 --gid workspace smithers \
  && install -d -o smithers -g workspace -m 2775 /workspace \
  && git config --system safe.directory '*' \
  && git config --system core.sharedRepository group \
  && echo 'umask 002' >> /etc/bash.bashrc \
  && echo 'umask 002' >> /etc/profile \
  && ln -s /bin/sleep /usr/local/bin/smithers-idle
# A checkout with umask 077 otherwise makes tmux.conf readable only by root.
COPY --chmod=0644 tmux.conf /etc/tmux.conf
COPY cli/ /opt/smthrs/
RUN cd /opt/smthrs \
  && npm install --omit=dev --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force \
  && ln -s /opt/smthrs/node_modules/@smthrs/cli/bin/smithers.mjs /usr/local/bin/smthrs \
  && git --version \
  && npm --version \
  && pnpm --version \
  && bwrap --version \
  && smthrs --version
# Keep the branch and CI hosts on the build sandbox's Bun release. Verify the archive for the native architecture.
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256_AMD64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
ARG BUN_SHA256_ARM64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
RUN case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) bunarch=x64; sum=$BUN_SHA256_AMD64 ;; \
      arm64) bunarch=aarch64; sum=$BUN_SHA256_ARM64 ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSLo /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-$bunarch.zip" \
  && echo "$sum  /tmp/bun.zip" | sha256sum -c - \
  && python3 -m zipfile -e /tmp/bun.zip /tmp/bun-dist \
  && install -m 0755 "/tmp/bun-dist/bun-linux-$bunarch/bun" /usr/local/bin/bun \
  && ln -s bun /usr/local/bin/bunx \
  && rm -rf /tmp/bun.zip /tmp/bun-dist \
  && bun --version \
  && test "$(bun --version)" = "$BUN_VERSION"
ENV LANG=C.UTF-8 TERM=xterm-256color
USER smithers
WORKDIR /workspace
# PID 1 is tini, which reaps every orphan reparented to it: with `sleep infinity` as PID 1, a person's background
# `git` that exited stayed a zombie forever. Under it the box idles as `smithers-idle` (`sleep` by another name), which
# the idle probe (worker/branch/Machine.ts) knows is the box's own and not a person's work. A shell ignores whatever
# arguments the runtime appends.
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "-c", "exec smithers-idle infinity", "sandbox"]
