import { RoomServiceClient } from "livekit-server-sdk";
import { httpUrlOf, type MediaConfig, type MediaName, type MediaPool } from "./mediaPool.js";

/** Quem derruba a ligação de mídia de uma pessoa (o LiveKit de verdade; os testes trocam por um falso). */
export type RoomServiceFactory = (c: MediaConfig) => { removeParticipant(room: string, identity: string): Promise<unknown> };
export const realRoomService: RoomServiceFactory = (c) => new RoomServiceClient(httpUrlOf(c.url), c.apiKey, c.apiSecret);

/** Quanto esperar a API do LiveKit em cada pedido (melhor esforço: sem resposta, segue a vida). */
const CALL_TIMEOUT_MS = 2000;

/**
 * Depois de tirar alguém à força, confere de novo nestes momentos se a pessoa voltou à sala do LiveKit sem ter
 * vaga (ex.: um cliente modificado que reconecta com a chave que ainda tinha). A chave que damos vale 10 min e
 * o LiveKit renova a de quem está conectado com o mesmo prazo, então depois de ~11 min nenhuma chave dela vale mais.
 */
export const RECHECK_MS = [30_000, 120_000, 300_000, 660_000];

/**
 * Tira uma pessoa de uma sala do LiveKit (principal ou reserva): é o que faz a voz e o vídeo dela pararem de
 * verdade, porque sair da lista do Concord não derruba a ligação de mídia que já está aberta.
 */
export class MediaEjector {
  makeRoomService: RoomServiceFactory = realRoomService;
  recheckMs: number[] = RECHECK_MS;
  private watches = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private pool: () => MediaPool | null,
    /** A pessoa voltou a ter direito à sala (entrou de novo pelo jeito normal)? Então a vigilância para. */
    private allowed: (room: string, userId: number) => boolean,
  ) {}

  /**
   * Em qual servidor de mídia a sala está. Tem que ser lido ANTES de a pessoa sair da sala no Concord: ao sair,
   * a sala pode sumir do pool. Sala desconhecida: tenta nas duas (a chave de uma não abre a outra).
   */
  serversOf(room: string): MediaName[] {
    const pool = this.pool();
    if (!pool) return [];
    const known = pool.serverOf(room);
    if (known) return [known];
    return pool.hasPrimary ? ["primary", "fallback"] : ["fallback"];
  }

  /** Derruba a pessoa da sala no LiveKit e fica de olho por alguns minutos. Nunca falha (melhor esforço). */
  async eject(room: string, userId: number, servers: MediaName[] = this.serversOf(room)): Promise<void> {
    if (servers.length === 0) return;
    this.watch(room, userId, servers);
    await this.remove(room, userId, servers);
  }

  private async remove(room: string, userId: number, servers: MediaName[]) {
    const pool = this.pool();
    if (!pool) return;
    await Promise.all(
      servers.map(async (name) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.makeRoomService(pool.configOf(name)).removeParticipant(room, String(userId)),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("timeout")), CALL_TIMEOUT_MS);
              timer.unref?.();
            }),
          ]);
        } catch {
          // quem não está na sala dá 404; servidor fora do ar: a vigilância tenta de novo
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }

  private watch(room: string, userId: number, servers: MediaName[]) {
    const key = `${room}:${userId}`;
    clearTimeout(this.watches.get(key));
    const step = (i: number) => {
      if (i >= this.recheckMs.length) {
        this.watches.delete(key);
        return;
      }
      const t = setTimeout(() => {
        if (this.allowed(room, userId)) {
          this.watches.delete(key);
          return;
        }
        void this.remove(room, userId, servers);
        step(i + 1);
      }, this.recheckMs[i]);
      t.unref?.();
      this.watches.set(key, t);
    };
    step(0);
  }
}
