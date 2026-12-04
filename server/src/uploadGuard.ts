import { statfsSync } from "node:fs";
import { resolve } from "node:path";
import type { RequestHandler } from "express";
import { canPostInChannel, sendBlock } from "./channelAccess.js";
import type { Db } from "./db.js";
import { READ_ONLY_ERROR, channelForMember } from "./routes/messages.js";
import { NO_SHARED_SERVER_ERROR, dmForParticipant, dmIsOpen } from "./routes/dms.js";

/** Limites de disco dos envios (anexos e áudios). */
export interface UploadLimits {
  /** Quanto cada pessoa pode enviar em 24 h, somando anexos e áudios. */
  dailyBytes: number;
  /** Espaço livre mínimo que precisa sobrar no disco depois do envio. */
  minFreeBytes: number;
}

const MB = 1024 * 1024;
export const DEFAULT_UPLOAD_LIMITS: UploadLimits = { dailyBytes: 150 * MB, minFreeBytes: 256 * MB };

export function uploadLimitsFromEnv(env: Record<string, string | undefined>): UploadLimits {
  const mb = (raw: string | undefined, fallback: number) => {
    const n = Number(raw);
    return raw && Number.isFinite(n) && n >= 0 ? n * MB : fallback;
  };
  return { dailyBytes: mb(env.UPLOAD_DAILY_MB, DEFAULT_UPLOAD_LIMITS.dailyBytes), minFreeBytes: mb(env.UPLOAD_MIN_FREE_MB, DEFAULT_UPLOAD_LIMITS.minFreeBytes) };
}

/**
 * Bytes enviados pela pessoa nas últimas 24 h. Anexos guardam o tamanho em `att_size`; os áudios também
 * (sem `att_name`, então nunca aparecem como anexo), justamente para entrar nesta conta.
 */
export function bytesSentToday(db: Db, userId: number): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(att_size), 0) AS n FROM messages WHERE user_id = ? AND att_size IS NOT NULL AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')")
    .get(userId) as { n: number };
  return row.n;
}

const humanMb = (bytes: number) => `${Math.round(bytes / MB)} MB`;

/** O erro de disco para um envio de `bytes` (cota diária ou disco cheio), ou null se pode gravar. */
export function diskError(db: Db, userId: number, bytes: number, dir: string, limits: UploadLimits): { status: number; error: string } | null {
  if (bytesSentToday(db, userId) + bytes > limits.dailyBytes) {
    return { status: 429, error: `Você chegou ao limite de ${humanMb(limits.dailyBytes)} de arquivos e áudios por dia. Tente de novo amanhã.` };
  }
  let free = Number.POSITIVE_INFINITY;
  try {
    const st = statfsSync(resolve(dir));
    free = Number(st.bavail) * Number(st.bsize);
  } catch {
    // pasta ainda não existe ou sistema sem statfs: quem grava descobre se faltar espaço
  }
  if (free - bytes < limits.minFreeBytes) {
    return { status: 507, error: "O servidor está sem espaço para arquivos agora. Avise a administradora." };
  }
  return null;
}

/**
 * Antes de receber o arquivo: confere se a pessoa pode enviar ali, a cota do dia e o espaço em disco.
 * Assim um envio que vai ser recusado não ocupa memória nem uma vaga do porteiro (uploadGate).
 */
export function uploadPrecheck(db: Db, dir: string, limits: UploadLimits): RequestHandler {
  return (req, res, next) => {
    const userId = res.locals.userId as number;
    const id = Number(req.params.id);
    if (req.path.startsWith("/api/dms/")) {
      const dm = dmForParticipant(db, id, userId);
      if (!dm) {
        res.status(404).json({ error: "Conversa não encontrada" });
        return;
      }
      if (!dmIsOpen(db, dm)) {
        res.status(403).json({ error: NO_SHARED_SERVER_ERROR });
        return;
      }
    } else {
      const channel = channelForMember(db, id, userId);
      if (!channel) {
        res.status(404).json({ error: "Canal não encontrado" });
        return;
      }
      if (!canPostInChannel(db, channel, userId)) {
        res.status(403).json({ error: READ_ONLY_ERROR });
        return;
      }
      const block = sendBlock(db, channel, userId);
      if (block) {
        res.status(block.status).json({ error: block.error, retryAfter: block.retryAfter });
        return;
      }
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    const problem = diskError(db, userId, Number.isFinite(declared) && declared > 0 ? declared : 0, dir, limits);
    if (problem) {
      res.status(problem.status).json({ error: problem.error });
      return;
    }
    next();
  };
}
