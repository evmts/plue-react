/**
 * The repository the real comparison runs on, and one working day of changes to it. "Shop" has ten packages that read
 * each other and one test file each. Every defect is a real one: the test fails because the code is wrong.
 */

import type { Change, Edit } from "./store.ts"

/** Where new functions are added, so two additions to one file fit in either order. */
const more = "// more"

/** A package: what else its check reads, how long its test waits for a server (milliseconds), its code and its test. */
type Package = readonly [reads: ReadonlyArray<string>, wait: number, code: string, test: string]
const packages: Readonly<Record<string, Package>> = {
  text: [
    [],
    900,
    "export const title = (text) => text.slice(0, 1).toUpperCase() + text.slice(1)",
    `import { title } from "./index.mjs"\nassert.equal(title("tea"), "Tea")`
  ],
  money: [
    [],
    900,
    `export const add = (left, right) => left + right\nexport const show = (cents) => (cents / 100).toFixed(2) + " EUR"\nexport const vat = (cents) => Math.round(cents * 0.2)`,
    `import { add, vat } from "./index.mjs"\nassert.equal(add(5, 6), 11)\nassert.equal(vat(1003), 201)`
  ],
  dates: [
    [],
    750,
    "export const day = (date) => date.toISOString().slice(0, 10)",
    `import { day } from "./index.mjs"\nassert.equal(day(new Date(0)), "1970-01-01")`
  ],
  cart: [
    ["money"],
    1050,
    `import { add, show } from "../money/index.mjs"\nexport const total = (items) => items.reduce((sum, item) => add(sum, item.cents), 0)\nexport const line = (item) => item.name + " " + show(item.cents)`,
    `import { line, total } from "./index.mjs"\nassert.equal(total([{ cents: 2 }, { cents: 3 }]), 5)\nassert.equal(line({ name: "tea", cents: 250 }), "tea 2.50 EUR")`
  ],
  mail: [
    ["money", "text"],
    1050,
    `import { title } from "../text/index.mjs"\nimport * as money from "../money/index.mjs"\nexport const subject = (order) => title(order.name) + " is on its way"\nexport const due = (cents) => cents > 0 ? money.add(cents, 0) : 0`,
    `import * as mail from "./index.mjs"\nassert.equal(mail.subject({ name: "tea" }), "Tea is on its way")\nassert.equal(mail.due(7), 7)`
  ],
  search: [
    ["text"],
    900,
    `import { title } from "../text/index.mjs"\nexport const find = (names, word) => names.filter((name) => name.includes(word)).sort().map(title)`,
    `import { find } from "./index.mjs"\nassert.deepEqual(find(["mint tea", "black tea", "cup"], "tea"), ["Black tea", "Mint tea"])`
  ],
  images: [
    [],
    750,
    `export const file = (name, width) => name + "@" + width + ".webp"`,
    `import { file } from "./index.mjs"\nassert.equal(file("tea", 80), "tea@80.webp")`
  ],
  api: [
    ["cart", "dates", "mail", "money", "text"],
    2100,
    `import { total } from "../cart/index.mjs"\nimport { day } from "../dates/index.mjs"\nimport { subject } from "../mail/index.mjs"\nexport const order = (name, items, date) => ({ total: total(items), day: day(date), subject: subject({ name }) })`,
    `import { order } from "./index.mjs"\nassert.deepEqual(order("tea", [{ cents: 9 }], new Date(0)), { total: 9, day: "1970-01-01", subject: "Tea is on its way" })`
  ],
  web: [
    ["api", "cart", "dates", "images", "mail", "money", "search", "text"],
    3000,
    `import { order } from "../api/index.mjs"\nimport { file } from "../images/index.mjs"\nimport { find } from "../search/index.mjs"\nexport const page = (names, word) => find(names, word).map((name) => "<img src=" + file(name, 80) + ">").join("")\nexport const buy = (name) => order(name, [{ cents: 250 }], new Date(0)).subject`,
    `import { buy, page } from "./index.mjs"\nassert.equal(page(["tea", "cup"], "tea"), "<img src=Tea@80.webp>")\nassert.equal(buy("tea"), "Tea is on its way")`
  ],
  docs: [
    [],
    600,
    "# Shop\n",
    `import { readFileSync } from "node:fs"\nassert.match(readFileSync(new URL("./guide.md", import.meta.url), "utf8"), /^# Shop/)`
  ]
}

/** The repository on the morning of the day. The judge, who comes after the queues, does not wait for servers. */
export const shop: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    Object.entries(packages).flatMap(([name, [, wait, code, test]]) => [
      [`packages/${name}/${name === "docs" ? "guide.md" : "index.mjs"}`, `${code}\n${more}\n`],
      [
        `packages/${name}/test.mjs`,
        `import { setTimeout } from "node:timers/promises"\nimport assert from "node:assert/strict"\nawait setTimeout(process.env.HURRY ? 0 : ${wait})\n${test}\n${more}\n`
      ]
    ])
  ),
  "checks.json": `${
    JSON.stringify(
      {
        checks: Object.entries(packages).map(([name, [reads]], index) => ({
          id: index + 1,
          name,
          inputs: [name, ...reads].map((input) => `packages/${input}/`),
          command: ["node", `packages/${name}/test.mjs`]
        }))
      },
      undefined,
      1
    )
  }\n`
}

export interface Planned {
  /** When a person approves it, in milliseconds from the start. */
  readonly at: number
  readonly change: Change
  /** What the author hands in when it is sent back, after a look at the target. Without it, the same edits again. */
  readonly repaired?: (read: (path: string) => string) => ReadonlyArray<Edit>
}

