#!/bin/sh
# Rehearse the whole split in a private directory: nothing outside it is written
# and no service is started. The checkout needs its dependencies installed
# (npm ci && node scripts/install-skill-deps.js) with the same Node.
# Usage: rehearse.sh <old-root> <empty-private-dir>
set -eu; umask 077
SRC=$(cd "$(dirname "$0")/../.." && pwd); OLD=$1; R=$2
split() { node --no-warnings "$SRC/ax/ppm-split/ppm-split.js" "$@"; }
split snapshot "$OLD" "$R/snapshot"
split plan "$R/snapshot" > "$R/plan.json"
for p in admin group user-pan user-elaine user-sean; do
  n="$R/$p"; mkdir -p "$n/.claude" "$n/.zylos"; ln -s "$SRC/skills" "$n/.claude/skills"
  echo '{"session_mode":"multi"}' > "$n/.zylos/config.json"
  printf '{"v":1,"packageRoot":"%s"}' "$SRC" > "$n/.zylos/installation.json"
  cp -R "$SRC/templates/memory" "$n/memory"
  ZYLOS_DIR=$n node "$n/.claude/skills/comm-bridge/scripts/c4-db.js" init
  ZYLOS_DIR=$n node "$n/.claude/skills/scheduler/scripts/cli.js" list >/dev/null
  split import "$R/snapshot" $p "$n" > "$R/$p.json"
  ZYLOS_DIR=$n node "$n/.claude/skills/scheduler/scripts/cli.js" list | wc -l
done
split verify "$R/snapshot" admin="$R/admin" group="$R/group" user-pan="$R/user-pan" user-elaine="$R/user-elaine" user-sean="$R/user-sean" > "$R/verify.json" || failed=1
# With a fresh snapshot, start_after is the only reason to fail: verify again after that time.
grep -E '"(ok|start_after)"' "$R/verify.json"
exit ${failed:-0}
