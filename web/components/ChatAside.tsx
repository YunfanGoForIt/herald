import { createRef, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PanelRight, X } from 'lucide-react';
import { extensionSlots } from '../extensions';
import type { AppState } from '../types';

const labels = {
  chatAside: ['Chat panel', '对话面板'],
  openChatAside: ['Open chat panel', '展开对话面板'],
  closeChatAside: ['Close chat panel', '收起对话面板'],
} as const;
// Measure the chat area after the dashboard navigation takes its share.
const DOCK_WIDTH = 244 + 480 + 288;

export function useChatAside(state: AppState, thread: { id: string; spaceId: string; canWrite: boolean } | undefined) {
  const shellRef = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const slots = useMemo(() => extensionSlots(state, 'chatAside'), [state]);
  const storageKey = 'herald.web.chatAsideOpen.' + (state.actor?.userId || 'owner');
  const [docked, setDocked] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const enabled = slots.length > 0;
  const visible = enabled && !!thread && (docked ? expanded : drawerOpen);
  // A delayed callback from an unmounted slot must not close the next chat's panel.
  const closeButton = useMemo(() => createRef<HTMLButtonElement>(), [visible, thread?.id, docked]);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!enabled || !shell) return;
    try { setExpanded(localStorage.getItem(storageKey) !== '0'); }
    catch { setExpanded(true); }
    const resize = new ResizeObserver(([entry]) => setDocked(entry.contentRect.width >= DOCK_WIDTH));
    resize.observe(shell);
    return () => resize.disconnect();
  }, [enabled, storageKey]);

  // Compact layouts always start closed. Opening a drawer never changes the desktop preference.
  useLayoutEffect(() => { setDrawerOpen(false); }, [docked, enabled, storageKey, thread?.id]);
  useLayoutEffect(() => {
    const dialog = drawer.current;
    if (docked && document.activeElement === toggle.current) closeButton.current?.focus();
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [closeButton, docked]);

  const setOpen = useCallback((open: boolean) => {
    if (!docked) setDrawerOpen(open);
    else {
      setExpanded(open);
      try { localStorage.setItem(storageKey, open ? '1' : '0'); } catch {}
    }
    if (!open) {
      drawer.current?.close();
      toggle.current?.focus();
    }
  }, [docked, storageKey]);
  const close = useCallback(() => {
    if (closeButton.current) setOpen(false);
  }, [closeButton, setOpen]);
  const locale = document.documentElement.lang.startsWith('zh') ? 1 : 0;
  const tr = (key: keyof typeof labels) => labels[key][locale];
  const content = useMemo(() => visible && thread && (
    <div className="chat-aside" key={thread.id}>
      <header className="chat-rail-head">
        <span className="chat-rail-title">{tr('chatAside')}</span>
        <button type="button" className="icon-btn" ref={closeButton} aria-label={tr('closeChatAside')} onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="chat-aside-body">
        {slots.map((Slot, i) => (
          <Slot key={i} threadId={thread.id} spaceId={thread.spaceId} canWrite={thread.canWrite} onClose={close} />
        ))}
      </div>
    </div>
  ), [visible, thread, slots, close, locale]);
  const label = visible ? tr('closeChatAside') : tr('openChatAside');
  return {
    shellRef,
    docked: visible && docked,
    button: enabled && thread && (
      <button type="button" className="icon-btn" ref={toggle} title={label} aria-label={label}
        aria-expanded={visible} aria-controls={visible ? 'chat-aside' : undefined} onClick={() => setOpen(!visible)}>
        <PanelRight size={16} />
      </button>
    ),
    panel: visible && (docked ? (
      <aside id="chat-aside" aria-label={tr('chatAside')} onKeyDown={e => {
        if (e.key === 'Escape' && !e.defaultPrevented && !(e.target as Element).closest('[role=dialog],dialog')) close();
      }}>{content}</aside>
    ) : (
      <dialog id="chat-aside" ref={drawer} aria-label={tr('chatAside')} onCancel={e => { e.preventDefault(); close(); }}
        onClick={e => { if (e.target === e.currentTarget) close(); }}>{content}</dialog>
    )),
  };
}
