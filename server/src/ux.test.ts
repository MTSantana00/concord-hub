// Melhorias de experiência do lado do servidor (dezembro/2026).
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_AUDIO_BYTES, MAX_AUDIO_MS } from "./routes/audio.js";
import { MAX_ATTACHMENT_BYTES } from "./routes/richMessages.js";
import { closeAll, scenario, signup } from "./testkit.js";

afterEach(closeAll);

describe("prévia pública do convite", () => {
  it("sem login mostra o servidor, quantas pessoas, quem convidou e o prazo; logada e já membro, avisa", async () => {
    const { app, ana, beto, code } = await scenario();
    await ana.agent.patch("/api/profile").send({ displayName: "Ana Paula" });
    const res = await request(app).get(`/api/invites/${code}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "valid", server: { name: "Os Parças", memberCount: 2 }, invitedBy: "Ana Paula", alreadyMember: false });
    expect(Date.parse(res.body.expiresAt)).toBeGreaterThan(Date.now());
    expect(res.headers["cache-control"]).toBe("no-store");
    // nada além do necessário: sem ids, sem lista de membros nem de canais
    expect(Object.keys(res.body).sort()).toEqual(["alreadyMember", "expiresAt", "invitedBy", "server", "status"]);
    expect(Object.keys(res.body.server).sort()).toEqual(["memberCount", "name"]);
    expect((await beto.agent.get(`/api/invites/${code}`)).body.alreadyMember).toBe(true);
  });

  it("sem nome de exibição: quem não está logado vê \"Alguém\", nunca o nome de usuário; quem está logado vê o usuário", async () => {
    const { app, carla, code } = await scenario();
    const anonimo = await request(app).get(`/api/invites/${code}`);
    expect(anonimo.status).toBe(200);
    expect(anonimo.body.invitedBy).toBe("Alguém");
    expect(JSON.stringify(anonimo.body)).not.toContain("ana");
    const logada = await carla.agent.get(`/api/invites/${code}`);
    expect(logada.body).toMatchObject({ invitedBy: "ana", alreadyMember: false });
  });

  it("com nome de exibição, todo mundo vê só ele", async () => {
    const { app, ana, carla, code } = await scenario();
    await ana.agent.patch("/api/profile").send({ displayName: "Ana Paula" });
    expect((await request(app).get(`/api/invites/${code}`)).body.invitedBy).toBe("Ana Paula");
    expect((await carla.agent.get(`/api/invites/${code}`)).body.invitedBy).toBe("Ana Paula");
  });

  it("convite usado ou vencido diz só isso (sem o nome do servidor); inválido ou revogado é 404", async () => {
    const { app, ana, carla, server, code } = await scenario();
    await carla.agent.post(`/api/invites/${code}/join`);
    const usado = await request(app).get(`/api/invites/${code}`);
    expect(usado.status).toBe(410);
    expect(usado.body.status).toBe("used");
    expect(JSON.stringify(usado.body)).not.toContain("Parças");

    const outro = (await ana.agent.post(`/api/servers/${server.id}/invites`)).body.code;
    await ana.agent.delete(`/api/servers/${server.id}/invites/${outro}`);
    expect((await request(app).get(`/api/invites/${outro}`)).status).toBe(404);
    expect((await request(app).get("/api/invites/nao-existe")).status).toBe(404);
    expect((await request(app).get(`/api/invites/${"x".repeat(80)}`)).status).toBe(404);
  });

  it("convite vencido: 410 com status expired", async () => {
    const { app, code } = await scenario();
    const db = (app.locals.hub as any).db;
    db.prepare("UPDATE invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE code = ?").run(code);
    const res = await request(app).get(`/api/invites/${code}`);
    expect([res.status, res.body.status]).toEqual([410, "expired"]);
  });

  it("tem limite por endereço (60 consultas em 15 min)", async () => {
    const { app, code } = await scenario({ rateLimit: true });
    for (let i = 0; i < 60; i++) expect((await request(app).get(`/api/invites/${code}`)).status).toBe(200);
    expect((await request(app).get(`/api/invites/${code}`)).status).toBe(429);
  });
});

describe("conversa direta só para leitura", () => {
  it("a lista e as mensagens dizem se dá para escrever (canSend) e por quê", async () => {
    const { ana, beto, server } = await scenario();
    const aberta = (await beto.agent.post("/api/dms").send({ userId: ana.id })).body.dm;
    expect(aberta.canSend).toBe(true);
    await beto.agent.post(`/api/dms/${aberta.id}/messages`).send({ content: "oi" });
    expect((await beto.agent.get("/api/dms")).body.dms[0].canSend).toBe(true);
    expect((await beto.agent.get(`/api/dms/${aberta.id}/messages`)).body).toMatchObject({ canSend: true });

    await ana.agent.post(`/api/servers/${server.id}/bans`).send({ userId: beto.id });
    expect((await beto.agent.get("/api/dms")).body.dms[0].canSend).toBe(false);
    const msgs = (await ana.agent.get(`/api/dms/${aberta.id}/messages`)).body;
    expect(msgs.canSend).toBe(false);
    expect(msgs.readOnlyReason).toMatch(/servidor em comum/);
    expect(msgs.messages.map((m: any) => m.content)).toEqual(["oi"]); // o histórico continua
  });
});

describe("prévia de links", () => {
  it("prévia já guardada não gasta o limite: rolar um histórico com muitos links não esbarra em 429", async () => {
    const buscas: string[] = [];
    const linkFetcher = async (url: string) => {
      buscas.push(url);
      return { url, title: "Título", description: "", site: "site.com" };
    };
    const { beto } = await scenario({ rateLimit: true, linkFetcher });
    const links = Array.from({ length: 30 }, (_, i) => `https://site.com/${i}`);
    for (const u of links) expect((await beto.agent.get("/api/link-preview").query({ url: u })).status).toBe(200);
    // o limite de buscas novas acabou...
    expect((await beto.agent.get("/api/link-preview").query({ url: "https://site.com/novo" })).status).toBe(429);
    // ...mas as que já estão guardadas continuam saindo, sem buscar de novo
    for (const u of links) {
      const res = await beto.agent.get("/api/link-preview").query({ url: u });
      expect(res.status).toBe(200);
      expect(res.body.preview.title).toBe("Título");
    }
    expect(buscas).toHaveLength(30);
  });
});

describe("prévia de links: limite folgado para consultas", () => {
  it("até 300 consultas por minuto (mesmo já guardadas); a 301ª é 429 com Retry-After, e a conta é por pessoa", async () => {
    const linkFetcher = async (url: string) => ({ url, title: "Título", description: "", site: "site.com" });
    const { beto, carla } = await scenario({ rateLimit: true, linkFetcher });
    const url = "https://site.com/guardado";
    for (let i = 0; i < 300; i++) expect((await beto.agent.get("/api/link-preview").query({ url })).status).toBe(200);
    const barrado = await beto.agent.get("/api/link-preview").query({ url });
    expect(barrado.status).toBe(429);
    expect(barrado.body.error).toMatch(/Tente de novo/);
    expect(Number(barrado.headers["retry-after"])).toBeGreaterThan(0);
    expect((await carla.agent.get("/api/link-preview").query({ url })).status).toBe(200);
  }, 30_000);
});

describe("limites de envio visíveis", () => {
  it("mostra o tamanho máximo, a cota do dia e quanto já foi usado", async () => {
    const { app, ana, channelId } = await scenario();
    const antes = (await ana.agent.get("/api/uploads/limits")).body;
    expect(antes).toMatchObject({ maxFileBytes: MAX_ATTACHMENT_BYTES, maxAudioBytes: MAX_AUDIO_BYTES, maxAudioMs: MAX_AUDIO_MS, usedTodayBytes: 0 });
    expect(antes.remainingTodayBytes).toBe(antes.dailyBytes);
    await ana.agent.post(`/api/channels/${channelId}/attachments`).query({ name: "a.bin" }).set("Content-Type", "application/octet-stream").send(Buffer.alloc(1000, 1));
    const depois = (await ana.agent.get("/api/uploads/limits")).body;
    expect(depois.usedTodayBytes).toBe(1000);
    expect(depois.remainingTodayBytes).toBe(antes.dailyBytes - 1000);
    expect((await request(app).get("/api/uploads/limits")).status).toBe(401);
  });
});

describe("endereço da API que não existe", () => {
  it("responde 404 em JSON, com texto em português", async () => {
    const { app } = await scenario();
    const res = await request(app).get("/api/nao-existe");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/json/);
    expect(res.body.error).toMatch(/não encontrado/);
    expect((await request(app).post("/api/servers/1/coisa-nenhuma")).status).toBe(401); // rotas protegidas continuam pedindo login antes
  });

  it("não atrapalha as rotas existentes", async () => {
    const { app } = await scenario();
    expect((await request(app).get("/api/health")).body).toEqual({ status: "ok" });
    const u = await signup(app, "dora");
    expect((await u.agent.get("/api/auth/me")).status).toBe(200);
  });
});