/** An addition with its own test. `$name` in the test is a name imported from the package. */
const feature = (
  at: number,
  id: number,
  title: string,
  author: string,
  name: string,
  code: string,
  test: string
): Planned => ({
  at,
  change: {
    id,
    title,
    author,
    edits: [
      { path: `packages/${name}/index.mjs`, find: more, replace: `${code}\n${more}` },
      {
        path: `packages/${name}/test.mjs`,
        find: more,
        replace: `const { ${test.match(/\$(\w+)/)![1]} } = await import("./index.mjs")\n${
          test.replaceAll("$", "")
        }\n${more}`
      }
    ]
  }
})

const rename: ReadonlyArray<Edit> = [
  {
    path: "packages/money/index.mjs",
    find: "export const show = (cents) => (cents",
    replace: "export const euros = (cents) => (cents"
  },
  { path: "packages/cart/index.mjs", find: "import { add, show }", replace: "import { add, euros }" },
  { path: "packages/cart/index.mjs", find: "\" \" + show(", replace: "\" \" + euros(" }
]
const receipt = (name: string): ReadonlyArray<Edit> => [
  {
    path: "packages/mail/index.mjs",
    find: more,
    replace: `export const receipt = (cents) => "You paid " + money.${name}(cents)\n${more}`
  },
  {
    path: "packages/mail/test.mjs",
    find: more,
    replace: `assert.equal(mail.receipt(250), "You paid 2.50 EUR")\n${more}`
  }
]

/**
 * Fourteen changes by different people: eleven are right, one breaks rounding, and two are each right alone and wrong
 * together (one renames a function, the other starts to call it by its old name).
 */
export const day: ReadonlyArray<Planned> = [
  feature(
    0,
    1,
    "Quarter of a date",
    "ana",
    "dates",
    "export const quarter = (date) => Math.floor(date.getUTCMonth() / 3) + 1",
    "assert.equal($quarter(new Date(0)), 1)"
  ),
  feature(
    100,
    2,
    "Slugs",
    "ben",
    "text",
    `export const slug = (text) => text.toLowerCase().replaceAll(" ", "-")`,
    `assert.equal($slug("Mint Tea"), "mint-tea")`
  ),
  {
    at: 200,
    change: {
      id: 3,
      title: "Round tax down",
      author: "cho",
      edits: [{ path: "packages/money/index.mjs", find: "Math.round(cents * 0.2)", replace: "Math.floor(cents * 0.2)" }]
    },
    repaired: () => [{
      path: "packages/money/index.mjs",
      find: "export const vat = (cents) => Math.round(cents * 0.2)",
      replace: "const rate = 0.2\nexport const vat = (cents) => Math.round(cents * rate)"
    }]
  },
  feature(
    300,
    4,
    "Thumbnails",
    "dee",
    "images",
    "export const thumbnail = (name) => file(name, 40)",
    `assert.equal($thumbnail("tea"), "tea@40.webp")`
  ),
  {
    at: 400,
    change: { id: 5, title: "Name the currency in the function", author: "eli", edits: rename },
    repaired: (read) =>
      read("packages/mail/index.mjs").includes("money.show(")
        ? [...rename, { path: "packages/mail/index.mjs", find: "money.show(", replace: "money.euros(" }]
        : rename
  },
  {
    at: 500,
    change: { id: 6, title: "Receipts by mail", author: "fay", edits: receipt("show") },
    repaired: (read) => receipt(read("packages/money/index.mjs").includes("euros") ? "euros" : "show")
  },
  {
    at: 700,
    change: {
      id: 7,
      title: "Opening hours in the guide",
      author: "gus",
      edits: [{ path: "packages/docs/guide.md", find: more, replace: `Open from nine to five.\n\n${more}` }]
    }
  },
  feature(
    900,
    8,
    "Count search results",
    "hua",
    "search",
    "export const count = (names, word) => find(names, word).length",
    `assert.equal($count(["tea", "cup"], "tea"), 1)`
  ),
  feature(
    1100,
    9,
    "Cheapest item",
    "ivy",
    "cart",
    "export const cheapest = (items) => Math.min(...items.map((item) => item.cents))",
    "assert.equal($cheapest([{ cents: 4 }, { cents: 2 }]), 2)"
  ),
  feature(
    1300,
    10,
    "Weekend",
    "jon",
    "dates",
    "export const weekend = (date) => [0, 6].includes(date.getUTCDay())",
    "assert.equal($weekend(new Date(0)), false)"
  ),
  feature(
    1500,
    11,
    "Empty page",
    "kim",
    "web",
    `export const empty = (names, word) => page(names, word) === ""`,
    `assert.equal($empty(["cup"], "tea"), true)`
  ),
  feature(
    1800,
    12,
    "Large pictures",
    "leo",
    "images",
    "export const poster = (name) => file(name, 1600)",
    `assert.equal($poster("tea"), "tea@1600.webp")`
  ),
  {
    at: 2100,
    change: {
      id: 13,
      title: "Returns in the guide",
      author: "mia",
      edits: [{ path: "packages/docs/guide.md", find: "# Shop", replace: "# Shop\n\nReturn anything within a month." }]
    }
  },
  feature(
    2400,
    14,
    "Order count",
    "ned",
    "api",
    "export const orders = (list) => list.length",
    "assert.equal($orders([1, 2]), 2)"
  )
]

const search = (id: number, title: string, find: string, replace: string): Change => ({
  id,
  title,
  author: "zed",
  edits: [{ path: "packages/search/index.mjs", find, replace }]
})
/** A commit pushed straight onto the target that breaks search, and the push that repairs it. */
export const accident = {
  at: 600,
  breaks: search(1, "Quick fix from a phone", ".sort()", ""),
  repairedAt: 6000,
  repairs: search(2, "Sort the results again", ".map(title)", ".sort().map(title)")
}
