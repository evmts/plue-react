import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Diff, DiffFile } from "../src/diff";
import {
  binaryBodyLabel,
  byteCountString,
  detectBinary,
  diffTotals,
  fileStatus,
  initialExpanded,
  isLargeDiff,
  LARGE_BYTE_LIMIT,
  LARGE_FILE_COUNT,
  PAGINATE_THRESHOLD,
  PAGINATE_VISIBLE,
  parseHunks,
  parseUnifiedFile,
  statusLetter,
  totalBytes,
} from "../src/diff-paginate";

/**
 * The pure diff domain, driven directly. Eight of its exports had no test of
 * their own: their coverage was whatever `DiffHunks` happened to touch while
 * rendering, which is not the same as a contract.
 */

const file = (overrides: Partial<DiffFile> = {}): DiffFile => ({
  path: "src/a.ts",
  add: 0,
  del: 0,
  lines: [],
  ...overrides,
});

const diff = (files: DiffFile[]): Diff => ({ id: "diff", title: "Changes", files, totalAdd: 0, totalDel: 0 });

describe("parseHunks line accounting", () => {
  test("a newline-terminated patch produces no phantom trailing context row", () => {
    // The split sentinel: "…\n".split(/\r?\n/) ends in "", which the blank
    // context branch used to render as a real line and count on both sides.
    const parsed = parseHunks("@@ -1,1 +1,1 @@\n-old\n+new\n");
    expect(parsed.lines.map((line) => line.text)).toEqual(["@@ -1,1 +1,1 @@", "old", "new"]);
    expect({ add: parsed.add, del: parsed.del }).toEqual({ add: 1, del: 1 });
  });

  test("a patch with no trailing newline parses identically", () => {
    expect(parseHunks("@@ -1,1 +1,1 @@\n-old\n+new")).toEqual(parseHunks("@@ -1,1 +1,1 @@\n-old\n+new\n"));
  });

  test("CRLF termination parses identically to LF", () => {
    expect(parseHunks("@@ -1,1 +1,1 @@\r\n-old\r\n+new\r\n")).toEqual(parseHunks("@@ -1,1 +1,1 @@\n-old\n+new\n"));
  });

  test("a blank context line inside the patch body is still a real line", () => {
    const parsed = parseHunks("@@ -1,3 +1,3 @@\n a\n\n b\n");
    expect(parsed.lines.map((line) => ({ kind: line.kind, ln: line.ln, text: line.text }))).toEqual([
      { kind: "context", ln: undefined, text: "@@ -1,3 +1,3 @@" },
      { kind: "context", ln: 1, text: "a" },
      { kind: "context", ln: 2, text: "" },
      { kind: "context", ln: 3, text: "b" },
    ]);
  });

  test("the no-newline marker is dropped without consuming a line number", () => {
    const parsed = parseHunks("@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n");
    expect(parsed.lines.map((line) => line.text)).toEqual(["@@ -1,1 +1,1 @@", "old", "new"]);
  });

  test("a second hunk restarts both line counters from its own header", () => {
    const parsed = parseHunks("@@ -1,1 +1,1 @@\n+one\n@@ -10,1 +20,1 @@\n+two\n");
    const adds = parsed.lines.filter((line) => line.kind === "add");
    expect(adds.map((line) => line.ln)).toEqual([1, 20]);
  });

  test("partial reports a patch that mentions hunks but parses none", () => {
    expect(parseHunks("@@ truncated").partial).toBe(true);
    // `@@ -1,1 +1,1 @@` followed by a lone addition is itself a cut hunk: the
    // header promises one OLD line the body never gives. This case used to be
    // pinned as complete, which is what let a truncated patch pass as whole.
    expect(parseHunks("@@ -1,1 +1,1 @@\n+x\n").partial).toBe(true);
    expect(parseHunks("@@ -0,0 +1,1 @@\n+x\n").partial).toBe(false);
  });
});

