import { quote } from "./CloudPricing.ts"

// Keep the selected workspace local to this tab and out of public page requests.
const source = new URLSearchParams(location.hash.slice(1)).get("source")
if (source && /^[A-Za-z0-9._-]{1,128}$/.test(source)) {
  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href="/cloud"]')) {
    link.href = "/cloud?source=" + encodeURIComponent(source)
  }
}

const estimate = document.querySelector<HTMLFormElement>("#estimate")!
const elapsed = estimate.querySelector<HTMLInputElement>("#elapsed")!
const duration = estimate.querySelector<HTMLElement>("#duration")!

// Remember a longer estimate when comparing it with the shorter cap.
let requested = elapsed.valueAsNumber
function update(event?: Event) {
  if (event?.target === elapsed) requested = elapsed.valueAsNumber
  const limit = Number(estimate.querySelector<HTMLInputElement>("input:checked")!.value)
  elapsed.max = String(limit)
  const minutes = Math.min(requested, limit)
  elapsed.valueAsNumber = minutes
  elapsed.style.setProperty("--fill", String(minutes / limit))
  elapsed.setAttribute("aria-valuetext", minutes + (minutes === 1 ? " minute" : " minutes"))
  duration.textContent = minutes + " min"
  for (const [name, amount] of Object.entries(quote(limit, minutes))) {
    estimate.querySelector<HTMLElement>("#" + name)!.textContent = amount
  }
}

estimate.addEventListener("input", update)
estimate.addEventListener("submit", event => event.preventDefault())
update()
estimate.querySelector<HTMLElement>("#controls")!.hidden = false
estimate.querySelector<HTMLElement>("#example")!.hidden = true
