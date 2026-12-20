import { CODEX_BRIDGE_MCP_GET_THREADS, type CodexBridgeThreadPage }
  from '../shared/codexbridge-mcp-protocol.ts';
import type { RunningThreadSummary } from './codexbridge-running-summary.ts';
import { filterRunningOnlyWorkflowRoots } from './codexbridge-thread-order.ts';
import { isReadResponse, isRecord } from './codexbridge-list-validation.ts';
import { isExtensionContextInvalidatedError } from '../shared/extension-context-error.ts';

export async function fetchRunningThreadSummary(targetId: string, priority: 'foreground' | 'background' | 'manual',
  force: boolean, send: (message: unknown) => Promise<unknown>, isCurrent: () => boolean,
  requestedConnectionId: string | null = null): Promise<RunningThreadSummary | null> {
  try {
    const response: unknown = await send({ type: CODEX_BRIDGE_MCP_GET_THREADS, targetId, runningOnly: true,
      refresh: force ? 'force' : 'auto', priority });
    if (!isCurrent()) return null;
    if (!isReadResponse<CodexBridgeThreadPage>(response) || !response.ok
      || !isRecord(response.data) || !Array.isArray(response.data.threads) || response.data.nextCursor !== null) {
      const reason = isReadResponse(response) && !response.ok ? response.reason : null;
      const responseConnectionId = isReadResponse(response)
        ? response.runningSnapshot ? response.runningSnapshot.connectionId : response.connectionId : undefined;
      const connectionId = responseConnectionId === undefined ? requestedConnectionId : responseConnectionId;
      return { targetId, connectionId, threads: null, status: reason === 'running-only-unsupported' ? 'unsupported' : 'error',
        ...(reason ? { failureReason: reason } : { failureReason: 'invalid-response' }) };
    }
    const freshness = response.runningSnapshot?.freshness;
    return { targetId, connectionId: response.runningSnapshot ? response.runningSnapshot.connectionId : requestedConnectionId,
      threads: filterRunningOnlyWorkflowRoots(response.data.threads),
      status: freshness === 'fresh' ? 'ready' : freshness === 'stale' ? 'stale' : 'unknown',
      observedAt: response.runningSnapshot?.observedAt,
      ...(response.runningSnapshot?.reason ? { failureReason: response.runningSnapshot.reason } : {}) };
  } catch (error) {
    return isCurrent() ? { targetId, connectionId: requestedConnectionId, threads: null, status: 'error',
      failureReason: isExtensionContextInvalidatedError(error) ? 'context-invalidated' : 'runtime-unavailable' } : null;
  }
}
