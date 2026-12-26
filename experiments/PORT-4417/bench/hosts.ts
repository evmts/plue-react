/** The compared hosts, by the letters the README uses. */
import { NodeHost } from "@smthrs/platform-node"
import * as PersistentHelper from "../src/PersistentHelper.ts"
import { candidate, type Host, original, type Session, session, sessionOf } from "../test/support.ts"

export const hosts = (root: string): Record<string, Host> => ({
  "A original": original,
  ...(process.env.PORT4417_BROKER === undefined
    ? {}
    : { "B persistent helper": PersistentHelper.layer(process.env.PORT4417_BROKER) }),
  "C in-process": candidate(root)
})

/** Not a candidate: Node's filesystem with no grants and no confinement, as a lower bound. */
export const floor = "floor: unconfined"

export const sessions = async (root: string, withFloor: boolean): Promise<Map<string, Session>> => {
  const opened = new Map<string, Session>()
  for (const [name, host] of Object.entries(hosts(root))) opened.set(name, await session(root, host))
  if (withFloor) opened.set(floor, await sessionOf(NodeHost.NodeFileSystem.layer))
  return opened
}
