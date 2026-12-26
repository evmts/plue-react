/**
 * The closed `SMITHERS_*` environment contract.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import * as Environment from "../src/Environment.ts"

describe("the environment contract", () => {
  it("documents the shared login, backend commands, and local CLI settings", () => {
    expect(Environment.names.map((name) => name.name)).toEqual([
      "SMITHERS_AUDIENCE",
      "SMITHERS_REMOTE",
      "SMITHERS_TOKEN",
      "SMITHERS_API_ORIGIN",
      "SMITHERS_AUTH_FILE",
      "SMITHERS_DISABLE_SYSTEM_KEYRING",
      "SMITHERS_GITHUB_API_URL",
      "SMITHERS_GITHUB_APP_POLL_INTERVAL_MS",
      "SMITHERS_AGENT_DOCS_URL",
      "SMITHERS_AGENT_DOCS_TIMEOUT_MS",
      "SMITHERS_WORKSPACE_SSH_CONNECT_TIMEOUT_SECONDS",
      "SMITHERS_WORKSPACE_CREATE_POLL_INTERVAL_MS",
      "SMITHERS_CREDENTIAL_KEY",
      "SMITHERS_GITHUB_CREDENTIAL_IDS",
      "SMITHERS_CACHE_URL",
      "SMITHERS_CACHE_TOKEN",
      "SMITHERS_CACHE_NAMESPACE",
      "SMITHERS_MCP_CONFIG",
      "SMITHERS_OPENAI_AUTH",
      "SMITHERS_SEATS",
      "SMITHERS_TEST_COMMAND",
      "SMITHERS_TEST_CONTAINER",
      "SMITHERS_TEST_CWD",
      "SMITHERS_TEST_TIMEOUT_MS",
      "SMITHERS_SANDBOX_IMAGE",
      "SMITHERS_BASH_CONTAINER",
      "SMITHERS_ASKS",
      "SMITHERS_CHECKOUT_NO_LATER_COMMITS",
      "SMITHERS_BACKEND",
      "SMITHERS_MEMORY_DB",
      "SMITHERS_SUPERVISOR_STANCE",
      "SMITHERS_BUG_ENDPOINT",
      "SMITHERS_ALERT_TELEGRAM_TOKEN",
      "SMITHERS_ALERT_EMAIL_API_KEY",
      "SMITHERS_JJ_PATH",
      "SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS",
      "SMITHERS_INSIDE_RUN",
      "SMITHERS_RUN_ID"
    ])
    for (const name of Environment.names) expect(name.purpose.length).toBeGreaterThan(0)
  })

  it("matches the variables the project and state page says are read", () => {
    const page = readFileSync(new URL("../docs/concepts/project-and-state.md", import.meta.url), "utf8")
    const section = page.split("## The environment")[1]!.split("\n## ")[0]!
    const [intro, table] = section.split("| --- | --- |") as [string, string]
    const known = Environment.names.map((name) => name.name)
    const variables = (text: string) => [...text.matchAll(/`(SMITHERS_[A-Z_]+)`/g)].map((match) => match[1]!)
    const rows = table.split("\n").flatMap((line) => variables(line.split("|")[1] ?? ""))
    expect(rows.length).toBeGreaterThan(0)
    // The native file helper reads its own path, outside the CLI's public settings.
    expect(rows.filter((name) => !known.includes(name))).toEqual(["SMITHERS_WORKSPACE_JJ_EXPORT_BINARY"])
    expect(variables(intro).filter((name) => known.includes(name))).toEqual([])
    const backend = table.split("\n").find((line) => line.startsWith("| `SMITHERS_BACKEND`"))
    for (const value of ["sqlite", "postgres"]) {
      expect(Environment.unsupportedBackend(value)).toBeUndefined()
      expect(backend).toContain(`\`${value}\``)
    }
  })

  it("does not infer alternate prefixes", () => {
    expect(Environment.read({ FLOWS_BACKEND: "pglite" }, "SMITHERS_BACKEND")).toBeUndefined()
    expect(Environment.read({ FLOWS_API_KEY: "token" }, "SMITHERS_TOKEN")).toBeUndefined()
    expect(Environment.read({ FLOWS_RUN_ID: "run-1" }, "SMITHERS_RUN_ID")).toBeUndefined()
    expect(Environment.read({ FLOWS_REMOTE: "alternate" }, "SMITHERS_REMOTE")).toBeUndefined()
  })

  it("reads the canonical name", () => {
    expect(Environment.read({ SMITHERS_REMOTE: "canonical" }, "SMITHERS_REMOTE")).toBe("canonical")
  })

  it("treats an exported-but-empty value as unset", () => {
    // An exported blank is how a shell spells "not configured"; reading it as
    // a value turns `export SMITHERS_TOKEN=` into an empty bearer token.
    expect(Environment.read({ SMITHERS_REMOTE: "" }, "SMITHERS_REMOTE")).toBeUndefined()
  })

  it("reads a name the table does not carry without inventing an alias", () => {
    expect(Environment.read({ ANTHROPIC_API_KEY: "key" }, "ANTHROPIC_API_KEY")).toBe("key")
    expect(Environment.read({ FLOWS_ANTHROPIC_API_KEY: "key" }, "ANTHROPIC_API_KEY")).toBeUndefined()
  })

  it("reads a positive integer and ignores anything else", () => {
    expect(
      Environment.readInteger(
        { SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS: "5000" },
        "SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS"
      )
    )
      .toBe(5000)
    expect(Environment.readInteger({ SMITHERS_TEST_TIMEOUT_MS: "42" }, "SMITHERS_TEST_TIMEOUT_MS")).toBe(42)
    for (const value of ["30abc", " 30", "30 ", "0", "-1", "3e2", "soon", ""]) {
      expect(
        Environment.readInteger(
          { SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS: value },
          "SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS"
        )
      )
        .toBeUndefined()
    }
    expect(Environment.readInteger({}, "SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS")).toBeUndefined()
  })

  it("caps a millisecond budget at the longest wait a timer can hold", () => {
    // Node fires a timer longer than 2^31-1 ms after 1 ms, so an operator who
    // asked for a very long wait got an immediate abort instead.
    const longest = 2_147_483_647
    const env = (value: string) => ({ SMITHERS_AGENT_DOCS_TIMEOUT_MS: value })
    expect(Environment.readMilliseconds(env("3000"), "SMITHERS_AGENT_DOCS_TIMEOUT_MS")).toBe(3000)
    expect(Environment.readMilliseconds(env(String(longest)), "SMITHERS_AGENT_DOCS_TIMEOUT_MS")).toBe(longest)
    expect(Environment.readMilliseconds(env("3000000000"), "SMITHERS_AGENT_DOCS_TIMEOUT_MS")).toBe(longest)
    expect(Environment.readMilliseconds(env("9".repeat(400)), "SMITHERS_AGENT_DOCS_TIMEOUT_MS")).toBe(longest)
    for (const value of ["0", "-1", "1.5", "30s", ""]) {
      expect(Environment.readMilliseconds(env(value), "SMITHERS_AGENT_DOCS_TIMEOUT_MS")).toBeUndefined()
    }
  })
})

describe("the database-backend refusal", () => {
  it("accepts sqlite and an unset value", () => {
    expect(Environment.unsupportedBackend(undefined)).toBeUndefined()
    expect(Environment.unsupportedBackend("")).toBeUndefined()
    expect(Environment.unsupportedBackend("sqlite")).toBeUndefined()
    expect(Environment.unsupportedBackend("postgres")).toBeUndefined()
  })

  it("uses the database contract's sentence verbatim for every other value", () => {
    // The contract prints one exact sentence, and an operator's script greps
    // for it. Paraphrasing it — this module said "pglite is not supported in
    // 1.0.0-rc.0" and never named the fix — is a contract change. The literal
    // is repeated here rather than read off the module, so a rewritten
    // constant fails instead of agreeing with itself.
    const expected =
      "unsupported_database: choose sqlite or postgres. PostgreSQL requires SMITHERS_POSTGRES_URL or DATABASE_URL. See https://smithers.sh/migration/1.0#databases."

    expect(Environment.unsupportedBackendMessage).toBe(expected)
    for (const backend of ["pglite", "mysql"]) {
      expect(Environment.unsupportedBackend(backend)).toBe(expected)
    }
  })
})
