import type { ConversationPanelWatchSelection } from '../shared/conversation-panel-state-repository.ts';
import type { UnifiedConversationNotificationSnapshot } from '../shared/conversation-notifications-protocol.ts';
import type { CodexBridgeWatchSummary } from './codexbridge-watch-summary.ts';
import type { CodexBridgeConnectionState } from './CodexBridgeThreadListPanel.tsx';
import type { RunningThreadSummary } from './codexbridge-running-summary.ts';
import type { PanelRefreshCoordinator } from './panel-refresh-coordinator.ts';

export type CodexBridgeListProps = Readonly<{
  foregroundEnabled?: boolean;
  conversationId?: string | null;
  bridgeWatchSelection?: ConversationPanelWatchSelection | null;
  bridgeEventSelection?: string | null;
  onSelectBridgeWatch?: (selection: ConversationPanelWatchSelection | null) => void;
  onSelectBridgeEvent?: (eventId: string | null) => void;
  onConnectionChange?: (connection: Readonly<{
    state: CodexBridgeConnectionState; targetId: string | null; targetName: string | null; connectionId: string | null;
  }>) => void;
  currentProjectId?: string | null;
  refreshCoordinator: PanelRefreshCoordinator;
  onSummaryChange?: (summary: CodexBridgeWatchSummary | null) => void;
  notificationSnapshot?: UnifiedConversationNotificationSnapshot | null;
  notificationStatus?: 'loading' | 'ready' | 'error';
  notificationOperationBusy?: boolean;
  notificationError?: string | null;
  onAcknowledgeNotifications?: (snapshot: UnifiedConversationNotificationSnapshot) => Promise<boolean>;
  onClearNotifications?: (snapshot: UnifiedConversationNotificationSnapshot) => Promise<boolean>;
  onRunningSummaryChange?: (summary: RunningThreadSummary) => void;
}>;
