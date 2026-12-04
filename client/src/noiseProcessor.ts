// Supressão de ruído do microfone: DeepFilterNet3 (rede neural de código aberto, MIT/Apache, roda no próprio aparelho)
// seguido do portão de voz. Tira teclado, mouse, ventilador, chiado e barulho de rua antes de a voz sair para a sala.
// Roda só no aparelho de quem fala: nenhum áudio vai para fora do Concord por causa dele.
//
// Por que trocou (medido no Chromium com fala real do repositório do DeepFilterNet e ruídos reais e sintéticos; ganho de
// SI-SDR, quanto mais alto melhor): a cadeia antiga (GTCRN + RNNoise + supressor de cliques + "ar" acima de 7 kHz)
// melhorava 3 a 7 dB e atrasava 159 ms, porque o "ar" devolvia o chiado e os cliques do som original. O DeepFilterNet3
// melhora 10 a 18 dB, quase não mexe na voz limpa e trabalha na banda inteira (48 kHz, sem voz de telefone).
//
// Peso: o DeepFilterNet3 baixa ~10 MB uma vez (fica em cache) e usa ~10% de um núcleo num Mac M1. Enquanto baixa, e
// em aparelhos que não dão conta, entra o GTCRN (200 KB, mais leve, voz até 8 kHz).
import type { AudioProcessorOptions, Track, TrackProcessor } from "livekit-client";
import { GtcrnWorkletNode, loadGtcrn } from "@sapphi-red/web-noise-suppressor";
import gtcrnWasmPath from "@sapphi-red/web-noise-suppressor/gtcrn.wasm?url";
import gtcrnWorkletPath from "@sapphi-red/web-noise-suppressor/gtcrnWorklet.js?url";
import dfModelPath from "./vendor/deepfilternet/DeepFilterNet3_onnx.tar.gz?url";
import dfWasmPath from "./vendor/deepfilternet/df_bg.wasm.gz?url";
import dfWorkletPath from "./vendor/deepfilternet/deepfilter-worklet.js?url";
import { emitGateLevel } from "./gateLevel";
import { getVoicePrefs, subscribeVoicePrefs } from "./voicePrefs";

/** O filtro trabalha a 48 kHz; por isso este processador usa o próprio contexto de áudio, e não o do LiveKit. */
const SAMPLE_RATE = 48_000;
/** Portão de voz próprio (public/voice-gate-worklet.js): só abre para o que dura como fala. */
const GATE_WORKLET = "/voice-gate-worklet.js";
/**
 * Depois do DeepFilterNet o portão só limpa o resto nas pausas: com 40 ms para abrir e 50 ms de antecipação, o ruído que
 * sobra nas pausas cai de 17 para 33 dB (teclado + ventilador + rua juntos) sem cortar o começo da fala.
 * Atraso total: ~90 ms (DeepFilterNet 40 + portão 50), contra 159 ms da cadeia antiga.
 */
const GATE_OPEN_AFTER_MS = 40;
const GATE_LOOKAHEAD_MS = 50;
/** Fração do tempo real gasta pelo DeepFilterNet acima da qual o aparelho é lento demais (medições a cada ~2 s). */
const OVERLOAD = 0.75;
/** O aparelho já mostrou que não dá conta do DeepFilterNet: vai direto ao filtro leve por uma semana. */
const LIGHT_KEY = "concord.ruido.leve";
const LIGHT_FOR_MS = 7 * 24 * 3600 * 1000;

export type NoiseEngine = "deepfilter" | "leve";
export type NoiseProcessor = TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> & {
  /** Qual filtro está tirando o ruído agora (passa sozinho de "leve" para "deepfilter" quando o completo terminar de baixar). */
  engine?: NoiseEngine;
};

function preferLight(): boolean {
  try {
    const at = Number(localStorage.getItem(LIGHT_KEY));
    return at > 0 && Date.now() - at < LIGHT_FOR_MS;
  } catch {
    return false;
  }
}
function markLight() {
  try {
    localStorage.setItem(LIGHT_KEY, String(Date.now()));
  } catch {
    // sem armazenamento: vale só nesta chamada
  }
}

