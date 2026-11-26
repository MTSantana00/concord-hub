import type { ScreenShareCaptureOptions, TrackPublishOptions } from "livekit-client";

/** Escolhas de fluidez da transmissão, com o teto de taxa de bits de cada uma (bits por segundo). */
export const FPS_BITRATE = { 30: 5_000_000, 60: 8_000_000, 120: 14_000_000, 240: 20_000_000 } as const;
export type ScreenFps = keyof typeof FPS_BITRATE;
/** Padrão: 1080p a 60 fps, o que a maioria dos computadores e internets residenciais aguenta. */
export const TARGET = { width: 1920, height: 1080, fps: 60 } as const;
/** A partir desta fração da meta o medidor considera que ela foi cumprida (pequenas oscilações são normais). */
export const MIN_OK_RATIO = 0.83;

/** O que pedimos ao navegador ao capturar a tela. */
export function screenCaptureOptions(fps: ScreenFps = TARGET.fps): ScreenShareCaptureOptions {
  return {
    resolution: { width: TARGET.width, height: TARGET.height, frameRate: fps },
    // "motion": o navegador prefere manter a fluidez (jogos, vídeo) a borrar a imagem em movimento
    contentHint: "motion",
    audio: false,
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
  };
}

/**
 * Como enviamos: uma camada só (sem versões menores) e prioridade para a fluidez.
 * Medido neste projeto (1080p): VP9 sustentou 60 e 120 fps; o H.264 ficou em 52 e 87. Pedir 240 fps em 1080p entregou MENOS
 * quadros (44), por isso 240 é só uma opção experimental.
 */
export function screenPublishOptions(fps: ScreenFps = TARGET.fps): TrackPublishOptions {
  return {
    videoCodec: "vp9", // o LiveKit manda um vídeo VP8 de reserva para quem não decodifica VP9
    simulcast: false,
    screenShareEncoding: { maxBitrate: FPS_BITRATE[fps], maxFramerate: fps },
    degradationPreference: "maintain-framerate",
  };
}

export interface Measure {
  width: number;
  height: number;
  /** Quadros por segundo (inteiro). */
  fps: number;
  /** Motivo que o navegador deu para reduzir a qualidade ("cpu", "bandwidth"), se houver. */
  limit?: string;
}

export interface Assessment {
  ok: boolean;
  /** Texto para o usuário; vazio quando a meta foi cumprida. */
  note: string;
}

/** Compara o que foi medido com a meta escolhida (1080p e os fps pedidos) e explica o que ficou abaixo. */
export function assess(m: Measure, targetFps: number = TARGET.fps): Assessment {
  const lowRes = m.height < TARGET.height;
  const lowFps = m.fps < Math.floor(targetFps * MIN_OK_RATIO);
  if (!lowRes && !lowFps) return { ok: true, note: "" };

  const parts: string[] = [];
  if (lowRes) parts.push(`resolução ${m.width}×${m.height} (meta ${TARGET.width}×${TARGET.height})`);
  if (lowFps) parts.push(`${m.fps} fps (meta ${targetFps})`);

  const causes: string[] = [];
  if (m.limit === "cpu") causes.push("o computador está no limite do processador");
  else if (m.limit === "bandwidth") causes.push("a internet não aguenta mais");
  if (lowFps) causes.push("monitor com menos Hz que a meta, ou meta alta demais (tente menos fps em Ajustes de voz)");
  return { ok: false, note: `Abaixo da meta: ${parts.join(" e ")}. Causas comuns: ${causes.join("; ") || "limite do equipamento ou da rede"}.` };
}

/** fps estimado a partir do contador de quadros entre duas leituras (leituras em milissegundos). */
export function fpsBetween(prev: { frames: number; at: number } | undefined, now: { frames: number; at: number }): number {
  if (!prev || now.at <= prev.at || now.frames < prev.frames) return 0;
  return Math.round(((now.frames - prev.frames) * 1000) / (now.at - prev.at));
}

export function describeMeasure(m: Measure): string {
  return `${m.width}×${m.height} · ${m.fps} fps`;
}
