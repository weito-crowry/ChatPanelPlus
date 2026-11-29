import { useEffect, useState } from 'react';
import {
  createChromeProjectNamesRepository,
  PROJECT_NAME_METADATA_STORAGE_KEY,
  PROJECT_NAMES_STORAGE_KEY,
} from '../shared/project-names-repository.ts';
import { DEFAULT_PROJECT_PANEL_TITLE, ProjectTitleController } from './project-title-controller.ts';

export function ProjectPanelTitle() {
  const [title, setTitle] = useState(DEFAULT_PROJECT_PANEL_TITLE);

  useEffect(() => {
    const controller = new ProjectTitleController({
      document,
      window,
      repository: createChromeProjectNamesRepository(),
      onTitleChange: setTitle,
    });
    controller.start();
    const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName === 'local' && (PROJECT_NAMES_STORAGE_KEY in changes || PROJECT_NAME_METADATA_STORAGE_KEY in changes)) {
        controller.refreshNow();
      }
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    return () => {
      chrome.storage.onChanged.removeListener(onStorageChanged);
      controller.dispose();
    };
  }, []);

  return <span title={title}>{title}</span>;
}