describe("parseHunks reports a hunk cut short of its header's budget", () => {
  test("a hunk that stops at EOF is partial", () => {
    // The reviewer's probe: the header promises three lines a side and the body
    // stops after one, yet the file used to be handed to the view as complete.
    const parsed = parseHunks("@@ -1,3 +1,3 @@\n only-one-line");
    expect(parsed.lines.map((line) => line.text)).toEqual(["@@ -1,3 +1,3 @@", "only-one-line"]);
    expect(parsed.partial).toBe(true);
  });

  test("a hunk cut off by the next hunk header is partial", () => {
    expect(parseHunks("@@ -1,3 +1,3 @@\n a\n@@ -10,1 +10,1 @@\n b\n").partial).toBe(true);
  });

  test("a hunk cut off by the next file's header is partial", () => {
    expect(parseHunks("@@ -1,3 +1,3 @@\n a\ndiff --git a/b.ts b/b.ts\n").partial).toBe(true);
  });

  test("a row that is not hunk content ends the hunk and reports the cut", () => {
    expect(parseHunks("@@ -1,3 +1,3 @@\n a\nnot a diff row\n").partial).toBe(true);
  });

  test("a hunk whose body spends both budgets is not partial", () => {
    expect(parseHunks("@@ -1,2 +1,2 @@\n a\n b\n").partial).toBe(false);
    expect(parseHunks("@@ -1 +1 @@\n-old\n+new\n").partial).toBe(false);
    expect(parseHunks("@@ -1,2 +1,2 @@\n a\n b\n@@ -9,1 +9,1 @@\n c\n").partial).toBe(false);
  });

  test("a complete hunk followed by patch trailers stays complete", () => {
    expect(parseHunks("@@ -1,1 +1,1 @@\n-old\n+new\n-- \n2.39.0\n").partial).toBe(false);
  });
});

describe("patch metadata stays outside hunk bodies", () => {
  test("arbitrary added and deleted text preserves preamble metadata", async () => {
    const text = fc.oneof(fc.constantFrom("-- /dev/null", "++ /dev/null", "-- note"), fc.stringMatching(/^[a-z -]{0,24}$/));
    await fc.assert(fc.property(
      fc.constantFrom("modified", "renamed", "added", "deleted"),
      fc.array(fc.tuple(fc.constantFrom("+", "-"), text), { minLength: 1, maxLength: 20 }),
      (status, rows) => {
        const add = rows.filter(([kind]) => kind === "+").length;
        const del = rows.length - add;
        const preamble = status === "renamed"
          ? ["diff --git a/old.patch b/new.patch", "rename from old.patch", "rename to new.patch", "--- a/old.patch", "+++ b/new.patch"]
          : ["diff --git a/new.patch b/new.patch",
            "--- " + (status === "added" ? "/dev/null" : "a/new.patch"),
            "+++ " + (status === "deleted" ? "/dev/null" : "b/new.patch")];
        const patch = [...preamble, "@@ -1," + del + " +1," + add + " @@",
          ...rows.map(([kind, content]) => kind + content), ""].join("\n");
        const parsed = parseUnifiedFile(patch);
        expect({ path: parsed.path, oldPath: parsed.oldPath, status: parsed.status, add: parsed.add, del: parsed.del })
          .toEqual({ path: "new.patch", oldPath: status === "renamed" ? "old.patch" : undefined, status, add, del });
      },
    ), { numRuns: 100 });
  });

  test.each(["\n", "\r\n"])("deleted SQL comments do not become old paths (%j)", (newline) => {
    const parsed = parseUnifiedFile(["diff --git a/m.sql b/m.sql", "@@ -1,2 +1,1 @@", "--- note", " SELECT 1;", ""].join(newline));
    expect(parsed.path).toBe("m.sql");
    expect(parsed.oldPath).toBeUndefined();
    expect(parsed.status).toBe("modified");
    expect(parsed.del).toBe(1);
  });

  test.each([
    ["--- /dev/null", "@@ -1,2 +1,1 @@", 0, 1],
    ["+++ /dev/null", "@@ -1,1 +1,2 @@", 1, 0],
  ] as const)("body row %s cannot change file status", (row, hunk, add, del) => {
    const parsed = parseUnifiedFile(["diff --git a/x.patch b/x.patch", "--- a/x.patch", "+++ b/x.patch", hunk, row, " keep", ""].join("\n"));
    expect(parsed.path).toBe("x.patch");
    expect(parsed.oldPath).toBeUndefined();
    expect(parsed.status).toBe("modified");
    expect({ add: parsed.add, del: parsed.del }).toEqual({ add, del });
  });

  test("headerless hunk content cannot supply a path", () => {
    const parsed = parseUnifiedFile("@@ -1,1 +1,1 @@\n--- old\n+++ new\n");
    expect(parsed.path).toBe("");
    expect(parsed.oldPath).toBeUndefined();
    expect(parsed.status).toBe("modified");
  });

  test("metadata after a hunk cannot override its preamble", () => {
    const parsed = parseUnifiedFile("diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\nrename from wrong.ts\nrename to wrong.ts\nnew file mode 100755\n");
    expect(parsed.path).toBe("a.ts");
    expect(parsed.oldPath).toBeUndefined();
    expect(parsed.status).toBe("modified");
    expect(parsed.modeChanges).toBeUndefined();
  });
});

