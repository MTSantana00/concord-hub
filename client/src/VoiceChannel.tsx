import type { Room, VideoTrack } from "livekit-client";
import { onGateLevel, type GateLevel } from "./gateLevel";
import type { createVoiceFx } from "./voiceFx";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { micError } from "./AudioRecorder";
import { assess, describeMeasure, fpsBetween, screenCaptureOptions, screenPublishOptions, type Measure } from "./qualityMeter";
import { Avatar, UserName } from "./profiles";
import { getVoicePrefs, keyLabel, updateVoicePrefs, useVoicePrefs, VOICE_EFFECTS, type VoiceEffect } from "./voicePrefs";
import { useSocket } from "./socket";
import { playCallSound } from "./sounds";
import { useDialog } from "./useDialog";

/** O LiveKit é pesado: só é baixado quando alguém entra numa sala de voz ou chamada. */
type LK = typeof import("livekit-client");

export interface VoiceParticipant {
  userId: number;
  username: string;
}

/**
 * Quem está em cada sala de voz de um servidor, ao vivo, e em qual sala EU estou (`mine`, de qualquer servidor).
 * Entrar e sair passam pelo WebSocket; a lista muda quando o servidor avisa (inclusive para quem entrou).
 */
export function useVoice(serverId: number | null, currentUserId: number | undefined) {
  const { epoch, subscribe, send } = useSocket();
  const [rooms, setRooms] = useState<Record<number, VoiceParticipant[]>>({});
  const [mine, setMine] = useState<{ serverId: number; channelId: number } | null>(null);
  /** Sala em que EU estou, mas por outro aparelho: este só entra se a pessoa pedir ("trocar de aparelho"). */
  const [elsewhere, setElsewhere] = useState<{ serverId: number; channelId: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Sala que ESTE aparelho pediu para entrar (só assim um aviso 'entrei' vira ligação aqui). */
  const asked = useRef<number | null>(null);
  const mineRef = useRef(mine);
  mineRef.current = mine;

  // Ao reconectar o servidor já tirou a gente da sala (a conexão que segurava a vaga caiu)
  useEffect(() => {
    setMine(null);
    setElsewhere(null);
    asked.current = null;
  }, [epoch]);

  // Estado inicial e a cada reconexão
  useEffect(() => {
    setRooms({});
    if (serverId === null) return;
    let cancelled = false;
    api<{ participants: { channelId: number; userId: number; username: string }[] }>(`/api/servers/${serverId}/voice`)
      .then((d) => {
        if (cancelled) return;
        const next: Record<number, VoiceParticipant[]> = {};
        for (const p of d.participants) (next[p.channelId] ??= []).push({ userId: p.userId, username: p.username });
        setRooms(next);
        const me = d.participants.find((p) => p.userId === currentUserId);
        // já estou na sala por outro aparelho: não entra sozinho, pergunta antes
        if (me && asked.current !== me.channelId) setElsewhere({ serverId, channelId: me.channelId });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [serverId, epoch, currentUserId]);

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "voice.joined") {
          if (event.user.id !== currentUserId && mineRef.current?.channelId === event.channelId) playCallSound("peer-join");
          if (event.user.id === currentUserId) {
            if (asked.current === event.channelId) {
              asked.current = null;
              setMine({ serverId: event.serverId, channelId: event.channelId });
              setElsewhere(null);
              playCallSound("join");
            } else {
              setElsewhere({ serverId: event.serverId, channelId: event.channelId });
            }
          }
          if (event.serverId !== serverId) return;
          setRooms((prev) => ({
            ...prev,
            [event.channelId]: [
              ...(prev[event.channelId] ?? []).filter((p) => p.userId !== event.user.id),
              { userId: event.user.id, username: event.user.username },
            ],
          }));
        } else if (event.type === "voice.left") {
          if (event.userId !== currentUserId && mineRef.current?.channelId === event.channelId) playCallSound("peer-leave");
          if (event.userId === currentUserId) {
            setMine((m) => (m?.channelId === event.channelId ? null : m));
            setElsewhere((e) => (e?.channelId === event.channelId ? null : e));
          }
          if (event.serverId !== serverId) return;
          setRooms((prev) => ({ ...prev, [event.channelId]: (prev[event.channelId] ?? []).filter((p) => p.userId !== event.userId) }));
        } else if (event.type === "server.deleted") {
          // o servidor apagado leva junto a sala em que eu estava; o aviso voice.left não chega porque os canais já sumiram
          setMine((m) => (m?.serverId === event.serverId ? null : m));
          setElsewhere((e) => (e?.serverId === event.serverId ? null : e));
          if (event.serverId === serverId) setRooms({});
        } else if (event.type === "voice.moved") {
          // outro aparelho assumiu a minha vaga: aqui a ligação acaba, mas dá para voltar
          if (mineRef.current?.channelId === event.channelId) {
            setElsewhere(mineRef.current);
            setMine(null);
          }
        } else if (event.type === "error") {
          setError(event.error);
        }
      }),
    [subscribe, serverId, currentUserId],
  );

  const join = useCallback(
    (channelId: number) => {
      setError(null);
      asked.current = channelId;
      if (!send({ type: "voice.join", channelId })) {
        asked.current = null;
        setError("Sem conexão com o servidor. Tente de novo em instantes.");
      }
    },
    [send],
  );
  const leave = useCallback(() => {
    setError(null);
    send({ type: "voice.leave" });
    playCallSound("leave");
  }, [send]);
  /** Puxa a ligação que estava em outro aparelho para este. */
  const takeOver = useCallback(() => {
    if (!elsewhere) return;
    setError(null);
    if (!send({ type: "voice.join", channelId: elsewhere.channelId })) {
      setError("Sem conexão com o servidor. Tente de novo em instantes.");
      return;
    }
    // na mesma sala o servidor não manda aviso de entrada: este aparelho assume direto
    setMine(elsewhere);
    setElsewhere(null);
    playCallSound("join");
  }, [send, elsewhere]);

  return { rooms, mine, elsewhere, myRoomId: mine?.channelId ?? null, join, leave, takeOver, error };
}

export interface CallState {
  status: "idle" | "connecting" | "connected" | "error";
  /** Microfone desligado (por escolha ou porque a permissão foi negada). */
  muted: boolean;
  message: string | null;
  /** O navegador bloqueou o som até o usuário clicar. */
  needsAudio: boolean;
  /** Ensurdecido: não ouve ninguém (e o microfone fica desligado). */
  deafened: boolean;
}

/** Um quadro de vídeo (câmera ou tela) de alguém na sala. */
export interface VideoEntry {
  userId: number;
  local: boolean;
  source: "camera" | "screen";
  track: VideoTrack;
}

/** Mensagem para cada motivo de a tela não ser compartilhada. */
function screenError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "AbortError") {
    return "O compartilhamento de tela foi cancelado ou a permissão foi negada.";
  }
  if (name === "NotFoundError") return "Nenhuma tela ou janela disponível para compartilhar.";
  if (name === "NotReadableError") return "Não foi possível capturar a tela escolhida.";
  if (name === "TypeError" || name === "NotSupportedError") return "Este navegador não permite compartilhar a tela.";
  return "Não foi possível compartilhar a tela.";
}

const MEASURE_EVERY_MS = 1000;

/** Mensagem clara para cada motivo de a câmera não abrir. */
function cameraError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Permissão da câmera negada. Libere a câmera nas configurações do site e tente de novo.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "Nenhuma câmera encontrada neste dispositivo.";
  if (name === "NotReadableError") return "A câmera está em uso por outro programa.";
  return "Não foi possível abrir a câmera.";
}

/** Situação do filtro forte de ruído: ligado, desligado ou sem conseguir ligar (com o motivo, para a pessoa poder me contar). */
export type NoiseStatus = { kind: "on" | "off" | "unavailable" | "waiting"; message?: string; engine?: NoiseEngine };
type FaixaMic = { setProcessor?: (p: unknown) => Promise<void>; stopProcessor?: () => Promise<void>; getProcessor?: () => unknown };
/** Qual filtro está ligado na faixa: o completo (DeepFilterNet) ou o leve (enquanto baixa, ou em aparelho lento). */
type NoiseEngine = "deepfilter" | "leve";
const engineOf = (track: FaixaMic): NoiseEngine | undefined => (track.getProcessor?.() as { engine?: NoiseEngine } | undefined)?.engine;

