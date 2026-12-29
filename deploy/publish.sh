#!/bin/sh
set -eu
: "${GHCR_USERNAME:?Missing GHCR_USERNAME}"
: "${GHCR_TOKEN:?Missing GHCR_TOKEN}"
: "${DRONE_COMMIT_SHA:?Missing DRONE_COMMIT_SHA}"
: "${VITE_CLERK_PUBLISHABLE_KEY:?Missing VITE_CLERK_PUBLISHABLE_KEY}"
# Keep registry credentials inside the disposable pipeline container.
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
printf '%s' "$GHCR_TOKEN" | docker login ghcr.io --username "$GHCR_USERNAME" --password-stdin
api_image="ghcr.io/simianw/share-tally-api:$DRONE_COMMIT_SHA"
web_image="ghcr.io/simianw/share-tally-web:$DRONE_COMMIT_SHA"
docker build --target api --tag "$api_image" .
docker build --target web --build-arg VITE_CLERK_PUBLISHABLE_KEY --tag "$web_image" .
# One failed push ("unknown blob" from GHCR, Drone build 519) failed a whole
# release. Repeating a push is safe: layers already uploaded are reused.
# KILL, because a hung Docker client exits 0 on TERM and BusyBox passes that on.
push() {
  attempt=1
  until timeout -s KILL 300 docker push "$1"; do
    echo "Push attempt $attempt of 3 failed: $1" >&2
    [ "$attempt" -lt 3 ] || exit 1
    attempt=$((attempt + 1))
    sleep 10
  done
}
push "$api_image"
push "$web_image"
