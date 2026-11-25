#!/usr/bin/env bash
# Runs in the container on every start. VS Code copies the host ~/.gitconfig into the container, but
# up.sh and herdr's SSH sessions don't, so commits would fail without an identity. host-prepare.sh passes
# the host's effective identity for this repo; it becomes the container's global default (a repo-local
# identity in the shared .git/config still wins).
set -euo pipefail

[ -n "${GIT_USER_NAME:-}" ] && git config --global user.name "$GIT_USER_NAME"
[ -n "${GIT_USER_EMAIL:-}" ] && git config --global user.email "$GIT_USER_EMAIL"
exit 0
