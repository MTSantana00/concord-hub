// Efeitos na voz de UMA pessoa, só no aparelho de quem escuta (os outros continuam ouvindo a voz normal).
// O som da pessoa passa por um pequeno circuito de Web Audio; o <audio> original fica mudo enquanto o efeito está ligado.
import type { VoiceEffect } from "./voicePrefs";

export interface VoiceFxHandle {
  setVolume: (value: number) => void;
  setSilent: (silent: boolean) => void;
  destroy: () => void;
}

const PITCH: Partial<Record<VoiceEffect, number>> = { grave: 0.75, fina: 1.35, esquilo: 1.75, monstro: 0.6 };

let shared: AudioContext | null = null;
let workletLoaded: Promise<void> | null = null;

function context(): AudioContext {
  if (!shared || shared.state === "closed") {
    shared = new AudioContext({ latencyHint: "interactive" });
    workletLoaded = null;
  }
  return shared;
}

/** Monta os nós do efeito entre `input` e `output`; devolve tudo que precisa ser desligado depois. */
async function build(ctx: AudioContext, effect: VoiceEffect, input: AudioNode, output: AudioNode): Promise<AudioNode[]> {
  const nodes: AudioNode[] = [];
  const ratio = PITCH[effect];
  if (ratio !== undefined) {
    workletLoaded ??= ctx.audioWorklet.addModule("/voice-fx-worklet.js");
    await workletLoaded;
    const shift = new AudioWorkletNode(ctx, "pitch-shift", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { ratio } });
    input.connect(shift);
    nodes.push(shift);
    if (effect === "monstro") {
      const low = ctx.createBiquadFilter();
      low.type = "lowpass";
      low.frequency.value = 2200;
      shift.connect(low);
      low.connect(output);
      nodes.push(low);
    } else shift.connect(output);
    return nodes;
  }
  if (effect === "robo") {
    // modulação em anel: a voz é multiplicada por uma onda grave
    const ring = ctx.createGain();
    ring.gain.value = 0;
    const osc = ctx.createOscillator();
    osc.frequency.value = 55;
    osc.connect(ring.gain);
    osc.start();
    const boost = ctx.createGain();
    boost.gain.value = 1.4;
    input.connect(ring);
    ring.connect(boost);
    boost.connect(output);
    return [ring, osc, boost];
  }
  if (effect === "eco") {
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.18;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.4;
    input.connect(output);
    input.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(output);
    return [delay, feedback];
  }
  // rádio: só o miolo das frequências, como um walkie-talkie
  const high = ctx.createBiquadFilter();
  high.type = "highpass";
  high.frequency.value = 600;
  const low = ctx.createBiquadFilter();
  low.type = "lowpass";
  low.frequency.value = 2600;
  const boost = ctx.createGain();
  boost.gain.value = 1.5;
  input.connect(high);
  high.connect(low);
  low.connect(boost);
  boost.connect(output);
  return [high, low, boost];
}

export function createVoiceFx(
  track: MediaStreamTrack,
  effect: VoiceEffect,
  options: { volume: number; silent: boolean; speakerId?: string; onFail: () => void },
): VoiceFxHandle {
  const ctx = context();
  let volume = options.volume;
  let silent = options.silent;
  let dead = false;
  const out = ctx.createGain();
  out.gain.value = silent ? 0 : volume;
  const source = ctx.createMediaStreamSource(new MediaStream([track]));
  let nodes: AudioNode[] = [];
  out.connect(ctx.destination);
  if (options.speakerId) void (ctx as unknown as { setSinkId?: (id: string) => Promise<void> }).setSinkId?.(options.speakerId).catch(() => {});
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  build(ctx, effect, source, out)
    .then((built) => {
      nodes = built;
      if (dead) destroy();
    })
    .catch(() => {
      destroy();
      options.onFail(); // sem o efeito, a pessoa volta a ouvir a voz normal
    });
  const apply = () => {
    out.gain.value = silent ? 0 : volume;
  };
  function destroy() {
    dead = true;
    for (const node of [source, ...nodes, out]) {
      try {
        node.disconnect();
        (node as unknown as { stop?: () => void }).stop?.();
      } catch {
        // já desligado
      }
    }
  }
  return {
    setVolume(value) {
      volume = value;
      apply();
    },
    setSilent(value) {
      silent = value;
      apply();
    },
    destroy,
  };
}
