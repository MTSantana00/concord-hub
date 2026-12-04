import { describe, expect, it } from "vitest";
import { formatBytes, uploadProblem, type UploadLimits } from "./uploadLimits";

const MB = 1024 * 1024;
const limites = (extra: Partial<UploadLimits> = {}): UploadLimits => ({
  maxFileBytes: 8 * MB,
  maxAudioBytes: 5 * MB,
  maxAudioMs: 300_000,
  dailyBytes: 150 * MB,
  usedTodayBytes: 0,
  remainingTodayBytes: 150 * MB,
  ...extra,
});

describe("limites de envio", () => {
  it("formata tamanhos como a pessoa lê", () => {
    expect(formatBytes(8 * MB)).toBe("8 MB");
    expect(formatBytes(1.5 * MB)).toBe("1,5 MB");
    expect(formatBytes(150 * MB)).toBe("150 MB");
    expect(formatBytes(300_000)).toBe("293 KB");
    expect(formatBytes(10)).toBe("1 KB");
  });

  it("áudio usa o limite de áudio (5 MB), não o de arquivo (8 MB)", () => {
    expect(uploadProblem(6 * MB, "audio", limites())).toBe("O áudio ficou com 6 MB e o limite é de 5 MB. Grave um áudio mais curto.");
    expect(uploadProblem(6 * MB, "file", limites())).toBeNull();
    expect(uploadProblem(6 * MB, "audio", null)).toContain("limite é de 5 MB"); // sem a rota, os mesmos números
  });

  it("arquivo grande demais, cota do dia esgotada ou quase", () => {
    expect(uploadProblem(9 * MB, "file", limites())).toBe("O arquivo tem 9 MB e o limite é de 8 MB.");
    expect(uploadProblem(1 * MB, "file", limites({ usedTodayBytes: 150 * MB, remainingTodayBytes: 0 }))).toContain("Você já enviou os 150 MB");
    expect(uploadProblem(3 * MB, "file", limites({ usedTodayBytes: 148 * MB, remainingTodayBytes: 2 * MB }))).toBe(
      "Nas últimas 24 horas você ainda pode enviar 2 MB (o limite é de 150 MB, somando arquivos e áudios), e este arquivo tem 3 MB.",
    );
    expect(uploadProblem(1 * MB, "file", limites({ remainingTodayBytes: 2 * MB }))).toBeNull();
    expect(uploadProblem(1 * MB, "file", null)).toBeNull(); // sem a rota: só o tamanho máximo
  });
});
