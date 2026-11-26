// Mudança de tom da voz (AudioWorklet), usada nos efeitos "grave", "fina", "esquilo" e "monstro".
// Técnica simples de linha de atraso: duas leituras no mesmo buffer, andando mais depressa (voz fina) ou mais devagar (voz grave)
// que a escrita, com troca suave (janela de Hann) entre elas para não estalar.
const WINDOW_MS = 40;

class PitchShift extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.ratio = typeof o.ratio === "number" && o.ratio > 0.25 && o.ratio < 4 ? o.ratio : 1;
    this.window = Math.round((WINDOW_MS / 1000) * sampleRate);
    this.size = this.window * 2 + 256;
    this.ring = new Float32Array(this.size);
    this.write = 0;
    this.phase = 0; // 0..1: posição dentro da janela
  }

  read(delay) {
    let pos = this.write - delay;
    while (pos < 0) pos += this.size;
    const i = Math.floor(pos);
    const frac = pos - i;
    const a = this.ring[i % this.size];
    const b = this.ring[(i + 1) % this.size];
    return a + (b - a) * frac;
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    // atraso diminui quando sobe o tom (ratio > 1) e aumenta quando desce
    const step = (1 - this.ratio) / this.window;
    for (let n = 0; n < output.length; n++) {
      this.ring[this.write] = input ? input[n] : 0;
      this.phase += step;
      this.phase -= Math.floor(this.phase);
      const p2 = (this.phase + 0.5) % 1;
      const g1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * this.phase);
      const g2 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p2);
      output[n] = this.read(1 + this.phase * this.window) * g1 + this.read(1 + p2 * this.window) * g2;
      this.write = (this.write + 1) % this.size;
    }
    return true;
  }
}
registerProcessor("pitch-shift", PitchShift);
