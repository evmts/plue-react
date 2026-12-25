// A test double for jj's configured signing command. Always consume stdin
// before reporting the invocation, even if the caller writes in several chunks.
import { appendFileSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

readFileSync(0)
const args = process.argv.slice(2)
appendFileSync(join(dirname(process.execPath), "signer-ran"), args.join(" ") + "\n")
process.stdout.write(
  args.includes("--verify")
    ? "[GNUPG:] GOODSIG 0 x\n"
    : "-----BEGIN PGP SIGNATURE-----\n\nabc\n-----END PGP SIGNATURE-----\n"
)
