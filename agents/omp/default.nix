# Oh My Pi (omp), Mac only. Native configuration lives here; standard shared
# instructions and public skills are owned in the parent directory.
#
# ~/.omp/agent/config.yml is a writable file because omp locks and rewrites it
# at runtime. merge-config.sh rebuilds it on every switch as
# `preferences * live * policy`: `policy` is reapplied, `preferences` only seed
# keys the live file lacks, so UI changes made in the TUI survive a switch.
# Model roles, fallback chains and agent model overrides are not managed here.
{
  config,
  lib,
  pkgs,
  omp,
  ...
}: let
  ompDir = "${config.xdg.configHome}/home-manager/agents/omp";
  yaml = pkgs.formats.yaml {};

  # Extensions and MCP servers are declared in managed.nix so tern-omp-status
  # can compare them with the installed files.
  managed = import ./managed.nix {inherit pkgs;};

  lsp = let
    # omp replaces marker lists wholesale. Extend the pin with file globs so
    # nested source trees activate on demand without warming every Git repo.
    defaults = builtins.fromJSON (builtins.readFile "${omp}/packages/coding-agent/src/lsp/defaults.json");
    withSources = server: extraTypes: let
      fileTypes = server.fileTypes ++ extraTypes;
    in {
      inherit fileTypes;
      rootMarkers = lib.unique (server.rootMarkers ++ map (ext: "*${ext}") fileTypes);
    };
  in {
    servers = {
      pyright = withSources defaults.pyright [];
      # omp selects exactly one based on the project's resolved tsc.
      typescript-native = withSources defaults.typescript-native [".mts" ".cts"];
      typescript-language-server = withSources defaults.typescript-language-server [".mts" ".cts"];
      terraformls =
        withSources defaults.terraformls [".tofu"]
        // {
          command = "tofu-ls";
          languageId = "terraform";
        };
      gopls.rootMarkers = defaults.gopls.rootMarkers ++ ["*.go"];
      yamlls = withSources defaults.yamlls [];
    };
  };

  models.providers = {
    antigravity-cli.auth = "none";

    # Inco is not an omp builtin. INCO_API_KEY comes from secrets.env (sourced
    # by zsh). Keep the existing `:fast` route for explicit callers.
    inco = {
      baseUrl = "https://api.inco.ai/v1";
      api = "openai-completions";
      apiKey = "INCO_API_KEY";
      models = [
        {
          id = "glm-5.3";
          name = "GLM 5.3";
          reasoning = true;
          input = ["text"];
          cost = {
            input = 1.4;
            output = 4.4;
            cacheRead = 0.26;
            cacheWrite = 0;
          };
          contextWindow = 1048576;
          compat.supportsReasoningEffort = true;
        }
        {
          id = "glm-5.3-flash";
          name = "GLM 5.3 Flash";
          reasoning = true;
          input = ["text"];
          cost = {
            input = 0.15;
            output = 0.5;
            cacheRead = 0.03;
            cacheWrite = 0;
          };
          contextWindow = 1048576;
          compat.supportsReasoningEffort = true;
        }
        {
          id = "glm-5.3-flash:fast";
          name = "GLM-5.3-Flash (Fast)";
          reasoning = true;
          input = ["text" "image"];
          cost = {
            input = 0.15;
            output = 0.5;
            cacheRead = 0.03;
            cacheWrite = 0;
          };
          contextWindow = 1000000;
          maxTokens = 131072;
          compat.supportsReasoningEffort = false;
        }
      ];
    };
  };

  # Reapplied on every switch: wins over anything set at runtime.
  policy = {
    # Native absolute denies plus the session-scoped infrastructure guard.
    tools.approvalMode = "yolo";
    bash.patterns =
      map (match: {
        inherit match;
        approval = "deny";
      }) ([
          "glab auth revoke*"
          "glab auth logout*"
          "gh auth logout*"
          "gh auth revoke*"
          "glab repo delete*"
          "glab repo archive*"
          "glab repo transfer*"
          "gh repo delete*"
          "gh repo archive*"
          "gh repo transfer*"
          "gcloud* projects delete *"
          "gcloud auth revoke*"
          "gcloud* billing projects unlink *"
          "gcloud* billing projects link *"
          "gcloud* billing accounts set-iam-policy *"
          "gcloud* billing accounts add-iam-policy-binding *"
          "gcloud* billing accounts remove-iam-policy-binding *"
          "git push*--force* main"
          "git push*--force* master"
          "git push*-f * main"
          "git push*-f * master"
          "git push* +main*"
          "git push* +master*"
        ]
        ++ lib.concatMap (verb: [
          "gcloud* organizations ${verb} *"
          "gcloud* resource-manager folders ${verb} *"
          "gcloud* org-policies ${verb} *"
        ]) [
          "create"
          "delete"
          "update"
          "move"
          "set-iam-policy"
          "add-iam-policy-binding"
          "remove-iam-policy-binding"
          "set-policy"
          "reset"
          "enable-enforce"
          "disable-enforce"
          "undelete"
        ]
        ++ map (verb: "gcloud* access-context-manager* ${verb} *") [
          "create"
          "delete"
          "update"
          "replace-all"
          "commit"
          "set-iam-policy"
          "add-iam-policy-binding"
          "remove-iam-policy-binding"
        ]);

    extensions = map (e: e.store) managed.extensions;

    # Public skills use standard ~/.agents discovery; private/team stay private.
    skills = {
      customDirectories = [
        "~/.agents/local-skills"
        "~/.agents/team-skills"
      ];
    };

    # `/fast` on by default: request the priority service tier for every model
    # family, so fresh sessions start in fast mode rather than toggling it.
    tier = {
      openai = "priority";
      anthropic = "priority";
      google = "priority";
    };
  };

  # Starting values only: fill keys missing from the live file.
  preferences = {
    defaultThinkingLevel = "auto";
    features.unexpectedStopDetection = "smart";
    hideThinkingBlock = true;
    compaction.keepRecentTokens = 12000;
    display.collapseCompacted = false;
    theme.dark = "dark-catppuccin";

    statusLine = {
      preset = "custom";
      leftSegments = ["pi" "vim" "model" "mode" "collab" "stream" "path" "git" "pr" "status" "token_rate"];
      rightSegments = ["session_name"];
      separator = "powerline-thin";
      showHookStatus = false;
      segmentOptions = {
        model.showThinkingLevel = true;
        path = {
          abbreviate = true;
          maxLength = 40;
          stripWorkPrefix = true;
        };
        git = {
          showBranch = true;
          showStaged = true;
          showUnstaged = true;
          showUntracked = true;
        };
      };
    };
  };

  mergeConfig = pkgs.writeShellScript "omp-merge-config" ''
    export PATH=${lib.makeBinPath [pkgs.yq-go pkgs.coreutils pkgs.flock]}:$PATH
    exec ${pkgs.bash}/bin/bash ${./merge-config.sh} "$@"
  '';

  # Keep the credential checks that upstream removed in 9dcf80fe.
  agyCredentialTest = pkgs.fetchurl {
    url = "https://raw.githubusercontent.com/can1357/oh-my-pi/4937a72f293b8989182933a6b7ada818ce94c749/packages/ai/test/antigravity-cli-credentials.test.ts";
    hash = "sha256-XXtCqpD2B3Z+EmPg7ofSSFl8of9qOMqC6fJWJADwd20=";
  };

  system = pkgs.stdenv.hostPlatform.system;
  # 1339920 updated bun.lock without regenerating nix/bun.nix. Fill only its
  # missing cache entries so the sandbox can still install fully offline.
  extraBunDeps = omp.inputs.bun2nix.packages.${system}.bun2nix.fetchBunDeps {
    bunNix = {fetchurl}:
      lib.mapAttrs (spec: hash: let
        parts = builtins.match "(.+)@([^@]+)" spec;
        name = builtins.elemAt parts 0;
        version = builtins.elemAt parts 1;
        basename = lib.last (lib.splitString "/" name);
      in
        fetchurl {
          url = "https://registry.npmjs.org/${name}/-/${basename}-${version}.tgz";
          inherit hash;
        }) {
        "@bufbuild/protobuf@2.17.0" = "sha512-hcPkSz6D7MiTU/5VBBhK+kxaYDoOdQ6yJRFJ3kS8Nydp+VZXfg1vrpABKPNod8bXMufsVCmiUJVIKFzCzta4uw==";
        "@connectrpc/connect-web@2.3.0" = "sha512-JPXOiWaVsj+ZwaXOQjwvhc0ORnkl0a1w36Qyl3j1WTuak6/VYyuWGl1Aq8I60gQfQRjsjLLFGr64tO0sjwstcg==";
        "@connectrpc/connect@2.3.0" = "sha512-rjAn8L9KbAZrkwiB8m1qzDsLs74hkYmwwM2iSWuxTPVOTRm/EZw31smKbQqPU50AXqJC5eKKpEnA6Uf/swQOgQ==";
        "@e2b/dockerfile-utils@0.1.2" = "sha512-05xv2gW5JRlHe/AJK6bpO7ux/+1CQDKT27icQWeH1caqq7YySfQ7NwuN4WHRe5rM2jCJH79fML0JWXTkbn4d6A==";
        "@isaacs/nonrecursive-glob-match@1.1.0" = "sha512-GPm/Dbvk5RLmhRnxXIa7nTpK0xtl4E0wj0MslsuNiJ1FIROU+2+9lgUC/dgF7Ey4QCWhfEsgxilMRMCdHPfDfw==";
        "chalk@5.6.2" = "sha512-7NzBL0rN6fMUW+f7A6Io4h40qQlG+xGmtMxfbnH/K7TAtt8JQWVQK+6g0UXKMeVJoyV5EkkNsErQ8pVD3bLHbA==";
        "compare-versions@6.1.1" = "sha512-4hm4VPpIecmlg59CHXnRDnqGplJFrbLG4aFEl5vl6cK1u76ws3LLvX7ikFnTDl5vo39sjWD6AaDPYodJp/NNHg==";
        "e2b@2.67.1" = "sha512-Ak3/rDA3hVpys+FB+YIzM+szK8ksx6u0ZaHn+IrlNHrVpbhddJ+5A42yKYVS3EIzKx39Uf4BwSgGDtg6lXUsnw==";
        "glob@14.0.7" = "sha512-ob8P0VbyEjcLG2ycNYmzYhZj65kkcN5b7tt5moGhTq3rkXtuU8MB+i0GIzPtLnSHVF2DkK4M+nQRojDvsOGVJw==";
        "lru-cache@11.5.4" = "sha512-B8nJCTi8JuSaDBg0tBdnImV6j5O2CXaqKfdj24ZTCFbyivN8KZ2Z+RL3aHjwJAfLutD9cNnObG4SIgW4gMufiw==";
        "minimatch@11.0.10" = "sha512-L3/cjhQ5E6lft0VCp/2mO3Ic74RnutKy3rz7iGwp/6w1hKcO262g2rbfacFyw6eBig5OdI0nu5PpuA0/WQs9Tw==";
        "openapi-fetch@0.17.0" = "sha512-PsbZR1wAPcG91eEthKhN+Zn92FMHxv+/faECIwjXdxfTODGSGegYv0sc1Olz+HYPvKOuoXfp+0pA2XVt2cI0Ig==";
        "openapi-typescript-helpers@0.1.0" = "sha512-OKTGPthhivLw/fHz6c3OPtg72vi86qaMlqbJuVJ23qOvQ+53uw1n7HdmkJFibloF7QEjDrDkzJiOJuockM/ljw==";
        "path-scurry@3.0.3" = "sha512-Ie3c3F+7WJOUCr0r8V8uEunY5Sj4PGFDoBZvFw7JmHJs/+H5GZK+GsIM8tHMcZy7c27Zj+U1NOcVzqlC7tBJpg==";
        "platform@1.3.6" = "sha512-fnWVljUchTro6RiCFvCXBbNhJc2NijN7oIQxbwsyL0buWJPG85v81ehlHI9fXrJsMNgTofEoWIQeClKpgxFLrg==";
        "tar@7.5.24" = "sha512-to/OxuCk5DeVONcjjODT7aeoRq5NIPPlfPc0tNML+wLlnf6u5BcJz97Uukv3pT3jzorkFhUevylkAiBr+ZmV2w==";
        "undici@8.14.1" = "sha512-mZ8eZekRw1Cv94xAigmXNwZJqvLz8VSt4w61TYkf61twqjTMog818vNzOIbnnuUeyWE5VrKQHG3607WVwRHEGQ==";
      };
  };

  ompUnwrapped = omp.packages.${system}.default.overrideAttrs (old:
    {
      patches = (old.patches or []) ++ [./agy-native-auth.patch ./context-tokens.patch];
      doCheck = true;
      checkPhase = ''
        runHook preCheck
        # Adapt the archived fixture to agy 1.5.16's file storage and directory layout.
        substitute ${agyCredentialTest} packages/ai/test/antigravity-cli-credentials.test.ts \
          --replace-fail '{ SSH_TTY: "omp-agy-file-auth" }' \
            '{ SSH_TTY: "omp-agy-file-auth", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }' \
          --replace-fail 'const appData = args[args.indexOf("--app-data-dir") + 1];' \
            'const appData = path.join(args[args.indexOf("--gemini-dir") + 1], "antigravity-cli");'
        bun test ./packages/ai/test/antigravity-cli-credentials.test.ts \
          ./packages/ai/test/antigravity-cli-login.test.ts \
          ./packages/ai/test/antigravity-cli-host.test.ts
        bun test ./packages/coding-agent/test/ui/status/composer-facts.test.ts \
          ./packages/coding-agent/test/ui/status/native-bar.test.tsx
        runHook postCheck
      '';
    }
    // lib.optionalAttrs ((omp.rev or null) == "13399202cdaf91debacf2ba704be7472c1a0daba") {
      bunDeps = pkgs.symlinkJoin {
        name = "omp-bun-cache";
        paths = [old.bunDeps extraBunDeps];
      };
    });

  # Autoload the pinned completion without starting omp in every shell.
  ompZshCompletion = pkgs.runCommand "omp-zsh-completion" {} ''
    mkdir -p "$out/share/zsh/site-functions"
    export HOME="$(mktemp -d)"
    ${ompUnwrapped}/bin/omp completions zsh > "$out/share/zsh/site-functions/_omp"
  '';
