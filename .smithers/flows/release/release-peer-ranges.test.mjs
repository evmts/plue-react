import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { inc, satisfies } from "semver"
import {
  EXPECTED_EFFECT_VERSION,
  SUPPORTED_EFFECT_RANGE
} from "../../../packages/repo-targets/contracts/check-single-effect-version.mjs"
import { readWorkspaceManifests } from "./pack-release.mjs"
import { publishedPackages } from "./published-packages.mjs"
import { peerRangesOf, smokeVibePeers } from "./release-peer-ranges.mjs"

test("the all-adapters smoke installs the exact tested VibeLang pair within the published ranges", () => {
  const workspace = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))
  const peers = peerRangesOf([...readWorkspaceManifests().values()].filter((pkg) => publishedPackages.includes(pkg.name)))
  const selected = smokeVibePeers(peers, workspace.devDependencies)
  assert.equal(selected.get("vibelang"), "0.0.13")
  assert.equal(selected.get("vibelang-unplugin"), selected.get("vibelang"))
  assert.equal(selected.get("effect"), peers.get("effect"))
  assert.throws(() => smokeVibePeers(peers, { ...workspace.devDependencies, vibelang: "0.0.16" }), /matching VibeLang/)
  assert.throws(() => smokeVibePeers(new Map([["vibelang", "0.0.16"]]), workspace.devDependencies), /published peer/)
})

test("optional Vibe integrations admit both compiler releases and retain the workspace development pin", () => {
  const manifests = [...readWorkspaceManifests().values()]
  for (const [name, peer] of [
    ["@smthrs/build-cli", "vibelang"],
    ["@smthrs/testing", "vibelang"],
    ["@smthrs/platform-node", "vibelang-unplugin"]
  ]) {
    const manifest = manifests.find((entry) => entry.name === name)
    assert.equal(manifest.peerDependencies[peer], "0.0.13 || 0.0.16")
    assert.deepEqual(manifest.peerDependenciesMeta[peer], { optional: true })
    assert.equal(manifest.devDependencies[peer], "0.0.13")
  }
})

// #4238: 53 published packages declared `effect` at exactly the tested release,
// so no application on a later Effect could install them. peerRangesOf joins
// differing declarations into an intersection, so one stale exact pin among
// the ranged peers changes the answer for that name.
test("every published package declares the one supported effect peer range", () => {
  const manifests = [...readWorkspaceManifests().values()]
  assert.deepEqual(manifests.map((manifest) => manifest.name).sort(), [...publishedPackages].sort())
  assert.equal(peerRangesOf(manifests).get("effect"), SUPPORTED_EFFECT_RANGE, "one range, with no exact pin to intersect it")
  const declaring = manifests.filter((manifest) => manifest.peerDependencies?.effect !== undefined)
  assert.equal(declaring.length, publishedPackages.length - 1, "every published package except the deprecation notice")
  for (const manifest of declaring) {
    assert.equal(manifest.peerDependencies.effect, SUPPORTED_EFFECT_RANGE, manifest.name)
    assert.notEqual(manifest.peerDependencies.effect, EXPECTED_EFFECT_VERSION, manifest.name + " pins effect exactly")
  }
})

// A versioned optional adapter peer refuses a supported application whichever
// form it takes, so each is named in peerDependenciesMeta alone and any version
// is selected, held to the application's Effect by the adapter's own peer.
test("no published library gives an optional Effect adapter peer a version", () => {
  const libraries = [...readWorkspaceManifests().values()]
  const optional = libraries.flatMap((manifest) =>
    Object.entries(manifest.peerDependenciesMeta ?? {})
      .filter(([name, meta]) => name.startsWith("@effect/") && meta.optional === true)
      .map(([name]) => [manifest, name])
  )
  assert.ok(optional.length >= 5, "the database, engine store, kernel and testing adapters")
  for (const [manifest, name] of optional) {
    assert.equal(manifest.peerDependencies?.[name], undefined, manifest.name + " " + name)
    assert.equal(peerRangesOf([manifest]).get(name), "*", manifest.name + " " + name)
  }
})

