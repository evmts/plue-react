#!/usr/bin/env node
/**
 * The bridge between the page at agent.smithers.sh and an agent on this machine.
 *
 *   node bridge/main.ts --dir <folder> -- <ACP agent command>
 *
 * `@smthrs/agent` is partly VibeLang source, which Node loads through this hook, so the program itself is imported after.
 */
await import("vibelang/register")
const { main } = await import("./Command.ts")
main()
