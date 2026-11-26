// idMap.js — ブラウザ側ID ⇄ 共通ID(uid) ⇄ Raindrop側ID の対応表。
//
// Raindropのコレクションとブックマークは別のID空間(同じ数字が両方に存在し得る)なので、
// Raindrop側IDは必ず 'col:123' / 'rd:123' のように種別付き(remoteKey)で扱う。
// 両方向の検索をMapで持ち、毎回全件を線形検索しないようにしている。

export const ID_MAP_VERSION = 2;

export class IdMap {
  constructor(raw) {
    this.byLocal = { ...(raw?.byLocal || {}) }; // localId -> uid
    this.byRemote = { ...(raw?.byRemote || {}) }; // remoteKey -> uid
    this.uidToLocal = new Map();
    this.uidToRemote = new Map();
    for (const [id, uid] of Object.entries(this.byLocal)) this.uidToLocal.set(uid, id);
    for (const [key, uid] of Object.entries(this.byRemote)) this.uidToRemote.set(uid, key);
  }

  uidOfLocal(localId) {
    return this.byLocal[localId] ?? null;
  }
  uidOfRemote(remoteKey) {
    return this.byRemote[remoteKey] ?? null;
  }
  // uidが未登録でも、'L:<ブラウザID>' / 'R:<種別:ID>' という既定の形ならIDを取り出せる
  // (まだ対応表に載せていない=相手側にまだ作っていない、というだけなので、呼び出し側が存在確認する)。
  localIdOf(uid) {
    const id = this.uidToLocal.get(uid);
    if (id !== undefined) return id;
    return typeof uid === 'string' && uid.startsWith('L:') ? uid.slice(2) : null;
  }
  remoteKeyOf(uid) {
    const key = this.uidToRemote.get(uid);
    if (key !== undefined) return key;
    return typeof uid === 'string' && uid.startsWith('R:') ? uid.slice(2) : null;
  }

  linkLocal(localId, uid) {
    const prevUid = this.byLocal[localId];
    if (prevUid !== undefined && this.uidToLocal.get(prevUid) === localId) this.uidToLocal.delete(prevUid);
    const prevId = this.uidToLocal.get(uid);
    if (prevId !== undefined && prevId !== localId) delete this.byLocal[prevId];
    this.byLocal[localId] = uid;
    this.uidToLocal.set(uid, localId);
  }

  linkRemote(remoteKey, uid) {
    const prevUid = this.byRemote[remoteKey];
    if (prevUid !== undefined && this.uidToRemote.get(prevUid) === remoteKey) this.uidToRemote.delete(prevUid);
    const prevKey = this.uidToRemote.get(uid);
    if (prevKey !== undefined && prevKey !== remoteKey) delete this.byRemote[prevKey];
    this.byRemote[remoteKey] = uid;
    this.uidToRemote.set(uid, remoteKey);
  }

  unlinkLocal(localId) {
    const uid = this.byLocal[localId];
    delete this.byLocal[localId];
    if (uid !== undefined && this.uidToLocal.get(uid) === localId) this.uidToLocal.delete(uid);
  }

  unlinkRemote(remoteKey) {
    const uid = this.byRemote[remoteKey];
    delete this.byRemote[remoteKey];
    if (uid !== undefined && this.uidToRemote.get(uid) === remoteKey) this.uidToRemote.delete(uid);
  }

  // 実在しなくなったIDの対応を捨てる(残っていると存在しないIDへの操作でエラーになる)。
  prune(liveLocalIds, liveRemoteKeys) {
    for (const id of Object.keys(this.byLocal)) if (!liveLocalIds.has(id)) this.unlinkLocal(id);
    for (const key of Object.keys(this.byRemote)) if (!liveRemoteKeys.has(key)) this.unlinkRemote(key);
  }

  toJSON() {
    return { version: ID_MAP_VERSION, byLocal: this.byLocal, byRemote: this.byRemote };
  }
}
