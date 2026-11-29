import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProjectContext } from '../src/content/project-context.ts';
import {
  FakeProjectDocument,
  FakeProjectElement,
  PROJECT_ALPHA_ID,
  PROJECT_BETA_ID,
  PROJECT_DELTA_ID,
  PROJECT_GAMMA_ID,
  projectConversationLink,
  projectLink,
} from './project-dom-fixture.ts';

function folderRow(name: string): FakeProjectElement {
  return new FakeProjectElement('div', { role: 'button', class: 'sidebar-item group/folder-row' }, name);
}

function projectListItemAtDepth(depth: number, ...children: FakeProjectElement[]): FakeProjectElement {
  const commonFolderGroup = new FakeProjectElement('div', { class: 'flex flex-col gap-px' });
  commonFolderGroup.append(...children);
  let branch = commonFolderGroup;
  for (let level = 0; level < depth; level += 1) branch = new FakeProjectElement('div', { class: 'flex gap-px x7a1' }).append(branch);
  return new FakeProjectElement('div', { role: 'listitem' }).append(branch);
}

function projectListItem(...children: FakeProjectElement[]): FakeProjectElement {
  return projectListItemAtDepth(3, ...children);
}

test('slug付きProject chat URLでcanonical IDを照合して正式Projectリンク名を使う', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    projectConversationLink(PROJECT_GAMMA_ID, 'chat-1', '会話タイトル', true),
    projectConversationLink(PROJECT_BETA_ID, 'chat-2', '別Projectの会話'),
    projectLink(PROJECT_GAMMA_ID, 'ExampleProject'),
    projectLink(PROJECT_BETA_ID, '別Project'),
  );
  document.body.append(navigation);

  const mainHeader = new FakeProjectElement('header');
  mainHeader.append(projectLink(PROJECT_GAMMA_ID, 'コンテンツへスキップ'));
  document.main!.append(mainHeader, new FakeProjectElement('h1', {}, '会話タイトル'));

  const context = resolveProjectContext(
    document as unknown as Document,
    `/g/${PROJECT_GAMMA_ID}-example-project/c/chat-1`,
  );
  assert.equal(context?.projectId, PROJECT_GAMMA_ID);
  assert.equal(context?.projectName, 'ExampleProject');
});

test('別のsidebar行に同じ表示文字列があってもmain内projectリンク名を確定しない', () => {
  const document = new FakeProjectDocument();
  const sidebar = new FakeProjectElement('div', { role: 'button', class: 'sidebar-item' }, 'SampleProject');
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    projectConversationLink(PROJECT_DELTA_ID, 'chat-1', 'Sample chat', true),
    projectConversationLink(PROJECT_BETA_ID, 'other-chat', '別Projectの会話'),
    projectLink(PROJECT_BETA_ID, '別Project'),
  );
  document.body.append(sidebar, navigation);
  document.main!.append(projectLink(PROJECT_DELTA_ID, 'SampleProject'));

  const context = resolveProjectContext(
    document as unknown as Document,
    `/g/${PROJECT_DELTA_ID}-sample-project/c/chat-1`,
  );
  assert.equal(context?.projectId, PROJECT_DELTA_ID);
  assert.equal(context?.projectName, undefined);
});

test('main内の同IDスキップリンクはsidebar Project名で裏付けられなければ採用しない', () => {
  const document = new FakeProjectDocument();
  document.body.append(new FakeProjectElement('div', { role: 'button', class: 'sidebar-item' }, 'SampleProject'));
  document.main!.append(projectLink(PROJECT_DELTA_ID, 'コンテンツへスキップ'));

  const context = resolveProjectContext(
    document as unknown as Document,
    `/g/${PROJECT_DELTA_ID}-sample-project/c/chat-1`,
  );
  assert.equal(context?.projectId, PROJECT_DELTA_ID);
  assert.equal(context?.projectName, undefined);
});

test('URLにslugがなくてもURLのProject IDと同じsidebar表示リンク名を取得する', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(projectLink(PROJECT_ALPHA_ID, 'Alpha計画'));
  document.body.append(navigation);

  const context = resolveProjectContext(
    document as unknown as Document,
    `/g/${PROJECT_ALPHA_ID}/c/chat-1`,
  );
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, 'Alpha計画');
});

