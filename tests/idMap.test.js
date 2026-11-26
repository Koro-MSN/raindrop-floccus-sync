// idMap.js のテスト。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IdMap } from '../src/idMap.js';

test('link: ローカルIDとリモートキーを uid で相互に引ける', () => {
  const m = new IdMap();
  m.linkLocal('local-1', 'uid-1');
  m.linkRemote('rd:42', 'uid-1');
  assert.equal(m.uidOfLocal('local-1'), 'uid-1');
  assert.equal(m.uidOfRemote('rd:42'), 'uid-1');
  assert.equal(m.localIdOf('uid-1'), 'local-1');
  assert.equal(m.remoteKeyOf('uid-1'), 'rd:42');
});

test('link: 同じIDを別の uid に付け替えると、前の uid からは引けなくなる', () => {
  const m = new IdMap();
  m.linkLocal('local-1', 'uid-1');
  m.linkLocal('local-1', 'uid-2');
  assert.equal(m.uidOfLocal('local-1'), 'uid-2');
  assert.equal(m.localIdOf('uid-1'), null);
  assert.equal(m.localIdOf('uid-2'), 'local-1');
});

test('unlink: 片方向を外すと逆引きも消える', () => {
  const m = new IdMap();
  m.linkRemote('col:7', 'uid-1');
  m.unlinkRemote('col:7');
  assert.equal(m.uidOfRemote('col:7'), null);
  assert.equal(m.remoteKeyOf('uid-1'), null);
});

test('prune: 実在しないIDの対応だけを捨てる', () => {
  const m = new IdMap();
  m.linkLocal('keep', 'uid-keep');
  m.linkLocal('drop', 'uid-drop');
  m.linkRemote('rd:1', 'uid-keep');
  m.linkRemote('rd:2', 'uid-drop');
  m.prune(new Set(['keep']), new Set(['rd:1']));
  assert.equal(m.uidOfLocal('keep'), 'uid-keep');
  assert.equal(m.uidOfLocal('drop'), null);
  assert.equal(m.uidOfRemote('rd:1'), 'uid-keep');
  assert.equal(m.uidOfRemote('rd:2'), null);
});

test('既定形の uid からは、未登録でも ID を復元できる', () => {
  const m = new IdMap();
  assert.equal(m.localIdOf('L:abc123'), 'abc123');
  assert.equal(m.remoteKeyOf('R:rd:42'), 'rd:42');
  assert.equal(m.remoteKeyOf('R:col:7'), 'col:7');
  // 種別が合わないものは復元しない
  assert.equal(m.localIdOf('R:rd:42'), null);
  assert.equal(m.remoteKeyOf('L:abc123'), null);
  assert.equal(m.localIdOf('まったく別の文字列'), null);
  assert.equal(m.localIdOf(null), null);
});

test('toJSON と再構築で対応表が往復する', () => {
  const m = new IdMap();
  m.linkLocal('local-1', 'uid-1');
  m.linkRemote('rd:42', 'uid-1');
  const restored = new IdMap(m.toJSON());
  assert.equal(restored.uidOfLocal('local-1'), 'uid-1');
  assert.equal(restored.remoteKeyOf('uid-1'), 'rd:42');
  assert.equal(restored.toJSON().version, m.toJSON().version);
});
