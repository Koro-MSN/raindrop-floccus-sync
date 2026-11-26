// treeUtils.js のテスト。外部依存のない純粋な関数のみを対象にする。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  contentHash,
  diffTrees,
  normalizeLocalTree,
  normalizeRemoteTree,
  getProtectedRootIds,
  getDefaultParentId,
  listSpecialRoots,
} from '../src/treeUtils.js';
import { IdMap } from '../src/idMap.js';

// Firefox/Chrome の bookmarks.getTree() を模した木。
// 先頭ルート('0')の直下に特殊ルート(ツールバー等)がぶら下がる形。
function fakeBrowserTree() {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          id: 'toolbar',
          title: 'ブックマークツールバー',
          children: [
            {
              id: 'f1',
              title: 'フォルダ',
              children: [{ id: 'b1', title: '中のリンク', url: 'https://example.com/in' }],
            },
            { id: 'b2', title: '直下のリンク', url: 'https://example.com/top' },
            { id: 'sep1', type: 'separator', title: '' },
            { id: 'bad1', title: 'スクリプト', url: 'javascript:void(0)' },
          ],
        },
        { id: 'unfiled', title: 'その他のブックマーク', children: [] },
        { id: 'mobile', title: 'モバイルのブックマーク', children: [] },
      ],
    },
  ];
}

test('contentHash: 親が変わると値が変わる(移動を「更新」として検出できる)', () => {
  const base = { type: 'link', title: 'T', url: 'https://example.com/', parentUid: 'L:a' };
  assert.equal(contentHash(base), contentHash({ ...base }));
  assert.notEqual(contentHash(base), contentHash({ ...base, parentUid: 'L:b' }));
  assert.notEqual(contentHash(base), contentHash({ ...base, parentUid: null }));
  assert.notEqual(contentHash(base), contentHash({ ...base, title: 'T2' }));
});

test('diffTrees: 作成・更新・削除を検出する', () => {
  const node = (title, parentUid = null) => {
    const n = { type: 'link', title, url: 'https://example.com/', parentUid };
    return { contentHash: contentHash(n), title };
  };
  const oldTree = {
    same: node('同じ'),
    changed: node('前'),
    moved: node('移動', 'L:a'),
    gone: node('消える'),
  };
  const newTree = {
    same: node('同じ'),
    changed: node('後'),
    moved: node('移動', 'L:b'), // 親だけが変わった = 更新
    born: node('新規'),
  };
  const diff = diffTrees(oldTree, newTree);
  assert.deepEqual(diff.created, ['born']);
  assert.deepEqual(diff.updated.sort(), ['changed', 'moved']);
  assert.deepEqual(diff.deleted, ['gone']);
});

test('normalizeLocalTree: 特殊ルート自体は含めず、直下の子は parentUid=null', () => {
  const nodes = normalizeLocalTree(fakeBrowserTree(), new IdMap());
  assert.equal(nodes['L:toolbar'], undefined);
  assert.equal(nodes['L:unfiled'], undefined);
  assert.equal(nodes['L:f1'].parentUid, null); // 特殊ルート直下のフォルダ
  assert.equal(nodes['L:b2'].parentUid, null); // 特殊ルート直下のリンク
  assert.equal(nodes['L:b1'].parentUid, 'L:f1'); // フォルダの中のリンク
  assert.equal(nodes['L:b1'].type, 'link');
  assert.equal(nodes['L:f1'].type, 'folder');
});

test('normalizeLocalTree: 区切り線と同期できないURLは含めない', () => {
  const nodes = normalizeLocalTree(fakeBrowserTree(), new IdMap());
  assert.equal(nodes['L:sep1'], undefined);
  assert.equal(nodes['L:bad1'], undefined);
});

test('normalizeLocalTree: IdMapに登録済みのuidがあればそれを使う', () => {
  const idMap = new IdMap();
  idMap.linkLocal('b1', 'shared-uid-1');
  const nodes = normalizeLocalTree(fakeBrowserTree(), idMap);
  assert.ok(nodes['shared-uid-1']);
  assert.equal(nodes['shared-uid-1'].localId, 'b1');
  assert.equal(nodes['L:b1'], undefined);
});

test('getProtectedRootIds: ルートと特殊ルートのIDを返す', () => {
  const ids = getProtectedRootIds(fakeBrowserTree());
  assert.deepEqual([...ids].sort(), ['0', 'mobile', 'toolbar', 'unfiled']);
});

test('listSpecialRoots: 実際のツリーから特殊ルートのIDとタイトルを拾う', () => {
  const roots = listSpecialRoots(fakeBrowserTree());
  assert.deepEqual(roots, [
    { id: 'toolbar', title: 'ブックマークツールバー' },
    { id: 'unfiled', title: 'その他のブックマーク' },
    { id: 'mobile', title: 'モバイルのブックマーク' },
  ]);
  assert.deepEqual(listSpecialRoots([]), []);
});

test('getDefaultParentId: 指定なし・null では先頭の特殊ルート', () => {
  const tree = fakeBrowserTree();
  assert.equal(getDefaultParentId(tree), 'toolbar');
  assert.equal(getDefaultParentId(tree, null), 'toolbar');
  assert.equal(getDefaultParentId(tree, undefined), 'toolbar');
});

test('getDefaultParentId: 有効な preferredId はそのまま使う', () => {
  assert.equal(getDefaultParentId(fakeBrowserTree(), 'mobile'), 'mobile');
  assert.equal(getDefaultParentId(fakeBrowserTree(), 'unfiled'), 'unfiled');
});

test('getDefaultParentId: 無効な preferredId は先頭の特殊ルートに倒れる', () => {
  const tree = fakeBrowserTree();
  assert.equal(getDefaultParentId(tree, '存在しないID'), 'toolbar');
  assert.equal(getDefaultParentId(tree, 'f1'), 'toolbar'); // 特殊ルートでないIDも不可
  assert.equal(getDefaultParentId([], 'mobile'), null);
  assert.equal(getDefaultParentId([]), null);
});

test('normalizeRemoteTree: 未分類(-1)のブックマークは parentUid=null', () => {
  const collections = [
    { _id: 10, title: 'コレクション', parent: null },
    { _id: 11, title: '子コレクション', parent: { $id: 10 } },
    { _id: -99, title: '負のIDは無視される', parent: null },
  ];
  const raindrops = {
    '-1': [{ _id: 100, title: '未分類リンク', link: 'https://example.com/a' }],
    10: [{ _id: 101, title: '所属リンク', link: 'https://example.com/b' }],
  };
  const nodes = normalizeRemoteTree(collections, raindrops, new IdMap());
  assert.equal(nodes['R:rd:100'].parentUid, null); // 未分類 = 仮想ルート直下
  assert.equal(nodes['R:rd:101'].parentUid, 'R:col:10');
  assert.equal(nodes['R:col:10'].parentUid, null);
  assert.equal(nodes['R:col:11'].parentUid, 'R:col:10');
  assert.equal(nodes['R:col:-99'], undefined);
});
