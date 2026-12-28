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
  ...
}: let
  ompDir = "${config.xdg.configHome}/home-manager/agents/omp";
  yaml = pkgs.formats.yaml {};

  # Extensions and MCP servers are declared in managed.nix so tern-omp-status
  # can compare them with the installed files.
  managed = import ./managed.nix {inherit pkgs;};

  lsp = let
    # omp replaces marker lists wholesale. Keep project markers alongside
    # source globs so loose files and nested source trees activate on demand.
    withSources = markers: fileTypes: {
      inherit fileTypes;
      rootMarkers = markers ++ map (ext: "*${ext}") fileTypes;
    };
    typescript =
      withSources ["package.json" "tsconfig.json" "jsconfig.json"]
      [".ts" ".tsx" ".js" ".jsx" ".mjs" ".cjs" ".mts" ".cts"];
  in {
    servers = {
      pyright =
        withSources ["pyproject.toml" "pyrightconfig.json" "setup.py" "setup.cfg" "requirements.txt" "Pipfile"]
        [".py" ".pyi"];
      # omp selects exactly one based on the project's resolved tsc.
      typescript-native = typescript;
      typescript-language-server = typescript;
      terraformls =
        withSources [".terraform" "terraform.tfstate"] [".tf" ".tfvars" ".tofu"]
        // {
          command = "tofu-ls";
          languageId = "terraform";
        };
      gopls.rootMarkers = ["go.mod" "go.work" "go.sum" "*.go"];
      yamlls = withSources [".git"] [".yaml" ".yml"];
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

  # The first completion in each shell replaces this autoload with omp's
  # own function. Neither the Nix build nor shell startup needs the binary.
  ompZshCompletion = pkgs.writeTextDir "share/zsh/site-functions/_omp" ''
    #compdef omp
    local completion
    completion=$(command omp completions zsh) || return 1
    eval "$completion" || return 1
    _omp "$@"
  '';
in {
  imports = [./brief];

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

    activation.ompConfig = lib.hm.dag.entryAfter ["writeBoundary"] ''
      run ${mergeConfig} ${yaml.generate "omp-preferences.yml" preferences} \
        ${yaml.generate "omp-policy.yml" policy} "$HOME/.omp/agent/config.yml"
    '';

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
