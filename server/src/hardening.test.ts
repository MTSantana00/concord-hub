// Correções de segurança de sessão, login e abuso (revisões de dezembro/2026). Um bloco por item.
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import request from "supertest";
import type WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, hubOf } from "./app.js";
import { CLOSE_SESSION_ENDED, MAX_SOCKETS_PER_USER } from "./hub.js";
import { openDb, SCHEMA_VERSION } from "./db.js";
import type { MailMessage, Mailer } from "./mail.js";
import { attachRealtime } from "./realtime.js";
import { RESET_CODE_ERROR } from "./routes/email.js";
import { CALL_STARTS_PER_MINUTE } from "./calls.js";
import { LOGIN_FAILURES_PER_ACCOUNT } from "./routes/auth.js";
import { closeAll, connect, pause, rejectedStatus, scenario, signup, start } from "./testkit.js";

afterEach(closeAll);

const SECRET = "teste"; // o mesmo do testkit
const PASS = "senha-bem-longa";
const temp = () => mkdtempSync(join(tmpdir(), "concord-hard-"));
const cookieOf = (res: request.Response) => String(res.headers["set-cookie"][0]).split(";")[0];
const closed = (ws: WebSocket) => new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
const webm = (size = 500) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(size, 7)]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

describe("1. subir a versão do login derruba o tempo real antigo", () => {
  it("trocar a senha fecha as conexões de todos os aparelhos; o cookie novo reconecta e o antigo não", async () => {
    const { port, beto } = await scenario();
    const celular = await connect(port, { Cookie: beto.cookie });
    const pc = await connect(port, { Cookie: beto.cookie });
    const fechou = [closed(celular.ws), closed(pc.ws)];
    const troca = await beto.agent.post("/api/auth/password").send({ current: PASS, next: "outra-senha-forte" });
    expect(troca.status).toBe(204);
    expect(await Promise.all(fechou)).toEqual([CLOSE_SESSION_ENDED, CLOSE_SESSION_ENDED]);
    expect(await rejectedStatus(port, { Cookie: beto.cookie })).toBe(401);
    const novo = await connect(port, { Cookie: cookieOf(troca) });
    expect(novo.ws.readyState).toBe(1);
  });

  it("'sair de todos' e a senha redefinida pela administradora também derrubam o tempo real", async () => {
    const { port, ana, beto } = await scenario();
    let ws = await connect(port, { Cookie: beto.cookie });
    let fim = closed(ws.ws);
    const sair = await beto.agent.post("/api/auth/logout-all");
    expect(await fim).toBe(CLOSE_SESSION_ENDED);

    ws = await connect(port, { Cookie: cookieOf(sair) });
    fim = closed(ws.ws);
    expect((await ana.agent.post("/api/auth/admin/reset-password").send({ userId: beto.id })).status).toBe(200);
    expect(await fim).toBe(CLOSE_SESSION_ENDED);
  });

  it("recuperar a senha pelo e-mail derruba o tempo real de quem estava logado", async () => {
    const sent: MailMessage[] = [];
    const mailer: Mailer = { send: async (m) => void sent.push(m) };
    const cfg = { jwtSecret: SECRET, secureCookies: false };
    const app = createApp({ db: openDb(), ...cfg, rateLimit: false, offlineGraceMs: 0, mailer });
    const server = createServer(app);
    attachRealtime(server, hubOf(app), cfg);
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const port = (server.address() as AddressInfo).port;
      const ana = request.agent(app);
      const cad = await ana.post("/api/auth/register").send({ username: "ana", password: PASS, email: "ana@exemplo.com" });
      const code = () => /\b(\d{6})\b/.exec(sent[sent.length - 1].text)![1];
      expect((await ana.post("/api/auth/email/verify").send({ code: code() })).status).toBe(200);
      const ws = await connect(port, { Cookie: cookieOf(cad) });
      const fim = closed(ws.ws);
      const antes = sent.length;
      await request(app).post("/api/auth/forgot").send({ email: "ana@exemplo.com" });
      for (let i = 0; i < 50 && sent.length === antes; i++) await pause(10);
      expect((await request(app).post("/api/auth/reset").send({ email: "ana@exemplo.com", code: code(), password: "nova-senha-123" })).status).toBe(204);
      expect(await fim).toBe(CLOSE_SESSION_ENDED);
    } finally {
      server.close();
    }
  });
});

