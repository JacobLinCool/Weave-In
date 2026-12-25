import type { AutoReminders } from './auto-reminders';
import { PrivateNoticeHistory, type NoticeActions } from './private-notice-ui';
import type { PrivateNotices } from './private-notices';
import type { TranscriptionStatus } from '@weave-in/transcribe';
import {
  AlertCircle,
  Bot,
  Camera,
  CameraOff,
  Captions,
  Check,
  Copy,
  Headphones,
  Link,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  Paperclip,
  PhoneOff,
  Presentation,
  ScreenShare,
  ScreenShareOff,
  Send,
  Settings,
  Users,
  Volume2,
  WifiOff,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { MAX_CHAT_CHARACTERS, MAX_FILE_BYTES, MAX_PARTICIPANTS, normalizeChatText } from './protocol';
import { Brand, threadText } from './brand';
import { formatBytes, type SharedFile } from './file-share';
import { FileCard } from './file-card';
import { Markdown } from './markdown';
import { compareTime } from './history';
import { LANGUAGE_OPTIONS, MAX_SELECTED_LANGUAGES, type MeetingSettings } from './settings';
import { observeVoiceActivity } from './voice-activity';
import { MeetingTimer } from './meeting-timer';

const CAPTION_LINGER_MS = 6_000;
const CAPTION_MANUAL_RETRY_DELAY_MS = 5_000;
const CAPTION_ANNOUNCEMENT_INTERVAL_MS = 1_000;
const ROOM_RESTORED_MS = 8_000;
const COPY_FEEDBACK_MS = 1_600;
/** One tap resumes every tile whose playback the browser refused. */
const RESUME_PLAYBACK = 'weave-in:resume-playback';

export interface CaptionState {
  text: string;
  final: boolean;
  at: number;
}

interface ChatMessageBase {
  id: string;
  from: string;
  name: string;
  color: string;
  at: string;
  own: boolean;
}

/** A chat entry is either typed text (possibly posted by the sender's agent) or a shared file. */
export type ChatMessage =
  | (ChatMessageBase & { kind: 'text'; text: string; agent: string | null })
  | (ChatMessageBase & { kind: 'file'; fileId: string });

export interface TranscriptLine {
  id: string;
  from: string;
  name: string;
  color: string;
  text: string;
  at: string;
  own: boolean;
  agent?: string;
  agentRole?: 'user' | 'assistant';
  playback?: string;
}

export interface LiveInterim {
  name: string;
  color: string;
  text: string;
}

export interface TranscriptionView {
  status: TranscriptionStatus | 'reconnecting';
  error: { code: string; message: string } | null;
}

export type SidePanelTab = 'chat' | 'transcript' | 'assistant';

export function VideoTile({
  name,
  stream,
  muted,
  cameraOff,
  local = false,
  presentation = false,
  caption = null,
  style,
}: {
  name: string;
  stream: MediaStream | null;
  muted: boolean;
  cameraOff: boolean;
  local?: boolean;
  presentation?: boolean;
  caption?: CaptionState | null;
  style?: CSSProperties;
}): ReactNode {
  const video = useRef<HTMLVideoElement>(null);
  const tile = useRef<HTMLElement>(null);
  useEffect(() => {
    if (video.current) video.current.srcObject = stream;
  }, [stream]);
  // Browsers may hold back sound for someone who is not using their own microphone.
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  useEffect(() => {
    if (local || !stream) return;
    const play = (): void => {
      video.current?.play().then(() => setPlaybackBlocked(false), (cause: unknown) => {
        // Replacing a stream also rejects play(); only a refusal needs the listener's help.
        if (cause instanceof DOMException && cause.name === 'NotAllowedError') setPlaybackBlocked(true);
      });
    };
    play();
    window.addEventListener(RESUME_PLAYBACK, play);
    return () => window.removeEventListener(RESUME_PLAYBACK, play);
  }, [local, stream]);
  useVoiceActivity(presentation ? null : stream, tile);
  const initial = name.trim().charAt(0).toUpperCase() || '?';
  const hidden = cameraOff || !stream;
  return (
    <article
      ref={tile}
      className={`video-tile-shell ${presentation ? 'video-tile-shell--presentation' : ''}`}
      data-testid={local ? 'local-tile' : 'remote-tile'}
      data-local={local ? 'true' : undefined}
      style={style}
    >
      <div className="video-tile">
        <video ref={video} autoPlay playsInline muted={local} hidden={hidden} />
        {hidden && <div className="video-tile__avatar" aria-hidden="true">{initial}</div>}
        {!presentation && <div className="video-tile__shade" />}
        {playbackBlocked && <button className="video-tile__resume" type="button" onClick={() => window.dispatchEvent(new Event(RESUME_PLAYBACK))}>
          <Volume2 size={18} aria-hidden="true" /> Turn on sound
        </button>}
        <CaptionBubble caption={caption} />
        {!presentation && <div className="video-tile__meta">
          <span>{name}{local && name !== 'You' ? ' · You' : ''}</span>
          {muted && <MicOff size={14} aria-label="Microphone muted" />}
        </div>}
      </div>
    </article>
  );
}

/** Hides a final caption once it has lingered, including when its tile is remounted later. */
function useCurrentCaption(caption: CaptionState | null): CaptionState | null {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!caption?.final) return;
    const remaining = caption.at + CAPTION_LINGER_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => refresh((count) => count + 1), remaining + 10);
    return () => window.clearTimeout(timer);
  }, [caption]);
  return isCaptionCurrent(caption) ? caption : null;
}

