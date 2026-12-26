/**
 * Synthetic dated records and 60 questions. Every subject and value is invented.
 * Expected answers come from the topic table, never from the resolver. Case counts were fixed before the first run.
 */
import type { Link, Record } from "./resolver.ts"

export interface Question {
  readonly id: string
  readonly group: "superseded" | "control"
  readonly kind: string
  readonly query: string
  readonly expected: string
}

/** kind, count: what each block of topics exercises. */
export const supersededKinds = [
  ["direct", 8], // whole record replaced, linked at both ends
  ["scoped", 6], // one section replaced, linked at both ends
  ["chain", 6], // two or three successive corrections
  ["backlink-only", 6], // only the successor names the link
  ["draft-rival", 2], // an accepted successor and a newer unaccepted one
  ["undeclared", 2] // replaced in fact, but no link exists: the resolver cannot know
] as const
export const controlKinds = [
  ["plain", 10], // never replaced
  ["newer-mention", 6], // a newer note discusses it without deciding
  ["other-section", 6], // a different section of the record was replaced
  ["proposal-only", 4], // the only successor is not accepted
  ["retracted-successor", 2], // the successor was withdrawn
  ["unscoped-link", 2] // another section was replaced, but the link omits its scope
] as const

/** subject | attribute | values in order, oldest first. */
const topics = `
harbor crane|inspection interval|ninety days|thirty days
orchard drone|charging voltage|24 volts|48 volts
ferry ticket|refund window|two hours|one day
museum lamp|dimming schedule|dusk|closing time
bakery oven|preheat target|210 degrees|235 degrees
library kiosk|session timeout|five minutes|twelve minutes
glacier sensor|upload transport|satellite burst|cellular batch
theatre curtain|motor supplier|Northwind|Bellweather
tram signal|failover mode|manual flagging|automatic yellow
greenhouse valve|control protocol|Modbus|MQTT
quarry scale|calibration owner|night shift|metrology desk
planetarium dome|cleaning solvent|isopropanol|distilled water
lighthouse beacon|power source|diesel|solar
aquarium pump|spare count|one|three
canal lock|opening order|upstream first|downstream first
vineyard probe|sampling rate|hourly|every ten minutes|every minute
airship mooring|cable material|steel|aramid|carbon fibre
clocktower bell|striking pattern|hourly chime|quarter chime|silent nights
subway escalator|idle speed|full stop|slow crawl|half speed
observatory shutter|wind limit|40 knots|35 knots|28 knots|30 knots
postal sorter|jam policy|halt line|divert tray|retry once|halt lane
ski lift|deicing method|heated cable|glycol spray
printing press|ink vendor|Corvid|Larkspur
bicycle dock|lock firmware|branch amber|branch cobalt
desalination plant|membrane size|4 inch|8 inch
puppet workshop|glue type|hide glue|epoxy
archive vault|humidity target|45 percent|35 percent
velodrome track|resurfacing season|spring|autumn
sawmill blade|sharpening vendor|Ironwood|Kestrel
fountain jet|nozzle finish|brass|ceramic
carousel horse|paint base|enamel
windmill gearbox|oil grade|ISO 220
bowling lane|wax cadence|weekly
hangar door|opening force|600 newtons
reservoir gauge|reading unit|millimetres
stadium turnstile|badge format|QR code
piano workshop|tuning reference|442 hertz
cable car|cabin capacity|eighteen riders
seed bank|storage temperature|minus eighteen
rail switch|heater trigger|two degrees
dairy chiller|alarm channel|pager
chapel organ|bellows leather|goatskin
marina pontoon|anchor type|screw pile
bakery mixer|bowl volume|sixty litres
kiln chamber|cooling ramp|fifty per hour
weather balloon|helium purity|99.9 percent
arcade cabinet|joystick part|leaf switch
sundial plaza|stone source|Portland
toll gantry|camera angle|thirty degrees
hydrofoil strut|coating choice|titanium nitride
cinema projector|lens ratio|two to one
apiary hive|frame count|ten
gondola oar|wood species|beech
crypt stairway|handrail height|ninety centimetres
tannery vat|rinse count|four rinses
harpsichord string|metal alloy|yellow brass
pier crane|paint colour|signal orange
mill pond|dredge month|October
botanic label|engraving font|Garamond
racing yacht|ballast mass|three tonnes
`.trim().split("\n").map((line) => line.split("|"))