/** WebAssembly com SIMD (todo navegador atual tem; sem ele o DeepFilterNet fica lento demais). */
function hasSimd(): boolean {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch {
    return false;
  }
}

function isGzip(b: ArrayBuffer): boolean {
  const u = new Uint8Array(b, 0, Math.min(2, b.byteLength));
  return u[0] === 0x1f && u[1] === 0x8b;
}
async function gzipStream(b: ArrayBuffer, mode: "gzip" | "gunzip"): Promise<ArrayBuffer> {
  const stream = new Blob([b]).stream().pipeThrough(mode === "gzip" ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
  return await new Response(stream).arrayBuffer();
}

type DeepFilterAssets = { module: WebAssembly.Module; model: ArrayBuffer };
let dfLoading: Promise<DeepFilterAssets> | null = null;
let dfLoaded: DeepFilterAssets | null = null;
/** Baixa (uma vez por página) o motor e o modelo do DeepFilterNet3. Se falhar, tenta de novo na próxima chamada. */
function loadDeepFilter(): Promise<DeepFilterAssets> {
  if (!dfLoading) {
    dfLoading = (async () => {
      if (typeof DecompressionStream === "undefined" || typeof CompressionStream === "undefined" || !hasSimd()) throw new Error("navegador sem suporte ao filtro completo");
      const get = async (url: string) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`não baixou o filtro (${res.status})`);
        return await res.arrayBuffer();
      };
      const [wasmFile, modelFile] = await Promise.all([get(dfWasmPath), get(dfModelPath)]);
      // se um servidor no caminho já descompactou na entrega, o wasm chega pronto e o modelo precisa voltar a ser .gz
      const wasm = isGzip(wasmFile) ? await gzipStream(wasmFile, "gunzip") : wasmFile;
      const model = isGzip(modelFile) ? modelFile : await gzipStream(modelFile, "gzip");
      dfLoaded = { module: await WebAssembly.compile(wasm), model };
      return dfLoaded;
    })();
    dfLoading.catch(() => {
      dfLoading = null;
    });
  }
  return dfLoading;
}

let gtcrnWasm: ArrayBuffer | null = null;

