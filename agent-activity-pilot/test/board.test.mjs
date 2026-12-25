import assert from "node:assert/strict"
import { test } from "node:test"
import { createBoard } from "../src/board.mjs"

// The bundle uses Smithers' `workNoticeVisible`; the browser test covers it. This is its rule for these states.
const visible = ({ state, updatedAtMs, hidden }, now) => !hidden && (state !== "done" || now < updatedAtMs + 4000)
const event = (agent, kind, text = "") => ({ agent, kind, text })
const agents = (rows) => rows.map(({ agent }) => agent)

test("needs you, then failed, then working, then done; newest first; three at most", () => {
  const board = createBoard(visible)
  for (const [t, ...rest] of [[1, "A", "started"], [2, "B", "failed", "x"], [3, "C", "needs_you", "y"], [4, "D", "done"], [5, "E", "failed", "z"]]) board.apply(event(...rest), t)
  assert.deepEqual(agents(board.view(10)), ["C", "E", "B"])
  assert.equal(board.unseen(10), 0)
})

test("without hold, a finished toast leaves and a new failure is a new row", () => {
  const board = createBoard(visible)
  board.apply(event("A", "done"), 0)
  assert.equal(board.view(3999).length, 1)
  assert.equal(board.view(4000).length, 0)
  board.apply(event("A", "started"), 5000)
  const [before] = board.view(5000)
  board.apply(event("A", "failed", "x"), 6000)
  assert.notEqual(board.view(6000)[0].key, before.key)
})

test("with hold, rows and buttons under the person's focus stay, and what they hide is counted", () => {
  const board = createBoard(visible)
  board.apply(event("A", "needs_you", "x"), 0)
  const [before] = board.view(0, { hold: true })
  board.apply(event("A", "resolved"), 1)
  board.apply(event("A", "done"), 2)
  board.apply(event("B", "failed", "y"), 3)
  const held = board.view(9000, { hold: true, focusInside: true })
  assert.deepEqual([held.length, held[0].key, held[0].state, held[0].action], [1, before.key, "done", "Answer"])
  assert.equal(board.unseen(9000), 1)
  assert.deepEqual(agents(board.view(9000, { hold: true })), ["B"])
})

test("hide removes the row at once, even while held", () => {
  const board = createBoard(visible)
  board.apply(event("A", "failed", "x"), 0)
  board.apply(event("B", "failed", "y"), 1)
  board.view(1, { hold: true })
  board.hide("B")
  assert.deepEqual(agents(board.view(2, { hold: true, focusInside: true })), ["A"])
})
