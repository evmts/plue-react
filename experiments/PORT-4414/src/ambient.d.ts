declare module "@journeyapps/wa-sqlite/dist/wa-sqlite.mjs" {
  const factory: (options: { readonly wasmBinary: BufferSource }) => Promise<unknown>
  export default factory
}
declare module "@journeyapps/wa-sqlite/src/examples/MemoryVFS.js" {
  export const MemoryVFS: new(name: string, module: unknown) => never
}
