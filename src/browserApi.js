// browserApi.js — Chrome/Firefox両対応のための薄い層。
// FirefoxはPromiseベースの `browser.*` を持つ。Chromeには無いので `chrome.*` を使う。
export const ext = globalThis.browser ?? globalThis.chrome;

// Android版Firefoxには、拡張機能からブックマークを読み書きするAPI(bookmarks)が無い。
// その環境ではブックマークの同期そのものができないので、事前に検出して分かりやすく伝える。
export const hasBookmarksApi = () => !!ext?.bookmarks;

export const BOOKMARKS_UNSUPPORTED_MESSAGE =
  'このブラウザ(Android版Firefoxなど)には、拡張機能からブックマークを読み書きするAPIがないため、同期できません。PC版のFirefox/Chromeで使ってください。';
