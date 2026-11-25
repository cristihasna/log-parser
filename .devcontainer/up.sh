#!/usr/bin/env bash
# Run on the HOST, from the main checkout or any worktree. Starts (or reuses) the repo's shared dev container
# and makes sure the host can SSH into it.
# Usage: up.sh [--session <name>]...
# --session: also show the container in the host herdr session <name> (repeatable). Without it herdr is not
#   touched. Your normal command, `herdr --session <name>`, then shows the container, and sessions you did not
#   name stay clean. This needs the `herdr` shell function from .devcontainer/AGENTS.md ("herdr sessions"),
#   which makes herdr read the session's own machine catalog. <name> is also the name of the herdr session
#   inside the container: sessions with different names get independent workspaces and panes in it.
set -euo pipefail

sessions=()
while [ $# -gt 0 ]; do
  case "$1" in
    --session) sessions+=("${2:?--session needs a name}"); shift ;;
    *) echo "usage: up.sh [--session <herdr-session>]..." >&2; exit 1 ;;
  esac
  shift
done

# One container per repo: always operate on the main checkout, even when invoked from a worktree.
cd "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
command -v devcontainer >/dev/null || { echo "up.sh: 'devcontainer' CLI not found (npm i -g @devcontainers/cli)" >&2; exit 1; }

devcontainer up --workspace-folder .

if ! command -v ssh >/dev/null; then
  echo "Container is up. ssh not found on this machine, so herdr cannot attach."
  echo "Use: devcontainer exec --workspace-folder . <command>   (e.g. claude, zsh)"
  exit 0
fi

# shellcheck disable=SC1091
set -a; . .devcontainer/.env; set +a

# The container copies authorized_keys from the host stash only when it starts, so a key created (or
# changed) while it was already running is missing there. Refresh it; sshd re-reads it on every login.
docker compose --env-file .devcontainer/.env -f .devcontainer/docker-compose.yml \
  exec -T -u root dev install -m644 /host-ssh/authorized_keys /etc/ssh/authorized_keys_node

# First connect also records the host key (accept-new), so herdr's non-interactive connections work.
for _ in $(seq 1 30); do
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -p "$SSH_PORT" node@127.0.0.1 true 2>/dev/null && break
  sleep 1
done
ssh -o BatchMode=yes -p "$SSH_PORT" node@127.0.0.1 true \
  || { echo "up.sh: cannot SSH into the container on port $SSH_PORT (are your public keys in ~/.ssh or ssh-agent?)" >&2; exit 1; }

echo "Container for $WORKSPACE_DIR is up (ssh://node@127.0.0.1:$SSH_PORT)."

[ ${#sessions[@]} -gt 0 ] || exit 0
command -v herdr >/dev/null || { echo "up.sh: herdr not found, so the container was not added to a session" >&2; exit 0; }
label="container-$(basename "$WORKSPACE_DIR")"
for name in "${sessions[@]}"; do
  # One machine catalog per host herdr session (see the shell function in .devcontainer/AGENTS.md).
  state="$HOME/.local/state/herdr-sessions/$name"
  mkdir -p "$state"
  # Idempotent. Also starts the container-side herdr server for session "$name".
  if ! XDG_STATE_HOME="$state" herdr machine list | cut -f2 | grep -qxF "$label"; then
    XDG_STATE_HOME="$state" herdr machine add "ssh://node@127.0.0.1:$SSH_PORT" --label "$label" --remote-session "$name"
  fi
  # herdr 0.9.0 has no flag to aim its CLI at a saved machine: run it inside the container, in session "$name".
  dc_herdr() { ssh -o BatchMode=yes -p "$SSH_PORT" node@127.0.0.1 "HERDR_SESSION=$(printf %q "$name") herdr $(printf '%q ' "$@")"; }
  if ! dc_herdr workspace list | grep -qF "\"label\":\"$label\""; then
    dc_herdr workspace create --cwd "$WORKSPACE_DIR" --label "$label" >/dev/null
  fi
  echo "herdr session '$name' now shows '$label' (container session '$name')."
done