test('URLにProject IDがない会話ではaria-current pageの一致する会話リンクだけから所属を解決する', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
    projectConversationLink(PROJECT_BETA_ID, 'chat-2', '別Projectの会話'),
    projectLink(PROJECT_ALPHA_ID, 'Alpha計画'),
    projectLink(PROJECT_BETA_ID, 'Beta計画'),
  );
  document.body.append(navigation);

  const context = resolveProjectContext(document as unknown as Document, '/c/chat-1');
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, 'Alpha計画');
});

test('sidebarの意味的なwrapperがnavでなくてもactive linkと正式Project linkを利用する', () => {
  const document = new FakeProjectDocument();
  const sidebar = new FakeProjectElement('div', { 'data-testid': 'sidebar' });
  sidebar.append(
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
    projectLink(PROJECT_ALPHA_ID, 'Alpha計画'),
  );
  document.body.append(sidebar);

  const context = resolveProjectContext(document as unknown as Document, '/c/chat-1');
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, 'Alpha計画');
});

test('active conversationのタイトルをProject名として使わず同じIDの正式Projectリンクを選ぶ', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
    projectLink(PROJECT_ALPHA_ID, 'ExampleProject'),
  );
  document.body.append(navigation);

  const context = resolveProjectContext(document as unknown as Document, '/c/chat-1');
  assert.equal(context?.projectName, 'ExampleProject');
});

test('Project URLのIDを保持し、active linkが食い違う場合は名前を解決しない', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    projectConversationLink(PROJECT_BETA_ID, 'chat-1', '別Projectの会話', true),
    projectLink(PROJECT_ALPHA_ID, 'Alpha計画'),
  );
  document.body.append(navigation);

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('sidebarにProject一覧があるだけでは通常chatの所属を推定しない', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav', { 'aria-label': 'Projects' });
  navigation.append(projectLink(PROJECT_ALPHA_ID, 'Alpha計画'));
  document.body.append(navigation);

  assert.equal(resolveProjectContext(document as unknown as Document, '/c/chat-1'), null);
});

test('通常chatのaria-current linkやGPT routeをProjectとして扱わない', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    new FakeProjectElement('a', { href: 'https://chatgpt.com/c/chat-1', 'aria-current': 'page' }, '通常会話'),
    projectLink(PROJECT_ALPHA_ID, 'Alpha計画'),
  );
  document.body.append(navigation);

  assert.equal(resolveProjectContext(document as unknown as Document, '/c/chat-1'), null);
  assert.equal(
    resolveProjectContext(document as unknown as Document, '/g/custom-gpt/c/chat-1'),
    null,
  );
});

test('hiddenな正式Projectリンクから名前を取得しない', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  const hidden = projectLink(PROJECT_ALPHA_ID, '古いAlpha名');
  hidden.visible = false;
  navigation.append(hidden);
  document.body.append(navigation);

  const context = resolveProjectContext(
    document as unknown as Document,
    `/g/${PROJECT_ALPHA_ID}/c/chat-1`,
  );
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('Project IDに対応する正式リンクがない時は会話タイトルを使わない', () => {
  const document = new FakeProjectDocument();
  document.main!.append(new FakeProjectElement('h1', {}, '古い通常chatタイトル'));

  const context = resolveProjectContext(
    document as unknown as Document,
    `/g/${PROJECT_ALPHA_ID}/c/chat-1`,
  );
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('同IDのmain projectリンクが空でfolder名とのID構造対応がなければ未解決にする', () => {
  const document = new FakeProjectDocument();
  document.body.append(
    new FakeProjectElement('div', { role: 'button', class: 'sidebar-item group/folder-row' }, 'Memnexia'),
    new FakeProjectElement('div', { role: 'button', class: 'sidebar-item group/folder-row' }, 'ChatPanelPlus'),
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
  );
  document.main!.append(projectLink(PROJECT_ALPHA_ID, ''));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('実測DOM: 空mainリンクでも同一listitem内の一意なfolder-rowと同ID会話から名称を解決する', () => {
  const document = new FakeProjectDocument();
  const sidebar = new FakeProjectElement('div', { role: 'list' });
  sidebar.append(
    projectListItem(folderRow('Memnexia'), projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true, 'memnexia')),
    projectListItem(folderRow('ChatPanelPlus'), projectConversationLink(PROJECT_BETA_ID, 'chat-2', '別の会話')),
    projectListItem(folderRow('家計簿'), projectConversationLink(PROJECT_GAMMA_ID, 'chat-3', '別の会話')),
    projectListItem(folderRow('CodexBridge'), projectConversationLink(PROJECT_DELTA_ID, 'chat-4', '別の会話')),
  );
  document.body.append(sidebar);
  document.main!.append(projectLink(PROJECT_ALPHA_ID, ''));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, 'Memnexia');
});

test('構造関連付けはancestorの深さやlayout classを前提にしない', () => {
  const document = new FakeProjectDocument();
  document.body.append(projectListItemAtDepth(9,
    folderRow('Memnexia'), projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
  ));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectName, 'Memnexia');
});

test('folder-rowのrole=listitemが内側のrole=listitemにある会話リンクを含むときもID照合する', () => {
  const document = new FakeProjectDocument();
  const nestedListItem = new FakeProjectElement('div', { role: 'listitem' });
  nestedListItem.append(projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true));
  document.body.append(projectListItem(folderRow('Memnexia'), nestedListItem));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectName, 'Memnexia');
});