export function createNoiseProcessor(): NoiseProcessor {
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let gate: AudioWorkletNode | null = null;
  let out: MediaStreamAudioDestinationNode | null = null;
  let filter: AudioNode | null = null;
  let unsubscribe: (() => void) | null = null;
  /** Muda a cada desmontagem: o que chega atrasado (download, troca de filtro) de uma montagem antiga é ignorado. */
  let generation = 0;

  /** Põe um filtro entre o microfone e o portão e solta o anterior (sem reiniciar o microfone). */
  function use(node: AudioNode, engine: NoiseEngine) {
    if (!source || !gate) return;
    source.connect(node);
    node.connect(gate);
    const old = filter;
    filter = node;
    processor.engine = engine;
    if (old) release(old);
  }

  function release(node: AudioNode) {
    try {
      source?.disconnect(node);
    } catch {
      // já solto
    }
    try {
      node.disconnect();
    } catch {
      // já solto
    }
    if (node instanceof GtcrnWorkletNode) node.destroy();
    else if (node instanceof AudioWorkletNode) node.port.postMessage({ type: "destroy" });
  }

  async function lightFilter(context: AudioContext): Promise<AudioNode> {
    gtcrnWasm ??= await loadGtcrn({ url: gtcrnWasmPath });
    await context.audioWorklet.addModule(gtcrnWorkletPath);
    return new GtcrnWorkletNode(context, { wasmBinary: gtcrnWasm, maxChannels: 1 });
  }

  /** Cria o DeepFilterNet3 no contexto e espera ele ficar pronto (ou falhar). */
  async function deepFilter(context: AudioContext, assets: DeepFilterAssets): Promise<AudioWorkletNode> {
    await context.audioWorklet.addModule(dfWorkletPath);
    const node = new AudioWorkletNode(context, "concord-deepfilter", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      outputChannelCount: [1],
      processorOptions: { wasmModule: assets.module, modelBytes: assets.model.slice(0), attenLimDb: 100 },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("o filtro completo demorou demais para ligar")), 15_000);
      node.port.onmessage = (e: MessageEvent<{ type: string; message?: string }>) => {
        if (e.data.type === "ready") resolve();
        if (e.data.type === "error") reject(new Error(e.data.message));
        if (e.data.type === "ready" || e.data.type === "error") clearTimeout(timer);
      };
    });
    // aparelho lento: duas medições seguidas acima do limite (~4 s) e volta o filtro leve
    let strikes = 0;
    node.port.onmessage = (e: MessageEvent<{ type: string; value?: number }>) => {
      if (e.data.type !== "load") return;
      strikes = (e.data.value ?? 0) > OVERLOAD ? strikes + 1 : 0;
      if (strikes === 2 && filter === node && ctx === context) {
        markLight();
        const gen = generation;
        void lightFilter(context).then((light) => {
          if (gen === generation && filter === node) use(light, "leve");
        });
      }
    };
    return node;
  }

  async function teardown() {
    generation++;
    unsubscribe?.();
    unsubscribe = null;
    if (filter) release(filter);
    for (const n of [source, gate, out]) {
      try {
        n?.disconnect();
      } catch {
        // já solto
      }
    }
    filter = null;
    source = null;
    gate = null;
    out = null;
    processor.engine = undefined;
    const old = ctx;
    ctx = null;
    processor.processedTrack = undefined;
    if (old && old.state !== "closed") await old.close().catch(() => {});
  }

  async function build(track: MediaStreamTrack) {
    if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") throw new Error("Este navegador não tem AudioWorklet.");
    const context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    ctx = context;
    const gen = generation;
    try {
      await context.audioWorklet.addModule(GATE_WORKLET);
      source = context.createMediaStreamSource(new MediaStream([track]));
      const prefs = getVoicePrefs();
      gate = new AudioWorkletNode(context, "voice-gate", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { auto: prefs.gateAuto, thresholdDb: prefs.gateDb, openAfterMs: GATE_OPEN_AFTER_MS, lookaheadMs: GATE_LOOKAHEAD_MS } });
      gate.port.onmessage = (e) => emitGateLevel(e.data);
      // mexer na sensibilidade vale na hora, sem reiniciar o microfone
      unsubscribe = subscribeVoicePrefs(() => {
        const p = getVoicePrefs();
        gate?.port.postMessage({ auto: p.gateAuto, thresholdDb: p.gateDb });
      });
      out = context.createMediaStreamDestination();
      gate.connect(out);

      const full = !preferLight();
      let started = false;
      if (full && dfLoaded) {
        // já baixado nesta página: entra direto o filtro completo
        try {
          use(await deepFilter(context, dfLoaded), "deepfilter");
          started = true;
        } catch {
          markLight();
        }
      }
      if (!started) use(await lightFilter(context), "leve");
      if (context.state === "suspended") await context.resume().catch(() => {});
      processor.processedTrack = out.stream.getAudioTracks()[0];

      // primeira vez nesta página: o leve segura enquanto o completo baixa; quando chegar, troca sem reiniciar o microfone
      if (full && !started) {
        void loadDeepFilter()
          .then(async (assets) => {
            if (gen !== generation || ctx !== context) return;
            const node = await deepFilter(context, assets);
            if (gen !== generation || ctx !== context) {
              node.port.postMessage({ type: "destroy" });
              return;
            }
            use(node, "deepfilter");
          })
          .catch(() => {
            // sem o completo (rede, navegador antigo, erro no aparelho): segue com o leve
          });
      }
    } catch (err) {
      await teardown();
      throw err;
    }
  }

  const processor: NoiseProcessor & { processedTrack?: MediaStreamTrack } = {
    name: "concord-noise-suppression",
    async init(opts) {
      await build(opts.track);
    },
    async restart(opts) {
      await teardown();
      await build(opts.track);
    },
    async destroy() {
      await teardown();
    },
  };
  return processor;
}
