# home-manager

Nix flake repo for my local developer environment (shell, Tern terminal, editor, git, and agent tooling).

## Flake outputs

- macOS (nix-darwin + Home Manager): `darwinConfigurations.macbook`
- Linux (Home Manager): `homeConfigurations.linux`

## Setup

### 1) Install Nix

```bash
curl --proto '=https' --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install
```

### 2) If this is a new machine, set up GitHub SSH auth

```bash
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -C "<key description>"
cat ~/.ssh/id_ed25519.pub
# add key to GitHub
```

### 3) Clone this repo

```bash
git clone git@github.com:tomasmota/home-manager.git ~/.config/home-manager
cd ~/.config/home-manager
```

### 4) Apply configuration

- Bootstrap (nothing installed yet)
  - Linux: `nix run home-manager/master -- switch --flake .#linux`
  - macOS: `nix run nix-darwin/master#darwin-rebuild -- switch --flake .#macbook`

- After bootstrap (daily use)
  - Linux: use `hms`
  - macOS: use `nds` for normal sudo authentication (including Touch ID), or
    `ndsh` for a hidden password prompt in the terminal without the Touch ID dialog.
    This choice is explicit because Tern's local and phone clients share the same shell.

### 5) (Optional) Ensure zsh is login shell

```bash
echo ~/.nix-profile/bin/zsh | sudo tee -a /etc/shells
chsh -s $(which zsh)
```

## Validate / build without switching

```bash
nix flake show
nix flake check -L
home-manager build --flake .#linux
darwin-rebuild build --flake .#macbook
```

`nix flake check -L` evaluates the current host without building it and runs Node regression tests, generated Zsh syntax checks, shell helper regressions, formatting and lint; CI adds `--all-systems` to evaluate both hosts while building only Linux checks. Format with `nix fmt`.

## Update dependencies

```bash
nix flake update
```

Azure CLI's compatibility pin lives in `flake.nix`; remove it once its linked upstream blocker is resolved.

For a complete maintenance pass, follow [UPDATES.md](UPDATES.md), including non-flake dependencies and owner-installed applications.

## Local secrets

- Keep local secrets outside the checkout in `~/.config/private/secrets.env`.
- Zsh and the managed Tern daemon source this file if it exists.
- Never commit credentials.

## Oh My Pi (omp)

- omp is the local coding agent on macOS, installed through the pinned `omp`
  flake input. Its native configuration lives in `agents/omp/`, alongside shared
  instructions and public skills discovered through standard `~/.agents/` paths.
  See `agents/omp/README.md`.
- OpenChamber is used through the homelab web UI; nothing is installed locally.

## Optional work git config + signing

```bash
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_work -C "<key description>"
cat ~/.ssh/id_ed25519_work.pub
# add key to work Git host as auth + signing key

mkdir -p ~/dev/work

cat <<'EOF' > ~/dev/work/.gitconfig
[user]
    name = Tomás Mota
    email = <work_email>
    signingkey = ~/.ssh/id_ed25519_work.pub

[core]
    sshCommand = ssh -i ~/.ssh/id_ed25519_work

[gpg "ssh"]
    allowedSignersFile = ~/dev/work/allowed_signers
EOF
```

Work-only agent context lives in the unmanaged `~/dev/work/AGENTS.md`, kept out of this public repo; omp loads it in every session under `~/dev/work`, inside repos too.

## Notes

- Aliases and git includes assume repos usually live under `~/dev/work` and `~/dev/personal`.
- Git reuses recorded conflict resolutions (`rerere`) but leaves them unstaged for review.
- On macOS only (nix-darwin manages the daemon), only root is trusted by the Nix daemon; normal user builds remain allowed, but restricted daemon settings require sudo.
- Tern is the only managed macOS terminal; Home Manager initializes Zsh completion once with a cache per interpreter version.
