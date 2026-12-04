import { api } from "./api";

/** O que o servidor permite enviar (GET /api/uploads/limits): tamanhos máximos e a cota de 24 h de cada pessoa. */
export interface UploadLimits {
  maxFileBytes: number;
  maxAudioBytes: number;
  maxAudioMs: number;
  dailyBytes: number;
  usedTodayBytes: number;
  remainingTodayBytes: number;
}

/** Usados se a rota não responder (servidor antigo ou sem rede): os mesmos tamanhos do servidor, sem a cota. */
export const FALLBACK_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const FALLBACK_MAX_AUDIO_BYTES = 5 * 1024 * 1024;

const CACHE_MS = 30_000;
let cache: { at: number; value: UploadLimits } | null = null;

/** Limites atuais (guardados por 30 s); null se não deu para saber. */
export async function loadUploadLimits(): Promise<UploadLimits | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  try {
    const value = await api<UploadLimits>("/api/uploads/limits");
    if (typeof value?.maxFileBytes !== "number") return null;
    cache = { at: Date.now(), value };
    return value;
  } catch {
    return null;
  }
}

/** Depois de um envio, a cota usada mudou: a próxima consulta vai ao servidor. */
export function forgetUploadLimits() {
  cache = null;
}

/** 8388608 -> "8 MB", 1572864 -> "1,5 MB", 300000 -> "293 KB". */
export function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb >= 10 || Number.isInteger(mb) ? Math.round(mb) : mb.toFixed(1).replace(".", ",")} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * O motivo de o envio ser recusado, para avisar ANTES de mandar (ou null se pode). `kind` = anexo ou áudio gravado.
 * Sem os limites do servidor, confere só o tamanho máximo conhecido.
 */
export function uploadProblem(size: number, kind: "file" | "audio", limits: UploadLimits | null): string | null {
  const max = kind === "audio" ? (limits?.maxAudioBytes ?? FALLBACK_MAX_AUDIO_BYTES) : (limits?.maxFileBytes ?? FALLBACK_MAX_FILE_BYTES);
  if (size > max) {
    return kind === "audio"
      ? `O áudio ficou com ${formatBytes(size)} e o limite é de ${formatBytes(max)}. Grave um áudio mais curto.`
      : `O arquivo tem ${formatBytes(size)} e o limite é de ${formatBytes(max)}.`;
  }
  if (!limits) return null;
  if (limits.remainingTodayBytes <= 0) {
    return `Você já enviou os ${formatBytes(limits.dailyBytes)} de arquivos e áudios permitidos em 24 horas. Tente de novo mais tarde.`;
  }
  if (size > limits.remainingTodayBytes) {
    return `Nas últimas 24 horas você ainda pode enviar ${formatBytes(limits.remainingTodayBytes)} (o limite é de ${formatBytes(limits.dailyBytes)}, somando arquivos e áudios), e ${kind === "audio" ? "este áudio" : "este arquivo"} tem ${formatBytes(size)}.`;
  }
  return null;
}
