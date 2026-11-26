// syncEngine.js — 同期処理の本体。
//
// 「前回同期時点のブラウザ」「前回同期時点のRaindrop」「今のブラウザ」「今のRaindrop」を使い、
// ブラウザ・Raindropそれぞれを自分自身の前回状態と比べて変更を検出する。
// 片方だけの変更はもう片方に反映し、両方で変更されていた場合はRaindrop側を優先する。
// 並び順は同期しない(新しいものは末尾に追加される)。

import * as api from './raindropApi.js';
import {
  normalizeLocalTree, normalizeRemoteTree, diffTrees, getProtectedRootIds, getDefaultParentId,
  sortByDepth, depthMap, toSnapshot,
} from './treeUtils.js';
import { ext, hasBookmarksApi, BOOKMARKS_UNSUPPORTED_MESSAGE } from './browserApi.js';
import { simplifyTree } from './backup.js';
import {
  getSnapshots, saveSnapshots, saveLocalBackup, appendLog,
  getIdMap, saveIdMap, getMeta, saveMeta, removeLegacyData, getSettings,
} from './storage.js';

const LOCK_STALE_MS = 3 * 60 * 1000; // この時間更新が無い「同期中」は固まったとみなす
const SAVE_EVERY = 25; // 処理何件ごとに途中経過(対応表・ロック)を保存するか
const FETCH_CONCURRENCY = 4;
const POST_SYNC_QUIET_MS = 3000; // 同期終了後、自分自身が起こしたブックマーク変更イベントを無視する時間

// 削除が多すぎるときに自動では実行しないための安全装置。
const MASS_DELETE_ABS_THRESHOLD = 15;
const MASS_DELETE_RATIO_THRESHOLD = 0.3;

let activeSync = false;
let lastSyncEndedAt = 0;

// 同期中、および同期直後はtrue。background側でブックマーク変更イベントを無視する判断に使う
// (自分の書き込みが次の同期を呼び出す「自己トリガー」を防ぐ)。
export function isSyncBusy() {
  return activeSync || Date.now() - lastSyncEndedAt < POST_SYNC_QUIET_MS;
}

function assertBookmarksApi() {
  if (!hasBookmarksApi()) throw new Error(BOOKMARKS_UNSUPPORTED_MESSAGE);
}

export async function runSync(options = {}) {
  assertBookmarksApi();
  const force = !!options.force;
  const meta = await getMeta();
  if (activeSync) return;
  if (meta.syncing && meta.syncStartedAt && Date.now() - meta.syncStartedAt < LOCK_STALE_MS) {
    return; // 既に別の同期が進行中
  }
  activeSync = true;
  try {
    await saveMeta({ syncing: true, syncStartedAt: Date.now(), lastError: null, pendingForce: false });
    await removeLegacyData();

    const settings = await getSettings();
    let result = await doSyncOnce(false, force, settings);
    if (result.state === 'matched') result = await doSyncOnce(true, force, settings);
    if (result.state === 'guard') return;

    await saveMeta({ syncing: false, lastSyncAt: Date.now(), lastReport: result.report });
    if (result.failures.length > 0) {
      const f = result.failures[0];
      throw new Error(
        `${result.failures.length}件の処理に失敗しました(次回の同期で再試行します)。例: ${f.label} — ${f.message}`
      );
    }
  } catch (err) {
    await saveMeta({ syncing: false, lastError: String(err?.message || err) });
    throw err;
  } finally {
    activeSync = false;
    lastSyncEndedAt = Date.now();
  }
}

export async function resetStuckSync() {
  activeSync = false;
  await saveMeta({ syncing: false, syncStartedAt: null });
}

// 実際には何も変更せず、「今同期したら何が起きるか」だけを返す(変更内容の確認用)。
export async function previewSync() {
  assertBookmarksApi();
  if (activeSync) throw new Error('同期中です。終わってからもう一度お試しください');
  activeSync = true;
  try {
    const settings = await getSettings();
    const result = await doSyncOnce(false, false, settings, { dryRun: true });
    return result.plan;
  } finally {
    activeSync = false;
  }
}

