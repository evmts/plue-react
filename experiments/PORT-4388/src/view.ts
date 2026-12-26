/**
 * Draws a live list straight into the page: only the rows on screen exist, a
 * change touches only the cells whose text differs, and the row a person is on
 * stays under them while the list moves.
 *
 * The host draws everything, so every live list is one keyboard grid with
 * names, positions and sort state for assistive technology. The plugin cannot
 * leave them out.
 */
import { type Controls, Engine, type Line } from "./engine.ts"
import { cells, wholeNumber, wordOf } from "./format.ts"
import type { Program, Row, RowSchema, Scalar } from "./program.ts"

/** The host's `Host.Live`: the current rows, and a call after every change. */
export interface Live {
  readonly current: () => ReadonlyArray<Row>
  readonly subscribe: (listener: () => void) => () => void
}

/** What the list needs from its host. */
export interface ListHost {
  /** The view's title and where its plugin comes from, both drawn by the host. */
  readonly title: string
  readonly origin: string
  /** Epoch milliseconds. */
  readonly now: () => number
  /** The person moved onto a row. */
  readonly select?: (key: string) => void
  /** The person pressed Enter, or pressed twice, on a row. */
  readonly press?: (key: string, row: Row) => void
}

/** The tallest scroll area every browser lays out exactly; a longer list scrolls faster than its rows move. */
const tallest = 15_000_000
const overscan = 6

const make = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  attributes: Readonly<Record<string, string>> = {},
  text = ""
): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag)
  if (className !== "") element.className = className
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  if (text !== "") element.textContent = text
  return element
}

/** One drawn line, and what it last drew. */
interface Drawing {
  readonly element: HTMLElement
  readonly cells: ReadonlyArray<HTMLElement>
  readonly texts: Array<string>
  readonly tones: Array<string>
  id: string
  row: Row | undefined
  line: number
  top: number
}

const idOf = (line: Pick<Line, "kind" | "key">): string => `${line.kind}:${line.key}`

