# Concord Hub para iPhone e Android

App nativo feito com [Capacitor](https://capacitorjs.com). Ele abre o site `https://concord-hub.duckdns.org` numa tela própria, sem barra de navegador, igual ao app de computador (`desktop/`). Por isso **toda atualização do site já chega no app**, sem publicar versão nova na loja. Só é preciso publicar de novo quando mudar algo nativo (ícone, permissões, plugins).

## O que o app tem

- Ícone e tela de abertura do Concord (gerados de `assets/` com `npm run icons`).
- Barra de status e de navegação na cor do app (claro/escuro conforme o celular).
- Microfone e câmera pedidos pelo próprio sistema, com textos em português (salas de voz, ligações, mensagens de áudio, fotos).
- iPhone: modo de áudio em segundo plano ligado, para a chamada não cair ao trocar de app.
- Tela "Sem conexão" com botão para tentar de novo (`www/offline.html`).
- Links de outros sites abrem no navegador do celular.

## Ainda não tem (próximas etapas)

- **Notificação com o app fechado.** O push do site (Web Push) não funciona dentro de app nativo. Precisa do Firebase (Android) e do APNs (Apple) mais uma rota nova no servidor. Enquanto isso, o app avisa isso na tela de avisos.
- **Entrar com Google/GitHub.** O Google recusa login dentro de app. No app, só usuário e senha aparecem por enquanto.
- **Chamada viva com a tela apagada no Android por muito tempo.** Precisa de um serviço em primeiro plano (código nativo).

## Gerar o app

Precisa do Node 24.

```bash
cd mobile
npm install
npx cap sync          # copia a configuração para as pastas android/ e ios/
```

### Android (de graça)

Precisa do JDK 21 e do Android SDK (ou do Android Studio).

```bash
npm run android:debug     # APK de teste em android/app/build/outputs/apk/debug/app-debug.apk
```

O APK de teste instala em qualquer Android (ative "instalar apps desconhecidos"). O GitHub Actions também gera esse APK (`.github/workflows/mobile.yml`, aba Actions → "App de celular" → Run workflow).

Para o **Google Play**: crie uma chave de assinatura (guarde-a fora do repositório; perder a chave impede atualizar o app), configure em `android/app/build.gradle` e rode `npm run android:release` (gera `.aab`). A conta de desenvolvedor do Google Play custa US$ 25, uma vez.

### iPhone

Só dá para compilar num Mac com o **Xcode** (App Store, grátis).

```bash
npm run ios:open          # abre o projeto no Xcode
```

No Xcode: escolha o time (conta Apple) em Signing & Capabilities e rode num iPhone ligado por cabo. Com conta Apple grátis o app vale 7 dias no seu iPhone; para TestFlight e App Store é preciso o Apple Developer Program (US$ 99/ano).

Atenção à App Store: a Apple recusa apps que são "só um site" (regra 4.2). O Concord tem voz, vídeo e mensagens de áudio, o que ajuda, mas notificação nativa (push) aumenta bastante a chance de aprovação.

## Testar com o servidor local

Para ver mudanças do site antes de publicar, troque temporariamente em `capacitor.config.json`:
`"url": "http://localhost:5173"`, `"cleartext": true` e `"allowNavigation": ["localhost"]`, rode `npx cap sync android`, instale o APK no emulador e use `adb reverse tcp:5173 tcp:5173`. Use `localhost` (e não `10.0.2.2`): só assim o Android libera o microfone sem HTTPS. Desfaça antes de publicar.