function isCaptionCurrent(caption: CaptionState | null): boolean {
  return Boolean(caption?.text) && (!caption!.final || Date.now() - caption!.at < CAPTION_LINGER_MS);
}

/** Shared content with its presenter named above it, so nothing covers what is being shown. */
export function PresentationStage({ name, local, stream, caption }: { name: string; local: boolean; stream: MediaStream; caption: ReactNode }): ReactNode {
  const screen = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const update = (): void => setExpanded(document.fullscreenElement === screen.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);
  const expand = (): void => {
    const element = screen.current;
    const video = element?.querySelector('video') as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null | undefined;
    if (document.fullscreenElement) void document.exitFullscreen();
    // iPhone only allows its native player to fill the screen.
    else if (element?.requestFullscreen) void element.requestFullscreen().catch(() => undefined);
    else video?.webkitEnterFullscreen?.();
  };
  return <div className="stage-presentation__screen" ref={screen}>
    <div className="stage-presentation__bar">
      <p>{local ? 'You are presenting' : `${name} is presenting`}</p>
      <button type="button" onClick={expand}>
        {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}{expanded ? 'Exit full screen' : 'Full screen'}
      </button>
    </div>
    <VideoTile name={name} stream={stream} muted={false} cameraOff={false} local={local} presentation />
    {/* Only this element fills the screen, so it carries its own caption line there. */}
    {expanded && caption}
  </div>;
}

/** The latest caption on one line: whenever video tiles cannot show it, and always on phones.
 * Without speech it can carry a caption problem that a phone's header has no room to explain. */
export function StageCaption({ captions, notice, hint = null, grid = false }: {
  captions: Array<{ name: string; color: string; caption: CaptionState }>;
  notice: string | null;
  /** Neutral information shown until the first caption arrives. */
  hint?: string | null;
  grid?: boolean;
}): ReactNode {
  const latest = [...captions].filter(({ caption }) => caption.text).sort((a, b) => b.caption.at - a.caption.at)[0];
  const current = useCurrentCaption(latest?.caption ?? null);
  // The line is reserved anyway: keep the last words, dimmed, until someone speaks again.
  const caption = current ?? (notice ? null : latest?.caption);
  return <div className={`stage-caption${grid ? ' stage-caption--grid' : ''}`}>
    {latest && caption
      ? <p className={!current ? 'is-past' : caption.final ? '' : 'is-interim'} data-testid="stage-caption">
        <strong style={{ color: threadText(latest.color) }}>{latest.name}</strong> {caption.text}
      </p>
      // The header already announces this to assistive technology.
      : notice ? <p className="stage-caption__notice" aria-hidden="true">{notice}</p>
        : hint && <p className="stage-caption__hint">{hint}</p>}
  </div>;
}

function CaptionBubble({ caption: source }: { caption: CaptionState | null }): ReactNode {
  const caption = useCurrentCaption(source);
  if (!caption) return null;
  return (
    <p className={`tile-caption ${caption.final ? '' : 'is-interim'}`} data-testid="tile-caption">
      {caption.text}
    </p>
  );
}

export interface CaptionAnnouncements {
  enqueue(name: string, text: string): void;
}

/** Keep partial words visual and group finalized speech into one polite update per interval. */
export function CaptionAnnouncer({ ref }: { ref: Ref<CaptionAnnouncements> }): ReactNode {
  const queue = useRef<string[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const [batch, setBatch] = useState({ count: 0, text: '' });
  useImperativeHandle(ref, () => ({
    enqueue(name, text) {
      if (!text.trim()) return;
      queue.current.push(`${name}: ${text}`);
      if (timer.current !== undefined) return;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        const text = queue.current.join(' ');
        queue.current = [];
        setBatch(current => ({ count: current.count + 1, text }));
      }, CAPTION_ANNOUNCEMENT_INTERVAL_MS);
    },
  }), []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  return <div className="visually-hidden caption-announcer" aria-live="polite" aria-atomic="true">
    <span key={batch.count}>{batch.text}</span>
  </div>;
}

type CopyResult = 'idle' | 'copied' | 'failed';
const COPY_LABELS: Record<CopyResult, string> = { idle: 'Copy link', copied: 'Link copied', failed: 'Copy failed' };

