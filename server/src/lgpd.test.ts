// LGPD e dados: apagar/transferir servidor, arquivos órfãos, prévias de link, download do banco, log de moderação e convites.
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, hubOf } from "./app.js";
import { REMOVED_ACCOUNT, runDataCleanup, sweepOrphanFiles } from "./dataCleanup.js";
import { SCHEMA_VERSION, openDb, type Db } from "./db.js";
import { isPublicAddress } from "./linkPreview.js";
import type { Mailer, MailMessage } from "./mail.js";
import { attachRealtime } from "./realtime.js";
import { closeAll, connect, pause, signup } from "./testkit.js";

const sqlite = process.getBuiltinModule("node:sqlite");
const cfg = { jwtSecret: "teste", secureCookies: false };
const PASS = "senha-bem-longa";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "concord-lgpd-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  closeAll();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** App com pastas de arquivos conhecidas (para conferir o disco) e WebSocket de verdade. */
async function startApp(opts: { rateLimit?: boolean; mailer?: Mailer | null; linkFetcher?: (u: string) => Promise<any> } = {}) {
  const audioDir = temp();
  const imagesDir = temp();
  const app = createApp({ db: openDb(), ...cfg, offlineGraceMs: 0, rateLimit: opts.rateLimit ?? false, audioDir, imagesDir, mailer: opts.mailer ?? null, linkFetcher: opts.linkFetcher });
  const server = createServer(app);
  attachRealtime(server, hubOf(app), cfg);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  const db = (app.locals.hub as { db: Db }).db;
  return { app, port, db, audioDir, imagesDir, close: () => server.close() };
}

/** Ana (administradora, 1ª conta), Beto (dono de "Canto do Beto") e Carla (membro do Canto). */
async function world(opts: Parameters<typeof startApp>[0] = {}) {
  const env = await startApp(opts);
  const ana = await signup(env.app, "ana");
  const beto = await signup(env.app, "beto");
  const carla = await signup(env.app, "carla");
  const server = (await beto.agent.post("/api/servers").send({ name: "Canto do Beto" })).body.server;
  const invite = (await beto.agent.post(`/api/servers/${server.id}/invites`)).body.code;
  await carla.agent.post(`/api/invites/${invite}/join`);
  return { ...env, ana, beto, carla, server, channelId: server.channels[0].id as number };
}

const attach = (agent: ReturnType<typeof request.agent>, path: string, name = "nota.txt") =>
  agent.post(`${path}/attachments?name=${name}`).set("Content-Type", "application/octet-stream").send(Buffer.from("conteúdo privado"));

