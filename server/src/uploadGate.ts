import type { RequestHandler } from "express";

/** Quantos envios de arquivo (anexo ou áudio) o servidor recebe ao mesmo tempo. Cada um ocupa memória até terminar. */
export const MAX_CONCURRENT_UPLOADS = 4;
/** Quantas dessas vagas uma mesma pessoa pode ocupar ao mesmo tempo (uma conta sozinha não trava os envios de todos). */
export const MAX_CONCURRENT_UPLOADS_PER_USER = 2;

/**
 * Porteiro dos envios: se já há envios demais em andamento (no total ou da mesma pessoa), pede para tentar de novo
 * em instantes (o limite de tamanho de cada envio continua com quem lê o corpo).
 * Um porteiro só serve a todas as rotas de envio (a contagem é global, do servidor inteiro).
 */
export function uploadGate(max = MAX_CONCURRENT_UPLOADS, perUser = MAX_CONCURRENT_UPLOADS_PER_USER): RequestHandler {
  let active = 0;
  const byUser = new Map<string, number>();
  return (req, res, next) => {
    const who = String(res.locals.userId ?? req.ip ?? "?");
    const mine = byUser.get(who) ?? 0;
    if (active >= max || mine >= perUser) {
      res.set("Retry-After", "3");
      res.status(503).json({
        error: mine >= perUser ? "Você já está enviando outros arquivos. Espere terminar e tente de novo." : "O servidor está recebendo outros arquivos agora. Tente de novo em instantes.",
      });
      return;
    }
    active++;
    byUser.set(who, mine + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active--;
      const left = (byUser.get(who) ?? 1) - 1;
      if (left > 0) byUser.set(who, left);
      else byUser.delete(who);
    };
    res.on("close", release); // vale também para quem desiste no meio do envio
    res.on("finish", release);
    next();
  };
}
