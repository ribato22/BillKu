#!/bin/sh
# Run only against a newly installed disposable Compose project.
set -eu
umask 077
scratch=$(mktemp -d ./.billku-restore-test.XXXXXXXX)
restored=
cleanup() {
  if [ -n "$restored" ]; then docker rm -f "$restored" >/dev/null; fi
  rm -f "$scratch/snapshot.db"
  rmdir "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

invoice=$(docker compose exec -T api node - seed < tests/self-host-invoice.cjs)
config=$(sha256sum .env)
docker compose down
sh ./install.sh
[ "$config" = "$(sha256sum .env)" ]
docker compose exec -T api node - verify "$invoice" < tests/self-host-invoice.cjs

record=$(docker compose exec -T api node prisma/sqlite-snapshot.js create /app/data/billku.db /tmp/billku-test-snapshot.db)
digest=${record%% *}
docker compose cp api:/tmp/billku-test-snapshot.db "$scratch/snapshot.db"
# docker cp places the archive in the fresh container as root. Its host directory is private.
chmod 644 "$scratch/snapshot.db"
image=$(docker compose images -q api)
restored=$(docker create --network none --env DATABASE_URL=file:/app/data/billku.db \
  --env PORT=4000 --env JWT_SECRET="$(openssl rand -hex 32)" --entrypoint sh "$image" -ec \
  'node prisma/sqlite-snapshot.js restore /tmp/archive.db /app/data/billku.db "$1"; exec /app/docker-entrypoint.sh' sh "$digest")
docker cp "$scratch/snapshot.db" "$restored:/tmp/archive.db"
docker start "$restored" >/dev/null
attempt=0
until docker exec "$restored" node -e 'fetch("http://127.0.0.1:4000/health").then(r => {if (!r.ok) process.exitCode = 1}).catch(() => {process.exitCode = 1})' 2>/dev/null; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 50 ] || [ "$(docker inspect --format '{{.State.Running}}' "$restored")" != true ]; then
    docker logs "$restored"
    exit 1
  fi
  sleep 1
done
docker exec -i "$restored" node - restored "$invoice" < tests/self-host-invoice.cjs
