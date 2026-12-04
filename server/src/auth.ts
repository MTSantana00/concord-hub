import type { CookieOptions, NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

export const COOKIE_NAME = "concord_session";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Tipo gravado no token de sessão. Outros tokens assinados com o mesmo segredo (ex.: login externo) têm outro tipo. */
export const SESSION_TYP = "session";

export interface AuthConfig {
  jwtSecret: string;
  secureCookies: boolean;
  /** Versão atual do login da pessoa (null se a conta não existe). Trocar a senha ou "sair de todos" sobe a versão e derruba os logins antigos. */
  tokenVersion?: (userId: number) => number | null;
  /** A pessoa está com senha temporária e precisa trocá-la antes de usar o resto do app. */
  mustChangePassword?: (userId: number) => boolean;
}

export function cookieOptions(cfg: AuthConfig): CookieOptions {
  return { httpOnly: true, sameSite: "lax", secure: cfg.secureCookies, maxAge: WEEK_MS };
}

export function signToken(cfg: AuthConfig, userId: number, version = 0): string {
  return jwt.sign({ typ: SESSION_TYP, sub: String(userId), ver: version }, cfg.jwtSecret, { expiresIn: "7d", algorithm: "HS256" });
}

export interface Session {
  userId: number;
  /** Versão do login gravada no token (0 nos tokens antigos sem versão). */
  version: number;
}

/**
 * A sessão do cookie, ou null se ausente/inválida/expirada/de outro tipo.
 * Tokens emitidos antes do campo `typ` (sem `typ` e sem `pur`) continuam valendo até vencer (no máximo 7 dias),
 * para ninguém ser deslogado no deploy; qualquer `typ` diferente de "session" é recusado.
 */
export function sessionFromToken(cfg: AuthConfig, token: unknown): Session | null {
  if (typeof token !== "string") return null;
  try {
    const payload = jwt.verify(token, cfg.jwtSecret, { algorithms: ["HS256"] });
    if (typeof payload === "string" || typeof payload.sub !== "string") return null;
    const legacy = payload.typ === undefined && payload.pur === undefined;
    if (payload.typ !== SESSION_TYP && !legacy) return null;
    if (!/^\d{1,15}$/.test(payload.sub)) return null;
    const id = Number(payload.sub);
    const version = typeof payload.ver === "number" ? payload.ver : 0;
    if (cfg.tokenVersion) {
      const current = cfg.tokenVersion(id);
      if (current === null || current !== version) return null;
    }
    return { userId: id, version };
  } catch {
    return null;
  }
}

/** Devolve o id do usuário do cookie, ou null se ausente/inválido/expirado. */
export function userIdFromToken(cfg: AuthConfig, token: unknown): number | null {
  return sessionFromToken(cfg, token)?.userId ?? null;
}

/** Com senha temporária, só dá para ver a própria conta, trocar a senha e sair. */
const ALLOWED_WITH_TEMP_PASSWORD = new Set(["GET /api/auth/me", "POST /api/auth/password", "POST /api/auth/logout"]);

export const MUST_CHANGE_ERROR = "Troque a senha temporária antes de continuar.";

export function requireAuth(cfg: AuthConfig) {
  return (req: Request, res: Response, next: NextFunction) => {
    const userId = userIdFromToken(cfg, req.cookies?.[COOKIE_NAME]);
    if (userId === null) {
      res.status(401).json({ error: "Não autenticado" });
      return;
    }
    if (cfg.mustChangePassword?.(userId)) {
      const path = (req.originalUrl ?? req.url).split("?")[0].replace(/\/+$/, "");
      if (!ALLOWED_WITH_TEMP_PASSWORD.has(`${req.method} ${path}`)) {
        res.status(403).json({ error: MUST_CHANGE_ERROR, mustChangePassword: true });
        return;
      }
    }
    res.locals.userId = userId;
    next();
  };
}
