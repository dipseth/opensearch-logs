#!/usr/bin/env bash
#
# Dev setup for the opensearch-logs skill.
#
# Creates a symlink so Claude Code discovers this skill globally:
#   ~/.claude/skills/opensearch-logs → <repo>/.claude/skills/opensearch-logs
#
# Also installs dependencies and builds the TypeScript.
#
# Usage:
#   ./setup-dev.sh          # symlink + install + build
#   ./setup-dev.sh --remove # remove the symlink

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SKILL_DIR="$(dirname "$SCRIPT_DIR")"                    # .claude/skills/opensearch-logs
LINK_TARGET="$HOME/.claude/skills/opensearch-logs"

# ── Remove mode ────────────────────────────────────────────────────────

if [[ "${1:-}" == "--remove" ]]; then
  if [[ -L "$LINK_TARGET" ]]; then
    rm "$LINK_TARGET"
    echo "Removed symlink: $LINK_TARGET"
  else
    echo "No symlink found at $LINK_TARGET"
  fi
  exit 0
fi

# ── Symlink ────────────────────────────────────────────────────────────

mkdir -p "$HOME/.claude/skills"

if [[ -L "$LINK_TARGET" ]]; then
  existing="$(readlink "$LINK_TARGET")"
  if [[ "$existing" == "$SKILL_DIR" ]]; then
    echo "Symlink already exists: $LINK_TARGET → $SKILL_DIR"
  else
    echo "Symlink exists but points elsewhere: $existing"
    echo "Remove it first: $0 --remove"
    exit 1
  fi
elif [[ -e "$LINK_TARGET" ]]; then
  echo "ERROR: $LINK_TARGET exists and is not a symlink. Remove it manually."
  exit 1
else
  ln -s "$SKILL_DIR" "$LINK_TARGET"
  echo "Created symlink: $LINK_TARGET → $SKILL_DIR"
fi

# ── Install + build ───────────────────────────────────────────────────

echo ""
echo "Installing dependencies..."
cd "$SCRIPT_DIR"
pnpm install

echo ""
echo "Building..."
pnpm build

echo ""
echo "Running tests..."
pnpm test

echo ""
echo "Done. The skill is now available as /opensearch-logs in any Claude Code session."
echo ""
echo "To set up credentials, copy and fill in:"
echo "  cp $SCRIPT_DIR/.env.example $SCRIPT_DIR/.env"
