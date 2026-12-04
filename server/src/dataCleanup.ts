import { readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { removeAudioFile } from "./audioFiles.js";
import type { Db } from "./db.js";
import { purgeOldPreviews } from "./linkPreview.js";

/**
 * Limpeza de dados (LGPD): o que sai do banco também sai do disco, e o que perdeu o dono não fica guardado.
 *  - arquivos de mensagens (anexos e áudios, nome = id da mensagem) cuja mensagem não existe mais;
 *  - fotos de perfil e ícones de quem/que não existe mais (ou tirou a foto);
 *  - marcas de leitura e silenciamentos de canais, servidores e conversas que sumiram;
 *  - prévias de link com mais de 24 h;
 *  - no log de moderação, o id e o texto ligados a contas excluídas.
 */

/** Ids das mensagens com arquivo (anexo ou áudio) que casam com o filtro SQL dado (sobre a tabela messages). */
export function messageFileIds(db: Db, where: string, ...params: (number | string)[]): number[] {
  return (
    db.prepare(`SELECT id FROM messages WHERE (audio_ms IS NOT NULL OR att_name IS NOT NULL) AND (${where})`).all(...params) as { id: number }[]
  ).map((r) => r.id);
}

/** Apaga do disco os arquivos dessas mensagens (sem erro se algum já não existir). */
export async function removeMessageFiles(mediaDir: string, ids: number[]) {
  await Promise.all(ids.map((id) => removeAudioFile(mediaDir, id)));
}

/** Arquivos novos demais ficam de fora: o envio grava a mensagem e só depois o arquivo. */
const GRACE_MS = 10 * 60_000;

function filesOlderThan(dir: string, now: number): string[] {
  try {
    return readdirSync(resolve(dir)).filter((name) => {
      try {
        return now - statSync(join(resolve(dir), name)).mtimeMs > GRACE_MS;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/** Apaga arquivos de mensagem sem mensagem e imagens sem dono. Devolve quantos arquivos saíram. */
export function sweepOrphanFiles(db: Db, mediaDir: string, imagesDir: string, now = Date.now()): number {
  let removed = 0;
  const hasFile = db.prepare("SELECT 1 FROM messages WHERE id = ? AND (audio_ms IS NOT NULL OR att_name IS NOT NULL)");
  for (const name of filesOlderThan(mediaDir, now)) {
    if (!/^\d+$/.test(name)) continue; // só os arquivos que o app criou (nome = id da mensagem)
    if (hasFile.get(Number(name))) continue;
    rmSync(join(resolve(mediaDir), name), { force: true });
    removed++;
  }
  const avatar = db.prepare("SELECT 1 FROM users WHERE id = ? AND avatar_version > 0");
  const icon = db.prepare("SELECT 1 FROM servers WHERE id = ? AND icon_version > 0");
  for (const name of filesOlderThan(imagesDir, now)) {
    const m = /^(avatar|icon)-(\d+)$/.exec(name);
    if (!m) continue;
    if ((m[1] === "avatar" ? avatar : icon).get(Number(m[2]))) continue;
    rmSync(join(resolve(imagesDir), name), { force: true });
    removed++;
  }
  return removed;
}

/** Marcas de leitura e silenciamentos que apontam para canal, servidor ou conversa que não existe mais. */
export function purgeDanglingState(db: Db) {
  db.exec(`
    DELETE FROM read_state WHERE kind = 'channel' AND target_id NOT IN (SELECT id FROM channels);
    DELETE FROM read_state WHERE kind = 'dm' AND target_id NOT IN (SELECT id FROM dm_conversations);
    DELETE FROM mutes WHERE kind = 'channel' AND target_id NOT IN (SELECT id FROM channels);
    DELETE FROM mutes WHERE kind = 'server' AND target_id NOT IN (SELECT id FROM servers);
    DELETE FROM mutes WHERE kind = 'dm' AND target_id NOT IN (SELECT id FROM dm_conversations);
  `);
}

/**
 * Conta excluída no log de moderação: a ligação com a pessoa sai (o id vira 0 = "conta removida") e o texto da ação
 * sobre ela (apelido, motivo de ban/timeout) é apagado. Quem agiu já some sozinho (actor_id vira NULL no banco).
 */
export const REMOVED_ACCOUNT = 0;

export function anonymizeAuditFor(db: Db, userId: number) {
  db.prepare("UPDATE audit_log SET target_id = ?, detail = '' WHERE target_id = ?").run(REMOVED_ACCOUNT, userId);
}

/** O mesmo para contas excluídas antes desta correção (ou por qualquer outro caminho). */
export function anonymizeAuditOrphans(db: Db) {
  db.prepare("UPDATE audit_log SET target_id = ?, detail = '' WHERE target_id IS NOT NULL AND target_id <> ? AND target_id NOT IN (SELECT id FROM users)").run(
    REMOVED_ACCOUNT,
    REMOVED_ACCOUNT,
  );
}

/** Tudo de uma vez (ao subir e uma vez por dia). */
export function runDataCleanup(db: Db, mediaDir: string, imagesDir: string, now = Date.now()) {
  const files = sweepOrphanFiles(db, mediaDir, imagesDir, now);
  purgeDanglingState(db);
  purgeOldPreviews(db);
  anonymizeAuditOrphans(db);
  return { files };
}

const EVERY_MS = 24 * 60 * 60 * 1000;

/** Liga a limpeza periódica: 1 min depois de subir e a cada 24 h. Devolve a função que desliga. */
export function startDataCleanup(db: Db, mediaDir: string, imagesDir: string, log: (msg: string) => void = console.log): () => void {
  const run = () => {
    try {
      const { files } = runDataCleanup(db, mediaDir, imagesDir);
      if (files > 0) log(`Limpeza de dados: ${files} arquivo(s) sem dono apagado(s).`);
    } catch (err) {
      console.error("Falha na limpeza de dados:", err instanceof Error ? err.message : err);
    }
  };
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, EVERY_MS);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
