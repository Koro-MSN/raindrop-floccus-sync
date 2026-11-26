// background.js — バックグラウンド処理。定期実行とブックマーク変更の監視、popupとの連絡係。

import { runSync, resetStuckSync, previewSync, isSyncBusy } from './src/syncEngine.js';
import { isAuthenticated } from './src/storage.js';
import { ext, hasBookmarksApi } from './src/browserApi.js';

const ALARM_NAME = 'periodic-sync';
const PERIOD_MINUTES = 15;
const DEBOUNCE_MS = 5000;

const HANDLERS = {
  SYNC_NOW: () => runSync(),
  SYNC_FORCE: () => runSync({ force: true }),
  RESET_STUCK: () => resetStuckSync(),
  PREVIEW: () => previewSync(),
};

// ポップアップからの指示の受付を、必ず最初に登録する。
// 以降の処理が(この環境で使えないAPIのせいで)失敗しても、ポップアップに分かるエラーを返せるようにするため。
async function handleMessage(message) {
  const handler = HANDLERS[message?.type];
  if (!handler) return { ok: false, error: '拡張機能を再読み込みしてください' };
  try {
    return { ok: true, result: await handler() };
  } catch (e) {
    return { ok: false, error: String(e?.message || e || 'エラーが発生しました') };
  }
}

// 返事の返し方がブラウザで違う:
//  ・Firefox(`browser`がある): リスナーがPromiseを返せば、それが返事になる。
//  ・Chrome: Promiseを返しても届かない。sendResponse()を後から呼び、`true`を返して「後で返事する」と伝える。
const promiseStyleReply = typeof globalThis.browser !== 'undefined';
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const reply = handleMessage(message);
  if (promiseStyleReply) return reply;
  reply.then(sendResponse);
  return true;
});

let debounceTimer = null;
function triggerSync() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(async () => {
    if (!(await isAuthenticated())) return; // 未接続の間は何もしない
    runSync().catch((e) => console.error('[sync]', e));
  }, DEBOUNCE_MS);
}

// ブックマークAPIが無い環境(Android版Firefox)では、定期実行も変更の監視もしない。
if (hasBookmarksApi()) {
  ext.runtime.onInstalled.addListener(() => {
    ext.alarms.create(ALARM_NAME, { periodInMinutes: PERIOD_MINUTES });
  });
  ext.runtime.onStartup.addListener(() => {
    ext.alarms.create(ALARM_NAME, { periodInMinutes: PERIOD_MINUTES });
  });
  ext.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) triggerSync();
  });

  // 同期中・同期直後に出るブックマーク変更イベントは、この拡張自身の書き込みが原因なので無視する。
  // (無視した間の本物の変更は、次回の定期同期=15分以内に拾われる)
  for (const evt of [
    ext.bookmarks.onCreated,
    ext.bookmarks.onRemoved,
    ext.bookmarks.onChanged,
    ext.bookmarks.onMoved,
  ]) {
    evt.addListener(() => {
      if (isSyncBusy()) return;
      triggerSync();
    });
  }
}