test("the supported Effect range admits the tested release and later releases of its major only", () => {
  const range = peerRangesOf([...readWorkspaceManifests().values()]).get("effect")
  const next = (release) => inc(EXPECTED_EFFECT_VERSION, release)
  // 4.2.0 is the release npm tagged latest when the exact peer refused it.
  for (const version of [EXPECTED_EFFECT_VERSION, next("patch"), next("minor"), "4.2.0"]) {
    assert.equal(satisfies(version, range), true, version)
  }
  for (const version of ["4.0.5", "4.1.0", "4.0.0-rc.115", next("major"), next("preminor")]) {
    assert.equal(satisfies(version, range), false, version)
  }
})

test("one exact Effect peer among ranged ones is visible as drift", () => {
  const ranged = { name: "@fixture/ranged", peerDependencies: { effect: SUPPORTED_EFFECT_RANGE } }
  const pinned = { name: "@fixture/pinned", peerDependencies: { effect: EXPECTED_EFFECT_VERSION } }
  assert.equal(peerRangesOf([ranged, ranged]).get("effect"), SUPPORTED_EFFECT_RANGE)
  const drifted = peerRangesOf([ranged, pinned]).get("effect")
  assert.notEqual(drifted, SUPPORTED_EFFECT_RANGE)
  assert.equal(satisfies(inc(EXPECTED_EFFECT_VERSION, "minor"), drifted), false, "the intersection refuses the next minor")
})

test("observability's API peer excludes versions its OpenTelemetry SDK dependencies refuse", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../packages/smithers/flows/observability/package.json", import.meta.url), "utf8"))
  const range = peerRangesOf([manifest]).get("@opentelemetry/api")
  assert.equal(satisfies("1.9.1", range), true)
  for (const version of ["1.9.0", "1.10.0", "1.11.0", "2.0.0"]) assert.equal(satisfies(version, range), false, version)
})

test("release consumers satisfy all peer contracts, including union ranges", () => {
  const peers = peerRangesOf([
    { peerDependencies: { vitest: "^4.1.9 || ^5.0.0", effect: "^4.0.5", "@smthrs/flow": "workspace:*" } },
    { peerDependencies: { vitest: "4.1.9", effect: "^4.0.5" } },
    {}
  ])
  assert.equal(peers.get("vitest"), "^4.1.9 4.1.9 || ^5.0.0 4.1.9")
  assert.equal(peers.get("effect"), "^4.0.5")
  assert.equal(peers.has("@smthrs/flow"), false)
})

test("minimal consumers select only required peers and explicitly requested optional adapters", () => {
  const manifests = [{ peerDependencies: { effect: "^4.0.5", node: "1", browser: "2" },
    peerDependenciesMeta: { node: { optional: true }, browser: { optional: true } } }]
  assert.deepEqual([...peerRangesOf(manifests, { optionalPeers: [] })], [["effect", "^4.0.5"]])
  assert.deepEqual([...peerRangesOf(manifests, { optionalPeers: ["node"] })], [["effect", "^4.0.5"], ["node", "1"]])
  assert.equal(peerRangesOf(manifests).get("browser"), "2")
})

test("selected first-party peers retain their exact release contracts", () => {
  const manifests = [{ peerDependencies: { "@smthrs/platform-node": "1.0.0-rc.0", "@smthrs/testing": "1.0.0-rc.0" },
    peerDependenciesMeta: { "@smthrs/testing": { optional: true } } }]
  assert.deepEqual([...peerRangesOf(manifests, { optionalPeers: [], includeFirstParty: true })], [["@smthrs/platform-node", "1.0.0-rc.0"]])
  assert.deepEqual([...peerRangesOf(manifests, { optionalPeers: ["@smthrs/testing"], includeFirstParty: true })],
    [["@smthrs/platform-node", "1.0.0-rc.0"], ["@smthrs/testing", "1.0.0-rc.0"]])
})

