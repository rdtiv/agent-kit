#!/usr/bin/env bash
# agent-kit regression suite.
#
# Run directly (`./verify.sh`) or via ./install.sh, which calls it after copying.
# Everything runs against scratch copies — this suite never writes to $HOME, to
# the repo it is run from, or to any downstream repo.
#
# Why the fixtures can live inline here: git-destruction-guard inspects the Bash
# *command text* of the calling tool call. Invoking this file as `bash verify.sh`
# means the command text is just that, so fixtures containing destructive git are
# never seen by the guard. Inlining the same fixtures directly into a tool call
# gets the call denied. Keep them here.
set -uo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
fail=0
section() { printf '\n=== %s ===\n' "$1"; }
passes=0
ok()  { echo "  PASS  $1"; passes=$((passes + 1)); }
bad() { echo "  FAIL  $1"; fail=$((fail + 1)); }

SCRATCH="$(mktemp -d)"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
trap 'rm -rf "$SCRATCH"' EXIT

# ---------------------------------------------------------------------------
section "syntax"
for f in "$DIR"/hooks/*.mjs "$DIR"/settings/*.mjs "$DIR"/scripts/*.mjs "$DIR"/tests/*.mjs "$DIR"/build-setup-prompt.mjs; do
  [ -f "$f" ] || continue
  if node --check "$f" > "$SCRATCH/syn.log" 2>&1; then
    ok "node --check $(basename "$f")"
  else
    bad "node --check $(basename "$f") — $(cat "$SCRATCH/syn.log")"
  fi
done
if bash -n "$DIR/install.sh" 2>/dev/null; then ok "bash -n install.sh"; else bad "bash -n install.sh"; fi
[ -f "$DIR/sync-repo.sh" ] && { bash -n "$DIR/sync-repo.sh" 2>/dev/null && ok "bash -n sync-repo.sh" || bad "bash -n sync-repo.sh"; }

# ---------------------------------------------------------------------------
GG="$DIR/hooks/git-destruction-guard.mjs"
gg() { # $1=label $2=expect $3=cwd $4=command
  local json out
  json=$(node -e 'process.stdout.write(JSON.stringify({tool_name:"Bash",cwd:process.argv[1],tool_input:{command:process.argv[2]}}))' "$3" "$4")
  out=$(printf '%s' "$json" | node "$GG"); rc=$?
  if [ $rc -ne 0 ]; then bad "$1 (node exit $rc)"; return; fi
  case "$2:$out" in
    deny:*'"deny"'*) ok "$1" ;;
    allow:)          ok "$1" ;;
    *)               bad "$1 — expected $2, got: ${out:-<silent>}" ;;
  esac
}

section "git-destruction-guard"
R=/repo; W=/repo/.claude/worktrees/wt-x
gg "deny  clean --force -d"          deny  "$R" 'git clean --force -d'
gg "deny  clean -fd"                 deny  "$R" 'git clean -fd'
gg "deny  reset --hard"              deny  "$R" 'git reset --hard HEAD'
gg "deny  checkout ."                deny  "$R" 'git checkout .'
gg "deny  checkout <ref> -- path"    deny  "$R" 'git checkout main -- src/a.ts'
gg "deny  checkout -f"               deny  "$R" 'git checkout -f main'
gg "deny  stash drop"                deny  "$R" 'git stash drop'
gg "deny  stash clear"               deny  "$R" 'git stash clear'
gg "deny  restore (worktree)"        deny  "$R" 'git restore a.ts'
gg "deny  restore -W with -S"        deny  "$R" 'git restore -S -W a.ts'
gg "allow clean -fd in worktree"     allow "$W" 'git clean -fd'
gg "allow -C worktree reset --hard"  allow "$R" "git -C $W reset --hard"
gg "allow /tmp scratch"              allow "/tmp/x" 'git reset --hard'
gg "allow restore --staged only"     allow "$R" 'git restore --staged a.ts'
gg "allow status"                    allow "$R" 'git status'
gg "allow log"                       allow "$R" 'git log --oneline -5'
gg "allow destructive-in-a-string"   allow "$R" 'echo "git reset --hard"'
gg "allow non-git"                   allow "$R" 'rm -rf build'
gg "allow status on restore.py path" allow "$R" 'git status src/restore.py'
gg "allow clean -ndf dry-run"        allow "$R" 'git clean -ndf'
gg "allow cd worktree && reset"      allow "$R" "cd $W && git reset --hard"
gg "deny  cd worktree then main"     deny  "$R" "cd $W && cd $R && git reset --hard"
gg "deny  cd worktree || reset"      deny  "$R" "cd $W || git reset --hard"
gg "deny  cd worktree ; reset"       deny  "$R" "cd $W; git reset --hard"
gg "deny  cd worktree newline reset" deny  "$R" $'cd /tmp/gone\ngit reset --hard'
gg "deny  cd main && false || reset" deny  "$W" "cd $R && false || git reset --hard"
gg "deny  cd worktree & reset"       deny  "$R" "cd $W & git reset --hard"
gg "deny  true || cd worktree && rst" deny "$R" "true || cd $W && git reset --hard"
gg "deny  subshell cd then reset"    deny  "$R" "(cd $W) && git reset --hard"
gg "deny  cmd subst inside cd"       deny  "$R" 'cd "$(git reset --hard)"'
gg "deny  if-branch cd then reset"   deny  "$R" "if false; then cd $W; fi && git reset --hard"
gg "deny  dynamic -C var reset"      deny  "$R" 'git -C "$WORKTREE" reset --hard'
gg "deny  -C /tmp/../repo traversal" deny  "$R" "git -C /tmp/../repo reset --hard"
gg "deny  env -C /repo reset"        deny  "$W" "env -C $R git reset --hard"
gg "allow heredoc with git reset"    allow "$R" $'cat <<\'EOF\'\ngit reset --hard\nEOF'

# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
section "deletion is complete (orchestrate.md, session-protocol.sh)"
# commands/orchestrate.md and hooks/session-protocol.sh were deleted upstream;
# their contract folded into commands/mission.md.
#
# Scoped to what actually loads into a session — commands/, hooks/, settings/.
# A stale name in those is an operative bug: doctrine referring a live session to
# something that no longer exists. Two categories are deliberately outside it:
#
#   settings/merge-hook.mjs — IS the retirement mechanism, and must keep the
#     "session-protocol" marker to strip the stale settings.json entry each run.
#   README.md, install.sh   — have to NAME retired artifacts to tell an operator
#     what an update removes. Prose about a deletion is not a dangling reference.
#
# setup-prompt.md is generated and covered by the generation check above.
# Root-level scripts are checked too: an earlier revision left a dangling
# /orchestrate in sync-repo.sh's skip message precisely because they were out of scope.
hit=0
while IFS= read -r -d '' f; do
  # settings/merge-hook.mjs keeps the marker string to strip the settings entry;
  # settings/retired.md IS the manifest and exists to name retired paths;
  # verify.sh itself contains this check and its test fixtures.
  case "$f" in
    "$DIR/settings/merge-hook.mjs"|"$DIR/settings/retired.md"|"$DIR/verify.sh") continue ;;
  esac
  if grep -qiE 'orchestrate|session-protocol' "$f"; then
    bad "deletion incomplete — $f still mentions orchestrate/session-protocol"
    hit=1
  fi
done < <(find "$DIR/commands" "$DIR/hooks" "$DIR/settings" -type f -print0 2>/dev/null; for s in "$DIR"/*.sh "$DIR"/*.mjs; do [ -f "$s" ] && printf '%s\0' "$s"; done)
[ "$hit" -eq 0 ] && ok "no surviving orchestrate/session-protocol references"

# Deleting a file from hooks/ or commands/ without adding it to the manifest means
# it lives on forever in every installed machine and synced repo — the exact failure
# this branch exists to fix. Catch the omission at the point it is made.
# landed.sh decides whether a worktree is safe to remove. Three prior versions of
# this logic shipped broken, so it gets a real fixture repo rather than inspection:
# a branch that modifies, adds, AND deletes, checked before and after a merge.
section "landed.sh (decommission gate)"
if [ ! -x "$DIR/scripts/landed.sh" ]; then
  bad "landed.sh missing or not executable"
else
  L="$SCRATCH/landed"; mkdir -p "$L"
  (
    cd "$L" || exit 1
    git init -q . && git config user.email t@t && git config user.name t
    printf 'keep\n' > keep.txt; printf 'edit\n' > edit.txt; printf 'doomed\n' > doomed.txt
    git add -A && git commit -qm base
    git branch -q base-ref
    git checkout -qb feature
    printf 'edited\n' > edit.txt      # modify
    printf 'new\n' > added.txt        # add
    rm doomed.txt                     # DELETE — the case that was broken
    git add -A && git commit -qm work
  ) > /dev/null 2>&1

  # Before merging: every touched file should report unlanded.
  (cd "$L" && bash "$DIR/scripts/landed.sh" feature base-ref) > "$SCRATCH/l1.log" 2>&1
  rc=$?
  [ "$rc" -ne 0 ] && ok "landed.sh refuses an unmerged branch (exit $rc)" \
    || bad "landed.sh approved an unmerged branch"
  grep -q 'UNLANDED: doomed.txt' "$SCRATCH/l1.log" \
    && ok "landed.sh sees an unmerged DELETION as unlanded" \
    || bad "landed.sh missed the unmerged deletion"

  # Merge it, then the same call must approve — including the deletion. The old
  # snippet failed exactly here: rev-parse printed its argument for the missing
  # path, so two absent files compared unequal and the deletion never cleared.
  (cd "$L" && git checkout -q base-ref && git merge -q --no-edit feature) > /dev/null 2>&1
  (cd "$L" && bash "$DIR/scripts/landed.sh" feature base-ref) > "$SCRATCH/l2.log" 2>&1
  rc=$?
  [ "$rc" -eq 0 ] && ok "landed.sh approves after the merge" \
    || bad "landed.sh still refuses a fully-merged branch: $(grep UNLANDED "$SCRATCH/l2.log" | head -2)"
  grep -q 'UNLANDED' "$SCRATCH/l2.log" \
    && bad "landed.sh reports a landed file as unlanded (deletion regression)" \
    || ok "a landed deletion compares equal (absent == absent)"

  # Squash-merge shape: content identical, ancestry broken. Ancestry checks fail
  # here; content checks must not.
  (
    cd "$L" && git checkout -qb squash-base base-ref~1 2>/dev/null \
      && git merge -q --squash feature && git commit -qm squashed
  ) > /dev/null 2>&1
  (cd "$L" && bash "$DIR/scripts/landed.sh" feature squash-base) > "$SCRATCH/l3.log" 2>&1
  [ $? -eq 0 ] && ok "landed.sh approves a squash-merged branch (ancestry broken, content equal)" \
    || bad "landed.sh refuses a squash-merged branch — the original false positive"
fi

# Doctrine that references an executable is only as good as the executable being
# there. scripts/ was root-level and outside EVERY install path — install.sh copied
# agents/hooks/commands, sync-repo copied hooks/agents/commands, and landed.sh
# reached neither. mission.md pointed at a file that did not exist downstream.
section "scripts/ reaches both install paths"
if [ ! -d "$DIR/scripts" ]; then
  bad "scripts/ directory missing"
else
  for s in "$DIR"/scripts/*; do
    n=$(basename "$s")
    grep -q "scripts" "$DIR/install.sh" && ok "install.sh copies scripts/ (for $n)" \
      || bad "install.sh does not copy scripts/ — $n never reaches ~/.claude"
    # sync-repo's half is asserted behaviorally in the sync-repo section below,
    # by running it against a scratch downstream — a grep here would pass on a
    # rename that broke the copy.
    break   # one representative file is enough; the copy is per-directory
  done
  # Every scripts/ path the charters, commands or rule tell you to run must ship. Scoped to
  # `scripts/<name>` references — a passing mention of another file (verify.sh,
  # say) is prose, not an invocation of something that has to travel.
  refs=$(cat "$DIR"/charters/*.md "$DIR"/commands/*.md "$DIR/settings/coordination-rule.md" | grep -oE 'scripts/[A-Za-z0-9_.-]+\.(sh|py|mjs)' | sort -u)
  if [ -z "$refs" ]; then
    bad "nothing references a scripts/ path — the worktree check is undocumented"
  else
    while IFS= read -r ref; do
      [ -f "$DIR/$ref" ] \
        && ok "the kit references $ref, which ships" \
        || bad "the kit references $ref but it does not exist"
    done <<< "$refs"
  fi
  # And the downstream .gitignore advice has to cover it, or the synced copy is
  # written and never tracked — the same defect as the provenance stamp.
  grep -q "'!.claude/scripts/'" "$DIR/sync-repo.sh" \
    && ok ".gitignore check requires the scripts/ whitelist" \
    || bad ".gitignore check omits scripts/ — synced scripts would stay untracked"
fi

section "workflows/ reaches both install paths"
if [ ! -d "$DIR/workflows" ]; then
  bad "workflows/ directory missing"
else
  ok "workflows/ directory exists"
  grep -q "workflows" "$DIR/install.sh" && ok "install.sh references workflows/" \
    || bad "install.sh does not reference workflows/ — workflow files never reach ~/.claude"
  grep -q "'!.claude/workflows/'" "$DIR/sync-repo.sh" \
    && ok ".gitignore check requires the workflows/ whitelist" \
    || bad ".gitignore check omits workflows/ — synced workflows would stay untracked"

  # node --check rejects this file: workflow scripts legally use top-level
  # `return` and top-level `await`, both of which plain module/script parsing
  # rejects. Instead, wrap the body (after the `meta` export) in an async
  # function and let the Function constructor parse it — that accepts both
  # top-level return and top-level await, which is what the harness actually does.
  if node -e '
const fs=require("fs");
const raw=fs.readFileSync(process.argv[1],"utf8");
const stripped=raw.replace(/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/,"");
if(!/^export\s+const\s+meta\s*=/.test(stripped)){console.error("meta is not the first statement");process.exit(1)}
const body=raw.replace(/^(\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*)export\s+const\s+meta/,"$1const meta");
try{ new Function("args","budget","agent","parallel","pipeline","phase","log","workflow","return (async()=>{"+body+"})()"); }
catch(e){ console.error(e.message); process.exit(1) }
' "$DIR/workflows/code-review-pinned.js" > "$SCRATCH/wf.log" 2>&1; then
    ok "code-review-pinned.js parses (meta-first, async-wrapped body)"
  else
    bad "code-review-pinned.js failed to parse — $(cat "$SCRATCH/wf.log")"
  fi

  # Every shipped workflow must carry the ownership marker on line 1, or the
  # sync/install guard above would refuse to update its own file on the next
  # run — a silent freeze on whatever revision happened to ship first.
  for f in "$DIR"/workflows/*.js; do
    [ -f "$f" ] || continue
    n=$(basename "$f")
    head -n 1 "$f" | grep -q "^// agent-kit-owned" \
      && ok "$n carries the agent-kit-owned marker on line 1" \
      || bad "$n missing the agent-kit-owned marker on line 1 — sync/install would never update it"
  done

  # Regression guard: naming this workflow "code-review" would shadow the
  # vendor's built-in workflow of the same name, which we deliberately keep
  # reachable (see commands/review-pinned.md). It must be named
  # "code-review-pinned" instead.
  if grep -q 'name: "code-review"' "$DIR/workflows/code-review-pinned.js"; then
    bad "code-review-pinned.js sets name: \"code-review\" — this shadows the vendor workflow"
  else
    ok "code-review-pinned.js does not shadow the vendor's code-review workflow"
  fi
  grep -q 'name: "code-review-pinned"' "$DIR/workflows/code-review-pinned.js" \
    && ok "code-review-pinned.js declares meta.name = code-review-pinned" \
    || bad "code-review-pinned.js does not declare meta.name = code-review-pinned"

  # commands/review-pinned.md must name a workflow that actually ships. Another
  # session is authoring that command file in parallel; if it hasn't landed yet
  # this just fails like any other assertion until it does.
  cmd="$DIR/commands/review-pinned.md"
  if [ ! -f "$cmd" ]; then
    bad "commands/review-pinned.md missing — cannot verify it names a shipped workflow"
  else
    wfname=$(grep -oE 'name:[[:space:]]*"[A-Za-z0-9_-]+"' "$cmd" | head -1 | sed -E 's/name:[[:space:]]*"([^"]+)"/\1/')
    if [ -z "$wfname" ]; then
      bad "commands/review-pinned.md does not name a workflow"
    elif [ -f "$DIR/workflows/$wfname.js" ]; then
      ok "commands/review-pinned.md names workflow '$wfname', which ships as workflows/$wfname.js"
    else
      bad "commands/review-pinned.md names workflow '$wfname', but workflows/$wfname.js does not exist"
    fi
  fi
fi

section "retirement manifest covers what this branch deleted"
mf="$DIR/settings/retired.md"
if [ ! -f "$mf" ]; then
  bad "settings/retired.md is missing"
else
  # Widened from (hooks|commands) to also cover scripts/ and workflows/. This
  # also closes a pre-existing gap: scripts/ retirement already runs in
  # sync-repo.sh (retire_from "scripts") but this cross-check never covered it.
  gone=$(git -C "$DIR" diff --name-only --diff-filter=D origin/main...HEAD 2>/dev/null \
         | grep -E '^(hooks|commands|scripts|workflows|agents)/' || true)
  miss=0
  # read, not `for p in $gone` — an unquoted expansion word-splits and glob-expands
  # any deleted path containing a space or a metacharacter.
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    grep -qxF "$p" "$mf" || { bad "$p deleted but absent from settings/retired.md"; miss=1; }
  done <<< "$gone"
  [ "$miss" -eq 0 ] && ok "every deleted hook/command is listed in the manifest"
  # A stale entry is the other direction: still listed, but back in the repo.
  stale=0
  while IFS= read -r rel; do
    case "$rel" in ""|"<!--"*|*"-->"|" "*) continue ;; esac
    [ -e "$DIR/$rel" ] && { bad "settings/retired.md lists $rel, which still exists"; stale=1; }
  done < "$mf"
  [ "$stale" -eq 0 ] && ok "no stale manifest entries"
fi

section "after-compaction hook"
AC="$DIR/hooks/after-compaction.mjs"
ACH="$SCRATCH/achome"; mkdir -p "$ACH/.claude/scripts" "$ACH/.claude/charters"; : > "$ACH/.claude/scripts/seat.py"; : > "$ACH/.claude/charters/cos.md"
out=$(printf '%s' '{"source":"compact","agent_type":"cos"}' | HOME="$ACH" node "$AC"); rc=$?
[ $rc -eq 0 ] && printf '%s' "$out" | grep -q 'charters/cos.md' && ok "names the seat's own charter" || bad "after-compaction did not name charters/cos.md: $out"
out=$(printf '%s' '{"source":"compact","agent_type":"scout"}' | HOME="$ACH" node "$AC")
printf '%s' "$out" | grep -q 'charters/scout.md' && bad "after-compaction named a charter that does not exist" || ok "a role without a charter gets the general line"
out=$(printf '%s' '{"source":"compact"}' | HOME="$ACH" node "$AC")
printf '%s' "$out" | grep -q 'seat.py' && ok "without a role, still points at the handoff" || bad "after-compaction without a role: $out"
out=$(printf '%s' '{"source":"compact","agent_type":"../../etc"}' | HOME="$ACH" node "$AC")
printf '%s' "$out" | grep -q 'etc' && bad "after-compaction echoed an unsafe role" || ok "an unsafe role name is not echoed"
out=$(printf '%s' '{"source":"compact","agent_type":"cos"}' | HOME="$SCRATCH/nokit" node "$AC")
[ -z "$out" ] && ok "silent where the kit is not installed" || bad "after-compaction spoke without an install: $out"
out=$(printf '%s' 'not json' | HOME="$ACH" node "$AC"); rc=$?
[ $rc -eq 0 ] && [ -z "$out" ] && ok "unparseable input fails open" || bad "after-compaction on bad input: rc=$rc $out"

section "seat names follow from the role"
SNH="$SCRATCH/seathome"; mkdir -p "$SNH/.claude/charters" "$SNH/.claude/sessions"
for r in cos ops catalogue; do : > "$SNH/.claude/charters/$r.md"; done; mkdir -p "$SCRATCH/proj"
sn() { HOME="$SNH" uv run --no-project --quiet python -c 'import json,sys; sys.path.insert(0,sys.argv[1]); from seat import seat_name; print(seat_name(json.loads(sys.argv[2]), "proj", json.loads(sys.argv[3])))' "$DIR/scripts" "$1" "${2:-[]}" 2>&1; }
got=$(sn '{"nameSource":"user","name":"proj-dev2","agent":"dev"}'); [ "$got" = "proj-dev2" ] && ok "a name the owner gave wins" || bad "seat_name ignored -n: $got"
got=$(sn '{"nameSource":"derived","name":"dev-5e","agent":"cos"}'); [ "$got" = "proj-cos" ] && ok "an unnamed cos session is <project>-cos" || bad "unnamed cos: $got"
got=$(sn '{"nameSource":"derived","agent":"ops"}'); [ "$got" = "ops" ] && ok "the ops seat is named ops" || bad "unnamed ops seat: $got"
got=$(sn '{"nameSource":"derived","agent":"scout"}'); [ "$got" = "None" ] && ok "a non-seat agent gets no seat name" || bad "a helper got a seat name: $got"
got=$(sn '{"nameSource":"derived","agent":"catalogue"}'); [ "$got" = "None" ] && ok "the catalogue is not a role" || bad "catalogue taken as a role: $got"
got=$(sn '{"nameSource":"derived","agent":"cos","sessionId":"a"}' '[{"sessionId":"b","cwd":"'"$SCRATCH/proj"'","nameSource":"user","name":"proj-cos"}]')
[ "$got" = "None" ] && ok "a role name another live seat holds is not derived again" || bad "two seats would share proj-cos: $got"
got=$(sn '{"nameSource":"derived","agent":"cos","sessionId":"a","startedAt":1}' '[{"sessionId":"b","cwd":"'"$SCRATCH/proj"'","agent":"cos","startedAt":2}]')
[ "$got" = "proj-cos" ] && ok "the older unnamed seat keeps the role's name" || bad "the older seat lost its name: $got"
mkdir -p "$SNH/.claude/projects/x"; printf '{"type":"agent-setting","agentSetting":"cos","sessionId":"t1"}\n' > "$SNH/.claude/projects/x/t1.jsonl"
got=$(sn '{"nameSource":"derived","agent":null,"sessionId":"t1"}'); [ "$got" = "proj-cos" ] && ok "a role set by the repo's default is read from the transcript" || bad "transcript role not read: $got"
mkdir -p "$SCRATCH/proj/.claude"; printf '{"agent":"ops"}\n' > "$SCRATCH/proj/.claude/settings.json"
got=$(sn '{"nameSource":"derived","agent":null,"sessionId":"none","cwd":"'"$SCRATCH/proj"'"}'); [ "$got" = "ops" ] && ok "with no transcript row, the repo's settings name the role" || bad "settings role not read: $got"

section "board check-in"
BO=$(cd "$SCRATCH" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" 2>&1)
printf '%s' "$BO" | grep -q 'checkin' && ok "board.py prints its usage" || bad "board.py usage missing: $BO"
BO=$(cd "$SCRATCH" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" checkin --seat proj-cos --dry-run 2>&1); rc=$?
[ $rc -eq 0 ] && ok "board.py never fails a seat's start (exit 0)" || bad "board.py exited $rc"
printf '%s' "$BO" | grep -q 'would lookup open thread in .*/status' && printf '%s' "$BO" | grep -q 'would post .*checked in.*--as proj-cos' && ! printf '%s' "$BO" | grep -q 'channels create' \
  && ok "check-in looks up existing open thread and posts directly (no channels create)" || bad "check-in dry run: $BO"