describe("2. tipo do token", () => {
  it("o token novo é do tipo 'session'; o antigo sem tipo ainda vale (ninguém é deslogado no deploy)", async () => {
    const { app, ana } = await scenario();
    const atual = jwt.decode(ana.cookie.split("=")[1]) as Record<string, unknown>;
    expect(atual.typ).toBe("session");
    const antigo = jwt.sign({ sub: String(ana.id), ver: 0 }, SECRET, { algorithm: "HS256", expiresIn: "7d" });
    expect((await request(app).get("/api/auth/me").set("Cookie", `concord_session=${antigo}`)).status).toBe(200);
  });

  it("qualquer outro tipo, e os cookies do login externo (velhos ou novos), nunca valem como sessão, nem com o id de uma conta", async () => {
    const { app, port, ana } = await scenario();
    const id = String(ana.id);
    const tokens = {
      outroTipo: jwt.sign({ typ: "oauth-pending", sub: id, ver: 0 }, SECRET, { algorithm: "HS256" }),
      pendenteNovo: jwt.sign({ typ: "oauth-pending", pur: "pending", p: "github", ext: id, ver: 0 }, SECRET, { algorithm: "HS256" }),
      pendenteAntigo: jwt.sign({ pur: "pending", p: "github", sub: id, nick: "x", inv: null }, SECRET, { algorithm: "HS256" }),
      fluxo: jwt.sign({ typ: "oauth-flow", pur: "oauth", st: "s", v: "v", sub: id }, SECRET, { algorithm: "HS256" }),
      idEstranho: jwt.sign({ typ: "session", sub: "1e3", ver: 0 }, SECRET, { algorithm: "HS256" }),
    };
    for (const [nome, t] of Object.entries(tokens)) {
      expect((await request(app).get("/api/auth/me").set("Cookie", `concord_session=${t}`)).status, nome).toBe(401);
      expect(await rejectedStatus(port, { Cookie: `concord_session=${t}` }), nome).toBe(401);
    }
  });

  it("cookie malformado no WebSocket ('%') é recusado sem derrubar o servidor", async () => {
    const { port, ana } = await scenario();
    expect(await rejectedStatus(port, { Cookie: "concord_session=%E0%A4%A" })).toBe(401);
    expect(await rejectedStatus(port, { Cookie: "concord_session=%" })).toBe(401);
    expect((await ana.agent.get("/api/auth/me")).status).toBe(200);
  });
});

describe("3. senha temporária exigida no servidor", () => {
  it("com a senha da administradora, só dá para ver a conta, trocar a senha e sair; depois da troca, tudo volta", async () => {
    const { app, port, ana, beto, channelId, server } = await scenario();
    const { tempPassword } = (await ana.agent.post("/api/auth/admin/reset-password").send({ userId: beto.id })).body;
    const b = request.agent(app);
    const entrada = await b.post("/api/auth/login").send({ username: "beto", password: tempPassword });
    expect(entrada.body.user.mustChangePassword).toBe(true);

    expect((await b.get("/api/auth/me")).status).toBe(200);
    const bloqueado = await b.get("/api/servers");
    expect(bloqueado.status).toBe(403);
    expect(bloqueado.body.mustChangePassword).toBe(true);
    expect((await b.get(`/api/channels/${channelId}/messages`)).status).toBe(403);
    expect((await b.post(`/api/channels/${channelId}/messages`).send({ content: "oi" })).status).toBe(403);
    expect((await b.get(`/api/servers/${server.id}/members`)).status).toBe(403);
    expect(await rejectedStatus(port, { Cookie: cookieOf(entrada) })).toBe(403);

    const troca = await b.post("/api/auth/password").send({ current: tempPassword, next: "senha-nova-do-beto" });
    expect(troca.status).toBe(204);
    expect((await b.get("/api/servers")).status).toBe(200);
    expect((await b.post(`/api/channels/${channelId}/messages`).send({ content: "voltei" })).status).toBe(201);
    expect((await b.post("/api/auth/logout")).status).toBe(204);
  });
});

