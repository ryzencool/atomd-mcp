#!/bin/bash
# Starts the image $1 as people do, and again: it answers, keeps its
# database in the volume as a plain user, and stops when it is told to.
set -euo pipefail
name=atomd-mcp-smoke
end() { docker logs "$name" 2>&1 | tail -20 || true; docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true; }
trap end EXIT
docker run -d --name "$name" -p 127.0.0.1:18787:8787 -v "$name":/data -e ATOMD_CODE="$(printf '0%.0s' {1..52})" "$1" >/dev/null
answers() {
  for _ in $(seq 40); do
    if curl -fsS -m 2 -D - -o /dev/null http://127.0.0.1:18787/ 2>/dev/null | grep -qi '^x-atomd: connect'; then return 0; fi
    sleep .25
  done
  echo "no answer" >&2
  return 1
}
answers
[ "$(docker exec "$name" id -u)" = 10001 ]
docker exec "$name" sh -c 'ls /data/atomd-mcp/*.sqlite' >/dev/null
from=$SECONDS
docker restart -t 9 "$name" >/dev/null
[ $((SECONDS - from)) -lt 8 ] || { echo "it had to be killed" >&2; exit 1; }
answers
echo "ok: $1"
