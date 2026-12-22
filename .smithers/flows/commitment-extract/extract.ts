import { type CommitmentFile, MAX_COMMITMENTS, MAX_MESSAGE_TEXT, type Owner } from "./store.ts"

const CURLY_APOSTROPHE = /[‘’′]/g
const normalizeCurly = (text: string): string => text.replace(CURLY_APOSTROPHE, "'")

const FIRST_PERSON =
  /^(?:I will|I'll|I'm going to|I am going to|let me|I plan to|I intend to|I need to|I should|I must)\b/i
const AGENT_FIRST_PERSON = /^(?:I'll|I will|I'm going to|let me)\b/i

const IMPERATIVE_VERBS =
  "fix|add|create|update|write|build|refactor|review|test|deploy|handle|implement|set up|check|investigate|look into|remove|delete|change|move|rename|merge|revert|rewrite|clean up|debug|resolve|configure|install|upgrade|migrate|optimize|document|repair"
const IMPERATIVE = new RegExp(`^(?:${IMPERATIVE_VERBS})\\b`, "i")

const POLITE_PREFIX = /^(?:please\s+|can you\s+|could you\s+|would you\s+|will you\s+)/i
const SUPERSEDE_PREFIX = /^(?:actually|instead|rather)\s*,?\s*/i
const FIRST_PERSON_PREFIX =
  /^(?:I will\s+|I'll\s+|I'm going to\s+|I am going to\s+|let me\s+|I plan to\s+|I intend to\s+|I need to\s+|I should\s+|I must\s+)/i

