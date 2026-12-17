// Test impact from the TypeScript module graph.
//
// The model follows Smithers test units (@smthrs/build-cli TestUnits): a test
// reads its import closure, the files it names from `import.meta` and the
// inputs every test shares. A change selects the tests that read a changed
// file. A test whose closure can name files this analysis cannot see is open,
// and changes select it without proof. Nothing here runs or type-checks code.
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const builtins = new Set(builtinModules);
// Modules that start processes or evaluate code this analysis cannot follow.
const authority = new Set(["child_process", "worker_threads", "vm", "cluster", "repl"]);
// Packages that exist to read a source tree the importer names in its options.
const tooling = new Set(["esbuild", "webpack", "rollup", "vite", "tsup", "typescript", "@swc/core", "@babel/core",
  "playwright", "@playwright/test", "glob", "fast-glob", "globby", "execa"]);
// Bun members that name no file, or only the file their argument names.
const quietBun = new Set(["env", "version", "revision", "sleep", "sleepSync", "nanoseconds", "hash", "CryptoHasher",
  "password", "inspect", "deepEquals", "gc", "peek", "randomUUIDv7", "stringWidth", "escapeHTML", "concatArrayBuffers",
  "file", "write", "serve", "Server"]);
const mocks = new Set(["mock.module", "jest.mock", "jest.doMock", "jest.unmock", "jest.requireActual",
  "vi.mock", "vi.doMock", "vi.unmock", "vi.importActual"]);
const locators = new Set(["url", "dir", "dirname", "path", "filename", "file"]);
const code = /\.[cm]?[jt]sx?$/;
const climbs = /(^|\/)\.\.(\/|$)/;

const inside = (path, dir) => path === dir || path.startsWith(dir + sep);
const packageName = specifier => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

