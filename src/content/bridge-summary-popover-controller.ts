export const HOVER_OPEN_DELAY_MS = 200;
const HOVER_CLOSE_DELAY_MS = 140;

type TimerScheduler = (callback: () => void, delay: number) => unknown;
type TimerCanceller = (handle: unknown) => void;

const scheduleTimer: TimerScheduler = (callback, delay) => globalThis.setTimeout(callback, delay);
const cancelTimer: TimerCanceller = (handle) => {
  globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
};

export class BridgeSummaryPopoverController {
  private openTimer: unknown;
  private closeTimer: unknown;
  private pendingOpenId: string | null = null;
  private pendingCloseId: string | null = null;
  private openGeneration = 0;
  private closeGeneration = 0;
  private pointerTarget: string | null = null;
  private currentActiveId: string | null = null;
  private readonly onOpenChange: (id: string | null) => void;
  private readonly schedule: TimerScheduler;
  private readonly cancel: TimerCanceller;

  constructor(
    onOpenChange: (id: string | null) => void,
    schedule: TimerScheduler = scheduleTimer,
    cancel: TimerCanceller = cancelTimer,
  ) {
    this.onOpenChange = onOpenChange;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  get activeId(): string | null { return this.currentActiveId; }

  pointerEnter(id: string, delay = HOVER_OPEN_DELAY_MS): void {
    this.pointerTarget = id;
    this.cancelClose();
    this.cancelOpen();
    if (this.currentActiveId === id) return;

    this.setActive(null);
    const generation = this.openGeneration;
    this.pendingOpenId = id;
    this.openTimer = this.schedule(() => {
      if (generation !== this.openGeneration || this.pendingOpenId !== id || this.pointerTarget !== id) return;
      this.openTimer = undefined;
      this.pendingOpenId = null;
      this.setActive(id);
    }, delay);
  }

  pointerLeave(id: string): void {
    if (this.pointerTarget !== id) return;
    this.pointerTarget = null;
    this.cancelOpen(id);
    this.cancelClose();

    const generation = this.closeGeneration;
    this.pendingCloseId = id;
    this.closeTimer = this.schedule(() => {
      if (generation !== this.closeGeneration || this.pendingCloseId !== id || this.pointerTarget !== null) return;
      this.closeTimer = undefined;
      this.pendingCloseId = null;
      if (this.currentActiveId === id) this.setActive(null);
    }, HOVER_CLOSE_DELAY_MS);
  }

  focus(id: string): void {
    this.cancelOpen();
    this.cancelClose();
    this.setActive(id);
  }

  blur(id: string, focusInsidePopover: boolean): void {
    if (focusInsidePopover) return;
    this.close(id);
  }

  close(id: string): void {
    this.cancelOpen(id);
    this.cancelClose(id);
    if (this.currentActiveId === id) this.setActive(null);
  }

  dispose(): void {
    this.cancelOpen();
    this.cancelClose();
    this.pointerTarget = null;
  }

  private setActive(id: string | null): void {
    if (this.currentActiveId === id) return;
    this.currentActiveId = id;
    this.onOpenChange(id);
  }

  private cancelOpen(id?: string): void {
    if (id !== undefined && this.pendingOpenId !== id) return;
    this.openGeneration += 1;
    if (this.openTimer !== undefined) this.cancel(this.openTimer);
    this.openTimer = undefined;
    this.pendingOpenId = null;
  }

  private cancelClose(id?: string): void {
    if (id !== undefined && this.pendingCloseId !== id) return;
    this.closeGeneration += 1;
    if (this.closeTimer !== undefined) this.cancel(this.closeTimer);
    this.closeTimer = undefined;
    this.pendingCloseId = null;
  }
}
