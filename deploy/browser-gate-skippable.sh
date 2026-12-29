#!/bin/sh
set -eu
# Exits 0 only when the browser release gate can be skipped: on main, when the
# same source passed it recently (deploy/browser-gate-passed.sh); on another
# branch, when its changes since it left main are all documentation. Any other
# exit, including an error, means run the gate. The reason goes to stderr.
branch="${DRONE_BRANCH:-}"
run() {
  echo "Browser gate runs: $1." >&2
  exit 1
}

[ -n "$branch" ] || run 'branch unknown'
command -v git >/dev/null 2>&1 || run 'git unavailable'

if [ "$branch" = main ]; then
  [ -n "${BROWSER_GATE_PASSES:-}" ] || run 'BROWSER_GATE_PASSES is not set'
  tree="$(git rev-parse 'HEAD^{tree}')" || run 'could not read the source tree'
  pass="$BROWSER_GATE_PASSES/$tree"
  [ -f "$pass" ] || run "no recorded pass for tree $tree"
  # Base images and other inputs outside the tree change, so a pass goes stale.
  recent="$(find "$pass" -mtime -30)" || run 'could not read the recorded pass'
  [ -n "$recent" ] || run "the recorded pass for tree $tree has expired"
  echo "BROWSER GATE SKIPPED: tree $tree already passed it." >&2
  exit 0
fi

[ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] ||
  run 'shallow or unreadable clone'
git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main ||
  run 'could not fetch main'
base="$(git merge-base origin/main HEAD)" || run 'no merge base with main'
[ "$base" != "$(git rev-parse HEAD)" ] || run 'no commits beyond main'

# Without rename detection both sides of a move are listed and checked.
changed="$(git diff --no-renames --name-only "$base" HEAD)" ||
  run 'could not list changes'
# docs/ and research/ are outside the Docker build context (.dockerignore), and
# no build, test or runtime code reads Markdown.
outside="$(printf '%s\n' "$changed" | grep -Ev '^(docs/|research/)|\.md$' || true)"
if [ -n "$outside" ]; then
  run "changes outside documentation, such as $(printf '%s\n' "$outside" | head -n 1)"
fi
echo "BROWSER GATE SKIPPED: nothing outside documentation changed since main." >&2
