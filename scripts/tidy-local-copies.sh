#!/bin/zsh
# Removes stale Scarlet worktrees and branches (see "Always work from the latest main" in AGENTS.md). Safe by construction:
#  - a worktree goes only if it has no uncommitted or untracked changes, its commit is already in origin/main,
#    no running process is working inside it, and nothing in it has moved in the last 3 hours;
#  - a branch goes only if it is already in origin/main and no worktree has it checked out.
# Anything with unsaved or unmerged work is kept and listed in /tmp/scarlet-kept.txt.
# Pass --dry-run to only list.
# Pass --prune-caches to also remove regenerable build caches (node_modules, Rust target/, *.tsbuildinfo) from kept
# worktrees that are not in use and have not changed in the last 24 hours; tracked and untracked source files stay.
# macOS (uses lsof and BSD stat).
set -u
REPO=$(git -C "$(dirname "$0")" worktree list --porcelain | awk '/^worktree /{print substr($0,10); exit}')
DRY=""
PRUNE_CACHES=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY="--dry-run" ;;
    --prune-caches) PRUNE_CACHES=1 ;;
    *) echo "Usage: $0 [--dry-run] [--prune-caches]" >&2; exit 2 ;;
  esac
done
cd $REPO || exit 1
git fetch -q --prune origin
lsof -a -d cwd -Fn 2>/dev/null | grep '^n' | sed 's/^n//' | sort -u > /tmp/scarlet-cwds.txt

removed=0; kept_dirty=0; kept_unmerged=0; kept_busy=0; kept_away=0
caches_pruned=0; caches_kb=0
typeset -a keep

prune_worktree_caches() {
  local wt="$1"
  local gd="$2"
  local now="$3"
  [ "$PRUNE_CACHES" -eq 1 ] || return 0
  # Leave caches intact while a worktree was touched in the last 24 hours.
  local newest
  newest=$(stat -f %m "$gd/HEAD" "$gd/index" "$wt" "$wt/node_modules" "$wt/apps/desktop/src-tauri/target" 2>/dev/null | sort -rn | head -1)
  if [ -n "$newest" ] && [ $(( now - newest )) -lt 86400 ]; then
    return 0
  fi
  local -a targets
  targets=(
    "$wt"/node_modules(N)
    "$wt"/apps/*/node_modules(N)
    "$wt"/packages/*/node_modules(N)
    "$wt"/evals/node_modules(N)
    "$wt"/apps/desktop/src-tauri/target(N)
    "$wt"/apps/*/tsconfig.tsbuildinfo(N)
    "$wt"/packages/*/tsconfig.tsbuildinfo(N)
    "$wt"/evals/tsconfig.tsbuildinfo(N)
  )
  local target kb
  for target in "${targets[@]}"; do
    [ -e "$target" ] || continue
    kb=$(du -sk "$target" 2>/dev/null | awk '{print $1}')
    kb=${kb:-0}
    if [ "$DRY" = "--dry-run" ]; then
      echo "would prune $target ($(( (kb + 1023) / 1024 )) MB)"
    else
      rm -rf "$target" 2>/dev/null && caches_pruned=$((caches_pruned+1)) && caches_kb=$((caches_kb+kb))
    fi
  done
}

git worktree list --porcelain | awk '/^worktree /{print substr($0,10)}' | while read -r wt; do
  [ "$wt" = "$REPO" ] && continue
  if [ ! -d "$wt" ]; then
    # On a drive that isn't connected its work is still there, and needs git's record of it.
    drive=${wt#/Volumes/}; drive=${drive%%/*}
    case $wt in /Volumes/*) [ -d "/Volumes/$drive" ] || { kept_away=$((kept_away+1)); keep+=("drive away   $wt"); } ;; esac
    continue
  fi
  head=$(git -C "$wt" rev-parse HEAD 2>/dev/null) || continue
  if grep -q -F -x -e "$wt" /tmp/scarlet-cwds.txt || grep -q -F -e "$wt/" /tmp/scarlet-cwds.txt; then
    kept_busy=$((kept_busy+1)); keep+=("in use       $wt"); continue
  fi
  gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)
  now=$(date +%s)
  # A copy whose changes can't be read may have some.
  if ! changes=$(git -C "$wt" status --porcelain 2>/dev/null) || [ -n "$changes" ]; then
    kept_dirty=$((kept_dirty+1)); keep+=("unsaved work $wt")
    prune_worktree_caches "$wt" "$gd" "$now"
    continue
  fi
  # A copy a chat made or used in the last 3 hours may be about to be worked in, even if nothing is changed yet.
  newest=$(stat -f %m "$gd/HEAD" "$gd/index" "$wt" 2>/dev/null | sort -rn | head -1)
  if [ -n "$newest" ] && [ $(( now - newest )) -lt 10800 ]; then
    kept_busy=$((kept_busy+1)); keep+=("recent       $wt"); continue
  fi
  if ! git merge-base --is-ancestor "$head" origin/main 2>/dev/null; then
    kept_unmerged=$((kept_unmerged+1)); keep+=("not merged   $wt")
    prune_worktree_caches "$wt" "$gd" "$now"
    continue
  fi
  if [ "$DRY" = "--dry-run" ]; then echo "would remove $wt"; else git worktree remove --force "$wt" 2>/dev/null && removed=$((removed+1)); fi
done
# A dry run only names the copies git would forget.
[ $kept_away -gt 0 ] || git worktree prune $DRY

# Branches already in origin/main and not checked out anywhere.
checked=$(git worktree list --porcelain | awk '/^branch /{sub("refs/heads/","",$2); print $2}')
bremoved=0
for b in $(git for-each-ref --format='%(refname:short)' refs/heads); do
  [ "$b" = main ] && continue
  echo "$checked" | grep -q -x -F "$b" && continue
  git merge-base --is-ancestor "$b" origin/main 2>/dev/null || continue
  if [ "$DRY" = "--dry-run" ]; then echo "would delete branch $b"; else git branch -D -q "$b" && bremoved=$((bremoved+1)); fi
done

echo "worktrees removed: $removed; kept: $kept_busy in use, $kept_dirty with unsaved work, $kept_unmerged not merged, $kept_away on a drive that is away"
[ "$PRUNE_CACHES" -eq 1 ] && echo "caches pruned: $caches_pruned ($(( (caches_kb + 1023) / 1024 )) MB)"
echo "branches deleted: $bremoved; left: $(git for-each-ref refs/heads | wc -l | tr -d ' ')"
printf '%s\n' "${keep[@]}" > /tmp/scarlet-kept.txt
echo "what was kept, and why: /tmp/scarlet-kept.txt"
