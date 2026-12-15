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
      affected = true;
      devShell = pkgs: [ pkgs.graphviz pkgs.gnumake ];
    };
}