describe("path parsing", () => {
  test("an unquoted path with spaces parses", () => {
    expect(parseUnifiedFile("diff --git a/my file.ts b/my file.ts\n@@ -1,1 +1,1 @@\n+x\n").path).toBe("my file.ts");
  });

  test("a Git-quoted path with octal-escaped UTF-8 parses back to the real name", () => {
    const patch = 'diff --git "a/caf\\303\\251 name.ts" "b/caf\\303\\251 name.ts"\n@@ -1,1 +1,1 @@\n+x\n';
    expect(parseUnifiedFile(patch).path).toBe("café name.ts");
  });

  test("a quoted +++ header alone still yields the path", () => {
    const patch = '--- /dev/null\n+++ "b/caf\\303\\251.ts"\n@@ -0,0 +1,1 @@\n+x\n';
    expect(parseUnifiedFile(patch).path).toBe("café.ts");
  });

  test("a quoted rename records both sides", () => {
    const patch = 'diff --git "a/caf\\303\\251.ts" "b/th\\303\\251.ts"\n'
      + 'rename from "caf\\303\\251.ts"\nrename to "th\\303\\251.ts"\n';
    const parsed = parseUnifiedFile(patch);
    expect({ path: parsed.path, oldPath: parsed.oldPath, status: parsed.status }).toEqual({
      path: "thé.ts",
      oldPath: "café.ts",
      status: "renamed",
    });
  });

  test("an escaped quote and backslash inside a quoted path survive", () => {
    const patch = 'diff --git "a/we\\"ird\\\\name.ts" "b/we\\"ird\\\\name.ts"\n@@ -1,1 +1,1 @@\n+x\n';
    expect(parseUnifiedFile(patch).path).toBe('we"ird\\name.ts');
  });
});

