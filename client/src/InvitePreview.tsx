import { useEffect, useState } from "react";
import "./invite.css";

/** O que o servidor diz de um link de convite, antes de entrar (GET /api/invites/:código, funciona sem login). */
export interface InviteInfo {
  server: { name: string; memberCount: number };
  invitedBy: string;
  expiresAt: string | null;
  alreadyMember: boolean;
}

export type InviteCheck =
  | { kind: "loading" }
  | { kind: "valid"; info: InviteInfo }
  /** Usado, vencido, revogado ou inexistente: o servidor manda o motivo pronto para mostrar. */
  | { kind: "invalid"; error: string }
  /** Não deu para conferir (sem rede, limite de consultas, servidor antigo): o app segue como antes. */
  | { kind: "unknown" };

/** Confere o convite; refaz quando muda quem está logado (depois do cadastro a pessoa já pode ser membro). */
export function useInvitePreview(code: string | null, viewerId: number | null): InviteCheck | null {
  const [check, setCheck] = useState<InviteCheck | null>(code ? { kind: "loading" } : null);
  useEffect(() => {
    if (!code) {
      setCheck(null);
      return;
    }
    let cancelled = false;
    setCheck({ kind: "loading" });
    (async () => {
      try {
        const res = await fetch(`/api/invites/${encodeURIComponent(code)}`, { credentials: "same-origin" });
        const data = (await res.json().catch(() => ({}))) as Partial<InviteInfo> & { status?: string; error?: string };
        if (cancelled) return;
        if (res.ok && data.status === "valid" && data.server) {
          setCheck({ kind: "valid", info: { server: data.server, invitedBy: data.invitedBy ?? "", expiresAt: data.expiresAt ?? null, alreadyMember: !!data.alreadyMember } });
        } else if (res.status === 404 || res.status === 410) {
          setCheck({ kind: "invalid", error: data.error ?? "Convite inválido ou expirado" });
        } else {
          setCheck({ kind: "unknown" });
        }
      } catch {
        if (!cancelled) setCheck({ kind: "unknown" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, viewerId]);
  return check;
}

const people = (n: number) => (n === 1 ? "1 pessoa" : `${n.toLocaleString("pt-BR")} pessoas`);
const until = (iso: string) => new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** "Ana te convidou para Os Parças" + quantas pessoas e até quando o convite vale. */
function InviteSummary({ info }: { info: InviteInfo }) {
  return (
    <>
      <p className="invite-title">
        {info.invitedBy ? (
          <>
            <strong>{info.invitedBy}</strong> te convidou para <strong>{info.server.name}</strong>
          </>
        ) : (
          <>
            Você foi convidado para <strong>{info.server.name}</strong>
          </>
        )}
      </p>
      <p className="muted invite-meta">
        {people(info.server.memberCount)}
        {info.expiresAt && <> · o convite vale até {until(info.expiresAt)}</>}
      </p>
    </>
  );
}

/** Na tela de entrar/criar conta: para onde a pessoa foi chamada, ou por que o link não vale mais. */
export function InviteBanner({ check }: { check: InviteCheck | null }) {
  if (!check) return null;
  if (check.kind === "valid") {
    return (
      <section className="invite-card" aria-label="Convite">
        <InviteSummary info={check.info} />
        <p className="invite-hint">Entre ou crie uma conta para aceitar.</p>
      </section>
    );
  }
  if (check.kind === "invalid") {
    return (
      <section className="invite-card invalid" aria-label="Convite">
        <p role="alert" className="error">{check.error}</p>
        <p className="muted invite-hint">Se você já tem conta, pode entrar normalmente.</p>
      </section>
    );
  }
  return <p className="invite-note">Você foi convidado! Entre ou crie uma conta para aceitar.</p>;
}

/**
 * Já logado: pergunta antes de entrar no servidor (antes, só abrir o link já colocava a pessoa lá dentro).
 * Sem `info` (a prévia não respondeu: sem rede, limite de consultas, erro), pergunta do mesmo jeito, com texto genérico.
 */
export function InviteAccept({ info, onAccept, onDecline }: { info: InviteInfo | null; onAccept: () => void; onDecline: () => void }) {
  return (
    <section className="card invite-card" aria-label="Convite">
      {info ? (
        <InviteSummary info={info} />
      ) : (
        <>
          <p className="invite-title">Entrar no servidor deste convite?</p>
          <p className="muted invite-meta">Não deu para conferir os detalhes do convite agora.</p>
        </>
      )}
      <div className="row invite-actions">
        <button type="button" onClick={onAccept} autoFocus>{info ? `Entrar em ${info.server.name}` : "Entrar no servidor"}</button>
        <button type="button" className="secondary" onClick={onDecline}>Agora não</button>
      </div>
    </section>
  );
}
