# The machine behind every sandbox instance type.
#
# The base is the Cloudflare Sandbox SDK's image, whose entrypoint is the
# control server the SDK talks to; its tag must equal the `@cloudflare/sandbox`
# version in ../package.json, and the entrypoint must not be overridden.
# On top of it go the tools VibeLang's post-merge checks run: Node 26,
# pnpm, Bun, Go, git, jj, tar and base64. Every download is pinned by version
# and SHA-256, and the last step fails the build if any tool answers with
# another version.
ARG GIT_VERSION=2.56.1

# Ubuntu 22.04 ships Git 2.34. jj needs fetch --porcelain (Git 2.41+).
FROM docker.io/cloudflare/sandbox:0.12.14@sha256:b8175e89ae5efd83987ffd5056f57c28c390fd5706d42ef70fb669e275248e7b AS git-builder
ARG GIT_VERSION
ARG GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl libcurl4-openssl-dev libexpat1-dev libssl-dev xz-utils zlib1g-dev \
  && curl -fsSLo /tmp/git.tar.xz "https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" \
  && echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c - \
  && mkdir /tmp/git-src \
  && tar -xJf /tmp/git.tar.xz -C /tmp/git-src --strip-components=1 --no-same-owner \
  && make -C /tmp/git-src -j2 prefix=/usr/local DESTDIR=/git NO_RUST=YesPlease NO_GETTEXT=YesPlease NO_TCLTK=YesPlease install

FROM docker.io/cloudflare/sandbox:0.12.14@sha256:b8175e89ae5efd83987ffd5056f57c28c390fd5706d42ef70fb669e275248e7b

ARG GIT_VERSION
ARG NODE_VERSION=26.15.1
ARG NODE_SHA256=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
ARG PNPM_VERSION=11.25.0
ARG PNPM_SHA256=33dd0748f27e7916c4f1c8b6943461983e3453b06bbda6312a6280130b4881e5
ARG BUN_VERSION=1.4.4
ARG BUN_SHA256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
ARG GO_VERSION=1.26.8
ARG GO_SHA256=d0f743b33e8d8945e6b1f432edd15785c70507121d6e2a723b21285eddf8b57b
ARG JJ_VERSION=0.45.1
ARG JJ_SHA256=f35438350b5d61963aac5dd74ede510b31d6b9690769d1a6268cf058cc825f72

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates coreutils curl libexpat1 libatomic1 openssh-client perl tar unzip xz-utils \
  && rm -rf /var/lib/apt/lists/*

# The base image's Node 22 lives in /usr/local too. Its npm and corepack are
# removed first: extracted over them, the leftover files break npm.
RUN curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
  && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node \
  && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
  && rm /tmp/node.tar.xz \
  && curl -fsSLo /tmp/pnpm.tgz "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz" \
  && echo "${PNPM_SHA256}  /tmp/pnpm.tgz" | sha256sum -c - \
  && npm install --offline --ignore-scripts -g /tmp/pnpm.tgz \
  && rm /tmp/pnpm.tgz

RUN curl -fsSLo /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
  && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
  && unzip -q /tmp/bun.zip -d /tmp/bun \
  && install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun \
  && rm -rf /tmp/bun /tmp/bun.zip

RUN curl -fsSLo /tmp/go.tar.gz "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" \
  && echo "${GO_SHA256}  /tmp/go.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/go.tar.gz -C /usr/local \
  && rm /tmp/go.tar.gz

RUN curl -fsSLo /tmp/jj.tar.gz \
    "https://github.com/jj-vcs/jj/releases/download/v${JJ_VERSION}/jj-v${JJ_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
  && echo "${JJ_SHA256}  /tmp/jj.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/jj.tar.gz -C /usr/local/bin ./jj \
  && rm /tmp/jj.tar.gz

COPY --from=git-builder /git/usr/local/ /usr/local/

ENV PATH=/usr/local/go/bin:/usr/local/bin:${PATH}

RUN test "$(node --version)" = "v${NODE_VERSION}" \
  && test "$(pnpm --version)" = "${PNPM_VERSION}" \
  && test "$(bun --version)" = "${BUN_VERSION}" \
  && go version | grep -q " go${GO_VERSION} " \
  && jj --version | grep -q "^jj ${JJ_VERSION}" \
  && test "$(git --version)" = "git version ${GIT_VERSION}" \
  && git init -q --bare /tmp/fetch-origin \
  && git init -q /tmp/fetch-check \
  && git -C /tmp/fetch-check fetch --porcelain /tmp/fetch-origin '+refs/heads/*:refs/remotes/test/*' \
  && rm -rf /tmp/fetch-origin /tmp/fetch-check \
  && tar --version && base64 --version
