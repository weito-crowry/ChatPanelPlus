import { resolveProjectContext } from './project-context.ts';
import {
  type ProjectNameSaveResult,
  type ProjectNamesState,
  type ProjectNamesStateLoadResult,
} from '../shared/project-names-repository.ts';
import { projectIdFromPathname } from '../shared/project-route.ts';

export const DEFAULT_PROJECT_PANEL_TITLE = 'ChatPanelPlus';
export const UNKNOWN_PROJECT_PANEL_TITLE = '名称未記録';
const ROUTE_POLL_MS = 250;
const DOM_UPDATE_DEBOUNCE_MS = 120;

export interface ProjectNamesRepositoryLike {
  loadState(): Promise<ProjectNamesStateLoadResult>;
  registerProjectId(projectId: string): Promise<ProjectNameSaveResult>;
  saveName(projectId: string, projectName: string): Promise<ProjectNameSaveResult>;
}

export interface ProjectTitleControllerOptions {
  readonly document: Document;
  readonly window: Window;
  readonly repository: ProjectNamesRepositoryLike;
  readonly onTitleChange: (title: string) => void;
  readonly createMutationObserver?: (callback: () => void) => MutationObserver;
}

type NamesStateLoad = ProjectNamesState | null | { readonly stale: true };

export class ProjectTitleController {
  private readonly options: ProjectTitleControllerOptions;
  private readonly observerFactory: (callback: () => void) => MutationObserver;
  private observer: MutationObserver | null = null;
  private routeTimer: number | undefined;
  private domUpdateTimer: number | undefined;
  private pathname: string;
  private projectId: string | null = null;
  private projectNameFromDom: string | null = null;
  private registeredId: string | null = null;
  private namesStateId: string | null = null;
  private namesState: ProjectNamesState | null = null;
  private stateLoad: { id: string; generation: number; sequence: number; promise: Promise<ProjectNamesStateLoadResult> } | null = null;
  private stateLoadSequence = 0;
  private domNameSaveRequested: string | null = null;
  private generation = 0;
  private title = '';
  private started = false;
  private disposed = false;

