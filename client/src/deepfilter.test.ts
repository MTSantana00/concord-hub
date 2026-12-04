// @vitest-environment node
// O filtro de ruído DeepFilterNet3 que vai para o site: confere os arquivos compilados (integridade, o que o wasm pode
// acessar) e roda o processador de verdade sobre ruído, como o AudioWorklet faz no navegador.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const DIR = join(__dirname, "vendor/deepfilternet");
const file = (name: string) => readFileSync(join(DIR, name));

describe("DeepFilterNet3 compilado (client/src/vendor/deepfilternet)", () => {
  it("os arquivos batem com o SHA256SUMS gerado na compilação", () => {
    const lines = file("SHA256SUMS").toString().trim().split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      const [hash, name] = line.split(/\s+/);
      expect(createHash("sha256").update(file(name)).digest("hex"), name).toBe(hash);
    }
  });

  it("o wasm é válido e só pede ao navegador o básico (memória, números aleatórios, arrays): nada de rede, arquivos ou DOM", async () => {
    const wasm = gunzipSync(file("df_bg.wasm.gz"));
    expect(WebAssembly.validate(wasm)).toBe(true);
    const mod = await WebAssembly.compile(wasm);
    const imports = WebAssembly.Module.imports(mod).map((i) => i.name.replace(/_[0-9a-f]{16}$/, ""));
    const allowed = /^__wbindgen_(object_drop_ref|object_clone_ref|is_object|is_string|is_function|is_undefined|string_new|memory|throw|copy_to_typed_array)$|^__wbg_(crypto|process|versions|node|require|msCrypto|randomFillSync|getRandomValues|call|newnoargs|buffer|newwithbyteoffsetandlength|new|set|newwithlength|subarray|self|window|globalThis|global)$/;
    for (const name of imports) expect(name, name).toMatch(allowed);
    // o modelo vai à parte, compactado (tar.gz)
    expect([...file("DeepFilterNet3_onnx.tar.gz").subarray(0, 2)]).toEqual([0x1f, 0x8b]);
  });

  it("o processador do AudioWorklet liga, tira o ruído e mede o próprio peso", { timeout: 60_000 }, async () => {
    const sampleRate = 48_000;
    const messages: { type: string; value?: number; message?: string }[] = [];
    let Processor: new (o: unknown) => { process: (i: Float32Array[][], o: Float32Array[][]) => boolean; port: { onmessage: unknown } } = null!;
    class AudioWorkletProcessor {
      port = { postMessage: (m: never) => messages.push(m), onmessage: null };
    }
    // o worklet roda num escopo próprio, sem window, crypto nem TextDecoder garantidos: o mesmo aqui
    runInNewContext(file("deepfilter-worklet.js").toString(), {
      AudioWorkletProcessor,
      registerProcessor: (name: string, cls: typeof Processor) => {
        expect(name).toBe("concord-deepfilter");
        Processor = cls;
      },
      sampleRate,
      Math,
      Date,
      Float32Array,
      Uint8Array,
      Int32Array,
      WebAssembly,
      Object,
      Error,
      Symbol,
      FinalizationRegistry,
      TextDecoder,
      console,
    });
    const wasmModule = await WebAssembly.compile(gunzipSync(file("df_bg.wasm.gz")));
    const model = file("DeepFilterNet3_onnx.tar.gz");
    const proc = new Processor({ processorOptions: { wasmModule, modelBytes: model.buffer.slice(model.byteOffset, model.byteOffset + model.byteLength), attenLimDb: 100 } });
    expect(messages[0]).toMatchObject({ type: "ready" });

    // 3 s de chiado (ruído branco a -30 dBFS), em blocos de 128 amostras como o navegador entrega
    let seed = 1;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
    let inE = 0;
    let outE = 0;
    for (let b = 0; b < (3 * sampleRate) / 128; b++) {
      const input = Float32Array.from({ length: 128 }, () => rnd() * 0.055);
      const output = new Float32Array(128);
      expect(proc.process([[input]], [[output]])).toBe(true);
      if (b * 128 > sampleRate) {
        // depois de 1 s (o modelo aprende o ruído)
        for (let i = 0; i < 128; i++) {
          inE += input[i] ** 2;
          outE += output[i] ** 2;
          expect(Number.isFinite(output[i])).toBe(true);
        }
      }
    }
    const cutDb = 10 * Math.log10(inE / Math.max(outE, 1e-20));
    expect(cutDb).toBeGreaterThan(20);
    const load = messages.find((m) => m.type === "load");
    expect(load?.value).toBeGreaterThanOrEqual(0);
  });
});