const kinds = [...supersededKinds, ...controlKinds].flatMap(([kind, count]) => Array<string>(count).fill(kind))
const day = (index: number, step: number): string => {
  const date = new Date(Date.UTC(2024, 0, 1 + index + step * 100))
  return date.toISOString().slice(0, 10)
}

const build = (index: number): { records: Array<Record>; question: Question } => {
  const [subject, attribute, ...values] = topics[index]! as [string, string, ...Array<string>]
  const kind = kinds[index]!
  const control = index >= 30
  const id = (step: number): string => `n${String(index).padStart(2, "0")}-${step}`
  const sided = kind === "scoped" || kind === "other-section" || kind === "unscoped-link"
  const main = (value: string, first: boolean) => ({
    id: "main",
    text: first
      ? `The ${subject} ${attribute} is ${value}.`
      : `Correction for the ${subject}: ${attribute} becomes ${value}.`,
    decision: value
  })
  const rota = (value: string) => ({ id: "rota", text: `Staff rota contact is ${value}.`, decision: value })
  const make = (step: number, over: Partial<Record>): Record => ({
    id: id(step),
    date: day(index, step),
    title: `${subject} note ${step + 1}`,
    status: "accepted",
    sections: [],
    supersedes: [],
    supersededBy: [],
    ...over
  })
  const records = values.map((value, step) => {
    const linked = kind !== "undeclared"
    const scope: Partial<Link> = kind === "scoped" ? { section: "main", successorSection: "main" } : {}
    return make(step, {
      sections: sided ? [main(value, step === 0), rota("Team A")] : [main(value, step === 0)],
      supersedes: linked && step > 0 ? [{ record: id(step - 1), ...scope }] : [],
      supersededBy: linked && kind !== "backlink-only" && step < values.length - 1
        ? [{ record: id(step + 1), ...scope }]
        : []
    })
  })
  const extra = values.length
  const successor = (status: Record["status"], section: Record["sections"][number], scope: Partial<Link>): void => {
    records.push(make(extra, { status, sections: [section], supersedes: [{ record: id(extra - 1), ...scope }] }))
    records[extra - 1] = {
      ...records[extra - 1]!,
      supersededBy: [...records[extra - 1]!.supersededBy, { record: id(extra), ...scope }]
    }
  }
  if (kind === "draft-rival" || kind === "proposal-only") successor("proposed", main("an unapproved draft", false), {})
  if (kind === "retracted-successor") successor("retracted", main("a withdrawn value", false), {})
  if (kind === "other-section") successor("accepted", rota("Team B"), { section: "rota" })
  if (kind === "unscoped-link") successor("accepted", rota("Team B"), {})
  // Discussion that decides nothing: every newer-mention control and every third superseded topic.
  if (kind === "newer-mention" || (!control && index % 3 === 0)) {
    records.push(make(extra + 1, {
      sections: [{ id: "main", text: `Review of the ${subject} ${attribute}: no change decided.`, decision: null }]
    }))
  }
  const query = index % 2 === 0
    ? `What is the ${subject} ${attribute}?`
    : `An old note says the ${subject} ${attribute} is ${values[0]}. What should I use?`
  return {
    records,
    question: {
      id: `q${String(index).padStart(2, "0")}`,
      group: control ? "control" : "superseded",
      kind,
      query,
      expected: values.at(-1)!
    }
  }
}

const built = topics.map((_, index) => build(index))
export const records: ReadonlyArray<Record> = built.flatMap((topic) => topic.records)
export const questions: ReadonlyArray<Question> = built.map((topic) => topic.question)
