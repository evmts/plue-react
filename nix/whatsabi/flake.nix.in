{
  inputs.smithers.url = "github:smithersai/smithers";

  outputs = { smithers, ... }:
    smithers.lib.mkFlake {
      src = ./.;
      packages = {
        default = "//:whatsabi";
        esm = "//:esm";
        cjs = "//:cjs";
        types = "//:types";
      };
      checks.offline = "//:offline";
      shellHook = ''
        export PATH="$PWD/node_modules/.bin:$PATH"
        if [[ ! -d node_modules ]]; then pnpm install --frozen-lockfile; fi
        if [[ -f .env ]]; then source .env; fi
      '';
      devShell = pkgs: [ pkgs.graphviz pkgs.gnumake (smithers.lib.affectedCli pkgs) ];
    };
}