/** Reports what the clipboard actually did, then returns to the idle label. */
function useCopyFeedback(onCopy: () => Promise<boolean>): [CopyResult, () => void] {
  const [result, setResult] = useState<CopyResult>('idle');
  useEffect(() => {
    if (result === 'idle') return;
    const timer = window.setTimeout(() => setResult('idle'), COPY_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [result]);
  return [result, () => void onCopy().then((succeeded) => setResult(succeeded ? 'copied' : 'failed'))];
}

export function InvitePrompt({ onCopy }: { onCopy(): Promise<boolean> }): ReactNode {
  const [result, copy] = useCopyFeedback(onCopy);
  const label = { idle: 'Copy invite link', copied: 'Invite link copied', failed: 'Copy failed' }[result];
  return <div className="invite-prompt">
    <p>You’re the only one here.</p>
    <button type="button" className="secondary-button" onClick={copy}>
      {result === 'copied' ? <Check size={17} aria-hidden="true" /> : <Link size={17} aria-hidden="true" />}
      {label}
    </button>
    <span className="visually-hidden" role="status">{result === 'idle' ? '' : label}</span>
  </div>;
}

export function RoomHeader({
  roomCode,
  startedAt,
  people,
  transcription,
  captionsEnabled,
  captionPaused,
  listenOnly,
  reconnecting,
  roomRestored,
  onToggleCaptions,
  onRetryCaptions,
  onOpenSettings,
  onCopy,
  onLeave,
}: {
  roomCode: string;
  startedAt: number | null;
  people: number;
  transcription: TranscriptionView;
  captionsEnabled: boolean;
  captionPaused: boolean;
  listenOnly: boolean;
  reconnecting: boolean;
  roomRestored: boolean;
  onToggleCaptions(): void;
  onRetryCaptions(): void;
  onOpenSettings(): void;
  onCopy(): Promise<boolean>;
  onLeave(): void;
}): ReactNode {
  const [copyResult, copy] = useCopyFeedback(onCopy);
  const title = useRef<HTMLHeadingElement>(null);
  const captionToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => title.current?.focus(), []);
  const label = listenOnly ? 'Listening only' : !captionsEnabled ? 'Captions off' :
    captionPaused ? 'Captions paused' : captionStatusLabel(transcription);
  const problem = captionsEnabled && !captionPaused && !listenOnly ? transcription.error : null;
  const connecting = captionsEnabled && !captionPaused && !listenOnly &&
    (transcription.status === 'starting' || transcription.status === 'reconnecting');
  const [connectionSlow, setConnectionSlow] = useState(false);
  const [manualRetryAttempt, setManualRetryAttempt] = useState(0);
  useEffect(() => {
    if (!connecting) {
      setConnectionSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setConnectionSlow(true), CAPTION_MANUAL_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [connecting, manualRetryAttempt]);
  const detail = problem?.message ??
    (connecting && connectionSlow ? 'Caption connection is taking longer than usual.' : null);
  const retainCaptionFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button) captionToggle.current?.focus({ preventScroll: true });
    };
  }, []);
  const [showRestored, setShowRestored] = useState(false);
  useEffect(() => {
    setShowRestored(roomRestored);
    if (!roomRestored) return;
    const timer = window.setTimeout(() => setShowRestored(false), ROOM_RESTORED_MS);
    return () => window.clearTimeout(timer);
  }, [roomRestored]);
  const connection = reconnecting ? 'Room connection interrupted. Reconnecting automatically.' :
    showRestored ? 'Room connection restored.' : 'Room connected';
  return (
    <div className="room-top">
      <header className="room-header">
        <Brand compact />
        <h1 className="room-header__identity" tabIndex={-1} ref={title}>
          <span className="data-label">Room</span>
          <strong className="room-code">{roomCode}</strong>
        </h1>
        <div className="room-header__status">
          {/* Without a microphone there is nothing of this participant's to transcribe, so there is nothing to toggle. */}
          {listenOnly ? <span className="caption-status is-listening" title="You joined without a microphone.">
            <Headphones size={16} aria-hidden="true" />
            <span>{label}</span>
          </span> : <button
            ref={captionToggle}
            className={`caption-status is-${!captionsEnabled ? 'off' : captionPaused ? 'paused' : transcription.status}`}
            type="button"
            aria-label="Captions"
            aria-pressed={captionsEnabled}
            aria-describedby={detail && !reconnecting ? 'caption-control-description caption-problem-detail' : 'caption-control-description'}
            onClick={onToggleCaptions}
          >
            <Captions size={16} aria-hidden="true" />
            <span>{label}</span>
          </button>}
          <span id="caption-control-description" hidden>Transcribe your microphone and share the text with the room.</span>
          <span className="visually-hidden" role="status">{detail ? `${label}. ${detail}` : label}</span>
          <span className="visually-hidden" role="status">{connection}</span>
          {startedAt !== null && <MeetingTimer startedAt={startedAt} />}
          <div className="room-notices">
            <div className="room-notice room-connection-row">
              {reconnecting && <WifiOff size={16} aria-hidden="true" />}
              <span aria-hidden="true" className={`room-connection${reconnecting ? ' is-reconnecting' : showRestored ? ' is-restored' : ''}`}>{connection}</span>
              <span className="room-connection__people">{people} of {MAX_PARTICIPANTS} people</span>
            </div>
            {/* Retrying captions cannot restore the room, so a lost connection is shown on its own. */}
            {detail && !reconnecting && (
              <div className="caption-problem room-notice">
                <AlertCircle size={16} aria-hidden="true" />
                <span id="caption-problem-detail" title={detail}>{detail}</span>
                {problem?.code !== 'NO_MICROPHONE' && (
                  <button ref={retainCaptionFocus} type="button" onClick={() => {
                    setConnectionSlow(false);
                    setManualRetryAttempt(attempt => attempt + 1);
                    captionToggle.current?.focus();
                    onRetryCaptions();
                  }}>Retry captions</button>
                )}
              </div>
            )}
          </div>
        </div>
        <span className="people-count" role="img" aria-label={`${people} of ${MAX_PARTICIPANTS} people`}><Users size={16} aria-hidden="true" /> {people}/{MAX_PARTICIPANTS}</span>
        <button className="icon-button" type="button" onClick={onOpenSettings} aria-label="Settings" title="Settings">
          <Settings size={17} />
        </button>
        <button className="icon-button icon-button--wide" type="button" onClick={copy} aria-label="Copy meeting link" title="Copy an invite link that opens this room">
          {copyResult === 'copied' ? <Check size={17} /> : copyResult === 'failed' ? <AlertCircle size={17} /> : <Link size={17} />}<span>{COPY_LABELS[copyResult]}</span>
        </button>
        <button className="icon-button icon-button--danger icon-button--leave" type="button" onClick={onLeave} aria-label="Leave meeting">
          <PhoneOff size={17} /><span>Leave</span>
        </button>
        <span className="visually-hidden" role="status">{copyResult === 'idle' ? '' : COPY_LABELS[copyResult]}</span>
      </header>
    </div>
  );
}

