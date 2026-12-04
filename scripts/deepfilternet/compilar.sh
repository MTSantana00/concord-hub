#!/bin/sh
# Compila o DeepFilterNet3 (supressão de ruído do microfone) para o navegador, a partir do código oficial,
# e grava o resultado em client/src/vendor/deepfilternet/. Só é preciso rodar de novo para trocar de versão.
#
#   sh scripts/deepfilternet/compilar.sh
#
# Precisa de internet e de ~2 GB livres. Instala Rust e wasm-bindgen numa pasta temporária (não mexe no sistema).
# Código: https://github.com/Rikorose/DeepFilterNet (MIT OU Apache-2.0), no commit fixado abaixo, com concord.patch:
#   - mesmos limites do programa oficial `deep-filter` (os padrões da biblioteca cortam a voz quando há muito ruído);
#   - df_process_frame_into: processa sem criar um array novo a cada 10 ms;
#   - sem o modelo embutido no wasm (ele vai à parte, para não baixar duas vezes).
set -eu

COMMIT=7b14b895fe7fc42cab72b4a4c1e49c982bd6404b
WASM_BINDGEN=0.2.92 # tem que ser a mesma versão do Cargo.lock do DeepFilterNet nesse commit
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
OUT="$ROOT/client/src/vendor/deepfilternet"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

export RUSTUP_HOME="$WORK/rustup" CARGO_HOME="$WORK/cargo"
curl -sSf https://sh.rustup.rs -o "$WORK/rustup-init.sh"
sh "$WORK/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain stable -t wasm32-unknown-unknown >/dev/null
PATH="$CARGO_HOME/bin:$PATH"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) WB_TARGET=aarch64-apple-darwin ;;
  Darwin-x86_64) WB_TARGET=x86_64-apple-darwin ;;
  Linux-x86_64) WB_TARGET=x86_64-unknown-linux-musl ;;
  *) echo "sistema sem wasm-bindgen pronto; instale com: cargo install wasm-bindgen-cli --version $WASM_BINDGEN" >&2; exit 1 ;;
esac
curl -sSfL "https://github.com/rustwasm/wasm-bindgen/releases/download/$WASM_BINDGEN/wasm-bindgen-$WASM_BINDGEN-$WB_TARGET.tar.gz" | tar xz -C "$WORK"
WB="$WORK/wasm-bindgen-$WASM_BINDGEN-$WB_TARGET/wasm-bindgen"

git clone -q https://github.com/Rikorose/DeepFilterNet.git "$WORK/DeepFilterNet"
cd "$WORK/DeepFilterNet"
git checkout -q "$COMMIT"
git apply "$HERE/concord.patch"
RUSTFLAGS="-C target-feature=+simd128" cargo build -q --release --target wasm32-unknown-unknown -p deep_filter --lib --no-default-features --features wasm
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
