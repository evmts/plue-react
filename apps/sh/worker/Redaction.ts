/** What replaces a credential in terminal output. */
export const REDACTED_CREDENTIAL = "[redacted credential]"

/** A Layer 1 hub bearer token: `sh1.<base64url payload>.<base64url hmac>` (`citc/Auth.ts`). */
const HUB_TOKEN = /sh1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g

/**
 * A smithers.sh session or MCP / CLI bearer token: `<base64url JSON payload>.<base64url hmac>`
 * (`Auth.ts`). A JSON object's base64url always starts `eyJ`, so this also covers a JWT.
 */
const SIGNED_JSON_TOKEN = /eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g

/**
 * Removes bearer credentials from text bound for a terminal, its scrollback or an exec response.
 *
 * A sandbox's output reaches every viewer attached to it and anything that reads its screen, so a
 * command that prints its environment or process list must not hand them a credential. `known`
 * values are removed exactly; credential-shaped text is removed by pattern, which also covers a
 * token minted for an earlier command. It can't stop a driver who encodes a value before printing it.
 */
export const redactCredentials = (text: string, known: ReadonlyArray<string> = []): string => {
  let out = text
  for (const value of known) {
    if (value.length > 0) out = out.split(value).join(REDACTED_CREDENTIAL)
  }
  return out.replace(HUB_TOKEN, REDACTED_CREDENTIAL).replace(SIGNED_JSON_TOKEN, REDACTED_CREDENTIAL)
}

/**
 * One instance per PTY attachment or local producer, spanning replay and live
 * bytes. Pass through the fixed public "sh1" or "ey" so typing ordinary
 * words like "ls" never stalls. Once the payload reaches the minimum
 * length, mask the entire dotted run, including any signature still to come.
 * This intentionally also hides truncated tokens and bounds memory even for
 * unterminated output. Discard the instance without flushing on disconnect.
 */
export class TerminalRedactor {
  #pending = ""
  #masking = false

  write(chunk: string): string {
    // The visible part of the previous candidate has already been sent.
    const visible = (prefix: string) => Math.min(prefix.length, prefix.startsWith("s") ? 3 : 2)
    const shown = visible(this.#pending)
    const text = this.#pending + chunk
    this.#pending = ""
    const candidate = /(sh1\.[A-Za-z0-9_-]{8}|eyJ[A-Za-z0-9_-]{16})|(?:s|sh|sh1|sh1\.[A-Za-z0-9_-]{0,7}|e|ey|eyJ[A-Za-z0-9_-]{0,15})$/g
    const delimiter = /[^A-Za-z0-9_.-]/g
    let offset = 0
    let output = ""
    while (offset < text.length) {
      if (this.#masking) {
        delimiter.lastIndex = offset
        const end = delimiter.exec(text)
        if (!end) break
        offset = end.index
        this.#masking = false
      }
      candidate.lastIndex = offset
      const match = candidate.exec(text)
      if (!match) return output + text.slice(Math.max(offset, shown))
      output += text.slice(Math.max(offset, shown), match.index + visible(match[0]))
      if (!match[1]) {
        this.#pending = match[0]
        break
      }
      output += REDACTED_CREDENTIAL
      this.#masking = true
      offset = candidate.lastIndex
    }
    return output
  }
}
