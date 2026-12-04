#!/usr/bin/env bash
# Backup semanal dos arquivos (anexos, áudios, fotos) do volume Docker do Concord. Roda no HOST da VM, pelo cron.
# O banco já tem backup automático dentro do app (/data/backups); aqui só vão os arquivos.
set -euo pipefail
umask 077

VOLUME="${VOLUME:-/var/lib/docker/volumes/concord_concord-data/_data}"
DEST="${1:-$HOME/concord/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST"

tar -czf "$DEST/arquivos-$STAMP.tar.gz" -C "$VOLUME" audio images 2>/dev/null || true

chmod 600 "$DEST/arquivos-$STAMP.tar.gz" 2>/dev/null || true
find "$DEST" -maxdepth 1 -type f -name 'arquivos-*.tar.gz' -mmin +20160 -delete
echo "Backup dos arquivos em $DEST/arquivos-$STAMP.tar.gz"
