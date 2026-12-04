import type { WebSocket } from "ws";
import type { Db } from "./db.js";
import { audience, canSeeChannel, timeoutLeft } from "./channelAccess.js";
import type { Hub } from "./hub.js";
import { callRoomName, roomName } from "./mediaPool.js";
import { MediaEjector } from "./voiceEject.js";

interface Seat {
  channelId: number;
  serverId: number;
  /** A conexão que entrou; se ela cair, a pessoa sai da sala (outras abas não seguram a vaga). */
  ws: WebSocket;
}

export interface Participant {
  channelId: number;
  userId: number;
  username: string;
}

/**
 * Quem está em cada sala de voz. Vive só na memória: se o servidor reinicia, todos saem
 * (as conexões também caem). Uma pessoa ocupa no máximo uma sala por vez.
 */
export class VoiceRooms {
  private seats = new Map<number, Seat>();
  /** Derruba a ligação de mídia (LiveKit) de quem é tirado à força; o createApp troca o RoomService nos testes. */
  readonly ejector: MediaEjector;

  constructor(
    private db: Db,
    private hub: Hub,
  ) {
    this.ejector = new MediaEjector(
      () => this.hub.media,
      (room, userId) => room === roomName(this.seats.get(userId)?.channelId ?? -1) || room === callRoomName(this.hub.calls.activeFor(userId)?.dmId ?? -1),
    );
  }

  /** Entra na sala. Devolve a mensagem de erro, ou null se deu certo. */
  join(userId: number, ws: WebSocket, channelId: unknown): string | null {
    if (!Number.isInteger(channelId)) return "Canal inválido";
    const channel = this.db
      .prepare(
        `SELECT c.id, c.server_id, s.owner_id, c.private FROM channels c
         JOIN servers s ON s.id = c.server_id
         JOIN members m ON m.server_id = c.server_id
         WHERE c.id = ? AND c.type = 'voice' AND m.user_id = ?`,
      )
      .get(channelId as number, userId) as { id: number; server_id: number; owner_id: number; private: number } | undefined;
    if (!channel || !canSeeChannel(this.db, channel, userId)) return "Canal de voz não encontrado";
    const timeout = timeoutLeft(this.db, channel.server_id, userId);
    if (timeout > 0) return `Você está em timeout neste servidor e não pode entrar na voz por mais ${waitText(timeout)}`;

    this.hub.calls.hangupFor(userId); // sala de voz e chamada na DM não ao mesmo tempo
    const current = this.seats.get(userId);
    if (current?.channelId === channel.id) {
      // mesma sala, outro aparelho ou aba: a vaga passa para a conexão nova, sem avisar a sala;
      // só o aparelho antigo é avisado, para largar a ligação em vez de brigar pela mesma voz
      const old = current.ws;
      current.ws = ws;
      if (old !== ws && old.readyState === old.OPEN) old.send(JSON.stringify({ type: "voice.moved", channelId: channel.id }));
      return null;
    }
    if (current) this.leave(userId);

    this.seats.set(userId, { channelId: channel.id, serverId: channel.server_id, ws });
    const user = this.db.prepare("SELECT username FROM users WHERE id = ?").get(userId) as { username: string };
    this.hub.publishToChannel(channel.id, {
      type: "voice.joined",
      serverId: channel.server_id,
      channelId: channel.id,
      user: { id: userId, username: user.username },
    });
    return null;
  }

  leave(userId: number) {
    const seat = this.seats.get(userId);
    if (!seat) return;
    this.seats.delete(userId);
    this.hub.media?.left(roomName(seat.channelId), userId);
    this.hub.publishToChannel(seat.channelId, {
      type: "voice.left",
      serverId: seat.serverId,
      channelId: seat.channelId,
      userId,
    });
  }

  /**
   * Tira a pessoa da sala à força: sai da lista e a ligação de mídia dela cai no LiveKit (principal ou reserva).
   * Devolve a promessa de quando o LiveKit respondeu (ou desistiu), para quem quiser esperar.
   */
  private forceOut(userId: number): Promise<void> {
    const seat = this.seats.get(userId);
    if (!seat) return Promise.resolve();
    const room = roomName(seat.channelId);
    const servers = this.ejector.serversOf(room); // antes de sair: ao sair, a sala pode sumir do pool
    this.leave(userId);
    return this.ejector.eject(room, userId, servers);
  }

  /** Tira a pessoa da sala (expulsão por quem modera). Avisa só ela, depois todos; devolve a sala de onde saiu. */
  kick(userId: number, byUserId: number, reason?: "timeout"): { channelId: number; serverId: number; ejected: Promise<void> } | undefined {
    const seat = this.seats.get(userId);
    if (!seat) return undefined;
    this.hub.publishToUsers([userId], { type: "voice.kicked", serverId: seat.serverId, channelId: seat.channelId, byUserId, ...(reason && { reason }) });
    return { channelId: seat.channelId, serverId: seat.serverId, ejected: this.forceOut(userId) };
  }

