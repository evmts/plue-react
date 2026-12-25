/**
 * just-bash over any Effect `FileSystem`: the interpreter reads and writes the
 * same service the rest of a step does, so a command inside a workspace step
 * is part of that step's transaction.
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type { FsStat, IFileSystem } from "just-bash"

const encoder = new TextEncoder()

/** The errno each `PlatformError` tag names, which the interpreter prints. */
const codes: Readonly<Record<string, string>> = {
  AlreadyExists: "EEXIST",
  NotFound: "ENOENT",
  PermissionDenied: "EACCES",
  BadResource: "ENOTDIR"
}

const run = async <A>(effect: Effect.Effect<A, unknown>): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return exit.value
  const failure = Cause.squash(exit.cause) as {
    readonly reason?: { readonly _tag: string; readonly pathOrDescriptor?: string; readonly cause?: { readonly code?: string } }
  }
  const code = failure.reason?.cause?.code ?? codes[failure.reason?._tag ?? ""] ?? "EIO"
  throw Object.assign(new Error(`${code}: ${failure.reason?.pathOrDescriptor ?? String(failure)}`), { code })
}

const binary = (options: unknown): boolean => {
  const encoding = typeof options === "string" ? options : (options as { readonly encoding?: string } | undefined)?.encoding
  return encoding === "binary" || encoding === "latin1"
}

const bytesOf = (content: string | Uint8Array, options: unknown): Uint8Array =>
  typeof content !== "string"
    ? content
    : binary(options)
    ? Uint8Array.from(content, (character) => character.charCodeAt(0) & 0xff)
    : encoder.encode(content)

const textOf = (bytes: Uint8Array, options: unknown): string => {
  if (!binary(options)) return new TextDecoder().decode(bytes)
  let out = ""
  for (const byte of bytes) out += String.fromCharCode(byte)
  return out
}

const resolvePath = (base: string, path: string): string => {
  const parts: Array<string> = []
  for (const part of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
    if (part === "..") parts.pop()
    else if (part !== "" && part !== ".") parts.push(part)
  }
  return `/${parts.join("/")}`
}

const statOf = (info: FileSystem.File.Info, ino: number): FsStat => ({
  isFile: info.type === "File",
  isDirectory: info.type === "Directory",
  isSymbolicLink: info.type === "SymbolicLink",
  mode: info.mode,
  size: Number(info.size),
  mtime: Option.getOrElse(info.mtime, () => new Date(0)),
  dev: 1,
  ino
})

/** The interpreter's view of `fs`. */
export const bashFileSystem = (fs: FileSystem.FileSystem): IFileSystem => {
  // `mv` and `cp` refuse to run without file identity. These volumes have no
  // hard links, so a canonical path is one: number them as they are seen.
  const numbers = new Map<string, number>()
  const numberOf = (path: string): number => {
    const known = numbers.get(path) ?? numbers.size + 1
    numbers.set(path, known)
    return known
  }
  return {
    readFile: async (path, options) => textOf(await run(fs.readFile(path)), options),
    readFileBuffer: (path) => run(fs.readFile(path)),
    writeFile: (path, content, options) => run(fs.writeFile(path, bytesOf(content, options))),
    appendFile: (path, content, options) => run(fs.writeFile(path, bytesOf(content, options), { flag: "a" })),
    exists: (path) => run(fs.exists(path)),
    stat: async (path) => statOf(await run(fs.stat(path)), numberOf(await run(fs.realPath(path)))),
    lstat: async (path) => {
      const info = await run(fs.lstat(path))
      return statOf(info, numberOf(info.type === "SymbolicLink" ? `link:${path}` : await run(fs.realPath(path))))
    },
    mkdir: (path, options) => run(fs.makeDirectory(path, { recursive: options?.recursive === true })),
    readdir: (path) => run(fs.readDirectory(path)),
    rm: (path, options) =>
      run(fs.remove(path, { recursive: options?.recursive === true, force: options?.force === true })),
    cp: async (from, to, options) => {
      const copy = async (source: string, target: string): Promise<void> => {
        const info = await run(fs.stat(source))
        if (info.type !== "Directory") return run(fs.writeFile(target, await run(fs.readFile(source)), { mode: info.mode & 0o777 }))
        if (options?.recursive !== true) throw Object.assign(new Error(`EISDIR: ${source}`), { code: "EISDIR" })
        await run(fs.makeDirectory(target, { recursive: true }))
        for (const name of await run(fs.readDirectory(source))) await copy(`${source}/${name}`, `${target}/${name}`)
      }
      await copy(from, to)
    },
    mv: (from, to) => run(fs.rename(from, to)),
    resolvePath,
    // Globs walk with `readdir`; no caller here needs the synchronous listing.
    getAllPaths: () => [],
    chmod: (path, mode) => run(fs.chmod(path, mode)),
    symlink: (target, path) => run(fs.symlink(target, path)),
    link: (from, to) => run(fs.link(from, to)),
    readlink: (path) => run(fs.readLink(path)),
    realpath: (path) => run(fs.realPath(path)),
    utimes: (path, atime, mtime) => run(fs.utimes(path, atime, mtime))
  }
}