mkdir -p "$SCRATCH/My.Repo"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" checkin --seat proj-cos --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would post my-repo/status ' \
  && ok "a repo named with capitals or dots gets a channel Board accepts" || bad "channel not slugged: $BO"
mkdir -p "$SNH/dev/handoffs/My.Repo/board"
printf '{"channel":"my-repo/status","thread":"msg_T","at":"09:00","role":"cos","machine":"m1"}\n' > "$SNH/dev/handoffs/My.Repo/board/proj-cos.json"
bp() { (cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" "$@" --seat proj-cos --dry-run 2>&1); }
BO=$(bp status working "PR 7 open")
printf '%s' "$BO" | grep -q 'would reply msg_T \[proj-cos\] PR 7 open' \
  && printf '%s' "$BO" | grep -q 'would edit msg_T \[proj-cos\] working · PR 7 open · cos on m1 · ' \
  && printf '%s' "$BO" | grep -q 'would label msg_T state=working' \
  && ok "status replies in the seat's thread and rewrites its card to the line" || bad "status card: $BO"
BO=$(bp status done "shipped" --channel other/status)
printf '%s' "$BO" | grep -q 'would post other/status \[proj-cos\] shipped .*kind=note,from=proj-cos' && ! printf '%s' "$BO" | grep -q 'msg_T' \
  && ok "status on another channel posts a note there and leaves the card alone" || bad "status --channel: $BO"
BO=$(bp status done "shipped" --channel Other.Repo/Status)
printf '%s' "$BO" | grep -q 'would post other-repo/status ' \
  && ok "a --channel named with capitals is lowercased too" || bad "--channel not slugged: $BO"
mkdir -p "$SNH/dev/handoffs/Old/board"; mkdir -p "$SCRATCH/Old"
printf '{"channel":"old/status","thread":"msg_O","at":"09:00"}\n' > "$SNH/dev/handoffs/Old/board/proj-cos.json"
BO=$(cd "$SCRATCH/Old" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" status working "x" --seat proj-cos --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would edit msg_O \[proj-cos\] working · x · [a-z-]* on [^ ]* · ' \
  && ok "a thread recorded before the card still gets role and machine on it" || bad "old thread card: $BO"
printf '{"channel":"Old/status","thread":"msg_O","at":"09:00"}\n' > "$SNH/dev/handoffs/Old/board/proj-cos.json"
BO=$(cd "$SCRATCH/Old" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" status working "y" --channel old/status --seat proj-cos --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would edit msg_O ' && ! printf '%s' "$BO" | grep -q 'kind=note' \
  && ok "a seat's own channel recorded before lowercasing still counts as home" || bad "home channel compare: $BO"
BO=$(bp checkout)
printf '%s' "$BO" | grep -q 'would edit msg_T \[proj-cos\] off · checked out' && printf '%s' "$BO" | grep -q 'would label msg_T state=off closed=true' \
  && ok "check-out sets the card to off and closes in one label call" || bad "checkout card: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" --seat proj-cos checkin --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would post my-repo/status ' \
  && ok "board.py accepts flags before the subcommand" || bad "flags before subcommand: $BO"
ln -s "$DIR/scripts/board.mjs" "$SCRATCH/board-link.mjs"
BO=$(HOME="$SNH" node "$SCRATCH/board-link.mjs" read --channel demo/status --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would read demo/status' \
  && ok "board.mjs runs when invoked via a symlink" || bad "symlink board.mjs: $BO"
BO=$(cd "$SCRATCH" && HOME="$SNH" AGENT_KIT_SKIP_CLI_PROBE=1 AGENT_KIT_CAPS="" AGENT_KIT_REPO_ROOTS="" uv run --no-project --quiet python "$DIR/scripts/board.py" register-machine --machine office-win --tier workstation --cap office-lan --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would upsert machine card in fleet/machines --as machine/office-win' \
  && printf '%s' "$BO" | grep -q 'cap_office_lan=1' \
  && ok "board.py register-machine targets fleet/machines without requiring a seat" || bad "register-machine dry run: $BO"
BO=$(cd "$SCRATCH" && HOME="$SNH" AGENT_KIT_SKIP_CLI_PROBE=1 uv run --no-project --quiet python "$DIR/scripts/board.py" machines --repo acme-app --cap office-lan --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would read machines from fleet/machines --repo acme-app --cap office-lan' \
  && ok "board.py machines dry-run passes repo and capability filters" || bad "machines dry run: $BO"
# Verify board.py machine commands never invoke Unix `ps` or `git` (Windows compatibility).
# Link the real executables, not what PATH finds first: version-manager shims
# (pyenv, asdf, mise, volta) are often scripts that need bash, which is not here.
NO_PS_BIN="$SCRATCH/no-ps-bin"; mkdir -p "$NO_PS_BIN"
ln -sf "$(node -p 'process.execPath')" "$NO_PS_BIN/node"
ln -sf "$(python3 -c 'import os, sys; print(os.path.realpath(sys.executable))')" "$NO_PS_BIN/python3"
BO=$(cd "$SCRATCH" && HOME="$SNH" PATH="$NO_PS_BIN" AGENT_KIT_SKIP_CLI_PROBE=1 python3 "$DIR/scripts/board.py" machines --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would read machines from fleet/machines' \
  && ok "board.py machines works without Unix ps or git on PATH" || bad "board.py without ps/git: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" fetch-handoff --seat app-cos --stdout --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'to stdout' \
  && ok "board.py fetch-handoff --stdout dry-run passes flag cleanly" || bad "fetch-handoff --stdout dry run: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" fetch-handoff --seat app-cos --force --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'force-download' \
  && ok "board.py fetch-handoff --force dry-run passes flag cleanly" || bad "fetch-handoff --force dry run: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" inbox --seat app-cos --unread --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would read unread inbox --as app-cos' \
  && ok "board.py inbox --unread dry-run targets seat profile" || bad "inbox --unread dry run: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" inbox --seat app-cos --wait 30m --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would wait 30m on inbox --as app-cos' \
  && ok "board.py inbox --wait dry-run passes duration" || bad "inbox --wait dry run: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" uv run --no-project --quiet python "$DIR/scripts/board.py" sweep --older-than 7d --done-older-than 24h --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'would sweep my-repo/status (preview; older-than=7d, done-older-than=24h, include-cos=false)' \
  && ok "board.py sweep dry-run targets <repo>/status without requiring a seat" || bad "sweep dry run: $BO"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" node "$DIR/scripts/board.mjs" sweep --apply --include-cos --dry-run 2>&1)
printf '%s' "$BO" | grep -q 'dry-run overrides --apply' && printf '%s' "$BO" | grep -q 'include-cos=true' \
  && ok "board.mjs sweep --dry-run overrides --apply safely" || bad "sweep apply dry-run: $BO"
NOPS_BIN="$SCRATCH/nops-bin"
mkdir -p "$NOPS_BIN"
# Real executables, not version-manager shims (see the no-ps-bin check above).
ln -sf "$(node -p 'process.execPath')" "$NOPS_BIN/node"
ln -sf "$(python3 -c 'import os, sys; print(os.path.realpath(sys.executable))')" "$NOPS_BIN/python3"
BO=$(cd "$SCRATCH/My.Repo" && HOME="$SNH" PATH="$NOPS_BIN" "$NOPS_BIN/python3" -B "$DIR/scripts/board.py" sweep --older-than=14d --dry-run --json 2>&1)
printf '%s' "$BO" | grep -q '"mode": "dry-run"' && printf '%s' "$BO" | grep -q '"olderThan": "14d"' \
  && ok "board.py sweep runs cleanly without ps or git in PATH" || bad "sweep no-ps PATH: $BO"
for f in "$DIR"/charters/*.md; do
  [ "$(basename "$f")" = catalogue.md ] && continue
  grep -q 'board.py checkin' "$f" && ok "$(basename "$f") checks in on start" || bad "$(basename "$f") never checks in"
done

section "board SDK integration"
BOARD_SDK_LIB=""
for cand in "${AGENT_KIT_BOARD_LIB:-}" "$HOME/.claude/lib/board" "$DIR/scripts/board-runtime"; do
  if [ -n "$cand" ] && [ -f "$cand/node_modules/@vercel/board/package.json" ]; then
    BOARD_SDK_LIB="$cand"
    break
  fi
done
if [ -n "$BOARD_SDK_LIB" ]; then
  if AGENT_KIT_BOARD_LIB="$BOARD_SDK_LIB" node "$DIR/tests/board-sdk.test.mjs" > "$SCRATCH/board-sdk.log" 2>&1; then
    ok "board-sdk.test.mjs passed against @vercel/board ($(tail -1 "$SCRATCH/board-sdk.log"))"
  else
    bad "board-sdk.test.mjs failed — $(tail -20 "$SCRATCH/board-sdk.log")"
  fi
elif [ "${AGENT_KIT_SKIP_NPM:-0}" = "1" ]; then
  ok "board-sdk.test.mjs skipped (AGENT_KIT_SKIP_NPM=1 and no installed SDK)"
else
  bad "board-sdk.test.mjs could not find @vercel/board — run ./install.sh first"
fi

section "board reminder hook"
BR="$DIR/hooks/board-reminder.mjs"
BRH="$SCRATCH/brhome"; mkdir -p "$BRH/.claude/charters"; : > "$BRH/.claude/charters/dev.md"; : > "$BRH/.claude/charters/cos.md"
TW="$SCRATCH/t-work.jsonl"; TP="$SCRATCH/t-posted.jsonl"; TC="$SCRATCH/t-checkout.jsonl"
TM="$SCRATCH/t-mjs.jsonl"; TVB="$SCRATCH/t-vb.jsonl"; TVB_FLAG="$SCRATCH/t-vb-flag.jsonl"; TVB_TASKW="$SCRATCH/t-vb-taskw.jsonl"; TVB_TASKR="$SCRATCH/t-vb-taskr.jsonl"; TCHAIN_OK="$SCRATCH/t-chain-ok.jsonl"; TCHAIN_WORK="$SCRATCH/t-chain-work.jsonl"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' > "$TW"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"uv run python ~/.claude/scripts/board.py status done x"}}]}}' > "$TP"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"uv run python ~/.claude/scripts/board.py checkout"}}]}}' > "$TC"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"node ~/.claude/scripts/board.mjs status done x"}}]}}' > "$TM"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"vercel board post my-app/status \"done\""}}]}}' > "$TVB"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"vb --as cos post my-app/status \"done\""}}]}}' > "$TVB_FLAG"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"vercel board tasks create my-app/status \"fix\""}}]}}' > "$TVB_TASKW"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"vercel board tasks my-app/status"}}]}}' > "$TVB_TASKR"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"git commit -m ok && uv run python ~/.claude/scripts/board.py status done x"}}]}}' > "$TCHAIN_OK"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"uv run python ~/.claude/scripts/board.py status working x && git commit -m later"}}]}}' > "$TCHAIN_WORK"
br() { printf '%s' "$1" | env -u BOARD_URL -u BOARD_TOKEN -u VERCEL_AUTH_TOKEN -u BOARD_REMINDER -u AGENT_KIT_NO_BOARD HOME="$BRH" BOARD_SCOPE="test-team" node "$BR"; }
out=$(printf '%s' '{"session_id":"s0","agent_type":"dev","transcript_path":"'"$TW"'"}' | env -u BOARD_URL -u BOARD_SCOPE -u BOARD_TOKEN -u VERCEL_AUTH_TOKEN -u BOARD_REMINDER -u AGENT_KIT_NO_BOARD HOME="$BRH" node "$BR")
[ -z "$out" ] && ok "quiet when Board is not configured" || bad "reminded when Board is unconfigured: $out"
out=$(br '{"session_id":"s1","agent_type":"dev","transcript_path":"'"$TW"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && ok "a seat that did real work without posting is reminded" || bad "no reminder after real work: $out"
out=$(br '{"session_id":"s1","agent_type":"dev","transcript_path":"'"$TW"'"}')
[ -z "$out" ] && ok "the reminder comes at most once an hour" || bad "reminded twice within the hour"
out=$(br '{"session_id":"s2","agent_type":"dev","transcript_path":"'"$TP"'"}')
[ -z "$out" ] && ok "a seat that posted after its work is not reminded" || bad "reminded after posting: $out"
out=$(br '{"session_id":"s2b","agent_type":"dev","transcript_path":"'"$TC"'"}')
[ -z "$out" ] && ok "board.py checkout satisfies the reminder" || bad "reminded after checkout: $out"
out=$(br '{"session_id":"s2c","agent_type":"dev","transcript_path":"'"$TM"'"}')
[ -z "$out" ] && ok "board.mjs status satisfies the reminder" || bad "reminded after board.mjs status: $out"
out=$(br '{"session_id":"s2v","agent_type":"dev","transcript_path":"'"$TVB"'"}')
[ -z "$out" ] && ok "vercel board post satisfies the reminder" || bad "reminded after vercel board post: $out"
out=$(br '{"session_id":"s2vf","agent_type":"dev","transcript_path":"'"$TVB_FLAG"'"}')
[ -z "$out" ] && ok "vb --as cos post satisfies the reminder" || bad "reminded after vb --as cos post: $out"
out=$(br '{"session_id":"s2tw","agent_type":"dev","transcript_path":"'"$TVB_TASKW"'"}')
[ -z "$out" ] && ok "vercel board tasks create satisfies the reminder" || bad "reminded after vercel board tasks create: $out"
out=$(br '{"session_id":"s2tr","agent_type":"dev","transcript_path":"'"$TVB_TASKR"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && ok "read-only vercel board tasks still reminds" || bad "read-only vercel board tasks suppressed reminder: $out"
out=$(br '{"session_id":"s2d","agent_type":"dev","transcript_path":"'"$TCHAIN_OK"'"}')
[ -z "$out" ] && ok "chained git commit && board.py status is not reminded" || bad "reminded after chained commit+post: $out"
out=$(br '{"session_id":"s2e","agent_type":"dev","transcript_path":"'"$TCHAIN_WORK"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && ok "chained board.py status && git commit reminds (work came after post)" || bad "missed work after post in chain: $out"
out=$(br '{"session_id":"s3","agent_type":"dev","transcript_path":"'"$TW"'","stop_hook_active":true}')
[ -z "$out" ] && ok "no reminder on a stop caused by a stop hook" || bad "reminder loop risk: $out"
out=$(br '{"session_id":"s4","transcript_path":"'"$TW"'"}')
[ -z "$out" ] && ok "a session that is not a seat is never reminded" || bad "a plain session was reminded: $out"
out=$(printf 'not json' | HOME="$BRH" node "$BR"); rc=$?
[ $rc -eq 0 ] && [ -z "$out" ] && ok "the reminder fails open" || bad "board-reminder on bad input: rc=$rc"
TCOS_HERDR="$SCRATCH/t-cos-herdr.jsonl"; TCOS_MERGE="$SCRATCH/t-cos-merge.jsonl"; TCOS_RERUN="$SCRATCH/t-cos-rerun.jsonl"; TCOS_RO="$SCRATCH/t-cos-ro.jsonl"; TCOS_POSTED="$SCRATCH/t-cos-posted.jsonl"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"herdr pane run dev-1 \"run tests\""}}]}}' > "$TCOS_HERDR"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"gh pr merge 42 --squash"}}]}}' > "$TCOS_MERGE"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"gh run rerun 12345"}}]}}' > "$TCOS_RERUN"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"herdr tab list && gh pr list"}}]}}' > "$TCOS_RO"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"herdr pane run dev-1 \"go\" && uv run python ~/.claude/scripts/board.py status working \"State: Active\""}}]}}' > "$TCOS_POSTED"
out=$(br '{"session_id":"c1","agent_type":"cos","transcript_path":"'"$TCOS_HERDR"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && printf '%s' "$out" | grep -q 'State:' \
  && ok "cos seat dispatching via herdr pane run is reminded with executive format" || bad "cos herdr reminder: $out"
out=$(br '{"session_id":"c2","agent_type":"cos","transcript_path":"'"$TCOS_MERGE"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && ok "cos seat merging via gh pr merge is reminded" || bad "cos gh pr merge reminder: $out"
out=$(br '{"session_id":"c3","agent_type":"cos","transcript_path":"'"$TCOS_RERUN"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && ok "cos seat rerunning CI via gh run rerun is reminded" || bad "cos gh run rerun reminder: $out"
out=$(br '{"session_id":"c4","agent_type":"cos","transcript_path":"'"$TCOS_RO"'"}')
[ -z "$out" ] && ok "cos seat read-only herdr/gh inspection is not reminded" || bad "cos read-only reminded: $out"
out=$(br '{"session_id":"c5","agent_type":"dev","transcript_path":"'"$TCOS_HERDR"'"}')
[ -z "$out" ] && ok "dev seat is unaffected by cos-only herdr orchestration rules" || bad "dev seat triggered cos rule: $out"
out=$(br '{"session_id":"c6","agent_type":"cos","transcript_path":"'"$TCOS_POSTED"'"}')
[ -z "$out" ] && ok "cos seat posting to Board after herdr dispatch is not reminded" || bad "cos posted reminded: $out"
TCOS_MB="$SCRATCH/t-cos-mb.jsonl"; TCOS_QUOTED="$SCRATCH/t-cos-quoted.jsonl"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"git merge-base main HEAD"}}]}}' > "$TCOS_MB"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"herdr pane run dev-1 \"run tests; board.py status done x\""}}]}}' > "$TCOS_QUOTED"
out=$(br '{"session_id":"c7","agent_type":"cos","transcript_path":"'"$TCOS_MB"'"}')
[ -z "$out" ] && ok "cos seat read-only git merge-base does not trigger reminder" || bad "git merge-base triggered cos rule: $out"
out=$(br '{"session_id":"c8","agent_type":"cos","transcript_path":"'"$TCOS_QUOTED"'"}')
printf '%s' "$out" | grep -q '"decision":"block"' && ok "quoted board.py status inside herdr dispatch does not suppress cos reminder" || bad "quoted board.py suppressed cos reminder: $out"

section "first_turn.py & fleet.py edge cases"
FT_HOME="$SCRATCH/fthome"; FT_REPO="$SCRATCH/myproj"
mkdir -p "$FT_REPO" "$FT_HOME/.claude/projects"
git -C "$FT_REPO" init -q 2>/dev/null || true
FT_ENC=$(printf '%s' "$FT_REPO" | sed 's|[^A-Za-z0-9]|-|g')
mkdir -p "$FT_HOME/.claude/projects/$FT_ENC"
printf '{"type":"assistant","timestamp":"2026-11-30T12:00:00Z","cwd":"%s-v2","message":{"model":"claude-opus-4-7","usage":{"input_tokens":1000,"cache_creation_input_tokens":500,"cache_read_input_tokens":200}}}\n' "$FT_REPO" \
  > "$FT_HOME/.claude/projects/$FT_ENC/s1.jsonl"
FT_OUT=$(cd "$FT_REPO" && HOME="$FT_HOME" uv run --no-project --quiet python "$DIR/scripts/first_turn.py" --since "2026-01-01 00:00" 2>&1); rc=$?
[ $rc -eq 0 ] && printf '%s' "$FT_OUT" | grep -q 'median     1,700' \
  && ok "first_turn.py handles sibling-prefix cwd without ValueError" \
  || bad "first_turn.py sibling check (rc=$rc): $FT_OUT"

FL_OUT=$(uv run --no-project --quiet python -c '
import sys
sys.path.insert(0, sys.argv[1])
import seat
assert seat.seat_file_slug("app-cos") == "app-cos"
assert seat.seat_file_slug("my-app/agy-review") == "my-app--agy-review"
assert seat.seat_file_slug("../escape/dev") == "escape--dev"
assert seat.seat_file_slug(".foo") == "foo"
assert seat.seat_file_slug(".") == "seat"
assert seat.seat_file_slug("/.foo") == "foo"
' "$DIR/scripts" 2>&1); rc=$?
[ $rc -eq 0 ] && ok "seat.py seat_file_slug matches board.mjs nested/dot flattening" || bad "seat_file_slug check failed: $FL_OUT"

FL_OUT=$(uv run --no-project --quiet python -c '
import sys
sys.path.insert(0, sys.argv[1])
import fleet
assert fleet.window_for("claude-opus-4-7") == 1_000_000
assert fleet.window_for("claude-opus-4-6") == 1_000_000
assert fleet.window_for("claude-sonnet-4-6") == 1_000_000
assert fleet.window_for("claude-haiku-4-5-20251001") == 200_000
assert fleet.window_for("claude-opus-4-5-20251101") == 200_000
assert fleet.window_for("claude-sonnet-4-5") == 200_000
assert fleet.window_for("claude-3-7-sonnet") == 200_000
print("ok")
' "$DIR/scripts" 2>&1)
[ "$FL_OUT" = "ok" ] && ok "fleet.py window_for distinguishes 1M and 200k models" || bad "fleet.py window_for: $FL_OUT"

section "agent definitions pin both axes"
for f in "$DIR"/agents/*.md; do
  n=$(basename "$f" .md)
  m=$(awk -F': *' '/^model:/{print $2; exit}'  "$f")
  e=$(awk -F': *' '/^effort:/{print $2; exit}' "$f")
  if [ -n "$m" ] && [ -n "$e" ]; then ok "$n pins model=$m effort=$e"
  else bad "$n missing a pin (model='$m' effort='$e')"; fi
done

# ---------------------------------------------------------------------------
# Doctrine propagation. Runs against a COPY of the repo so the temporary edit in
# the propagation test can never touch the real source tree.
section "doctrine propagation (scratch repo + scratch HOME)"
REPO="$SCRATCH/repo"; mkdir -p "$REPO"
cp -R "$DIR"/. "$REPO"/ 2>/dev/null
rm -rf "$REPO/.git" "$REPO/.claude"
RULE_SRC="$REPO/settings/coordination-rule.md"

H1="$SCRATCH/home1"; mkdir -p "$H1"
if AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H1" bash "$REPO/install.sh" > "$SCRATCH/i1.log" 2>&1; then ok "fresh install exits 0"
else bad "fresh install failed: $(tail -3 "$SCRATCH/i1.log")"; fi
[ -d "$H1/.claude/rules" ] && ok "rules/ created" || bad "rules/ not created"
diff -q "$RULE_SRC" "$H1/.claude/rules/agent-kit-coordination.md" >/dev/null 2>&1 \
  && ok "doctrine matches source" || bad "doctrine differs from source"
[ -f "$H1/.claude/CLAUDE.md" ] && bad "installer created a CLAUDE.md" || ok "CLAUDE.md untouched (absent)"
diff -q "$REPO/settings/preferences.md" "$H1/.claude/rules/agent-kit-preferences.md" >/dev/null 2>&1 \
  && ok "preferences match source" || bad "preferences differ from source"
[ -e "$H1/.claude/rules/preferences.md" ] && bad "installer wrote a generic rules/preferences.md" || ok "no generic preferences.md written"

H2="$SCRATCH/home2"; mkdir -p "$H2/.claude"
cat > "$H2/.claude/CLAUDE.md" <<'LEGACY'
# Global Preferences

## Delegation & session modes

- old doctrine bullet one
- old doctrine bullet two

- Always use uv for Python dependency management
- Use ruff for linting and formatting
LEGACY
before=$(shasum "$H2/.claude/CLAUDE.md" | cut -d' ' -f1)
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H2" bash "$REPO/install.sh" > "$SCRATCH/i2.log" 2>&1
after=$(shasum "$H2/.claude/CLAUDE.md" | cut -d' ' -f1)
[ "$before" = "$after" ] && ok "legacy CLAUDE.md byte-identical" || bad "legacy CLAUDE.md was modified"
grep -q "Always use uv" "$H2/.claude/CLAUDE.md" && ok "operator preferences survived" || bad "operator preferences lost"
grep -qi "legacy" "$SCRATCH/i2.log" && ok "legacy warning fired" || bad "legacy warning missing"

AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H2" bash "$REPO/install.sh" > "$SCRATCH/i3.log" 2>&1
after2=$(shasum "$H2/.claude/CLAUDE.md" | cut -d' ' -f1)
[ "$before" = "$after2" ] && ok "second run still byte-identical" || bad "second run modified CLAUDE.md"

# The regression the rules-file move exists to fix.
printf '\n- SENTINEL BULLET\n' >> "$RULE_SRC"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H2" bash "$REPO/install.sh" > "$SCRATCH/i4.log" 2>&1
grep -q "SENTINEL BULLET" "$H2/.claude/rules/agent-kit-coordination.md" \
  && ok "an edited rule file reaches an installed machine" \
  || bad "edit did NOT propagate — the bug this replaced"

H3="$SCRATCH/home3"; mkdir -p "$H3/.claude"
printf '# Global Preferences\n\n- Always use uv\n' > "$H3/.claude/CLAUDE.md"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H3" bash "$REPO/install.sh" > "$SCRATCH/i5.log" 2>&1
grep -qi "legacy" "$SCRATCH/i5.log" && bad "spurious legacy warning" || ok "no spurious legacy warning"

# ---------------------------------------------------------------------------
section "setup-prompt is generated, not hand-maintained"
if [ -f "$DIR/build-setup-prompt.mjs" ]; then
  if node "$DIR/build-setup-prompt.mjs" --check > "$SCRATCH/gen.log" 2>&1; then
    ok "committed setup-prompt.md matches a fresh generation"
  else
    bad "setup-prompt.md is stale — re-run build-setup-prompt.mjs ($(head -2 "$SCRATCH/gen.log"))"
  fi
else
  bad "build-setup-prompt.mjs missing"
fi

# ---------------------------------------------------------------------------
section "merge-hook remove() (scratch settings.json)"
MHDIR="$SCRATCH/mergehook"; mkdir -p "$MHDIR"
MHSET="$MHDIR/settings.json"
cat > "$MHSET" <<'JSON'
{
  "hooks": {
    "PreToolUse": [
      {"matcher": "Agent", "hooks": [{"type": "command", "command": "node \"$HOME/.claude/hooks/agent-model-guard.mjs\""}]}
    ],
    "SessionStart": [
      {"hooks": [{"type": "command", "command": "bash \"$HOME/.claude/hooks/session-protocol.sh\""}]}
    ],
    "UserPromptSubmit": [
      {"hooks": [{"type": "command", "command": "echo unrelated"}]}
    ]
  }
}
JSON
node "$DIR/settings/merge-hook.mjs" --target "$MHSET" --prefix '$HOME' > "$SCRATCH/mh1.log" 2>&1
grep -q 'session-protocol' "$MHSET" && bad "session-protocol entry survived merge-hook remove()" \
  || ok "session-protocol entry removed by merge-hook"
grep -q 'after-compaction' "$MHSET" && ok "after-compaction added under SessionStart" \
  || bad "after-compaction missing after merge-hook"
grep -q 'agent-model-guard' "$MHSET" && bad "retired agent-model-guard survived merge-hook" \
  || ok "retired agent-model-guard removed by merge-hook"
grep -q 'git-destruction-guard' "$MHSET" && ok "git-destruction-guard present after remove()" \
  || bad "git-destruction-guard missing after remove()"
grep -q 'echo unrelated' "$MHSET" && ok "unrelated UserPromptSubmit entry survived remove()" \
  || bad "unrelated entry was removed by remove()"
node -e "JSON.parse(require('fs').readFileSync('$MHSET'))" 2>/dev/null \
  && ok "settings.json still parses after remove()" || bad "settings.json broken after remove()"
node "$DIR/settings/merge-hook.mjs" --target "$MHSET" --prefix '$HOME' > "$SCRATCH/mh2.log" 2>&1
grep -qi 'removed' "$SCRATCH/mh2.log" && bad "second merge-hook run reported further removal" \
  || ok "second merge-hook run reports no further removal"

# ---------------------------------------------------------------------------
section "install.sh migrates the old layout (scratch HOME)"
H4="$SCRATCH/home4"; mkdir -p "$H4/.claude/hooks"
printf '// retired\n' > "$H4/.claude/hooks/agent-model-guard.mjs"
mkdir -p "$H4/.claude/rules"; printf -- '- old rule\n' > "$H4/.claude/rules/claude-infra-delegation.md"
printf '#!/usr/bin/env bash\necho legacy-banner\n' > "$H4/.claude/hooks/session-protocol.sh"
cat > "$H4/.claude/settings.json" <<'JSON'
{
  "hooks": {
    "SessionStart": [
      {"hooks": [{"type": "command", "command": "bash \"$HOME/.claude/hooks/session-protocol.sh\""}]}
    ]
  }
}
JSON
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H4" bash "$DIR/install.sh" > "$SCRATCH/i6.log" 2>&1
[ -f "$H4/.claude/hooks/session-protocol.sh" ] && bad "install.sh left session-protocol.sh in place" \
  || ok "install.sh removed retired session-protocol.sh"
[ -f "$H4/.claude/hooks/agent-model-guard.mjs" ] && bad "install.sh left the retired agent-model-guard.mjs in place" \
  || ok "install.sh removed the retired agent-model-guard.mjs"
[ -f "$H4/.claude/rules/claude-infra-delegation.md" ] && bad "install.sh left the old rule loaded beside the new one" \
  || ok "install.sh removed the old claude-infra-delegation.md rule"
grep -q 'session-protocol' "$H4/.claude/settings.json" && bad "settings.json still references session-protocol after install.sh" \
  || ok "install.sh stripped session-protocol from settings.json"

# ---------------------------------------------------------------------------
# install.sh has its OWN copy of the workflows ownership guard, on the user-scope
# path. The sync-repo section below covers the repo-scope half; without this, a
# regression in one path would hide behind the other passing.
section "install.sh does not clobber an operator's own workflow (scratch HOME)"
H5="$SCRATCH/home5"; mkdir -p "$H5"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H5" bash "$DIR/install.sh" > "$SCRATCH/i7.log" 2>&1
[ -f "$H5/.claude/workflows/code-review-pinned.js" ] \
  && ok "install.sh delivered workflows/code-review-pinned.js to ~/.claude" \
  || bad "install.sh did not deliver the workflow to ~/.claude"
# An operator's hand-written file at the same path carries no marker.
printf '// hand-written by the operator, not ours\nexports.meta={name:"mine"}\n' \
  > "$H5/.claude/workflows/code-review-pinned.js"
cp "$H5/.claude/workflows/code-review-pinned.js" "$SCRATCH/home5-seed.js"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H5" bash "$DIR/install.sh" > "$SCRATCH/i8.log" 2>&1
cmp -s "$SCRATCH/home5-seed.js" "$H5/.claude/workflows/code-review-pinned.js" \
  && ok "install.sh left an unmarked same-named workflow untouched" \
  || bad "install.sh overwrote an operator-owned workflow merely because the name collided"
grep -q 'not agent-kit-owned' "$SCRATCH/i8.log" \
  && ok "install.sh warns about the unmarked collision" \
  || bad "install.sh overwrote or skipped silently — no collision warning"
# A workflow installed before the rename carries the old marker; it is still ours.
printf '// claude-infra-owned — installed by claude-infra\nexports.meta={name:"old"}\n' \
  > "$H5/.claude/workflows/code-review-pinned.js"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H5" bash "$DIR/install.sh" > "$SCRATCH/i8b.log" 2>&1
cmp -s "$DIR/workflows/code-review-pinned.js" "$H5/.claude/workflows/code-review-pinned.js" \
  && ok "install.sh updates a workflow carrying the pre-rename marker" \
  || bad "install.sh left a pre-rename workflow stale"
# The marker test is ANCHORED, not a substring search. A downstream first line that
# merely mentions the marker — including one that explicitly disclaims it — must not
# claim ownership, or the negation would authorise the overwrite it is warning about.
printf '// forked from a agent-kit-owned base, do not sync\nmodule.exports=()=>{}\n' \
  > "$H5/.claude/workflows/code-review-pinned.js"
cp "$H5/.claude/workflows/code-review-pinned.js" "$SCRATCH/negation-seed.js"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H5" bash "$DIR/install.sh" > "$SCRATCH/i10.log" 2>&1
cmp -s "$SCRATCH/negation-seed.js" "$H5/.claude/workflows/code-review-pinned.js" \
  && ok "a first line that merely mentions the marker does not claim ownership" \
  || bad "substring match on the marker — a file disclaiming ownership was overwritten"
# The other direction: a marked file must still be refreshed, or ours freezes.
cp "$DIR/workflows/code-review-pinned.js" "$H5/.claude/workflows/code-review-pinned.js"
printf '\n// stale tail\n' >> "$H5/.claude/workflows/code-review-pinned.js"
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H5" bash "$DIR/install.sh" > "$SCRATCH/i9.log" 2>&1
cmp -s "$DIR/workflows/code-review-pinned.js" "$H5/.claude/workflows/code-review-pinned.js" \
  && ok "install.sh refreshed a stale marked workflow" \
  || bad "install.sh left a marked (agent-kit-owned) workflow stale"

# ---------------------------------------------------------------------------
# Ownership must govern DELETION, not only writing. This was a real data-loss bug:
# the copy loop refused to overwrite an unmarked workflow, while the retirement
# loop three lines away deleted the same file by path with no marker check. It is
# reachable as soon as a workflows/ entry lands in the manifest, which the
# manifest's own header invites. Both scopes get the same test.
section "retirement respects workflow ownership (scratch HOME + downstream)"
RREPO="$SCRATCH/retrepo"
cp -R "$DIR" "$RREPO" 2>/dev/null || true
rm -rf "$RREPO/.git"
if [ ! -f "$RREPO/install.sh" ]; then
  bad "could not stage a scratch copy of the repo for the retirement test"
else
  rm -f "$RREPO/workflows/code-review-pinned.js"     # as if removed upstream
  printf 'workflows/code-review-pinned.js\n' >> "$RREPO/settings/retired.md"
  # user scope
  H6="$SCRATCH/home6"; mkdir -p "$H6/.claude/workflows"
  printf '// operator-owned, no marker\nmodule.exports=()=>{}\n' > "$H6/.claude/workflows/code-review-pinned.js"
  cp "$H6/.claude/workflows/code-review-pinned.js" "$SCRATCH/ret-seed.js"
  AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H6" bash "$RREPO/install.sh" > "$SCRATCH/ret1.log" 2>&1
  cmp -s "$SCRATCH/ret-seed.js" "$H6/.claude/workflows/code-review-pinned.js" \
    && ok "install.sh did not retire an unmarked operator-owned workflow" \
    || bad "install.sh DELETED an unmarked operator-owned workflow named in the manifest"
  # and a marked one at the same path must still be retired
  printf '// agent-kit-owned — installed by agent-kit\nmodule.exports=()=>{}\n' > "$H6/.claude/workflows/code-review-pinned.js"
  AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$H6" bash "$RREPO/install.sh" > "$SCRATCH/ret2.log" 2>&1
  [ -f "$H6/.claude/workflows/code-review-pinned.js" ] \
    && bad "install.sh failed to retire a MARKED workflow listed in the manifest" \
    || ok "install.sh retired a marked workflow listed in the manifest"
  # repo scope
  RDOWN="$SCRATCH/retdown"; mkdir -p "$RDOWN/.claude/workflows"
  git -C "$RDOWN" init -q 2>/dev/null || true
  printf '// operator-owned, no marker\nmodule.exports=()=>{}\n' > "$RDOWN/.claude/workflows/code-review-pinned.js"
  bash "$RREPO/sync-repo.sh" "$RDOWN" > "$SCRATCH/ret3.log" 2>&1 || true
  cmp -s "$SCRATCH/ret-seed.js" "$RDOWN/.claude/workflows/code-review-pinned.js" \
    && ok "sync-repo did not retire an unmarked repo-owned workflow" \
    || bad "sync-repo DELETED an unmarked repo-owned workflow named in the manifest"
fi

# ---------------------------------------------------------------------------
section "sync-repo (scratch downstream copy)"
if [ -f "$DIR/sync-repo.sh" ]; then
  DOWN="$SCRATCH/downstream"
  mkdir -p "$DOWN/.claude/agents" "$DOWN/.claude/hooks" "$DOWN/.claude/commands"
  # A downstream whose agent BODIES are customized, as the real one is.
  for f in "$DIR"/agents/*.md; do
    n=$(basename "$f")
    sed 's/^You are/House-customized. You are/' "$f" > "$DOWN/.claude/agents/$n"
  done
  printf '{\n  "hooks": {\n    "UserPromptSubmit": [{"hooks":[{"type":"command","command":"echo vercel-env-pull"}]}]\n  }\n}\n' \
    > "$DOWN/.claude/settings.json"
  # Retirement candidates: named in settings/retired.md.
  printf '# orchestrate (retired)\n' > "$DOWN/.claude/commands/orchestrate.md"
  # A repo's own architect subagent from before v2, and a retired helper.
  printf -- '---\nname: architect\ndescription: x\nmodel: opus\neffort: xhigh\n---\nYou write work-package specs.\n' > "$DOWN/.claude/agents/architect.md"
  cp "$DOWN/.claude/agents/architect.md" "$SCRATCH/architect-seed.md"
  printf -- '---\nname: documentarian\ndescription: x\nmodel: opus\neffort: high\n---\nYou write docs.\n' > "$DOWN/.claude/agents/documentarian.md"
  printf '#!/usr/bin/env bash\necho legacy-banner\n' > "$DOWN/.claude/hooks/session-protocol.sh"
  # Repo-OWNED artifacts agent-kit knows nothing about. These must SURVIVE.
  # An earlier revision retired anything without an upstream counterpart, which
  # deleted exactly these — unrecoverable where .claude/ is gitignored.
  printf '#!/usr/bin/env bash\necho repo-owned\n' > "$DOWN/.claude/hooks/vercel-env-pull.sh"
  printf 'repo-owned slash command\n' > "$DOWN/.claude/commands/deploy.md"
  mkdir -p "$DOWN/.claude/hooks/lib"   # a subdir must not abort the run
  printf 'shared\n' > "$DOWN/.claude/hooks/lib/shared.sh"
  # Workflows collision fixtures. workflows/ is SHARED GROUND — a repo may
  # already have its own unrelated workflow AND may happen to have one with the
  # same filename as ours. Neither is ours to overwrite without the marker.
  mkdir -p "$DOWN/.claude/workflows"
  printf 'exports.meta = { name: "custom" };\n// a repo-owned workflow, no counterpart upstream\n' \
    > "$DOWN/.claude/workflows/custom.js"
  printf '// this is a downstream-owned file that happens to share our filename\nexports.meta = { name: "not-ours" };\n' \
    > "$DOWN/.claude/workflows/code-review-pinned.js"
  cp "$DOWN/.claude/workflows/custom.js" "$SCRATCH/custom-seed.js"
  cp "$DOWN/.claude/workflows/code-review-pinned.js" "$SCRATCH/collision-seed.js"
  bodies_before=$(cat "$DOWN"/.claude/agents/*.md | shasum | cut -d' ' -f1)

  # --dry-run must retire nothing: recursive checksum identical before and after.
  DOWN_SUM_BEFORE=$(find "$DOWN" -type f -exec shasum {} \; | sort | shasum | cut -d' ' -f1)
  bash "$DIR/sync-repo.sh" "$DOWN" --dry-run > "$SCRATCH/sync-dry.log" 2>&1
  dry_rc=$?
  # Exit code AND completion, not just "nothing changed". A dry run that dies at
  # the first retirement candidate also leaves the tree unchanged, so the checksum
  # assertion below passes for the wrong reason — which is exactly how a real
  # abort-on-exit-1 bug survived here undetected.
  [ "$dry_rc" -eq 0 ] && ok "--dry-run exits 0" \
    || bad "--dry-run exited $dry_rc — it aborted partway and never finished the preview"
  grep -q '=== summary ===' "$SCRATCH/sync-dry.log" \
    && ok "--dry-run ran to completion (reached the summary)" \
    || bad "--dry-run never reached the summary — it died before previewing later sections"
  DOWN_SUM_AFTER=$(find "$DOWN" -type f -exec shasum {} \; | sort | shasum | cut -d' ' -f1)
  [ "$DOWN_SUM_BEFORE" = "$DOWN_SUM_AFTER" ] && ok "--dry-run retires nothing (checksum unchanged)" \
    || bad "--dry-run modified/removed files in the downstream tree"
  grep -qi 'retired' "$SCRATCH/sync-dry.log" && ok "--dry-run reports the retirements it would make" \
    || bad "--dry-run did not report retirements"

  if bash "$DIR/sync-repo.sh" "$DOWN" > "$SCRATCH/sync.log" 2>&1; then ok "sync-repo exits 0"
  else bad "sync-repo failed: $(tail -3 "$SCRATCH/sync.log")"; fi

  [ -f "$DOWN/.claude/commands/orchestrate.md" ] && bad "orchestrate.md not retired by sync-repo" \
    || ok "sync-repo retired commands/orchestrate.md"
  [ -f "$DOWN/.claude/hooks/session-protocol.sh" ] && bad "hooks/session-protocol.sh not retired by sync-repo" \
    || ok "sync-repo retired hooks/session-protocol.sh"
  [ -f "$DOWN/.claude/agents/documentarian.md" ] && grep -q 'documentarian.md: retired upstream' "$SCRATCH/sync.log" \
    && ok "a retired agent downstream is reported, and left as the repo's own" \
    || bad "sync-repo deleted or ignored a retired downstream agent"
  cmp -s "$SCRATCH/architect-seed.md" "$DOWN/.claude/agents/architect.md" \
    && ok "a repo's own architect agent is not patched from the architect seat role" \
    || bad "sync-repo patched a downstream architect.md from the seat role"

  # The other half, and the more expensive one to get wrong.
  [ -f "$DOWN/.claude/hooks/vercel-env-pull.sh" ] \
    && ok "repo-owned hook survived the sync" \
    || bad "sync-repo DELETED a repo-owned hook — retirement must be manifest-driven"
  [ -f "$DOWN/.claude/commands/deploy.md" ] \
    && ok "repo-owned slash command survived the sync" \
    || bad "sync-repo DELETED a repo-owned command — retirement must be manifest-driven"
  [ -f "$DOWN/.claude/hooks/lib/shared.sh" ] \
    && ok "subdirectory under hooks/ survived and did not abort the run" \
    || bad "a subdirectory under hooks/ was removed or aborted the sync"

  # workflows/ collision handling — the important one. A source-driven copy
  # loop must never touch a downstream file it doesn't own, even when the
  # filename happens to match.
  cmp -s "$SCRATCH/custom-seed.js" "$DOWN/.claude/workflows/custom.js" \
    && ok "custom.js (no upstream counterpart) is untouched by sync" \
    || bad "custom.js was modified by sync — the copy loop touched a file it doesn't own"
  cmp -s "$SCRATCH/collision-seed.js" "$DOWN/.claude/workflows/code-review-pinned.js" \
    && ok "unmarked code-review-pinned.js (name collision) was NOT overwritten" \
    || bad "sync-repo overwrote a downstream-owned file merely because the filename collided"
  # Match the refusal text, not just the filename — the filename also appears on a
  # routine "created"/"updated" line, so grepping for it alone would pass even if
  # the guard never fired and the file had simply been overwritten.
  grep -q 'NOT agent-kit-owned' "$SCRATCH/sync.log" \
    && ok "sync warns that the colliding workflow is not agent-kit-owned" \
    || bad "sync did not warn about the unmarked code-review-pinned.js collision"

  # The other direction: a MARKED file (agent-kit-owned) must still be
  # updated. A guard that never writes is as broken as one that always writes.
  printf '// agent-kit-owned — installed by agent-kit\nexports.meta = { name: "stale-marked-version" };\n' \
    > "$DOWN/.claude/workflows/code-review-pinned.js"
  bash "$DIR/sync-repo.sh" "$DOWN" > "$SCRATCH/sync2.log" 2>&1
  cmp -s "$DIR/workflows/code-review-pinned.js" "$DOWN/.claude/workflows/code-review-pinned.js" \
    && ok "marked code-review-pinned.js WAS overwritten with the agent-kit version" \
    || bad "sync-repo left a marked (agent-kit-owned) workflow file stale"
  # The sync must have run to completion, not died partway on the subdir.
  [ -f "$DOWN/.claude/.agent-kit-version" ] \
    && ok "sync ran to completion (provenance stamp written)" \
    || bad "sync aborted before the provenance stamp — later steps never ran"
  grep -q 'session-protocol' "$DOWN/.claude/settings.json" && bad "downstream settings.json still references session-protocol" \
    || ok "sync-repo stripped session-protocol from downstream settings.json"
  grep -q 'vercel-env-pull' "$DOWN/.claude/settings.json" && ok "unrelated UserPromptSubmit hook survived sync retirement" \
    || bad "unrelated hook lost during sync retirement"

  bodies_after=$(sed -n '/^---$/,/^---$/!p' /dev/null 2>/dev/null; \
    for f in "$DOWN"/.claude/agents/*.md; do n=$(basename "$f"); { [ "$n" = architect.md ] || [ "$n" = documentarian.md ]; } && continue
      awk 'f{print} /^---$/{c++} c==2 && !f{f=1}' "$f"; done | shasum | cut -d' ' -f1)
  # Compare bodies only (frontmatter is expected to change). architect.md is the repo's
  # own subagent in this fixture, checked separately above.
  bodies_src=$(for f in "$DIR"/agents/*.md; do
      n=$(basename "$f"); [ "$n" = architect.md ] && continue; sed 's/^You are/House-customized. You are/' "$f" \
        | awk 'f{print} /^---$/{c++} c==2 && !f{f=1}'; done | shasum | cut -d' ' -f1)
  [ "$bodies_after" = "$bodies_src" ] && ok "agent bodies byte-identical after sync" \
    || bad "agent bodies were modified by sync"

  miss=0
  for f in "$DOWN"/.claude/agents/*.md; do
    grep -q '^effort:' "$f" || { bad "no effort: patched into $(basename "$f")"; miss=1; }
  done
  [ $miss -eq 0 ] && ok "effort: patched into every downstream agent"

  [ -f "$DOWN/.claude/hooks/git-destruction-guard.mjs" ] && ok "missing hook backfilled" \
    || bad "git-destruction-guard not copied"
  node -e "JSON.parse(require('fs').readFileSync('$DOWN/.claude/settings.json'))" 2>/dev/null \
    && ok "downstream settings.json parses" || bad "downstream settings.json broken"
  grep -q 'vercel-env-pull' "$DOWN/.claude/settings.json" \
    && ok "pre-existing UserPromptSubmit hook preserved" || bad "pre-existing hook clobbered"
  [ -f "$DOWN/.claude/.agent-kit-version" ] && ok "provenance stamp written" \
    || bad "no provenance stamp"

  # The executables the doctrine tells a session to run must travel with it. A
  # cloud session in a synced repo has no agent-kit checkout to fall back on.
  if [ -x "$DOWN/.claude/scripts/landed.sh" ]; then
    ok "sync-repo delivered scripts/landed.sh, executable"
  else
    bad "scripts/landed.sh did not reach the downstream repo — the worktree check would dangle"
  fi
  if [ -f "$DOWN/.claude/scripts/board-runtime/package.json" ] && [ -f "$DOWN/.claude/scripts/board-runtime/package-lock.json" ]; then
    ok "sync-repo delivered scripts/board-runtime manifest and lockfile"
  else
    bad "scripts/board-runtime did not reach the downstream repo"
  fi
  DOWN_BO=$(HOME="$SNH" AGENT_KIT_SKIP_CLI_PROBE=1 node "$DOWN/.claude/scripts/board.mjs" machines --dry-run 2>&1)
  printf '%s' "$DOWN_BO" | grep -q 'would read machines from fleet/machines' \
    && ok "sync-repo delivered board.mjs + machine-registry.mjs runnable together" || bad "downstream board.mjs dry-run: $DOWN_BO"

  # A repo that tracks .claude/hooks/ gives every mission worktree its own copy.
  # --scan must count the repo once, and syncing INTO a worktree must be refused.
  mkdir -p "$DOWN/.claude/worktrees/wt-fake/.claude/hooks"
  cp "$DIR/hooks/git-destruction-guard.mjs" "$DOWN/.claude/worktrees/wt-fake/.claude/hooks/"
  n=$(bash "$DIR/sync-repo.sh" --scan "$SCRATCH" 2>/dev/null | grep -c 'unstamped\|—' || true)
  hits=$(bash "$DIR/sync-repo.sh" --scan "$SCRATCH" 2>/dev/null | grep -c '/.claude/worktrees/' || true)
  [ "$hits" -eq 0 ] && ok "--scan ignores nested mission worktrees" \
    || bad "--scan counted $hits mission worktree(s) as installs"
  if bash "$DIR/sync-repo.sh" "$DOWN/.claude/worktrees/wt-fake" > "$SCRATCH/wt.log" 2>&1; then
    bad "syncing into a worktree was allowed without --allow-worktree"
  else
    ok "syncing into a worktree is refused by default"
  fi
  # ...but permitted deliberately, which is the recommended flow — syncing the
  # main checkout would mean committing from the integration ground.
  if bash "$DIR/sync-repo.sh" "$DOWN/.claude/worktrees/wt-fake" --allow-worktree \
       > "$SCRATCH/wtok.log" 2>&1; then
    ok "--allow-worktree permits a deliberate sync worktree"
  else
    bad "--allow-worktree still refused: $(tail -2 "$SCRATCH/wtok.log")"
  fi

  # The provenance stamp must be in the .gitignore whitelist the tool checks for,
  # or it is written and never tracked.
  printf '.claude/*\n!.claude/agents/\n!.claude/hooks/\n!.claude/commands/\n' > "$DOWN/.gitignore"
  bash "$DIR/sync-repo.sh" "$DOWN" --dry-run > "$SCRATCH/gi.log" 2>&1
  grep -q 'agent-kit-version' "$SCRATCH/gi.log" \
    && ok ".gitignore check flags the missing provenance-stamp whitelist" \
    || bad ".gitignore check ignores the provenance stamp (it would go untracked)"

  # A directory-level ignore (.claude/, /.claude/, .claude) cannot be whitelisted
  # out of, so it must warn rather than pass as "no blanket ignore found".
  gi_missed=""
  for gi_line in '.claude/' '/.claude/' '.claude'; do
    printf 'node_modules/\n%s\n' "$gi_line" > "$DOWN/.gitignore"
    bash "$DIR/sync-repo.sh" "$DOWN" --dry-run > "$SCRATCH/gidir.log" 2>&1
    grep -q 'Git cannot re-include files under an ignored directory' "$SCRATCH/gidir.log" \
      || gi_missed="$gi_missed $gi_line"
  done
  [ -z "$gi_missed" ] \
    && ok ".gitignore check warns on a directory-level .claude ignore (.claude/, /.claude/, .claude)" \
    || bad ".gitignore check missed directory-level ignore:$gi_missed"
  printf '.claude/*\n!.claude/agents/\n' > "$DOWN/.gitignore"
  bash "$DIR/sync-repo.sh" "$DOWN" --dry-run > "$SCRATCH/gidir.log" 2>&1
  grep -q 'Git cannot re-include' "$SCRATCH/gidir.log" \
    && bad ".gitignore check wrongly calls .claude/* a directory-level ignore" \
    || ok ".gitignore check does not mistake .claude/* for a directory-level ignore"
  printf '.claude/*\n!.claude/agents/\n.claude/\n' > "$DOWN/.gitignore"
  bash "$DIR/sync-repo.sh" "$DOWN" --dry-run > "$SCRATCH/giboth.log" 2>&1
  grep -q 'Git cannot re-include' "$SCRATCH/giboth.log" \
    && ok ".gitignore check still flags .claude/ even when .claude/* also appears" \
    || bad ".gitignore check let .claude/* mask a later .claude/ ignore"
  printf '.claude/\n!.claude/\n.claude/*\n!.claude/agents/\n# !.claude/scripts/\n' > "$DOWN/.gitignore"
  bash "$DIR/sync-repo.sh" "$DOWN" --dry-run > "$SCRATCH/girescue.log" 2>&1
  if ! grep -q 'Git cannot re-include' "$SCRATCH/girescue.log" && grep -q '!.claude/scripts/' "$SCRATCH/girescue.log"; then
    ok ".gitignore check honors later !.claude/ rescue and rejects commented allow-lines"
  else
    bad ".gitignore check mishandled !.claude/ rescue or commented allow-lines"
  fi
else
  bad "sync-repo.sh missing"
fi

# ---------------------------------------------------------------------------
section "seat-launch.mjs and ~/.local/bin/{cos,seat} launchers"
# ---------------------------------------------------------------------------
SL_HOME="$SCRATCH/sl-home"; mkdir -p "$SL_HOME/.local/bin"
# Pre-seed an operator-owned `cos` binary and a dangling symlink for `seat`
# to confirm install.sh never clobbers operator files or follows symlinks.
printf '#!/usr/bin/env bash\necho operator-cos\n' > "$SL_HOME/.local/bin/cos"
chmod +x "$SL_HOME/.local/bin/cos"
ln -s "$SCRATCH/does-not-exist-target" "$SL_HOME/.local/bin/seat"
HOME="$SL_HOME" AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 bash "$DIR/install.sh" > "$SCRATCH/sl-install.log" 2>&1
sl_rc=$?
[ "$sl_rc" -eq 0 ] \
  && ok "install.sh exits 0 when ~/.local/bin has operator collisions" \
  || bad "install.sh failed on ~/.local/bin collision (exit $sl_rc)"
grep -q 'operator-cos' "$SL_HOME/.local/bin/cos" \
  && ok "install.sh leaves non-agent-kit-owned ~/.local/bin/cos untouched" \
  || bad "install.sh overwrote operator-owned ~/.local/bin/cos"
[ -L "$SL_HOME/.local/bin/seat" ] && [ ! -e "$SCRATCH/does-not-exist-target" ] \
  && ! grep -q 'seat launchers installed to ~/.local/bin' "$SCRATCH/sl-install.log" \
  && ok "install.sh skips dangling symlink without creating target or claiming install" \
  || bad "install.sh mishandled dangling symlink in ~/.local/bin"

# Symlink pointing to a file that carries `# agent-kit-owned` must also be left untouched.
SL_MARKED="$SCRATCH/marked-target.sh"
printf '#!/usr/bin/env bash\n# agent-kit-owned\necho sentinel\n' > "$SL_MARKED"
SL_HOME_SYM="$SCRATCH/sl-home-sym"; mkdir -p "$SL_HOME_SYM/.local/bin"
ln -s "$SL_MARKED" "$SL_HOME_SYM/.local/bin/cos"
mkdir -p "$SL_HOME_SYM/.local/bin/seat"
HOME="$SL_HOME_SYM" AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 bash "$DIR/install.sh" > "$SCRATCH/sl-sym.log" 2>&1 \
  && [ -L "$SL_HOME_SYM/.local/bin/cos" ] && grep -q 'sentinel' "$SL_MARKED" && [ -d "$SL_HOME_SYM/.local/bin/seat" ] \
  && ok "install.sh skips symlink-to-marked-file and directory collisions safely" \
  || bad "install.sh altered symlink target or directory in ~/.local/bin"

# Fresh HOME install creates both executable shims cleanly.
SL_HOME2="$SCRATCH/sl-home2"; mkdir -p "$SL_HOME2"
HOME="$SL_HOME2" AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 bash "$DIR/install.sh" > "$SCRATCH/sl-install2.log" 2>&1 \
  && [ -x "$SL_HOME2/.local/bin/cos" ] && [ -x "$SL_HOME2/.local/bin/seat" ] \
  && [ "$(sed -n '2p' "$SL_HOME2/.local/bin/cos")" = "# agent-kit-owned" ] \
  && [ "$(sed -n '2p' "$SL_HOME2/.local/bin/seat")" = "# agent-kit-owned" ] \
  && ok "fresh install creates executable agent-kit-owned ~/.local/bin/{cos,seat}" \
  || bad "fresh install missing or malformed ~/.local/bin/{cos,seat}"

# Deterministic git fixture isolated from user global git config / hooks / signing.
SL_REPO="$SCRATCH/acme-portal"; mkdir -p "$SL_REPO"
SL_WT="$SL_REPO/.claude/worktrees/wt-feature"
(
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  git -C "$SL_REPO" init -q -b main \
    && git -C "$SL_REPO" config user.email "test@example.com" \
    && git -C "$SL_REPO" config user.name "Test" \
    && git -C "$SL_REPO" config commit.gpgsign false \
    && touch "$SL_REPO/README.md" \
    && git -C "$SL_REPO" add README.md \
    && git -C "$SL_REPO" commit -q -m init \
    && git -C "$SL_REPO" worktree add -q -b feat/test "$SL_WT"
) && ok "seat-launch deterministic git worktree fixture created" \
  || bad "seat-launch git fixture creation failed"

SL_OUT=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/cos" --dry-run --json)
node -e '
  const p = JSON.parse(process.argv[1]);
  if (
    p.seat !== "ap-cos" ||
    p.role !== "cos" ||
    p.project !== "acme-portal" ||
    !p.prime ||
    !p.prime.includes("`uv run python ~/.claude/scripts/board.py checkin`") ||
    !p.prime.includes("`uv run python ~/.claude/scripts/board.py fetch-handoff`") ||
    !p.prime.includes("`uv run python ~/.claude/scripts/board.py inbox --unread`")
  ) process.exit(1);
' "$SL_OUT" \
  && ok "cos derives two-letter XX-cos (ap-cos) and emits exact startup commands" \
  || bad "cos derivation/prime failed: $SL_OUT"

SL_WT_OUT=$(cd "$SL_WT" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" dev10 --dry-run --json)
node -e '
  const p = JSON.parse(process.argv[1]);
  if (p.seat !== "ap-dev10" || p.role !== "dev" || p.project !== "acme-portal") process.exit(1);
' "$SL_WT_OUT" \
  && ok "seat dev10 inside a worktree resolves main project and double-digit slot (ap-dev10)" \
  || bad "worktree seat dev10 failed: $SL_WT_OUT"

# Nested `--` flattened stems are skipped; hyphenated prefix, mixed-case, and board-only JSON reuse work.
mkdir -p "$SL_HOME2/dev/handoffs/acme-portal/board"
printf '# nested\n' > "$SL_HOME2/dev/handoffs/acme-portal/org--cos.md"
printf '{"seat":"Acme-cos","channel":"acme-portal/status"}\n' > "$SL_HOME2/dev/handoffs/acme-portal/board/acme-cos.json"
SL_BOARD_REUSE=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/cos" --dry-run --json)
SL_BOARD_INHERIT=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" review --dry-run --json)
node -e '
  const a = JSON.parse(process.argv[1]);
  const b = JSON.parse(process.argv[2]);
  if (a.seat !== "Acme-cos" || a.source !== "existing-seat" || b.seat !== "Acme-review" || b.source !== "existing-cos-prefix") process.exit(1);
' "$SL_BOARD_REUSE" "$SL_BOARD_INHERIT" \
  && ok "launcher skips org--cos, preserves mixed-case Board JSON seat (Acme-cos), and inherits prefix" \
  || bad "board JSON / mixed-case reuse failed: $SL_BOARD_REUSE / $SL_BOARD_INHERIT"

# Hyphenated non-cos handoff (`acme-portal-dev.md`) inherits `acme-portal` prefix via lastIndexOf('-').
rm -rf "$SL_HOME2/dev/handoffs/acme-portal"
mkdir -p "$SL_HOME2/dev/handoffs/acme-portal"
printf '# dev handoff\n' > "$SL_HOME2/dev/handoffs/acme-portal/acme-portal-dev.md"
SL_HYPH=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/cos" --dry-run --json)
node -e '
  const p = JSON.parse(process.argv[1]);
  if (p.seat !== "acme-portal-cos" || p.source !== "existing-prefix") process.exit(1);
' "$SL_HYPH" \
  && ok "cos inherits hyphenated prefix from existing non-cos handoff (acme-portal-dev -> acme-portal-cos)" \
  || bad "hyphenated prefix inheritance failed: $SL_HYPH"

# Ops exact checkin + fetch-handoff channel flags, `seat ops ops` -> ops, `seat ops2` rejected, explicit override & --no-prime.
SL_EXP=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/cos" my --no-prime --dry-run --json -- --model opus)
SL_OPS=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" ops --dry-run --json)
SL_OPS_EXPLICIT=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" ops ops --dry-run --json)
node -e '
  const a = JSON.parse(process.argv[1]);
  const b = JSON.parse(process.argv[2]);
  const c = JSON.parse(process.argv[3]);
  if (a.seat !== "my-cos" || a.prime !== null || !a.claudeArgs.includes("--model") || !a.claudeArgs.includes("opus")) process.exit(1);
  if (
    b.seat !== "ops" ||
    b.role !== "ops" ||
    !b.prime.includes("`uv run python ~/.claude/scripts/board.py checkin --channel agent-kit/status`") ||
    !b.prime.includes("`uv run python ~/.claude/scripts/board.py fetch-handoff --channel agent-kit/status`")
  ) process.exit(1);
  if (c.seat !== "ops") process.exit(1);
' "$SL_EXP" "$SL_OPS" "$SL_OPS_EXPLICIT" \
  && ok "ops primes both checkin and fetch-handoff on agent-kit/status; seat ops ops resolves to ops" \
  || bad "ops/explicit launch plan failed: $SL_EXP / $SL_OPS / $SL_OPS_EXPLICIT"

# Negative CLI cases: ops2 rejected, missing --cwd value rejected, nonexistent --cwd rejected.
! (cd "$SL_REPO" && HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" ops2 --dry-run >/dev/null 2>&1) \
  && ! (cd "$SL_REPO" && HOME="$SL_HOME2" "$SL_HOME2/.local/bin/cos" --cwd --dry-run >/dev/null 2>&1) \
  && ! (cd "$SL_REPO" && HOME="$SL_HOME2" "$SL_HOME2/.local/bin/cos" --cwd "$SCRATCH/no-such-dir" --dry-run >/dev/null 2>&1) \
  && ok "seat-launch rejects ops2, missing --cwd value, and nonexistent --cwd" \
  || bad "seat-launch accepted invalid role or --cwd input"

# Verify real execution path + signal exit propagation using fake claude binaries.
FAKE_CLAUDE="$SCRATCH/fake-claude.sh"
cat > "$FAKE_CLAUDE" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$FAKE_CLAUDE_LOG"
EOF
chmod +x "$FAKE_CLAUDE"
FAKE_CLAUDE_LOG="$SCRATCH/fake-claude.log"
(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" AGENT_KIT_CLAUDE_BIN="$FAKE_CLAUDE" FAKE_CLAUDE_LOG="$FAKE_CLAUDE_LOG" "$SL_HOME2/.local/bin/cos" zx)
grep -qx -- '--agent' "$FAKE_CLAUDE_LOG" \
  && grep -qx -- 'cos' "$FAKE_CLAUDE_LOG" \
  && grep -qx -- '-n' "$FAKE_CLAUDE_LOG" \
  && grep -qx -- 'zx-cos' "$FAKE_CLAUDE_LOG" \
  && grep -q -- 'board.py checkin' "$FAKE_CLAUDE_LOG" \
  && ok "cos shim invokes claude with --agent cos -n zx-cos and startup prime prompt" \
  || bad "fake claude invocation args wrong: $(cat "$FAKE_CLAUDE_LOG" 2>/dev/null)"

FAKE_SIG="$SCRATCH/fake-claude-sig.sh"
cat > "$FAKE_SIG" <<'EOF'
#!/usr/bin/env bash
kill -TERM $$
EOF
chmod +x "$FAKE_SIG"
if (cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" AGENT_KIT_CLAUDE_BIN="$FAKE_SIG" "$SL_HOME2/.local/bin/cos" zx >/dev/null 2>&1); then
  bad "seat-launch exited 0 when child terminated by SIGTERM"
else
  ok "seat-launch exits nonzero when child is terminated by signal"
fi

# ---------------------------------------------------------------------------
section "multi-runtime seats (Antigravity agy & Grok Build grok)"
# 1. Dry-run plans for --runtime agy / --agy / --gemini and --runtime grok / --grok.
SL_AGY=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" review ap-review2 --runtime agy --dry-run --json)
SL_GROK=$(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" dev ap-dev2 --grok --dry-run --json)
node -e '
  const a = JSON.parse(process.argv[1]);
  const g = JSON.parse(process.argv[2]);
  if (a.runtime !== "gemini" || a.seat !== "ap-review2" || a.role !== "review") process.exit(1);
  if (a.args[0] !== "-i" || !String(a.args[1]).includes("ap-review2")) process.exit(1);
  if (a.env.AGENT_KIT_SEAT !== "ap-review2" || a.env.AGENT_KIT_RUNTIME !== "gemini") process.exit(1);
  if (g.runtime !== "grok" || g.seat !== "ap-dev2" || g.role !== "dev") process.exit(1);
  if (g.args[0] !== "--rules" || !String(g.args[1]).includes("ap-dev2")) process.exit(1);
  if (g.env.AGENT_KIT_SEAT !== "ap-dev2" || g.env.AGENT_KIT_RUNTIME !== "grok") process.exit(1);
' "$SL_AGY" "$SL_GROK" \
  && ok "seat --runtime agy and --grok build interactive TUI args and AGENT_KIT_* env" \
  || bad "multi-runtime dry-run plan wrong: $SL_AGY / $SL_GROK"

# 2. Conflicting or unknown runtime flags rejected; Claude strips inherited AGENT_KIT_* env vars.
! (cd "$SL_REPO" && HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" dev --agy --grok --dry-run >/dev/null 2>&1) \
  && ! (cd "$SL_REPO" && HOME="$SL_HOME2" "$SL_HOME2/.local/bin/seat" dev --runtime invalid --dry-run >/dev/null 2>&1) \
  && ok "seat-launch rejects conflicting and unknown --runtime values" \
  || bad "seat-launch accepted invalid or conflicting runtime flags"

FAKE_ENV_CLAUDE="$SCRATCH/fake-env-claude.sh"
cat > "$FAKE_ENV_CLAUDE" <<'EOF'
#!/usr/bin/env bash
printf '%s|%s|%s\n' "${AGENT_KIT_SEAT:-}" "${AGENT_KIT_ROLE:-}" "${AGENT_KIT_RUNTIME:-}" > "$FAKE_ENV_CLAUDE_LOG"
EOF
chmod +x "$FAKE_ENV_CLAUDE"
FAKE_ENV_CLAUDE_LOG="$SCRATCH/fake-env-claude.log"
(cd "$SL_REPO" && env -u AGENT_KIT_HANDOFFS_DIR HOME="$SL_HOME2" AGENT_KIT_SEAT="stale-seat" AGENT_KIT_ROLE="review" AGENT_KIT_RUNTIME="gemini" AGENT_KIT_CLAUDE_BIN="$FAKE_ENV_CLAUDE" FAKE_ENV_CLAUDE_LOG="$FAKE_ENV_CLAUDE_LOG" "$SL_HOME2/.local/bin/cos" zx)
[ "$(cat "$FAKE_ENV_CLAUDE_LOG")" = "||" ] \
  && ok "Claude launch strips inherited AGENT_KIT_* env vars" \
  || bad "Claude launch leaked inherited AGENT_KIT_* env: $(cat "$FAKE_ENV_CLAUDE_LOG" 2>/dev/null)"

# 3. seat.py resolves AGENT_KIT_SEAT / AGENT_KIT_ROLE / AGENT_KIT_RUNTIME without ps.
SEAT_PY_OUT=$(cd "$SL_REPO" && env HOME="$SL_HOME2" AGENT_KIT_SEAT="ap-review2" AGENT_KIT_ROLE="review" AGENT_KIT_RUNTIME="agy" python3 "$DIR/scripts/seat.py")
echo "$SEAT_PY_OUT" | grep -q 'seat: ap-review2' \
  && echo "$SEAT_PY_OUT" | grep -q 'role: review' \
  && echo "$SEAT_PY_OUT" | grep -q 'runtime: gemini' \
  && ok "seat.py resolves AGENT_KIT_SEAT/ROLE/RUNTIME fallback cleanly" \
  || bad "seat.py env fallback output wrong: $SEAT_PY_OUT"

# 4. runtime-session-start.mjs emits Antigravity injectSteps JSON and stays silent when unset.
AGY_HOOK_OUT=$(cd "$SL_REPO" && env -u AGENT_KIT_LAUNCH_ID -u AGENT_KIT_LAUNCHER_PID -u AGENT_KIT_LAUNCHER_PORT -u AGENT_KIT_LAUNCHER_START -u AGENT_KIT_LAUNCHER_LOCK -u AGENT_KIT_THREAD_FILE -u GROK_HOOK_EVENT -u GROK_WORKSPACE_ROOT HOME="$SL_HOME2" AGENT_KIT_NO_BOARD=1 AGENT_KIT_SEAT="ap-review2" AGENT_KIT_ROLE="review" AGENT_KIT_RUNTIME="gemini" AGENT_KIT_CHECKIN_AT="$(node -e 'console.log(Date.now())')" node "$DIR/hooks/runtime-session-start.mjs")
UNSET_HOOK_OUT=$(cd "$SL_REPO" && env -u AGENT_KIT_SEAT -u AGENT_KIT_ROLE -u AGENT_KIT_RUNTIME -u AGENT_KIT_LAUNCH_ID -u AGENT_KIT_LAUNCHER_PID -u AGENT_KIT_LAUNCHER_PORT -u AGENT_KIT_LAUNCHER_START -u AGENT_KIT_LAUNCHER_LOCK -u AGENT_KIT_THREAD_FILE -u GROK_HOOK_EVENT -u GROK_WORKSPACE_ROOT HOME="$SL_HOME2" node "$DIR/hooks/runtime-session-start.mjs")
node -e '
  const out = JSON.parse(process.argv[1]);
  const msg = out?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  if (!msg.includes("ap-review2") || !msg.includes("review") || !msg.includes("gemini")) process.exit(1);
' "$AGY_HOOK_OUT" \
  && [ -z "$UNSET_HOOK_OUT" ] \
  && ok "runtime-session-start.mjs injects Antigravity seat context and is silent when unset" \
  || bad "runtime-session-start.mjs output wrong: $AGY_HOOK_OUT / $UNSET_HOOK_OUT"

# 5. board-reminder.mjs is silent when GROK_HOOK_EVENT is set (even with a valid Claude payload).
mkdir -p "$SL_HOME2/.claude/sessions"
printf '{"pid":%s,"sessionId":"sess-grok-guard","cwd":"%s","name":"ap-dev"}\n' "$$" "$SL_REPO" > "$SL_HOME2/.claude/sessions/$$.json"
GROK_REM_OUT=$(printf '{"session_id":"sess-grok-guard","cwd":"%s"}' "$SL_REPO" | env HOME="$SL_HOME2" GROK_HOOK_EVENT="Stop" BOARD_URL="http://127.0.0.1:1" node "$DIR/hooks/board-reminder.mjs")
[ -z "$GROK_REM_OUT" ] \
  && ok "board-reminder.mjs stays silent when invoked under Grok Build" \
  || bad "board-reminder.mjs emitted output under GROK_HOOK_EVENT: $GROK_REM_OUT"

# 6. install.sh + merge-runtime-hooks.mjs preserves operator hooks and writes installer-owned rules.
RT_HOME="$SCRATCH/rt-home"
mkdir -p "$RT_HOME/.gemini/config" "$RT_HOME/.grok/hooks"
cat > "$RT_HOME/.gemini/config/hooks.json" <<'EOF'
{
  "operator-custom": {
    "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "echo custom"}]}]
  }
}
EOF
cat > "$RT_HOME/.grok/hooks/operator-custom.json" <<'EOF'
{"hooks": {"PreToolUse": []}}
EOF
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$RT_HOME" bash "$DIR/install.sh" >/dev/null
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$RT_HOME" bash "$DIR/install.sh" >/dev/null
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const home = process.argv[1];
  const gem = JSON.parse(fs.readFileSync(path.join(home, ".gemini/config/hooks.json"), "utf8"));
  const gemStart = gem["agent-kit"]?.SessionStart?.[0];
  if (!gem["operator-custom"] || gemStart?.type !== "command" || !gemStart?.command?.includes("runtime-session-start.mjs") || gemStart.hooks) process.exit(1);
  const grok = JSON.parse(fs.readFileSync(path.join(home, ".grok/hooks/agent-kit.json"), "utf8"));
  if (!grok.hooks?.SessionStart?.length || !grok.hooks?.SessionEnd?.length) process.exit(1);
  if (!fs.existsSync(path.join(home, ".grok/hooks/operator-custom.json"))) process.exit(1);
  const gemRule = fs.readFileSync(path.join(home, ".gemini/config/rules/agent-kit-board.md"), "utf8");
  if (!gemRule.startsWith("---\ntrigger: always_on\n")) process.exit(1);
  if (!fs.existsSync(path.join(home, ".grok/rules/agent-kit-board.md"))) process.exit(1);
' "$RT_HOME" \
  && ok "install.sh merges Antigravity/Grok hooks non-destructively and installs global rules idempotently" \
  || bad "runtime hook/rule installation failed in $RT_HOME"

# 7. merge-runtime-hooks.mjs refuses to clobber malformed JSON, symlinks, or symlinked parents.
BAD_RT_HOME="$SCRATCH/bad-rt-home"
mkdir -p "$BAD_RT_HOME/.gemini/config" "$BAD_RT_HOME/.grok/hooks"
printf '{broken json' > "$BAD_RT_HOME/.gemini/config/hooks.json"
printf '{broken grok' > "$BAD_RT_HOME/.grok/hooks/agent-kit.json"
HOME="$BAD_RT_HOME" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
BAD_RT_HOME2="$SCRATCH/bad-rt-home2"
mkdir -p "$BAD_RT_HOME2/.gemini" "$BAD_RT_HOME2/.grok/hooks"
ln -s /tmp "$BAD_RT_HOME2/.gemini/config"
ln -s /tmp/nope "$BAD_RT_HOME2/.grok/hooks/agent-kit.json"
HOME="$BAD_RT_HOME2" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
[ "$(cat "$BAD_RT_HOME/.gemini/config/hooks.json")" = "{broken json" ] \
  && [ "$(cat "$BAD_RT_HOME/.grok/hooks/agent-kit.json")" = "{broken grok" ] \
  && [ -L "$BAD_RT_HOME2/.grok/hooks/agent-kit.json" ] \
  && ok "merge-runtime-hooks.mjs leaves malformed JSON, symlinks, and symlinked parents untouched" \
  || bad "merge-runtime-hooks.mjs modified malformed JSON or symlink"

# 8. seat-launch.mjs rejects headless flags for non-Claude runtimes and propagates --no-board.
if node "$DIR/scripts/seat-launch.mjs" review --agy --cwd "$SL_REPO" --dry-run -- -p "headless" >/dev/null 2>&1; then
  bad "seat-launch.mjs allowed headless -p flag on Antigravity"
elif node "$DIR/scripts/seat-launch.mjs" dev --grok --cwd "$SL_REPO" --dry-run -- --single >/dev/null 2>&1; then
  bad "seat-launch.mjs allowed headless --single flag on Grok"
else
  NOBOARD_JSON=$(HOME="$SL_HOME2" node "$DIR/scripts/seat-launch.mjs" review --agy --no-board --cwd "$SL_REPO" --dry-run --json)
  node -e '
    const p = JSON.parse(process.argv[1]);
    if (!p.noBoard || p.env.AGENT_KIT_NO_BOARD !== "1" || p.prime.includes("fetch-handoff")) process.exit(1);
  ' "$NOBOARD_JSON" \
    && ok "seat-launch.mjs blocks headless non-Claude flags and propagates --no-board" \
    || bad "seat-launch.mjs --no-board plan wrong: $NOBOARD_JSON"
fi

# 9. install.sh fails fast before mutating $HOME when node is not on PATH.
NO_NODE_HOME="$SCRATCH/no-node-home"
NO_NODE_BIN="$SCRATCH/no-node-bin"
mkdir -p "$NO_NODE_HOME" "$NO_NODE_BIN"
for tool in bash sh dirname; do
  tp="$(command -v "$tool" 2>/dev/null || true)"
  [ -n "$tp" ] && [ -x "$tp" ] && ln -sf "$tp" "$NO_NODE_BIN/$tool"
done
if AGENT_KIT_NO_PATH_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$NO_NODE_HOME" PATH="$NO_NODE_BIN" "$NO_NODE_BIN/bash" "$DIR/install.sh" >"$SCRATCH/no-node.log" 2>&1; then
  bad "install.sh exited 0 without node on PATH"
elif [ -d "$NO_NODE_HOME/.claude" ]; then
  bad "install.sh created ~/.claude before failing on missing node"
else
  grep -qi "node not found" "$SCRATCH/no-node.log" \
    && ok "install.sh fails fast without mutating HOME when node is missing" \
    || bad "install.sh missing-node error unclear: $(cat "$SCRATCH/no-node.log")"
fi

# 10. charters/cos.md explicitly mandates new Herdr tabs (never split panes) for seats.
grep -q "herdr tab create" "$DIR/charters/cos.md" \
  && grep -qi "never.*split pane" "$DIR/charters/cos.md" \
  && ok "charters/cos.md requires separate Herdr tabs (never split panes) for seats" \
  || bad "charters/cos.md must mandate herdr tab create and forbid split panes"

# 11. merge-runtime-hooks.mjs / install.sh merges Antigravity sandbox permissions.allow non-destructively.
AGY_SET_HOME="$SCRATCH/agy-set-home"
mkdir -p "$AGY_SET_HOME/.gemini/antigravity-cli"
cat > "$AGY_SET_HOME/.gemini/antigravity-cli/settings.json" <<'EOF'
{
  "agentMode": "auto",
  "permissions": {
    "allow": [
      "command(git diff)"
    ],
    "deny": [
      "command(sudo)"
    ]
  }
}
EOF
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$AGY_SET_HOME" bash "$DIR/install.sh" >/dev/null
AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 HOME="$AGY_SET_HOME" bash "$DIR/install.sh" >"$SCRATCH/agy-set-rerun.log" 2>&1
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const home = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), "utf8"));
  const norm = (p) => path.resolve(p).replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
  const want = [
    "command(git diff)",
    `read_file(${norm(path.join(home, ".claude/scripts"))})`,
    `read_file(${norm(path.join(home, ".claude/lib/board"))})`,
    `read_file(${norm(path.join(home, ".claude/charters"))})`,
    `write_file(${norm(path.join(home, "dev/handoffs"))})`,
  ];
  if (cfg.agentMode !== "auto") process.exit(1);
  if (JSON.stringify(cfg.permissions?.deny) !== JSON.stringify(["command(sudo)"])) process.exit(1);
  if (JSON.stringify(cfg.permissions?.allow) !== JSON.stringify(want)) process.exit(1);
' "$AGY_SET_HOME" \
  && grep -q 'antigravity settings.json: sandbox allow-list already current' "$SCRATCH/agy-set-rerun.log" \
  && ok "install.sh merges Antigravity sandbox permissions.allow non-destructively and idempotently" \
  || bad "Antigravity sandbox settings merge failed in $AGY_SET_HOME"

# Guard: malformed JSON, non-object permissions, non-array allow, symlinks, and symlinked parents stay untouched.
AGY_BAD1="$SCRATCH/agy-bad1"; mkdir -p "$AGY_BAD1/.gemini/antigravity-cli"
printf '{broken' > "$AGY_BAD1/.gemini/antigravity-cli/settings.json"
AGY_BAD2="$SCRATCH/agy-bad2"; mkdir -p "$AGY_BAD2/.gemini/antigravity-cli"
printf '{"permissions": "nope"}\n' > "$AGY_BAD2/.gemini/antigravity-cli/settings.json"
AGY_BAD3="$SCRATCH/agy-bad3"; mkdir -p "$AGY_BAD3/.gemini/antigravity-cli"
printf '{"permissions": {"allow": "nope"}}\n' > "$AGY_BAD3/.gemini/antigravity-cli/settings.json"
AGY_BAD4="$SCRATCH/agy-bad4"; mkdir -p "$AGY_BAD4/.gemini"
ln -s /tmp "$AGY_BAD4/.gemini/antigravity-cli"
AGY_BAD5="$SCRATCH/agy-bad5"; mkdir -p "$AGY_BAD5/.gemini/antigravity-cli"
ln -s /tmp/nope-agy "$AGY_BAD5/.gemini/antigravity-cli/settings.json"
HOME="$AGY_BAD1" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
HOME="$AGY_BAD2" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
HOME="$AGY_BAD3" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
HOME="$AGY_BAD4" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
HOME="$AGY_BAD5" node "$DIR/settings/merge-runtime-hooks.mjs" >/dev/null 2>&1
[ "$(cat "$AGY_BAD1/.gemini/antigravity-cli/settings.json")" = "{broken" ] \
  && [ "$(cat "$AGY_BAD2/.gemini/antigravity-cli/settings.json")" = '{"permissions": "nope"}' ] \
  && [ "$(cat "$AGY_BAD3/.gemini/antigravity-cli/settings.json")" = '{"permissions": {"allow": "nope"}}' ] \
  && [ -L "$AGY_BAD4/.gemini/antigravity-cli" ] \
  && [ -L "$AGY_BAD5/.gemini/antigravity-cli/settings.json" ] \
  && ok "merge-runtime-hooks.mjs refuses to clobber malformed Antigravity settings or symlinks" \
  || bad "merge-runtime-hooks.mjs modified malformed Antigravity settings or symlink"

# 12. seat-launch.mjs forwards unset BOARD_SCOPE / BOARD_URL from ~/.claude/settings.json to agy/grok only.
FWD_HOME="$SCRATCH/fwd-verify-home"; mkdir -p "$FWD_HOME/.claude"
cat > "$FWD_HOME/.claude/settings.json" <<'EOF'
{"env":{"BOARD_SCOPE":"acme-team","BOARD_URL":"https://api.vercel.com/v1/messageboard/boards/b1?teamId=t1","BOARD_TOKEN":"secret-nope"}}
EOF
FWD_AGY=$(cd "$SL_REPO" && env -u AGENT_KIT_NO_BOARD -u BOARD_SCOPE -u BOARD_URL -u BOARD_NAME -u BOARD_TOKEN -u AGENT_KIT_HANDOFFS_DIR HOME="$FWD_HOME" node "$DIR/scripts/seat-launch.mjs" review --agy --dry-run --json)
FWD_CLAUDE=$(cd "$SL_REPO" && env -u AGENT_KIT_NO_BOARD -u BOARD_SCOPE -u BOARD_URL -u BOARD_NAME -u BOARD_TOKEN -u AGENT_KIT_HANDOFFS_DIR HOME="$FWD_HOME" node "$DIR/scripts/seat-launch.mjs" dev --dry-run --json)
FWD_OVERRIDE=$(cd "$SL_REPO" && env -u AGENT_KIT_NO_BOARD -u BOARD_SCOPE -u BOARD_NAME -u BOARD_TOKEN -u AGENT_KIT_HANDOFFS_DIR HOME="$FWD_HOME" BOARD_URL="http://127.0.0.1:4321" node "$DIR/scripts/seat-launch.mjs" dev --grok --dry-run --json)
node -e '
  const a = JSON.parse(process.argv[1]);
  const c = JSON.parse(process.argv[2]);
  const o = JSON.parse(process.argv[3]);
  if (a.env.BOARD_SCOPE !== "acme-team" || !a.env.BOARD_URL || a.env.BOARD_TOKEN) process.exit(1);
  if (c.env.BOARD_SCOPE || c.env.BOARD_URL) process.exit(1);
  if (o.env.BOARD_SCOPE || o.env.BOARD_URL) process.exit(1);
' "$FWD_AGY" "$FWD_CLAUDE" "$FWD_OVERRIDE" \
  && ok "seat-launch.mjs forwards unset BOARD_SCOPE/BOARD_URL to agy/grok without leaking BOARD_TOKEN" \
  || bad "seat-launch.mjs BOARD_* forwarding check failed: $FWD_AGY / $FWD_CLAUDE / $FWD_OVERRIDE"

# 13. install.sh probes nvm (alias/default, chained alias, unreadable alias fallback, broken-binary skip), volta, fnm, mise, asdf.
REAL_NODE_BIN="$(node -p 'process.execPath')"
NODE_FREE_BIN="$SCRATCH/node-free-bin"
mkdir -p "$NODE_FREE_BIN"
for tool in bash sh dirname basename mkdir cp find chmod rm grep head sed cat mv mktemp awk tr uname readlink ln; do
  tp="$(command -v "$tool" 2>/dev/null || true)"
  [ -n "$tp" ] && [ -x "$tp" ] && ln -sf "$tp" "$NODE_FREE_BIN/$tool"
done

make_tagged_node() {
  local dest="$1" tag="$2"
  mkdir -p "$(dirname "$dest")"
  cat > "$dest" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" != "--version" ]; then
  printf '%s\n' "$tag" >> "\$PROBE_PICKED_LOG"
fi
exec "$REAL_NODE_BIN" "\$@"
EOF
  chmod +x "$dest"
}

# (a) nvm chained alias/default -> major prefix 24 selects v24.22.1 over v24.14.1 and v26.0.0.
NVM_HOME="$SCRATCH/nvm-home"
mkdir -p "$NVM_HOME/.nvm/alias/lts"
printf 'lts/*\n' > "$NVM_HOME/.nvm/alias/default"
printf '24\n' > "$NVM_HOME/.nvm/alias/lts/*"
make_tagged_node "$NVM_HOME/.nvm/versions/node/v24.14.1/bin/node" "nvm-24.14.1"
make_tagged_node "$NVM_HOME/.nvm/versions/node/v24.22.1/bin/node" "nvm-24.22.1"
make_tagged_node "$NVM_HOME/.nvm/versions/node/v26.0.0/bin/node" "nvm-26.0.0"
NVM_LOG="$SCRATCH/nvm-picked.log"; : > "$NVM_LOG"
env -i HOME="$NVM_HOME" PATH="$NODE_FREE_BIN" PROBE_PICKED_LOG="$NVM_LOG" \
  AGENT_KIT_NO_SYSTEM_NODE_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 \
  "$NODE_FREE_BIN/bash" "$DIR/install.sh" >"$SCRATCH/nvm-install.log" 2>&1 \
  && grep -qx "nvm-24.22.1" "$NVM_LOG" \
  && ! grep -qx "nvm-24.14.1" "$NVM_LOG" \
  && ! grep -qx "nvm-26.0.0" "$NVM_LOG" \
  && [ -f "$NVM_HOME/.claude/settings.json" ] \
  && ok "install.sh probes nvm chained alias/default and picks highest matching semver (v24.22.1)" \
  || bad "install.sh nvm alias probe failed: $(cat "$NVM_LOG" 2>/dev/null) / $(cat "$SCRATCH/nvm-install.log" 2>/dev/null)"

# (b) nvm with unreadable alias/default skips broken higher version and falls back to highest runnable semver.
NVM_FB_HOME="$SCRATCH/nvm-fb-home"
mkdir -p "$NVM_FB_HOME/.nvm/alias" "$NVM_FB_HOME/.nvm/versions/node/v26.1.0/bin"
printf '22\n' > "$NVM_FB_HOME/.nvm/alias/default"
chmod 000 "$NVM_FB_HOME/.nvm/alias/default"
# Root containers bypass chmod 000; remove the alias file if still readable so fallback still exercises.
if [ -r "$NVM_FB_HOME/.nvm/alias/default" ]; then
  rm -f "$NVM_FB_HOME/.nvm/alias/default"
fi
printf '#!/usr/bin/env bash\nexit 127\n' > "$NVM_FB_HOME/.nvm/versions/node/v26.1.0/bin/node"
chmod +x "$NVM_FB_HOME/.nvm/versions/node/v26.1.0/bin/node"
make_tagged_node "$NVM_FB_HOME/.nvm/versions/node/v22.9.0/bin/node" "nvm-22.9.0"
make_tagged_node "$NVM_FB_HOME/.nvm/versions/node/v24.2.0/bin/node" "nvm-24.2.0"
NVM_FB_LOG="$SCRATCH/nvm-fb-picked.log"; : > "$NVM_FB_LOG"
env -i HOME="$NVM_FB_HOME" PATH="$NODE_FREE_BIN" PROBE_PICKED_LOG="$NVM_FB_LOG" \
  AGENT_KIT_NO_SYSTEM_NODE_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 \
  "$NODE_FREE_BIN/bash" "$DIR/install.sh" >"$SCRATCH/nvm-fb-install.log" 2>&1 \
  && grep -qx "nvm-24.2.0" "$NVM_FB_LOG" \
  && ! grep -qx "nvm-22.9.0" "$NVM_FB_LOG" \
  && ok "install.sh nvm fallback handles unreadable alias, skips non-runnable node, and picks highest semver" \
  || bad "install.sh nvm fallback failed: $(cat "$NVM_FB_LOG" 2>/dev/null) / $(cat "$SCRATCH/nvm-fb-install.log" 2>/dev/null)"
chmod 644 "$NVM_FB_HOME/.nvm/alias/default" 2>/dev/null || true

# (c) volta, fnm (node-versions), mise, and asdf probing works over node-free SSH PATH.
VOLTA_TEST_HOME="$SCRATCH/volta-home"
make_tagged_node "$VOLTA_TEST_HOME/.volta/bin/node" "volta-node"
VOLTA_LOG="$SCRATCH/volta-picked.log"; : > "$VOLTA_LOG"
FNM_TEST_HOME="$SCRATCH/fnm-home"
make_tagged_node "$FNM_TEST_HOME/.local/share/fnm/node-versions/v24.5.0/installation/bin/node" "fnm-24.5.0"
FNM_LOG="$SCRATCH/fnm-picked.log"; : > "$FNM_LOG"
MISE_TEST_HOME="$SCRATCH/mise-home"
make_tagged_node "$MISE_TEST_HOME/.local/share/mise/shims/node" "mise-node"
MISE_LOG="$SCRATCH/mise-picked.log"; : > "$MISE_LOG"
ASDF_TEST_HOME="$SCRATCH/asdf-home"
make_tagged_node "$ASDF_TEST_HOME/.asdf/shims/node" "asdf-node"
ASDF_LOG="$SCRATCH/asdf-picked.log"; : > "$ASDF_LOG"
env -i HOME="$VOLTA_TEST_HOME" PATH="$NODE_FREE_BIN" PROBE_PICKED_LOG="$VOLTA_LOG" \
  AGENT_KIT_NO_SYSTEM_NODE_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 \
  "$NODE_FREE_BIN/bash" "$DIR/install.sh" >/dev/null 2>&1 \
  && grep -qx "volta-node" "$VOLTA_LOG" \
  && env -i HOME="$FNM_TEST_HOME" PATH="$NODE_FREE_BIN" PROBE_PICKED_LOG="$FNM_LOG" \
    AGENT_KIT_NO_SYSTEM_NODE_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 \
    "$NODE_FREE_BIN/bash" "$DIR/install.sh" >/dev/null 2>&1 \
  && grep -qx "fnm-24.5.0" "$FNM_LOG" \
  && env -i HOME="$MISE_TEST_HOME" PATH="$NODE_FREE_BIN" PROBE_PICKED_LOG="$MISE_LOG" \
    AGENT_KIT_NO_SYSTEM_NODE_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 \
    "$NODE_FREE_BIN/bash" "$DIR/install.sh" >/dev/null 2>&1 \
  && grep -qx "mise-node" "$MISE_LOG" \
  && env -i HOME="$ASDF_TEST_HOME" PATH="$NODE_FREE_BIN" PROBE_PICKED_LOG="$ASDF_LOG" \
    AGENT_KIT_NO_SYSTEM_NODE_PROBE=1 AGENT_KIT_SKIP_VERIFY=1 AGENT_KIT_SKIP_NPM=1 \
    "$NODE_FREE_BIN/bash" "$DIR/install.sh" >/dev/null 2>&1 \
  && grep -qx "asdf-node" "$ASDF_LOG" \
  && ok "install.sh probes volta, fnm, mise, and asdf over node-free non-interactive PATH" \
  || bad "install.sh version-manager probe failed: volta=$(cat "$VOLTA_LOG" 2>/dev/null) fnm=$(cat "$FNM_LOG" 2>/dev/null) mise=$(cat "$MISE_LOG" 2>/dev/null) asdf=$(cat "$ASDF_LOG" 2>/dev/null)"

# ---------------------------------------------------------------------------
printf '\n'
# ---------------------------------------------------------------------------
# The README quotes a check count, and a hand-maintained number drifts the moment
# anyone adds a check — it already shipped stale twice on the branch that added
# this section. Assert it instead of trusting it. `+ 1` accounts for this check's
# own PASS, which has not been emitted yet.
section "README documents the real check count"
doc_count=$(grep -oE '^[0-9]+ checks:' "$DIR/README.md" | head -1 | grep -oE '^[0-9]+' || true)
# Count FAILures too. Comparing against passes alone reported a spurious count
# mismatch whenever an earlier check failed — a second, misleading failure
# stacked on top of the real one.
expected=$((passes + fail + 1))
if [ -z "$doc_count" ]; then
  bad "README has no '<N> checks:' line to compare against"
elif [ "$doc_count" -eq "$expected" ]; then
  ok "README says $doc_count checks, and $expected ran"
else
  bad "README says $doc_count checks but $expected ran — update the count in README.md"
fi

if [ "$fail" -eq 0 ]; then
  echo "verify.sh: ALL CHECKS PASSED ($passes checks)"
  exit 0
else
  echo "verify.sh: $fail CHECK(S) FAILED"
  exit 1
fi
