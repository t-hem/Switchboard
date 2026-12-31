#!/bin/sh
# Install this machine's coordination block (which machine this is, its SSH peers, how to share
# resources) into the global instructions of every harness installed here.
# See "Fleet agent instructions" in README.md.
#
#   sh scripts/agent-coordination.sh           write it where it is missing
#   sh scripts/agent-coordination.sh --check   only report which files have it
#   ssh user@host 'sh -s' < scripts/agent-coordination.sh     run it on another machine
#
# The text is local to each machine: ~/.switchboard/agent-coordination.md (or the same file in
# SWITCHBOARD_DIR). Copy scripts/agent-coordination.example.md there and edit it.
#
# A file that already contains "# Switchboard coordination" is left alone, so to roll
# out new wording, delete the old block from each file first, then run this again.
set -e
CHECK=; [ "$1" = "--check" ] && CHECK=1
SOURCE="${SWITCHBOARD_DIR:-$HOME/.switchboard}/agent-coordination.md"
if [ ! -f "$SOURCE" ]; then
  echo "$SOURCE is missing: copy scripts/agent-coordination.example.md there and edit it" >&2; exit 1
fi
if [ "$(head -n 1 "$SOURCE")" != "# Switchboard coordination" ]; then
  echo "$SOURCE must start with the line \"# Switchboard coordination\"" >&2; exit 1
fi
if grep -q '<[a-z][a-z -]*>' "$SOURCE"; then
  echo "$SOURCE still has placeholders in <angle brackets>" >&2; exit 1
fi
BLOCK=$(cat "$SOURCE")
put() { # append to $1 unless the block is already there
  f=$1
  if [ -f "$f" ] && grep -q "^# Switchboard coordination" "$f"; then echo "present $f"; return; fi
  if [ -n "$CHECK" ]; then echo "MISSING $f"; return; fi
  if [ -s "$f" ]; then printf '\n%s\n' "$BLOCK" >> "$f"; else printf '%s\n' "$BLOCK" > "$f"; fi
  echo "wrote $f"
}
# Claude Code: ~/.claude/CLAUDE.md holds the block. A second config dir (~/.claude-2 and so on, used
# via CLAUDE_CONFIG_DIR) gets a symlink to it, not a copy: in a session started in ~ that
# account loads its own CLAUDE.md as user instructions *and* ~/.claude/CLAUDE.md as the
# project's .claude/CLAUDE.md, so two copies show the block twice. Claude dedupes a symlink.
[ -d "$HOME/.claude" ] && put "$HOME/.claude/CLAUDE.md"
for dir in "$HOME"/.claude-[0-9]*; do
  [ -d "$dir" ] || continue
  link="$dir/CLAUDE.md"
  if [ -L "$link" ]; then echo "present $link (symlink)"
  elif [ ! -e "$link" ]; then
    if [ -n "$CHECK" ]; then echo "MISSING $link (should be a symlink to ../.claude/CLAUDE.md)"
    else ln -s ../.claude/CLAUDE.md "$link"; echo "linked $link -> ../.claude/CLAUDE.md"; fi
  else echo "WARNING $link is a regular file; make it a symlink to ../.claude/CLAUDE.md (merge any own content into that file first) or sessions started in ~ see the block twice"
  fi
done
if [ -d "$HOME/.codex" ]; then
  if [ -s "$HOME/.codex/AGENTS.override.md" ]; then put "$HOME/.codex/AGENTS.override.md"; else put "$HOME/.codex/AGENTS.md"; fi
fi
[ -d "$HOME/.pi/agent" ] && put "$HOME/.pi/agent/APPEND_SYSTEM.md"
[ -d "$HOME/.vibe" ] && put "$HOME/.vibe/AGENTS.md"
# Gemini CLI or any other harness added later: add its global instruction file here.
exit 0
