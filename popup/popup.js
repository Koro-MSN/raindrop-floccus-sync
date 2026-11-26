import { connectWithToken, connectWithOAuth, exportSetupCode, importSetupCode, getRedirectUri } from '../src/auth.js';
import { isAuthenticated, clearAuth, getMeta, getSettings, saveSettings, getLocalBackups, getLog } from '../src/storage.js';
import { toNetscapeHtml } from '../src/backup.js';
import { ext, hasBookmarksApi, BOOKMARKS_UNSUPPORTED_MESSAGE } from '../src/browserApi.js';

const connectView = document.getElementById('connect-view');
const statusView = document.getElementById('status-view');
const lastSyncEl = document.getElementById('last-sync');
const errorLineEl = document.getElementById('error-line');
const forceSyncBtn = document.getElementById('force-sync-btn');
const dedupeCheckbox = document.getElementById('dedupe-checkbox');

// Android版Firefoxなど、ブックマークAPIが無い環境: 理由を表示し、同期系のボタンを使えなくする。
if (!hasBookmarksApi()) {
  const note = document.getElementById('unsupported');
  note.textContent = BOOKMARKS_UNSUPPORTED_MESSAGE;
  note.hidden = false;
  for (const id of ['sync-btn', 'preview-btn', 'force-sync-btn']) document.getElementById(id).disabled = true;
}

// identity権限が無いとここで例外になり、ポップアップ全体のボタンが効かなくなる。OAuth表示だけ諦めて続行する。
try {
  document.getElementById('redirect-uri').textContent = getRedirectUri();
} catch {
  document.getElementById('redirect-uri').textContent = '(この環境ではOAuthを使えません)';
}

async function render() {
  const authed = await isAuthenticated();
  connectView.hidden = authed;
  statusView.hidden = !authed;
  if (!authed) return;

  const meta = await getMeta();
  lastSyncEl.textContent = meta.lastSyncAt
    ? `(最終同期: ${new Date(meta.lastSyncAt).toLocaleString('ja-JP')})`
    : '(同期待ち)';

  if (meta.lastError) {
    errorLineEl.textContent = meta.lastError;
    errorLineEl.hidden = false;
  } else {
    errorLineEl.hidden = true;
  }
  forceSyncBtn.hidden = !meta.pendingForce;
  dedupeCheckbox.checked = (await getSettings()).dedupeByUrl;
}

function onClick(id, fn) {
  document.getElementById(id).addEventListener('click', fn);
}

async function withButton(button, fn) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '処理中…';
  try {
    await fn();
  } catch (err) {
    alert(err.message || String(err));
  } finally {
    button.disabled = false;
    button.textContent = original;
    await render();
  }
}

async function sendToBackground(type) {
  const res = await ext.runtime.sendMessage({ type });
  if (!res?.ok) throw new Error(res?.error || '失敗しました');
  return res.result;
}

const previewEl = document.getElementById('preview');

function formatPlan(plan) {
  const lines = [];
  const sections = [
    ['Raindropに作成', plan.toRaindrop.created],
    ['Raindropを更新', plan.toRaindrop.updated],
    ['Raindropから削除(ゴミ箱へ)', plan.toRaindrop.deleted],
    ['同じURLの重複を整理(ゴミ箱へ)', plan.toRaindrop.deduped],
    ['ブラウザに作成', plan.toBrowser.created],
    ['ブラウザを更新', plan.toBrowser.updated],
    ['ブラウザから削除', plan.toBrowser.deleted],
  ];
  for (const [label, e] of sections) {
    if (!e.count) continue;
    lines.push(`■ ${label}: ${e.count}件`);
    e.titles.forEach((t) => lines.push(`   ・${t}`));
    if (e.count > e.titles.length) lines.push(`   …ほか${e.count - e.titles.length}件`);
  }
  if (!lines.length) return '変更はありません。';
  if (plan.guardTripped) lines.unshift('⚠ 削除が多いため、通常の同期では止まります(「削除も反映する」で実行)\n');
  return lines.join('\n');
}

function downloadText(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const OP_LABELS = {
  remoteCreated: 'Raindropに作成',
  remoteUpdated: 'Raindropを更新',
  remoteDeleted: 'Raindropから削除',
  remoteDeduped: '重複を整理',
  localCreated: 'ブラウザに作成',
  localUpdated: 'ブラウザを更新',
  localDeleted: 'ブラウザから削除',
};

onClick('connect-btn', (e) =>
  withButton(e.target, () => connectWithToken(document.getElementById('token-input').value))
);

onClick('import-btn', (e) =>
  withButton(e.target, () => importSetupCode(document.getElementById('import-input').value))
);

onClick('oauth-btn', (e) =>
  withButton(e.target, () => {
    const clientId = document.getElementById('client-id').value.trim();
    const clientSecret = document.getElementById('client-secret').value.trim();
    if (!clientId || !clientSecret) throw new Error('Client IDとClient Secretを入力してください');
    return connectWithOAuth(clientId, clientSecret);
  })
);

dedupeCheckbox.addEventListener('change', () => saveSettings({ dedupeByUrl: dedupeCheckbox.checked }));

onClick('sync-btn', (e) => withButton(e.target, () => sendToBackground('SYNC_NOW')));
onClick('force-sync-btn', (e) => {
  if (!confirm('削除も含めて同期します。よろしいですか?')) return;
  return withButton(e.target, () => sendToBackground('SYNC_FORCE'));
});
onClick('preview-btn', (e) =>
  withButton(e.target, async () => {
    const plan = await sendToBackground('PREVIEW');
    previewEl.textContent = formatPlan(plan);
    previewEl.hidden = false;
  })
);
onClick('reset-btn', (e) => withButton(e.target, () => sendToBackground('RESET_STUCK')));

onClick('export-btn', (e) =>
  withButton(e.target, async () => {
    const code = await exportSetupCode();
    await navigator.clipboard.writeText(code);
    alert('コピーしました。別の端末の「他の端末の設定を引き継ぐ」に貼り付けてください');
  })
);

onClick('backup-btn', (e) =>
  withButton(e.target, async () => {
    const [latest] = await getLocalBackups();
    if (!latest) throw new Error('まだバックアップがありません(変更がある同期の直前に自動で保存されます)');
    const stamp = new Date(latest.at).toISOString().replace(/[:T]/g, '-').slice(0, 19);
    downloadText(`bookmarks-before-sync-${stamp}.html`, toNetscapeHtml(latest.tree), 'text/html');
  })
);

onClick('log-btn', (e) =>
  withButton(e.target, async () => {
    const log = await getLog();
    if (!log.length) throw new Error('まだ操作ログがありません');
    const text = log
      .map((l) => `${new Date(l.at).toLocaleString('ja-JP')}  ${OP_LABELS[l.op] || l.op}  ${l.title}`)
      .join('\n');
    await navigator.clipboard.writeText(text);
    alert(`直近${log.length}件の操作ログをコピーしました`);
  })
);

onClick('open-raindrop-btn', () => {
  ext.tabs.create({ url: 'https://app.raindrop.io/settings/integrations' });
});

onClick('disconnect-btn', (e) => {
  if (!confirm('接続を解除します。よろしいですか?')) return;
  return withButton(e.target, () => clearAuth());
});

render();