/** Draws a checked program over a live query, and answers what takes it away again. */
export const draw = (
  into: HTMLElement,
  program: Program,
  schema: RowSchema,
  live: Live,
  host: ListHost
): (() => void) => {
  const engine = new Engine(program, schema)
  const columns = cells(program)
  const ticking = columns.some((column) => column.ticks)

  const root = make("section", "live-list", { "aria-label": host.title })
  root.style.setProperty("--tracks", `minmax(0, 3fr) ${"minmax(0, 1fr) ".repeat(columns.length - 1)}`)
  const bar = make("header", "live-bar")
  bar.append(make("h2", "live-title", {}, host.title), make("span", "live-origin", {}, host.origin))
  const summary = make("p", "live-counts", { "aria-label": "Summary" })
  const counts = (program.counts ?? []).map(({ label }) => {
    const number = make("b", "", {}, "0")
    const item = make("span", "")
    item.append(number, ` ${label}`)
    summary.append(item)
    return number
  })
  const controls = make("div", "live-controls")
  const size = make("span", "live-size")
  const status = make("p", "live-status", { role: "status" })
  const scroll = make("div", "live-scroll", { tabindex: "-1" })
  const grid = make("div", "live-grid", { role: "grid", "aria-label": program.label })
  grid.setAttribute("aria-colcount", String(columns.length))
  const head = make("div", "live-row live-head", { role: "row", "aria-rowindex": "1" })
  const body = make("div", "live-body", { role: "rowgroup" })
  const empty = make("p", "live-empty", {}, program.empty)
  const top = make("div", "", { role: "rowgroup" })
  top.append(head)
  grid.append(top, body)
  scroll.append(grid, empty)
  root.append(bar, summary, controls, status, scroll)

  let height = 1
  let viewport = 0
  let first = 0
  let cursor: { kind: Line["kind"]; key: string; line: number } | undefined
  const drawn = new Map<string, Drawing>()
  const spare: { row: Array<Drawing>; group: Array<Drawing> } = { row: [], group: [] }

  const cellsOf = (count: number): Drawing => {
    const element = make("div", "live-row", { role: "row", tabindex: "-1" })
    const parts = columns.slice(0, count).map((column) => {
      const cell = make("div", "live-cell", { role: "gridcell" })
      if (column.align === "end") cell.dataset["align"] = "end"
      const inner = column.tone === undefined ? cell : cell.appendChild(make("span", "live-tone"))
      element.append(cell)
      return inner
    })
    return { element, cells: parts, texts: [], tones: [], id: "", row: undefined, line: -1, top: -1 }
  }
  const headingOf = (): Drawing => {
    const drawing = cellsOf(0)
    drawing.element.classList.add("live-group")
    const cell = make("div", "live-cell", { role: "gridcell", "aria-colspan": String(columns.length) })
    const count = make("span", "live-group-size")
    const label = make("span", "")
    cell.append(label, count)
    drawing.element.append(cell)
    return { ...drawing, cells: [label, count] }
  }
  const write = (drawing: Drawing, index: number, text: string): void => {
    if (drawing.texts[index] === text) return
    drawing.texts[index] = text
    drawing.cells[index]!.textContent = text
  }

  /** Brings one line's element up to date and answers it. */
  const place = (line: Line, at: number, now: number): Drawing => {
    const id = idOf(line)
    let drawing = drawn.get(id)
    if (drawing === undefined) {
      drawing = spare[line.kind].pop() ?? (line.kind === "row" ? cellsOf(columns.length) : headingOf())
      drawing.id = id
      drawing.row = undefined
      drawn.set(id, drawing)
    }
    if (line.kind === "row") {
      const fresh = drawing.row !== line.row
      for (let index = 0; index < columns.length; index++) {
        const column = columns[index]!
        if (!fresh && !column.ticks) continue
        write(drawing, index, column.text(line.row, now))
        const tone = column.tone?.(line.row) ?? ""
        if (column.tone !== undefined && drawing.tones[index] !== tone) {
          drawing.tones[index] = tone
          drawing.cells[index]!.dataset["tone"] = tone
        }
      }
      drawing.row = line.row
    } else {
      write(drawing, 0, line.label)
      write(drawing, 1, wholeNumber(line.size))
      drawing.element.setAttribute("aria-expanded", String(line.open))
    }
    if (drawing.line !== at) {
      drawing.line = at
      // The header is row 1.
      drawing.element.setAttribute("aria-rowindex", String(at + 2))
    }
    return drawing
  }

  /** How many rows' worth of scrolling one pixel is, past what a browser can lay out; otherwise one row per row. */
  const areaOf = (lines: number): { readonly area: number; readonly ratio: number } => {
    const wanted = lines * height
    const area = Math.min(wanted, tallest)
    return { area, ratio: area <= viewport ? 1 : (wanted - viewport) / (area - viewport) }
  }

  const render = (): void => {
    const now = host.now()
    const lines = engine.length
    const { area, ratio } = areaOf(lines)
    const scrolled = Math.max(0, Math.min(scroll.scrollTop, area - viewport))
    // Where the top of the window is, in rows.
    const at = (scrolled * ratio) / height
    first = Math.floor(at)
    const from = Math.max(0, first - overscan)
    const to = Math.min(lines, first + Math.ceil(viewport / height) + 1 + overscan)
    const wanted = engine.read(from, to).map((line, index) => ({ line, at: from + index }))
    // The row with the focus stays in the page wherever the window goes, so the focus is never lost to scrolling.
    const focused = cursor !== undefined && root.contains(document.activeElement)
    if (focused && (cursor!.line < from || cursor!.line >= to) && cursor!.line < lines) {
      const line = engine.read(cursor!.line, cursor!.line + 1)[0]!
      if (cursor!.line < from) wanted.unshift({ line, at: cursor!.line })
      else wanted.push({ line, at: cursor!.line })
    }
    const ids = new Set(wanted.map(({ line }) => idOf(line)))
    for (const [id, drawing] of drawn) {
      if (ids.has(id)) continue
      drawn.delete(id)
      drawing.element.remove()
      const kind = id.startsWith("row:") ? "row" : "group"
      if (spare[kind].length < 64) spare[kind].push(drawing)
    }
    const entry = cursor === undefined || !ids.has(idOf(cursor)) ? wanted[0] : undefined
    const placed = wanted.map((want) => {
      const drawing = place(want.line, want.at, now)
      const offset = scrolled + (want.at - at) * height
      if (drawing.top !== offset) {
        drawing.top = offset
        drawing.element.style.transform = `translateY(${offset}px)`
      }
      const stop = entry === want || (cursor !== undefined && idOf(cursor) === drawing.id) ? 0 : -1
      if (drawing.element.tabIndex !== stop) drawing.element.tabIndex = stop
      return drawing.element
    })
    // Page order is reading order. The focused row is never moved: moving it would drop the focus.
    const held = placed.indexOf(document.activeElement as HTMLElement)
    const pivot = Math.max(0, held)
    if (placed.length > 0 && placed[pivot]!.parentNode !== body) body.prepend(placed[pivot]!)
    for (let index = pivot - 1; index >= 0; index--) {
      if (placed[index]!.nextSibling !== placed[index + 1]) body.insertBefore(placed[index]!, placed[index + 1]!)
    }
    for (let index = pivot + 1; index < placed.length; index++) {
      const next = placed[index - 1]!.nextSibling
      if (next !== placed[index]) body.insertBefore(placed[index]!, next)
    }
  }

  /** What stands beside the rows: the area's height, the counts and the sizes. */
  const frame = (): void => {
    const lines = engine.length
    body.style.height = `${areaOf(lines).area}px`
    grid.setAttribute("aria-rowcount", String(lines + 1))
    empty.hidden = lines > 0
    for (const [index, value] of engine.counts().entries()) {
      const text = wholeNumber(value)
      if (counts[index]!.textContent !== text) counts[index]!.textContent = text
    }
    const { total, visible } = engine
    const text = visible === total ? wholeNumber(total) : `${wholeNumber(visible)} of ${wholeNumber(total)}`
    if (size.textContent !== text) size.textContent = text
  }

  const scrollToLine = (line: number, offset = 0): void => {
    const { ratio } = areaOf(engine.length)
    scroll.scrollTop = (line * height + offset) / ratio
  }

  /** Runs `change`, then puts the line the person was on, or the first one they saw, back where it was. */
  const steady = (change: () => void): void => {
    const focused = cursor !== undefined && body.contains(document.activeElement)
    const { ratio } = areaOf(engine.length)
    const before = scroll.scrollTop * ratio
    const seen = (line: number): boolean => line * height >= before - height && line * height < before + viewport
    const anchor =
      focused && seen(cursor!.line)
        ? { ...cursor! }
        : before > 0
          ? engine.read(first, first + 1).map((line) => ({ kind: line.kind, key: line.key, line: first }))[0]
          : undefined
    change()
    frame()
    if (cursor !== undefined) {
      const line = engine.lineOf(cursor.kind, cursor.key)
      if (line !== -1) cursor.line = line
      else {
        // The row left: the person is on the one that took its place.
        const at = Math.max(0, Math.min(cursor.line, engine.length - 1))
        const [next] = engine.read(at, at + 1)
        cursor = next === undefined ? undefined : { kind: next.kind, key: next.key, line: at }
        render()
        if (focused) focusCursor()
      }
    }
    if (anchor !== undefined) {
      const line = engine.lineOf(anchor.kind, anchor.key)
      const moved = (line === -1 ? anchor.line : line) - anchor.line
      if (moved !== 0) scrollToLine(moved, before)
    }
    render()
  }

  const focusCursor = (): void => {
    if (cursor === undefined) {
      scroll.focus({ preventScroll: true })
      return
    }
    drawn.get(idOf(cursor))?.element.focus({ preventScroll: true })
    if (cursor.kind === "row") host.select?.(cursor.key)
  }

  /** Moves the person to a line, scrolling only as far as it takes to show it. */
  const go = (to: number): void => {
    const line = Math.max(0, Math.min(to, engine.length - 1))
    const [target] = engine.read(line, line + 1)
    if (target === undefined) return
    cursor = { kind: target.kind, key: target.key, line }
    const { ratio } = areaOf(engine.length)
    const before = scroll.scrollTop * ratio
    if (line * height < before) scrollToLine(line)
    else if ((line + 1) * height > before + viewport) scrollToLine(line + 1, -viewport)
    render()
    focusCursor()
  }

  const page = (): number => Math.max(1, Math.floor(viewport / height) - 1)
  body.addEventListener("keydown", (event) => {
    if (cursor === undefined || event.altKey || event.ctrlKey || event.metaKey) return
    const { kind, key, line } = cursor
    const folds = kind === "group" && engine.read(line, line + 1)[0]
    const open = folds && folds.kind === "group" && folds.open
    if (event.key === "ArrowDown") go(line + 1)
    else if (event.key === "ArrowUp") go(line - 1)
    else if (event.key === "PageDown") go(line + page())
    else if (event.key === "PageUp") go(line - page())
    else if (event.key === "Home") go(0)
    else if (event.key === "End") go(engine.length - 1)
    else if (
      kind === "group" &&
      (event.key === "Enter" || (event.key === "ArrowLeft" && open) || (event.key === "ArrowRight" && !open))
    )
      steady(() => engine.toggle(key))
    else if (event.key === "Enter" && kind === "row") {
      const row = drawn.get(idOf(cursor))?.row
      if (row !== undefined) host.press?.(key, row)
    } else return
    event.preventDefault()
  })
  const drawingAt = (target: EventTarget | null): Drawing | undefined => {
    const element = (target as Element | null)?.closest?.(".live-body > .live-row")
    for (const drawing of drawn.values()) if (drawing.element === element) return drawing
    return undefined
  }
  body.addEventListener("focusin", (event) => {
    const drawing = drawingAt(event.target)
    if (drawing === undefined || (cursor !== undefined && idOf(cursor) === drawing.id)) return
    go(drawing.line)
  })
  body.addEventListener("click", (event) => {
    const drawing = drawingAt(event.target)
    if (drawing === undefined) return
    go(drawing.line)
    if (drawing.id.startsWith("group:")) steady(() => engine.toggle(drawing.id.slice("group:".length)))
  })
  body.addEventListener("dblclick", (event) => {
    const drawing = drawingAt(event.target)
    if (drawing?.row !== undefined) host.press?.(drawing.id.slice("row:".length), drawing.row)
  })

  /** Applies a person's change: back to the top, and the new size said once. */
  const control = (next: Partial<Controls>): void => {
    cursor = undefined
    engine.control(next)
    frame()
    scroll.scrollTop = 0
    render()
    status.textContent = size.textContent
  }

  if ((program.search?.length ?? 0) > 0) {
    const input = make("input", "live-search", { type: "search", placeholder: "Search", "aria-label": "Search" })
    input.addEventListener("input", () => control({ search: input.value }))
    controls.append(input)
  }
  for (const { field, label } of program.filters ?? []) {
    const select = make("select", "", { "aria-label": label })
    let values: ReadonlyArray<Scalar> = []
    // The choices and their sizes are read when the person reaches for them, never while the menu is open.
    const fill = (): void => {
      const chosen = field in engine.controls.filters ? engine.controls.filters[field] : undefined
      const tally = engine.tally(field)
      const order = Object.keys(program.words?.[field] ?? {})
      const rank = (value: Scalar): number => (order.indexOf(String(value)) + order.length + 1) % (order.length + 1)
      values = [...new Set([...tally.keys(), ...(chosen === undefined ? [] : [chosen])])].sort(
        (left, right) => rank(left) - rank(right) || String(left).localeCompare(String(right))
      )
      select.replaceChildren(
        new Option(label, ""),
        ...values.map(
          (value, index) =>
            new Option(
              `${wordOf(program, field, value) ?? "None"} ${wholeNumber(tally.get(value) ?? 0)}`,
              String(index),
              false,
              value === chosen
            )
        )
      )
    }
    select.addEventListener("pointerdown", fill)
    select.addEventListener("focus", fill)
    select.addEventListener("change", () => {
      const { [field]: _dropped, ...rest } = engine.controls.filters
      control({ filters: select.value === "" ? rest : { ...rest, [field]: values[Number(select.value)]! } })
    })
    select.append(new Option(label, ""))
    controls.append(select)
  }
  if ((program.groups?.length ?? 0) > 0) {
    const select = make("select", "", { "aria-label": "Group" })
    select.append(new Option("No groups", ""))
    for (const { field, label } of program.groups ?? []) {
      select.append(new Option(`By ${label.toLowerCase()}`, field, false, field === program.grouped))
    }
    select.addEventListener("change", () => control({ group: select.value === "" ? undefined : select.value }))
    controls.append(select)
  }
  controls.append(size)

  const headings = columns.map((column, index) => {
    const cell = make("div", "live-cell", { role: "columnheader", "aria-colindex": String(index + 1) })
    if (column.align === "end") cell.dataset["align"] = "end"
    head.append(cell)
    if (column.sort === undefined) cell.textContent = column.label
    else {
      const by = column.sort
      const button = make("button", "", { type: "button" }, column.label)
      const type = schema.properties?.[by]?.type
      const text = !(program.times ?? []).includes(by) && [type].flat().includes("string")
      const start = text ? "asc" : "desc"
      button.addEventListener("click", () => {
        const { sort } = engine.controls
        const next = sort?.by !== by ? start : sort.dir === start ? (start === "asc" ? "desc" : "asc") : undefined
        control({ sort: next === undefined ? undefined : { by, dir: next } })
        for (const heading of headings) heading.removeAttribute("aria-sort")
        if (next !== undefined) cell.setAttribute("aria-sort", next === "asc" ? "ascending" : "descending")
      })
      cell.append(button)
    }
    return cell
  })

  let queued = 0
  let last = -Infinity
  const flush = (): void => {
    queued = 0
    last = performance.now()
    const rows = live.current()
    steady(() => engine.set(rows))
  }
  // The first change draws at once; a burst after it draws once per frame.
  const unsubscribe = live.subscribe(() => {
    if (queued !== 0) return
    if (performance.now() - last >= 16) flush()
    else queued = requestAnimationFrame(flush)
  })
  let framed = 0
  scroll.addEventListener(
    "scroll",
    () => {
      if (framed === 0) {
        framed = requestAnimationFrame(() => {
          framed = 0
          render()
        })
      }
    },
    { passive: true }
  )

  into.append(root)
  const measure = (): void => {
    height = head.offsetHeight || 36
    viewport = Math.max(0, scroll.clientHeight - height)
    frame()
    render()
  }
  engine.set(live.current())
  measure()
  const resized = new ResizeObserver(measure)
  resized.observe(scroll)
  resized.observe(head)
  const tick = ticking ? setInterval(render, 1000) : undefined

  return () => {
    unsubscribe()
    resized.disconnect()
    clearInterval(tick)
    cancelAnimationFrame(queued)
    cancelAnimationFrame(framed)
    root.remove()
  }
}
