
// ---- Concord: processador do DeepFilterNet3 (AudioWorklet) ----
// Este trecho vai depois da "cola" do wasm-bindgen (df.js) no arquivo final deepfilter-worklet.js (veja compilar.sh).
// Recebe o wasm já compilado e o modelo (tar.gz) pelo processorOptions e trabalha a 48 kHz, em quadros de 480 amostras
// (10 ms). Atraso: ~10 ms do quadro + ~30 ms da janela do próprio modelo.
// A cada ~2 s avisa a página que fração do tempo real o filtro gastou: se o aparelho não der conta, ela troca
// para um filtro mais leve.
if (typeof globalThis.crypto === "undefined") {
  // O wasm pede números aleatórios só para sementes internas (não é segurança). O AudioWorklet não tem crypto.
  globalThis.crypto = {
    getRandomValues: (a) => {
      for (let i = 0; i < a.length; i++) a[i] = (Math.random() * 256) | 0;
      return a;
    },
  };
}
if (typeof globalThis.self === "undefined") globalThis.self = globalThis;

class ConcordDeepFilter extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.ready = false;
    this.busyMs = 0;
    this.spanMs = 0;
    const t0 = Date.now();
    try {
      wasm_bindgen.initSync(o.wasmModule);
      this.state = wasm_bindgen.df_create(new Uint8Array(o.modelBytes), typeof o.attenLimDb === "number" ? o.attenLimDb : 100);
      this.frame = wasm_bindgen.df_get_frame_length(this.state);
      this.ring = new Float32Array(this.frame * 8);
      this.out = new Float32Array(this.frame * 8);
      this.tmp = new Float32Array(this.frame);
      this.res = new Float32Array(this.frame);
      this.wIn = 0;
      this.rIn = 0;
      this.rOut = 0;
      // um quadro de folga na saída: sem ela a saída "soluça" nos primeiros quadros (480 não é múltiplo de 128)
      this.wOut = this.frame;
      this.ready = true;
      this.port.postMessage({ type: "ready", createMs: Date.now() - t0 });
    } catch (err) {
      this.port.postMessage({ type: "error", message: String(err && err.message ? err.message : err) });
    }
    this.port.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === "atten" && this.ready) wasm_bindgen.df_set_atten_lim(this.state, m.value);
      if (m.type === "destroy" && this.ready) {
        this.ready = false;
        try {
          wasm_bindgen.df_free(this.state);
        } catch {
          // já liberado
        }
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    // sem filtro pronto, sai silêncio (nunca o som cru, que poderia levar o barulho para a sala)
    if (!input || !this.ready) {
      output.fill(0);
      return true;
    }
    const n = input.length;
    const size = this.ring.length;
    for (let i = 0; i < n; i++) {
      this.ring[this.wIn] = input[i];
      this.wIn = (this.wIn + 1) % size;
    }
    const t0 = Date.now();
    while ((this.wIn - this.rIn + size) % size >= this.frame) {
      for (let i = 0; i < this.frame; i++) {
        this.tmp[i] = this.ring[this.rIn];
        this.rIn = (this.rIn + 1) % size;
      }
      wasm_bindgen.df_process_frame_into(this.state, this.tmp, this.res);
      for (let i = 0; i < this.frame; i++) {
        this.out[this.wOut] = this.res[i];
        this.wOut = (this.wOut + 1) % size;
      }
    }
    this.busyMs += Date.now() - t0;
    if ((this.wOut - this.rOut + size) % size >= n) {
      for (let i = 0; i < n; i++) {
        output[i] = this.out[this.rOut];
        this.rOut = (this.rOut + 1) % size;
      }
    } else output.fill(0);
    this.spanMs += (n / sampleRate) * 1000;
    if (this.spanMs >= 2000) {
      this.port.postMessage({ type: "load", value: this.busyMs / this.spanMs });
      this.busyMs = 0;
      this.spanMs = 0;
    }
    return true;
  }
}
registerProcessor("concord-deepfilter", ConcordDeepFilter);
