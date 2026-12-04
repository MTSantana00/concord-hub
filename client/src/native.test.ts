import { afterEach, describe, expect, it, vi } from "vitest";
import { isNativeApp } from "./native";

describe("app de celular", () => {
  afterEach(() => {
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
    vi.unstubAllGlobals();
  });
  it("no navegador comum não é o app", () => {
    expect(isNativeApp()).toBe(false);
  });
  it("reconhece o Capacitor do app", () => {
    (window as unknown as { Capacitor: unknown }).Capacitor = { isNativePlatform: () => true };
    expect(isNativeApp()).toBe(true);
  });
  it("reconhece a marca do app no navegador interno", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 16) ConcordHubApp" });
    expect(isNativeApp()).toBe(true);
  });
});
