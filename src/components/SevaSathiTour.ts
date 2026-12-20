import standUrl from '../assets/seva-sathi-stand.svg';
import walkUrl from '../assets/seva-sathi-walk.svg';
import stillUrl from '../assets/seva-sathi-static.svg';
import './sevaSathiTour.css';

const SESSION_KEY = 'cisf-seva-sathi-tour-v1';
let sessionSeen = false;
const STOPS = [
  { key: 'developer', title: 'Meet the developer', message: 'Designed and developed by ASI/Min Pawan Kumar Choubey.' },
  { key: 'updated', title: 'Medical data updated', message: 'Look here for the latest medical register update date and time.' },
  { key: 'claim', title: 'Check your medical claim', message: 'Tap Check Claim Status to track your claim. No login required.' },
  { key: 'form', title: 'Download your claim form', message: 'Get the medical claim form as a free PDF using this button.' },
] as const;

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, Math.max(low, high)));
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string) => {
  const element = document.createElement(tag);
  element.className = cls;
  return element;
};

/** Presentation only. No API, database, analytics or account access. */
export function mountSevaSathiTour(root: HTMLElement): () => void {
  const layer = make('div', 'ss-tour-layer');
  layer.setAttribute('data-seva-sathi-layer', '');
  const controls = make('button', 'ss-tour-control');
  controls.type = 'button';
  const ring = make('div', 'ss-tour-ring');
  ring.setAttribute('aria-hidden', 'true');
  const group = make('div', 'ss-tour-group');
  const figure = make('div', 'ss-tour-figure');
  const avatar = make('img', 'ss-tour-avatar');
  avatar.alt = '';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.src = standUrl;
  avatar.draggable = false;
  const oops = make('span', 'ss-tour-oops');
  oops.textContent = 'Oops!';
  oops.setAttribute('aria-hidden', 'true');
  figure.append(avatar, oops);
  const bubble = make('div', 'ss-tour-bubble');
  bubble.setAttribute('role', 'status');
  bubble.setAttribute('aria-live', 'polite');
  const title = make('strong', 'ss-tour-title');
  const message = make('span', 'ss-tour-message');
  bubble.append(title, message);
  group.append(figure, bubble);
  const ns = 'http://www.w3.org/2000/svg';
  const lines = document.createElementNS(ns, 'svg');
  lines.setAttribute('class', 'ss-tour-arrow');
  lines.setAttribute('aria-hidden', 'true');
  const arrow = document.createElementNS(ns, 'path');
  arrow.setAttribute('fill', 'none');
  arrow.setAttribute('stroke', '#f5b61b');
  arrow.setAttribute('stroke-width', '3.5');
  arrow.setAttribute('stroke-linecap', 'round');
  arrow.setAttribute('stroke-linejoin', 'round');
  const head = document.createElementNS(ns, 'path');
  head.setAttribute('fill', '#f5b61b');
  lines.append(arrow, head);
  layer.append(ring, lines, group, controls);
  document.body.append(layer);

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let seen = sessionSeen;
  try { seen ||= sessionStorage.getItem(SESSION_KEY) === '1'; } catch { /* private browsing */ }
  let active = false, disposed = false, moving = false, autoScrollPending = false;
  let step = 0;
  let raf = 0;
  let target: HTMLElement | null = null;
  const timers = new Set<number>();
  const later = (cb: () => void, ms: number) => {
    const id = window.setTimeout(() => { timers.delete(id); if (!disposed) cb(); }, ms);
    timers.add(id);
  };
  const clearTimers = () => { timers.forEach(id => window.clearTimeout(id)); timers.clear(); };
  const markSeen = () => {
    seen = true;
    sessionSeen = true;
    try { sessionStorage.setItem(SESSION_KEY, '1'); } catch { /* private browsing */ }
  };
  const setControl = () => {
    controls.textContent = active ? '✕ Skip tour' : seen ? '↻ Seva Sathi • Replay tour' : 'Seva Sathi • Start tour';
    controls.setAttribute('aria-label', active ? 'Skip Seva Sathi guided tour' : 'Start Seva Sathi guided tour');
  };
  const stop = (remember = true) => {
    clearTimers();
    if (autoScrollPending) { window.scrollTo({ top: window.scrollY, left: window.scrollX, behavior: 'auto' }); autoScrollPending = false; }
    cancelAnimationFrame(raf);
    raf = 0;
    if (remember) markSeen();
    active = false;
    moving = false;
    target = null;
    group.classList.remove('ss-tour-walking', 'ss-tour-trip', 'ss-tour-hop', 'ss-tour-visible');
    layer.classList.remove('ss-tour-active', 'ss-tour-settled');
    title.textContent = '';
    message.textContent = '';
    setControl();
  };

  const position = (showArrow: boolean) => {
    if (!target?.isConnected || !active) return;
    const r = target.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (r.bottom < 0 || r.top > vh || r.width <= 0 || r.height <= 0) {
      layer.classList.remove('ss-tour-settled');
      return;
    }
    const margin = 12;
    const mobile = vw < 600;
    const width = Math.min(vw - 2 * margin, mobile ? 318 : 420);
    group.style.width = width + 'px';
    // Keep the speech bubble and mascot clear of the highlighted control.
    const height = group.offsetHeight || (mobile ? 116 : 154);
    const gap = 23;
    const above = r.top > height + gap + margin && (r.bottom + gap + height > vh - margin || r.top > vh * .55);
    const desiredY = above ? r.top - height - gap : r.bottom + gap;
    const y = clamp(desiredY, margin, vh - height - margin);
    const x = clamp(r.left + r.width / 2 - width / 2, margin, vw - width - margin);
    group.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
    Object.assign(ring.style, {
      left: Math.max(3, r.left - 4) + 'px', top: Math.max(3, r.top - 4) + 'px',
      width: Math.max(0, Math.min(vw - 6, r.width + 8)) + 'px',
      height: r.height + 8 + 'px',
    });
    if (!showArrow) return;
    // Draw a short vertical/diagonal pointer from the speech bubble, not over its target.
    const tx = clamp(r.left + r.width * .52, 14, vw - 14);
    const ty = above ? Math.max(8, r.top - 6) : Math.min(vh - 8, r.bottom + 6);
    const sx = clamp(tx, x + width * .35, x + width - 18);
    const sy = above ? y + height : y;
    const dx = tx - sx, dy = ty - sy;
    const len = Math.hypot(dx, dy);
    if (len < 8 || Math.abs(dy) < 4) {
      arrow.setAttribute('d', '');
      head.setAttribute('d', '');
    } else {
      arrow.setAttribute('d', 'M' + sx + ' ' + sy + ' Q' + sx + ' ' + ((sy + ty) / 2) + ' ' + tx + ' ' + ty);
      const angle = Math.atan2(ty - sy, tx - sx);
      const ax = tx - 10 * Math.cos(angle), ay = ty - 10 * Math.sin(angle);
      const bx = 5 * Math.sin(angle), by = -5 * Math.cos(angle);
      head.setAttribute('d', 'M' + tx + ' ' + ty + ' L' + (ax + bx) + ' ' + (ay + by) + ' L' + (ax - bx) + ' ' + (ay - by) + ' Z');
    }
    layer.classList.add('ss-tour-settled');
  };

  const schedulePosition = () => {
    if (!active || !target || raf) return;
    raf = requestAnimationFrame(() => { raf = 0; position(!moving); });
  };
  const runStep = (first: boolean) => {
    if (!active || disposed) return;
    if (step >= STOPS.length) { stop(); return; }
    const item = STOPS[step];
    target = root.querySelector<HTMLElement>('[data-seva-sathi="' + item.key + '"]');
    if (!target) { step++; runStep(first); return; }
    moving = !first && !reduced.matches;
    layer.classList.remove('ss-tour-settled');
    group.classList.remove('ss-tour-walking', 'ss-tour-trip', 'ss-tour-hop');
    title.textContent = item.title;
    message.textContent = item.message;
    group.classList.add('ss-tour-visible');
    if (moving) {
      avatar.src = walkUrl;
      group.classList.add('ss-tour-walking', step % 2 === 1 ? 'ss-tour-trip' : 'ss-tour-hop');
    } else {
      avatar.src = reduced.matches ? stillUrl : standUrl;
    }

    const r = target.getBoundingClientRect();
    const needsScroll = r.top < 16 || r.bottom > window.innerHeight - 70;
    if (needsScroll) {
      // This is part of the guided tour only. Manual interaction immediately stops the tour.
      autoScrollPending = !reduced.matches;
      target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reduced.matches ? 'auto' : 'smooth' });
    }
    if (!needsScroll) position(false);
    later(() => { position(false); }, needsScroll && !reduced.matches ? 580 : 0);
    const travelTime = reduced.matches ? 120 : moving ? 1650 : needsScroll ? 650 : 80;
    later(() => {
      moving = false;
      autoScrollPending = false;
      avatar.src = reduced.matches ? stillUrl : standUrl;
      group.classList.remove('ss-tour-walking', 'ss-tour-trip', 'ss-tour-hop');
      position(true);
      later(() => { step++; runStep(false); }, 4300);
    }, travelTime);
  };
  const start = () => {
    if (disposed || active) return;
    clearTimers();
    markSeen();
    active = true;
    step = 0;
    layer.classList.add('ss-tour-active');
    setControl();
    runStep(true);
  };
  const interrupt = (event: Event) => {
    if (event.target instanceof Node && controls.contains(event.target)) return;
    if (active || timers.size) stop();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { if (active) stop(); return; }
    if (['Tab', 'Enter', ' ', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(event.key)) interrupt(event);
  };
  const onVisibility = () => { if (document.hidden && (active || timers.size)) stop(); };
  const onControl = () => { if (active) stop(); else start(); };
  const onMotionPreference = () => { if (active) stop(); };

  controls.addEventListener('click', onControl);
  window.addEventListener('scroll', schedulePosition, { passive: true });
  window.addEventListener('resize', schedulePosition, { passive: true });
  window.addEventListener('wheel', interrupt, { passive: true, capture: true });
  window.addEventListener('touchstart', interrupt, { passive: true, capture: true });
  window.addEventListener('pointerdown', interrupt, { passive: true, capture: true });
  window.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onVisibility);
  reduced.addEventListener('change', onMotionPreference);
  setControl();
  if (!seen && !reduced.matches) later(start, 1000);

  return () => {
    disposed = true;
    clearTimers();
    if (autoScrollPending) { window.scrollTo({ top: window.scrollY, left: window.scrollX, behavior: 'auto' }); autoScrollPending = false; }
    cancelAnimationFrame(raf);
    controls.removeEventListener('click', onControl);
    window.removeEventListener('scroll', schedulePosition);
    window.removeEventListener('resize', schedulePosition);
    window.removeEventListener('wheel', interrupt, true);
    window.removeEventListener('touchstart', interrupt, true);
    window.removeEventListener('pointerdown', interrupt, true);
    window.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisibility);
    reduced.removeEventListener('change', onMotionPreference);
    layer.remove();
  };
}
