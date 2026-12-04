import { afterEach, describe, expect, it } from "vitest";
import { closeAll, connect, scenario } from "./testkit.js";

afterEach(closeAll);

/** Ana (dona), Beto (cargo Membro), Carla (de fora); `sala` = canal de voz novo. */
async function setup() {
  const s = await scenario();
  const base = `/api/servers/${s.server.id}`;
  const sala = (await s.ana.agent.post(`${base}/channels`).send({ name: "aula-guitarra", type: "voice" })).body.channel;
  const channelOf = async (agent: typeof s.ana.agent, id: number) =>
    ((await agent.get(`${base}/channels`)).body.channels as any[]).find((c) => c.id === id);
  return { ...s, base, sala, channelOf };
}

describe("modo de áudio do canal de voz (modo música)", () => {
  it("canal novo nasce em 'voz', e o campo vem na lista de canais e na lista de servidores", async () => {
    const { ana, beto, sala, channelOf, channelId } = await setup();
    expect(sala.audioMode).toBe("voz");
    expect((await channelOf(beto.agent, sala.id)).audioMode).toBe("voz");
    expect((await channelOf(beto.agent, channelId)).audioMode).toBe("voz"); // canal de texto também traz o campo, sempre "voz"
    const servers = (await ana.agent.get("/api/servers")).body.servers;
    expect(servers[0].channels.find((c: any) => c.id === sala.id).audioMode).toBe("voz");
  });

  it("a dona muda para música e de volta; todos do servidor recebem o aviso e veem o novo modo", async () => {
    const { ana, beto, port, base, sala, channelOf } = await setup();
    const wsBeto = await connect(port, { Cookie: beto.cookie }, { presence: true });
    const r = await ana.agent.patch(`${base}/channels/${sala.id}`).send({ audioMode: "musica" });
    expect(r.status).toBe(200);
    expect(r.body.channel).toMatchObject({ id: sala.id, type: "voice", audioMode: "musica", name: "aula-guitarra" });
    expect(await wsBeto.next()).toMatchObject({ type: "channels.changed" });
    expect((await channelOf(beto.agent, sala.id)).audioMode).toBe("musica");

    expect((await ana.agent.patch(`${base}/channels/${sala.id}`).send({ audioMode: "voz" })).body.channel.audioMode).toBe("voz");
    expect((await channelOf(beto.agent, sala.id)).audioMode).toBe("voz");
  });

  it("pode criar o canal de voz já no modo música", async () => {
    const { ana, base } = await setup();
    const r = await ana.agent.post(`${base}/channels`).send({ name: "jam", type: "voice", audioMode: "musica" });
    expect(r.status).toBe(201);
    expect(r.body.channel.audioMode).toBe("musica");
  });

  it("membro comum recebe 403 e quem é de fora recebe 404; o modo não muda", async () => {
    const { beto, carla, base, sala, channelOf, ana } = await setup();
    expect((await beto.agent.patch(`${base}/channels/${sala.id}`).send({ audioMode: "musica" })).status).toBe(403);
    expect((await carla.agent.patch(`${base}/channels/${sala.id}`).send({ audioMode: "musica" })).status).toBe(404);
    expect((await channelOf(ana.agent, sala.id)).audioMode).toBe("voz");
  });

  it("moderador (cargo com gerenciar canais) pode mudar, como nas outras edições de canal", async () => {
    const { ana, beto, base, sala } = await setup();
    const roles = (await ana.agent.get(`${base}/roles`)).body.roles as { id: number; name: string }[];
    const mod = roles.find((r) => r.name === "Moderador")!.id;
    expect((await ana.agent.put(`${base}/members/${beto.id}/role`).send({ roleId: mod })).status).toBe(200);
    expect((await beto.agent.patch(`${base}/channels/${sala.id}`).send({ audioMode: "musica" })).status).toBe(200);
  });

  it("canal de texto rejeita o modo de áudio (ao editar e ao criar), sem mudar nada", async () => {
    const { ana, base, channelId, channelOf } = await setup();
    const r = await ana.agent.patch(`${base}/channels/${channelId}`).send({ audioMode: "musica", topic: "não deve gravar" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/canal de voz/);
    const geral = await channelOf(ana.agent, channelId);
    expect(geral).toMatchObject({ audioMode: "voz", topic: "" });
    expect((await ana.agent.post(`${base}/channels`).send({ name: "texto", audioMode: "musica" })).status).toBe(400);
    expect((await ana.agent.post(`${base}/channels`).send({ name: "texto2", type: "text", audioMode: "voz" })).status).toBe(400);
  });

  it("rejeita valores fora de voz/musica", async () => {
    const { ana, base, sala } = await setup();
    for (const audioMode of ["karaoke", "MUSICA", "", 1, null, true, ["musica"]]) {
      expect((await ana.agent.patch(`${base}/channels/${sala.id}`).send({ audioMode })).status).toBe(400);
    }
  });
});
