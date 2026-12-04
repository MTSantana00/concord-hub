import { TokenVerifier } from "livekit-server-sdk";
import type { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hubOf } from "./app.js";
import { MediaPool, type MediaConfig } from "./mediaPool.js";
import { closeAll, connect, pause, scenario } from "./testkit.js";

afterEach(closeAll);

const primary: MediaConfig = { url: "wss://principal.teste", apiKey: "kp", apiSecret: "segredo-principal" };
const fallback: MediaConfig = { url: "wss://reserva.teste", apiKey: "kf", apiSecret: "segredo-reserva" };

/** Servidor com principal e reserva falsas; `removed` anota cada removeParticipant que chegaria ao LiveKit. */
async function withMedia() {
  const state = { up: true };
  const pool = new MediaPool({ primary, fallback }, async () => state.up);
  const removed: Array<{ server: "principal" | "reserva"; room: string; identity: string }> = [];
  const s = await scenario({
    mediaPool: pool,
    makeRoomService: (cfg: MediaConfig) => ({
      removeParticipant: async (room: string, identity: string) => {
        removed.push({ server: cfg === primary ? "principal" : "reserva", room, identity });
      },
    }),
  });
  const hub = hubOf(s.app);
  const voiceId = (await s.ana.agent.post(`/api/servers/${s.server.id}/channels`).send({ name: "sala", type: "voice" })).body.channel.id as number;
  const derrubar = async () => {
    state.up = false;
    await pool.check();
    await pool.check();
  };
  const sentar = async (user: { cookie: string; agent: any }, withToken = true) => {
    const c = await connect(s.port, { Cookie: user.cookie });
    c.ws.send(JSON.stringify({ type: "voice.join", channelId: voiceId }));
    await c.next();
    if (withToken) expect((await user.agent.post("/api/voice/token").send({ channelId: voiceId })).status).toBe(200);
    return c;
  };
  const room = `voice-${voiceId}`;
  return { ...s, hub, pool, removed, voiceId, room, derrubar, sentar };
}

/** A conexão do lado do servidor (a que o hub guarda) de uma pessoa: o Dev Back-end fecha essas no "sair de todos". */
const serverSockets = (hub: ReturnType<typeof hubOf>, userId: number) => [...((hub as any).sockets.get(userId) ?? [])] as WebSocket[];

const moderar = async (s: Awaited<ReturnType<typeof withMedia>>, userId: number) => {
  const roles = (await s.ana.agent.get(`/api/servers/${s.server.id}/roles`)).body.roles as { id: number; name: string }[];
  await s.ana.agent.put(`/api/servers/${s.server.id}/members/${userId}/role`).send({ roleId: roles.find((r) => r.name === "Moderador")!.id });
};

