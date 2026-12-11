/**
 * Draggable panel borders. Each splitter sets one CSS variable on the
 * workspace (a width or height in pixels) and remembers it. Pointer events,
 * so a finger works as well as a mouse.
 */
export interface SplitSpec {
  /** The splitter element. */
  el: HTMLElement;
  /** The CSS variable it sets, on `target`. */
  variable: string;
  target: HTMLElement;
  axis: 'x' | 'y';
  /** +1: dragging right/down grows the panel; -1: shrinks it. */
  sign: 1 | -1;
  min: number;
  max: () => number;
  initial: number;
  onChange?: () => void;
}

export function splitter(spec: SplitSpec): void {
  const key = `shards.split.${spec.variable}`;
  const set = (v: number) => {
    const clamped = Math.round(Math.min(Math.max(v, spec.min), Math.max(spec.min, spec.max())));
    spec.target.style.setProperty(spec.variable, `${clamped}px`);
    return clamped;
  };
  let value = set(Number(localStorage.getItem(key)) || spec.initial);
  spec.el.setAttribute('role', 'separator');
  spec.el.setAttribute('aria-orientation', spec.axis === 'x' ? 'vertical' : 'horizontal');
  spec.el.tabIndex = 0;
  spec.el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    spec.el.setPointerCapture(e.pointerId);
    spec.el.classList.add('dragging');
    const start = spec.axis === 'x' ? e.clientX : e.clientY;
    const from = value;
    const move = (m: PointerEvent) => {
      const d = (spec.axis === 'x' ? m.clientX : m.clientY) - start;
      value = set(from + d * spec.sign);
      spec.onChange?.();
    };
    const up = () => {
      spec.el.classList.remove('dragging');
      spec.el.removeEventListener('pointermove', move);
      spec.el.removeEventListener('pointerup', up);
      spec.el.removeEventListener('pointercancel', up);
      localStorage.setItem(key, String(value));
      spec.onChange?.();
    };
    spec.el.addEventListener('pointermove', move);
    spec.el.addEventListener('pointerup', up);
    spec.el.addEventListener('pointercancel', up);
  });
  spec.el.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 40 : 10;
    const dec = spec.axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const inc = spec.axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== dec && e.key !== inc) return;
    e.preventDefault();
    value = set(value + (e.key === inc ? step : -step) * spec.sign);
    localStorage.setItem(key, String(value));
    spec.onChange?.();
  });
  window.addEventListener('resize', () => {
    value = set(value);
  });
}
