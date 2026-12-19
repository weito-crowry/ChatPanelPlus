import type { CodexBridgeTerminalEvent } from '../shared/codexbridge-thread-monitor-protocol.ts';
import { editorInsertionFailureLabel } from './codexbridge-watch-presentation.ts';
import { captureSelectionForPaste, getBrowserEditorEnvironment, insertAtCaret } from './editor/adapter.ts';

type AnswerActionOptions = Readonly<{
  isCurrent: (event: CodexBridgeTerminalEvent) => boolean;
  setMessage: (message: string) => void;
}>;

export async function copyCodexBridgeAnswer(event: CodexBridgeTerminalEvent, text: string,
  options: AnswerActionOptions): Promise<void> {
  if (!options.isCurrent(event)) return;
  options.setMessage('');
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(text);
    if (!options.isCurrent(event)) return;
    options.setMessage('最終回答をコピーしました。');
  } catch {
    if (options.isCurrent(event)) options.setMessage('コピーできませんでした。ブラウザのクリップボード権限を確認してください。');
  }
}

export function insertCodexBridgeAnswer(event: CodexBridgeTerminalEvent, text: string,
  options: AnswerActionOptions): void {
  if (!options.isCurrent(event)) return;
  options.setMessage('');
  const environment = getBrowserEditorEnvironment();
  const snapshot = captureSelectionForPaste(environment);
  const result = insertAtCaret(text, environment, snapshot);
  options.setMessage(result.ok ? '現在のChatGPT入力欄へ挿入しました。送信はしていません。'
    : editorInsertionFailureLabel(result.reason));
}