/** Real staged `git diff` output, including names the host cannot materialize. */
function realGitDiff(name: string, quotePath: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "diff-path-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", `core.quotePath=${quotePath}`, "-c", "core.protectNTFS=false", ...args], { cwd: dir, env, encoding: "utf8" });
  const stage = (content: string) => {
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, env, encoding: "utf8", input: content }).trim();
    git("update-index", "--add", "--cacheinfo", "100644", blob, name);
  };
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.test");
    git("config", "user.name", "t");
    stage("one\n");
    git("commit", "-q", "-m", "init");
    stage("two\n");
    return git("diff", "--cached");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("real diff fixtures ignore hostile global signing and hooks configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "diff-config-"));
  const previous = process.env.GIT_CONFIG_GLOBAL;
  try {
    const hooks = join(dir, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const config = join(dir, "config");
    writeFileSync(config, "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[core]\n\thooksPath = " + hooks + "\n");
    process.env.GIT_CONFIG_GLOBAL = config;
    const parsed = parseUnifiedFile(realGitDiff("plain.txt", true));
    expect(parsed.path).toBe("plain.txt");
    expect({ add: parsed.add, del: parsed.del }).toEqual({ add: 1, del: 1 });
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("path parsing against real git", () => {
  const names = ["😀\nfile.txt", "plain.txt", "café\nname.txt", 'q"uote\n.txt', " name.txt ", " lead.txt", "trail.txt "];
  for (const quotePath of [true, false]) {
    for (const name of names) {
      test(`quotePath=${quotePath} round-trips ${JSON.stringify(name)}`, () => {
        const parsed = parseUnifiedFile(realGitDiff(name, quotePath));
        expect(parsed.path).toBe(name);
        expect({ add: parsed.add, del: parsed.del }).toEqual({ add: 1, del: 1 });
        expect(parsed.lines.filter((line) => line.kind === "add" || line.kind === "del").map((line) => [line.kind, line.text])).toEqual([
          ["del", "one"],
          ["add", "two"],
        ]);
      });
    }
  }

  test("a quoted astral literal decodes to the whole code point", () => {
    expect(parseUnifiedFile('diff --git "a/😀\\n.ts" "b/😀\\n.ts"\n@@ -1,1 +1,1 @@\n+x\n').path).toBe("😀\n.ts");
  });

  test("an explicit path override is kept byte for byte", () => {
    expect(parseUnifiedFile("@@ -1,1 +1,1 @@\n+x\n", { path: " spaced.txt " }).path).toBe(" spaced.txt ");
  });

  test("a quoted rename keeps meaningful whitespace on both sides", () => {
    const patch = 'diff --git "a/ old\\n.ts " "b/ new\\n.ts "\nrename from " old\\n.ts "\nrename to " new\\n.ts "\n';
    const parsed = parseUnifiedFile(patch);
    expect([parsed.path, parsed.oldPath]).toEqual([" new\n.ts ", " old\n.ts "]);
  });
});

describe("detectBinary agrees with parseUnifiedFile", () => {
  test("an ADDED line that happens to contain a binary marker is not a binary file", () => {
    const patch = "diff --git a/notes.md b/notes.md\n"
      + "@@ -0,0 +2,2 @@\n"
      + "+GIT binary patch\n"
      + "+Binary files are handled by git\n";
    const parsed = parseUnifiedFile(patch);
    expect(parsed.isBinary).toBeUndefined();
    expect(parsed.add).toBe(2);
    expect(detectBinary(parsed)).toBe(false);
  });

  test("a DELETED line containing a marker is not a binary file either", () => {
    const patch = "diff --git a/notes.md b/notes.md\n@@ -1,1 +0,0 @@\n-Binary files differ, allegedly\n";
    const parsed = parseUnifiedFile(patch);
    expect(detectBinary(parsed)).toBe(false);
  });

  test("a real GIT binary patch is binary on both paths", () => {
    const patch = "diff --git a/logo.png b/logo.png\nGIT binary patch\nliteral 12\n";
    const parsed = parseUnifiedFile(patch);
    expect(parsed.isBinary).toBe(true);
    expect(detectBinary(parsed)).toBe(true);
  });

  test("a Binary files summary is binary on both paths", () => {
    const patch = "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n";
    const parsed = parseUnifiedFile(patch);
    expect(parsed.isBinary).toBe(true);
    expect(detectBinary(parsed)).toBe(true);
  });

  test("an explicit isBinary flag still wins", () => {
    expect(detectBinary(file({ isBinary: true }))).toBe(true);
  });

  test("a CONTEXT line reading GIT binary patch is text, not a marker", () => {
    // The reviewer's probe. parseHunks strips the row's leading space, so its
    // text is byte-identical to git's metadata marker; only its line numbers
    // say it is hunk body. Reading the text alone hid the real addition.
    const patch = "diff --git a/readme.md b/readme.md\n"
      + "--- a/readme.md\n+++ b/readme.md\n"
      + "@@ -1 +1,2 @@\n"
      + " GIT binary patch\n"
      + "+Important added text\n";
    const parsed = parseUnifiedFile(patch);
    expect(parsed.isBinary).toBeUndefined();
    expect(parsed.add).toBe(1);
    expect(detectBinary(parsed)).toBe(false);
  });

  test("a CONTEXT line reading Binary files … is text too", () => {
    const patch = "diff --git a/readme.md b/readme.md\n"
      + "@@ -1,2 +1,2 @@\n"
      + " Binary files a/logo.png and b/logo.png differ\n"
      + " and the note continues\n";
    const parsed = parseUnifiedFile(patch);
    expect(parsed.isBinary).toBeUndefined();
    expect(detectBinary(parsed)).toBe(false);
  });

  test("an unnumbered marker row in a hand-built file is still binary", () => {
    // A DiffFile assembled from raw patch metadata, not from parseHunks: the
    // marker carries no line number because git writes it outside any hunk.
    expect(detectBinary(file({ lines: [{ kind: "context", text: "GIT binary patch" }] }))).toBe(true);
  });
});

describe("status helpers", () => {
  test("fileStatus defaults to modified and statusLetter covers every status", () => {
    expect(fileStatus(file())).toBe("modified");
    expect(statusLetter(file())).toBe("M");
    expect(
      (["added", "modified", "deleted", "renamed", "unknown"] as const).map((status) =>
        statusLetter(file({ status }))
      ),
    ).toEqual(["A", "M", "D", "R", "?"]);
  });
});

describe("byteCountString boundaries", () => {
  test("scales at each unit boundary", () => {
    expect([0, 1023, 1024, 1_048_575, 1_048_576].map(byteCountString)).toEqual([
      "0 B",
      "1023 B",
      "1.0 KB",
      "1024.0 KB",
      "1.0 MB",
    ]);
  });

  test("a negative or non-finite size reports an unknown size instead of nonsense", () => {
    expect([-5, Number.NaN, Number.POSITIVE_INFINITY].map(byteCountString)).toEqual([
      "unknown size",
      "unknown size",
      "unknown size",
    ]);
  });

  test("binaryBodyLabel names the size only when it has one", () => {
    expect(binaryBodyLabel(file({ sizeBytes: 2048 }))).toBe("Binary file (2.0 KB)");
    expect(binaryBodyLabel(file())).toBe("Binary file");
    expect(binaryBodyLabel(file({ sizeBytes: Number.NaN }))).toBe("Binary file (unknown size)");
  });
});

describe("diff-level aggregates", () => {
  test("totalBytes and diffTotals sum what the files declare, missing sizes included", () => {
    const subject = diff([
      file({ path: "a.ts", add: 3, del: 1, sizeBytes: 10 }),
      file({ path: "b.ts", add: 2, del: 0 }),
    ]);
    expect(totalBytes(subject)).toBe(10);
    expect(diffTotals(subject)).toEqual({ files: 2, add: 5, del: 1 });
  });

  test("isLargeDiff triggers strictly above each bound", () => {
    const byCount = (count: number) =>
      diff(Array.from({ length: count }, (_, index) => file({ path: `f${index}.ts` })));
    expect(isLargeDiff(byCount(LARGE_FILE_COUNT))).toBe(false);
    expect(isLargeDiff(byCount(LARGE_FILE_COUNT + 1))).toBe(true);
    expect(isLargeDiff(diff([file({ sizeBytes: LARGE_BYTE_LIMIT })]))).toBe(false);
    expect(isLargeDiff(diff([file({ sizeBytes: LARGE_BYTE_LIMIT + 1 })]))).toBe(true);
  });

  test("initialExpanded opens every file at three, the first three at four, none when large", () => {
    const paths = (count: number) => Array.from({ length: count }, (_, index) => `f${index}.ts`);
    const byPaths = (names: string[]) => diff(names.map((path) => file({ path })));
    expect(initialExpanded(byPaths(paths(3)))).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
    expect(initialExpanded(byPaths(paths(4)))).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
    expect(initialExpanded(diff([file({ sizeBytes: LARGE_BYTE_LIMIT + 1 })]))).toEqual([]);
  });

  test("the pagination budget is the documented pair", () => {
    expect(PAGINATE_VISIBLE).toBeLessThan(PAGINATE_THRESHOLD);
  });
});


describe("repository paths starting with a/ or b/", () => {
  for (const path of ["a/foo.ts", "b/foo.ts", "a/b/foo.ts", "b/a/file name.ts"]) {
    for (const quoted of [false, true]) {
      const quote = (value: string) => quoted ? JSON.stringify(value) : value;
      test(`modified ${JSON.stringify(path)}, quoted=${quoted}, has no rename`, () => {
        for (const header of [
          `diff --git ${quote("a/" + path)} ${quote("b/" + path)}\n`,
          "",
        ]) {
          const patch = header + `--- ${quote("a/" + path)}\n+++ ${quote("b/" + path)}\n@@ -1 +1 @@\n-old\n+new\n`;
          const parsed = parseUnifiedFile(patch);
          expect(parsed.path).toBe(path);
          expect(parsed.oldPath).toBeUndefined();
          expect(parsed.status).toBe("modified");
          expect([parsed.add, parsed.del]).toEqual([1, 1]);
        }
      });

      test(`rename ${JSON.stringify(path)}, quoted=${quoted}, keeps both repository paths`, () => {
        const oldPath = path;
        const newPath = path.replace("foo", "renamed").replace("file name", "new name");
        for (const header of [
          `diff --git ${quote("a/" + oldPath)} ${quote("b/" + newPath)}\n`,
          "",
        ]) {
          const parsed = parseUnifiedFile(header + `rename from ${quote(oldPath)}\nrename to ${quote(newPath)}\n`);
          expect([parsed.oldPath, parsed.path, parsed.status]).toEqual([oldPath, newPath, "renamed"]);
        }
      });
    }
  }
});

describe("file headers end before the first hunk", () => {
  test.each(["\n", "\r\n"])("headerless comment edits retain caller metadata (%j)", (eol) => {
    for (const comment of ["-- drop the table", "-- /dev/null", "++ /dev/null", "++ b/other.sql"]) {
      const prefix = comment.startsWith("--") ? "-" : "+";
      const hunk = prefix === "-" ? "@@ -1,2 +1 @@" : "@@ -1 +1,2 @@";
      const patch = [hunk, prefix + comment, " keep", ""].join(eol);
      const parsed = parseUnifiedFile(patch, { path: "db/x.sql", status: "modified" });
      expect({ path: parsed.path, oldPath: parsed.oldPath, status: parsed.status }).toEqual({
        path: "db/x.sql", oldPath: undefined, status: "modified",
      });
      const inferred = parseUnifiedFile(patch);
      expect({ path: inferred.path, oldPath: inferred.oldPath, status: inferred.status }).toEqual({
        path: "", oldPath: undefined, status: "modified",
      });
      expect(parsed.lines[1]!.text).toBe(comment);
    }
  });

  test("real file headers win over header-shaped body lines", () => {
    const patch = "diff --git a/db/old.sql b/db/new.sql\nrename from db/old.sql\nrename to db/new.sql\n"
      + "--- a/db/old.sql\n+++ b/db/new.sql\n@@ -1 +1 @@\n--- /dev/null\n+++ /dev/null\n";
    const parsed = parseUnifiedFile(patch);
    expect({ path: parsed.path, oldPath: parsed.oldPath, status: parsed.status }).toEqual({
      path: "db/new.sql", oldPath: "db/old.sql", status: "renamed",
    });
    expect({ add: parsed.add, del: parsed.del }).toEqual({ add: 1, del: 1 });
  });
});
