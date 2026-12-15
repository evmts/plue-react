# Materialize registry tarballs as fixed-output inputs. Only fetchurl uses
# the network. pnpm verifies the same integrity hashes again during install.
{ pkgs, node, version, registry, integrity ? null }:
let
  hashes = {
    "11.22.0" = "sha512-H/hwxMYTPf2I+yr8Rt0T1H8JyXlLQ4xv20fKmMrzvBY4HuC+k6CRuOOCTPAfiJ9G19niCRD7C+GrD7W6qA3WIQ==";
    "11.25.0" = "sha256-M90HSPJ+eRbE8ci2lDRhmD40U7BrvaYxKmKAEwtIgeU=";
  };
  tarball = pkgs.fetchurl {
    url = "https://registry.npmjs.org/pnpm/-/pnpm-${version}.tgz";
    hash = if integrity != null then integrity else hashes.${version} or (throw "Unsupported pnpm ${version}, supply toolchains.pnpm");
  };
  fetch = key: hash:
    let
      parts = builtins.match "(.+)@([^@]+)" key;
      name = builtins.elemAt parts 0;
      release = builtins.elemAt parts 1;
      file = "${builtins.baseNameOf name}-${release}.tgz";
    in { inherit hash; path = pkgs.fetchurl {
      inherit hash;
      url = "https://registry.npmjs.org/${name}/-/${file}";
    }; };
in {
  pnpm = pkgs.runCommand "pnpm-${version}" {} ''
    mkdir -p "$out"/{bin,lib}
    tar -xzf ${tarball} --strip-components=1 -C "$out/lib"
    echo "#!${pkgs.runtimeShell}" > "$out/bin/pnpm"
    echo "exec ${node}/bin/node $out/lib/bin/pnpm.cjs \"\$@\"" >> "$out/bin/pnpm"
    chmod +x "$out/bin/pnpm"
  '';
  paths = pkgs.writeText "registry.json" (builtins.toJSON (builtins.mapAttrs fetch registry));
}
