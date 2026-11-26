// raindropApi.js — Raindrop.io REST APIの呼び出しをまとめたもの。

import { getValidAccessToken } from './auth.js';

const BASE = 'https://api.raindrop.io/rest/v1';

function retryWaitMs(res, attempt) {
  const retryAfter = res.headers.get('Retry-After');
  if (retryAfter !== null && Number.isFinite(Number(retryAfter))) return Math.min(Number(retryAfter) * 1000, 60_000);
  const reset = Number(res.headers.get('X-RateLimit-Reset')); // 回復する時刻(UNIX秒)
  if (reset > 1e9) return Math.min(Math.max(reset * 1000 - Date.now(), 1000), 60_000);
  return Math.min(1000 * 2 ** attempt, 30_000);
}

async function request(path, options = {}, retryCount = 0) {
  const token = await getValidAccessToken();
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  if (res.status === 429 && retryCount < 8) {
    // レート制限。Raindropが示す待ち時間があればそれに従い、なければ段階的に待ってから再試行する。
    await new Promise((r) => setTimeout(r, retryWaitMs(res, retryCount)));
    return request(path, options, retryCount + 1);
  }
  if (!res.ok) throw new Error(`Raindrop APIエラー ${res.status}: ${await res.text()}`);
  if (res.status === 204) return null;
  return res.json();
}

// 同時に走らせる処理の数を制限する(Raindropのレート制限=429を避けるため)。
export async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

export async function getAllCollections() {
  const [root, nested] = await Promise.all([
    request('/collections'),
    request('/collections/childrens'),
  ]);
  const byId = new Map();
  for (const c of [...(root.items || []), ...(nested.items || [])]) byId.set(c._id, c);
  return [...byId.values()];
}

export async function createCollection({ title, parentId }) {
  const body = { title };
  if (parentId) body.parent = { $id: Number(parentId) };
  const res = await request('/collection', { method: 'POST', body: JSON.stringify(body) });
  return res.item;
}

export async function updateCollection(id, patch) {
  const res = await request(`/collection/${id}`, { method: 'PUT', body: JSON.stringify(patch) });
  return res.item;
}

export async function deleteCollection(id) {
  return request(`/collection/${id}`, { method: 'DELETE' });
}

export async function getAllRaindrops(collectionId) {
  const items = [];
  const seen = new Set(); // 取得中に追加・削除があるとページ境界で重複するので、_idで除く
  let page = 0;
  const perpage = 50;
  while (true) {
    const res = await request(`/raindrops/${collectionId}?page=${page}&perpage=${perpage}&sort=-created`);
    for (const it of res.items) {
      if (!seen.has(it._id)) {
        seen.add(it._id);
        items.push(it);
      }
    }
    if (res.items.length < perpage) break;
    page += 1;
  }
  return items;
}

export async function createRaindrop({ title, url, collectionId }) {
  const body = { title, link: url, collection: { $id: Number(collectionId) } };
  const res = await request('/raindrop', { method: 'POST', body: JSON.stringify(body) });
  return res.item;
}

export async function updateRaindrop(id, patch) {
  const res = await request(`/raindrop/${id}`, { method: 'PUT', body: JSON.stringify(patch) });
  return res.item;
}

export async function deleteRaindrop(id) {
  return request(`/raindrop/${id}`, { method: 'DELETE' });
}
