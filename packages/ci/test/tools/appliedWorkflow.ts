export const workflow = (jobs: Readonly<Record<string, string | ReadonlyArray<string>>>): string =>
  [
    "name: CI",
    "on: [push, pull_request]",
    "jobs:",
    ...Object.entries(jobs).flatMap(([id, commands]) => [
      `  ${id}:`,
      `    runs-on: ${process.platform === "darwin" ? "macos-latest" : "ubuntu-latest"}`,
      "    steps:",
      "      - uses: actions/checkout@v4",
      ...(typeof commands === "string" ? [commands] : commands).map((command) =>
        `      - run: ${JSON.stringify(command)}`
      )
    ]),
    ""
  ].join("\n")
