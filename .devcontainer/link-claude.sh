#!/usr/bin/env bash
# Runs in the container each time it STARTS (`postStartCommand`: first creation, or starting a stopped
# container, e.g. after a reboot). Not on `up.sh` against an already running container. The host's ~/.claude is mounted READ-ONLY at
# its host path ($HOST_CLAUDE_DIR): nothing in the container can modify the host's Claude configuration, in
# particular hooks and settings that the host's Claude executes. Claude's config dir in the container is its
# own, writable ~/.claude, which also holds the login (.credentials.json) and ~/.claude.json: log in once per
# container, and recreating it logs you out. This script makes the host configuration available in it:
#   linked  - read-only configuration, symlinked into the read-only mount, so host edits apply live;
#   copied  - configuration Claude rewrites at runtime (settings changes, plugin state), copied so those
#             writes work locally. Merge-only (`cp -u`): a newer container-side file is never overwritten
#             and nothing is deleted, so running sessions are not disturbed. Host edits flow in when newer.
# Everything else (session history, project memory, plans, caches, ...) stays container-local on purpose.
set -euo pipefail
shopt -s nullglob

host="${HOST_CLAUDE_DIR:?HOST_CLAUDE_DIR is not set}"
local_dir="$HOME/.claude"
mkdir -p "$local_dir"

linked=(CLAUDE.md keybindings.json agents commands skills hooks output-styles)
copied=(settings.json plugins)

# Top-level helper scripts the settings refer to, e.g. "$HOME/.claude/statusline-command.sh".
for script in "$host"/*.sh; do linked+=("$(basename "$script")"); done

is_in() { local x="$1"; shift; for e in "$@"; do [ "$e" = "$x" ] && return 0; done; return 1; }

# Entries linked by an earlier version of this script (session data, history, ...) would now point into a
# read-only mount and make Claude's writes fail: drop every link into the host dir that is not in `linked`.
for dest in "$local_dir"/* "$local_dir"/.[!.]*; do
  [ -L "$dest" ] || continue
  case "$(readlink "$dest")" in "$host"/*) ;; *) continue ;; esac
  is_in "$(basename "$dest")" "${linked[@]}" || rm "$dest"
done

for name in "${linked[@]}"; do
  target="$host/$name"
  [ -e "$target" ] || continue
  dest="$local_dir/$name"
  [ "$(readlink "$dest" 2>/dev/null)" = "$target" ] && continue
  # Keep (don't delete) anything the container created before the host had this entry.
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then mv "$dest" "$dest.container-bak.$(date +%s)"; fi
  ln -sfn "$target" "$dest"
done

for name in "${copied[@]}"; do
  target="$host/$name"
  [ -e "$target" ] || continue
  dest="$local_dir/$name"
  [ -L "$dest" ] && rm "$dest" # was a link to the host in an earlier version
  if [ -d "$target" ]; then
    mkdir -p "$dest"
    cp -au "$target"/. "$dest"/
  else
    cp -au "$target" "$dest"
  fi
done

# Dangling links (host entry removed since).
for dest in "$local_dir"/*; do
  [ -L "$dest" ] && [ ! -e "$dest" ] && rm "$dest"
done
exit 0
