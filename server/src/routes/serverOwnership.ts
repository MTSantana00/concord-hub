import { Router, type Response } from "express";
import { logAction } from "../audit.js";
import { requireAuth, type AuthConfig } from "../auth.js";
import { messageFileIds, purgeDanglingState, removeMessageFiles } from "../dataCleanup.js";
import type { Db } from "../db.js";
import type { Hub } from "../hub.js";
import { removeImage } from "../images.js";
import { defaultRoleId, standing } from "../roles.js";
import { serverWithChannels } from "./servers.js";

/**
 * O dono do servidor pode apagá-lo de vez ou passar a posse para outro membro (LGPD: assim quem é dono também
 * consegue excluir a própria conta). As duas ações pedem o nome do servidor digitado, para não sair por engano.
 *
 *  DELETE /api/servers/:id            { confirm: "<nome do servidor>" }               -> 204
 *  POST   /api/servers/:id/transfer   { userId: <membro>, confirm: "<nome do servidor>" } -> 200 { server }
 */
export function serverOwnershipRouter(db: Db, cfg: AuthConfig, hub: Hub, mediaDir: string, imagesDir: string) {
  const router = Router();
  router.use(requireAuth(cfg));

  /** O servidor, se quem pede é o dono; senão responde 404 (não é membro) ou 403 (não é o dono) e devolve null. */
  function ownedServer(res: Response, rawId: string): { id: number; name: string } | null {
    const serverId = Number(rawId);
    const me = Number.isInteger(serverId) ? standing(db, serverId, res.locals.userId as number) : null;
    if (!me) {
      res.status(404).json({ error: "Servidor não encontrado" });
      return null;
    }
    if (!me.isOwner) {
      res.status(403).json({ error: "Só o dono do servidor pode fazer isso" });
      return null;
    }
    return db.prepare("SELECT id, name FROM servers WHERE id = ?").get(serverId) as { id: number; name: string };
  }

  const confirmed = (raw: unknown, name: string) => typeof raw === "string" && raw.trim() === name.trim();

  router.delete("/:id", async (req, res) => {
    const server = ownedServer(res, req.params.id);
    if (!server) return;
    if (!confirmed(req.body?.confirm, server.name)) {
      res.status(400).json({ error: "Para confirmar, digite o nome do servidor exatamente como ele é." });
      return;
    }

    // anotado antes de o banco esquecer: quem avisar, que salas de voz fechar e que arquivos apagar
    const members = (db.prepare("SELECT user_id FROM members WHERE server_id = ?").all(server.id) as { user_id: number }[]).map((m) => m.user_id);
    const voiceChannels = db.prepare("SELECT id FROM channels WHERE server_id = ? AND type = 'voice'").all(server.id) as { id: number }[];
    const files = messageFileIds(db, "channel_id IN (SELECT id FROM channels WHERE server_id = ?)", server.id);

    // fecha as salas de voz ANTES de apagar: com os canais ainda no banco, o aviso de saída (voice.left) chega a quem está nelas
    for (const ch of voiceChannels) hub.voice.closeChannel(ch.id);

    db.exec("BEGIN");
    try {
      // em cascata: canais, mensagens (com reações, enquetes e votos), categorias, cargos, membros, convites, bans e log
      db.prepare("DELETE FROM servers WHERE id = ?").run(server.id);
      purgeDanglingState(db); // marcas de leitura e silenciamentos dos canais e do servidor
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      console.error("Falha ao apagar servidor:", err instanceof Error ? err.message : err);
      res.status(500).json({ error: "Não foi possível apagar o servidor agora. Nada foi apagado." });
      return;
    }
    hub.publishToUsers(members, { type: "server.deleted", serverId: server.id });

    await Promise.all([removeMessageFiles(mediaDir, files), removeImage(imagesDir, "icon", server.id)]);
    res.status(204).end();
  });

  router.post("/:id/transfer", (req, res) => {
    const me = res.locals.userId as number;
    const server = ownedServer(res, req.params.id);
    if (!server) return;
    const targetId = req.body?.userId;
    if (!Number.isInteger(targetId) || targetId === me) {
      res.status(400).json({ error: "Escolha outro membro do servidor para ser o novo dono" });
      return;
    }
    if (!standing(db, server.id, targetId)) {
      res.status(404).json({ error: "Membro não encontrado" });
      return;
    }
    if (!confirmed(req.body?.confirm, server.name)) {
      res.status(400).json({ error: "Para confirmar, digite o nome do servidor exatamente como ele é." });
      return;
    }

    db.exec("BEGIN");
    try {
      db.prepare("UPDATE servers SET owner_id = ? WHERE id = ?").run(targetId, server.id);
      // o dono não tem cargo nem timeout; quem era dono vira membro comum (cargo padrão) e o novo dono decide o resto
      db.prepare("UPDATE members SET role_id = NULL, timeout_until = NULL WHERE server_id = ? AND user_id = ?").run(server.id, targetId);
      db.prepare("UPDATE members SET role_id = ? WHERE server_id = ? AND user_id = ?").run(defaultRoleId(db, server.id), server.id, me);
      logAction(db, server.id, me, "server.transferred", targetId);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    hub.publishToServer(server.id, { type: "server.owner_changed", serverId: server.id, ownerId: targetId, previousOwnerId: me });
    res.json({ server: serverWithChannels(db, server.id, me) });
  });

  return router;
}