describe("banido, expulso ou quem sai do servidor cai também do LiveKit", () => {
  it("banimento: sai da lista e da sala do LiveKit principal", async () => {
    const s = await withMedia();
    await s.sentar(s.beto);
    expect((await s.ana.agent.post(`/api/servers/${s.server.id}/bans`).send({ userId: s.beto.id })).status).toBe(201);
    await vi.waitFor(() => expect(s.removed).toEqual([{ server: "principal", room: s.room, identity: String(s.beto.id) }]));
    expect(s.hub.voice.seatOf(s.beto.id)).toBeUndefined();
  });

  it("expulsão do servidor numa sala que nasceu na reserva: usa a reserva", async () => {
    const s = await withMedia();
    await s.derrubar();
    await s.sentar(s.beto);
    expect((await s.ana.agent.delete(`/api/servers/${s.server.id}/members/${s.beto.id}`)).status).toBe(204);
    await vi.waitFor(() => expect(s.removed).toEqual([{ server: "reserva", room: s.room, identity: String(s.beto.id) }]));
  });

  it("sair do servidor por conta própria também derruba a mídia", async () => {
    const s = await withMedia();
    await s.sentar(s.beto);
    expect((await s.beto.agent.post(`/api/servers/${s.server.id}/leave`)).status).toBe(204);
    await vi.waitFor(() => expect(s.removed).toEqual([{ server: "principal", room: s.room, identity: String(s.beto.id) }]));
  });

  it("sala que o pool não conhece (sem chave pedida): tenta nas duas, principal e reserva", async () => {
    const s = await withMedia();
    await s.sentar(s.beto, false);
    await s.ana.agent.post(`/api/servers/${s.server.id}/bans`).send({ userId: s.beto.id });
    await vi.waitFor(() => expect(s.removed.map((r) => r.server).sort()).toEqual(["principal", "reserva"]));
  });

  it("canal de voz apagado: quem estava nele cai do LiveKit", async () => {
    const s = await withMedia();
    await s.sentar(s.beto);
    expect((await s.ana.agent.delete(`/api/servers/${s.server.id}/channels/${s.voiceId}`)).status).toBe(204);
    await vi.waitFor(() => expect(s.removed).toContainEqual({ server: "principal", room: s.room, identity: String(s.beto.id) }));
  });

  it("conta excluída: cai da sala de voz no LiveKit", async () => {
    const s = await withMedia();
    await s.sentar(s.beto);
    const res = await s.beto.agent.post("/api/auth/delete-account").send({ password: "senha-bem-longa", confirm: "beto" });
    expect(res.status).toBe(204);
    await vi.waitFor(() => expect(s.removed).toContainEqual({ server: "principal", room: s.room, identity: String(s.beto.id) }));
  });

  it("vigia por alguns minutos: se voltar ao LiveKit sem vaga (chave antiga), é tirado de novo; se voltar pelo jeito certo, para", async () => {
    const s = await withMedia();
    s.hub.voice.ejector.recheckMs = [40, 40];
    await s.sentar(s.beto);
    await s.ana.agent.post(`/api/servers/${s.server.id}/bans`).send({ userId: s.beto.id });
    await vi.waitFor(() => expect(s.removed).toHaveLength(3)); // na hora + 2 conferências
    await pause(150);
    expect(s.removed).toHaveLength(3); // depois do prazo, para

  });

  it("tirado só da sala (não do servidor) e volta pelo caminho normal: a vigilância não o derruba de novo", async () => {
    const s = await withMedia();
    s.hub.voice.ejector.recheckMs = [80, 80];
    const wb = await s.sentar(s.beto);
    expect((await s.ana.agent.post("/api/voice/kick").send({ userId: s.beto.id })).status).toBe(204);
    expect(s.removed).toHaveLength(1);
    wb.received.length = 0;
    wb.ws.send(JSON.stringify({ type: "voice.join", channelId: s.voiceId }));
    await vi.waitFor(() => expect(s.hub.voice.seatOf(s.beto.id)?.channelId).toBe(s.voiceId));
    await pause(250);
    expect(s.removed).toHaveLength(1);
  });
});

describe("prazo da chave de voz", () => {
  it("vale 10 minutos (o LiveKit renova a de quem está conectado)", async () => {
    const s = await withMedia();
    await s.sentar(s.beto, false);
    const res = await s.beto.agent.post("/api/voice/token").send({ channelId: s.voiceId });
    const claims = await new TokenVerifier("kp", "segredo-principal").verify(res.body.token);
    expect(claims.exp! - claims.nbf!).toBe(600);
    expect(claims.exp! - Date.now() / 1000).toBeLessThanOrEqual(601);
  });
});

describe("/voice/kick respeita a hierarquia", () => {
  it("quem modera não tira outro moderador; o dono tira", async () => {
    const s = await withMedia();
    await s.carla.agent.post(`/api/invites/${s.code}/join`);
    await moderar(s, s.beto.id);
    await moderar(s, s.carla.id);
    await s.sentar(s.carla);
    const res = await s.beto.agent.post("/api/voice/kick").send({ userId: s.carla.id });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Só o dono/);
    expect(s.hub.voice.seatOf(s.carla.id)?.channelId).toBe(s.voiceId);
    expect(s.removed).toEqual([]);

    expect((await s.ana.agent.post("/api/voice/kick").send({ userId: s.carla.id })).status).toBe(204);
    expect(s.removed).toEqual([{ server: "principal", room: s.room, identity: String(s.carla.id) }]);
  });
});

