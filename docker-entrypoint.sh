#!/bin/sh
set -e

echo "Menjalankan Prisma migration..."
npx prisma migrate deploy

echo "Menjalankan aplikasi..."
exec node dist/main
