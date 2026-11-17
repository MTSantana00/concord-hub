#!/usr/bin/env bash
# Instala o LiveKit próprio na VM ATUAL da Oracle (x86_64, ao lado do Caddy compartilhado). Tudo grátis.
# Diferenças para o instalar.sh (que é para a A1 ARM, com domínio próprio):
#  - binário linux_amd64;
#  - a sinalização (HTTPS) passa pelo Caddy que já existe, numa rota /livekit do mesmo endereço do Concord (sem DNS novo);
#  - o LiveKit escuta só no IP da rede Docker do Caddy (172.18.0.1), nunca na internet.
# Uso (na VM, usuário normal com sudo):   bash instalar-nesta-vm.sh <dominio> <ip-publico> <ip-gateway-docker>
#   ex.:  bash instalar-nesta-vm.sh concord-hub.duckdns.org 137.131.205.206 172.18.0.1
# Idempotente: não troca as chaves se já existirem. Não imprime o segredo.
set -euo pipefail

LIVEKIT_VERSION="1.13.11"
DOMINIO="${1:-}"; IP_PUBLICO="${2:-}"; GATEWAY="${3:-}"
[ -n "$DOMINIO" ] && [ -n "$IP_PUBLICO" ] && [ -n "$GATEWAY" ] || { echo "Uso: bash instalar-nesta-vm.sh <dominio> <ip-publico> <ip-gateway-docker>"; exit 1; }
[[ "$DOMINIO" =~ ^[a-zA-Z0-9.-]+$ ]] || { echo "Domínio inválido"; exit 1; }
[[ "$IP_PUBLICO" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "IP inválido"; exit 1; }
[[ "$GATEWAY" =~ ^172\.[0-9]+\.0\.1$ ]] || { echo "Gateway Docker inesperado: $GATEWAY"; exit 1; }
[ "$(uname -m)" = "x86_64" ] || { echo "Esta máquina não é x86_64."; exit 1; }
AQUI="$(cd "$(dirname "$0")" && pwd)"
SUBREDE="${GATEWAY%.1}.0/16"

echo "==> 1/4  Firewall do Ubuntu (backup antes)"
sudo cp /etc/iptables/rules.v4 "/etc/iptables/rules.v4.bak-pre-livekit-$(date +%Y%m%d-%H%M)"
abrir() { sudo iptables -C INPUT "$@" -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 1 "$@" -j ACCEPT; }
abrir -p tcp --dport 7881
abrir -p udp --dport 7882
abrir -p udp --dport 3478
abrir -s "$SUBREDE" -p tcp --dport 7880   # só o Caddy (rede Docker) fala com a sinalização
sudo netfilter-persistent save >/dev/null
echo "    Abertas ao mundo: TCP 7881, UDP 7882, UDP 3478. A 7880 só para a rede Docker $SUBREDE."

echo "==> 2/4  LiveKit $LIVEKIT_VERSION (linux_amd64), com checksum oficial"
if [ ! -x /opt/livekit/livekit-server ] || ! /opt/livekit/livekit-server --version 2>/dev/null | grep -q "$LIVEKIT_VERSION"; then
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  BASE="https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}"
  ARQ="livekit_${LIVEKIT_VERSION}_linux_amd64.tar.gz"
  curl -fsSL -o "$TMP/$ARQ" "$BASE/$ARQ"
  curl -fsSL -o "$TMP/checksums.txt" "$BASE/checksums.txt" || { echo "ERRO: sem checksums.txt oficial; não instalo sem conferir."; exit 1; }
  ESPERADO="$(grep " $ARQ\$" "$TMP/checksums.txt" | awk '{print $1}')"
  REAL="$(sha256sum "$TMP/$ARQ" | awk '{print $1}')"
  [ -n "$ESPERADO" ] && [ "$ESPERADO" = "$REAL" ] || { echo "ERRO: o arquivo não bate com o checksum oficial. Parei."; exit 1; }
  echo "    Checksum conferido ($(du -h "$TMP/$ARQ" | cut -f1))."
  tar tzf "$TMP/$ARQ" | grep -qx "livekit-server" || { echo "ERRO: o pacote não contém o livekit-server."; exit 1; }
  sudo mkdir -p /opt/livekit
  sudo tar xzf "$TMP/$ARQ" -C /opt/livekit livekit-server
  sudo chmod 755 /opt/livekit/livekit-server
fi
id livekit >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin livekit

echo "==> 3/4  Chaves (novas só na primeira vez; o segredo NÃO é mostrado)"
sudo mkdir -p /etc/livekit
if [ ! -f /etc/livekit/livekit.env ]; then
  CHAVE="API$(openssl rand -hex 6)"
  SEGREDO="$(openssl rand -base64 36 | tr -d '/+=\n' | cut -c1-40)"
  printf 'LIVEKIT_KEYS=%s: %s\n' "$CHAVE" "$SEGREDO" | sudo install -m 600 -o root -g root /dev/stdin /etc/livekit/livekit.env
  echo "    Chaves criadas em /etc/livekit/livekit.env (600)."
else
  echo "    Já existem; não troquei."
fi

echo "==> 4/4  Serviço do LiveKit"
sed -e "s/__DOMINIO__/$DOMINIO/g" -e "s/__GATEWAY__/$GATEWAY/g" -e "s/__IP__/$IP_PUBLICO/g" "$AQUI/livekit-nesta-vm.yaml" | sudo tee /etc/livekit/livekit.yaml >/dev/null
sudo cp "$AQUI/livekit-nesta-vm.service" /etc/systemd/system/livekit.service
sudo systemctl daemon-reload
sudo systemctl enable livekit >/dev/null 2>&1
sudo systemctl restart livekit
sleep 3
systemctl is-active --quiet livekit || { echo "ERRO: o livekit não subiu. Veja: sudo journalctl -u livekit -n 30"; exit 1; }
echo "    livekit: rodando. Resposta interna: $(curl -s -m 5 "http://$GATEWAY:7880/" || echo sem resposta)"