  constructor(options: ProjectTitleControllerOptions) {
    this.options = options;
    this.pathname = options.window.location.pathname;
    this.observerFactory = options.createMutationObserver ?? ((callback) => new MutationObserver(callback));
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.options.window.addEventListener('popstate', this.onNavigation);
    this.options.window.addEventListener('pageshow', this.onNavigation);
    this.options.window.addEventListener('pagehide', this.onPageHide);
    this.routeTimer = this.options.window.setInterval(this.checkPath, ROUTE_POLL_MS);
    if (this.options.document.documentElement) {
      this.observer = this.observerFactory(this.onDomChange);
      this.observer.observe(this.options.document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-label', 'aria-hidden', 'aria-current', 'href', 'hidden', 'inert', 'style'],
      });
    }
    this.publish(DEFAULT_PROJECT_PANEL_TITLE);
    void this.refresh();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.options.window.removeEventListener('popstate', this.onNavigation);
    this.options.window.removeEventListener('pageshow', this.onNavigation);
    this.options.window.removeEventListener('pagehide', this.onPageHide);
    if (this.routeTimer !== undefined) this.options.window.clearInterval(this.routeTimer);
    if (this.domUpdateTimer !== undefined) this.options.window.clearTimeout(this.domUpdateTimer);
    this.routeTimer = undefined;
    this.domUpdateTimer = undefined;
    this.observer?.disconnect();
    this.observer = null;
  }

  refreshNow(): void {
    if (this.disposed) return;
    this.namesStateId = null;
    void this.refresh(true);
  }

  private readonly onNavigation = (): void => {
    this.updatePath();
    void this.refresh(true);
  };

  private readonly onPageHide = (event: PageTransitionEvent): void => {
    if (!event.persisted) this.dispose();
  };

  private readonly checkPath = (): void => {
    if (this.options.window.location.pathname === this.pathname) return;
    this.updatePath();
    void this.refresh();
  };

  private readonly onDomChange = (): void => {
    if (this.disposed || this.domUpdateTimer !== undefined) return;
    this.domUpdateTimer = this.options.window.setTimeout(() => {
      this.domUpdateTimer = undefined;
      void this.refresh();
    }, DOM_UPDATE_DEBOUNCE_MS);
  };

  private updatePath(): void {
    const nextPath = this.options.window.location.pathname;
    if (nextPath === this.pathname) return;
    this.pathname = nextPath;
    this.generation += 1;
    this.projectId = null;
    this.projectNameFromDom = null;
    this.registeredId = null;
    this.namesStateId = null;
    this.namesState = null;
    this.stateLoad = null;
    this.stateLoadSequence += 1;
    this.domNameSaveRequested = null;
    this.publish(DEFAULT_PROJECT_PANEL_TITLE);
  }

  private async refresh(forceStateReload = false): Promise<void> {
    if (this.disposed) return;
    const context = resolveProjectContext(this.options.document, this.pathname);
    const routeProjectId = projectIdFromPathname(this.pathname);
    const projectId = context?.projectId ?? routeProjectId;
    if (!projectId) {
      if (this.projectId !== null) this.generation += 1;
      this.projectId = null;
      this.projectNameFromDom = null;
      this.publish(DEFAULT_PROJECT_PANEL_TITLE);
      return;
    }

    if (projectId !== this.projectId) {
      this.generation += 1;
      this.projectId = projectId;
      this.projectNameFromDom = null;
      this.registeredId = null;
      this.namesStateId = null;
      this.namesState = null;
      this.stateLoad = null;
      this.stateLoadSequence += 1;
      this.domNameSaveRequested = null;
      this.publish(UNKNOWN_PROJECT_PANEL_TITLE);
    }

    this.projectNameFromDom = context?.projectId === projectId ? context.projectName ?? null : null;
    const generation = this.generation;
    if (this.registeredId !== projectId) {
      this.registeredId = projectId;
      try { await this.options.repository.registerProjectId(projectId); } catch { /* The URL still identifies this project. */ }
    }

    const loaded = await this.loadNamesState(projectId, generation, forceStateReload);
    if (this.disposed
      || generation !== this.generation
      || this.projectId !== projectId) return;
    if (loaded && 'stale' in loaded) return;

    const manualName = loaded?.manualNames[projectId];
    if (manualName) {
      this.publish(manualName);
      this.persistDetectedDomName(projectId, loaded, generation);
      return;
    }
    if (this.projectNameFromDom) {
      this.publish(this.projectNameFromDom);
      this.persistDetectedDomName(projectId, loaded, generation);
      return;
    }
    this.publish(loaded?.automaticNames[projectId] || UNKNOWN_PROJECT_PANEL_TITLE);
  }

  private async loadNamesState(projectId: string, generation: number, force: boolean): Promise<NamesStateLoad> {
    if (!force && this.namesStateId === projectId) return this.namesState;
    let request = this.stateLoad;
    if (force || !request || request.id !== projectId || request.generation !== generation) {
      const sequence = ++this.stateLoadSequence;
      request = { id: projectId, generation, sequence, promise: this.options.repository.loadState() };
      this.stateLoad = request;
    }
    let loaded: ProjectNamesStateLoadResult;
    try { loaded = await request.promise; } catch { return null; }
    if (this.disposed || generation !== this.generation || this.projectId !== projectId) return null;
    if (this.stateLoad?.sequence !== request.sequence) return { stale: true };
    this.namesStateId = projectId;
    this.namesState = loaded.ok ? {
      names: loaded.names,
      automaticNames: loaded.automaticNames,
      manualNames: loaded.manualNames,
      projectIds: loaded.projectIds,
    } : null;
    return this.namesState;
  }

  private persistDetectedDomName(projectId: string, loaded: ProjectNamesState | null, generation: number): void {
    if (!loaded || !this.projectNameFromDom || loaded.automaticNames[projectId] === this.projectNameFromDom
      || this.domNameSaveRequested === this.projectNameFromDom) return;
    this.domNameSaveRequested = this.projectNameFromDom;
    void this.persistDomName(projectId, this.projectNameFromDom, generation);
  }

  private async persistDomName(projectId: string, projectName: string, generation: number): Promise<void> {
    if (this.disposed || this.generation !== generation || this.projectId !== projectId
      || this.projectNameFromDom !== projectName) return;
    const result = await this.options.repository.saveName(projectId, projectName);
    if (!result.ok) {
      if (this.domNameSaveRequested === projectName) this.domNameSaveRequested = null;
      return;
    }
    if (this.disposed || this.generation !== generation || this.projectId !== projectId) return;
    if (this.namesStateId === projectId && this.namesState) {
      this.namesState = {
        ...this.namesState,
        names: this.namesState.manualNames[projectId]
          ? this.namesState.names
          : { ...this.namesState.names, [projectId]: projectName },
        automaticNames: { ...this.namesState.automaticNames, [projectId]: projectName },
        projectIds: [...new Set([...this.namesState.projectIds, projectId])].sort(),
      };
    }
  }

  private publish(title: string): void {
    if (this.title === title) return;
    this.title = title;
    this.options.onTitleChange(title);
  }
}
