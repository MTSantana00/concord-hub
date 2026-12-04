/**
 * Como a lista de mensagens se organiza na tela: separador por dia ("Hoje", "Ontem", "3 de dezembro")
 * e mensagens seguidas da mesma pessoa agrupadas (sem repetir foto, nome e hora a cada linha).
 */

/** Mensagens da mesma pessoa com até este intervalo entre si ficam no mesmo grupo. */
export const GROUP_GAP_MS = 7 * 60 * 1000;

interface Groupable {
  createdAt: string;
  author: { id: number };
  replyTo?: unknown;
  poll?: unknown;
}

const asDate = (iso: string) => new Date(iso);
const valid = (d: Date) => !Number.isNaN(d.getTime());

/** Chave do dia no fuso de quem está vendo (duas mensagens no mesmo dia têm a mesma chave). */
export function dayKey(iso: string): string {
  const d = asDate(iso);
  return valid(d) ? `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` : "";
}

/** "Hoje", "Ontem", "quarta-feira, 3 de dezembro" ou, em outro ano, "3 de dezembro de 2025". */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const d = asDate(iso);
  if (!valid(d)) return "";
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (days === 0) return "Hoje";
  if (days === 1) return "Ontem";
  if (d.getFullYear() !== now.getFullYear()) return d.toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" });
  return d.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });
}

/** Data e hora completas, para a dica ao passar o mouse na hora da mensagem. */
export function fullDateTime(iso: string): string {
  const d = asDate(iso);
  return valid(d) ? d.toLocaleString("pt-BR", { dateStyle: "full", timeStyle: "short" }) : "";
}

/**
 * A mensagem começa um grupo novo (mostra foto, nome e hora)? Começa quando é a primeira, muda de pessoa
 * ou de dia, passou do intervalo, ou é uma resposta ou enquete (que precisam do cabeçalho para fazer sentido).
 */
export function startsGroup(prev: Groupable | undefined, m: Groupable): boolean {
  if (!prev || prev.author.id !== m.author.id || m.replyTo || m.poll) return true;
  if (dayKey(prev.createdAt) !== dayKey(m.createdAt)) return true;
  const gap = asDate(m.createdAt).getTime() - asDate(prev.createdAt).getTime();
  return !(gap >= 0 && gap <= GROUP_GAP_MS);
}
