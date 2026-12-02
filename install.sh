#!/bin/sh
# Run from a trusted BillKu checkout. Requires Docker Engine and Compose v2.
set -eu
cd "$(dirname "$0")"
root=$(pwd -P)
public_url=http://localhost:4001
secure=false
if [ "$#" -ne 0 ]; then
  if [ "$#" -ne 2 ] || [ "$1" != "--public-url" ]; then
    echo 'Usage: sh ./install.sh [--public-url https://billing.example.com]' >&2
    exit 2
  fi
  public_url=$2
  if ! printf '%s\n' "$public_url" | LC_ALL=C grep -Eq '^https://([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(:[1-9][0-9]{0,4})?$' || [ "$(printf '%s' "$public_url" | wc -l)" -ne 0 ]; then
    echo 'Use an HTTPS origin without a path, query, or credentials.' >&2
    exit 2
  fi
  case "$public_url" in
    https://*:*)
      [ "${public_url##*:}" -le 65535 ] || { echo 'Invalid HTTPS port.' >&2; exit 2; }
      ;;
  esac
  secure=true
fi

docker compose version >/dev/null
config=$(docker compose config --format yaml)
# Compose emits canonical YAML; resource names are Docker identifiers on single lines.
project=$(printf '%s\n' "$config" | awk '/^name: / {print $2}')
volumes=$(printf '%s\n' "$config" | awk '/^[^ ]/ {vol=($1=="volumes:")} vol && /^    name: / {print $2}')
containers=$(printf '%s\n' "$config" | awk '/^    container_name: / {print $2}')
unset config
[ -n "$project" ] && [ -n "$volumes" ] || { echo 'Cannot determine the BillKu Compose project and volumes.' >&2; exit 1; }
current_volumes=$(docker volume ls --format '{{.Name}}')
current_containers=$(docker ps --all --format '{{.Names}}')
has_env=false
if [ -e .env ] || [ -L .env ]; then
  [ -f .env ] || { echo '.env must point to an existing regular file.' >&2; exit 1; }
  has_env=true
fi
for volume in $volumes; do
  if printf '%s\n' "$current_volumes" | grep -Fqx -- "$volume"; then
    owner=$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$volume")
    if [ "$has_env" != true ] || [ "$owner" != "$project" ]; then
      echo "Existing volume $volume. Restore the installation's .env and use its original Compose project." >&2
      exit 1
    fi
  fi
done
for container in $containers; do
  if printf '%s\n' "$current_containers" | grep -Fqx -- "$container"; then
    owner=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$container")
    directory=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$container")
    if [ "$has_env" != true ] || [ "$owner" != "$project" ] || [ "$directory" != "$root" ]; then
      echo "Existing container $container. Run the installer in the original checkout with its .env." >&2
      exit 1
    fi
  fi
done

if [ "$has_env" = false ]; then
  umask 077
  tmp=$(mktemp .env.install.XXXXXXXX)
  trap 'rm -f -- "$tmp"' EXIT
  secret=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
  [ "${#secret}" -eq 64 ] || { echo 'Could not generate a signing key.' >&2; exit 1; }
  printf 'JWT_SECRET=%s\nFRONTEND_URL=%s\nBILLKU_BIND_ADDRESS=127.0.0.1\nCOOKIE_SECURE=%s\n' "$secret" "$public_url" "$secure" > "$tmp"
  unset secret
  # Publish the complete private file atomically. A concurrent installer cannot replace it.
  ln "$tmp" .env
  rm -f -- "$tmp"
  trap - EXIT
  echo 'Created .env with a private signing key.'
else
  echo 'Using the existing .env. To change the public address, edit FRONTEND_URL there.'
fi

config=$(docker compose config --format yaml)
if ! printf '%s\n' "$config" | awk '
  /^  [^ ]+:/ { api=($1=="api:") }
  api && /^      JWT_SECRET:/ {
    sub(/^      JWT_SECRET:[[:space:]]*/, "")
    gsub(/^[[:space:]"\047]+|[[:space:]"\047]+$/, "")
    valid=($0!="" && $0!="dev-secret-change-in-production" && $0!="billku-super-secret-key-change-in-production" && $0!="change-this-to-a-secure-random-string")
  }
  END { exit !valid }
'; then
  echo 'JWT_SECRET is empty or contains an example value. Set a private signing key in .env before starting BillKu.' >&2
  exit 1
fi
unset config
docker compose up --build --detach --wait
echo 'BillKu is ready. Open the FRONTEND_URL configured in .env (local default: http://localhost:4001).'