test("an executable selects an optional adapter and all selected consumers constrain its range", () => {
  const library = { peerDependencies: { sqlite: "^1", vitest: "^4.1.9 || ^5.0.0" },
    peerDependenciesMeta: { sqlite: { optional: true }, vitest: { optional: true } } }
  for (const executable of [{ dependencies: { sqlite: "1.2.0" } }, { peerDependencies: { sqlite: "1.2.0" } }]) {
    const peers = peerRangesOf([library, executable], { optionalPeers: [] })
    assert.equal(peers.has("sqlite"), true)
    assert.equal(peers.has("vitest"), false)
  }
  assert.equal(peerRangesOf([library, { peerDependencies: { vitest: "4.1.9" } }], { optionalPeers: [] }).get("vitest"),
    "^4.1.9 4.1.9 || ^5.0.0 4.1.9")
})

test("an explicitly installed first-party facade selects its optional peer contract", () => {
  const manifests = [
    { name: "@smthrs/recording-fixture", peerDependencies: { "@smthrs/testing": "1.0.0-rc.0" },
      peerDependenciesMeta: { "@smthrs/testing": { optional: true } } },
    { name: "@smthrs/testing", version: "1.0.0-rc.0" }
  ]
  assert.deepEqual([...peerRangesOf(manifests, { optionalPeers: [], includeFirstParty: true })],
    [["@smthrs/testing", "1.0.0-rc.0"]])
})

test("peer selection preserves single-use manifest iterators", () => {
  const manifests = new Map([
    ["library", { peerDependencies: { effect: "^4.0.5", sqlite: "1" },
      peerDependenciesMeta: { sqlite: { optional: true } } }],
    ["cli", { dependencies: { sqlite: "1" } }]
  ])
  assert.deepEqual([...peerRangesOf(manifests.values(), { optionalPeers: [] })],
    [["effect", "^4.0.5"], ["sqlite", "1"]])
})

test("a library's ranged adapter peer and an executable's exact one select the exact version", () => {
  // The published shape: the database library accepts any driver in the
  // supported range, and the executable asks for the one built for the Effect
  // it installs. The smoke installs the intersection, which only that version meets.
  const library = { peerDependencies: { effect: "^4.0.5", "@effect/sql-sqlite-node": "^4.0.5" },
    peerDependenciesMeta: { "@effect/sql-sqlite-node": { optional: true } } }
  const executable = { dependencies: { effect: "4.0.5" }, peerDependencies: { "@effect/sql-sqlite-node": "4.0.5" } }
  const peers = peerRangesOf([library, executable])
  assert.equal(peers.get("@effect/sql-sqlite-node"), "^4.0.5 4.0.5")
  assert.equal(peers.get("effect"), "^4.0.5")
})

test("an optional adapter declared only in peerDependenciesMeta is selected at any version", () => {
  // @smthrs/database names its SQL adapters this way; the smoke installs every
  // optional peer, and a consumer that selects one is held to the others' ranges.
  const library = { peerDependencies: { effect: "^4.0.5" },
    peerDependenciesMeta: { "@effect/sql-pg": { optional: true }, vitest: { optional: true } } }
  assert.deepEqual([...peerRangesOf([library])], [["effect", "^4.0.5"], ["@effect/sql-pg", "*"], ["vitest", "*"]])
  assert.deepEqual([...peerRangesOf([library], { optionalPeers: [] })], [["effect", "^4.0.5"]])
  assert.deepEqual([...peerRangesOf([library], { optionalPeers: ["@effect/sql-pg"] })], [["effect", "^4.0.5"], ["@effect/sql-pg", "*"]])
  const executable = { dependencies: { effect: "4.0.5" }, peerDependencies: { "@effect/sql-pg": "4.0.5" } }
  assert.equal(peerRangesOf([library, executable], { optionalPeers: [] }).get("@effect/sql-pg"), "* 4.0.5")
})
