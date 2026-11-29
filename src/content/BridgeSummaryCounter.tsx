import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { calculateBridgeSummaryPopoverPlacement, type BridgeSummaryPopoverPlacement } from './bridge-summary-popover-position.ts';

export { HOVER_OPEN_DELAY_MS } from './bridge-summary-popover-controller.ts';

type Props = Readonly<{
  label: string;
  value: number | string;
  description: string;
  children: ReactNode;
  onActivate?: () => void;
  disabled?: boolean;
  open: boolean;
  onFocus: () => void;
  onBlur: (focusInsidePopover: boolean) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onRequestClose: () => void;
}>;

function samePlacement(left: BridgeSummaryPopoverPlacement | null, right: BridgeSummaryPopoverPlacement): boolean {
  return left !== null && Math.abs(left.top - right.top) < 0.5 && Math.abs(left.left - right.left) < 0.5
    && Math.abs(left.width - right.width) < 0.5 && Math.abs(left.maxHeight - right.maxHeight) < 0.5;
}

export function BridgeSummaryCounter({ label, value, description, children, onActivate, disabled = false,
  open, onFocus, onBlur, onPointerEnter, onPointerLeave, onRequestClose }: Props) {
  const [placement, setPlacement] = useState<BridgeSummaryPopoverPlacement | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const popover = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const ariaLabel = onActivate
    ? `${label} ${value}件。${disabled ? '現在は操作できません。' : description}`
    : `${label} ${value}件。${description}`;

  function handleBlur(event: FocusEvent<HTMLElement>) {
    const focusInsidePopover = event.relatedTarget instanceof Node && Boolean(popover.current?.contains(event.relatedTarget));
    onBlur(focusInsidePopover);
  }

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      onRequestClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onRequestClose, open]);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    const reposition = () => {
      const triggerRect = trigger.current?.getBoundingClientRect();
      const popoverElement = popover.current;
      if (!triggerRect || !popoverElement) return;
      const measuredHeight = popoverElement.getBoundingClientRect().height;
      const next = calculateBridgeSummaryPopoverPlacement(triggerRect, window.innerWidth, window.innerHeight, measuredHeight);
      setPlacement((current) => samePlacement(current, next) ? current : next);
    };
    reposition();
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    const root = trigger.current?.getRootNode();
    const shadowRoot = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root : null;
    shadowRoot?.addEventListener('scroll', reposition, true);
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(reposition) : null;
    if (popover.current) resizeObserver?.observe(popover.current);
    return () => {
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
      shadowRoot?.removeEventListener('scroll', reposition, true);
      resizeObserver?.disconnect();
    };
  }, [open]);

  const triggerProps = {
    ref: (node: HTMLElement | null) => { trigger.current = node; },
    className: 'phase6-counter-trigger',
    'aria-label': ariaLabel,
    'aria-describedby': open ? popoverId : undefined,
    onFocus,
    onBlur: handleBlur,
    onPointerEnter,
    onPointerLeave,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
        event.preventDefault();
        onRequestClose();
      }
    },
  };
  const triggerContent = <><span className="phase6-counter-label">{label}</span><strong>{value}</strong></>;
  const root = trigger.current?.getRootNode();
  const portalRoot = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root : document.body;

  return <div className="phase6-bridge-counter">
    {onActivate
      ? <button {...triggerProps} type="button" aria-disabled={disabled || undefined} aria-expanded={open}
        onClick={() => { if (!disabled) onActivate(); }}>{triggerContent}</button>
      : <div {...triggerProps} role="group" tabIndex={0} aria-expanded={open}>{triggerContent}</div>}
    {open && createPortal(<div ref={popover} id={popoverId} role="tooltip" className="phase6-counter-popover"
      style={placement ? { top: placement.top, left: placement.left, width: placement.width,
        maxHeight: placement.maxHeight, visibility: 'visible' } : { visibility: 'hidden' }}
      onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>
      <strong className="phase6-counter-popover-heading">{label}</strong>
      <div className="phase6-counter-popover-body">{children}</div>
    </div>, portalRoot)}
  </div>;
}
