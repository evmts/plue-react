// Webpack still resolves the original module tree. Read TypeScript output
// from one checked emit shared by every entry, including the vendor build.
const { readFileSync } = require("node:fs");
const { relative, resolve } = require("node:path");
module.exports = function () {
  const file = relative(resolve("src"), this.resourcePath);
  if (file.startsWith("..") || !/\.tsx?$/.test(file)) throw Error("Unexpected TypeScript input " + file);
  const js = resolve(process.env.SMITHERS_EMIT, file.replace(/\.tsx?$/, ".js"));
  this.addDependency(js);
  return readFileSync(js, "utf8");
};
