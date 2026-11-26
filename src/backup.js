// backup.js — 同期の前にブラウザのブックマークを保存しておき、必要なら書き出せるようにする。
// 書き出し形式は、Firefox/Chromeの「HTMLからブックマークをインポート」で読み込める形式(Netscape形式)。

// getTree()の結果から、復元に必要な最小限(タイトル・URL・階層)だけ残す。
export function simplifyTree(bookmarkTreeNodes) {
  function conv(n) {
    if (n.type === 'separator') return null;
    if (n.url) return { title: n.title || '', url: n.url };
    return { title: n.title || '', children: (n.children || []).map(conv).filter(Boolean) };
  }
  const out = [];
  bookmarkTreeNodes.forEach((trueRoot) => {
    (trueRoot.children || []).forEach((specialRoot) => out.push(conv(specialRoot)));
  });
  return out.filter(Boolean);
}

const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function toNetscapeHtml(simplified) {
  const lines = [];
  function walk(nodes, indent) {
    for (const n of nodes) {
      if (n.url) {
        lines.push(`${indent}<DT><A HREF="${esc(n.url)}">${esc(n.title)}</A>`);
      } else {
        lines.push(`${indent}<DT><H3>${esc(n.title)}</H3>`);
        lines.push(`${indent}<DL><p>`);
        walk(n.children || [], indent + '    ');
        lines.push(`${indent}</DL><p>`);
      }
    }
  }
  walk(simplified, '    ');
  return [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
    ...lines,
    '</DL><p>',
    '',
  ].join('\n');
}
