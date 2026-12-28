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
    ln -s ${pkgs.kubectl}/bin/kubectl "$out/kubectl"
    ln -s ${pkgs.google-cloud-sdk.withExtraComponents [pkgs.google-cloud-sdk.components.gke-gcloud-auth-plugin]}/bin/gcloud "$out/gcloud"
  '';
  agyPackage = pkgs.runCommand "omp-agy-native" {} ''
    mkdir -p "$out"
    cp ${./agy-native.ts} "$out/agy-native.ts"
    cp ${./agy-login.sh} "$out/agy-login.sh"
  '';
  asidePackage = pkgs.runCommand "omp-aside" {} ''
    mkdir -p "$out/aside"
    cp ${./aside.ts} "$out/aside.ts"
    cp ${./aside}/*.{ts,css} ${./aside}/reader.py "$out/aside/"
    ln -s ${lib.getExe pkgs.uv} "$out/aside/uv"
  '';
  workReader = ../../darwin/tern/tern-ui/work_data.py;
  workPackage = pkgs.runCommand "omp-work-links" {} ''
    mkdir -p "$out/work-links"
    cp ${./work-links.ts} "$out/work-links.ts"
    cp ${./work-links}/*.{ts,css} "$out/work-links/"
    ln -s ${pkgs.writeShellScript "read-work-links" ''
      exec ${lib.getExe pkgs.python3} -I -B ${workReader}
    ''} "$out/work-links/read"
  '';
  moduleInputs = dir:
    lib.mapAttrs' (
      name: _: lib.nameValuePair "agents/omp/${dir}/${name}" (builtins.hashFile "sha256" (./. + "/${dir}/${name}"))
    )
    (lib.filterAttrs (name: type: type == "regular" && (lib.hasSuffix ".ts" name || lib.hasSuffix ".css" name)) (builtins.readDir (./. + "/${dir}")));

  extension = source: file: store: {
    inherit source store;
    sha256 = builtins.hashFile "sha256" file;
  };
in {
  inherit guardPackage;
  extensions = [
    (extension "agents/omp/guard.ts" ./guard.ts "${guardPackage}/guard.ts")
    (extension "agents/omp/agy-native.ts" ./agy-native.ts "${agyPackage}/agy-native.ts")
    (extension "agents/omp/status-line.ts" ./status-line.ts "${./status-line.ts}")
    (extension "agents/omp/work-links.ts" ./work-links.ts "${workPackage}/work-links.ts")
    (extension "agents/omp/aside.ts" ./aside.ts "${asidePackage}/aside.ts")
    (extension "agents/omp/session-id.ts" ./session-id.ts "${./session-id.ts}")
    (extension "agents/omp/brief/brief.ts" ./brief/brief.ts "${./brief/brief.ts}")
  ];

  mcpFile = ./mcp.json;
  inherit (builtins.fromJSON (builtins.readFile ./mcp.json)) mcpServers;

  # Other checkout files whose edits change what a switch would install.
  inputs =
    moduleInputs "guard"
    // moduleInputs "work-links"
    // moduleInputs "aside"
    // {
      "darwin/tern/tern-ui/work_data.py" = builtins.hashFile "sha256" workReader;
      "agents/omp/aside/reader.py" = builtins.hashFile "sha256" ./aside/reader.py;
      "agents/omp/agy-login.sh" = builtins.hashFile "sha256" ./agy-login.sh;
      "agents/omp/default.nix" = builtins.hashFile "sha256" ./default.nix;
      "agents/omp/managed.nix" = builtins.hashFile "sha256" ./managed.nix;
      "agents/omp/mcp.json" = builtins.hashFile "sha256" ./mcp.json;
    };
}
