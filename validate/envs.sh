#!/usr/bin/env bash
# Run one image as dev, staging and production, each against its own mock API.
# Usage (repo root): validate/envs.sh up <image>   |   validate/envs.sh down
set -euo pipefail
envs="dev:4001:8081 staging:4002:8082 production:4003:8083"
case "${1:-}" in
  up)
    image="${2:?usage: validate/envs.sh up <image>}"
    for e in $envs; do
      IFS=: read -r name api web <<<"$e"
      PORT=$api API_ENV=$name node mock-api/server.mjs >/dev/null 2>&1 &
      echo $! >> .envs.pids
      docker run -d --name "web-$name" -p "$web:8080" \
        -e API_URL="http://localhost:$api" -e APP_ENV="$name" "$image" >/dev/null
      echo "$name: http://localhost:$web  ->  API http://localhost:$api"
    done
    docker ps --filter name=web- --format '{{.Names}}  {{.Image}}' ;;
  down)
    docker rm -f web-dev web-staging web-production >/dev/null 2>&1 || true
    if [ -f .envs.pids ]; then kill $(cat .envs.pids) 2>/dev/null || true; rm -f .envs.pids; fi
    echo "stopped" ;;
  *) echo "usage: validate/envs.sh up <image> | down" >&2; exit 1 ;;
esac
