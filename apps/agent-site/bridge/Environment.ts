/**
 * What the agent's process inherits, and what never reaches the page.
 *
 * The agent gets the variables a program needs to start and find its own login (`PATH`, `HOME` and the few below, with
 * every `LC_*`), plus the ones the visitor names with `--env`. Every other variable of the terminal the bridge was
 * started in stays out of the agent. That limits what is handed over, not what the agent can reach: it runs under the
 * visitor's account, so it can read the visitor's files, saved logins included, and use the network.
 *
 * The names are `@smthrs/kernel`'s `ChildProcessEnvironment.inheritedNames`.
 */
import { isCredentialName } from "@smthrs/model/Auth"

export type Environment = Readonly<Record<string, string | undefined>>

const INHERITED: ReadonlyArray<string> = ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "SHELL"]

/** A shorter value is as likely a word of the answer (`true`, `eu-1`) as a secret. */
const MIN_SECRET = 8

const inherited = (name: string): boolean => INHERITED.includes(name) || name.startsWith("LC_")

/** The agent's environment: the inherited names, then the named ones that are set. */
export const forAgent = (own: Environment, named: ReadonlyArray<string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(own).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && (named.includes(entry[0]) || inherited(entry[0]) && !isCredentialName(entry[0]))
    )
  )

/**
 * The values replaced in everything the page is sent: the folder, the visitor's home folder, each variable named with
 * `--env`, and every variable of this process whose name says it is a credential, given to the agent or not.
 */
export const secrets = (
  own: Environment,
  named: ReadonlyArray<string>,
  folders: ReadonlyArray<string>
): ReadonlyArray<string> => [
  ...folders,
  ...(own.HOME === undefined ? [] : [own.HOME]),
  ...Object.entries(own).flatMap(([name, value]) =>
    value !== undefined && value.length >= MIN_SECRET && (named.includes(name) || isCredentialName(name)) ? [value] : []
  )
]
