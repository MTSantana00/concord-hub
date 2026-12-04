import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { Router } from "express";
import { requireAuth, type AuthConfig } from "../auth.js";
import { copyDatabase, listBackups, stamp, verifyCopy } from "../backup.js";
import type { Db } from "../db.js";
import { templates, type MailService } from "../mail.js";
import { limiter, type LimitSpec } from "../rateLimit.js";
import type { UsageMeter } from "../usage.js";

const NO_PASSWORD = "!"; // conta criada pelo Google/GitHub não tem senha (ver routes/oauth.ts)

/** Senha errada no download do backup: poucas tentativas por pessoa. */
export const BACKUP_PASSWORD_LIMIT: LimitSpec = {
  max: 5,
  windowMs: 15 * 60_000,
  by: "user",
  message: (n) => `Muitas tentativas. Tente de novo em ${n} ${n === 1 ? "segundo" : "segundos"}.`,
};

/** Só a administradora da plataforma (a primeira conta): backups do banco. */
export function adminRouter(db: Db, cfg: AuthConfig, backupDir: string, meter: UsageMeter, mail: MailService | null = null, rateLimit = true) {
  const router = Router();
  router.use(requireAuth(cfg));
  router.use((_req, res, next) => {
    const row = db.prepare("SELECT is_admin FROM users WHERE id = ?").get(res.locals.userId as number) as { is_admin: number } | undefined;
    if (!row?.is_admin) {
      res.status(403).json({ error: "Só a administradora da plataforma pode fazer isso" });
      return;
    }
    next();
  });

  /** Uso do plano de voz no mês, saúde da VM e avisos de limite. */
  router.get("/usage", (_req, res) => {
    res.json(meter.status());
  });

  /** Marca os avisos como lidos (todos, ou só o id informado). */
  router.post("/alerts/ack", (req, res) => {
    const id = req.body?.id;
    if (id !== undefined && !Number.isInteger(id)) {
      res.status(400).json({ error: "Aviso inválido" });
      return;
    }
    meter.ack(id);
    res.status(204).end();
  });

  /** Backups automáticos guardados na VM. */
  router.get("/backups", (_req, res) => {
    res.json({ backups: listBackups(backupDir) });
  });

  /** O download do banco agora pede a senha (POST); o link antigo explica o que mudou. */
  router.get("/backup", (_req, res) => {
    res.set("Allow", "POST");
    res.status(405).json({ error: "Para baixar o backup, confirme a sua senha." });
  });

  /**
   * Um backup novo do banco, para guardar fora da VM. Leva TUDO (mensagens, conversas diretas, e-mails), então:
   * pede a senha de novo, registra cada download nos avisos da administração e avisa as administradoras por e-mail.
   */
  router.post("/backup", limiter(BACKUP_PASSWORD_LIMIT, rateLimit), async (req, res) => {
    const userId = res.locals.userId as number;
    const me = db.prepare("SELECT username, password_hash FROM users WHERE id = ?").get(userId) as { username: string; password_hash: string };
    if (me.password_hash === NO_PASSWORD) {
      res.status(403).json({ error: "Sua conta entra só pelo Google/GitHub e não tem senha. Defina uma senha antes de baixar o backup." });
      return;
    }
    const password = req.body?.password;
    if (typeof password !== "string" || !(await bcrypt.compare(password, me.password_hash))) {
      console.warn(`Backup do banco: senha errada (conta ${userId}).`);
      res.status(403).json({ error: "A senha está errada." });
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), "concord-dl-"));
    const file = join(dir, "backup.db");
    const cleanup = () => rmSync(dir, { recursive: true, force: true });
    try {
      copyDatabase(db, file);
      if (verifyCopy(file)) throw new Error("cópia inválida");
    } catch {
      cleanup();
      res.status(500).json({ error: "Não foi possível gerar o backup" });
      return;
    }
    // registro: aviso na tela da administração (com push) e no log do servidor; e-mail para as administradoras
    const when = new Date();
    const whenText = when.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
    meter.notify(
      `backup-download:${when.toISOString()}:${userId}`,
      "aviso",
      "Backup do banco baixado",
      `${me.username} baixou uma cópia completa do banco (com mensagens e conversas diretas) em ${whenText}. Se não foi você, troque a senha e use "Sair de todos os aparelhos".`,
    );
    console.log(`Backup do banco baixado por ${me.username} (conta ${userId}) em ${when.toISOString()}.`);
    if (mail?.enabled) {
      const admins = db.prepare("SELECT email FROM users WHERE is_admin = 1 AND email IS NOT NULL").all() as { email: string }[];
      for (const a of admins) void mail.notify(a.email, templates.backupDownloaded(me.username, whenText));
    }

    res.set("Cache-Control", "no-store");
    res.download(file, `concord-${stamp(when)}.db`, cleanup);
  });

  return router;
}
