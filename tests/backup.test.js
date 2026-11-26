// backup.js のテスト。Netscape形式への書き出し時のエスケープを確認する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toNetscapeHtml, simplifyTree } from '../src/backup.js';

test('toNetscapeHtml: タイトルとURLの & < > " をエスケープする', () => {
  const html = toNetscapeHtml([
    {
      title: 'フォルダ <A> & "B"',
      children: [
        { title: 'T & <t> "q"', url: 'https://example.com/?a=1&b="x"<y>' },
      ],
    },
  ]);
  assert.ok(html.includes('<H3>フォルダ &lt;A&gt; &amp; &quot;B&quot;</H3>'));
  assert.ok(
    html.includes(
      '<A HREF="https://example.com/?a=1&amp;b=&quot;x&quot;&lt;y&gt;">T &amp; &lt;t&gt; &quot;q&quot;</A>'
    )
  );
  // エスケープ漏れ(生の <A> や &b= がそのまま出る)がないこと
  assert.ok(!html.includes('<H3>フォルダ <A>'));
  assert.ok(!html.includes('&b="x"'));
});

test('toNetscapeHtml: Netscape形式の体裁(ヘッダーとDL構造)を持つ', () => {
  const html = toNetscapeHtml([{ title: 'リンク', url: 'https://example.com/' }]);
  assert.ok(html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>'));
  assert.ok(html.includes('<DL><p>'));
  assert.ok(html.includes('<DT><A HREF="https://example.com/">リンク</A>'));
});

test('simplifyTree: 特殊ルート配下だけを残し、区切り線を落とす', () => {
  const tree = [
    {
      id: '0',
      children: [
        {
          id: 'toolbar',
          title: 'ツールバー',
          children: [
            { id: 'b1', title: 'リンク', url: 'https://example.com/' },
            { id: 's1', type: 'separator', title: '' },
          ],
        },
      ],
    },
  ];
  const simplified = simplifyTree(tree);
  assert.equal(simplified.length, 1);
  assert.deepEqual(simplified[0].children, [{ title: 'リンク', url: 'https://example.com/' }]);
});
