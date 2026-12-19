import {
  CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY,
  CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES,
  CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX,
  CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX,
  isWorkflowId,
  isWorkflowLifecycle,
  isWorkflowRunId,
  isCodexBridgeWatchIdentifier,
  type CodexBridgeTerminalEvent,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import { isValidWorkflowTerminalMessage } from './workflow-root-terminal.ts';
import type { LocalStorageLike } from './thread-monitor-storage.ts';

type Identity = Readonly<{
  eventId: string;
  connectionId: string;
  targetId: string;
  threadId: string;
  turnId: string;
  workflowId: string;
  runId: string;
  workflowLifecycle: string;
  businessStatus: string | null;
  terminalEvidenceSource: 'persisted_workflow_run';
}>;

type CacheEntry = Identity & Readonly<{ text: string; reflected: boolean; storedAt: string }>;
type CacheState = Readonly<{ version: 1; items: readonly CacheEntry[] }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function eventIdentity(event: CodexBridgeTerminalEvent): Identity | null {
  if (event.taskKind !== 'workflow_root' || !isWorkflowId(event.workflowId) || !isWorkflowRunId(event.runId)
    || event.threadId !== `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${event.workflowId}`
    || event.turnId !== `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${event.runId}`
    || !isWorkflowLifecycle(event.workflowLifecycle) || event.terminalEvidenceSource !== 'persisted_workflow_run'
    || (event.businessStatus !== null && typeof event.businessStatus !== 'string')) return null;
  return {
    eventId: event.eventId, connectionId: event.connectionId, targetId: event.targetId,
    threadId: event.threadId, turnId: event.turnId, workflowId: event.workflowId, runId: event.runId,
    workflowLifecycle: event.workflowLifecycle, businessStatus: event.businessStatus ?? null,
    terminalEvidenceSource: 'persisted_workflow_run',
  };
}

function isCacheEntry(value: unknown): value is CacheEntry {
  if (!isRecord(value)) return false;
  return isCodexBridgeWatchIdentifier(value.eventId) && value.eventId.length <= 96
    && isCodexBridgeWatchIdentifier(value.connectionId) && value.connectionId.length <= 96
    && isCodexBridgeWatchIdentifier(value.targetId) && isCodexBridgeWatchIdentifier(value.threadId)
    && isCodexBridgeWatchIdentifier(value.turnId)
    && isWorkflowId(value.workflowId) && isWorkflowRunId(value.runId)
    && value.threadId === `codexbridge-workflow-run:v1:${value.workflowId}`
    && value.turnId === `codexbridge-workflow-turn:v1:${value.runId}`
    && isWorkflowLifecycle(value.workflowLifecycle)
    && (value.businessStatus === null || (typeof value.businessStatus === 'string' && value.businessStatus.length <= 80))
    && value.terminalEvidenceSource === 'persisted_workflow_run'
    && isValidWorkflowTerminalMessage(value.text) && typeof value.reflected === 'boolean'
    && typeof value.storedAt === 'string' && value.storedAt.length <= 40 && Number.isFinite(Date.parse(value.storedAt));
}

function readCache(value: unknown): CacheState {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items)) return { version: 1, items: [] };
  const seen = new Set<string>();
  const items = value.items.filter(isCacheEntry).filter((entry) => {
    const key = `${entry.eventId}\u0000${entry.connectionId}\u0000${entry.targetId}\u0000${entry.threadId}\u0000${entry.turnId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { version: 1, items };
}

function matches(left: Identity, right: Identity): boolean {
  return left.eventId === right.eventId && left.connectionId === right.connectionId && left.targetId === right.targetId
    && left.threadId === right.threadId && left.turnId === right.turnId && left.workflowId === right.workflowId
    && left.runId === right.runId && left.workflowLifecycle === right.workflowLifecycle
    && left.businessStatus === right.businessStatus && left.terminalEvidenceSource === right.terminalEvidenceSource;
}

function encodedBytes(state: CacheState): number {
  return new TextEncoder().encode(JSON.stringify({ [CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]: state })).byteLength;
}

export class CodexBridgeWorkflowTerminalCache {
  private readonly area: LocalStorageLike;
  private tail: Promise<void> = Promise.resolve();

  constructor(area: LocalStorageLike) { this.area = area; }

  async read(event: CodexBridgeTerminalEvent): Promise<string | null> {
    const identity = eventIdentity(event);
    if (!identity) return null;
    return this.serialize(async () => {
      const stored = await this.area.get([CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]);
      const entry = readCache(stored[CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]).items
        .find((candidate) => matches(candidate, identity));
      return entry?.text ?? null;
    });
  }

  save(event: CodexBridgeTerminalEvent, text: string): Promise<boolean> {
    const identity = eventIdentity(event);
    if (!identity || !isValidWorkflowTerminalMessage(text)) return Promise.resolve(false);
    return this.serialize(async () => {
      const existing = await this.readCache();
      const old = existing.items.find((entry) => matches(entry, identity));
      const entry: CacheEntry = {
        ...identity, text, reflected: old?.reflected ?? false, storedAt: old?.storedAt ?? event.detectedAt,
      };
      if (encodedBytes({ version: 1, items: [entry] }) > CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES) return false;
      const items = existing.items.filter((candidate) => !matches(candidate, identity));
      items.push(entry);
      while (encodedBytes({ version: 1, items }) > CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES) {
        const removable = items.filter((candidate) => candidate !== entry)
          .sort((left, right) => Number(right.reflected) - Number(left.reflected)
            || Date.parse(left.storedAt) - Date.parse(right.storedAt))[0];
        if (!removable) return false;
        items.splice(items.indexOf(removable), 1);
      }
      return this.write({ version: 1, items });
    });
  }

  markReflected(event: CodexBridgeTerminalEvent): Promise<boolean> {
    const identity = eventIdentity(event);
    if (!identity) return Promise.resolve(false);
    return this.serialize(async () => {
      const state = await this.readCache();
      const index = state.items.findIndex((entry) => matches(entry, identity));
      if (index < 0 || state.items[index]!.reflected) return index >= 0;
      const items = [...state.items];
      items[index] = { ...items[index]!, reflected: true };
      return this.write({ version: 1, items });
    });
  }

  private async readCache(): Promise<CacheState> {
    const stored = await this.area.get([CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]);
    return readCache(stored[CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]);
  }

  private async write(state: CacheState): Promise<boolean> {
    try {
      await this.area.set({ [CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]: state });
      return true;
    } catch { return false; }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
