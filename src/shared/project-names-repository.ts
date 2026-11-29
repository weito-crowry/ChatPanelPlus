import { isProjectId, normalizeCachedProjectId } from './project-route.ts';

export const PROJECT_NAMES_STORAGE_KEY = 'chatPanelPlus.projectNames';
export const PROJECT_NAME_METADATA_STORAGE_KEY = 'chatPanelPlus.projectNameMetadata.v1';

export interface ProjectNamesStorageAreaLike {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface ProjectNamesLockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export type ProjectNamesLoadResult =
  | { readonly ok: true; readonly names: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: 'corrupt-data' | 'storage-failed' };

export interface ProjectNamesState {
  readonly names: Readonly<Record<string, string>>;
  readonly automaticNames: Readonly<Record<string, string>>;
  readonly manualNames: Readonly<Record<string, string>>;
  readonly projectIds: readonly string[];
}

export type ProjectNamesStateLoadResult =
  | ({ readonly ok: true } & ProjectNamesState)
  | { readonly ok: false; readonly reason: 'corrupt-data' | 'storage-failed' };

export type ProjectNameSaveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'invalid-entry' | 'conflict' | 'corrupt-data' | 'storage-failed' };

interface NormalizedProjectNames {
  readonly names: Readonly<Record<string, string>>;
  readonly storageNames: Readonly<Record<string, string>>;
  readonly needsMigration: boolean;
}

export interface ProjectNameMetadataState {
  readonly projects: Readonly<Record<string, { readonly manualName?: string }>>;
  readonly manualNames: Readonly<Record<string, string>>;
}

function normalizeName(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

export function formatProjectNameLabel(projectId: string, projectName?: string): string {
  const displayName = projectName ? normalizeName(projectName) : '';
  return `${displayName || '名称未記録'} (${projectId})`;
}

export function normalizeProjectNameMetadata(value: unknown): ProjectNameMetadataState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  if (source.version !== 1 || typeof source.projects !== 'object' || source.projects === null || Array.isArray(source.projects)) return null;

  const projects: Record<string, { readonly manualName?: string }> = {};
  const manualNames: Record<string, string> = {};
  for (const [storedId, rawEntry] of Object.entries(source.projects)) {
    if (!isProjectId(storedId) || typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) return null;
    const projectId = storedId.toLowerCase();
    if (Object.hasOwn(projects, projectId)) return null;
    const entry = rawEntry as Record<string, unknown>;
    if (Object.keys(entry).some((key) => key !== 'manualName')) return null;
    if ('manualName' in entry) {
      if (typeof entry.manualName !== 'string' || !normalizeName(entry.manualName)) return null;
      const manualName = normalizeName(entry.manualName);
      projects[projectId] = { manualName };
      manualNames[projectId] = manualName;
    } else {
      projects[projectId] = {};
    }
  }
  return { projects, manualNames };
}

function normalizeProjectNames(value: unknown): NormalizedProjectNames | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const names: Record<string, string> = {};
  const storageNames: Record<string, string> = {};
  const canonicalNames = new Map<string, string>();
  const legacyNames = new Map<string, Array<{ storedId: string; name: string }>>();
  let needsMigration = false;

  for (const [storedId, projectName] of Object.entries(value)) {
    const projectId = normalizeCachedProjectId(storedId);
    if (!projectId || typeof projectName !== 'string' || !normalizeName(projectName)) return null;
    const normalizedName = normalizeName(projectName);
    if (normalizedName !== projectName) needsMigration = true;
    if (storedId === projectId) {
      canonicalNames.set(projectId, normalizedName);
    } else {
      const entries = legacyNames.get(projectId) ?? [];
      entries.push({ storedId, name: normalizedName });
      legacyNames.set(projectId, entries);
    }
  }

  const projectIds = new Set([...canonicalNames.keys(), ...legacyNames.keys()]);
  for (const projectId of projectIds) {
    const canonicalName = canonicalNames.get(projectId);
    const legacyEntries = legacyNames.get(projectId) ?? [];
    if (canonicalName !== undefined) {
      names[projectId] = canonicalName;
      storageNames[projectId] = canonicalName;
      if (legacyEntries.length > 0) needsMigration = true;
      continue;
    }

    const legacyValues = new Set(legacyEntries.map(({ name }) => name));
    if (legacyValues.size === 1) {
      const name = [...legacyValues][0]!;
      names[projectId] = name;
      storageNames[projectId] = name;
      needsMigration = true;
    } else {
      // Different old slugs are kept until a matching project DOM confirms the current name.
      for (const entry of legacyEntries) storageNames[entry.storedId] = entry.name;
    }
  }
  return { names, storageNames, needsMigration };
}

