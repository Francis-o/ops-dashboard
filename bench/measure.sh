#!/usr/bin/env bash
# Cold-build time, size, running user and served config for each nginx base.
# Usage (repo root, after the Dockerfile exists): bench/measure.sh
set -euo pipefail
printf '%-20s %7s %8s %5s %s\n' BASE COLD_S SIZE_MB UID CONFIG
for base in stable stable-alpine stable-alpine-slim; do
  docker builder prune -af >/dev/null
  start=$SECONDS
  docker build -q --no-cache --build-arg BASE="$base" -t "app:$base" . >/dev/null
  cold=$((SECONDS - start))
  size=$(( $(docker image inspect -f '{{.Size}}' "app:$base") / 1000000 ))
  docker rm -f bench >/dev/null 2>&1 || true
  docker run -d --name bench -p 18080:8080 \
    -e API_URL=https://bench.example -e APP_ENV=bench "app:$base" >/dev/null
  sleep 2
  uid=$(docker exec bench id -u 2>/dev/null || echo "-")
  if curl -fs localhost:18080/config.js | grep -q bench.example; then cfg=ok; else cfg=FAIL; fi
  docker rm -f bench >/dev/null 2>&1 || true
  printf '%-20s %7s %8s %5s %s\n' "$base" "$cold" "$size" "$uid" "$cfg"
done
