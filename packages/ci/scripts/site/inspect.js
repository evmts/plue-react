const trace = document.querySelector(".instrument .failure")
const detail = trace.querySelector(".inspection")
const jobs = [...trace.querySelectorAll(".job")]
function show(job) {
  for (const block of jobs) block.classList.toggle("selected", block.dataset.check === job.dataset.check)
  const [name, status, finish] = job.title.split(" · ")
  detail.firstElementChild.textContent = name
  detail.lastElementChild.textContent = status + " · " + finish
}
for (const job of jobs) {
  for (const event of ["pointerenter", "focus", "click"]) job.addEventListener(event, () => show(job))
}
trace.addEventListener(
  "pointerleave",
  () => show(jobs.find((job) => job === document.activeElement) ?? trace.querySelector(".broken"))
)
