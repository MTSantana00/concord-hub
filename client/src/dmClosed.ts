/**
 * Aviso dentro do app de que uma conversa direta ficou só para leitura (descoberto pelo Chat ao abrir a conversa
 * ou quando o envio é recusado). A lista de conversas e o botão "Ligar" ficam sabendo sem recarregar.
 */
const target = new EventTarget();

export function announceDmClosed(dmId: number) {
  target.dispatchEvent(new CustomEvent<number>("closed", { detail: dmId }));
}

export function onDmClosed(fn: (dmId: number) => void): () => void {
  const handler = (e: Event) => fn((e as CustomEvent<number>).detail);
  target.addEventListener("closed", handler);
  return () => target.removeEventListener("closed", handler);
}
