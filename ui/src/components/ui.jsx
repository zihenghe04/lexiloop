import { useEffect, useId, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import Icon from "./Icon.jsx";
import { speak } from "../lib/pronounce.js";

const SPRING_LAYOUT = { type: "spring", stiffness: 360, damping: 32, mass: 0.6 };
const EASE_OUT = [0.16, 1, 0.3, 1];

const pointerOrigin = { x: 0, y: 0, at: 0, el: null };
function trackPointer() {
  if (typeof window === "undefined" || trackPointer.done) return;
  trackPointer.done = true;
  window.addEventListener("pointerdown", (event) => {
    const el = event.target?.closest?.("button, a, [role='button'], [role='menuitem']") || event.target;
    pointerOrigin.x = event.clientX;
    pointerOrigin.y = event.clientY;
    pointerOrigin.at = Date.now();
    pointerOrigin.el = el instanceof Element ? el : null;
  }, true);
}

function centerOf(node) {
  if (!node?.getBoundingClientRect) return null;
  const rect = node.getBoundingClientRect();
  if (!rect.width && !rect.height) return null;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function readOrigin(anchor) {
  trackPointer();
  const explicit = anchor && "current" in anchor ? anchor.current : anchor;
  const fromAnchor = centerOf(explicit);
  if (fromAnchor) return fromAnchor;
  if (pointerOrigin.el?.isConnected) {
    const fromClick = centerOf(pointerOrigin.el);
    if (fromClick) return fromClick;
  }
  if (Date.now() - pointerOrigin.at < 900) return { x: pointerOrigin.x, y: pointerOrigin.y };
  const active = document.activeElement;
  if (active instanceof Element && active !== document.body) {
    const fromFocus = centerOf(active);
    if (fromFocus) return fromFocus;
  }
  return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
}

export function Segmented({ value, onChange, options, label = "选项", className = "" }) {
  const uid = useId();
  const buttons = useRef([]);
  const reduced = useReducedMotion();
  const selected = Math.max(0, options.findIndex(option => option.value === value));
  const move = (event, index) => {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % options.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + options.length) % options.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    else return;
    event.preventDefault();
    onChange(options[next].value);
    buttons.current[next]?.focus();
  };
  return (
    <motion.div layoutRoot className={`seg ${className}`} role="tablist" aria-label={label}>
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={node => { buttons.current[index] = node; }}
          type="button"
          role="tab"
          aria-selected={value === option.value}
          tabIndex={selected === index ? 0 : -1}
          data-active={value === option.value}
          className="seg-item"
          onKeyDown={event => move(event, index)}
          onClick={() => onChange(option.value)}
        >
          {value === option.value ? (
            <motion.span
              layoutId={`tabs-${uid}`}
              className="seg-indicator"
              transition={reduced ? { duration: 0 } : SPRING_LAYOUT}
              aria-hidden="true"
            />
          ) : null}
          <span className="seg-label">
            {option.icon ? <Icon name={option.icon} size={14} /> : null}
            {option.label}
            {option.count > 0 ? <span className="seg-count">{option.count > 99 ? "99+" : option.count}</span> : null}
          </span>
        </button>
      ))}
    </motion.div>
  );
}

export function SpeakButton({ text, language, audio, label = "播放发音", className = "" }) {
  if (!String(text || "").trim()) return null;
  return (
    <button type="button" className={`btn btn-ghost btn-icon shrink-0 ${className}`} title={label} aria-label={label} onClick={event => { event.stopPropagation(); speak({ text, language, audio }); }}>
      <Icon name="play" size={13} />
    </button>
  );
}

