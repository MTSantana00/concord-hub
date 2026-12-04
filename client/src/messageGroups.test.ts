import { describe, expect, it } from "vitest";
import { GROUP_GAP_MS, dayKey, dayLabel, fullDateTime, startsGroup } from "./messageGroups";

const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).toISOString();
const msg = (authorId: number, createdAt: string, extra: object = {}) => ({ author: { id: authorId }, createdAt, ...extra });

describe("separador por dia", () => {
  const agora = new Date(2026, 11, 4, 15, 0); // 4/12/2026, 15h
  it("hoje, ontem, dia da semana e, em outro ano, o ano", () => {
    expect(dayLabel(at(2026, 12, 4, 0, 5), agora)).toBe("Hoje");
    expect(dayLabel(at(2026, 12, 3, 23, 59), agora)).toBe("Ontem");
    expect(dayLabel(at(2026, 12, 1), agora)).toBe("terça-feira, 1 de dezembro");
    expect(dayLabel(at(2025, 12, 25), agora)).toBe("25 de dezembro de 2025");
  });
  it("data inválida não quebra a tela", () => {
    expect(dayLabel("nada")).toBe("");
    expect(dayKey("nada")).toBe("");
    expect(fullDateTime("nada")).toBe("");
  });
  it("mesma data, mesma chave; meia-noite muda a chave", () => {
    expect(dayKey(at(2026, 12, 4, 0, 1))).toBe(dayKey(at(2026, 12, 4, 23, 59)));
    expect(dayKey(at(2026, 12, 4, 23, 59))).not.toBe(dayKey(at(2026, 12, 5, 0, 0)));
  });
});

describe("agrupar mensagens seguidas", () => {
  const t0 = at(2026, 12, 4, 10, 0);
  const depois = (ms: number) => new Date(new Date(t0).getTime() + ms).toISOString();
  it("mesma pessoa, pouco tempo depois: continua o grupo", () => {
    expect(startsGroup(msg(1, t0), msg(1, depois(60_000)))).toBe(false);
    expect(startsGroup(msg(1, t0), msg(1, depois(GROUP_GAP_MS)))).toBe(false);
  });
  it("recomeça na primeira, em outra pessoa, depois do intervalo, em outro dia, em resposta ou enquete", () => {
    expect(startsGroup(undefined, msg(1, t0))).toBe(true);
    expect(startsGroup(msg(1, t0), msg(2, depois(1000)))).toBe(true);
    expect(startsGroup(msg(1, t0), msg(1, depois(GROUP_GAP_MS + 1)))).toBe(true);
    expect(startsGroup(msg(1, at(2026, 12, 4, 23, 59)), msg(1, at(2026, 12, 5, 0, 1)))).toBe(true);
    expect(startsGroup(msg(1, t0), msg(1, depois(1000), { replyTo: { id: 9 } }))).toBe(true);
    expect(startsGroup(msg(1, t0), msg(1, depois(1000), { poll: { id: 1 } }))).toBe(true);
  });
});
