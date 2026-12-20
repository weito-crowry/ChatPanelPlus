const TITLE_MARKER = '● ';
const BLINK_INTERVAL_MS = 500;
const BLINK_TOGGLE_COUNT = 6;

const ATTENTION_ICON = createIconDataUri('#d32f2f');
const ALTERNATE_ATTENTION_ICON = createIconDataUri('#ffb300');

function createIconDataUri(badgeColor: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="7" fill="#202123"/><circle cx="23" cy="9" r="8" fill="${badgeColor}"/><path d="M23 5.5v6M23 14.5v.2" stroke="#fff" stroke-linecap="round" stroke-width="2.7"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export interface TabCompletionIndicatorOptions {
  readonly document: Pick<Document, 'documentElement' | 'head' | 'title' | 'visibilityState' | 'createElement' | 'addEventListener' | 'removeEventListener'>;
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>;
  readonly createMutationObserver?: (callback: MutationCallback) => MutationObserver;
}

export class TabCompletionIndicator {
  private readonly options: TabCompletionIndicatorOptions;
  private answerUnread = false;
  private notificationUnread = false;
  private notificationConversationId: string | null = null;
  private disposed = false;
  private baseTitle = '';
  private lastWrittenTitle: string | null = null;
  private lastTitleElement: HTMLTitleElement | null = null;
  private titleElementCreatedByIndicator = false;
  private iconLink: HTMLLinkElement | null = null;
  private observedHead: HTMLHeadElement | null = null;
  private headObserver: MutationObserver | null = null;
  private documentElementObserver: MutationObserver | null = null;
  private blinkTimer: number | undefined;
  private blinkPhase = 0;
  private blinkTogglesRemaining = 0;

  constructor(options: TabCompletionIndicatorOptions) {
    this.options = options;
  }

  onAnswerCompleted(): void {
    if (this.disposed || this.options.document.visibilityState !== 'hidden' || this.answerUnread) return;
    this.answerUnread = true;
    this.blinkPhase = 0;
    this.blinkTogglesRemaining = BLINK_TOGGLE_COUNT;
    this.activate();
    this.ensureAttentionIcon();
    this.scheduleBlink();
  }

  setUnreadNotificationCount(conversationId: string | null, count: number | null): void {
    if (this.disposed) return;
    let alreadyMarked = this.notificationUnread;
    if (conversationId !== this.notificationConversationId) {
      this.notificationConversationId = conversationId;
      this.notificationUnread = false;
      if (alreadyMarked) this.clearTitleMarker();
      alreadyMarked = false;
    }
    if (conversationId && Number.isSafeInteger(count) && (count ?? -1) >= 0) this.notificationUnread = count! > 0;
    if (this.notificationUnread) {
      if (!alreadyMarked) this.baseTitle = this.options.document.title;
      this.activate();
      this.writeMarkedTitle();
      if (this.answerUnread) this.ensureAttentionIcon();
      return;
    }
    if (alreadyMarked) this.clearTitleMarker();
    if (this.answerUnread) this.activate();
    else this.deactivateAndRestore();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.answerUnread = false;
    this.notificationUnread = false;
    this.notificationConversationId = null;
    this.deactivateAndRestore();
  }

  private readonly onVisibilityChange = (): void => {
    if (this.options.document.visibilityState === 'visible') this.clearAnswerUnreadState();
  };

  private readonly onFocus = (): void => {
    if (this.options.document.visibilityState === 'visible') this.clearAnswerUnreadState();
  };

  private readonly onPageShow = (): void => {
    if (this.options.document.visibilityState === 'visible') this.clearAnswerUnreadState();
  };

  private readonly onPageHide = (event: Event): void => {
    if (!(event as PageTransitionEvent).persisted) this.dispose();
  };

  private attachLifecycleListeners(): void {
    this.options.document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.options.window.addEventListener('focus', this.onFocus);
    this.options.window.addEventListener('pageshow', this.onPageShow);
    this.options.window.addEventListener('pagehide', this.onPageHide);
  }

  private attachObservers(): void {
    try {
      const root = this.options.document.documentElement;
      if (root && !this.documentElementObserver) {
        this.documentElementObserver = this.createObserver(() => this.onHeadStructureChanged());
        this.documentElementObserver.observe(root, { childList: true });
      }
      this.connectHeadObserver();
    } catch {
      this.headObserver?.disconnect();
      this.headObserver = null;
      this.documentElementObserver?.disconnect();
      this.documentElementObserver = null;
    }
  }

  private createObserver(callback: MutationCallback): MutationObserver {
    return this.options.createMutationObserver?.(callback) ?? new MutationObserver(callback);
  }

  private connectHeadObserver(): void {
    const head = this.options.document.head;
    if (head === this.observedHead) return;
    this.headObserver?.disconnect();
    this.observedHead = head;
    if (!head) return;
    this.headObserver ??= this.createObserver(() => this.onHeadMutated());
    this.headObserver.observe(head, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['rel', 'href', 'sizes'],
    });
  }

  private onHeadStructureChanged(): void {
    if (!this.notificationUnread && !this.answerUnread) return;
    this.connectHeadObserver();
    if (this.notificationUnread) this.syncTitleFromSite();
    if (this.answerUnread) this.ensureAttentionIcon();
  }

  private onHeadMutated(): void {
    if (!this.notificationUnread && !this.answerUnread) return;
    if (this.notificationUnread) this.syncTitleFromSite();
    if (this.answerUnread) this.ensureAttentionIcon();
  }

  private syncTitleFromSite(): void {
    const currentTitle = this.options.document.title;
    const currentElement = this.options.document.head?.querySelector('title') ?? null;
    if (currentElement === this.lastTitleElement && currentTitle === this.lastWrittenTitle) return;
    this.baseTitle = currentTitle;
    this.lastTitleElement = currentElement;
    this.titleElementCreatedByIndicator = false;
    this.writeMarkedTitle();
  }

  private writeMarkedTitle(): void {
    const head = this.options.document.head;
    let titleElement = head?.querySelector('title') as HTMLTitleElement | null ?? null;
    if (!titleElement && head) {
      titleElement = this.options.document.createElement('title') as HTMLTitleElement;
      this.titleElementCreatedByIndicator = true;
      head.appendChild(titleElement);
    }
    this.lastTitleElement = titleElement;
    this.lastWrittenTitle = `${TITLE_MARKER}${this.baseTitle}`;
    if (titleElement) titleElement.textContent = this.lastWrittenTitle;
    else this.options.document.title = this.lastWrittenTitle;
    if (!titleElement) this.lastWrittenTitle = this.options.document.title;
  }

  private ensureAttentionIcon(): void {
    if (!this.answerUnread) return;
    const head = this.options.document.head;
    if (!head) return;
    const icon = this.iconLink ?? this.options.document.createElement('link') as HTMLLinkElement;
    this.iconLink = icon;
    const desiredHref = this.blinkPhase === 0 ? ATTENTION_ICON : ALTERNATE_ATTENTION_ICON;
    if (icon.rel !== 'icon') icon.rel = 'icon';
    if (icon.type !== 'image/svg+xml') icon.type = 'image/svg+xml';
    if (icon.getAttribute('sizes') !== '32x32') icon.setAttribute('sizes', '32x32');
    if (icon.href !== desiredHref) icon.href = desiredHref;
    if (icon.getAttribute('data-cpp-tab-completion-indicator') !== 'true') {
      icon.setAttribute('data-cpp-tab-completion-indicator', 'true');
    }
    if (icon.parentNode !== head || head.lastChild !== icon) head.appendChild(icon);
  }

  private scheduleBlink(): void {
    this.blinkTimer = this.options.window.setTimeout(() => {
      this.blinkTimer = undefined;
      if (!this.answerUnread || this.disposed) return;
      this.blinkTogglesRemaining -= 1;
      this.blinkPhase = this.blinkPhase === 0 ? 1 : 0;
      if (this.blinkTogglesRemaining === 0) this.blinkPhase = 0;
      this.ensureAttentionIcon();
      if (this.blinkTogglesRemaining > 0) this.scheduleBlink();
    }, BLINK_INTERVAL_MS);
  }

  private hasUnreadMarker(): boolean { return this.notificationUnread; }

  private activate(): void {
    this.attachLifecycleListeners();
    this.attachObservers();
  }

  private clearAnswerUnreadState(): void {
    if (!this.answerUnread) return;
    this.answerUnread = false;
    if (this.blinkTimer !== undefined) this.options.window.clearTimeout(this.blinkTimer);
    this.blinkTimer = undefined;
    this.removeAttentionIcon();
    if (this.hasUnreadMarker()) {
      this.writeMarkedTitle();
      this.activate();
      return;
    }
    this.deactivateAndRestore();
  }

  private deactivateAndRestore(): void {
    if (this.blinkTimer !== undefined) this.options.window.clearTimeout(this.blinkTimer);
    this.blinkTimer = undefined;
    this.headObserver?.disconnect();
    this.documentElementObserver?.disconnect();
    this.headObserver = null;
    this.documentElementObserver = null;
    this.observedHead = null;
    this.options.document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.options.window.removeEventListener('focus', this.onFocus);
    this.options.window.removeEventListener('pageshow', this.onPageShow);
    this.options.window.removeEventListener('pagehide', this.onPageHide);
    this.removeAttentionIcon();
    this.restoreTitleIfOwnedValueIsStillCurrent();
    this.baseTitle = '';
    this.lastWrittenTitle = null;
    this.lastTitleElement = null;
    this.titleElementCreatedByIndicator = false;
    this.blinkPhase = 0;
    this.blinkTogglesRemaining = 0;
  }

  private removeAttentionIcon(): void {
    this.iconLink?.remove();
    this.iconLink = null;
  }

  private clearTitleMarker(): void {
    this.restoreTitleIfOwnedValueIsStillCurrent();
    this.baseTitle = '';
    this.lastWrittenTitle = null;
    this.lastTitleElement = null;
    this.titleElementCreatedByIndicator = false;
  }

  private restoreTitleIfOwnedValueIsStillCurrent(): void {
    const titleElement = this.options.document.head?.querySelector('title') ?? null;
    if (titleElement !== this.lastTitleElement || this.options.document.title !== this.lastWrittenTitle) return;
    if (this.titleElementCreatedByIndicator && this.baseTitle === '') titleElement?.remove();
    else if (titleElement) titleElement.textContent = this.baseTitle;
    else this.options.document.title = this.baseTitle;
  }
}
