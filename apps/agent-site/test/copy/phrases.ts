/** What no string on the page may say, and why. */
export const BANNED: ReadonlyArray<{ readonly why: string; readonly pattern: RegExp }> = [
  {
    why: "superlative",
    pattern: /\b(best|fastest|easiest|simplest|smartest|safest|leading|ultimate|unmatched|perfect(ly)?)\b/i
  },
  {
    why: "superlative",
    pattern: /\b(most (powerful|advanced|secure)|world[- ]class|state[- ]of[- ]the[- ]art|cutting[- ]edge|next[- ]gen(eration)?)\b/i
  },
  {
    why: "promotion",
    pattern: /\b(revolutionary|seamless(ly)?|effortless(ly)?|magic(al)?|powerful|blazing(ly)?|delightful|simply|easily)\b|!/i
  },
  {
    why: "promotion",
    pattern: /\b(supercharge\w*|unlock\w*|unleash\w*|game[- ]chang\w+|just works|real agent)\b/i
  },
  {
    why: "comparison",
    pattern: /\b(better|faster|cheaper|safer|smarter|easier|unlike|compared (to|with)|versus|vs\.?|alternative to|than)\b/i
  },
  {
    why: "adoption",
    pattern: /\b(trusted by|used by|loved by|join|teams?|companies|customers|developers|users|thousands|millions|stars|downloads)\b/i
  },
  {
    why: "roadmap",
    pattern: /\b(soon|coming|upcoming|roadmap|planned|will|future|eventually|not yet|for now|beta)\b/i
  },
  {
    why: "a promise no test can keep",
    pattern: /\b(secure(ly)?|safe(ly)?|private(ly)?|anonymous(ly)?|guarantee\w*|always|never|any agent|every agent|unlimited|instant(ly)?|free|production[- ]ready|stable)\b/i
  },
  {
    why: "says a model answered the demo",
    pattern: /\b(AI|LLM|intelligen\w+|thinks?|thinking|live model|real model)\b/i
  },
  {
    why: "the name of another Smithers app (FLOW-6)",
    pattern: /\bplayground\b/i
  },
  {
    why: "an internal modeling word (D-16)",
    pattern: /\b(threads?|tasks?|charters?|grants?|profiles?|cells?|frames?|seats?|envelopes?)\b/i
  },
  {
    why: "a code or a stack trace in place of a message",
    pattern: /\b(undefined|null|exception|stack|ECONN\w*|WebSocket|127\.0\.0\.1|localhost)\b|\w+_\w+/i
  }
]

/** The reasons `text` may not be shown. */
export const objections = (text: string): ReadonlyArray<string> =>
  BANNED.flatMap(({ why, pattern }) => pattern.test(text) ? [why] : [])