export function Modal({ open, title, subtitle, onClose, children, footer, width = 400, anchor = null }) {
  const panelRef = useRef(null);
  const restoreRef = useRef(null);
  const closeRef = useRef(onClose);
  const travelRef = useRef({ x: 0, y: 0 });
  const reduced = useReducedMotion();
  closeRef.current = onClose;
  if (open) {
    const origin = readOrigin(anchor);
    travelRef.current = {
      x: origin.x - window.innerWidth / 2,
      y: origin.y - window.innerHeight / 2
    };
  }
  const travel = travelRef.current;
  useEffect(() => {
    if (!open) return undefined;
    restoreRef.current = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeRef.current?.(); return; }
      if (event.key !== "Tab" || !panelRef.current) return;
      const focusable = [...panelRef.current.querySelectorAll("button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex=\"-1\"])")].filter(node => !node.closest("[hidden], [inert]"));
      if (!focusable.length) { event.preventDefault(); panelRef.current.focus(); return; }
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && (document.activeElement === first || !panelRef.current.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !panelRef.current.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    const frame = requestAnimationFrame(() => panelRef.current?.querySelector("[autofocus], input, textarea, select, button")?.focus());
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = previousOverflow;
      const target = restoreRef.current;
      requestAnimationFrame(() => { if (target?.isConnected) target.focus?.(); });
    };
  }, [open]);
  const hidden = reduced
    ? { opacity: 0, x: 0, y: 0, scale: 1 }
    : { opacity: 1, x: travel.x, y: travel.y, scale: 0.14, borderRadius: 22 };
  const shown = { opacity: 1, x: 0, y: 0, scale: 1, borderRadius: 16 };
  return (
    <div className="modal-root">
      <AnimatePresence>
        {open ? (
          <motion.div
            key="veil"
            className="modal-backdrop"
            aria-hidden="true"
            onClick={() => closeRef.current?.()}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0.01 : 0.2, ease: EASE_OUT }}
          />
        ) : null}
        {open ? (
          <motion.div
            key="panel"
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            tabIndex={-1}
            className="modal-panel"
            style={{ maxWidth: width }}
            initial={hidden}
            animate={shown}
            exit={reduced ? { opacity: 0 } : { ...hidden, opacity: 0.55, transition: { duration: 0.2, ease: EASE_OUT } }}
            transition={reduced ? { duration: 0.01 } : { type: "spring", duration: 0.34, bounce: 0.05 }}
          >
            <motion.div
              initial={{ opacity: reduced ? 1 : 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced ? 0.01 : 0.16, delay: reduced ? 0 : 0.05, ease: EASE_OUT }}
            >
              <div className="modal-heading">
                <div>
                  <h2>{title}</h2>
                  {subtitle ? <p>{subtitle}</p> : null}
                </div>
                <button type="button" className="btn btn-ghost btn-icon" onClick={() => closeRef.current?.()} aria-label="关闭">
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="modal-content">{children}</div>
              {footer ? <div className="modal-footer">{footer}</div> : null}
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

export function Empty({ icon = "book", title, hint, action }) {
  return (
    <div className="empty-state">
      <span className="empty-mark" aria-hidden="true"><Icon name={icon} size={18} /></span>
      <p className="empty-title">{title}</p>
      {hint ? <p className="empty-hint">{hint}</p> : null}
      {action}
    </div>
  );
}

export function Spinner({ label = "加载中" }) {
  return <div className="flex items-center justify-center gap-2 py-8 text-ui-sm text-muted-foreground" role="status"><span className="composer__spinner" />{label}</div>;
}

function ToastItem({ item, onDismiss }) {
  const [paused, setPaused] = useState(false);
  const actionUsed = useRef(false);
  const remaining = useRef(item.duration ?? (item.tone === "error" ? 6000 : 3500));
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    if (paused) return undefined;
    const start = Date.now();
    const timer = setTimeout(() => dismissRef.current?.(item.id), remaining.current);
    return () => { clearTimeout(timer); remaining.current = Math.max(0, remaining.current - (Date.now() - start)); };
  }, [item.id, paused]);
  return (
    <motion.div
      layout
      className={`toast-item ${item.tone === "error" ? "toast-item--error" : ""}`}
      role={item.tone === "error" ? "alert" : "status"}
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 6, scale: 0.98 }}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false); }}
    >
      <span className="toast-icon"><Icon name={item.tone === "error" ? "close" : "check"} size={13} /></span>
      <span className="min-w-0 flex-1 break-words">{item.text}</span>
      {item.actionLabel ? <button type="button" className="toast-action" onClick={() => { if (actionUsed.current) return; actionUsed.current = true; item.onAction?.(); onDismiss?.(item.id); }}>{item.actionLabel}</button> : null}
      <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => onDismiss?.(item.id)}><Icon name="close" size={11} /></button>
    </motion.div>
  );
}

export function Toasts({ items, onDismiss }) {
  return <div className="toast-stack"><AnimatePresence initial={false}>{items.map(item => <ToastItem key={item.id} item={item} onDismiss={onDismiss} />)}</AnimatePresence></div>;
}

export function Meter({ value }) {
  const normalized = Math.max(0, Math.min(1, Number(value) || 0));
  return (
    <div className="meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(normalized * 100)}>
      <motion.div initial={false} animate={{ width: `${Math.round(normalized * 100)}%` }} transition={{ type: "spring", stiffness: 180, damping: 24 }} />
    </div>
  );
}

export function Field({ label, hint, children }) {
  return (
    <label className="block">
      {label ? <span className="mb-1 block text-ui-sm font-medium text-ink-soft">{label}</span> : null}
      {children}
      {hint ? <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span> : null}
    </label>
  );
}