describe("4. limite de tentativas de login por conta", () => {
  it(`depois de ${LOGIN_FAILURES_PER_ACCOUNT} tentativas sem sucesso a conta espera (mesmo com a senha certa); a senha certa antes disso zera a conta; outras contas seguem`, async () => {
    const { app } = await start({ rateLimit: true });
    await signup(app, "ana");
    await signup(app, "beto");
    const tenta = (username: string, password: string) => request(app).post("/api/auth/login").send({ username, password });

    for (let i = 0; i < 4; i++) expect((await tenta("ana", "errada-errada")).status).toBe(401);
    expect((await tenta("ana", PASS)).status).toBe(200); // zerou
    for (let i = 0; i < LOGIN_FAILURES_PER_ACCOUNT; i++) expect((await tenta(i % 2 ? "ANA" : "ana", "errada-errada")).status).toBe(401);
    const bloqueada = await tenta("ana", PASS);
    expect(bloqueada.status).toBe(429);
    expect(bloqueada.body.error).toMatch(/nesta conta/);
    expect(Number(bloqueada.headers["retry-after"])).toBeGreaterThan(0);
    expect((await tenta("beto", PASS)).status).toBe(200);
  });

  it("conta que não existe é contada igual (a resposta não revela quem existe)", async () => {
    const { app } = await start({ rateLimit: true });
    for (let i = 0; i < LOGIN_FAILURES_PER_ACCOUNT; i++) expect((await request(app).post("/api/auth/login").send({ username: "fantasma", password: "x-x-x-x-x" })).status).toBe(401);
    expect((await request(app).post("/api/auth/login").send({ username: "fantasma", password: "x-x-x-x-x" })).status).toBe(429);
  });
});

describe("5. sem servidor em comum, a conversa direta fica só para leitura", () => {
  async function dmBanido(modo: "ban" | "kick") {
    const ctx = await scenario();
    const { ana, beto, server } = ctx;
    const dm = (await beto.agent.post("/api/dms").send({ userId: ana.id })).body.dm.id as number;
    const antiga = (await beto.agent.post(`/api/dms/${dm}/messages`).send({ content: "oi" })).body.message.id as number;
    if (modo === "ban") expect((await ana.agent.post(`/api/servers/${server.id}/bans`).send({ userId: beto.id })).status).toBe(201);
    else expect((await ana.agent.delete(`/api/servers/${server.id}/members/${beto.id}`)).status).toBe(204);
    return { ...ctx, dm, antiga };
  }

  it("banido não manda mensagem, não edita, não manda áudio nem anexo; os dois lados ficam só com o histórico", async () => {
    const { ana, beto, dm, antiga } = await dmBanido("ban");
    const base = `/api/dms/${dm}`;
    const msg = await beto.agent.post(`${base}/messages`).send({ content: "ainda estou aqui" });
    expect(msg.status).toBe(403);
    expect(msg.body.error).toMatch(/servidor em comum/);
    expect((await beto.agent.patch(`${base}/messages/${antiga}`).send({ content: "editado" })).status).toBe(403);
    expect((await beto.agent.post(`${base}/audio`).query({ ms: 500 }).set("Content-Type", "audio/webm").send(webm())).status).toBe(403);
    expect((await beto.agent.post(`${base}/attachments`).query({ name: "a.txt" }).set("Content-Type", "application/octet-stream").send(Buffer.from("x"))).status).toBe(403);
    expect((await ana.agent.post(`${base}/messages`).send({ content: "e eu também não" })).status).toBe(403);
    const historico = await beto.agent.get(`${base}/messages`);
    expect(historico.status).toBe(200);
    expect(historico.body.messages.map((m: any) => m.content)).toEqual(["oi"]);
  });

  it("expulso não liga para quem era do servidor", async () => {
    const { port, beto, dm } = await dmBanido("kick");
    const ws = await connect(port, { Cookie: beto.cookie });
    ws.ws.send(JSON.stringify({ type: "call.start", dmId: dm }));
    const resposta = await ws.next();
    expect(resposta.type).toBe("error");
    expect(resposta.error).toMatch(/servidor em comum.*ligar/);
  });

  it("de volta ao servidor (novo convite), a conversa reabre", async () => {
    const { ana, beto, dm, server } = await dmBanido("kick");
    const { code } = (await ana.agent.post(`/api/servers/${server.id}/invites`)).body;
    await beto.agent.post(`/api/invites/${code}/join`);
    expect((await beto.agent.post(`/api/dms/${dm}/messages`).send({ content: "voltei" })).status).toBe(201);
  });
});

