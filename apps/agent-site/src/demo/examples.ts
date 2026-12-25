/** What the page lists. An example runs the prompt it shows, never a visitor's text. */
export interface Example {
  readonly id: string
  readonly title: string
  readonly prompt: string
}

export const examples = [
  {
    id: "typed-answer",
    title: "Typed answer",
    prompt: "Read this order as data: two flat whites and a croissant, for Ana."
  },
  {
    id: "tool-call",
    title: "Tool call",
    prompt: "Which day is the launch? The notes are in notes/launch.md."
  },
  {
    id: "failed-call",
    title: "Failed call",
    prompt: "Which port does the server use? The settings are in config/server.json."
  }
] as const satisfies ReadonlyArray<Example>

export type ExampleId = (typeof examples)[number]["id"]

/** The example `request` asks for, or `undefined` when its id is unknown or its prompt is not that example's own. */
export const requested = (
  request: { readonly example?: string | undefined; readonly prompt: string }
): (typeof examples)[number] | undefined =>
  examples.find(({ id, prompt }) => id === request.example && prompt === request.prompt)
