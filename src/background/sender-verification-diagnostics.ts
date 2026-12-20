import { isConversationId } from '../shared/conversation-route.ts';

const CHATGPT_ORIGIN = 'https://chatgpt.com';
const MAX_DIAGNOSTIC_EVENTS = 96;
const MAX_TRACKED_TABS = 64;
const MAX_ANONYMOUS_LABELS = 64;

export type SenderVerificationDiagnosticKind = 'watch-list' | 'conversation-audio-mute';
export type SenderVerificationOriginState = 'missing' | 'invalid' | 'trusted' | 'other';

export type SenderVerificationDiagnosticSender = Readonly<{
  id?: string;
  origin?: string;
  url?: string;
  frameId?: number;
  documentId?: string;
  tab?: Readonly<{ id?: number; url?: string }>;
}>;

export type SenderVerificationDiagnosticInput = Readonly<{
  kind: SenderVerificationDiagnosticKind;
  sender: SenderVerificationDiagnosticSender;
  extensionIdMatched: boolean;
  tabIdValid: boolean;
  frameIdIsTop: boolean;
  senderUrlOrigin: SenderVerificationOriginState;
  tabUrlOrigin: SenderVerificationOriginState;
  expectedConversationId?: string;
  senderConversationId?: string;
  tabConversationId?: string;
  documentCheck?: 'not-needed' | 'confirmed' | 'rejected' | 'unavailable';
  accepted: boolean;
  failedConditions: readonly string[];
}>;

export type SenderVerificationDiagnosticEvent = Readonly<{
  at: string;
  session: string;
  kind: SenderVerificationDiagnosticKind;
  outcome: 'accepted' | 'rejected';
  extensionIdMatched: boolean;
  tabPresent: boolean;
  tabIdValid: boolean;
  tabLabel: string | null;
  frameIdIsTop: boolean;
  frameState: 'top' | 'missing' | 'other';
  senderOriginState: 'absent' | 'trusted' | 'other';
  senderUrlOrigin: SenderVerificationOriginState;
  tabUrlOrigin: SenderVerificationOriginState;
  expectedRouteLabel: string | null;
  senderRouteLabel: string | null;
  tabRouteLabel: string | null;
  senderMatchesExpectedRoute: boolean | null;
  tabMatchesExpectedRoute: boolean | null;
  senderMatchesTabRoute: boolean | null;
  documentLabel: string | null;
  documentIdPresent: boolean;
  sameDocumentAsPreviousRequest: boolean | null;
  documentCheck: 'not-needed' | 'confirmed' | 'rejected' | 'unavailable';
  failedConditions: readonly string[];
}>;

export type SenderVerificationDiagnosticRecorder = Readonly<{
  record: (input: SenderVerificationDiagnosticInput) => void;
}>;

type RecorderOptions = Readonly<{
  now?: () => number;
  emit?: (event: SenderVerificationDiagnosticEvent) => void;
  sessionLabel?: string;
  maxEvents?: number;
  maxTrackedTabs?: number;
  maxLabels?: number;
}>;

type PriorObservation = Readonly<{ signature: string; documentId?: string }>;

function routeLabel(value: string | undefined, labels: Map<string, string>, maxLabels: number): string | null {
  if (!value) return null;
  if (!isConversationId(value)) return 'invalid';
  const existing = labels.get(value);
  if (existing) return existing;
  if (labels.size >= maxLabels) return 'other';
  const label = `R${labels.size + 1}`;
  labels.set(value, label);
  return label;
}

function numberedLabel(value: string | number | undefined, labels: Map<string | number, string>, prefix: string,
  maxLabels: number): string | null {
  if (value === undefined || value === '') return null;
  const existing = labels.get(value);
  if (existing) return existing;
  if (labels.size >= maxLabels) return `${prefix}+`;
  const label = `${prefix}${labels.size + 1}`;
  labels.set(value, label);
  return label;
}

function sameRoute(expected: string | undefined, actual: string | undefined): boolean | null {
  if (!expected) return null;
  if (!isConversationId(expected) || !actual || !isConversationId(actual)) return false;
  return expected === actual;
}

