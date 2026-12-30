// Responsive warm-paper Web Chat workspace: collapsible thread list, Markdown replies,
// IME-safe composer, drag/paste image upload, presence heartbeats, and per-thread SSE updates.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent } from 'react';
import {
  ArrowUp, ImagePlus, Loader2, MessageSquare, PanelLeft, PanelLeftClose,
  Pin, PinOff, Plus, RotateCcw, Trash2, Users, X,
} from 'lucide-react';
import { request } from '../api';
import { brand } from '../brand';
import { canWrite as canWriteSpace, useApp } from '../context';
import { AgentAvatar } from '../components/Logo';
import { Markdown } from '../components/Markdown';
import { QuestionCard } from '../components/TaskRow';
import { formatTime, taskStatus } from '../format';
import { messagePayload, type ChatDrafts, type PendingImage } from '../lib/chat-drafts';
import { Badge, Button, ErrorNote } from '../components/ui';
import { useImeGuard } from '../lib/ime';

interface ChatThread {
  id: string;
  isMain: boolean;
  canWrite: boolean;
  canManage: boolean;
  pinned: boolean;
  shared: boolean;
  spaceId: string;
  title: string;
  running: number;
  pendingApprovals: number;
  preview: string;
  updated: string;
}

interface ChatImage {
  url: string;
  name: string;
}

interface UserMessagePart {
  text: string;
  images: ChatImage[];
  created: string;
  kind?: string;
}

interface ChatMessage {
  id: string;
  taskId: string | null;
  userId?: string;
  senderName?: string;
  proactive: boolean;
  spaceId: string;
  source: 'web' | 'chat';
  title: string;
  mode: string;
  status: string;
  userText: string;
  userMessages: UserMessagePart[];
  debouncing: boolean;
  images: ChatImage[];
  assistantText: string;
  progress: string;
  error: string;
  created: string;
  updated: string;
  questions?: { id: string; question: string; answer: string | null; created: string }[];
}

const MAX_IMAGES = 6;
// The route accepts a 26 MiB JSON body, including text and the attachment metadata.
const MAX_IMAGE_DATA = 26 * 1024 * 1024 - 256 * 1024;
const CLIENT_ID_KEY = 'herald.web.clientId';

function getClientId(): string {
  try {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = 'web-' + Math.random().toString(36).slice(2, 12);
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return 'web-default';
  }
}

const MAX_CACHED_THREADS = 24;

function sameChatMessages(a: ChatMessage[], b: ChatMessage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    const xq = x.questions || [], yq = y.questions || [];
    const xu = x.userMessages || [], yu = y.userMessages || [];
    if (
      x.id !== y.id
      || x.status !== y.status
      || x.updated !== y.updated
      || x.userText !== y.userText
      || x.assistantText !== y.assistantText
      || x.progress !== y.progress
      || x.error !== y.error
      || x.debouncing !== y.debouncing
      || xu.length !== yu.length
      || xq.length !== yq.length
    ) return false;
    for (let j = 0; j < xq.length; j++) {
      if (xq[j].id !== yq[j].id || xq[j].answer !== yq[j].answer) return false;
    }
  }
  return true;
}

