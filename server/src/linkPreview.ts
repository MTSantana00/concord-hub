import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Db } from "./db.js";
import type { LimitSpec } from "./rateLimit.js";

export interface Preview {
  url: string;
  title: string;
  description: string;
  site: string;
}

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 4000;
const MAX_REDIRECTS = 3;
const CACHE_HOURS = 24;

/** Os 8 grupos de 16 bits de um IPv6 (aceita "::" e IPv4 no fim, como ::ffff:1.2.3.4); null se não for IPv6. */
function ipv6Groups(address: string): number[] | null {
  if (net.isIP(address) !== 6) return null;
  let text = address.toLowerCase().split("%")[0];
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = text.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? text.split("::") : [text, null];
  const part = (s: string) => (s === "" ? [] : s.split(":").map((h) => parseInt(h, 16)));
  const left = part(head);
  const right = tail === null ? [] : part(tail);
  const zeros = tail === null ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(zeros).fill(0), ...right];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Endereço que qualquer um na internet pode alcançar: nada de rede interna, loopback, link-local, documentação ou reservado. */
export function isPublicAddress(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) {
    const [a, b, c] = address.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // link-local (inclui metadados de nuvem)
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0) return false; // 192.0.0.0/24 e 192.0.2.0/24 (documentação)
    if (a === 192 && b === 88 && c === 99) return false; // relé 6to4
    if (a === 198 && (b === 18 || b === 19)) return false; // testes de rede
    if (a === 198 && b === 51 && c === 100) return false; // documentação (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return false; // documentação (TEST-NET-3)
    if (a >= 224) return false; // multicast e reservados
    return true;
  }
  const g = ipv6Groups(address);
  if (!g) return false;
  const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  // ::ffff:a.b.c.d (IPv4 mapeado) e ::a.b.c.d (IPv4 compatível, obsoleto): vale a regra do IPv4 de dentro
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isPublicAddress(embeddedV4());
  if (g[0] === 0x64 && g[1] === 0xff9b) return false; // NAT64 (64:ff9b::/96 e 64:ff9b:1::/48): poderia chegar à rede interna
  if (g[0] === 0x2002) return false; // 6to4 (2002::/16): leva um IPv4 qualquer dentro
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo (2001::/32)
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // documentação (2001:db8::/32)
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // descarte (100::/64)
  if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 (privado)
  if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 (link-local)
  if ((g[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 (site-local, obsoleto)
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  return true;
}

/** Só http/https nas portas comuns, sem usuário e senha, e com nome de site de verdade. */
export function parseTarget(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port !== "" && url.port !== "80" && url.port !== "443") return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (net.isIP(host) !== 0 && !isPublicAddress(host)) return null;
  return url;
}

type Lookup = (hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void) => void;

/** Resolve o nome e só deixa conectar se TODOS os endereços forem públicos (a conexão usa exatamente este resultado). */
const safeLookup: Lookup = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err, undefined);
    if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(Object.assign(new Error("Endereço não permitido"), { code: "EBLOCKED" }), undefined);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

const clean = (s: string | undefined, max: number) =>
  // eslint-disable-next-line no-control-regex
  decodeEntities(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** Título, descrição e nome do site a partir do HTML (Open Graph primeiro, depois as etiquetas comuns). */
export function parsePreview(html: string, url: string): Preview | null {
  const head = html.slice(0, MAX_BYTES);
  const metas = new Map<string, string>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    const value = /content\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? /content\s*=\s*'([^']*)'/i.exec(tag)?.[1];
    if (key && value !== undefined && !metas.has(key)) metas.set(key, value);
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const title = clean(metas.get("og:title") ?? metas.get("twitter:title") ?? titleTag, 150);
  const description = clean(metas.get("og:description") ?? metas.get("twitter:description") ?? metas.get("description"), 300);
  const site = clean(metas.get("og:site_name"), 60) || new URL(url).hostname.replace(/^www\./, "");
  if (title === "" && description === "") return null;
  return { url, title, description, site };
}

