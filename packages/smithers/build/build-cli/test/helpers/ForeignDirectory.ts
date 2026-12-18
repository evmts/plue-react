import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"

/**
 * A real ownership boundary below a test workspace. The walks use lstat on
 * each lexical ancestor. A link in the temporary directory lets an ordinary
 * user start at a system-owned child without writing outside the fixture.
 */
export const foreignDirectory = async (root: string): Promise<string> => {
  const parent = NodePath.join(root, "ownership-boundary")
  const child = NodePath.join(parent, "bin")
  if (process.getuid?.() === 0) {
    // Root owns the system directories. Give only the empty fixture child
    // another uid, keeping the private temporary parent under our control.
    await Fs.mkdir(child, { recursive: true })
    await Fs.chown(child, 1, -1)
  } else {
    await Fs.symlink("/usr", parent, "dir")
  }
  const stats = await Fs.lstat(child)
  if (!stats.isDirectory() || stats.uid === process.getuid?.()) {
    throw new Error("Expected a differently owned directory")
  }
  return child
}