/** Liga ou desliga o filtro forte de ruído (DeepFilterNet3) na faixa do microfone. Se o aparelho não suportar, a voz segue com o filtro do navegador. */
async function syncNoiseFilter(track: FaixaMic | undefined, on: boolean): Promise<NoiseStatus> {
  if (!track) return { kind: on ? "waiting" : "off" };
  if (!track.setProcessor) return { kind: on ? "unavailable" : "off", message: on ? "esta versão do navegador não aceita filtros" : undefined };
  try {
    if (on) {
      if (track.getProcessor?.()) return { kind: "on", engine: engineOf(track) };
      const { createNoiseProcessor } = await import("./noiseProcessor");
      await track.setProcessor(createNoiseProcessor());
      return { kind: "on", engine: engineOf(track) };
    }
    await track.stopProcessor?.();
    return { kind: "off" };
  } catch (err) {
    return { kind: "unavailable", message: err instanceof Error ? err.message : String(err) };
  }
}

const IDLE: CallState = { status: "idle", muted: false, message: null, needsAudio: false, deafened: false };

/**
 * Modo de áudio do canal de voz. "musica" (o dono marca no canal) é para instrumento: o filtro de ruído, o portão e o
 * processamento do navegador abafam notas e cortam o fim delas, e o perfil de voz do Opus (mono, bitrate baixo, DTX)
 * achata o som. Vale para todos no canal e não mexe nas preferências de voz da pessoa (que continuam nos outros canais).
 */
export type AudioMode = "voz" | "musica";
/** Modo do canal como veio do servidor (ausente ou desconhecido = voz). */
export const audioModeOf = (c: { audioMode?: string; audio_mode?: string } | undefined | null): AudioMode =>
  (c?.audioMode ?? c?.audio_mode) === "musica" ? "musica" : "voz";
export const MUSIC_NOTICE = "Canal de música: filtros desligados. Use fone para não dar eco.";

/** Captura do microfone: no canal de música, som cru e em estéreo (se o microfone não tiver dois canais, o navegador usa mono). */
export function micCaptureOptions(music: boolean, prefs: { micId: string; noiseSuppression: boolean; echoCancellation: boolean }) {
  const device = prefs.micId ? { deviceId: prefs.micId } : {};
  if (!music) return { ...device, noiseSuppression: prefs.noiseSuppression, echoCancellation: prefs.echoCancellation };
  // channelCount "ideal" e não um número solto: assim o LiveKit só publica em estéreo quando o microfone entrega mesmo 2 canais
  return { ...device, noiseSuppression: false, autoGainControl: false, echoCancellation: false, voiceIsolation: false, channelCount: { ideal: 2 } };
}
/** Publicação do microfone: música em ~128 kbps estéreo, sem DTX (que corta o som "parado", como o fim de uma nota) e com RED. */
export function micPublishOptions(music: boolean, lk: { AudioPresets?: { music?: { maxBitrate: number }; musicHighQualityStereo?: { maxBitrate: number } } }) {
  return music
    ? { audioPreset: lk.AudioPresets?.musicHighQualityStereo ?? { maxBitrate: 128_000 }, dtx: false, red: true }
    : { audioPreset: lk.AudioPresets?.music ?? { maxBitrate: 48_000 }, dtx: true, red: true }; // o padrão do LiveKit
}

/** Quem está digitando em algum campo não deve disparar a tecla de falar. */
function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** Gente na sala (além de mim), para os ajustes de volume. */
export interface Remote {
  userId: number;
  name: string;
}

/**
 * Liga o áudio da sala de voz em que a pessoa está: pega a chave no servidor, conecta no LiveKit,
 * pede o microfone (o navegador pergunta; se negar, continua só ouvindo) e toca o áudio dos outros.
 */
