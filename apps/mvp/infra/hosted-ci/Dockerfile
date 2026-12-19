# Optional linux/amd64 extension of infra/sandbox for the Smithers repository.
# Pass a deployment-owned SANDBOX_IMAGE digest. Preserve its entrypoint and user.
ARG SANDBOX_IMAGE=scratch
FROM ${SANDBOX_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends strace=6.13+ds-1 xz-utils \
  && rm -rf /var/lib/apt/lists/*

# PACKAGE.ts pins the tools. Only the image builder reaches release hosts.
# Check each archive before extraction, including the compiler used by ChainExecution.
RUN --mount=type=tmpfs,target=/tmp <<'INSTALL'
set -eu
test "$(dpkg --print-architecture)" = amd64
cd /tmp
fetch() {
  curl -fsSL --retry 3 --output "$1" "$3"
  echo "$2  $1" | sha256sum -c -
}
fetch forge.tar.gz 37b45855232e57624d90113b049ca54f0c92055bb5c1997fcbdc3076c7b89c10 \
  https://github.com/foundry-rs/foundry/releases/download/v1.8.1/foundry_v1.8.1_linux_amd64.tar.gz
fetch zig.tar.xz 3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a \
  https://ziglang.org/download/0.17.1/zig-x86_64-linux-0.17.1.tar.xz
fetch rg.tar.gz 4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e \
  https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz
fetch solc 0479d44fdf9c501c25337fdc540419f1593b884a87b47f023da4f1c700fda782 \
  https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/solc-linux-amd64-v0.8.20+commit.a1b79de6

tar -xzf forge.tar.gz --no-same-owner forge
tar -xzf rg.tar.gz --no-same-owner --strip-components=1 ripgrep-14.1.1-x86_64-unknown-linux-musl/rg
install -m 0755 forge rg solc /usr/local/bin/
mkdir /opt/zig
tar -xJf zig.tar.xz --no-same-owner --strip-components=1 -C /opt/zig
ln -s /opt/zig/zig /usr/local/bin/zig
INSTALL

USER smithers
RUN mkdir -p "$HOME/.svm/0.8.20" && ln -s /usr/local/bin/solc "$HOME/.svm/0.8.20/solc-0.8.20"
RUN --network=none --mount=type=tmpfs,target=/tmp <<'CHECK'
set -eu
cd /tmp
test "$(zig version)" = 0.17.1
rg --version | grep -E '^ripgrep 14\.1\.1( |$)'
strace -V | grep '^strace -- version 6\.13$'
forge --version | grep '^forge Version: 1\.8\.1$'
solc --version | grep 'Version: 0\.8\.20+commit.a1b79de6'
printf 'test "addition" { try @import("std").testing.expect(2 + 2 == 4); }\n' > add.zig
zig test add.zig --global-cache-dir /tmp/global --cache-dir /tmp/local
mkdir test
printf '[profile.default]\nsolc = "0.8.20"\n' > foundry.toml
printf '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;\ncontract Check { function testSum() public pure { require(2+2 == 4); } }\n' > test/Check.t.sol
rg --quiet testSum test
forge test --offline
CHECK
