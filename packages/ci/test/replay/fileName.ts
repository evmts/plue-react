import { execFileSync } from "node:child_process"

/**
 * Stage the exact filename bytes without asking macOS to check them out.
 * APFS rejects invalid UTF-8 and HFS+ can replace the offending byte with
 * printable text. Git accepts the raw name through its NUL-delimited index.
 */
export const stageRawName = (root: string, name: Buffer): void => {
  const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "ok\n" }).toString().trim()
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd: root,
    input: Buffer.concat([Buffer.from(`100644 ${oid}\t`), name, Buffer.from([0])])
  })
}
