/** Rodando dentro do app de iPhone/Android (Capacitor, pasta mobile/), e não no navegador? */
export function isNativeApp(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (cap?.isNativePlatform?.()) return true;
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent ?? "") : "";
  return ua.includes("ConcordHubApp");
}
