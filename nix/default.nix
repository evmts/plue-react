{ nixpkgs, systems }:
# Capture defaults outside the recursive argument set.
let
  lib = nixpkgs.lib;
  defaultNixpkgs = nixpkgs;
  defaultSystems = systems;
  mkProject = { pkgs, src, toolchains ? {} }:
    let
      file = src + "/.smithers/nix.json";
      graph = if builtins.pathExists file then builtins.fromJSON (builtins.readFile file)
        else throw "Missing .smithers/nix.json. Run nix run .#export and git add -f .smithers/nix.json";
      refresh = "Run nix run .#export or smithers nix export";
      fresh =
        assert lib.assertMsg (builtins.elem graph.version [ 1 2 ]) "Unsupported Smithers graph. ${refresh}";
        assert lib.assertMsg (graph.version == 1 || builtins.all (path:
          builtins.pathExists (src + ("/" + path)) &&
          graph.declarations.${path} == builtins.hashFile "sha256" (src + ("/" + path)))
          [ "WORKSPACE.ts" "PACKAGE.ts" ]) "Smithers declarations changed. ${refresh}";
        assert lib.assertMsg (!(graph ? pnpm) || (
          graph.pnpm.lockHash == builtins.hashFile "sha256" (src + "/pnpm-lock.yaml") &&
          (builtins.fromJSON (builtins.readFile (src + "/package.json"))).packageManager ==
            (graph.pnpm.packageManager or "pnpm@${graph.pnpm.version}")))
          "pnpm lockfile or package manager changed. ${refresh}";
        true;
      # Flakes expose tracked files. Filtering names here keeps new matches
      # live without putting the full checkout in any derivation's inputs.
      paths = map (path: lib.removePrefix (toString src + "/") (toString path))
        (lib.filesystem.listFilesRecursive src);
      matches = glob: builtins.filter (path:
        builtins.match glob.include path != null &&
        !builtins.any (exclude: builtins.match exclude path != null) glob.exclude) paths;
      inputsOf = target: target.inputs ++ lib.concatMap matches (target.globs or []);
      node = toolchains.node or pkgs.nodejs_26;
      manager = import ./pnpm.nix {
        inherit pkgs node;
        inherit (graph.pnpm) registry version;
        integrity = graph.pnpm.integrity or null;
      };
      pnpm = toolchains.pnpm or manager.pnpm;
      tools = [ node ] ++ lib.optional (graph ? pnpm) pnpm;
      # Pass only this action's files and direct dependencies into its .drv.
      # Passing src or the full serialized graph would invalidate every target.
      source = inputs: lib.fileset.toSource {
        root = src;
        fileset = lib.fileset.unions (map (p: src + ("/" + p)) inputs);
      };
      install = ''
        test "$(pnpm --version)" = ${lib.escapeShellArg graph.pnpm.version}
        # pnpm 11 indexes local archives by file: URL. Import the original
        # registry identities only for matching integrity hashes. Keep the
        # checked-in lockfile intact for pnpm's own frozen install validation.
        export store="$TMPDIR/store"
        node ${./seed-store.cjs} ${manager.paths}
        # The default age check needs live metadata. Only default it for
        # this offline, fixed-input install. Keep explicit workspace policy.
        if ! grep -Eq '^minimumReleaseAge[[:space:]]*:' pnpm-workspace.yaml 2>/dev/null; then
          printf '\nminimumReleaseAge: 0\n' >> pnpm-workspace.yaml
        fi
        pnpm install --offline --frozen-lockfile --store-dir "$store"
        # Drop mutable pnpm bookkeeping and relocate generated bin shims.
        rm -f node_modules/.modules.yaml node_modules/.pnpm-workspace-state-v1.json
        find node_modules -type f -path '*/.bin/*' -exec sed -i "s|$PWD/|$out/|g" {} +
        mv node_modules "$out/"
      '';
      collect = flag: paths: lib.concatMapStringsSep "\n" (path: ''
        test ${flag} ${lib.escapeShellArg path}
        cp -R --parents -- ${lib.escapeShellArg path} "$out/"
      '') paths;
      build = label: target:
        let inputs = inputsOf target; in
        pkgs.runCommand "smithers-${lib.removePrefix "//:" label}" {
          nativeBuildInputs = tools;
          pnpm_config_verify_deps_before_run = "false";
        } (''
          export HOME="$TMPDIR/home"
          mkdir -p "$HOME" "$out" work
          cd work
          ${lib.optionalString (inputs != []) "cp -R ${source inputs}/. ."}
          chmod -R u+w .
        '' + (if target.kind == "install" then install else ''
          ${lib.concatMapStringsSep "\n" (dep:
            if graph.targets.${dep}.kind == "install"
            then if target ? vitest then ''
              # Vitest writes a cache under node_modules. Only the directory
              # itself is writable. Keep every installed package immutable.
              mkdir node_modules
              (shopt -s dotglob; ln -s ${targets.${dep}}/node_modules/* node_modules/)
            '' else "ln -s ${targets.${dep}}/node_modules node_modules"
            else "cp -R --no-preserve=mode ${targets.${dep}}/. .") target.deps}
          ${lib.escapeShellArgs (lib.optionals (target ? vitest)
            ([ "env" ] ++ lib.mapAttrsToList (name: value: "${name}=${value}") target.vitest.env) ++ target.argv)}
          ${collect "-d" target.directories}
          ${collect "-f" target.files}
        ''));
      targets = assert fresh; builtins.mapAttrs build graph.targets;
    in {
      inherit targets tools;
      # Keep the exporter available when a stale project cannot build.
      install = if (builtins.tryEval fresh).success then
        let name = lib.findFirst (label: graph.targets.${label}.kind == "install") null
              (builtins.attrNames graph.targets);
        in if name == null then null else targets.${name}
        else null;
      build = label: targets.${label} or (throw "Unknown Smithers target ${label}");
    };
  commands = pkgs: node: import ./cli.nix { inherit pkgs node; };
in {
  inherit mkProject;
  affectedCli = pkgs: (commands pkgs pkgs.nodejs_26).cli;
  mkFlake = { src, packages, checks ? {}, devShell ? _: [], shellHook ? "", toolchains ? _: {},
              affected ? false, nixpkgs ? defaultNixpkgs, systems ? defaultSystems }:
    let
      projects = lib.genAttrs systems (system:
        let pkgs = nixpkgs.legacyPackages.${system};
            pins = toolchains pkgs;
            cli = commands pkgs (pins.node or pkgs.nodejs_26);
        in (mkProject { inherit pkgs src; toolchains = pins; }) // { inherit pkgs cli; });
      select = labels: builtins.mapAttrs (_: project:
        builtins.mapAttrs (_: project.build) labels) projects;
    in {
      packages = select packages;
      checks = select checks;
      apps = builtins.mapAttrs (_: project: {
        export = {
          type = "app";
          program = "${project.cli.export}/bin/smithers-export";
          meta.description = "Regenerate the Smithers Nix graph from package declarations";
        };
      }) projects;
      devShells = builtins.mapAttrs (_: project: {
        default = project.pkgs.mkShell {
          # Only manage links to a Smithers install. Preserve local installs
          # and links owned by the user. Never source project secrets here.
          shellHook = lib.optionalString (affected && project.install != null) ''
            deps="${project.install}/node_modules"
            if [[ ! -e node_modules && ! -L node_modules ]]; then
              ln -s "$deps" node_modules
            elif [[ -L node_modules && $(readlink node_modules) == /nix/store/*-smithers-*/node_modules ]]; then
              ln -sfn "$deps" node_modules
            fi
            export PATH="$PWD/node_modules/.bin:$PATH"
          '' + shellHook;
          packages = project.tools ++ lib.optional affected project.cli.cli ++ devShell project.pkgs;
        };
      }) projects;
    };
}