describe("6. erro em rota assíncrona não derruba o servidor", () => {
  it("falha ao gravar a foto vira 500 com texto genérico, e o servidor segue respondendo", async () => {
    const arquivo = join(temp(), "isto-e-um-arquivo");
    writeFileSync(arquivo, "x"); // a "pasta de imagens" é um arquivo: gravar vai falhar
    const app = createApp({ db: openDb(), jwtSecret: SECRET, secureCookies: false, rateLimit: false, imagesDir: arquivo });
    const agent = request.agent(app);
    await agent.post("/api/auth/register").send({ username: "ana", password: PASS });
    const res = await agent.put("/api/profile/avatar").set("Content-Type", "image/png").send(png());
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Algo deu errado/);
    expect(JSON.stringify(res.body)).not.toMatch(/ENOTDIR|EEXIST|isto-e-um-arquivo/); // nada de detalhe interno
    expect((await agent.get("/api/auth/me")).status).toBe(200);
  });

  it("JSON malformado e corpo grande demais continuam 400 e 413, agora com texto em JSON", async () => {
    const { app } = await start();
    const ruim = await request(app).post("/api/auth/login").set("Content-Type", "application/json").send("{ruim");
    expect(ruim.status).toBe(400);
    expect(ruim.body.error).toBeTruthy();
    const grande = await request(app).post("/api/auth/login").send({ username: "x".repeat(20_000), password: "y" });
    expect(grande.status).toBe(413);
  });
});

