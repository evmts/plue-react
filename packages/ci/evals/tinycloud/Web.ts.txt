import { globSync } from "node:fs";
import { join, relative } from "node:path";
import { Smithers as S } from "@smthrs/targets";

// Match web-sdk-tests.yml. Each test needs a fresh Bun process and private home.
const web = "packages/web-sdk";
const patterns = ["tests/*.test.ts", "tests/*.test.js", "tests/*.bun.ts", "tests/ui/*.test.ts"];
const files = globSync(patterns, { cwd: new URL("../../packages/web-sdk/", import.meta.url) }).sort();
if (!files.length) throw new Error("No Web SDK tests found");

// S.glob respects .gitignore, but some tests import generated bundles directly.
const root = join(import.meta.dirname, "../..");
const bundles = globSync(["packages/*/dist/**/*", "packages/sdk-rs/packages/*/dist/**/*"], {
  cwd: root,
  withFileTypes: true,
})
  .filter((entry) => entry.isFile())
  .map((entry) => relative(root, join(entry.parentPath, entry.name)))
  .sort();

const shared = S.Filegroup({
  srcs: [
    S.file("//package.json"),
    S.file("//bun.lock"),
    S.file("//.smithers/bun.lock"),
    S.file("//bunfig.toml"),
    S.file("//tsconfig.base.json"),
    S.file("//.github/scripts/run-private-tests.sh"),
    ...bundles.map((path) => S.file(`//${path}`)),
    S.glob("//packages/**/*", {
      exclude: [
        "//packages/**/node_modules/**",
        ...patterns.map((pattern) => `//${web}/${pattern}`),
      ],
    }),
  ],
});

const targets = Object.fromEntries(files.map((file) => [
  file.replaceAll("/", "_"),
  S.Shell.Test({
    bin: S.Host.bin("bash"),
    tools: [S.Host.bin("bun"), S.Host.bin("node")],
    args: [
      "-c",
      'cd packages/web-sdk && exec bash ../../.github/scripts/run-private-tests.sh bun test "./$1"',
      "web-test",
      file,
    ],
    data: [shared, S.file(`//${web}/${file}`)],
    env: { BUN_JSC_useConcurrentJIT: "0", OPENCREDENTIALS_FIXTURE_OPTIONAL: "1" },
    sandbox: "none",
  }),
]));
if (Object.keys(targets).length !== files.length) throw new Error("Duplicate Web SDK test label");

export const Package = S.Package({ targets: { shared, ...targets } });