export function Chat({ drafts, defaultSpaceId }: { drafts: ChatDrafts; defaultSpaceId: string }) {
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const { state, spaces, spaceName, openTask } = useApp();
  const writable = spaces.filter(s => s.id !== 'shared' && s.id !== 'guest' && canWriteSpace(state, s.id));
  const [sharedSpaces, setSharedSpaces] = useState<string[]>([]);
  const [chosenSpace, setChosenSpace] = useState(defaultSpaceId);
  const newSpaceId = writable.find(s => s.id === chosenSpace)?.id || writable[0]?.id;
  const canShare = !!newSpaceId && sharedSpaces.includes(newSpaceId);
  const [creating, setCreating] = useState(false);
  const [activeId, setActiveId] = useState('');
  const selection = useRef(drafts.activeId);
  const activeThread = threads.find(t => t.id === activeId);
  const canWrite = !!activeThread?.canWrite && writable.some(s => s.id === activeThread.spaceId);
  const listRequest = useRef(0);
  const messageRequest = useRef(0);
  const inFlightThread = useRef('');
  const pendingRefresh = useRef(false);
  const messageCache = useRef(new Map<string, ChatMessage[]>());
  const currentThread = useRef('');
  const justSwitched = useRef(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  useSyncExternalStore(drafts.subscribe, drafts.snapshot);
  const draft = drafts.read(activeId);
  const { text, mode, images: pendingImages, sending, reading, newSession } = draft;
  const owner = !state.actor || state.actor.role === 'owner';
  const tasks = useMemo(() => new Map(state.tasks.map(task => [task.id, task])), [state.tasks]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const clientId = useMemo(() => getClientId(), []);
  const { onCompositionEnd, isImeConfirming } = useImeGuard();

  const loadThreads = useCallback(async () => {
    const id = ++listRequest.current;
    try {
      const res = await request<{ threads: ChatThread[]; sharedSpaces: string[] }>('/chat/threads');
      if (listRequest.current !== id) return;
      const list = res.threads || [];
      setThreads(list);
      setSharedSpaces(res.sharedSpaces || []);
      const next = selection.current;
      selection.current = '';
      const fallback = list.find(t => !t.shared)?.id || '';
      setActiveId(current => list.some(t => t.id === (next || current)) ? next || current : fallback);
      if (!fallback && !next && !currentThread.current) setLoading(false);
    } catch (e: any) {
      if (listRequest.current !== id) return;
      setError(e.message || '加载会话失败');
      setLoading(false);
    }
  }, []);

  const loadMessages = useCallback(async (threadId: string, opts?: { silent?: boolean }) => {
    if (!threadId || threadId !== currentThread.current) return;
    if (inFlightThread.current === threadId) {
      pendingRefresh.current = true;
      return;
    }
    inFlightThread.current = threadId;
    pendingRefresh.current = false;
    const id = ++messageRequest.current;
    try {
      const res = await request<{ messages: ChatMessage[] }>(`/chat/threads/${encodeURIComponent(threadId)}/messages`);
      if (messageRequest.current !== id || currentThread.current !== threadId) return;
      const next = res.messages || [];
      const cache = messageCache.current;
      cache.delete(threadId);
      cache.set(threadId, next);
      if (cache.size > MAX_CACHED_THREADS) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      setMessages(prev => (sameChatMessages(prev, next) ? prev : next));
      setError('');
    } catch (e: any) {
      if (messageRequest.current !== id || currentThread.current !== threadId) return;
      if (!opts?.silent && !messageCache.current.has(threadId)) setMessages([]);
      setError(e.message || '加载消息失败');
    } finally {
      if (inFlightThread.current === threadId) inFlightThread.current = '';
      if (messageRequest.current === id) setLoading(false);
      if (pendingRefresh.current && currentThread.current === threadId) {
        pendingRefresh.current = false;
        void loadMessages(threadId, { silent: true });
      }
    }
  }, []);

  useEffect(() => {
    void loadThreads();
    const refresh = () => void loadThreads();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [loadThreads]);

  useLayoutEffect(() => {
    currentThread.current = activeId;
    inFlightThread.current = '';
    pendingRefresh.current = false;
    justSwitched.current = true;
    setError('');
    setDragOver(false);
    if (!activeId) {
      setMessages([]);
      setLoading(false);
      return;
    }
    drafts.activeId = activeId;
    const cached = messageCache.current.get(activeId);
    if (cached) {
      setMessages(cached);
      setLoading(false);
      void loadMessages(activeId, { silent: true });
    } else {
      setMessages([]);
      setLoading(true);
      void loadMessages(activeId);
    }
    return () => {
      currentThread.current = '';
      inFlightThread.current = '';
      pendingRefresh.current = false;
      ++messageRequest.current;
    };
  }, [activeId, loadMessages, drafts]);

  // Scoped SSE stream for the active thread.
  useEffect(() => {
    if (!activeId) return;
    const es = new EventSource(`/api/chat/threads/${encodeURIComponent(activeId)}/stream`);
    let first = true;
    const onUpdate = (event: Event) => {
      // Skip the first confirmation only. A reconnect needs to catch up on missed events.
      const initial = first;
      first = false;
      if (initial && !(JSON.parse((event as MessageEvent).data).kinds || []).length) return;
      void loadMessages(activeId, { silent: true });
      void loadThreads();
    };
    es.addEventListener('update', onUpdate);
    es.onerror = () => void loadThreads();
    return () => {
      es.removeEventListener('update', onUpdate);
      es.close();
    };
  }, [activeId, loadMessages, loadThreads]);

  // Foreground presence heartbeat.
  useEffect(() => {
    if (!activeId || (state.actor && state.actor.role !== 'owner')) return;
    const beat = (active: boolean) => {
      void request('/chat/presence', 'POST', {
        clientId,
        active,
        view: 'chat',
        threadId: activeId,
      }).catch(() => {});
    };
    beat(!document.hidden);
    const timer = window.setInterval(() => beat(!document.hidden), 45_000);
    const onVis = () => beat(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
      beat(false);
    };
  }, [activeId, clientId, state.actor?.role]);

  useEffect(() => {
    const behavior = justSwitched.current ? 'auto' : 'smooth';
    justSwitched.current = false;
    bottomRef.current?.scrollIntoView({ behavior });
  }, [messages.length, activeId]);

  // Auto-grow composer textarea.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [activeId, text, canWrite]);

  async function addFiles(fileList: FileList | File[] | null) {
    if (!fileList || !canWrite || draft.sending || draft.reading) return;
    const items = Array.from(fileList).filter(file => /^image\/(png|jpeg|webp|gif)$/.test(file.type));
    if (!items.length) return;
    if (pendingImages.length + items.length > MAX_IMAGES || items.some(file => file.size > 8 * 1024 * 1024)) {
      drafts.update(activeId, { error: '每条消息最多 6 张图片，每张不超过 8 MB。' });
      return;
    }
    drafts.update(activeId, { reading: true, error: '' });
    try {
      const next = await Promise.all(items.map(file => new Promise<PendingImage>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: file.name || 'image.png', mime: file.type, dataUrl: String(reader.result) });
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      })));
      const current = drafts.read(activeId);
      if (!current.reading) return;
      const images = [...current.images, ...next];
      if (images.reduce((sum, img) => sum + img.dataUrl.length, 0) > MAX_IMAGE_DATA) {
        drafts.update(activeId, { reading: false, error: '图片总大小超出限制，请分开发送。' });
        return;
      }
      drafts.update(activeId, { reading: false, images });
    } catch {
      if (drafts.read(activeId).reading) drafts.update(activeId, { reading: false, error: '读取图片失败，请重新选择。' });
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items || [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    if (!dragOver) setDragOver(true);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) void addFiles(e.dataTransfer.files);
  }

  async function createThread(shared = false) {
    if (!newSpaceId || creating) return;
    setCreating(true);
    setError('');
    try {
      const res = await request<{ id: string }>('/chat/threads', 'POST', { spaceId: newSpaceId, shared });
      if (currentThread.current === activeId) {
        selection.current = res.id;
        setMobileRailOpen(false);
      }
      await loadThreads();
    } catch (e: any) {
      setError(e.message || '新建会话失败');
    } finally {
      setCreating(false);
    }
  }

  async function togglePin(thread: ChatThread) {
    try {
      await request(`/chat/threads/${encodeURIComponent(thread.id)}`, 'PATCH', { pinned: !thread.pinned });
      await loadThreads();
    } catch (e: any) {
      setError(e.message || '置顶失败');
    }
  }

  async function deleteThread(thread: ChatThread) {
    const id = thread.id;
    if (!confirm(thread.shared ? '确定为所有空间成员删除这个共享对话？' : '确定删除这个支线对话？')) return;
    try {
      await request(`/chat/threads/${encodeURIComponent(id)}`, 'DELETE');
      drafts.remove(id);
      await loadThreads();
    } catch (e: any) {
      setError(e.message || '删除会话失败');
    }
  }

  function selectThread(id: string) {
    selection.current = '';
    setActiveId(id);
    setMobileRailOpen(false);
  }

  async function send() {
    if (!canWrite || !activeThread) return;
    const payload = messagePayload(drafts.read(activeId), activeThread.spaceId);
    if (!payload) return;
    drafts.update(activeId, { sending: true, error: '' });
    try {
      await request(`/chat/threads/${encodeURIComponent(activeId)}/messages`, 'POST', payload);
    } catch (e: any) {
      drafts.finishSend(activeId, e.message || '发送失败');
      return;
    }
    drafts.finishSend(activeId);
    if (currentThread.current === activeId) {
      textareaRef.current?.focus();
      void loadMessages(activeId);
    }
    if (currentThread.current) void loadThreads();
  }

  const canSend = canWrite && !!activeThread && !!messagePayload(draft, activeThread.spaceId);
  const spacePicker = writable.length > 1 && (
    <select aria-label="新对话所属空间" value={newSpaceId} onChange={e => setChosenSpace(e.target.value)} disabled={creating}>
      {writable.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
    </select>
  );
  const shellClass = `chat-shell${railCollapsed ? ' is-rail-collapsed' : ''}`;
  const railClass = `chat-rail${mobileRailOpen ? ' is-mobile-open' : ''}`;

  const toggleRail = () => {
    if (window.matchMedia('(max-width: 900px)').matches) {
      setRailCollapsed(false);
      setMobileRailOpen(v => !v);
    } else {
      setRailCollapsed(v => !v);
    }
  };

  return (
    <div className={shellClass}>
      {mobileRailOpen && <div className="chat-rail-scrim" onClick={() => setMobileRailOpen(false)} />}

      {!railCollapsed && (
        <aside className={railClass} aria-label="对话列表">
          <div className="chat-rail-head">
            <span className="chat-rail-title">
              <MessageSquare size={15} />对话
            </span>
            <div className="chat-rail-actions">
              <button
                type="button"
                className="icon-btn"
                disabled={!newSpaceId || creating}
                title="新建个人对话"
                aria-label="新建个人对话"
                onClick={() => void createThread()}
              >
                <Plus size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="收起对话栏"
                aria-label="收起对话栏"
                onClick={toggleRail}
              >
                <PanelLeftClose size={16} />
              </button>
            </div>
          </div>

          {spacePicker && (
            <label className="chat-space-picker">
              新对话空间
              {spacePicker}
            </label>
          )}

          {canShare && (
            <button className="chat-rail-action" type="button" disabled={creating} onClick={() => void createThread(true)}>
              <Users size={14} />新建共享对话
            </button>
          )}
          <div className="chat-thread-list">
            {threads.map(t => {
              const active = t.id === activeId;
              const saved = drafts.read(t.id);
              const hasDraft = saved.text || saved.images.length || saved.newSession;
              return (
                <div
                  key={t.id}
                  role="button"
                  tabIndex={0}
                  className={active ? 'chat-thread-item active' : 'chat-thread-item'}
                  onClick={() => selectThread(t.id)}
                  onKeyDown={e => {
                    if (e.currentTarget === e.target && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      selectThread(t.id);
                    }
                  }}
                >
                  <div className="chat-thread-body">
                    <div className="chat-thread-top">
                      {t.shared && <Users size={13} aria-label="空间共享" />}
                      <span className="chat-thread-name">{t.title}</span>
                      {hasDraft && !saved.sending && t.canWrite && <small className="chat-draft-mark">草稿</small>}
                      {t.running > 0 && <span className="chat-thread-dot" title={`${t.running} 项执行中`} />}
                    </div>
                    <div className="chat-thread-preview">{spaceName(t.spaceId)} · {t.preview || '暂无消息'}</div>
                  </div>
                  {t.canManage && (
                    <button type="button" className="chat-thread-pin" aria-pressed={t.pinned}
                      title={t.pinned ? '取消置顶' : '置顶对话'} aria-label={t.pinned ? '取消置顶' : '置顶对话'}
                      onClick={e => { e.stopPropagation(); void togglePin(t); }}>
                      {t.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                    </button>
                  )}
                  {t.pinned && !t.canManage && <Pin size={13} aria-label="已置顶" />}
                  {t.canManage && (
                    <button
                      type="button"
                      className="chat-thread-del"
                      disabled={saved.sending || saved.reading}
                      title="删除对话"
                      aria-label="删除对话"
                      onClick={e => { e.stopPropagation(); void deleteThread(t); }}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </aside>
      )}

      <section className="chat-main">
        <header className="chat-header">
          <div className="chat-header-left">
            <button
              type="button"
              className="icon-btn"
              aria-label="切换对话列表"
              title="切换对话列表"
              onClick={toggleRail}
            >
              <PanelLeft size={16} />
            </button>
            <strong className="chat-header-title">{activeThread?.title || '对话'}</strong>
            {activeThread && <span className="badge">{spaceName(activeThread.spaceId)}</span>}
          </div>
          {canWrite && <div className="chat-header-right">
            <select value={mode} disabled={sending} onChange={e => drafts.update(activeId, { mode: e.target.value as 'work' | 'qa' })} aria-label="对话模式">
              <option value="work">执行模式</option>
              <option value="qa">问答模式</option>
            </select>
            {(!activeThread?.shared || activeThread.canManage) && <button
              type="button"
              className="btn btn-secondary btn-small"
              aria-pressed={newSession}
              disabled={sending}
              onClick={() => {
                drafts.update(activeId, { newSession: !newSession });
                textareaRef.current?.focus();
              }}
              title="从下一条消息开始新上下文"
            >
              <RotateCcw size={13} />{newSession ? '撤销重置' : '新上下文'}
            </button>}
          </div>}
        </header>
        {activeThread?.shared && (
          <div className="chat-shared-note">
            <Users size={14} />空间成员可查看此对话的消息、图片和公开回复
          </div>
        )}

        {error && (
          <div className="chat-error-wrap">
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        <div className="chat-stream">
          {loading ? (
            <div className="chat-progress"><Loader2 size={15} className="spin" />加载消息中…</div>
          ) : !activeThread ? (
            <div className="chat-empty">
              <h3>{threads.length ? '选择共享对话' : newSpaceId ? '开始新对话' : '暂无可查看的对话'}</h3>
              {threads.filter(t => t.shared).slice(0, 5).map(t => (
                <button key={t.id} className="chat-rail-action" type="button" onClick={() => selectThread(t.id)}>
                  <Users size={14} />{spaceName(t.spaceId)} · {t.title}
                </button>
              ))}
              {newSpaceId && <div className="chat-new-thread">
                {spacePicker}
                <Button busy={creating} onClick={() => void createThread()}>新建个人对话</Button>
                {canShare && <Button busy={creating} onClick={() => void createThread(true)}>新建共享对话</Button>}
              </div>}
            </div>
          ) : messages.length === 0 ? (
            <div className="chat-empty">
              <AgentAvatar size={46} name={brand.agent} online />
              <h3>与 {brand.agent} 开始对话</h3>
              <p>支持 Markdown 回复、粘贴或拖拽图片，按 Enter 发送，Shift + Enter 换行。</p>
            </div>
          ) : (
            messages.map(m => {
              const userParts = m.userMessages?.length
                ? m.userMessages
                : (m.userText || m.images?.length ? [{ text: m.userText, images: m.images, created: m.created }] : []);
              const mine = m.userId === (state.actor?.userId || 'owner');
              const taskId = !activeThread.shared || owner || (mine && m.taskId && tasks.has(m.taskId)) ? m.taskId : null;
              const task = taskId ? tasks.get(taskId) : undefined;
              const waiting = owner && taskId && canWriteSpace(state, m.spaceId)
                ? m.questions?.filter(q => q.answer === null) || []
                : [];
              const live = ['queued', 'running'].includes(m.status);
              const showAgent = Boolean(m.assistantText || m.error || m.status !== 'complete' || waiting.length || (!activeThread.shared && userParts.length));
              const status = taskStatus(m.status);
              const label = m.status === 'awaiting_approval' ? '待所有者批准'
                : m.status === 'scheduled' && task?.next_wake ? `${formatTime(task.next_wake)} 唤醒`
                : status.label;

              return (
                <div key={m.id} className="chat-turn">
                  {userParts.map((part, idx) => (
                    <div key={idx} className={activeThread.shared && !mine ? 'chat-msg-row is-peer' : 'chat-msg-row is-user'}>
                      <div className="chat-bubble is-user">
                        {activeThread.shared && <div className="chat-sender">{m.senderName} · {mine ? '我' : m.userId}</div>}
                        {part.text && <div className="chat-user-text">{part.text}</div>}
                        {part.images?.length > 0 && (
                          <div className="chat-images">
                            {part.images.map((img, i) => (
                              <a key={i} href={img.url} target="_blank" rel="noopener noreferrer" className="chat-img-link">
                                <img src={img.url} alt={img.name} className="chat-img" loading="lazy" />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                  {showAgent && (
                    <div className="chat-msg-row is-agent">
                      <AgentAvatar size={28} name={brand.agent} />
                      <div className="chat-bubble is-agent">
                        {m.assistantText && <Markdown compact content={m.assistantText} />}
                        {!m.assistantText && !waiting.length && live && (
                          <div className="chat-progress">
                            <Loader2 size={14} className="spin" />
                            <span>
                              {m.debouncing
                                ? '合并连发消息中…'
                                : (m.progress || (m.status === 'queued' ? '排队中…' : '思考与执行中…'))}
                            </span>
                          </div>
                        )}
                        {m.error && <div className="chat-error-text">{m.error}</div>}
                        {taskId && waiting.map(q => (
                          <QuestionCard
                            key={q.id}
                            inDetail
                            question={{ ...q, task_id: taskId, body: q.question }}
                            onAnswered={() => void loadMessages(activeId)}
                          />
                        ))}
                        {(taskId || (!live && m.status !== 'complete')) && (
                          <div className="chat-turn-meta">
                            {!live && m.status !== 'complete' && <Badge tone={status.tone}>{label}</Badge>}
                            {live && m.assistantText && <Badge tone={status.tone}>{status.label}</Badge>}
                            {taskId && <button type="button" className="link" onClick={() => openTask(taskId)}>任务详情</button>}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
          <div ref={bottomRef} />
        </div>

        {canWrite ? <footer className="chat-composer-wrap">
          {draft.error && <ErrorNote>{draft.error}</ErrorNote>}
          {newSession && (
            <div className="chat-new-session" role="status">
              <RotateCcw size={14} />
              <span>{activeThread?.shared ? '下一条消息将为所有参与者开启新上下文，已有记录会保留。' : '下一条消息将开启新上下文，已有记录会保留。'}</span>
              <button type="button" className="link" disabled={sending} onClick={() => drafts.update(activeId, { newSession: false })}>撤销</button>
            </div>
          )}
          <div
            className={`chat-composer${dragOver ? ' is-dragover' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
          >
            {pendingImages.length > 0 && (
              <div className="chat-attach-strip">
                {pendingImages.map((img, idx) => (
                  <div key={idx} className="chat-attach-thumb">
                    <img src={img.dataUrl} alt={img.name} />
                    <button
                      type="button"
                      className="chat-attach-remove"
                      aria-label="移除图片"
                      disabled={sending}
                      onClick={() => drafts.update(activeId, { images: pendingImages.filter((_, i) => i !== idx) })}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={text}
              readOnly={sending}
              maxLength={40000}
              onChange={e => drafts.update(activeId, { text: e.target.value, error: '' })}
              onCompositionEnd={onCompositionEnd}
              onPaste={handlePaste}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  if (isImeConfirming(e)) return;
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={activeThread?.shared ? `发送到「${spaceName(activeThread.spaceId)}」共享对话…` : `发消息给 ${brand.agent}…（支持拖拽或粘贴图片）`}
              rows={1}
            />
            <div className="chat-composer-bar">
              <div className="chat-composer-left">
                <input
                  key={activeId}
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  hidden
                  onChange={e => { void addFiles(e.target.files); e.target.value = ''; }}
                />
                <button
                  type="button"
                  disabled={sending || reading}
                  className="chat-attach-btn"
                  title="添加图片"
                  aria-label="添加图片"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus size={16} />
                </button>
                <span className="chat-composer-hint">Enter 发送 · Shift+Enter 换行</span>
              </div>
              <button
                type="button"
                className="chat-send-btn"
                aria-label="发送"
                disabled={!canSend}
                onClick={() => void send()}
              >
                {sending || reading ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} strokeWidth={2.4} />}
              </button>
            </div>
          </div>
        </footer> : activeThread && <footer className="chat-composer-wrap">当前对话只读</footer>}
      </section>
    </div>
  );
}

export default Chat;