export function createSenderVerificationDiagnostics(options: RecorderOptions = {}): SenderVerificationDiagnosticRecorder {
  const now = options.now ?? Date.now;
  const maxEvents = Math.max(1, Math.min(256, options.maxEvents ?? MAX_DIAGNOSTIC_EVENTS));
  const maxTrackedTabs = Math.max(1, Math.min(128, options.maxTrackedTabs ?? MAX_TRACKED_TABS));
  const maxLabels = Math.max(1, Math.min(128, options.maxLabels ?? MAX_ANONYMOUS_LABELS));
  const session = options.sessionLabel ?? `S${Math.random().toString(36).slice(2, 8)}`;
  const emit = options.emit ?? ((event) => console.info('[ChatPanelPlus sender verification]', event));
  const routeLabels = new Map<string, string>();
  const tabLabels = new Map<number, string>();
  const documentLabels = new Map<string, string>();
  const previousByTab = new Map<string, PriorObservation>();
  let eventCount = 0;

  return {
    record(input) {
      const tabId = input.sender.tab?.id;
      const validTabId = input.tabIdValid && Number.isSafeInteger(tabId) && (tabId ?? -1) >= 0;
      const tabLabel = validTabId ? numberedLabel(tabId, tabLabels, 'T', maxLabels) : null;
      const documentId = input.sender.documentId;
      const documentLabel = documentId ? numberedLabel(documentId, documentLabels, 'D', maxLabels) : null;
      const stateKey = validTabId ? `${input.kind}:${tabId}` : `${input.kind}:unknown-tab`;
      const prior = previousByTab.get(stateKey);
      const sameDocumentAsPreviousRequest = prior?.documentId && documentId
        ? prior.documentId === documentId : null;
      const expectedRouteLabel = routeLabel(input.expectedConversationId, routeLabels, maxLabels);
      const senderRouteLabel = routeLabel(input.senderConversationId, routeLabels, maxLabels);
      const tabRouteLabel = routeLabel(input.tabConversationId, routeLabels, maxLabels);
      const senderOriginState = input.sender.origin === undefined ? 'absent'
        : input.sender.origin === CHATGPT_ORIGIN ? 'trusted' : 'other';
      const frameState = input.frameIdIsTop ? 'top' : input.sender.frameId === undefined ? 'missing' : 'other';
      const event: SenderVerificationDiagnosticEvent = {
        at: new Date(now()).toISOString(),
        session,
        kind: input.kind,
        outcome: input.accepted ? 'accepted' : 'rejected',
        extensionIdMatched: input.extensionIdMatched,
        tabPresent: input.sender.tab !== undefined,
        tabIdValid: input.tabIdValid,
        tabLabel,
        frameIdIsTop: input.frameIdIsTop,
        frameState,
        senderOriginState,
        senderUrlOrigin: input.senderUrlOrigin,
        tabUrlOrigin: input.tabUrlOrigin,
        expectedRouteLabel,
        senderRouteLabel,
        tabRouteLabel,
        senderMatchesExpectedRoute: sameRoute(input.expectedConversationId, input.senderConversationId),
        tabMatchesExpectedRoute: sameRoute(input.expectedConversationId, input.tabConversationId),
        senderMatchesTabRoute: sameRoute(input.senderConversationId, input.tabConversationId),
        documentLabel,
        documentIdPresent: typeof documentId === 'string' && documentId.length > 0,
        sameDocumentAsPreviousRequest,
        documentCheck: input.documentCheck ?? 'not-needed',
        failedConditions: [...input.failedConditions].slice(0, 16),
      };
      const signature = JSON.stringify({ ...event, at: undefined });
      previousByTab.set(stateKey, { signature, ...(documentId ? { documentId } : {}) });
      if (previousByTab.size > maxTrackedTabs) previousByTab.delete(previousByTab.keys().next().value!);
      if (prior?.signature === signature || eventCount >= maxEvents) return;
      eventCount += 1;
      emit(event);
    },
  };
}
