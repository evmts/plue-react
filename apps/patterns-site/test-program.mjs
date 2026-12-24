// Compile and load a standalone TypeScript export with the same plugin as Play.
export async function loadProgram(contents) {
  const { build } = await import("esbuild")
  const { default: vibelang } = await import("vibelang-unplugin/esbuild")
  const { fileURLToPath } = await import("node:url")
  const output = await build({
    stdin: { contents, loader: "ts", resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
    plugins: [vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })],
    write: false, bundle: true, minify: true, platform: "browser", format: "esm"
  })
  return import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].contents).toString("base64"))
}

export function loadWorkflows(ids) {
  return loadProgram('export * as Schema from "effect/Schema"\n' +
    ids.map((id, i) => `export * as m${i} from "./live/${id}.ts"`).join("\n"))
}
