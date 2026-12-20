# Managed omp extensions and MCP servers, shared by default.nix (which installs
# them) and darwin/tern.nix (whose tern-omp-status compares installed files to
# these declarations). `source` is the checkout-relative path and `sha256` its
# content at build time, so status can tell when the checkout moved on.
{pkgs}: let
  inherit (pkgs) lib;
  guardPackage = pkgs.runCommand "omp-infra-guard" {} ''
    mkdir -p "$out/guard"
    cp ${./guard.ts} "$out/guard.ts"
    cp ${./guard}/*.ts "$out/guard/"
    ln -s ${pkgs.shfmt}/bin/shfmt "$out/shfmt"
  '';
  guardModules = lib.filterAttrs (name: type: type == "regular" && lib.hasSuffix ".ts" name) (builtins.readDir ./guard);
  guardInputs =
    lib.mapAttrs' (
      name: _: lib.nameValuePair "agents/omp/guard/${name}" (builtins.hashFile "sha256" (./guard + "/${name}"))
    )
    guardModules;

  extension = source: file: store: {
    inherit source store;
    sha256 = builtins.hashFile "sha256" file;
  };
in {
  inherit guardPackage;
  extensions = [
    (extension "agents/omp/guard.ts" ./guard.ts "${guardPackage}/guard.ts")
    (extension "agents/omp/status-line.ts" ./status-line.ts "${./status-line.ts}")
    (extension "agents/omp/session-id.ts" ./session-id.ts "${./session-id.ts}")
    (extension "agents/omp/brief/brief.ts" ./brief/brief.ts "${./brief/brief.ts}")
  ];

  mcpFile = ./mcp.json;
  inherit (builtins.fromJSON (builtins.readFile ./mcp.json)) mcpServers;

  # Other checkout files whose edits change what a switch would install.
  inputs =
    guardInputs
    // {
      "agents/omp/default.nix" = builtins.hashFile "sha256" ./default.nix;
      "agents/omp/managed.nix" = builtins.hashFile "sha256" ./managed.nix;
      "agents/omp/mcp.json" = builtins.hashFile "sha256" ./mcp.json;
    };
}