test('外側のrole=listitemだけを共有しfolder-row最寄りのitemが会話を含まない場合は関連付けない', () => {
  const document = new FakeProjectDocument();
  const folderListItem = new FakeProjectElement('div', { role: 'listitem' });
  const conversationListItem = new FakeProjectElement('div', { role: 'listitem' });
  folderListItem.append(folderRow('Memnexia'));
  conversationListItem.append(projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true));
  document.body.append(projectListItem(folderListItem, conversationListItem));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectName, undefined);
});

test('folder-rowと同ID会話リンクが別listitemなら関連付けない', () => {
  const document = new FakeProjectDocument();
  document.body.append(
    projectListItem(folderRow('Memnexia')),
    projectListItem(projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true)),
    projectListItem(folderRow('ChatPanelPlus')),
  );

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('同一listitem内に別IDのProject会話リンクがあればfolder-rowを関連付けない', () => {
  const document = new FakeProjectDocument();
  document.body.append(projectListItem(
    folderRow('Memnexia'),
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
    projectConversationLink(PROJECT_BETA_ID, 'chat-2', '別IDの会話'),
  ));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('同一listitemにfolder-row候補が複数あれば曖昧として名称を解決しない', () => {
  const document = new FakeProjectDocument();
  document.body.append(projectListItem(
    folderRow('Memnexia'), folderRow('ChatPanelPlus'),
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true),
  ));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('同ID・同一会話の構造候補が複数listitemにある場合は選択しない', () => {
  const document = new FakeProjectDocument();
  document.body.append(
    projectListItem(folderRow('Memnexia'), projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル', true)),
    projectListItem(folderRow('別名候補'), projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', '会話タイトル')),
  );

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('同じProject内の別会話リンクでは現在URLのconversation IDに結び付けない', () => {
  const document = new FakeProjectDocument();
  document.body.append(projectListItem(
    folderRow('Memnexia'), projectConversationLink(PROJECT_ALPHA_ID, 'other-chat', '別会話', true),
  ));

  const context = resolveProjectContext(document as unknown as Document, `/g/${PROJECT_ALPHA_ID}/c/chat-1`);
  assert.equal(context?.projectId, PROJECT_ALPHA_ID);
  assert.equal(context?.projectName, undefined);
});

test('同一chatIdを指す複数の異なるactive Project linkは曖昧として採用しない', () => {
  const document = new FakeProjectDocument();
  const navigation = new FakeProjectElement('nav');
  navigation.append(
    projectConversationLink(PROJECT_ALPHA_ID, 'chat-1', 'Alpha会話', true),
    projectConversationLink(PROJECT_BETA_ID, 'chat-1', 'Beta会話', true),
    projectLink(PROJECT_ALPHA_ID, 'Alpha'),
    projectLink(PROJECT_BETA_ID, 'Beta'),
  );
  document.body.append(navigation);

  assert.equal(resolveProjectContext(document as unknown as Document, '/c/chat-1'), null);
});
