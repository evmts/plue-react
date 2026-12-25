/** Reached only through `import()`, so a bundler defers the whole module. */
const compile = async (bytes) => WebAssembly.instantiate(bytes, {})
export default () => compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