in {
  imports = [omp.homeManagerModules.default ./brief];

  programs.omp = {
    enable = true;
    package = ompUnwrapped;
    settings = policy;
  };

  home = {
    packages = with pkgs; [
      ompZshCompletion
      pyright
      typescript
      typescript-language-server
      tofu-ls
      gopls
      yaml-language-server
    ];

    # Replaces upstream's whole-file copy of `settings` with the merge above.
    activation.ompConfig = lib.mkForce (lib.hm.dag.entryAfter ["writeBoundary"] ''
      run ${mergeConfig} ${yaml.generate "omp-preferences.yml" preferences} \
        ${yaml.generate "omp-policy.yml" policy} "$HOME/.omp/agent/config.yml"
    '');

    # `/mcp` commands atomically replace this pathname, so install a writable
    # copy; runtime server edits are reset on switch.
    activation.ompMcp = lib.hm.dag.entryAfter ["writeBoundary"] ''
      run mkdir -p "$HOME/.omp/agent"
      run install -m 600 ${managed.mcpFile} "$HOME/.omp/agent/mcp.json"
    '';

    file = {
      ".omp/agent/lsp.json".text = builtins.toJSON lsp;
      ".omp/agent/models.yml".source = yaml.generate "omp-models.yml" models;
      ".omp/agent/RULES.md".source = config.lib.file.mkOutOfStoreSymlink "${ompDir}/RULES.md";
      ".omp/agent/google-developer-knowledge.mjs".source =
        config.lib.file.mkOutOfStoreSymlink "${ompDir}/google-developer-knowledge.mjs";
      ".omp/agent/commands/harness-review.md".source =
        config.lib.file.mkOutOfStoreSymlink "${ompDir}/commands/harness-review.md";
      ".omp/agent/commands/long-running.md".source =
        config.lib.file.mkOutOfStoreSymlink "${ompDir}/commands/long-running.md";
      ".omp/agent/agents".source = config.lib.file.mkOutOfStoreSymlink "${ompDir}/agents";
    };
  };
}
