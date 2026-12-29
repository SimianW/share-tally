#!/bin/sh
set -eu
# Records that the checked-out source passed the browser release gate, so that
# deploy/browser-gate-skippable.sh can skip it on main. Without a record main
# only runs the gate again, so failing to write one does not fail the build.
: "${BROWSER_GATE_PASSES:?Missing BROWSER_GATE_PASSES}"
if tree="$(git rev-parse 'HEAD^{tree}')" && touch "$BROWSER_GATE_PASSES/$tree"; then
  echo "Recorded the browser gate pass of tree $tree." >&2
else
  echo "WARNING: could not record the browser gate pass; main will run the gate." >&2
fi
