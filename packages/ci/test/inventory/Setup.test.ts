import { describe, expect, it } from "vitest"
import { projectNodePin, readSetup } from "../../src/inventory/Setup.vibe"

const toolOf = (uses: string, inputs?: unknown) => readSetup(uses, inputs)?.tools

describe("readSetup", () => {
  it("validates every tool name and treats unmodeled action names as inventory hints", () => {
    expect(readSetup("Taiki-E/Install-Action@v2", { Tool: "just, ../other" })).toMatchObject({
      tools: [],
      problem: expect.any(String)
    })
    expect(readSetup("taiki-e/install-action@./tool", {})).toMatchObject({ tools: [], problem: expect.any(String) })
    expect(readSetup("acme/setup-node@v1", {})).toMatchObject({
      tools: [{ name: "node" }],
      problem: expect.any(String)
    })
    expect(readSetup("PNPM/action-setup@v4", { RUN_INSTALL: true })?.command).toBe("pnpm install")
  })

  it("accepts one exact Deno release from a pinned setup and a root tool file", () => {
    const uses = "denoland/setup-deno@667a34cdef165d8d2b2e98dde39547c9daac7282"
    const inputs = { "deno-version-file": ".tool-versions" }
    const read = (path: string) =>
      path === ".tool-versions" ? "nodejs 24.21.0\nbun  1.2.19\ndeno 2.4.5\npnpm 12.6.0\n" : undefined
    expect(readSetup(uses, inputs, read)).toEqual({ tools: [{ name: "deno", version: "2.4.5" }] })
    expect(readSetup(uses, inputs)?.problem).toContain("deno-version-file")
    expect(readSetup("denoland/setup-deno@v2", inputs, read)).toEqual({ tools: [{ name: "deno", version: "2.4.5" }] })
    expect(readSetup("denoland/setup-deno@v2", { ...inputs, cache: false }, read)).toEqual({
      tools: [{ name: "deno", version: "2.4.5" }]
    })
    expect(readSetup("denoland/setup-deno@v1", inputs, read)?.problem).toBeDefined()
    for (
      const text of [
        "nodejs 24.21.0",
        "deno 2",
        "deno 2.4",
        "deno 2.4.x",
        "deno 2.4.05",
        "deno 2.4.5 2.5.0",
        "deno 2.4.5\ndeno 2.4.5",
        "deno 2.4.5 # pinned",
        "deno canary\ndeno 2.4.5",
        "denoland 2.4.5"
      ]
    ) {
      expect(readSetup(uses, inputs, () => text)?.problem).toContain("deno-version-file")
    }
    for (
      const extra of [
        { "deno-version-file": "sub/.tool-versions" },
        { "DENO-VERSION-FILE": ".tool-versions" },
        { "deno-version": "2.4.5" },
        { cache: true },
        { "cache-hash": "custom" },
        { "deno-binary-name": "other" }
      ]
    ) {
      expect(readSetup(uses, { ...inputs, ...extra }, () => "deno 2.4.5")?.problem).toBeDefined()
    }
  })

  it("uses an installed Deno only for a plain, versioned setup", () => {
    const uses = "denoland/setup-deno@22d081ff2d3a40755e97629de92e3bcbfa7cf2ed"
    for (const version of ["v1.x", "2.x", "2", "2.5", "2.5.x", "v1.39.0", "2.9.5"]) {
      expect(readSetup(uses, { "deno-version": version, cache: false })).toEqual({
        tools: [{ name: "deno", version }]
      })
    }
    for (
      const option of [
        { "deno-version": "" },
        { "deno-version": "${{ steps.resolve.outputs.version }}" },
        { "deno-version": "canary" },
        { "deno-binary-name": "deno_custom" },
        { "deno-version-file": ".tool-versions" },
        { cache: true },
        { "cache-hash": "key" }
      ]
    ) {
      expect(readSetup(uses, { "deno-version": "2.x", ...option })?.problem).toBeDefined()
    }
    expect(readSetup(uses, undefined)?.problem).toBeDefined()
    expect(readSetup("another/setup-deno@v2", { "deno-version": "2.x" })?.problem).toBeDefined()
  })

  it("reads the tool from each form of a setup action's name", () => {
    const tools = (uses: string) => toolOf(uses)?.map((tool) => tool.name)
    expect(tools("actions/setup-node@v4")).toEqual(["node"])
    expect(tools("ruby/setup-ruby@95ef2b042f9d7a56d8268cba8559e2842e2ad01b")).toEqual(["ruby"])
    expect(tools("astral-sh/setup-uv@v9")).toEqual(["uv"])
    expect(tools("docker/setup-buildx-action@v3")).toEqual(["buildx"])
    expect(tools("bufbuild/buf-setup-action@v1")).toEqual(["buf"])
    expect(tools("snok/install-poetry@v1")).toEqual(["poetry"])
    expect(tools("DeterminateSystems/nix-installer-action@main")).toEqual(["nix"])
    expect(tools("dtolnay/rust-toolchain@stable")).toEqual(["rust"])
    expect(tools("r-lib/actions/setup-r@v2")).toEqual(["r"])
  })

  it("names the tool after the action's owner when the name says none", () => {
    expect(toolOf("pnpm/action-setup@v4")).toEqual([{ name: "pnpm" }])
    expect(toolOf("supabase/setup-cli@v1")).toEqual([{ name: "supabase" }])
    expect(toolOf("acme-actions/setup-tool@v2")).toEqual([{ name: "acme" }])
  })

  it("gives one tool one name however the action spells it", () => {
    expect(toolOf("some/setup-golang@v1")).toEqual([{ name: "go" }])
    expect(toolOf("actions-rust-lang/setup-rust-toolchain@v1")).toEqual([{ name: "rust" }])
    expect(toolOf("Homebrew/actions/setup-homebrew@master")).toEqual([{ name: "brew" }])
  })

  it("reads the actions that set a tool up under another name", () => {
    expect(toolOf("actions-rs/toolchain@v1", { toolchain: "1.80.0" })).toEqual([{ name: "rust", version: "1.80.0" }])
    expect(toolOf("jdx/mise-action@v2")).toEqual([{ name: "mise" }])
    expect(toolOf("subosito/flutter-action@v2", { "flutter-version": "3.24.0" })).toEqual([
      { name: "flutter", version: "3.24.0" }
    ])
    expect(toolOf("taiki-e/install-action@v2", { tool: "cargo-nextest@0.9.72, just,,cargo-deny@" })).toEqual([
      { name: "cargo-nextest", version: "0.9.72" },
      { name: "just" },
      { name: "cargo-deny" }
    ])
    // Its release names the one tool when it is no version of the action itself.
    expect(toolOf("taiki-e/install-action@nextest")).toEqual([{ name: "nextest" }])
    expect(toolOf("taiki-e/install-action@v2")).toEqual([])
    expect(toolOf("taiki-e/install-action")).toEqual([])
    expect(toolOf("taiki-e/install-action@0a5b3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b")).toEqual([])
  })

  it("reads the version from the tool's own input, then the general ones", () => {
    expect(toolOf("actions/setup-go@v5", { "go-version": "1.23" })).toEqual([{ name: "go", version: "1.23" }])
    expect(toolOf("actions/setup-node@v4", { "node-version": 22 })).toEqual([{ name: "node", version: "22" }])
    expect(toolOf("hashicorp/setup-terraform@v3", { terraform_version: "1.9.0" })).toEqual([
      { name: "terraform", version: "1.9.0" }
    ])
    expect(toolOf("mlugg/setup-zig@v2", { version: "0.15.1" })).toEqual([{ name: "zig", version: "0.15.1" }])
    expect(toolOf("dtolnay/rust-toolchain@master", { toolchain: "nightly" })).toEqual([
      { name: "rust", version: "nightly" }
    ])
    // An input that is empty, a list, or a file to read the version from gives no version.
    expect(toolOf("mlugg/setup-zig@v2", { version: "" })).toEqual([{ name: "zig" }])
    expect(toolOf("actions/setup-python@v5", { "python-version": ["3.12"] })).toEqual([{ name: "python" }])
    expect(toolOf("actions/setup-python@v5", { "python-version-file": "pyproject.toml" })).toEqual([{ name: "python" }])
    expect(toolOf("actions/setup-node@v4", "not a mapping")).toEqual([{ name: "node" }])
  })

  it("reads literal root version files for Node and Bun without overriding an explicit version", () => {
    const files = new Map([
      [".nvmrc", "24\n"],
      [".node-version", "22.1\r\n"],
      [".bun-version", "1.2.19"],
      [".tool-versions", "nodejs 24.21.0\nbun  1.2.19\npnpm 12.6.0\n"]
    ])
    const read = (file: string) => files.get(file)
    for (const [file, version] of [[".nvmrc", "24"], ["./.node-version", "22.1"], [".tool-versions", "24.21.0"]]) {
      expect(readSetup("actions/setup-node@v6", { "Node-Version-File": file }, read)).toEqual({
        tools: [{ name: "node", version }]
      })
    }
    for (const file of [".bun-version", ".tool-versions"]) {
      expect(readSetup("oven-sh/setup-bun@v2", { "bun-version-file": file }, read)).toEqual({
        tools: [{ name: "bun", version: "1.2.19" }]
      })
    }
    expect(readSetup("actions/setup-node@v6", { "node-version-file": ".tool-versions" }, () => "node 24.22.0\n"))
      .toEqual({ tools: [{ name: "node", version: "24.22.0" }] })
    expect(readSetup("actions/setup-node@v6", { "node-version-file": ".nvmrc", "node-version": 22 }, read))
      .toEqual({ tools: [{ name: "node", version: "22" }] })
  })

  it("normalizes an exact v-prefixed Node pin in .nvmrc only", () => {
    const node = "actions/setup-node@v4"
    const input = { "node-version-file": "./.nvmrc" }
    const pin = () => "v24.22.1\r\n"
    expect(readSetup(node, input, pin)).toEqual({ tools: [{ name: "node", version: "24.22.1" }] })
    for (const version of ["v24", "v24.22", "v024.22.1", "v24.22.1-rc.1", "v24.22.1\nv22.0.0", "v24.22.1 # pin"]) {
      expect(readSetup(node, input, () => version)?.problem).toContain("node-version-file")
    }
    expect(readSetup(node, { "node-version-file": ".node-version" }, pin)?.problem).toContain("node-version-file")
    expect(readSetup("oven-sh/setup-bun@v2", { "bun-version-file": ".bun-version" }, pin)?.problem)
      .toContain("bun-version-file")
  })

  it("reads a Node pin alongside a modeled cache and a literal lockfile path", () => {
    const uses = "actions/setup-node@v4"
    const pin = { "node-version-file": ".nvmrc" }
    const files = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock" }
    for (const [cache, file] of Object.entries(files)) {
      for (
        const extra of [
          {},
          { "cache-dependency-path": `compiler/${file}` },
          { "registry-url": "https://registry.npmjs.org" },
          { "registry-url": "https://registry.npmjs.org/" }
        ]
      ) {
        expect(readSetup(uses, { ...pin, cache, ...extra }, () => "v24.22.1\n"))
          .toEqual({ tools: [{ name: "node", version: "24.22.1" }] })
      }
    }
    const refuse = () => {
      throw new Error("unexpected file read")
    }
    for (
      const extra of [
        { cache: "unknown" },
        { cache: "${{ matrix.manager }}" },
        { cache: "npm", "check-latest": true },
        { cache: "pnpm", "registry-url": "https://example.invalid" },
        { "cache-dependency-path": "yarn.lock" },
        ...["", "/yarn.lock", "../yarn.lock", "a/../yarn.lock", "**/yarn.lock", "${{ env.LOCK }}", ["yarn.lock"]]
          .map((path) => ({ cache: "yarn", "cache-dependency-path": path }))
      ]
    ) {
      expect(readSetup(uses, { ...pin, ...extra }, refuse)?.problem).toContain("node-version-file")
    }
    expect(readSetup(uses, { ...pin, cache: "yarn" }, () => "lts/*")?.problem).toContain("node-version-file")
    expect(readSetup("oven-sh/setup-bun@v2", { "bun-version-file": ".bun-version", cache: "npm" }, refuse)?.problem)
      .toContain("bun-version-file")
  })

  it("accepts only exact numeric project pins with no extra setup behavior", () => {
    const node = "actions/setup-node@v7"
    const file = "apps/design-first/.nvmrc"
    const input = { "node-version-file": "./" + file }
    const disabled = { "package-manager-cache": false }
    for (const options of [{}, disabled, { "package-manager-cache": "false" }]) {
      expect(readSetup(node, { ...input, ...options }, (path) => path === file ? "26.13.0\r\n" : undefined))
        .toEqual({ tools: [{ name: "node", version: "26.13.0" }] })
    }
    for (const name of [file, ".nvmrc"]) {
      for (
        const value of [
          "",
          "26",
          "26.13",
          "26.x",
          "26.13.0\n25.0.0",
          "v26.13.0",
          "lts/*",
          "next",
          "26.13.00",
          "26.13.0-beta.1",
          "26.13.0 # comment",
          "${{ env.NODE }}"
        ]
      ) {
        expect(readSetup(node, { "node-version-file": name, ...disabled }, () => value)?.problem).toContain(
          "node-version-file"
        )
      }
    }
    const refuse = () => {
      throw new Error("unexpected file read")
    }
    for (
      const name of [
        "//host/.nvmrc",
        "a/./.nvmrc",
        "a//.nvmrc",
        "x\\.nvmrc",
        "a:*//.nvmrc",
        ".git/.nvmrc",
        "apps/${{ matrix.name }}/.nvmrc",
        "apps/*/.nvmrc",
        "a/".repeat(9) + ".nvmrc",
        "a".repeat(255) + "/.nvmrc"
      ]
    ) {
      expect(readSetup(node, { "node-version-file": name, ...disabled }, refuse)?.problem).toContain(
        "node-version-file"
      )
    }
    for (
      const extra of [{ "Node-Version-File": ".nvmrc" }, { "check-latest": true }, { "package-manager-cache": true }, {
        "package-manager-cache": "${{ env.CACHE }}"
      }, { cache: "npm" }]
    ) {
      expect(projectNodePin(node, { ...input, ...extra })).toBeUndefined()
      expect(readSetup(node, { ...input, ...extra }, refuse)?.problem).toContain("node-version-file")
    }
    for (const value of ["", null, [], [".nvmrc"], 22]) {
      expect(readSetup(node, { "node-version-file": value, ...disabled }, refuse)?.problem).toContain(
        "node-version-file"
      )
    }
    expect(readSetup(node, input)?.problem).toContain("node-version-file")
    expect(readSetup("actions/setup-node@main", input, refuse)?.problem).toContain("node-version-file")
  })

  it("leaves unknown, dynamic or ambiguous version files unread", () => {
    const node = "actions/setup-node@v6"
    const key = "node-version-file"
    const refuse = () => {
      throw new Error("unexpected file read")
    }
    for (const file of ["../.nvmrc", "/.nvmrc", "ci/../.nvmrc", ".bun-version", "package.json", "${{ env.FILE }}"]) {
      expect(readSetup(node, { [key]: file }, refuse)?.problem).toContain(key)
    }
    expect(readSetup("actions/setup-python@v5", { "python-version-file": ".tool-versions" }, refuse)?.problem)
      .toContain("python-version-file")
    expect(readSetup("oven-sh/setup-bun@v2", { "bun-version-file": ".nvmrc" }, refuse)?.problem).toContain(
      "bun-version-file"
    )
    const custom = { "bun-version-file": ".bun-version", "bun-download-url": "other" }
    expect(readSetup("oven-sh/setup-bun@v2", custom, refuse)?.problem).toContain("bun-version-file")
    expect(readSetup(node, { [key]: ".nvmrc" }, () => undefined)?.problem).toContain(key)
    for (const text of ["", "24\n22", "lts/*", "24 # default", "2.1.3.4", "01.2.3", "99999999999999999"]) {
      expect(readSetup(node, { [key]: ".node-version" }, () => text)?.problem).toContain(key)
    }
    for (const text of ["nodejs 24\nnodejs 22", "nodejs 22 24", "bun 1.2.19", "nodejs 2..3", "node 22\nnodejs 24"]) {
      expect(readSetup(node, { [key]: ".tool-versions" }, () => text)?.problem).toContain(key)
    }
  })

  it("declines a bun prefix collision before the first matching asdf entry", () => {
    const read = (text: string) =>
      readSetup("oven-sh/setup-bun@v2", { "bun-version-file": ".tool-versions" }, () => text)
    expect(read("bundler 2.5.0\nbun 1.2.19")?.problem).toContain("bun-version-file")
    expect(read("bun 1.2.19\nbundler 2.5.0")).toEqual({ tools: [{ name: "bun", version: "1.2.19" }] })
  })

  it("marks file versions that the setup reader cannot resolve", () => {
    for (const name of ["node", "python", "ruby", "go"]) {
      const owner = name === "ruby" ? "ruby" : "actions"
      const uses = `${owner}/setup-${name}@v1`
      const key = `${name}-version-file`
      expect(readSetup(uses, { [key]: "ci/version" })?.problem).toContain(key)
      expect(readSetup(uses, { [key]: "ci/version", [`${name}-version`]: "3" })).toEqual({
        tools: [{ name, version: "3" }]
      })
      expect(readSetup(uses, { [key]: "ci/version", version: "3" })?.problem).toBeUndefined()
      expect(readSetup(uses, { [key]: "" })?.problem).toBeUndefined()
      expect(readSetup(uses, { "version-file": "ci/version", [`${name}-version`]: "3" })?.problem).toBeUndefined()
    }
    expect(readSetup("astral-sh/setup-uv@v9", { version: "0.9", "python-version-file": "python.txt" })?.problem)
      .toContain("python-version-file")
  })

  it("reads a Rust version from the release dtolnay/rust-toolchain is pinned to, and from no other release", () => {
    expect(toolOf("dtolnay/rust-toolchain@1.85.0")).toEqual([{ name: "rust", version: "1.85.0" }])
    expect(toolOf("dtolnay/rust-toolchain@nightly")).toEqual([{ name: "rust", version: "nightly" }])
    expect(toolOf("dtolnay/rust-toolchain@master")).toEqual([{ name: "rust" }])
    expect(toolOf("dtolnay/rust-toolchain")).toEqual([{ name: "rust" }])
    // A commit names the action, not a version of Rust.
    expect(toolOf("dtolnay/rust-toolchain@4305c38b25d97ef35a8ad1f985ccf2d2242004f2")).toEqual([{ name: "rust" }])
    // Another action's release is its own version.
    expect(toolOf("actions-rs/toolchain@v1.0.6")).toEqual([{ name: "rust" }])
    expect(toolOf("actions-rust-lang/setup-rust-toolchain@v1.10.1")).toEqual([{ name: "rust" }])
    expect(toolOf("actions/setup-node@22")).toEqual([{ name: "node" }])
  })

  it("is no setup action when what its name says is a server, a cluster, an environment or the job's own preparation", () => {
    for (
      const uses of [
        "medyagh/setup-minikube@v0.0.19",
        "engineerd/setup-kind@v0.6.2",
        "ankane/setup-postgres@v1",
        "ankane/setup-mysql@v1",
        "conda-incubator/setup-miniconda@v3",
        "mamba-org/setup-micromamba@v2",
        "docker/setup-qemu-action@v3",
        "docker/setup-docker-action@v4",
        "msys2/setup-msys2@v2",
        "acme/setup-env@v1",
        "acme/setup-ci@v1",
        "r-lib/actions/setup-r-dependencies@v2",
        "acme/setup-python-env@v1"
      ]
    ) {
      expect(readSetup(uses, undefined), uses).toBeUndefined()
    }
  })

  it("reads what a setup action sets up besides the tool it is named for", () => {
    // uv is told which Python to run: a version of Python the job asks for.
    expect(toolOf("astral-sh/setup-uv@v9", { version: "0.9.7", "python-version": "3.11" })).toEqual([
      { name: "uv", version: "0.9.7" },
      { name: "python", version: "3.11" }
    ])
    expect(toolOf("astral-sh/setup-uv@v9", { "enable-cache": true })).toEqual([{ name: "uv" }])
    // The Gradle action keeps a cache; it installs Gradle only when asked for a version.
    expect(readSetup("gradle/actions/setup-gradle@v4", undefined)).toEqual({ tools: [] })
    expect(readSetup("gradle/actions/setup-gradle@v4", { "gradle-version": "8.10" })).toEqual({
      tools: [{ name: "gradle", version: "8.10" }]
    })
  })

  it("is not a setup action when the name says no such thing, or the action is local or a container", () => {
    expect(readSetup("actions/checkout@v4", undefined)).toBeUndefined()
    expect(readSetup("github/codeql-action/init@v4", undefined)).toBeUndefined()
    expect(readSetup("./.github/actions/setup-node", undefined)).toBeUndefined()
    expect(readSetup("docker://ghcr.io/acme/setup-node:1", undefined)).toBeUndefined()
    expect(readSetup("setup-node", undefined)).toBeUndefined()
  })

  it("reads the command a setup action also runs", () => {
    const gems = "bundle config set --local path vendor/bundle\nbundle install --jobs 4"
    expect(readSetup("ruby/setup-ruby@v1", { "ruby-version": "3.4.6", "bundler-cache": true })).toEqual({
      tools: [{ name: "ruby", version: "3.4.6" }],
      command: gems
    })
    expect(readSetup("ruby/setup-ruby@v1", { "bundler-cache": "true" })?.command).toBe(gems)
    for (const off of [false, "false", null]) {
      expect(readSetup("ruby/setup-ruby@v1", { "bundler-cache": off })).toEqual({ tools: [{ name: "ruby" }] })
    }
    expect(readSetup("pnpm/action-setup@v4", { run_install: true })).toEqual({
      tools: [{ name: "pnpm" }],
      command: "pnpm install"
    })
    expect(readSetup("pnpm/action-setup@v4", { run_install: false })).toEqual({ tools: [{ name: "pnpm" }] })
  })

  it("says so when a setup action runs something that was not read", () => {
    expect(readSetup("ruby/setup-ruby@v1", { "bundler-cache": true, "working-directory": "docs" })).toEqual({
      tools: [{ name: "ruby" }],
      problem: "installs gems in a way that was not read (bundler-cache)"
    })
    expect(readSetup("ruby/setup-ruby@v1", { "bundler-cache": "${{ matrix.cache }}" })?.problem).toContain("gems")
    expect(readSetup("pnpm/action-setup@v4", { run_install: [{ args: ["--frozen-lockfile"] }] })).toEqual({
      tools: [{ name: "pnpm" }],
      problem: "installs packages with its own arguments (run_install)"
    })
    expect(readSetup("astral-sh/setup-uv@v9", { "activate-environment": true })).toEqual({
      tools: [{ name: "uv" }],
      problem: "makes an environment the steps after it run in (activate-environment)"
    })
    expect(readSetup("astral-sh/setup-uv@v9", { "activate-environment": false })).toEqual({ tools: [{ name: "uv" }] })
    // It turns warnings into errors for the steps after it, unless told to set no flags.
    expect(readSetup("actions-rust-lang/setup-rust-toolchain@v1", { toolchain: "1.85.0" })).toEqual({
      tools: [{ name: "rust", version: "1.85.0" }],
      problem: "sets RUSTFLAGS for the steps after it"
    })
    expect(readSetup("actions-rust-lang/setup-rust-toolchain@v1", { rustflags: "" })).toEqual({
      tools: [{ name: "rust" }]
    })
  })

  it("reads pnpm/setup with an explicit runtime, install default, and strict input checks", () => {
    expect(readSetup("pnpm/setup@v3", { runtime: "node@24", cache: true })).toEqual({
      tools: [{ name: "pnpm" }, { name: "node", version: "24" }],
      command: "pnpm install"
    })
    expect(
      readSetup(
        "pnpm/setup@v3",
        { runtime: "node@24", cache: true },
        (p) => p === "pnpm-lock.yaml" ? "lock\n" : undefined
      )
    ).toEqual({
      tools: [{ name: "pnpm" }, { name: "node", version: "24" }],
      command: "pnpm install --frozen-lockfile"
    })
    expect(
      readSetup(
        "pnpm/setup@v3",
        { runtime: "node@24", "require-lockfile": false },
        (p) => p === "pnpm-lock.yaml" ? "lock\n" : undefined
      )
    ).toEqual({
      tools: [{ name: "pnpm" }, { name: "node", version: "24" }],
      command: "pnpm install"
    })
    expect(readSetup("pnpm/setup@v3", { version: "12.0.0", runtime: "node@${{ inputs.node-version }}" })).toEqual({
      tools: [{ name: "pnpm", version: "12.0.0" }, { name: "node", version: "${{ inputs.node-version }}" }],
      command: "pnpm install"
    })
    expect(readSetup("pnpm/setup@v3", { runtime: "bun", install: false })).toEqual({
      tools: [{ name: "pnpm" }, { name: "bun" }]
    })
    expect(readSetup("pnpm/setup@v3", { runtime: "deno@2.1.0", install: "true", "require-lockfile": true })).toEqual({
      tools: [{ name: "pnpm" }, { name: "deno", version: "2.1.0" }],
      command: "pnpm install --frozen-lockfile"
    })
    expect(readSetup("pnpm/setup@v3", { runtime: "node@24", "working-directory": ".", install: "false" })).toEqual({
      tools: [{ name: "pnpm" }, { name: "node", version: "24" }]
    })
    for (
      const bad of [
        {},
        { runtime: "python@3.12" },
        { runtime: "node@" },
        { runtime: "node@24@extra" },
        { runtime: "node@24", dest: "/opt/pnpm" },
        { runtime: "node@24", "working-directory": "apps/web" },
        { runtime: "node@24", cache: "yes" },
        { runtime: "node@24", cache: true, "save-cache": false },
        { runtime: "node@24", "require-lockfile": "maybe" },
        { runtime: "node@24", install: "custom" }
      ]
    ) {
      expect(readSetup("pnpm/setup@v3", bad)?.problem, JSON.stringify(bad)).toBeDefined()
    }
  })

  it("reads nubjs/setup-nub with optional node-version and rejects mutating registry/directory options", () => {
    expect(readSetup("nubjs/setup-nub@v0", { "nub-version": "0.8.3" })).toEqual({
      tools: [{ name: "nub", version: "0.8.3" }]
    })
    expect(readSetup("nubjs/setup-nub@v0", { "nub-version": "0.8.3", "node-version": "${{ matrix.node }}" })).toEqual({
      tools: [{ name: "nub", version: "0.8.3" }, { name: "node", version: "${{ matrix.node }}" }]
    })
    expect(
      readSetup("nubjs/setup-nub@v0", {
        version: "0.8.3",
        "registry-url": "https://registry.npmjs.org",
        "working-directory": ".",
        "always-auth": false
      })
    ).toEqual({
      tools: [{ name: "nub", version: "0.8.3" }]
    })
    for (
      const bad of [
        { "nub-version": "0.8.3", scope: "@acme" },
        { "nub-version": "0.8.3", "working-directory": "packages/app" },
        { "nub-version": "0.8.3", "registry-url": "https://npm.pkg.github.com" },
        { "nub-version": "0.8.3", "always-auth": true }
      ]
    ) {
      expect(readSetup("nubjs/setup-nub@v0", bad)?.problem, JSON.stringify(bad)).toBeDefined()
    }
  })

  it("reads an exact Node pin from a setup-vp manifest and declines unresolved files", () => {
    const setup = (text?: string) =>
      readSetup(
        "voidzero-dev/setup-vp@v1",
        { "node-version-file": "package.json" },
        (file) => file === "package.json" ? text : undefined
      )
    expect(readSetup("voidzero-dev/setup-vp@v1", { "node-version-file": "package.json" })?.problem)
      .toBe("reads its tool version from a file (node-version-file)")
    for (
      const manifest of [
        { volta: { node: "v22.18.0" } },
        { engines: { node: ">=20" }, devEngines: { runtime: { name: "node", version: "22.18.0" } } }
      ]
    ) {
      expect(setup(JSON.stringify(manifest))).toEqual({
        tools: [{ name: "vp" }, { name: "node", version: "22.18.0" }]
      })
    }
    for (
      const text of [
        undefined,
        "{",
        "null",
        JSON.stringify({ engines: { node: 22 } }),
        JSON.stringify({ devEngines: { runtime: { name: "bun", version: "1.2.3" } } })
      ]
    ) {
      expect(setup(text)).toEqual({
        tools: [{ name: "vp" }],
        problem: "reads its tool version from a file (node-version-file)"
      })
    }
  })

  it("declines malformed or case-colliding inputs before planning a pnpm composite install", () => {
    const uses = "wevm/actions/.github/actions/pnpm@v1"
    for (const inputs of ["skip-cache", { "skip-cache": true, "SKIP-CACHE": false }]) {
      expect(readSetup(uses, inputs, () => JSON.stringify({ packageManager: "pnpm@10.0.0" }))).toEqual({
        tools: [],
        problem: "requires valid skip-cache and an exact Node version"
      })
    }
  })

  it("keeps setup-vp install defaults without a lockfile and rejects malformed install YAML", () => {
    const setup = (inputs: unknown) => readSetup("voidzero-dev/setup-vp@v1", inputs, () => undefined)
    expect(setup({ run_install: true })?.command).toBe("vp install")
    expect(setup({ "run-install": { args: [] } })?.command).toBe("vp install")
    expect(setup({ "run-install": "args: [" })).toEqual({
      tools: [{ name: "vp" }],
      problem: "installs packages with unmodeled run-install options"
    })
  })

  it("reads voidzero-dev/setup-vp with package.json node pin and safe run-install options", () => {
    const files = new Map([
      ["package.json", JSON.stringify({ engines: { node: "26.14.0" } })],
      ["pnpm-lock.yaml", "lockfileVersion: '9.0'\n"]
    ])
    const read = (p: string) => files.get(p)
    expect(
      readSetup(
        "voidzero-dev/setup-vp@250f29ce396baf5e8f24498e17c0dfdebabc26eb",
        { "node-version-file": "package.json", cache: false, "run-install": false },
        read
      )
    ).toEqual({
      tools: [{ name: "vp" }, { name: "node", version: "26.14.0" }]
    })
    expect(
      readSetup(
        "voidzero-dev/setup-vp@v1",
        { "node-version-file": "package.json", cache: true, "run-install": true },
        read
      )
    ).toEqual({
      tools: [{ name: "vp" }, { name: "node", version: "26.14.0" }],
      command: "vp install --frozen-lockfile"
    })
    expect(
      readSetup(
        "voidzero-dev/setup-vp@v1",
        {
          "node-version-file": "package.json",
          cache: true,
          "run-install": "args:\n  - --filter=@t3tools/scripts...\n"
        },
        read
      )
    ).toEqual({
      tools: [{ name: "vp" }, { name: "node", version: "26.14.0" }],
      command: "vp install --filter=@t3tools/scripts..."
    })
    for (
      const bad of [
        { cache: "pnpm" },
        { "run-install": true, run_install: false },
        { "working-directory": "apps/web" },
        { "registry-url": "https://npm.pkg.github.com" },
        { "always-auth": true },
        { "run-install": "args:\n  - --no-frozen-lockfile\n" },
        { "run-install": "args:\n  - --filter;rm -rf /\n" },
        { "run-install": "cwd: apps/web\nargs:\n  - --offline\n" },
        { unknown: "1" }
      ]
    ) {
      expect(readSetup("voidzero-dev/setup-vp@v1", bad, read)?.problem, JSON.stringify(bad)).toBeDefined()
    }
  })

  it("reads biomejs/setup-biome with optional version and rejects unmodeled inputs", () => {
    expect(readSetup("biomejs/setup-biome@77af1e9ce0cc32955e83b0c3e30c28ae3b81cab7", undefined)).toEqual({
      tools: [{ name: "biome" }]
    })
    expect(readSetup("biomejs/setup-biome@v2", { version: "2.0.0" })).toEqual({
      tools: [{ name: "biome", version: "2.0.0" }]
    })
    expect(readSetup("biomejs/setup-biome@v2", { version: "2.0.0", "custom-flag": true })?.problem).toContain(
      "setup-biome"
    )
  })

  it("unwraps vendored upstream setup actions while leaving unmodeled vendored actions blocked", () => {
    expect(
      readSetup(
        "wevm/actions/vendor/oven-sh/setup-bun/v2.2.0@e0e99cfdac7c74eadc3ee7281015c0bf0496d6ac",
        { "bun-version": "1.2.19" }
      )
    ).toEqual({
      tools: [{ name: "bun", version: "1.2.19" }]
    })
    expect(
      readSetup(
        "wevm/actions/vendor/pnpm/action-setup/v6@e0e99cfdac7c74eadc3ee7281015c0bf0496d6ac",
        { version: "10.0.0" }
      )
    ).toEqual({
      tools: [{ name: "pnpm", version: "10.0.0" }]
    })
    expect(
      readSetup(
        "wevm/actions/vendor/foundry-rs/foundry-toolchain/v1.9.2@e0e99cfdac7c74eadc3ee7281015c0bf0496d6ac",
        {}
      )?.problem
    ).toBeDefined()
    expect(
      readSetup(
        "wevm/actions/.github/actions/pnpm@b518cf981b50a4c745a8b7335fc693f34b108a75",
        { "node-version": "24.22.1" },
        (p) => p === "package.json" ? "{\"packageManager\":\"pnpm@12.16.1\"}" : undefined
      )
    ).toEqual({
      tools: [{ name: "pnpm", version: "12.16.1" }, { name: "node", version: "24.22.1" }],
      command: "pnpm install",
      composite: true
    })
  })
})