export function PreviewControls({
  micEnabled,
  micBlocked = false,
  cameraEnabled,
  onToggleMic,
  onToggleCamera,
}: {
  micEnabled: boolean;
  micBlocked?: boolean | undefined;
  cameraEnabled: boolean;
  onToggleMic(): void;
  onToggleCamera(): void;
}): ReactNode {
  return (
    <nav className="preview-controls" aria-label="Preview controls">
      <button
        className={`preview-toggle ${micEnabled && !micBlocked ? '' : 'is-off'}`}
        type="button"
        onClick={onToggleMic}
        aria-label={micBlocked ? 'Microphone blocked' : micEnabled ? 'Mute microphone' : 'Unmute microphone'}
        disabled={micBlocked}
      >
        {micEnabled && !micBlocked ? <Mic size={18} /> : <MicOff size={18} />}
      </button>
      <button
        className={`preview-toggle ${cameraEnabled ? '' : 'is-off'}`}
        type="button"
        onClick={onToggleCamera}
        aria-label={cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
      >
        {cameraEnabled ? <Camera size={18} /> : <CameraOff size={18} />}
      </button>
    </nav>
  );
}

export function MeetingControls({
  listenOnly,
  whiteboardOpen,
  onToggleWhiteboard,
  micEnabled,
  cameraEnabled,
  sharingScreen,
  canShareScreen,
  onToggleMic,
  onToggleCamera,
  onToggleScreen,
}: {
  /** Joined without a microphone or camera: these buttons explain how to use them instead of toggling. */
  listenOnly: boolean;
  whiteboardOpen: boolean;
  onToggleWhiteboard(): void;
  micEnabled: boolean;
  cameraEnabled: boolean;
  sharingScreen: boolean;
  canShareScreen: boolean;
  onToggleMic(): void;
  onToggleCamera(): void;
  onToggleScreen(): void;
}): ReactNode {
  return (
    <nav className="meeting-controls" aria-label="Meeting controls">
      <button className={`transport-button ${micEnabled || listenOnly ? '' : 'is-off'}`} type="button" onClick={onToggleMic} aria-label={listenOnly ? 'No mic: how to use one' : undefined}>
        {micEnabled ? <Mic size={20} /> : <MicOff size={20} />}<span>{listenOnly ? 'No mic' : micEnabled ? 'Mute' : 'Unmute'}</span>
      </button>
      <button className={`transport-button ${cameraEnabled || listenOnly ? '' : 'is-off'}`} type="button" onClick={onToggleCamera} aria-label={listenOnly ? 'No camera: how to use one' : undefined}>
        {cameraEnabled ? <Camera size={20} /> : <CameraOff size={20} />}<span>{listenOnly ? 'No camera' : cameraEnabled ? 'Camera off' : 'Camera on'}</span>
      </button>
      <button
        className={`transport-button ${sharingScreen ? 'is-active' : ''}`}
        type="button"
        onClick={onToggleScreen}
        disabled={!canShareScreen}
        title={canShareScreen ? undefined : 'Screen sharing is not available in this browser.'}
      >
        {sharingScreen ? <ScreenShareOff size={20} /> : <ScreenShare size={20} />}<span>{sharingScreen ? 'Stop sharing' : 'Share screen'}</span>
      </button>
      <button className={`transport-button ${whiteboardOpen ? 'is-active' : ''}`} type="button" onClick={onToggleWhiteboard} aria-expanded={whiteboardOpen} aria-controls="meeting-whiteboard" aria-label={whiteboardOpen ? 'Close whiteboard' : 'Open shared whiteboard'}>
        <Presentation size={20} /><span>Whiteboard</span>
      </button>
    </nav>
  );
}

const SIDE_PANEL_TABS = [
  { key: 'chat', label: 'Room', Icon: MessageSquare },
  { key: 'transcript', label: 'Transcript', Icon: Captions },
  { key: 'assistant', label: 'Muse', Icon: Bot },
] as const;

export function SidePanel({
  agentPanel,
  groupPanel,
  noticeActions,
  autoReminders,
  privateNotices,
  roomIndicator,
  fileError,
  onDismissFileError,
  tab,
  onTabChange,
  messages,
  files,
  transcript,
  interims,
  joinedAt,
  onSendChat,
  onShareFiles,
  onDownloadFile,
}: {
  agentPanel?: ReactNode;
  groupPanel?: ReactNode;
  noticeActions: NoticeActions;
  autoReminders: AutoReminders;
  privateNotices: PrivateNotices;
  /** Marks the Room tab while something there needs a decision. */
  roomIndicator?: ReactNode;
  fileError: string | null;
  onDismissFileError(): void;
  tab: SidePanelTab;
  onTabChange(tab: SidePanelTab): void;
  messages: ChatMessage[];
  files: Record<string, SharedFile>;
  transcript: TranscriptLine[];
  interims: Record<string, LiveInterim>;
  joinedAt: string | null;
  onSendChat(text: string): void;
  onShareFiles(files: File[]): void;
  onDownloadFile(id: string): void;
}): ReactNode {
  const noticeState = useSyncExternalStore(privateNotices.subscribe, privateNotices.getSnapshot);
  const unread = noticeState.notices.some(n => !n.read);
  const panelId = useId();
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const counts = { chat: messages.length, transcript: transcript.length, assistant: 0 };

  const moveTab = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const last = SIDE_PANEL_TABS.length - 1;
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
        const forward = event.key === (rtl ? 'ArrowLeft' : 'ArrowRight');
        next = (index + (forward ? 1 : last)) % SIDE_PANEL_TABS.length;
        break;
      }
      default: return;
    }
    const destination = SIDE_PANEL_TABS[next];
    if (!destination) return;
    event.preventDefault();
    onTabChange(destination.key);
    tabButtons.current[next]?.focus();
  };

  return (
    <aside className="side-panel" aria-label="Meeting panel">
      <div className="side-panel__tabs" role="tablist" aria-label="Meeting panels">
        {SIDE_PANEL_TABS.map(({ key, label, Icon }, index) => (
          <button
            key={key}
            ref={button => { tabButtons.current[index] = button; }}
            id={`${panelId}-${key}-tab`}
            data-private-tab={key === 'assistant' ? '' : undefined}
            role="tab"
            type="button"
            aria-controls={`${panelId}-${key}`}
            aria-selected={tab === key}
            tabIndex={tab === key ? 0 : -1}
            className={tab === key ? 'is-active' : ''}
            onClick={() => onTabChange(key)}
            onKeyDown={event => moveTab(event, index)}
          >
            <Icon size={15} aria-hidden="true" />
            <span>{label}</span>
            {counts[key] > 0 && <>{' '}<em>{counts[key]}</em></>}
            {key === 'chat' && roomIndicator}
            {key === 'assistant' && unread && <span className="private-unread" aria-label="Unread reminders" />}
          </button>
        ))}
      </div>
      {SIDE_PANEL_TABS.map(({ key }) => (
        <div key={key} id={`${panelId}-${key}`} className="side-panel__content" role="tabpanel"
          aria-labelledby={`${panelId}-${key}-tab`} hidden={tab !== key} tabIndex={0}>
          {tab === key && (key === 'assistant'
            ? <div className="personal-chat-panel"><PrivateNoticeHistory store={privateNotices} monitor={autoReminders} {...noticeActions} />{agentPanel}</div>
            : key === 'chat'
              ? <div className="room-chat-panel">{groupPanel}<ChatPanel fileError={fileError} onDismissFileError={onDismissFileError} messages={messages} files={files} joinedAt={joinedAt} onSend={onSendChat} onShareFiles={onShareFiles} onDownloadFile={onDownloadFile} /></div>
              : <TranscriptPanel transcript={transcript} interims={interims} joinedAt={joinedAt} />)}
        </div>
      ))}
    </aside>
  );
}