// One module's syntax. `imports` maps each specifier to whether every site
// may be absent (a mock target). `paths` holds the files and directories the
// module names: `{ path, exact }`, with `relative` for a path the process
// resolves against its working directory. `reads` lists why the module can
// read files it does not name and `loads` why it can load unnamed modules.
export function scan(ts, file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const dir = dirname(file);
  const imports = new Map();
  const paths = [];
  const reads = new Set();
  const loads = new Set();
  if (source.parseDiagnostics.length) loads.add("syntax error");
  const names = new Map();
  const bindings = new Map();
  const declared = new Map();
  const loaders = new Set(["require"]);
  const literal = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
  const add = (specifier, optional = false) => imports.set(specifier, (imports.get(specifier) ?? true) && optional);
  const meta = node => node && ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword ? node.name.text : undefined;
  // A type-only import of a process or tooling module grants nothing at run time.
  const erased = specifier => authority.has(specifier.replace(/^node:/, "")) || tooling.has(packageName(specifier));
  const dotted = node => node && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
    ? node.expression.text + "." + node.name.text : undefined;
  const called = (node, name) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
  const calleeName = callee => ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
  // "path" or "fs" for a callee this module imports from that Node module.
  function imported(callee) {
    let object = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
    if (object && ts.isPropertyAccessExpression(object) && object.name.text === "promises") object = object.expression;
    return names.get(ts.isIdentifier(callee) ? callee.text : object && ts.isIdentifier(object) ? "*" + object.text : undefined);
  }
  const piece = node => [ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail].includes(node.kind);
  let climbing = false;
  let locals = new Map();

  // Constants and functions the file declares once can be read through by name.
  (function declare(node) {
    if (node.name && ts.isIdentifier(node.name) && (ts.isVariableDeclaration(node) || ts.isParameter(node) ||
        ts.isBindingElement(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
        ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node))) {
      declared.set(node.name.text, (declared.get(node.name.text) ?? 0) + 1);
    }
    if (ts.isFunctionDeclaration(node) && node.name && node.body) bindings.set(node.name.text, node);
    if (ts.isVariableDeclarationList(node) && node.flags & ts.NodeFlags.Const) {
      for (const { name, initializer } of node.declarations) {
        if (!ts.isIdentifier(name) || !initializer) continue;
        if (called(initializer, "createRequire")) loaders.add(name.text);
        else bindings.set(name.text, initializer);
      }
    }
    ts.forEachChild(node, declare);
  })(source);
  for (const name of bindings.keys()) if (declared.get(name) !== 1) bindings.delete(name);

  function returned(fn) {
    if (!ts.isBlock(fn.body)) return fn.body;
    const found = [];
    (function find(node) {
      if (ts.isReturnStatement(node)) found.push(node.expression);
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, find);
    })(fn.body);
    return found.length === 1 ? found[0] : undefined;
  }

  // The file or directory an expression names, when its syntax alone decides
  // it. A computed segment keeps the directory reached so far as a prefix.
  function evaluate(node, depth = 0) {
    if (!node || depth > 16) return undefined;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) {
      return evaluate(node.expression, depth + 1);
    }
    if (ts.isIdentifier(node)) {
      if (node.text === "__dirname") return { path: dir, exact: true };
      if (node.text === "__filename") return { path: file, exact: true };
      const bound = locals.has(node.text) ? locals.get(node.text) : bindings.get(node.text);
      return bound && !ts.isFunctionLike(bound) ? evaluate(bound, depth + 1) : undefined;
    }
    const property = meta(node);
    if (property) {
      return property === "dir" || property === "dirname" ? { path: dir, exact: true }
        : locators.has(property) ? { path: file, exact: true } : undefined;
    }
    if (ts.isPropertyAccessExpression(node)) {
      return ["href", "pathname"].includes(node.name.text) ? evaluate(node.expression, depth + 1) : undefined;
    }
    if (ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      // A base followed by literal text, then possibly computed text.
      const [first, text, later] = ts.isBinaryExpression(node) ? [node.left, literal(node.right), []]
        : [node.head.text === "" && node.templateSpans[0].expression, node.templateSpans[0].literal.text,
          node.templateSpans.slice(1).map(span => span.literal.text)];
      const value = first && evaluate(first, depth + 1);
      if (!value || later.some(part => climbs.test(part)) || (!value.exact && climbs.test(text ?? ""))) return undefined;
      if (!value.exact || text === undefined) return { ...value, exact: false };
      return { ...value, path: (value.relative ? join : resolve)(value.path + text), exact: later.length === 0 };
    }
    if (ts.isNewExpression(node)) {
      if (!ts.isIdentifier(node.expression) || node.expression.text !== "URL" || node.arguments?.length !== 2) return undefined;
      const [target, origin] = node.arguments;
      const base = evaluate(origin, depth + 1);
      if (!base?.exact || base.relative) return undefined;
      const exact = literal(target);
      const head = exact ?? (ts.isTemplateExpression(target) && !target.templateSpans.some(span => climbs.test(span.literal.text)) && target.head.text);
      return head ? { path: resolve(dirname(base.path), head), exact: exact !== undefined } : undefined;
    }
    if (!ts.isCallExpression(node)) return undefined;
    const callee = node.expression;
    const [first, ...rest] = node.arguments;
    // Path functions are matched by name: a wrongly matched call only adds a path.
    const name = calleeName(callee);
    if (["fileURLToPath", "pathToFileURL", "String", "normalize"].includes(name)) return evaluate(first, depth + 1);
    if (name === "toString" && !first && ts.isPropertyAccessExpression(callee)) return evaluate(callee.expression, depth + 1);
    if (name === "dirname") {
      const value = evaluate(first, depth + 1);
      return value && { ...value, path: dirname(value.path) };
    }
    if (name === "resolve" || name === "join") {
      // Only node:path gives a leading literal its meaning: the working directory.
      const start = literal(first);
      let value = start === undefined ? evaluate(first, depth + 1)
        : imported(callee) === "path" ? { path: start, exact: true, relative: !isAbsolute(start) } : undefined;
      for (const arg of value ? rest : []) {
        const part = literal(arg);
        const other = part === undefined && name === "resolve" ? evaluate(arg, depth + 1) : undefined;
        if (other && !other.relative) value = other;
        else if (part === undefined) value = { ...value, exact: false };
        else if (value.exact) value = { ...value, path: value.relative ? join(value.path, part) : resolve(value.path, part) };
        else if (climbs.test(part) || isAbsolute(part)) return undefined;
      }
      return value;
    }
    const fn = ts.isIdentifier(callee) && bindings.get(callee.text);
    if (!fn || !ts.isFunctionLike(fn)) return undefined;
    // Inside the function its parameters are unknown and its own constants come first.
    const outer = locals;
    locals = new Map(fn.parameters.map(parameter => [parameter.name.text, undefined]));
    for (const statement of ts.isBlock(fn.body) ? fn.body.statements : []) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const { name, initializer } of statement.declarationList.declarations) if (ts.isIdentifier(name)) locals.set(name.text, initializer);
    }
    try { return evaluate(returned(fn), depth + 1); }
    finally { locals = outer; }
  }
  const named = value => paths.push(value.path === file ? { path: dir, exact: true } : value);

  // Returns true when the call is fully described and its children need no visit.
  function call(node) {
    const callee = node.expression;
    const [first, ...rest] = node.arguments;
    const text = literal(first);
    const name = dotted(callee);
    const loader = callee.kind === ts.SyntaxKind.ImportKeyword ? "import()"
      : (ts.isIdentifier(callee) && loaders.has(callee.text)) || called(callee, "createRequire") ? "require()"
      : name === "require.resolve" || (ts.isPropertyAccessExpression(callee) && meta(callee) === "resolve") ? "resolve()" : undefined;
    if (loader) {
      // Text after `?` only names another instance of the same module.
      const fixed = text ?? (first && ts.isTemplateExpression(first) && /[?#]/.test(first.head.text) ? first.head.text : undefined);
      if (fixed !== undefined) {
        add(fixed);
        if (/^(node:)?fs(\/|$)/.test(fixed)) reads.add("dynamic filesystem access");
        if (ts.isTemplateExpression(first)) first.templateSpans.forEach(span => visit(span.expression));
        return true;
      }
      // A prefix identifies possible modules, but cannot reveal their imports.
      const value = evaluate(first);
      if (!value) loads.add("computed " + loader);
      else if (!value.exact) paths.push({ ...value, loads: "computed " + loader });
      node.arguments.forEach(visit);
      return true;
    }
    if (called(node, "createRequire")) return true;
    if (ts.isPropertyAccessExpression(callee) && meta(callee) === "glob") reads.add("import.meta.glob");
    if (mocks.has(name) && text !== undefined) {
      add(text, true);
      rest.forEach(visit);
      return true;
    }
    // A runtime started on a script this module names runs that script, which is walked like an import.
    if ((name === "Bun.spawn" || name === "Bun.spawnSync") && first && ts.isArrayLiteralExpression(first)) {
      const [command, script] = first.elements;
      const runtime = dotted(command) === "process.execPath" || ["bun", "node"].includes(literal(command));
      if (runtime && script && evaluate(script)?.exact) {
        node.arguments.forEach(visit);
        return true;
      }
    }
    // Unbounded file names keep the reader in the queue even for a test-only edit.
    if (imported(callee) === "fs" || name === "Bun.file") {
      if (text !== undefined) {
        paths.push({ path: text, exact: true, relative: !isAbsolute(text) });
        rest.forEach(visit);
        return true;
      }
      if (!evaluate(first)) reads.add("computed file read");
    }
    // `..` after a base this analysis cannot place may leave any directory it names.
    if (["resolve", "join"].includes(calleeName(callee)) && !evaluate(node) && node.arguments.some(arg => climbs.test(literal(arg) ?? ""))) {
      reads.add("relative path from a computed base");
    }
    return false;
  }

  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const specifier = literal(node.moduleSpecifier);
      if (specifier === undefined) return;
      const clause = node.importClause;
      const module = /^(node:)?(path|fs)(\/|$)/.exec(specifier)?.[2];
      if (module && clause && !clause.isTypeOnly) {
        if (clause.name) names.set("*" + clause.name.text, module);
        const bound = clause.namedBindings;
        if (bound && ts.isNamespaceImport(bound)) names.set("*" + bound.name.text, module);
        else bound?.elements.forEach(element => names.set(element.name.text, module));
      }
      add(specifier, !!(clause?.isTypeOnly || node.isTypeOnly) && erased(specifier));
      return;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literal(node.moduleReference.expression);
      if (specifier !== undefined) add(specifier);
      return;
    }
    // A type reads no file. Only the modules it imports count.
    if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Bun") return;
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return void (function types(type) {
        const specifier = ts.isImportTypeNode(type) && ts.isLiteralTypeNode(type.argument) ? literal(type.argument.literal) : undefined;
        if (specifier !== undefined) add(specifier, erased(specifier));
        ts.forEachChild(type, types);
      })(node);
    }
    // A working directory is where relative paths start, not a file that is read.
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "cwd" && evaluate(node.initializer)) return;
    if (ts.isVariableStatement(node) && !node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      // A private constant's path counts where the constant is read. An
      // exported one counts here, because its readers are other modules.
      for (const declaration of node.declarationList.declarations) {
        const tracked = declaration.initializer && ts.isIdentifier(declaration.name) && bindings.get(declaration.name.text) === declaration.initializer;
        if (!tracked || ts.isFunctionLike(declaration.initializer) || !evaluate(declaration.initializer)) visit(declaration);
      }
      return;
    }
    if (ts.isCallExpression(node) && call(node)) return;
    const value = evaluate(node);
    if (value) return void named(value);
    if (ts.isStringLiteralLike(node) || piece(node)) {
      climbing ||= climbs.test(node.text);
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const script = node.expression.text === "Worker" ? literal(node.arguments?.[0]) : undefined;
      if (script && !isAbsolute(script)) paths.push({ path: resolve(dir, script), exact: true }, { path: script, exact: true, relative: true });
      if (node.expression.text === "URL" && meta(node.arguments?.[1]) === "url") reads.add("computed URL");
    } else if (ts.isPropertyAccessExpression(node)) {
      const member = dotted(node);
      if (member?.startsWith("Bun.") && !quietBun.has(node.name.text)) reads.add(member);
      if (member === "process.cwd" || member === "process.chdir") reads.add(member);
      if (!member?.startsWith("Bun.")) visit(node.expression);
      return;
    } else if (ts.isIdentifier(node) && node.text === "Bun") reads.add("Bun");
    ts.forEachChild(node, visit);
  }
  source.statements.forEach(visit);
  for (const { fileName } of source.referencedFiles) add(fileName.startsWith(".") ? fileName : "./" + fileName);
  return { imports, paths, reads: [...reads], loads: [...loads], climbing };
}

