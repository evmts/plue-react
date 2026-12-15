{ nixpkgs, systems }:
# Capture defaults outside the recursive argument set.
let
  lib = nixpkgs.lib;
  defaultNixpkgs = nixpkgs;
  defaultSystems = systems;
  mkProject = { pkgs, src, toolchains ? {} }:
    let
      graph = builtins.fromJSON (builtins.readFile (src + "/.smithers/nix.json"));
      node = toolchains.node or pkgs.nodejs_26;
      manager = import ./pnpm.nix {
        inherit pkgs node;
        inherit (graph.pnpm) registry version;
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
        if ! grep -q 'minimumReleaseAge:' pnpm-workspace.yaml 2>/dev/null; then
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
        pkgs.runCommand "smithers-${lib.removePrefix "//:" label}" {
          nativeBuildInputs = tools;
          pnpm_config_verify_deps_before_run = "false";
        } (''
          export HOME="$TMPDIR/home"
          mkdir -p "$HOME" "$out" work
          cd work
          ${lib.optionalString (target.inputs != []) "cp -R ${source target.inputs}/. ."}
          chmod -R u+w .
        '' + (if target.kind == "install" then install else ''
          ${lib.concatMapStringsSep "\n" (dep:
            if graph.targets.${dep}.kind == "install"
            then "ln -s ${targets.${dep}}/node_modules node_modules"
            else "cp -R ${targets.${dep}}/. .") target.deps}
          ${lib.escapeShellArgs target.argv}
          ${collect "-d" target.directories}
          ${collect "-f" target.files}
        ''));
      targets = builtins.mapAttrs build graph.targets;
    in
      assert lib.assertMsg (graph.version == 1) "Unsupported Smithers graph. Run smithers nix export";
      assert lib.assertMsg (!(graph ? pnpm) ||
        graph.pnpm.lockHash == builtins.hashFile "sha256" (src + "/pnpm-lock.yaml"))
        "pnpm-lock.yaml changed. Run smithers nix export";
      {
        inherit targets tools;
        build = label: targets.${label} or (throw "Unknown Smithers target ${label}");
      };
in {
  inherit mkProject;
  # The same entry point as @smthrs/cli. This small distribution only ships
  # the affected adapter, which loads TypeScript and Vitest from the project.
  affectedCli = pkgs: pkgs.writeShellScriptBin "smithers" ''
    if [[ "$1" != affected || "$#" -gt 2 || ( "$#" -eq 2 && "$2" != --watch ) || ! -f .smithers/affected.json ]]; then
      echo "This shell provides smithers affected [--watch] in a configured project. Install @smthrs/cli for other commands." >&2
      exit 2
    fi
    exec ${pkgs.nodejs_26}/bin/node ${../packages/smithers/bin}/smithers.mjs "$@"
  '';
  mkFlake = { src, packages, checks ? {}, devShell ? _: [], shellHook ? "", toolchains ? _: {},
              nixpkgs ? defaultNixpkgs, systems ? defaultSystems }:
    let
      projects = lib.genAttrs systems (system:
        let pkgs = nixpkgs.legacyPackages.${system};
        in (mkProject { inherit pkgs src; toolchains = toolchains pkgs; }) // { inherit pkgs; });
      select = labels: builtins.mapAttrs (_: project:
        builtins.mapAttrs (_: project.build) labels) projects;
    in {
      packages = select packages;
      checks = select checks;
      devShells = builtins.mapAttrs (_: project: {
        default = project.pkgs.mkShell {
          inherit shellHook;
          packages = project.tools ++ devShell project.pkgs;
        };
      }) projects;
    };
}
