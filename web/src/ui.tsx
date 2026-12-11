import { AlertCircle, ArrowLeft, ChevronRight, CircleCheck, Copy, FileText, LoaderCircle, X } from "lucide-react";
import { type FormEvent, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { errorMessage, labelOf } from "./api";
import { Flip, gsap, MOTION_EASE, MotionPreference, useGSAP, useScrollReveal } from "./motion";

export function Page({ title, description, actions, children, back }: { title: string; description?: string; actions?: ReactNode; children: ReactNode; back?: { to: string; label: string } }) {
  const section = useRef<HTMLElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !section.current) return;
    const heading = section.current.querySelector(".page-heading");
    const cards = section.current.querySelectorAll(":scope > .stats-strip > div, :scope > .filter-toolbar, :scope > .project-cards > .project-card, :scope > .capture-layout > *, :scope > .library-grid > *, :scope > .reading-grid > *, :scope > .settings-layout > *, :scope > .conversation-layout > *");
    const tl = gsap.timeline({ defaults: { ease: MOTION_EASE.out, clearProps: "transform,opacity" } });
    if (heading) tl.from(heading, { y: 8, opacity: 0.6, duration: 0.3 }, 0);
    if (cards.length) {
      tl.from(cards, {
        y: 12,
        opacity: 0,
        duration: 0.36,
        stagger: Math.min(0.045, 0.24 / cards.length),
      }, 0.04);
    }
  }, { scope: section, dependencies: [reduced], revertOnUpdate: true });
  useScrollReveal(section, ".content-section, .data-section");

  return <section className="page" ref={section}>
    {back && <Link className="back-link" to={back.to}><ArrowLeft size={15} />{back.label}</Link>}
    <header className="page-heading"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</header>
    {children}
  </section>;
}

export function Empty({ title, body, action }: { title: string; body?: string; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><FileText size={23} strokeWidth={1.6} /></span><h2>{title}</h2>{body && <p>{body}</p>}{action}</div>;
}

export function ErrorBox({ message, retry }: { message?: string; retry?: () => void }) {
  return message ? <div className="notice error" role="alert"><AlertCircle size={17} /> <span>{message}</span>{retry && <button className="link-button" onClick={retry}>重试</button>}</div> : null;
}

export function Notice({ children, success = false }: { children: ReactNode; success?: boolean }) {
  return <div className="notice" role="status">{success ? <CircleCheck size={17} /> : <AlertCircle size={17} />}<span>{children}</span></div>;
}

export function Loading({ label = "正在加载" }: { label?: string }) {
  return <div className="loading" role="status"><LoaderCircle size={17} className="spin" />{label}…</div>;
}

export function Badge({ value }: { value?: string }) {
  return <span className={value === "verified" || value === "completed" ? "badge badge-positive" : "badge"}>{labelOf(value)}</span>;
}

export function Tags({ tags, links = false }: { tags?: string[]; links?: boolean }) {
  return <div className="tags">{tags?.map(tag => links ? <Link className="tag" key={tag} to={"/library?tag=" + encodeURIComponent(tag)}>{tag}</Link> : <span className="tag" key={tag}>{tag}</span>)}</div>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Segmented({ values, value, onChange, label }: { values: Array<[string, string]>; value: string; onChange: (value: string) => void; label: string }) {
  const group = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  const reduced = useContext(MotionPreference);
  const optionLayout = values.map(([id, name]) => id + ":" + name).join("|");

  useGSAP(() => {
    const element = group.current;
    const marker = indicator.current;
    const selected = element?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    if (!element || !marker || !selected) return;

    function place(animate: boolean) {
      if (!marker || !selected) return;
      const next = {
        left: selected.offsetLeft + "px", top: selected.offsetTop + "px",
        width: selected.offsetWidth + "px", height: selected.offsetHeight + "px",
      };
      if (next.left === marker.style.left && next.top === marker.style.top &&
          next.width === marker.style.width && next.height === marker.style.height) return;

      Flip.killFlipsOf(marker);
      const previous = animate && marker.dataset.ready === "true" ? Flip.getState(marker) : null;
      Object.assign(marker.style, next);
      marker.dataset.ready = "true";
      if (previous) Flip.from(previous, { duration: .28, ease: MOTION_EASE.smooth });
    }

    place(!reduced);
    const resize = new ResizeObserver(() => place(false));
    resize.observe(element);
    resize.observe(selected);
    return () => resize.disconnect();
  }, { scope: group, dependencies: [value, optionLayout, reduced], revertOnUpdate: true });

  return <div ref={group} className="segmented" role="group" aria-label={label}>
    <span ref={indicator} className="segmented-indicator" aria-hidden="true" />
    {values.map(([id, name]) => <button key={id} type="button" aria-pressed={id === value} onClick={() => onChange(id)}>{name}</button>)}
  </div>;
}

export function Row({ title, subtitle, icon, meta, to, onClick }: { title: ReactNode; subtitle?: ReactNode; icon?: ReactNode; meta?: ReactNode; to?: string; onClick?: () => void }) {
  const contents = <>{icon && <span className="row-icon">{icon}</span>}<span className="row-text"><strong>{title}</strong>{subtitle && <span>{subtitle}</span>}</span>{meta && <span className="row-meta">{meta}</span>}{(to || onClick) && <ChevronRight className="row-chevron" size={15} />}</>;
  if (to) return <Link to={to} className="row row-action">{contents}</Link>;
  if (onClick) return <button type="button" className="row row-action" onClick={onClick}>{contents}</button>;
  return <div className="row">{contents}</div>;
}

export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !ref.current) return;
    gsap.from(ref.current, { y: 14, scale: .974, opacity: 0, duration: .26, ease: MOTION_EASE.out, clearProps: "transform,opacity" });
  }, { scope: ref, dependencies: [reduced], revertOnUpdate: true });
  useEffect(() => {
    const dialog = ref.current;
    previous.current = document.activeElement as HTMLElement;
    dialog?.showModal();
    return () => { dialog?.close(); previous.current?.focus(); };
  }, []);
  return <dialog ref={ref} className="dialog" aria-labelledby={titleId} data-dialog-motion onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose(); } }}>
    <div className="dialog-heading"><h2 id={titleId}>{title}</h2><button className="icon-button" aria-label="关闭" onClick={onClose}><X size={19} /></button></div>
    <div className="dialog-content">{children}</div>
    {footer && <div className="dialog-footer">{footer}</div>}
  </dialog>;
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className="button small ghost" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch { setCopied(false); } }}><Copy size={14} />{copied ? "已复制" : "复制"}</button>;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function run<T>(action: () => Promise<T>, succeeded?: (data: T) => void) {
    if (busy) return Promise.resolve();
    setError("");
    setBusy(true);
    return action().then(succeeded).catch(reason => setError(errorMessage(reason))).finally(() => setBusy(false));
  }
  return { busy, error, setError, run };
}

export function submit(fn: () => void) {
  return (event: FormEvent) => { event.preventDefault(); fn(); };
}
