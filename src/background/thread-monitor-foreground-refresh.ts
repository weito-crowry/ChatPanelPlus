type RefreshForeground = () => Promise<void>;

export class CodexBridgeForegroundRefreshQueue {
  private readonly extendForeground: () => void;
  private readonly refresh: RefreshForeground;
  private flight: Promise<void> | null = null;
  private pending = false;
  private followUpUsed = false;

  constructor(extendForeground: () => void, refresh: RefreshForeground) {
    this.extendForeground = extendForeground;
    this.refresh = refresh;
  }

  request(): void {
    this.extendForeground();
    if (this.flight) {
      if (!this.followUpUsed) this.pending = true;
      return;
    }
    this.pending = false;
    const flight = this.refreshWindow();
    this.flight = flight;
    void flight.catch(() => {}).then(() => {
      if (this.flight !== flight) return;
      this.flight = null;
      const pending = this.pending;
      this.pending = false;
      this.followUpUsed = false;
      if (pending) this.request();
    });
  }

  private async refreshWindow(): Promise<void> {
    try { await this.refresh(); } catch { /* The next alarm or foreground request retries after worker recovery. */ }
    if (!this.pending) return;
    this.pending = false;
    this.followUpUsed = true;
    try { await this.refresh(); } catch { /* Do not leak a rejected refresh into runtime messaging. */ }
  }
}
