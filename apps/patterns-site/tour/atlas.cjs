const fs = require("fs"),
  { start, url } = require("./base.cjs")
;(async () => {
  const { catalog } = await import("../catalog-data.mjs"),
    { patternFlow } = await import("../site/patterns.mjs"),
    { tagCard, TOPICS } = await import("../site/catalog-tags.mjs"),
    { skillName, walk, exportSkill } = await import("../site/flow.mjs"),
    { importSkill } = await import("../site/import-skill.mjs")
  const entries = catalog.sections.flatMap((s) =>
    s.items.map((t) => {
      const f = patternFlow(t),
        tag = tagCard(t, s.key),
        md = exportSkill(f).markdown
      if (exportSkill(importSkill(md)).markdown !== md) throw Error(t.name)
      return {
        ...t,
        id: skillName(t.name),
        ...tag,
        topic: TOPICS.find((k) => k.key === tag.topic).label,
        section: s.title,
        count: [...walk(f.steps)].length + 1,
        trigger: f.trigger.name,
        order: [...walk(f.steps)].map((a) => a.name)
      }
    })
  )
  fs.writeFileSync("catalog.json", JSON.stringify(entries))
  fs.mkdirSync("atlas", { recursive: true })
  await Promise.all(
    [0, 1].map(async (lane) => {
      const { b, p } = await start()
      try {
        await p.goto(url)
        await p.waitForSelector(".node")
        for (let [i, t] of entries.entries()) {
          if (i % 2 !== lane) continue
          await p.evaluate((id) => (location.hash = "pattern=" + id), t.id)
          await p.waitForFunction((name) => document.querySelector("#name").value === name, t.name)
          await p.waitForTimeout(180)
          const shot = async (n) =>
            p.screenshot({ path: "atlas/" + t.id + "-" + n + ".png", scale: "css", animations: "disabled" })
          await shot(1)
          await p.click('[data-node="1"]')
          await p.waitForTimeout(130)
          await shot(2)
          await p.click("[data-action=preview]")
          await p.waitForSelector("#popup pre")
          await shot(3)
          await p.keyboard.press("Escape")
          console.log(i + 1, t.id)
        }
      } finally {
        await b.close()
      }
    })
  )
})()
