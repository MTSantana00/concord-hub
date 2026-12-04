import { logAction } from "./audit.js";
import type { Db } from "./db.js";
import { defaultRoleId } from "./roles.js";

export const DEFAULT_INVITE_LIMIT = 10;
/** Quantos dias um convite novo vale. */
export const INVITE_TTL_DAYS = 7;

/** Agora no mesmo formato das datas do banco (ISO 8601 UTC), para comparar como texto. */
export const nowIso = () => new Date().toISOString();

/** O convite venceu? (sem prazo = convite antigo já usado ou revogado; não vence) */
export const inviteExpired = (expiresAt: string | null) => expiresAt !== null && expiresAt <= nowIso();

export type Accepted = { ok: true; serverId: number; joined: boolean } | { ok: false; status: number; error: string };

/**
 * Usa um convite para a pessoa entrar no servidor. O convite vale uma vez só: quem usar primeiro o consome.
 * Quem já é membro não gasta o convite. Não abre transação: quem chama decide (para poder desfazer outras coisas junto).
 */
export function acceptInvite(db: Db, code: unknown, userId: number): Accepted {
  const invite =
    typeof code === "string"
      ? (db.prepare("SELECT server_id, created_by, used_by, revoked_at, expires_at FROM invites WHERE code = ?").get(code) as
          | { server_id: number; created_by: number; used_by: number | null; revoked_at: string | null; expires_at: string | null }
          | undefined)
      : undefined;
  if (!invite || invite.revoked_at) return { ok: false, status: 404, error: "Convite inválido ou expirado" };
  // quem convidou foi expulso, banido ou saiu do servidor: os convites pendentes dele param de valer
  const creatorStays = db
    .prepare("SELECT 1 FROM members WHERE server_id = ? AND user_id = ? UNION ALL SELECT 1 FROM servers WHERE id = ? AND owner_id = ?")
    .get(invite.server_id, invite.created_by, invite.server_id, invite.created_by);
  if (invite.used_by === null && !creatorStays) {
    return { ok: false, status: 404, error: "Convite inválido ou expirado" };
  }
  if (invite.used_by === null && inviteExpired(invite.expires_at)) {
    return { ok: false, status: 410, error: "Esse convite venceu. Peça um novo link a quem te convidou." };
  }

  if (db.prepare("SELECT 1 FROM bans WHERE server_id = ? AND user_id = ?").get(invite.server_id, userId)) {
    return { ok: false, status: 403, error: "Você foi banido deste servidor" };
  }
  if (db.prepare("SELECT 1 FROM members WHERE server_id = ? AND user_id = ?").get(invite.server_id, userId)) {
    return { ok: true, serverId: invite.server_id, joined: false };
  }

  const consumed = db
    .prepare(
      "UPDATE invites SET used_by = ?, used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE code = ? AND used_by IS NULL AND revoked_at IS NULL",
    )
    .run(userId, code as string);
  if (consumed.changes === 0) return { ok: false, status: 410, error: "Esse convite já foi usado. Peça um novo link." };

  db.prepare("INSERT INTO members (server_id, user_id, role_id) VALUES (?, ?, ?)").run(
    invite.server_id,
    userId,
    defaultRoleId(db, invite.server_id),
  );
  logAction(db, invite.server_id, userId, "invite.used", invite.created_by, "");
  return { ok: true, serverId: invite.server_id, joined: true };
}

/** Convites que a pessoa criou e ainda contam no limite: pendentes dentro do prazo e usados (revogados e vencidos devolvem a vaga). */
export function invitesCounted(db: Db, userId: number): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND revoked_at IS NULL AND (used_by IS NOT NULL OR expires_at IS NULL OR expires_at > ?)")
      .get(userId, nowIso()) as { n: number }
  ).n;
}