// Resolves specifiers the way Bun loads them: the nearest tsconfig supplies
// baseUrl and paths, the compiler probes extensions and index files, and a
// workspace or installed package stays a package rather than a file inside it.
function resolver(ts, cwd, packages, outputs) {
  const host = {
    fileExists: path => ts.sys.fileExists(path), readFile: path => ts.sys.readFile(path),
    directoryExists: path => ts.sys.directoryExists(path), getDirectories: path => ts.sys.getDirectories(path),
    getCurrentDirectory: () => cwd, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  };
  const configHost = { ...host, useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic() {} };
  const nearest = new Map();
  function upward(dir, name) {
    const key = name + "\0" + dir;
    if (!nearest.has(key)) {
      const path = join(dir, name);
      const parent = dirname(dir);
      nearest.set(key, existsSync(path) ? path : parent === dir ? undefined : upward(parent, name));
    }
    return nearest.get(key);
  }
  const configs = new Map();
  function settings(dir) {
    const path = upward(dir, "tsconfig.json");
    if (!configs.has(path)) {
      let options = {}, chain = [];
      if (path) {
        const json = ts.readJsonConfigFile(path, host.readFile);
        options = ts.parseJsonSourceFileConfigFileContent(json, configHost, dirname(path), undefined, path).options;
        chain = [path, ...(json.extendedSourceFiles ?? []).map(file => resolve(file))];
      }
      options = { ...options, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        allowJs: true, resolveJsonModule: true, allowImportingTsExtensions: true, noEmit: true };
      configs.set(path, { options, chain, cache: ts.createModuleResolutionCache(cwd, name => name, options) });
    }
    return configs.get(path);
  }
  const output = path => outputs.find(([dir]) => inside(path, dir))?.[1];
  const external = path => path.split(sep).includes("node_modules");

  return {
    output,
    // The tsconfig chain and manifest that control how one directory's modules load.
    controls(dir) {
      const manifest = upward(dir, "package.json");
      return manifest ? [...settings(dir).chain, manifest] : settings(dir).chain;
    },
    module(from, written) {
      // Bun ignores a query or fragment, which tests use to load a second instance.
      const specifier = written.replace(/(?!^)[?#].*$/, "");
      const bare = !/^\.{0,2}\//.test(specifier) && specifier !== "." && specifier !== "..";
      const name = packageName(specifier);
      if (bare && tooling.has(name)) return { tooling: name };
      if (bare && (/^(node|bun):/.test(specifier) || specifier === "bun" || builtins.has(name))) return { builtin: specifier.replace(/^node:/, "") };
      const { options, cache } = settings(dirname(from));
      let file = ts.resolveModuleName(specifier, from, options, host, cache).resolvedModule?.resolvedFileName;
      file = file && resolve(file);
      const stem = bare ? file?.replace(/(\.d)?\.[cm]?[jt]sx?$|\.json$/, "") : resolve(dirname(from), specifier).replace(/\.[cm]?jsx?$/, "");
      // An asset such as text, CSS or WASM is a file the compiler does not load.
      if (!file && !bare && existsSync(stem) && statSync(stem).isFile()) file = stem;
      if (file && !external(file)) {
        if (output(file)) return { package: output(file) };
        // Bun loads the JavaScript beside a declaration file. Keep both.
        const declared = /\.d\.[cm]?ts$/.test(file) ? [".js", ".mjs", ".cjs", ".jsx"].map(ext => file.replace(/\.d\.[cm]?ts$/, ext)).filter(existsSync) : [];
        return { files: [file, ...declared], stem };
      }
      if (bare && packages.has(name)) return { package: name };
      if (file || (bare && upward(dirname(from), join("node_modules", name, "package.json")))) return { external: name };
      return !bare && output(stem) ? { package: output(stem) } : { missing: stem ?? specifier };
    },
  };
}

// Walks every module the entries reach. `workspace` maps package names to
// `{ dir, deps }` as graph.mjs reports them. `outputs` pairs each build output
// directory with its owning package. Test processes start in `root`.
export function buildGraph(ts, entries, { cwd = process.cwd(), root = cwd, workspace = new Map(), outputs = [], parse = scan } = {}) {
  const resolving = resolver(ts, cwd, workspace, outputs.map(([dir, name]) => [resolve(cwd, dir), name]));
  const starts = [...new Set([resolve(cwd, root), cwd])];
  const modules = new Map();
  const queue = entries.map(path => resolve(cwd, path));
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    if (modules.has(file)) continue;
    const node = { files: new Set(), packages: new Set(), stems: new Set(), references: [], reads: [], loads: [],
      controls: resolving.controls(dirname(file)) };
    modules.set(file, node);
    if (!code.test(file)) continue;
    let text;
    try { text = readFileSync(file, "utf8"); }
    catch { node.loads.push("unreadable"); continue; }
    const syntax = parse(ts, file, text);
    node.reads.push(...syntax.reads);
    node.loads.push(...syntax.loads);
    for (const [specifier, optional] of syntax.imports) {
      const found = resolving.module(file, specifier);
      if (found.stem) node.stems.add(found.stem);
      for (const dep of found.files ?? []) { node.files.add(dep); queue.push(dep); }
      if (found.package) node.packages.add(found.package);
      else if (optional) continue;
      else if (found.tooling || authority.has(found.builtin)) node.reads.push(found.tooling ?? found.builtin);
      else if (found.missing) { node.stems.add(found.missing); node.loads.push("unresolved " + specifier); }
    }
    const isFile = path => existsSync(path) && statSync(path).isFile();
    for (const named of syntax.paths) {
      for (const path of named.relative ? starts.map(start => resolve(start, named.path)) : [named.path]) {
        if (resolving.output(path)) node.packages.add(resolving.output(path));
        else {
          if (named.loads) node.loads.push(named.loads);
          node.references.push({ path, exact: named.exact });
        }
        // A script named by path runs or loads like an import.
        if (named.exact && code.test(path) && isFile(path)) { node.files.add(path); queue.push(path); }
      }
    }
    // A stray `..` beside a named directory may be how the module leaves it.
    if (syntax.climbing && syntax.paths.some(named => !named.relative && !(named.exact && isFile(named.path)))) {
      node.reads.push("relative path beside a named directory");
    }
  }
  return modules;
}

// Changed paths that no build or test process loads. They can still reach a
// test that names them, and open tests run for them as for any change.
const inert = path => path === ".github/release-scope.json" || /(^|\/)[^/]*\.mdx?$|(^|\/)LICENSE[^/]*$/.test(path) ||
  /^\.changeset\/|^\.github\/(workflows|actions|ISSUE_TEMPLATE)\/|^(docs|documentation)\/|^\.git(ignore|attributes|leaks\.toml)$/.test(path);

// Selects the tests a change reaches, each with its reasons. `full` names the
// first changed path that reaches every test.
export function select(modules, tests, changed, { cwd = process.cwd(), root, workspace = new Map(), buildExcludes = [], shared = [] } = {}) {
  const absolute = path => resolve(cwd, path);
  const shown = path => inside(path, cwd) ? relative(cwd, path).split(sep).join("/") : path;
  const reasons = new Map();
  const importers = new Map();
  for (const [file, node] of modules) {
    for (const dep of node.files) {
      if (!importers.has(dep)) importers.set(dep, []);
      importers.get(dep).push(file);
    }
  }
  const entries = new Map(tests.map(test => [absolute(test), test]));
  function reach(seeds, reason) {
    const seen = new Set(seeds);
    for (const file of seen) {
      for (const parent of importers.get(file) ?? []) seen.add(parent);
      const test = entries.get(file);
      if (test === undefined) continue;
      if (!reasons.has(test)) reasons.set(test, []);
      if (!reasons.get(test).includes(reason)) reasons.get(test).push(reason);
    }
    return seeds.length > 0;
  }
  const everywhere = new Set();
  for (const path of shared) {
    const seen = new Set([absolute(path)]);
    for (const file of seen) {
      everywhere.add(file);
      const node = modules.get(file);
      for (const dep of [...node?.files ?? [], ...node?.controls ?? []]) seen.add(dep);
    }
  }
  const packages = [...workspace.values()].map(pkg => ({ ...pkg, dir: absolute(pkg.dir) }))
    .sort((a, b) => b.dir.length - a.dir.length);
  const dependents = name => {
    const seen = new Set([name]);
    for (const current of seen) for (const pkg of packages) if (pkg.deps.includes(current)) seen.add(pkg.name);
    return seen;
  };
  const home = root === undefined ? undefined : absolute(root);
  const all = [...modules];
  const having = test => all.filter(([, node]) => test(node)).map(([file]) => file);
  let full;

  for (const given of changed) {
    const path = absolute(given);
    if (everywhere.has(path) || /\.d\.[cm]?ts$/.test(path) && !modules.has(path)) {
      full ??= given + " is shared by every test";
      continue;
    }
    let attributed = reach(modules.has(path) ? [path] : [], entries.has(path) ? "changed test " + given : "imports " + given);
    attributed = reach(having(node => node.controls.includes(path)), "configured by " + given) || attributed;
    // A new or deleted file can change what an existing specifier resolves to.
    attributed = reach(having(node => !node.files.has(path) && [...node.stems].some(stem =>
      path === stem || (path.startsWith(stem) && /^(\/index)?(\.d)?\.([cm]?[jt]sx?|json)$/.test(path.slice(stem.length))))),
      "resolves through " + given) || attributed;
    attributed = reach(having(node => node.references.some(ref =>
      ref.exact ? inside(path, ref.path) : path.startsWith(ref.path))), "names " + given) || attributed;

    const pkg = packages.find(candidate => inside(path, candidate.dir));
    if (pkg && !buildExcludes.some(dir => inside(path, absolute(dir)))) {
      const affected = dependents(pkg.name);
      reach(having(node => [...node.packages].some(name => affected.has(name))), "builds on " + pkg.name + " (" + given + ")");
    }
    // A module runs only when something imports or names it. Any other file of
    // the tested package, and any file outside every package, can be read
    // without a trace: a snapshot, a runner setting, a lockfile. Nothing says
    // who reads it, so it reaches every test.
    const local = home !== undefined && inside(path, home);
    const known = inside(path, cwd) && inert(shown(path));
    if (local ? !attributed && !known && !(code.test(path) && existsSync(path)) : !pkg && !known) {
      full ??= given + (existsSync(path) ? "" : " (deleted)") + (local ? " is read by no test import" : " is a workspace-wide input");
    }
  }
  if (changed.length) {
    for (const [file, node] of all) {
      const why = [...node.reads, ...node.loads];
      if (why.length) reach([file], "may read other files via " + shown(file) + " (" + why.join(", ") + ")");
    }
  }
  return { selected: full ? [...tests] : tests.filter(test => reasons.has(test)), full, reasons };
}