const CANCEL_PATTERN = /^cancel\b\s*(.+)/i
const SUPERSEDE_PATTERN = /^(?:actually|instead|rather)\b.*?\b(?:I will|I'll|let me)\b/i

const QUOTED_LINE = /^\s*>\s/
const FENCE = /^```/
const CODEX_OPEN = /<codex_delegation\b/i
const CODEX_CLOSE = /<\/codex_delegation\b/i
const STANDALONE_QUOTE = /^(['""'"]).+\1\s*$/
const DELEGATION =
  /\b(?:you said|they said|he said|she said|someone mentioned|was told|forwarding|quoting|according to)\b/i
const NOISE = /^\s*(?:ok|okay|sure|thanks|thank you|yes|no|maybe|hmm|huh|lol|haha)\s*[.!?]*\s*$/i

const ACTION_SYNONYMS: ReadonlyArray<[string, string]> = [
  ["repair", "fix"],
  ["resolve", "fix"],
  ["debug", "fix"],
  ["build", "create"],
  ["write", "create"],
  ["implement", "create"],
  ["upgrade", "update"],
  ["migrate", "update"],
  ["remove", "delete"],
  ["clean up", "delete"],
  ["look into", "investigate"],
  ["check", "investigate"]
]

export interface ChatMessage {
  readonly role: "user" | "agent"
  readonly text: string
  readonly messageId: string
  readonly timestamp: string
  readonly context?: string | undefined
}

const normalize = (text: string): string => text.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim()

const canonicalize = (text: string): string => {
  let s = normalizeCurly(text).trim()
  s = s.replace(SUPERSEDE_PREFIX, "")
  s = s.replace(POLITE_PREFIX, "")
  s = s.replace(FIRST_PERSON_PREFIX, "")
  s = normalize(s)
  s = s.replace(/\b(?:the|a|an|this|that|my|our|your)\b/g, " ")
  for (const [from, to] of ACTION_SYNONYMS) {
    s = s.replace(new RegExp(`\\b${from}\\b`, "g"), to)
  }
  return s.replace(/\s+/g, " ").trim()
}

const stableId = (context: string, owner: string, canonical: string): string => {
  const input = `${context}::${owner}::${canonical}`
  let hash = 0
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0
  }
  return `c-${(hash >>> 0).toString(36)}`
}

const stripQuotesAndFences = (text: string): ReadonlyArray<string> => {
  const lines = normalizeCurly(text).split("\n")
  const result: Array<string> = []
  let inFence = false
  let inDelegation = false
  for (const line of lines) {
    if (FENCE.test(line.trim())) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (CODEX_OPEN.test(line) && CODEX_CLOSE.test(line)) continue
    if (CODEX_OPEN.test(line)) {
      inDelegation = true
      continue
    }
    if (CODEX_CLOSE.test(line)) {
      inDelegation = false
      continue
    }
    if (inDelegation) continue
    if (QUOTED_LINE.test(line)) continue
    result.push(line)
  }
  return result
}

const splitSentences = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const result: Array<string> = []
  for (const line of lines) {
    const parts = line.split(/(?<=[.!?])\s+/)
    for (const p of parts) {
      const t = p.trim()
      if (t.length > 5) result.push(t)
    }
  }
  return result
}

export interface ExtractedCommitment {
  readonly id: string
  readonly text: string
  readonly canonical: string
  readonly owner: Owner
  readonly source: string
}

export interface ExtractionResult {
  readonly commitments: ReadonlyArray<ExtractedCommitment>
  readonly cancellations: ReadonlyArray<{ readonly canonical: string; readonly context: string }>
  readonly supersessions: ReadonlyArray<
    { readonly canonical: string; readonly replacementId: string; readonly context: string }
  >
}

export const extractFromMessage = (message: ChatMessage): ExtractionResult => {
  const fullText = normalizeCurly(message.text.slice(0, MAX_MESSAGE_TEXT))
  if (NOISE.test(fullText)) return { commitments: [], cancellations: [], supersessions: [] }

  const cleanLines = stripQuotesAndFences(fullText)
  const sentences = splitSentences(cleanLines)
  const commitments: Array<ExtractedCommitment> = []
  const cancellations: Array<{ canonical: string; context: string }> = []
  const supersessions: Array<{ canonical: string; replacementId: string; context: string }> = []
  const ctx = message.context ?? ""
  const seen = new Set<string>()

  for (const sentence of sentences) {
    if (DELEGATION.test(sentence)) continue
    if (STANDALONE_QUOTE.test(sentence.trim())) continue

    if (message.role === "user") {
      const cancelMatch = CANCEL_PATTERN.exec(sentence)
      if (cancelMatch) {
        const target = cancelMatch[1]!.trim()
        const canonTarget = canonicalize(target)
        if (canonTarget.length > 0) {
          cancellations.push({ canonical: canonTarget, context: ctx })
        }
        continue
      }
    }

    let matched = false
    let owner: Owner = message.role === "user" ? "user" : "agent"

    const stripped = sentence.replace(POLITE_PREFIX, "").trim()

    const afterSupersede = normalizeCurly(sentence).trim().replace(SUPERSEDE_PREFIX, "").trim()

    if (message.role === "agent") {
      if (AGENT_FIRST_PERSON.test(afterSupersede)) {
        matched = true
        owner = "agent"
      }
    } else {
      if (FIRST_PERSON.test(afterSupersede)) {
        matched = true
        owner = "user"
      } else if (IMPERATIVE.test(stripped)) {
        matched = true
        owner = "agent"
      }
    }

    if (matched) {
      const canonical = canonicalize(sentence)
      const id = stableId(ctx, owner, canonical)
      if (!seen.has(id)) {
        seen.add(id)
        commitments.push({ id, text: sentence.trim(), canonical, owner, source: sentence.trim() })
        if (message.role === "user" && SUPERSEDE_PATTERN.test(normalizeCurly(sentence))) {
          supersessions.push({ canonical, replacementId: id, context: ctx })
        }
      }
    }
  }

  return { commitments, cancellations, supersessions }
}

export const applyExtraction = (
  existing: CommitmentFile,
  extraction: ExtractionResult,
  message: ChatMessage
): {
  file: CommitmentFile
  added: ReadonlyArray<string>
  cancelled: ReadonlyArray<string>
  superseded: ReadonlyArray<string>
} => {
  const ctx = message.context ?? ""
  const processedMessages = [...existing.processedMessages]
  const msgKey = JSON.stringify([ctx, message.role, message.messageId])

  if (processedMessages.includes(msgKey)) {
    return { file: existing, added: [], cancelled: [], superseded: [] }
  }

  const commitments = existing.commitments.map((c) => ({
    ...c,
    evidence: [...c.evidence],
    verificationHistory: [...c.verificationHistory],
    userOverride: c.userOverride !== null ? { ...c.userOverride } : null
  }))
  const added: Array<string> = []
  const cancelled: Array<string> = []
  const superseded: Array<string> = []

  for (const cancel of extraction.cancellations) {
    if (cancel.context !== ctx) continue
    const matches: Array<typeof commitments[number]> = []
    for (const c of commitments) {
      if (c.context !== ctx) continue
      if (c.status !== "open" && c.status !== "uncertain" && c.status !== "disputed") continue
      const cCanon = canonicalize(c.text)
      if (cCanon.includes(cancel.canonical) || cancel.canonical.includes(cCanon)) {
        matches.push(c)
      }
    }
    if (matches.length === 1) {
      const c = matches[0]!
      c.status = "cancelled"
      c.cancelledReason = `Cancelled by message ${message.messageId}`
      c.updatedAt = message.timestamp
      cancelled.push(c.id)
    }
  }

  for (const item of extraction.commitments) {
    if (commitments.some((c) => c.id === item.id)) continue

    if (commitments.length >= MAX_COMMITMENTS) {
      throw new Error(
        `Commitment store is full (${MAX_COMMITMENTS}). Archive or remove old commitments before adding new ones.`
      )
    }

    commitments.push({
      id: item.id,
      text: item.text,
      owner: item.owner,
      status: "open",
      context: ctx,
      source: item.source,
      messageId: message.messageId,
      createdAt: message.timestamp,
      updatedAt: message.timestamp,
      supersededBy: null,
      cancelledReason: null,
      evidence: [],
      verificationHistory: [],
      userOverride: null
    })
    added.push(item.id)
  }

  for (const sup of extraction.supersessions) {
    if (sup.context !== ctx) continue
    const replacement = commitments.find((x) => x.id === sup.replacementId)
    if (replacement === undefined) continue
    let bestMatch: typeof commitments[number] | null = null
    let ambiguous = false
    for (const c of commitments) {
      if (c.id === sup.replacementId) continue
      if (c.status !== "open") continue
      if (c.context !== ctx) continue
      if (c.owner !== replacement.owner) continue
      const cCanon = canonicalize(c.text)
      const cWords = cCanon.split(" ").filter((w) => w.length > 3)
      const overlap = cWords.filter((w) => sup.canonical.includes(w)).length
      const score = cWords.length > 0 ? overlap / cWords.length : 0
      if (score > 0.6) {
        if (bestMatch !== null) {
          ambiguous = true
          break
        }
        bestMatch = c
      }
    }
    if (bestMatch !== null && !ambiguous) {
      bestMatch.status = "superseded"
      bestMatch.supersededBy = sup.replacementId
      bestMatch.updatedAt = message.timestamp
      superseded.push(bestMatch.id)
    }
  }

  processedMessages.push(msgKey)
  const trimmedMessages = processedMessages.length > 1000 ? processedMessages.slice(-500) : processedMessages

  return { file: { version: 1, commitments, processedMessages: trimmedMessages }, added, cancelled, superseded }
}