  /** O canal vai ser apagado: todos que estão nele saem da sala (e do LiveKit). */
  closeChannel(channelId: number) {
    for (const [userId, seat] of [...this.seats]) if (seat.channelId === channelId) void this.forceOut(userId);
  }

  /** A pessoa saiu (ou foi tirada: expulsa, banida) do servidor: se estava numa sala dele, sai da sala e do LiveKit. */
  removeFromServer(userId: number, serverId: number) {
    if (this.seats.get(userId)?.serverId === serverId) void this.forceOut(userId);
  }

  /** A pessoa ficou em timeout no servidor: se estava numa sala dele, é tirada (e não entra de novo até acabar). */
  timedOut(userId: number, serverId: number, byUserId: number) {
    if (this.seats.get(userId)?.serverId === serverId) this.kick(userId, byUserId, "timeout");
  }

  /**
   * Tira a pessoa de toda voz: da sala de voz e da chamada na DM, inclusive no LiveKit. Para conta excluída,
   * banimento geral ou qualquer caso em que ela não deve mais ouvir nem falar em lugar nenhum.
   */
  disconnectUser(userId: number): Promise<void> {
    const voice = this.forceOut(userId);
    const call = this.hub.calls.activeFor(userId);
    const callRoom = call && callRoomName(call.dmId);
    const callServers = callRoom ? this.ejector.serversOf(callRoom) : [];
    this.hub.calls.hangupFor(userId); // também cancela chamada que ainda toca
    const ejected = callRoom ? this.ejector.eject(callRoom, userId, callServers) : Promise.resolve();
    return Promise.all([voice, ejected]).then(() => undefined);
  }

  /**
   * Esta conexão vai ser fechada à força (sessão encerrada: "sair de todos", troca ou redefinição de senha).
   * Se era ela que segurava a sala de voz ou a chamada, a pessoa sai delas e a ligação de mídia também cai.
   * As outras conexões da pessoa (o aparelho que fez a troca) não são afetadas.
   * Chame ANTES de `ws.close()`: depois do fechamento a sala já foi liberada e não dá mais para saber qual era.
   */
  socketRevoked(userId: number, ws: WebSocket): Promise<void> {
    const voice = this.seats.get(userId)?.ws === ws ? this.forceOut(userId) : Promise.resolve();
    const call = this.hub.calls.activeFor(userId);
    const callRoom = call && callRoomName(call.dmId);
    const callServers = callRoom ? this.ejector.serversOf(callRoom) : [];
    this.hub.calls.socketClosed(userId, ws); // só encerra se a chamada estava nesta conexão
    const ended = callRoom !== undefined && this.hub.calls.activeFor(userId)?.dmId !== call?.dmId;
    const ejected = ended && callRoom ? this.ejector.eject(callRoom, userId, callServers) : Promise.resolve();
    return Promise.all([voice, ejected]).then(() => undefined);
  }

  /** A conexão caiu: se era ela que segurava a vaga, a pessoa sai da sala. */
  socketClosed(userId: number, ws: WebSocket) {
    if (this.seats.get(userId)?.ws === ws) this.leave(userId);
  }

  /** Quantas pessoas há em cada sala agora (para contar o uso do plano de voz). */
  roomSizes(): { room: string; size: number }[] {
    const counts = new Map<number, number>();
    for (const seat of this.seats.values()) counts.set(seat.channelId, (counts.get(seat.channelId) ?? 0) + 1);
    return [...counts].map(([channelId, size]) => ({ room: roomName(channelId), size }));
  }

  /** Em que sala a pessoa está agora (undefined se em nenhuma). */
  seatOf(userId: number): { channelId: number; serverId: number } | undefined {
    const seat = this.seats.get(userId);
    return seat && { channelId: seat.channelId, serverId: seat.serverId };
  }

  /** Quem está em cada sala de voz de um servidor. */
  participants(serverId: number, viewerId?: number): Participant[] {
    const result: Participant[] = [];
    for (const [userId, seat] of this.seats) {
      if (seat.serverId !== serverId) continue;
      if (viewerId !== undefined && !audience(this.db, seat.channelId).includes(viewerId)) continue;
      const u = this.db.prepare("SELECT username FROM users WHERE id = ?").get(userId) as { username: string };
      result.push({ channelId: seat.channelId, userId, username: u.username });
    }
    return result;
  }
}

function waitText(seconds: number): string {
  if (seconds < 90) return `${seconds} s`;
  const min = Math.ceil(seconds / 60);
  if (min < 90) return `${min} min`;
  const h = Math.ceil(min / 60);
  return h < 48 ? `${h} h` : `${Math.ceil(h / 24)} dias`;
}
