#!/usr/bin/env bash
# Install/refresh the Claude Code delegation infrastructure into ~/.claude.
# Idempotent — safe to re-run after every git pull of this repo.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"

# Fail fast before mutating $HOME if a runnable `node` is missing from PATH (common
# over non-interactive SSH on macOS/Linux where Homebrew or version managers like
# nvm/fnm/volta/mise/asdf are only loaded by interactive shell profiles).
has_runnable_node() {
  command -v node >/dev/null 2>&1 && node --version >/dev/null 2>&1
}
is_runnable_node_dir() {
  local dir="$1"
  [ -n "$dir" ] && [ -f "$dir/node" ] && [ -x "$dir/node" ] && "$dir/node" --version >/dev/null 2>&1
}
prepend_node_dir() {
  PATH="$1:$PATH"
  export PATH
}
# Compare two semver directory names (`v<maj>.<min>.<pat>[-pre]`). Returns 0 if $1 > $2.
# Written in pure bash (compatible with macOS bash 3.2) so minimal SSH PATHs work cleanly.
semver_gt() {
  local a="$1" b="$2"
  local ver_re='^v([0-9]+)\.([0-9]+)\.([0-9]+)(-.*)?$'
  local a_maj a_min a_pat a_stable b_maj b_min b_pat b_stable
  [[ "$a" =~ $ver_re ]] || return 1
  a_maj=$((10#${BASH_REMATCH[1]}))
  a_min=$((10#${BASH_REMATCH[2]}))
  a_pat=$((10#${BASH_REMATCH[3]}))
  a_stable=1
  if [ -n "${BASH_REMATCH[4]:-}" ]; then a_stable=0; fi
  if [ -z "$b" ]; then
    return 0
  fi
  [[ "$b" =~ $ver_re ]] || return 0
  b_maj=$((10#${BASH_REMATCH[1]}))
  b_min=$((10#${BASH_REMATCH[2]}))
  b_pat=$((10#${BASH_REMATCH[3]}))
  b_stable=1
  if [ -n "${BASH_REMATCH[4]:-}" ]; then b_stable=0; fi
  if [ "$a_maj" -ne "$b_maj" ]; then [ "$a_maj" -gt "$b_maj" ]; return; fi
  if [ "$a_min" -ne "$b_min" ]; then [ "$a_min" -gt "$b_min" ]; return; fi
  if [ "$a_pat" -ne "$b_pat" ]; then [ "$a_pat" -gt "$b_pat" ]; return; fi
  [ "$a_stable" -gt "$b_stable" ]
}
# Pick the highest-semver runnable node under <root>/<ver>/<bin_subpath>, optionally
# constrained to versions matching <prefix> (exact match or `<prefix>.*`).
probe_versioned_node_root() {
  local root="$1" bin_subpath="$2" prefix="${3:-}"
  [ -d "$root" ] || return 1
  local best_dir="" best_ver="" entry ver cand
  for entry in "$root"/v*; do
    [ -d "$entry" ] || continue
    ver="${entry##*/}"
    if [ -n "$prefix" ] && [ "$ver" != "$prefix" ] && [[ "$ver" != "$prefix".* ]]; then
      continue
    fi
    cand="$entry/$bin_subpath"
    if is_runnable_node_dir "$cand"; then
      if semver_gt "$ver" "$best_ver"; then
        best_ver="$ver"
        best_dir="$cand"
      fi
    fi
  done
  if [ -n "$best_dir" ]; then
    prepend_node_dir "$best_dir"
    return 0
  fi
  return 1
}
probe_nvm_node() {
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  local versions_root="$nvm_dir/versions/node"
  [ -d "$versions_root" ] || return 1

  # 1. Try resolving $nvm_dir/alias/default without sourcing nvm.sh (up to 5 hops).
  local alias_re='^v?[0-9]+(\.[0-9]+){0,2}(-[A-Za-z0-9._-]+)?$'
  local alias_target="" alias_file="$nvm_dir/alias/default" hop=0 line=""
  while [ "$hop" -lt 5 ] && [ -f "$alias_file" ] && [ -r "$alias_file" ] && [ ! -L "$alias_file" ]; do
    line=""
    { IFS= read -r line < "$alias_file"; } 2>/dev/null || [ -n "$line" ] || break
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -n "$line" ] || break
    case "$line" in
      /*|*..*|*[[:space:]]*) alias_target=""; break ;;
    esac
    alias_target="$line"
    if [[ "$alias_target" =~ $alias_re ]]; then
      break
    fi
    alias_file="$nvm_dir/alias/$alias_target"
    hop=$((hop + 1))
  done
  if [[ "$alias_target" =~ $alias_re ]]; then
    local norm="v${alias_target#v}"
    if probe_versioned_node_root "$versions_root" "bin" "$norm"; then
      return 0
    fi
  fi

  # 2. Fallback: pick the highest-semver runnable version installed under nvm.
  probe_versioned_node_root "$versions_root" "bin"
}
probe_node_path() {
  local candidate fnm_root
  if [ -z "${AGENT_KIT_NO_SYSTEM_NODE_PROBE:-}" ]; then
    for candidate in /opt/homebrew/bin /usr/local/bin; do
      if is_runnable_node_dir "$candidate"; then
        prepend_node_dir "$candidate"
        return 0
      fi
    done
  fi
  for candidate in \
    "${VOLTA_HOME:-$HOME/.volta}/bin" \
    "${MISE_DATA_DIR:-$HOME/.local/share/mise}/shims" \
    "${ASDF_DATA_DIR:-$HOME/.asdf}/shims" \
    "${FNM_DIR:-$HOME/.local/share/fnm}/aliases/default/bin" \
    "$HOME/Library/Application Support/fnm/aliases/default/bin" \
    "$HOME/.fnm/aliases/default/bin"; do
    if is_runnable_node_dir "$candidate"; then
      prepend_node_dir "$candidate"
      return 0
    fi
  done
  if probe_nvm_node; then
    return 0
  fi
  for fnm_root in \
    "${FNM_DIR:-$HOME/.local/share/fnm}/node-versions" \
    "$HOME/Library/Application Support/fnm/node-versions" \
    "$HOME/.fnm/node-versions"; do
    if probe_versioned_node_root "$fnm_root" "installation/bin"; then
      return 0
    fi
  done
  return 1
}
if ! has_runnable_node && [ -z "${AGENT_KIT_NO_PATH_PROBE:-}" ]; then
  probe_node_path || true
fi
if ! has_runnable_node; then
  echo "install: FAILED — node not found on PATH (over non-interactive SSH, run in a login shell or add node to PATH)." >&2
  exit 1
fi

# Marker claiming a workflow file as installer-owned. See the workflows/ block below.
WF_MARKER="^// (agent-kit|claude-infra)-owned"   # the old name still counts, so files installed before the rename are updated

mkdir -p "$HOME/.claude/agents" "$HOME/.claude/hooks" "$HOME/.claude/commands" \
         "$HOME/.claude/rules" "$HOME/.claude/scripts" "$HOME/.claude/workflows" \
         "$HOME/.claude/charters" "$HOME/.claude/packs"
cp "$DIR"/agents/*.md "$HOME/.claude/agents/"
cp "$DIR"/charters/*.md "$HOME/.claude/charters/"
cp "$DIR"/packs/*.md "$HOME/.claude/packs/"
cp "$DIR"/hooks/* "$HOME/.claude/hooks/"
cp "$DIR"/commands/*.md "$HOME/.claude/commands/"
# scripts/ holds executables the doctrine tells you to RUN (as opposed to hooks,
# which the harness runs for you). They have to land wherever the doctrine that
# references them lands, or a charter points at a file that isn't there.
find "$DIR/scripts" -maxdepth 1 -type f -exec cp {} "$HOME/.claude/scripts/" \;
chmod +x "$HOME"/.claude/scripts/* 2>/dev/null || true

# Board SDK runtime: install pinned @vercel/board into ~/.claude/lib/board when the
# lockfile changes (skipped when AGENT_KIT_SKIP_NPM=1, e.g. scratch HOME tests).
if [ -f "$DIR/scripts/board-runtime/package.json" ]; then
  BOARD_LIB="$HOME/.claude/lib/board"
  mkdir -p "$BOARD_LIB"
  cp -f "$DIR/scripts/board-runtime/package.json" "$BOARD_LIB/package.json"
  cp -f "$DIR/scripts/board-runtime/package-lock.json" "$BOARD_LIB/package-lock.json"
  if [ -z "${AGENT_KIT_SKIP_NPM:-}" ]; then
    want_hash="$(shasum -a 256 "$BOARD_LIB/package-lock.json" | awk '{print $1}')"
    have_hash="$(cat "$BOARD_LIB/.lock.sha256" 2>/dev/null || true)"
    if [ "$want_hash" != "$have_hash" ] || [ ! -d "$BOARD_LIB/node_modules/@vercel/board" ]; then
      if command -v npm >/dev/null 2>&1; then
        echo "installing @vercel/board runtime into ~/.claude/lib/board..."
        if (cd "$BOARD_LIB" && npm ci --omit=dev --no-audit --no-fund --silent); then
          printf '%s\n' "$want_hash" > "$BOARD_LIB/.lock.sha256"
        else
          echo "  ! npm ci failed for ~/.claude/lib/board (offline?); run 'cd ~/.claude/lib/board && npm ci --omit=dev' when online."
        fi
      else
        echo "  ! npm not found on PATH; ~/.claude/lib/board was not installed (board.mjs needs @vercel/board)."
      fi
    fi
  fi
fi

# workflows/ holds dynamic-workflow scripts the harness DISCOVERS by name and runs
# itself — no chmod, it reads them rather than executing them.
#
# Unlike hooks/ and scripts/, which this repo owns outright, ~/.claude/workflows/ is
# SHARED GROUND: it is a general Claude Code directory an operator may already have
# populated by hand. A same-name collision there is not ours to resolve by
# overwriting. So we claim only files carrying WF_MARKER and leave anything else
# exactly as found — the same ownership split that keeps agent BODIES repo-owned.
for f in "$DIR"/workflows/*.js; do
  [ -f "$f" ] || continue
  name="$(basename "$f")"
  dest="$HOME/.claude/workflows/$name"
  if [ -f "$dest" ] && ! head -n 1 "$dest" | grep -Eq "$WF_MARKER"; then
    echo "  ! $name already exists in ~/.claude/workflows and is not agent-kit-owned"
    echo "    — left untouched. Delete it to accept the agent-kit version."
    continue
  fi
  cp "$f" "$dest"
done
echo "agents, hooks, commands, scripts, workflows copied to ~/.claude"

# Retire artifacts deleted upstream, per settings/retired.md. Copying is not enough:
# a file removed from this repo stays on every machine that installed it before the
# removal, and in the hook case it stays wired in settings.json and fails at every
# session start. merge-hook.mjs (below) strips the matching settings entries.
#
# Driven by the manifest rather than "delete anything not in the repo" — the latter
# would remove the operator's own agents, hooks, and commands from ~/.claude.
#
# Ownership applies to DELETION too, not just to writing. The copy loop above
# refuses to overwrite an unmarked workflow because ~/.claude/workflows/ is shared
# ground — but retirement deletes by path, so without this the same unmarked file
# the copy loop protects would be removed outright the moment a workflows/ entry
# lands in the manifest. Retiring our own file must never take an operator's file
# that merely shares its name.
while IFS= read -r rel; do
  case "$rel" in ""|"<!--"*|*"-->"|" "*) continue ;; esac
  target="$HOME/.claude/$rel"
  if [ -f "$target" ]; then
    case "$rel" in
      workflows/*)
        if ! head -n 1 "$target" | grep -Eq "$WF_MARKER"; then
          echo "  ! .claude/$rel is listed for retirement but is not agent-kit-owned"
          echo "    — left untouched. Delete it yourself if you no longer want it."
          continue
        fi
        ;;
    esac
    rm -f "$target"
    echo "retired: .claude/$rel"
  fi
done < "$DIR/settings/retired.md"

node "$DIR/settings/merge-hook.mjs"
node "$DIR/settings/merge-runtime-hooks.mjs"

# Doctrine lives in an installer-OWNED rules file, overwritten wholesale every
# run. ~/.claude/rules/*.md is auto-loaded at user scope, so this needs no entry
# in CLAUDE.md and no marker parsing inside it.
#
# It used to be appended into ~/.claude/CLAUDE.md behind a "heading already
# present?" guard, which made every update after the first a silent no-op — the
# doctrine on an installed machine could never change again. That is the bug
# this replaces; do not reintroduce a conditional here.
cp -f "$DIR/settings/coordination-rule.md" "$HOME/.claude/rules/agent-kit-coordination.md"
echo "rule written to ~/.claude/rules/agent-kit-coordination.md"
cp -f "$DIR/settings/preferences.md" "$HOME/.claude/rules/agent-kit-preferences.md"
echo "preferences written to ~/.claude/rules/agent-kit-preferences.md"

# Non-Claude interactive CLIs (Antigravity `agy` and Grok Build `grok`) auto-load
# global rules from ~/.gemini/config/rules/*.md and ~/.grok/rules/*.md. Write
# installer-owned drop-in files without touching the operator's GEMINI.md or AGENTS.md.
install_rule_file() {
  local src="$1"
  local dest="$2"
  local label="$3"
  local parent cur rel part
  parent="$(dirname "$dest")"
  # Refuse to follow symlinked parent directories under $HOME.
  case "$parent" in
    "$HOME"/*)
      rel="${parent#"$HOME"/}"
      cur="$HOME"
      IFS='/' read -r -a parts <<< "$rel"
      for part in "${parts[@]}"; do
        [ -n "$part" ] || continue
        cur="$cur/$part"
        if [ -L "$cur" ] || { [ -e "$cur" ] && [ ! -d "$cur" ]; }; then
          echo "  ! $label parent ($cur) is a symlink or non-directory — left untouched."
          return 0
        fi
      done
      ;;
  esac
  mkdir -p "$parent"
  if [ -L "$dest" ] || { [ -e "$dest" ] && [ ! -f "$dest" ]; }; then
    echo "  ! $label is a symlink or non-regular file — left untouched."
    return 0
  fi
  local tmp
  tmp="$(mktemp "$parent/.agent-kit-rule.XXXXXX")"
  cp "$src" "$tmp"
  mv -f "$tmp" "$dest"
  echo "rule written to $label"
}
install_rule_file "$DIR/settings/runtime-board-rule.md" "$HOME/.gemini/config/rules/agent-kit-board.md" "~/.gemini/config/rules/agent-kit-board.md"
install_rule_file "$DIR/settings/runtime-board-rule.md" "$HOME/.grok/rules/agent-kit-board.md" "~/.grok/rules/agent-kit-board.md"

# Legacy installs: warn, never migrate. The old section has no reliable end
# boundary — on a real machine it is followed by the operator's own preferences
# with no intervening "## " heading, so a "replace to the next heading" migration
# would eat them. The operator deletes it by hand; we only make sure they know.
if grep -q "^## Delegation & session modes" "$HOME/.claude/CLAUDE.md" 2>/dev/null; then
  cat <<'WARN'

  ! ~/.claude/CLAUDE.md still contains a legacy "## Delegation & session modes"
    section. The rule now ships as ~/.claude/rules/agent-kit-coordination.md,
    so that section is a stale second copy and will be loaded alongside it.
    Delete it by hand — this installer will not touch your CLAUDE.md.

WARN
fi

# Post-install sanity: did the copy actually land, and is settings.json still valid?
for f in "$HOME/.claude/hooks/git-destruction-guard.mjs" \
         "$HOME/.claude/hooks/after-compaction.mjs" \
         "$HOME/.claude/hooks/board-reminder.mjs" \
         "$HOME/.claude/hooks/runtime-session-start.mjs" \
         "$HOME/.claude/hooks/runtime-session-end.mjs" \
         "$HOME/.claude/scripts/board.mjs" \
         "$HOME/.claude/scripts/board.py" \
         "$HOME/.claude/scripts/machine-registry.mjs" \
         "$HOME/.claude/scripts/seat-launch.mjs" \
         "$HOME/.claude/rules/agent-kit-coordination.md" \
         "$HOME/.claude/rules/agent-kit-preferences.md"; do
  [ -f "$f" ] || { echo "install: FAILED — $f missing after copy"; exit 1; }
done
node -e "JSON.parse(require('fs').readFileSync(process.env.HOME+'/.claude/settings.json'));console.log('settings.json valid')"

# Install one-word seat launchers (`cos` and `seat`) into ~/.local/bin.
# Shared ground — like ~/.claude/workflows/, never overwrite a symlink, directory,
# or regular file that does not carry the exact `# agent-kit-owned` marker on line 2.
# Writes via a sibling temp file + atomic mv so hard links cannot be overwritten.
BIN_DIR="$HOME/.local/bin"
mkdir -p "$BIN_DIR"
INSTALLED_SHIMS=()
install_shim() {
  local cmd="$1"
  local body="$2"
  local dest="$BIN_DIR/$cmd"
  if [ -L "$dest" ] || { [ -e "$dest" ] && [ ! -f "$dest" ]; }; then
    echo "  ! $cmd in ~/.local/bin is a symlink or non-regular file — left untouched."
    return 0
  fi
  if [ -f "$dest" ] && [ "$(sed -n '2p' "$dest")" != "# agent-kit-owned" ]; then
    echo "  ! $cmd already exists in ~/.local/bin and is not agent-kit-owned — left untouched."
    return 0
  fi
  local tmp
  tmp="$(mktemp "$BIN_DIR/.${cmd}.XXXXXX")"
  printf '%s\n' "$body" > "$tmp"
  chmod +x "$tmp"
  mv -f "$tmp" "$dest"
  INSTALLED_SHIMS+=("$cmd")
}
install_shim "cos" '#!/usr/bin/env bash
# agent-kit-owned
exec node "$HOME/.claude/scripts/seat-launch.mjs" cos "$@"'
install_shim "seat" '#!/usr/bin/env bash
# agent-kit-owned
exec node "$HOME/.claude/scripts/seat-launch.mjs" "$@"'
if [ "${#INSTALLED_SHIMS[@]}" -gt 0 ]; then
  echo "seat launchers installed to ~/.local/bin (${INSTALLED_SHIMS[*]})"
fi
if [ -z "${AGENT_KIT_SKIP_VERIFY:-}" ]; then
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) ;;
    *)
      echo "  ! ~/.local/bin is not on PATH; add: export PATH=\"\$HOME/.local/bin:\$PATH\""
      ;;
  esac
fi

# Behavior is verified by the suite, against the source tree. Skipped when the
# suite is what invoked us — verify.sh runs install.sh against scratch HOMEs, and
# without this guard that would recurse.
if [ -z "${AGENT_KIT_SKIP_VERIFY:-}" ]; then
  echo
  bash "$DIR/verify.sh"
fi

echo
echo "Done. Restart Claude Code sessions to pick up the agent types and commands."
echo "Re-run this after every git pull: it also retires what upstream removed."
