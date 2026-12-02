#!/bin/sh
set -e

echo "🚀 Starting BillKu API..."

if [ "${1:-}" = "baseline-v1.1.1" ]; then
  exec node prisma/baseline-v1.1.1.js
fi

echo "📦 Running database migrations..."
./node_modules/.bin/prisma migrate deploy

# Seed currencies
echo "🌱 Seeding initial data..."
node prisma/seed-currencies.js

if [ "${BILLKU_BACKUP_DRILL:-0}" = "1" ]; then
  case "$DATABASE_URL" in
    file:/*) node /app/prisma/sqlite-snapshot.js drill "${DATABASE_URL#file:}" ;;
    *) echo "Backup drill requires an absolute SQLite database path." >&2; exit 1 ;;
  esac
fi

# Start the application
echo "✅ Starting application..."
exec node dist/src/main.js
