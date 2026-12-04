#!/usr/bin/env bash
# Backup do banco e dos áudios. Uso:  deploy/backup.sh [pasta-de-destino]
# O banco é copiado com o próprio SQLite (seguro com o app rodando), os áudios com tar.
set -euo pipefail
umask 077

DEST="${1:-$HOME/backups}"
DATA_DIR="${DATA_DIR:-/var/lib/concord}"
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST"

node -e '
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("VACUUM INTO \x27" + process.argv[2].replace(/\x27/g, "") + "\x27");
' "$DATA_DIR/concord.db" "$DEST/concord-$STAMP.db"

tar -czf "$DEST/audio-$STAMP.tar.gz" -C "$DATA_DIR" audio images 2>/dev/null || true

# Restringe permissões e remove cópias com mais de 14 dias.
chmod 600 "$DEST/concord-$STAMP.db" "$DEST/audio-$STAMP.tar.gz" 2>/dev/null || true
find "$DEST" -maxdepth 1 -type f \( -name 'concord-*.db' -o -name 'audio-*.tar.gz' \) -mmin +20160 -delete
echo "Backup em $DEST (concord-$STAMP.db e audio-$STAMP.tar.gz)"