describe("timeout bloqueia a voz", () => {
  it("em timeout não entra na sala nem recebe chave; ao acabar o timeout, entra", async () => {
    const s = await withMedia();
    await s.ana.agent.put(`/api/servers/${s.server.id}/members/${s.beto.id}/timeout`).send({ minutes: 10 });
    const wb = await connect(s.port, { Cookie: s.beto.cookie });
    wb.ws.send(JSON.stringify({ type: "voice.join", channelId: s.voiceId }));
    const ev = await wb.next();
    expect(ev.type).toBe("error");
    expect(ev.error).toMatch(/timeout/);
    expect(s.hub.voice.seatOf(s.beto.id)).toBeUndefined();
    expect((await s.beto.agent.post("/api/voice/token").send({ channelId: s.voiceId })).status).toBe(403);

    await s.ana.agent.put(`/api/servers/${s.server.id}/members/${s.beto.id}/timeout`).send({ minutes: 0 });
    wb.ws.send(JSON.stringify({ type: "voice.join", channelId: s.voiceId }));
    await vi.waitFor(() => expect(s.hub.voice.seatOf(s.beto.id)?.channelId).toBe(s.voiceId));
  });

  it("quem já está na sala e leva timeout é tirado dela e do LiveKit, com aviso", async () => {
    const s = await withMedia();
    const wb = await s.sentar(s.beto);
    await s.ana.agent.put(`/api/servers/${s.server.id}/members/${s.beto.id}/timeout`).send({ minutes: 5 });
    const eventos = [await wb.next(), await wb.next(), await wb.next()];
    expect(eventos).toContainEqual({ type: "voice.kicked", serverId: s.server.id, channelId: s.voiceId, byUserId: s.ana.id, reason: "timeout" });
    expect(s.hub.voice.seatOf(s.beto.id)).toBeUndefined();
    await vi.waitFor(() => expect(s.removed).toEqual([{ server: "principal", room: s.room, identity: String(s.beto.id) }]));
  });

  it("timeout em outro servidor não tira ninguém desta sala", async () => {
    const s = await withMedia();
    const outro = (await s.beto.agent.post("/api/servers").send({ name: "Do Beto" })).body.server;
    const { code } = (await s.beto.agent.post(`/api/servers/${outro.id}/invites`)).body;
    await s.ana.agent.post(`/api/invites/${code}/join`);
    await s.sentar(s.ana);
    await s.beto.agent.put(`/api/servers/${outro.id}/members/${s.ana.id}/timeout`).send({ minutes: 5 });
    await pause(50);
    expect(s.hub.voice.seatOf(s.ana.id)?.channelId).toBe(s.voiceId);
    expect(s.removed).toEqual([]);
  });
});

describe("sessão encerrada (sair de todos / troca de senha): socketRevoked", () => {
  it("a conexão que segurava a sala sai dela e do LiveKit; outra conexão da mesma pessoa não mexe em nada", async () => {
    const s = await withMedia();
    await s.sentar(s.beto);
    const [velha] = serverSockets(s.hub, s.beto.id);
    await connect(s.port, { Cookie: s.beto.cookie }); // aparelho novo, sem voz
    const nova = serverSockets(s.hub, s.beto.id).find((w) => w !== velha)!;

    await s.hub.voice.socketRevoked(s.beto.id, nova);
    expect(s.hub.voice.seatOf(s.beto.id)?.channelId).toBe(s.voiceId);
    expect(s.removed).toEqual([]);

    await s.hub.voice.socketRevoked(s.beto.id, velha);
    expect(s.hub.voice.seatOf(s.beto.id)).toBeUndefined();
    expect(s.removed).toEqual([{ server: "principal", room: s.room, identity: String(s.beto.id) }]);
  });

  it("chamada na DM presa à conexão encerrada: acaba e a pessoa cai da sala da chamada no LiveKit", async () => {
    const s = await withMedia();
    const dm = (await s.ana.agent.post("/api/dms").send({ userId: s.beto.id })).body.dm;
    const wa = await connect(s.port, { Cookie: s.ana.cookie });
    const wb = await connect(s.port, { Cookie: s.beto.cookie });
    wa.ws.send(JSON.stringify({ type: "call.start", dmId: dm.id }));
    await wa.next();
    await wb.next();
    wb.ws.send(JSON.stringify({ type: "call.accept", dmId: dm.id }));
    await wa.next();
    await wb.next();
    expect((await s.beto.agent.post("/api/voice/token").send({ dmId: dm.id })).status).toBe(200);

    const [doBeto] = serverSockets(s.hub, s.beto.id);
    await s.hub.voice.socketRevoked(s.beto.id, doBeto);
    expect(s.hub.calls.activeFor(s.beto.id)).toBeUndefined();
    expect(await wa.next()).toMatchObject({ type: "call.ended", dmId: dm.id });
    expect(s.removed).toEqual([{ server: "principal", room: `call-${dm.id}`, identity: String(s.beto.id) }]);
  });

  it("disconnectUser tira de tudo: sala de voz e chamada, no LiveKit", async () => {
    const s = await withMedia();
    await s.sentar(s.beto);
    await s.hub.voice.disconnectUser(s.beto.id);
    expect(s.hub.voice.seatOf(s.beto.id)).toBeUndefined();
    expect(s.removed).toEqual([{ server: "principal", room: s.room, identity: String(s.beto.id) }]);
    await s.hub.voice.disconnectUser(s.beto.id); // de novo: nada a fazer, sem erro
    expect(s.removed).toHaveLength(1);
  });
});