export function useVoiceCall(target: { kind: "channel" | "dm"; id: number } | null, audioMode: AudioMode = "voz") {
  const targetKind = target?.kind ?? null;
  const targetId = target?.id ?? null;
  const music = targetKind === "channel" && audioMode === "musica";
  /** O modo atual do canal (lido na hora de montar o microfone, sem refazer a conexão). */
  const musicRef = useRef(music);
  musicRef.current = music;
  /** Modo com que o microfone atual foi montado (null = ainda não montado nesta sala). */
  const micMode = useRef<boolean | null>(null);
  const lkRef = useRef<LK | null>(null);
  const [state, setState] = useState<CallState>(IDLE);
  const [speaking, setSpeaking] = useState<number[]>([]);
  const [mutedUsers, setMutedUsers] = useState<number[]>([]);
  const [videos, setVideos] = useState<VideoEntry[]>([]);
  /** Quem está transmitindo a tela e eu ainda não escolhi assistir (ids). */
  const [streams, setStreams] = useState<number[]>([]);
  /** Transmissões que escolhi assistir nesta sala. Sem escolher, a tela e o som dela nem são baixados. */
  const watching = useRef(new Set<number>());
  const refreshRef = useRef<() => void>(() => {});
  const [noiseStatus, setNoiseStatus] = useState<NoiseStatus>({ kind: "waiting" });
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraMessage, setCameraMessage] = useState<string | null>(null);
  const [screenOn, setScreenOn] = useState(false);
  const [screenMessage, setScreenMessage] = useState<string | null>(null);
  /** Resolução e fps medidos de cada tela compartilhada, por usuário. */
  const [measures, setMeasures] = useState<Record<number, Measure>>({});
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const room = useRef<Room | null>(null);
  const players = useRef(new Map<unknown, HTMLElement>());
  const audioTracks = useRef(new Map<unknown, number>());
  /** Faixas de som de transmissão de tela (têm volume próprio, separado do da voz). */
  const screenAudio = useRef(new Set<unknown>());
  /** Circuito do efeito de voz de cada faixa que tem efeito ligado. */
  const effects = useRef(new Map<unknown, { effect: VoiceEffect; handle: { setVolume: (v: number) => void; setSilent: (s: boolean) => void; destroy: () => void } | null }>());
  /** Aplica volume e efeito de voz de quem fala nesta faixa (a tela compartilhada tem volume à parte e não leva efeito). */
  const syncVoice = useCallback((track: unknown, uid: number) => {
    if (screenAudio.current.has(track)) return;
    const prefs = getVoicePrefs();
    const volume = (prefs.volumes[String(uid)] ?? 100) / 100;
    const effect = prefs.voiceFx[String(uid)] ?? "none";
    const el = players.current.get(track) as HTMLMediaElement | undefined;
    const t = track as { setVolume?: (n: number) => void; mediaStreamTrack?: MediaStreamTrack };
    if (typeof t.setVolume === "function") t.setVolume(volume);
    else if (el) el.volume = volume;
    const current = effects.current.get(track);
    if (current && current.effect === effect) {
      current.handle?.setVolume(volume);
      return;
    }
    current?.handle?.destroy();
    effects.current.delete(track);
    if (effect === "none" || !t.mediaStreamTrack) {
      if (el) el.muted = deafenedRef.current;
      return;
    }
    const entry: { effect: VoiceEffect; handle: ReturnType<typeof createVoiceFx> | null } = { effect, handle: null };
    effects.current.set(track, entry);
    void import("./voiceFx")
      .then(({ createVoiceFx }) => {
        if (effects.current.get(track) !== entry) return; // trocaram o efeito ou a pessoa saiu enquanto carregava
        const restore = () => {
          effects.current.delete(track);
          if (el) el.muted = deafenedRef.current;
        };
        entry.handle = createVoiceFx(t.mediaStreamTrack!, effect, { volume: (getVoicePrefs().volumes[String(uid)] ?? 100) / 100, silent: deafenedRef.current, speakerId: getVoicePrefs().speakerId, onFail: restore });
        if (el) el.muted = true; // o som agora sai pelo circuito do efeito
      })
      .catch(() => effects.current.delete(track));
  }, []);
  const deafenedRef = useRef(false);
  const micWasOffRef = useRef(false);
  const audioBox = useRef<HTMLDivElement>(null);

  /**
   * O dono marcou ou desmarcou "canal de música" com a chamada aberta: refaz a captura e a publicação do microfone no modo
   * novo sem sair da sala. Quem estava mudo continua mudo (o microfone novo nasce no modo certo quando ligar).
   */
  const remountMicRef = useRef<() => Promise<void>>(async () => {});
  remountMicRef.current = async () => {
    const r = room.current;
    const lk = lkRef.current;
    if (!r || !lk || micMode.current === null) return;
    const want = musicRef.current;
    if (micMode.current === want) return;
    micMode.current = want;
    const prefs = getVoicePrefs();
    // o LiveKit lê estes padrões ao criar e publicar a próxima faixa do microfone (ele mesmo guarda aqui o microfone escolhido)
    const opts = r.options as unknown as { audioCaptureDefaults?: Record<string, unknown>; publishDefaults?: Record<string, unknown> };
    const { channelCount: _stereo, ...base } = opts.audioCaptureDefaults ?? {};
    const deviceId = base.deviceId;
    opts.audioCaptureDefaults = {
      ...base,
      ...(want ? {} : { autoGainControl: true, voiceIsolation: true }), // de volta ao padrão do LiveKit
      ...micCaptureOptions(want, prefs),
      ...(deviceId !== undefined ? { deviceId } : {}),
    };
    opts.publishDefaults = { ...opts.publishDefaults, ...micPublishOptions(want, lk) };
    const lp = r.localParticipant;
    const wasOn = lp.isMicrophoneEnabled;
    try {
      const pub = lp.getTrackPublication(lk.Track.Source.Microphone);
      if (pub?.track) await lp.unpublishTrack(pub.track, true); // para a faixa velha e o filtro que estava nela
      if (room.current !== r) return;
      if (wasOn) await lp.setMicrophoneEnabled(true);
      if (!want && prefs.noiseSuppression) {
        setNoiseStatus(wasOn ? await syncNoiseFilter(lp.getTrackPublication(lk.Track.Source.Microphone)?.audioTrack as FaixaMic | undefined, true) : { kind: "waiting" });
      } else setNoiseStatus({ kind: "off" });
    } catch (err) {
      if (room.current === r) setState((s) => ({ ...s, muted: true, message: micError(err) }));
    }
    // trocou de novo enquanto remontava
    if (room.current === r && musicRef.current !== want) await remountMicRef.current();
  };

  useEffect(() => {
    if (targetKind === null || targetId === null) return;
    let cancelled = false;
    setState({ ...IDLE, status: "connecting" });
    const build = (lk: LK) => {
    const { Room, RoomEvent, Track } = lk;
    const prefs = getVoicePrefs();
    const musicNow = musicRef.current;
    const r = new Room({
      audioCaptureDefaults: micCaptureOptions(musicNow, prefs),
      // canal de voz: publicação padrão do LiveKit, como sempre foi; canal de música: alta qualidade
      ...(musicNow ? { publishDefaults: micPublishOptions(true, lk) } : {}),
      videoCaptureDefaults: prefs.camId ? { deviceId: prefs.camId } : undefined,
      audioOutput: prefs.speakerId ? { deviceId: prefs.speakerId } : undefined,
    });
    room.current = r;
    deafenedRef.current = false;
    micWasOffRef.current = false;

    // O LiveKit chama detach() sozinho ao parar a faixa, então guardamos o elemento para tirá-lo da página
    players.current = new Map();
    audioTracks.current = new Map();
    screenAudio.current = new Set();
    effects.current = new Map();
    watching.current = new Set();
    type Pub = { track?: unknown; isMuted?: boolean; isDesired?: boolean; setSubscribed?: (on: boolean) => void };
    /** Liga ou desliga o recebimento da tela (e do som da tela) de alguém, conforme a escolha de assistir. */
    function syncStream(p: { getTrackPublication: (s: never) => unknown }, uid: number) {
      const want = watching.current.has(uid);
      for (const source of [Track.Source.ScreenShare, Track.Source.ScreenShareAudio]) {
        const pub = p.getTrackPublication(source as never) as Pub | undefined;
        if (pub && pub.isDesired !== want) pub.setSubscribed?.(want);
      }
    }
    function applyVolume(track: unknown, el: HTMLElement, uid: number) {
      const prefs = getVoicePrefs();
      const v = ((screenAudio.current.has(track) ? prefs.streamVolumes : prefs.volumes)[String(uid)] ?? 100) / 100;
      const t = track as { setVolume?: (n: number) => void };
      if (typeof t.setVolume === "function") t.setVolume(v);
      else (el as HTMLMediaElement).volume = v;
    }
    r.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      const fromStream = track.source !== undefined && (track.source === Track.Source.ScreenShare || track.source === Track.Source.ScreenShareAudio);
      if (fromStream && !watching.current.has(Number(participant?.identity))) {
        (pub as Pub | undefined)?.setSubscribed?.(false); // não escolhi assistir: nem toca o som
        refreshMuted();
        return;
      }
      if (track.kind === Track.Kind.Audio) {
        const el = track.attach();
        players.current.set(track, el);
        el.muted = deafenedRef.current;
        const uid = Number(participant?.identity);
        audioTracks.current.set(track, uid);
        if (track.source === Track.Source.ScreenShareAudio) screenAudio.current.add(track); // som da transmissão: volume próprio
        applyVolume(track, el, uid);
        audioBox.current?.appendChild(el);
        syncVoice(track, uid);
      }
      refreshMuted(); // vídeo: o quadro é montado a partir da lista de faixas dos participantes
    });
    r.on(RoomEvent.TrackUnsubscribed, (track) => {
      players.current.get(track)?.remove();
      players.current.delete(track);
      audioTracks.current.delete(track);
      screenAudio.current.delete(track);
      effects.current.get(track)?.handle?.destroy();
      effects.current.delete(track);
      track.detach().forEach((el) => el.remove());
      refreshMuted();
    });
    r.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      if (!cancelled) setState((s) => ({ ...s, needsAudio: !r.canPlaybackAudio }));
    });
    // Quem está com o microfone desligado, e quem está falando (a identidade no LiveKit é o id do usuário)
    const refreshMuted = () => {
      if (cancelled) return;
      const everyone = [r.localParticipant, ...(r.remoteParticipants ? [...r.remoteParticipants.values()] : [])];
      setMutedUsers(everyone.filter((p) => !p.isMicrophoneEnabled).map((p) => Number(p.identity)));
      const others = r.remoteParticipants ? [...r.remoteParticipants.values()] : [];
      setRemotes((prev) => {
        const next = others.map((p) => ({ userId: Number(p.identity), name: p.name || `Pessoa ${p.identity}` }));
        return prev.length === next.length && prev.every((x, i) => x.userId === next[i].userId && x.name === next[i].name) ? prev : next;
      });
      const found: VideoEntry[] = [];
      const offers: number[] = [];
      for (const p of everyone) {
        const local = p === r.localParticipant;
        const uid = Number(p.identity);
        if (!local) {
          const shared = p.getTrackPublication(Track.Source.ScreenShare) as Pub | undefined;
          if (!shared) watching.current.delete(uid); // parou de transmitir: na próxima, escolhe de novo
          syncStream(p as never, uid);
          if (shared && !shared.isMuted && !watching.current.has(uid)) offers.push(uid);
        }
        for (const [source, kind] of [
          [Track.Source.ScreenShare, "screen"],
          [Track.Source.Camera, "camera"],
        ] as const) {
          const pub = p.getTrackPublication(source);
          if (kind === "screen" && !local && !watching.current.has(uid)) continue;
          if (pub?.track && !pub.isMuted) {
            found.push({ userId: Number(p.identity), local: p === r.localParticipant, source: kind, track: pub.track as VideoTrack });
          }
        }
      }
      setVideos((prev) => (prev.length === found.length && prev.every((v, i) => v.track === found[i].track) ? prev : found));
      setStreams((prev) => (prev.length === offers.length && prev.every((id, i) => id === offers[i]) ? prev : offers));
      setCameraOn(r.localParticipant.isCameraEnabled);
      setScreenOn(r.localParticipant.isScreenShareEnabled);
    };
    for (const ev of [
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
      RoomEvent.LocalTrackPublished,
      RoomEvent.LocalTrackUnpublished,
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
    ]) {
      r.on(ev, refreshMuted);
    }
    r.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      if (!cancelled) setSpeaking(speakers.map((p) => Number(p.identity)));
    });
    r.on(RoomEvent.Disconnected, () => {
      if (!cancelled) setState((s) => ({ ...s, status: "error", message: "A conexão de voz caiu." }));
    });
    refreshRef.current = refreshMuted;
    return { r, refreshMuted, musicAtStart: musicNow };
    };

    (async () => {
      try {
        const lk = await import("livekit-client");
        if (cancelled) return;
        lkRef.current = lk;
        micMode.current = null;
        const { r, refreshMuted, musicAtStart } = build(lk);
        const { token, url } = await api<{ token: string; url: string }>("/api/voice/token", "POST", targetKind === "dm" ? { dmId: targetId } : { channelId: targetId });
        await r.connect(url, token);
        if (cancelled) {
          void r.disconnect();
          return;
        }
        setState((s) => ({ ...s, status: "connected", needsAudio: !r.canPlaybackAudio }));
        refreshMuted();
        try {
          await r.localParticipant.setMicrophoneEnabled(true);
          // no canal de música nada de filtro (nem DeepFilterNet, nem GTCRN, nem portão)
          if (getVoicePrefs().noiseSuppression && !musicAtStart) {
            const st = await syncNoiseFilter(r.localParticipant.getTrackPublication(lk.Track.Source.Microphone)?.audioTrack as FaixaMic | undefined, true);
            if (!cancelled) setNoiseStatus(st);
          } else setNoiseStatus({ kind: "off" });
        } catch (err) {
          if (!cancelled) setState((s) => ({ ...s, muted: true, message: micError(err) + " Você continua ouvindo a sala." }));
        }
        if (cancelled) return;
        micMode.current = musicAtStart;
        // o dono trocou o modo do canal enquanto o microfone ligava: remonta já no modo novo
        if (musicRef.current !== musicAtStart) void remountMicRef.current();
      } catch (err) {
        if (!cancelled) {
          setState({ ...IDLE, status: "error", message: err instanceof Error ? err.message : "Não foi possível entrar na voz." });
        }
      }
    })();

    return () => {
      cancelled = true;
      void room.current?.disconnect();
      room.current = null;
      audioBox.current?.replaceChildren();
      for (const fx of effects.current.values()) fx.handle?.destroy();
      effects.current = new Map();
      players.current = new Map();
      audioTracks.current = new Map();
      setRemotes([]);
      setState(IDLE);
      setSpeaking([]);
      setMutedUsers([]);
      setVideos([]);
      setStreams([]);
      watching.current = new Set();
      refreshRef.current = () => {};
      setCameraOn(false);
      setCameraMessage(null);
      setScreenOn(false);
      setScreenMessage(null);
      setMeasures({});
      micMode.current = null;
    };
  }, [targetKind, targetId]);

  // Modo do canal mudou com a chamada aberta (aviso em tempo real do servidor): remonta o microfone
  useEffect(() => {
    if (state.status === "connected") void remountMicRef.current();
  }, [music, state.status]);

  const toggleMute = useCallback(async () => {
    const r = room.current;
    if (!r) return;
    const turningOn = state.muted;
    playCallSound(turningOn ? "unmute" : "mute"); // na hora, ainda dentro do toque
    try {
      await r.localParticipant.setMicrophoneEnabled(turningOn);
      setState((s) => ({ ...s, muted: !turningOn, message: null }));
    } catch (err) {
      setState((s) => ({ ...s, muted: true, message: micError(err) }));
    }
  }, [state.muted]);

  /** Escolher assistir (ou parar de assistir) a tela que alguém está transmitindo. */
  const watchStream = useCallback((userId: number, on: boolean) => {
    if (on) watching.current.add(userId);
    else watching.current.delete(userId);
    refreshRef.current();
  }, []);

  /** Muda o volume de uma pessoa (0 a 100); vale já e fica guardado. */
  const setPersonVolume = useCallback((userId: number, percent: number) => {
    updateVoicePrefs({ volumes: { ...getVoicePrefs().volumes, [String(userId)]: percent } });
    for (const [track, uid] of audioTracks.current) if (uid === userId) syncVoice(track, uid);
  }, [syncVoice]);

  /** Ensurdecer: para de ouvir todos e desliga o microfone; ao voltar, o microfone volta como estava. */
  const toggleDeafen = useCallback(async () => {
    const r = room.current;
    if (!r) return;
    const on = !deafenedRef.current;
    deafenedRef.current = on;
    playCallSound(on ? "deafen" : "undeafen"); // na hora, ainda dentro do toque
    for (const [track, el] of players.current) (el as HTMLMediaElement).muted = on || !!effects.current.get(track)?.handle;
    for (const fx of effects.current.values()) fx.handle?.setSilent(on);
    if (on) micWasOffRef.current = state.muted;
    try {
      if (on) await r.localParticipant.setMicrophoneEnabled(false);
      else if (!micWasOffRef.current) await r.localParticipant.setMicrophoneEnabled(true);
    } catch {
      // sem microfone: só o som foi cortado
    }
    setState((s) => ({ ...s, deafened: on, muted: on ? true : micWasOffRef.current }));
  }, [state.muted]);

  /** Troca de microfone, câmera ou caixa de som no meio da chamada. */
  const switchDevice = useCallback(async (kind: "audioinput" | "videoinput" | "audiooutput", deviceId: string) => {
    updateVoicePrefs(kind === "audioinput" ? { micId: deviceId } : kind === "videoinput" ? { camId: deviceId } : { speakerId: deviceId });
    try {
      await (room.current as unknown as { switchActiveDevice?: (k: string, id: string) => Promise<unknown> } | null)?.switchActiveDevice?.(kind, deviceId || "default");
    } catch {
      setState((s) => ({ ...s, message: "Não foi possível usar esse dispositivo. Escolha outro." }));
    }
  }, []);

  /** Liga/desliga supressão de ruído ou eco no meio da chamada, sem sair da sala e sem calar o microfone. */
  const setAudioProcessing = useCallback(async (patch: { noiseSuppression?: boolean; echoCancellation?: boolean }) => {
    if (musicRef.current) return; // canal de música: filtros sempre desligados e as preferências de voz ficam como estão
    updateVoicePrefs(patch);
    const p = getVoicePrefs();
    type Faixa = { mediaStreamTrack?: { applyConstraints?: (c: object) => Promise<void> }; restartTrack?: (o: object) => Promise<void> };
    type Participante = { isMicrophoneEnabled?: boolean; setMicrophoneEnabled?: (on: boolean) => Promise<unknown>; getTrackPublication?: (s: string) => { audioTrack?: Faixa } | undefined };
    const lp = (room.current as unknown as { localParticipant?: Participante } | null)?.localParticipant;
    const faixa = lp?.getTrackPublication?.("microphone")?.audioTrack;
    if (!lp || !faixa) {
      if ("noiseSuppression" in patch) setNoiseStatus(p.noiseSuppression ? { kind: "waiting" } : { kind: "off" });
      return; // microfone fechado: o ajuste fica salvo e vale quando ele abrir
    }
    if ("noiseSuppression" in patch) {
      setNoiseStatus(await syncNoiseFilter(faixa as FaixaMic, p.noiseSuppression));
      if (!("echoCancellation" in patch)) return;
    }
    const aberto = lp.isMicrophoneEnabled !== false;
    const ajuste = { noiseSuppression: p.noiseSuppression, echoCancellation: p.echoCancellation };
    try {
      // o jeito suave: muda a faixa que já está em uso, sem reiniciá-la (reiniciar pode deixar o microfone mudo)
      if (!faixa.mediaStreamTrack?.applyConstraints) throw new Error("sem applyConstraints");
      await faixa.mediaStreamTrack.applyConstraints(ajuste);
    } catch {
      try {
        await faixa.restartTrack?.({ ...ajuste, ...(p.micId ? { deviceId: p.micId } : {}) });
        if (aberto) await lp.setMicrophoneEnabled?.(true); // quem estava falando continua falando
      } catch {
        // o ajuste fica salvo e vale na próxima vez que o microfone ligar
      }
    }
  }, []);

  /** Liga ou desliga a câmera (só por clique; o navegador pede a permissão na primeira vez). */
  const toggleCamera = useCallback(async () => {
    const r = room.current;
    if (!r) return;
    setCameraMessage(null);
    try {
      await r.localParticipant.setCameraEnabled(!cameraOn);
      setCameraOn(!cameraOn);
      playCallSound(cameraOn ? "camera-off" : "camera-on");
    } catch (err) {
      setCameraMessage(cameraError(err));
    }
  }, [cameraOn]);

  /** Compartilha ou para de compartilhar a tela. O navegador mostra o seletor e só começa se a pessoa permitir. */
  const toggleScreen = useCallback(async () => {
    const r = room.current;
    if (!r) return;
    setScreenMessage(null);
    try {
      if (screenOn) await r.localParticipant.setScreenShareEnabled(false);
      else {
        const fps = getVoicePrefs().screenFps;
        await r.localParticipant.setScreenShareEnabled(true, screenCaptureOptions(fps), screenPublishOptions(fps));
      }
      setScreenOn(!screenOn);
      playCallSound(screenOn ? "screen-off" : "screen-on");
    } catch (err) {
      setScreenMessage(screenError(err));
    }
  }, [screenOn]);

  // Medidor: a cada segundo lê a resolução e os fps REAIS de cada tela (enviada por mim ou recebida)
  const screens = videos.filter((v) => v.source === "screen");
  useEffect(() => {
    if (screens.length === 0) {
      setMeasures((m) => (Object.keys(m).length === 0 ? m : {}));
      return;
    }
    let stopped = false;
    const previous = new Map<number, { frames: number; at: number }>();
    async function measure() {
      const next: Record<number, Measure> = {};
      for (const v of screens) {
        try {
          if (v.local) {
            const layers = await (v.track as unknown as { getSenderStats(): Promise<{ frameWidth: number; frameHeight: number; framesPerSecond: number; qualityLimitationReason?: string }[]> }).getSenderStats();
            const best = layers.filter(Boolean).sort((a, b) => b.frameHeight - a.frameHeight)[0];
            if (best?.frameWidth) {
              next[v.userId] = {
                width: best.frameWidth,
                height: best.frameHeight,
                fps: Math.round(best.framesPerSecond ?? 0),
                limit: best.qualityLimitationReason && best.qualityLimitationReason !== "none" ? best.qualityLimitationReason : undefined,
              };
            }
          } else {
            const st = await (v.track as unknown as { getReceiverStats(): Promise<{ frameWidth?: number; frameHeight?: number; framesDecoded: number } | undefined> }).getReceiverStats();
            if (st?.frameWidth && st.frameHeight) {
              const now = { frames: st.framesDecoded, at: Date.now() };
              next[v.userId] = { width: st.frameWidth, height: st.frameHeight, fps: fpsBetween(previous.get(v.userId), now) };
              previous.set(v.userId, now);
            }
          }
        } catch {
          // sem estatística agora: tenta de novo no próximo ciclo
        }
      }
      if (!stopped) setMeasures(next);
    }
    void measure();
    const timer = setInterval(() => void measure(), MEASURE_EVERY_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos]);

  // Apertar para falar: com a opção ligada o microfone só abre enquanto a tecla está pressionada
  const prefs = useVoicePrefs();
  // Volume e efeito escolhidos no quadro de cada pessoa valem na hora
  useEffect(() => {
    for (const [track, uid] of audioTracks.current) syncVoice(track, uid);
  }, [prefs.volumes, prefs.voiceFx, syncVoice]);
  // O volume da transmissão (slider no quadro da tela) vale na hora para o som que a pessoa está compartilhando
  useEffect(() => {
    for (const [track, uid] of audioTracks.current) {
      if (!screenAudio.current.has(track)) continue;
      const v = (prefs.streamVolumes[String(uid)] ?? 100) / 100;
      const t = track as { setVolume?: (n: number) => void };
      const el = players.current.get(track) as HTMLMediaElement | undefined;
      if (typeof t.setVolume === "function") t.setVolume(v);
      else if (el) el.volume = v;
    }
  }, [prefs.streamVolumes]);
  // Vigia do filtro de ruído: trocar de microfone (fone, USB), reconectar ou o aparelho reiniciar a faixa pode derrubar o filtro
  // sem avisar, e aí o som cru sai para a sala. A cada 2 s confere e, se o filtro sumiu, liga de novo.
  // No canal de música o som cru é o que se quer: o vigia não roda (e não religa o filtro).
  const noiseOn = prefs.noiseSuppression && !music;
  useEffect(() => {
    if (state.status !== "connected" || !noiseOn) return;
    let failures = 0;
    const timer = setInterval(() => {
      if (musicRef.current || micMode.current === true) return; // o modo virou música e a remontagem ainda não terminou
      const lp = room.current?.localParticipant as unknown as { getTrackPublication?: (s: string) => { audioTrack?: FaixaMic } | undefined } | undefined;
      const track = lp?.getTrackPublication?.("microphone")?.audioTrack;
      if (!track?.setProcessor) return;
      if (track.getProcessor?.()) {
        failures = 0;
        // o filtro completo termina de baixar depois de ligar o leve: o aviso acompanha a troca
        const engine = engineOf(track);
        setNoiseStatus((st) => (st.kind === "on" && st.engine === engine ? st : { kind: "on", engine }));
        return;
      }
      if (failures >= 3 && failures % 5 !== 0) {
        failures++; // não insiste a cada 2 s se o aparelho não consegue: tenta de novo de tempos em tempos
        return;
      }
      void syncNoiseFilter(track, true).then((st) => {
        failures = st.kind === "on" ? 0 : failures + 1;
        setNoiseStatus(st);
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [state.status, noiseOn]);
  const pttActive = prefs.pushToTalk && state.status === "connected";
  useEffect(() => {
    if (!pttActive) return;
    const setMic = (on: boolean) => {
      if (deafenedRef.current && on) return;
      void room.current?.localParticipant.setMicrophoneEnabled(on).catch(() => {});
      setState((s) => ({ ...s, muted: !on }));
    };
    setMic(false);
    const down = (e: KeyboardEvent) => {
      if (e.code === prefs.pttKey && !e.repeat && !isTyping(e.target)) setMic(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === prefs.pttKey) setMic(false);
    };
    const release = () => setMic(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", release);
      setMic(true); // desligou a opção: volta a falar livremente
    };
  }, [pttActive, prefs.pttKey]);

  const enableAudio = useCallback(async () => {
    await room.current?.startAudio();
    setState((s) => ({ ...s, needsAudio: false }));
  }, []);

  return { ...state, music, remotes, setPersonVolume, toggleDeafen, switchDevice, setAudioProcessing, noiseStatus, speaking, mutedUsers, videos, streams, watchStream, cameraOn, cameraMessage, toggleCamera, screenOn, screenMessage, toggleScreen, measures, toggleMute, enableAudio, audioBox };
}

/** Lista de quem está na sala (abaixo do nome do canal). */
export function VoiceParticipants({
  participants,
  speaking = [],
  muted = [],
  action,
  variant = "list",
}: {
  /** "cards": fotos grandes (tela da sala); "list": lista compacta (lateral). */
  variant?: "list" | "cards";
  /** Botão extra ao lado de cada pessoa (ex.: tirar da sala). */
  action?: (p: VoiceParticipant) => ReactNode;
  participants: VoiceParticipant[];
  /** Quem está falando agora e quem está mutado (só se sabe isso na sala em que estou). */
  speaking?: number[];
  muted?: number[];
}) {
  if (participants.length === 0) return null;
  return (
    <ul className={`voice-participants${variant === "cards" ? " voice-cards" : ""}`} aria-label="Na sala de voz">
      {participants.map((p) => (
        <li key={p.userId} className={speaking.includes(p.userId) ? "speaking" : undefined}>
          <span className="voice-avatar">
            <Avatar id={p.userId} username={p.username} size={variant === "cards" ? 84 : 20} />
            {variant === "cards" && muted.includes(p.userId) && <span className="voice-mic-off" role="img" aria-label="microfone desligado" title="Microfone desligado">🔇</span>}
          </span>
          <span className="voice-name"><UserName id={p.userId} username={p.username} /></span>
          {variant === "list" && muted.includes(p.userId) && <span role="img" aria-label="microfone desligado" title="Microfone desligado"> 🔇</span>}
          {speaking.includes(p.userId) && <span className="sr-only"> (falando)</span>}
          {action?.(p)}
        </li>
      ))}
    </ul>
  );
}

/** Lista os microfones, câmeras e caixas de som do aparelho (os nomes só aparecem depois da permissão). */
function useDevices() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const md = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    let alive = true;
    const load = () =>
      md
        .enumerateDevices()
        .then((d) => alive && setDevices(d))
        .catch(() => {});
    void load();
    md.addEventListener?.("devicechange", load);
    return () => {
      alive = false;
      md.removeEventListener?.("devicechange", load);
    };
  }, []);
  return devices;
}

/** Ajustes de voz: dispositivos, apertar para falar e volume de cada pessoa. */
/** Sensibilidade do portão de voz e medidor ao vivo: quem tem microfone muito sensível (condensador) ajusta aqui até o teclado não passar. */
function GateControls() {
  const prefs = useVoicePrefs();
  const [level, setLevel] = useState<(GateLevel & { at: number }) | null>(null);
  useEffect(() => onGateLevel((l) => setLevel({ ...l, at: Date.now() })), []);
  const live = level && Date.now() - level.at < 2000 ? level : null;
  const pct = (db: number) => `${Math.max(0, Math.min(100, ((db + 80) / 80) * 100))}%`;
  const threshold = prefs.gateAuto ? live?.threshold : prefs.gateDb;
  return (
    <div className="gate-controls">
      <label className="check">
        <input type="checkbox" checked={prefs.gateAuto} onChange={(e) => updateVoicePrefs({ gateAuto: e.target.checked })} />
        Sensibilidade automática (aprende o ruído do seu quarto e o volume da sua voz)
      </label>
      {!prefs.gateAuto && (
        <label className="voice-volume">
          <span>Só passa som acima de {prefs.gateDb} dB</span>
          <input type="range" min={-70} max={-20} step={1} aria-label="Limite do portão de voz" value={prefs.gateDb} onChange={(e) => updateVoicePrefs({ gateDb: Number(e.target.value) })} />
        </label>
      )}
      <div className="level-meter" role="img" aria-label={live ? `Volume do microfone ${Math.round(live.db)} dB, ${live.open ? "portão aberto" : "portão fechado"}` : "Medidor do microfone: abre quando o microfone estiver aberto ou em teste"}>
        <div className={`level-fill${live?.open ? " open" : ""}`} style={{ width: live ? pct(live.db) : "0%" }} />
        {threshold !== undefined && <div className="level-thr" style={{ left: pct(threshold) }} />}
      </div>
      <p className="muted">{live ? (live.open ? "Portão aberto: sua voz está saindo." : "Portão fechado: nada está saindo.") : "O medidor aparece com o microfone aberto na chamada ou no teste abaixo."}</p>
    </div>
  );
}

/** Ouvir o próprio microfone com e sem o filtro, para ouvir a diferença (use fones, senão dá eco). */
function MicTester() {
  const [mode, setMode] = useState<"off" | "raw" | "filtered">("off");
  const [error, setError] = useState<string | null>(null);
  const current = useRef<{ stop: () => void } | null>(null);
  useEffect(() => () => current.current?.stop(), []);
  async function toggle(next: "raw" | "filtered") {
    current.current?.stop();
    current.current = null;
    setError(null);
    if (mode === next) {
      setMode("off");
      return;
    }
    try {
      const { startMicTest } = await import("./micTest");
      current.current = await startMicTest(next === "filtered");
      setMode(next);
    } catch (err) {
      setMode("off");
      setError(err instanceof Error ? err.message : "Não foi possível testar o microfone.");
    }
  }
  return (
    <div className="mic-test">
      <strong>Testar o microfone</strong>
      <p className="muted">Use fones de ouvido (senão dá eco). Digite e clique perto do microfone e compare.</p>
      <div className="mic-test-buttons">
        <button type="button" className="small secondary" aria-pressed={mode === "raw"} onClick={() => void toggle("raw")}>
          {mode === "raw" ? "Parar" : "Ouvir sem o filtro"}
        </button>
        <button type="button" className="small secondary" aria-pressed={mode === "filtered"} onClick={() => void toggle("filtered")}>
          {mode === "filtered" ? "Parar" : "Ouvir com o filtro"}
        </button>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}

function VoiceSettings({ call }: { call: ReturnType<typeof useVoiceCall> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="small secondary voice-settings-trigger" aria-expanded={open} onClick={() => setOpen(true)}>
        ⚙ Ajustes de voz
      </button>
      {open && <VoiceSettingsPanel call={call} onClose={() => setOpen(false)} />}
    </>
  );
}

function VoiceSettingsPanel({ call, onClose }: { call: ReturnType<typeof useVoiceCall>; onClose: () => void }) {
  const prefs = useVoicePrefs();
  const devices = useDevices();
  const [capturing, setCapturing] = useState(false);
  const dialog = useDialog(onClose);
  const canPickSpeaker = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

  useEffect(() => {
    if (!capturing) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      if (e.code !== "Escape") updateVoicePrefs({ pttKey: e.code });
      setCapturing(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [capturing]);

  const select = (label: string, kind: "audioinput" | "videoinput" | "audiooutput", value: string) => {
    const list = devices.filter((d) => d.kind === kind);
    return (
      <label className="voice-select">
        {label}
        <select value={list.some((d) => d.deviceId === value) ? value : ""} onChange={(e) => void call.switchDevice(kind, e.target.value)}>
          <option value="">Padrão do sistema</option>
          {list.map((d, i) => (
            <option key={d.deviceId || i} value={d.deviceId}>
              {d.label || `${label} ${i + 1}`}
            </option>
          ))}
        </select>
      </label>
    );
  };

  return (
    <div className="modal-backdrop voice-settings-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal voice-settings-modal" role="dialog" aria-modal="true" aria-label="Ajustes de voz" {...dialog}>
        <header className="modal-head">
          <div>
            <h2>Ajustes de voz</h2>
            <p className="muted">Dispositivos e som desta chamada.</p>
          </div>
          <button type="button" className="small secondary" onClick={onClose}>Fechar</button>
        </header>
        <section className="voice-settings-group" aria-label="Dispositivos">
          <h3>Dispositivos</h3>
          {select("Microfone", "audioinput", prefs.micId)}
          {select("Câmera", "videoinput", prefs.camId)}
          {canPickSpeaker && select("Saída de áudio", "audiooutput", prefs.speakerId)}
        </section>
        <section className="voice-settings-group" aria-label="Som">
          <h3>Som</h3>
          {call.music && (
            <p id="voice-music-notice" className="noise-status music">
              <span aria-hidden="true">🎵 </span>
              {MUSIC_NOTICE}
            </p>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={call.music ? false : prefs.noiseSuppression}
              disabled={call.music}
              aria-describedby={call.music ? "voice-music-notice" : undefined}
              onChange={(e) => void call.setAudioProcessing({ noiseSuppression: e.target.checked })}
            />
            <span>Supressão de ruído do microfone</span>
          </label>
          {prefs.noiseSuppression && !call.music && (
            <p className={`noise-status ${call.noiseStatus.kind}`} aria-live="polite">
              {call.noiseStatus.kind === "on" && (call.noiseStatus.engine === "leve"
                ? "Filtro forte de ruído: ativo, no modo leve (o completo ainda está baixando ou este aparelho é lento para ele)."
                : "Filtro forte de ruído: ativo. Só a sua voz sai para a sala.")}
              {call.noiseStatus.kind === "waiting" && "Filtro forte de ruído: liga quando o microfone abrir."}
              {call.noiseStatus.kind === "unavailable" && `Filtro forte de ruído: não conseguiu ligar neste aparelho${call.noiseStatus.message ? ` (${call.noiseStatus.message})` : ""}. Está valendo só o filtro do navegador.`}
            </p>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={call.music ? false : prefs.echoCancellation}
              disabled={call.music}
              aria-describedby={call.music ? "voice-music-notice" : undefined}
              onChange={(e) => void call.setAudioProcessing({ echoCancellation: e.target.checked })}
            />
            <span>Cancelamento de eco</span>
          </label>
        </section>
        <details className="voice-advanced">
          <summary>Teste, sensibilidade e atalhos</summary>
          {prefs.noiseSuppression && !call.music && <GateControls />}
          <MicTester />
          <label className="check">
            <input type="checkbox" checked={prefs.pushToTalk} onChange={(e) => updateVoicePrefs({ pushToTalk: e.target.checked })} />
            <span>Falar só segurando uma tecla</span>
          </label>
          {prefs.pushToTalk && (
            <button type="button" className="small secondary" onClick={() => setCapturing(true)}>
              {capturing ? "Aperte a nova tecla (Esc cancela)" : `Tecla de falar: ${keyLabel(prefs.pttKey)} (trocar)`}
            </button>
          )}
          <label className="voice-select">
            Fluidez da minha transmissão de tela
            <select value={prefs.screenFps} onChange={(e) => updateVoicePrefs({ screenFps: Number(e.target.value) as 30 | 60 | 120 | 240 })}>
              <option value={30}>30 fps: o mais leve</option>
              <option value={60}>60 fps: recomendado</option>
              <option value={120}>120 fps: precisa de PC e internet fortes</option>
              <option value={240}>240 fps: experimental (nos testes entregou menos quadros)</option>
            </select>
          </label>
          <p className="muted voice-hint">Vale na próxima vez que você compartilhar. A tela nunca passa dos Hz do seu monitor.</p>
        </details>
        {call.remotes.length > 0 && (
          <section className="voice-settings-group" aria-label="Volume das pessoas">
            <h3>Volume das pessoas</h3>
            {call.remotes.map((p) => (
              <label key={p.userId} className="voice-volume">
                <span>{p.name}</span>
                <input type="range" min={0} max={100} aria-label={`Volume de ${p.name}`} value={prefs.volumes[String(p.userId)] ?? 100} onChange={(e) => call.setPersonVolume(p.userId, Number(e.target.value))} />
              </label>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}

/** Botão quadrado só com ícone (o nome fica no aria-label e na dica); `off` risca o ícone, `on` acende. */
function ControlButton({
  label,
  children,
  on,
  off,
  danger,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  children: ReactNode;
  on?: boolean;
  off?: boolean;
  danger?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`ctl${on ? " on" : ""}${off ? " off" : ""}${danger ? " danger" : ""}`}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
        {off && <path d="M4 4l16 16" />}
      </svg>
    </button>
  );
}

/** Aviso quando a minha voz está em outro aparelho: este só assume se a pessoa pedir. */
export function VoiceHandoff({ roomName, onTake, onDismiss }: { roomName: string; onTake: () => void; onDismiss: () => void }) {
  return (
    <div className="voice-handoff" role="alertdialog" aria-label="Trocar de aparelho">
      <p>Você já está em 🔊 {roomName} em outro aparelho. Deseja trocar de aparelho?</p>
      <div className="row">
        <button type="button" className="small" onClick={onTake}>Trocar para este</button>
        <button type="button" className="small secondary" onClick={onDismiss}>Agora não</button>
      </div>
    </div>
  );
}

/** Barra fixa na lateral enquanto a pessoa está numa sala: estado da ligação, mutar e sair. */
export function VoiceBar({
  title,
  call,
  idle,
  onLeave,
}: {
  title: string;
  call: ReturnType<typeof useVoiceCall>;
  /** Aviso de saída por inatividade (só em sala de voz). */
  idle?: { secondsLeft: number | null; keepGoing: () => void };
  onLeave: () => void;
}) {
  const status =
    call.status === "connecting" ? "Conectando..." : call.status === "connected" ? "Voz conectada" : "Sem conexão de voz";
  const ready = call.status === "connected";
  return (
    <div className="voice-bar" role="group" aria-label="Chamada de voz">
      <div className="voice-bar-title">{title}</div>
      <div className="muted voice-bar-status">{status}</div>
      <div className="voice-controls">
        <ControlButton label={call.muted ? "Ativar microfone" : "Mutar"} off={call.muted} disabled={!ready} onClick={() => void call.toggleMute()}>
          <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z M6 11a6 6 0 0 0 12 0 M12 17v4" />
        </ControlButton>
        <ControlButton label={call.deafened ? "Voltar a ouvir" : "Ensurdecer"} off={call.deafened} pressed={call.deafened} disabled={!ready} onClick={() => void call.toggleDeafen()}>
          <path d="M4 14v-2a8 8 0 0 1 16 0v2 M4 14h3v5H5a1 1 0 0 1-1-1v-4Z M20 14h-3v5h2a1 1 0 0 0 1-1v-4Z" />
        </ControlButton>
        <ControlButton label={call.cameraOn ? "Desligar câmera" : "Ligar câmera"} on={call.cameraOn} disabled={!ready} onClick={() => void call.toggleCamera()}>
          <path d="M3 7h11a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z M15 11l6-3v8l-6-3" />
        </ControlButton>
        <ControlButton label={call.screenOn ? "Parar de compartilhar" : "Compartilhar tela"} on={call.screenOn} disabled={!ready} onClick={() => void call.toggleScreen()}>
          <path d="M3 5h18a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z M8 21h8 M12 17v4" />
        </ControlButton>
        <ControlButton label="Desconectar" danger onClick={onLeave}>
          <path d="M3 12c5-5 13-5 18 0l-3 3-3-2v-2a9 9 0 0 0-6 0v2l-3 2-3-3Z" />
        </ControlButton>
      </div>
      {call.needsAudio && (
        <button type="button" className="small" onClick={() => void call.enableAudio()}>Ativar o som da sala</button>
      )}
      {idle?.secondsLeft != null && (
        <div role="alert" className="idle-warning">
          <span>Sala parada: você sai em {idle.secondsLeft}s para poupar os minutos gratuitos.</span>
          <button type="button" className="small" onClick={idle.keepGoing}>Continuar na sala</button>
        </div>
      )}
      {call.status === "connected" && <VoiceSettings call={call} />}
      {call.message && <p role="alert" className="error">{call.message}</p>}
      {call.cameraMessage && <p role="alert" className="error">{call.cameraMessage}</p>}
      {call.screenMessage && <p role="alert" className="error">{call.screenMessage}</p>}
    </div>
  );
}

/** Um quadro de vídeo: liga a faixa do LiveKit ao elemento <video>. */
function VideoTile({ entry, name, measure, onStopWatching }: { entry: VideoEntry; name: string; measure?: Measure; onStopWatching?: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLElement>(null);
  const [full, setFull] = useState(false);
  /** Em tela cheia a imagem fica limpa; os controles só aparecem enquanto o mouse se mexe (e somem 2,5 s depois). */
  const [awake, setAwake] = useState(false);
  const sleepTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { streamVolumes } = useVoicePrefs();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    entry.track.attach(el);
    return () => {
      entry.track.detach(el);
    };
  }, [entry.track]);
  useEffect(() => {
    const onChange = () => {
      setFull(document.fullscreenElement === box.current);
      setAwake(false);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (sleepTimer.current) clearTimeout(sleepTimer.current);
    };
  }, []);
  function wake() {
    if (!full) return;
    setAwake(true);
    if (sleepTimer.current) clearTimeout(sleepTimer.current);
    sleepTimer.current = setTimeout(() => setAwake(false), 2500);
  }
  const screen = entry.source === "screen";
  const { screenFps } = useVoicePrefs();
  // só quem transmite sabe a meta escolhida; para quem assiste mostramos os números, sem julgar
  const verdict = screen && entry.local && measure ? assess(measure, screenFps) : null;
  const volume = streamVolumes[String(entry.userId)] ?? 100;
  const canFullscreen = typeof document !== "undefined" && (document.fullscreenEnabled || typeof (ref.current as unknown as { webkitEnterFullscreen?: unknown } | null)?.webkitEnterFullscreen === "function");
  function toggleFullscreen() {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
      return;
    }
    const el = box.current;
    const video = ref.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (el?.requestFullscreen) void el.requestFullscreen().catch(() => {});
    else video?.webkitEnterFullscreen?.(); // iPhone: só o <video> abre em tela cheia
  }
  const label = `${screen ? "Tela" : "Câmera"} de ${name}`;
  return (
    <figure ref={box} className={`video-tile${screen ? " screen" : ""}${full ? " is-full" : ""}${full && awake ? " awake" : ""}`} aria-label={label} onMouseMove={wake} onTouchStart={wake} onFocus={wake}>
      <video ref={ref} autoPlay playsInline muted className={entry.local && !screen ? "mirror" : undefined} onDoubleClick={toggleFullscreen} />
      <figcaption>{entry.local ? `${name} (você)` : name}</figcaption>
      {screen && (
        <div className={`quality ${verdict ? (verdict.ok ? "ok" : "low") : ""}`} role="status" aria-label="Qualidade da tela">
          {measure ? describeMeasure(measure) : "Medindo..."}
          {verdict && !verdict.ok && <span className="quality-note">{verdict.note}</span>}
        </div>
      )}
      <div className="tile-controls">
        {screen && !entry.local && (
          <label className="tile-volume">
            <span aria-hidden="true">{volume === 0 ? "🔇" : volume < 50 ? "🔉" : "🔊"}</span>
            <input
              type="range"
              min={0}
              max={100}
              aria-label={`Volume da transmissão de ${name}`}
              value={volume}
              onChange={(e) => updateVoicePrefs({ streamVolumes: { ...getVoicePrefs().streamVolumes, [String(entry.userId)]: Number(e.target.value) } })}
            />
          </label>
        )}
        {screen && !entry.local && onStopWatching && (
          <button
            type="button"
            className="tile-btn text"
            aria-label={`Parar de assistir a tela de ${name}`}
            onClick={() => {
              if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
              onStopWatching();
            }}
          >
            Parar de assistir
          </button>
        )}
        {canFullscreen && (
          <button type="button" className="tile-btn" aria-label={full ? `Sair da tela cheia: ${label}` : `Tela cheia: ${label}`} title={full ? "Sair da tela cheia (Esc)" : "Tela cheia (ou dois cliques no vídeo)"} onClick={toggleFullscreen}>
            {full ? "⤡" : "⛶"}
          </button>
        )}
      </div>
    </figure>
  );
}

/** Escolha de quem assiste: as transmissões disponíveis (`offers`) e como entrar ou sair delas. */
export interface StreamChoice {
  offers: number[];
  watch: (userId: number, on: boolean) => void;
}

/** Grade de câmeras e telas de quem está na sala ou na chamada. */
export function VideoGrid({
  videos,
  measures,
  participants,
  streams,
}: {
  videos: VideoEntry[];
  measures: Record<number, Measure>;
  participants: VoiceParticipant[];
  streams?: StreamChoice;
}) {
  const offers = streams?.offers ?? [];
  if (videos.length === 0 && offers.length === 0) return null;
  const nameOf = (userId: number) => participants.find((p) => p.userId === userId)?.username ?? "Alguém";
  return (
    <div className="video-grid" aria-label="Câmeras">
      {offers.map((userId) => (
        <div key={`offer-${userId}`} className="stream-offer" role="group" aria-label={`Transmissão de ${nameOf(userId)}`}>
          <span aria-hidden="true" className="stream-offer-icon">🖥️</span>
          <p>
            <strong>{nameOf(userId)}</strong> está transmitindo a tela
          </p>
          <button type="button" onClick={() => streams?.watch(userId, true)}>
            Assistir transmissão
          </button>
        </div>
      ))}
      {videos.map((v) => (
        <VideoTile
          key={`${v.userId}-${v.source}`}
          entry={v}
          name={nameOf(v.userId)}
          measure={v.source === "screen" ? measures[v.userId] : undefined}
          onStopWatching={v.source === "screen" && !v.local && streams ? () => streams.watch(v.userId, false) : undefined}
        />
      ))}
    </div>
  );
}

/** No quadro de cada pessoa: o volume dela e um efeito na voz, valendo só para quem escolhe. */
function PersonVoiceControls({ userId, name }: { userId: number; name: string }) {
  const prefs = useVoicePrefs();
  const volume = prefs.volumes[String(userId)] ?? 100;
  const effect = prefs.voiceFx[String(userId)] ?? "none";
  const setVolume = (percent: number) => updateVoicePrefs({ volumes: { ...getVoicePrefs().volumes, [String(userId)]: percent } });
  return (
    <div className="person-voice">
      <div className="person-volume">
        <button type="button" className="person-mute" aria-pressed={volume === 0} aria-label={volume === 0 ? `Voltar a ouvir ${name}` : `Calar ${name} só para mim`} title={volume === 0 ? "Voltar a ouvir" : "Calar só para mim"} onClick={() => setVolume(volume === 0 ? 100 : 0)}>
          {volume === 0 ? "🔇" : volume < 50 ? "🔉" : "🔊"}
        </button>
        <input type="range" min={0} max={100} aria-label={`Volume de ${name} no quadro`} value={volume} onChange={(e) => setVolume(Number(e.target.value))} />
      </div>
      <select
        aria-label={`Efeito na voz de ${name}`}
        value={effect}
        onChange={(e) => {
          const next = { ...getVoicePrefs().voiceFx };
          if (e.target.value === "none") delete next[String(userId)];
          else next[String(userId)] = e.target.value as VoiceEffect;
          updateVoicePrefs({ voiceFx: next });
        }}
      >
        {VOICE_EFFECTS.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Painel de um canal de voz: no lugar do chat de texto. */
export function VoicePanel({
  name,
  participants,
  speaking,
  muted,
  videos = [],
  measures = {},
  streams,
  selfId,
  inRoom,
  error,
  onJoin,
  onLeave,
  onKick,
  music = false,
}: {
  /** Canal de música: ícone de nota e o aviso de usar fone. */
  music?: boolean;
  /** Quem modera pode tirar outras pessoas da sala (devolve false para quem não pode ser tirado). */
  onKick?: { run: (userId: number) => void; allowed: (userId: number) => boolean };
  name: string;
  participants: VoiceParticipant[];
  speaking?: number[];
  muted?: number[];
  videos?: VideoEntry[];
  measures?: Record<number, Measure>;
  streams?: StreamChoice;
  /** Meu id: meu próprio quadro não tem volume nem efeito. */
  selfId?: number;
  inRoom: boolean;
  error: string | null;
  onJoin: () => void;
  onLeave: () => void;
}) {
  return (
    <div className="voice-panel">
      <h2>{music ? "🎵" : "🔊"} {name}</h2>
      {music && <p className="muted voice-music-hint">Canal de música: sem filtro de ruído e com som em alta qualidade. Use fone para não dar eco.</p>}
      <p className="muted">
        {participants.length === 0
          ? "Ninguém na sala ainda."
          : `${participants.length} ${participants.length === 1 ? "pessoa" : "pessoas"} na sala:`}
      </p>
      <VoiceParticipants
        variant="cards"
        participants={participants}
        speaking={speaking}
        muted={muted}
        action={(p) => (
          <>
            {inRoom && selfId !== undefined && p.userId !== selfId && <PersonVoiceControls userId={p.userId} name={p.username} />}
            {onKick?.allowed(p.userId) && (
              <button type="button" className="small danger" aria-label={`Tirar ${p.username} da sala`} onClick={() => onKick.run(p.userId)}>
                Tirar da sala
              </button>
            )}
          </>
        )}
      />
      <VideoGrid videos={videos} measures={measures} participants={participants} streams={streams} />
      {inRoom ? (
        <button type="button" className="danger" onClick={onLeave}>Sair da sala</button>
      ) : (
        <button type="button" onClick={onJoin}>Entrar na sala</button>
      )}
      <p className="muted voice-note">Ao entrar, o navegador pede a permissão do microfone.</p>
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}
