// The page as it ships, driven through the same four calls as the other two.
window.bench = {
  open: run => { window.forecast.load(run) },
  pick: id => { window.forecast.pick(window.forecast.graph.index.get(id)) },
  near: id => { const { forecast } = window; forecast.zoom(1 / forecast.view.scale); forecast.pick(forecast.graph.index.get(id)) },
  ranged: () => document.getElementById("time").textContent !== "…",
  answered: () => window.forecast.says.run + window.forecast.says.maybe,
  shown: () => window.forecast.graph.count
}
