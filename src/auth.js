// auth.js — Raindropとの接続(トークン/OAuth)と、接続設定の引き継ぎ機能。

import { getAuth, saveAuth } from './storage.js';
import { ext } from './browserApi.js';

const RAINDROP_AUTH_URL = 'https://raindrop.io/oauth/authorize';
const RAINDROP_TOKEN_URL = 'https://raindrop.io/oauth/access_token';

export function getRedirectUri() {
  return ext.identity.getRedirectURL();
}

// トークンを貼り付けて接続する(基本の方法)。
export async function connectWithToken(token) {
  const trimmed = (token || '').trim();
  if (trimmed.length < 10) throw new Error('トークンの形式が正しくないようです');
  await saveAuth({
    access_token: trimmed,
    refresh_token: null,
    expires_at: Infinity,
    mode: 'token',
  });
}

// OAuthで接続する(別の方法)。
export async function connectWithOAuth(clientId, clientSecret) {
  const redirectUri = getRedirectUri();
  const authUrl =
    `${RAINDROP_AUTH_URL}?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}`;

  const responseUrl = await ext.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  if (!responseUrl) throw new Error('接続がキャンセルされました');

  const code = new URL(responseUrl).searchParams.get('code');
  if (!code) throw new Error('認証コードを取得できませんでした');

  const res = await fetch(RAINDROP_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  if (!res.ok) throw new Error(`接続に失敗しました(${res.status})`);
  const data = await res.json();

  await saveAuth({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
    client_id: clientId,
    client_secret: clientSecret,
    mode: 'oauth',
  });
}

async function refreshAccessToken() {
  const auth = await getAuth();
  if (!auth?.refresh_token) throw new Error('接続の更新ができません。もう一度接続してください');
  const res = await fetch(RAINDROP_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: auth.refresh_token,
      client_id: auth.client_id,
      client_secret: auth.client_secret,
    }),
  });
  if (!res.ok) throw new Error('接続の更新に失敗しました');
  const data = await res.json();
  const updated = {
    ...auth,
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? auth.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };
  await saveAuth(updated);
  return updated;
}

export async function getValidAccessToken() {
  const auth = await getAuth();
  if (!auth) throw new Error('Raindropに接続されていません');
  if (auth.mode !== 'oauth') return auth.access_token; // トークン方式はそのまま使う
  if (Date.now() > auth.expires_at - 60_000) {
    const refreshed = await refreshAccessToken();
    return refreshed.access_token;
  }
  return auth.access_token;
}

// ---- 他の端末・プロファイルへの引き継ぎ ----
// 接続情報をまるごと1つの文字列にまとめ、コピペだけで別の環境に持っていけるようにする。

export async function exportSetupCode() {
  const auth = await getAuth();
  if (!auth) throw new Error('まだ接続されていません');
  return btoa(encodeURIComponent(JSON.stringify(auth)));
}

export async function importSetupCode(code) {
  let auth;
  try {
    auth = JSON.parse(decodeURIComponent(atob(code.trim())));
  } catch {
    throw new Error('設定コードを読み取れませんでした。コピーした内容を確認してください');
  }
  if (!auth?.access_token) throw new Error('設定コードの中身が正しくないようです');
  await saveAuth(auth);
}