export class ProjectNamesRepository {
  private readonly area: ProjectNamesStorageAreaLike;
  private readonly locks?: ProjectNamesLockManagerLike;

  constructor(area: ProjectNamesStorageAreaLike, locks?: ProjectNamesLockManagerLike) {
    this.area = area;
    this.locks = locks;
  }

  async loadState(): Promise<ProjectNamesStateLoadResult> {
    const load = async (): Promise<ProjectNamesStateLoadResult> => {
      try {
        const stored = await this.area.get([PROJECT_NAMES_STORAGE_KEY, PROJECT_NAME_METADATA_STORAGE_KEY]);
        const normalized = PROJECT_NAMES_STORAGE_KEY in stored
          ? normalizeProjectNames(stored[PROJECT_NAMES_STORAGE_KEY])
          : { names: {}, storageNames: {}, needsMigration: false };
        const metadata = PROJECT_NAME_METADATA_STORAGE_KEY in stored
          ? normalizeProjectNameMetadata(stored[PROJECT_NAME_METADATA_STORAGE_KEY])
          : { projects: {}, manualNames: {} };
        if (!normalized || !metadata) return { ok: false, reason: 'corrupt-data' };
        if (normalized.needsMigration) {
          try {
            await this.area.set({ [PROJECT_NAMES_STORAGE_KEY]: normalized.storageNames });
          } catch {
            // Keep the validated cache usable even if the best-effort migration write fails.
          }
        }
        const automaticNames = normalized.names;
        const manualNames = metadata.manualNames;
        return {
          ok: true,
          names: { ...automaticNames, ...manualNames },
          automaticNames,
          manualNames,
          projectIds: [...new Set([...Object.keys(automaticNames), ...Object.keys(metadata.projects)])].sort(),
        };
      } catch {
        return { ok: false, reason: 'storage-failed' };
      }
    };

    try {
      return this.locks
        ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, load)
        : await load();
    } catch {
      return { ok: false, reason: 'storage-failed' };
    }
  }

  async loadNames(): Promise<ProjectNamesLoadResult> {
    const state = await this.loadState();
    return state.ok ? { ok: true, names: state.names } : state;
  }

  async registerProjectId(projectId: string): Promise<ProjectNameSaveResult> {
    if (!isProjectId(projectId)) return { ok: false, reason: 'invalid-entry' };
    const canonicalId = projectId.toLowerCase();
    const register = async (): Promise<ProjectNameSaveResult> => {
      try {
        const stored = await this.area.get([PROJECT_NAME_METADATA_STORAGE_KEY]);
        const current = PROJECT_NAME_METADATA_STORAGE_KEY in stored
          ? normalizeProjectNameMetadata(stored[PROJECT_NAME_METADATA_STORAGE_KEY])
          : { projects: {}, manualNames: {} };
        if (!current) return { ok: false, reason: 'corrupt-data' };
        if (Object.hasOwn(current.projects, canonicalId)) return { ok: true };
        await this.area.set({ [PROJECT_NAME_METADATA_STORAGE_KEY]: {
          version: 1,
          projects: { ...current.projects, [canonicalId]: {} },
        } });
        return { ok: true };
      } catch { return { ok: false, reason: 'storage-failed' }; }
    };
    try {
      return this.locks ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, register) : await register();
    } catch { return { ok: false, reason: 'storage-failed' }; }
  }

  async saveManualName(
    projectId: string,
    expectedManualName: string | null,
    projectName: string,
  ): Promise<ProjectNameSaveResult> {
    const manualName = normalizeName(projectName);
    if (!isProjectId(projectId) || !manualName) return { ok: false, reason: 'invalid-entry' };
    const canonicalId = projectId.toLowerCase();
    const expected = expectedManualName === null ? null : normalizeName(expectedManualName);
    const save = async (): Promise<ProjectNameSaveResult> => {
      try {
        const stored = await this.area.get([PROJECT_NAME_METADATA_STORAGE_KEY]);
        const current = PROJECT_NAME_METADATA_STORAGE_KEY in stored
          ? normalizeProjectNameMetadata(stored[PROJECT_NAME_METADATA_STORAGE_KEY])
          : { projects: {}, manualNames: {} };
        if (!current) return { ok: false, reason: 'corrupt-data' };
        if ((current.manualNames[canonicalId] ?? null) !== expected) return { ok: false, reason: 'conflict' };
        await this.area.set({ [PROJECT_NAME_METADATA_STORAGE_KEY]: {
          version: 1,
          projects: { ...current.projects, [canonicalId]: { manualName } },
        } });
        return { ok: true };
      } catch { return { ok: false, reason: 'storage-failed' }; }
    };
    try {
      return this.locks ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, save) : await save();
    } catch { return { ok: false, reason: 'storage-failed' }; }
  }

  async clearManualName(projectId: string, expectedManualName: string): Promise<ProjectNameSaveResult> {
    if (!isProjectId(projectId) || !normalizeName(expectedManualName)) return { ok: false, reason: 'invalid-entry' };
    const canonicalId = projectId.toLowerCase();
    const expected = normalizeName(expectedManualName);
    const clear = async (): Promise<ProjectNameSaveResult> => {
      try {
        const stored = await this.area.get([PROJECT_NAME_METADATA_STORAGE_KEY]);
        const current = PROJECT_NAME_METADATA_STORAGE_KEY in stored
          ? normalizeProjectNameMetadata(stored[PROJECT_NAME_METADATA_STORAGE_KEY])
          : { projects: {}, manualNames: {} };
        if (!current) return { ok: false, reason: 'corrupt-data' };
        if (current.manualNames[canonicalId] !== expected) return { ok: false, reason: 'conflict' };
        await this.area.set({ [PROJECT_NAME_METADATA_STORAGE_KEY]: {
          version: 1,
          projects: { ...current.projects, [canonicalId]: {} },
        } });
        return { ok: true };
      } catch { return { ok: false, reason: 'storage-failed' }; }
    };
    try {
      return this.locks ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, clear) : await clear();
    } catch { return { ok: false, reason: 'storage-failed' }; }
  }

  async deleteProjectMetadata(projectId: string, expectedManualName: string | null): Promise<ProjectNameSaveResult> {
    if (!isProjectId(projectId)) return { ok: false, reason: 'invalid-entry' };
    const canonicalId = projectId.toLowerCase();
    const expected = expectedManualName === null ? null : normalizeName(expectedManualName);
    const remove = async (): Promise<ProjectNameSaveResult> => {
      try {
        const stored = await this.area.get([PROJECT_NAME_METADATA_STORAGE_KEY]);
        const current = PROJECT_NAME_METADATA_STORAGE_KEY in stored
          ? normalizeProjectNameMetadata(stored[PROJECT_NAME_METADATA_STORAGE_KEY])
          : null;
        if (!current) return { ok: false, reason: 'conflict' };
        if (!Object.hasOwn(current.projects, canonicalId)
          || (current.manualNames[canonicalId] ?? null) !== expected) return { ok: false, reason: 'conflict' };
        const projects = { ...current.projects };
        delete projects[canonicalId];
        await this.area.set({ [PROJECT_NAME_METADATA_STORAGE_KEY]: { version: 1, projects } });
        return { ok: true };
      } catch { return { ok: false, reason: 'storage-failed' }; }
    };
    try {
      return this.locks ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, remove) : await remove();
    } catch { return { ok: false, reason: 'storage-failed' }; }
  }

  async saveName(projectId: string, projectName: string): Promise<ProjectNameSaveResult> {
    const normalizedName = normalizeName(projectName);
    if (!isProjectId(projectId) || !normalizedName) return { ok: false, reason: 'invalid-entry' };
    const canonicalId = projectId.toLowerCase();
    const save = () => this.saveUnderLock(canonicalId, normalizedName);
    try {
      return this.locks ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, save) : await save();
    } catch {
      return { ok: false, reason: 'storage-failed' };
    }
  }

  async deleteName(projectId: string, expectedName: string): Promise<ProjectNameSaveResult> {
    if (!isProjectId(projectId) || !normalizeName(expectedName)) return { ok: false, reason: 'invalid-entry' };
    const remove = () => this.deleteUnderLock(projectId.toLowerCase(), expectedName);
    try { return this.locks ? await this.locks.request(`${PROJECT_NAMES_STORAGE_KEY}.write`, remove) : await remove(); }
    catch { return { ok: false, reason: 'storage-failed' }; }
  }

  private async deleteUnderLock(projectId: string, expectedName: string): Promise<ProjectNameSaveResult> {
    try {
      const stored = await this.area.get([PROJECT_NAMES_STORAGE_KEY]);
      const raw = stored[PROJECT_NAMES_STORAGE_KEY];
      if (raw === undefined || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: 'conflict' };
      const normalized = normalizeProjectNames(raw);
      if (!normalized) return { ok: false, reason: 'corrupt-data' };
      const rawNames = raw as Record<string, unknown>;
      const aliases = Object.entries(rawNames).filter(([id]) => normalizeCachedProjectId(id) === projectId);
      if (aliases.length !== 1 || aliases[0]?.[0] !== projectId || aliases[0]?.[1] !== expectedName) {
        return { ok: false, reason: 'conflict' };
      }
      const updated: Record<string, unknown> = { ...rawNames };
      delete updated[projectId];
      await this.area.set({ [PROJECT_NAMES_STORAGE_KEY]: updated });
      return { ok: true };
    } catch { return { ok: false, reason: 'storage-failed' }; }
  }

  private async saveUnderLock(projectId: string, projectName: string): Promise<ProjectNameSaveResult> {
    try {
      const stored = await this.area.get([PROJECT_NAMES_STORAGE_KEY]);
      const current = PROJECT_NAMES_STORAGE_KEY in stored
        ? normalizeProjectNames(stored[PROJECT_NAMES_STORAGE_KEY])
        : { names: {}, storageNames: {}, needsMigration: false };
      if (!current) return { ok: false, reason: 'corrupt-data' };
      if (current.names[projectId] === projectName && !current.needsMigration) return { ok: true };
      const updatedNames: Record<string, string> = { ...current.storageNames };
      for (const storedId of Object.keys(updatedNames)) {
        if (normalizeCachedProjectId(storedId) === projectId) delete updatedNames[storedId];
      }
      updatedNames[projectId] = projectName;
      await this.area.set({
        [PROJECT_NAMES_STORAGE_KEY]: updatedNames,
      });
      return { ok: true };
    } catch {
      return { ok: false, reason: 'storage-failed' };
    }
  }
}

export function createChromeProjectNamesRepository(): ProjectNamesRepository {
  const locks = typeof navigator !== 'undefined' && navigator.locks
    ? { request: <T>(name: string, callback: () => Promise<T>) => navigator.locks.request(name, callback) }
    : undefined;
  return new ProjectNamesRepository(chrome.storage.local, locks);
}
