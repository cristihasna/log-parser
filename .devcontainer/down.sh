#!/usr/bin/env bash
# Run on the HOST from any worktree: remove the shared container and forget the herdr machine entries that
# up.sh --session saved for it. Worktree checkouts under ~/.herdr/worktrees are left alone.
# Pass -v to also delete its node_modules volume.
set -euo pipefail

cd "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
set -a; . .devcontainer/.env; set +a
label="container-$(basename "$WORKSPACE_DIR")"

# up.sh --session keeps the machine in one catalog per herdr session; remove it from each (other machines in
# those catalogs stay), otherwise herdr windows still open on it show it "reconnecting". `herdr machine remove`
# takes the profile id (first column of the tab-separated list), not the label.
if command -v herdr >/dev/null; then
  for state in "$HOME"/.local/state/herdr-sessions/*/; do
    [ -d "$state" ] || continue
    id="$(XDG_STATE_HOME="$state" herdr machine list | awk -F'\t' -v l="$label" '$2 == l { print $1 }')"
    [ -z "$id" ] || XDG_STATE_HOME="$state" herdr machine remove "$id"
  done
fi
docker compose --env-file .devcontainer/.env -f .devcontainer/docker-compose.yml down "$@"
