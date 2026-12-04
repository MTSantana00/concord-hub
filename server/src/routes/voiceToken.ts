import { AccessToken } from "livekit-server-sdk";
import { Router } from "express";
import { logAction } from "../audit.js";
import { requireAuth, type AuthConfig } from "../auth.js";
import type { Db } from "../db.js";
import type { Hub } from "../hub.js";
import { timeoutLeft } from "../channelAccess.js";
import { callRoomName, roomName, type MediaPool } from "../mediaPool.js";
import { standing } from "../roles.js";
import { realRoomService, type RoomServiceFactory } from "../voiceEject.js";

export type { MediaConfig } from "../mediaPool.js";
export type { RoomServiceFactory } from "../voiceEject.js";

/**
 * Prazo da chave do LiveKit. Ela só é conferida ao conectar: quem já está na sala não cai quando ela vence,
 * porque o LiveKit manda ao cliente uma chave renovada enquanto ele estiver conectado (e o livekit-client usa
 * essa chave nova para reconectar sozinho). Prazo curto limita o que uma chave vazada ou de quem foi tirado vale.
 */
export const VOICE_TOKEN_TTL = "10m";

export { callRoomName, roomName } from "../mediaPool.js";

/**
 * POST /api/voice/token { channelId } -> { token, url }
 * Só quem está sentado na sala de voz (entrou pelo WebSocket, que já conferiu que é membro) recebe a chave
 * para entrar na sala do LiveKit; ela só abre aquela sala.
 */
export function voiceTokenRouter(db: Db, cfg: AuthConfig, hub: Hub, pool: MediaPool, makeRoomService: RoomServiceFactory = realRoomService) {
  const router = Router();
  router.use(requireAuth(cfg));
  // quem tira alguém da sala à força (ban, expulsão, timeout, sessão encerrada) usa o mesmo RoomService
  hub.voice.ejector.makeRoomService = makeRoomService;

  router.post("/token", async (req, res) => {
    const userId = res.locals.userId as number;
    const { channelId, dmId } = req.body ?? {};
    let room: string;
    if (Number.isInteger(dmId)) {
      // Chamada na DM: só os dois participantes, e só depois de atendida
      if (hub.calls.activeFor(userId)?.dmId !== dmId) {
        res.status(403).json({ error: "Não há chamada em andamento" });
        return;
      }
      room = callRoomName(dmId);
    } else if (Number.isInteger(channelId)) {
      const seat = hub.voice.seatOf(userId);
      if (!seat || seat.channelId !== channelId) {
        res.status(403).json({ error: "Entre na sala de voz primeiro" });
        return;
      }
      if (timeoutLeft(db, seat.serverId, userId) > 0) {
        res.status(403).json({ error: "Você está em timeout neste servidor" });
        return;
      }
      room = roomName(channelId);
    } else {
      res.status(400).json({ error: "Informe o canal de voz ou a conversa" });
      return;
    }

    const user = db.prepare("SELECT username FROM users WHERE id = ?").get(userId) as { username: string };
    // A sala fica presa ao servidor de mídia em que começou; quem entra depois vai para o mesmo
    const media = pool.pick(room, userId);
    const token = new AccessToken(media.apiKey, media.apiSecret, {
      identity: String(userId),
      name: user.username,
      ttl: VOICE_TOKEN_TTL,
    });
    token.addGrant({
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
    });
    res.json({ token: await token.toJwt(), url: media.url });
  });

  /**
   * POST /api/voice/kick { userId }: tira a pessoa da sala de voz em que está agora.
   * Quem pode: dono e cargos com "expulsar e banir" do servidor da sala; ninguém tira o dono nem a si mesmo,
   * e quem modera não tira outro que também modera (só o dono faz isso), como na expulsão do servidor.
   */
  router.post("/kick", async (req, res) => {
    const me = res.locals.userId as number;
    const target = req.body?.userId;
    const seat = Number.isInteger(target) ? hub.voice.seatOf(target) : undefined;
    if (!seat || target === me) {
      res.status(404).json({ error: "Essa pessoa não está em uma sala de voz" });
      return;
    }
    const mine = standing(db, seat.serverId, me);
    if (!mine?.permissions.has("kick_ban")) {
      res.status(403).json({ error: "Seu cargo não pode tirar pessoas da sala" });
      return;
    }
    const theirs = standing(db, seat.serverId, target);
    if (theirs?.isOwner) {
      res.status(403).json({ error: "O dono do servidor não pode ser tirado da sala" });
      return;
    }
    if (!mine.isOwner && theirs?.permissions.has("kick_ban")) {
      res.status(403).json({ error: "Só o dono pode tirar da sala quem também modera" });
      return;
    }
    const kicked = hub.voice.kick(target, me); // também derruba a ligação de mídia, no servidor de mídia DA SALA
    logAction(db, seat.serverId, me, "voice.kicked", target);
    await kicked?.ejected;
    res.status(204).end();
  });

  return router;
}
