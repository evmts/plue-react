require "yaml"
require "open3"

workflow = YAML.safe_load(File.read(File.join(__dir__, "workflows/product.yml")), aliases: false)
script = workflow.fetch("jobs").fetch("product").fetch("steps")[1].fetch("run")
def check(script, repo, dir, failure = nil)
  env = { "GITHUB_REPOSITORY" => "smithersai/#{repo}" }
  if %w[smithers vibelang].include?(repo)
    head, status = Open3.capture2("git", "rev-parse", "HEAD", chdir: dir)
    abort "No HEAD in #{dir}" unless status.success?
    env["BASE"] = head.strip
  end
  output, status = Open3.capture2e(env, "bash", "-ec", script, chdir: dir)
  abort "#{repo}: expected #{failure || 'success'}, got #{output}" unless failure ? !status.success? && output.include?(failure) : status.success?
  puts "#{repo} #{failure || 'passed'}"
end

check(script, "smithers", ".")
ARGV.each { |dir| check(script, File.basename(dir), dir) }

require "tmpdir"
require "fileutils"
Dir.mktmpdir("product-", Dir.pwd) do |dir|
  FileUtils.mkdir_p("#{dir}/.github/workflows")
  ci = "#{dir}/.github/workflows/ci.yml"
  native = <<~YAML
    "on": [push, pull_request]
    jobs:
      verify:
        steps:
          - run: npm test
  YAML
  doc = "# Fixture\n\n" + File.read("README.md").split("<pre", 2).last.prepend("<pre").split("## Overview").first +
        "## Overview\nA product.\n## Usage\nRun it.\n"
  File.write(ci, native)
  File.write("#{dir}/README.md", doc)
  check(script, "fixture", dir)
  { "pull_request" => "workflow_dispatch", "npm test" => "echo npm test" }.each do |from, to|
    File.write(ci, native.sub(from, to))
    check(script, "fixture", dir, from == "npm test" ? "test command" : "main push")
  end
  File.write(ci, native)
  { "wordmark" => doc.sub("█", "x"), "tagline" => doc.sub("<strong>", ""),
    "links" => doc.gsub(/href="[^"]+"/, 'href="#same"'), "Overview" => doc.sub("A product.", ""),
    "usage" => doc.sub("Run it.", ""), "H1" => "# Duplicate\n" + doc }.each do |reason, invalid|
    File.write("#{dir}/README.md", invalid)
    check(script, "fixture", dir, reason)
  end
end

# Exercise the same view and integration checks with isolated files.
definitions = script.split("\n", 2).last.split(/^repo = ENV/).first
Dir.mktmpdir("preview-", Dir.pwd) do |dir|
  path = "packages/ci/README.md"
  # The live README is checked above. Keep these examples independent so that
  # a Quickstart section cannot satisfy the checks for a broken guided intro.
  header = File.read(path).split("</p>", 3).first(2).join("</p>") + "</p>\n"
  overview = "## Overview\nA product.\n"
  preview = header + <<~MARKDOWN + overview
    <a id="quickstart"></a>

    Try the **local preview** on Linux.

    ```sh
    bunx smithers-ci@1.0.0-rc.28 --commits 10
    ```
  MARKDOWN
  command = /^bunx smithers-ci@.*$/
  cases = {
    "standard Quickstart" => [header + overview + "## Quickstart\nRun it.\n", nil],
    "empty Quickstart" => [header + overview + "## Quickstart\n", "usage"],
    "guided preview" => [preview, nil],
    "broken anchor" => [preview.sub('id="quickstart"', 'id="other"'), "usage"],
    "missing context" => [preview.sub(/^Try the .*$/, ""), "usage"],
    "missing example" => [preview.sub(/^```sh\n.*?^```$/m, ""), "usage"],
    "empty example" => [preview.sub(command, " "), "usage"],
    "comment only" => [preview.sub(command, "# run CI"), "usage"],
    "empty Overview" => [preview.sub(overview, "## Overview\n"), "Overview"]
  }
  FileUtils.mkdir_p(File.join(dir, File.dirname(path)))
  cases.each do |label, (content, failure)|
    abort "#{label}: fixture did not change" if failure && content == preview
    File.write(File.join(dir, path), content)
    check("ruby - <<'RUBY'\n#{definitions}\nreadme('#{path}', 'Quickstart')\nRUBY", label, dir, failure)
  end
  File.write(File.join(dir, "README.md"), preview)
  check("ruby - <<'RUBY'\n#{definitions}\nreadme('README.md', 'Quickstart')\nRUBY", "other README", dir, "usage")
end

Dir.mktmpdir("views-", Dir.pwd) do |dir|
  path = "apps/sh/src/ui/New.tsx"
  FileUtils.mkdir_p(File.join(dir, File.dirname(path)))
  File.write(File.join(dir, path), 'import React from "react"')
  run = "ruby - <<'RUBY'\n#{definitions}\n"
  check(run + "views(%w[apps/tui/src/T.tsx apps/sh/examples/E.tsx apps/mvp/hosts/H.tsx])\nRUBY", "excluded", dir)
  check(run + "views(['#{path}'])\nRUBY", "react", dir, "use Effect UI")
  File.write(File.join(dir, path), 'import { BrowserHost } from "@effect/ui/html"')
  check(run + "integration('#{path}', '@effect/ui/html', 'BrowserHost.mount')\nRUBY", "import only", dir, "missing BrowserHost.mount")
end

Dir.mktmpdir("docs-", Dir.pwd) do |dir|
  run = "ruby - <<'RUBY'\n#{definitions}\n"
  path = "site/src/components/New.tsx"
  FileUtils.mkdir_p(File.join(dir, File.dirname(path)))
  File.write(File.join(dir, path), "export const New = () => <section />")
  check(run + "views(['#{path}'])\nRUBY", "implicit JSX", dir, "use Effect UI")
  File.write(File.join(dir, path), "export type New = Array<string>")
  check(run + "views(['#{path}'])\nRUBY", "generic type", dir)

  vibe = ARGV.find { |root| File.basename(root) == "vibelang" }
  next unless vibe
  files = %w[site/package.json site/tsconfig.views.json site/src/components/comparisonChoices.ts
             site/src/components/EffectUiDocsCompare.tsx]
  files.each { |file| FileUtils.cp(File.join(vibe, file), File.join(dir, file)) }
  [[0, "bin/vibelang --noEmit", "docs compiler"], [1, "EffectUiDocsCompare", "docs compiler"],
   [2, "View.build", "missing View.build"], [2, ".on('click', value)", "Effect UI buttons"],
   [3, "dispatch={setActiveId}", "Disconnected chapterChoices"]].each do |index, token, reason|
    file = File.join(dir, files.fetch(index))
    original = File.read(file)
    File.write(file, original.sub(token, "removed"))
    check(run + "docs_views\nRUBY", "docs", dir, reason)
    File.write(file, original)
  end
end
