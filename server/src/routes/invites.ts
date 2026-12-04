import { Router } from "express";
import { COOKIE_NAME, requireAuth, userIdFromToken, type AuthConfig } from "../auth.js";
import type { Db } from "../db.js";
import type { Hub } from "../hub.js";
import { acceptInvite, inviteExpired } from "../joining.js";
import { listMembers } from "../members.js";
import { serverWithChannels } from "./servers.js";

export type InvitePreview =
  | { status: "valid"; server: { name: string; memberCount: number }; invitedBy: string; expiresAt: string | null; alreadyMember: boolean }
  | { status: "used" | "expired" };

/**
 * O que a tela de convite mostra antes de entrar (sem login): nome do servidor, quantas pessoas, quem convidou e até quando vale.
 * Só um convite válido mostra o servidor; usado ou vencido diz só isso; inválido, revogado ou de quem saiu do servidor = 404.
 */
export function invitePreview(db: Db, code: string, viewerId: number | null): InvitePreview | null {
  const invite = db
    .prepare(
      `SELECT i.server_id, i.created_by, i.used_by, i.revoked_at, i.expires_at, s.name, s.owner_id,
              u.display_name, u.username,
              (SELECT COUNT(*) FROM members m WHERE m.server_id = i.server_id) AS members
       FROM invites i JOIN servers s ON s.id = i.server_id JOIN users u ON u.id = i.created_by
       WHERE i.code = ?`,
    )
    .get(code) as
    | { server_id: number; created_by: number; used_by: number | null; revoked_at: string | null; expires_at: string | null; name: string; owner_id: number; display_name: string | null; username: string; members: number }
    | undefined;
  if (!invite || invite.revoked_at) return null;
  if (invite.used_by !== null) return { status: "used" };
  const creatorStays = invite.owner_id === invite.created_by || !!db.prepare("SELECT 1 FROM members WHERE server_id = ? AND user_id = ?").get(invite.server_id, invite.created_by);
  if (!creatorStays) return null;
  if (inviteExpired(invite.expires_at)) return { status: "expired" };
  const alreadyMember = viewerId !== null && !!db.prepare("SELECT 1 FROM members WHERE server_id = ? AND user_id = ?").get(invite.server_id, viewerId);
  // Sem login a prévia não revela o nome de usuário (é o que se usa para entrar): só o nome de exibição, ou "Alguém"
  const invitedBy = invite.display_name?.trim() || (viewerId !== null ? invite.username : "Alguém");
  return { status: "valid", server: { name: invite.name, memberCount: invite.members }, invitedBy, expiresAt: invite.expires_at, alreadyMember };
}

const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function invitesRouter(db: Db, cfg: AuthConfig, hub: Hub) {
  const router = Router();

  /** GET /api/invites/:code — prévia pública do convite (a tela de entrada mostra para onde a pessoa foi chamada). */
  router.get("/:code", (req, res) => {
    const code = req.params.code;
    const preview = CODE_RE.test(code) ? invitePreview(db, code, userIdFromToken(cfg, req.cookies?.[COOKIE_NAME])) : null;
    if (!preview) {
      res.status(404).json({ error: "Convite inválido ou expirado" });
      return;
    }
    if (preview.status === "used") {
      res.status(410).json({ ...preview, error: "Esse convite já foi usado. Peça um novo link a quem te convidou." });
      return;
    }
    if (preview.status === "expired") {
      res.status(410).json({ ...preview, error: "Esse convite venceu. Peça um novo link a quem te convidou." });
      return;
    }
    res.set("Cache-Control", "no-store");
    res.json(preview);
  });

  router.use(requireAuth(cfg));

  router.post("/:code/join", (req, res) => {
    const userId = res.locals.userId as number;
    db.exec("BEGIN");
    let result;
    try {
      result = acceptInvite(db, req.params.code, userId);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    if (result.joined) {
      // Entrou agora: quem está com o servidor aberto vê o novo membro na hora
      const member = listMembers(db, hub, result.serverId).find((m) => m.id === userId);
      hub.publishToServer(result.serverId, { type: "member.joined", serverId: result.serverId, member });
    }
    res.json({ server: serverWithChannels(db, result.serverId, userId) });
  });

  return router;
}
