import type { CodexBridgeThreadListMode } from './codexbridge-request-tracker.ts';

export type AutomaticReadIdentity = Readonly<{
  conversationId: string | null;
  targetId: string;
  listMode: CodexBridgeThreadListMode;
}>;

type PendingSuppression = Readonly<{ token: number; identity: AutomaticReadIdentity | null }>;

export class ManualReadSuppression {
  private sequence = 0;
  private pending: PendingSuppression | null = null;

  begin(): number {
    const token = ++this.sequence;
    this.pending = { token, identity: null };
    return token;
  }

  expect(token: number, identity: AutomaticReadIdentity): void {
    if (this.pending?.token === token) this.pending = { token, identity };
  }

  consume(identity: AutomaticReadIdentity): boolean {
    const pending = this.pending;
    if (!pending) return false;
    this.pending = null;
    return pending.identity !== null
      && pending.identity.conversationId === identity.conversationId
      && pending.identity.targetId === identity.targetId
      && pending.identity.listMode === identity.listMode;
  }

  finish(token: number): void {
    if (this.pending?.token === token && this.pending.identity === null) this.pending = null;
  }
}
