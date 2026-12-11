#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ACTIVE_FILE="$REPO_ROOT/config/active-skills.txt"
REPO_SKILLS="$REPO_ROOT/skills"
ARCHIVE_ROOT="${ASE_ARCHIVED_SKILLS_DIR:-$HOME/.local/share/ase-archived-skills}"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"

if [ ! -f "$ACTIVE_FILE" ]; then
  echo "Error: missing $ACTIVE_FILE" >&2
  exit 1
fi

mapfile -t ACTIVE_SKILLS < <(grep -v '^[[:space:]]*$' "$ACTIVE_FILE" | sed 's/[[:space:]]*$//')

for skill in "${ACTIVE_SKILLS[@]}"; do
  if [ ! -d "$REPO_SKILLS/$skill" ]; then
    echo "Error: active skill '$skill' not found in $REPO_SKILLS" >&2
    exit 1
  fi
done

MOUNTS=(
  "$HOME/.agents/skills"
  "$HOME/.claude/skills"
  "$HOME/.cursor/skills"
  "$HOME/.gemini/config/skills"
)

mount_label() {
  case "$1" in
    "$HOME/.agents/skills") echo "agents" ;;
    "$HOME/.claude/skills") echo "claude" ;;
    "$HOME/.cursor/skills") echo "cursor" ;;
    "$HOME/.gemini/config/skills") echo "gemini" ;;
    *) basename "$1" ;;
  esac
}

echo "==> Checking for unique skills in global mounts absent from $REPO_SKILLS..."
UNIQUE_FOUND=0
for mount in "${MOUNTS[@]}"; do
  [ -d "$mount" ] || continue
  label="$(mount_label "$mount")"
  for entry in "$mount"/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="$(basename "$entry")"
    if [ ! -d "$REPO_SKILLS/$name" ]; then
      echo "  [unique:$label] $name"
      UNIQUE_FOUND=$((UNIQUE_FOUND + 1))
    fi
  done
done
if [ "$UNIQUE_FOUND" -eq 0 ]; then
  echo "  None (all mount entries exist in $REPO_SKILLS)."
fi

echo "==> Syncing ${#ACTIVE_SKILLS[@]} active skills to global mounts..."
for mount in "${MOUNTS[@]}"; do
  mkdir -p "$mount"
  label="$(mount_label "$mount")"
  archived_count=0

  for entry in "$mount"/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    if [ -L "$entry" ]; then
      rm -f "$entry"
    elif [ -d "$entry" ] || [ -f "$entry" ]; then
      dest_dir="$ARCHIVE_ROOT/$TIMESTAMP/$label"
      mkdir -p "$dest_dir"
      mv "$entry" "$dest_dir/"
      archived_count=$((archived_count + 1))
    fi
  done

  for skill in "${ACTIVE_SKILLS[@]}"; do
    ln -sfn "$REPO_SKILLS/$skill" "$mount/$skill"
  done

  live_count="$(find "$mount" -maxdepth 1 -mindepth 1 | wc -l)"
  echo "  $mount: $live_count active symlinks (archived $archived_count real entries)"
done

echo "Done. Archive root (if any real entries were moved): $ARCHIVE_ROOT/$TIMESTAMP"
