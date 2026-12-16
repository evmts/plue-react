const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const { web } = require("./native.cjs");

module.exports = ({ group }) => {
  const local = createRequire(resolve("package.json"));
  if (group === "extra") {
    const config = local("./" + process.env.SMITHERS_EXTRA_CONFIG);
    if (config.output.path !== resolve("dist", process.env.SMITHERS_EXTRA_OUTPUT)) throw Error("Unexpected additional output");
    return web(config, "extra");
  }
  const configs = local("./webpack.config.cjs");
  if (!Array.isArray(configs) || configs.some(c => c.output.path !== resolve("dist") || c.output.clean)) {
    throw Error("Expected Webpack configurations writing to dist without cleaning it");
  }
  const result = configs.map(web);
  if (group === "all") return result;
  return result.filter(({ output: { filename } }) => group === (
    filename === "index.cjs" ? "cjs" : filename === "index.mjs" ? "esm" : "other"
  ));
};
