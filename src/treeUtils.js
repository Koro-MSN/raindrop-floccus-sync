// treeUtils.js — ブラウザのブックマークとRaindropのデータを同じ形に揃え、差分を取る。
//
// 方針:
// ・並び順(index)は差分判定に含めない。ブラウザとRaindropで「順番」の意味が違い、
//   含めると毎回ほぼ全件が「更新された」と誤判定されるため。
// ・ブラウザ側とRaindrop側で別々にスナップショットを持ち、それぞれ自分自身とだけ比較する。

// Raindropに送れるのはWebのURLだけ。place:(Firefoxの検索フォルダ)やjavascript:等は同期しない。
const SYNCABLE_URL = /^(https?|ftp):/i;

export function contentHash(node) {
  return [node.type, node.title || '', node.url || '', node.parentUid || 'root'].join('|');
}

// ブックマークバー/その他のブックマーク/モバイルのブックマークは名前の変更や削除が
// APIから禁止されている特別フォルダ。IDはブラウザごとに違うので、ハードコードせず実際のツリーから拾う。
export function getProtectedRootIds(bookmarkTreeNodes) {
  const ids = new Set();
  bookmarkTreeNodes.forEach((trueRoot) => {
    ids.add(trueRoot.id);
    (trueRoot.children || []).forEach((specialRoot) => ids.add(specialRoot.id));
  });
  return ids;
}

// 特殊ルート(ブックマークバー/その他のブックマーク等)の一覧を、実際のツリーから拾って返す。
// IDや名前はブラウザごとに違うので、ここでもハードコードしない。
export function listSpecialRoots(bookmarkTreeNodes) {
  const roots = [];
  bookmarkTreeNodes.forEach((trueRoot) => {
    (trueRoot.children || []).forEach((specialRoot) => {
      roots.push({ id: specialRoot.id, title: specialRoot.title || '' });
    });
  });
  return roots;
}

// 親が決まらない新規ブックマーク/フォルダの置き場所。
// preferredId が特殊ルートのいずれかと一致すればそれを使い、無ければ先頭の特殊ルート。
export function getDefaultParentId(bookmarkTreeNodes, preferredId) {
  const roots = listSpecialRoots(bookmarkTreeNodes);
  if (preferredId && roots.some((r) => r.id === preferredId)) return preferredId;
  return roots.length ? roots[0].id : null;
}

export function normalizeLocalTree(bookmarkTreeNodes, idMap) {
  const nodes = {};

  function walk(bm, parentUid) {
    if (bm.type === 'separator') return; // Firefoxの区切り線。urlが無いのでフォルダと誤認しやすい
    const isLink = !!bm.url;
    if (isLink && !SYNCABLE_URL.test(bm.url)) return;
    const uid = idMap.uidOfLocal(bm.id) || `L:${bm.id}`;
    const node = {
      uid,
      type: isLink ? 'link' : 'folder',
      title: bm.title || '',
      url: bm.url || null,
      parentUid,
      localId: bm.id,
      remoteKey: idMap.remoteKeyOf(uid),
    };
    node.contentHash = contentHash(node);
    nodes[uid] = node;
    (bm.children || []).forEach((child) => walk(child, uid));
  }

  bookmarkTreeNodes.forEach((trueRoot) => {
    (trueRoot.children || []).forEach((specialRoot) => {
      (specialRoot.children || []).forEach((child) => walk(child, null));
    });
  });

  return nodes;
}

// collections: 実在するコレクション(「未分類」は含めない)
// raindropsByCollectionId: コレクションID(未分類は -1)→ブックマーク配列
// 「未分類」は仮想のルートとして扱い、その中のブックマークはブラウザ側の
// 「特別フォルダ直下」と同じ parentUid = null にそろえる。
export function normalizeRemoteTree(collections, raindropsByCollectionId, idMap) {
  const nodes = {};
  const colUid = (id) => idMap.uidOfRemote(`col:${id}`) || `R:col:${id}`;

  collections.forEach((c) => {
    if (c._id < 0) return;
    const remoteKey = `col:${c._id}`;
    const uid = colUid(c._id);
    const parentId = c.parent && c.parent.$id;
    const node = {
      uid,
      type: 'folder',
      title: c.title || '',
      url: null,
      parentUid: parentId ? colUid(parentId) : null,
      localId: idMap.localIdOf(uid),
      remoteKey,
      remoteId: c._id,
    };
    node.contentHash = contentHash(node);
    nodes[uid] = node;
  });

  Object.entries(raindropsByCollectionId).forEach(([collectionId, raindrops]) => {
    const cid = Number(collectionId);
    const parentUid = cid < 0 ? null : colUid(cid);
    raindrops.forEach((r) => {
      const remoteKey = `rd:${r._id}`;
      const uid = idMap.uidOfRemote(remoteKey) || `R:${remoteKey}`;
      const node = {
        uid,
        type: 'link',
        title: r.title || '',
        url: r.link || '',
        parentUid,
        localId: idMap.localIdOf(uid),
        remoteKey,
        remoteId: r._id,
      };
      node.contentHash = contentHash(node);
      nodes[uid] = node;
    });
  });

  return nodes;
}

export function diffTrees(oldNodes, newNodes) {
  const created = [];
  const updated = [];
  const deleted = [];
  for (const uid of Object.keys(newNodes)) {
    if (!oldNodes[uid]) created.push(uid);
    else if (oldNodes[uid].contentHash !== newNodes[uid].contentHash) updated.push(uid);
  }
  for (const uid of Object.keys(oldNodes)) {
    if (!newNodes[uid]) deleted.push(uid);
  }
  return { created, updated, deleted };
}

export function depthMap(tree) {
  const memo = {};
  function depth(uid, seen) {
    if (memo[uid] !== undefined) return memo[uid];
    const node = tree[uid];
    if (!node || !node.parentUid || seen.has(uid)) return 0;
    seen.add(uid);
    return (memo[uid] = 1 + depth(node.parentUid, seen));
  }
  for (const uid of Object.keys(tree)) depth(uid, new Set());
  return memo;
}

// 親が先、子が後になる順に並べる。
export function sortByDepth(uids, tree) {
  const d = depthMap(tree);
  return [...uids].sort((a, b) => (d[a] || 0) - (d[b] || 0));
}

// スナップショットには比較に必要な最小限だけ保存する。
export function toSnapshot(tree) {
  const snap = {};
  for (const n of Object.values(tree)) snap[n.uid] = { contentHash: n.contentHash, title: n.title };
  return snap;
}