function get(url: URL): Promise<{ status: number; location?: string; html?: string }> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.get(
      url,
      {
        lookup: safeLookup as never,
        timeout: TIMEOUT_MS,
        headers: { "User-Agent": "ConcordHub-LinkPreview/1.0", Accept: "text/html" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          resolve({ status, location: res.headers.location });
          return;
        }
        if (status !== 200 || !/^(text\/html|application\/xhtml\+xml)/i.test(String(res.headers["content-type"] ?? ""))) {
          res.resume();
          resolve({ status });
          return;
        }
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          parts.push(chunk);
          if (size >= MAX_BYTES) {
            res.destroy(); // já temos o começo da página, onde ficam as etiquetas
            resolve({ status, html: Buffer.concat(parts).toString("utf8") });
          }
        });
        res.on("end", () => resolve({ status, html: Buffer.concat(parts).toString("utf8") }));
        res.on("error", () => resolve({ status, html: Buffer.concat(parts).toString("utf8") }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Tempo esgotado")));
    req.on("error", reject);
  });
}

/** Busca a página (até 3 redirecionamentos, cada um validado de novo) e extrai a prévia; null se não der. */
export async function fetchPreview(rawUrl: string): Promise<Preview | null> {
  let url = parseTarget(rawUrl);
  for (let hop = 0; url && hop <= MAX_REDIRECTS; hop++) {
    let result;
    try {
      result = await get(url);
    } catch {
      return null;
    }
    if (result.location) {
      url = parseTarget(new URL(result.location, url).toString());
      continue;
    }
    return result.html === undefined ? null : parsePreview(result.html, rawUrl);
  }
  return null;
}

/** Prévias guardadas há mais de 24 h saem do banco (o link pode ter vindo de uma conversa privada). */
export function purgeOldPreviews(db: Db) {
  db.prepare(`DELETE FROM link_previews WHERE fetched_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${CACHE_HOURS} hours')`).run();
}

/** Limite por pessoa: cada prévia nova faz o servidor buscar uma página de fora. */
export const LINK_PREVIEW_LIMIT: LimitSpec = {
  max: 30,
  windowMs: 60_000,
  by: "user",
  message: (n) => `Muitas prévias de link em pouco tempo. Tente de novo em ${n} ${n === 1 ? "segundo" : "segundos"}.`,
};

interface Row {
  ok: number;
  title: string;
  description: string;
  site: string;
  fresh: number;
}

const lastPurge = new WeakMap<Db, number>();

/**
 * A prévia já guardada há menos de 24 h, sem buscar nada lá fora. `hit: false` = ainda não há (ou venceu).
 * Quem só lê do cache não gasta o limite de prévias: rolar um histórico cheio de links não esbarra no limite.
 */
export function cachedPreview(db: Db, rawUrl: string): { hit: boolean; preview: Preview | null } {
  const cached = db
    .prepare(
      `SELECT ok, title, description, site, (fetched_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${CACHE_HOURS} hours')) AS fresh
       FROM link_previews WHERE url = ?`,
    )
    .get(rawUrl) as Row | undefined;
  if (!cached?.fresh) return { hit: false, preview: null };
  return { hit: true, preview: cached.ok ? { url: rawUrl, title: cached.title, description: cached.description, site: cached.site } : null };
}

/** Prévia com cache de 24 h (inclusive para quem não tem prévia, para não insistir em sites que não respondem). */
export async function previewFor(db: Db, rawUrl: string, fetcher: (u: string) => Promise<Preview | null> = fetchPreview): Promise<Preview | null> {
  const cached = cachedPreview(db, rawUrl);
  if (cached.hit) return cached.preview;
  const preview = await fetcher(rawUrl);
  // de vez em quando (no máximo a cada 10 min) tira do banco o que já passou de 24 h
  if (Date.now() - (lastPurge.get(db) ?? 0) > 10 * 60_000) {
    lastPurge.set(db, Date.now());
    purgeOldPreviews(db);
  }
  db.prepare(
    `INSERT INTO link_previews (url, ok, title, description, site) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET ok = excluded.ok, title = excluded.title, description = excluded.description,
       site = excluded.site, fetched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  ).run(rawUrl, preview ? 1 : 0, preview?.title ?? "", preview?.description ?? "", preview?.site ?? "");
  return preview;
}

/**
 * Limite folgado para toda consulta (inclusive as já guardadas, que não buscam nada lá fora): só segura quem
 * martela a rota. Rolar uma conversa com muitos links continua longe disso.
 */
export const LINK_PREVIEW_LOOKUP_LIMIT: LimitSpec = {
  max: 300,
  windowMs: 60_000,
  by: "user",
  message: (n) => `Muitas consultas de prévia de link em pouco tempo. Tente de novo em ${n} ${n === 1 ? "segundo" : "segundos"}.`,
};
