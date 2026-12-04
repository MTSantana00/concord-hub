#!/bin/sh
# Compila o DeepFilterNet3 (supressão de ruído do microfone) para o navegador, a partir do código oficial,
# e grava o resultado em client/src/vendor/deepfilternet/. Só é preciso rodar de novo para trocar de versão.
#
#   sh scripts/deepfilternet/compilar.sh
#
# Precisa de internet e de ~2 GB livres. Instala Rust e wasm-bindgen numa pasta temporária (não mexe no sistema).
# Versões fixas (o resultado deve bater com o SHA256SUMS): Rust, wasm-bindgen (conferido por SHA-256),
# commit do DeepFilterNet e Cargo.lock (o deste diretório, usado com --locked).
# Código: https://github.com/Rikorose/DeepFilterNet (MIT OU Apache-2.0), no commit fixado abaixo, com concord.patch:
#   - mesmos limites do programa oficial `deep-filter` (os padrões da biblioteca cortam a voz quando há muito ruído);
#   - df_process_frame_into: processa sem criar um array novo a cada 10 ms;
#   - sem o modelo embutido no wasm (ele vai à parte, para não baixar duas vezes).
set -eu

COMMIT=7b14b895fe7fc42cab72b4a4c1e49c982bd6404b
WASM_BINDGEN=0.2.92 # tem que ser a mesma versão do Cargo.lock do DeepFilterNet nesse commit
RUST=1.100.1 # versão com que o filtro atual foi compilado; trocar só junto com uma nova compilação conferida
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT="$ROOT/client/src/vendor/deepfilternet"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

export RUSTUP_HOME="$WORK/rustup" CARGO_HOME="$WORK/cargo"
curl -sSf https://sh.rustup.rs -o "$WORK/rustup-init.sh"
sh "$WORK/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain "$RUST" -t wasm32-unknown-unknown >/dev/null
PATH="$CARGO_HOME/bin:$PATH"

# SHA-256 dos pacotes oficiais do wasm-bindgen 0.2.92 (o projeto não publica os hashes; estes são dos arquivos
# baixados em dez/2026, que não mudam desde a publicação em 04/03/2024). Trocou WASM_BINDGEN, troque estes também.
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) WB_TARGET=aarch64-apple-darwin WB_SHA256=9ac857faddd4368e5ad3f41b74bbc4c2d32c3726d008bd5760fc52c7c6843e48 ;;
  Darwin-x86_64) WB_TARGET=x86_64-apple-darwin WB_SHA256=1091b40f5e2cc67d10deb3b1260a92b97cef8851f2588708c2d4b6bef9444880 ;;
  Linux-x86_64) WB_TARGET=x86_64-unknown-linux-musl WB_SHA256=c6e43a3bf0be5231e0b72ea702f73b3f4f47c309037e8a332c5c2e41800ca934 ;;
  *) echo "sistema sem wasm-bindgen pronto; instale com: cargo install wasm-bindgen-cli --version $WASM_BINDGEN --locked" >&2; exit 1 ;;
esac
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
WB_TGZ="$WORK/wasm-bindgen.tar.gz"
curl -sSfL "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$WASM_BINDGEN/wasm-bindgen-$WASM_BINDGEN-$WB_TARGET.tar.gz" -o "$WB_TGZ"
if [ "$(sha256 "$WB_TGZ")" != "$WB_SHA256" ]; then
  echo "wasm-bindgen baixado não confere com o SHA-256 esperado; parando." >&2
  exit 1
fi
tar xzf "$WB_TGZ" -C "$WORK"
WB="$WORK/wasm-bindgen-$WASM_BINDGEN-$WB_TARGET/wasm-bindgen"

git clone -q https://github.com/Rikorose/DeepFilterNet.git "$WORK/DeepFilterNet"
cd "$WORK/DeepFilterNet"
git checkout -q "$COMMIT"
git apply "$HERE/concord.patch"
# O Cargo.lock do DeepFilterNet nesse commit está velho (o Cargo atualizaria ~110 pacotes na hora). Usamos o nosso,
# gerado em dez/2026 e conferido contra o SHA256SUMS; com --locked o build para em vez de trocar versões.
cp "$HERE/Cargo.lock" Cargo.lock
RUSTFLAGS="-C target-feature=+simd128" cargo build -q --locked --release --target wasm32-unknown-unknown -p deep_filter --lib --no-default-features --features wasm
"$WB" --target no-modules --no-typescript --out-dir "$WORK/pkg" target/wasm32-unknown-unknown/release/df.wasm

mkdir -p "$OUT"
{
  echo "// GERADO por scripts/deepfilternet/compilar.sh (DeepFilterNet $COMMIT + concord.patch). Não edite à mão."
  cat "$WORK/pkg/df.js" "$HERE/processador.js"
} > "$OUT/deepfilter-worklet.js"
gzip -9 -n -c "$WORK/pkg/df_bg.wasm" > "$OUT/df_bg.wasm.gz"
cp models/DeepFilterNet3_onnx.tar.gz LICENSE-MIT LICENSE-APACHE "$OUT/"
(cd "$OUT" && shasum -a 256 deepfilter-worklet.js df_bg.wasm.gz DeepFilterNet3_onnx.tar.gz > SHA256SUMS)
echo "pronto: $OUT"
ls -la "$OUT"
