import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const read = (path) => readFile(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

test('A一覧は取得済みthreadにだけproject cwd filterを適用し、すべてが初期値', async () => {
  const [list, filter] = await Promise.all([
    read('../src/content/CodexBridgeThreadListPanel.tsx'),
    read('../src/content/CodexBridgeProjectFolderFilter.tsx'),
  ]);
  assert.match(list, /<CodexBridgeProjectFolderFilter/);
  assert.match(list, /threads=\{threadsLoaded \? threads : \[\]\}/);
  assert.match(list, /onSelectThread=\{/);
  assert.match(list, /watch=\{watch\}/);
  assert.match(filter, /className=\{?[^\n]*phase6-thread-watch-start/);
  assert.match(filter, /watch\.start\(thread\)/);
  assert.match(filter, /useState\(''\)/);
  assert.match(filter, /filterThreadsByFolderPatterns/);
  assert.match(filter, /一致.*取得済み/s);
  assert.match(filter, /パターン未登録/);
});

test('フォルダ設定storage変更を世代番号で反映し、filter操作でwatch選択やBridge要求を変更しない', async () => {
  const [list, filter] = await Promise.all([
    read('../src/content/CodexBridgeList.tsx'),
    read('../src/content/CodexBridgeProjectFolderFilter.tsx'),
  ]);
  assert.match(filter, /chrome\.storage\.onChanged/);
  assert.match(filter, /generation\.current/);
  assert.match(list, /CODEX_BRIDGE_MCP_GET_THREADS/);
  assert.match(filter, /onSelectThread/);
  assert.doesNotMatch(filter, /CODEX_BRIDGE_WATCH_START|CODEX_BRIDGE_WATCH_STOP|sendMessage/);
});

test('Bridge候補は登録済みIDと手動優先の有効名を使いメタデータ更新を再読込する', async () => {
  const filter = await read('../src/content/CodexBridgeProjectFolderFilter.tsx');
  assert.match(filter, /namesRepository\.current!\.loadState\(\)/);
  assert.match(filter, /names\.projectIds/);
  assert.match(filter, /PROJECT_NAME_METADATA_STORAGE_KEY/);
  assert.match(filter, /formatProjectNameLabel\(id, namesState\.names\[id\]\)/);
  assert.match(filter, /title=\{selectedProject\?\.label/);
});
