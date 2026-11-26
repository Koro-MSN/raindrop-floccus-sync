// storage.js — ext.storage.local の読み書きをまとめた薄いラッパー。
import { ext } from './browserApi.js';
import { IdMap } from './idMap.js';

// v2: ID種別の分離・スナップショットの分離に伴い、保存形式を変えた。
// キー名ごと変えてあるので、古い形式のデータは使われず、初回同期で自動的にひも付け直される。
const KEY_SNAP_LOCAL = 'sync_snapshot_local_v2';
const KEY_SNAP_REMOTE = 'sync_snapshot_remote_v2';
const KEY_BACKUPS = 'sync_backups';
const KEY_LOG = 'sync_log';
const MAX_BACKUPS = 3;
const MAX_LOG = 200;
const KEY_ID_MAP = 'sync_id_map_v2';
const KEY_META = 'sync_meta';
const KEY_AUTH = 'raindrop_auth';
const KEY_SETTINGS = 'sync_settings';
const LEGACY_KEYS = ['sync_snapshot', 'sync_snapshot_prev', 'sync_id_map', 'sync_snapshot_prev_v2'];

export async function removeLegacyData() {
  await ext.storage.local.remove(LEGACY_KEYS);
}

export async function getSnapshots() {
  const res = await ext.storage.local.get([KEY_SNAP_LOCAL, KEY_SNAP_REMOTE]);
  return { local: res[KEY_SNAP_LOCAL] || {}, remote: res[KEY_SNAP_REMOTE] || {} };
}

export async function saveSnapshots({ local, remote }) {
  await ext.storage.local.set({ [KEY_SNAP_LOCAL]: local, [KEY_SNAP_REMOTE]: remote });
}

export async function getIdMap() {
  const { [KEY_ID_MAP]: raw } = await ext.storage.local.get(KEY_ID_MAP);
  return new IdMap(raw);
}

export async function saveIdMap(idMap) {
  await ext.storage.local.set({ [KEY_ID_MAP]: idMap.toJSON() });
}

export async function getMeta() {
  const { [KEY_META]: meta } = await ext.storage.local.get(KEY_META);
  return meta || { lastSyncAt: null, lastError: null, syncing: false, pendingForce: false };
}

export async function saveMeta(patch) {
  const current = await getMeta();
  await ext.storage.local.set({ [KEY_META]: { ...current, ...patch } });
}

export async function getAuth() {
  const { [KEY_AUTH]: auth } = await ext.storage.local.get(KEY_AUTH);
  return auth || null;
}

export async function saveAuth(auth) {
  await ext.storage.local.set({ [KEY_AUTH]: auth });
}

export async function isAuthenticated() {
  const auth = await getAuth();
  return !!auth?.access_token;
}

export async function clearAuth() {
  await ext.storage.local.remove(KEY_AUTH);
}

// ---- 設定 ----
// dedupeByUrl: 「同じURLのブックマークは1つだけ」という前提で、URLを基準に紐付け・重複整理をする。
//   同じURLを複数のフォルダに意図して登録する使い方の人はOFFにする。
// rootFolderId: Raindrop側で新規作成されたフォルダ・未分類ブックマークの置き場所
//   (ブラウザの特殊ルートのID)。null = 従来通り「先頭の特殊ルート」の直下。
export const DEFAULT_SETTINGS = { dedupeByUrl: true, rootFolderId: null };

export async function getSettings() {
  const { [KEY_SETTINGS]: saved } = await ext.storage.local.get(KEY_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(saved || {}) };
}

export async function saveSettings(patch) {
  await ext.storage.local.set({ [KEY_SETTINGS]: { ...(await getSettings()), ...patch } });
}

// ---- 同期前バックアップ(直近3世代)と操作ログ(直近200件) ----
export async function saveLocalBackup(simplifiedTree) {
  const { [KEY_BACKUPS]: list } = await ext.storage.local.get(KEY_BACKUPS);
  const next = [{ at: Date.now(), tree: simplifiedTree }, ...(list || [])].slice(0, MAX_BACKUPS);
  await ext.storage.local.set({ [KEY_BACKUPS]: next });
}

export async function getLocalBackups() {
  const { [KEY_BACKUPS]: list } = await ext.storage.local.get(KEY_BACKUPS);
  return list || [];
}

export async function appendLog(entries) {
  if (!entries.length) return;
  const { [KEY_LOG]: log } = await ext.storage.local.get(KEY_LOG);
  await ext.storage.local.set({ [KEY_LOG]: [...(log || []), ...entries].slice(-MAX_LOG) });
}

export async function getLog() {
  const { [KEY_LOG]: log } = await ext.storage.local.get(KEY_LOG);
  return log || [];
}
