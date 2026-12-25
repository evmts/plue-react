import { execFileSync } from "node:child_process"
import { join } from "node:path"

/** Build a real child process, including on hosts that cannot execute a shebang. */
export const compileFixture = (directory: string, name: string, source: string): string => {
  const binary = join(directory, name)
  execFileSync("bun", [
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    join(import.meta.dirname, "fixtures", source),
    "--outfile",
    binary
  ], { cwd: directory, stdio: "pipe" })
  return binary
}