describe("7. disco: cota diária, espaço livre e conferência antes de receber o arquivo", () => {
  async function mini(uploadLimits: { dailyBytes: number; minFreeBytes: number }) {
    const app = createApp({ db: openDb(), jwtSecret: SECRET, secureCookies: false, rateLimit: false, uploadLimits });
    const ana = request.agent(app);
    const beto = request.agent(app);
    await ana.post("/api/auth/register").send({ username: "ana", password: PASS });
    await beto.post("/api/auth/register").send({ username: "beto", password: PASS });
    const server = (await ana.post("/api/servers").send({ name: "S" })).body.server;
    const { code } = (await ana.post(`/api/servers/${server.id}/invites`)).body;
    await beto.post(`/api/invites/${code}/join`);
    return { ana, beto, base: `/api/channels/${server.channels[0].id}` };
  }
  const anexo = (agent: request.Agent, base: string, bytes: number) =>
    agent.post(`${base}/attachments`).query({ name: "f.bin" }).set("Content-Type", "application/octet-stream").send(Buffer.alloc(bytes, 1));

  it("anexos e áudios somam na cota de 24 h de cada pessoa; outra pessoa não é afetada", async () => {
    const { ana, beto, base } = await mini({ dailyBytes: 1500, minFreeBytes: 0 });
    expect((await anexo(ana, base, 800)).status).toBe(201);
    const audio = await ana.post(`${base}/audio`).query({ ms: 500 }).set("Content-Type", "audio/webm").send(webm(800));
    expect(audio.status).toBe(429);
    expect(audio.body.error).toMatch(/limite de .* por dia/);
    expect((await ana.post(`${base}/audio`).query({ ms: 500 }).set("Content-Type", "audio/webm").send(webm(300))).status).toBe(201);
    expect((await anexo(ana, base, 500)).status).toBe(429); // o áudio também entrou na conta
    expect((await anexo(beto, base, 800)).status).toBe(201);
    // o tamanho do áudio fica guardado, mas o áudio não vira "anexo" na mensagem
    const msgs = (await ana.get(`${base}/messages`)).body.messages;
    expect(msgs.find((m: any) => m.audio)?.attachment ?? null).toBeNull();
  });

  it("sem espaço livre no disco, recusa com 507", async () => {
    const { ana, base } = await mini({ dailyBytes: 1e9, minFreeBytes: Number.MAX_SAFE_INTEGER });
    const res = await anexo(ana, base, 10);
    expect(res.status).toBe(507);
    expect(res.body.error).toMatch(/sem espaço/);
  });

  /** Começa um envio e não termina: declara `declared` bytes e manda só 10. Devolve a primeira linha da resposta (ou "" se não vier). */
  function envioParcial(port: number, cookie: string, path: string, declared = 4000) {
    const socket = net.connect(port, "localhost");
    socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nCookie: ${cookie}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${declared}\r\n\r\n0123456789`);
    const resposta = new Promise<string>((resolve) => {
      socket.once("data", (d) => resolve(d.toString().split("\r\n")[0]));
      setTimeout(() => resolve(""), 800);
    });
    return { socket, resposta };
  }

  it("quem não pode enviar (ou estouraria a cota) é recusado ANTES de mandar o arquivo inteiro", async () => {
    const { port, carla, beto, channelId, server, ana } = await scenario();
    const fora = envioParcial(port, carla.cookie, `/api/channels/${channelId}/attachments?name=x.bin`);
    expect(await fora.resposta).toMatch(/404/);
    fora.socket.destroy();

    await ana.agent.put(`/api/servers/${server.id}/members/${beto.id}/timeout`).send({ minutes: 5 });
    const emTimeout = envioParcial(port, beto.cookie, `/api/channels/${channelId}/attachments?name=x.bin`);
    expect(await emTimeout.resposta).toMatch(/403/);
    emTimeout.socket.destroy();

    const enorme = envioParcial(port, ana.cookie, `/api/channels/${channelId}/attachments?name=x.bin`, 500 * 1024 * 1024);
    expect(await enorme.resposta).toMatch(/429/); // mais que a cota do dia: nem começa
    enorme.socket.destroy();
  });

  it("uma pessoa ocupa no máximo 2 das 4 vagas de envio; as outras pessoas continuam enviando", async () => {
    const { port, ana, beto, channelId } = await scenario();
    const url = `/api/channels/${channelId}/attachments?name=lento.bin`;
    const abertos = [envioParcial(port, ana.cookie, url), envioParcial(port, ana.cookie, url)];
    await pause(200);
    const terceiro = await ana.agent.post(`/api/channels/${channelId}/attachments`).query({ name: "c.txt" }).set("Content-Type", "application/octet-stream").send(Buffer.from("x"));
    expect(terceiro.status).toBe(503);
    expect(terceiro.body.error).toMatch(/Você já está enviando/);
    const doBeto = await beto.agent.post(`/api/channels/${channelId}/attachments`).query({ name: "b.txt" }).set("Content-Type", "application/octet-stream").send(Buffer.from("x"));
    expect(doBeto.status).toBe(201);
    for (const a of abertos) a.socket.destroy();
  });
});

describe("8. limites do tempo real", () => {
  it(`no máximo ${MAX_SOCKETS_PER_USER} conexões por pessoa; fechando uma, abre outra`, async () => {
    const { port, ana, beto } = await scenario();
    const abertas = [];
    for (let i = 0; i < MAX_SOCKETS_PER_USER; i++) abertas.push(await connect(port, { Cookie: ana.cookie }));
    expect(await rejectedStatus(port, { Cookie: ana.cookie })).toBe(429);
    expect((await connect(port, { Cookie: beto.cookie })).ws.readyState).toBe(1); // os outros não são afetados
    await abertas[0].close();
    await pause(50);
    expect((await connect(port, { Cookie: ana.cookie })).ws.readyState).toBe(1);
  });

  it(`no máximo ${CALL_STARTS_PER_MINUTE} chamadas começadas por minuto`, async () => {
    const { port, ana, beto } = await scenario({ rateLimit: true });
    const dm = (await beto.agent.post("/api/dms").send({ userId: ana.id })).body.dm.id as number;
    const ws = await connect(port, { Cookie: beto.cookie });
    const erros: string[] = [];
    for (let i = 0; i <= CALL_STARTS_PER_MINUTE; i++) {
      ws.ws.send(JSON.stringify({ type: "call.start", dmId: dm })); // a Ana está offline: cada tentativa responde erro
      erros.push((await ws.next()).error);
    }
    expect(erros.slice(0, CALL_STARTS_PER_MINUTE).every((e) => /offline/.test(e))).toBe(true);
    expect(erros[CALL_STARTS_PER_MINUTE]).toMatch(/chamadas demais/);
  });
});

describe("9. 'esqueci a senha' não revela se o e-mail tem conta", () => {
  function appComCorreioLento() {
    const sent: MailMessage[] = [];
    // o "SMTP" demora: se a resposta esperasse o envio, daria para descobrir quem tem conta pelo tempo
    const mailer: Mailer = { send: async (m) => { await pause(600); sent.push(m); } };
    const app = createApp({ db: openDb(), jwtSecret: SECRET, secureCookies: false, rateLimit: false, mailer });
    return { app, sent };
  }

  it("mesma resposta e mesmo tempo, exista a conta ou não; o código chega depois, em segundo plano", async () => {
    const { app, sent } = appComCorreioLento();
    const ana = request.agent(app);
    await ana.post("/api/auth/register").send({ username: "ana", password: PASS, email: "ana@exemplo.com" });
    for (let i = 0; i < 100 && sent.length === 0; i++) await pause(10);
    const code = /\b(\d{6})\b/.exec(sent[0].text)![1];
    await ana.post("/api/auth/email/verify").send({ code });

    const mede = async (email: string) => {
      const t = Date.now();
      const res = await request(app).post("/api/auth/forgot").send({ email });
      return { status: res.status, body: res.text, ms: Date.now() - t };
    };
    const existe = await mede("ana@exemplo.com");
    const naoExiste = await mede("ninguem@exemplo.com");
    expect(existe.status).toBe(204);
    expect([naoExiste.status, naoExiste.body]).toEqual([existe.status, existe.body]);
    expect(existe.ms).toBeLessThan(400); // não esperou os 600 ms do envio
    // o de boas-vindas (também 600 ms, saiu ao confirmar o e-mail) pode chegar antes: espera pelo de recuperação, não pelo último
    const recuperacao = () => sent.filter((m) => /recuperar/.test(m.subject));
    for (let i = 0; i < 300 && recuperacao().length === 0; i++) await pause(10);
    expect(recuperacao()).toHaveLength(1); // só para quem tem conta
    expect(recuperacao()[0].to).toBe("ana@exemplo.com");
  });

  it("trocar a senha com código: toda falha tem a mesma resposta", async () => {
    const { app } = appComCorreioLento();
    await request(app).post("/api/auth/register").send({ username: "ana", password: PASS, email: "ana@exemplo.com" });
    const tenta = (email: string) => request(app).post("/api/auth/reset").send({ email, code: "123456", password: "nova-senha-123" });
    const semConta = await tenta("ninguem@exemplo.com");
    const semCodigo = await tenta("ana@exemplo.com");
    expect([semConta.status, semConta.body]).toEqual([400, { error: RESET_CODE_ERROR }]);
    expect([semCodigo.status, semCodigo.body]).toEqual([400, { error: RESET_CODE_ERROR }]);
  });
});

describe("10. timeout também bloqueia a edição", () => {
  it("em timeout não edita; o modo lento não impede editar", async () => {
    const { ana, beto, server, channelId } = await scenario();
    const url = `/api/channels/${channelId}/messages`;
    const id = (await beto.agent.post(url).send({ content: "antes" })).body.message.id;
    await ana.agent.patch(`/api/servers/${server.id}/channels/${channelId}`).send({ slowmodeSeconds: 60 });
    expect((await beto.agent.patch(`${url}/${id}`).send({ content: "editado no modo lento" })).status).toBe(200);

    expect((await ana.agent.put(`/api/servers/${server.id}/members/${beto.id}/timeout`).send({ minutes: 5 })).status).toBe(200);
    const res = await beto.agent.patch(`${url}/${id}`).send({ content: "trocando o texto" });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/timeout/);
    expect(res.body.retryAfter).toBeGreaterThan(0);
  });
});

describe("11. cópia do banco antes de migrar", () => {
  it("banco de versão antiga: copia para a pasta de backups antes de migrar; banco já atual não copia", async () => {
    const dir = temp();
    const backups = join(dir, "backups");
    const file = join(dir, "concord.db");
    const db = openDb(file);
    db.prepare("INSERT INTO users (username, password_hash) VALUES ('ana', 'x')").run();
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    db.close();

    openDb(file, { backupDir: backups }).close();
    const copias = readdirSync(backups);
    expect(copias).toHaveLength(1);
    expect(copias[0]).toMatch(new RegExp(`^pre-migracao-v${SCHEMA_VERSION - 1}-para-v${SCHEMA_VERSION}-\\d{8}-\\d{6}\\.db$`));
    const copia = openDb(join(backups, copias[0]));
    expect(copia.prepare("SELECT username FROM users").all()).toEqual([{ username: "ana" }]);
    copia.close();

    openDb(file, { backupDir: backups }).close(); // já está na versão atual
    expect(readdirSync(backups)).toHaveLength(1);
  });

  it("banco novo (vazio) não gera cópia; cópias de antes da migração com mais de 14 dias são apagadas", async () => {
    const dir = temp();
    const backups = join(dir, "backups");
    openDb(join(dir, "novo.db"), { backupDir: backups }).close();
    expect(existsSync(backups)).toBe(false);

    const file = join(dir, "velho.db");
    const db = openDb(file);
    db.prepare("INSERT INTO users (username, password_hash) VALUES ('ana', 'x')").run();
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    db.close();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(backups);
    const velha = join(backups, "pre-migracao-v3-para-v4-20200101-000000.db");
    writeFileSync(velha, "x");
    const quinzeDias = (Date.now() - 15 * 24 * 3600 * 1000) / 1000;
    utimesSync(velha, quinzeDias, quinzeDias);
    openDb(file, { backupDir: backups }).close();
    expect(existsSync(velha)).toBe(false);
    expect(readdirSync(backups)).toHaveLength(1);
  });
});

describe("12. ninguém vira administradora sozinho ao reiniciar", () => {
  it("sem administradora, a conta mais antiga só é promovida com ADMIN_AUTO_PROMOTE; com administradora, nada muda", async () => {
    const file = join(temp(), "c.db");
    const db = openDb(file);
    db.prepare("INSERT INTO users (username, password_hash) VALUES ('ana', 'x'), ('beto', 'x')").run();
    db.close();
    const admins = (d: ReturnType<typeof openDb>) => d.prepare("SELECT username FROM users WHERE is_admin = 1").all();

    let d = openDb(file);
    expect(admins(d)).toEqual([]);
    d.prepare("UPDATE users SET is_admin = 1 WHERE username = 'beto'").run();
    d.close();
    d = openDb(file, { promoteOldestAdmin: true }); // já tem administradora: nada muda
    expect(admins(d)).toEqual([{ username: "beto" }]);
    d.prepare("UPDATE users SET is_admin = 0").run();
    d.close();
    d = openDb(file, { promoteOldestAdmin: true });
    expect(admins(d)).toEqual([{ username: "ana" }]);
    d.close();
  });
});

describe("13. cadastros ao mesmo tempo", () => {
  it("dois cadastros simultâneos num servidor vazio: só um vira administradora", async () => {
    const app = createApp({ db: openDb(), jwtSecret: SECRET, secureCookies: false, rateLimit: false });
    const [a, b] = await Promise.all(["ana", "beto"].map((u) => request(app).post("/api/auth/register").send({ username: u, password: PASS })));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect([a.body.user.isAdmin, b.body.user.isAdmin].filter(Boolean)).toHaveLength(1);
  });

  it("servidor fechado: o código da primeira conta usado duas vezes ao mesmo tempo cria uma conta só", async () => {
    const app = createApp({ db: openDb(), jwtSecret: SECRET, secureCookies: false, rateLimit: false, inviteOnly: true, setupCode: "codigo-secreto-1" });
    const res = await Promise.all(["ana", "beto"].map((u) => request(app).post("/api/auth/register").send({ username: u, password: PASS, inviteCode: "codigo-secreto-1" })));
    expect(res.map((r) => r.status).sort()).toEqual([201, 403]);
  });
});