// 戻り値 state: 'matched'=初回のひも付けだけ完了(もう一度呼ぶ必要あり) / 'done'=完了 / 'guard'=大量削除で中断
async function doSyncOnce(skipInitialMatch, force, settings, opts = {}) {
  const dryRun = !!opts.dryRun;
  const idMap = opts.idMap || (await getIdMap());
  const snaps = await getSnapshots();
  const [localTree, remoteTree] = await Promise.all([fetchLocalTree(idMap), fetchRemoteTree(idMap)]);

  // 既に存在しないブックマーク/コレクションのIDを対応表から掃除する。
  // 残っていると、存在しないIDに update/move して "No bookmarks found for the provided GUID" になる。
  idMap.prune(
    new Set(Object.values(localTree).map((n) => String(n.localId))),
    new Set(Object.values(remoteTree).map((n) => n.remoteKey))
  );

  const isFirstSync = Object.keys(snaps.local).length === 0 && Object.keys(snaps.remote).length === 0;
  if (isFirstSync && !skipInitialMatch) {
    // 同じ種類・タイトル・URL・親のものは「同じブックマーク」とみなして紐付ける(重複作成を防ぐ)
    matchExisting(localTree, remoteTree, idMap, settings.dedupeByUrl);
    // 確認用のときは、ひも付けを保存せずメモリ上だけで続きを計算する
    if (dryRun) return doSyncOnce(true, force, settings, { dryRun, idMap });
    await saveIdMap(idMap);
    return { state: 'matched', failures: [] };
  }

  const localDiff = diffTrees(snaps.local, localTree);
  const remoteDiff = diffTrees(snaps.remote, remoteTree);

  // 「同じURLは1つだけ」の設定が有効なら、Raindrop側の重複(同じURLの2つ目以降)を整理対象にする。
  // 残すのは最も古いもの(IDが最小)。どの端末でも同じ基準なので、複数端末でも同じ結果に収束する。
  const dupes = settings.dedupeByUrl ? findRemoteDuplicates(remoteTree) : new Set();

  // 相手側にまだ存在するものだけを対象にする(両方で消えた/片方で消えて片方で変更、などは削除優先)。
  const toApplyToRemote = {
    created: localDiff.created.filter((uid) => !remoteTree[uid]),
    updated: localDiff.updated.filter(
      (uid) => remoteTree[uid] && !remoteDiff.updated.includes(uid) && !dupes.has(uid) // 両方で変更→Raindrop優先
    ),
    deleted: localDiff.deleted.filter((uid) => remoteTree[uid] && !dupes.has(uid)),
    dedupe: [...dupes],
  };
  const toApplyToLocal = {
    created: remoteDiff.created.filter((uid) => !localTree[uid] && !dupes.has(uid)),
    updated: remoteDiff.updated.filter((uid) => localTree[uid] && !dupes.has(uid)),
    // 整理されて消える重複は、ブラウザ側の対応物も消す(次回以降は検出できなくなるため今回のうちに)
    deleted: [
      ...remoteDiff.deleted.filter((uid) => localTree[uid]),
      ...[...dupes].filter((uid) => localTree[uid]),
    ],
  };

  const deletionCount = toApplyToRemote.deleted.length + toApplyToRemote.dedupe.length + toApplyToLocal.deleted.length;
  // 初回同期(前回の記録が無い)でも比率で判定できるよう、現在の件数も母数に含める。
  const totalKnown = Math.max(
    Object.keys(snaps.local).length, Object.keys(snaps.remote).length,
    Object.keys(localTree).length, Object.keys(remoteTree).length
  );
  const massDelete =
    deletionCount > MASS_DELETE_ABS_THRESHOLD &&
    totalKnown > 0 &&
    deletionCount / totalKnown > MASS_DELETE_RATIO_THRESHOLD;

  if (dryRun) {
    return {
      state: 'dryrun',
      failures: [],
      plan: makePlan(toApplyToRemote, toApplyToLocal, localTree, remoteTree, !force && massDelete),
    };
  }

  if (!force && massDelete) {
    await saveMeta({
      syncing: false,
      lastError: `${deletionCount}件を削除しようとしています(全${totalKnown}件中)。意図した操作なら「削除も反映する」を押してください`,
      pendingForce: true,
    });
    return { state: 'guard', failures: [] };
  }

  const totalOps = Object.values(toApplyToRemote).concat(Object.values(toApplyToLocal))
    .reduce((n, list) => n + list.length, 0);
  if (totalOps === 0) {
    // 変更なし。ブラウザ側・Raindrop側のどちらも書き換えず、再取得もしない。
    await saveIdMap(idMap);
    await saveSnapshots({ local: toSnapshot(localTree), remote: toSnapshot(remoteTree) });
    return { state: 'done', failures: [], report: makeReport({}, []) };
  }

  const rawLocalTree = await ext.bookmarks.getTree();
  await saveLocalBackup(simplifyTree(rawLocalTree)); // 書き換える前のブラウザのブックマークを保存(書き出し可能)
  const ctx = {
    idMap,
    failures: [],
    counts: {},
    logs: [],
    opCount: 0,
    settings,
    dupes,
    remap: new Map(), // 重複として統合した「Raindrop側の旧uid → ブラウザ側のuid」
    protectedIds: getProtectedRootIds(rawLocalTree),
    defaultParentId: getDefaultParentId(rawLocalTree, settings.rootFolderId),
    fail(side, uid, label, err) {
      this.failures.push({ side, uid, label, message: String(err?.message || err) });
    },
    count(key, title) {
      this.counts[key] = (this.counts[key] || 0) + 1;
      this.logs.push({ at: Date.now(), op: key, title: title ?? '' });
    },
    async tick() {
      this.opCount += 1;
      if (this.opCount % SAVE_EVERY === 0) {
        await saveIdMap(idMap);
        await saveMeta({ syncStartedAt: Date.now() }); // 「固まった」と誤判定されないよう更新
      }
    },
  };

  await applyToRemote(toApplyToRemote, localTree, remoteTree, ctx);
  await applyToLocal(toApplyToLocal, remoteTree, localTree, ctx);
  await saveIdMap(idMap);

  const [finalLocalTree, finalRemoteTree] = await Promise.all([fetchLocalTree(idMap), fetchRemoteTree(idMap)]);
  const next = { local: toSnapshot(finalLocalTree), remote: toSnapshot(finalRemoteTree) };

  // 失敗した処理は、変更の元になった側のスナップショットを前回のまま据え置く。
  // こうすると次回の同期で同じ変更が「未処理」として再検出され、再試行される。
  for (const f of ctx.failures) {
    if (!f.side) continue; // 重複整理の失敗は、毎回Raindropの現状から計算し直すので据え置き不要
    const old = snaps[f.side][f.uid];
    if (old) next[f.side][f.uid] = old;
    else delete next[f.side][f.uid];
  }
  await saveSnapshots(next);
  await appendLog(ctx.logs);

  return { state: 'done', failures: ctx.failures, report: makeReport(ctx.counts, ctx.failures) };
}

