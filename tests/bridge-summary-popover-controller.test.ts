import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeSummaryPopoverController } from '../src/content/bridge-summary-popover-controller.ts';

class FakeTimers {
  private now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { callback: () => void; due: number; cancelled: boolean }>();

  readonly schedule = (callback: () => void, delay: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { callback, due: this.now + delay, cancelled: false });
    return id;
  };

  readonly cancel = (handle: unknown): void => {
    const timer = this.timers.get(handle as number);
    if (timer) timer.cancelled = true;
  };

  lastId(): number { return this.nextId - 1; }

  invokeEvenIfCancelled(id: number): void { this.timers.get(id)?.callback(); }

  advanceBy(milliseconds: number): void {
    const end = this.now + milliseconds;
    while (true) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => !timer.cancelled && timer.due <= end)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (!next) break;
      const [id, timer] = next;
      this.now = timer.due;
      timer.cancelled = true;
      timer.callback();
      this.timers.delete(id);
    }
    this.now = end;
  }
}

function createController() {
  const timers = new FakeTimers();
  const changes: Array<string | null> = [];
  const controller = new BridgeSummaryPopoverController((id) => changes.push(id), timers.schedule, timers.cancel);
  return { controller, timers, changes };
}

test('leaving before the hover delay invalidates the pending open callback', () => {
  const { controller, timers } = createController();
  controller.pointerEnter('running');
  const pendingOpen = timers.lastId();

  controller.pointerLeave('running');
  timers.invokeEvenIfCancelled(pendingOpen);
  timers.advanceBy(200);

  assert.equal(controller.activeId, null);
});

test('crossing counters cancels stale opens and only the last hovered counter opens', () => {
  const { controller, timers } = createController();
  controller.pointerEnter('running');
  const staleOpen = timers.lastId();
  timers.advanceBy(80);
  controller.pointerEnter('notification');

  timers.invokeEvenIfCancelled(staleOpen);
  timers.advanceBy(199);
  assert.equal(controller.activeId, null);
  timers.advanceBy(1);

  assert.equal(controller.activeId, 'notification');
});

test('a late leave from the previous trigger cannot close a newer counter', () => {
  const { controller, timers } = createController();
  controller.pointerEnter('running');
  timers.advanceBy(200);
  controller.pointerEnter('watch');
  controller.pointerLeave('running');
  timers.advanceBy(200);

  assert.equal(controller.activeId, 'watch');
});

test('moving from a trigger into its portal cancels the delayed close', () => {
  const { controller, timers } = createController();
  controller.pointerEnter('watch');
  timers.advanceBy(200);
  controller.pointerLeave('watch');
  controller.pointerEnter('watch');
  timers.advanceBy(150);

  assert.equal(controller.activeId, 'watch');
});

test('focus inside the popover keeps it open; blur and Escape close only that counter', () => {
  const { controller, timers } = createController();
  controller.focus('notification');
  controller.blur('notification', true);
  assert.equal(controller.activeId, 'notification');

  controller.close('notification');
  assert.equal(controller.activeId, null);

  controller.pointerEnter('running');
  const staleOpen = timers.lastId();
  controller.close('running');
  timers.invokeEvenIfCancelled(staleOpen);
  assert.equal(controller.activeId, null);
});