describe("apagar servidor (DELETE /api/servers/:id)", () => {
  it("só o dono, digitando o nome; apaga tudo, inclusive arquivos e ícone, e avisa quem estava nele", async () => {
    const { beto, carla, ana, server, channelId, port, audioDir, imagesDir, db } = await world();
    const msg = (await attach(carla.agent, `/api/channels/${channelId}`)).body.message;
    expect(existsSync(join(audioDir, String(msg.id)))).toBe(true);
    await beto.agent.put(`/api/servers/${server.id}/icon`).set("Content-Type", "image/png").send(PNG);
    expect(existsSync(join(imagesDir, `icon-${server.id}`))).toBe(true);
    const voice = (await beto.agent.post(`/api/servers/${server.id}/channels`).send({ name: "voz", type: "voice" })).body.channel;
    await carla.agent.put(`/api/mutes/server/${server.id}`);

    expect((await ana.agent.delete(`/api/servers/${server.id}`).send({ confirm: "Canto do Beto" })).status).toBe(404); // não é membro
    expect((await carla.agent.delete(`/api/servers/${server.id}`).send({ confirm: "Canto do Beto" })).status).toBe(403); // não é dono
    expect((await beto.agent.delete(`/api/servers/${server.id}`).send({ confirm: "canto do beto" })).status).toBe(400);
    expect((await beto.agent.delete(`/api/servers/${server.id}`).send({})).status).toBe(400);
    expect((await carla.agent.get(`/api/channels/${channelId}/messages`)).status).toBe(200); // nada mudou

    const wc = await connect(port, { Cookie: carla.cookie });
    const res = await beto.agent.delete(`/api/servers/${server.id}`).send({ confirm: " Canto do Beto " });
    expect(res.status).toBe(204);
    expect(await wc.next()).toEqual({ type: "server.deleted", serverId: server.id });

    expect((await carla.agent.get("/api/servers")).body.servers).toEqual([]);
    expect((await beto.agent.get("/api/servers")).body.servers).toEqual([]);
    expect((await carla.agent.get(`/api/channels/${channelId}/messages`)).status).toBe(404);
    for (const t of ["channels", "messages", "members", "invites", "roles", "audit_log"]) {
      const col = t === "messages" ? "channel_id" : "server_id";
      const where = t === "messages" ? `${col} IN (${channelId}, ${voice.id})` : `${col} = ${server.id}`;
      expect((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`).get() as { n: number }).n, t).toBe(0);
    }
    expect((db.prepare("SELECT COUNT(*) AS n FROM mutes").get() as { n: number }).n).toBe(0);
    expect(existsSync(join(audioDir, String(msg.id)))).toBe(false);
    expect(existsSync(join(imagesDir, `icon-${server.id}`))).toBe(false);
    await pause(30);
  });

  it("depois de apagar o servidor, quem era dono consegue excluir a conta", async () => {
    const { beto, server } = await world();
    const antes = await beto.agent.post("/api/auth/delete-account").send({ confirm: "beto", password: PASS });
    expect(antes.status).toBe(409);
    expect(antes.body.ownedServers).toEqual([{ id: server.id, name: "Canto do Beto" }]);
    expect((await beto.agent.delete(`/api/servers/${server.id}`).send({ confirm: "Canto do Beto" })).status).toBe(204);
    expect((await beto.agent.post("/api/auth/delete-account").send({ confirm: "beto", password: PASS })).status).toBe(204);
  });
});

describe("transferir a posse (POST /api/servers/:id/transfer)", () => {
  it("o dono passa para outro membro; vira membro comum e pode excluir a conta", async () => {
    const { beto, carla, ana, server, port } = await world();
    const url = `/api/servers/${server.id}/transfer`;
    expect((await carla.agent.post(url).send({ userId: carla.id, confirm: "Canto do Beto" })).status).toBe(403);
    expect((await ana.agent.post(url).send({ userId: ana.id, confirm: "Canto do Beto" })).status).toBe(404);
    expect((await beto.agent.post(url).send({ userId: beto.id, confirm: "Canto do Beto" })).status).toBe(400); // para si mesmo
    expect((await beto.agent.post(url).send({ userId: ana.id, confirm: "Canto do Beto" })).status).toBe(404); // não é membro
    expect((await beto.agent.post(url).send({ userId: carla.id, confirm: "outro nome" })).status).toBe(400);
    expect((await beto.agent.post(url).send({ userId: "3", confirm: "Canto do Beto" })).status).toBe(400);

    const wc = await connect(port, { Cookie: carla.cookie });
    const res = await beto.agent.post(url).send({ userId: carla.id, confirm: "Canto do Beto" });
    expect(res.status).toBe(200);
    expect(res.body.server.ownerId).toBe(carla.id);
    expect(await wc.next()).toEqual({ type: "server.owner_changed", serverId: server.id, ownerId: carla.id, previousOwnerId: beto.id });

    // o novo dono manda; o antigo virou membro com o cargo padrão
    expect((await carla.agent.patch(`/api/servers/${server.id}`).send({ name: "Canto da Carla" })).status).toBe(200);
    expect((await beto.agent.patch(`/api/servers/${server.id}`).send({ name: "De volta" })).status).toBe(403);
    const roles = (await beto.agent.get(`/api/servers/${server.id}/roles`)).body;
    expect(roles.me.isOwner).toBe(false);
    expect(roles.me.roleId).toBe(roles.roles.find((r: any) => r.isDefault).id);
    const log = (await carla.agent.get(`/api/servers/${server.id}/log`)).body.entries;
    expect(log[0].text).toBe("beto passou a posse do servidor para carla");

    expect((await beto.agent.post("/api/auth/delete-account").send({ confirm: "beto", password: PASS })).status).toBe(204);
    expect((await carla.agent.get(`/api/servers/${server.id}/members`)).body.members.map((m: any) => m.username)).toEqual(["carla"]);
  });
});

describe("arquivos órfãos", () => {
  it("apagar um canal apaga também os anexos dele do disco", async () => {
    const { beto, carla, server, audioDir } = await world();
    const extra = (await beto.agent.post(`/api/servers/${server.id}/channels`).send({ name: "fotos" })).body.channel;
    const msg = (await attach(carla.agent, `/api/channels/${extra.id}`)).body.message;
    expect(existsSync(join(audioDir, String(msg.id)))).toBe(true);
    expect((await beto.agent.delete(`/api/servers/${server.id}/channels/${extra.id}`)).status).toBe(204);
    expect(existsSync(join(audioDir, String(msg.id)))).toBe(false);
  });

  it("excluir a conta apaga os arquivos das conversas diretas dela, inclusive os que a outra pessoa mandou", async () => {
    const { beto, carla, audioDir, db } = await world();
    const dm = (await carla.agent.post("/api/dms").send({ userId: beto.id })).body.dm;
    const deBeto = (await attach(beto.agent, `/api/dms/${dm.id}`)).body.message;
    const deCarla = (await attach(carla.agent, `/api/dms/${dm.id}`)).body.message;
    await beto.agent.put(`/api/dms/${dm.id}/read`);
    expect((await carla.agent.post("/api/auth/delete-account").send({ confirm: "carla", password: PASS })).status).toBe(204);
    expect(existsSync(join(audioDir, String(deBeto.id)))).toBe(false);
    expect(existsSync(join(audioDir, String(deCarla.id)))).toBe(false);
    expect((db.prepare("SELECT COUNT(*) AS n FROM read_state WHERE kind = 'dm'").get() as { n: number }).n).toBe(0);
  });

  it("a limpeza periódica apaga só arquivos sem mensagem e imagens sem dono, e poupa os recém-criados", async () => {
    const { carla, channelId, audioDir, imagesDir, db, beto } = await world();
    const msg = (await attach(carla.agent, `/api/channels/${channelId}`)).body.message;
    await carla.agent.put("/api/profile/avatar").set("Content-Type", "image/png").send(PNG);
    const old = (Date.now() - 60 * 60_000) / 1000;
    for (const name of ["999999", "avatar-4242", "icon-4242", "leia-me.txt"]) writeFileSync(join(name.startsWith("999") ? audioDir : imagesDir, name), "x");
    writeFileSync(join(audioDir, "888888"), "recém-criado");
    for (const [dir, name] of [[audioDir, "999999"], [audioDir, String(msg.id)], [imagesDir, "avatar-4242"], [imagesDir, "icon-4242"], [imagesDir, "leia-me.txt"], [imagesDir, `avatar-${carla.id}`]]) {
      utimesSync(join(dir, name), old, old);
    }
    // foto apagada no banco, mas o arquivo ficou para trás
    writeFileSync(join(imagesDir, `avatar-${beto.id}`), "x");
    utimesSync(join(imagesDir, `avatar-${beto.id}`), old, old);

    expect(sweepOrphanFiles(db, audioDir, imagesDir)).toBe(4);
    expect(readdirSync(audioDir).sort()).toEqual([String(msg.id), "888888"].sort());
    expect(readdirSync(imagesDir).sort()).toEqual([`avatar-${carla.id}`, "leia-me.txt"].sort());
  });
});

describe("prévia de links", () => {
  it("bloqueia também NAT64, 6to4, Teredo e as faixas de documentação", () => {
    for (const ip of ["198.51.100.7", "203.0.113.9", "192.0.2.1", "192.88.99.1", "64:ff9b::a9fe:a9fe", "64:ff9b::169.254.169.254", "64:ff9b:1::1", "2002:a9fe:a9fe::1", "2002::1", "2001:0:4136:e378::1", "2001:db8::1", "100::1", "fec0::1", "::169.254.169.254", "0:0:0:0:0:0:0:1", "::ffff:10.0.0.1"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["8.8.8.8", "198.51.101.1", "203.0.114.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });

  it("limita as prévias por pessoa (30 por minuto)", async () => {
    const { beto, carla } = await world({ rateLimit: true, linkFetcher: async (url) => ({ url, title: "t", description: "", site: "s" }) });
    for (let i = 0; i < 30; i++) expect((await beto.agent.get(`/api/link-preview?url=https://exemplo.com/${i}`)).status).toBe(200);
    const res = await beto.agent.get("/api/link-preview?url=https://exemplo.com/mais-um");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBeTruthy();
    expect((await carla.agent.get("/api/link-preview?url=https://exemplo.com/1")).status).toBe(200); // cada pessoa tem o seu limite
  });

  it("registros com mais de 24 h saem do banco", async () => {
    const { db, audioDir, imagesDir } = await startApp();
    db.prepare("INSERT INTO link_previews (url, ok, fetched_at) VALUES ('https://velho.example', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours'))").run();
    db.prepare("INSERT INTO link_previews (url, ok) VALUES ('https://novo.example', 1)").run();
    runDataCleanup(db, audioDir, imagesDir);
    expect((db.prepare("SELECT url FROM link_previews").all() as { url: string }[]).map((r) => r.url)).toEqual(["https://novo.example"]);
  });
});

describe("download do banco pela administradora", () => {
  it("pede a senha de novo, registra o download e avisa por e-mail", async () => {
    const sent: MailMessage[] = [];
    const env = await startApp({ mailer: { send: async (m) => void sent.push(m) } });
    const ana = request.agent(env.app);
    await ana.post("/api/auth/register").send({ username: "ana", password: PASS, email: "ana@exemplo.com" });
    env.db.prepare("UPDATE users SET email = 'ana@exemplo.com' WHERE username = 'ana'").run();
    sent.length = 0;

    expect((await ana.get("/api/admin/backup")).status).toBe(405);
    expect((await ana.post("/api/admin/backup").send({})).status).toBe(403);
    expect((await ana.post("/api/admin/backup").send({ password: "errada-errada" })).status).toBe(403);
    expect(sent).toHaveLength(0);

    const res = await ana.post("/api/admin/backup").send({ password: PASS }).buffer(true).parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on("data", (c: Buffer) => parts.push(c));
      r.on("end", () => cb(null, Buffer.concat(parts)));
    });
    expect(res.status).toBe(200);
    const file = join(temp(), "b.db");
    writeFileSync(file, res.body);
    const copy = new sqlite.DatabaseSync(file, { readOnly: true });
    expect((copy.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n).toBe(1);
    copy.close();

    const alerts = (await ana.get("/api/admin/usage")).body.alerts;
    expect(alerts[0].title).toBe("Backup do banco baixado");
    expect(alerts[0].message).toContain("ana baixou uma cópia completa do banco");
    await pause(20);
    expect(sent.map((m) => [m.to, m.subject])).toEqual([["ana@exemplo.com", "Uma cópia do banco do Concord Hub foi baixada"]]);
  });

  it("sem e-mail configurado, só registra; senha errada demais vira 429", async () => {
    const env = await startApp({ rateLimit: true });
    const ana = await signup(env.app, "ana");
    for (let i = 0; i < 5; i++) expect((await ana.agent.post("/api/admin/backup").send({ password: "errada-errada" })).status).toBe(403);
    expect((await ana.agent.post("/api/admin/backup").send({ password: PASS })).status).toBe(429);
  });
});

describe("log de moderação de contas excluídas", () => {
  it("fica só '(conta removida)', sem o id nem o texto da ação sobre a pessoa", async () => {
    const { beto, carla, server, db } = await world();
    await beto.agent.put(`/api/servers/${server.id}/members/${carla.id}/nickname`).send({ nickname: "Carlinha da Silva" });
    await beto.agent.put(`/api/servers/${server.id}/members/${carla.id}/timeout`).send({ minutes: 5, reason: "falou do endereço dela" });
    expect((await carla.agent.post("/api/auth/delete-account").send({ confirm: "carla", password: PASS })).status).toBe(204);

    const entries = (await beto.agent.get(`/api/servers/${server.id}/log`)).body.entries as { text: string; target: string | null; detail: string }[];
    const sobreCarla = entries.filter((e) => e.target === "(conta removida)");
    expect(sobreCarla.length).toBeGreaterThanOrEqual(2);
    for (const e of sobreCarla) expect(e.detail).toBe("");
    expect(JSON.stringify(entries)).not.toMatch(/Carlinha|endereço|carla/);
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ?").get(carla.id) as { n: number }).n).toBe(0);
  });

  it("a limpeza também anonimiza contas excluídas antes desta correção", async () => {
    const { db, server, audioDir, imagesDir } = await world();
    db.prepare("INSERT INTO audit_log (server_id, actor_id, action, target_id, detail) VALUES (?, NULL, 'member.banned', 4242, 'motivo antigo')").run(server.id);
    runDataCleanup(db, audioDir, imagesDir);
    expect(db.prepare("SELECT target_id, detail FROM audit_log WHERE action = 'member.banned'").get()).toEqual({ target_id: REMOVED_ACCOUNT, detail: "" });
  });
});

describe("convites com prazo e de quem saiu", () => {
  it("convite novo vale 7 dias; vencido não entra, aparece como vencido e devolve a vaga", async () => {
    const { beto, ana, server, db } = await world();
    const created = (await beto.agent.post(`/api/servers/${server.id}/invites`)).body;
    const days = (Date.parse(created.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);
    const usedBefore = created.used;

    db.prepare("UPDATE invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE code = ?").run(created.code);
    const join = await ana.agent.post(`/api/invites/${created.code}/join`);
    expect(join.status).toBe(410);
    expect(join.body.error).toContain("venceu");
    const list = (await beto.agent.get(`/api/servers/${server.id}/invites`)).body;
    expect(list.invites.find((i: any) => i.code === created.code).status).toBe("expired");
    expect(list.used).toBe(usedBefore - 1);

  });

  it("cadastro em servidor fechado com convite vencido não cria a conta", async () => {
    const app = createApp({ db: openDb(), ...cfg, inviteOnly: true, rateLimit: false });
    const db = (app.locals.hub as { db: Db }).db;
    db.exec("INSERT INTO users (username, password_hash) VALUES ('dono', 'x')");
    db.exec("INSERT INTO servers (name, owner_id) VALUES ('S', 1)");
    db.exec("INSERT INTO members (server_id, user_id) VALUES (1, 1)");
    db.exec("INSERT INTO invites (code, server_id, created_by, expires_at) VALUES ('vencido', 1, 1, '2020-01-01T00:00:00.000Z')");
    const res = await request(app).post("/api/auth/register").send({ username: "novo", password: PASS, inviteCode: "vencido" });
    expect(res.status).toBe(410);
    expect(db.prepare("SELECT 1 FROM users WHERE username = 'novo'").get()).toBeUndefined();
  });

  it("convites pendentes de quem foi expulso, banido ou saiu deixam de valer", async () => {
    const { beto, carla, ana, server, db } = await world();
    const novoCargo = (await beto.agent.post(`/api/servers/${server.id}/roles`).send({ name: "Convida", permissions: ["invite"] })).body.role;
    await beto.agent.put(`/api/servers/${server.id}/members/${carla.id}/role`).send({ roleId: novoCargo.id });
    const code = (await carla.agent.post(`/api/servers/${server.id}/invites`)).body.code;
    expect(code).toBeTruthy();

    expect((await beto.agent.delete(`/api/servers/${server.id}/members/${carla.id}`)).status).toBe(204);
    expect((await ana.agent.post(`/api/invites/${code}/join`)).status).toBe(404);
    expect((await beto.agent.get(`/api/servers/${server.id}/invites`)).body.invites.find((i: any) => i.code === code).status).toBe("revoked");
    expect(db.prepare("SELECT 1 FROM members WHERE server_id = ? AND user_id = ?").get(server.id, ana.id)).toBeUndefined();
  });

  it("migração: convites pendentes que já existiam ganham 7 dias a partir de agora; usados ficam sem prazo", () => {
    const file = join(temp(), "antigo.db");
    const db = openDb(file);
    db.exec("INSERT INTO users (username, password_hash) VALUES ('dono', 'x'), ('amigo', 'x')");
    db.exec("INSERT INTO servers (name, owner_id) VALUES ('S', 1)");
    db.exec("INSERT INTO invites (code, server_id, created_by, created_at) VALUES ('pendente', 1, 1, '2025-01-01 00:00:00')");
    db.exec("INSERT INTO invites (code, server_id, created_by, used_by) VALUES ('usado', 1, 1, 2)");
    db.exec("ALTER TABLE invites DROP COLUMN expires_at; PRAGMA user_version = 17;");
    db.close();

    const again = openDb(file);
    const rows = again.prepare("SELECT code, expires_at FROM invites ORDER BY code").all() as { code: string; expires_at: string | null }[];
    expect(rows[1]).toEqual({ code: "usado", expires_at: null });
    const days = (Date.parse(rows[0].expires_at!) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);
    expect((again.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    again.close();
  });
});