export function SettingsDialog({
  open,
  settings,
  onChange,
  onClose,
}: {
  open: boolean;
  settings: MeetingSettings;
  onChange(patch: Partial<MeetingSettings>): void;
  onClose(): void;
}): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (open && element && !element.open) {
      element.showModal();
      return () => element.close();
    }
  }, [open]);

  const selected = new Set(settings.languageCodes);
  const limitReached = selected.size >= MAX_SELECTED_LANGUAGES;
  const toggleLanguage = (code: string): void => {
    onChange({
      languageCodes: selected.has(code)
        ? settings.languageCodes.filter((item) => item !== code)
        : [...settings.languageCodes, code],
    });
  };

  return (
    <dialog
      ref={dialog}
      className="dialog settings-modal"
      aria-labelledby="settings-title"
      data-testid="settings-dialog"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        if (event.shiftKey && event.target === closeButton.current) {
          event.preventDefault();
          doneButton.current?.focus();
        } else if (!event.shiftKey && event.target === doneButton.current) {
          event.preventDefault();
          closeButton.current?.focus();
        }
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) onClose();
      }}
    >
      {open && <>
        <header className="dialog__header">
          <h2 id="settings-title">Settings</h2>
          <button ref={closeButton} className="icon-button" type="button" onClick={onClose} aria-label="Close settings" autoFocus>
            <X size={17} />
          </button>
        </header>

        <div className="settings-section">
          <label className="switch-row">
            <span>
              <strong id="caption-switch-label">Live captions</strong>
              <small id="caption-switch-description">Transcribe my microphone and share the text with the room.</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-labelledby="caption-switch-label"
              aria-describedby="caption-switch-description"
              checked={settings.captionsEnabled}
              onChange={(event) => onChange({ captionsEnabled: event.target.checked })}
            />
          </label>
        </div>

        <div className={`settings-section ${settings.captionsEnabled ? '' : 'is-disabled'}`}>
          <h3>Caption style</h3>
          <div className="segmented" role="radiogroup" aria-label="Caption style">
            <button type="button" role="radio" disabled={!settings.captionsEnabled} aria-checked={settings.mode === 'VERBATIM'} onClick={() => onChange({ mode: 'VERBATIM' })}>Verbatim</button>
            <button type="button" role="radio" disabled={!settings.captionsEnabled} aria-checked={settings.mode === 'SMART'} onClick={() => onChange({ mode: 'SMART' })}>Smart</button>
          </div>
          <p className="settings-hint">Verbatim keeps every word as spoken. Smart adds punctuation and trims filler words.</p>
        </div>

        <div className={`settings-section ${settings.captionsEnabled ? '' : 'is-disabled'}`}>
          <h3>Languages I speak</h3>
          <p className="settings-hint">
            {selected.size === 0 ? 'Auto-detect is on. ' : ''}
            Pick up to {MAX_SELECTED_LANGUAGES} to improve accuracy for mixed-language speech.
          </p>
          <div className="language-grid" role="group" aria-label="Transcription languages">
            {LANGUAGE_OPTIONS.map((option) => {
              const checked = selected.has(option.code);
              return (
                <label key={option.code} className={`language-option ${checked ? 'is-selected' : ''}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!settings.captionsEnabled || (!checked && limitReached)}
                    onChange={() => toggleLanguage(option.code)}
                  />
                  <span className="language-option__check" aria-hidden="true">{checked && <Check size={14} strokeWidth={3} />}</span>
                  <span className="language-option__native">{option.native}</span>
                  <span className="language-option__label">{option.label}</span>
                </label>
              );
            })}
          </div>
        </div>

        <footer className="dialog__footer">
          <span className="settings-hint">Saved in this browser. Changes take effect when you close this panel.</span>
          <button ref={doneButton} className="primary-button" type="button" onClick={onClose}>Done</button>
        </footer>
      </>}
    </dialog>
  );
}

function ChatPanel({
  fileError,
  onDismissFileError,
  messages,
  files,
  joinedAt,
  onSend,
  onShareFiles,
  onDownloadFile,
}: {
  fileError: string | null;
  onDismissFileError(): void;
  messages: ChatMessage[];
  files: Record<string, SharedFile>;
  joinedAt: string | null;
  onSend(text: string): void;
  onShareFiles(files: File[]): void;
  onDownloadFile(id: string): void;
}): ReactNode {
  const [draft, setDraft] = useState('');
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const attach = useRef<HTMLButtonElement>(null);
  const dragDepth = useRef(0);
  const list = useAutoScroll([messages.length]);
  const divider = joinDividerIndex(messages, joinedAt);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const text = normalizeChatText(draft);
    if (!text.trim()) return;
    onSend(text);
    setDraft('');
  };
  const carriesFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const onDragEnter = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDropping(true);
  };
  const onDragOver = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropping(false);
  };
  const onDrop = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDropping(false);
    onShareFiles(Array.from(event.dataTransfer.files));
  };
  return (
    <div
      className={`chat-panel ${dropping ? 'is-dropping' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      data-testid="chat-panel"
    >
      <ol ref={list} className="panel-list" data-testid="chat-list">
        {messages.length === 0 && <li className="panel-empty">Messages and files are shared with everyone in the room.</li>}
        {messages.map((message, index) => (
          <li
            key={`${message.from}:${message.id}`}
            className={`chat-message ${message.own ? 'is-own' : ''} ${message.kind === 'text' && message.agent ? 'is-agent' : ''} ${message.kind === 'file' ? 'is-file' : ''}`}
            data-before-join={divider !== null && index < divider ? 'true' : undefined}
          >
            <header>
              <strong style={{ color: threadText(message.color) }}>
                {message.kind === 'text' && message.agent !== null
                  ? <><Bot size={12} aria-hidden="true" /> {message.agent === 'Omni' && message.name === 'Omni' ? 'Omni' : message.own ? 'Your agent' : `${message.name}'s agent`}</>
                  : message.own ? 'You' : message.name}
              </strong>
              {message.kind === 'text' && message.agent && <span className="chat-agent-tag">{message.agent}</span>}
              <time dateTime={message.at}>{formatTime(message.at)}</time>
            </header>
            {message.kind === 'text'
              ? <Markdown text={message.text} />
              : <FileCard file={files[message.fileId]} onDownload={onDownloadFile} />}
          </li>
        ))}
        {divider !== null && <JoinDivider at={joinedAt} position={divider} />}
      </ol>
      {fileError && <ErrorNotice message={fileError} onDismiss={() => { attach.current?.focus(); onDismissFileError(); }} />}
      <form className="chat-composer" onSubmit={submit}>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          data-testid="file-picker"
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (picked.length) onShareFiles(picked);
          }}
        />
        <button
          ref={attach}
          className="chat-composer__attach"
          type="button"
          onClick={() => picker.current?.click()}
          aria-label="Share a file"
          title={`Share a file with everyone (up to ${formatBytes(MAX_FILE_BYTES)})`}
        >
          <Paperclip size={16} />
        </button>
        <textarea
          aria-label="Message"
          aria-describedby="chat-compose-hint"
          placeholder="Send a message…"
          rows={2}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          value={draft}
          maxLength={MAX_CHAT_CHARACTERS}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit" aria-label="Send" disabled={!draft.trim()}><Send size={16} /></button>
        <span id="chat-compose-hint" className="chat-composer__hint">Markdown supported<span className="keyboard-hint"> · Shift+Enter for a new line</span></span>
      </form>
      {dropping && (
        <div className="drop-overlay" aria-hidden="true">
          <Paperclip size={22} />
          <strong>Drop to share with everyone</strong>
          <span>Up to {formatBytes(MAX_FILE_BYTES)} per file</span>
        </div>
      )}
    </div>
  );
}

function TranscriptPanel({
  transcript,
  interims,
  joinedAt,
}: {
  transcript: TranscriptLine[];
  interims: Record<string, LiveInterim>;
  joinedAt: string | null;
}): ReactNode {
  const live = Object.entries(interims).filter(([, interim]) => interim.text);
  const list = useAutoScroll([transcript.map((line) => line.text).join('\n'), live.map(([, interim]) => interim.text).join('\n')]);
  const divider = joinDividerIndex(transcript, joinedAt);
  const [copyResult, copy] = useCopyFeedback(async () => {
    try {
      await navigator.clipboard.writeText(transcript.map((line) => `[${formatTime(line.at)}] ${line.name}: ${line.text}`).join('\n'));
      return true;
    } catch { return false; }
  });
  const copyLabel = { idle: 'Copy transcript', copied: 'Transcript copied', failed: 'Copy failed' }[copyResult];
  return (<>
    {transcript.length > 0 && <div className="transcript-actions">
      <button type="button" onClick={copy}>{copyResult === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}{copyLabel}</button>
      <span className="visually-hidden" role="status">{copyResult === 'idle' ? '' : copyLabel}</span>
    </div>}
    <ol ref={list} className="panel-list" data-testid="transcript-list">
      {transcript.length === 0 && live.length === 0 && (
        <li className="panel-empty">Each participant transcribes their own microphone and streams the text here.</li>
      )}
      {transcript.map((line, index) => (
        <li
          key={`${line.from}:${line.id}`}
          className={`transcript-line ${line.own ? 'is-own' : ''}`}
          style={{ '--thread': line.color } as CSSProperties}
          data-before-join={divider !== null && index < divider ? 'true' : undefined}
        >
          <header><strong style={{ color: threadText(line.color) }}>{line.own ? 'You' : line.name}</strong><time dateTime={line.at}>{formatTime(line.at)}</time></header>
          {line.agent && <span className="data-label">{line.agentRole === 'assistant' ? 'AI assistant' : 'To assistant'} · {line.playback}</span>}
          <p>{line.text}</p>
        </li>
      ))}
      {divider !== null && <JoinDivider at={joinedAt} position={divider} />}
      {live.map(([from, interim]) => (
        <li key={`live:${from}`} className="transcript-line is-interim">
          <header><strong style={{ color: threadText(interim.color) }}>{interim.name}</strong><span className="data-label">Live</span></header>
          <p>{interim.text}</p>
        </li>
      ))}
    </ol>
  </>);
}

/**
 * Where the "You joined" rule belongs: the number of entries that happened before this
 * participant arrived, or null when nothing was replayed. The list is rendered in order and
 * the rule is placed with CSS `order`, so entries keep stable keys.
 */
function joinDividerIndex(entries: Array<{ at: string }>, joinedAt: string | null): number | null {
  if (!joinedAt) return null;
  let count = 0;
  for (const entry of entries) {
    if (compareTime(entry.at, joinedAt) < 0) count += 1;
  }
  return count > 0 ? count : null;
}

function JoinDivider({ at, position }: { at: string | null; position: number }): ReactNode {
  return (
    <li className="panel-divider" style={{ order: position }} data-testid="join-divider" aria-label="You joined here">
      <span>You joined{at ? ` · ${formatTime(at)}` : ''}</span>
    </li>
  );
}

export function ErrorNotice({ message, onDismiss }: { message: string; onDismiss?: () => void }): ReactNode {
  return <div className="error-notice" role="alert">
    <AlertCircle size={18} aria-hidden="true" /><span>{message}</span>
    {onDismiss && <button className="error-notice__dismiss" type="button" onClick={onDismiss} aria-label="Dismiss message"><X size={18} aria-hidden="true" /></button>}
  </div>;
}

function useAutoScroll(dependencies: unknown[]): React.RefObject<HTMLOListElement | null> {
  const ref = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (element && element.scrollHeight - element.scrollTop - element.clientHeight < 160) element.scrollTop = element.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, dependencies);
  return ref;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function captionStatusLabel(view: TranscriptionView): string {
  switch (view.status) {
    case 'idle':
    case 'starting': return 'Captions starting…';
    case 'reconnecting': return 'Captions reconnecting…';
    case 'transcribing': return 'Captions on';
    case 'stopping': return 'Captions stopping…';
    case 'error': return 'Captions unavailable';
    case 'stopped':
    default: return 'Captions off';
  }
}

function useVoiceActivity(stream: MediaStream | null, tile: React.RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = tile.current;
    if (!element || !stream) return;
    let visible = true;
    let monitoredTrack: MediaStreamTrack | null = null;
    let stopMonitoring: (() => void) | null = null;
    let speaking = false;
    let renderedLevel = -1;

    const renderLevel = (level: number): void => {
      const nextSpeaking = speaking ? level >= 0.035 : level >= 0.085;
      if (Math.abs(level - renderedLevel) < 0.012 && nextSpeaking === speaking) return;
      speaking = nextSpeaking;
      renderedLevel = level;
      element.classList.toggle('is-speaking', speaking);
      element.style.setProperty('--voice-ring-inner', `${(1.5 + level * 2.5).toFixed(2)}px`);
      element.style.setProperty('--voice-ring-outer', `${(3.5 + level * 6.5).toFixed(2)}px`);
      element.style.setProperty('--voice-ring-alpha', (0.42 + level * 0.5).toFixed(3));
      element.style.setProperty('--voice-wave-alpha', (0.08 + level * 0.22).toFixed(3));
    };

    const reconcile = (): void => {
      const audioTrack = stream.getAudioTracks().find((track) => track.readyState === 'live') ?? null;
      const shouldMonitor = visible && !document.hidden && Boolean(audioTrack);
      if (shouldMonitor && audioTrack === monitoredTrack && stopMonitoring) return;
      stopMonitoring?.();
      stopMonitoring = null;
      monitoredTrack = null;
      if (!shouldMonitor || !audioTrack) {
        renderLevel(0);
        return;
      }
      monitoredTrack = audioTrack;
      stopMonitoring = observeVoiceActivity(audioTrack, renderLevel);
    };

    const visibilityObserver = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      reconcile();
    });
    const onVisibilityChange = (): void => reconcile();
    stream.addEventListener('addtrack', reconcile);
    stream.addEventListener('removetrack', reconcile);
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityObserver.observe(element);
    reconcile();

    return () => {
      visibilityObserver.disconnect();
      stream.removeEventListener('addtrack', reconcile);
      stream.removeEventListener('removetrack', reconcile);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopMonitoring?.();
      element.classList.remove('is-speaking');
    };
  }, [stream, tile]);
}