const PLAN_TITLES_MAX = 30;

function makePlan(toRemote, toLocal, localTree, remoteTree, guardTripped) {
  const entry = (uids, tree) => ({
    count: uids.length,
    titles: uids.slice(0, PLAN_TITLES_MAX).map((uid) => tree[uid]?.title || tree[uid]?.url || uid),
  });
  return {
    guardTripped,
    toRaindrop: {
      created: entry(toRemote.created, localTree),
      updated: entry(toRemote.updated, localTree),
      deleted: entry(toRemote.deleted, remoteTree),
      deduped: entry(toRemote.dedupe, remoteTree),
    },
    toBrowser: {
      created: entry(toLocal.created, remoteTree),
      updated: entry(toLocal.updated, remoteTree),
      deleted: entry(toLocal.deleted, localTree),
    },
  };
}

function makeReport(counts, failures) {
  return { at: Date.now(), counts, failed: failures.length };
}

async function fetchLocalTree(idMap) {
  const tree = await ext.bookmarks.getTree();
  return normalizeLocalTree(tree, idMap);
}

async function fetchRemoteTree(idMap) {
  const collections = await api.getAllCollections();
  // Raindropの「未分類」はID -1 の特別なコレクションで、通常の一覧には出てこない。
  const ids = [-1, ...collections.map((c) => c._id)];
  const raindropsByCollectionId = {};
  await api.mapLimit(ids, FETCH_CONCURRENCY, async (id) => {
    raindropsByCollectionId[id] = await api.getAllRaindrops(id);
  });
  return normalizeRemoteTree(collections, raindropsByCollectionId, idMap);
}

