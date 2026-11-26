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
// 接続情報はそのままアカウントへの鍵になるため、パスフレーズで暗号化してから文字列にする。
//
// 形式: 'rfs2:' + base64(JSON)
//   JSONの中身は { v: 2, iter, salt, iv, data } で、salt/iv/data はそれぞれ base64。
//   鍵は PBKDF2(SHA-256, iter回) でパスフレーズから作り、暗号化は AES-GCM(256bit)。
//   salt と iv は書き出しのたびに乱数で作るので、同じ接続情報でも毎回違うコードになる。
// 旧形式(base64化しただけの平文)も読み込みだけは受け付ける。ただし呼び出し側で
// 「旧形式だった」と分かるよう、importSetupCode は { legacy: true } を返す。

const SETUP_CODE_PREFIX = 'rfs2:';
const PBKDF2_ITERATIONS = 210000;
const MIN_PASSPHRASE_LENGTH = 8;

function assertPassphrase(passphrase) {
  if (!passphrase) throw new Error('パスフレーズを入力してください');
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`パスフレーズは${MIN_PASSPHRASE_LENGTH}文字以上にしてください`);
  }
}

function bytesToBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveKey(passphrase, salt, iterations) {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function exportSetupCode(passphrase) {
  const auth = await getAuth();
  if (!auth) throw new Error('まだ接続されていません');
  assertPassphrase(passphrase);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plain = new TextEncoder().encode(JSON.stringify(auth));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  const envelope = {
    v: 2,
    iter: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipher)),
  };
  return SETUP_CODE_PREFIX + btoa(JSON.stringify(envelope));
}

// 戻り値: { legacy: false } = 暗号化された現行形式 / { legacy: true } = 旧形式(平文)。
export async function importSetupCode(code, passphrase) {
  const trimmed = (code || '').trim();

  if (trimmed.startsWith(SETUP_CODE_PREFIX)) {
    assertPassphrase(passphrase);
    let auth;
    try {
      const envelope = JSON.parse(atob(trimmed.slice(SETUP_CODE_PREFIX.length)));
      const key = await deriveKey(
        passphrase,
        base64ToBytes(envelope.salt),
        envelope.iter || PBKDF2_ITERATIONS
      );
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(envelope.iv) },
        key,
        base64ToBytes(envelope.data)
      );
      auth = JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw new Error(
        '設定コードを読み取れませんでした。パスフレーズが違うか、コピーした内容が壊れている可能性があります'
      );
    }
    if (!auth?.access_token) throw new Error('設定コードの中身が正しくないようです');
    await saveAuth(auth);
    return { legacy: false };
  }

  // 旧形式(暗号化されていない)。読み込んだことは呼び出し側に伝える。
  let auth;
  try {
    auth = JSON.parse(decodeURIComponent(atob(trimmed)));
  } catch {
    throw new Error('設定コードを読み取れませんでした。コピーした内容を確認してください');
  }
  if (!auth?.access_token) throw new Error('設定コードの中身が正しくないようです');
  await saveAuth(auth);
  return { legacy: true };
}
