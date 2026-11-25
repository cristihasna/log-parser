#!/usr/bin/env bash
set -euo pipefail

# The node_modules named volume is created root-owned.
sudo chown node:node node_modules
npm ci

# Reuse the host's zsh look-and-feel when host-prepare.sh found one; otherwise stay on bash.
# The base image ships its own ~/.oh-my-zsh directory; remove it first, or `ln` would create the link
# inside it and the host's themes and plugins would never load.
stash=/home/node/.host-shell
if [ -f "$stash/zshrc" ]; then
  ln -sfn "$stash/zshrc" ~/.zshrc
  if [ -d "$stash/oh-my-zsh" ]; then
    [ -L ~/.oh-my-zsh ] || rm -rf ~/.oh-my-zsh
    ln -sfn "$stash/oh-my-zsh" ~/.oh-my-zsh
  fi
  sudo chsh -s "$(command -v zsh)" node
fi

# Pushing over HTTPS: the host's credential helper (macOS Keychain) is not available here. Credentials
# entered on the first push are stored in the container only (~/.git-credentials), so like the Claude
# login they last until the container is recreated.
git config --global credential.helper store

# herdr's server runs in this container and creates worktrees; keep them on the mounted, host-visible path
# (the default, ~/.herdr/worktrees, would be inside the container's home and vanish with it).
mkdir -p ~/.config/herdr
if [ ! -f ~/.config/herdr/config.toml ]; then
  printf '[worktrees]\ndirectory = "%s"\n' "$WORKTREES_DIR" > ~/.config/herdr/config.toml
elif ! grep -q '^\[worktrees\]' ~/.config/herdr/config.toml; then
  printf '\n[worktrees]\ndirectory = "%s"\n' "$WORKTREES_DIR" >> ~/.config/herdr/config.toml
fi