// 初回: 両方のツリーを上の階層から順に見て、同じ種類・タイトル・URL・(対応済みの)親を持つものを1対1で紐付ける。
function matchExisting(localTree, remoteTree, idMap, dedupeByUrl) {
  const remap = new Map(); // Raindrop側の旧uid → ブラウザ側のuid
  const lDepth = depthMap(localTree);
  const rDepth = depthMap(remoteTree);
  const groupByDepth = (tree, depths) => {
    const groups = [];
    for (const n of Object.values(tree)) (groups[depths[n.uid] || 0] ||= []).push(n);
    return groups;
  };
  const lGroups = groupByDepth(localTree, lDepth);
  const rGroups = groupByDepth(remoteTree, rDepth);
  const maxDepth = Math.max(lGroups.length, rGroups.length);

  for (let d = 0; d < maxDepth; d++) {
    const buckets = new Map();
    for (const r of rGroups[d] || []) {
      const parent = r.parentUid ? remap.get(r.parentUid) ?? r.parentUid : '';
      const key = `${r.type}|${r.title}|${r.url || ''}|${parent}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    for (const l of lGroups[d] || []) {
      const key = `${l.type}|${l.title}|${l.url || ''}|${l.parentUid || ''}`;
      const r = buckets.get(key)?.shift();
      if (!r) continue;
      idMap.linkLocal(l.localId, l.uid);
      idMap.linkRemote(r.remoteKey, l.uid);
      remap.set(r.uid, l.uid);
    }
  }

  if (!dedupeByUrl) return;
  // 同じURLは1つだけ、という前提のとき: 親やタイトルが違っても、URLが同じなら同じブックマークとみなす。
  const matchedLocal = new Set([...remap.values()]);
  const remoteByUrl = new Map();
  const unmatchedRemote = Object.values(remoteTree)
    .filter((r) => r.type === 'link' && r.url && !remap.has(r.uid))
    .sort((a, b) => a.remoteId - b.remoteId); // 古いものを優先
  for (const r of unmatchedRemote) {
    if (!remoteByUrl.has(r.url)) remoteByUrl.set(r.url, []);
    remoteByUrl.get(r.url).push(r);
  }
  for (const l of Object.values(localTree)) {
    if (l.type !== 'link' || !l.url || matchedLocal.has(l.uid)) continue;
    const r = remoteByUrl.get(l.url)?.shift();
    if (!r) continue;
    idMap.linkLocal(l.localId, l.uid);
    idMap.linkRemote(r.remoteKey, l.uid);
    remap.set(r.uid, l.uid);
  }
}

// Raindrop側で同じURLのブックマークが複数あるとき、最も古い(IDが最小の)1つを残し、残りを整理対象として返す。
function findRemoteDuplicates(remoteTree) {
  const byUrl = new Map();
  for (const n of Object.values(remoteTree)) {
    if (n.type !== 'link' || !n.url) continue;
    if (!byUrl.has(n.url)) byUrl.set(n.url, []);
    byUrl.get(n.url).push(n);
  }
  const dupes = new Set();
  for (const group of byUrl.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.remoteId - b.remoteId);
    for (const n of group.slice(1)) dupes.add(n.uid);
  }
  return dupes;
}

// treeの中で、otherTreeにまだ対応が無いものを「種類|タイトル|URL」で引けるようにする。
// 親が同じ(remapで読み替えた上で)ものだけを一致とみなす。
function makeMatcher(tree, otherTree, remap, { dedupeByUrl = false, exclude = new Set() } = {}) {
  const buckets = new Map();
  const byUrl = new Map();
  const candidates = Object.values(tree)
    .filter((n) => !otherTree[n.uid] && !exclude.has(n.uid))
    .sort((a, b) => (a.remoteId ?? 0) - (b.remoteId ?? 0));
  for (const n of candidates) {
    const key = `${n.type}|${n.title}|${n.url || ''}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(n);
    if (n.type === 'link' && n.url) {
      if (!byUrl.has(n.url)) byUrl.set(n.url, []);
      byUrl.get(n.url).push(n);
    }
  }
  const take = (list, n) => {
    const i = list.indexOf(n);
    if (i >= 0) list.splice(i, 1);
  };
  return (node) => {
    const list = buckets.get(`${node.type}|${node.title}|${node.url || ''}`);
    const i = list ? list.findIndex((c) => (remap.get(c.parentUid) ?? c.parentUid ?? null) === (node.parentUid ?? null)) : -1;
    if (i >= 0) {
      const found = list.splice(i, 1)[0];
      if (found.url) take(byUrl.get(found.url) || [], found);
      return found;
    }
    // 同じURLは1つだけ、という前提のとき: 親やタイトルが違っても同じURLなら同じものとみなす
    if (dedupeByUrl && node.type === 'link' && node.url) {
      const found = byUrl.get(node.url)?.shift();
      if (found) {
        take(buckets.get(`${found.type}|${found.title}|${found.url || ''}`) || [], found);
        return found;
      }
    }
    return null;
  };
}

const idNum = (remoteKey) => Number(remoteKey.split(':')[1]);
const isNotFound = (err) => /\b404\b/.test(String(err?.message || err));

async function applyToRemote(ops, localTree, remoteTree, ctx) {
  const { idMap } = ctx;
  const findExisting = makeMatcher(remoteTree, localTree, ctx.remap, {
    dedupeByUrl: ctx.settings.dedupeByUrl,
    exclude: ctx.dupes, // 整理されて消える重複には紐付けない
  });

  for (const uid of sortByDepth(ops.created, localTree)) {
    const node = localTree[uid];
    if (!node) continue;
    try {
      const existing = findExisting(node);
      if (existing) {
        // 両方で同じものが新しく作られていた → 1つに統合する
        idMap.linkRemote(existing.remoteKey, uid);
        ctx.remap.set(existing.uid, uid);
        continue;
      }
      const parentKey = node.parentUid ? idMap.remoteKeyOf(node.parentUid) : null;
      if (node.parentUid && !parentKey) throw new Error('親フォルダがまだRaindropにありません');
      if (node.type === 'folder') {
        const created = await api.createCollection({
          title: node.title,
          parentId: parentKey ? idNum(parentKey) : undefined,
        });
        idMap.linkRemote(`col:${created._id}`, uid);
      } else {
        // 親が無い(特別フォルダ直下)ブックマークは「未分類」(-1)に入れる
        const created = await api.createRaindrop({
          title: node.title,
          url: node.url,
          collectionId: parentKey ? idNum(parentKey) : -1,
        });
        idMap.linkRemote(`rd:${created._id}`, uid);
      }
      ctx.count('remoteCreated', node.title);
    } catch (err) {
      ctx.fail('local', uid, `Raindropへ作成「${node.title}」`, err);
    }
    await ctx.tick();
  }

  for (const uid of ops.updated) {
    const node = localTree[uid];
    const key = idMap.remoteKeyOf(uid);
    if (!node || !key) continue;
    try {
      const parentKey = node.parentUid ? idMap.remoteKeyOf(node.parentUid) : null;
      if (node.parentUid && !parentKey) throw new Error('親フォルダがRaindropにありません');
      if (node.type === 'folder') {
        await api.updateCollection(idNum(key), {
          title: node.title,
          ...(parentKey ? { parent: { $id: idNum(parentKey) } } : {}),
        });
      } else {
        await api.updateRaindrop(idNum(key), {
          title: node.title,
          link: node.url,
          collection: { $id: parentKey ? idNum(parentKey) : -1 },
        });
      }
      ctx.count('remoteUpdated', node.title);
    } catch (err) {
      ctx.fail('local', uid, `Raindropを更新「${node.title}」`, err);
    }
    await ctx.tick();
  }

  // 削除はブックマーク→フォルダの順。Raindropでは削除したものはゴミ箱に入る。
  const toDelete = [...ops.deleted].sort(
    (a, b) => Number(remoteTree[a]?.type === 'folder') - Number(remoteTree[b]?.type === 'folder')
  );
  for (const uid of toDelete) {
    const key = idMap.remoteKeyOf(uid);
    if (!key) continue;
    try {
      if (key.startsWith('col:')) await api.deleteCollection(idNum(key));
      else await api.deleteRaindrop(idNum(key));
      idMap.unlinkRemote(key);
      ctx.count('remoteDeleted', remoteTree[uid]?.title);
    } catch (err) {
      if (isNotFound(err)) idMap.unlinkRemote(key);
      else ctx.fail('local', uid, `Raindropから削除「${remoteTree[uid]?.title ?? uid}」`, err);
    }
    await ctx.tick();
  }

  // 同じURLの重複を整理する(Raindropのゴミ箱へ。復元できる)。
  for (const uid of ops.dedupe) {
    const key = idMap.remoteKeyOf(uid);
    if (!key || !key.startsWith('rd:')) continue;
    try {
      await api.deleteRaindrop(idNum(key));
      idMap.unlinkRemote(key);
      ctx.count('remoteDeduped', remoteTree[uid]?.title);
    } catch (err) {
      if (isNotFound(err)) idMap.unlinkRemote(key);
      else ctx.fail(null, uid, `重複を整理「${remoteTree[uid]?.title ?? uid}」`, err);
    }
    await ctx.tick();
  }
}

async function localExists(id) {
  try {
    const res = await ext.bookmarks.get(id);
    return Array.isArray(res) ? res.length > 0 : !!res;
  } catch {
    return false;
  }
}

async function applyToLocal(ops, remoteTree, localTree, ctx) {
  const { idMap, protectedIds, defaultParentId } = ctx;
  const parentLocalIdOf = (parentUid) => {
    if (!parentUid) return defaultParentId;
    return idMap.localIdOf(ctx.remap.get(parentUid) ?? parentUid);
  };

  for (const uid of sortByDepth(ops.created, remoteTree)) {
    if (ctx.remap.has(uid)) continue; // applyToRemoteで既存と統合済み
    const node = remoteTree[uid];
    if (!node) continue;
    try {
      const parentLocalId = parentLocalIdOf(node.parentUid);
      if (!parentLocalId || !(await localExists(parentLocalId))) {
        throw new Error('親フォルダがまだブラウザにありません');
      }
      const created = await ext.bookmarks.create(
        node.type === 'folder'
          ? { parentId: parentLocalId, title: node.title }
          : { parentId: parentLocalId, title: node.title, url: node.url }
      );
      idMap.linkLocal(created.id, uid);
      ctx.count('localCreated', node.title);
    } catch (err) {
      ctx.fail('remote', uid, `ブラウザへ作成「${node.title}」`, err);
    }
    await ctx.tick();
  }

  for (const uid of ops.updated) {
    const node = remoteTree[uid];
    const localNode = localTree[uid];
    const localId = idMap.localIdOf(uid);
    if (!node || !localNode || !localId || protectedIds.has(localId)) continue;
    try {
      if (!(await localExists(localId))) {
        idMap.unlinkLocal(localId); // 既に無い。次回の同期で「削除された」として扱われる
        continue;
      }
      // 実際に違うときだけ書き換える(無駄な変更イベントを出さない)
      const patch = {};
      if (node.title !== localNode.title) patch.title = node.title;
      if (node.type === 'link' && node.url !== localNode.url) patch.url = node.url;
      if (Object.keys(patch).length) await ext.bookmarks.update(localId, patch);

      // 親が実際に変わったときだけ移動する(Raindrop側で別フォルダへ移された場合)
      if (node.parentUid && node.parentUid !== localNode.parentUid) {
        const parentLocalId = parentLocalIdOf(node.parentUid);
        if (parentLocalId && (await localExists(parentLocalId))) {
          await ext.bookmarks.move(localId, { parentId: parentLocalId });
        }
      }
      ctx.count('localUpdated', node.title);
    } catch (err) {
      ctx.fail('remote', uid, `ブラウザを更新「${node.title}」`, err);
    }
    await ctx.tick();
  }

  // 削除はブックマーク→フォルダの順。
  const toDelete = [...ops.deleted].sort(
    (a, b) => Number(localTree[a]?.type === 'folder') - Number(localTree[b]?.type === 'folder')
  );
  for (const uid of toDelete) {
    const localId = idMap.localIdOf(uid);
    if (!localId || protectedIds.has(localId)) continue;
    try {
      if (await localExists(localId)) {
        if (localTree[uid]?.type === 'folder') await ext.bookmarks.removeTree(localId);
        else await ext.bookmarks.remove(localId);
      }
      idMap.unlinkLocal(localId);
      ctx.count('localDeleted', localTree[uid]?.title);
    } catch (err) {
      ctx.fail('remote', uid, `ブラウザから削除「${localTree[uid]?.title ?? uid}」`, err);
    }
    await ctx.tick();
  }
}
