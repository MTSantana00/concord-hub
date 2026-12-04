import { useEffect, useState } from "react";
import { AuthForm } from "./AuthForm";
import { ChooseNickname, clearOAuthParams, readOAuthFlash, type OAuthFlash } from "./oauthClient";
import { ForcePasswordChange } from "./Account";
import { NotifyOnboarding } from "./NotifyOnboarding";
import { VerifyEmailGate } from "./EmailAuth";
import { AuthProvider, useAuth } from "./AuthContext";
import { ProfilesProvider } from "./profiles";
import { NotifyProvider } from "./Notifications";
import { SocketProvider } from "./socket";
import { Workspace } from "./Workspace";
import { InviteAccept, InviteBanner, useInvitePreview } from "./InvitePreview";

/** Pega o código de /convite/<código>; null se o endereço não for de convite. */
function inviteFromPath(pathname: string): string | null {
  const m = /^\/convite\/([A-Za-z0-9_-]+)\/?$/.exec(pathname);
  return m ? m[1] : null;
}

function Shell() {
  const { user, loading, onboarding } = useAuth();
  // Lido uma vez: depois do login o endereço ainda tem o convite, e o Workspace o consome
  const [inviteCode] = useState(() => inviteFromPath(window.location.pathname));
  // Prévia do convite (quem convidou, para qual servidor); já logado, a pessoa confirma antes de entrar
  const inviteCheck = useInvitePreview(inviteCode, user?.id ?? null);
  const [inviteDecision, setInviteDecision] = useState<"accept" | "decline" | null>(null);
  // O que o login com Google/GitHub deixou na barra de endereço (erro, sucesso ou "escolha o apelido"); lido uma vez
  const [flash, setFlash] = useState<OAuthFlash | null>(() => readOAuthFlash());
  useEffect(() => clearOAuthParams(), []);
  // O aviso de sucesso some sozinho; erros ficam até a pessoa fechar
  useEffect(() => {
    if (flash?.kind !== "ok") return;
    const t = setTimeout(() => setFlash(null), 6000);
    return () => clearTimeout(t);
  }, [flash]);

  if (loading) return <main className="center"><p className="muted">Carregando...</p></main>;
  if (!user && flash?.kind === "apelido") {
    return (
      <main className="center">
        <div className="stack">
          <ChooseNickname />
        </div>
      </main>
    );
  }
  if (!user) {
    return (
      <main className="center">
        <div className="stack">
          {inviteCode && <InviteBanner check={inviteCheck} />}
          <AuthForm inviteCode={inviteCode} notice={flash?.kind === "erro" ? flash.text : null} />
        </div>
      </main>
    );
  }
  if (user.mustChangePassword) return <ForcePasswordChange />;
  if (user.emailPending) return <VerifyEmailGate user={user} />;
  if (onboarding) return <NotifyOnboarding user={user} />; // conta recém-criada: pergunta das notificações
  // Convite válido de um servidor em que a pessoa ainda não está, ou prévia sem resposta (sem rede, limite de consultas,
  // erro): pergunta antes. Já é membro, convite usado (inclusive por ela, no cadastro) ou inválido: segue como antes
  // (o Workspace tenta entrar, o que não faz nada de novo, e mostra o erro).
  if (inviteCode && inviteDecision === null && inviteCheck) {
    if (inviteCheck.kind === "loading") return <main className="center"><p className="muted">Carregando o convite...</p></main>;
    if ((inviteCheck.kind === "valid" && !inviteCheck.info.alreadyMember) || inviteCheck.kind === "unknown") {
      return (
        <main className="center">
          <div className="stack">
            <InviteAccept
              info={inviteCheck.kind === "valid" ? inviteCheck.info : null}
              onAccept={() => setInviteDecision("accept")}
              onDecline={() => {
                window.history.replaceState(null, "", "/");
                setInviteDecision("decline");
              }}
            />
          </div>
        </main>
      );
    }
  }
  return (
    <>
      {flash && flash.kind !== "apelido" && (
        <p role={flash.kind === "erro" ? "alert" : "status"} className={`flash ${flash.kind}`}>
          {flash.text} <button type="button" className="link" onClick={() => setFlash(null)}>Fechar</button>
        </p>
      )}
    <SocketProvider>
      <ProfilesProvider>
        <NotifyProvider>
          <Workspace inviteCode={inviteDecision === "decline" ? null : inviteCode} />
        </NotifyProvider>
      </ProfilesProvider>
    </SocketProvider>
    </>
  );
}

export function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}
