#!/usr/bin/env bash
# Runs on the HOST before the container starts. Writes .devcontainer/.env for docker-compose.yml and
# makes sure every bind-mount source exists, so a workstation without Claude or zsh config still starts.
set -euo pipefail

workspace="$(git rev-parse --show-toplevel)"
git_common="$(git rev-parse --path-format=absolute --git-common-dir)"

# One container per repo, opened on the MAIN checkout. Other worktrees are created from inside it
# (herdr or git) under WORKTREES_DIR, which is mounted at the same path on host and container.
if [ "$(git rev-parse --path-format=absolute --git-dir)" != "$git_common" ]; then
  echo "host-prepare: this is a linked worktree. The dev container is shared by all worktrees: run it from the main checkout, $(dirname "$git_common")" >&2
  exit 1
fi
# Same default as herdr's own worktrees.directory, so host- and container-created worktrees share a root.
worktrees_dir="$HOME/.herdr/worktrees"
# Layout herdr uses: <worktrees dir>/<repo>/<branch slug>. Only this repo's folder is mounted.
worktrees_repo_dir="$worktrees_dir/$(basename "$workspace")"
mkdir -p "$worktrees_repo_dir"
# Bind-mount source for the read-only hooks mount (docker-compose.yml); absent in some fresh clones.
mkdir -p "$git_common/hooks"
claude_dir="$HOME/.claude"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/log-parser-devcontainer"
stash="$cache/shell"
ssh_stash="$cache/ssh"

# Empty on a machine that has never run Claude Code; the container then just starts with a fresh config.
mkdir -p "$claude_dir" "$stash" "$ssh_stash"

# SSH access for the host's herdr: one stable host key for every worktree container, and the host
# user's own public keys (files plus whatever ssh-agent holds) as the only authorized keys.
[ -f "$ssh_stash/ssh_host_ed25519_key" ] || ssh-keygen -q -t ed25519 -N '' -C devcontainer -f "$ssh_stash/ssh_host_ed25519_key"
{ cat "$HOME"/.ssh/*.pub 2>/dev/null || true; ssh-add -L 2>/dev/null | grep -E '^(ssh|ecdsa|sk-)' || true; } | sort -u > "$ssh_stash/authorized_keys"
# Only worth a warning where herdr is used.
[ -s "$ssh_stash/authorized_keys" ] || ! command -v herdr >/dev/null || echo "host-prepare: no SSH public keys found in ~/.ssh or ssh-agent; herdr cannot attach to this container" >&2

# Stable per-clone SSH port in 20000-39999. A clash with another listener is unlikely; if it
# happens, `docker compose up` fails with "port is already allocated".
ssh_port=$((20000 + $(printf %s "$workspace" | cksum | cut -d' ' -f1) % 20000))

# Snapshot the zsh look-and-feel if the host has it; otherwise leave the stash empty.
if [ -f "$HOME/.zshrc" ]; then cp "$HOME/.zshrc" "$stash/zshrc"; else rm -f "$stash/zshrc"; fi
if [ -d "$HOME/.oh-my-zsh" ]; then
  mkdir -p "$stash/oh-my-zsh"
  if command -v rsync >/dev/null; then
    rsync -a --delete --exclude .git "$HOME/.oh-my-zsh/" "$stash/oh-my-zsh/"
  else
    rm -rf "$stash/oh-my-zsh" && cp -R "$HOME/.oh-my-zsh" "$stash/oh-my-zsh" && rm -rf "$stash/oh-my-zsh/.git"
  fi
else
  rm -rf "$stash/oh-my-zsh"
fi

# Effective identity for this repo (repo-local config, else global); see git-identity.sh.
git_name="$(git config user.name || true)"
git_email="$(git config user.email || true)"

# The compose project name is fixed in docker-compose.yml (`name:`), not set here.
cat > "$workspace/.devcontainer/.env" <<ENV
WORKSPACE_DIR=$workspace
WORKTREES_DIR=$worktrees_dir
WORKTREES_REPO_DIR=$worktrees_repo_dir
CLAUDE_DIR=$claude_dir
SHELL_STASH=$stash
SSH_STASH=$ssh_stash
SSH_PORT=$ssh_port
ENV

# Kept out of .env on purpose: up.sh and down.sh `source` .env, and a name with a space
# ("First Last") is not valid unquoted shell. Compose reads this one through `env_file`, which takes the
# value verbatim and is never sourced by a shell.
cat > "$workspace/.devcontainer/git.env" <<ENV
GIT_USER_NAME=$git_name
GIT_USER_EMAIL=$git_email
ENV
