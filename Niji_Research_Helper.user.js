// ==UserScript==
// @name         Niji Research Helper
// @namespace    niji-pov-helper
// @version      1.0.145
// @updateURL    https://raw.githubusercontent.com/dearlylovedxxx-afk/niji-research-helper/main/Niji_Research_Helper.meta.js
// @downloadURL  https://raw.githubusercontent.com/dearlylovedxxx-afk/niji-research-helper/main/Niji_Research_Helper.user.js
// @description  comment2434 と YouTube をつなぐ調査支援ツール。IndexedDB蓄積、Holodexの429待機制御、Wiki照合状況の見える化でアーカイブ調査を安定化します。
// @author       ChatGPT + user
// @match        https://comment2434.com/comment/*
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @match        https://youtube.com/*
// @match        https://www.twitch.tv/*
// @match        https://twitch.tv/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.addValueChangeListener
// @grant        GM.removeValueChangeListener
// @grant        GM.addStyle
// @grant        GM.xmlHttpRequest
// @grant        GM.xmlhttpRequest
// @grant        GM.openInTab
// @connect      holodex.net
// @connect      www.googleapis.com
// @connect      gql.twitch.tv
// @connect      wikiwiki.jp
// @connect      niji-research-backup.dearlylovedxxx.workers.dev
// @run-at       document-idle
// @noframes
// ==/UserScript==

(async () => {
  'use strict';

  // YouTube のライブチャット iframe などでは動かさない。
  // @noframes が効かない環境への二重ガード。
  if (window.top !== window.self) return;

  // Mobile YouTube diagnostic: created before GM calls so a missing badge means
  // the userscript was not injected (or failed even before executing its body).
  const ytBootBadge = /(^|\.)youtube\.com$/i.test(location.hostname)
    ? (() => {
        const badge = document.createElement('div');
        badge.id = 'npf-yt-boot-badge';
        badge.textContent = 'NIJI 読み込み中';
        const props = {
          position: 'fixed', top: 'calc(8px + env(safe-area-inset-top, 0px))',
          right: '8px', padding: '5px 9px', 'z-index': '2147483647',
          display: 'block', visibility: 'visible', opacity: '1',
          background: '#5145b5', color: '#fff', 'border-radius': '8px',
          'font-size': '11px', 'font-weight': '700', 'line-height': '1.4',
          'pointer-events': 'none', 'max-width': '75vw',
        };
        for (const [key, value] of Object.entries(props)) badge.style.setProperty(key, value, 'important');
        document.documentElement.appendChild(badge);
        return badge;
      })()
    : null;

  const VERSION = '1.0.145';
  const API = 'https://holodex.net/api/v2';
  const KEY_API = 'npf_holodex_api_key';
  const KEY_YT_API = 'npf_youtube_api_key_local_v1'; // GM local cache; Niji Cloud shares only the separately encrypted v2 credentials
  const KEY_FAVS = 'npf_favorites';
  const KEY_FAVS_SHADOW = 'npf_favorites_shadow_v1'; // legacy/local safety copy
  const KEY_FAVS_REV = 'npf_favorites_revision_v1';
  const KEY_FAVS_RECORD = 'npf_favorites_record_v2'; // versioned GM safety record
  const LS_FAVS_RECORD = 'npf_favorites_record_v2'; // local cache only; pCloud is authoritative
  // Favorites reuse the EXISTING /v1/backups gateway unchanged.
  // A dedicated logical device keeps favorite generations separate from research DB backups.
  const FAV_CLOUD_DEVICE = 'nrh-favorites-global';
  const FAV_CLOUD_ORIGIN = 'https://www.youtube.com';
  const KEY_LIVER_FAVS = 'npf_liver_favorites_v1'; // 検索フォーム専用・既存のチャンネルお気に入りとは別
  const KEY_SETTINGS = 'npf_settings';
  const KEY_SYNC = 'npf_sync_points';
  const KEY_YT_SEEK_HANDOFF = 'npf_youtube_seek_handoff_v1';
  const KEY_YT_TS_PINS = 'npf_youtube_timestamp_pins_v1';
  const KEY_YT_PRIORITY_OVERLAY_UI = 'npf_youtube_priority_overlay_ui_v1'; // device-local; do not cloud-sync
  const KEY_CAL = 'npf_video_sync_calibration';
  const KEY_PREF_REV = 'npf_preferences_revision_v1';
  const KEY_WIKI_CACHE = 'npf_wiki_cache_v11';
  const WIKI_BASE = 'https://wikiwiki.jp/nijisanji';
  const WIKI_CACHE_TTL = 12 * 60 * 60 * 1000;
  const WIKI_CACHE_FORMAT_VERSION = 2; // v2: successful Wiki datasets/per-video checks expire and can refresh

  // ---------- persistent local research DB (IndexedDB) ----------
  // YouTube上の調査データだけをブラウザ内へ保存する。画像・動画本体は保存しない。
  const NRH_DB_NAME = 'NijiResearchHelperDB';
  const NRH_DB_VERSION = 1;
  const NRH_PAIR_TTL = 12 * 60 * 60 * 1000;
  let nrhDbPromise = null;
  // Cloud backup is off until the user explicitly connects the separate gateway.
  const cloud = { enabled:false, token:'', busy:false, syncBusy:false, dirty:false, writes:0, timer:null,
    lastSavedAt:0, lastRemoteId:'', nextRetryAt:0, suppressMarks:0, initialized:false, status:'未接続' };
  const CLOUD_CONFIG_KEY = 'npf_cloud_backup_config_v1';
  const CLOUD_PENDING_KEY = 'npf_cloud_backup_pending_v1';
  const CLOUD_URL = 'https://niji-research-backup.dearlylovedxxx.workers.dev';
  const CLOUD_STORES = ['videos','channels','wiki','pairs'];
  const RESEARCH_CLOUD_DEVICE = 'nrh-research-global';
  const PREF_CLOUD_DEVICE = 'nrh-preferences-global';
  // API secrets are encrypted in their own dedicated Niji Cloud backup stream, never in research/preference snapshots.
  const API_SECRET_CLOUD_DEVICE = 'nrh-api-secrets-global';
  const API_SECRET_CRYPTO_LOCAL = 'npf_api_secrets_crypto_local_v1';
  const API_SECRET_REVISIONS_LOCAL = 'npf_api_secrets_revisions_local_v1';
  const PREF_CLOUD_ORIGIN = 'https://www.youtube.com';

  function nrhDbEnabled() {
    // Same original DB name/schema, scoped naturally to each browser origin.
    // m.youtube.com and www.youtube.com do NOT share IndexedDB; nor do devices.
    return isYoutubeHost() && typeof indexedDB !== 'undefined';
  }

  function nrhDbOpen() {
    if (!nrhDbEnabled()) return Promise.reject(new Error('IndexedDB unavailable'));
    if (nrhDbPromise) return nrhDbPromise;
    nrhDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(NRH_DB_NAME, NRH_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        let videos;
        if (!db.objectStoreNames.contains('videos')) videos = db.createObjectStore('videos', { keyPath: 'id' });
        else videos = req.transaction.objectStore('videos');
        if (!videos.indexNames.contains('channelId')) videos.createIndex('channelId', 'channelId', { unique: false });
        if (!videos.indexNames.contains('availableAt')) videos.createIndex('availableAt', 'availableAt', { unique: false });

        let channels;
        if (!db.objectStoreNames.contains('channels')) channels = db.createObjectStore('channels', { keyPath: 'id' });
        else channels = req.transaction.objectStore('channels');
        if (!channels.indexNames.contains('normalizedName')) channels.createIndex('normalizedName', 'normalizedName', { unique: false });

        if (!db.objectStoreNames.contains('wiki')) db.createObjectStore('wiki', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('pairs')) db.createObjectStore('pairs', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => console.warn('[NRH][DB] upgrade blocked');
    });
    return nrhDbPromise;
  }

  async function nrhDbGet(store, key) {
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function nrhDbGetByIndex(store, indexName, key) {
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).index(indexName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function nrhDbPut(store, value) {
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => { cloudMarkChanged(); resolve(value); };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  async function nrhDbGetAll(store) {
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function nrhDbCount(store) {
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).count();
      req.onsuccess = () => resolve(Number(req.result || 0));
      req.onerror = () => reject(req.error);
    });
  }

  async function nrhDbClear(store) {
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }

  async function nrhDbMergeVideo(id, patch = {}) {
    if (!id || !nrhDbEnabled()) return null;
    const db = await nrhDbOpen();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('videos', 'readwrite');
      const store = tx.objectStore('videos');
      const getReq = store.get(id);
      let merged = null;
      getReq.onsuccess = () => {
        merged = { ...(getReq.result || {}), ...patch, id, updatedAt: Date.now() };
        store.put(merged);
      };
      tx.oncomplete = () => { cloudMarkChanged(); resolve(merged); };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function nrhMetaTtl(meta = null) {
    const now = Date.now();
    const status = String(meta?.status || '').toLowerCase();
    if (/live|upcoming/.test(status)) return 30 * 60 * 1000;
    const d = meta ? startOf(meta) : null;
    const t = d && !Number.isNaN(d.getTime()) ? d.getTime() : 0;
    const age = t ? Math.max(0, now - t) : Infinity;
    if (age < 24 * 60 * 60 * 1000) return 3 * 60 * 60 * 1000;
    if (age < 7 * 24 * 60 * 60 * 1000) return 12 * 60 * 60 * 1000;
    if (age < 30 * 24 * 60 * 60 * 1000) return 7 * 24 * 60 * 60 * 1000;
    if (age < 180 * 24 * 60 * 60 * 1000) return 30 * 24 * 60 * 60 * 1000;
    return 180 * 24 * 60 * 60 * 1000;
  }

  function nrhVideoRecordFresh(record) {
    if (!record?.meta) return false;
    const status = String(record.meta.status || '').toLowerCase();
    const started = startOf(record.meta);
    // 30日以上前の終了済みアーカイブは、ID照合のたびにHolodexへ取り直さない。
    // 新着・配信中は従来どおり短いTTLで更新対象とする。
    if (!/(?:live|upcoming)/.test(status) && started && !Number.isNaN(started.getTime())
        && Date.now() - started.getTime() >= 30 * 24 * 60 * 60 * 1000) return true;
    if (!record.holodexFetchedAt) return false;
    return Number(record.holodexFetchedAt) + nrhMetaTtl(record.meta) > Date.now();
  }

  async function nrhDbSaveChannel(channel) {
    const id = channel?.id || channel?.channel?.id || '';
    if (!id || !nrhDbEnabled()) return;
    const name = channel?.name || channel?.channel?.name || '';
    const englishName = channel?.english_name || channel?.channel?.english_name || '';
    const normalizedName = normalizeCollaboratorName(name || englishName);
    await nrhDbPut('channels', { id, name, englishName, normalizedName, data: channel, fetchedAt: Date.now() });
  }

  async function nrhDbSaveVideoMeta(id, meta) {
    if (!id || !meta || !nrhDbEnabled()) return;
    const channel = meta?.channel || null;
    await nrhDbMergeVideo(id, {
      meta,
      holodexFetchedAt: Date.now(),
      title: meta?.title || '',
      channelId: channel?.id || meta?.channel_id || '',
      channelName: channel?.name || '',
      availableAt: meta?.available_at || meta?.start_actual || meta?.start_scheduled || '',
    });
    if (channel?.id) void nrhDbSaveChannel(channel).catch(() => {});
    for (const m of (meta?.mentions || [])) {
      const c = m?.channel || m;
      if (c?.id) void nrhDbSaveChannel(c).catch(() => {});
    }
  }

  async function nrhDbSaveWikiInfo(id, info, sourceUrl = '', fetchedAt = Date.now()) {
    if (!id || !nrhDbEnabled()) return;
    await nrhDbMergeVideo(id, {
      wikiInfo: info || null,
      wikiSourceUrl: sourceUrl || info?.sourceUrl || '',
      wikiFetchedAt: Number(fetchedAt) > 0 ? Number(fetchedAt) : Date.now(),
      wikiCacheVersion: WIKI_CACHE_FORMAT_VERSION,
    });
  }

  async function nrhDbReplaceWikiCache(cacheObj = {}) {
    if (!nrhDbEnabled()) return;
    const db = await nrhDbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('wiki', 'readwrite');
      const store = tx.objectStore('wiki');
      store.clear();
      for (const [key, data] of Object.entries(cacheObj || {})) store.put({ key, data, fetchedAt: Number(data?.fetchedAt || Date.now()) });
      tx.oncomplete = () => { cloudMarkChanged(); resolve(); };
      tx.onerror = () => reject(tx.error);
    });
  }

  async function nrhDbLoadWikiCache() {
    if (!nrhDbEnabled()) return {};
    const rows = await nrhDbGetAll('wiki');
    const out = {};
    for (const r of rows) if (r?.key && r?.data) out[r.key] = r.data;
    return out;
  }

  async function nrhHydrateEntryFromDb(entry) {
    if (!entry?.id || !nrhDbEnabled()) return { found: false, fresh: false };
    try {
      const rec = await nrhDbGet('videos', entry.id);
      if (!rec || !entry.el?.isConnected) return { found: false, fresh: false };
      if (rec.meta) {
        entry.meta = rec.meta;
        research.metaCache.set(entry.id, rec.meta);
      }
      if (rec.wikiInfo) {
        entry.wikiInfo = rec.wikiInfo;
        entry.wikiSourceUrl = rec.wikiSourceUrl || rec.wikiInfo?.sourceUrl || '';
        const wikiFetchedAt = Number(rec.wikiFetchedAt || 0);
        entry.wikiFetchedAt = wikiFetchedAt;
        entry.wikiChecked = Number(rec.wikiCacheVersion || 0) >= WIKI_CACHE_FORMAT_VERSION
          && wikiFetchedAt > 0 && wikiFetchedAt + WIKI_CACHE_TTL > Date.now();
      }
      // 古いWiki結果は画面には残すが「照合済み」扱いにはせず、取得ONなら裏で再照合する。
      if (rec.meta || rec.wikiInfo) renderResearchEntry(entry, entry.wikiChecked);
      return { found: !!rec.meta, fresh: nrhVideoRecordFresh(rec), record: rec };
    } catch (err) {
      console.debug('[NRH][DB hydrate]', entry.id, err?.message || err);
      return { found: false, fresh: false };
    }
  }

  async function nrhDbStats() {
    if (!nrhDbEnabled()) return { videos: 0, channels: 0, wiki: 0, pairs: 0 };
    const [videos, channels, wiki, pairs] = await Promise.all(['videos','channels','wiki','pairs'].map(nrhDbCount));
    return { videos, channels, wiki, pairs };
  }

  async function updateResearchDbStatus() {
    // YouTubeのSPA再描画で同一IDの表示が複製されることがあるため、常に1個へ整理する。
    const dbEls = $$('#npf-r-db-status');
    const el = dbEls[0] || null;
    for (const dup of dbEls.slice(1)) dup.remove();
    if (!el) return;
    el.replaceChildren();
    if (!nrhDbEnabled()) { el.textContent = '💾 ローカルDB: 利用不可'; return; }
    try {
      const s = await nrhDbStats();
      const head = document.createElement('div');
      head.className = 'npf-r-db-head';
      head.textContent = `💾 DB蓄積　動画メタ ${s.videos}本 ・ チャンネル ${s.channels}人`;
      const sub = document.createElement('div');
      sub.className = 'npf-r-db-sub';
      sub.textContent = `Wikiキャッシュ ${s.wiki}セット ・ コラボ検索 ${s.pairs}組`;
      sub.title = 'Wikiキャッシュの「セット」は年別ページ等の保存単位です。Wiki一致動画数とは別の数字です。';
      el.append(head, sub);
      el.title = 'ブラウザ内のIndexedDBに保存済みの件数です。画像・動画本体は保存していません。';
    } catch (err) {
      el.textContent = `💾 ローカルDB: 読み込みエラー (${err?.message || err})`;
    }
  }

  async function backupResearchDb() {
    try {
      const stores = {};
      for (const name of ['videos','channels','wiki','pairs']) stores[name] = await nrhDbGetAll(name);
      const payload = { app: 'Niji Research Helper', version: VERSION, dbVersion: NRH_DB_VERSION, exportedAt: new Date().toISOString(), stores };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `niji-research-helper-db-${new Date().toISOString().slice(0,10)}.json`;
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      toast('💾 ローカルDBのバックアップを書き出しました');
    } catch (err) {
      toast(`DBバックアップ失敗: ${err?.message || err}`);
    }
  }

  async function restoreResearchDbFile(file) {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data?.stores || typeof data.stores !== 'object') throw new Error('バックアップ形式が違います');
      const db = await nrhDbOpen();
      for (const name of ['videos','channels','wiki','pairs']) {
        const rows = Array.isArray(data.stores[name]) ? data.stores[name] : [];
        await new Promise((resolve, reject) => {
          const tx = db.transaction(name, 'readwrite');
          const store = tx.objectStore(name);
          for (const row of rows) store.put(row);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
      }
      const dbWiki = await nrhDbLoadWikiCache();
      state.wikiCache = { ...(state.wikiCache || {}), ...dbWiki };
      research.metaCache.clear();
      for (const e of currentResearchEntries()) { e.meta = null; e.wikiInfo = null; e.wikiChecked = false; void nrhHydrateEntryFromDb(e); }
      await updateResearchDbStatus();
      cloudMarkChanged();
      toast('📥 ローカルDBを復元しました');
    } catch (err) {
      toast(`DB復元失敗: ${err?.message || err}`);
    }
  }

  async function clearResearchDb() {
    if (!confirm('Niji Research Helper のローカルDBを初期化しますか？\nAPIキー・お気に入り・設定は消えません。')) return;
    try {
      await Promise.all(['videos','channels','wiki','pairs'].map(nrhDbClear));
      research.metaCache.clear();
      research.channelResolveCache.clear();
      state.wikiCache = {};
      await gmSet(KEY_WIKI_CACHE, {});
      await updateResearchDbStatus();
      toast('🗑 ローカルDBを初期化しました');
    } catch (err) {
      toast(`DB初期化失敗: ${err?.message || err}`);
    }
  }

  async function initResearchDb() {
    if (!nrhDbEnabled()) return;
    try {
      await nrhDbOpen();
      const dbWiki = await nrhDbLoadWikiCache();
      // 旧GMキャッシュを初回だけIndexedDBへ移し、以後は両方を同期して互換性を保つ。
      state.wikiCache = { ...dbWiki, ...(state.wikiCache || {}) };
      if (Object.keys(state.wikiCache).length) {
        cloud.suppressMarks++; // legacy cache hydration is not a fresh user change
        try { await nrhDbReplaceWikiCache(state.wikiCache); } finally { cloud.suppressMarks--; }
      }
    } catch (err) {
      console.warn('[NRH][DB init]', err);
    }
  }

  const DEFAULT_SETTINGS = {
    favoriteFirst: true,
    eventFirst: true,
    searchWindowHours: 24,
    youtubeCopyMode: 'title-url',
    autoResearchChannels: [],
    preferredCommentAuthors: [],
  };

  const state = {
    apiKey: '',
    favorites: [],
    favoriteStorageReadable: true,
    favoriteRevision: 0,
    favoriteStorageStatus: '',
    favoriteCloudReady: false,
    favoriteCloudBusy: false,
    favoriteCloudToken: '',
    favoriteCloudBackupId: '',
    favoriteBundleVersion: 0,
    liverFavorites: [],
    settings: { ...DEFAULT_SETTINGS },
    sheet: null,
    toastTimer: null,
    observerTimer: null,
    syncPoints: {},
    youtubeTimestampPins: {},
    calibration: {},
    preferenceRevision: 0,
    preferenceCloudBusy: false,
    preferenceCloudReady: false,
    preferenceCloudToken: '',
    preferenceCloudBackupId: '',
    preferenceCloudTimer: null,
    preferenceCloudSuppress: 0,
    wikiCache: {},
    apiSecretBusy: false,
    apiSecretReady: false,
    apiSecretStatus: 'Niji Cloudに接続するとAPIキーも自動同期します。',
    apiSecretTimer: null,
  };

  // ---------- compatibility helpers ----------
  async function gmGet(key, fallback) {
    try {
      const v = await GM.getValue(key, fallback);
      return v ?? fallback;
    } catch (e) {
      console.warn('[NPF] GM.getValue failed', e);
      return fallback;
    }
  }

  async function gmSet(key, value) {
    try {
      await GM.setValue(key, value);
      if (key === KEY_API || key === KEY_YT_API) {
        // Deliberate edits are versioned. Direct GM writes during cloud restore
        // bypass this hook so a remote value is not mistaken for a local edit.
        await apiSecretRecordLocalChange(key === KEY_API ? 'holodex' : 'youtube', String(value || ''));
      }
      if ([KEY_LIVER_FAVS, KEY_SETTINGS, KEY_SYNC, KEY_CAL].includes(key)) cloudMarkChanged();
      if ([KEY_SETTINGS, KEY_SYNC, KEY_CAL].includes(key) && !state.preferenceCloudSuppress) {
        state.preferenceRevision = Math.max(Date.now(), Number(state.preferenceRevision || 0) + 1);
        await GM.setValue(KEY_PREF_REV, state.preferenceRevision);
        preferenceCloudSchedule();
      }
    } catch (e) {
      console.warn('[NPF] GM.setValue failed', e);
      throw e;
    }
  }

  function favoriteRecordItems(value) {
    return Array.isArray(value) ? value.filter(x => x && (x.id || x.name)).map(x => ({
      id:String(x.id || ''), name:String(x.name || '')
    })) : [];
  }

  function liverFavoriteRecordItems(value) {
    const out=[], seen=new Set();
    for (const x of Array.isArray(value) ? value : []) {
      const name=String(x?.name || '').trim();
      const val=String(x?.value || '');
      const key=normalizedName(name) || val;
      if (!key || seen.has(key)) continue;
      seen.add(key); out.push({value:val,name});
    }
    return out;
  }

  function liverFavoriteHash(items) {
    return JSON.stringify(liverFavoriteRecordItems(items)
      .map(x => [x.value,x.name])
      .sort((a,b)=>(a[0]+'\u0000'+a[1]).localeCompare(b[0]+'\u0000'+b[1])));
  }

  function favoriteHash(items) {
    return JSON.stringify(favoriteRecordItems(items)
      .map(x => [x.id, x.name])
      .sort((a,b) => (a[0]+'\u0000'+a[1]).localeCompare(b[0]+'\u0000'+b[1])));
  }

  function favoriteLocalRecordRead() {
    if (!/(^|\.)comment2434\.com$/i.test(location.hostname)) return null;
    try {
      const raw=localStorage.getItem(LS_FAVS_RECORD);
      if (!raw) return null;
      const rec=JSON.parse(raw);
      return rec && Number.isFinite(Number(rec.rev)) && Array.isArray(rec.items) ? rec : null;
    } catch (e) {
      console.warn('[NPF] favorite localStorage read failed', e);
      return null;
    }
  }

  function favoriteLocalRecordWrite(record) {
    if (!/(^|\.)comment2434\.com$/i.test(location.hostname)) return false;
    try {
      localStorage.setItem(LS_FAVS_RECORD, JSON.stringify(record));
      return true;
    } catch (e) {
      console.warn('[NPF] favorite localStorage write failed', e);
      return false;
    }
  }

  async function writeFavoriteLocalCache(items, rev = 0) {
    const clean = favoriteRecordItems(items);
    const safeRev = Math.max(0, Number(rev || 0));
    const record = { rev:safeRev, items:clean, hash:favoriteHash(clean), savedAt:new Date().toISOString() };
    await GM.setValue(KEY_FAVS_RECORD, record);
    await GM.setValue(KEY_FAVS_SHADOW, clean);
    favoriteLocalRecordWrite(record);
    await GM.setValue(KEY_FAVS, clean);
    await GM.setValue(KEY_FAVS_REV, safeRev);
    const verify = await GM.getValue(KEY_FAVS, null);
    if (!Array.isArray(verify) || favoriteHash(verify) !== record.hash)
      throw new Error('ローカルキャッシュの保存後照合に失敗しました');
    state.favorites = clean;
    state.favoriteRevision = safeRev;
    return clean;
  }

  async function loadFavoritesSafely() {
    const sentinel='__NPF_FAVS_MISSING__';
    let lastError=null;
    for (const wait of [0,120,420,900]) {
      if (wait) await new Promise(resolve=>setTimeout(resolve,wait));
      try {
        const [raw,revRaw,recordRaw,shadow]=await Promise.all([
          GM.getValue(KEY_FAVS,sentinel),
          GM.getValue(KEY_FAVS_REV,0),
          GM.getValue(KEY_FAVS_RECORD,null),
          GM.getValue(KEY_FAVS_SHADOW,[])
        ]);
        const candidates=[];
        if (Array.isArray(raw)) candidates.push({source:'GM本体',rev:Number(revRaw||0),items:favoriteRecordItems(raw)});
        if (recordRaw && Number.isFinite(Number(recordRaw.rev)) && Array.isArray(recordRaw.items))
          candidates.push({source:'GM予備',rev:Number(recordRaw.rev),items:favoriteRecordItems(recordRaw.items)});
        if (Array.isArray(shadow)) candidates.push({source:'旧予備',rev:0,items:favoriteRecordItems(shadow)});
        const local=favoriteLocalRecordRead();
        if (local) candidates.push({source:'端末キャッシュ',rev:Number(local.rev),items:favoriteRecordItems(local.items)});
        if (raw===sentinel && !candidates.some(x=>x.items.length))
          return {ok:true,value:[],rev:0,status:'💾 ローカルキャッシュ 0件',missing:true};
        if (!candidates.length) throw new Error('有効なお気に入りキャッシュがありません');
        candidates.sort((a,b)=>b.rev-a.rev || b.items.length-a.items.length);
        const best=candidates[0];
        await writeFavoriteLocalCache(best.items, Math.max(best.rev,1));
        return {ok:true,value:best.items,rev:Math.max(best.rev,1),status:'💾 ローカルキャッシュ '+best.items.length+'件'};
      } catch (e) {
        lastError=e;
        console.warn('[NPF] favorite local cache read retry failed',e);
      }
    }
    return {ok:false,value:[],rev:0,status:'⚠️ ローカルキャッシュを読み込めません',error:lastError};
  }

  async function favoriteCloudSha(bytes) {
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map(b=>b.toString(16).padStart(2,'0')).join('');
  }

  async function favoriteCloudList(token=state.favoriteCloudToken) {
    if (!token) throw new Error('pCloudバックアップ専用トークンが未設定です');
    const res=await gmRequest({
      method:'GET',
      url:CLOUD_URL+'/v1/backups?device='+encodeURIComponent(FAV_CLOUD_DEVICE),
      headers:{authorization:'Bearer '+token,accept:'application/json'},
      responseType:'text',timeout:45000
    });
    let body;
    try { body=JSON.parse(res.responseText||res.response||'{}'); }
    catch { throw new Error('pCloud中継Workerの応答を読み取れません'); }
    if (res.status<200 || res.status>=300 || !body.ok)
      throw new Error('pCloud同期 HTTP '+res.status+'：'+String(body.error||'取得失敗'));
    return Array.isArray(body.backups)?body.backups:[];
  }

  async function favoriteCloudFetch(item, token=state.favoriteCloudToken) {
    if (!token) throw new Error('pCloudバックアップ専用トークンが未設定です');
    if (!item?.id || !item?.sha256) throw new Error('お気に入りバックアップ情報が不正です');
    const res=await gmRequest({
      method:'GET',url:CLOUD_URL+'/v1/backups/'+encodeURIComponent(item.id),
      headers:{authorization:'Bearer '+token},responseType:'arraybuffer',timeout:45000
    });
    if (res.status!==200) throw new Error('pCloud同期 HTTP '+res.status);
    const raw=res.response instanceof ArrayBuffer ? new Uint8Array(res.response)
      : ArrayBuffer.isView(res.response) ? new Uint8Array(res.response.buffer,res.response.byteOffset,res.response.byteLength)
        : new TextEncoder().encode(res.responseText||String(res.response||''));
    if (raw.byteLength!==Number(item.size||0)) throw new Error('pCloudお気に入りバックアップのサイズが一致しません');
    if (await favoriteCloudSha(raw)!==item.sha256) throw new Error('pCloudお気に入りバックアップのSHA-256が一致しません');
    let data;
    try { data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)); }
    catch { throw new Error('pCloudお気に入りバックアップのJSONが不正です'); }
    if (data?.app!=='Niji Research Helper' || data?.dbVersion!==NRH_DB_VERSION ||
        data?.device!==FAV_CLOUD_DEVICE || data?.sourceOrigin!==FAV_CLOUD_ORIGIN ||
        CLOUD_STORES.some(name=>!Array.isArray(data?.stores?.[name])) ||
        !Array.isArray(data?.preferences?.favorites)) {
      throw new Error('pCloudお気に入りバックアップの形式が違います');
    }
    return {
      favorites:favoriteRecordItems(data.preferences.favorites),
      liverFavorites:liverFavoriteRecordItems(data.preferences.liverFavorites),
      revision:Math.max(0,Number(data.preferences.favoriteRevision||0)),
      bundleVersion:Math.max(1,Number(data.preferences.favoriteBundleVersion||1))
    };
  }

  function favoriteCloudPayload(items,liverItems,revision) {
    const stores={};
    for (const name of CLOUD_STORES) stores[name]=[];
    return {
      app:'Niji Research Helper',version:VERSION,dbVersion:NRH_DB_VERSION,
      exportedAt:new Date().toISOString(),sourceOrigin:FAV_CLOUD_ORIGIN,
      device:FAV_CLOUD_DEVICE,stores,
      preferences:{
        favoriteBundleVersion:2,
        favorites:favoriteRecordItems(items),favoriteRevision:revision,
        liverFavorites:liverFavoriteRecordItems(liverItems),liverFavoriteRevision:revision,
        settings:{},syncPoints:{},calibration:{}
      }
    };
  }

  async function favoriteCloudUpload(items,liverItems,revision,token=state.favoriteCloudToken) {
    const payload=favoriteCloudPayload(items,liverItems,revision);
    const text=JSON.stringify(payload);
    const bytes=new TextEncoder().encode(text);
    const sha=await favoriteCloudSha(bytes);
    const res=await gmRequest({
      method:'POST',url:CLOUD_URL+'/v1/backups',
      headers:{
        authorization:'Bearer '+token,accept:'application/json','content-type':'application/json',
        'x-nrh-device':FAV_CLOUD_DEVICE,'x-nrh-origin':FAV_CLOUD_ORIGIN,
        'x-nrh-sha256':sha,'x-nrh-version':VERSION
      },
      data:text,responseType:'text',timeout:45000
    });
    let body;
    try { body=JSON.parse(res.responseText||res.response||'{}'); }
    catch { throw new Error('pCloud中継Workerの保存応答を読み取れません'); }
    if (res.status<200 || res.status>=300 || !body.ok)
      throw new Error('pCloud保存 HTTP '+res.status+'：'+String(body.error||'保存失敗'));
    const list=await favoriteCloudList(token);
    const item=body.backup?.id ? list.find(x=>x.id===body.backup.id) : list[0];
    if (!item) throw new Error('pCloudで保存済みお気に入り世代を確認できませんでした');
    const downloaded=await favoriteCloudFetch(item,token);
    if (downloaded.revision!==revision ||
        favoriteHash(downloaded.favorites)!==favoriteHash(items) ||
        liverFavoriteHash(downloaded.liverFavorites)!==liverFavoriteHash(liverItems))
      throw new Error('pCloud保存後の読み取り照合に失敗しました');
    return {item,data:downloaded};
  }

  async function favoriteCloudApplyRemote(item,data,note='読込済み') {
    const clean=favoriteRecordItems(data?.favorites);
    const cleanLivers=liverFavoriteRecordItems(data?.liverFavorites);
    const rev=Math.max(1,Number(data?.revision||0));
    await writeFavoriteLocalCache(clean,rev);
    await GM.setValue(KEY_LIVER_FAVS,cleanLivers); // local cache only
    state.liverFavorites=cleanLivers;
    state.favoriteCloudBackupId=String(item?.id||'');
    state.favoriteBundleVersion=Math.max(1,Number(data?.bundleVersion||1));
    state.favoriteCloudReady=true;
    state.favoriteStorageReadable=true;
    state.favoriteStorageStatus='☁️ pCloud チャンネル'+clean.length+'件・ライバー'+cleanLivers.length+'件 '+note;
    if (!isYoutubeHost()) { injectChannelFavorites(true); injectLiverFavorites(true); }
    else { try { updateYoutubePanel(); } catch {} }
    return clean;
  }


  async function favoriteCloudFetchRawBackup(item,token=state.favoriteCloudToken) {
    if (!item?.id || !item?.sha256) return null;
    const res=await gmRequest({
      method:'GET',url:CLOUD_URL+'/v1/backups/'+encodeURIComponent(item.id),
      headers:{authorization:'Bearer '+token},responseType:'arraybuffer',timeout:45000
    });
    if (res.status!==200) return null;
    const raw=res.response instanceof ArrayBuffer ? new Uint8Array(res.response)
      : ArrayBuffer.isView(res.response) ? new Uint8Array(res.response.buffer,res.response.byteOffset,res.response.byteLength)
        : new TextEncoder().encode(res.responseText||String(res.response||''));
    if (raw.byteLength!==Number(item.size||0) || await favoriteCloudSha(raw)!==item.sha256) return null;
    try {
      const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
      return data?.app==='Niji Research Helper' && data?.dbVersion===NRH_DB_VERSION ? data : null;
    } catch { return null; }
  }

  async function recoverLiverFavoritesFromExistingPCloud(token) {
    // First prefer any still-present local cache from the old implementation.
    const local=liverFavoriteRecordItems(state.liverFavorites);
    if (local.length) return {items:local,source:'旧ローカル保存'};

    // Then inspect a few newest ordinary research backups. They already contained liverFavorites.
    const res=await gmRequest({
      method:'GET',url:CLOUD_URL+'/v1/backups',
      headers:{authorization:'Bearer '+token,accept:'application/json'},responseType:'text',timeout:45000
    });
    let body={};
    try { body=JSON.parse(res.responseText||res.response||'{}'); } catch {}
    if (res.status<200 || res.status>=300 || !body.ok) return {items:[],source:''};
    const rows=(Array.isArray(body.backups)?body.backups:[])
      .filter(isResearchCloudBackupItem)
      .sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0))
      .slice(0,6);
    for (const row of rows) {
      const data=await favoriteCloudFetchRawBackup(row,token).catch(()=>null);
      const found=liverFavoriteRecordItems(data?.preferences?.liverFavorites);
      if (found.length) return {items:found,source:'既存pCloudバックアップ'};
    }
    return {items:[],source:''};
  }

  async function favoriteCloudInitialize() {
    state.favoriteCloudReady=false;
    state.favoriteStorageStatus='☁️ pCloudからお気に入りを読込中…';
    if (!isYoutubeHost()) injectChannelFavorites(true);
    try {
      const cfg=await GM.getValue(CLOUD_CONFIG_KEY,{enabled:false});
      const token=cfg?.enabled===true && typeof cfg.token==='string' ? cfg.token.trim() : '';
      if (!token) {
        state.favoriteCloudToken='';
        state.favoriteStorageStatus='☁️ pCloud未接続（YouTubeのアーカイブ調査から接続してください）';
        if (!isYoutubeHost()) injectChannelFavorites(true);
        return;
      }
      state.favoriteCloudToken=token;
      const list=await favoriteCloudList(token);
      const latest=list[0]||null;
      if (!latest) {
        state.favoriteCloudReady=true;
        state.favoriteCloudBackupId='';
        if (state.favorites.length) {
          await persistFavorites(state.favorites,{liverItems:state.liverFavorites,initialSeed:true});
        } else {
          state.favoriteStorageStatus='☁️ pCloudお気に入り 0件（初回保存待ち）';
          if (!isYoutubeHost()) injectChannelFavorites(true);
        }
        return;
      }
      const data=await favoriteCloudFetch(latest,token);
      if (data.bundleVersion>=2) {
        await favoriteCloudApplyRemote(latest,data,'から読込済み');
      } else {
        // v1.0.53 dedicated favorite backup carried channel favorites only.
        // Recover old liver favorites once, then immediately migrate to bundle v2.
        const recovered=await recoverLiverFavoritesFromExistingPCloud(token);
        const livers=recovered.items;
        state.favoriteCloudReady=true;
        state.favoriteCloudBackupId=String(latest.id||'');
        state.favoriteBundleVersion=1;
        await favoriteCloudApplyRemote(latest,{...data,liverFavorites:livers},'旧形式から移行中');
        const migrated=await persistFavorites(data.favorites,{liverItems:livers,initialSeed:false});
        if (recovered.source) toast('☁️ お気に入りライバーを'+recovered.source+'から回収してpCloudへ移行しました',5000);
      }
    } catch (e) {
      state.favoriteCloudReady=false;
      state.favoriteStorageStatus='⚠️ pCloud読込失敗：'+String(e?.message||e).slice(0,110)+'（ローカルキャッシュは変更しません）';
      console.warn('[NPF][favorite cloud init]',e);
      if (!isYoutubeHost()) injectChannelFavorites(true);
    }
  }

  async function persistFavorites(items,{liverItems=state.liverFavorites,initialSeed=false}={}) {
    if (state.favoriteCloudBusy) throw new Error('pCloudお気に入り同期中です');
    if (!state.favoriteCloudToken) throw new Error('pCloud未接続のためお気に入りを変更できません');
    if (!state.favoriteCloudReady && !initialSeed) throw new Error('pCloudのお気に入り読込が完了していません');
    state.favoriteCloudBusy=true;
    const previousStatus=state.favoriteStorageStatus;
    state.favoriteStorageStatus='☁️ pCloudへお気に入りを保存中…';
    if (!isYoutubeHost()) injectChannelFavorites(true);
    try {
      const token=state.favoriteCloudToken;
      const list=await favoriteCloudList(token);
      const latest=list[0]||null;
      if (!initialSeed) {
        const expected=String(state.favoriteCloudBackupId||'');
        const actual=String(latest?.id||'');
        if (actual!==expected) {
          if (latest) {
            const remote=await favoriteCloudFetch(latest,token);
            await favoriteCloudApplyRemote(latest,remote,'の新しい変更を再読込済み');
          } else {
            state.favoriteCloudBackupId='';
            state.favoriteCloudReady=true;
          }
          throw new Error('pCloud側が別端末で更新されていたため最新を読み込みました。もう一度操作してください');
        }
      }
      const clean=favoriteRecordItems(items);
      const cleanLivers=liverFavoriteRecordItems(liverItems);
      const revision=Math.max(Date.now(),Number(state.favoriteRevision||0)+1);
      const saved=await favoriteCloudUpload(clean,cleanLivers,revision,token);
      await favoriteCloudApplyRemote(saved.item,saved.data,'保存・再読込確認済み');
      return state.favorites;
    } catch (e) {
      if (!state.favoriteStorageStatus.includes('再読込済み')) state.favoriteStorageStatus=previousStatus;
      throw e;
    } finally {
      state.favoriteCloudBusy=false;
      if (!isYoutubeHost()) injectChannelFavorites(true);
    }
  }

  async function persistLiverFavorites(liverItems) {
    return persistFavorites(state.favorites,{liverItems});
  }

  function assertFavoriteStorageReadable() {
    if (state.favoriteStorageReadable && state.favoriteCloudReady && state.favoriteCloudToken && !state.favoriteCloudBusy) return true;
    const msg=!state.favoriteCloudToken ? 'pCloudが未接続です' : state.favoriteCloudBusy ? 'pCloud同期中です' : 'pCloudのお気に入り読込が完了していません';
    toast('⚠️ '+msg+'。pCloudを正本にしているため、同期できない状態ではお気に入りを変更しません',5000);
    return false;
  }
  function gmRequest(details) {
    return new Promise((resolve, reject) => {
      try {
        const xhr = GM.xmlHttpRequest || GM.xmlhttpRequest;
        if (!xhr) throw new Error('このUserScript環境はGM.xmlHttpRequestに対応していません');
        xhr({
          ...details,
          onload: resolve,
          onerror: reject,
          ontimeout: () => reject(new Error('通信がタイムアウトしました')),
          timeout: Number(details.timeout) || 20000,
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  // ---------- Niji Cloud: settings / sync points / calibration (all-device canonical data) ----------
  async function preferenceCloudList(token=state.preferenceCloudToken) {
    if (!token) return [];
    const res=await gmRequest({
      method:'GET',url:CLOUD_URL+'/v1/backups?device='+encodeURIComponent(PREF_CLOUD_DEVICE),
      headers:{authorization:'Bearer '+token,accept:'application/json'},responseType:'text',timeout:45000
    });
    let body={};try{body=JSON.parse(res.responseText||res.response||'{}');}catch{}
    if(res.status<200||res.status>=300||!body.ok)throw new Error('設定同期一覧 HTTP '+res.status+'：'+String(body.error||'取得失敗'));
    return (Array.isArray(body.backups)?body.backups:[]).slice().sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));
  }

  async function preferenceCloudFetch(item,token=state.preferenceCloudToken) {
    if(!item?.id||!item?.sha256)throw new Error('設定同期バックアップ情報が不正です');
    const res=await gmRequest({
      method:'GET',url:CLOUD_URL+'/v1/backups/'+encodeURIComponent(item.id),
      headers:{authorization:'Bearer '+token},responseType:'arraybuffer',timeout:45000
    });
    if(res.status!==200)throw new Error('設定同期読込 HTTP '+res.status);
    const raw=res.response instanceof ArrayBuffer?new Uint8Array(res.response)
      :ArrayBuffer.isView(res.response)?new Uint8Array(res.response.buffer,res.response.byteOffset,res.response.byteLength)
        :new TextEncoder().encode(res.responseText||String(res.response||''));
    if(Number(item.size||0)&&raw.byteLength!==Number(item.size))throw new Error('設定同期サイズ不一致');
    if(await favoriteCloudSha(raw)!==item.sha256)throw new Error('設定同期SHA-256不一致');
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    const p=data?.preferences||{};
    if(data?.app!=='Niji Research Helper'||data?.device!==PREF_CLOUD_DEVICE||Number(p.preferenceBundleVersion)!==1)
      throw new Error('設定同期バックアップ形式が違います');
    return {
      revision:Math.max(0,Number(p.preferenceRevision||0)),
      settings:p.settings&&typeof p.settings==='object'&&!Array.isArray(p.settings)?p.settings:{},
      syncPoints:p.syncPoints&&typeof p.syncPoints==='object'&&!Array.isArray(p.syncPoints)?p.syncPoints:{},
      calibration:p.calibration&&typeof p.calibration==='object'&&!Array.isArray(p.calibration)?p.calibration:{},
    };
  }

  function preferenceCloudPayload(revision) {
    const stores={};for(const name of CLOUD_STORES)stores[name]=[];
    return {
      app:'Niji Research Helper',version:VERSION,dbVersion:NRH_DB_VERSION,
      exportedAt:new Date().toISOString(),sourceOrigin:PREF_CLOUD_ORIGIN,device:PREF_CLOUD_DEVICE,stores,
      preferences:{
        preferenceBundleVersion:1,preferenceRevision:Math.max(1,Number(revision||Date.now())),
        settings:{...(state.settings||{})},syncPoints:{...(state.syncPoints||{})},calibration:{...(state.calibration||{})}
      }
    };
  }

  async function preferenceCloudUpload(revision,token=state.preferenceCloudToken) {
    const payload=preferenceCloudPayload(revision),text=JSON.stringify(payload),bytes=new TextEncoder().encode(text);
    const digest=await favoriteCloudSha(bytes);
    const res=await gmRequest({
      method:'POST',url:CLOUD_URL+'/v1/backups',
      headers:{authorization:'Bearer '+token,accept:'application/json','content-type':'application/json',
        'x-nrh-device':PREF_CLOUD_DEVICE,'x-nrh-origin':PREF_CLOUD_ORIGIN,'x-nrh-sha256':digest,'x-nrh-version':VERSION},
      data:text,responseType:'text',timeout:45000
    });
    let body={};try{body=JSON.parse(res.responseText||res.response||'{}');}catch{}
    if(res.status<200||res.status>=300||!body.ok)throw new Error('設定同期保存 HTTP '+res.status+'：'+String(body.error||'保存失敗'));
    const list=await preferenceCloudList(token);
    const item=(body.backup?.id?list.find(x=>x.id===body.backup.id):null)||list[0];
    if(!item)throw new Error('設定同期の保存世代を確認できません');
    const verify=await preferenceCloudFetch(item,token);
    if(verify.revision!==revision)throw new Error('設定同期の保存後照合に失敗しました');
    state.preferenceCloudBackupId=String(item.id||'');
    state.preferenceCloudReady=true;
    if(state.settings?.[NIJI_SIDEBAR_PREF]) nijiSidebarStatus('☁️ Niji Cloudへの保存・照合完了');
    return {item,data:verify};
  }

  async function preferenceCloudApply(item,data,note='読込済み') {
    state.preferenceCloudSuppress++;
    try {
      state.settings={...DEFAULT_SETTINGS,...(data.settings||{})};
      state.syncPoints={...(data.syncPoints||{})};
      state.calibration={...(data.calibration||{})};
      state.preferenceRevision=Math.max(1,Number(data.revision||0));
      await GM.setValue(KEY_SETTINGS,state.settings);
      await GM.setValue(KEY_SYNC,state.syncPoints);
      await GM.setValue(KEY_CAL,state.calibration);
      await GM.setValue(KEY_PREF_REV,state.preferenceRevision);
      state.preferenceCloudBackupId=String(item?.id||'');
      state.preferenceCloudReady=true;
      try { refreshResearchSettingsFromState(); } catch {}
      if(isYoutubeHost())try{updateYoutubePanel();}catch{}
      else{try{bindCommentTimestamps();}catch{}}
      console.info('[NRH] Niji Cloud preferences '+note, state.preferenceRevision);
      nijiSidebarApplyFromCloud();
    } finally {
      state.preferenceCloudSuppress=Math.max(0,state.preferenceCloudSuppress-1);
    }
  }

  // Niji Cloud integration for the YouTube Nijisanji sidebar. Keep the
  // existing authenticated NRH preference stream; never expose its token.
  const NIJI_SIDEBAR_PREF = 'nijisanjiSidebarV3';
  const NIJI_SIDEBAR_STATE_LS = 'marina-niji-yt-open-v1';
  const NIJI_SIDEBAR_ROSTER_LS = 'marina-niji-yt-roster-v1';
  let nijiSidebarBridgeBound = false;
  let nijiSidebarWriting = false;

  function nijiSidebarStatus(message) {
    if(!isYoutubeHost())return;
    try{window.dispatchEvent(new CustomEvent('nijisanji-sidebar:cloud-status',
      {detail:{message:String(message)}}));}catch{}
  }

  function nijiSidebarValid(value) {
    return value?.schema === 1 && value.state && typeof value.state==='object' &&
      !Array.isArray(value.state) ? value : null;
  }

  function nijiSidebarSnapshotFromLocal(previous=null) {
    let localState=null,localRoster=null;
    try {
      const raw=localStorage.getItem(NIJI_SIDEBAR_STATE_LS);
      const row=raw?JSON.parse(raw):null;
      if(row && typeof row==='object' && !Array.isArray(row))
        localState={open:row.open===true,
          years:row.years&&typeof row.years==='object'&&!Array.isArray(row.years)?row.years:{}};
    } catch {}
    try {
      const raw=localStorage.getItem(NIJI_SIDEBAR_ROSTER_LS);
      const row=raw?JSON.parse(raw):null;
      if(row && row.schema===4 && Array.isArray(row.items) && row.items.length>=90 && row.items.length<=600) {
        const items=row.items.map(x=>({
          name:String(x.name||'').slice(0,90),year:Number(x.year||0),
          group:String(x.group||'').slice(0,60),
          alternates:Array.isArray(x.alternates)?x.alternates.filter(u=>typeof u==='string' && /^https:\/\/www\.youtube\.com\//.test(u)).slice(0,6):[],
          date:String(x.date||'').slice(0,12),
          url:String(x.url||'').slice(0,250),
          avatar:String(x.avatar||'').slice(0,400),
          graduated:x.graduated===true,
          archived:x.archived===true?true:x.archived===false?false:null,
          archiveCheckedAt:Math.max(0,Number(x.archiveCheckedAt||0)),
          order:Number(x.order||0),officialOrder:Number(x.officialOrder||x.order||0)
        })).filter(x=>x.name && x.group &&
          /^https:\/\/www\.youtube\.com\//.test(x.url) && x.year>=2018 && x.year<=2099);
        if(items.length>=90) localRoster={schema:4,at:Math.max(0,Number(row.at||0)),items};
      }
    } catch {}
    const old=nijiSidebarValid(previous);
    if(!localState && !localRoster && !old)return null;
    return {schema:1,updatedAt:Date.now(),state:localState||old?.state||{open:false,years:{}},
      roster:localRoster||old?.roster||null};
  }

  function nijiSidebarApplyFromCloud() {
    if(!isYoutubeHost())return false;
    const data=nijiSidebarValid(state.settings?.[NIJI_SIDEBAR_PREF]);
    if(!data)return false;
    try {
      localStorage.setItem(NIJI_SIDEBAR_STATE_LS,JSON.stringify(data.state));
      if(data.roster?.schema===4 && data.roster?.items?.length>=90)
        localStorage.setItem(NIJI_SIDEBAR_ROSTER_LS,JSON.stringify(data.roster));
      window.dispatchEvent(new Event('nijisanji-sidebar:cloud-applied'));
      nijiSidebarStatus('☁️ Niji Cloudと同期済み');
      return true;
    }catch(e){
      nijiSidebarStatus('⚠️ Niji Cloudデータの適用失敗：'+String(e?.message||e).slice(0,65));
      return false;
    }
  }

  async function nijiSidebarStoreLocal() {
    if(!isYoutubeHost() || nijiSidebarWriting)return;
    if(!state.preferenceCloudToken) {
      nijiSidebarStatus('☁️ Niji Cloud未接続（端末内に保存）');return;
    }
    if(!state.preferenceCloudReady){
      nijiSidebarStatus('⚠️ Niji Cloud接続待ち（端末内に保存）');return;
    }
    const next=nijiSidebarSnapshotFromLocal(state.settings?.[NIJI_SIDEBAR_PREF]);
    if(!next)return;
    nijiSidebarWriting=true;
    try{
      state.settings={...state.settings,[NIJI_SIDEBAR_PREF]:next};
      await gmSet(KEY_SETTINGS,state.settings);
      nijiSidebarStatus('☁️ Niji Cloudへの保存待ち…');
    }catch(e){
      nijiSidebarStatus('⚠️ Niji Cloud保存処理失敗（端末データ保持）：'+String(e?.message||e).slice(0,65));
    }finally{nijiSidebarWriting=false;}
  }

  function nijiSidebarBridgeStart() {
    if(!isYoutubeHost())return;
    if(!nijiSidebarBridgeBound){
      nijiSidebarBridgeBound=true;
      window.addEventListener('nijisanji-sidebar:changed',()=>void nijiSidebarStoreLocal());
    }
    if(!state.preferenceCloudToken){
      nijiSidebarStatus('☁️ Niji Cloud未接続（端末内に保存）');return;
    }
    if(!state.preferenceCloudReady){
      nijiSidebarStatus('⚠️ Niji Cloud接続未確認（端末データ保持）');return;
    }
    if(!nijiSidebarApplyFromCloud())void nijiSidebarStoreLocal();
  }

  function preferenceCloudSchedule(delay=1200) {
    clearTimeout(state.preferenceCloudTimer);
    if(!state.preferenceCloudToken)return;
    state.preferenceCloudTimer=setTimeout(()=>void preferenceCloudSync(),delay);
  }

  async function preferenceCloudSync({force=false,initial=false}={}) {
    if(state.preferenceCloudBusy||!state.preferenceCloudToken)return;
    state.preferenceCloudBusy=true;
    try{
      const list=await preferenceCloudList(),latest=list[0]||null;
      let localRev=Math.max(0,Number(state.preferenceRevision||0));
      if(!latest){
        if(localRev<=0)localRev=Date.now();
        state.preferenceRevision=localRev;await GM.setValue(KEY_PREF_REV,localRev);
        await preferenceCloudUpload(localRev);
        return;
      }
      const remote=await preferenceCloudFetch(latest);
      if(initial&&localRev<=0){
        // 初回移行だけは既存端末データを捨てずに統合してから共通化する。
        const localSettings={...(state.settings||{})};
        const localSync={...(state.syncPoints||{})};
        const localCal={...(state.calibration||{})};
        const settingsAreDefault=JSON.stringify({...DEFAULT_SETTINGS,...localSettings})===JSON.stringify(DEFAULT_SETTINGS);
        state.settings=settingsAreDefault?{...DEFAULT_SETTINGS,...remote.settings}:{...DEFAULT_SETTINGS,...remote.settings,...localSettings};
        state.syncPoints={...(remote.syncPoints||{}),...localSync};
        state.calibration={...(remote.calibration||{}),...localCal};
        state.preferenceRevision=Math.max(Date.now(),remote.revision+1);
        await GM.setValue(KEY_SETTINGS,state.settings);await GM.setValue(KEY_SYNC,state.syncPoints);await GM.setValue(KEY_CAL,state.calibration);await GM.setValue(KEY_PREF_REV,state.preferenceRevision);
        try { refreshResearchSettingsFromState(); } catch {}
        await preferenceCloudUpload(state.preferenceRevision);
        return;
      }
      if(remote.revision>localRev){
        await preferenceCloudApply(latest,remote,'から自動読込');
      }else if(localRev>remote.revision){
        await preferenceCloudUpload(localRev);
      }else{
        state.preferenceCloudBackupId=String(latest.id||'');state.preferenceCloudReady=true;
      }
    }catch(e){
      console.warn('[NRH][preference cloud sync]',e);
    }finally{state.preferenceCloudBusy=false;}
  }

  async function preferenceCloudInitialize() {
    try{
      const cfg=await GM.getValue(CLOUD_CONFIG_KEY,{enabled:false});
      const token=cfg?.enabled===true&&typeof cfg.token==='string'?cfg.token.trim():'';
      state.preferenceCloudToken=token;
      if(!token){state.preferenceCloudReady=false;return;}
      await preferenceCloudSync({force:true,initial:true});
    }catch(e){console.warn('[NRH][preference cloud init]',e);}
    finally{nijiSidebarBridgeStart();}
  }


  // ---------- API key sync, automatically keyed by the Niji Cloud token ----------
  // The NIJI CLIENT TOKEN is already needed for gateway access. HKDF derives
  // a distinct AES-256-GCM key directly from that same token: no separate
  // passphrase or device-local decryption key is required. Only ciphertext
  // is stored inside the dedicated secret backup stream.
  // IMPORTANT: a leaked Niji Cloud token can decrypt these backups as well.
  // Previous passphrase-based (v1) backups are READ-ONLY for safe migration
  // when the old derived key already exists on this device; we never erase
  // a legacy backup on a device that cannot decrypt it.
  const API_SECRET_KDF_ITERATIONS = 310000; // legacy v1 validation only
  const API_SECRET_TOKEN_SALT = 'niji-research-helper/api-secrets/hkdf-salt-v2';
  const API_SECRET_TOKEN_INFO = 'niji-research-helper/api-secrets/aes256gcm-v2';
  const API_SECRET_AAD_V2 = API_SECRET_CLOUD_DEVICE + '/v2';
  const apiSecretTypes = ['holodex','youtube'];

  function apiSecretB64(bytes) {
    const raw = Array.from(bytes, byte => String.fromCharCode(byte)).join('');
    return btoa(raw);
  }

  function apiSecretUnb64(value) {
    const input = String(value || '');
    if (!input || !/^[A-Za-z0-9+/]+={0,2}$/.test(input)) throw new Error('暗号データ形式が不正です');
    return Uint8Array.from(atob(input), c => c.charCodeAt(0));
  }

  function apiSecretSetStatus(message) {
    state.apiSecretStatus = String(message);
    const el = document.getElementById('npf-api-secret-status');
    if (el) el.textContent = state.apiSecretStatus;
  }

  async function apiSecretLocalConfig() {
    const cfg = await gmGet(CLOUD_CONFIG_KEY, null);
    if (!cfg || cfg.enabled !== true || typeof cfg.token !== 'string' || !cfg.token.trim())
      throw new Error('先にNiji Cloudを接続してください');
    return cfg.token.trim();
  }

  async function apiSecretTokenKey(token) {
    if (!crypto?.subtle) throw new Error('このブラウザではWeb Cryptoが利用できません');
    if (typeof token!=='string' || token.length<24) throw new Error('Niji Cloudの接続トークンを確認してください');
    const ikm=await crypto.subtle.importKey('raw',new TextEncoder().encode(token),
      {name:'HKDF'},false,['deriveKey']);
    return crypto.subtle.deriveKey({
      name:'HKDF',hash:'SHA-256',
      salt:new TextEncoder().encode(API_SECRET_TOKEN_SALT),
      info:new TextEncoder().encode(API_SECRET_TOKEN_INFO),
    },ikm,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  }

  async function apiSecretCipherKey(keyBytes) {
    // Legacy v1 backups used a PBKDF2-derived key stored locally by the old
    // script. It is used only to read old encrypted data for automatic upgrade.
    return crypto.subtle.importKey('raw',keyBytes,{name:'AES-GCM'},false,['decrypt']);
  }

  async function apiSecretEncrypt(rows,token) {
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await apiSecretTokenKey(token);
    const data=new TextEncoder().encode(JSON.stringify({version:2,rows}));
    const cipher=new Uint8Array(await crypto.subtle.encrypt({
      name:'AES-GCM',iv,additionalData:new TextEncoder().encode(API_SECRET_AAD_V2)
    },key,data));
    return {version:2,alg:'AES-256-GCM',kdf:'HKDF-SHA256-NIJI-TOKEN',
      iv:apiSecretB64(iv),ciphertext:apiSecretB64(cipher)};
  }

  async function apiSecretDecrypt(envelope,token,legacyCrypto=null) {
    if(envelope?.version===1){
      // Do not replace a legacy backup that cannot be read. Someone might
      // have configured a different passphrase on another device.
      if(!legacyCrypto?.key || !legacyCrypto?.salt){
        const error=new Error('旧・合言葉方式のクラウドデータがあります。以前同期できた端末でこのスクリプトを更新し、Niji Cloud同期を実行すると自動移行します。クラウドの旧データは変更していません。');
        error.code='NRH_LEGACY_SECRET_LOCKED';throw error;
      }
      if(envelope.alg!=='AES-256-GCM'||envelope.kdf!=='PBKDF2-SHA256'||
         envelope.salt!==legacyCrypto.salt||envelope.iterations!==API_SECRET_KDF_ITERATIONS)
        throw new Error('旧・合言葉方式の暗号データが一致しません。旧バックアップは変更していません。');
      const iv=apiSecretUnb64(envelope.iv);
      if(iv.length!==12)throw new Error('旧APIキー暗号データのIVが不正です');
      let plain;
      try{
        const key=await apiSecretCipherKey(apiSecretUnb64(legacyCrypto.key));
        plain=await crypto.subtle.decrypt({name:'AES-GCM',iv,
          additionalData:new TextEncoder().encode(API_SECRET_CLOUD_DEVICE)},
          key,apiSecretUnb64(envelope.ciphertext));
      }catch{throw new Error('旧・合言葉方式の復号に失敗しました。旧バックアップは変更していません。');}
      const decoded=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
      if(decoded?.version!==1||!decoded.rows||typeof decoded.rows!=='object')
        throw new Error('旧APIキーのバックアップ形式が不正です');
      return decoded.rows;
    }
    if(envelope?.version!==2 || envelope?.alg!=='AES-256-GCM' ||
       envelope?.kdf!=='HKDF-SHA256-NIJI-TOKEN')
      throw new Error('対応していないAPIキー暗号化形式です。クラウドデータは変更していません。');
    const iv=apiSecretUnb64(envelope.iv);
    if(iv.length!==12)throw new Error('APIキー暗号データのIVが不正です');
    const key=await apiSecretTokenKey(token);
    let plain;
    try{plain=await crypto.subtle.decrypt({
      name:'AES-GCM',iv,additionalData:new TextEncoder().encode(API_SECRET_AAD_V2)
    },key,apiSecretUnb64(envelope.ciphertext));}
    catch{throw new Error('Niji CloudのトークンではAPIキーを復号できません。接続先・トークンを確認してください。クラウドデータは変更していません。');}
    const decoded=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
    if(decoded?.version!==2||!decoded.rows||typeof decoded.rows!=='object')
      throw new Error('復号したAPIキーのデータ形式が違います');
    return decoded.rows;
  }

  async function apiSecretList(token) {
    const res = await gmRequest({method:'GET',
      url:CLOUD_URL+'/v1/backups?device='+encodeURIComponent(API_SECRET_CLOUD_DEVICE),
      headers:{authorization:'Bearer '+token,accept:'application/json'},
      responseType:'text',timeout:45000});
    let body={};try{body=JSON.parse(res.responseText||res.response||'{}');}catch{}
    if(res.status<200||res.status>=300||!body.ok)
      throw new Error('APIキー同期一覧 HTTP '+res.status+'：'+String(body.error||'取得失敗'));
    return (Array.isArray(body.backups)?body.backups:[])
      .filter(item=>item?.device===API_SECRET_CLOUD_DEVICE)
      .sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));
  }

  async function apiSecretFetch(item,token) {
    if (!item?.id || !item?.sha256) throw new Error('暗号化バックアップの情報が不正です');
    const res=await gmRequest({method:'GET',url:CLOUD_URL+'/v1/backups/'+encodeURIComponent(item.id),
      headers:{authorization:'Bearer '+token},responseType:'arraybuffer',timeout:45000});
    if(res.status!==200)throw new Error('暗号化バックアップ読込 HTTP '+res.status);
    const bytes=res.response instanceof ArrayBuffer?new Uint8Array(res.response)
      :ArrayBuffer.isView(res.response)?new Uint8Array(res.response.buffer,res.response.byteOffset,res.response.byteLength)
      :new TextEncoder().encode(res.responseText||String(res.response||''));
    if(bytes.byteLength!==Number(item.size||0))throw new Error('APIキー同期ファイルのサイズが違います');
    if(await favoriteCloudSha(bytes)!==item.sha256)throw new Error('APIキー同期SHA-256検証失敗');
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if(data?.app!=='Niji Research Helper'||data?.device!==API_SECRET_CLOUD_DEVICE ||
        data?.dbVersion!==NRH_DB_VERSION || !data?.preferences?.apiSecretEncrypted ||
        CLOUD_STORES.some(name=>!Array.isArray(data?.stores?.[name])))
      throw new Error('暗号化バックアップ形式が違います');
    return data.preferences.apiSecretEncrypted;
  }

  async function apiSecretUpload(rows,token) {
    const envelope=await apiSecretEncrypt(rows,token);
    // Follow the existing /v1/backups NRH envelope contract. All actual
    // credentials live ONLY in AES-GCM ciphertext under preferences.
    const stores={};for(const name of CLOUD_STORES)stores[name]=[];
    const payload={app:'Niji Research Helper',version:VERSION,dbVersion:NRH_DB_VERSION,
      exportedAt:new Date().toISOString(),sourceOrigin:PREF_CLOUD_ORIGIN,
      device:API_SECRET_CLOUD_DEVICE,stores,preferences:{apiSecretEncrypted:envelope}};
    const body=JSON.stringify(payload),bytes=new TextEncoder().encode(body);
    const digest=await favoriteCloudSha(bytes);
    const res=await gmRequest({method:'POST',url:CLOUD_URL+'/v1/backups',
      headers:{authorization:'Bearer '+token,accept:'application/json','content-type':'application/json',
        'x-nrh-device':API_SECRET_CLOUD_DEVICE,'x-nrh-origin':PREF_CLOUD_ORIGIN,
        'x-nrh-sha256':digest,'x-nrh-version':VERSION},
      data:body,responseType:'text',timeout:45000});
    let data={};try{data=JSON.parse(res.responseText||res.response||'{}');}catch{}
    if(res.status<200||res.status>=300||!data.ok)
      throw new Error('暗号化バックアップ保存 HTTP '+res.status+'：'+String(data.error||'失敗'));
    // Verify committed ciphertext by reading it back. Never return or print key values.
    const list=await apiSecretList(token),item=list.find(row=>row.id===data.backup?.id)||list[0];
    if(!item)throw new Error('暗号化バックアップ保存後に一覧を確認できません');
    const fetched=await apiSecretFetch(item,token);
    const check=await apiSecretDecrypt(fetched,token);
    if(JSON.stringify(check)!==JSON.stringify(rows))throw new Error('暗号化バックアップ保存後の照合に失敗しました');
  }

  async function apiSecretHash(value) {
    return favoriteCloudSha(new TextEncoder().encode(String(value||'')));
  }

  async function apiSecretCurrentRows() {
    const values={
      holodex:String(await gmGet(KEY_API,'')||'').trim(),
      youtube:String(await gmGet(KEY_YT_API,'')||'').trim(),
    };
    const stored=await gmGet(API_SECRET_REVISIONS_LOCAL,{});
    const rows={};
    for(const kind of apiSecretTypes) {
      const hash=await apiSecretHash(values[kind]);
      const meta=stored?.[kind];
      const updatedAt=meta?.hash===hash?Math.max(0,Number(meta.updatedAt||0)):0;
      rows[kind]={value:values[kind],updatedAt};
    }
    return rows;
  }

  async function apiSecretSaveRevisions(rows) {
    const stamps={};
    for(const kind of apiSecretTypes) {
      const entry=rows[kind]||{};
      stamps[kind]={hash:await apiSecretHash(entry.value),
        updatedAt:Math.max(0,Number(entry.updatedAt||0))};
    }
    await GM.setValue(API_SECRET_REVISIONS_LOCAL,stamps);
  }

  async function apiSecretRecordLocalChange(kind,value) {
    const meta=await gmGet(API_SECRET_REVISIONS_LOCAL,{});
    meta[kind]={hash:await apiSecretHash(String(value||'')),
      updatedAt:Math.max(Date.now(),Number(meta?.[kind]?.updatedAt||0)+1)};
    await GM.setValue(API_SECRET_REVISIONS_LOCAL,meta);
    apiSecretSchedule();
  }

  function apiSecretSchedule(delay=1800) {
    clearTimeout(state.apiSecretTimer);
    if(!state.apiSecretReady)return;
    state.apiSecretTimer=setTimeout(()=>void apiSecretSync(),delay);
  }

  async function apiSecretSync({manual=false,resolve=''}={}) {
    if(state.apiSecretBusy)return;
    state.apiSecretBusy=true;
    apiSecretSetStatus('🔐 APIキーを暗号化同期しています…');
    try{
      const token=await apiSecretLocalConfig();
      const list=await apiSecretList(token),latest=list[0]||null;
      const local=await apiSecretCurrentRows();
      let remote=null,legacyRemote=false;
      if(latest){
        const envelope=await apiSecretFetch(latest,token);
        legacyRemote=envelope.version===1;
        const previousKey=legacyRemote?await gmGet(API_SECRET_CRYPTO_LOCAL,null):null;
        remote=await apiSecretDecrypt(envelope,token,previousKey);
      }
      const merged={},apply={},conflicts=[];
      let changes=false;
      for(const kind of apiSecretTypes) {
        const a=local[kind]||{value:'',updatedAt:0};
        const b=remote?.[kind]||{value:'',updatedAt:0};
        const lv=String(a.value||''),rv=String(b.value||'');
        const lt=Number(a.updatedAt||0),rt=Number(b.updatedAt||0);
        const label=kind==='holodex'?'Holodex':'YouTube';
        let chosen;
        // These two overrides are only reachable after explicit user
        // confirmation in Advanced settings. Unlike the old logic, they
        // reliably apply to every mismatch, not just unresolved timestamp
        // conflicts.
        if(lv!==rv && resolve==='local')
          chosen={value:lv,updatedAt:Math.max(Date.now(),lt,rt+1)};
        else if(lv!==rv && resolve==='cloud')
          chosen={value:rv,updatedAt:rt};
        else if(lv===rv)chosen={value:lv,updatedAt:Math.max(lt,rt)};
        else if(!rv && rt===0 && lv)chosen={value:lv,updatedAt:Math.max(lt,Date.now())};
        else if(!lv && lt===0 && rv)chosen={value:rv,updatedAt:rt};
        else if ((lv && rv && (!lt || !rt || lt===rt)) ||
                 (lv && !rv && rt>0 && !lt)) {
          conflicts.push(label);chosen={value:rv,updatedAt:rt};
        }else chosen=lt>rt?a:b;
        merged[kind]={value:String(chosen.value||''),updatedAt:Number(chosen.updatedAt||0)};
        if(merged[kind].value!==rv || merged[kind].updatedAt!==rt)changes=true;
        // Do not overwrite existing, conflicting local credentials automatically.
        if(merged[kind].value!==lv && !conflicts.includes(label))apply[kind]=merged[kind].value;
      }
      if(conflicts.length){
        apiSecretSetStatus('⚠️ '+conflicts.join('・')+'のキーが端末間で不一致。どちらも上書きせず保護しました。必要な場合だけ「不一致時の操作」で選択してください。');
        return;
      }
      // Keep a valid v2 snapshot for future devices. Do not upload an empty
      // first generation, but always convert a successfully decrypted v1
      // backup, even when its keys are unchanged.
      const hasAnyKey=apiSecretTypes.some(kind=>!!merged[kind]?.value);
      if((changes||legacyRemote||!latest) && (hasAnyKey||!!latest))
        await apiSecretUpload(merged,token);
      // Applying does not trigger a new local-write revision.
      if(Object.prototype.hasOwnProperty.call(apply,'holodex')){
        await GM.setValue(KEY_API,apply.holodex);
        state.apiKey=apply.holodex;
      }
      if(Object.prototype.hasOwnProperty.call(apply,'youtube')){
        await GM.setValue(KEY_YT_API,apply.youtube);
        resetYoutubePriorityBackground();
        if(isYoutubeHost())void startYoutubePriorityBackgroundSearch();
      }
      await apiSecretSaveRevisions(merged);
      apiSecretSetStatus((hasAnyKey?'✅ Niji CloudでAPIキーを自動同期済み':'☁️ Niji Cloud接続済み。APIキーをどれかの端末で保存すると自動共有します')+
        '（Holodex '+(merged.holodex.value?'あり':'未設定')+
        ' / YouTube '+(merged.youtube.value?'あり':'未設定')+'）');
    }catch(error){
      apiSecretSetStatus('⚠️ APIキー同期失敗：'+String(error?.message||error).slice(0,125));
      console.warn('[NRH][encrypted API keys sync]',error);
    }finally{state.apiSecretBusy=false;}
  }

  async function apiSecretInitialize() {
    try{
      const cfg=await gmGet(CLOUD_CONFIG_KEY,{enabled:false});
      state.apiSecretReady=cfg?.enabled===true && typeof cfg.token==='string' &&
        cfg.token.trim().length>=24;
      if(!state.apiSecretReady){
        apiSecretSetStatus('Niji Cloud未接続。接続すると合言葉なしでAPIキーも自動同期します。');
        return;
      }
      apiSecretSetStatus('☁️ Niji Cloud接続済み。APIキーを照合しています…');
      await apiSecretSync();
    }catch(error){
      apiSecretSetStatus('⚠️ APIキーの初期同期に失敗：'+String(error?.message||error).slice(0,120));
    }
  }

  function createApiSecretUi() {
    const card=document.createElement('section');
    card.id='npf-api-secret-card';
    card.style.cssText='border:1px solid #677daa;border-radius:12px;padding:12px;margin:12px 0;background:#192539;color:#f1f5ff;';
    const title=document.createElement('div');
    title.textContent='🔑 APIキーのNiji Cloud自動同期';
    title.style.cssText='font-weight:800;font-size:14px;margin-bottom:7px;';
    const info=document.createElement('div');
    info.style.cssText='font-size:12px;line-height:1.55;margin-bottom:8px;';
    info.textContent='Niji Cloudに接続するだけで、Holodex・YouTube Data APIの保存済みキーをPC・iPad・iPhoneへ自動共有します。合言葉の登録や端末ごとのAPIキー再入力は不要です。';
    const status=document.createElement('div');
    status.id='npf-api-secret-status';
    status.style.cssText='font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0;';
    status.textContent=state.apiSecretStatus;
    const sync=document.createElement('button');sync.type='button';
    sync.className='npf-r-btn';sync.textContent='🔄 今すぐ同期状態を確認（通常は自動）';
    sync.addEventListener('click',()=>void apiSecretSync({manual:true}));
    const advanced=document.createElement('details');
    advanced.style.cssText='margin-top:9px;';
    const advancedTitle=document.createElement('summary');
    advancedTitle.textContent='⚙️ APIキーが端末間で異なる場合の操作';
    advancedTitle.style.cssText='cursor:pointer;font-size:12px;';
    const localWins=document.createElement('button');localWins.type='button';
    localWins.className='npf-r-btn';localWins.textContent='この端末のキーを優先';
    localWins.addEventListener('click',()=>{
      if(confirm('同じAPIのキーが端末間で異なる場合、この端末のキーでクラウド側を更新します。よろしいですか？'))
        void apiSecretSync({manual:true,resolve:'local'});
    });
    const cloudWins=document.createElement('button');cloudWins.type='button';
    cloudWins.className='npf-r-btn';cloudWins.textContent='クラウドのキーを優先';
    cloudWins.addEventListener('click',()=>{
      if(confirm('同じAPIのキーが端末間で異なる場合、クラウドのキーでこの端末を更新します。よろしいですか？'))
        void apiSecretSync({manual:true,resolve:'cloud'});
    });
    advanced.append(advancedTitle,localWins,cloudWins);
    const note=document.createElement('div');
    note.style.cssText='font-size:11px;line-height:1.5;margin-top:8px;opacity:.82;';
    note.textContent='APIキーはNiji Cloudの接続トークンから生成した鍵で暗号化し、専用領域へ保存します。合言葉は使いません。ただしNiji Cloudトークンが漏れると、保存済みAPIキーも復号されるため、トークンは厳重に保管してください。旧・合言葉方式のデータがある場合、以前の暗号鍵を持つ端末から自動移行します。';
    card.append(title,info,status,sync,advanced,note);
    return card;
  }

  // ---------- optional pCloud backup through the dedicated, access-limited gateway ----------
  // The gateway has its own limited client token. A pCloud OAuth token and other apps'
  // shared-storage tokens never enter the userscript. No upload or remote delete
  // occurs until explicit opt-in. All cloud restoration requires confirmation.
  function cloudDevice() {
    // 研究DBの正本は端末別ではなく、全端末共通の1ストリーム。
    return RESEARCH_CLOUD_DEVICE;
  }

  function isResearchCloudBackupItem(item) {
    const device = String(item?.device || '');
    if (!device || device === FAV_CLOUD_DEVICE || device === PREF_CLOUD_DEVICE || device === API_SECRET_CLOUD_DEVICE) return false;
    // YouTubeメン限チャット検索は同じNRHバックアップゲートウェイを使うが、
    // 研究DBとは別データなのでNRH本体の復元一覧から除外する。
    if (device.startsWith('ytchat_')) return false;
    // Niji Cloud の他アプリ共通データと、移行期間中の保存検索専用データも別物。
    if (device.startsWith('shared-')) return false;
    if (device === 'pixiv_saved_searches_v1' || device === 'pictbland_saved_searches_v1') return false;
    return true;
  }

  function cloudMarkChanged() {
    if (cloud.suppressMarks || !cloud.initialized || !cloud.enabled || !nrhDbEnabled()) return;
    cloud.dirty = true;
    cloud.writes++;
    void GM.setValue(CLOUD_PENDING_KEY, true).catch(() => {});
    cloudSchedule(cloud.writes >= 50 ? 5000 : 30000);
    cloudUpdateUi();
  }

  function cloudSchedule(delay = 30000) {
    if (!cloud.enabled || !cloud.token || !nrhDbEnabled() || !cloud.dirty) return;
    clearTimeout(cloud.timer);
    const now = Date.now();
    // 新規アーカイブを何本も連続取得するため30秒デバウンス。
    // ただし長時間ローカルだけに滞留させず、遅くとも1分単位で共通DBへ反映する。
    const earliest = Math.max(now + delay, cloud.lastSavedAt + 60 * 1000, cloud.nextRetryAt);
    cloud.timer = setTimeout(() => void cloudSyncShared({force:false}), Math.max(1000, earliest - now));
  }

  function cloudUpdateUi() {
    const status = document.getElementById('npf-cloud-status');
    if (status) status.textContent = cloud.status;
    const setup = document.getElementById('npf-cloud-setup');
    if (setup) setup.hidden = cloud.enabled;
    const actions = document.getElementById('npf-cloud-actions');
    if (actions) actions.hidden = !cloud.enabled;
    const upload = document.getElementById('npf-cloud-upload');
    if (upload) upload.disabled = cloud.busy || !cloud.enabled;
  }

  async function cloudRequest(method, path, data = null, extra = {}) {
    if (!cloud.token) throw new Error('バックアップ専用トークンが未設定です');
    const res = await gmRequest({ method, url: CLOUD_URL + path,
      headers: { authorization: `Bearer ${cloud.token}`, accept: 'application/json', ...extra },
      ...(data === null ? {} : { data }), timeout: 45000,
    });
    let body;
    try { body = JSON.parse(res.responseText || '{}'); }
    catch { throw new Error(`中継Workerから不正な応答 (HTTP ${res.status})`); }
    if (res.status < 200 || res.status >= 300 || !body.ok)
      throw new Error(`HTTP ${res.status}: ${String(body.error || '取得失敗').slice(0, 100)}`);
    return body;
  }

  async function cloudSnapshot() {
    const stores = {};
    for (let i=0;i<CLOUD_STORES.length;i++){
      const name=CLOUD_STORES[i];
      cloud.status='☁️ 端末内の研究DBを読み込み中… '+(i+1)+'/'+CLOUD_STORES.length+'（'+name+'）';
      cloudUpdateUi();
      stores[name] = await nrhDbGetAll(name);
    }
    return { app:'Niji Research Helper', version:VERSION, dbVersion:NRH_DB_VERSION,
      exportedAt:new Date().toISOString(), sourceOrigin:location.origin,
      device:cloudDevice(), stores,
      // The Holodex API key and cloud token are deliberately NEVER uploaded.
      preferences: { favoriteBundleVersion:2,
        favorites:state.favorites, favoriteRevision:state.favoriteRevision,
        liverFavorites:state.liverFavorites, liverFavoriteRevision:state.favoriteRevision,
        settings:state.settings, syncPoints:state.syncPoints, calibration:state.calibration } };
  }

  function cloudRowKey(storeName, row) {
    if (!row || typeof row !== 'object') return '';
    return String(storeName === 'videos' || storeName === 'channels' ? (row.id || '') : (row.key || ''));
  }

  function cloudRowStamp(row) {
    return Math.max(
      Number(row?.updatedAt || 0),
      Number(row?.holodexFetchedAt || 0),
      Number(row?.wikiFetchedAt || 0),
      Number(row?.fetchedAt || 0)
    );
  }

  function cloudMergeStoreRows(storeName, ...groups) {
    const map = new Map();
    for (const rows of groups) {
      for (const row of Array.isArray(rows) ? rows : []) {
        const key = cloudRowKey(storeName, row);
        if (!key) continue;
        const prev = map.get(key);
        if (!prev) {
          map.set(key, row);
          continue;
        }
        const rowNewer = cloudRowStamp(row) >= cloudRowStamp(prev);
        // Preserve fields from both copies; the newer copy wins on overlaps.
        map.set(key, rowNewer ? { ...prev, ...row } : { ...row, ...prev });
      }
    }
    return [...map.values()];
  }

  function cloudMergeUnique(localRows, remoteRows, keyFn) {
    const out = [], map = new Map();
    for (const row of [...(Array.isArray(remoteRows) ? remoteRows : []), ...(Array.isArray(localRows) ? localRows : [])]) {
      const key = String(keyFn(row) || '');
      if (!key) continue;
      map.set(key, row);
    }
    for (const row of map.values()) out.push(row);
    return out;
  }

  function cloudMergePreferences(local = {}, remote = {}) {
    return {
      ...remote,
      ...local,
      favoriteBundleVersion: Math.max(Number(remote.favoriteBundleVersion || 0), Number(local.favoriteBundleVersion || 0), 2),
      favorites: cloudMergeUnique(local.favorites, remote.favorites, x => x?.id || x?.name),
      favoriteRevision: Math.max(Number(remote.favoriteRevision || 0), Number(local.favoriteRevision || 0)),
      liverFavorites: cloudMergeUnique(local.liverFavorites, remote.liverFavorites, x => x?.value || x?.name),
      liverFavoriteRevision: Math.max(Number(remote.liverFavoriteRevision || 0), Number(local.liverFavoriteRevision || 0)),
      settings: { ...(remote.settings || {}), ...(local.settings || {}) },
      syncPoints: { ...(remote.syncPoints || {}), ...(local.syncPoints || {}) },
      calibration: { ...(remote.calibration || {}), ...(local.calibration || {}) },
      backupMode: 'complete-merged-v1',
    };
  }


  // Research backup codec v2: preserve EVERY IndexedDB row, but gzip a large
  // complete snapshot before sending it through the legacy 20MB JSON gateway.
  // dbVersion 1001 is intentional: old clients MUST reject the compressed
  // envelope rather than mistake its empty compatibility stores for an empty DB.
  // BEGIN NRH CLOUD V2 CODEC
  const RESEARCH_CLOUD_COMPRESSED_VERSION = NRH_DB_VERSION + 1000;
  const RESEARCH_CLOUD_UPLOAD_LIMIT = 20 * 1024 * 1024;
  const RESEARCH_CLOUD_COMPRESSION_THRESHOLD = 16 * 1024 * 1024;
  const RESEARCH_CLOUD_MAX_RAW_BYTES = 150 * 1024 * 1024;
  async function researchCloudSha(bytes) {
    const sha = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    return [...sha].map(x=>x.toString(16).padStart(2,'0')).join('');
  }
  function researchCloudToBase64(bytes) {
    const segments=[];
    for(let i=0;i<bytes.length;i+=32768)
      segments.push(String.fromCharCode(...bytes.subarray(i,i+32768)));
    return btoa(segments.join(''));
  }
  function researchCloudFromBase64(input) {
    if(typeof input!=='string'||!input.length||!/^[A-Za-z0-9+/]+={0,2}$/.test(input))
      throw new Error('圧縮バックアップのデータ形式が不正です');
    return Uint8Array.from(atob(input),c=>c.charCodeAt(0));
  }
  function researchCloudValidate(data) {
    if(data?.app!=='Niji Research Helper'||data?.dbVersion!==NRH_DB_VERSION||
       !Array.isArray(data?.stores?.videos)||
       CLOUD_STORES.some(name=>!Array.isArray(data?.stores?.[name])))
      throw new Error('研究DBの復元データが不正です。元のデータは変更していません');
    return data;
  }
  async function researchCloudEncode(payload) {
    researchCloudValidate(payload);
    const raw = new TextEncoder().encode(JSON.stringify(payload));
    if(raw.byteLength<=RESEARCH_CLOUD_COMPRESSION_THRESHOLD)
      return {text:new TextDecoder().decode(raw),bytes:raw,compressed:false};
    if(raw.byteLength>RESEARCH_CLOUD_MAX_RAW_BYTES)
      throw new Error('研究DBが大きすぎて安全に圧縮できません。ローカルのJSONを保存してください');
    if(typeof CompressionStream!=='function')
      throw new Error('このブラウザはgzip圧縮に未対応です。ブラウザを更新してください');
    const zipped=new Uint8Array(await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))
    ).arrayBuffer());
    const wrapped={
      app:'Niji Research Helper',version:VERSION,
      dbVersion:RESEARCH_CLOUD_COMPRESSED_VERSION,
      exportedAt:payload.exportedAt,sourceOrigin:payload.sourceOrigin,
      device:payload.device,
      stores:Object.fromEntries(CLOUD_STORES.map(name=>[name,[]])),
      preferences:{},
      compressedResearch:{
        format:'gzip-base64-v1',
        originalBytes:raw.byteLength,
        originalSha256:await researchCloudSha(raw),
        payload:researchCloudToBase64(zipped)
      }
    };
    const text=JSON.stringify(wrapped),bytes=new TextEncoder().encode(text);
    if(bytes.byteLength>RESEARCH_CLOUD_UPLOAD_LIMIT)
      throw new Error('圧縮してもクラウド保存の20MB上限を超えました。端末内のデータは保持しています');
    return {text,bytes,compressed:true};
  }
  async function researchCloudDecode(data) {
    if(data?.dbVersion===NRH_DB_VERSION)return researchCloudValidate(data);
    const packed=data?.compressedResearch;
    if(data?.app!=='Niji Research Helper'||
       data?.dbVersion!==RESEARCH_CLOUD_COMPRESSED_VERSION||
       packed?.format!=='gzip-base64-v1'||
       !Number.isSafeInteger(packed.originalBytes)||
       packed.originalBytes<1||packed.originalBytes>RESEARCH_CLOUD_MAX_RAW_BYTES||
       !/^[a-f0-9]{64}$/i.test(String(packed.originalSha256||''))||
       CLOUD_STORES.some(name=>!Array.isArray(data?.stores?.[name])||
         data.stores[name].length!==0))
      throw new Error('圧縮バックアップの形式が不正です');
    if(typeof DecompressionStream!=='function')
      throw new Error('このブラウザはgzipの展開に未対応です');
    const zipped=researchCloudFromBase64(packed.payload);
    const raw=new Uint8Array(await new Response(
      new Blob([zipped]).stream().pipeThrough(new DecompressionStream('gzip'))
    ).arrayBuffer());
    if(raw.byteLength!==packed.originalBytes||
       await researchCloudSha(raw)!==packed.originalSha256)
      throw new Error('圧縮バックアップの内容検証に失敗しました（元データは変更していません）');
    const original=researchCloudValidate(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)));
    if(original.device!==data.device||original.sourceOrigin!==data.sourceOrigin)
      throw new Error('圧縮バックアップの出所が一致しません');
    return original;
  }
  // A previously verified complete global snapshot subsumes all older
  // device snapshots. Do not re-download 12 outdated full DBs at every sync.
  // If any device snapshot is newer, or the global payload wasn't marked
  // merged, retain the legacy multi-device merge to avoid losing records.
  function researchCloudCanUseMergedGlobal(latestByDevice,globalData) {
    const globalItem=latestByDevice.get(RESEARCH_CLOUD_DEVICE);
    const globalTime=Date.parse(globalItem?.createdAt||'');
    return !!globalItem && Number.isFinite(globalTime) &&
      globalData?.preferences?.backupMode==='complete-merged-v1' &&
      [...latestByDevice.values()].every(item=>
        Number.isFinite(Date.parse(item?.createdAt||'')) &&
        Date.parse(item.createdAt)<=globalTime
      );
  }
  // END NRH CLOUD V2 CODEC

  async function cloudFetchResearchSnapshot(item,token=cloud.token) {
    if(!item?.id||!item?.sha256)throw new Error('バックアップの識別情報が不正です');
    const res = await gmRequest({
      method:'GET',
      url:CLOUD_URL + '/v1/backups/' + encodeURIComponent(item.id),
      headers:{ authorization:`Bearer ${token}` },
      responseType:'arraybuffer',
      timeout:45000
    });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const raw = res.response instanceof ArrayBuffer ? new Uint8Array(res.response)
      : ArrayBuffer.isView(res.response) ? new Uint8Array(res.response.buffer, res.response.byteOffset, res.response.byteLength)
        : new TextEncoder().encode(res.responseText || String(res.response || ''));
    if (Number(item.size || 0) && raw.byteLength !== Number(item.size))
      throw new Error('既存バックアップのサイズが一致しません');
    if (await researchCloudSha(raw)!==item.sha256)
      throw new Error('既存バックアップのチェックサムが一致しません');
    const envelope=JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(raw));
    const data=await researchCloudDecode(envelope);
    if(data?.preferences?.chatArchive)throw new Error('既存バックアップの形式が違います');
    return data;
  }

  async function cloudBuildCompleteSnapshot(localPayload) {
    cloud.status='☁️ クラウドの既存バックアップ一覧を確認中…';cloudUpdateUi();
    const listed = await cloudRequest('GET', '/v1/backups');
    const allResearch = (Array.isArray(listed.backups) ? listed.backups : [])
      .filter(isResearchCloudBackupItem);
    const latestByDevice = new Map();
    for (const item of allResearch) {
      const key=String(item?.device||'');
      if(!key)continue;
      const prev=latestByDevice.get(key);
      if(!prev||Date.parse(item.createdAt||0)>Date.parse(prev.createdAt||0))
        latestByDevice.set(key,item);
    }
    const candidates=[...latestByDevice.values()]
      .sort((a,b)=>(Number(b.size||0)-Number(a.size||0))||
        (Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0)))
      .slice(0,12);
    const globalItem=latestByDevice.get(RESEARCH_CLOUD_DEVICE);
    // Ensure the authoritative all-device baseline is always evaluated
    // even when more than 12 legacy device names appear in the listing.
    if(globalItem&&!candidates.some(x=>x.id===globalItem.id)){
      candidates.pop();candidates.unshift(globalItem);
    }
    let cachedGlobal=null;
    if(globalItem){
      cloud.status='☁️ 全端末共通の最新バックアップを照合中…';cloudUpdateUi();
      try {cachedGlobal=await cloudFetchResearchSnapshot(globalItem)}
      catch(e){console.warn('[NRH][cloud global baseline]',e)}
    }
    const useGlobalOnly=researchCloudCanUseMergedGlobal(latestByDevice,cachedGlobal);
    const required=useGlobalOnly?[globalItem]:candidates;
    let merged={
      ...localPayload,
      stores:Object.fromEntries(CLOUD_STORES.map(name=>[name,[...(localPayload.stores?.[name]||[])]])),
      preferences:{...(localPayload.preferences||{})}
    };
    if(required.length){
      let validCount=0;
      for(const [index,item] of required.entries()){
        cloud.status='☁️ クラウド研究DBを統合中… '+(index+1)+'/'+required.length+
          (useGlobalOnly?'（最新の完全版のみ）':'（古い端末の記録も照合）');
        cloudUpdateUi();
        try{
          const remote=(cachedGlobal&&item.id===globalItem?.id)
            ?cachedGlobal:await cloudFetchResearchSnapshot(item);
          validCount++;
          for(const name of CLOUD_STORES)
            merged.stores[name]=cloudMergeStoreRows(name,remote.stores?.[name],merged.stores?.[name]);
          merged.preferences=cloudMergePreferences(merged.preferences,remote.preferences||{});
        }catch(e){console.warn('[NRH][cloud complete merge] skipped backup',item?.id,e)}
        // Yield between large IndexedDB maps so the YouTube page can paint
        // status and respond to the user, instead of appearing frozen.
        await new Promise(resolve=>setTimeout(resolve,0));
      }
      if(!validCount)
        throw new Error('既存の研究DBバックアップを確認できないため、完全版の上書きを中止しました');
    }
    merged.app='Niji Research Helper';
    merged.version=VERSION;
    merged.dbVersion=NRH_DB_VERSION;
    merged.exportedAt=new Date().toISOString();
    merged.sourceOrigin=location.origin;
    merged.device=cloudDevice();
    merged.preferences=cloudMergePreferences(merged.preferences,{});
    merged.preferences.researchBackupSummary=Object.fromEntries(
      CLOUD_STORES.map(name=>[name,merged.stores[name]?.length||0]));
    return merged;
  }

  async function cloudBackup(force = false) {
    if (cloud.busy || !cloud.enabled || !cloud.token || !nrhDbEnabled()) return;
    if (!force && (!cloud.dirty || Date.now() < cloud.nextRetryAt)) return;
    cloud.busy = true;
    clearTimeout(cloud.timer);
    const initialWrites = cloud.writes;
    let uploadSha = '';
    let uploadSize = 0;
    let uploadCompressed = false;
    cloud.status = '☁️ バックアップを作成中…'; cloudUpdateUi();
    try {
      cloud.status = '☁️ 既存DBと統合して完全版を作成中…'; cloudUpdateUi();
      const payload = await cloudBuildCompleteSnapshot(await cloudSnapshot());
      const populated = CLOUD_STORES.some(name => payload.stores[name].length)
        || payload.preferences.favorites?.length || payload.preferences.liverFavorites?.length
        || Object.keys(payload.preferences.syncPoints || {}).length;
      if (!populated) throw new Error('DBが空のため、既存バックアップの保護を優先して保存しません');
      // Macaque reliably sends JSON text, not an ArrayBuffer request body.
      // Gzip v2 preserves the complete merged DB even beyond 20MB of raw JSON.
      cloud.status='☁️ 統合完了。バックアップを圧縮・検証中…（動画'+
        payload.stores.videos.length.toLocaleString()+'件）';cloudUpdateUi();
      const encoded=await researchCloudEncode(payload);
      const jsonText=encoded.text,bytes=encoded.bytes;
      const sha=await researchCloudSha(bytes);
      uploadSha=sha;uploadSize=bytes.byteLength;uploadCompressed=encoded.compressed;
      cloud.status='☁️ 圧縮バックアップをクラウドへ保存中…';cloudUpdateUi();
      const result = await cloudRequest('POST', '/v1/backups', jsonText, {
        'content-type':'application/json', 'x-nrh-device':cloudDevice(),
        'x-nrh-origin':location.origin, 'x-nrh-sha256':sha, 'x-nrh-version':VERSION,
      });
      // For the new compressed format, read it back and check both the
      // envelope SHA and the uncompressed, full-database SHA before success.
      if(uploadCompressed){
        cloud.status='☁️ 圧縮バックアップを読み戻して検証中…';cloudUpdateUi();
        const listed=await cloudRequest('GET','/v1/backups?device='+encodeURIComponent(cloudDevice()));
        const item=(listed.backups||[]).find(x=>
          x.sha256===sha&&Number(x.size)===uploadSize&&x.origin===location.origin);
        if(!item)throw new Error('圧縮バックアップの保存記録が見つかりません');
        const restored=await cloudFetchResearchSnapshot(item);
        if(restored?.stores?.videos?.length!==payload.stores.videos.length)
          throw new Error('圧縮バックアップの読み戻し件数が一致しません');
      }
      cloud.lastSavedAt = Date.now(); cloud.nextRetryAt = 0;
      cloud.lastRemoteId = String(result?.backup?.id || cloud.lastRemoteId || '');
      if (!cloud.lastRemoteId) {
        try {
          const listed = await cloudRequest('GET', '/v1/backups?device=' + encodeURIComponent(RESEARCH_CLOUD_DEVICE));
          cloud.lastRemoteId = String(listed.backups?.[0]?.id || '');
        } catch {}
      }
      cloud.status = `☁️ ${new Date().toLocaleString('ja-JP')} 全端末共通DBを保存済み${result.cleanupPending ? '（古い世代の削除が保留中）' : ''}`;
      if (initialWrites === cloud.writes) {
        cloud.dirty = false; cloud.writes = 0;
        await GM.setValue(CLOUD_PENDING_KEY, false);
      }
      await GM.setValue(CLOUD_CONFIG_KEY, { enabled:true, token:cloud.token, lastSavedAt:cloud.lastSavedAt, lastRemoteId:cloud.lastRemoteId });
      if (force) toast('☁️ pCloudへ最新の完全版DBを保存しました');
    } catch (e) {
  // A Macaque POST error may arrive after the Worker has stored the data.
  // Confirm the exact SHA and stored bytes before retrying or claiming failure.
  let confirmed = false;
  if (uploadSha && uploadSize && cloud.enabled && cloud.token) {
    try {
      const list = await cloudRequest('GET', '/v1/backups?device=' + encodeURIComponent(cloudDevice()));
      const match = list.backups?.find(b => b.sha256 === uploadSha
        && b.size === uploadSize && b.origin === location.origin);
      if (match) {
        const res = await gmRequest({method:'GET',
          url:CLOUD_URL + '/v1/backups/' + encodeURIComponent(match.id),
          headers:{authorization:`Bearer ${cloud.token}`}, responseType:'text', timeout:45000});
        const text = typeof res.responseText === 'string' ? res.responseText
          : typeof res.response === 'string' ? res.response : '';
        if (res.status === 200 && text) {
          const received = new TextEncoder().encode(text);
          if (received.byteLength === uploadSize) {
            const digest = await crypto.subtle.digest('SHA-256', received);
            const remoteSha = [...new Uint8Array(digest)]
              .map(x => x.toString(16).padStart(2, '0')).join('');
            if(remoteSha===uploadSha){
              if(uploadCompressed){
                const readback=await researchCloudDecode(JSON.parse(text));
                confirmed=readback?.stores?.videos&&
                  Array.isArray(readback.stores.videos);
              }else confirmed=true;
            }
          }
        }
      }
    } catch (verifyError) {
      console.warn('[NRH][cloud post-response verification]', verifyError);
    }
  }
  if (confirmed) {
    cloud.lastSavedAt = Date.now(); cloud.nextRetryAt = 0;
    cloud.status = `✅ ${new Date().toLocaleString('ja-JP')} 保存済みファイルを再照合しました`;
    if (initialWrites === cloud.writes) {
      cloud.dirty = false; cloud.writes = 0;
      void GM.setValue(CLOUD_PENDING_KEY, false).catch(() => {});
    }
    void GM.setValue(CLOUD_CONFIG_KEY, { enabled:true, token:cloud.token,
      lastSavedAt:cloud.lastSavedAt, lastRemoteId:cloud.lastRemoteId }).catch(() => {});
    if (force) toast('☁️ pCloudの保存済みファイルを照合しました');
  } else {
    const detail = typeof e?.message === 'string' && e.message ? e.message
      : typeof e?.error === 'string' && e.error ? e.error
      : e?.status ? `通信エラー（HTTP ${e.status}）` : '通信エラー（詳細不明）';
    cloud.status = `⚠️ バックアップ未確認：${detail.slice(0, 110)}`;
    cloud.dirty = true;
    cloud.nextRetryAt = Date.now() + 15 * 60 * 1000;
    void GM.setValue(CLOUD_PENDING_KEY, true).catch(() => {});
    if (force) toast(cloud.status);
    console.warn('[NRH][cloud]', e);
  }
    } finally {
      cloud.busy = false; cloudUpdateUi();
      if (cloud.dirty) cloudSchedule(90000);
    }
  }

  async function cloudApplySharedResearch(data,{replace=false}={}) {
    if(data?.app!=='Niji Research Helper'||data?.dbVersion!==NRH_DB_VERSION||CLOUD_STORES.some(name=>!Array.isArray(data?.stores?.[name])))
      throw new Error('全端末共通DBの形式が違います');
    cloud.suppressMarks++;
    try{
      const db=await nrhDbOpen();
      for(const name of CLOUD_STORES){
        await new Promise((resolve,reject)=>{
          const tx=db.transaction(name,'readwrite'),store=tx.objectStore(name);
          if(replace){
            store.clear();
            for(const row of data.stores[name]){
              if(!row||typeof row!=='object')continue;
              const key=name==='videos'||name==='channels'?row.id:row.key;
              if(typeof key!=='string'||!key)continue;
              store.put(row);
            }
          }else{
            for(const row of data.stores[name]){
              if(!row||typeof row!=='object')continue;
              const key=name==='videos'||name==='channels'?row.id:row.key;
              if(typeof key!=='string'||!key)continue;
              const req=store.get(key);
              req.onsuccess=()=>{
                const local=req.result;
                if(!local||cloudRowStamp(row)>=cloudRowStamp(local))store.put(local?{...local,...row}:row);
              };
            }
          }
          tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('共通DB反映中断'));
        });
      }
      state.wikiCache={...state.wikiCache,...await nrhDbLoadWikiCache()};
      research.metaCache.clear();

      // Niji CloudでDBが更新されても、すでに画面上にあるアーカイブカードは
      // 自動では読み直されない。ここで表示中カードを現在DBから再hydrateする。
      const visible=currentResearchEntries();
      for(const entry of visible){
        if(replace){
          entry.meta=null;
          entry.wikiInfo=null;
          entry.wikiSourceUrl='';
          entry.wikiChecked=false;
          entry.wikiError='';
          entry.wikiSkipReason='';
        }
        const result=await nrhHydrateEntryFromDb(entry);
        if(research.collectionActive && result?.fresh===false && state.apiKey && !research.holodexPaused)
          queueResearchMeta(entry,false,!!result?.found);
        if(research.collectionActive && entry.meta && !entry.wikiChecked && !entry.wikiLoading)
          queueResearchWiki(entry);
      }
      applyResearchFilters();
      updateResearchStatus();
      await updateResearchDbStatus();
    }finally{cloud.suppressMarks=Math.max(0,cloud.suppressMarks-1);}
  }

  async function cloudSyncShared({force=false}={}) {
    if(!nrhDbEnabled()||!cloud.enabled||!cloud.token||cloud.busy||cloud.syncBusy)return;
    cloud.syncBusy=true;
    let needUpload=false;
    try{
      cloud.status='☁️ 全端末共通DBを確認中…';cloudUpdateUi();
      const listed=await cloudRequest('GET','/v1/backups?device='+encodeURIComponent(RESEARCH_CLOUD_DEVICE));
      const rows=(Array.isArray(listed.backups)?listed.backups:[]).slice().sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));
      const latest=rows[0]||null;
      const remoteChanged=!!latest&&String(latest.id)!==String(cloud.lastRemoteId||'');
      const localChanged=!!cloud.dirty;

      if(!latest){
        needUpload=true;
      }else if(remoteChanged){
        const data=await cloudFetchResearchSnapshot(latest);
        // If both devices changed, merge. If only cloud changed, make this browser
        // an exact copy so resets/deletions also propagate.
        await cloudApplySharedResearch(data,{replace:!localChanged});
        cloud.lastRemoteId=String(latest.id||'');
        await GM.setValue(CLOUD_CONFIG_KEY,{enabled:true,token:cloud.token,lastSavedAt:cloud.lastSavedAt,lastRemoteId:cloud.lastRemoteId});
        if(!localChanged){
          cloud.dirty=false;cloud.writes=0;
          await GM.setValue(CLOUD_PENDING_KEY,false);
        }else{
          needUpload=true;
        }
        cloud.status=localChanged?'☁️ 他端末の変更を統合しました。共通DBへ保存中…':'✅ 全端末共通DBを自動読込しました';
        cloudUpdateUi();
      }else if(localChanged){
        needUpload=true;
      }else if(force){
        cloud.status='✅ 全端末共通DBは最新です';cloudUpdateUi();
      }
    }catch(e){
      cloud.status='⚠️ 共通DB同期失敗：'+String(e?.message||e).slice(0,110);cloudUpdateUi();
      console.warn('[NRH][shared research sync]',e);
    }finally{cloud.syncBusy=false;}
    if(needUpload&&!cloud.busy){
      cloud.dirty=true;cloud.writes=Math.max(1,cloud.writes);
      await cloudBackup(true);
    }
  }

  async function cloudEnable() {
    const input = document.getElementById('npf-cloud-token');
    const token = String(input?.value || '').trim();
    if (token.length < 24) { toast('NIJI CLIENT TOKENを入力してください'); return; }
    const previous = cloud.token;
    cloud.token = token;
    cloud.status = '☁️ 接続を確認中…'; cloudUpdateUi();
    try {
      const status = await cloudRequest('GET', '/v1/status');
      if (!status.connected || !status.remoteOk) throw new Error('pCloudが未接続です。中継Workerの設定を確認してください');
      cloud.enabled = true;
      cloud.dirty = true;
      cloud.writes++;
      cloud.status = '☁️ 接続済み。既存データを全端末共通へ統合します';
      cloud.lastRemoteId='';
      await GM.setValue(CLOUD_CONFIG_KEY, { enabled:true, token, lastSavedAt:0, lastRemoteId:'' });
      await GM.setValue(CLOUD_PENDING_KEY, true);
      if (input) input.value = '';
      cloudUpdateUi();
      await favoriteCloudInitialize();
      await preferenceCloudInitialize();
      await cloudSyncShared({force:true});
      await apiSecretInitialize();
    } catch (e) {
      cloud.token = previous;
      cloud.status = `⚠️ 接続できません：${String(e?.message || e).slice(0, 100)}`;
      cloudUpdateUi();
    }
  }

  async function cloudDisable() {
    if (!confirm('この端末のNiji Cloud同期を停止しますか？ クラウド上の共通データとローカルDBは削除されません。')) return;
    cloud.enabled = false; cloud.token = ''; cloud.dirty = false;
    state.favoriteCloudToken = ''; state.favoriteCloudReady = false;
    state.favoriteStorageStatus = '☁️ pCloud未接続';
    state.preferenceCloudToken=''; state.preferenceCloudReady=false; state.preferenceCloudBackupId='';
    clearTimeout(state.apiSecretTimer);
    state.apiSecretReady=false;
    apiSecretSetStatus('Niji Cloudは停止中。ローカルのAPIキーは残っています。');
    clearTimeout(state.preferenceCloudTimer);
    clearTimeout(cloud.timer);
    cloud.status = 'この端末の同期は停止中。クラウド上の共通データは残っています';
    await GM.setValue(CLOUD_CONFIG_KEY, { enabled:false, token:'', lastSavedAt:0, lastRemoteId:'' });
    cloudUpdateUi();
  }

  async function cloudRestore(backup) {
    if (!isResearchCloudBackupItem(backup)) {
      cloud.status = '⚠️ これはNiji Research Helper本体DBのバックアップではありません';
      cloudUpdateUi();
      toast(cloud.status);
      return;
    }
    if (!confirm(`${backup.device} / ${new Date(backup.createdAt).toLocaleString('ja-JP')} のバックアップを\nこのブラウザのDBに統合しますか？\n\n既存データは削除せず、日時が新しいレコードを優先します。APIキーは復元されません。`)) return;
    cloud.status = '📥 クラウドから読み込み中…'; cloudUpdateUi();
    try {
      const data=await cloudFetchResearchSnapshot(backup);
      const db = await nrhDbOpen();
      for (const name of CLOUD_STORES) {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(name, 'readwrite');
          const store = tx.objectStore(name);
          for (const row of data.stores[name]) {
            if (!row || typeof row !== 'object') continue;
            const key = name === 'videos' || name === 'channels' ? row.id : row.key;
            if (typeof key !== 'string' || !key) continue;
            const req = store.get(key);
            req.onsuccess = () => {
              const local = req.result;
              const ts = obj => Math.max(Number(obj?.updatedAt || 0), Number(obj?.holodexFetchedAt || 0),
                Number(obj?.wikiFetchedAt || 0), Number(obj?.fetchedAt || 0));
              if (!local || ts(row) > ts(local)) store.put(row);
            };
          }
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('DB復元中断'));
        });
      }
      const pref = data.preferences || {};
      const mergeFavs = (local, remote, keyFn) => {
        const out = Array.isArray(local) ? [...local] : [];
        const seen = new Set(out.map(keyFn));
        for (const x of Array.isArray(remote) ? remote : []) {
          const key = keyFn(x);
          if (key && !seen.has(key)) { out.push(x); seen.add(key); }
        }
        return out;
      };
      const mergedFavorites = mergeFavs(state.favorites, pref.favorites, x => x?.id || x?.name);
      const mergedLiverFavorites = mergeFavs(state.liverFavorites, pref.liverFavorites, x => x?.value || x?.name);
      await persistFavorites(mergedFavorites,{liverItems:mergedLiverFavorites});
      // Add missing sync data; never overwrite edits made on this browser.
      state.syncPoints = { ...(pref.syncPoints || {}), ...(state.syncPoints || {}) };
      state.calibration = { ...(pref.calibration || {}), ...(state.calibration || {}) };
      await GM.setValue(KEY_SYNC, state.syncPoints);
      await GM.setValue(KEY_CAL, state.calibration);
      if (pref.settings && typeof pref.settings === 'object' &&
          JSON.stringify(state.settings) === JSON.stringify(DEFAULT_SETTINGS)) {
        state.settings = { ...DEFAULT_SETTINGS, ...pref.settings };
        await GM.setValue(KEY_SETTINGS, state.settings);
      }
      cloudMarkChanged();
      state.wikiCache = { ...state.wikiCache, ...await nrhDbLoadWikiCache() };
      research.metaCache.clear();
      await updateResearchDbStatus();
      cloud.status = '📥 クラウドバックアップを統合しました'; cloudUpdateUi();
      toast('📥 クラウドバックアップを統合しました');
    } catch (e) {
      cloud.status = `⚠️ 復元失敗：${String(e?.message || e).slice(0, 120)}`; cloudUpdateUi();
      toast(cloud.status);
    }
  }

  // Read-only end-to-end check: fetch the existing backup, validate bytes and JSON,
  // and never restore it or write a new backup. Token is not persisted.
  async function cloudVerifyLatest() {
    const input = document.getElementById('npf-cloud-token');
    const button = document.getElementById('npf-cloud-verify');
    const token = String(input?.value || '').trim();
    if (token.length < 24) {
      cloud.status = '検証にはバックアップ専用トークンが必要です'; cloudUpdateUi(); return;
    }
    if (button) button.disabled = true;
    cloud.status = '📥 保存済みバックアップを読み取り検証中…'; cloudUpdateUi();
    try {
      const get = async path => {
        const res = await gmRequest({ method:'GET', url:CLOUD_URL + path,
          headers:{ authorization:`Bearer ${token}`, accept:'application/json' },
          responseType:'text', timeout:45000 });
        const text = typeof res.responseText === 'string' ? res.responseText
          : typeof res.response === 'string' ? res.response : null;
        if (text === null) throw new Error('Macaqueが応答を文字列で返しませんでした');
        if (res.status !== 200) {
          let detail = '';
          try { detail = JSON.parse(text)?.error || ''; } catch {}
          throw new Error(`HTTP ${res.status}${detail ? ': ' + String(detail).slice(0, 60) : ''}`);
        }
        return text;
      };
      const listed = JSON.parse(await get('/v1/backups'));
      if (!listed.ok || !Array.isArray(listed.backups)) throw new Error('バックアップ一覧の形式が違います');
      const item = listed.backups.find(x => x.device === cloudDevice() && x.origin === location.origin);
      if (!item) throw new Error('この端末・YouTube URLのバックアップが見つかりません');
      const data=await cloudFetchResearchSnapshot(item,token);
      if(data.device!==item.device||data.sourceOrigin!==item.origin)
        throw new Error('取得ファイルの出所が一致しません');
      cloud.status = `✅ 保存済みファイルの読み取り・整合性確認OK（${new Date(item.createdAt).toLocaleString('ja-JP')}、動画${data.stores.videos.length}件、お気に入り${data.preferences?.favorites?.length || 0}件）。DBは変更していません。`;
    } catch (e) {
      cloud.status = `⚠️ 読み取り検証失敗：${String(e?.message || e?.error?.message || e?.statusText || e?.status || '通信エラー').slice(0, 110)}`;
    } finally {
      if (input) input.value = '';
      if (button) button.disabled = false;
      cloudUpdateUi();
    }
  }

  async function cloudShowBackups() {
    const list = document.getElementById('npf-cloud-list');
    if (!list) return;
    list.textContent = 'バックアップ一覧を取得中…';
    try {
      const result = await cloudRequest('GET', '/v1/backups');
      list.replaceChildren();
      if (!result.backups?.length) { list.textContent = 'まだクラウドバックアップがありません'; return; }

      const researchBackups = result.backups
        .filter(isResearchCloudBackupItem)
        .slice()
        .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));

      if (!researchBackups.length) {
        list.textContent = 'Niji Research Helper本体DBのバックアップはまだありません';
        return;
      }

      const guide = document.createElement('div');
      guide.className = 'npf-r-note';
      guide.style.cssText = 'margin:8px 0;padding:8px;border:1px solid #7b8fb9;border-radius:8px;line-height:1.5;';
      guide.textContent = '迷ったら一番上の「✅ おすすめ：最新の完全版を復元」を選べばOKです。下の項目は過去世代です。';
      list.appendChild(guide);

      const latest = researchBackups[0];
      try {
        const data = await cloudFetchResearchSnapshot(latest);
        const videos = Array.isArray(data?.stores?.videos) ? data.stores.videos : [];
        const channels = Array.isArray(data?.stores?.channels) ? data.stores.channels : [];
        const wikiSets = Array.isArray(data?.stores?.wiki) ? data.stores.wiki : [];
        const pairs = Array.isArray(data?.stores?.pairs) ? data.stores.pairs : [];

        let holodexRows = 0;
        let wikiLinkedRows = 0;
        const byChannel = new Map();
        for (const row of videos) {
          if (row?.meta) holodexRows++;
          if (row?.wikiInfo) wikiLinkedRows++;
          const channelId = String(row?.channelId || row?.meta?.channel?.id || row?.meta?.channel_id || '').trim();
          const channelName = String(row?.channelName || row?.meta?.channel?.name || '').trim();
          const key = channelId || (channelName ? `name:${channelName}` : '');
          if (!key) continue;
          const prev = byChannel.get(key) || { name: channelName || channelId, count: 0 };
          prev.name = channelName || prev.name || channelId;
          prev.count++;
          byChannel.set(key, prev);
        }
        const topChannels = [...byChannel.values()]
          .sort((a, b) => b.count - a.count)
          .slice(0, 10);

        const detail = document.createElement('div');
        detail.className = 'npf-r-note';
        detail.style.cssText = 'margin:6px 0 10px 0;padding:8px;border:1px solid #7b8fb9;border-radius:8px;line-height:1.55;white-space:pre-line;';
        detail.textContent =
          `最新バックアップのDB内訳（※不破湊だけの件数ではなく、にじヘルパー全体の蓄積です）\n` +
          `・動画レコード：${videos.length.toLocaleString()}件（Holodex情報あり ${holodexRows.toLocaleString()}件 / Wiki紐付けあり ${wikiLinkedRows.toLocaleString()}件）\n` +
          `・チャンネルキャッシュ：${channels.length.toLocaleString()}件（コラボ候補・名前解決用一覧も含む）\n` +
          `・Wikiキャッシュ：${wikiSets.length.toLocaleString()}セット（年別ページ等の保存単位。動画本数ではありません）\n` +
          `・コラボ検索キャッシュ：${pairs.length.toLocaleString()}組` +
          (topChannels.length
            ? `\n\n動画レコードの主な配信チャンネル：\n${topChannels.map(x => `・${x.name}：${x.count.toLocaleString()}件`).join('\n')}`
            : '');
        list.appendChild(detail);
      } catch (e) {
        console.warn('[NRH][cloud list latest inspect]', e);
      }

      researchBackups.forEach((item, index) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'npf-r-btn';
        btn.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0;white-space:normal;line-height:1.45;';
        const when = new Date(item.createdAt).toLocaleString('ja-JP');
        const size = (Number(item.size || 0) / 1024 / 1024).toFixed(1);
        btn.textContent = index === 0
          ? `✅ おすすめ：最新の完全版を復元\n${when} / ${size} MB`
          : `🕘 過去世代 ${index}\n${when} / ${size} MB`;
        btn.title = `保存元: ${item.device || '不明'}`;
        btn.addEventListener('click', () => void cloudRestore(item));
        list.appendChild(btn);
      });
    } catch (e) {
      list.textContent = `一覧取得失敗：${String(e?.message || e).slice(0, 110)}`;
    }
  }

  function createCloudBackupUi() {
    const wrap = document.createElement('section'); wrap.id = 'npf-cloud-backup';
    wrap.style.cssText = 'border:1px solid #63769a;border-radius:12px;padding:10px;margin:12px 0;';
    const heading = document.createElement('div'); heading.textContent = '☁️ Niji Cloud 全端末同期';
    heading.style.cssText = 'font-weight:700;margin-bottom:6px;';
    const status = document.createElement('div'); status.id = 'npf-cloud-status';
    status.style.cssText = 'font-size:12px;overflow-wrap:anywhere;margin-bottom:7px;';
    const setup = document.createElement('div'); setup.id = 'npf-cloud-setup';
    const token = document.createElement('input'); token.id = 'npf-cloud-token'; token.type = 'password';
    token.className = 'npf-r-input'; token.placeholder = 'NIJI CLIENT TOKEN（pCloudのAPIキーではありません）';
    token.autocomplete = 'off'; token.style.cssText = 'display:block;width:100%;margin:5px 0;';
    const enable = document.createElement('button'); enable.type = 'button'; enable.className = 'npf-r-btn';
    enable.textContent = '🔒 接続して全端末同期を有効化'; enable.addEventListener('click', () => void cloudEnable());
    const note = document.createElement('div'); note.className = 'npf-r-note';
    note.textContent = '研究DB・お気に入り・設定・同期位置・補正値と、Holodex / YouTube Data APIキーをPC・iPhone・iPadで自動共有します。APIキーはNiji Cloudトークンを用いて暗号化し、専用バックアップに保存します。追加の合言葉は不要です。';
    const verify = document.createElement('button'); verify.type = 'button'; verify.id = 'npf-cloud-verify';
    verify.className = 'npf-r-btn'; verify.textContent = '🔎 保存済み共通DBを検証（復元なし）';
    verify.addEventListener('click', () => void cloudVerifyLatest());
    setup.append(token, enable, verify, note);
    const actions = document.createElement('div'); actions.id = 'npf-cloud-actions';
    const upload = document.createElement('button'); upload.id = 'npf-cloud-upload'; upload.type = 'button';
    upload.className = 'npf-r-btn'; upload.textContent = '☁️ 今すぐ同期';
    upload.addEventListener('click', () => void cloudSyncShared({force:true}));
    const show = document.createElement('button'); show.type = 'button'; show.className = 'npf-r-btn';
    show.textContent = '📥 履歴・復元'; show.addEventListener('click', () => void cloudShowBackups());
    const disable = document.createElement('button'); disable.type = 'button'; disable.className = 'npf-r-btn';
    disable.textContent = '⏸ この端末の同期を停止'; disable.addEventListener('click', () => void cloudDisable());
    actions.append(upload, show, disable);
    const list = document.createElement('div'); list.id = 'npf-cloud-list';
    wrap.append(heading, status, setup, actions, list);
    cloudUpdateUi();
    return wrap;
  }

  async function cloudInitialize() {
    if (!nrhDbEnabled()) return;
    const saved = await gmGet(CLOUD_CONFIG_KEY, { enabled:false });
    cloud.enabled = saved?.enabled === true && typeof saved.token === 'string' && !!saved.token;
    cloud.token = cloud.enabled ? saved.token : '';
    cloud.lastSavedAt = Number(saved?.lastSavedAt || 0);
    cloud.lastRemoteId = String(saved?.lastRemoteId || '');
    cloud.dirty = cloud.enabled && (await gmGet(CLOUD_PENDING_KEY, false) === true || !cloud.lastSavedAt);
    cloud.initialized = true;
    cloud.status = cloud.enabled ? '☁️ 全端末共通同期オン' : '未接続（ローカルDBはそのまま）';
    cloudUpdateUi();
    if (cloud.enabled) await cloudSyncShared({force:true});
  }

  async function apiGet(path) {
    if (!state.apiKey) throw new Error('Holodex APIキーが未設定です');
    const res = await gmRequest({
      method: 'GET',
      url: API + path,
      headers: {
        'X-APIKEY': state.apiKey,
        'Accept': 'application/json',
      },
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error('Holodex APIキーが正しくないか、利用できません');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Holodex APIエラー (${res.status})`);
    }

    try {
      return JSON.parse(res.responseText);
    } catch {
      throw new Error('Holodex APIの応答を読み取れませんでした');
    }
  }


  async function apiPost(path, body) {
    if (!state.apiKey) throw new Error('Holodex APIキーが未設定です');
    const res = await gmRequest({
      method: 'POST',
      url: API + path,
      headers: {
        'X-APIKEY': state.apiKey,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      },
      data: JSON.stringify(body || {}),
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error('Holodex APIキーが正しくないか、利用できません');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Holodex APIエラー (${res.status})`);
    }

    try {
      return JSON.parse(res.responseText);
    } catch {
      throw new Error('Holodex APIの応答を読み取れませんでした');
    }
  }

  // ---------- styles ----------
  try {
    GM.addStyle(`
    .npf-inline-btn {
      appearance:none!important; -webkit-appearance:none!important;
      border:1px solid #5575d9!important; background:#eef3ff!important; color:#2446a8!important;
      border-radius:999px!important; padding:5px 10px!important; margin:5px 6px!important;
      font-size:12px!important; font-weight:700!important; line-height:1.3!important;
      cursor:pointer!important; white-space:nowrap!important; vertical-align:middle!important;
      box-shadow:0 1px 4px rgba(0,0,0,.08)!important;
    }
    .npf-inline-btn:hover { background:#dfe8ff!important; }
    #npf-yt-widget {
      position:static !important; width:0 !important; height:0 !important; margin:0 !important; padding:0 !important;
      overflow:visible !important; contain:none !important;
    }
    #npf-fab {
      position:fixed; right:16px; bottom:18px; z-index:2147483645;
      border:0; border-radius:999px; width:52px; height:52px;
      background:linear-gradient(135deg,#5f7cff,#835ff6); color:white;
      font-weight:900; font-size:12px; box-shadow:0 8px 28px rgba(55,65,120,.35);
      cursor:pointer; user-select:none; -webkit-user-select:none;
      display:flex; align-items:center; justify-content:center;
      list-style:none; box-sizing:border-box;
    }
    /* comment2434の主ボタンはORアドオン（左側）と重ならない右下配置 */
    #npf-fab.npf-comment-fab {
      width:auto!important; min-width:104px!important; height:48px!important;
      padding:0 15px!important; font-size:13px!important; letter-spacing:.01em;
      background:linear-gradient(135deg,#276a83,#4e68c5)!important;
      box-shadow:0 5px 20px rgba(14,61,91,.35)!important;
    }
    #npf-fab::-webkit-details-marker { display:none; }
    #npf-fab::marker { display:none; content:''; }
    #npf-yt-widget[open] > #npf-fab {
      box-shadow:0 8px 28px rgba(55,65,120,.35), 0 0 0 3px rgba(126,102,255,.2);
    }
    #npf-sheet-backdrop {
      display:none; position:fixed; inset:0; z-index:2147483646;
      background:rgba(0,0,0,.48); backdrop-filter:blur(2px);
    }
    #npf-sheet-backdrop.npf-open { display:block; }
    #npf-sheet {
      position:absolute; left:50%; bottom:0; transform:translateX(-50%);
      width:min(760px,100%); max-height:88vh; overflow:auto;
      background:#0f131b; color:#edf2f7; border-radius:22px 22px 0 0;
      border:1px solid #2b3446; box-shadow:0 -20px 60px rgba(0,0,0,.35);
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans JP",sans-serif;
    }
    .npf-head {
      position:sticky; top:0; z-index:4; display:flex; align-items:center; justify-content:space-between;
      gap:10px; padding:13px 16px; background:rgba(15,19,27,.95);
      border-bottom:1px solid #2b3446; backdrop-filter:blur(12px);
    }
    .npf-title { font-size:15px; font-weight:850; }
    .npf-sub { color:#99a6b8; font-size:11px; margin-top:2px; }
    .npf-x, .npf-ghost, .npf-primary, .npf-star {
      appearance:none; border-radius:10px; cursor:pointer; font:inherit;
    }
    .npf-x { width:36px; height:36px; border:1px solid #354158; background:#171e2a; color:#e8edf5; }
    .npf-body { padding:14px 14px 28px; }
    .npf-source {
      padding:12px; border:1px solid #303a4e; border-radius:14px; background:#151b25; margin-bottom:12px;
    }
    .npf-source-title { font-size:14px; font-weight:800; line-height:1.45; }
    .npf-meta { color:#9eabba; font-size:11px; line-height:1.6; margin-top:5px; }
    .npf-toolbar { display:flex; gap:7px; flex-wrap:wrap; margin:10px 0 12px; }
    .npf-primary {
      border:0; background:linear-gradient(135deg,#6c83ff,#8c6af5); color:#fff;
      padding:9px 11px; font-size:12px; font-weight:800;
    }
    .npf-ghost {
      border:1px solid #354158; background:#171e2a; color:#dbe2ec;
      padding:8px 10px; font-size:12px; font-weight:700;
    }
    .npf-results { display:grid; gap:9px; }
    .npf-card {
      display:grid; grid-template-columns:1fr auto; gap:10px; align-items:center;
      border:1px solid #2f394c; background:#141a24; border-radius:14px; padding:11px;
    }
    .npf-card.npf-fav { border-color:#7768dc; box-shadow:inset 3px 0 0 #8e76ff; }
    .npf-card-title { font-size:13px; font-weight:780; line-height:1.4; }
    .npf-channel { color:#c4ccd7; font-size:12px; margin-top:4px; }
    .npf-badges { display:flex; gap:5px; flex-wrap:wrap; margin-top:6px; }
    .npf-badge {
      border:1px solid #38445a; border-radius:999px; color:#aeb9c9; background:#111720;
      padding:3px 7px; font-size:10px;
    }
    .npf-badge.event { border-color:#685caa; color:#c9bfff; }
    .npf-badge.relation { border-color:#3f7d68; color:#a8e7ca; }
    .npf-sync-note {
      margin-top:7px; padding:7px 9px; border-radius:9px;
      border:1px solid #4d5f91; background:#12192a; color:#cbd6ff;
      font-size:11px; font-weight:700;
    }
    a.npf-sync-ts-selected {
      background:#e9edff!important; color:#4f5fe7!important;
      border-radius:7px!important; box-shadow:0 0 0 2px rgba(91,105,240,.18)!important;
      padding:1px 3px!important; text-decoration:none!important;
    }
    a.npf-sync-ts-bound { cursor:pointer!important; }
    #npf-ts-confirm {
      position:fixed!important; inset:0!important; z-index:2147483647!important;
      display:flex!important; align-items:center!important; justify-content:center!important;
      padding:16px!important; box-sizing:border-box!important;
      background:rgba(5,9,20,.60)!important; backdrop-filter:blur(3px)!important;
      font-family:-apple-system,BlinkMacSystemFont,'Noto Sans JP',sans-serif!important;
    }
    #npf-ts-confirm[hidden] { display:none!important; }
    #npf-ts-confirm .npf-ts-dialog {
      width:min(380px,100%)!important; border-radius:18px!important; padding:20px!important;
      background:#151d2c!important; color:#f1f5ff!important;
      border:1px solid #62718e!important; box-shadow:0 18px 52px #0007!important;
      box-sizing:border-box!important;
    }
    #npf-ts-confirm .npf-ts-actions { display:flex!important; flex-wrap:wrap!important; gap:9px!important; margin-top:18px!important; }
    #npf-ts-confirm .npf-ts-actions>* {
      flex:1 1 135px!important; min-height:44px!important; padding:11px 8px!important;
      border-radius:11px!important; text-align:center!important; text-decoration:none!important;
      font:700 13px -apple-system,BlinkMacSystemFont,'Noto Sans JP',sans-serif!important;
      box-sizing:border-box!important; cursor:pointer!important;
    }
    #npf-ts-confirm .npf-ts-actions button { border:1px solid #6f7c98!important; background:#29354b!important; color:white!important; }
    #npf-ts-confirm .npf-ts-actions a { border:1px solid #7d92ef!important; background:#6275e5!important; color:white!important; }
    .npf-pov-intro { color:#c0ccde; font-size:12px; line-height:1.65; margin:3px 0 14px; }
    .npf-pov-error { color:#ffb8c3; font-size:12px; min-height:18px; margin-top:7px; }
    .npf-pov-tools { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
    .npf-more-row { margin-top:10px; display:flex; justify-content:center; }
    .npf-cal-row {
      display:flex; gap:5px; flex-wrap:wrap; align-items:center; margin-top:8px;
    }
    .npf-cal-label {
      font-size:10px; color:#aeb9c9; margin-right:2px;
    }
    .npf-cal-btn {
      appearance:none; border:1px solid #39465d; background:#101722; color:#d9e1ed;
      border-radius:8px; padding:4px 7px; font-size:10px; font-weight:700; cursor:pointer;
    }
    .npf-cal-btn.active { border-color:#7666e8; color:#d4ccff; background:#19172a; }
    .npf-actions { display:grid; gap:6px; min-width:105px; }
    .npf-star {
      border:1px solid #4a5264; background:#1b2230; color:#f0d77f; padding:6px 8px; font-size:11px;
    }
    .npf-empty, .npf-loading, .npf-error {
      padding:20px 12px; text-align:center; border:1px dashed #354158; border-radius:14px;
      color:#9eabba; font-size:13px; line-height:1.7;
    }
    .npf-error { color:#ffadb7; border-color:#70414a; }
    .npf-settings { display:grid; gap:12px; }
    .npf-label { color:#cbd3df; font-size:12px; font-weight:700; }
    .npf-input, .npf-select {
      width:100%; box-sizing:border-box; margin-top:6px; border:1px solid #354158; border-radius:10px;
      padding:10px 11px; background:#0d1219; color:#edf2f7; font:inherit; font-size:13px;
    }
    .npf-check { display:flex; align-items:center; gap:8px; color:#d5dce6; font-size:12px; }
    .npf-fav-list { display:grid; gap:6px; }
    .npf-fav-row {
      display:flex; align-items:center; justify-content:space-between; gap:8px;
      padding:8px 10px; border-radius:10px; background:#151b25; border:1px solid #2f394c;
      font-size:12px;
    }
    .npf-channel-favs, .npf-liver-favs {
      margin:8px 0 10px; padding:9px 10px;
      border:1px solid #d9def0; border-radius:12px;
      background:#f8f9ff; color:#29324a;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans JP",sans-serif;
    }
    .npf-channel-favs-head {
      display:flex; align-items:center; justify-content:space-between;
      gap:8px; margin-bottom:7px;
    }
    .npf-channel-favs-title {
      font-size:12px; font-weight:800; color:#4d5874;
    }
    .npf-channel-favs-list {
      display:flex; flex-wrap:wrap; gap:6px;
    }
    .npf-channel-chip {
      appearance:none; -webkit-appearance:none;
      border:1px solid #c7cee4; background:white; color:#3c4968;
      border-radius:999px; padding:6px 10px;
      font-size:12px; font-weight:700; line-height:1.2; cursor:pointer;
    }
    .npf-channel-chip.selected {
      border-color:#6b72dd; background:#eceeff; color:#4d53c6;
      box-shadow:0 0 0 2px rgba(107,114,221,.12);
    }
    .npf-channel-fav-add {
      appearance:none; -webkit-appearance:none;
      border:0; background:transparent; color:#5b63cc;
      font-size:11px; font-weight:800; padding:3px 0; cursor:pointer;
      white-space:nowrap;
    }
    .npf-channel-favs-empty {
      font-size:11px; color:#7e879e;
    }
    .npf-liver-fav-item { display:inline-flex; align-items:center; gap:2px; max-width:100%; }
    .npf-liver-remove {
      appearance:none; -webkit-appearance:none; border:1px solid #c7cee4;
      background:#f0f2ff; color:#555e80; border-radius:50%;
      width:27px; height:27px; padding:0; font-size:17px; line-height:1;
      cursor:pointer; flex-shrink:0;
    }
    #npf-toast {
      display:none; position:fixed; left:50%; bottom:82px; transform:translateX(-50%);
      z-index:2147483647; max-width:min(520px,88vw);
      background:#1a2230; color:#eef2f7; border:1px solid #3b4961; border-radius:12px;
      padding:10px 13px; font-size:12px; box-shadow:0 10px 30px rgba(0,0,0,.3);
    }
    #npf-toast.show { display:block; }
    #npf-yt-panel {
      display:none; position:fixed !important; right:16px !important; bottom:82px !important; left:auto !important; top:auto !important; margin:0 !important; z-index:2147483646 !important;
      width:min(540px,calc(100vw - 24px)); min-width:min(320px,calc(100vw - 24px));
      max-width:calc(100vw - 24px) !important; box-sizing:border-box;
      border:1px solid #353b47; border-radius:16px; background:rgba(20,20,23,.97); color:#f1f1f1;
      box-shadow:0 14px 42px rgba(0,0,0,.38); overflow:auto; max-height:calc(100vh - 110px);
      font-family:Roboto,Arial,"Noto Sans JP",sans-serif;
      backdrop-filter:blur(12px);
      visibility:hidden; opacity:0; pointer-events:none;
    }
    #npf-yt-panel.npf-visible {
      display:block !important; visibility:visible !important; opacity:1 !important; pointer-events:auto !important;
    }
    .npf-yt-head {
      display:flex; align-items:center; justify-content:space-between; gap:8px;
      padding:10px 12px; border-bottom:1px solid #34343a; background:#202024;
    }
    .npf-yt-head-title { font-size:13px; font-weight:800; flex:1; min-width:0; }
    /* The archive clock has a dedicated, visible top-level NIJI tab. */
    .npf-yt-tabs { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:7px;
      position:sticky; top:0; z-index:4; padding:10px 12px; background:#171c2a;
      border-bottom:1px solid #45516e; }
    .npf-yt-tab { appearance:none; display:block; min-width:0; min-height:39px;
      padding:7px 3px; border:1px solid #52607e; border-radius:9px;
      background:#303b53; color:#f5f7ff; font-size:11px; font-weight:800;
      cursor:pointer; white-space:normal; overflow-wrap:anywhere; }
    .npf-yt-tab[aria-pressed="true"] { background:#596fe0; border-color:#8297ff; color:#fff; }
    #npf-yt-resize { appearance:none; border:1px solid #50576c; border-radius:8px;
      background:#303547; color:#f2f2ff; padding:5px 9px; min-width:70px; height:33px;
      font:700 11px/1.2 system-ui; cursor:ew-resize; touch-action:none; user-select:none;
      flex:none; }
    #npf-yt-resize:hover { background:#454c68; }
    .npf-yt-close {
      appearance:none; border:0; background:transparent; color:#aaa; cursor:pointer;
      width:28px; height:28px; border-radius:999px; font-size:16px;
    }
    .npf-yt-close:hover { background:#333; color:#fff; }
    .npf-yt-body { padding:11px 12px 12px; }
    .npf-yt-video-title {
      font-size:12px; font-weight:700; line-height:1.45; color:#e8e8e8;
      overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
    }
    .npf-yt-channel { margin-top:4px; color:#aaa; font-size:11px; }
    .npf-yt-timebox {
      display:flex; align-items:baseline; justify-content:space-between; gap:10px;
      margin-top:10px; padding:9px 10px; border-radius:11px; background:#0f0f11; border:1px solid #303036;
    }
    .npf-yt-time-label { color:#9a9aa2; font-size:10px; font-weight:700; }
    #npf-yt-current-time { font-size:20px; font-weight:900; font-variant-numeric:tabular-nums; letter-spacing:.2px; }
    #npf-yt-sync-status { color:#aaa; font-size:10px; text-align:right; }
    .npf-yt-seek { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; margin-top:8px; }
    .npf-yt-btn {
      appearance:none; border:1px solid #3d3d44; border-radius:9px; background:#27272c; color:#eee;
      min-height:32px; padding:6px 8px; cursor:pointer; font-size:11px; font-weight:750;
    }
    .npf-yt-btn:hover { background:#34343a; }
    .npf-yt-btn.primary { border-color:#635bde; background:#554bc7; color:white; }
    .npf-yt-btn.primary:hover { background:#6359dd; }
    .npf-yt-actions { display:grid; grid-template-columns:1fr 1fr; gap:7px; margin-top:9px; }
    .npf-yt-actions .wide { grid-column:1 / -1; }
    .npf-yt-copy-pref {
      display:flex; align-items:center; gap:8px; margin-top:7px; padding:7px 8px;
      border:1px solid #34343a; border-radius:9px; background:#1d1d21; color:#aaa; font-size:10px;
    }
    .npf-yt-copy-pref label { white-space:nowrap; font-weight:700; }
    .npf-yt-copy-pref select {
      flex:1; min-width:0; height:28px; border:1px solid #44444c; border-radius:7px;
      background:#27272c; color:#eee; padding:3px 7px; font-size:11px; outline:none;
    }
    .npf-yt-divider { height:1px; background:#34343a; margin:10px 0 8px; }
    .npf-yt-note { color:#8f8f96; font-size:10px; line-height:1.45; }
    .npf-yt-results { margin-top:10px; display:grid; gap:7px; }
    .npf-yt-result-summary { font-size:10px; color:#aaa; font-weight:700; padding:2px 1px; }
    .npf-yt-result-empty {
      border:1px dashed #41414a; border-radius:10px; padding:12px 9px;
      color:#aaa; font-size:11px; line-height:1.5; text-align:center;
    }
    .npf-yt-result-empty.error { color:#ffb1ba; border-color:#70414a; }
    .npf-yt-result-card {
      border:1px solid #383840; border-radius:10px; padding:9px;
      background:#1c1c21;
    }
    .npf-yt-result-card.fav { border-color:#7565de; box-shadow:inset 3px 0 0 #8a76ff; }
    .npf-yt-result-title { font-size:11px; font-weight:800; line-height:1.4; color:#eee; }
    .npf-yt-result-channel { margin-top:3px; font-size:10px; color:#bdbdc5; }
    .npf-yt-result-meta { margin-top:4px; font-size:9px; color:#92929b; line-height:1.4; }
    .npf-yt-result-actions { margin-top:7px; display:flex; gap:5px; flex-wrap:wrap; }
    .npf-yt-result-actions .npf-yt-btn { min-height:27px; padding:4px 7px; }
    .npf-yt-cal-btn {
      appearance:none; border:1px solid #444450; border-radius:8px; background:#18181c; color:#ddd;
      min-width:34px; height:27px; padding:3px 6px; cursor:pointer; font-size:10px; font-weight:700;
    }
    .npf-yt-show-more { width:100%; }
    /* ---------- YouTube archive research ---------- */
    #npf-research-fab {
      position:fixed; right:78px; bottom:18px; z-index:2147483645;
      border:0; border-radius:999px; min-width:60px; height:52px; padding:0 12px;
      background:#16181d; color:#f0f0f0; box-shadow:0 8px 28px rgba(0,0,0,.28);
      font:800 11px/1 Roboto,Arial,"Noto Sans JP",sans-serif; cursor:pointer;
    }
    #npf-research-fab:hover { background:#282b32; }
    #npf-research-fab.npf-open { box-shadow:0 8px 28px rgba(0,0,0,.28),0 0 0 3px rgba(126,102,255,.22); }
    #npf-research-panel {
      display:none; position:fixed; right:16px; bottom:82px; z-index:2147483646;
      width:min(390px,calc(100vw - 24px)); max-height:min(680px,calc(100vh - 105px)); overflow:auto;
      border:1px solid #353b47; border-radius:16px; background:rgba(20,20,23,.985); color:#f1f1f1;
      box-shadow:0 14px 42px rgba(0,0,0,.46); font-family:Roboto,Arial,"Noto Sans JP",sans-serif;
    }
    #npf-research-panel.npf-open { display:block!important; }
    .npf-r-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 12px; border-bottom:1px solid #34343a; position:sticky; top:0; z-index:2; background:#202024; }
    .npf-r-title { font-size:13px; font-weight:850; }
    .npf-r-close { border:0; background:transparent; color:#aaa; width:28px; height:28px; border-radius:999px; cursor:pointer; font-size:16px; }
    .npf-r-close:hover { background:#333; color:#fff; }
    .npf-r-body { padding:11px 12px 12px; }
    .npf-r-status { color:#aaa; font-size:10px; line-height:1.45; margin-bottom:9px; display:grid; gap:4px; }
    .npf-r-status-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-height:18px; }
    .npf-r-status-label { min-width:58px; color:#c9c9d1; font-weight:900; }
    .npf-r-status-main { color:#eee; font-weight:800; }
    .npf-r-status-detail { color:#8f9099; }
    .npf-r-status-ok { color:#72c9aa; }
    .npf-r-status-warn { color:#e2b15f; }
    .npf-r-status-bad { color:#e58c73; }
    .npf-r-status-info { color:#9ca7ef; }
    .npf-r-status-filter { padding-top:2px; border-top:1px solid rgba(255,255,255,.06); }
    .npf-r-label { color:#a9a9b1; font-size:10px; font-weight:800; margin:9px 0 5px; }
    .npf-r-tags { display:flex; flex-wrap:wrap; gap:6px; }
    .npf-r-filter {
      border:1px solid #44444c; border-radius:999px; background:#29292f; color:#ddd;
      padding:6px 9px; font-size:10px; font-weight:800; cursor:pointer;
    }
    .npf-r-filter.active { border-color:#8172ea; background:#5147a6; color:#fff; }
    .npf-r-filter.excluded { border-color:#e58c96; background:#7d303b; color:#fff; }
    .npf-r-filter-hint { color:#b9b6c3; font-size:10px; line-height:1.45; margin:0 0 6px; }
    .npf-r-input {
      width:100%; box-sizing:border-box; margin-top:5px; border:1px solid #44444c; border-radius:9px;
      background:#121216; color:#eee; padding:8px 9px; font-size:11px; outline:none;
    }
    .npf-r-input:focus { border-color:#7769df; }
    .npf-r-actions { display:flex; gap:7px; flex-wrap:wrap; margin-top:10px; }
    .npf-r-btn { border:1px solid #44444c; border-radius:9px; background:#29292f; color:#eee; min-height:31px; padding:6px 9px; font-size:10px; font-weight:800; cursor:pointer; }
    .npf-r-btn.primary { border-color:#665be0; background:#554bc7; color:#fff; }
    .npf-r-wiki-diag { margin:9px 0; border:1px solid #55506b; border-radius:10px; padding:8px; background:#25232e; color:#e8e7ed; }
    .npf-r-wiki-diag summary { cursor:pointer; font-size:11px; font-weight:800; }
    .npf-r-wiki-diag p { font-size:10px; line-height:1.5; color:#b9b6c3; margin:7px 0; }
    .npf-r-wiki-diag-row { display:flex; gap:5px; flex-wrap:wrap; margin:7px 0; }
    .npf-r-wiki-diag-select { flex:1; min-width:130px; width:auto; background:#131217; color:#fff; border:1px solid #555; border-radius:7px; font-size:10px; padding:5px; }
    .npf-r-wiki-diag-report { margin:7px 0 0; background:#111116; color:#dce7e2; border:1px solid #45434e; padding:8px; border-radius:6px; white-space:pre-wrap; overflow:auto; max-height:320px; overflow-wrap:anywhere; font:10px/1.65 Consolas,monospace; user-select:text; }
    .npf-r-note { color:#85858e; font-size:9px; line-height:1.5; margin-top:8px; }
    .npf-r-db-status { margin:7px 0 2px; padding:7px 8px; border:1px solid rgba(35,145,120,.22); border-radius:9px; color:#9dbfb6; font-size:9px; line-height:1.4; background:rgba(35,145,120,.06); }
    .npf-r-db-head { color:#b7d8cf; font-weight:850; }
    .npf-r-db-sub { margin-top:2px; color:#7fa99d; }
    .npf-r-db-actions { display:flex; gap:5px; flex-wrap:wrap; margin:4px 0 9px; }
    .npf-research-meta { display:flex; flex-wrap:wrap; align-items:center; gap:5px; margin-top:7px; padding-top:6px; border-top:1px solid rgba(128,128,128,.18); font-family:Roboto,Arial,"Noto Sans JP",sans-serif; }
    /* Desktop tiles: a dedicated full-width row BELOW the native title/details. */
    @media (min-width:701px) {
      ytd-rich-grid-media:has(> .npf-research-meta),
      ytd-grid-video-renderer:has(> .npf-research-meta) {
        display:block!important;
        width:100%!important;
        min-width:0!important;
        box-sizing:border-box!important;
      }
      ytd-rich-grid-media > .npf-research-meta,
      ytd-grid-video-renderer > .npf-research-meta {
        display:flex!important;
        flex-wrap:wrap!important;
        align-items:center!important;
        width:100%!important;
        min-width:0!important;
        max-width:100%!important;
        flex:0 0 100%!important;
        grid-column:1 / -1!important;
        clear:both!important;
        box-sizing:border-box!important;
        margin:8px 0 0!important;
        padding:8px 0 0!important;
      }
      ytd-rich-grid-media:has(> .npf-research-meta) #details,
      ytd-rich-grid-media:has(> .npf-research-meta) #meta,
      ytd-grid-video-renderer:has(> .npf-research-meta) #details,
      ytd-grid-video-renderer:has(> .npf-research-meta) #meta {
        width:100%!important;
        min-width:0!important;
        max-width:100%!important;
        box-sizing:border-box!important;
      }
      :is(ytd-rich-grid-media, ytd-grid-video-renderer):has(> .npf-research-meta)
        :is(h3, #video-title, #video-title-link, .yt-lockup-metadata-view-model__title) {
        -webkit-line-clamp:unset!important;
        line-clamp:unset!important;
        max-height:none!important;
        overflow:visible!important;
        text-overflow:clip!important;
        white-space:normal!important;
        overflow-wrap:anywhere!important;
      }
    }
    /* The parent tile is a column, not a shared title/badge row. */
    @media (min-width:701px) {
      ytd-rich-item-renderer.npf-r-rich-item {
        display:flex!important;
        flex-direction:column!important;
        align-items:stretch!important;
        min-width:0!important;
      }
      ytd-rich-item-renderer.npf-r-rich-item > :is(ytd-rich-grid-media, yt-lockup-view-model) {
        width:100%!important;
        min-width:0!important;
        max-width:100%!important;
        flex:0 0 auto!important;
      }
      ytd-rich-item-renderer.npf-r-rich-item > .npf-research-meta {
        display:flex!important;
        flex-wrap:wrap!important;
        align-self:stretch!important;
        flex:0 0 auto!important;
        width:100%!important;
        min-width:0!important;
        max-width:100%!important;
        box-sizing:border-box!important;
        clear:both!important;
        margin:8px 0 0!important;
        padding:8px 0 0!important;
      }
      ytd-rich-item-renderer.npf-r-rich-item :is(h3, #video-title, #video-title-link, .yt-lockup-metadata-view-model__title) {
        -webkit-line-clamp:unset!important;
        line-clamp:unset!important;
        max-height:none!important;
        white-space:normal!important;
        overflow:visible!important;
        text-overflow:clip!important;
        overflow-wrap:anywhere!important;
      }
    }
    .npf-r-pill { display:inline-flex; align-items:center; gap:3px; min-height:20px; padding:2px 7px; border-radius:999px; border:1px solid rgba(128,128,128,.28); background:rgba(80,80,90,.13); color:var(--yt-spec-text-secondary,#777); font-size:10px; font-weight:750; line-height:1.2; white-space:nowrap; }
    button.npf-r-pill { cursor:pointer; }
    button.npf-r-pill:hover { border-color:#6d61d2; color:#665bd1; }
    .npf-r-cat-FPS { background:rgba(65,120,220,.13); border-color:rgba(65,120,220,.36); color:#4f78c8; }
    .npf-r-cat-ソロゲー { background:rgba(45,160,105,.12); border-color:rgba(45,160,105,.36); color:#268e61; }
    .npf-r-cat-コラボ { background:rgba(130,80,210,.12); border-color:rgba(130,80,210,.36); color:#7650bb; }
    .npf-r-cat-雑談 { background:rgba(190,145,35,.12); border-color:rgba(190,145,35,.36); color:#a67819; }
    .npf-r-cat-歌 { background:rgba(210,70,130,.11); border-color:rgba(210,70,130,.34); color:#b73c75; }
    .npf-r-person { background:rgba(104,92,220,.10); border-color:rgba(104,92,220,.32); color:#6558c9; }
    .npf-r-wiki { background:rgba(35,145,120,.10); border-color:rgba(35,145,120,.34); color:#258b74; }
    .npf-r-meta-status { background:rgba(190,120,35,.10); border-color:rgba(190,120,35,.34); color:#9a6718; }
    .npf-r-collab-person {
      appearance:none; cursor:pointer; background:rgba(35,145,120,.10); border-color:rgba(35,145,120,.34); color:#258b74;
    }
    .npf-r-collab-person:hover { border-color:#287d69; background:rgba(35,145,120,.18); color:#1f7563; }
    .npf-r-collab-person.active { border-color:#8172ea; background:#5147a6; color:#fff; box-shadow:0 0 0 2px rgba(81,71,166,.16); }
    .npf-r-active-collab {
      display:inline-flex; align-items:center; margin:2px 0 7px; border:1px solid #287d69; border-radius:999px;
      background:rgba(35,145,120,.16); color:#c8fff1; padding:6px 9px; font-size:10px; font-weight:800; cursor:pointer;
    }
    .npf-r-active-collab[hidden] { display:none!important; }
    .npf-r-collab-control { margin:8px 0 5px; }
    .npf-r-collab-row { display:flex; gap:6px; align-items:center; }
    .npf-r-collab-input { flex:1; min-width:0; margin-top:0!important; }
    .npf-r-collab-apply { flex:0 0 auto; min-height:32px; }
    .npf-r-collab-suggestions { display:flex; flex-wrap:wrap; gap:5px; margin-top:6px; }
    .npf-r-collab-quick {
      appearance:none; border:1px solid rgba(35,145,120,.30); border-radius:999px; background:rgba(35,145,120,.08);
      color:#74c7b3; padding:4px 7px; font-size:9px; font-weight:800; cursor:pointer; max-width:150px;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
    }
    .npf-r-collab-quick:hover { border-color:#3ca98e; background:rgba(35,145,120,.16); color:#9fe3d1; }
    .npf-r-collab-quick.active { border-color:#8172ea; background:#5147a6; color:#fff; }
    .npf-r-collab-quick.excluded, .npf-r-collab-person.excluded { border-color:#e58c96; background:#7d303b; color:#fff; }
    #npf-r-collab-selected[hidden] { display:none!important; }
    .npf-r-collab-history {
      display:none; margin:2px 0 10px; padding:9px; border:1px solid rgba(35,145,120,.30); border-radius:11px;
      background:rgba(35,145,120,.06);
    }
    .npf-r-collab-history.show { display:block; }
    .npf-r-history-head { display:flex; align-items:center; justify-content:space-between; gap:7px; margin-bottom:6px; }
    .npf-r-history-title { color:#c8fff1; font-size:10px; font-weight:900; line-height:1.35; }
    .npf-r-history-status { color:#8ea9a2; font-size:9px; line-height:1.4; margin:3px 0 7px; }
    .npf-r-history-list { display:flex; flex-direction:column; gap:5px; max-height:300px; overflow:auto; padding-right:2px; }
    .npf-r-history-row {
      display:block; padding:7px 8px; border:1px solid rgba(128,128,128,.22); border-radius:9px;
      background:rgba(40,40,46,.55); text-decoration:none!important; color:inherit!important;
    }
    .npf-r-history-row:hover { border-color:#4b9f8b; background:rgba(35,145,120,.10); }
    .npf-r-history-date { color:#65a995; font-size:9px; font-weight:900; margin-bottom:2px; }
    .npf-r-history-name { color:var(--yt-spec-text-primary,#eee); font-size:10px; font-weight:800; line-height:1.4; }
    .npf-r-history-meta { color:var(--yt-spec-text-secondary,#999); font-size:9px; line-height:1.35; margin-top:3px; }
    .npf-r-history-actions { display:flex; flex-wrap:wrap; gap:5px; margin-top:7px; }
    #npf-r-history-main {
      grid-column:1 / -1; width:100%; box-sizing:border-box; margin:4px 0 14px; padding:12px;
      border:1px solid rgba(35,145,120,.32); border-radius:14px; background:#f4fbf8; color:#202124;
      font-family:Roboto,Arial,"Noto Sans JP",sans-serif;
    }
    #npf-r-history-main[hidden] { display:none!important; }
    .npf-r-history-main-title { font-size:13px; font-weight:900; color:#202124; margin-bottom:4px; }
    .npf-r-history-main-status { font-size:10px; color:#5f6368; margin-bottom:9px; line-height:1.45; }
    .npf-r-history-main-list { display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:7px; }
    .npf-r-history-main-row { display:block; padding:8px 9px; border:1px solid #cfd8d5; border-radius:10px; background:#eef3f1; color:#202124!important; text-decoration:none!important; }
    .npf-r-history-main-row:hover { border-color:#4b9f8b; background:rgba(35,145,120,.10); }
    .npf-r-history-main-date { font-size:9px; font-weight:900; color:#3f957f; margin-bottom:2px; }
    .npf-r-history-main-name { font-size:11px; font-weight:800; line-height:1.4; color:#202124; }
    .npf-r-history-main-meta { margin-top:4px; font-size:9px; line-height:1.35; color:#5f6368; }
    .npf-r-wiki-people { white-space:normal; max-width:min(620px,100%); line-height:1.35; }
    .npf-r-wiki-note { white-space:normal; max-width:min(620px,100%); line-height:1.35; }
    .npf-r-event-links { width:100%; display:flex; flex-wrap:wrap; gap:5px; margin-top:2px; padding:6px 7px; border-radius:9px; background:rgba(70,70,78,.08); }
    .npf-r-event-links .npf-r-pill { text-decoration:none; }
    .npf-r-hidden { display:none!important; }
    @media (max-width:600px) {
      .npf-card { grid-template-columns:1fr; }
      .npf-actions { display:flex; flex-wrap:wrap; min-width:0; }
      #npf-fab { right:12px; bottom:14px; width:48px; height:48px; }
      #npf-research-fab { right:70px; bottom:14px; height:48px; }
      #npf-sheet { max-height:91vh; }
    }
  `);
  } catch (styleError) {
    console.warn('[NPF] GM.addStyle failed; YouTube mobile button uses inline styles', styleError);
  }

  // ---------- common ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function escapeHtml(s = '') {
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function toast(message, ms = 2400) {
    let el = $('#npf-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'npf-toast';
      document.documentElement.appendChild(el);
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function parseVideoIdFromUrl(raw) {
    if (!raw) return null;
    let s = String(raw);

    // WIKIWIKIの外部リンク中ではYouTube URLが percent-encode されることがある。
    // 最大3回まで安全にデコードし、youtu.be//VIDEO_ID のような古い表記も許容する。
    for (let i = 0; i < 3; i++) {
      let next = s;
      try { next = decodeURIComponent(next); } catch {}
      next = wikiDecodeEntities ? wikiDecodeEntities(next) : next.replace(/&amp;/g, '&');
      if (next === s) break;
      s = next;
    }

    let m = s.match(/\/comment\/video\/([A-Za-z0-9_-]{11})(?:\/|[?#]|$)/i);
    if (m) return m[1];

    m = s.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/i);
    if (m) return m[1];

    m = s.match(/youtu\.be\/+([A-Za-z0-9_-]{11})(?:[/?#]|$)/i);
    if (m) return m[1];

    m = s.match(/youtube\.com\/(?:live|shorts|embed)\/+([A-Za-z0-9_-]{11})(?:[/?#]|$)/i);
    if (m) return m[1];

    m = s.match(/i\.ytimg\.com\/vi(?:_webp)?\/+([A-Za-z0-9_-]{11})\//i);
    if (m) return m[1];

    return null;
  }

  function startOf(v) {
    const value = v?.start_actual || v?.start_scheduled || v?.available_at || v?.published_at;
    return value ? new Date(value) : null;
  }

  function endOf(v) {
    if (v?.end_actual) return new Date(v.end_actual);
    const s = startOf(v);
    const dur = Number(v?.duration || 0);
    return (s && dur) ? new Date(s.getTime() + dur * 1000) : null;
  }

  function channelName(v) {
    return v?.channel?.name || v?.channel_name || v?.channel_id || '不明';
  }

  function channelId(v) {
    return v?.channel?.id || v?.channel_id || '';
  }

  function fmtDate(d) {
    if (!d || Number.isNaN(d.getTime())) return '時刻不明';
    return new Intl.DateTimeFormat('ja-JP', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d);
  }

  function fmtDuration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return h ? `${h}時間${m}分` : `${m}分`;
  }

  function youtubeUrl(id, seconds = 0) {
    const t = Math.max(0, Math.floor(seconds || 0));
    return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}${t ? `&t=${t}s` : ''}`;
  }

  function openUrl(url) {
    try {
      if (GM.openInTab) {
        GM.openInTab(url, { active: true, insert: true });
        return;
      }
    } catch (e) {
      console.warn('[NPF] GM.openInTab failed', e);
    }
    window.open(url, '_blank', 'noopener');
  }

  // YouTube may replace an explicit ?t= seek with the viewer's saved resume
  // position after navigation. The target-side handoff guard already corrects
  // this for comment timestamps; POV links must write the same handoff first.
  async function openYoutubeAtExactTime(videoId, seconds) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
      toast('移動先の動画IDが不正です');
      return;
    }
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    const url = youtubeUrl(id, sec);
    // t=0 explicitly requests the start when opening a "最初から" button.
    const destination = sec === 0 ? url + '&t=0s' : url;
    try {
      // Await storage completion before opening the target tab, avoiding
      // a race with the document-idle startup on the target watch page.
      await gmSet(KEY_YT_SEEK_HANDOFF, {
        videoId:id, seconds:sec, createdAt:Date.now()
      });
    } catch (error) {
      // The real timestamp URL remains a usable fallback if GM storage fails.
      console.warn('[NRH][POV timestamp handoff save]', error);
    }
    openUrl(destination);
  }

  // For other POVs, give the viewer a 5-second lead-in before the exact
  // simultaneous moment. Keep the calculated alignment/calibration untouched.
  const POV_SEEK_LEAD_SECONDS = 5;

  function youtubePovPlaybackSeconds(syncSeconds) {
    const n = Number(syncSeconds);
    return Math.max(0, (Number.isFinite(n) ? Math.floor(n) : 0) - POV_SEEK_LEAD_SECONDS);
  }

  function openYoutubeAtPovTime(videoId, syncSeconds) {
    return openYoutubeAtExactTime(videoId, youtubePovPlaybackSeconds(syncSeconds));
  }

  function bindYoutubePovTimeLink(anchor, videoId, syncSeconds) {
    if (!anchor) return;
    const playbackSeconds = youtubePovPlaybackSeconds(syncSeconds);
    const href = youtubeUrl(videoId, playbackSeconds);
    // In modifier-click/new-tab fallback, explicitly request 0s instead of
    // letting YouTube resume from history when syncSeconds < 5.
    anchor.href = playbackSeconds === 0 ? href + '&t=0s' : href;
    bindYoutubeExactTimeLink(anchor, videoId, playbackSeconds);
  }

  function bindYoutubeExactTimeLink(anchor, videoId, seconds) {
    if (!anchor) return;
    anchor.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 ||
          event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      void openYoutubeAtExactTime(videoId, seconds);
    });
  }


  function calibrationKey(source, target) {
    const sid = typeof source === 'string' ? source : source?.id;
    const tid = typeof target === 'string' ? target : target?.id;
    return sid && tid ? `${sid}=>${tid}` : '';
  }

  function calibrationFor(source, target) {
    const key = calibrationKey(source, target);
    if (!key) return 0;
    const n = Number(state.calibration?.[key] || 0);
    return Number.isFinite(n) ? n : 0;
  }

  function correctedCandidateOffset(source, match) {
    const base = Number(match?.candidateStartOffset || 0);
    if (!match?.hasSync) return Math.max(0, base);
    return Math.max(0, base + calibrationFor(source, match.v));
  }

  async function adjustCalibration(source, target, delta, absolute = false) {
    const key = calibrationKey(source, target);
    if (!key) return 0;
    const current = calibrationFor(source, target);
    const next = absolute ? Number(delta || 0) : current + Number(delta || 0);
    if (!Number.isFinite(next) || next === 0) delete state.calibration[key];
    else state.calibration[key] = Math.max(-30, Math.min(30, Math.round(next)));
    await gmSet(KEY_CAL, state.calibration);
    return calibrationFor(source, target);
  }

  function tokenize(title = '') {
    const s = title.toLowerCase()
      .replace(/[【】〖〗\[\]（）()#｜|／/・!！?？:：,，.。"'「」『』]/g, ' ')
      .replace(/\b(nijisanji|にじさんじ|vtuber|配信|live|stream)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return new Set(s.split(' ').filter(x => x.length >= 2));
  }

  function titleSimilarity(a, b) {
    const A = tokenize(a), B = tokenize(b);
    if (!A.size || !B.size) return 0;
    let intersection = 0;
    for (const x of A) if (B.has(x)) intersection++;
    return intersection / Math.max(1, Math.min(A.size, B.size));
  }


  function parseClockText(text = '') {
    const m = String(text).trim().match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?:?$/);
    if (!m) return null;
    if (m[3] != null) {
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    }
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function formatClock(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h
      ? `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`
      : `${m}:${String(s).padStart(2,'0')}`;
  }

  function currentCommentVideoId() {
    return parseVideoIdFromUrl(location.href);
  }

  function hashtags(title = '') {
    const set = new Set();
    const re = /#[^\s#【】\[\]（）()｜|/／]{2,40}/g;
    for (const m of String(title).matchAll(re)) {
      set.add(m[0].toLowerCase());
    }
    return set;
  }

  function sharedHashtags(a = '', b = '') {
    const A = hashtags(a), B = hashtags(b);
    return [...A].filter(x => B.has(x));
  }

  function mentionIds(video) {
    const arr = Array.isArray(video?.mentions) ? video.mentions : [];
    return new Set(arr.map(x => x?.id || x?.channel?.id).filter(Boolean));
  }

  // A named server is a shared session even when different roles have
  // completely different titles. buildMatches checks real-time overlap first.
  function povServer(v) {
    const key = String((v?.title || '') + ' ' + (v?.topic_id || ''))
      .normalize('NFKC').toLowerCase().replace(/[\s_・:：#-]+/g,'');
    if (/vcr(?:gta)?(?:story|ストーリー)|vcrgta|vcrグラセフ/.test(key)) return 'VCR GTA / STORY';
    if (/にじ(?:さんじ)?gta|nijisanjigta|nijigta/.test(key)) return 'にじGTA';
    if (/newtown|ニュータウン/.test(key)) return 'NEWTOWN';
    if (/madtown|マッドタウン/.test(key)) return 'MADTOWN';
    if (/ストグラ|ストリートグラフィティ/.test(key)) return 'ストグラ';
    if (/vcrrust/.test(key)) return 'VCR RUST';
    if (/vcr(?:minecraft|マイクラ|mc)/.test(key)) return 'VCR Minecraft';
    if (/vcrark/.test(key)) return 'VCR ARK';
    return '';
  }

  function relationInfo(source, candidate, sim, event) {
    const srcChannel = channelId(source);
    const candChannel = channelId(candidate);
    const srcMentions = mentionIds(source);
    const candMentions = mentionIds(candidate);
    const directMention = !!((candChannel && srcMentions.has(candChannel)) ||
      (srcChannel && candMentions.has(srcChannel)));
    const sourceGame = researchGameFromText(source?.title || '', source?.topic_id || '');
    const candidateGame = researchGameFromText(candidate?.title || '', candidate?.topic_id || '');
    const gameCompatible = !(sourceGame && candidateGame &&
      normalizeResearchText(sourceGame) !== normalizeResearchText(candidateGame));
    const sameTopic = !!(source?.topic_id && candidate?.topic_id &&
      source.topic_id === candidate.topic_id);
    const tags = sharedHashtags(source?.title || '', candidate?.title || '');
    const specificTags = tags.filter(tag =>
      !/^#?(?:nijisanji|にじさんじ|vtuber|vcr(?:gta|rust|ark|mc)?|スト鯖|apex|valorant|gta|rust|ark|crcup|crカップ|v最協|v最|ゲーム実況)$/i.test(tag));
    const boring = /^(?:vcr|gta|rust|ark|apex|valorant|minecraft|配信|実況|初見|本日|今日|昨日|明日|コラボ|ゲーム|最終日|初日|練習|スクリム|大会|本番|にじさんじ|nijisanji|vtuber|new|town|lol|live|stream|day\d*|#?\d+)$/i;
    const srcTokens = tokenize(source?.title || '');
    const distinctive = [...tokenize(candidate?.title || '')].filter(t =>
      t.length >= 4 && srcTokens.has(t) && !boring.test(t));
    // A shared broad event like VCR RUST can last days; it is never sufficient.
    const wellMatchedEvent = !!(event && sameTopic && sim >= 0.65 && distinctive.length);
    const wellMatchedTag = !!(specificTags.length && sameTopic && sim >= 0.5 && distinctive.length);
    const sameGame = !!(sourceGame && candidateGame && gameCompatible &&
      normalizeResearchText(sourceGame) === normalizeResearchText(candidateGame));
    const server = povServer(source), otherServer = povServer(candidate);
    const sharedServer = server && server === otherServer;
    const differentServer = !!(server && otherServer && !sharedServer);
    const related = !differentServer && !!(sharedServer || (gameCompatible && (directMention || wellMatchedEvent || wellMatchedTag)));
    const reasons = sharedServer ? ['同じサーバー ' + server] : [];
    if (related && directMention) reasons.push('相互の参加者情報');
    if (related && wellMatchedEvent) reasons.push('同イベント＋特徴的なタイトル');
    if (related && wellMatchedTag) reasons.push(`固有タグ ${specificTags[0]}`);
    return { related, sameGame, reasons, directMention, tags:specificTags, sameTopic, differentServer };
  }

  function updateInlineButtonLabels(videoId) {
    const sec = Number(state.syncPoints?.[videoId]);
    const has = Number.isFinite(sec);
    $$(`.npf-inline-btn[data-video-id="${CSS.escape(videoId)}"]`).forEach(btn => {
      btn.textContent = has ? `👥 他視点 · ${formatClock(sec)}` : '👥 他視点';
      btn.title = has
        ? `${formatClock(sec)} の実時刻に合わせて別視点を探す`
        : '同時間帯のにじさんじ別視点を探す';
    });
  }

  function updateTimestampSelection(videoId) {
    const selected = Number(state.syncPoints?.[videoId]);
    const hasSelected = Number.isFinite(selected);

    $$('a[data-npf-sync-sec]').forEach(a => {
      const sec = Number(a.dataset.npfSyncSec);
      a.classList.toggle('npf-sync-ts-selected', hasSelected && sec === selected);
      if (hasSelected && sec === selected) {
        a.setAttribute('aria-current', 'true');
        a.title = `${formatClock(sec)} を同期位置に選択中（タップで再生を確認）`;
      } else {
        a.removeAttribute('aria-current');
        a.title = `${formatClock(sec)} を別視点の同期位置にして再生するか確認`; 
      }
    });
  }

  function askOpenSyncedYoutube(videoId, sec) {
    let overlay = $('#npf-ts-confirm');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'npf-ts-confirm';
      overlay.hidden = true;
      overlay.innerHTML = `
        <div class="npf-ts-dialog" role="dialog" aria-modal="true" aria-labelledby="npf-ts-title">
          <div id="npf-ts-title" style="font-size:16px;font-weight:850">⏱ 同期位置を設定しました</div>
          <p id="npf-ts-description" style="line-height:1.6;font-size:13px;margin:12px 0 0"></p>
          <div class="npf-ts-actions">
            <button id="npf-ts-only" type="button">同期だけする</button>
            <a id="npf-ts-open" href="https://www.youtube.com/">YouTubeで開く ↗</a>
          </div>
          <div style="color:#aebdd1;font-size:11px;line-height:1.5;margin-top:12px">アプリが開かない場合はYouTubeのWeb版が開きます。</div>
        </div>`;
      (document.body || document.documentElement).appendChild(overlay);
      $('#npf-ts-only', overlay).addEventListener('click', () => { overlay.hidden = true; });
      overlay.addEventListener('click', e => { if (e.target === overlay) overlay.hidden = true; });
      // 実リンクをユーザーが直接タップすることでiOSのUniversal Linksに任せる。
      $('#npf-ts-open', overlay).addEventListener('click', () => { overlay.hidden = true; });
    }
    $('#npf-ts-description', overlay).textContent = `${formatClock(sec)} を保存しました。この時刻から動画を再生しますか？`;
    $('#npf-ts-open', overlay).href = youtubeUrl(videoId, sec);

    // YouTubeはURLのt=へ一度移動した後、視聴履歴の「前回の続き」を遅れて適用することがある。
    // 遷移前にGM領域へ受け渡しを保存し、YouTube側ヘルパーが数秒だけ指定時刻を優先する。
    void gmSet(KEY_YT_SEEK_HANDOFF, {
      videoId: String(videoId || ''),
      seconds: Math.max(0, Math.floor(Number(sec) || 0)),
      createdAt: Date.now(),
    }).catch(err => console.debug('[NRH][timestamp handoff save]', err?.message || err));

    overlay.hidden = false;
    $('#npf-ts-only', overlay)?.focus({ preventScroll: true });
  }

  function bindCommentTimestamps() {
    const videoId = currentCommentVideoId();
    if (!videoId) return;

    // Bind ONLY comment2434's own timestamp column. Never bind links in the OR
    // merger's viewer, other extensions, menus, or copied result cards. Otherwise
    // the handler hijacks OR timestamps and opens the BACKGROUND page's video ID.
    $$('.col-md-1 a[href], .col-2 a[href]').forEach(a => {
      if (a.closest('#niji-or-root, #niji-or-trigger, #niji-or-boot-check, #npf-research-panel, #npf-yt-panel')) return;
      if (!a.closest('.col-md-1, .col-2')) return;
      if (a.dataset.npfSyncBound === '1') return;
      const sec = parseClockText(a.textContent || '');
      if (!Number.isFinite(sec)) return;

      a.dataset.npfSyncBound = '1';
      a.dataset.npfSyncSec = String(sec);
      a.classList.add('npf-sync-ts-bound');

      a.addEventListener('click', (e) => {
        // PCでCtrl/Cmd/Shift/Altクリックした時は元リンクの動作を残す。
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;

        // 通常タップでは同期位置を保存して再生確認を表示。長押し・修飾クリックは元リンクのまま。
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();

        state.syncPoints[videoId] = sec;
        void gmSet(KEY_SYNC, state.syncPoints);
        updateInlineButtonLabels(videoId);
        updateTimestampSelection(videoId);
        askOpenSyncedYoutube(videoId, sec);
      }, { capture: true });
    });

    updateInlineButtonLabels(videoId);
    updateTimestampSelection(videoId);
  }

  const EVENT_GROUPS = [
    ['VCR GTA', ['vcr gta', 'vcrgta', '#vcrgta']],
    ['にじGTA', ['にじgta', 'にじさんじgta']],
    ['MADTOWN', ['madtown', 'mad town']],
    ['VCR RUST', ['vcr rust', 'vcrrust']],
    ['VCR Minecraft', ['vcr minecraft', 'vcrマイクラ', 'vcr mc']],
    ['VCR ARK', ['vcr ark', 'vcrark']],
    ['ストグラ', ['ストグラ']],
    ['V最協', ['v最', 'v最協']],
    ['CR Cup', ['cr cup', 'crカップ', 'crcup']],
  ];

  function detectedEvents(title = '') {
    const s = title.toLowerCase();
    return EVENT_GROUPS
      .filter(([, aliases]) => aliases.some(a => s.includes(a.toLowerCase())))
      .map(([name]) => name);
  }

  function sameEvent(a = '', b = '') {
    const A = detectedEvents(a);
    const B = detectedEvents(b);
    return A.some(x => B.includes(x));
  }

  function isFavorite(v) {
    const id = channelId(v);
    return !!id && state.favorites.some(f => f.id === id);
  }

  function isLiverFavoriteVideo(v) {
    const candidate = normalizeCollaboratorName(collaboratorDisplayName(channelName(v) || ''));
    if (!candidate) return false;
    return (state.liverFavorites || []).some(f => {
      const key = normalizeCollaboratorName(collaboratorDisplayName(f?.name || ''));
      return !!key && key === candidate;
    });
  }

  function isPovPriorityFavorite(v) {
    return !!v?._npfFavoriteTarget || isFavorite(v) || isLiverFavoriteVideo(v);
  }

  const youtubePovDiagnostics = {
    sourceId: '',
    syncOffset: null,
    rows: [],
    favoriteSources: [],
  };

  function resetYoutubePovDiagnostics(source, syncOffset) {
    youtubePovDiagnostics.sourceId = String(source?.id || '');
    youtubePovDiagnostics.syncOffset = Number.isFinite(Number(syncOffset)) ? Number(syncOffset) : null;
    youtubePovDiagnostics.rows = [];
    youtubePovDiagnostics.favoriteSources = [
      ...(state.favorites || []).map(x => ({kind:'チャンネルお気に入り',name:String(x?.name || ''),id:String(x?.id || '')})),
      ...(state.liverFavorites || []).map(x => ({kind:'ライバーお気に入り',name:String(x?.name || ''),id:String(x?.value || '')})),
    ];
  }

  function pushYoutubePovDiagnostic(row) {
    if (!row || youtubePovDiagnostics.sourceId !== currentYoutubeVideoId()) return;
    youtubePovDiagnostics.rows.push(row);
    if (youtubePovDiagnostics.rows.length > 100) youtubePovDiagnostics.rows.splice(0, youtubePovDiagnostics.rows.length - 100);
    renderYoutubePovDiagnostics();
  }

  function youtubePovDiagnosticText() {
    const lines = [
      'Niji Research Helper POV診断 v' + VERSION,
      'source=' + youtubePovDiagnostics.sourceId,
      'sync=' + (youtubePovDiagnostics.syncOffset == null ? 'none' : formatClock(youtubePovDiagnostics.syncOffset)),
      '',
      '【お気に入り】',
      ...(youtubePovDiagnostics.favoriteSources.length
        ? youtubePovDiagnostics.favoriteSources.map(x => `${x.kind}: ${x.name || '(名前なし)'} / ${x.id || 'ID未解決'}`)
        : ['なし']),
      '',
      '【検索診断】',
      ...(youtubePovDiagnostics.rows.length
        ? youtubePovDiagnostics.rows.map(row => [
            row.name || row.channelId || '不明',
            row.channelId ? 'ID=' + row.channelId : '',
            row.queryStatus || '',
            row.videoId ? 'video=' + row.videoId : '',
            row.title ? 'title=' + row.title : '',
            row.timeStatus || '',
            row.gameStatus || '',
            row.relatedStatus || '',
            row.bucket || '',
          ].filter(Boolean).join(' | '))
        : ['まだ診断結果なし']),
    ];
    return lines.join('\n');
  }

  function renderYoutubePovDiagnostics() {
    const area = $('#npf-yt-results');
    if (!area || youtubePovDiagnostics.sourceId !== currentYoutubeVideoId()) return;
    area.querySelector('.npf-yt-pov-diagnostics')?.remove();

    const box = document.createElement('details');
    box.className = 'npf-yt-pov-diagnostics';
    box.style.cssText = 'margin-top:12px;padding:9px;border:1px dashed rgba(150,160,190,.45);border-radius:10px;font-size:11px;line-height:1.5;';

    const summary = document.createElement('summary');
    summary.textContent = '🔧 POV診断';
    summary.style.cssText = 'cursor:pointer;font-weight:800;';
    box.appendChild(summary);

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'npf-yt-btn';
    copy.textContent = '📋 診断をコピー';
    copy.style.cssText = 'margin:8px 0;';
    copy.addEventListener('click', async e => {
      e.preventDefault();
      e.stopPropagation();
      const ok = await copyText(youtubePovDiagnosticText());
      toast(ok ? 'POV診断をコピーしました' : 'POV診断のコピーに失敗しました');
    });
    box.appendChild(copy);

    const fav = document.createElement('div');
    fav.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;opacity:.88;';
    fav.textContent = youtubePovDiagnostics.favoriteSources.length
      ? youtubePovDiagnostics.favoriteSources.map(x => `${x.kind}: ${x.name || '(名前なし)'} / ${x.id || 'ID未解決'}`).join('\n')
      : 'お気に入り登録なし';
    box.appendChild(fav);

    const rows = document.createElement('div');
    rows.style.cssText = 'margin-top:8px;display:flex;flex-direction:column;gap:6px;';
    for (const row of youtubePovDiagnostics.rows.slice(-30)) {
      const div = document.createElement('div');
      div.style.cssText = 'padding:6px 7px;border-radius:7px;background:rgba(127,127,127,.08);white-space:pre-wrap;overflow-wrap:anywhere;';
      div.textContent = [
        row.name || row.channelId || '不明',
        row.channelId ? 'ID ' + row.channelId : '',
        row.queryStatus || '',
        row.videoId ? '動画 ' + row.videoId : '',
        row.timeStatus || '',
        row.gameStatus || '',
        row.relatedStatus || '',
        row.bucket || '',
      ].filter(Boolean).join(' ｜ ');
      rows.appendChild(div);
    }
    box.appendChild(rows);
    area.appendChild(box);
  }

  async function resolvePovFavoriteChannelIds(sourceChannel = '', onResolved = null) {
    const ids = new Set();
    const unresolved = new Map();
    const resolvedNames = new Map();

    const addId = (id, name, via) => {
      id = String(id || '');
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(id) || id === sourceChannel) return;
      ids.add(id);
      if (name) resolvedNames.set(id, String(name));
      if (typeof onResolved === 'function') onResolved({id,name:String(name || ''),via});
    };

    for (const fav of state.favorites || []) {
      const id = String(fav?.id || '');
      if (/^UC[A-Za-z0-9_-]{22}$/.test(id)) addId(id, fav?.name, 'チャンネルお気に入り');
    }

    for (const fav of state.liverFavorites || []) {
      const rawValue = String(fav?.value || '');
      const display = collaboratorDisplayName(fav?.name || '');
      if (/^UC[A-Za-z0-9_-]{22}$/.test(rawValue) && rawValue !== sourceChannel) {
        addId(rawValue, display, 'ライバーお気に入り値');
        continue;
      }
      const key = normalizeCollaboratorName(display);
      if (key) unresolved.set(key, display);
    }

    // Existing channel favorites often already contain the same liver under a
    // decorated YouTube channel name. Reuse those IDs before any network lookup.
    for (const fav of state.favorites || []) {
      const key = normalizeCollaboratorName(collaboratorDisplayName(fav?.name || ''));
      const id = String(fav?.id || '');
      if (key && unresolved.has(key) && /^UC[A-Za-z0-9_-]{22}$/.test(id)) {
        addId(id, unresolved.get(key), '既存お気に入りチャンネル');
        unresolved.delete(key);
      }
    }

    // Reuse locally accumulated channel metadata first.
    if (nrhDbEnabled() && unresolved.size) {
      for (const [key] of [...unresolved]) {
        try {
          const cached = await nrhDbGetByIndex('channels', 'normalizedName', key);
          const id = String(cached?.id || '');
          if (/^UC[A-Za-z0-9_-]{22}$/.test(id)) {
            addId(id, unresolved.get(key), 'ローカルDB');
            unresolved.delete(key);
          }
        } catch {}
      }
    }

    // Resolve all remaining favorite-liver names with a single paged pass over
    // Nijisanji channels instead of one full scan per favorite.
    if (state.apiKey && unresolved.size) {
      for (let offset = 0, page = 0; page < 12 && unresolved.size; page++, offset += 50) {
        let arr = [];
        try {
          arr = await apiGet('/channels?type=vtuber&org=Nijisanji&limit=50&offset=' + offset);
        } catch (e) {
          console.debug('[NRH POV favorite liver resolve]', String(e?.message || e));
          break;
        }
        if (!Array.isArray(arr) || !arr.length) break;
        for (const ch of arr) {
          const id = String(ch?.id || '');
          if (!/^UC[A-Za-z0-9_-]{22}$/.test(id)) continue;
          const keys = [ch?.name, ch?.english_name]
            .map(x => normalizeCollaboratorName(collaboratorDisplayName(x || '')))
            .filter(Boolean);
          const matched = keys.find(k => unresolved.has(k));
          if (!matched) continue;
          addId(id, unresolved.get(matched), 'Holodex名簿');
          unresolved.delete(matched);
          try { void nrhDbSaveChannel(ch); } catch {}
        }
        if (arr.length < 50) break;
      }
    }

    for (const [, name] of unresolved) {
      pushYoutubePovDiagnostic({
        name,
        queryStatus:'お気に入りID未解決',
        relatedStatus:'チャンネル検索できず',
      });
    }
    return [...ids].map(id => ({id,name:resolvedNames.get(id) || ''}));
  }

  // ---------- UI shell ----------
  function createShell() {
    const onYouTube = /(^|\.)youtube\.com$/i.test(location.hostname);

    // YouTube は Trusted Types が有効なため、innerHTML を使う既存シートは生成しない。
    // YouTube 用 UI はすべて DOM API だけで作る。
    if (onYouTube) {
      if ($('#npf-fab')) return;

      // Mobile YouTube: a summary within a zero-sized details may be clipped by WebKit.
      // Use a standalone floating button, independently of YouTube's changing body tree.
      if (isMobileYoutubeUi()) {
        const fab = document.createElement('button');
        fab.id = 'npf-fab';
        fab.className = 'npf-mobile-fab';
        fab.type = 'button';
        fab.textContent = 'NIJI';
        fab.title = 'Niji Research Helper を開く';
        fab.setAttribute('aria-label', 'Niji Research Helper を開く');
        fab.setAttribute('aria-expanded', 'false');
        const critical = {
          position: 'fixed', right: '14px', bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
          width: '56px', height: '56px', display: 'flex', visibility: 'visible', opacity: '1',
          'pointer-events': 'auto', 'align-items': 'center', 'justify-content': 'center',
          'z-index': '2147483647', 'border-radius': '999px', border: '0',
          background: '#5f70ec', color: '#fff', 'font-size': '13px', 'font-weight': '800',
          'box-shadow': '0 5px 20px rgba(0,0,0,.45)', 'touch-action': 'manipulation',
        };
        for (const [key, value] of Object.entries(critical)) fab.style.setProperty(key, value, 'important');
        fab.addEventListener('click', toggleYoutubePanel);
        document.documentElement.appendChild(fab);
        return;
      }

      const widget = document.createElement('details');
      widget.id = 'npf-yt-widget';

      const fab = document.createElement('summary');
      fab.id = 'npf-fab';
      fab.textContent = 'NIJI';
      fab.title = 'Niji Research Helper を開く';

      widget.appendChild(fab);
      (document.body || document.documentElement).appendChild(widget);

      widget.addEventListener('toggle', () => {
        syncYoutubePanelVisibility();
        if (widget.open) setTimeout(updateYoutubePanel, 0);
      });
      return;
    }

    if ($('#npf-fab')) return;

    const fab = document.createElement('button');
    fab.id = 'npf-fab';
    fab.type = 'button';
    fab.classList.add('npf-comment-fab');
    fab.textContent = '👥 視点検索';
    fab.title = 'URL・同期位置から別視点を探す';
    fab.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openCommentPovHome();
    });
    (document.body || document.documentElement).appendChild(fab);

    const backdrop = document.createElement('div');
    backdrop.id = 'npf-sheet-backdrop';
    backdrop.innerHTML = `
      <section id="npf-sheet" role="dialog" aria-modal="true">
        <header class="npf-head">
          <div>
            <div class="npf-title">Niji POV Helper</div>
            <div class="npf-sub">v${VERSION}</div>
          </div>
          <button class="npf-x" type="button" aria-label="閉じる">✕</button>
        </header>
        <div class="npf-body"></div>
      </section>
    `;
    (document.body || document.documentElement).appendChild(backdrop);

    $('.npf-x', backdrop).addEventListener('click', closeSheet);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeSheet();
    });

    state.sheet = backdrop;
  }

  function openSheet(html) {
    createShell();
    $('.npf-body', state.sheet).innerHTML = html;
    state.sheet.classList.add('npf-open');
    document.documentElement.style.overflow = 'hidden';
  }

  function closeSheet() {
    if (!state.sheet) return;
    state.sheet.classList.remove('npf-open');
    document.documentElement.style.overflow = '';
  }

  // Desktop YouTube panel: resize from a clearly labelled header grip. Dragging
  // left expands the right-anchored panel; tapping cycles accessible presets.
  // This UI-only preference is local to the YouTube origin; DB/schema unchanged.
  function installYoutubePanelResize(panel, head, closeBtn) {
    if (isMobileYoutubeUi() || head.querySelector('#npf-yt-resize')) return;
    const key = 'npf_yt_panel_width_v1';
    const presets = [440, 620, 820, 1000];
    function applyWidth(raw, remember = false) {
      const max = Math.max(220, Math.min(1000, window.innerWidth - 32));
      const min = Math.min(320, max);
      const requested = Number(raw);
      const width = Math.round(Math.max(min, Math.min(max,
        Number.isFinite(requested) && requested > 0 ? requested : 540)));
      panel.style.setProperty('width', width + 'px', 'important');
      if (remember) {
        try { localStorage.setItem(key, String(width)); } catch (e) {
          console.debug('[NRH][panel width] save unavailable', e);
        }
      }
      return width;
    }
    let saved = 540;
    try { saved = Number(localStorage.getItem(key)) || 540; } catch {}
    applyWidth(saved);
    const grip = document.createElement('button');
    grip.id = 'npf-yt-resize'; grip.type = 'button';
    grip.textContent = '↔ 幅調整';
    grip.title = '左右にドラッグして幅変更／クリックで幅を切替';
    grip.setAttribute('aria-label', grip.title);
    head.insertBefore(grip, closeBtn);
    let drag = null, lastDragAt = 0;
    grip.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      drag = { x:e.clientX, width:panel.getBoundingClientRect().width, moved:false };
      try { grip.setPointerCapture(e.pointerId); } catch {}
    });
    grip.addEventListener('pointermove', e => {
      if (!drag) return;
      const delta = drag.x - e.clientX;
      if (Math.abs(delta) > 4) drag.moved = true;
      if (!drag.moved) return;
      e.preventDefault();
      applyWidth(drag.width + delta);
    });
    const finish = () => {
      if (!drag) return;
      if (drag.moved) {
        lastDragAt = Date.now();
        applyWidth(panel.getBoundingClientRect().width, true);
      }
      drag = null;
    };
    grip.addEventListener('pointerup', finish);
    grip.addEventListener('pointercancel', finish);
    grip.addEventListener('click', () => {
      if (Date.now() - lastDragAt < 450) return;
      const current = panel.getBoundingClientRect().width;
      applyWidth(presets.find(size => size > current + 24) || presets[0], true);
    });
    window.addEventListener('resize', () => {
      if (panel.isConnected) applyWidth(panel.getBoundingClientRect().width);
    }, { passive:true });
  }

  // ---------- comment2434: URL + timestamp POV launcher ----------
  // 保存済み同期位置を利用する。新しいキーやDBは作成しない。
  function openCommentPovHome() {
    const pageId = currentCommentVideoId();
    const saved = pageId ? state.syncPoints?.[pageId] : null;
    const selected = Number.isFinite(Number(saved)) && saved !== null && saved !== undefined
      ? formatClock(Number(saved)) : '';
    openSheet(`
      <div class="npf-source">
        <div class="npf-source-title">👥 視点検索・同期</div>
        <p class="npf-pov-intro">元動画のURLを貼り付けるか、コメント検索の動画ページで時刻を選ぶと、その瞬間の別視点を探せます。</p>
        <label class="npf-label" for="npf-pov-url">元アーカイブのYouTube URL / 動画ID</label>
        <input id="npf-pov-url" class="npf-input" type="text" inputmode="url" spellcheck="false"
          value="${pageId ? escapeHtml(youtubeUrl(pageId)) : ''}"
          placeholder="https://www.youtube.com/watch?v=...">
        <label class="npf-label" for="npf-pov-time" style="display:block;margin-top:12px">
          同期位置（任意）</label>
        <input id="npf-pov-time" class="npf-input" type="text" inputmode="text"
          value="${escapeHtml(selected)}" placeholder="例：2:35:18 / 45:10">
        <div class="npf-meta">空欄なら、その動画の保存済み同期位置を使います。未保存なら配信時間の重なりで探します。</div>
        <div id="npf-pov-error" class="npf-pov-error" role="status"></div>
        <div class="npf-toolbar">
          <button class="npf-primary" id="npf-pov-search" type="button">👥 この動画の他視点を探す</button>
          <button class="npf-ghost" id="npf-pov-settings" type="button">⚙ 設定・APIキー</button>
        </div>
      </div>`);
    const urlInput = $('#npf-pov-url', state.sheet);
    const timeInput = $('#npf-pov-time', state.sheet);
    const error = $('#npf-pov-error', state.sheet);
    const button = $('#npf-pov-search', state.sheet);
    // 別動画のURLに差し替えた際、前の動画の時刻を誤って使わない。
    urlInput?.addEventListener('input', () => {
      const nextId = parsePovInputVideoId(urlInput.value);
      const linkedTime = parsePovUrlTimestamp(urlInput.value);
      // 手入力の時刻は尊重。既定値／空欄ならURL内のt=も読み取る。
      if (timeInput && (timeInput.value === selected || !timeInput.value.trim())) {
        if (Number.isFinite(linkedTime)) timeInput.value = formatClock(linkedTime);
        else if (nextId !== pageId) timeInput.value = '';
      }
    });
    const run = async () => {
      const id = parsePovInputVideoId(urlInput.value);
      if (!id) { error.textContent = '有効なYouTube URL、コメント検索URL、または11文字の動画IDを入力してください。'; return; }
      const typed = timeInput.value.trim();
      const sec = typed ? parseClockText(typed) : null;
      if (typed && !Number.isFinite(sec)) {
        error.textContent = '同期位置は 2:35:18 または 45:10 のように入力してください。';
        return;
      }
      error.textContent = '';
      if (typed) {
        state.syncPoints[id] = sec;
        await gmSet(KEY_SYNC, state.syncPoints);
        updateInlineButtonLabels(id);
        if (id === currentCommentVideoId()) updateTimestampSelection(id);
      }
      // 既存のHolodex/候補表示処理へ接続する。本文検索や新しいスクレイピングはしない。
      await showOtherPOVs(id);
    };
    button?.addEventListener('click', () => void run());
    urlInput?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); void run(); } });
    timeInput?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); void run(); } });
    $('#npf-pov-settings', state.sheet)?.addEventListener('click', () => void openSettings());
  }

  function parsePovUrlTimestamp(raw) {
    try {
      const url = new URL(String(raw || '').trim());
      const host = url.hostname.toLowerCase();
      if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) return null;
      const token = String(url.searchParams.get('t') || url.searchParams.get('start') || '').trim().toLowerCase();
      if (!token) return null;
      if (/^\d+$/.test(token)) return Number(token);
      if (/^\d+s$/.test(token)) return Number(token.slice(0, -1));
      if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(token)) return parseClockText(token);
      const m = token.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
      return m && m[0] && m[0] !== '' ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : null;
    } catch { return null; }
  }

  function parsePovInputVideoId(value) {
    const input = String(value || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;
    // 不正な文字列内の動画IDを誤検出しないため、既知のURL形式だけを受け付ける。
    try {
      const url = new URL(input);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      const host = url.hostname.toLowerCase();
      if (host !== 'youtube.com' && host !== 'www.youtube.com' && host !== 'm.youtube.com'
          && host !== 'youtu.be' && host !== 'comment2434.com' && host !== 'www.comment2434.com') return null;
      const id = parseVideoIdFromUrl(url.href);
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    } catch { return null; }
  }

  async function openSettings() {
    const favRows = state.favorites.length
      ? state.favorites.map(f => `
          <div class="npf-fav-row" data-fav-id="${escapeHtml(f.id)}">
            <span>★ ${escapeHtml(f.name || f.id)}</span>
            <button class="npf-ghost npf-remove-fav" type="button" data-id="${escapeHtml(f.id)}">削除</button>
          </div>`).join('')
      : `<div class="npf-empty">お気に入りはまだありません。<br>別視点一覧の「☆」から登録できます。</div>`;

    openSheet(`
      <div class="npf-settings">
        <label class="npf-label">
          Holodex APIキー
          <input id="npf-api-key" class="npf-input" type="password" value="${escapeHtml(state.apiKey)}" placeholder="Holodex API key">
        </label>

        <label class="npf-check">
          <input id="npf-favorite-first" type="checkbox" ${state.settings.favoriteFirst ? 'checked' : ''}>
          お気に入りチャンネルを常に上へ
        </label>

        <label class="npf-check">
          <input id="npf-event-first" type="checkbox" ${state.settings.eventFirst ? 'checked' : ''}>
          同イベントっぽい視点を優先
        </label>

        <label class="npf-label">
          検索する前後幅
          <select id="npf-window" class="npf-select">
            ${[12,24,36,48].map(h => `<option value="${h}" ${Number(state.settings.searchWindowHours)===h?'selected':''}>±${h}時間</option>`).join('')}
          </select>
        </label>

        <button id="npf-save-settings" class="npf-primary" type="button">保存</button>

        <div>
          <div class="npf-label" style="margin-bottom:7px">お気に入り</div>
          <div class="npf-fav-list">${favRows}</div>
        </div>

        <div class="npf-source">
          <div class="npf-meta">
            このスクリプトは comment2434 の検索結果ページ自体をスクレイピングして外部保存しません。
            画面上からYouTube動画IDを読み、別視点検索だけHolodex APIへ問い合わせます。
          </div>
        </div>
      </div>
    `);

    $('#npf-save-settings', state.sheet).addEventListener('click', async () => {
      state.apiKey = $('#npf-api-key', state.sheet).value.trim();
      state.settings.favoriteFirst = $('#npf-favorite-first', state.sheet).checked;
      state.settings.eventFirst = $('#npf-event-first', state.sheet).checked;
      state.settings.searchWindowHours = Number($('#npf-window', state.sheet).value || 24);

      await gmSet(KEY_API, state.apiKey);
      await gmSet(KEY_SETTINGS, state.settings);
      toast('設定を保存しました');
      closeSheet();
    });

    $$('.npf-remove-fav', state.sheet).forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!assertFavoriteStorageReadable()) return;
        const id = btn.dataset.id;
        const nextFavorites = state.favorites.filter(f => f.id !== id);
        await persistFavorites(nextFavorites);
        injectChannelFavorites(true);
        openSettings();
      });
    });
  }


  // ---------- comment2434 channel favorites ----------
  function normalizedName(s = '') {
    return String(s).replace(/\s+/g, '').toLowerCase();
  }

  function findChannelSelect() {
    const selects = $$('select');
    if (!selects.length) return null;

    // まずラベルや周辺テキストで「チャンネル名」を特定。
    // 「対象外チャンネル名」は除外する。
    let best = null;
    let bestScore = -999;

    for (const sel of selects) {
      let score = 0;
      const idName = `${sel.id || ''} ${sel.name || ''}`.toLowerCase();
      if (idName.includes('channel')) score += 2;

      const labels = [];
      if (sel.id) {
        const label = document.querySelector(`label[for="${CSS.escape(sel.id)}"]`);
        if (label) labels.push(label.textContent || '');
      }

      let p = sel.parentElement;
      for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
        labels.push((p.textContent || '').slice(0, 250));
      }
      const around = labels.join(' ');

      if (around.includes('チャンネル名')) score += 8;
      if (around.includes('対象外チャンネル名')) score -= 12;

      // お気に入り名が選択肢に存在するならチャンネル欄らしさを加点
      const optionNames = [...sel.options].map(o => normalizedName(o.textContent || ''));
      for (const fav of state.favorites) {
        if (optionNames.includes(normalizedName(fav.name || ''))) {
          score += 2;
          break;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        best = sel;
      }
    }

    return bestScore >= 4 ? best : null;
  }

  function findOptionForFavorite(select, fav) {
    if (!select || !fav) return null;
    const favName = normalizedName(fav.name || '');
    const favId = String(fav.id || '');

    // valueがYouTubeチャンネルIDなら最優先
    let opt = [...select.options].find(o => favId && String(o.value) === favId);
    if (opt) return opt;

    // 次に表示名の完全一致
    opt = [...select.options].find(o => normalizedName(o.textContent || '') === favName);
    if (opt) return opt;

    // 表記ゆれ対策として部分一致（長さ3文字以上）
    if (favName.length >= 3) {
      opt = [...select.options].find(o => {
        const n = normalizedName(o.textContent || '');
        return n.includes(favName) || favName.includes(n);
      });
    }
    return opt || null;
  }

  function notifySelectChanged(select) {
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));

    // Select2系が使われている場合、jQueryのchangeも投げる
    try {
      const jq = window.jQuery;
      if (jq) jq(select).trigger('change');
    } catch {}
  }

  function favoriteFromOption(option) {
    if (!option) return null;
    const value = String(option.value || '');
    return {
      id: value || `name:${normalizedName(option.textContent || '')}`,
      name: String(option.textContent || '').trim(),
    };
  }

  async function addSelectedChannelsToFavorites(select) {
    if (!select || !assertFavoriteStorageReadable()) return;
    const selected = [...select.selectedOptions].filter(o => o.value !== '');
    if (!selected.length) {
      toast('先に「チャンネル名」で登録したいチャンネルを選んでください');
      return;
    }

    let added = 0;
    const nextFavorites = state.favorites.map(f => ({...f}));
    for (const option of selected) {
      const fav = favoriteFromOption(option);
      if (!fav?.name) continue;

      const exists = nextFavorites.some(f =>
        (fav.id && f.id === fav.id) ||
        normalizedName(f.name || '') === normalizedName(fav.name)
      );
      if (!exists) {
        nextFavorites.push(fav);
        added++;
      }
    }

    await persistFavorites(nextFavorites);
    injectChannelFavorites(true);
    toast(added ? `${added}チャンネルをお気に入りに追加しました` : '選択中のチャンネルは登録済みです');
  }

  function channelFavoriteMountTarget(select) {
    if (!select) return null;

    // Select2などで元selectが非表示の場合は、描画コンテナの前に置く
    const next = select.nextElementSibling;
    if (next && (
      next.classList.contains('select2') ||
      next.classList.contains('select2-container') ||
      next.matches?.('[class*="select2"]')
    )) {
      return next;
    }
    return select;
  }

  function injectChannelFavorites(force = false) {
    const select = findChannelSelect();
    if (!select) return;

    const target = channelFavoriteMountTarget(select);
    if (!target?.parentNode) return;

    let box = document.querySelector('.npf-channel-favs');
    if (box && !force && box.dataset.forSelect === (select.id || select.name || 'channel')) {
      // 選択状態だけ更新
      $$('.npf-channel-chip', box).forEach(btn => {
        const fav = state.favorites.find(f => String(f.id) === btn.dataset.favId);
        const opt = findOptionForFavorite(select, fav);
        btn.classList.toggle('selected', !!opt?.selected);
      });
      const saveStatus=$('.npf-channel-save-status',box);
      if(saveStatus) saveStatus.textContent=state.favoriteStorageStatus || `💾 ${state.favorites.length}件保存済み`;
      return;
    }

    if (box) box.remove();

    box = document.createElement('div');
    box.className = 'npf-channel-favs';
    box.dataset.forSelect = select.id || select.name || 'channel';

    // 保存済みのお気に入りは、サイト側のselect候補がまだ読み込まれていなくても
    // 消えたように見せない。現在の選択肢に一致しないものは一時的に無効表示する。
    const favoriteRows = state.favorites
      .filter(fav => fav && (fav.id || fav.name))
      .map(fav => ({ fav, option: findOptionForFavorite(select, fav) }));
    const unresolvedCount = favoriteRows.filter(x => !x.option).length;

    box.innerHTML = `
      <div class="npf-channel-favs-head">
        <div class="npf-channel-favs-title">★ お気に入りチャンネル</div>
        <button type="button" class="npf-channel-fav-add">☆ 選択中を登録</button>
        <button type="button" class="npf-channel-fav-refresh">☁️ 再読込</button>
      </div>
      <div class="npf-channel-save-status">${escapeHtml(state.favoriteStorageStatus || (state.favoriteStorageReadable ? `💾 ローカルキャッシュ ${state.favorites.length}件` : '⚠️ 保存状態を確認できません'))}</div>
      <div class="npf-channel-favs-list">
        ${favoriteRows.length
          ? favoriteRows.map(({ fav, option }) => `
              <button
                type="button"
                class="npf-channel-chip ${option?.selected ? 'selected' : ''} ${option ? '' : 'unavailable'}"
                data-fav-id="${escapeHtml(String(fav.id || ''))}"
                ${option ? '' : 'disabled'}
                title="${option ? 'このチャンネルを選択' : '保存済み。現在のチャンネル候補にはまだ読み込まれていません'}"
              >${escapeHtml(fav.name || option?.textContent || fav.id || '')}${option ? '' : '（候補未読込）'}</button>
            `).join('')
          : `<span class="npf-channel-favs-empty">${state.favoriteStorageReadable ? '保存済みのお気に入りチャンネルは0件です。' : '⚠️ お気に入り保存領域を読み込めません。上書き防止中です。'}</span>`
        }
      </div>
      ${unresolvedCount ? `<div class="npf-channel-favs-note">${unresolvedCount}件は保存済みですが、現在のチャンネル候補に未読込です。候補が読み込まれると自動で有効になります。</div>` : ''}
    `;

    target.insertAdjacentElement('beforebegin', box);

    $('.npf-channel-fav-add', box)?.addEventListener('click', () => {
      void addSelectedChannelsToFavorites(select).catch(err => toast(`お気に入り保存失敗: ${err?.message || err}`,5000));
    });
    $('.npf-channel-fav-refresh', box)?.addEventListener('click', () => {
      void favoriteCloudInitialize().catch(err => toast(`pCloud再読込失敗: ${err?.message || err}`,5000));
    });

    $$('.npf-channel-chip', box).forEach(btn => {
      btn.addEventListener('click', () => {
        const fav = state.favorites.find(f => String(f.id) === btn.dataset.favId);
        const option = findOptionForFavorite(select, fav);
        if (!option) return;

        // チャンネル名欄は複数選択可能なのでトグル動作
        option.selected = !option.selected;
        notifySelectChanged(select);

        // Select2などの描画更新を待ってからチップ状態も更新
        setTimeout(() => injectChannelFavorites(true), 30);
      });
    });

    if (select.dataset.npfFavoriteBound !== '1') {
      select.dataset.npfFavoriteBound = '1';
      select.addEventListener('change', () => {
        setTimeout(() => injectChannelFavorites(true), 20);
      });
    }
  }

  // 保存済みだが現在のselect候補に未読込のチップは、存在自体を見せたまま無効化する。
  try {
    GM.addStyle?.(`
      .npf-channel-chip.unavailable{opacity:.55;filter:saturate(.55);cursor:not-allowed}
      .npf-channel-favs-note{font-size:11px;line-height:1.45;color:#aeb8ca;margin-top:7px}
      .npf-channel-save-status{font-size:11px;line-height:1.4;color:#9fb5d8;margin:2px 0 8px}
    `);
  } catch {}

  // ---------- comment2434: ライバー名検索のお気に入り（チャンネルとは別保存） ----------
  function findLiverSelect() {
    const selects=$$('select').filter(sel => !sel.closest('#npf-root, #npf-yt-panel, #niji-or-root'));
    if (!selects.length) return null;

    const optionTexts = sel => [...(sel?.options || [])].map(o => String(o.textContent || '').trim());
    const selectedText = sel => String(sel?.selectedOptions?.[0]?.textContent || '').trim();

    // comment2434 mobile/desktop共通の最優先ルート:
    // 「検索種別」→「ライバー名」→「チャンネル名」のDOM順を利用する。
    const modeSelect=selects.find(sel => {
      const texts=optionTexts(sel);
      return texts.some(t=>/キーワード検索/.test(t)) && texts.some(t=>/ライバー名検索/.test(t));
    });
    const channelSelect=findChannelSelect();

    if (modeSelect && /ライバー名検索/.test(selectedText(modeSelect))) {
      const modeIndex=selects.indexOf(modeSelect);
      const channelIndex=channelSelect ? selects.indexOf(channelSelect) : -1;
      const stop=channelIndex>modeIndex ? channelIndex : selects.length;
      const between=selects.slice(modeIndex+1,stop).filter(sel => {
        if (sel===channelSelect) return false;
        const texts=optionTexts(sel);
        if (texts.some(t=>/キーワード検索|ライバー名検索/.test(t))) return false;
        const idName=`${sel.id||''} ${sel.name||''} ${sel.getAttribute('aria-label')||''}`;
        if (/channel|チャンネル|exclude|対象外/i.test(idName)) return false;
        return true;
      });
      if (between.length) {
        between.sort((a,b) => {
          const score = sel => {
            const idName=`${sel.id||''} ${sel.name||''} ${sel.getAttribute('aria-label')||''}`;
            const texts=optionTexts(sel);
            let n=/liver|ライバー|talent/i.test(idName)?30:0;
            if (texts.length>=20) n+=8; else if (texts.length>=5) n+=4;
            const st=selectedText(sel);
            if (st && !/検索$|検索モード|チャンネル/.test(st)) n+=6;
            if (texts.some(t=>/[ぁ-んァ-ヶ一-龠々ー]/.test(t) && t.length>=2)) n+=4;
            return n;
          };
          return score(b)-score(a);
        });
        return between[0];
      }
    }

    // Secondary heuristic for alternate layouts.
    let best=null, bestScore=-999;
    for (const sel of selects) {
      if (sel===modeSelect || sel===channelSelect) continue;
      const idName=`${sel.id || ''} ${sel.name || ''} ${sel.getAttribute('aria-label') || ''}`;
      let score=/liver|ライバー|talent/i.test(idName)?12:0;
      if (/channel|チャンネル|exclude|対象外/i.test(idName)) score-=30;
      if (sel.id) {
        const lab=document.querySelector(`label[for="${CSS.escape(sel.id)}"]`);
        if (lab && /ライバー名/.test(lab.textContent||'')) score+=16;
      }
      if (/ライバー名/.test(sel.closest('label')?.textContent||'')) score+=14;
      const previous=sel.previousElementSibling;
      if (previous && /ライバー名/.test((previous.textContent||'').slice(0,100))) score+=10;
      for (let p=sel.parentElement,depth=0;p&&depth<3;p=p.parentElement,depth++) {
        const context=(p.textContent||'').trim().slice(0,220);
        if (/ライバー名/.test(context)) score+=depth===0?9:depth===1?5:2;
        if (/対象外チャンネル名/.test(context) && !/ライバー名/.test(context)) score-=12;
      }
      if ([...sel.options].length>=10) score+=3;
      if (score>bestScore) { bestScore=score; best=sel; }
    }
    if (bestScore>=8) return best;

    // Last resort: exact visible label -> nearby non-channel select.
    for (const label of $$('label,div,span,p')) {
      const text=String(label.textContent||'').trim();
      if (!/^ライバー名[:：]?$/.test(text)) continue;
      const parent=label.parentElement;
      if (parent) {
        const same=$$('select',parent).find(sel=>sel!==modeSelect && sel!==channelSelect);
        if (same) return same;
        let sib=parent.nextElementSibling;
        for (let step=0;sib&&step<5;step++,sib=sib.nextElementSibling) {
          const cand=sib.matches?.('select') ? sib : sib.querySelector?.('select');
          if (cand && cand!==modeSelect && cand!==channelSelect) return cand;
        }
      }
    }
    return null;
  }

  function findOptionForLiver(select, favorite) {
    if (!select || !favorite) return null;
    const value = String(favorite.value || '');
    const name = normalizedName(favorite.name || '');
    const options = [...select.options].filter(opt => String(opt.value || '') !== '');
    // 同じvalueが別名になった場合は誤選択を避ける。
    return options.find(opt => value && String(opt.value) === value && normalizedName(opt.textContent) === name)
      || options.find(opt => normalizedName(opt.textContent) === name)
      || (name ? null : options.find(opt => value && String(opt.value) === value))
      || null;
  }

  async function addSelectedLiverFavorite(select) {
    if (!assertFavoriteStorageReadable()) return;
    const chosen = [...(select?.selectedOptions || [])].filter(opt => String(opt.value || '') !== '');
    if (!chosen.length) { toast('先に「ライバー名」で登録したい人を選んでください'); return; }
    let added = 0;
    const next=liverFavoriteRecordItems(state.liverFavorites);
    for (const opt of chosen) {
      const name = String(opt.textContent || '').trim();
      if (!name || next.some(f => normalizedName(f.name) === normalizedName(name))) continue;
      next.push({ value:String(opt.value), name });
      added++;
    }
    if (added) await persistLiverFavorites(next);
    injectLiverFavorites(true);
    toast(added ? `${added}人をお気に入りライバーに追加してpCloudへ保存しました` : '選択中のライバーは登録済みです');
  }

  function injectLiverFavorites(force = false) {
    const select = findLiverSelect();
    if (!select) return;
    const target = channelFavoriteMountTarget(select); // Select2等の表示用要素より前へ設置
    if (!target?.parentNode) return;
    let box = document.querySelector('.npf-liver-favs');
    if (box && !force && box.previousElementSibling === target && box._npfLiverSelect === select) {
      $$('.npf-liver-chip', box).forEach(btn => {
        const fav = state.liverFavorites.find(f => normalizedName(f.name) === btn.dataset.liverName);
        btn.classList.toggle('selected', !!findOptionForLiver(select, fav)?.selected);
      });
      return;
    }
    box?.remove();
    box = document.createElement('div');
    box.className = 'npf-liver-favs';
    box._npfLiverSelect = select;
    const valid = state.liverFavorites.map(f => ({ fav:f, option:findOptionForLiver(select, f) }));
    box.innerHTML = `
      <div class="npf-channel-favs-head">
        <div class="npf-channel-favs-title">★ お気に入りライバー</div>
        <button type="button" class="npf-channel-fav-add npf-liver-fav-add">☆ 選択中を登録</button>
        <button type="button" class="npf-liver-fav-refresh">☁️ 再読込</button>
      </div>
      <div class="npf-channel-save-status">${escapeHtml(state.favoriteStorageStatus || '☁️ pCloud状態確認中')}</div>
      <div class="npf-channel-favs-list">
        ${valid.length ? valid.map(({fav, option}) => `
          <span class="npf-liver-fav-item">
            <button type="button" class="npf-channel-chip npf-liver-chip ${option?.selected ? 'selected' : ''}"
              data-liver-name="${escapeHtml(normalizedName(fav.name))}" ${option ? '' : 'disabled'}>${escapeHtml(fav.name)}</button>
            <button type="button" class="npf-liver-remove" aria-label="${escapeHtml(fav.name)}をお気に入りから削除"
              data-liver-name="${escapeHtml(normalizedName(fav.name))}">×</button>
          </span>`).join('')
          : '<span class="npf-channel-favs-empty">ライバーを選んで「選択中を登録」すると、ここからすぐ選べます。</span>'}
      </div>`;
    target.insertAdjacentElement('afterend', box);
    $('.npf-liver-fav-add', box)?.addEventListener('click', () => {
      void addSelectedLiverFavorite(select).catch(err => toast(`登録失敗: ${err?.message || err}`,5000));
    });
    $('.npf-liver-fav-refresh', box)?.addEventListener('click', () => {
      void favoriteCloudInitialize().catch(err => toast(`pCloud再読込失敗: ${err?.message || err}`,5000));
    });
    $$('.npf-liver-chip', box).forEach(btn => btn.addEventListener('click', () => {
      const fav = state.liverFavorites.find(f => normalizedName(f.name) === btn.dataset.liverName);
      const opt = findOptionForLiver(select, fav);
      if (!opt) return;
      // ライバー欄が単一選択なら「切り替え」、複数選択ならトグル。
      opt.selected = select.multiple ? !opt.selected : true;
      notifySelectChanged(select);
      setTimeout(() => injectLiverFavorites(true), 40);
    }));
    $$('.npf-liver-remove', box).forEach(btn => btn.addEventListener('click', async () => {
      if (!assertFavoriteStorageReadable()) return;
      const name = btn.dataset.liverName;
      const next=state.liverFavorites.filter(f => normalizedName(f.name) !== name);
      try { await persistLiverFavorites(next); }
      catch (err) { toast(`削除失敗: ${err?.message || err}`,5000); }
      injectLiverFavorites(true);
    }));
    if (select.dataset.npfLiverFavoriteBound !== '1') {
      select.dataset.npfLiverFavoriteBound = '1';
      select.addEventListener('change', () => setTimeout(() => injectLiverFavorites(true), 40));
    }
  }

  // ---------- comment2434 detector ----------
  function pickInsertTarget(el) {
    if (!el) return null;
    if (el.tagName === 'A') return el;

    const a = el.closest?.('a[href]');
    if (a) return a;

    let cur = el;
    for (let i = 0; i < 4 && cur?.parentElement; i++, cur = cur.parentElement) {
      if (cur.parentElement.tagName !== 'BODY') return cur;
    }
    return el;
  }

  function scanAndInject() {
    const found = new Map();

    $$('a[href]').forEach(a => {
      const id = parseVideoIdFromUrl(a.href);
      if (id && !found.has(id)) found.set(id, a);
    });

    $$('img[src]').forEach(img => {
      const id = parseVideoIdFromUrl(img.src);
      if (id && !found.has(id)) found.set(id, img);
    });

    found.forEach((el, id) => {
      if (document.querySelector(`.npf-inline-btn[data-video-id="${CSS.escape(id)}"]`)) return;

      const target = pickInsertTarget(el);
      if (!target || !target.parentNode) return;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'npf-inline-btn';
      btn.dataset.videoId = id;
      btn.textContent = '👥 他視点';
      btn.title = '同時間帯のにじさんじ別視点を探す';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showOtherPOVs(id);
      });

      target.insertAdjacentElement('afterend', btn);
    });

    const fab = $('#npf-fab');
    if (fab) fab.title = `Niji POV Helper（動画 ${found.size}件検出）`;
    for (const id of found.keys()) updateInlineButtonLabels(id);
    bindCommentTimestamps();
    injectChannelFavorites();
    injectLiverFavorites();
  }

  function startObserver() {
    scanAndInject();
    const obs = new MutationObserver(() => {
      clearTimeout(state.observerTimer);
      state.observerTimer = setTimeout(() => { scanAndInject(); bindCommentTimestamps(); injectChannelFavorites(); injectLiverFavorites(); }, 180);
    });
    obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
  }

  // ---------- POV search ----------
  let povSearchRunToken = 0;

  // Recover streams missing the source's Holodex topic, including external
  // channels that went live hours earlier. Only merge named server hits.
  async function fetchServerPovs(source, syncOffset, onBatch, active) {
    const server = povServer(source);
    if (!server) return;
    const start = +startOf(source);
    const target = syncOffset == null ? +endOf(source) : start + Number(syncOffset)*1000;
    if (!start || !Number.isFinite(target) || target < start) return;
    const q = new URLSearchParams({
      type:'stream', status:'past', include:'live_info,mentions',
      sort:'available_at', order:'desc', limit:'50',
      from:new Date((syncOffset == null ? start : target)-12*3600000).toISOString(),
      to:new Date(target+1000).toISOString()
    });
    const seen = new Set();
    for (let page=0; page<20 && active(); page++) {
      q.set('offset',String(page*50));
      const rows = await apiGet('/videos?'+q);
      if (!active()) return;
      if (!Array.isArray(rows)) throw new Error('配信一覧を取得できません');
      const fresh = rows.filter(v => v?.id && !seen.has(v.id) && seen.add(v.id));
      const hits = fresh.filter(v => v.id !== source.id && povServer(v) === server);
      if (hits.length) onBatch(hits);
      if (rows.length < 50) return '';
      if (!fresh.length) break;
    }
    return 'サーバー検索は取得上限までの結果です';
  }

  async function fetchCandidates(source) {
    const ss = startOf(source), se = endOf(source);
    if (!ss || !se || Number.isNaN(+ss) || Number.isNaN(+se))
      throw new Error('元アーカイブの開始・終了時刻を取得できませんでした');
    const h = Number(state.settings.searchWindowHours || 24);
    const searches = [
      {org:'Nijisanji',from:new Date(+ss-h*3600000),to:new Date(+se+h*3600000),max:20},
      {topic:String(source.topic_id || '').trim(),from:new Date(+ss-3600000),to:new Date(+se+3600000),max:10},
    ].filter(q => q.org || q.topic || !povServer(source));
    const found = new Map();
    for (const query of searches) {
      try {
        for (let offset=0, pages=0; pages<query.max; pages++,offset+=50) {
          const q = new URLSearchParams({type:'stream',status:'past',include:'live_info,mentions',
            sort:'available_at',order:'asc',limit:'50',offset:String(offset),
            from:query.from.toISOString(),to:query.to.toISOString()});
          if (query.org) q.set('org',query.org);
          if (query.topic) q.set('topic',query.topic);
          const arr = await apiGet(`/videos?${q.toString()}`);
          if (!Array.isArray(arr)) break;
          for (const v of arr) {
            if (!v?.id) continue;
            if (query.org === 'Nijisanji') v._npfNijisanjiSearchHit = true;
            mergePovCandidate(found, v);
          }
          if (arr.length<50) break;
        }
      } catch (e) {
        console.warn('[NRH POV baseline]', query.org || query.topic || 'query', String(e?.message || e));
      }
    }
    return [...found.values()];
  }

  async function fetchPovExplicitGapCandidates(source, baseline = []) {
    const ss = startOf(source), se = endOf(source);
    if (!ss || !se) return [];
    const h = Number(state.settings.searchWindowHours || 24);
    const clues = povDescriptionClues(source);
    const sourceChannel = channelId(source);
    const known = new Set([source.id, ...baseline.map(v => v?.id).filter(Boolean)]);
    const channelIds = new Set(clues.channelIds || []);
    const found = new Map();

    // Resolve @handles only when a YouTube API key already exists.
    try {
      const ytKey = String(await gmGet(KEY_YT_API, '') || '').trim();
      if (ytKey && Array.isArray(clues.handles) && clues.handles.length) {
        const resolved = await Promise.allSettled(clues.handles.slice(0,8).map(async handle => {
          const data = await youtubePriorityDataApi(
            'channels?' + new URLSearchParams({part:'id',forHandle:'@' + handle}),
            ytKey
          );
          return String(data.items?.[0]?.id || '');
        }));
        for (const row of resolved) {
          const id = row.status === 'fulfilled' ? row.value : '';
          if (/^UC[A-Za-z0-9_-]{22}$/.test(id) && id !== sourceChannel) channelIds.add(id);
        }
      }
    } catch (e) {
      console.debug('[NRH POV gap handles]', String(e?.message || e));
    }

    const jobs = [];

    for (const id of (clues.videoIds || []).slice(0,12)) {
      if (!id || known.has(id)) continue;
      jobs.push((async()=>{
        try {
          const v = await apiGet('/videos/' + encodeURIComponent(id) + '?lang=ja');
          if (v?.id) {
            v._npfExplicitParticipant = true;
            v._npfExplicitReason = '概要欄の直接動画';
            found.set(v.id,v);
          }
        } catch (e) {
          console.debug('[NRH POV gap direct video]', id, String(e?.message || e));
        }
      })());
    }

    for (const ch of [...channelIds].slice(0,10)) {
      if (!ch || ch === sourceChannel) continue;
      jobs.push((async()=>{
        try {
          const q = new URLSearchParams({
            channel_id:ch,type:'stream',status:'past',include:'live_info,mentions',
            sort:'available_at',order:'asc',limit:'50',
            from:new Date(+ss-h*3600000).toISOString(),
            to:new Date(+se+h*3600000).toISOString()
          });
          const arr = await apiGet('/videos?' + q.toString());
          if (!Array.isArray(arr)) return;
          for (const v of arr) {
            if (!v?.id || known.has(v.id)) continue;
            v._npfExplicitParticipant = true;
            v._npfExplicitReason = '概要欄の参加者チャンネル';
            found.set(v.id,v);
          }
        } catch (e) {
          console.debug('[NRH POV gap channel]', ch, String(e?.message || e));
        }
      })());
    }

    await Promise.allSettled(jobs);
    return [...found.values()];
  }

  async function fetchYoutubePovFastCandidates(source, syncOffset = null, onBatch = null) {
    const ss = startOf(source), se = endOf(source);
    if (!ss || !se || Number.isNaN(+ss) || Number.isNaN(+se))
      throw new Error('元アーカイブの開始・終了時刻を取得できませんでした');

    const targetMoment = syncOffset != null && Number.isFinite(Number(syncOffset))
      ? new Date(+ss + Number(syncOffset) * 1000)
      : new Date(Math.min(+se, +ss + 3 * 3600000));

    // First paint should be quick. Search a focused window around the source
    // start/current moment and only fetch the first page from each strong lead.
    const from = new Date(+ss - 2 * 3600000);
    const to = new Date(Math.min(+se + 3600000, +targetMoment + 2 * 3600000));
    const defs = [
      {org:'Nijisanji'},
      {topic:String(source.topic_id || '').trim()},
    ].filter(x => x.org || x.topic);

    const jobs = defs.map(async query => {
      // A single first page silently dropped streams 51+ in busy Nijisanji
      // periods. Fetch a small bounded set of pages quickly; the broader
      // background pass still fills the remainder.
      const found=[];
      const maxPages=query.org==='Nijisanji'?6:4;
      for(let offset=0, page=0;page<maxPages;page++,offset+=50){
        const q = new URLSearchParams({
          type:'stream',
          status:'past',
          include:'live_info,mentions',
          sort:'available_at',
          order:'asc',
          limit:'50',
          offset:String(offset),
          from:from.toISOString(),
          to:to.toISOString(),
        });
        if (query.org) q.set('org', query.org);
        if (query.topic) q.set('topic', query.topic);
        const arr = await apiGet('/videos?' + q.toString());
        if(!Array.isArray(arr))break;
        if(query.org==='Nijisanji') {
          for(const v of arr) if(v?.id) v._npfNijisanjiSearchHit=true;
        }
        found.push(...arr);
        // Deliver each page without waiting for later pages. A busy day can
        // require more pages, but the first visible results must remain fast.
        if(typeof onBatch==='function' && arr.length)onBatch(arr);
        if(arr.length<50)break;
      }
      return found;
    });

    const settled = await Promise.allSettled(jobs);
    const found = new Map();
    for (const row of settled) {
      if (row.status !== 'fulfilled') continue;
      for (const v of row.value) if (v?.id) mergePovCandidate(found, v);
    }
    return [...found.values()];
  }


  async function fetchYoutubeFavoritePovFallback(source, favRow, syncOffset = null) {
    const key = String(await gmGet(KEY_YT_API, '') || '').trim();
    if (!key) {
      pushYoutubePovDiagnostic({
        name:favRow?.name || '',
        channelId:favRow?.id || '',
        queryStatus:'YouTube補完なし：YouTube APIキー未設定',
      });
      return [];
    }

    const ss = startOf(source), se = endOf(source);
    if (!ss || !se) return [];
    const ch = String(favRow?.id || '');
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(ch)) return [];

    pushYoutubePovDiagnostic({
      name:favRow?.name || '',
      channelId:ch,
      queryStatus:'YouTube補完検索開始',
    });

    const ids = new Set();
    const runSearch = async params => {
      const data = await youtubePriorityDataApi(
        'search?' + new URLSearchParams({
          part:'snippet',
          type:'video',
          channelId:ch,
          eventType:'completed',
          maxResults:'25',
          ...params,
        }),
        key
      );
      for (const item of data.items || []) {
        const id = String(item?.id?.videoId || '');
        if (/^[A-Za-z0-9_-]{11}$/.test(id)) ids.add(id);
      }
    };

    // Livestream pages can be created well before the actual broadcast.
    // Use a generous creation-date window first, then a game-title query as
    // a second route when the source game is identifiable.
    try {
      await runSearch({
        order:'date',
        publishedAfter:new Date(+ss - 60 * 24 * 3600000).toISOString(),
        publishedBefore:new Date(+se + 2 * 24 * 3600000).toISOString(),
      });
    } catch (e) {
      pushYoutubePovDiagnostic({
        name:favRow?.name || '',
        channelId:ch,
        queryStatus:'YouTube期間検索失敗: ' + String(e?.message || e).slice(0,80),
      });
    }

    const game = researchGameFromText(source?.title || '', source?.topic_id || '');
    if (game && ids.size < 6) {
      try {
        await runSearch({q:game});
      } catch (e) {
        pushYoutubePovDiagnostic({
          name:favRow?.name || '',
          channelId:ch,
          queryStatus:'YouTubeゲーム検索失敗: ' + String(e?.message || e).slice(0,80),
        });
      }
    }

    if (!ids.size) {
      pushYoutubePovDiagnostic({
        name:favRow?.name || '',
        channelId:ch,
        queryStatus:'YouTube補完検索 0件',
      });
      return [];
    }

    const out = [];
    const allIds = [...ids].slice(0,50);
    for (let i = 0; i < allIds.length; i += 50) {
      try {
        const data = await youtubePriorityDataApi(
          'videos?' + new URLSearchParams({
            part:'snippet,contentDetails,liveStreamingDetails',
            id:allIds.slice(i,i+50).join(','),
          }),
          key
        );
        for (const item of data.items || []) {
          const v = povYoutubeVideo(item);
          if (!v?.id || v.type !== 'stream' || v.id === source.id) continue;
          v._npfFavoriteTarget = true;
          v._npfYoutubeFallback = true;

          const cs = startOf(v), ce = endOf(v);
          const targetMoment = syncOffset != null && Number.isFinite(Number(syncOffset))
            ? new Date(+ss + Number(syncOffset) * 1000) : null;
          const timeOk = !!(cs && ce && (!targetMoment || (targetMoment >= cs && targetMoment <= ce)));
          if (!timeOk) continue;

          const single = buildMatches(source, [v], syncOffset)[0] || null;
          pushYoutubePovDiagnostic({
            name:channelName(v) || favRow?.name || '',
            channelId:ch,
            queryStatus:'YouTube補完候補取得',
            videoId:v.id,
            title:String(v.title || ''),
            timeStatus:'時刻○',
            gameStatus:single?.sameGame ? '同ゲーム○' : '同ゲーム×',
            relatedStatus:single?.related ? '関連○' : '関連×',
            bucket:single ? (single.related ? '表示:関連候補' : (single.sameGame ? '表示:その他候補' : '表示対象外')) : 'buildMatchesで除外',
          });
          out.push(v);
        }
      } catch (e) {
        pushYoutubePovDiagnostic({
          name:favRow?.name || '',
          channelId:ch,
          queryStatus:'YouTube詳細取得失敗: ' + String(e?.message || e).slice(0,80),
        });
      }
    }

    pushYoutubePovDiagnostic({
      name:favRow?.name || '',
      channelId:ch,
      queryStatus:'YouTube補完 ' + out.length + '件（同時刻）',
    });
    return out;
  }


  async function fetchFavoritePovCandidates(source, syncOffset = null, onBatch = null) {
    const ss = startOf(source), se = endOf(source);
    if (!ss || !se) return [];
    const sourceChannel = channelId(source);
    const found = new Map();
    const queried = new Set();
    const from = new Date(+ss - 2 * 3600000).toISOString();
    const to = new Date(+se + 2 * 3600000).toISOString();

    const directRows = [];
    const directSeen = new Set();
    const addDirect = (id, name, via) => {
      id = String(id || '');
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(id) || id === sourceChannel || directSeen.has(id)) return;
      directSeen.add(id);
      directRows.push({id,name:String(name || ''),via});
      pushYoutubePovDiagnostic({
        name:String(name || ''),
        channelId:id,
        queryStatus:'即時検索対象（' + via + '）',
      });
    };

    // IMPORTANT: IDs already stored in channel favorites must be queried
    // immediately. Never wait for name->channel resolution of liver favorites.
    for (const fav of state.favorites || []) {
      addDirect(fav?.id, fav?.name, 'チャンネルお気に入り');
    }
    for (const fav of state.liverFavorites || []) {
      const raw = String(fav?.value || '');
      if (/^UC[A-Za-z0-9_-]{22}$/.test(raw)) {
        addDirect(raw, collaboratorDisplayName(fav?.name || ''), 'ライバーお気に入りID');
      }
    }

    const queryRows = async rows => {
      const jobs = rows.map(async favRow => {
        const ch = String(favRow?.id || '');
        if (!ch || queried.has(ch)) return;
        queried.add(ch);

        const mergeBatch = batch => {
          if (!Array.isArray(batch) || !batch.length) return;
          for (const v of batch) if (v?.id) found.set(v.id, v);
          if (typeof onBatch === 'function') onBatch(batch, ch);
        };

        // YouTube fallback starts immediately and independently. A slow/stuck
        // Holodex request must never block an already-known favorite channel.
        const ytJob = fetchYoutubeFavoritePovFallback(source, favRow, syncOffset)
          .then(batch => mergeBatch(batch))
          .catch(e => {
            pushYoutubePovDiagnostic({
              name:favRow.name,
              channelId:ch,
              queryStatus:'YouTube補完失敗: ' + String(e?.message || e).slice(0,90),
            });
          });

        pushYoutubePovDiagnostic({
          name:favRow.name,
          channelId:ch,
          queryStatus:'Holodex検索開始',
        });

        const hdJob = (async () => {
          try {
            const q = new URLSearchParams({
              channel_id:ch,
              type:'stream',
              status:'past',
              include:'live_info,mentions',
              sort:'available_at',
              order:'asc',
              limit:'50',
              from,
              to,
            });
            const arr = await apiGet('/videos?' + q.toString());
            const batch = [];
            pushYoutubePovDiagnostic({
              name:favRow.name,
              channelId:ch,
              queryStatus:'Holodex時間帯検索 ' + (Array.isArray(arr) ? arr.length : 0) + '件',
            });

            if (Array.isArray(arr)) {
              for (const v of arr) {
                if (!v?.id || v.id === source.id) continue;
                v._npfFavoriteTarget = true;
                const cs = startOf(v), ce = endOf(v);
                const targetMoment = syncOffset != null && Number.isFinite(Number(syncOffset))
                  ? new Date(+ss + Number(syncOffset) * 1000) : null;
                const timeOk = !!(cs && ce && (!targetMoment || (targetMoment >= cs && targetMoment <= ce)));
                const single = buildMatches(source, [v], syncOffset)[0] || null;
                pushYoutubePovDiagnostic({
                  name:channelName(v) || favRow.name,
                  channelId:ch,
                  queryStatus:'Holodex候補取得',
                  videoId:v.id,
                  title:String(v.title || ''),
                  timeStatus:timeOk ? '時刻○' : '時刻×',
                  gameStatus:single?.sameGame ? '同ゲーム○' : '同ゲーム×',
                  relatedStatus:single?.related ? '関連○' : '関連×',
                  bucket:single ? (single.related ? '表示:関連候補' : (single.sameGame ? '表示:その他候補' : '表示対象外')) : 'buildMatchesで除外',
                });
                batch.push(v);
              }
            }
            mergeBatch(batch);
          } catch (e) {
            pushYoutubePovDiagnostic({
              name:favRow.name,
              channelId:ch,
              queryStatus:'Holodex取得失敗: ' + String(e?.message || e).slice(0,90),
            });
            console.debug('[NRH POV favorite channel]', ch, String(e?.message || e));
          }
        })();

        await Promise.allSettled([ytJob, hdJob]);
      });
      await Promise.allSettled(jobs);
    };

    // Start known IDs NOW.
    const directJob = queryRows(directRows);

    // In parallel, resolve numeric/name-only liver favorites. This may scan the
    // channel directory, but it can no longer delay already-known favorite IDs.
    const lateResolveJob = resolvePovFavoriteChannelIds(sourceChannel, row => {
      pushYoutubePovDiagnostic({
        name:row.name,
        channelId:row.id,
        queryStatus:'ID解決済み（' + row.via + '）',
      });
    }).then(rows => queryRows(rows.filter(row => !directSeen.has(String(row?.id || '')))))
      .catch(e => console.debug('[NRH POV late favorite resolve]', String(e?.message || e)));

    await Promise.allSettled([directJob, lateResolveJob]);
    return [...found.values()];
  }

  function buildMatches(source, videos, syncOffset = null) {
    const ss = startOf(source), se = endOf(source);
    const sourceDuration = Math.max(1, (se - ss) / 1000);
    const hasSync = syncOffset != null && Number.isFinite(Number(syncOffset));
    const syncSec = hasSync ? Number(syncOffset) : null;
    const targetMoment = hasSync ? new Date(ss.getTime() + syncSec * 1000) : null;

    return videos
      .filter(v => v.id && v.id !== source.id)
      .map(v => {
        const cs = startOf(v), ce = endOf(v);
        if (!cs || !ce) return null;

        const overlapStart = new Date(Math.max(ss.getTime(), cs.getTime()));
        const overlapEnd = new Date(Math.min(se.getTime(), ce.getTime()));
        const overlap = (overlapEnd - overlapStart) / 1000;
        if (overlap <= 0) return null;

        // コメントのタイムスタンプが選ばれている時は、
        // 「配信のどこかが重なった」ではなく、その瞬間に実際に配信中だった視点だけ残す。
        if (targetMoment && !(targetMoment >= cs && targetMoment <= ce)) return null;

        const candDuration = Math.max(1, (ce - cs) / 1000);
        const overlapRatio = Math.min(1, overlap / Math.min(sourceDuration, candDuration));
        const sim = titleSimilarity(source.title || '', v.title || '');
        const event = sameEvent(source.title || '', v.title || '');
        const favorite = isFavorite(v);
        const priorityFavorite = isPovPriorityFavorite(v);
        const nijisanjiPriority = povNijisanjiPriority(v);
        const relation = relationInfo(source, v, sim, event);
        if (relation.differentServer) return null;

        let score = overlapRatio * 0.42 + sim * 0.35 + (event ? 0.50 : 0);
        if (relation.directMention) score += 0.45;
        if (relation.tags.length) score += 0.35;
        if (relation.sameTopic) score += 0.10;
        if (priorityFavorite) score += 1.0;

        const candidateSyncOffset = targetMoment
          ? Math.max(0, (targetMoment - cs) / 1000)
          : Math.max(0, (overlapStart - cs) / 1000);

        const explicitParticipant = !!v._npfExplicitParticipant;
        // Some multi-POV collabs have no participant names in one person's title
        // and incomplete Holodex mentions/topic metadata. If both archives are
        // the same game, start within 3 minutes, and substantially overlap with
        // similar durations, keep them as a likely same-session POV instead of
        // silently dropping the candidate.
        const startGapSec = Math.abs(cs - ss) / 1000;
        const durationSimilarity = Math.min(sourceDuration, candDuration) / Math.max(sourceDuration, candDuration);
        const sameSessionTiming = !!(
          relation.sameGame &&
          startGapSec <= 180 &&
          overlapRatio >= 0.80 &&
          durationSimilarity >= 0.78
        );
        const timingReason = sameSessionTiming ? '同ゲーム＋開始時刻ほぼ一致' : '';
        return {
          v, cs, ce, overlapStart, overlapEnd, overlap, overlapRatio, sim, event, favorite, priorityFavorite, nijisanjiPriority, score,
          related: relation.related || explicitParticipant || sameSessionTiming,
          sameGame: relation.sameGame || explicitParticipant,
          reasons: explicitParticipant
            ? [...new Set([...relation.reasons, v._npfExplicitReason || '概要欄の参加者', timingReason].filter(Boolean))]
            : [...new Set([...relation.reasons, timingReason].filter(Boolean))],
          sameTopic: relation.sameTopic,
          directMention: relation.directMention,
          candidateStartOffset: candidateSyncOffset,
          sourceStartOffset: targetMoment
            ? syncSec
            : Math.max(0, (overlapStart - ss) / 1000),
          hasSync,
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (state.settings.favoriteFirst && a.priorityFavorite !== b.priorityFavorite)
          return a.priorityFavorite ? -1 : 1;
        if (a.nijisanjiPriority !== b.nijisanjiPriority) return a.nijisanjiPriority ? -1 : 1;
        if (a.related !== b.related) return a.related ? -1 : 1;
        if (state.settings.eventFirst && a.event !== b.event) return a.event ? -1 : 1;
        if (a.priorityFavorite !== b.priorityFavorite) return a.priorityFavorite ? -1 : 1;
        return b.score - a.score;
      });
  }

  function sortPovForDisplay(rows = []) {
    return [...rows].sort((a,b) => {
      if (state.settings.favoriteFirst && a.priorityFavorite !== b.priorityFavorite)
        return a.priorityFavorite ? -1 : 1;
      if (a.nijisanjiPriority !== b.nijisanjiPriority)
        return a.nijisanjiPriority ? -1 : 1;
      if (a.related !== b.related) return a.related ? -1 : 1;
      if (state.settings.eventFirst && a.event !== b.event) return a.event ? -1 : 1;
      if (a.priorityFavorite !== b.priorityFavorite) return a.priorityFavorite ? -1 : 1;
      return Number(b.score||0)-Number(a.score||0)
        || Number(b.overlapRatio||0)-Number(a.overlapRatio||0)
        || Math.abs(Number(a.candidateStartOffset||0))-Math.abs(Number(b.candidateStartOffset||0));
    });
  }

  async function toggleFavorite(video, button = null) {
    if (!assertFavoriteStorageReadable()) return;
    const id = channelId(video);
    const name = channelName(video);
    if (!id) return;

    const exists = state.favorites.some(f => f.id === id);
    const nextFavorites = exists
      ? state.favorites.filter(f => f.id !== id)
      : [...state.favorites, { id, name }];
    await persistFavorites(nextFavorites);
    toast(exists ? `${name} をお気に入りから外して保存しました` : `${name} をお気に入りに追加して保存しました`);
    if (!isYoutubeHost()) injectChannelFavorites(true);

    if (button) button.textContent = state.favorites.some(f => f.id === id) ? '★ お気に入り' : '☆ お気に入り';
  }

  async function ensureApiKey() {
    if (state.apiKey) return true;

    openSettings();
    const input = $('#npf-api-key', state.sheet);
    if (input) {
      input.focus();
      input.scrollIntoView({ block: 'center' });
    }
    toast('先にHolodex APIキーを設定してください', 3500);
    return false;
  }


  // Manual, bounded second pass; never equate the same game with confirmed POV.
  function povDescriptionClues(source) {
    const text=String(source.description||'').slice(0,18000);
    const videoIds=new Set(),channelIds=new Set(),handles=new Set();
    const sourceChannel=channelId(source);
    for(const mention of Array.isArray(source.mentions)?source.mentions:[]) {
      const channel=mention?.channel||mention;
      if(/^UC[A-Za-z0-9_-]{22}$/.test(channel?.id||'')&&channel.id!==sourceChannel) channelIds.add(channel.id);
    }
    const urls=text.match(/(?:https?:\/\/|www\.)(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\/[^\s<>"'）)\]]+/gi)||[];
    for(const raw of urls.slice(0,80)) {
      try {
        const url=new URL(/^https?:\/\//i.test(raw)?raw:'https://'+raw);
        if(!['youtube.com','www.youtube.com','m.youtube.com','youtu.be'].includes(url.hostname.toLowerCase()))continue;
        // A /shorts/ URL is a clip, not a live archive.
        const id=/^\/(?:shorts|clip)\//i.test(url.pathname)?null:parseVideoIdFromUrl(url.href);
        if(id&&id!==source.id)videoIds.add(id);
        const channel=url.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/);
        if(channel&&channel[1]!==sourceChannel)channelIds.add(channel[1]);
        const handle=url.pathname.match(/^\/@([A-Za-z0-9._-]{2,30})(?:\/|$)/);
        if(handle)handles.add(handle[1]);
      }catch{}
    }
    return {videoIds:[...videoIds].slice(0,12),channelIds:[...channelIds].slice(0,8),handles:[...handles].slice(0,8),descriptionFound:!!text};
  }


  // Extract participant *names*, not merely linked channels. Only read explicit
  // participant lines/mentions; do not guess random people from arbitrary text.
  function povAutomaticClues(source) {
    const description=String(source?.description||'').slice(0,18000);
    const names=new Set(),events=new Set();
    const sourceName=String(channelName(source)||'').trim();
    const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\s\u3000【】\[\]()（）・_\-‐—|｜]/g,'');
    const excluded=/^(?:参加者|メンバー|出演者|ゲスト|配信|配信者|概要|リンク|動画|チャンネル|視点|コラボ|タグ|主催|敬称略|なし|未定|にじさんじ|vtuber|youtube|twitch|ストリートファイター6|スト6)$/i;
    function addName(value) {
      let name=String(value||'').replace(/https?:\/\/\S+|www\.\S+/gi,'').replace(/\[[^\]]*\]\([^)]*\)/g,'').replace(/[「」『』【】*#]/g,'').replace(/^[-・●★☆\s]+|[\s:：、,;；]+$/g,'').replace(/\s*\((?:敬称略|にじさんじ|vtuber|youtube)[^)]*\)\s*$/i,'').trim();
      // Team rosters often say 'ツルギくん、せつなさん、YASコーチ'.
      // A coach is searched separately and honorifics are not part of a channel name.
      if(/(?:コーチ|coach|監督|指導者|講師)\s*$/i.test(name))return;
      name=name.replace(/(?:くん|ちゃん|さん|様)\s*$/,'').trim();
      if(name.length<2||name.length>38||excluded.test(name)||/^(?:https?|www|UC[A-Za-z0-9_-]{22}|@)/i.test(name)||/[<>]/.test(name))return;
      if(normalize(name)===normalize(sourceName))return;
      names.add(name);
    }
    function addNames(value) {
      String(value||'').split(/[、,，／/|｜&＆]+/).forEach(part=>{
        // 「レオス・ヴィンセント」の中黒は名前の一部なので分割しない。
        const cleaned=part.replace(/\s+(?:https?:\/\/|www\.).*$/i,'').replace(/\s+[@＠][A-Za-z0-9._-]+.*$/,'');
        addName(cleaned);
      });
    }
    for(const mention of Array.isArray(source?.mentions)?source.mentions:[]) {
      const channel=mention?.channel||mention;
      if(channel?.name)addName(channel.name);
    }
    const lines=description.split(/\r?\n/);
    let following=0;
    for(const raw of lines.slice(0,240)) {
      const line=raw.trim();
      if(!line){following=0;continue;}
      const labeled=line.match(/^(?:[【\[（(]?)\s*(?:参加者|参加メンバー|出演者|出演|ゲスト|コラボ相手|一緒に遊ぶ人|チーム(?:メンバー)?|メンバー|with|w\/)(?:[】\]）)]?)\s*[：:\-－]?[\s]*(.*)$/i);
      if(labeled){following=6;if(labeled[1])addNames(labeled[1]);continue;}
      if(following>0){
        if(/^(?:#|https?:|www\.|(?:配信|ゲーム|お知らせ|注意|リンク|タグ|ハッシュタグ)[：:]|[-=]{3,})/i.test(line)){following=0;continue;}
        const content=line.replace(/^[-*・●★☆]\s*/,'').replace(/^\d+[.)．]\s*/,'');
        addNames(content);following--;
      }
    }
    const title=String(source?.title||'');
    for(const event of detectedEvents(title))events.add(event);
    for(const event of detectedEvents(description.slice(0,2400)))events.add(event);
    for(const hashtag of (title+' '+description.slice(0,1800)).match(/#[^\s#【】()（）\[\]、,|｜]{3,35}/g)||[]) {
      if(!/^#(?:nijisanji|にじさんじ|vtuber|スト6|sf6|streetfighter6|valorant|apex|gta|rust|ark|minecraft)$/i.test(hashtag))events.add(hashtag);
    }
    for(const bracket of title.match(/【([^】]{3,36})】|\[([^\]]{3,36})\]/g)||[]){
      const term=bracket.slice(1,-1).trim();
      if(/(?:大会|杯|企画|カスタム|スクリム|v最|vcr|スト鯖|にじgta|mad ?town|第二幕|第三幕)/i.test(term))events.add(term);
    }
    return {names:[...names].slice(0,10),events:[...events].slice(0,5)};
  }


  // Only explicitly labelled coaches: a generic mention of a streamer is not
  // proof that they coached this event. Preserve URLs to resolve their channels.
  function povCoachClues(source) {
    const text=String(source?.description||'').slice(0,18000);
    const names=new Set(),handles=new Set(),lines=[];
    const normalize=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\s\u3000・_-]/g,'');
    const own=normalize(channelName(source));
    function add(raw) {
      for(const found of String(raw||'').matchAll(/@([A-Za-z0-9._-]{2,30})/g))handles.add(found[1]);
      const text=String(raw||'').replace(/(?:https?:\/\/|www\.)\S+/gi,'').replace(/\[[^\]]*\]\([^)]*\)/g,'');
      for(const part of text.split(/[、,，／/|｜&＆]+/)){
        const handle=part.match(/@([A-Za-z0-9._-]{2,30})/);
        if(handle)handles.add(handle[1]);
        const name=part.replace(/@[A-Za-z0-9._-]+/g,'').replace(/[（(](?:コーチ|coach|監督|講師)[）)]/gi,'')
          .replace(/^[\s\-・●★☆]+|[\s:：;；]+$/g,'').replace(/(?:さん|様)$/,'').trim();
        if(name.length>=2&&name.length<=38&&!/^(?:コーチ|coach|監督|講師|先生|参加者|リンク|なし|未定)$/i.test(name)
          &&normalize(name)!==own&&!/^UC[A-Za-z0-9_-]{22}$/.test(name))names.add(name);
      }
    }
    // Coaches may be inline with a team roster rather than under a coach heading:
    // チーム\nレオス、ツルギくん、せつなさん、YASコーチ
    function addRosterCoaches(raw) {
      let found=false;
      const text=String(raw||'').replace(/(?:https?:\/\/|www\.)\S+/gi,'');
      for(const part of text.split(/[、,，／/|｜&＆]+/)){
        const token=part.replace(/^[-*・●★☆\d.)．\s]+/,'')
          .replace(/^(?:チーム(?:メンバー)?|参加者|メンバー|出演者|ゲスト)\s*[:：]?\s*/,'').trim();
        const match=token.match(/^(.{2,38}?)\s*(?:コーチ|coaches?|監督|指導者|講師)\s*(?:[（(][^）)]*[）)])?\s*$/i);
        if(!match)continue;
        add(match[1]);found=true;
      }
      // Keep the original roster line to retain adjacent coach channel links.
      if(found)lines.push(String(raw||'').trim());
      return found;
    }
    let following=0,rosterFollowing=0;
    for(const raw of text.split(/\r?\n/).slice(0,240)){
      const line=raw.trim();
      if(!line){following=0;rosterFollowing=0;continue;}
      const rosterLabel=line.match(/^(?:[【\[（(]\s*)?(?:チーム(?:メンバー)?|参加者|参加メンバー|メンバー|出演者|ゲスト)(?:[】\]）)])?\s*(?:[:：\-－]\s*|\s+)(.*)$/i);
      const rosterHeading=/^(?:[【\[（(]\s*)?(?:チーム(?:メンバー)?|参加者|参加メンバー|メンバー|出演者|ゲスト)(?:[】\]）)])?\s*[:：]?$/i.test(line);
      if(rosterLabel||rosterHeading){
        following=0;rosterFollowing=4;
        if(rosterLabel?.[1])addRosterCoaches(rosterLabel[1]);
        continue;
      }
      if(rosterFollowing>0){
        if(/^(?:[【\[（(]?\s*(?:配信|ゲーム|お知らせ|注意事項|概要|ハッシュタグ|タグ|スポンサー|主催|コーチ|監督)|#{2,}|[-=]{3,})/i.test(line))rosterFollowing=0;
        else {addRosterCoaches(line);rosterFollowing--;}
      }
      // Standalone role-suffixed names are explicit too; ordinary prose is not.
      if(/^[^、,，／/|｜&＆\s:：]{2,38}\s*(?:コーチ|coaches?|監督|指導者|講師)\s*$/i.test(line))addRosterCoaches(line);
      const label=line.match(/^(?:[【\[（(]\s*)?(?:コーチ(?:陣)?|coaches?|監督|指導者|講師)(?:[】\]）)])?\s*(?:[:：\-－]\s*|\s+)(.*)$/i);
      const wrapped=line.match(/^[【\[（(]\s*(?:コーチ(?:陣)?|coaches?|監督|指導者|講師)\s*[】\]）)]\s*(.*)$/i);
      const heading=/^(?:[【\[（(]\s*)?(?:コーチ(?:陣)?|coaches?|監督|指導者|講師)(?:[】\]）)])?\s*[:：]?$/i.test(line);
      if(label||wrapped||heading){following=4;lines.push(line);if(label?.[1]||wrapped?.[1])add(label?.[1]||wrapped?.[1]);continue;}
      if(!following)continue;
      if(/^(?:[【\[（(]?\s*(?:参加者|メンバー|出演者|ゲスト|配信|お知らせ|注意事項|概要|ハッシュタグ|タグ|スポンサー|主催)|#{2,}|[-=]{3,})/i.test(line)){
        following=0;continue;
      }
      lines.push(line);add(line.replace(/^[-*・●★☆]\s*/,'').replace(/^\d+[.)．]\s*/,''));
      following--;
    }
    return {names:[...names].slice(0,6),handles:[...handles].slice(0,6),description:lines.join('\n')};
  }

  function povNameMatches(channel,person) {
    const clean=s=>String(s||'').normalize('NFKC').toLowerCase()
      .replace(/\((?:official|公式|にじさんじ)[^)]*\)|【[^】]*】|\[[^\]]*\]/gi,'')
      .replace(/[\s\u3000・_\-‐—|｜]/g,'');
    const a=clean(channel),b=clean(person);
    return !!(a&&b&&a.length>=3&&b.length>=3&&(a.includes(b)||b.includes(a)));
  }

  function povEventMatches(video,event) {
    const text=String(video?.title||'')+' '+String(video?.description||'').slice(0,2200);
    const tidy=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[#\s\u3000]/g,'');
    return !!(event&&tidy(event).length>=4&&tidy(text).includes(tidy(event)));
  }

  function povYoutubeDuration(s) {
    const m=String(s||'').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
    return m?Number(m[1]||0)*86400+Number(m[2]||0)*3600+Number(m[3]||0)*60+Number(m[4]||0):0;
  }

  function povYoutubeVideo(item) {
    const live=item?.liveStreamingDetails||{},snippet=item?.snippet||{};
    // Published date and file duration alone must never turn a Short/clip into a stream.
    const start=live.actualStartTime||'',end=live.actualEndTime||'';
    const dur=povYoutubeDuration(item?.contentDetails?.duration);
    const actualDuration=Date.parse(end)-Date.parse(start);
    const verified=!!(start&&end&&Number.isFinite(actualDuration)&&actualDuration>=600000&&dur>=600);
    return {id:item?.id,title:snippet.title||'',description:snippet.description||'',
      type:verified?'stream':'video',
      channel_id:snippet.channelId||'',channel:{id:snippet.channelId||'',name:snippet.channelTitle||''},
      start_actual:start,end_actual:end,duration:dur,
      available_at:start||snippet.publishedAt||'',topic_id:'',
      povTimeVerified:verified};
  }

  function attachPovSupplement(source,baseline,syncOffset,youtubeMode=false,holodexVideos=[]) {
    const area=youtubeMode?$('#npf-yt-results'):$('#npf-result-area',state.sheet);
    if(!area)return;
    // Search may be run repeatedly without reloading a YouTube watch page.
    area.parentElement?.querySelector('#npf-pov-supplement')?.remove();
    const section=document.createElement('section');
    section.id='npf-pov-supplement';
    section.style.cssText='border:1px solid #55617b;border-radius:12px;padding:12px;margin:15px 0;background:#151b25;color:#edf2f7;';
    const start=document.createElement('button');start.type='button';start.className='npf-primary';
    start.textContent='🔎 未発見の視点を追加検索';
    start.style.cssText='min-height:44px;width:100%;font-size:13px;';
    const controls=document.createElement('div');controls.hidden=true;
    const notice=document.createElement('p');notice.style.cssText='font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;';
    const query=document.createElement('input');query.className='npf-input';query.maxLength=120;
    query.placeholder='YouTubeで手動検索する語（イベント名・参加者名など）';query.value=String(source.topic_id||'').slice(0,100);
    const ytKey=document.createElement('input');ytKey.className='npf-input';ytKey.type='password';
    ytKey.placeholder='YouTube Data APIキー（初回のみ入力）';ytKey.autocomplete='off';
    const forgetKey=document.createElement('button');forgetKey.type='button';forgetKey.className='npf-ghost';
    forgetKey.textContent='保存したYouTube APIキーを解除';forgetKey.style.cssText='font-size:11px;margin:6px 0;';
    forgetKey.addEventListener('click',async()=>{if(!confirm('この端末に保存したYouTube APIキーを解除しますか？'))return;await gmSet(KEY_YT_API,'');ytKey.value='';ytKey.placeholder='YouTube Data APIキー（初回のみ入力）';notice.textContent='保存済みYouTube APIキーを解除しました';});
    void gmGet(KEY_YT_API,'').then(saved=>{if(saved)ytKey.placeholder='YouTube APIキー保存済み（変更するときだけ入力）';});
    const channelInput=document.createElement('input');channelInput.className='npf-input';channelInput.maxLength=180;
    channelInput.placeholder='参加者のチャンネルURL / @ハンドル（任意）';channelInput.autocomplete='off';
    channelInput.setAttribute('aria-label','参加者のYouTubeチャンネルURLまたはハンドル');
    const searchLink=document.createElement('a');searchLink.target='_blank';searchLink.rel='noopener noreferrer';
    searchLink.style.cssText='display:block;color:#b9d4ff;margin:8px 0;font-size:12px;';
    const updateLink=()=>{
      const q=query.value.trim()||[source.topic_id,source.title].filter(Boolean).join(' ').slice(0,100);
      searchLink.href='https://www.youtube.com/results?search_query='+encodeURIComponent(q);
      searchLink.textContent='↗ YouTubeで「'+q.slice(0,65)+'」を検索（APIキー不要）';
    };
    query.addEventListener('input',updateLink);updateLink();
    const results=document.createElement('div');
    const run=document.createElement('button');run.type='button';run.className='npf-primary';run.textContent='追加候補を探す';
    run.style.cssText='min-height:44px;margin-top:9px;';
    const help=document.createElement('p');help.style.cssText='font-size:11px;line-height:1.5;color:#b9c7dd;';
    help.textContent='概要欄の参加者・コーチ／監督・企画名を自動抽出し、元配信と同時刻の選手・コーチ配信を探します。時間の重ならない動画はこの他視点一覧に表示しません。YouTube APIキーは初回だけ入力し、この端末に保存します（pCloud対象外）。';
    controls.append(help,searchLink,ytKey,forgetKey,run,notice,results);
    section.append(start,controls);area.after(section);
    start.addEventListener('click',()=>{controls.hidden=!controls.hidden;start.textContent=controls.hidden?'🔎 未発見の視点を追加検索':'🔎 追加検索を閉じる';});
    // Include *all* first-pass Holodex video IDs, not just displayed/matched ones.
    const known=new Set([source.id,...baseline.map(m=>m.v.id),...holodexVideos.map(v=>v.id)]),seen=new Map();
    let trustedChannelIds=new Set(),trustedCoachIds=new Set(),rejected=0,duplicateCount=0,checked=0,unresolved=0;
    const reviewLinks=new Map();
    let manualMatches=[];
    function display() {
      results.replaceChildren();
      const items=[...seen.values()].sort((a,b)=>Number(b.direct)-Number(a.direct)||Number(b.match?.related)-Number(a.match?.related));
      if(!items.length&&!reviewLinks.size)results.textContent='追加候補は未発見です。自動取得できた参加者・企画名や検索件数を上の診断で確認してください。';
      for(const row of items) {
        if(!section.isConnected)break;
        const v=row.video,match=row.match;
        const card=document.createElement('article');card.style.cssText='border-top:1px solid #46516b;padding:10px 0;font-size:12px;';
        const title=document.createElement('strong');title.textContent=v.title||'動画 '+v.id;title.style.cssText='display:block;overflow-wrap:anywhere;';
        const info=document.createElement('div');info.textContent=channelName(v)+' ／ '+row.reason+(match?' ／ 同時刻の重なり '+fmtDuration(match.overlap):row.coach?' ／ 同時刻ではないため同期対象外':' ／ 配信日時を確認できません');
        info.style.cssText='margin:5px 0;color:#b9c7dd;';
        const matchedSecond=match?correctedCandidateOffset(source,match):0;
        const open=document.createElement('a');open.href=youtubeUrl(v.id);
        open.target='_blank';open.rel='noopener noreferrer';open.textContent=match?'↗ 重なり時刻の5秒前から開く':'↗ 動画を確認する';
        if(match) bindYoutubePovTimeLink(open,v.id,matchedSecond);
        open.style.cssText='display:inline-block;color:#b9d4ff;margin:4px 12px 4px 0;';
        card.append(title,info,open);
        if(match) {
          const add=document.createElement('button');add.type='button';add.className='npf-ghost';
          add.textContent='確認して他視点一覧に追加';add.style.cssText='min-height:38px;margin:4px 0;';
          add.addEventListener('click',()=>{
            if(manualMatches.some(m=>m.v.id===v.id))return;
            match.related=true;match.reasons=[...new Set([...match.reasons,'手動確認した候補'])];
            manualMatches.push(match);
            if(youtubeMode)renderYoutubeMatches(source,[...baseline,...manualMatches],syncOffset);
            else renderMatches(source,[...baseline,...manualMatches],syncOffset);
            add.textContent='✅ この画面の一覧に追加済み';add.disabled=true;
          });card.append(add);
        }
        results.append(card);
      }
      if(reviewLinks.size){
        const heading=document.createElement('p');heading.textContent='🔎 概要欄の直接リンク（配信日時未確認・他視点とは未確定）';
        heading.style.cssText='font-size:12px;font-weight:700;margin:14px 0 6px;';results.append(heading);
        for(const [id,reason] of [...reviewLinks].slice(0,8)){
          const link=document.createElement('a');link.href=youtubeUrl(id);link.target='_blank';link.rel='noopener noreferrer';
          link.textContent='↗ 動画を確認する：'+id+'（'+reason+'）';
          link.style.cssText='display:block;color:#b9d4ff;font-size:12px;margin:6px 0;overflow-wrap:anywhere;';results.append(link);
        }
      }
    }
    function remember(v,reason,direct=false,clue=null) {
      const id=v?.id;
      if(!id||! /^[A-Za-z0-9_-]{11}$/.test(id))return;
      if(known.has(id)||seen.has(id)){duplicateCount++;return;}
      checked++;
      const reject=()=>{rejected++;};
      if(/(?:#?shorts?\b|切り抜き|クリップ|ダイジェスト|\bclip\b|#dance)/i.test(String(v.title||'')))return reject();
      const verified=Object.hasOwn(v,'povTimeVerified')?v.povTimeVerified:String(v.type||'').toLowerCase()==='stream';
      const cs=startOf(v),ce=endOf(v);
      if(!verified||!cs||!ce||!Number.isFinite(+cs)||!Number.isFinite(+ce)||(+ce-+cs)<600000){
        if(direct&&reviewLinks.size<8)reviewLinks.set(id,reason);
        return reject();
      }
      const match=buildMatches(source,[v],syncOffset)[0]||null;
      const isCoach=clue?.role==='coach'||trustedCoachIds.has(channelId(v));
      const coachNamed=isCoach&&!!clue?.person&&povNameMatches(channelName(v),clue.person);
      const coachLinked=trustedCoachIds.has(channelId(v));
      // This panel is for simultaneous POVs. Searching for a coach's archives
      // is useful, but a NON-overlapping archive must not appear in its results.
      // Preserve overlapping coach streams (including the YasTube Fuwa match).
      if(!match||match.overlap<180)return reject();
      const srcGame=researchGameFromText(source.title||'',source.topic_id||'');
      const candGame=researchGameFromText(v.title||'',v.topic_id||'');
      if(srcGame&&candGame&&normalizeResearchText(srcGame)!==normalizeResearchText(candGame))return reject();
      const person=clue?.person||'';
      const event=clue?.event||'';
      const named=!!person&&povNameMatches(channelName(v),person);
      const eventMatched=!!event&&povEventMatches(v,event);
      const sourceNamed=String(v.description||'').includes(channelName(source))&&channelName(source).length>=4;
      const trusted=trustedChannelIds.has(channelId(v));
      // Event-only matches require both a distinctive event AND compatible game
      // (or a source-channel mention). A generic game title is never enough.
      const eventLead=eventMatched&&(sourceNamed||!!(srcGame&&candGame&&normalizeResearchText(srcGame)===normalizeResearchText(candGame)));
      if(!direct&&!trusted&&!named&&!eventLead&&!coachNamed&&!coachLinked)return reject();
      const evidence=isCoach&&(coachNamed||coachLinked)?'🎓 コーチの配信':direct?'概要欄の直接リンク':trusted?'概要欄の参加者チャンネル':named?'概要欄の参加者名とチャンネル名一致':'企画名＋同ゲーム・同時間帯';
      seen.set(id,{video:v,match,reason:evidence+'（関連は要確認）',direct,coach:isCoach});
    }

    async function youtubeApi(path,key){
      const res=await gmRequest({method:'GET',url:'https://www.googleapis.com/youtube/v3/'+path+(path.includes('?')?'&':'?')+'key='+encodeURIComponent(key),
        headers:{Accept:'application/json'},timeout:22000,responseType:'text'});
      let data;try{data=JSON.parse(res.responseText||res.response||'{}');}catch{throw Error('YouTube APIの応答を解析できません');}
      if(res.status!==200||data.error)throw Error('YouTube API '+res.status+'：'+String(data.error?.message||'検索できません').slice(0,110));
      return data;
    }
    async function ytDetails(ids,key,reason,direct=false,clue=null){
      const unchecked=[...new Set(ids)].filter(id=>id&&!known.has(id)&&!seen.has(id));
      for(let i=0;i<unchecked.length;i+=50){
        const data=await youtubeApi('videos?'+new URLSearchParams({part:'snippet,contentDetails,liveStreamingDetails',id:unchecked.slice(i,i+50).join(',')}),key);
        for(const item of data.items||[])remember(povYoutubeVideo(item),reason,direct,clue);
      }
    }
    async function ytSearch(params,key,reason,clue=null){
      const p=new URLSearchParams({part:'snippet',type:'video',eventType:'completed',maxResults:'20',order:'date',...params});
      const data=await youtubeApi('search?'+p,key);
      await ytDetails((data.items||[]).map(x=>x.id?.videoId).filter(Boolean),key,reason,false,clue);
    }
    run.addEventListener('click',async()=>{
      if(run.disabled)return;
      run.disabled=true;seen.clear();manualMatches=[];results.replaceChildren();
      const enteredKey=ytKey.value.trim();ytKey.value='';
      const key=enteredKey||String(await gmGet(KEY_YT_API,'')||'').trim();
      if(!key){notice.textContent='自動でYouTubeを検索するには、最初の一度だけYouTube APIキーを入力してください。';run.disabled=false;return;}
      try {
        notice.textContent='元動画の概要欄・参加者名・企画名を自動取得中…';
        // Verify the entered key before storing it. Never write it into the DB,
        // source code, logs, URLs displayed in UI, or pCloud backup payload.
        const src=await youtubeApi('videos?'+new URLSearchParams({part:'snippet',id:source.id}),key);
        if(enteredKey){await gmSet(KEY_YT_API,enteredKey);ytKey.placeholder='YouTube APIキー保存済み（変更するときだけ入力）';}
        const freshDescription=String(src.items?.[0]?.snippet?.description||'');
        let detailed=source;
        if(!source.description||!Array.isArray(source.mentions)||!source.mentions.length){
          const hd=await apiGet('/videos?'+new URLSearchParams({id:source.id,include:'description,mentions',limit:'1'})).catch(()=>[]);
          if(Array.isArray(hd)&&hd[0])detailed={...source,...hd[0]};
        }
        const enriched={...detailed,description:freshDescription||detailed.description||''};
        const clues=povDescriptionClues(enriched);
        const auto=povAutomaticClues(enriched);
        const coach=povCoachClues(enriched);
        const coachLinks=povDescriptionClues({...enriched,description:coach.description,mentions:[]});
        const ids=new Set([...clues.channelIds,...coachLinks.channelIds]);
        const handles=new Set([...clues.handles,...coach.handles,...coachLinks.handles]);
        trustedCoachIds=new Set(coachLinks.channelIds);
        const ss=startOf(source),se=endOf(source);
        if(!ss||!se||!Number.isFinite(+ss)||!Number.isFinite(+se))throw Error('元動画の配信日時を確認できません');
        const from=new Date(+ss-30*86400000).toISOString(),to=new Date(+se+3*86400000).toISOString();
        for(const handle of [...handles].slice(0,8)){
          try{
            const data=await youtubeApi('channels?'+new URLSearchParams({part:'id',forHandle:'@'+handle}),key);
            const id=data.items?.[0]?.id;
            if(/^UC[A-Za-z0-9_-]{22}$/.test(id)){ids.add(id);if(coach.handles.includes(handle)||coachLinks.handles.includes(handle))trustedCoachIds.add(id);}else unresolved++;
          }catch(e){unresolved++;console.warn('[NPF POV handle lookup]',String(e?.message||e));}
        }
        ids.delete(channelId(source));trustedChannelIds=new Set([...ids].slice(0,8));
        notice.textContent='参加者：'+(auto.names.join('、')||'未記載')+' ／ コーチ：'+(coach.names.join('、')||'未記載')+' ／ 企画名：'+(auto.events.join('、')||'未記載')+'。関連アーカイブを照合中…';
        for(const id of clues.videoIds){
          try{remember(await apiGet('/videos/'+encodeURIComponent(id)),'概要欄の動画URL',true);}
          catch(e){console.debug('[NPF POV direct link not on Holodex]',id);}
        }
        await ytDetails(clues.videoIds.slice(0,12),key,'概要欄の動画URL（YouTube照合）',true);
        // Channels explicitly in the description are a targeted search, not a
        // site-wide query. One failed provider must not abort all other leads.
        for(const ch of trustedChannelIds){
          try{
            const p=new URLSearchParams({channel_id:ch,type:'stream',status:'past',include:'live_info,mentions',from:new Date(+ss-86400000).toISOString(),to:new Date(+se+86400000).toISOString(),limit:'50'});
            for(const v of await apiGet('/videos?'+p))remember(v,'概要欄のチャンネル',false,{role:trustedCoachIds.has(ch)?'coach':'participant',event:auto.events[0]||''});
          }catch(e){console.warn('[NPF POV Holodex channel]',ch,String(e?.message||e));}
        }
        let searches=0,searchFailures=0;
        async function boundedSearch(params,reason,clue){
          if(searches>=8)return;
          searches++;
          try{await ytSearch({publishedAfter:from,publishedBefore:to,...params},key,reason,clue);}
          catch(e){searchFailures++;console.warn('[NPF POV YouTube search]',reason,String(e?.message||e));
            if(/quota|403|429|exceeded|limit/i.test(String(e?.message||e)))throw e;}
        }
        const event=auto.events[0]||'';
        for(const ch of [...trustedChannelIds].slice(0,3))
          await boundedSearch({channelId:ch},trustedCoachIds.has(ch)?'コーチのチャンネル':'参加者のチャンネル',{role:trustedCoachIds.has(ch)?'coach':'participant',event});
        // Reserve up to two named searches for explicitly labelled coaches,
        // including streamers absent from Holodex or without channel links.
        for(const person of coach.names.slice(0,2)){
          if(searches>=8)break;
          const q=[person,event||source.topic_id||''].filter(Boolean).join(' ');
          const before=seen.size;
          await boundedSearch({q},'概要欄のコーチ名から自動検索',{person,event,role:'coach'});
          // A coach's archive may omit the event name entirely.
          if(seen.size===before&&event&&searches<8)
            await boundedSearch({q:person},'コーチ名で再検索',{person,event,role:'coach'});
        }
        // A name+event query can find unregistered participants; a fallback
        // name-only query covers titles that omit the event name altogether.
        for(const person of auto.names.slice(0,3)){
          if(searches>=8)break;
          const before=seen.size;
          await boundedSearch({q:[person,event].filter(Boolean).join(' ')},'概要欄の参加者名から自動検索',{person,event});
          if(seen.size===before&&event&&searches<8)
            await boundedSearch({q:person},'参加者名で再検索',{person});
        }
        if(event&&searches<8){
          const game=String(source.topic_id||'').slice(0,45);
          await boundedSearch({q:[event,game].filter(Boolean).join(' ')},'企画名から自動検索',{event});
        }
        const linkQuery=[event,auto.names[0],source.topic_id].filter(Boolean).join(' ').trim()||source.title||'';
        searchLink.href='https://www.youtube.com/results?search_query='+encodeURIComponent(linkQuery.slice(0,120));
        searchLink.textContent='↗ YouTubeの検索結果を開く（'+linkQuery.slice(0,55)+'）';
        notice.textContent='自動検索完了：追加候補 '+seen.size+'件 ／ 要確認の直接リンク '+reviewLinks.size+'件。'+
          '概要欄の参加者 '+auto.names.length+'人、コーチ '+coach.names.length+'人、企画名 '+auto.events.length+'件、関連チャンネル '+trustedChannelIds.size+'件。'+
          'YouTube検索 '+searches+'回、既存・重複 '+duplicateCount+'件、条件外 '+rejected+'件。'+
          (unresolved?' 未解決ハンドル '+unresolved+'件。':'')+
          (searchFailures?' 一部の検索に失敗 '+searchFailures+'件。':'')+
          (!auto.names.length&&!auto.events.length&&!trustedChannelIds.size?' 元動画に参加者や企画名の手がかりが見つからず、検索対象を特定できませんでした。':'');
        display();
      }catch(e){notice.textContent='⚠️ 追加検索を途中で停止：'+String(e?.message||e)+'。取得済み候補は表示します。';display();}
      finally{run.disabled=false;}
    });
  }

  async function showOtherPOVs(videoId) {
    if (!(await ensureApiKey())) return;
    const runToken = ++povSearchRunToken;

    const rawSync = state.syncPoints?.[videoId];
    const syncOffset = Number.isFinite(Number(rawSync)) ? Number(rawSync) : null;
    const syncLabel = syncOffset != null ? formatClock(syncOffset) : null;

    openSheet(`<div class="npf-loading">${
      syncLabel
        ? `${escapeHtml(syncLabel)} の瞬間に対応する別視点を探しています…`
        : '元アーカイブと同時間帯の配信を探しています…'
    }</div>`);

    try {
      // lang=ja を付けるとHolodex側の追加メタ情報も取得可能。
      const source = await apiGet(`/videos/${encodeURIComponent(videoId)}?lang=ja`);
      const ss = startOf(source), se = endOf(source);

      if (!ss || !se) {
        throw new Error('このアーカイブの配信時間をHolodexから取得できませんでした');
      }

      const syncMoment = syncOffset != null
        ? new Date(ss.getTime() + syncOffset * 1000)
        : null;

      $('.npf-body', state.sheet).innerHTML = `
        <div class="npf-source">
          <div class="npf-source-title">${escapeHtml(source.title || videoId)}</div>
          <div class="npf-channel">${escapeHtml(channelName(source))}</div>
          <div class="npf-meta">${fmtDate(ss)} ～ ${fmtDate(se)} ・ ${fmtDuration((se - ss) / 1000)}</div>
          ${syncOffset != null ? `
            <div class="npf-sync-note">
              ⏱ コメント ${escapeHtml(syncLabel)} → 実時刻 ${escapeHtml(fmtDate(syncMoment))}
              <br>相手視点もこの瞬間に合わせます
            </div>` : ''}
          <div class="npf-toolbar">
            <button id="npf-fav-source" class="npf-ghost" type="button">
              ${isFavorite(source) ? '★ このチャンネルはお気に入り' : '☆ このチャンネルをお気に入り'}
            </button>
            <button id="npf-open-source" class="npf-ghost" type="button">
              ${syncOffset != null ? `${escapeHtml(syncLabel)}から元視点を開く` : 'YouTubeで開く'}
            </button>
            ${syncOffset != null ? `
              <button id="npf-clear-sync" class="npf-ghost" type="button">同期位置を解除</button>
            ` : ''}
          </div>
        </div>
        <div id="npf-result-area" class="npf-loading">候補を取得中…</div>
      `;

      $('#npf-fav-source', state.sheet).addEventListener('click', async (e) => {
        await toggleFavorite(source, e.currentTarget);
        e.currentTarget.textContent = isFavorite(source)
          ? '★ このチャンネルはお気に入り'
          : '☆ このチャンネルをお気に入り';
      });

      $('#npf-open-source', state.sheet).addEventListener('click', () => {
        void openYoutubeAtExactTime(source.id, syncOffset || 0);
      });

      $('#npf-clear-sync', state.sheet)?.addEventListener('click', async () => {
        delete state.syncPoints[videoId];
        await gmSet(KEY_SYNC, state.syncPoints);
        updateInlineButtonLabels(videoId);
        updateTimestampSelection(videoId);
        showOtherPOVs(videoId);
      });

      const serverHits = [];
      const [candidates] = await Promise.all([
        fetchCandidates(source),
        fetchServerPovs(source, syncOffset, batch => serverHits.push(...batch), () => runToken === povSearchRunToken)
          .catch(e => console.warn('[NRH POV server]', e))
      ]);
      const byId = new Map(candidates.map(v => [v.id,v]));
      for (const v of serverHits) if (!byId.has(v.id)) byId.set(v.id,v);
      candidates.splice(0,candidates.length,...byId.values());
      if (runToken !== povSearchRunToken) return;
      let matches = buildMatches(source, candidates, syncOffset);
      renderMatches(source, matches, syncOffset);
      attachPovSupplement(source, matches, syncOffset, false, candidates);

      // Do not block the first result screen on optional participant-link
      // recovery. Fill missing explicit participants in the background.
      void fetchPovExplicitGapCandidates(source, candidates).then(extra => {
        if (runToken !== povSearchRunToken || !extra.length) return;
        const mergedMap = new Map(candidates.map(v => [v.id,v]));
        for (const v of extra) if (v?.id) mergedMap.set(v.id,v);
        const merged = [...mergedMap.values()];
        matches = buildMatches(source, merged, syncOffset);
        renderMatches(source, matches, syncOffset);
      }).catch(e => console.debug('[NRH POV gap background]', String(e?.message || e)));
    } catch (err) {
      console.error('[NPF]', err);
      $('.npf-body', state.sheet).innerHTML = `
        <div class="npf-error">
          ${escapeHtml(err?.message || '別視点検索に失敗しました')}
          <div style="margin-top:10px">
            <button id="npf-open-settings-error" class="npf-ghost" type="button">設定を開く</button>
          </div>
        </div>`;
      $('#npf-open-settings-error', state.sheet)?.addEventListener('click', openSettings);
    }
  }

  // POV search: channel membership comes from the verified *current* fan-Wiki
  // roster, not from the Holodex search org (which can include guest streams).
  function povChannelGroup(video) {
    if (!researchRoster.ready) return 'unknown';
    const ch = video?.channel || {};
    const names = [ch.name, ch.english_name, video?.channel_name]
      .map(researchRosterKey).filter(Boolean);
    if (names.some(name => researchRoster.names.has(name))) return 'nijisanji';
    // An explicit Nijisanji org and a missing name/alias is an unresolved
    // roster match, not proof of being outside.
    if (!names.length || /^(?:nijisanji|にじさんじ)$/i.test(String(ch.org || '').trim()))
      return 'unknown';
    return 'outside';
  }

  function povNijisanjiPriority(video) {
    if (!video) return false;
    if (video._npfNijisanjiSearchHit === true) return true;
    const org = [video?.channel?.org, video?.channel?.organization, video?.org, video?.organization]
      .filter(Boolean).join(' ');
    if (/nijisanji|にじさんじ/i.test(org)) return true;
    return researchRoster.ready && povChannelGroup(video) === 'nijisanji';
  }

  function mergePovCandidate(map, video) {
    if (!map || !video?.id) return;
    const previous = map.get(video.id);
    if (previous?._npfNijisanjiSearchHit) video._npfNijisanjiSearchHit = true;
    if (previous?._npfFavoriteTarget) video._npfFavoriteTarget = true;
    if (previous?._npfExplicitParticipant) video._npfExplicitParticipant = true;
    map.set(video.id, video);
  }
  function povGroupPass(video, filter) {
    return filter === 'all' || povChannelGroup(video) === filter;
  }

  function povAttachFilter(area, active, onSelect) {
    if (!area) return;
    const bar = document.createElement('div');
    bar.className = 'npf-pov-org-filter';
    bar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:7px 0 12px;';
    const label = document.createElement('span');
    label.textContent = '投稿者の所属';
    label.style.cssText = 'font-size:12px;font-weight:700;color:inherit;margin-right:2px;';
    bar.appendChild(label);
    for (const [mode, title] of [['all','すべて'],['nijisanji','にじさんじ'],['outside','にじさんじ以外']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = title;
      button.style.cssText = 'border:1px solid #6b7490;border-radius:9px;padding:8px 10px;min-height:36px;font-size:12px;font-weight:750;cursor:pointer;color:#fff;background:#354158;';
      if (mode === active) button.style.cssText += 'background:#5368d8;border-color:#a4b2ff;';
      button.setAttribute('aria-pressed', String(mode === active));
      button.addEventListener('click', async () => {
        if (mode === active) return;
        if (mode !== 'all' && !researchRoster.ready) {
          button.disabled = true;
          label.textContent = 'Wiki名簿を確認中…';
          try {
            if (!(await ensureResearchRoster())) {
              label.textContent = `所属名簿を取得できません：${researchRoster.error || '再試行してください'}`;
              toast('Wiki名簿を取得できません。所属フィルターは適用していません');
              return;
            }
          } catch (err) {
            label.textContent = `名簿の確認失敗：${err?.message || err}`;
            return;
          } finally { button.disabled = false; }
        }
        onSelect(mode);
      });
      bar.appendChild(button);
    }
    area.prepend(bar);
  }

  function renderMatches(source, matches, syncOffset = null, povOrgFilter = 'all') {
    const area = $('#npf-result-area', state.sheet);
    if (!area) return;

    const related = sortPovForDisplay(matches.filter(m => m.related && povGroupPass(m.v, povOrgFilter)));
    const others = [];
    const hasSync = syncOffset != null && Number.isFinite(Number(syncOffset));
    let showOthers = true;

    function draw() {
      const visible = showOthers ? [...related, ...others] : related;

      if (!visible.length) {
        area.className = '';
        area.innerHTML = `
          <div class="npf-empty">
            関連性の高い別視点は見つかりませんでした。<br>
            ${hasSync
              ? `ただし ${formatClock(syncOffset)} の瞬間に配信中だった他チャンネルは ${others.length}件あります。`
              : `同時間帯の他チャンネルは ${others.length}件あります。`}
          </div>
          ${others.length ? `
            <div class="npf-more-row">
              <button id="npf-show-others" class="npf-ghost" type="button">同時刻のその他 ${others.length}件を見る</button>
            </div>` : ''}
        `;
        povAttachFilter(area, povOrgFilter, mode => renderMatches(source, matches, syncOffset, mode));
      $('#npf-show-others', area)?.addEventListener('click', () => {
          showOthers = true;
          draw();
        });
        return;
      }

      const eventCount = visible.filter(m => m.event).length;
      const favCount = visible.filter(m => m.favorite).length;

      area.className = '';
      area.innerHTML = `
        <div class="npf-meta" style="margin:0 0 9px">
          ${showOthers ? `${visible.length}視点` : `関連候補 ${related.length}視点`}
          ${eventCount ? `・同イベント ${eventCount}` : ''}
          ${favCount ? `・お気に入り ${favCount}` : ''}
          ${hasSync ? `・${formatClock(syncOffset)} の瞬間に配信中` : ''}
        </div>
        <div class="npf-results">
          ${visible.map((m, idx) => `
            <article class="npf-card ${m.favorite ? 'npf-fav' : ''}" data-idx="${idx}">
              <div>
                <div class="npf-card-title">${escapeHtml(m.v.title || '')}</div>
                <div class="npf-channel">${escapeHtml(channelName(m.v))}</div>
                <div class="npf-badges">
                  <span class="npf-badge">重なり ${fmtDuration(m.overlap)}</span>
                  <span class="npf-badge">${fmtDate(m.cs)}開始</span>
                  ${m.related && m.reasons.length
                    ? `<span class="npf-badge relation">${escapeHtml(m.reasons.join(' / '))}</span>`
                    : ''}
                  ${m.event ? '<span class="npf-badge event">同イベント候補</span>' : ''}
                  ${!m.related ? '<span class="npf-badge">同時刻・同ゲーム／参加者未確認</span>' : ''}
                </div>
                ${hasSync ? `
                  <div class="npf-cal-row">
                    <span class="npf-cal-label">同期補正 ${calibrationFor(source, m.v) > 0 ? '+' : ''}${calibrationFor(source, m.v)}秒</span>
                    <button class="npf-cal-btn" type="button" data-idx="${idx}" data-delta="-30">−30秒</button>
                    <button class="npf-cal-btn" type="button" data-idx="${idx}" data-delta="-10">−10秒</button>
                    <button class="npf-cal-btn" type="button" data-idx="${idx}" data-delta="10">+10秒</button>
                    <button class="npf-cal-btn" type="button" data-idx="${idx}" data-delta="30">+30秒</button>
                    ${calibrationFor(source, m.v) ? `<button class="npf-cal-btn active" type="button" data-idx="${idx}" data-reset="1">リセット</button>` : ''}
                  </div>` : ''}
              </div>
              <div class="npf-actions">
                <button class="npf-primary npf-open-point" type="button" data-idx="${idx}">
                  ${hasSync ? `同じ瞬間 ${formatClock(correctedCandidateOffset(source, m))}` : '重なり開始から'}
                </button>
                <button class="npf-star npf-toggle-fav" type="button" data-idx="${idx}">
                  ${m.favorite ? '★ お気に入り' : '☆ お気に入り'}
                </button>
                <button class="npf-ghost npf-open-start" type="button" data-idx="${idx}">最初から</button>
              </div>
            </article>
          `).join('')}
        </div>
        ${others.length ? `
          <div class="npf-more-row">
            <button id="npf-toggle-others" class="npf-ghost" type="button">
              ${showOthers ? '関連候補だけに戻す' : `同時刻のその他 ${others.length}件も表示`}
            </button>
          </div>` : ''}
      `;

      povAttachFilter(area, povOrgFilter, mode => renderMatches(source, matches, syncOffset, mode));
      $$('.npf-open-point', area).forEach(btn => {
        btn.addEventListener('click', () => {
          const m = visible[Number(btn.dataset.idx)];
          void openYoutubeAtPovTime(m.v.id, correctedCandidateOffset(source, m));
        });
      });

      $$('.npf-open-start', area).forEach(btn => {
        btn.addEventListener('click', () => {
          const m = visible[Number(btn.dataset.idx)];
          void openYoutubeAtExactTime(m.v.id, 0);
        });
      });

      $$('.npf-toggle-fav', area).forEach(btn => {
        btn.addEventListener('click', async () => {
          const m = visible[Number(btn.dataset.idx)];
          await toggleFavorite(m.v, btn);
          m.favorite = isFavorite(m.v);

          const card = btn.closest('.npf-card');
          if (card) card.classList.toggle('npf-fav', m.favorite);
        });
      });

      $$('.npf-cal-btn', area).forEach(btn => {
        btn.addEventListener('click', async () => {
          const m = visible[Number(btn.dataset.idx)];
          if (!m) return;
          const value = btn.dataset.reset === '1'
            ? await adjustCalibration(source, m.v, 0, true)
            : await adjustCalibration(source, m.v, Number(btn.dataset.delta || 0));
          toast(`${channelName(m.v)}：このアーカイブの同期補正を ${value > 0 ? '+' : ''}${value}秒 にしました`);
          draw();
        });
      });

      $('#npf-toggle-others', area)?.addEventListener('click', () => {
        showOthers = !showOthers;
        draw();
      });
    }

    draw();
  }


  // ---------- YouTube research helper ----------
  let youtubeTimer = null;
  let youtubeLastVideoId = '';
  let mobileYoutubeTab = 'pov';

  function isYoutubeHost() {
    return /(^|\.)youtube\.com$/i.test(location.hostname);
  }

  function isMobileYoutubeUi() {
    // iPadOS Safari can advertise itself as desktop Mac Safari on www.youtube.com.
    // In that mode the width is often >900px and the UA omits "iPad", so the
    // normal desktop boot waits for GM storage / IndexedDB before showing NIJI.
    // A touch-capable MacIntel platform distinguishes iPadOS Safari from Mac Safari.
    const ipadDesktopMode = navigator.platform === 'MacIntel'
      && Number(navigator.maxTouchPoints || 0) > 1;
    return isYoutubeHost() && (location.hostname === 'm.youtube.com'
      || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
      || ipadDesktopMode
      || (navigator.maxTouchPoints > 1 && window.innerWidth <= 900));
  }


  // Ctrl+C on YouTube video pages toggles YouTube's own comments and
  // live chat/replay. Preserve normal copy if a selection or editor has focus.
  const YOUTUBE_COMMENT_HIDE_CLASS = 'npf-yt-comments-hidden';
  const YOUTUBE_COMMENT_STYLE_ID = 'npf-yt-comments-shortcut-style';
  let youtubeCommentShortcutInstalled = false;
  let youtubeCommentToastTimer = null;

  function isYoutubeCommentShortcutPage() {
    if (!isYoutubeHost()) return false;
    return location.pathname === '/watch'
      || /^\/(?:live|shorts)\/[A-Za-z0-9_-]{11}(?:\/|$)/.test(location.pathname);
  }

  function youtubeShortcutHasEditableTarget(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    for (const element of path) {
      if (!(element instanceof Element)) continue;
      if (element.matches('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],[role="combobox"]')
        || element.isContentEditable) return true;
    }
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && String(selection).length > 0) return true;
    return false;
  }

  function installYoutubeCommentShortcut() {
    if (!isYoutubeHost() || youtubeCommentShortcutInstalled) return;
    youtubeCommentShortcutInstalled = true;

    if (!document.getElementById(YOUTUBE_COMMENT_STYLE_ID)) {
      const css = document.createElement('style');
      css.id = YOUTUBE_COMMENT_STYLE_ID;
      css.textContent = [
        // Standard comments below a desktop watch video.
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-watch-flexy #comments',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-comments#comments',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-comments',
        // Native chat and chat replay alongside the video.
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-watch-flexy #chat',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-watch-flexy #chat-container',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-watch-flexy ytd-live-chat-frame',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-comments-section"]',
        // Mobile website and Shorts comments.
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytm-comments-section-renderer',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytm-comments-entry-point-header-renderer',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytm-live-chat-frame',
        'html.' + YOUTUBE_COMMENT_HIDE_CLASS + ' ytm-engagement-panel-section-list-renderer[target-id="engagement-panel-comments-section"]',
      ].join(',\n') + '{display:none!important;visibility:hidden!important;}';
      (document.head || document.documentElement).appendChild(css);
    }

    document.addEventListener('keydown', event => {
      const key = String(event.key || '').toLowerCase();
      if (!isYoutubeCommentShortcutPage() || event.defaultPrevented || event.repeat
        || event.isComposing || !event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
        || (key !== 'c' && event.code !== 'KeyC') || youtubeShortcutHasEditableTarget(event)) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      const hidden = document.documentElement.classList.toggle(YOUTUBE_COMMENT_HIDE_CLASS);

      // A small notice confirms the state without changing playback or
      // YouTube's own chat toggle. Hide the notice automatically.
      let note = document.getElementById('npf-yt-comments-shortcut-toast');
      if (!note) {
        note = document.createElement('div');
        note.id = 'npf-yt-comments-shortcut-toast';
        note.setAttribute('role', 'status');
        note.style.cssText = [
          'position:fixed','left:50%','bottom:90px','transform:translateX(-50%)',
          'padding:9px 14px','border-radius:999px',
          'background:rgba(20,20,20,.9)','color:white','font:700 13px/1.3 sans-serif',
          'z-index:2147483600','pointer-events:none','max-width:85vw','text-align:center'
        ].join(';');
        (document.body || document.documentElement).append(note);
      }
      note.textContent = hidden ? 'コメント欄・チャットを非表示（Ctrl+Cで戻す）'
        : 'コメント欄・チャットを再表示';
      note.style.display = 'block';
      clearTimeout(youtubeCommentToastTimer);
      youtubeCommentToastTimer = setTimeout(() => { note.style.display = 'none'; }, 1900);
    }, true);
  }

  function currentYoutubeVideoId() {
    if (!isYoutubeHost()) return null;
    const fromUrl = parseVideoIdFromUrl(location.href);
    if (fromUrl) return fromUrl;
    try {
      const u = new URL(location.href);
      const v = u.searchParams.get('v');
      return /^[A-Za-z0-9_-]{11}$/.test(v || '') ? v : null;
    } catch {
      return null;
    }
  }

  function youtubeVideoElement() {
    const videos = $$('video');
    if (!videos.length) return null;
    const playing = videos.find(v => !v.paused && v.readyState >= 1);
    if (playing) return playing;
    const visible = videos.find(v => {
      const r = v.getBoundingClientRect();
      return r.width > 200 && r.height > 100;
    });
    return visible || videos[0];
  }

  function youtubeTitle() {
    const candidates = [
      'ytd-watch-metadata h1 yt-formatted-string',
      '#title h1 yt-formatted-string',
      'h1.ytd-watch-metadata yt-formatted-string',
      'meta[name="title"]',
    ];
    for (const sel of candidates) {
      const el = $(sel);
      const value = el?.content || el?.textContent;
      if (String(value || '').trim()) return String(value).trim();
    }
    return String(document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  function youtubeChannelName() {
    const candidates = [
      'ytd-watch-metadata ytd-video-owner-renderer #channel-name a',
      'ytd-watch-metadata #owner #channel-name a',
      '#owner #channel-name a',
      'ytd-channel-name a',
    ];
    for (const sel of candidates) {
      const value = $(sel)?.textContent;
      if (String(value || '').trim()) return String(value).trim();
    }
    return '';
  }

  function youtubeCurrentSeconds() {
    const video = youtubeVideoElement();
    const n = Number(video?.currentTime || 0);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  }



  // ---------- Auto-translate YouTube's own comment translations ----------
  // Click only the native, currently-untranslated button on comments in view.
  // No third-party translation API, no change to live chat or reply expansion.
  function installYoutubeNativeCommentAutoTranslate() {
    if (!isYoutubeHost() || window.__nrhCommentAutoTranslateV1) return;
    window.__nrhCommentAutoTranslateV1 = true;
    const selector = [
      'ytd-comment-view-model .translate-button',
      'ytd-comment-view-model #translate-button',
      'ytd-comment-renderer .translate-button',
      'ytd-comment-renderer #translate-button',
      'ytd-comment-reply-renderer .translate-button',
      'ytd-comment-reply-renderer #translate-button'
    ].join(', ');
    const ownerSelector = 'ytd-comment-view-model, ytd-comment-renderer, ytd-comment-reply-renderer';
    const enabledPage = () => location.pathname === '/watch' ||
      /^\/live\/[A-Za-z0-9_-]{11}(?:\/|$)/.test(location.pathname) ||
      location.pathname.startsWith('/shorts/');
    let watched = new WeakSet();
    let clicked = new WeakSet();
    let currentRoute = location.pathname + location.search;
    let scanTimer = 0;

    function nativeTranslateTarget(node) {
      if (!node?.isConnected || clicked.has(node) || !node.closest(ownerSelector)) return null;
      if (node.closest('[hidden], [aria-hidden="true"]')) return null;
      const state = (node.getAttribute('state') || '').toLowerCase();
      if (state === 'toggled' || state === 'true') return null;
      const target = node.querySelector('button, tp-yt-paper-button, [role="button"]') || node;
      const label = [node.textContent, node.getAttribute('aria-label'),
        target.getAttribute('aria-label'), target.getAttribute('title')].join(' ').trim();
      // A translated comment may offer "Show original" at the same location.
      // Never auto-click that switch or undo a translation done by the user.
      if (/原文|元の文章|オリジナルを表示|show original|see original|view original|원문|원본 보기|查看原文/i.test(label)) return null;
      if (state !== 'untoggled' &&
          !/翻訳|translate|번역|翻译|翻譯/i.test(label)) return null;
      if (target.matches('[disabled], [aria-disabled="true"]')) return null;
      return target;
    }

    const visibleObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const node = entry.target;
        visibleObserver.unobserve(node);
        watched.delete(node);
        if (!enabledPage() || document.hidden) continue;
        const target = nativeTranslateTarget(node);
        if (!target) continue;
        clicked.add(node); // One click per comment; preserve manual "original" choice.
        try { target.click(); }
        catch (err) { console.debug('[NRH] native comment translation unavailable', err); }
      }
    }, { rootMargin:'0px 0px 180px 0px', threshold:0 });

    function scan() {
      if (!enabledPage() || document.hidden) return;
      const route = location.pathname + location.search;
      if (route !== currentRoute) {
        currentRoute = route;
        visibleObserver.disconnect();
        watched = new WeakSet();
        clicked = new WeakSet();
      }
      for (const node of document.querySelectorAll(selector)) {
        if (clicked.has(node) || watched.has(node)) continue;
        watched.add(node);
        visibleObserver.observe(node);
      }
    }

    function scheduleScan() {
      if (scanTimer) return;
      scanTimer = setTimeout(() => { scanTimer=0; scan(); }, 220);
    }
    const domObserver = new MutationObserver(changes => {
      if (!enabledPage()) return;
      for (const change of changes) {
        for (const node of change.addedNodes) {
          if (!(node instanceof Element)) continue;
          const tag = node.localName || '';
          if (tag.startsWith('ytd-comment') || tag.startsWith('ytm-comment') ||
              node.matches('.translate-button, #translate-button') ||
              node.querySelector('.translate-button, #translate-button, ytd-comment-view-model')) {
            scheduleScan();
            return;
          }
        }
      }
    });
    domObserver.observe(document.documentElement, {childList:true, subtree:true});
    document.addEventListener('yt-navigate-finish', scheduleScan);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleScan();
    });
    setInterval(scan, 4000); // Recover late native buttons without polling every frame.
    scan();
  }

  // ---------- YouTube player +10s/-10s on-screen controls ----------
  // These controls deliberately live inside YouTube's video player so theater
  // mode, resizing and fullscreen retain the same relative placement.
  const YT_QUICK_SEEK_ID = 'npf-yt-quick-seek';
  const YT_QUICK_SEEK_STYLE_ID = 'npf-yt-quick-seek-style';

  function createYoutubeQuickSeekIcon(delta) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '35');
    svg.setAttribute('height', '35');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'display:block;pointer-events:none;flex:none;';
    const ring = document.createElementNS(ns, 'path');
    ring.setAttribute('d', delta < 0
      ? 'M7 4 A9 9 0 1 1 3 16 M7 4 H2 M7 4 V9'
      : 'M17 4 A9 9 0 1 0 21 16 M17 4 H22 M17 4 V9');
    ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', 'currentColor');
    ring.setAttribute('stroke-width', '1.85');
    ring.setAttribute('stroke-linecap', 'round');
    ring.setAttribute('stroke-linejoin', 'round');
    const num = document.createElementNS(ns, 'text');
    num.setAttribute('x', '12');
    num.setAttribute('y', '15');
    num.setAttribute('text-anchor', 'middle');
    num.setAttribute('font-size', '8');
    num.setAttribute('font-family', 'Arial, sans-serif');
    num.setAttribute('font-weight', '800');
    num.setAttribute('fill', 'currentColor');
    num.textContent = '10';
    svg.append(ring, num);
    return svg;
  }

  function ensureYoutubeQuickSeekStyle() {
    if (document.getElementById(YT_QUICK_SEEK_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = YT_QUICK_SEEK_STYLE_ID;
    style.textContent = [
      '#npf-yt-quick-seek .npf-yt-quick-seek-btn:hover{background:rgba(27,31,40,.78)!important;opacity:1!important;transform:scale(1.06)!important}',
      '#npf-yt-quick-seek .npf-yt-quick-seek-btn:active{transform:scale(.95)!important;background:rgba(27,31,40,.88)!important}',
      '#npf-yt-quick-seek .npf-yt-quick-seek-btn:focus-visible{outline:2px solid #fff!important;outline-offset:3px!important}',
      '@media (prefers-reduced-motion:reduce){#npf-yt-quick-seek .npf-yt-quick-seek-btn{transition:none!important}}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  const youtubeQuickSeekUi = {
    host: null,
    controls: null,
    hideTimer: 0,
    lastPointerX: null,
    lastPointerY: null,
    onPointerMove: null,
    onPointerDown: null,
    onPointerLeave: null,
  };
  const YT_QUICK_SEEK_HIDE_DELAY = 1000;

  function setYoutubeQuickSeekVisible(visible) {
    const controls = youtubeQuickSeekUi.controls;
    if (!controls?.isConnected) return;
    controls.style.setProperty('opacity', visible ? '1' : '0', 'important');
    controls.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
    controls.style.setProperty('pointer-events', visible ? 'auto' : 'none', 'important');
  }

  function scheduleYoutubeQuickSeekHide() {
    clearTimeout(youtubeQuickSeekUi.hideTimer);
    youtubeQuickSeekUi.hideTimer = setTimeout(() => {
      // Always expire after inactivity, including when the cursor is resting
      // directly over a button. A stale pointerenter must never pin it open.
      youtubeQuickSeekUi.hideTimer = 0;
      setYoutubeQuickSeekVisible(false);
    }, YT_QUICK_SEEK_HIDE_DELAY);
  }

  function showYoutubeQuickSeekTemporarily() {
    setYoutubeQuickSeekVisible(true);
    scheduleYoutubeQuickSeekHide();
  }

  function youtubeQuickSeekNearBar(host, event) {
    const rect = host?.getBoundingClientRect?.();
    if (!rect || rect.width < 160 || rect.height < 95) return false;
    const x = Number(event?.clientX);
    const y = Number(event?.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    return x >= rect.left && x <= rect.right &&
      y >= Math.max(rect.top, rect.bottom - Math.min(145, rect.height * 0.30)) &&
      y <= rect.bottom;
  }

  function detachYoutubeQuickSeek() {
    const ui = youtubeQuickSeekUi;
    clearTimeout(ui.hideTimer);
    ui.hideTimer = 0;
    // YouTube renders the progress bar inside its own controls layer, and
    // events there may not travel through our selected player host.
    // Listen at the DOCUMENT CAPTURE phase instead; pointer position still
    // must be inside this exact player's lower rectangle to show the buttons.
    if (ui.onPointerMove) {
      document.removeEventListener('pointermove', ui.onPointerMove, true);
      document.removeEventListener('mousemove', ui.onPointerMove, true);
    }
    if (ui.onPointerDown) document.removeEventListener('pointerdown', ui.onPointerDown, true);
    if (ui.host && ui.onPointerLeave) ui.host.removeEventListener('pointerleave', ui.onPointerLeave);
    ui.controls?.remove();
    ui.host = null;
    ui.controls = null;
    ui.onPointerMove = null;
    ui.onPointerDown = null;
    ui.onPointerLeave = null;
    ui.lastPointerX = null;
    ui.lastPointerY = null;
  }

  function attachYoutubeQuickSeek(host, controls) {
    // A single handler per player avoids duplicates after YouTube SPA navigation.
    detachYoutubeQuickSeek();
    const ui = youtubeQuickSeekUi;
    ui.host = host;
    ui.controls = controls;

    ui.onPointerMove = event => {
      if (event.pointerType === 'touch') return;
      const x = Number(event.clientX), y = Number(event.clientY);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      // YouTube/browser repainting a control can dispatch multiple mousemove
      // events without the physical cursor moving. Both mousemove and pointermove
      // may also report the same position; neither should restart the timer.
      if (ui.lastPointerX !== null && ui.lastPointerY !== null &&
          Math.abs(x - ui.lastPointerX) < 2 && Math.abs(y - ui.lastPointerY) < 2) return;
      ui.lastPointerX = x;
      ui.lastPointerY = y;
      if (youtubeQuickSeekNearBar(host, event)) showYoutubeQuickSeekTemporarily();
    };
    ui.onPointerDown = event => {
      // A touch near the progress bar first reveals the controls; taps on the
      // revealed circular buttons are then handled by their click listeners.
      if (event.pointerType === 'touch' && youtubeQuickSeekNearBar(host, event)) {
        showYoutubeQuickSeekTemporarily();
      }
    };
    ui.onPointerLeave = () => {
      // Leaving the player must not cancel the existing inactivity deadline.
      // Merely exiting the hover region is not renewed activity.
    };
    // Capture pointer movements globally: on many YouTube layouts the
    // rendered seekbar controls are not descendants of #movie_player's
    // dispatch target, so a host-only listener never receives movement.
    document.addEventListener('pointermove', ui.onPointerMove, true);
    // MouseEvent fallback for browser/player layouts that suppress pointermove.
    document.addEventListener('mousemove', ui.onPointerMove, true);
    document.addEventListener('pointerdown', ui.onPointerDown, true);
    host.addEventListener('pointerleave', ui.onPointerLeave);
    // Hidden on first load: the first pointer movement in the bottom region
    // reveals both buttons, even while YouTube's standard controls are visible.
    setYoutubeQuickSeekVisible(false);
  }

  function syncYoutubeQuickSeekButtons() {
    // Not on Shorts, home-page previews or the floating mini player.
    const onWatch = location.pathname === '/watch' ||
      /^\/live\/[A-Za-z0-9_-]{11}(?:\/|$)/.test(location.pathname);
    const video = onWatch ? youtubeVideoElement() : null;
    const host = video ? youtubeTimestampPlayerHost() : null;
    const validHost = host && host.isConnected &&
      (host.id === 'movie_player' || host.classList.contains('html5-video-player'));
    const existing = document.getElementById(YT_QUICK_SEEK_ID);
    if (!onWatch || !currentYoutubeVideoId() || !validHost) {
      detachYoutubeQuickSeek();
      existing?.remove();
      return;
    }
    if (existing?.parentElement === host && youtubeQuickSeekUi.host === host &&
        youtubeQuickSeekUi.controls === existing) return;
    existing?.remove();
    ensureYoutubeQuickSeekStyle();

    const mobile = isMobileYoutubeUi();
    const controls = document.createElement('div');
    controls.id = YT_QUICK_SEEK_ID;
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '動画を10秒戻す・進める');
    controls.style.cssText = [
      'position:absolute!important',
      'left:50%!important', 'bottom:' + (mobile ? '54px' : '62px') + '!important',
      'transform:translateX(-50%)!important',
      'z-index:95!important', 'display:flex!important',
      'opacity:0!important','visibility:hidden!important',
      'transition:opacity .22s ease,visibility .22s ease!important',
      'align-items:center!important','justify-content:center!important',
      'gap:' + (mobile ? '10px' : '12px') + '!important','height:auto!important','width:auto!important',
      'pointer-events:none!important','box-sizing:border-box!important'
    ].join(';');

    for (const delta of [-10, 10]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'npf-yt-quick-seek-btn';
      button.dataset.delta = String(delta);
      button.setAttribute('aria-label', delta < 0 ? '10秒戻す' : '10秒進む');
      button.title = delta < 0 ? '10秒戻す' : '10秒進む';
      button.style.cssText = [
        'display:flex!important','align-items:center!important','justify-content:center!important',
        'width:' + (mobile ? '76px' : '84px') + '!important','height:' + (mobile ? '54px' : '58px') + '!important','min-width:' + (mobile ? '76px' : '84px') + '!important',
        'min-height:' + (mobile ? '54px' : '58px') + '!important','padding:0!important','margin:0!important',
        'border-radius:9px!important','border:1px solid rgba(255,255,255,.40)!important',
        'background:rgba(27,31,40,.46)','color:#fff!important',
        'box-shadow:0 2px 9px rgba(0,0,0,.24)!important',
        'backdrop-filter:blur(4px)','-webkit-backdrop-filter:blur(4px)',
        'opacity:.78','transform:scale(1)',
        'pointer-events:auto!important','cursor:pointer!important',
        'touch-action:manipulation!important','user-select:none!important',
        '-webkit-user-select:none!important','line-height:1!important',
        'transition:background .12s ease,opacity .12s ease,transform .12s ease!important'
      ].join(';');
      button.appendChild(createYoutubeQuickSeekIcon(delta));
      button.addEventListener('pointerenter', () => {
        // Briefly refresh visibility on entry, but do not keep it displayed
        // forever if the pointer then stays completely still over the button.
        showYoutubeQuickSeekTemporarily();
      });
      // YouTube's parent player listens for clicks to toggle play/pause or
      // double clicks to fullscreen; only our control receives those events.
      for (const type of ['pointerdown','pointerup','mousedown','mouseup','dblclick']) {
        button.addEventListener(type, event => {
          event.stopPropagation();
          if (type === 'dblclick') event.preventDefault();
        });
      }
      button.addEventListener('keydown', event => event.stopPropagation());
      button.addEventListener('keyup', event => event.stopPropagation());
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Reuse the exact seek routine already used by the helper's +/- buttons.
        seekYoutube(delta);
        showYoutubeQuickSeekTemporarily();
      });
      controls.appendChild(button);
    }
    host.appendChild(controls);
    attachYoutubeQuickSeek(host, controls);
  }

  // ---------- Archived livestream wall clock beside YouTube playback time ----------
  // The player-provided real start timestamp is preferred to Holodex metadata.
  // Never infer an actual start from a scheduled time, upload date, or title.
  const youtubeBroadcastClock = {
    videoId:'', startMs:null, source:'', boundVideo:null,
    lastPageProbe:0, lastFetchAttempt:0, fetching:false, fetched:false,
  };
  const youtubeBroadcastTimeFormatter = new Intl.DateTimeFormat('ja-JP', {
    timeZone:'Asia/Tokyo', hour:'2-digit', minute:'2-digit',
    second:'2-digit', hour12:false, hourCycle:'h23'
  });
  const youtubeBroadcastDateFormatter = new Intl.DateTimeFormat('ja-JP', {
    timeZone:'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false, hourCycle:'h23'
  });

  function youtubeBroadcastClockReset(videoId='') {
    const stateClock=youtubeBroadcastClock;
    if(stateClock.boundVideo){
      stateClock.boundVideo.removeEventListener('timeupdate', updateYoutubeBroadcastClock);
      stateClock.boundVideo.removeEventListener('loadedmetadata', updateYoutubeBroadcastClock);
      stateClock.boundVideo.removeEventListener('seeked', youtubeLiveClockOnSeeked);
      stateClock.boundVideo=null;
    }
    stateClock.videoId=videoId;
    stateClock.startMs=null;stateClock.source='';
    stateClock.lastPageProbe=0;stateClock.lastFetchAttempt=0;
    stateClock.fetching=false;stateClock.fetched=false;
    $('#npf-yt-broadcast-clock')?.remove();
  }

  function youtubeBroadcastStartFromResponse(response,videoId) {
    if(!response || String(response?.videoDetails?.videoId||'')!==videoId) return null;
    const actual=response?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails?.startTimestamp;
    if(!actual || typeof actual!=='string')return null;
    const ms=Date.parse(actual);
    if(!Number.isFinite(ms) || ms<Date.UTC(2010,0,1) || ms>Date.now()+60000)return null;
    return ms;
  }

  function youtubeBroadcastEmbeddedResponse(scriptText) {
    // Extract the JSON assigned to ytInitialPlayerResponse without eval.
    // Parse its balanced object because the contents may contain nested JSON.
    const match=/(?:^|[;\n])\s*(?:(?:var|let|const)\s+)?(?:window\.)?ytInitialPlayerResponse\s*=\s*(\{)/m.exec(scriptText);
    if(!match)return null;
    const start=match.index+match[0].lastIndexOf('{');
    let depth=0,quoted=false,escaped=false;
    const limit=Math.min(scriptText.length,start+1800000);
    for(let i=start;i<limit;i++){
      const c=scriptText[i];
      if(quoted){
        if(escaped)escaped=false;
        else if(c==='\\')escaped=true;
        else if(c==='"')quoted=false;
      }else if(c==='"')quoted=true;
      else if(c==='{')depth++;
      else if(c==='}' && --depth===0){
        try{return JSON.parse(scriptText.slice(start,i+1));}catch{return null;}
      }
    }
    return null;
  }

  function youtubeBroadcastStartFromPage(videoId) {
    const hosts=[$('#movie_player'),$('ytd-player'),$('ytm-player')].filter(Boolean);
    for(const host of hosts) {
      try {
        const response=host.getPlayerResponse?.() || host.player_?.getPlayerResponse?.();
        const ms=youtubeBroadcastStartFromResponse(response,videoId);
        if(ms!==null)return ms;
      }catch{}
    }
    // Read embedded JSON rather than page globals; supports isolated userscript
    // worlds and Macaque without requiring unsafeWindow or YouTube API keys.
    for(const script of document.scripts){
      const source=script.textContent||'';
      if(!source.includes('ytInitialPlayerResponse') || !source.includes('liveBroadcastDetails'))continue;
      const response=youtubeBroadcastEmbeddedResponse(source);
      const ms=youtubeBroadcastStartFromResponse(response,videoId);
      if(ms!==null)return ms;
    }
    return null;
  }

  function youtubeBroadcastStartFromHolodex(video) {
    if(!video || video.type!=='stream' || !video.start_actual)return null;
    const ms=Date.parse(video.start_actual);
    if(!Number.isFinite(ms)||ms<Date.UTC(2010,0,1)||ms>Date.now()+60000)return null;
    return ms;
  }

  function youtubeBroadcastClockAccept(videoId,ms,source) {
    if(youtubeBroadcastClock.videoId!==videoId||!Number.isFinite(ms))return;
    // Player metadata is more authoritative than the Holodex start time.
    if(youtubeBroadcastClock.source==='YouTube' && source!=='YouTube')return;
    youtubeBroadcastClock.startMs=ms;
    youtubeBroadcastClock.source=source;
    updateYoutubeBroadcastClock();
  }

  async function youtubeBroadcastClockResolve(videoId) {
    const clock=youtubeBroadcastClock;
    if(clock.videoId!==videoId||clock.fetching||clock.fetched)return;
    clock.fetching=true;
    try {
      const cached=await nrhDbGet('videos',videoId).catch(()=>null);
      if(clock.videoId!==videoId)return;
      const oldStart=youtubeBroadcastStartFromHolodex(cached?.meta);
      if(oldStart!==null)youtubeBroadcastClockAccept(videoId,oldStart,'Holodex');
      if(clock.startMs!==null)return;
      if(!state.apiKey)return; // Without an API key, page metadata still works.
      clock.fetched=true;
      const meta=await apiGet('/videos/'+encodeURIComponent(videoId)+'?lang=ja');
      if(clock.videoId!==videoId)return;
      const found=youtubeBroadcastStartFromHolodex(meta);
      if(found!==null)youtubeBroadcastClockAccept(videoId,found,'Holodex');
    }catch(error){
      // Missing/private streams and 429 rate limits must never break playback.
      console.debug('[NRH][broadcast clock]',String(error?.message||error));
    }finally{clock.fetching=false;}
  }

  function updateYoutubeBroadcastClock() {
    const clock=youtubeBroadcastClock;
    const videoId=currentYoutubeVideoId()||'';
    const video=youtubeVideoElement();
    const root=$('#npf-yt-broadcast-clock');
    if(!videoId||clock.videoId!==videoId||clock.startMs===null||
       !video||!Number.isFinite(video.duration)||video.duration<=0||
       !Number.isFinite(video.currentTime)){
      if(root)root.remove();
      return;
    }
    const host=youtubeTimestampPlayerHost();
    const current=host?.querySelector?.('.ytp-time-current');
    if(!current){root?.remove();return;}
    let label=root;
    if(!label||label.previousElementSibling!==current){
      label?.remove();
      label=document.createElement('span');
      label.id='npf-yt-broadcast-clock';
      label.style.cssText='display:inline-block!important;margin:0 5px!important;color:#c9dcff!important;white-space:nowrap!important;font-size:12px!important;font-weight:750!important;vertical-align:baseline!important;pointer-events:auto!important;';
      label.setAttribute('aria-label','実際の配信時刻・日本時間');
      current.insertAdjacentElement('afterend',label);
    }
    const value=new Date(clock.startMs+Math.max(0,video.currentTime)*1000);
    const text='｜'+youtubeBroadcastTimeFormatter.format(value);
    if(label.textContent!==text)label.textContent=text;
    label.title='配信時刻（日本時間） '+youtubeBroadcastDateFormatter.format(value)+
      ' ／ '+clock.source+'の実際の配信開始時刻＋動画再生位置から計算';
  }

  function syncYoutubeBroadcastClockFeature() {
    const videoId=currentYoutubeVideoId()||'';
    const clock=youtubeBroadcastClock;
    if(clock.videoId!==videoId)youtubeBroadcastClockReset(videoId);
    if(!videoId)return;
    const video=youtubeVideoElement();
    if(video!==clock.boundVideo){
      if(clock.boundVideo){
        clock.boundVideo.removeEventListener('timeupdate',updateYoutubeBroadcastClock);
        clock.boundVideo.removeEventListener('loadedmetadata',updateYoutubeBroadcastClock);
        clock.boundVideo.removeEventListener('seeked',youtubeLiveClockOnSeeked);
      }
      clearTimeout(youtubeLiveClockTabs.autoSeekTimer);
      youtubeLiveClockTabs.autoSeekTimer=0;
      clock.boundVideo=video;
      video?.addEventListener('timeupdate',updateYoutubeBroadcastClock,{passive:true});
      video?.addEventListener('loadedmetadata',updateYoutubeBroadcastClock,{passive:true});
      video?.addEventListener('seeked',youtubeLiveClockOnSeeked,{passive:true});
    }
    if(clock.source!=='YouTube' && Date.now()-clock.lastPageProbe>2500){
      clock.lastPageProbe=Date.now();
      const actual=youtubeBroadcastStartFromPage(videoId);
      if(actual!==null)youtubeBroadcastClockAccept(videoId,actual,'YouTube');
    }
    // Avoid network work while navigating menus; only watch-page archives
    // with real, seekable media durations are eligible for this readout.
    if(clock.startMs===null && !clock.fetching && !clock.fetched &&
       video && Number.isFinite(video.duration) && video.duration>0 &&
       Date.now()-clock.lastFetchAttempt>4000){
      clock.lastFetchAttempt=Date.now();
      void youtubeBroadcastClockResolve(videoId);
    }
    updateYoutubeBroadcastClock();
  }


  // ---------- YouTube LiveClock sync across selected archive tabs ----------
  // Explicit sync remains available; user-initiated seeks also sync automatically.
  // Ordinary playback never streams positions. Only opted-in archive tabs seek.
  // BroadcastChannel messages are scoped to the youtube.com origin.
  const youtubeLiveClockTabs = {
    tabId: 'nrh-lc-' + Math.random().toString(36).slice(2) + '-' + Date.now(),
    markedVideoId: '',
    channel: null,
    peers: new Map(),
    status: '',
    lastSyncToken: '',
    tick: null,
    lifecycleAttached: false,
    autoSeekTimer: 0,
    suppressedSeek: null,
  };

  // The per-archive correction is a persistent position bias in seconds.
  // It applies to both sides of the wall-clock conversion:
  //   source reference = actual start + currentTime - local correction
  //   receiver position = reference - actual start + receiver correction.
  // This avoids passing the source tab's drift on to every other archive.
  const YT_LC_CORRECTIONS_KEY='nrh-liveclock-video-corrections-v1';
  const YT_LC_CORRECTIONS_LIMIT=120;
  const YT_LC_MAX_CORRECTION_SEC=3600;
  const youtubeLiveClockMemoryCorrections=new Map();

  function youtubeLiveClockCorrection(videoId=currentYoutubeVideoId()) {
    if(!/^[A-Za-z0-9_-]{11}$/.test(String(videoId||'')))
      return {offset:0,enabled:true};
    let row=youtubeLiveClockMemoryCorrections.get(videoId);
    try {
      const values=JSON.parse(localStorage.getItem(YT_LC_CORRECTIONS_KEY)||'{}');
      if(values && typeof values==='object' && !Array.isArray(values))
        row=values[videoId]||row;
    }catch{}
    const offset=Number(row?.offset);
    return {
      offset:Number.isFinite(offset) && Math.abs(offset)<=YT_LC_MAX_CORRECTION_SEC
        ? Math.round(offset*1000)/1000 : 0,
      enabled:row?.enabled!==false,
    };
  }

  function youtubeLiveClockEffectiveCorrection(videoId=currentYoutubeVideoId()) {
    const correction=youtubeLiveClockCorrection(videoId);
    return correction.enabled?correction.offset:0;
  }

  function youtubeLiveClockSaveCorrection(videoId,correction) {
    if(!/^[A-Za-z0-9_-]{11}$/.test(String(videoId||'')))return false;
    const offset=Math.max(-YT_LC_MAX_CORRECTION_SEC,
      Math.min(YT_LC_MAX_CORRECTION_SEC,Math.round(Number(correction.offset||0)*1000)/1000));
    if(!Number.isFinite(offset))return false;
    const row={offset,enabled:correction.enabled!==false,updatedAt:Date.now()};
    youtubeLiveClockMemoryCorrections.set(videoId,row);
    try {
      const current=JSON.parse(localStorage.getItem(YT_LC_CORRECTIONS_KEY)||'{}');
      const values=(current && typeof current==='object' && !Array.isArray(current))
        ?current:{};
      values[videoId]=row;
      const ordered=Object.entries(values)
        .filter(([id,value])=>/^[A-Za-z0-9_-]{11}$/.test(id) && Number.isFinite(Number(value?.offset)))
        .sort((a,b)=>Number(b[1]?.updatedAt||0)-Number(a[1]?.updatedAt||0))
        .slice(0,YT_LC_CORRECTIONS_LIMIT);
      localStorage.setItem(YT_LC_CORRECTIONS_KEY,JSON.stringify(Object.fromEntries(ordered)));
    }catch(error){
      console.debug('[NRH][LiveClock correction storage]',String(error?.message||error));
    }
    return true;
  }

  function youtubeLiveClockAdjustCorrection({delta=0,enable,reset=false}={}) {
    const videoId=currentYoutubeVideoId();
    const video=youtubeVideoElement();
    if(!videoId || !video || !Number.isFinite(video.currentTime))return;
    const old=youtubeLiveClockCorrection(videoId);
    const next={
      offset:reset?0:Math.max(-YT_LC_MAX_CORRECTION_SEC,
        Math.min(YT_LC_MAX_CORRECTION_SEC,old.offset+delta)),
      enabled:typeof enable==='boolean'?enable:old.enabled,
    };
    if(!youtubeLiveClockSaveCorrection(videoId,next))return;
    const change=(next.enabled?next.offset:0)-(old.enabled?old.offset:0);
    if(Math.abs(change)>0.0001){
      const target=Math.max(0,Math.min(Number.isFinite(video.duration)?video.duration:Infinity,
        video.currentTime+change));
      youtubeLiveClockSuppressSeek(video,target);
      clearTimeout(youtubeLiveClockTabs.autoSeekTimer);
      youtubeLiveClockTabs.autoSeekTimer=0;
      ++youtubeSeekHandoffRun;
      document.dispatchEvent(new CustomEvent('nrh-liveclock-manual-seek'));
      try{video.currentTime=target;}catch(error){
        console.debug('[NRH][LiveClock correction seek]',String(error?.message||error));
      }
    }
    youtubeLiveClockMiniRefresh();
    youtubeLiveClockRefresh();
  }

  function youtubeLiveClockEmit(kind, fields = {}) {
    const message = {
      app: 'nrh-liveclock-v1', kind, sender: youtubeLiveClockTabs.tabId,
      platform:'youtube', videoId: currentYoutubeVideoId() || '', at: Date.now(), ...fields,
    };
    const channel = youtubeLiveClockTabs.channel;
    if (channel) {
      try { channel.postMessage(message); }
      catch (error) {
        console.debug('[NRH][LiveClock broadcast]', String(error?.message || error));
      }
    }
    liveClockBridgeEmit(message);
  }

  function youtubeLiveClockIsMarked() {
    return !!youtubeLiveClockTabs.markedVideoId &&
      youtubeLiveClockTabs.markedVideoId === currentYoutubeVideoId();
  }

  function youtubeLiveClockAnnounce() {
    if (!liveClockTransportReady(youtubeLiveClockTabs.channel)) return;
    youtubeLiveClockEmit('presence', {
      marked: youtubeLiveClockIsMarked(),
      startMs: youtubeBroadcastClock.videoId === currentYoutubeVideoId()
        ? youtubeBroadcastClock.startMs : null,
    });
  }

  function youtubeLiveClockResetForVideo() {
    const stateLc = youtubeLiveClockTabs;
    if (!stateLc.markedVideoId || stateLc.markedVideoId === currentYoutubeVideoId()) return;
    stateLc.markedVideoId = '';
    clearTimeout(stateLc.autoSeekTimer);
    stateLc.autoSeekTimer = 0;
    stateLc.suppressedSeek = null;
    stateLc.status = '動画が切り替わったため同期対象を解除しました';
    youtubeLiveClockAnnounce();
  }

  function youtubeLiveClockStatus(message) {
    youtubeLiveClockTabs.status = message;
    youtubeLiveClockRefresh();
  }

  function youtubeLiveClockRefresh() {
    const stateLc = youtubeLiveClockTabs;
    youtubeLiveClockResetForVideo();
    const mark = $('#npf-liveclock-mark');
    const sync = $('#npf-liveclock-sync');
    const note = $('#npf-liveclock-status');
    const marked = youtubeLiveClockIsMarked();
    const video = youtubeVideoElement();
    const streamReady = !!(
      currentYoutubeVideoId() && video && Number.isFinite(video.duration) &&
      video.duration > 0
    );
    const clockReady = !!(
      youtubeBroadcastClock.videoId === currentYoutubeVideoId() &&
      Number.isFinite(youtubeBroadcastClock.startMs)
    );
    let peerCount = 0;
    const now = Date.now();
    for (const [id, peer] of stateLc.peers) {
      if (now - peer.at > 12000) { stateLc.peers.delete(id); continue; }
      if (peer.marked) peerCount++;
    }
    if (mark) {
      mark.textContent = marked ? '✅ このタブの同期対象を解除' : '🔗 このタブを同期対象にする';
      mark.disabled = !liveClockTransportReady(stateLc.channel) || !streamReady;
    }
    if (sync) {
      sync.disabled = !stateLc.channel || !marked || !streamReady || !clockReady;
      sync.textContent = '🕒 このタブを基準に同期を実行';
      sync.title = '手動同期。同期対象ONのタブはタイムスタンプ・シークバー操作後も自動同期します';
    }
    if (note) {
      note.textContent = !liveClockTransportReady(stateLc.channel) ? 'タブ間通信に非対応のブラウザです'
        : (marked ? 'このタブは同期対象' : 'このタブは未選択') +
          ' ／ 他の同期対象 ' + peerCount + 'タブ' +
          (!clockReady ? ' ／ 配信開始時刻の取得待ち' : '') +
          (()=>{const correction=youtubeLiveClockCorrection();
            return ' ／ 補正 '+(correction.offset>=0?'+':'')+correction.offset+
              '秒 '+(correction.enabled?'ON':'OFF');})()+
          (stateLc.status ? ' ／ ' + stateLc.status : '');
    }
    youtubeLiveClockMiniRefresh();
  }

  function youtubeLiveClockMarkToggle() {
    const stateLc = youtubeLiveClockTabs;
    if (!liveClockTransportReady(stateLc.channel)) return toast('このブラウザではタブ間通信が利用できません');
    if (youtubeLiveClockIsMarked()) {
      stateLc.markedVideoId = '';
      clearTimeout(stateLc.autoSeekTimer);
      stateLc.autoSeekTimer = 0;
      youtubeLiveClockStatus('同期対象を解除しました');
    } else {
      syncYoutubeBroadcastClockFeature();
      const video = youtubeVideoElement();
      const id = currentYoutubeVideoId();
      if (!id || !video || !Number.isFinite(video.duration) || video.duration <= 0) {
        return toast('再生できるアーカイブを開いてから操作してください');
      }
      stateLc.markedVideoId = id;
      youtubeLiveClockStatus('同期対象としてマークしました');
    }
    youtubeLiveClockAnnounce();
    youtubeLiveClockEmit('hello');
    youtubeLiveClockRefresh();
  }

  function youtubeLiveClockSyncFromThisTab({automatic=false}={}) {
    if (!youtubeLiveClockIsMarked()) {
      if (!automatic) toast('先にこのタブを同期対象にしてください');
      return false;
    }
    syncYoutubeBroadcastClockFeature();
    const video = youtubeVideoElement();
    const clock = youtubeBroadcastClock;
    if (!video || !Number.isFinite(video.currentTime) ||
        clock.videoId !== currentYoutubeVideoId() || !Number.isFinite(clock.startMs)) {
      if (!automatic) toast('配信開始時刻を取得できていません。動画を再読み込みして確認してください');
      return false;
    }
    const wallMs = clock.startMs +
      (video.currentTime - youtubeLiveClockEffectiveCorrection()) * 1000;
    const peers = [...youtubeLiveClockTabs.peers.values()].filter(
      p => p.marked && Date.now() - p.at < 12000
    ).length;
    if (!peers) {
      // Broadcast anyway: background tabs can have throttled timers.
      youtubeLiveClockStatus('他タブの反応を確認中です。各タブで同期対象をマークしてください');
    } else {
      youtubeLiveClockStatus((automatic?'再生位置の変更を自動同期しました：':'他の同期対象へ同期を送信しました：') +
        peers + 'タブ');
    }
    youtubeLiveClockEmit('sync', {
      token: youtubeLiveClockTabs.tabId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2,8),
      wallMs, sourcePlaying: !video.paused,
      sourceRate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
    });
    return true;
  }

  // A remote sync also fires HTMLMediaElement.seeked. Do not echo that
  // programmatic seek back to peers, or two marked tabs could oscillate.
  function youtubeLiveClockSuppressSeek(video,target) {
    youtubeLiveClockTabs.suppressedSeek={
      video,target,until:Date.now()+2400,
    };
  }

  function youtubeLiveClockIsSuppressedSeek(video) {
    const suppress=youtubeLiveClockTabs.suppressedSeek;
    return !!(suppress && suppress.video===video &&
      Date.now()<suppress.until &&
      Number.isFinite(video?.currentTime) &&
      Math.abs(video.currentTime-suppress.target)<1.5);
  }

  function youtubeLiveClockOnSeeked(event) {
    const video=event?.currentTarget;
    const stateLc=youtubeLiveClockTabs;
    if(!liveClockTransportReady(stateLc.channel) || !youtubeLiveClockIsMarked() ||
       document.hidden || video!==youtubeVideoElement() ||
       youtubeLiveClockIsSuppressedSeek(video))return;
    const videoId=currentYoutubeVideoId();
    // Debounce short bursts of timestamp clicks / timeline scrubs. Ordinary
    // timeupdate playback does not trigger a sync.
    clearTimeout(stateLc.autoSeekTimer);
    let attempts=0;
    const send=()=>{
      stateLc.autoSeekTimer=0;
      if(!liveClockTransportReady(stateLc.channel) || !youtubeLiveClockIsMarked() ||
         currentYoutubeVideoId()!==videoId || youtubeVideoElement()!==video ||
         document.hidden || youtubeLiveClockIsSuppressedSeek(video))return;
      if(youtubeLiveClockSyncFromThisTab({automatic:true}))return;
      // Real broadcast start metadata can arrive just after the seek. Retry
      // briefly, never continuously, and only for this same marked video.
      if(++attempts<7)stateLc.autoSeekTimer=setTimeout(send,550);
    };
    stateLc.autoSeekTimer=setTimeout(send,130);
  }

  function youtubeLiveClockReceiveSync(message) {
    const stateLc = youtubeLiveClockTabs;
    if (!youtubeLiveClockIsMarked() || stateLc.lastSyncToken === message.token) return;
    if (typeof message.token !== 'string' || message.token.length > 150) return;
    const now = Date.now();
    const wallMs = Number(message.wallMs);
    if (!Number.isFinite(wallMs) || wallMs < Date.UTC(2010, 0, 1) ||
        wallMs > now + 86400000 || Math.abs(now - Number(message.at)) > 30000) return;
    stateLc.lastSyncToken = message.token;
    syncYoutubeBroadcastClockFeature();
    const video = youtubeVideoElement();
    const clock = youtubeBroadcastClock;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0 ||
        clock.videoId !== currentYoutubeVideoId() || !Number.isFinite(clock.startMs)) {
      youtubeLiveClockStatus('同期不可：この動画の開始時刻を取得できません');
      return;
    }
    const elapsedMs = message.sourcePlaying
      ? Math.max(0, Math.min(2000, now - Number(message.at))) *
        (Number.isFinite(message.sourceRate) ? Math.max(0.25, Math.min(4, message.sourceRate)) : 1)
      : 0;
    const target = (wallMs + elapsedMs - clock.startMs) / 1000 +
      youtubeLiveClockEffectiveCorrection();
    if (!Number.isFinite(target) || target < 0 || target > video.duration) {
      youtubeLiveClockStatus('同期範囲外：基準の時刻がこのアーカイブにありません');
      return;
    }
    // A received sync is not a user seek. Prevent echo and protect the target
    // from the helper's older URL/watch-history guard.
    youtubeLiveClockSuppressSeek(video,target);
    clearTimeout(stateLc.autoSeekTimer);
    stateLc.autoSeekTimer=0;
    ++youtubeSeekHandoffRun;
    document.dispatchEvent(new CustomEvent('nrh-liveclock-manual-seek'));
    try {
      video.currentTime = target;
      youtubeLiveClockStatus('同期しました：' + formatClock(target));
    } catch (error) {
      youtubeLiveClockStatus('再生位置の変更に失敗しました');
      console.debug('[NRH][LiveClock seek]', String(error?.message || error));
    }
  }

  function youtubeLiveClockHandleMessage(msg) {
    const stateLc=youtubeLiveClockTabs;
    if (!msg || msg.app !== 'nrh-liveclock-v1' ||
        msg.sender === stateLc.tabId || typeof msg.sender !== 'string') return;
    if (msg.kind === 'hello') {
      youtubeLiveClockAnnounce();
    } else if (msg.kind === 'presence') {
      stateLc.peers.set(msg.sender, {
        at: Date.now(), marked: msg.marked === true,
        platform:String(msg.platform||'').slice(0,16),
        videoId: String(msg.videoId || '').slice(0, 48),
      });
      youtubeLiveClockRefresh();
    } else if (msg.kind === 'sync') {
      youtubeLiveClockReceiveSync(msg);
    }
  }

  function youtubeLiveClockInitialize() {
    const stateLc = youtubeLiveClockTabs;
    if (stateLc.tick) return;

    if (typeof BroadcastChannel === 'function') {
      try {
        stateLc.channel = new BroadcastChannel('niji-research-helper-liveclock-v1');
        stateLc.channel.addEventListener('message', event => youtubeLiveClockHandleMessage(event.data));
      } catch (error) {
        stateLc.channel = null;
        console.debug('[NRH][LiveClock BroadcastChannel setup]', String(error?.message || error));
      }
    }

    void liveClockBridgeStart(youtubeLiveClockHandleMessage).then(ok => {
      if (ok) {
        youtubeLiveClockEmit('hello');
        youtubeLiveClockRefresh();
      }
    });

    stateLc.tick = setInterval(() => {
      youtubeLiveClockRefresh();
      if (youtubeLiveClockIsMarked()) youtubeLiveClockAnnounce();
    }, 2500);

    if (!stateLc.lifecycleAttached) {
      stateLc.lifecycleAttached = true;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { youtubeLiveClockAnnounce(); youtubeLiveClockRefresh(); }
      });
      window.addEventListener('pagehide', () => {
        stateLc.markedVideoId = '';
        clearTimeout(stateLc.autoSeekTimer);
        stateLc.autoSeekTimer = 0;
        stateLc.suppressedSeek = null;
        youtubeLiveClockAnnounce();
        stateLc.channel?.close();
        stateLc.channel = null;
        clearInterval(stateLc.tick);
        stateLc.tick = null;
      });
      window.addEventListener('pageshow', event => {
        if (event.persisted && !stateLc.tick) youtubeLiveClockInitialize();
      });
    }

    if (!stateLc.channel && !liveClockBridgeCapable())
      youtubeLiveClockStatus('タブ間通信に非対応');

    youtubeLiveClockEmit('hello');
    youtubeLiveClockRefresh();
  }

  // Tiny, hover-only LiveClock toolbar. The engine beneath it always converts
  // archive positions to actual broadcast wall-clock instants using startMs.
  const youtubeLiveClockMini = {
    host:null, root:null, videoId:'', visible:false, step:1,
    onMove:null, onDown:null, onBlur:null, touchTimer:0,
  };

  function youtubeLiveClockMiniShow(show) {
    const m=youtubeLiveClockMini;
    if(!m.root?.isConnected)return;
    m.visible=!!show;
    m.root.style.setProperty('opacity',show?'1':'0','important');
    m.root.style.setProperty('visibility',show?'visible':'hidden','important');
    m.root.style.setProperty('pointer-events',show?'auto':'none','important');
  }

  function youtubeLiveClockMiniNear(event,host) {
    const r=host?.getBoundingClientRect?.();
    if(!r || r.width<200 || r.height<120)return false;
    const x=Number(event.clientX),y=Number(event.clientY);
    return Number.isFinite(x)&&Number.isFinite(y)&&
      x>=r.right-Math.min(250,r.width*.55)&&x<=r.right&&
      y>=r.top&&y<=r.top+Math.min(88,r.height*.35);
  }

  function youtubeLiveClockMiniDetach() {
    const m=youtubeLiveClockMini;
    clearTimeout(m.touchTimer);
    if(m.onMove){
      document.removeEventListener('pointermove',m.onMove,true);
      document.removeEventListener('mousemove',m.onMove,true);
    }
    if(m.onDown)document.removeEventListener('pointerdown',m.onDown,true);
    if(m.onBlur){
      window.removeEventListener('blur',m.onBlur);
      document.removeEventListener('pointerleave',m.onBlur,true);
      document.removeEventListener('mouseleave',m.onBlur,true);
    }
    m.root?.remove();
    m.root=null;m.host=null;m.videoId='';m.visible=false;
    m.onMove=null;m.onDown=null;m.onBlur=null;
    m.touchTimer=0;
  }

  function youtubeLiveClockMiniRefresh() {
    const m=youtubeLiveClockMini;
    if(!m.root?.isConnected)return;
    const id=currentYoutubeVideoId(),video=youtubeVideoElement();
    const marked=youtubeLiveClockIsMarked();
    const readyVideo=!!(id&&video&&Number.isFinite(video.duration)&&video.duration>0);
    const start=youtubeBroadcastClock.videoId===id?youtubeBroadcastClock.startMs:null;
    const clockReady=Number.isFinite(start);
    const power=$('#npf-liveclock-mini-power',m.root);
    const sync=$('#npf-liveclock-mini-sync',m.root);
    const time=$('#npf-liveclock-mini-time',m.root);
    const peers=$('#npf-liveclock-mini-peers',m.root);
    const correctionButton=$('#npf-liveclock-mini-correction',m.root);
    const offsetLabel=$('#npf-liveclock-mini-offset',m.root);
    const correctionReset=$('#npf-liveclock-mini-reset',m.root);
    const correction=youtubeLiveClockCorrection(id);
    if(power){
      power.disabled=!youtubeLiveClockTabs.channel||!readyVideo;
      power.setAttribute('aria-pressed',String(marked));
      power.style.setProperty('color',marked?'#6ce9ff':'#eee','important');
      power.title=marked?'同期対象ON：クリックで解除':'同期対象OFF：クリックで登録';
    }
    if(sync){
      sync.disabled=!youtubeLiveClockTabs.channel||!marked||!readyVideo||!clockReady;
      sync.title=clockReady?'手動同期（タイムスタンプ・シークバー移動後は自動同期）':'実配信開始時刻の取得待ち';
    }
    if(time){
      if(clockReady&&video&&Number.isFinite(video.currentTime)){
        const date=new Date(start+video.currentTime*1000);
        time.textContent=date.toLocaleTimeString('ja-JP',
          {timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
        time.title='実際の配信日時（日本時間） '+date.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});
      }else{
        time.textContent='時刻取得待ち';time.title='実配信開始時刻が未取得です';
      }
    }
    if(correctionButton){
      correctionButton.textContent=correction.enabled?'補正 ON':'補正 OFF';
      correctionButton.setAttribute('aria-pressed',String(correction.enabled));
      correctionButton.style.setProperty('color',
        correction.enabled?'#6ce9ff':'#c0c4cb','important');
      correctionButton.title=correction.enabled
        ? '補正を一時OFF（値は保持）。クリックで無効化'
        : '保存済みの補正値を再適用してON';
    }
    if(offsetLabel){
      offsetLabel.textContent='補正 '+(correction.offset>=0?'+':'')+correction.offset+'秒';
      offsetLabel.title='この動画IDに保存したズレ補正値。OFF中も値は保持';
    }
    if(correctionReset)correctionReset.disabled=correction.offset===0;
    if(peers){
      let count=0;const now=Date.now();
      for(const p of youtubeLiveClockTabs.peers.values())if(p.marked&&now-p.at<12000)count++;
      peers.textContent=(marked?'ON':'OFF')+' 他'+count;
      peers.title=youtubeLiveClockTabs.status||('他の同期対象 '+count+'タブ');
    }
  }

  function youtubeLiveClockMiniCalibrate(sign) {
    // Record the video-specific offset, not just a temporary one-time seek.
    // When correction is OFF, its stored value can be edited without moving
    // this video. ON reapplies it to both automatic and manual sync.
    youtubeLiveClockAdjustCorrection({delta:sign*youtubeLiveClockMini.step});
  }

  function isYoutubePhoneSafariLayout() {
    if (/iPhone/i.test(navigator.userAgent + ' ' + navigator.platform)) return true;
    // Desktop website mode can report a Mac UA. Use screen size, not split-view width.
    const shortSide = Math.min(window.screen?.width, window.screen?.height);
    return /Macintosh|MacIntel/i.test(navigator.userAgent + ' ' + navigator.platform)
      && navigator.maxTouchPoints > 1 && shortSide > 0 && shortSide < 700;
  }

  function ensureYoutubeLiveClockMini() {
    const m=youtubeLiveClockMini;
    const watch=location.pathname==='/watch'||
      /^\/live\/[A-Za-z0-9_-]{11}(?:\/|$)/.test(location.pathname);
    const id=watch?currentYoutubeVideoId():'';
    const phone=isYoutubePhoneSafariLayout();
    // Mount beside NIJI even before YouTube creates (or replaces) its player.
    const host=phone?document.documentElement:(id&&youtubeVideoElement()?youtubeTimestampPlayerHost():null);
    const valid=host?.isConnected&&(phone||host.id==='movie_player'||host.classList.contains('html5-video-player'));
    if(!id||!valid){if(m.host||m.root)youtubeLiveClockMiniDetach();return}
    if(m.root?.isConnected&&m.host===host&&m.videoId===id){youtubeLiveClockMiniRefresh();return}
    youtubeLiveClockMiniDetach();
    const root=document.createElement('div');
    root.id='npf-liveclock-mini';
    root.setAttribute('role','group');
    root.setAttribute('aria-label','実配信時刻による複数アーカイブの同期');
    root.style.cssText=[
      'position:absolute!important','top:7px!important','right:7px!important',
      'z-index:190!important','box-sizing:border-box!important','width:205px!important',
      'padding:5px 6px!important','border-radius:7px!important',
      'border:1px solid rgba(255,255,255,.22)!important',
      'background:rgba(10,16,26,.64)!important','color:#fff!important',
      'backdrop-filter:blur(5px)','-webkit-backdrop-filter:blur(5px)',
      'font:600 11px/1.3 system-ui,-apple-system,sans-serif!important',
      'box-shadow:0 2px 7px rgba(0,0,0,.25)!important','text-shadow:none!important',
      'opacity:0!important','visibility:hidden!important','pointer-events:none!important',
      'transition:opacity .15s ease,visibility .15s ease!important'
    ].join(';');
    const row=()=>{
      const e=document.createElement('div');
      e.style.cssText='display:flex!important;align-items:center!important;gap:4px!important;min-width:0!important;';
      return e;
    };
    const btn=(id,icon,title)=>{
      const e=document.createElement('button');
      e.id=id;e.type='button';e.textContent=icon;e.title=title;
      e.setAttribute('aria-label',title);
      e.style.cssText=[
        'appearance:none!important','height:23px!important','min-width:25px!important',
        'padding:0 2px!important','margin:0!important','border-radius:5px!important',
        'border:1px solid rgba(255,255,255,.22)!important',
        'background:rgba(255,255,255,.08)!important','color:inherit!important',
        'font:800 16px/1 system-ui!important','cursor:pointer!important',
        'display:flex!important','align-items:center!important','justify-content:center!important'
      ].join(';');
      for(const kind of ['pointerdown','mousedown','mouseup','dblclick','keydown','keyup']){
        e.addEventListener(kind,event=>event.stopPropagation());
      }
      e.addEventListener('click',event=>{event.preventDefault();event.stopPropagation()});
      return e;
    };
    const top=row();
    const clock=document.createElement('span');
    clock.id='npf-liveclock-mini-time';clock.textContent='時刻取得待ち';
    clock.style.cssText='flex:1;min-width:0;white-space:nowrap;font:700 11px/1.2 system-ui;font-variant-numeric:tabular-nums;';
    const power=btn('npf-liveclock-mini-power','⏻','このタブを同期対象にする');
    const sync=btn('npf-liveclock-mini-sync','⟳','この動画の実配信時刻に他のタブを合わせる');
    top.append(clock,power,sync);root.appendChild(top);
    const bottom=row();bottom.style.marginTop='4px';
    const back=btn('npf-liveclock-mini-back','◀','この動画を指定秒数戻す（同期ズレ補正）');
    const step=document.createElement('input');
    step.id='npf-liveclock-mini-step';step.type='number';step.min='1';step.max='60';
    step.step='1';step.value=String(m.step);step.title='ズレ補正秒数（1〜60）';
    step.setAttribute('aria-label','ズレ補正秒数');
    step.style.cssText=[
      'width:34px!important','height:23px!important','min-width:34px!important',
      'border:1px solid rgba(255,255,255,.3)!important','border-radius:4px!important',
      'background:rgba(255,255,255,.10)!important','color:#fff!important',
      'box-sizing:border-box!important','text-align:center!important',
      'font:600 11px system-ui!important','padding:0!important','margin:0!important'
    ].join(';');
    const unit=document.createElement('span');unit.textContent='秒';unit.style.fontSize='10px';
    const ahead=btn('npf-liveclock-mini-ahead','▶','この動画を指定秒数進める（同期ズレ補正）');
    const peers=document.createElement('span');peers.id='npf-liveclock-mini-peers';
    peers.style.cssText='flex:1;white-space:nowrap;text-align:right;opacity:.8;font-size:10px;';
    bottom.append(back,step,unit,ahead,peers);root.appendChild(bottom);
    const correctionRow=row();correctionRow.style.marginTop='4px';
    const correctionToggle=btn('npf-liveclock-mini-correction','補正 ON','この動画のズレ補正をON/OFF');
    correctionToggle.style.cssText+=';min-width:65px!important;font-size:10px!important;';
    const correctionAmount=document.createElement('span');
    correctionAmount.id='npf-liveclock-mini-offset';
    correctionAmount.style.cssText='flex:1;white-space:nowrap;font-size:11px;text-align:center;';
    const correctionClear=btn('npf-liveclock-mini-reset','0に戻す','この動画の保存補正を0秒に戻す');
    correctionClear.style.cssText+=';font-size:10px!important;min-width:56px!important;';
    correctionRow.append(correctionToggle,correctionAmount,correctionClear);
    root.appendChild(correctionRow);
    for(const kind of ['pointerdown','mousedown','mouseup','click','dblclick','keydown','keyup']){
      step.addEventListener(kind,event=>event.stopPropagation());
    }
    const updateStep=()=>{
      const v=Math.round(Number(step.value));
      m.step=Number.isFinite(v)?Math.min(60,Math.max(1,v)):1;
      if(step.value)step.value=String(m.step);
    };
    step.addEventListener('input',updateStep);
    step.addEventListener('change',()=>{updateStep();step.value=String(m.step)});
    power.addEventListener('click',()=>{youtubeLiveClockMarkToggle();youtubeLiveClockMiniRefresh()});
    sync.addEventListener('click',()=>{youtubeLiveClockSyncFromThisTab();youtubeLiveClockMiniRefresh()});
    back.addEventListener('click',()=>youtubeLiveClockMiniCalibrate(-1));
    ahead.addEventListener('click',()=>youtubeLiveClockMiniCalibrate(1));
    correctionToggle.addEventListener('click',()=>{
      const correction=youtubeLiveClockCorrection();
      youtubeLiveClockAdjustCorrection({enable:!correction.enabled});
    });
    correctionClear.addEventListener('click',()=>youtubeLiveClockAdjustCorrection({reset:true}));
    m.root=root;m.host=host;m.videoId=id;m.visible=false;
    if(phone){
      // Keep iPhone touches outside the player's gesture handlers.
      const toggle=btn('npf-liveclock-mini-toggle','同期','同期パネルを開閉');
      const rows=[top,bottom,correctionRow];
      root.prepend(toggle);
      root.style.cssText += [
        '', 'position:fixed!important','top:auto!important','right:auto!important',
        'left:calc(10px + env(safe-area-inset-left,0px))!important',
        'bottom:calc(62px + env(safe-area-inset-bottom,0px))!important',
        'z-index:2147483645!important','background:rgba(16,22,34,.96)!important',
        'max-height:calc(100dvh - 80px - env(safe-area-inset-bottom,0px))!important',
        'overflow:auto!important','overscroll-behavior:contain'
      ].join(';');
      for(const control of root.querySelectorAll('button,input')){
        control.style.cssText+=';height:44px!important;min-width:44px!important;touch-action:manipulation';
      }
      step.style.cssText+=';font-size:16px!important;width:48px!important';
      step.inputMode='numeric';
      toggle.style.cssText+=';width:100%!important;font-size:14px!important';
      correctionToggle.style.cssText+=';min-width:76px!important;font-size:13px!important';
      correctionClear.style.cssText+=';min-width:68px!important;font-size:13px!important';
      top.style.marginTop='4px';
      const expand=open=>{
        toggle.setAttribute('aria-expanded',String(open));
        toggle.textContent=open?'同期を閉じる':'同期';
        root.style.setProperty('width',open?'min(280px, 92vw)':'72px','important');
        for(const row of rows)row.style.setProperty('display',open?'flex':'none','important');
      };
      expand(false);
      toggle.addEventListener('click',()=>expand(toggle.getAttribute('aria-expanded')!=='true'));
      root.style.setProperty('display','block','important');
      host.appendChild(root);
      youtubeLiveClockMiniShow(true);
      youtubeLiveClockMiniRefresh();
      return;
    }
    host.appendChild(root);

    m.onMove=event=>{
      if(event.pointerType==='touch')return;
      const near=youtubeLiveClockMiniNear(event,host);
      if(near!==m.visible)youtubeLiveClockMiniShow(near);
    };
    m.onDown=event=>{
      if(event.pointerType!=='touch'||!youtubeLiveClockMiniNear(event,host))return;
      youtubeLiveClockMiniShow(true);
      clearTimeout(m.touchTimer);
      m.touchTimer=setTimeout(()=>youtubeLiveClockMiniShow(false),3500);
    };
    m.onBlur=()=>youtubeLiveClockMiniShow(false);
    document.addEventListener('pointermove',m.onMove,true);
    document.addEventListener('mousemove',m.onMove,true);
    document.addEventListener('pointerdown',m.onDown,true);
    window.addEventListener('blur',m.onBlur);
    document.addEventListener('pointerleave',m.onBlur,true);
    document.addEventListener('mouseleave',m.onBlur,true);
    youtubeLiveClockMiniRefresh();
  }

  const YT_TS_MAX_SAVED_VIDEOS = 80;
  const YT_TS_MAX_ITEMS = 180;
  const youtubeTimestampUi = {
    boundVideo: null,
    manualOpen: false,
    manualClosed: false,
    videoId: '',
    lastActiveSecond: -1,
  };

  function youtubeTimestampSecondsFromAnchor(anchor) {
    if (!anchor) return null;
    const clockText = String(anchor.textContent || '').trim().match(/\d{1,3}:\d{2}(?::\d{2})?/g)?.[0] || '';
    const fromText = parseClockText(clockText);
    if (Number.isFinite(fromText)) return fromText;
    try {
      const url = new URL(anchor.href || anchor.getAttribute('href') || '', location.href);
      const token = String(url.searchParams.get('t') || url.searchParams.get('start') || '').trim().toLowerCase();
      if (/^\d+$/.test(token)) return Number(token);
      if (/^\d+s$/.test(token)) return Number(token.slice(0, -1));
      if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(token)) return parseClockText(token);
      const m = token.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
      if (m && m[0]) return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
    } catch {}
    return null;
  }

  function youtubeTimestampCommentItems(body) {
    if (!body) return [];
    const anchorSeconds = new Set();
    for (const a of $$('a[href]', body)) {
      const sec = youtubeTimestampSecondsFromAnchor(a);
      if (Number.isFinite(sec) && sec >= 0) anchorSeconds.add(Math.floor(sec));
    }
    if (anchorSeconds.size < 2) return [];

    const text = String(body.textContent || body.innerText || '').replace(/\r/g, '');
    const items = [];
    const seen = new Set();
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/[\t\u00a0]+/g, ' ').trim();
      if (!line) continue;
      const matches = [...line.matchAll(/\d{1,3}:\d{2}(?::\d{2})?/g)];
      for (let i = 0; i < matches.length; i++) {
        const match = matches[i];
        const sec = parseClockText(match[0]);
        if (!Number.isFinite(sec) || !anchorSeconds.has(Math.floor(sec)) || seen.has(Math.floor(sec))) continue;
        const nextIndex = matches[i + 1]?.index ?? line.length;
        let label = line.slice((match.index || 0) + match[0].length, nextIndex)
          .replace(/^[\s　・･|｜:：\-–—~〜→⇒▶▷]+/, '')
          .replace(/[\s　]+$/g, '')
          .trim();
        if (label.length > 110) label = label.slice(0, 107) + '…';
        seen.add(Math.floor(sec));
        items.push({ seconds: Math.floor(sec), label });
      }
    }

    // YouTubeのDOM都合で改行が失われた場合でも、クリック可能な時刻自体は救済する。
    for (const sec of anchorSeconds) {
      if (!seen.has(sec)) items.push({ seconds: sec, label: '' });
    }
    return items.sort((a, b) => a.seconds - b.seconds).slice(0, YT_TS_MAX_ITEMS);
  }

  function youtubeTimestampCommentAuthor(body) {
    const root = body?.closest?.('ytd-comment-thread-renderer, ytd-comment-view-model, ytd-comment-renderer, ytm-comment-thread-renderer, ytm-comment-renderer');
    const author = root?.querySelector?.('#author-text span, #author-text, a#author-text, .author-text');
    return String(author?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  const YT_COMMENT_ROOT_SELECTOR = [
    'ytd-comment-thread-renderer',
    'ytd-comment-view-model',
    'ytd-comment-renderer',
    'ytm-comment-thread-renderer',
    'ytm-comment-renderer'
  ].join(',');

  function youtubeCommentAuthorInfo(root) {
    if (!(root instanceof Element)) return null;
    const authorLink = root.querySelector(
      'a#author-text[href], #author-text a[href], a[href^="/@"], a[href^="/channel/"], a[href^="/user/"], a[href^="/c/"]'
    );
    const authorText = root.querySelector('#author-text span, #author-text, .author-text');
    const name = String(authorText?.textContent || authorLink?.textContent || '')
      .replace(/\s+/g, ' ').trim().slice(0, 80);
    let href = '';
    let key = '';
    try {
      const raw = String(authorLink?.getAttribute?.('href') || authorLink?.href || '').trim();
      if (raw) {
        const url = new URL(raw, location.origin);
        const path = url.pathname.replace(/\/+$/, '');
        const m = path.match(/^\/(?:@[^/?#]+|channel\/UC[A-Za-z0-9_-]+|user\/[^/?#]+|c\/[^/?#]+)/i);
        if (m) {
          href = m[0];
          key = 'channel:' + m[0].toLowerCase();
        }
      }
    } catch {}
    if (!key && name) key = 'name:' + normalizedName(name);
    if (!key) return null;
    return { key, name: name || href || key, href };
  }

  function preferredCommentAuthors() {
    const raw = state.settings?.preferredCommentAuthors;
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const key = String(item?.key || '').trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        name: String(item?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        href: String(item?.href || '').trim().slice(0, 180),
      });
      if (out.length >= 30) break;
    }
    return out;
  }

  function isPreferredCommentAuthor(info) {
    if (!info?.key) return false;
    return preferredCommentAuthors().some(x => x.key === info.key);
  }

  const youtubePriorityBackground = {
    videoId: '',
    token: 0,
    running: false,
    done: false,
    pages: 0,
    scanned: 0,
    found: [],
    bestFallback: null,
    error: '',
    needsApiKey: false,
    replyCache: new Map(),
    replyRevision: 0,
  };

  function resetYoutubePriorityBackground(videoId = currentYoutubeVideoId() || '') {
    youtubePriorityBackground.token++;
    youtubePriorityBackground.videoId = videoId;
    youtubePriorityBackground.running = false;
    youtubePriorityBackground.done = false;
    youtubePriorityBackground.pages = 0;
    youtubePriorityBackground.scanned = 0;
    youtubePriorityBackground.found = [];
    youtubePriorityBackground.bestFallback = null;
    youtubePriorityBackground.replyCache = new Map();
    youtubePriorityBackground.replyRevision = 0;
    youtubePriorityBackground.error = '';
    youtubePriorityBackground.needsApiKey = false;
  }

  function youtubePriorityTextItems(text, limit = YT_TS_MAX_ITEMS) {
    const items = [];
    const seen = new Set();
    for (const rawLine of String(text || '').replace(/\r/g, '').split('\n')) {
      const line = rawLine.replace(/[\t\u00a0]+/g, ' ').trim();
      if (!line) continue;
      const matches = [...line.matchAll(/\d{1,3}:\d{2}(?::\d{2})?/g)];
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        const sec = parseClockText(m[0]);
        if (!Number.isFinite(sec) || seen.has(Math.floor(sec))) continue;
        const next = matches[i + 1]?.index ?? line.length;
        let label = line.slice((m.index || 0) + m[0].length, next)
          .replace(/^[\s　・･|｜:：\-–—~〜→⇒▶▷]+/, '')
          .replace(/[\s　]+$/g, '')
          .trim();
        if (label.length > 110) label = label.slice(0, 107) + '…';
        seen.add(Math.floor(sec));
        items.push({seconds: Math.floor(sec), label});
      }
    }
    return items.sort((a,b) => a.seconds - b.seconds).slice(0, limit);
  }

  // Rank by number of distinct timestamps; likes break ties.
  function youtubePriorityFallbackBetter(candidate, current) {
    if (!candidate || Number(candidate.timestampCount || 0) < 2) return false;
    if (!current) return true;
    const diff = Number(candidate.timestampCount || 0) - Number(current.timestampCount || 0);
    if (diff) return diff > 0;
    const likes = Number(candidate.likeCount || 0) - Number(current.likeCount || 0);
    if (likes) return likes > 0;
    return String(candidate.id || '') < String(current.id || '');
  }

  async function youtubePriorityDataApi(path, key) {
    const join = path.includes('?') ? '&' : '?';
    const res = await gmRequest({
      method: 'GET',
      url: 'https://www.googleapis.com/youtube/v3/' + path + join + 'key=' + encodeURIComponent(key),
      headers: {Accept:'application/json'},
      timeout: 22000,
      responseType: 'text'
    });
    let data;
    try { data = JSON.parse(res.responseText || res.response || '{}'); }
    catch { throw new Error('YouTube APIの応答を解析できません'); }
    if (res.status !== 200 || data.error) {
      throw new Error('YouTube API ' + res.status + '：' + String(data.error?.message || 'コメントを取得できません').slice(0, 120));
    }
    return data;
  }

  async function resolvePreferredCommentTargets(apiKey) {
    const favorites = preferredCommentAuthors();
    const targets = [];
    for (const fav of favorites) {
      let channelId = '';
      const channelPath = String(fav.href || fav.key.replace(/^channel:/, '') || '');
      const direct = channelPath.match(/\/channel\/(UC[A-Za-z0-9_-]{22})/i);
      if (direct) channelId = direct[1];
      if (!channelId) {
        const handle = channelPath.match(/\/(?:@)([^/?#]+)/)?.[1] || '';
        if (handle) {
          try {
            const data = await youtubePriorityDataApi(
              'channels?' + new URLSearchParams({part:'id',forHandle:'@' + handle}),
              apiKey
            );
            channelId = String(data.items?.[0]?.id || '');
          } catch (e) {
            console.warn('[NRH][priority comments] handle resolve failed', e);
          }
        }
      }
      targets.push({
        key: fav.key,
        name: fav.name,
        href: fav.href,
        channelId: /^UC[A-Za-z0-9_-]{22}$/.test(channelId) ? channelId : '',
        normalizedName: normalizedName(fav.name || '')
      });
    }
    return targets;
  }

  function youtubePriorityApiMatch(snippet, targets) {
    const channelId = String(snippet?.authorChannelId?.value || '');
    const name = String(snippet?.authorDisplayName || '').replace(/\s+/g, ' ').trim();
    const normalized = normalizedName(name);
    return targets.find(t =>
      (t.channelId && channelId && t.channelId === channelId) ||
      (!t.channelId && t.normalizedName && normalized === t.normalizedName)
    ) || null;
  }

  function youtubePriorityApiSnapshot(item, target) {
    const snippet = item?.snippet?.topLevelComment?.snippet || {};
    const id = String(item?.snippet?.topLevelComment?.id || item?.id || '');
    const text = String(snippet.textOriginal || snippet.textDisplay || '').replace(/\r/g, '').trim();
    const channelId = String(snippet.authorChannelId?.value || '');
    const info = {
      key: target?.key || (channelId ? 'channel:/channel/' + channelId.toLowerCase() : 'name:' + normalizedName(snippet.authorDisplayName || '')),
      name: String(snippet.authorDisplayName || target?.name || '').replace(/\s+/g, ' ').trim().slice(0,80),
      href: channelId ? '/channel/' + channelId : String(target?.href || '')
    };
    return {
      id,
      info,
      text,
      html: String(snippet.textDisplay || ''),
      items: youtubePriorityTextItems(text),
      likeCount: Number(snippet.likeCount || 0),
      publishedAt: String(snippet.publishedAt || ''),
      replyCount: Math.max(0, Number(item?.snippet?.totalReplyCount || 0)),
      source: 'api'
    };
  }


  // Fetch replies ONLY for top-level comments selected for preferred display.
  // comments.list(parentId) retrieves more than the first five replies that
  // commentThreads may embed. Ordinary replies are never added to the UI.
  function youtubePriorityReplySnapshot(item) {
    const snippet = item?.snippet || {};
    const text = String(snippet.textOriginal || snippet.textDisplay || '').replace(/\r/g, '').trim();
    const items = youtubePriorityTextItems(text, YT_TS_MAX_ITEMS);
    if (!items.length) return null;
    const authorId = String(snippet.authorChannelId?.value || '');
    return {
      id: String(item?.id || ''),
      parentId: String(snippet.parentId || ''),
      info: {
        name: String(snippet.authorDisplayName || '返信者').replace(/\s+/g, ' ').trim().slice(0, 80),
        href: authorId ? '/channel/' + authorId : '',
      },
      text, html: String(snippet.textDisplay || ''), items,
      publishedAt: String(snippet.publishedAt || ''),
      source: 'api-reply',
    };
  }

  function queueYoutubePriorityReplyFetches(apiKey, token) {
    if (!apiKey || token !== youtubePriorityBackground.token) return;
    const videoId = youtubePriorityBackground.videoId;
    if (!videoId || currentYoutubeVideoId() !== videoId) return;

    for (const entry of youtubePriorityOverlayEntries()) {
      if (entry.type !== 'api' || !entry.snapshot?.id) continue;
      // A fallback candidate can change during the search; fetch once settled.
      if (entry.fallback && !youtubePriorityBackground.done) continue;
      const parent = entry.snapshot;
      if (youtubePriorityBackground.replyCache.has(parent.id)) continue;
      if (!(Number(parent.replyCount) > 0)) {
        youtubePriorityBackground.replyCache.set(parent.id, {status:'done', replies:[], scanned:0});
        continue;
      }

      youtubePriorityBackground.replyCache.set(parent.id, {status:'loading', replies:[], scanned:0});
      void (async () => {
        const replies = [];
        const seen = new Set();
        let pageToken = '';
        let scanned = 0;
        let truncated = false;
        try {
          // At most 500 replies per selected parent. Avoid exhausting API quota.
          for (let page = 0; page < 5; page++) {
            if (token !== youtubePriorityBackground.token || currentYoutubeVideoId() !== videoId) return;
            const params = new URLSearchParams({
              part:'snippet', parentId:parent.id, maxResults:'100', textFormat:'html'
            });
            if (pageToken) params.set('pageToken', pageToken);
            const data = await youtubePriorityDataApi('comments?' + params, apiKey);
            const rows = Array.isArray(data.items) ? data.items : [];
            scanned += rows.length;
            for (const row of rows) {
              const snap = youtubePriorityReplySnapshot(row);
              if (!snap || !snap.id || seen.has(snap.id) || snap.parentId !== parent.id) continue;
              seen.add(snap.id);
              replies.push(snap);
            }
            pageToken = String(data.nextPageToken || '');
            if (!pageToken || !rows.length) break;
            if (page === 4) truncated = true;
          }
          if (token !== youtubePriorityBackground.token || currentYoutubeVideoId() !== videoId) return;
          youtubePriorityBackground.replyCache.set(parent.id, {
            status:truncated ? 'partial' : 'done', replies, scanned
          });
        } catch (error) {
          if (token !== youtubePriorityBackground.token || currentYoutubeVideoId() !== videoId) return;
          youtubePriorityBackground.replyCache.set(parent.id, {
            status:'error', replies, scanned,
            error:String(error?.message || error).slice(0, 110)
          });
        }
        if (token !== youtubePriorityBackground.token) return;
        youtubePriorityBackground.replyRevision++;
        renderYoutubePriorityComments();
        ensureYoutubePriorityOverlay();
      })();
    }
  }

  // When the user loads YouTube's native reply section, show the visible
  // timestamp replies even without an API key. Only search within the parent
  // thread's replies renderer, never in adjacent/top-level comments.
  function youtubePriorityDomReplies(root) {
    if (!(root instanceof Element)) return [];
    const replyRoots = root.querySelectorAll(
      'ytd-comment-replies-renderer ytd-comment-view-model, ' +
      'ytd-comment-replies-renderer ytd-comment-renderer, ' +
      'ytm-comment-replies-renderer ytm-comment-renderer, ' +
      '#replies ytd-comment-view-model, #replies ytd-comment-renderer'
    );
    const out = [], seen = new Set();
    for (const replyRoot of replyRoots) {
      // Some renderers wrap another comment renderer; don't count both.
      if (replyRoot.parentElement?.closest(
        'ytd-comment-view-model, ytd-comment-renderer, ytm-comment-renderer'
      )) continue;
      const body = youtubeCommentBody(replyRoot);
      if (!body) continue;
      const text = String(body.textContent || '').replace(/\r/g, '').trim();
      const items = youtubePriorityTextItems(text, YT_TS_MAX_ITEMS);
      if (!items.length) continue;
      const info = youtubeCommentAuthorInfo(replyRoot) || {name:'返信者',href:''};
      const signature = (info.key || info.name || '') + '\u0000' + text.normalize('NFKC');
      if (seen.has(signature)) continue;
      seen.add(signature);
      out.push({id:'dom-reply:' + out.length, info, body, text, items, source:'dom-reply'});
    }
    return out;
  }

  function youtubePriorityEntryReplies(entry) {
    if (!entry) return [];
    const api = entry.type === 'api'
      ? youtubePriorityBackground.replyCache.get(entry.snapshot?.id)
      : null;
    if (api) return Array.isArray(api.replies) ? api.replies : [];
    if (entry.root) return youtubePriorityDomReplies(entry.root);
    return [];
  }

  function appendYoutubePriorityReplies(container, entry, overlay = false) {
    if (!container || !entry) return;
    const replies = youtubePriorityEntryReplies(entry);
    const cached = entry.type === 'api'
      ? youtubePriorityBackground.replyCache.get(entry.snapshot?.id)
      : null;
    if (!replies.length && cached?.status !== 'error' && cached?.status !== 'loading') return;

    const outer = document.createElement('div');
    outer.className = 'npf-yt-priority-replies';
    outer.style.cssText = [
      'margin:9px 0 0 10px','padding:5px 0 0 10px',
      'border-left:2px solid ' + (overlay ? 'rgba(120,186,255,.55)' : 'rgba(80,130,220,.38)'),
      'min-width:0','overflow-wrap:anywhere'
    ].join(';');

    const header = document.createElement('div');
    header.textContent = '↳ タイムスタンプ付き返信' +
      (replies.length ? '（' + replies.length + '件）' : '') +
      (cached?.status === 'loading' ? '　取得中…' : '') +
      (cached?.status === 'partial' ? '　※一部のみ取得' : '');
    header.style.cssText = 'font-size:11px;font-weight:800;opacity:.85;margin:0 0 5px;';
    outer.appendChild(header);

    if (cached?.status === 'error') {
      const warning = document.createElement('div');
      warning.textContent = '返信取得エラー：' + cached.error;
      warning.style.cssText = 'font-size:11px;opacity:.75;margin-bottom:5px;';
      outer.appendChild(warning);
    }

    for (const reply of replies.slice(0, 80)) {
      const row = document.createElement('div');
      row.className = 'npf-yt-priority-reply';
      row.style.cssText = [
        'padding:5px 0','min-width:0','width:100%',
        'box-sizing:border-box','border-bottom:1px solid rgba(128,128,128,.14)'
      ].join(';');
      const author = document.createElement('span');
      author.textContent = '↳ ' + (reply.info?.name || '返信者');
      author.style.cssText = 'display:block;font-size:11px;opacity:.8;font-weight:750;margin-bottom:3px;';
      row.appendChild(author);
      const text = document.createElement('div');
      text.className = 'npf-yt-priority-reply-text';
      text.style.cssText = 'white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;' +
        'font-size:' + (overlay ? '12px' : '13px') + ';line-height:1.5;min-width:0;';
      if (reply.source === 'api-reply') renderYoutubePriorityApiRichText(text, reply);
      else renderYoutubePriorityDomRichText(text, reply.body);
      row.appendChild(text);
      outer.appendChild(row);
    }
    container.appendChild(outer);
  }

  function youtubePriorityTargetSatisfied(target, found) {
    const rows = found.filter(x => x?.targetKey === target.key);
    if (!rows.length) return false;
    return rows.some(x => Array.isArray(x.items) && x.items.length >= 2);
  }

  async function setYoutubePriorityApiKey() {
    const current = String(await gmGet(KEY_YT_API, '') || '');
    const value = window.prompt(
      '優先コメントをスクロールなしで自動検索するための YouTube Data APIキーを入力してください。\nこの端末だけに保存し、Niji Cloudには保存しません。',
      current
    );
    if (value == null) return false;
    const key = String(value).trim();
    if (!key) {
      await gmSet(KEY_YT_API, '');
      resetYoutubePriorityBackground();
      renderYoutubePriorityComments();
      toast('YouTube APIキーを解除しました');
      return false;
    }
    try {
      const id = currentYoutubeVideoId();
      await youtubePriorityDataApi('videos?' + new URLSearchParams({part:'id', id:id || 'dQw4w9WgXcQ'}), key);
      await gmSet(KEY_YT_API, key);
      resetYoutubePriorityBackground(id || '');
      toast('YouTube APIキーを保存しました。優先コメントを裏で探します');
      void startYoutubePriorityBackgroundSearch();
      return true;
    } catch (e) {
      toast(String(e?.message || e));
      return false;
    }
  }

  async function startYoutubePriorityBackgroundSearch() {
    const videoId = currentYoutubeVideoId() || '';
    const favorites = preferredCommentAuthors();
    if (!videoId || !favorites.length) return;

    if (youtubePriorityBackground.videoId !== videoId) resetYoutubePriorityBackground(videoId);
    if (youtubePriorityBackground.running || youtubePriorityBackground.done) return;

    const apiKey = String(await gmGet(KEY_YT_API, '') || '').trim();
    if (!apiKey) {
      youtubePriorityBackground.needsApiKey = true;
      youtubePriorityBackground.error = '';
      renderYoutubePriorityComments();
      return;
    }

    const token = ++youtubePriorityBackground.token;
    youtubePriorityBackground.running = true;
    youtubePriorityBackground.done = false;
    youtubePriorityBackground.needsApiKey = false;
    youtubePriorityBackground.error = '';
    youtubePriorityBackground.pages = 0;
    youtubePriorityBackground.scanned = 0;
    youtubePriorityBackground.found = [];
    youtubePriorityBackground.bestFallback = null;
    renderYoutubePriorityComments();

    try {
      const targets = await resolvePreferredCommentTargets(apiKey);
      let pageToken = '';
      const seenIds = new Set();
      const maxPages = 50;

      for (let page = 0; page < maxPages; page++) {
        if (token !== youtubePriorityBackground.token || currentYoutubeVideoId() !== videoId) return;
        const params = new URLSearchParams({
          part:'snippet',
          videoId,
          maxResults:'100',
          order:'time',
          textFormat:'html'
        });
        if (pageToken) params.set('pageToken', pageToken);
        const data = await youtubePriorityDataApi('commentThreads?' + params, apiKey);

        youtubePriorityBackground.pages = page + 1;
        const items = Array.isArray(data.items) ? data.items : [];
        youtubePriorityBackground.scanned += items.length;

        for (const item of items) {
          const snippet = item?.snippet?.topLevelComment?.snippet || {};
          const commentId = String(item?.snippet?.topLevelComment?.id || item?.id || '');
          // Rank all distinct timestamps; the rendered/pinned list still caps at 180.
          const timestampCount = youtubePriorityTextItems(
            snippet.textOriginal || snippet.textDisplay || '', Infinity).length;
          if (timestampCount >= 2 && commentId) {
            const candidateRank = {id:commentId,timestampCount,likeCount:Number(snippet.likeCount || 0)};
            if (youtubePriorityFallbackBetter(candidateRank, youtubePriorityBackground.bestFallback)) {
              const candidate = youtubePriorityApiSnapshot(item, null);
              candidate.timestampCount = timestampCount;
              youtubePriorityBackground.bestFallback = candidate;
            }
          }
          const target = youtubePriorityApiMatch(snippet, targets);
          if (!target) continue;
          const snap = youtubePriorityApiSnapshot(item, target);
          if (!snap.id || seenIds.has(snap.id)) continue;
          seenIds.add(snap.id);
          snap.targetKey = target.key;
          youtubePriorityBackground.found.push(snap);
        }

        renderYoutubePriorityComments();
        ensureYoutubePriorityOverlay();
        queueYoutubePriorityReplyFetches(apiKey, token);

        const allSatisfied = targets.length > 0 &&
          targets.every(t => youtubePriorityTargetSatisfied(t, youtubePriorityBackground.found));
        pageToken = String(data.nextPageToken || '');
        if (allSatisfied || !pageToken || !items.length) break;
        await new Promise(resolve => setTimeout(resolve, 120));
      }

      youtubePriorityBackground.done = true;
    } catch (e) {
      youtubePriorityBackground.error = String(e?.message || e);
      youtubePriorityBackground.done = true;
    } finally {
      if (token === youtubePriorityBackground.token) {
        youtubePriorityBackground.running = false;
        renderYoutubePriorityComments();
        ensureYoutubePriorityOverlay();
        queueYoutubePriorityReplyFetches(apiKey, token);
      }
    }
  }

  async function togglePreferredCommentAuthor(info) {
    if (!info?.key) return;
    const current = preferredCommentAuthors();
    const exists = current.some(x => x.key === info.key);
    state.settings.preferredCommentAuthors = exists
      ? current.filter(x => x.key !== info.key)
      : [...current, { key: info.key, name: info.name, href: info.href }].slice(-30);
    await gmSet(KEY_SETTINGS, state.settings);
    resetYoutubePriorityBackground(currentYoutubeVideoId() || '');
    scanYoutubePreferredComments(true);
    if (!exists) void startYoutubePriorityBackgroundSearch();
    toast(exists ? `☆ ${info.name || 'このユーザー'} の優先表示を解除しました` : `⭐ ${info.name || 'このユーザー'} を優先コメントに登録しました`);
  }

  function youtubeCommentBody(root) {
    return root?.querySelector?.('#content-text, .content-text, yt-attributed-string#content-text') || null;
  }

  function seekYoutubeFromPriority(seconds) {
    const video = youtubeVideoElement();
    if (!video) return toast('動画プレイヤーが見つかりません');
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.min(duration, sec);
    const play = video.play();
    if (play?.catch) play.catch(() => {});
  }

  function youtubePriorityTimestampHref(seconds) {
    const id = currentYoutubeVideoId();
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    try {
      const url = new URL('/watch', location.origin);
      if (id) url.searchParams.set('v', id);
      url.searchParams.set('t', sec + 's');
      return url.href;
    } catch {
      return '#';
    }
  }

  function makeYoutubePriorityTimestampLink(label, seconds) {
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    const link = document.createElement('a');
    link.href = youtubePriorityTimestampHref(sec);
    link.textContent = label || formatClock(sec);
    link.className = 'npf-yt-priority-timestamp-link';
    link.dataset.seconds = String(sec);
    link.title = (label || formatClock(sec)) + ' へ移動';
    link.style.cssText = [
      'color:#3ea6ff !important','font-weight:750 !important','text-decoration:underline !important',
      'text-underline-offset:2px','cursor:pointer !important','touch-action:manipulation',
      'pointer-events:auto !important','display:inline !important','font-variant-emoji:text !important'
    ].join(';');
    link.addEventListener('click', e => {
      const video = youtubeVideoElement();
      if (!video) return; // Safari fallback: follow the real ?t= link.
      e.preventDefault();
      e.stopPropagation();
      seekYoutubeFromPriority(sec);
    });
    return link;
  }

  const youtubePriorityEmojiSegmenter =
    typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter(undefined, {granularity:'grapheme'}) : null;

  function youtubePriorityEmojiCode(cluster) {
    return [...String(cluster || '')]
      .map(ch => ch.codePointAt(0))
      .filter(cp => cp !== 0xFE0E && cp !== 0xFE0F)
      .map(cp => cp.toString(16).toLowerCase())
      .join('-');
  }

  function youtubePriorityIsEmojiCluster(cluster) {
    try {
      return /\p{Extended_Pictographic}/u.test(String(cluster || ''));
    } catch {
      return false;
    }
  }

  function makeYoutubePriorityEmojiImage(cluster) {
    const code = youtubePriorityEmojiCode(cluster);
    if (!code) return null;
    const img = document.createElement('img');
    img.className = 'npf-yt-priority-unicode-emoji';
    img.alt = cluster;
    img.title = cluster;
    img.src = 'https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/svg/' + code + '.svg';
    img.style.cssText = [
      'display:inline-block !important',
      'width:1.15em !important','height:1.15em !important',
      'min-width:1.15em !important','min-height:1.15em !important',
      'max-width:1.15em !important','max-height:1.15em !important',
      'vertical-align:-0.18em','object-fit:contain','margin:0 .03em'
    ].join(';');
    img.addEventListener('error', () => {
      img.replaceWith(document.createTextNode(cluster));
    }, {once:true});
    return img;
  }

  function appendYoutubePriorityEmojiText(container, text) {
    const raw = String(text || '');
    if (!raw) return;
    if (!youtubePriorityEmojiSegmenter) {
      container.appendChild(document.createTextNode(raw));
      return;
    }
    for (const part of youtubePriorityEmojiSegmenter.segment(raw)) {
      const cluster = String(part.segment || '');
      if (youtubePriorityIsEmojiCluster(cluster)) {
        const img = makeYoutubePriorityEmojiImage(cluster);
        if (img) container.appendChild(img);
        else container.appendChild(document.createTextNode(cluster));
      } else {
        container.appendChild(document.createTextNode(cluster));
      }
    }
  }

  function appendYoutubePriorityLinkedText(container, text) {
    if (!container) return;
    const raw = String(text || '').replace(/\r/g, '');
    const re = /\d{1,3}:\d{2}(?::\d{2})?/g;
    let last = 0;
    for (const match of raw.matchAll(re)) {
      const index = Number(match.index || 0);
      if (index > last) appendYoutubePriorityEmojiText(container, raw.slice(last, index));
      const sec = parseClockText(match[0]);
      if (Number.isFinite(sec)) container.appendChild(makeYoutubePriorityTimestampLink(match[0], sec));
      else container.appendChild(document.createTextNode(match[0]));
      last = index + match[0].length;
    }
    if (last < raw.length) appendYoutubePriorityEmojiText(container, raw.slice(last));
  }

  function renderYoutubePriorityLinkedText(container, text) {
    if (!container) return;
    container.replaceChildren();
    appendYoutubePriorityLinkedText(container, text);
  }

  function forceYoutubePriorityTimestampLinks(container) {
    if (!container) return;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('a.npf-yt-priority-timestamp-link')) continue;
      if (node.parentElement?.closest('script,style')) continue;
      if (/\d{1,3}:\d{2}(?::\d{2})?/.test(node.nodeValue || '')) nodes.push(node);
    }
    for (const textNode of nodes) {
      const frag = document.createDocumentFragment();
      appendYoutubePriorityLinkedText(frag, textNode.nodeValue || '');
      textNode.replaceWith(frag);
    }
  }

  function decorateYoutubePriorityRichNode(container) {
    if (!container) return;
    for (const img of container.querySelectorAll('img')) {
      const src = String(img.getAttribute('src') || '');
      if (!/^https:\/\//i.test(src)) {
        img.remove();
        continue;
      }
      img.removeAttribute('srcset');
      img.removeAttribute('loading');
      const alt = String(img.getAttribute('alt') || img.getAttribute('title') || '').trim();
      if (alt) {
        img.alt = alt;
        img.title = alt;
      }
      img.style.cssText = [
        'display:inline-block !important','width:20px !important','height:20px !important','object-fit:contain',
        'vertical-align:-4px','margin:0 1px','max-width:none !important','max-height:none !important'
      ].join(';');
    }
    for (const a of container.querySelectorAll('a[href]')) {
      const sec = youtubeTimestampSecondsFromAnchor(a);
      if (Number.isFinite(sec)) {
        const replacement = makeYoutubePriorityTimestampLink(String(a.textContent || '').trim() || formatClock(sec), sec);
        a.replaceWith(replacement);
        continue;
      }
      try {
        const u = new URL(a.getAttribute('href') || '', location.href);
        if (!/^https?:$/i.test(u.protocol)) throw new Error('bad protocol');
        a.href = u.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.style.setProperty('color', '#3ea6ff');
      } catch {
        a.replaceWith(document.createTextNode(a.textContent || ''));
      }
    }
  }

  function youtubePrioritySafeImageFromNode(node) {
    if (!(node instanceof Element)) return null;
    const rawSrc = String(
      node.getAttribute('src') ||
      node.getAttribute('data-src') ||
      node.getAttribute('data-thumb') ||
      ''
    ).trim();
    if (!/^https:\/\//i.test(rawSrc)) return null;

    const img = document.createElement('img');
    img.src = rawSrc;
    const alt = String(node.getAttribute('alt') || node.getAttribute('title') || '').trim();
    if (alt) {
      img.alt = alt;
      img.title = alt;
    }
    img.style.cssText = [
      'display:inline-block !important','width:20px !important','height:20px !important',
      'min-width:20px !important','min-height:20px !important',
      'max-width:20px !important','max-height:20px !important',
      'object-fit:contain','vertical-align:-4px','margin:0 1px'
    ].join(';');
    return img;
  }

  function appendYoutubePriorityRichChildren(target, source) {
    if (!target || !source) return;
    for (const node of [...source.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE) {
        appendYoutubePriorityLinkedText(target, node.nodeValue || '');
        continue;
      }
      if (!(node instanceof Element)) continue;

      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'button') continue;

      if (tag === 'br') {
        target.appendChild(document.createElement('br'));
        continue;
      }

      if (tag === 'img') {
        const img = youtubePrioritySafeImageFromNode(node);
        if (img) target.appendChild(img);
        else {
          const alt = String(node.getAttribute('alt') || node.getAttribute('title') || '');
          if (alt) target.appendChild(document.createTextNode(alt));
        }
        continue;
      }

      if (tag === 'a') {
        const label = String(node.textContent || '').trim();
        const secFromHref = youtubeTimestampSecondsFromAnchor(node);
        const secFromText = parseClockText(label);
        const sec = Number.isFinite(secFromHref) ? secFromHref : secFromText;
        if (Number.isFinite(sec)) {
          target.appendChild(makeYoutubePriorityTimestampLink(label || formatClock(sec), sec));
          continue;
        }

        let href = '';
        try {
          const u = new URL(node.getAttribute('href') || '', location.href);
          if (/^https?:$/i.test(u.protocol)) href = u.href;
        } catch {}

        const a = document.createElement(href ? 'a' : 'span');
        if (href) {
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.style.setProperty('color', '#3ea6ff', 'important');
        }
        appendYoutubePriorityRichChildren(a, node);
        if (!a.childNodes.length) appendYoutubePriorityLinkedText(a, label);
        target.appendChild(a);
        continue;
      }

      const inlineTags = new Set(['span','b','strong','i','em','u','s','small','code','mark']);
      const blockTags = new Set(['div','p']);
      const wrapper = document.createElement(blockTags.has(tag) ? 'div' : inlineTags.has(tag) ? tag : 'span');
      appendYoutubePriorityRichChildren(wrapper, node);
      if (blockTags.has(tag)) {
        wrapper.style.display = 'block';
        wrapper.style.margin = '0';
      }
      target.appendChild(wrapper);
    }
  }

  function renderYoutubePriorityApiRichText(container, snapshot) {
    if (!container) return;
    container.replaceChildren();
    const html = String(snapshot?.html || '');

    if (!html) {
      appendYoutubePriorityLinkedText(container, snapshot?.text || '');
      forceYoutubePriorityTimestampLinks(container);
      return;
    }

    try {
      const doc = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
      const source = doc.body.firstElementChild;
      if (!source) throw new Error('empty');
      appendYoutubePriorityRichChildren(container, source);
      forceYoutubePriorityTimestampLinks(container);
    } catch {
      appendYoutubePriorityLinkedText(container, snapshot?.text || '');
      forceYoutubePriorityTimestampLinks(container);
    }
  }

  function renderYoutubePriorityDomRichText(container, body) {
    if (!container) return;
    container.replaceChildren();
    if (!(body instanceof Element)) return;

    appendYoutubePriorityRichChildren(container, body);
    forceYoutubePriorityTimestampLinks(container);
  }

  function makeYoutubePriorityApiCard(snapshot, fallback = false) {
    const info = snapshot.info || {};
    const card = document.createElement('div');
    card.className = 'npf-yt-priority-card npf-yt-priority-api-card';
    card.style.cssText = [
      'border:1px solid rgba(128,128,128,.28)','border-radius:12px','padding:10px 11px',
      'background:rgba(127,127,127,.08)','color:inherit','font-family:inherit'
    ].join(';');

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:7px;';
    const author = document.createElement(info.href ? 'a' : 'span');
    author.textContent = fallback ? `⏱ ${info.name || 'コメント投稿者'}` : `⭐ ${info.name || '優先ユーザー'}`;
    author.style.cssText = 'font-weight:800;font-size:13px;color:inherit;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;';
    if (info.href) author.href = info.href;
    const badge = document.createElement('span');
    badge.textContent = fallback ? '最多タイムスタンプ ' + Number(snapshot.timestampCount || snapshot.items?.length || 0) + '件' : '自動取得';
    badge.style.cssText = 'font-size:10px;opacity:.58;white-space:nowrap;';
    head.append(author, badge);
    card.appendChild(head);

    const text = document.createElement('div');
    text.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.55;font-family:inherit;';
    renderYoutubePriorityApiRichText(text, snapshot);
    card.appendChild(text);

    if (snapshot.items?.length) {
      const times = document.createElement('div');
      times.style.cssText = 'display:flex;gap:5px;flex-wrap:wrap;margin-top:8px;';
      for (const item of snapshot.items.slice(0, 24)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = formatClock(item.seconds);
        btn.title = item.label ? `${formatClock(item.seconds)} ${item.label}` : `${formatClock(item.seconds)} へ移動`;
        btn.style.cssText = [
          'appearance:none','-webkit-appearance:none','border:1px solid rgba(80,130,220,.38)',
          'border-radius:999px','padding:4px 7px','background:rgba(80,130,220,.10)','color:inherit',
          'font:750 11px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif','cursor:pointer'
        ].join(';');
        btn.addEventListener('click', e => {
          e.preventDefault(); e.stopPropagation(); seekYoutubeFromPriority(item.seconds);
        });
        times.appendChild(btn);
      }
      if (snapshot.items.length >= 2) {
        const pin = document.createElement('button');
        pin.type = 'button';
        pin.textContent = `📌 目次を固定（${snapshot.items.length}）`;
        pin.style.cssText = [
          'appearance:none','-webkit-appearance:none','border:1px solid rgba(128,128,128,.35)',
          'border-radius:999px','padding:4px 8px','background:rgba(127,127,127,.10)','color:inherit',
          'font:750 11px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif','cursor:pointer'
        ].join(';');
        pin.addEventListener('click', e => {
          e.preventDefault(); e.stopPropagation();
          const videoId = currentYoutubeVideoId();
          void saveYoutubeTimestampPin(videoId, snapshot.items, info.name || '').then(ok => {
            if (ok) toast(`📌 タイムスタンプ ${snapshot.items.length}件を固定しました`);
          });
        });
        times.appendChild(pin);
      }
      card.appendChild(times);
    }
    appendYoutubePriorityReplies(card, {type:'api',snapshot});
    return card;
  }

  function makeYoutubePriorityCommentCard(root, info, fallback = false, timestampCount = 0) {
    const body = youtubeCommentBody(root);
    const card = document.createElement('div');
    card.className = 'npf-yt-priority-card';
    card.style.cssText = [
      'border:1px solid rgba(128,128,128,.28)','border-radius:12px','padding:10px 11px',
      'background:rgba(127,127,127,.08)','color:inherit','font-family:inherit'
    ].join(';');

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:7px;';

    const author = document.createElement(info.href ? 'a' : 'span');
    author.textContent = fallback ? `⏱ ${info.name || 'コメント投稿者'}` : `⭐ ${info.name || '優先ユーザー'}`;
    author.style.cssText = 'font-weight:800;font-size:13px;color:inherit;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;';
    if (info.href) author.href = info.href;

    const unstar = document.createElement('button');
    unstar.type = 'button';
    unstar.textContent = '★ 優先中';
    unstar.title = 'このユーザーの優先表示を解除';
    unstar.style.cssText = [
      'appearance:none','-webkit-appearance:none','border:1px solid rgba(128,128,128,.35)',
      'border-radius:999px','padding:5px 8px','background:rgba(255,200,0,.13)','color:inherit',
      'font:700 11px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif','cursor:pointer'
    ].join(';');
    unstar.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      void togglePreferredCommentAuthor(info);
    });

    if (fallback) {
      const badge = document.createElement('span');
      badge.textContent = '最多タイムスタンプ ' + timestampCount + '件';
      badge.style.cssText = 'font-size:10px;opacity:.68;white-space:nowrap;';
      head.append(author, badge);
    } else {
      head.append(author, unstar);
    }
    card.appendChild(head);

    const text = document.createElement('div');
    text.className = 'npf-yt-priority-text';
    text.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.55;font-family:inherit;';
    renderYoutubePriorityDomRichText(text, body);
    card.appendChild(text);

    const items = youtubeTimestampCommentItems(body);
    if (items.length) {
      const times = document.createElement('div');
      times.style.cssText = 'display:flex;gap:5px;flex-wrap:wrap;margin-top:8px;';
      for (const item of items.slice(0, 24)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = formatClock(item.seconds);
        btn.title = item.label ? `${formatClock(item.seconds)} ${item.label}` : `${formatClock(item.seconds)} へ移動`;
        btn.style.cssText = [
          'appearance:none','-webkit-appearance:none','border:1px solid rgba(80,130,220,.38)',
          'border-radius:999px','padding:4px 7px','background:rgba(80,130,220,.10)','color:inherit',
          'font:750 11px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif','cursor:pointer'
        ].join(';');
        btn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          seekYoutubeFromPriority(item.seconds);
        });
        times.appendChild(btn);
      }
      if (items.length >= 2) {
        const pin = document.createElement('button');
        pin.type = 'button';
        pin.textContent = `📌 目次を固定（${items.length}）`;
        pin.style.cssText = [
          'appearance:none','-webkit-appearance:none','border:1px solid rgba(128,128,128,.35)',
          'border-radius:999px','padding:4px 8px','background:rgba(127,127,127,.10)','color:inherit',
          'font:750 11px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif','cursor:pointer'
        ].join(';');
        pin.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          pinYoutubeTimestampComment(body);
        });
        times.appendChild(pin);
      }
      card.appendChild(times);
    }
    appendYoutubePriorityReplies(card, {type:'dom',root});
    return card;
  }

  const youtubePriorityOverlayUi = {
    collapsed: false,
    stamp: '',
    videoId: '',
    lastActive: -1,
    width: 360,
    height: null, // null keeps the original content-based height until adjusted.
    sizeLoaded: false,
    resizing: false,
    heightResizing: false,
    dragging: false,
    // Position offsets relative to the video player (not the viewport).
    // null means the default position; only save after user interaction.
    x: null,
    y: null,
    scrollTop: 0,
    // Priority comments use popover's browser TOP LAYER, which outranks any
    // z-index on the NIJI settings panel. Temporarily suspend that layer.
    panelSuspended: false,
  };

  function youtubePriorityOverlayWidthBounds(host = youtubeTimestampPlayerHost()) {
    const playerWidth = Math.max(240, Number(host?.getBoundingClientRect?.().width || 0));
    const mobile = isMobileYoutubeUi();
    const min = mobile ? 170 : 220;
    const max = Math.max(min, Math.floor(playerWidth * (mobile ? 0.82 : 0.72)));
    return {min, max};
  }

  function clampYoutubePriorityOverlayWidth(value, host = youtubeTimestampPlayerHost()) {
    const {min, max} = youtubePriorityOverlayWidthBounds(host);
    const n = Number(value);
    return Math.max(min, Math.min(max, Number.isFinite(n) ? Math.round(n) : 360));
  }

  // Enlarging the panel is opt-in. The untouched auto-height retains its
  // original 58% mobile / 72% desktop player limit.
  function youtubePriorityOverlayHeightBounds(host = youtubeTimestampPlayerHost()) {
    const playerHeight = Math.max(90, Number(host?.getBoundingClientRect?.().height || 0));
    const viewportHeight = Math.max(90, Number(window.innerHeight || document.documentElement.clientHeight || 0));
    const max = Math.max(75, Math.floor(Math.min(playerHeight * 0.9, playerHeight - 8, viewportHeight - 24)));
    return {min: Math.min(90, max), max};
  }

  function clampYoutubePriorityOverlayHeight(value, host = youtubeTimestampPlayerHost()) {
    const {min, max} = youtubePriorityOverlayHeightBounds(host);
    const n = Number(value);
    return Math.max(min, Math.min(max, Number.isFinite(n) ? Math.round(n) : Math.min(185, max)));
  }

  async function loadYoutubePriorityOverlayUi() {
    if (youtubePriorityOverlayUi.sizeLoaded) return;
    youtubePriorityOverlayUi.sizeLoaded = true;
    try {
      const saved = await gmGet(KEY_YT_PRIORITY_OVERLAY_UI, {});
      if (saved && typeof saved === 'object') {
        youtubePriorityOverlayUi.width = clampYoutubePriorityOverlayWidth(saved.width);
        if (saved.height != null && Number.isFinite(Number(saved.height))) youtubePriorityOverlayUi.height = Math.round(Number(saved.height));
        if (saved.x != null && Number.isFinite(Number(saved.x))) youtubePriorityOverlayUi.x = Math.round(Number(saved.x));
        if (saved.y != null && Number.isFinite(Number(saved.y))) youtubePriorityOverlayUi.y = Math.round(Number(saved.y));
      }
    } catch {}
    const root = $('#npf-yt-priority-overlay');
    if (root) styleYoutubePriorityOverlay(root);
  }

  async function saveYoutubePriorityOverlaySize() {
    try {
      await GM.setValue(KEY_YT_PRIORITY_OVERLAY_UI, {
        width: Math.round(youtubePriorityOverlayUi.width),
        height: youtubePriorityOverlayUi.height == null ? null : Math.round(youtubePriorityOverlayUi.height),
        x: youtubePriorityOverlayUi.x,
        y: youtubePriorityOverlayUi.y,
        savedAt: Date.now(),
      });
    } catch (e) {
      console.warn('[NRH][priority overlay size]', e);
    }
  }

  // YouTube's rendered comment and the Data API represent line breaks/emojis
  // differently. Author + ordered timestamps reliably identify a timestamp
  // memo; other comments use whitespace-normalized text.
  function youtubePriorityCommentFingerprint(authorKey, text, items = []) {
    const author = String(authorKey || '').trim().toLowerCase();
    if (!author) return '';
    const raw = String(text || '');
    const seconds = Array.isArray(items) && items.length >= 2
      ? items.map(item => Math.floor(Number(item?.seconds))).filter(Number.isFinite)
      : youtubePriorityTextItems(raw).map(item => Math.floor(Number(item.seconds)));
    const times = [...new Set(seconds)].sort((a,b) => a-b);
    if (times.length >= 2) return author + '\u0000times:' + times.join(',');
    const clean = raw.normalize('NFKC')
      .replace(/[\u200b-\u200d\ufeff\s]/g, '')
      .toLocaleLowerCase('ja-JP');
    return author + '\u0000text:' + clean.slice(0, 1200);
  }

  function youtubePriorityOverlayEntries() {
    const favorites = preferredCommentAuthors();
    const entries = [], seen = new Set();
    if (favorites.length && youtubePriorityBackground.videoId === currentYoutubeVideoId()) {
      for (const snapshot of youtubePriorityBackground.found || []) {
        const key = String(snapshot.targetKey || snapshot.info?.key || '');
        const sig = youtubePriorityCommentFingerprint(key, snapshot.text, snapshot.items);
        if (!sig || seen.has(sig)) continue;
        seen.add(sig);
        entries.push({type:'api', snapshot, info:snapshot.info || {}, signature:sig});
      }
    }
    const roots = youtubeCommentRoots();
    if (favorites.length) {
      for (const root of roots) {
        const info = youtubeCommentAuthorInfo(root);
        const preferred = info && favorites.find(x => x.key === info.key);
        if (!preferred) continue;
        const body = youtubeCommentBody(root);
        const sig = youtubePriorityCommentFingerprint(preferred.key, body?.textContent || '');
        if (!sig || seen.has(sig)) continue;
        seen.add(sig);
        entries.push({type:'dom', root, body, info, signature:sig});
      }
    }
    // A matching registered user always wins, even when their post has no timestamps.
    if (entries.length) return entries.slice(0, 8);

    let best = null, rank = null;
    if (youtubePriorityBackground.videoId === currentYoutubeVideoId()) {
      const snapshot = youtubePriorityBackground.bestFallback;
      if (snapshot?.timestampCount >= 2) {
        rank = snapshot;
        best = {type:'api', snapshot, info:snapshot.info || {}, fallback:true,
          timestampCount:snapshot.timestampCount,
          signature:'fallback-api:' + snapshot.id + ':' + snapshot.timestampCount};
      }
    }
    // Without a YouTube API key, select the best comment currently loaded on page.
    for (const root of roots) {
      const body = youtubeCommentBody(root);
      const info = youtubeCommentAuthorInfo(root);
      if (!body || !info) continue;
      const timestampCount = youtubePriorityTextItems(body.textContent || '', Infinity).length;
      const candidate = {
        id:'dom:' + info.key + ':' + String(body.textContent || '').slice(0, 100),
        timestampCount, likeCount:0
      };
      if (!youtubePriorityFallbackBetter(candidate, rank)) continue;
      const sig = youtubePriorityCommentFingerprint(info.key, body.textContent || '');
      rank = candidate;
      best = {type:'dom',root,body,info,fallback:true,timestampCount,
        signature:'fallback-dom:' + sig + ':' + timestampCount};
    }
    return best ? [best] : [];
  }

  function youtubePriorityOverlayStamp(entries) {
    return [
      currentYoutubeVideoId() || '',
      entries.map(e => e.signature + ':replies:' + youtubePriorityEntryReplies(e).map(r =>
        r.id + ':' + r.items.map(item => item.seconds).join(',')).join(';')).join('\u0001'),
      youtubePriorityBackground.replyRevision
    ].join('\u0002');
  }

  function styleYoutubePriorityOverlay(root) {
    if (!root) return;
    // A late player position refresh must not reveal comments over the panel.
    if (youtubePriorityOverlayUi.panelSuspended) {
      root.style.setProperty('display', 'none', 'important');
      return;
    }
    const host = youtubeTimestampPlayerHost();
    if (!host) { root.style.display = 'none'; return; }

    // A portal outside the video keeps priority comments above the player,
    // while the native YouTube guide remains above this portal in stacking
    // order. Its saved video-relative x/y position is never shifted.
    const rect = host.getBoundingClientRect();
    const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    const visible = rect.width >= 140 && rect.height >= 90
      && rect.right > 0 && rect.left < vw && rect.bottom > 0 && rect.top < vh;
    if (!visible) { root.style.display = 'none'; return; }

    const mobile = isMobileYoutubeUi();
    const maxWidth = Math.max(120, Math.floor(Math.min(rect.width - 12, vw - 12)));
    const wantedWidth = youtubePriorityOverlayUi.collapsed
      ? Math.min(160, maxWidth)
      : clampYoutubePriorityOverlayWidth(youtubePriorityOverlayUi.width, host);
    const width = Math.min(maxWidth, wantedWidth);
    const resizedHeight = !youtubePriorityOverlayUi.collapsed && youtubePriorityOverlayUi.height != null
      ? clampYoutubePriorityOverlayHeight(youtubePriorityOverlayUi.height, host) : null;
    const maxHeight = resizedHeight == null
      ? Math.max(75, Math.floor(rect.height * (mobile ? 0.58 : 0.72)))
      : youtubePriorityOverlayHeightBounds(host).max;
    const currentHeight = resizedHeight == null
      ? (root.getBoundingClientRect().height || Math.min(185, maxHeight))
      : resizedHeight;
    const maxX = Math.max(4, Math.floor(rect.width - width - 4));
    const maxY = Math.max(4, Math.floor(rect.height - Math.min(currentHeight, maxHeight) - 4));
    const x = Math.max(4, Math.min(maxX,
      youtubePriorityOverlayUi.x == null ? (mobile ? 58 : 20) : youtubePriorityOverlayUi.x));
    const y = Math.max(4, Math.min(maxY,
      youtubePriorityOverlayUi.y == null ? (mobile ? 52 : 36) : youtubePriorityOverlayUi.y));

    // Keep the overlay exactly where the user dragged it. Its DOM layer is
    // below the native YouTube guide, so the guide covers any overlap
    // immediately without polling, repositioning or a one-frame flash.
    const left = Math.max(0, Math.min(vw - Math.min(width, vw),
      Math.round(rect.left + x)));
    const top = Math.max(0, Math.min(vh - (resizedHeight == null ? 40 : resizedHeight), Math.round(rect.top + y)));

    root.style.cssText = [
      'position:fixed',
      `left:${left}px`, `top:${top}px`,
      'right:auto','bottom:auto','margin:0',
      'z-index:2100',
      'display:flex','flex-direction:column',
      `width:${youtubePriorityOverlayUi.collapsed ? 'auto' : width + 'px'}`,
      `height:${resizedHeight == null ? 'auto' : resizedHeight + 'px'}`,
      `max-width:${maxWidth}px`,
      `min-width:${youtubePriorityOverlayUi.collapsed ? '0' : Math.min(mobile ? 170 : 220, maxWidth) + 'px'}`,
      `max-height:${maxHeight}px`,
      'border:1px solid rgba(255,255,255,.20)',
      'border-radius:10px',
      'background:rgba(12,12,12,.58)',
      '-webkit-backdrop-filter:blur(5px)',
      'backdrop-filter:blur(5px)',
      'box-shadow:0 3px 14px rgba(0,0,0,.28)',
      'color:#fff','font-family:inherit',
      'pointer-events:auto','overflow:hidden',
      'box-sizing:border-box'
    ].join(';');
  }

  function updateYoutubePriorityOverlayActive() {
    const root = $('#npf-yt-priority-overlay');
    if (!root || youtubePriorityOverlayUi.collapsed) return;
    const sec = youtubeCurrentSeconds();
    if (sec === youtubePriorityOverlayUi.lastActive) return;
    youtubePriorityOverlayUi.lastActive = sec;

    const links = $$('.npf-yt-priority-timestamp-link[data-seconds]', root);
    let active = null;
    let activeSec = -1;
    for (const link of links) {
      const n = Number(link.dataset.seconds);
      if (Number.isFinite(n) && n <= sec + 1 && n >= activeSec) {
        active = link;
        activeSec = n;
      }
    }
    for (const link of links) {
      const on = link === active;
      link.style.setProperty('background', on ? 'rgba(62,166,255,.34)' : 'transparent', 'important');
      link.style.setProperty('border-radius', on ? '4px' : '0', 'important');
      link.style.setProperty('padding', on ? '0 2px' : '0', 'important');
    }
  }

  function youtubePinnedTimestampOverridesPriority(videoId = currentYoutubeVideoId()) {
    return !!(videoId && state.youtubeTimestampPins?.[videoId]?.items?.length);
  }

  function syncYoutubePriorityOverlayPanelVisibility(_open) {
    // The priority-comment overlay belongs to playback, not the NIJI panel.
    // Keep it visible while the panel is open and clear any stale hidden state
    // left by older versions.
    youtubePriorityOverlayUi.panelSuspended=false;
    const root=$('#npf-yt-priority-overlay');
    if(root) {
      root.style.removeProperty('display');
      root.style.removeProperty('pointer-events');
      styleYoutubePriorityOverlay(root);
    }
    ensureYoutubePriorityOverlay();
  }
  function ensureYoutubePriorityOverlay(force = false) {
    const videoId = currentYoutubeVideoId();
    const existing = $('#npf-yt-priority-overlay');
    // A manual pin overrides the preferred-user portal; never stack both.
    if (youtubePinnedTimestampOverridesPriority(videoId)) {
      existing?.remove();
      youtubePriorityOverlayUi.stamp = '';
      return null;
    }
    if (!videoId) {
      existing?.remove();
      youtubePriorityOverlayUi.stamp = '';
      return null;
    }

    const entries = youtubePriorityOverlayEntries();
    if (!entries.length) {
      existing?.remove();
      youtubePriorityOverlayUi.stamp = '';
      return null;
    }

    // Even if comment scanning updates while settings are open, do not
    // recreate the top-layer popover above the settings sheet.
    if (youtubePriorityOverlayUi.panelSuspended) {
      if(existing) {
        try { if(existing.matches?.(':popover-open')) existing.hidePopover?.(); } catch {}
        existing.style.setProperty('display','none','important');
      }
      return existing || null;
    }

    const host = youtubeTimestampPlayerHost();
    if (!host) return existing || null;

    let root = existing;
    // Mount above the player as a viewport-fixed sibling, not inside the
    // player's stacked layers where Live Chat Overlay can cover it.
    // Apply the guide layer CSS once; never react to sidebar open/close.
    // The priority overlay is always behind the guide, even while it animates.
    if (!document.getElementById('npf-priority-under-guide-css')) {
      const stackStyle=document.createElement('style');
      stackStyle.id='npf-priority-under-guide-css';
      stackStyle.textContent=[
        'ytd-app #guide{z-index:2600!important}',
        'ytd-app tp-yt-app-drawer{z-index:2600!important}',
        'ytd-app ytd-guide-renderer{z-index:2601!important}'
      ].join('\n');
      (document.head || document.documentElement).append(stackStyle);
    }
    const portal = document.querySelector('ytd-app') || document.documentElement;
    if (!root) {
      root = document.createElement('section');
      root.id = 'npf-yt-priority-overlay';
      portal.appendChild(root);
    } else if (root.parentElement !== portal) {
      portal.appendChild(root);
    }

    // Never use the browser's popover top layer here. A top-layer element
    // wins over YouTube's guide regardless of z-index and obscures its links.
    // The fixed document-level portal still floats above the video player.
    try {
      if (root.matches?.(':popover-open')) root.hidePopover?.();
    } catch {}
    root.removeAttribute('popover');

    styleYoutubePriorityOverlay(root);
    const stamp = youtubePriorityOverlayStamp(entries);
    if (force || youtubePriorityOverlayUi.videoId !== videoId || youtubePriorityOverlayUi.stamp !== stamp) {
      const previousBody = root.querySelector('.npf-yt-priority-overlay-body');
      let restoreAnchorSignature = '';
      let restoreAnchorOffset = 0;
      if (previousBody) {
        youtubePriorityOverlayUi.scrollTop = previousBody.scrollTop;
        const bodyRect = previousBody.getBoundingClientRect();
        const previousEntries = [...previousBody.querySelectorAll('.npf-yt-priority-overlay-entry')];
        const anchor = previousEntries.find(el => el.getBoundingClientRect().bottom > bodyRect.top + 1);
        if (anchor) {
          restoreAnchorSignature = String(anchor.dataset.npfPrioritySignature || '');
          restoreAnchorOffset = anchor.getBoundingClientRect().top - bodyRect.top;
        }
      }
      youtubePriorityOverlayUi.videoId = videoId;
      youtubePriorityOverlayUi.stamp = stamp;
      youtubePriorityOverlayUi.lastActive = -1;
      root.replaceChildren();

      const head = document.createElement('div');
      head.style.cssText = [
        'display:flex','align-items:center','gap:6px',
        'padding:7px 8px','background:rgba(0,0,0,.20)',
        'font-size:12px','font-weight:800','line-height:1.2',
        'user-select:none'
      ].join(';');

      const move = document.createElement('div');
      move.textContent = '⠿ 移動';
      move.title = 'ドラッグして優先コメントの位置を移動';
      move.setAttribute('aria-label', move.title);
      move.style.cssText = [
        'flex:0 0 auto','font:800 11px/1.2 sans-serif',
        'padding:5px 6px','border-radius:5px',
        'background:rgba(255,255,255,.13)','cursor:grab',
        'touch-action:none','user-select:none','-webkit-user-select:none'
      ].join(';');
      let dragStart = null;
      move.addEventListener('pointerdown', e => {
        if (e.button != null && e.button !== 0) return;
        dragStart = {
          x: Number(e.clientX), y: Number(e.clientY),
          left: root.getBoundingClientRect().left,
          top: root.getBoundingClientRect().top,
        };
        youtubePriorityOverlayUi.dragging = true;
        try { move.setPointerCapture(e.pointerId); } catch {}
        e.preventDefault();
        e.stopPropagation();
      });
      move.addEventListener('pointermove', e => {
        if (!dragStart || !youtubePriorityOverlayUi.dragging) return;
        const hostRect = youtubeTimestampPlayerHost()?.getBoundingClientRect();
        if (!hostRect) return;
        youtubePriorityOverlayUi.x = Math.round(
          dragStart.left + Number(e.clientX) - dragStart.x - hostRect.left);
        youtubePriorityOverlayUi.y = Math.round(
          dragStart.top + Number(e.clientY) - dragStart.y - hostRect.top);
        styleYoutubePriorityOverlay(root);
        e.preventDefault();
      });
      const endDrag = e => {
        if (!youtubePriorityOverlayUi.dragging) return;
        youtubePriorityOverlayUi.dragging = false;
        dragStart = null;
        try { move.releasePointerCapture(e.pointerId); } catch {}
        void saveYoutubePriorityOverlaySize();
        e.preventDefault();
      };
      move.addEventListener('pointerup', endDrag);
      move.addEventListener('pointercancel', endDrag);

      const title = document.createElement('button');
      title.type = 'button';
      const fallbackOnly = entries.length === 1 && entries[0].fallback;
      title.textContent = fallbackOnly
        ? (youtubePriorityOverlayUi.collapsed ? '⏱ 最多目次' : '⏱ タイムスタンプ最多')
        : (youtubePriorityOverlayUi.collapsed ? '⭐ 優先' : '⭐ 優先コメント');
      title.title = youtubePriorityOverlayUi.collapsed ? '優先コメントを開く' : '優先コメントを折りたたむ';
      title.style.cssText = [
        'appearance:none','-webkit-appearance:none','border:0','background:transparent',
        'color:#fff','padding:0','margin:0','font:inherit','font-weight:850',
        'cursor:pointer','text-align:left','flex:1'
      ].join(';');

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.textContent = youtubePriorityOverlayUi.collapsed ? '▶' : '◀';
      toggle.title = youtubePriorityOverlayUi.collapsed ? '開く' : '折りたたむ';
      toggle.style.cssText = [
        'appearance:none','-webkit-appearance:none','border:0','background:transparent',
        'color:#fff','padding:2px 3px','font:800 12px/1 sans-serif','cursor:pointer'
      ].join(';');

      const toggleCollapsed = () => {
        const currentBody = root.querySelector('.npf-yt-priority-overlay-body');
        if (currentBody) youtubePriorityOverlayUi.scrollTop = currentBody.scrollTop;
        youtubePriorityOverlayUi.collapsed = !youtubePriorityOverlayUi.collapsed;
        youtubePriorityOverlayUi.stamp = '';
        ensureYoutubePriorityOverlay(true);
      };
      title.addEventListener('click', toggleCollapsed);
      toggle.addEventListener('click', toggleCollapsed);
      head.append(move, title, toggle);
      root.appendChild(head);

      if (!youtubePriorityOverlayUi.collapsed) {
        const resize = document.createElement('div');
        resize.className = 'npf-yt-priority-overlay-resize';
        resize.title = '左右にドラッグして幅を変更';
        resize.setAttribute('aria-label', '優先コメントの幅を変更');
        resize.style.cssText = [
          'position:absolute','top:0','right:0','bottom:0','width:10px',
          'z-index:4','cursor:ew-resize','touch-action:none','user-select:none',
          'background:linear-gradient(to left,rgba(255,255,255,.12),transparent)',
          'opacity:.55'
        ].join(';');

        let startX = 0;
        let startWidth = 0;
        const onMove = e => {
          if (!youtubePriorityOverlayUi.resizing) return;
          const next = startWidth + (Number(e.clientX) - startX);
          youtubePriorityOverlayUi.width = clampYoutubePriorityOverlayWidth(next, youtubeTimestampPlayerHost());
          root.style.setProperty('width', youtubePriorityOverlayUi.width + 'px', 'important');
          root.querySelector('.npf-yt-priority-overlay-body')?.style.setProperty('width', '100%', 'important');
          styleYoutubePriorityOverlay(root);
          e.preventDefault();
        };
        const onEnd = e => {
          if (!youtubePriorityOverlayUi.resizing) return;
          youtubePriorityOverlayUi.resizing = false;
          try { resize.releasePointerCapture?.(e.pointerId); } catch {}
          void saveYoutubePriorityOverlaySize();
          e.preventDefault();
        };
        resize.addEventListener('pointerdown', e => {
          youtubePriorityOverlayUi.resizing = true;
          startX = Number(e.clientX);
          startWidth = root.getBoundingClientRect().width;
          resize.setPointerCapture?.(e.pointerId);
          e.preventDefault();
          e.stopPropagation();
        });
        resize.addEventListener('pointermove', onMove);
        resize.addEventListener('pointerup', onEnd);
        resize.addEventListener('pointercancel', onEnd);
        root.appendChild(resize);

        // Independent bottom-edge grip. Existing right-edge width control,
        // player-relative positioning and scroll state remain unchanged.
        const heightResize = document.createElement('div');
        heightResize.className = 'npf-yt-priority-overlay-resize-height';
        heightResize.title = '上下にドラッグして高さを変更';
        heightResize.setAttribute('aria-label', '優先コメントの高さを変更');
        heightResize.textContent = '↕ 高さ';
        heightResize.style.cssText = [
          'position:absolute','left:0','right:12px','bottom:0','height:16px',
          'z-index:4','display:flex','align-items:center','justify-content:center',
          'font:700 10px/1 sans-serif','border-radius:0 0 0 10px',
          'cursor:ns-resize','touch-action:none','user-select:none','-webkit-user-select:none',
          'background:linear-gradient(to top,rgba(255,255,255,.18),rgba(255,255,255,.03))',
          'color:rgba(255,255,255,.85)'
        ].join(';');
        let heightStartY = 0;
        let heightStart = 0;
        heightResize.addEventListener('pointerdown', e => {
          if (e.button != null && e.button !== 0) return;
          youtubePriorityOverlayUi.heightResizing = true;
          heightStartY = Number(e.clientY);
          heightStart = root.getBoundingClientRect().height;
          try { heightResize.setPointerCapture(e.pointerId); } catch {}
          e.preventDefault();
          e.stopPropagation();
        });
        heightResize.addEventListener('pointermove', e => {
          if (!youtubePriorityOverlayUi.heightResizing) return;
          youtubePriorityOverlayUi.height = clampYoutubePriorityOverlayHeight(
            heightStart + Number(e.clientY) - heightStartY, youtubeTimestampPlayerHost());
          styleYoutubePriorityOverlay(root);
          e.preventDefault();
        });
        const endHeightResize = e => {
          if (!youtubePriorityOverlayUi.heightResizing) return;
          youtubePriorityOverlayUi.heightResizing = false;
          try { heightResize.releasePointerCapture?.(e.pointerId); } catch {}
          void saveYoutubePriorityOverlaySize();
          e.preventDefault();
        };
        heightResize.addEventListener('pointerup', endHeightResize);
        heightResize.addEventListener('pointercancel', endHeightResize);
        root.appendChild(heightResize);

        const body = document.createElement('div');
        body.className = 'npf-yt-priority-overlay-body';
        body.style.cssText = [
          'overflow:auto','overscroll-behavior:contain','overflow-anchor:none','-webkit-overflow-scrolling:touch',
          'padding:7px 12px 20px 8px','display:grid','gap:8px',
          'width:100%','min-width:0','min-height:0','flex:1 1 auto','box-sizing:border-box',
          'max-height:calc(100% - 32px)','font-size:12px','line-height:1.45',
          'text-shadow:0 1px 2px rgba(0,0,0,.92)'
        ].join(';');

        for (const entry of entries) {
          const block = document.createElement('div');
          block.className = 'npf-yt-priority-overlay-entry';
          block.dataset.npfPrioritySignature = String(entry.signature || '');
          block.style.cssText = [
            'padding:6px 7px','border-radius:7px','min-width:0','width:100%','box-sizing:border-box',
            'background:rgba(0,0,0,.22)','border:1px solid rgba(255,255,255,.08)'
          ].join(';');

          const author = document.createElement('div');
          author.textContent = entry.fallback
            ? '⏱ ' + (entry.info?.name || 'コメント投稿者') + '（' + entry.timestampCount + '件）'
            : (entry.info?.name ? '⭐ ' + entry.info.name : '⭐ 優先ユーザー');
          author.style.cssText = 'font-size:11px;font-weight:850;margin-bottom:4px;opacity:.92;min-width:0;overflow-wrap:anywhere;word-break:break-word;';
          block.appendChild(author);

          const text = document.createElement('div');
          text.className = 'npf-yt-priority-overlay-text';
          text.style.cssText = [
            'white-space:pre-wrap','overflow-wrap:anywhere','word-break:break-word','color:#fff',
            'width:100%','min-width:0','max-width:100%','box-sizing:border-box',
            'font-family:inherit','font-size:12px','line-height:1.45'
          ].join(';');

          if (entry.type === 'api') renderYoutubePriorityApiRichText(text, entry.snapshot);
          else renderYoutubePriorityDomRichText(text, entry.body);
          block.appendChild(text);
          appendYoutubePriorityReplies(block, entry, true);
          body.appendChild(block);
        }

        body.addEventListener('scroll', () => {
          youtubePriorityOverlayUi.scrollTop = body.scrollTop;
        }, {passive:true});

        root.appendChild(body);
        const restoreScrollTop = Math.max(0, Number(youtubePriorityOverlayUi.scrollTop) || 0);
        requestAnimationFrame(() => {
          if (!body.isConnected) return;
          let target = restoreScrollTop;
          if (restoreAnchorSignature) {
            const bodyRect = body.getBoundingClientRect();
            const anchor = [...body.querySelectorAll('.npf-yt-priority-overlay-entry')]
              .find(el => el.dataset.npfPrioritySignature === restoreAnchorSignature);
            if (anchor) target += (anchor.getBoundingClientRect().top - bodyRect.top) - restoreAnchorOffset;
          }
          const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
          target = Math.max(0, Math.min(target, maxScroll));
          body.scrollTop = target;
          youtubePriorityOverlayUi.scrollTop = target;
        });
      }
    }

    styleYoutubePriorityOverlay(root);
    updateYoutubePriorityOverlayActive();
    return root;
  }

  function showYoutubePriorityDiagnostic() {
    let restartError = '';
    try { scanYoutubePreferredComments(true); }
    catch (error) { restartError = String(error?.message || error); }

    const entries = youtubePriorityOverlayEntries();
    const favs = preferredCommentAuthors();
    const host = youtubeTimestampPlayerHost();
    const playerRect = host?.getBoundingClientRect();
    const box = $('#npf-yt-priority-overlay');
    const boxRect = box?.getBoundingClientRect();
    const css = box ? getComputedStyle(box) : null;
    let topLayer = false;
    try { topLayer = !!box?.matches(':popover-open'); } catch {}
    const externalOverlay = !!document.querySelector(
      '#yt-chat-overlay, [id^="yt-chat-overlay"], .yt-chat-overlay-settings-button'
    );

    const r = rect => rect ? [
      Math.round(rect.left), Math.round(rect.top),
      Math.round(rect.width), Math.round(rect.height)
    ].join(',') : 'なし';

    window.alert([
      'NIJI 優先コメント診断 v' + VERSION,
      '優先登録ユーザー: ' + favs.length + '人',
      '一致コメント: ' + entries.filter(e => !e.fallback).length + '件 (API ' +
        (youtubePriorityBackground.found?.length || 0) + '件)',
      'タイムスタンプ最多候補: ' + (entries.find(e => e.fallback)
        ? entries.find(e => e.fallback).timestampCount + '件（' +
          (entries.find(e => e.fallback).type === 'api' ? 'API' : '表示済みコメント') + '）'
        : 'なし'),
      '取得状況: ' + (youtubePriorityBackground.error || (
        youtubePriorityBackground.running ? '検索中' :
        youtubePriorityBackground.needsApiKey ? 'YouTube APIキー未設定' :
        youtubePriorityBackground.done ? '取得完了' : '待機中')),
      'Live Chat Overlayの要素: ' + (externalOverlay ? 'あり' : '未検出'),
      '動画領域 x,y,w,h: ' + r(playerRect),
      '優先表示枠: ' + (box ? 'あり' : 'なし'),
      '優先表示枠 x,y,w,h: ' + r(boxRect),
      '表示CSS: ' + (css ? [css.display, css.visibility, css.opacity].join(' / ') : '-'),
      '最前面表示: ' + (topLayer ? 'Popover有効' : '通常表示'),
      ...(restartError ? ['診断時エラー: ' + restartError] : [])
    ].join('\n'));
  }

  function youtubeCommentRoots() {
    return Array.from(document.querySelectorAll(YT_COMMENT_ROOT_SELECTOR)).filter(root => {
      if (!(root instanceof Element) || !root.isConnected) return false;
      const parent = root.parentElement;
      return !parent?.closest?.(YT_COMMENT_ROOT_SELECTOR);
    });
  }

  function priorityCommentMount(roots) {
    const first = roots.find(root => root instanceof Element && root.isConnected);
    if (!first) return null;
    return first.parentElement || first;
  }

  let youtubePriorityCommentsCollapsed = false;
  let youtubePriorityCommentsVideoId = '';

  function renderYoutubePriorityComments() {
    if (youtubePriorityCommentsVideoId !== currentYoutubeVideoId()) {
      youtubePriorityCommentsVideoId = currentYoutubeVideoId();
      youtubePriorityCommentsCollapsed = false;
    }
    if (!currentYoutubeVideoId()) {
      $('#npf-yt-priority-comments')?.remove();
      return;
    }
    const favorites = preferredCommentAuthors();
    const roots = youtubeCommentRoots().filter(root => !root.closest?.('#npf-yt-priority-comments'));
    const mount = priorityCommentMount(roots);
    const entries = youtubePriorityOverlayEntries();
    if (!mount || !roots.length || (!favorites.length && !entries.length)) {
      $('#npf-yt-priority-comments')?.remove();
      return;
    }

    let box = $('#npf-yt-priority-comments');
    if (!box) {
      box = document.createElement('section');
      box.id = 'npf-yt-priority-comments';
    }
    if (box.parentElement !== mount) mount.insertBefore(box, mount.firstChild);
    box.replaceChildren();
    box.style.cssText = [
      'display:block','margin:8px 0 12px','padding:10px','border:1px solid rgba(255,190,0,.35)',
      'border-radius:14px','background:rgba(255,190,0,.055)','color:inherit',
      'font-family:-apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif'
    ].join(';');

    const heading = document.createElement('div');
    heading.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
    const title = document.createElement('div');
    title.textContent = '⭐ 優先コメント';
    title.style.cssText = 'font-size:14px;font-weight:850;margin-bottom:8px;';
    const collapse = document.createElement('button');
    collapse.type = 'button';
    collapse.className = 'npf-yt-priority-collapse';
    collapse.textContent = youtubePriorityCommentsCollapsed ? '▶ 開く' : '▼ 折りたたむ';
    collapse.setAttribute('aria-expanded', String(!youtubePriorityCommentsCollapsed));
    collapse.title = youtubePriorityCommentsCollapsed ? '優先コメントを展開' : '優先コメントを折りたたむ';
    collapse.style.cssText = [
      'appearance:none','background:rgba(127,127,127,.12)','color:inherit',
      'border:1px solid rgba(128,128,128,.30)','border-radius:8px',
      'font:750 11px/1.2 sans-serif','padding:6px 9px','cursor:pointer','flex-shrink:0'
    ].join(';');
    collapse.addEventListener('click', () => {
      youtubePriorityCommentsCollapsed = !youtubePriorityCommentsCollapsed;
      renderYoutubePriorityComments();
    });
    heading.append(title, collapse);
    box.appendChild(heading);

    // Render the same de-duplicated entries used by the player overlay.
    const fallback = entries.length === 1 && entries[0].fallback;
    if (fallback) title.textContent = '⏱ タイムスタンプ最多コメント';
    if (youtubePriorityCommentsCollapsed) return;

    const status = document.createElement('div');
    status.style.cssText = 'font-size:11px;line-height:1.5;opacity:.68;margin:-2px 0 8px;';
    if (youtubePriorityBackground.running) {
      status.textContent = `🔎 裏でコメントを検索中… ${youtubePriorityBackground.scanned.toLocaleString()}件確認`;
    } else if (youtubePriorityBackground.error) {
      status.textContent = '⚠️ 自動検索：' + youtubePriorityBackground.error;
    } else if (youtubePriorityBackground.done) {
      status.textContent = `✅ スクロールなしで ${youtubePriorityBackground.scanned.toLocaleString()}件を確認済み`;
    } else if (youtubePriorityBackground.needsApiKey) {
      status.textContent = '自動検索には、この端末のYouTube Data APIキーを一度設定してください。';
    } else {
      status.textContent = '優先ユーザーを裏で自動検索します。';
    }
    box.appendChild(status);
    if (fallback) {
      const notice = document.createElement('div');
      notice.textContent = (favorites.length ? '登録した優先ユーザーの一致コメントがないため、' : '優先ユーザーが未登録のため、') +
        '確認できたコメントから時刻リンク最多の1件を自動表示しています。' +
        (youtubePriorityBackground.running ? '（検索中・候補は更新されます）' : '');
      notice.style.cssText = 'font-size:11px;line-height:1.5;margin:0 0 8px;opacity:.8;';
      box.appendChild(notice);
    }

    if (youtubePriorityBackground.needsApiKey) {
      const setup = document.createElement('button');
      setup.type = 'button';
      setup.textContent = '🔑 YouTube APIキーを設定して自動検索';
      setup.style.cssText = [
        'appearance:none','-webkit-appearance:none','border:1px solid rgba(128,128,128,.35)',
        'border-radius:9px','padding:7px 9px','margin:0 0 8px','background:rgba(127,127,127,.10)',
        'color:inherit','font:700 12px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif','cursor:pointer'
      ].join(';');
      setup.addEventListener('click', () => void setYoutubePriorityApiKey());
      box.appendChild(setup);
    }

    if (!entries.length) {
      const waiting = document.createElement('div');
      waiting.textContent = youtubePriorityBackground.running
        ? '優先ユーザーのコメントを探しています。コメント欄をスクロールする必要はありません。'
        : 'この動画では、登録した優先ユーザーのコメントはまだ見つかっていません。';
      waiting.style.cssText = 'font-size:12px;line-height:1.55;opacity:.72;';
      box.appendChild(waiting);
      return;
    }

    const list = document.createElement('div');
    list.style.cssText = 'display:grid;gap:8px;';
    for (const entry of entries) {
      list.appendChild(entry.type === 'api'
        ? makeYoutubePriorityApiCard(entry.snapshot, !!entry.fallback)
        : makeYoutubePriorityCommentCard(entry.root, entry.info, !!entry.fallback, entry.timestampCount || 0));
    }
    box.appendChild(list);
  }

  function bindYoutubePriorityButton(root) {
    if (!(root instanceof Element)) return;
    const info = youtubeCommentAuthorInfo(root);
    if (!info) return;
    let button = root.querySelector('.npf-yt-priority-author-btn');
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'npf-yt-priority-author-btn';
      button.style.cssText = [
        'appearance:none','-webkit-appearance:none','display:inline-flex','align-items:center',
        'margin:7px 0 2px 6px','padding:5px 9px','border-radius:999px',
        'border:1px solid rgba(128,128,128,.38)','background:rgba(127,127,127,.10)',
        'color:inherit','font:700 12px/1.25 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif',
        'cursor:pointer','vertical-align:middle'
      ].join(';');
      button.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const latest = youtubeCommentAuthorInfo(root);
        if (latest) void togglePreferredCommentAuthor(latest);
      });
      const mount = root.querySelector('#toolbar, #action-buttons, .toolbar');
      const body = youtubeCommentBody(root);
      if (mount) mount.appendChild(button);
      else body?.insertAdjacentElement('afterend', button);
    }
    const preferred = isPreferredCommentAuthor(info);
    button.textContent = preferred ? '★ 優先中' : '☆ この人を優先';
    button.title = preferred ? 'このユーザーの優先表示を解除' : 'このユーザーのコメントをコメント欄上部へ表示';
    button.style.setProperty('background', preferred ? 'rgba(255,200,0,.13)' : 'rgba(127,127,127,.10)');
  }

  function scanYoutubePreferredComments(force = false) {
    if (!isYoutubeHost() || !currentYoutubeVideoId()) return;
    const roots = youtubeCommentRoots();
    for (const root of roots) bindYoutubePriorityButton(root);
    renderYoutubePriorityComments();
    ensureYoutubePriorityOverlay();
    if (preferredCommentAuthors().length) void startYoutubePriorityBackgroundSearch();
  }

  async function saveYoutubeTimestampPin(videoId, items, author = '') {
    if (!videoId || !Array.isArray(items) || items.length < 2) return false;
    const now = Date.now();
    state.youtubeTimestampPins = {
      ...(state.youtubeTimestampPins || {}),
      [videoId]: {
        videoId,
        items: items.slice(0, YT_TS_MAX_ITEMS).map(x => ({
          seconds: Math.max(0, Math.floor(Number(x?.seconds) || 0)),
          label: String(x?.label || '').slice(0, 110),
        })),
        author: String(author || '').slice(0, 80),
        savedAt: now,
      },
    };
    // GM領域が無制限に増えないよう、最近使った動画だけ保持する。
    state.youtubeTimestampPins = Object.fromEntries(
      Object.entries(state.youtubeTimestampPins)
        .sort((a, b) => Number(b[1]?.savedAt || 0) - Number(a[1]?.savedAt || 0))
        .slice(0, YT_TS_MAX_SAVED_VIDEOS)
    );
    await gmSet(KEY_YT_TS_PINS, state.youtubeTimestampPins);
    youtubeTimestampUi.manualOpen = true;
    youtubeTimestampUi.manualClosed = false;
    youtubeTimestampUi.videoId = videoId;
    $('#npf-yt-priority-overlay')?.remove();
    youtubePriorityOverlayUi.stamp = '';
    ensureYoutubeTimestampOverlay(true);
    return true;
  }

  async function clearYoutubeTimestampPin(videoId = currentYoutubeVideoId()) {
    if (!videoId || !state.youtubeTimestampPins?.[videoId]) return;
    delete state.youtubeTimestampPins[videoId];
    await gmSet(KEY_YT_TS_PINS, state.youtubeTimestampPins);
    youtubeTimestampUi.manualOpen = false;
    youtubeTimestampUi.manualClosed = false;
    $('#npf-yt-ts-overlay')?.remove();
    ensureYoutubePriorityOverlay(true);
    toast('📌 この動画の固定タイムスタンプを解除しました');
  }

  function pinYoutubeTimestampComment(body) {
    const videoId = currentYoutubeVideoId();
    const items = youtubeTimestampCommentItems(body);
    if (!videoId || items.length < 2) return toast('固定できるタイムスタンプが2件以上見つかりません');
    const author = youtubeTimestampCommentAuthor(body);
    void saveYoutubeTimestampPin(videoId, items, author).then(ok => {
      if (ok) toast(`📌 タイムスタンプ ${items.length}件を固定しました`);
    });
  }

  function scanYoutubeTimestampComments() {
    if (!currentYoutubeVideoId()) return;
    const bodies = $$(
      'ytd-comment-thread-renderer #content-text, ytd-comment-view-model #content-text, ytd-comment-renderer #content-text, ' +
      'ytm-comment-thread-renderer #content-text, ytm-comment-renderer #content-text'
    );
    for (const body of bodies) {
      if (!(body instanceof Element)) continue;
      if (body.dataset.npfTimestampPinBound === '1') continue;
      const items = youtubeTimestampCommentItems(body);
      if (items.length < 2) continue;

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'npf-yt-ts-pin-btn';
      button.textContent = `📌 目次を固定（${items.length}）`;
      button.title = 'このコメントのタイムスタンプを動画上の目次として固定';
      button.style.cssText = [
        'appearance:none','-webkit-appearance:none','display:inline-flex','align-items:center','gap:4px',
        'margin:7px 0 2px 8px','padding:5px 9px','border-radius:999px',
        'border:1px solid rgba(128,128,128,.38)','background:rgba(127,127,127,.10)',
        'color:inherit','font:700 12px/1.25 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif',
        'cursor:pointer','vertical-align:middle'
      ].join(';');
      button.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        pinYoutubeTimestampComment(body);
      });

      const mount = body.closest('ytd-comment-thread-renderer, ytd-comment-view-model, ytd-comment-renderer, ytm-comment-thread-renderer, ytm-comment-renderer')
        ?.querySelector?.('#toolbar, #action-buttons, .toolbar');
      if (mount) mount.appendChild(button);
      else body.insertAdjacentElement('afterend', button);
      body.dataset.npfTimestampPinBound = '1';
    }
  }

  function youtubeTimestampPlayerHost() {
    const video = youtubeVideoElement();
    return video?.closest?.('#movie_player, .html5-video-player')
      || $('#movie_player')
      || $('.html5-video-player')
      || video?.parentElement
      || null;
  }

  function styleYoutubeTimestampOverlay(root) {
    if (!root) return;
    const mobile = isMobileYoutubeUi();
    root.style.cssText = [
      'position:absolute',
      `right:${mobile ? '7px' : '12px'}`,
      `top:${mobile ? '10%' : '12%'}`,
      'z-index:80','display:flex','flex-direction:column','align-items:flex-end','gap:5px',
      `max-width:${mobile ? '72%' : '46%'}`,
      'pointer-events:none','font-family:-apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif',
      'color:#fff','text-shadow:0 1px 3px rgba(0,0,0,.95),0 0 2px rgba(0,0,0,.85)'
    ].join(';');
  }

  function bindYoutubeTimestampVideo(video) {
    if (!video || youtubeTimestampUi.boundVideo === video) return;
    youtubeTimestampUi.boundVideo = video;
    video.addEventListener('play', () => {
      youtubeTimestampUi.manualOpen = false;
      youtubeTimestampUi.manualClosed = false;
      updateYoutubeTimestampOverlayState();
    });
    video.addEventListener('pause', () => {
      youtubeTimestampUi.manualOpen = false;
      youtubeTimestampUi.manualClosed = false;
      updateYoutubeTimestampOverlayState();
    });
    video.addEventListener('timeupdate', updateYoutubeTimestampActiveRow, { passive: true });
  }

  function updateYoutubeTimestampActiveRow() {
    const root = $('#npf-yt-ts-overlay');
    if (!root) return;
    const current = youtubeCurrentSeconds();
    if (current === youtubeTimestampUi.lastActiveSecond) return;
    youtubeTimestampUi.lastActiveSecond = current;
    const rows = $$('.npf-yt-ts-row', root);
    let active = null;
    for (const row of rows) {
      const sec = Number(row.dataset.seconds);
      if (Number.isFinite(sec) && sec <= current + 1) active = row;
    }
    for (const row of rows) {
      const on = row === active;
      row.setAttribute('aria-current', on ? 'true' : 'false');
      row.style.setProperty('background', on ? 'rgba(0,0,0,.36)' : 'rgba(0,0,0,.16)');
      row.style.setProperty('font-weight', on ? '850' : '700');
      row.style.setProperty('opacity', on ? '1' : '.92');
    }
  }

  function updateYoutubeTimestampOverlayState() {
    const root = $('#npf-yt-ts-overlay');
    if (!root) return;
    const video = youtubeVideoElement();
    bindYoutubeTimestampVideo(video);
    const playing = !!video && !video.paused && !video.ended;
    const open = playing ? youtubeTimestampUi.manualOpen : !youtubeTimestampUi.manualClosed;
    root.dataset.open = open ? '1' : '0';

    const list = $('.npf-yt-ts-list', root);
    const source = $('.npf-yt-ts-source', root);
    const clear = $('.npf-yt-ts-clear', root);
    const toggle = $('.npf-yt-ts-toggle', root);
    if (list) list.style.setProperty('display', open ? 'flex' : 'none');
    if (source) source.style.setProperty('display', open ? 'block' : 'none');
    if (clear) clear.style.setProperty('display', open ? 'inline-flex' : 'none');
    if (toggle) {
      toggle.style.setProperty('opacity', playing && !open ? '.48' : '.96');
      toggle.style.setProperty('background', open ? 'rgba(0,0,0,.20)' : 'rgba(0,0,0,.10)');
      toggle.title = open ? 'タイムスタンプ目次を畳む' : 'タイムスタンプ目次を開く';
    }
    updateYoutubeTimestampActiveRow();
  }

  function ensureYoutubeTimestampOverlay(forceRender = false) {
    const videoId = currentYoutubeVideoId();
    const saved = videoId ? state.youtubeTimestampPins?.[videoId] : null;
    const existing = $('#npf-yt-ts-overlay');
    if (!videoId || !saved?.items?.length) {
      existing?.remove();
      return null;
    }
    const host = youtubeTimestampPlayerHost();
    if (!host) return existing || null;

    let root = existing;
    if (!root) {
      root = document.createElement('div');
      root.id = 'npf-yt-ts-overlay';
      host.appendChild(root);
    } else if (root.parentElement !== host) {
      host.appendChild(root);
    }
    styleYoutubeTimestampOverlay(root);

    const stamp = String(saved.savedAt || 0);
    if (forceRender || root.dataset.videoId !== videoId || root.dataset.savedAt !== stamp) {
      root.dataset.videoId = videoId;
      root.dataset.savedAt = stamp;
      root.replaceChildren();
      youtubeTimestampUi.lastActiveSecond = -1;

      const top = document.createElement('div');
      top.style.cssText = 'display:flex;align-items:center;gap:5px;pointer-events:auto;';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'npf-yt-ts-toggle';
      toggle.textContent = `📌 目次 ${saved.items.length}`;
      toggle.style.cssText = [
        'appearance:none','-webkit-appearance:none','border:1px solid rgba(255,255,255,.24)',
        'border-radius:999px','padding:5px 9px','background:rgba(0,0,0,.10)','color:#fff',
        'font:800 12px/1.2 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif',
        'text-shadow:0 1px 3px rgba(0,0,0,.95)','box-shadow:0 1px 5px rgba(0,0,0,.18)','cursor:pointer'
      ].join(';');
      toggle.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const video = youtubeVideoElement();
        const currentlyOpen = root.dataset.open === '1';
        if (video && !video.paused && !video.ended) {
          youtubeTimestampUi.manualOpen = !currentlyOpen;
        } else {
          youtubeTimestampUi.manualClosed = currentlyOpen;
        }
        updateYoutubeTimestampOverlayState();
      });

      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'npf-yt-ts-clear';
      clear.textContent = '×';
      clear.title = 'この動画の固定タイムスタンプを解除';
      clear.style.cssText = [
        'appearance:none','-webkit-appearance:none','display:none','width:27px','height:27px',
        'align-items:center','justify-content:center','border-radius:999px',
        'border:1px solid rgba(255,255,255,.20)','background:rgba(0,0,0,.14)','color:#fff',
        'font:800 15px/1 sans-serif','cursor:pointer','text-shadow:0 1px 3px rgba(0,0,0,.95)'
      ].join(';');
      clear.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (confirm('この動画の固定タイムスタンプを解除しますか？')) void clearYoutubeTimestampPin(videoId);
      });
      top.append(toggle, clear);
      root.appendChild(top);

      const source = document.createElement('div');
      source.className = 'npf-yt-ts-source';
      source.textContent = saved.author ? `📌 ${saved.author} のタイムスタンプ` : '📌 固定したタイムスタンプ';
      source.style.cssText = [
        'display:none','max-width:100%','padding:1px 5px','font-size:11px','font-weight:750',
        'line-height:1.35','opacity:.82','pointer-events:none','white-space:nowrap',
        'overflow:hidden','text-overflow:ellipsis'
      ].join(';');
      root.appendChild(source);

      const list = document.createElement('div');
      list.className = 'npf-yt-ts-list';
      list.style.cssText = [
        'display:none','flex-direction:column','align-items:stretch','gap:3px',
        'max-height:min(52vh,430px)','max-width:100%','overflow:auto','overscroll-behavior:contain',
        'scrollbar-width:thin','pointer-events:auto','padding:1px'
      ].join(';');

      for (const item of saved.items.slice(0, YT_TS_MAX_ITEMS)) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'npf-yt-ts-row';
        row.dataset.seconds = String(item.seconds);
        const label = String(item.label || '').trim();
        row.textContent = label ? `${formatClock(item.seconds)}　${label}` : formatClock(item.seconds);
        row.title = `${formatClock(item.seconds)} へ移動`;
        row.style.cssText = [
          'appearance:none','-webkit-appearance:none','display:block','width:100%',
          'max-width:100%','border:0','border-radius:6px','padding:4px 7px',
          'background:rgba(0,0,0,.16)','color:#fff','text-align:left',
          'font:700 12px/1.35 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif',
          'text-shadow:0 1px 3px rgba(0,0,0,.98),0 0 2px rgba(0,0,0,.9)',
          'white-space:normal','overflow-wrap:anywhere','cursor:pointer','opacity:.92'
        ].join(';');
        row.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          const video = youtubeVideoElement();
          if (!video) return toast('動画プレイヤーが見つかりません');
          const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
          video.currentTime = Math.max(0, Math.min(duration, Number(item.seconds) || 0));
          youtubeTimestampUi.manualOpen = false;
          youtubeTimestampUi.manualClosed = false;
          const play = video.play();
          if (play?.catch) play.catch(() => updateYoutubeTimestampOverlayState());
          updateYoutubeTimestampOverlayState();
        });
        list.appendChild(row);
      }
      root.appendChild(list);
    }

    youtubeTimestampUi.videoId = videoId;
    bindYoutubeTimestampVideo(youtubeVideoElement());
    updateYoutubeTimestampOverlayState();
    return root;
  }

  function syncYoutubeTimestampFeature() {
    if (!isYoutubeHost()) return;
    scanYoutubeTimestampComments();
    scanYoutubePreferredComments();
    ensureYoutubePriorityOverlay();
    updateYoutubePriorityOverlayActive();
    ensureYoutubeTimestampOverlay();
  }

  let youtubeSeekHandoffRun = 0;
  let youtubeExplicitSeekLast = {key:'',startedAt:0};

  // An incoming YouTube timestamp is an intentional seek, not a watch-history
  // resume. This also covers external Wiki links that do not create a GM handoff.
  function youtubeIncomingTimestampSeconds(rawValue) {
    const raw = String(rawValue ?? '').trim().toLowerCase();
    if (!raw || raw.length > 50) return null;
    let seconds = null;
    if (/^\d+s?$/.test(raw)) seconds = Number(raw.replace(/s$/, ''));
    else if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw)) {
      const parts = raw.split(':').map(Number);
      if (parts.slice(1).some(p => p >= 60)) return null;
      seconds = parts.reduce((total, part) => total * 60 + part, 0);
    } else {
      // 1h20m30s, 4m5s, 1h, etc. are emitted by older Wiki links.
      const match = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
      if (match && (match[1] || match[2] || match[3])) {
        seconds = Number(match[1] || 0) * 3600 +
          Number(match[2] || 0) * 60 + Number(match[3] || 0);
      }
    }
    return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 7 * 24 * 3600
      ? seconds : null;
  }

  function youtubeIncomingTimestampFromUrl() {
    if (!isYoutubeHost()) return null;
    try {
      const url = new URL(location.href);
      const videoId = currentYoutubeVideoId();
      if (!videoId) return null;
      const params = [url.searchParams];
      if (url.hash && url.hash.length > 1) {
        params.push(new URLSearchParams(url.hash.slice(1)));
      }
      for (const query of params) {
        for (const key of ['t', 'start', 'time_continue']) {
          if (!query.has(key)) continue;
          const seconds = youtubeIncomingTimestampSeconds(query.get(key));
          if (seconds !== null) return {videoId,seconds};
        }
      }
    } catch (error) {
      console.debug('[NRH][YouTube timestamp URL]', String(error?.message || error));
    }
    return null;
  }

  async function applyYoutubeSeekHandoff() {
    if (!isYoutubeHost()) return false;

    // The URL takes precedence over GM handoff: a timestamped link from
    // wikiwiki.jp does not (and should not need to) run our userscript.
    const incoming = youtubeIncomingTimestampFromUrl();
    let handoff = null;
    try { handoff = await gmGet(KEY_YT_SEEK_HANDOFF, null); }
    catch { if (!incoming) return false; }

    const handoffVideoId = String(handoff?.videoId || '');
    const handoffSeconds = Number(handoff?.seconds);
    const createdAt = Number(handoff?.createdAt || 0);
    const handoffValid = !!(
      handoffVideoId &&
      Number.isFinite(handoffSeconds) &&
      handoffSeconds >= 0 &&
      createdAt &&
      Date.now() - createdAt <= 2 * 60 * 1000
    );
    if (!incoming && !handoffValid) {
      if (handoff) void gmSet(KEY_YT_SEEK_HANDOFF, null).catch(() => {});
      return false;
    }
    const videoId = incoming?.videoId || handoffVideoId;
    const seconds = incoming ? incoming.seconds : handoffSeconds;
    if (currentYoutubeVideoId() !== videoId) return false;

    // Ignore duplicate SPA navigation events for the same explicit timestamp
    // while its corrective seeks are already scheduled.
    if (incoming) {
      const key = videoId + ':' + seconds;
      if (youtubeExplicitSeekLast.key === key &&
          Date.now() - youtubeExplicitSeekLast.startedAt < 6400) return true;
      youtubeExplicitSeekLast = {key,startedAt:Date.now()};
    }

    const run = ++youtubeSeekHandoffRun;
    // A handoff should be one-shot; never discard another video's valid seek.
    if (handoff && (!handoffValid || handoffVideoId === videoId)) {
      void gmSet(KEY_YT_SEEK_HANDOFF, null).catch(() => {});
    }

    const startedAt = Date.now();
    const delays = [0, 350, 900, 1700, 2800, 4300, 5600];

    const applyOnce = () => {
      if (run !== youtubeSeekHandoffRun || currentYoutubeVideoId() !== videoId) return;
      const video = youtubeVideoElement();
      if (!video || video.readyState < 1) return;

      const current = Number(video.currentTime);
      if (!Number.isFinite(current)) return;

      // Do not interrupt playback already progressing from the requested time.
      // Correct only a substantial jump to YouTube's remembered resume point.
      const elapsed = Math.max(0, (Date.now() - startedAt) / 1000);
      const expected = seconds + (video.paused ? 0 : elapsed);
      const nearRequested = Math.abs(current - seconds) <= 7;
      const nearExpected = Math.abs(current - expected) <= 7;
      if (!nearRequested && !nearExpected) {
        try {
          video.currentTime = seconds;
          console.info('[NRH] YouTube resume overridden by requested timestamp', {
            videoId, seconds, previous: current,
          });
        } catch (err) {
          console.debug('[NRH][timestamp seek]', err?.message || err);
        }
      }
    };

    for (const delay of delays) setTimeout(applyOnce, delay);
    return true;
  }

  function seekYoutube(delta) {
    const video = youtubeVideoElement();
    if (!video) {
      toast('動画プレイヤーが見つかりません');
      return;
    }
    const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.max(0, Math.min(duration, video.currentTime + Number(delta || 0)));
    updateYoutubePanel();
  }

  async function saveYoutubeSync(videoId = currentYoutubeVideoId(), seconds = youtubeCurrentSeconds()) {
    if (!videoId) return null;
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    state.syncPoints[videoId] = value;
    await gmSet(KEY_SYNC, state.syncPoints);
    updateYoutubePanel();
    return value;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}

    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch {
      return false;
    }
  }

  async function copyYoutubeTimestamp() {
    const id = currentYoutubeVideoId();
    if (!id) return toast('動画IDを取得できません');
    const sec = youtubeCurrentSeconds();
    const clock = formatClock(sec);
    const url = youtubeUrl(id, sec);
    const mode = state.settings.youtubeCopyMode === 'url-only' ? 'url-only' : 'title-url';

    let text = url;
    if (mode === 'title-url') {
      const title = youtubeTitle();
      const channel = youtubeChannelName();
      text = `${clock}｜${title}${channel ? `｜${channel}` : ''}\n${url}`;
    }

    const ok = await copyText(text);
    const modeLabel = mode === 'url-only' ? 'URLのみ' : 'タイトル＋URL';
    toast(ok ? `📋 ${clock} をコピーしました（${modeLabel}）` : 'コピーに失敗しました');
  }

  function openComment2434ForCurrentVideo() {
    const id = currentYoutubeVideoId();
    if (!id) return toast('動画IDを取得できません');
    openUrl(`https://comment2434.com/comment/video/${encodeURIComponent(id)}/`);
  }


  async function ensureYoutubeApiKey() {
    if (state.apiKey) return true;
    const value = window.prompt('Holodex APIキーを入力してください。\\n（にじさんじコメント検索側と同じ保存先を使います）', '');
    if (value == null) return false;
    const key = String(value).trim();
    if (!key) {
      toast('Holodex APIキーが未設定です');
      return false;
    }
    state.apiKey = key;
    await gmSet(KEY_API, state.apiKey);
    toast('Holodex APIキーを保存しました');
    return true;
  }

  async function openYoutubeQuickSettings() {
    const value = window.prompt(
      'Holodex APIキーを変更できます。\\n空欄で保存すると未設定になります。',
      state.apiKey || ''
    );
    if (value == null) return;
    state.apiKey = String(value).trim();
    await gmSet(KEY_API, state.apiKey);
    toast(state.apiKey ? 'Holodex APIキーを保存しました' : 'Holodex APIキーを解除しました');
    updateYoutubePanel();
  }

  async function favoriteCurrentYoutubeChannel() {
    const id = currentYoutubeVideoId();
    if (!id) return toast('動画IDを取得できません');
    if (!(await ensureYoutubeApiKey())) return;
    try {
      const source = await apiGet(`/videos/${encodeURIComponent(id)}?lang=ja`);
      await toggleFavorite(source);
      updateYoutubePanel();
    } catch (err) {
      console.error('[NPF][YouTube favorite]', err);
      toast(err?.message || 'お気に入り操作に失敗しました');
    }
  }

  async function searchOtherPovsFromYoutube() {
    const id = currentYoutubeVideoId();
    if (!id) return toast('動画IDを取得できません');
    if (!(await ensureYoutubeApiKey())) return;

    const sec = youtubeCurrentSeconds();
    await saveYoutubeSync(id, sec);

    // Never display the previous video's supplement while a new POV search runs.
    document.querySelector('#npf-yt-panel #npf-pov-supplement')?.remove();
    const results = $('#npf-yt-results');
    if (results) {
      results.replaceChildren();
      const loading = document.createElement('div');
      loading.className = 'npf-yt-result-empty';
      loading.textContent = `${formatClock(sec)} の瞬間に対応する別視点を探しています…`;
      results.appendChild(loading);
    }

    const searchToken = (searchOtherPovsFromYoutube._runToken = Number(searchOtherPovsFromYoutube._runToken || 0) + 1);
    try {
      const source = await apiGet(`/videos/${encodeURIComponent(id)}?lang=ja`);
      if (searchToken !== searchOtherPovsFromYoutube._runToken) return;
      resetYoutubePovDiagnostics(source, sec);

      let currentCandidates = [];
      let matches = [];

      // Favorites are the highest-priority path. Start them immediately after
      // source metadata is available; never wait for the focused Holodex search.
      // This matters when one fast Holodex request stalls until its ~20s timeout.
      const mergeAndRender = (incoming = []) => {
        if (!active() || !incoming.length) return;
        const mergedMap = new Map(currentCandidates.map(v => [v.id, v]));
        for (const v of incoming) if (v?.id) mergePovCandidate(mergedMap, v);
        currentCandidates = [...mergedMap.values()];
        matches = buildMatches(source, currentCandidates, sec);
        renderYoutubeMatches(source, matches, sec);
      };

      const active = () => searchToken === searchOtherPovsFromYoutube._runToken && currentYoutubeVideoId() === id;
      const server = povServer(source);
      const serverStatus = message => {
        if (!results || !active()) return;
        results.dataset.serverStatus = message;
        const note = results.querySelector('.npf-server-status');
        if (note) note.textContent = message;
      };
      serverStatus(server ? server + ' の他視点を追加検索中…' : '');
      if (server) void fetchServerPovs(source, sec, mergeAndRender, active)
        .then(message => serverStatus(message || ''))
        .catch(e => serverStatus('サーバー追加検索に失敗しました。' + e.message));

      void fetchFavoritePovCandidates(source, sec, batch => mergeAndRender(batch))
        .catch(e => console.debug('[NRH][YouTube POV favorites]', String(e?.message || e)));

      // Run the focused first-page Holodex search at the same time. When it
      // returns, merge it into anything favorites may already have displayed.
      void fetchYoutubePovFastCandidates(source, sec, batch=>mergeAndRender(batch)).then(() => {
        if (searchToken !== searchOtherPovsFromYoutube._runToken) return;
        attachPovSupplement(source, matches, sec, true, currentCandidates);

        if (isMobileYoutubeUi()) {
          const panel = $('#npf-yt-panel');
          if (panel && results) {
            const position = results.getBoundingClientRect().top - panel.getBoundingClientRect().top;
            panel.scrollTop += position - 64;
          }
        }
      }).catch(e => console.debug('[NRH][YouTube POV fast background]', String(e?.message || e)));

      // Expand in the background. Never keep the user on a loading screen while
      // the broad 24h/page search completes.
      void fetchCandidates(source).then(async broad => {
        if (searchToken !== searchOtherPovsFromYoutube._runToken) return;
        const mergedMap = new Map(currentCandidates.map(v => [v.id, v]));
        for (const v of broad) if (v?.id) mergePovCandidate(mergedMap, v);
        currentCandidates = [...mergedMap.values()];
        matches = buildMatches(source, currentCandidates, sec);
        renderYoutubeMatches(source, matches, sec);

        // Explicit participant recovery is also background-only.
        const extra = await fetchPovExplicitGapCandidates(source, currentCandidates).catch(() => []);
        if (active()) mergeAndRender(extra);
      }).catch(e => console.debug('[NRH][YouTube POV broad background]', String(e?.message || e)));
    } catch (err) {
      console.error('[NPF][YouTube POV]', err);
      if (results) {
        results.replaceChildren();
        const error = document.createElement('div');
        error.className = 'npf-yt-result-empty error';
        error.textContent = err?.message || '別視点検索に失敗しました';
        results.appendChild(error);
      }
      toast(err?.message || '別視点検索に失敗しました');
    }
  }

  // Retain the unverified same-time bucket across background fetch refreshes.
  // A Nijisanji opponent can have a completely different title/game tag, so
  // hiding all !sameGame matches makes a retrieved archive seem nonexistent.
  const youtubePovUnknownUi={sourceId:'',expanded:false,query:'',limit:40};

  function youtubePovUnknownCandidates(matches, groupFilter='all') {
    return matches.filter(m => !m.related && !m.sameGame && !m.nijisanjiPriority && povGroupPass(m.v,groupFilter))
      .sort((a,b) =>
        Number(b.priorityFavorite)-Number(a.priorityFavorite) ||
        b.overlapRatio-a.overlapRatio ||
        b.score-a.score ||
        Math.abs(Number(a.candidateStartOffset||0)) -
          Math.abs(Number(b.candidateStartOffset||0)));
  }

  function renderYoutubeMatches(source, matches, syncOffset, povOrgFilter = 'all') {
    const area = $('#npf-yt-results');
    if (!area) return;

    area.replaceChildren();
    povAttachFilter(area, povOrgFilter, mode => renderYoutubeMatches(source, matches, syncOffset, mode));

    if(youtubePovUnknownUi.sourceId!==source.id){
      youtubePovUnknownUi.sourceId=source.id;
      youtubePovUnknownUi.expanded=false;
      youtubePovUnknownUi.query='';
      youtubePovUnknownUi.limit=40;
    }
    const related = matches.filter(m => m.related && povGroupPass(m.v, povOrgFilter));
    const list = sortPovForDisplay(related);

    const summary = document.createElement('div');
    summary.className = 'npf-yt-result-summary';
    summary.textContent = list.length
      ? '関連候補 '+list.length+'件 ／ お気に入り → にじさんじ → 外部の順'
      : '関連候補なし';
    area.appendChild(summary);
    const serverNote = document.createElement('div');
    serverNote.className = 'npf-server-status';
    serverNote.textContent = area.dataset.serverStatus || '';
    area.appendChild(serverNote);

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'npf-yt-result-empty';
      empty.textContent = '同時刻だっただけの無関係な配信は表示していません。';
      area.appendChild(empty);
    }

    const drawOne = (m) => {
      const card = document.createElement('div');
      card.className = 'npf-yt-result-card' + (m.favorite ? ' fav' : '');

      const title = document.createElement('div');
      title.className = 'npf-yt-result-title';
      title.textContent = m.v.title || '';
      card.appendChild(title);

      const channel = document.createElement('div');
      channel.className = 'npf-yt-result-channel';
      channel.textContent = channelName(m.v);
      card.appendChild(channel);

      const meta = document.createElement('div');
      meta.className = 'npf-yt-result-meta';
      const reasons = m.reasons?.length ? `・${m.reasons.join(' / ')}` : '';
      meta.textContent = '対応位置 '+formatClock(correctedCandidateOffset(source, m))+'（再生は5秒前から）'+reasons;
      card.appendChild(meta);

      const buttons = document.createElement('div');
      buttons.className = 'npf-yt-result-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'npf-yt-btn primary';
      openBtn.textContent = '同じ瞬間を開く';
      openBtn.addEventListener('click', () => {
        void openYoutubeAtPovTime(m.v.id, correctedCandidateOffset(source, m));
      });
      buttons.appendChild(openBtn);

      const favBtn = document.createElement('button');
      favBtn.type = 'button';
      favBtn.className = 'npf-yt-btn';
      favBtn.textContent = m.priorityFavorite ? '★' : '☆';
      favBtn.title = m.favorite ? 'お気に入りから外す' : 'お気に入りに追加';
      favBtn.addEventListener('click', async () => {
        await toggleFavorite(m.v);
        m.favorite = isFavorite(m.v);
        m.priorityFavorite = isPovPriorityFavorite(m.v);
        favBtn.textContent = m.priorityFavorite ? '★' : '☆';
        card.classList.toggle('fav', m.favorite);
      });
      buttons.appendChild(favBtn);

      for (const delta of [-30, -10, 10, 30]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'npf-yt-cal-btn';
        b.textContent = `${delta > 0 ? '+' : '−'}${Math.abs(delta)}`;
        b.title = `この視点の同期補正を${delta > 0 ? '+' : ''}${delta}秒`;
        b.addEventListener('click', async () => {
          const value = await adjustCalibration(source, m.v, delta);
          meta.textContent = `対応位置 ${formatClock(correctedCandidateOffset(source, m))}（再生は5秒前から）${m.reasons?.length ? `・${m.reasons.join(' / ')}` : ''}`;
          toast(`${channelName(m.v)}：同期補正 ${value > 0 ? '+' : ''}${value}秒`);
        });
        buttons.appendChild(b);
      }

      card.appendChild(buttons);
      return card;
    };

    list.forEach(m => area.appendChild(drawOne(m)));

    renderYoutubePovDiagnostics();
    if (isMobileYoutubeUi()) styleMobileYoutubePanel($('#npf-yt-panel'));
  }

  async function clearYoutubeSync() {
    const id = currentYoutubeVideoId();
    if (!id) return;
    delete state.syncPoints[id];
    await gmSet(KEY_SYNC, state.syncPoints);
    updateYoutubePanel();
    toast('この動画の同期位置を解除しました');
  }

  // Mobile YouTube may discard GM.addStyle's stylesheet or override its rules.
  // Keep this view usable with inline !important styles, independently of page CSS.
  // Scope this strictly to the mobile YouTube panel (comment2434 and desktop stay as-is).
  function styleMobileYoutubePanel(panel) {
    if (!panel || !isMobileYoutubeUi()) return;
    const put = (el, declarations) => {
      if (!el) return;
      for (const [property, value] of Object.entries(declarations)) {
        el.style.setProperty(property, value, 'important');
      }
    };
    const one = (selector, declarations) => put(panel.querySelector(selector), declarations);
    const all = (selector, declarations) => panel.querySelectorAll(selector)
      .forEach(element => put(element, declarations));

    put(panel, {
      position:'fixed', top:'auto', right:'0', bottom:'0', left:'0',
      margin:'0', width:'100%', 'max-width':'100%',
      height:'min(86dvh, 780px)', 'max-height':'calc(100dvh - 8px)',
      'box-sizing':'border-box', 'border-radius':'20px 20px 0 0',
      background:'#171c2a', color:'#f5f7ff',
      'font-family':'-apple-system, BlinkMacSystemFont, "Noto Sans JP", sans-serif',
      'font-size':'14px', 'line-height':'1.5',
      'overflow-y':'auto', 'overflow-x':'hidden',
      '-webkit-overflow-scrolling':'touch', 'overscroll-behavior':'contain',
      border:'1px solid #4c5980',
      'box-shadow':'0 -16px 56px rgba(0,0,0,.5)',
      'z-index':'2147483646'
    });
    one('.npf-yt-head', {
      position:'sticky', top:'0', 'z-index':'3', display:'flex',
      'align-items':'center', 'justify-content':'space-between', gap:'10px',
      'min-height':'54px', padding:'10px 16px', 'box-sizing':'border-box',
      background:'#232b42', 'border-bottom':'1px solid #45516e'
    });
    one('.npf-yt-head-title', {'font-size':'17px', 'font-weight':'800', color:'#fff'});
    one('.npf-yt-tabs', {display:'grid','grid-template-columns':'repeat(2,minmax(0,1fr))',gap:'8px',
      position:'sticky',top:'54px','z-index':'3',padding:'10px 16px',background:'#171c2a',
      'border-bottom':'1px solid #45516e'});
    all('.npf-yt-tab', {appearance:'none',display:'block','min-height':'44px',
      'font-size':'13px','font-weight':'800',color:'#fff',border:'1px solid #52607e',
      'border-radius':'11px',padding:'9px 6px','line-height':'1.4',
      background:'#303b53','white-space':'normal'});
    all('.npf-yt-tab[aria-pressed="true"]', {background:'#596fe0','border-color':'#8297ff'});
    one('.npf-yt-close', {
      appearance:'none', border:'1px solid #66728d', 'border-radius':'11px',
      background:'#39445f', color:'#fff', 'font-size':'14px', 'font-weight':'700',
      'min-height':'44px', 'min-width':'80px', padding:'9px 12px', cursor:'pointer'
    });
    one('.npf-yt-body', {
      display:'block', padding:'14px 16px calc(30px + env(safe-area-inset-bottom, 0px))',
      'box-sizing':'border-box'
    });
    one('.npf-yt-video-title', {
      'font-size':'15px', 'font-weight':'800', 'line-height':'1.55', color:'#f5f7ff',
      'overflow-wrap':'anywhere'
    });
    one('.npf-yt-channel', {'font-size':'13px',color:'#c8d0e2','margin-top':'5px'});
    one('.npf-yt-timebox', {
      display:'flex', 'align-items':'center', 'justify-content':'space-between',
      gap:'10px', margin:'12px 0 10px', padding:'12px',
      background:'#101727', border:'1px solid #435276', 'border-radius':'12px'
    });
    one('.npf-yt-time-label', {'font-size':'12px',color:'#d0daf2','font-weight':'700'});
    one('#npf-yt-current-time', {'font-size':'26px','font-weight':'900',color:'#fff','font-variant-numeric':'tabular-nums'});
    one('#npf-yt-sync-status', {'font-size':'12px',color:'#cad4ec','text-align':'right'});
    one('.npf-yt-seek', {
      display:'grid', 'grid-template-columns':'repeat(4,minmax(0,1fr))',
      gap:'7px', margin:'8px 0 12px'
    });
    one('.npf-yt-howto', {
      padding:'11px 12px', margin:'0 0 12px',
      'border-radius':'11px', background:'#243352',color:'#edf1ff',
      'font-size':'13px','line-height':'1.55'
    });
    one('.npf-yt-actions', {
      display:'grid', 'grid-template-columns':'repeat(2,minmax(0,1fr))',
      gap:'9px', margin:'10px 0 12px'
    });
    all('.npf-yt-btn', {
      appearance:'none', border:'1px solid #52607e', 'border-radius':'12px',
      background:'#303b53',color:'#f5f7ff','min-height':'44px',
      padding:'9px 10px','font-size':'13px','font-weight':'750',
      'line-height':'1.4','white-space':'normal',cursor:'pointer',
      'box-sizing':'border-box','overflow-wrap':'anywhere'
    });
    all('.npf-yt-btn.primary', {
      background:'#596fe0',border:'1px solid #8297ff',color:'#fff','font-weight':'850'
    });
    one('#npf-yt-other-pov', {
      'grid-column':'1 / -1', 'min-height':'56px',
      'font-size':'17px','font-weight':'850',
      background:'#586fe0',border:'1px solid #8297ff',color:'#fff'
    });
    all('.npf-yt-btn:disabled', {opacity:'.52'});
    one('.npf-yt-copy-pref', {
      display:'flex','align-items':'center',gap:'10px',margin:'13px 0',
      padding:'10px',background:'#212b40',border:'1px solid #43506d',
      'border-radius':'11px','font-size':'12px'
    });
    one('.npf-yt-copy-pref label', {'font-size':'12px','font-weight':'700',color:'#d9e4ff'});
    one('.npf-yt-copy-pref select', {
      'min-width':'0',flex:'1',background:'#111a2b',color:'#fff',
      'min-height':'38px',border:'1px solid #586887','border-radius':'8px',
      'font-size':'13px',padding:'5px 8px'
    });
    one('.npf-yt-divider', {'height':'1px',background:'#43506d',margin:'15px 0 10px'});
    one('.npf-yt-note', {'font-size':'12px',color:'#c4cfe7','line-height':'1.6'});
    one('.npf-yt-results', {display:'grid',gap:'11px',margin:'14px 0 0'});
    one('.npf-yt-result-summary', {'font-size':'14px','font-weight':'800',color:'#e5ebff'});
    all('.npf-yt-result-empty', {
      border:'1px dashed #586887','border-radius':'11px',padding:'16px 12px',
      'font-size':'13px','line-height':'1.6',color:'#d7dff0','text-align':'center'
    });
    all('.npf-yt-result-card', {
      display:'block',border:'1px solid #495878','border-radius':'13px',
      background:'#202a40',padding:'14px','box-sizing':'border-box'
    });
    all('.npf-yt-result-title', {'font-size':'14px','font-weight':'800','line-height':'1.5',color:'#fff'});
    all('.npf-yt-result-channel', {'font-size':'13px',color:'#d2dbea','margin-top':'5px'});
    all('.npf-yt-result-meta', {'font-size':'12px',color:'#bcc9e1','margin-top':'6px'});
    all('.npf-yt-result-actions', {display:'flex',gap:'8px','flex-wrap':'wrap',margin:'12px 0 0'});
    all('.npf-yt-cal-btn', {
      appearance:'none',border:'1px solid #52607e','border-radius':'9px',
      background:'#303b53',color:'#fff','min-width':'44px',
      'min-height':'44px','font-size':'12px',padding:'8px'
    });
  }


  // All user-facing settings live together in the NIJI panel. This is a
  // separate pane, not another floating control over the video.
  async function updateYoutubeSettingsStatus() {
    const hd = document.getElementById('npf-yt-holodex-status');
    const yt = document.getElementById('npf-yt-youtube-api-status');
    if (hd) hd.textContent = String(await gmGet(KEY_API, '') || '').trim()
      ? '✅ 保存済み' : '未設定';
    if (yt) yt.textContent = String(await gmGet(KEY_YT_API, '') || '').trim()
      ? '✅ 保存済み' : '未設定';
    const cloudStatus = document.getElementById('npf-yt-cloud-connection');
    if (cloudStatus) {
      const cfg = await gmGet(CLOUD_CONFIG_KEY, {});
      cloudStatus.textContent = cfg?.enabled && cfg?.token
        ? '✅ Niji Cloud接続済み' : '⚠️ Niji Cloud未接続';
    }
  }

  function createYoutubeSettingsUi(copyPref) {
    const pane = document.createElement('div');
    pane.id = 'npf-yt-settings-body';
    pane.style.cssText = 'padding:14px 16px 28px;color:#f2f5ff;font:13px/1.55 -apple-system,BlinkMacSystemFont,"Noto Sans JP",sans-serif;display:none;';
    const top = document.createElement('div');
    top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px;';
    const heading = document.createElement('strong');
    heading.textContent = '⚙ NIJI 総合設定';
    heading.style.cssText = 'font-size:16px;';
    const back = document.createElement('button');
    back.type = 'button';back.textContent = '← 戻る';
    back.className='npf-yt-btn';
    back.style.cssText='min-height:36px;padding:6px 10px;';
    back.addEventListener('click',()=>{
      if (isMobileYoutubeUi()) setMobileYoutubeTab('pov');
      else showYoutubeSettings(false);
    });
    back.style.display='none'; // Tabs provide navigation on every device.
    top.append(heading,back);pane.append(top);

    const intro = document.createElement('div');
    intro.textContent = 'APIキー・クラウド・再生設定・データ管理をここから変更できます。各項目を押すと開きます。';
    intro.style.cssText = 'font-size:12px;color:#cbd6ee;margin-bottom:12px;';
    pane.append(intro);

    const section=(label,expanded=false)=>{
      const details=document.createElement('details');
      details.open=expanded;
      details.style.cssText='border:1px solid #506181;border-radius:11px;background:#202a40;margin:9px 0;overflow:hidden;';
      const summary=document.createElement('summary');
      summary.textContent=label;
      summary.style.cssText='padding:12px;cursor:pointer;font-size:14px;font-weight:800;min-height:20px;user-select:none;';
      const inner=document.createElement('div');
      inner.style.cssText='padding:0 12px 12px;display:grid;gap:9px;';
      details.append(summary,inner);pane.append(details);
      return inner;
    };
    const line=(parent,label,id)=>{
      const wrap=document.createElement('div');
      wrap.style.cssText='display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:5px;';
      const name=document.createElement('strong');name.textContent=label;
      const status=document.createElement('span');status.id=id;status.textContent='確認中…';
      status.style.cssText='font-size:12px;color:#c5d9ff;';
      wrap.append(name,status);parent.append(wrap);
    };
    const button=(parent,label,fn)=>{
      const el=document.createElement('button');el.type='button';el.className='npf-yt-btn';
      el.textContent=label;
      el.style.cssText='display:block;width:100%;min-height:40px;text-align:left;padding:9px 12px;white-space:normal;';
      el.addEventListener('click',fn);
      parent.append(el);
      return el;
    };
    const note=(parent,text)=>{
      const el=document.createElement('div');el.textContent=text;
      el.style.cssText='font-size:12px;opacity:.83;line-height:1.55;';
      parent.append(el);
      return el;
    };

    const api = section('🔑 APIキー',true);
    line(api,'YouTube Data API','npf-yt-youtube-api-status');
    button(api,'YouTube APIキーを登録・変更',()=>void setYoutubePriorityApiKey()
      .finally(()=>void updateYoutubeSettingsStatus()));
    line(api,'Holodex API','npf-yt-holodex-status');
    button(api,'Holodex APIキーを登録・変更',()=>void openYoutubeQuickSettings()
      .finally(()=>void updateYoutubeSettingsStatus()));
    note(api,'YouTube APIは優先コメントの自動検索などに、Holodex APIは別視点検索やアーカイブ情報の取得に使います。キーの値はこの画面には表示しません。');

    const apiSync = section('🔐 APIキーを端末間で共有');
    const apiSyncUi=createApiSecretUi();
    apiSyncUi.style.margin='0';
    apiSync.append(apiSyncUi);

    const cloud = section('☁️ Niji Cloud・バックアップ');
    const cloudConnection=document.createElement('div');
    cloudConnection.id='npf-yt-cloud-connection';
    cloudConnection.style.cssText='font-weight:750;color:#c5d9ff;';
    cloudConnection.textContent='接続状態を確認中…';
    cloud.append(cloudConnection);
    const cloudUi=createCloudBackupUi();
    cloudUi.style.margin='0';
    cloud.append(cloudUi);

    const display = section('▶ 再生・コメント設定');
    copyPref.style.cssText='display:flex;flex-wrap:wrap;align-items:center;gap:9px;padding:10px;border:1px solid #465675;border-radius:9px;';
    display.append(copyPref);
    button(display,'⭐ 優先コメント診断',showYoutubePriorityDiagnostic);
    note(display,'優先ユーザーの登録・解除は各動画のコメント欄から操作できます。登録済みユーザーや同期データはそのまま維持されます。');

    const data = section('💾 データ管理・メンテナンス');
    const dbActions=document.createElement('div');
    dbActions.id='npf-yt-settings-data-actions';
    dbActions.style.cssText='display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;';
    const existingDbActions=$('#npf-r-db-actions');
    if(existingDbActions)dbActions.appendChild(existingDbActions);
    data.append(dbActions);
    note(data,'調査DBのバックアップ・復元などを管理します。削除・初期化の操作は確認後に実行されます。');

    const footer=document.createElement('div');
    footer.textContent='Niji Research Helper v'+VERSION;
    footer.style.cssText='font-size:11px;text-align:right;opacity:.65;margin:14px 0;';
    pane.append(footer);
    // Macaque/iPad Safari may ignore GM.addStyle. Settings must remain readable
    // and tappable using inline CSS even when the shared stylesheet is absent.
    pane.querySelectorAll('.npf-r-btn').forEach(el=>{
      el.style.setProperty('min-height','42px');
      el.style.setProperty('max-width','100%');
      el.style.setProperty('font-size','13px');
      el.style.setProperty('color','#f5f7ff');
      el.style.setProperty('background','#303b53');
      el.style.setProperty('border','1px solid #52607e');
      el.style.setProperty('border-radius','9px');
      el.style.setProperty('padding','8px 11px');
      el.style.setProperty('white-space','normal');
      el.style.setProperty('overflow-wrap','anywhere');
    });
    pane.querySelectorAll('.npf-r-input, input[type="password"], #npf-yt-copy-mode').forEach(el=>{
      el.style.setProperty('min-width','0');
      el.style.setProperty('max-width','100%');
      el.style.setProperty('box-sizing','border-box');
      el.style.setProperty('color','#f5f7ff');
      el.style.setProperty('background','#101727');
      el.style.setProperty('border','1px solid #586887');
      el.style.setProperty('border-radius','8px');
      el.style.setProperty('padding','8px');
      el.style.setProperty('font-size','13px');
    });
    void updateYoutubeSettingsStatus();
    return pane;
  }

  function showYoutubeSettings(show=true) {
    setMobileYoutubeTab(show ? 'settings' : 'pov');
  }

  let youtubeMemberChatOpenRequest = 0;

  function youtubeMemberChatPanelIsOpen() {
    const panel = $('#marina-member-chat-search-panel');
    if (!panel?.isConnected || !panel.classList.contains('open')) return false;
    try { return getComputedStyle(panel).display !== 'none'; }
    catch { return panel.style.display !== 'none'; }
  }

  function openMemberChatFromYoutubePanel() {
    const request = ++youtubeMemberChatOpenRequest;
    let settled = false;
    let timeout = null;
    const cleanup = () => {
      document.removeEventListener('niji-member-chat-opened', onOpened);
      document.removeEventListener('niji-member-chat-ready', onReady);
      if (timeout) clearTimeout(timeout);
    };
    const finishIfOpen = () => {
      if (settled || request !== youtubeMemberChatOpenRequest || !youtubeMemberChatPanelIsOpen()) return false;
      settled = true;
      cleanup();
      closeYoutubePanel();
      return true;
    };
    const onOpened = () => requestAnimationFrame(() => { finishIfOpen(); });
    const onReady = () => {
      if (settled || request !== youtubeMemberChatOpenRequest) return;
      document.dispatchEvent(new CustomEvent('niji-member-chat-open'));
      setTimeout(() => { finishIfOpen(); }, 0);
    };

    document.addEventListener('niji-member-chat-opened', onOpened);
    document.addEventListener('niji-member-chat-ready', onReady);
    document.dispatchEvent(new CustomEvent('niji-member-chat-open'));
    setTimeout(() => { finishIfOpen(); }, 0);
    timeout = setTimeout(() => {
      if (finishIfOpen()) return;
      cleanup();
      toast('チャット検索を開けませんでした。チャット検索スクリプトの起動状態を確認してください');
    }, 900);
  }

  function ensureYoutubePanel() {
    if (!isYoutubeHost()) return null;
    let panel = $('#npf-yt-panel');
    if (panel) return panel;

    const make = (tag, { id = '', cls = '', text = '', type = '', title = '' } = {}) => {
      const el = document.createElement(tag);
      if (id) el.id = id;
      if (cls) el.className = cls;
      if (text) el.textContent = text;
      if (type) el.type = type;
      if (title) el.title = title;
      return el;
    };

    panel = make('aside', { id: 'npf-yt-panel' });
    panel.setAttribute('aria-hidden', 'true');

    const head = make('div', { cls: 'npf-yt-head' });
    head.appendChild(make('div', { cls: 'npf-yt-head-title', text: isMobileYoutubeUi() ? '👥 他視点・同期' : 'Niji Research Helper' }));
    const closeBtn = make('button', { cls: 'npf-yt-close', text: isMobileYoutubeUi() ? '閉じる ✕' : '✕', type: 'button', title: '閉じる' });
    head.appendChild(closeBtn);
    panel.appendChild(head);

    {
      const tabs = make('div', { id: 'npf-yt-tabs', cls: 'npf-yt-tabs' });
      for (const [tab, label] of [['pov', '👥 他視点'], ['sync', '🕒 同期'], ['research', '🔎 アーカイブ'], ['chat', '💬 チャット'], ['settings', '⚙ 設定']]) {
        const button = make('button', { cls: 'npf-yt-tab', text: label, type: 'button' });
        button.dataset.npfTab = tab;
        button.setAttribute('aria-pressed', String(tab === mobileYoutubeTab));
        button.addEventListener('click', () => {
          if (tab === 'chat') {
            openMemberChatFromYoutubePanel();
            return;
          }
          setMobileYoutubeTab(tab);
        });
        tabs.appendChild(button);
      }
      panel.appendChild(tabs);
    }

    const body = make('div', { cls: 'npf-yt-body', id: 'npf-yt-pov-body' });
    body.appendChild(make('div', { id: 'npf-yt-title', cls: 'npf-yt-video-title', text: '動画を読み込み中…' }));
    body.appendChild(make('div', { id: 'npf-yt-channel', cls: 'npf-yt-channel' }));

    const timebox = make('div', { cls: 'npf-yt-timebox' });
    const timeleft = make('div');
    timeleft.appendChild(make('div', { cls: 'npf-yt-time-label', text: '現在位置' }));
    timeleft.appendChild(make('div', { id: 'npf-yt-current-time', text: '0:00' }));
    timebox.appendChild(timeleft);
    timebox.appendChild(make('div', { id: 'npf-yt-sync-status', text: '同期位置なし' }));
    body.appendChild(timebox);

    const seek = make('div', { cls: 'npf-yt-seek' });
    for (const delta of [-30, -10, 10, 30]) {
      const btn = make('button', {
        cls: 'npf-yt-btn',
        text: `${delta > 0 ? '＋' : '−'}${Math.abs(delta)}秒`,
        type: 'button'
      });
      btn.dataset.seek = String(delta);
      seek.appendChild(btn);
    }
    body.appendChild(seek);

    if (isMobileYoutubeUi()) {
      body.appendChild(make('div', { cls: 'npf-yt-howto',
        text: '動画を見たい場面で止めて、下のボタンを押すと、その瞬間の他視点を探します。' }));
    }

    const actions = make('div', { cls: 'npf-yt-actions' });
    const actionDefs = [
      ['npf-yt-other-pov', 'npf-yt-btn primary wide', isMobileYoutubeUi() ? '👥 この時刻の他視点を探す' : '👥 現在位置から他視点'],
      ['npf-yt-comment-search', 'npf-yt-btn', '💬 チャット検索'],
      ['npf-yt-copy', 'npf-yt-btn', '📋 時刻付きコピー'],
      ['npf-yt-save-sync', 'npf-yt-btn', '⏱ 同期位置を保存'],
      ['npf-yt-clear-sync', 'npf-yt-btn', '同期を解除'],
      ['npf-yt-favorite', 'npf-yt-btn', '☆ お気に入り切替']
    ];
    for (const [id, cls, label] of actionDefs) {
      actions.appendChild(make('button', { id, cls, text: label, type: 'button' }));
    }
    body.appendChild(actions);

    const copyPref = make('div', { cls: 'npf-yt-copy-pref' });
    const copyLabel = make('label', { text: 'コピー形式' });
    copyLabel.htmlFor = 'npf-yt-copy-mode';
    const copySelect = make('select', { id: 'npf-yt-copy-mode' });
    const copyOptions = [
      ['url-only', 'URLのみ'],
      ['title-url', 'タイトル＋URL']
    ];
    for (const [value, label] of copyOptions) {
      const opt = make('option', { text: label });
      opt.value = value;
      copySelect.appendChild(opt);
    }
    copySelect.value = state.settings.youtubeCopyMode === 'url-only' ? 'url-only' : 'title-url';
    copyPref.appendChild(copyLabel);
    copyPref.appendChild(copySelect);
    // Playback preference is now in the consolidated settings pane.

    body.appendChild(make('div', { cls: 'npf-yt-divider' }));
    body.appendChild(make('div', {
      cls: 'npf-yt-note',
      text: '他視点は現在位置を実時刻に換算し、同じ瞬間に配信中だった視点へ合わせます。'
    }));

    const results = make('div', { id: 'npf-yt-results', cls: 'npf-yt-results' });
    body.appendChild(results);

    panel.appendChild(body);

    // Separate, first-class LiveClock tab: the controls used to be buried
    // after several buttons in the POV pane and users could not find them.
    const liveClockPane = make('section', {id:'npf-yt-liveclock-body', cls:'npf-yt-body'});
    liveClockPane.style.cssText = [
      'display:none','padding:14px 16px 26px',
      'box-sizing:border-box','color:inherit','font-family:inherit'
    ].join(';');
    const liveClockTitle = make('div', {text:'🕒 アーカイブ同士の時刻同期'});
    liveClockTitle.style.cssText = 'font-size:16px;font-weight:850;margin-bottom:10px;';
    liveClockPane.appendChild(liveClockTitle);
    const liveClockHelp = make('div', {cls:'npf-yt-note',
      text:'① 同期したいアーカイブを同じブラウザで別タブに開く\n② 各タブの「🕒 同期」で「このタブを同期対象にする」を押す\n③ 基準タブで「このタブを基準に同期を実行」を押す'});
    liveClockHelp.style.cssText = 'white-space:pre-line;line-height:1.75;margin:0 0 12px;';
    liveClockPane.appendChild(liveClockHelp);
    const liveClockActions = make('div', {cls:'npf-yt-actions'});
    liveClockActions.style.cssText = 'display:grid;grid-template-columns:1fr;gap:10px;margin:10px 0;';
    liveClockActions.appendChild(make('button', {
      id: 'npf-liveclock-mark', cls:'npf-yt-btn', type:'button',
      text:'🔗 このタブを同期対象にする'
    }));
    liveClockActions.appendChild(make('button', {
      id: 'npf-liveclock-sync', cls:'npf-yt-btn primary', type:'button',
      text:'🕒 このタブを基準に同期を実行'
    }));
    liveClockPane.appendChild(liveClockActions);
    const liveClockStatus = make('div', {
      id:'npf-liveclock-status', cls:'npf-yt-note',
      text:'配信開始時刻と他タブの状態を確認中…'
    });
    liveClockStatus.style.cssText = 'padding:10px;border-radius:9px;line-height:1.65;background:rgba(127,127,127,.10);';
    liveClockStatus.setAttribute('role', 'status');
    liveClockStatus.setAttribute('aria-live', 'polite');
    liveClockPane.appendChild(liveClockStatus);
    const liveClockFooter = make('div', {cls:'npf-yt-note',
      text:'※同期は一度だけ時刻を合わせます。以後の再生・一時停止・シークは連動しません。同じYouTubeのドメインのタブ間で使用してください。'});
    liveClockFooter.style.cssText = 'margin-top:12px;font-size:11px;line-height:1.65;opacity:.8;';
    liveClockPane.appendChild(liveClockFooter);
    panel.appendChild(liveClockPane);

    panel.appendChild(createYoutubeSettingsUi(copyPref));
    if (isMobileYoutubeUi()) {
      // Keep the overlay outside YouTube's frequently replaced mobile body.
      document.documentElement.appendChild(panel);
      const critical = {
        position: 'fixed', right: '12px', bottom: 'calc(86px + env(safe-area-inset-bottom, 0px))',
        width: 'min(350px, calc(100vw - 24px))', 'max-height': 'calc(100dvh - 118px)',
        'z-index': '2147483646', background: '#181b26', color: '#f1f1f1',
        'box-sizing': 'border-box', 'border-radius': '16px', 'overflow': 'auto',
        border: '1px solid #3c4864',
      };
      for (const [key, value] of Object.entries(critical)) panel.style.setProperty(key, value, 'important');
      styleMobileYoutubePanel(panel);
    } else {
      (document.body || document.documentElement).appendChild(panel);
      installYoutubePanelResize(panel, head, closeBtn);
    }
    syncYoutubePanelVisibility();
    cloudUpdateUi();

    closeBtn.addEventListener('click', closeYoutubePanel);
    $$('[data-seek]', panel).forEach(btn => btn.addEventListener('click', () => seekYoutube(Number(btn.dataset.seek || 0))));
    $('#npf-yt-other-pov', panel)?.addEventListener('click', () => void searchOtherPovsFromYoutube());
    $('#npf-yt-comment-search', panel)?.addEventListener('click', () => {
      openMemberChatFromYoutubePanel();
    });
    $('#npf-liveclock-mark', panel)?.addEventListener('click', youtubeLiveClockMarkToggle);
    $('#npf-liveclock-sync', panel)?.addEventListener('click', youtubeLiveClockSyncFromThisTab);
    youtubeLiveClockRefresh();
    $('#npf-yt-copy', panel)?.addEventListener('click', () => void copyYoutubeTimestamp());
    $('#npf-yt-copy-mode', panel)?.addEventListener('change', async (e) => {
      state.settings.youtubeCopyMode = e.target.value === 'url-only' ? 'url-only' : 'title-url';
      await gmSet(KEY_SETTINGS, state.settings);
      toast(`コピー形式：${state.settings.youtubeCopyMode === 'url-only' ? 'URLのみ' : 'タイトル＋URL'}`);
    });
    $('#npf-yt-save-sync', panel)?.addEventListener('click', async () => {
      const value = await saveYoutubeSync();
      if (value != null) toast(`⏱ ${formatClock(value)} を同期位置に保存しました`);
    });
    $('#npf-yt-clear-sync', panel)?.addEventListener('click', () => void clearYoutubeSync());
    $('#npf-yt-favorite', panel)?.addEventListener('click', () => void favoriteCurrentYoutubeChannel());

    updateYoutubePanel();
    // Preserve the existing archive research UI but mount it inside NIJI on
    // desktop as well as iPad, so its buttons, filters, history and status are
    // accessible through the Archive tab rather than a second floating FAB.
    try { ensureMobileYoutubeResearchTab(); setMobileYoutubeTab(mobileYoutubeTab); } catch (error) {
      console.warn('[NRH] unified research tab unavailable', error);
    }
    return panel;
  }

  function mobileResearchPageHint() {
    const hint = $('#npf-r-mobile-route');
    if (!hint) return;
    const active = isYoutubeResearchPage();
    hint.hidden = active;
    // This is a deliberately local operation: never fetch a channel automatically.
    const start = $('#npf-r-collection-toggle');
    if (start) start.disabled = !active;
    const retry = $('#npf-r-rescan');
    if (retry) retry.disabled = !active;
    const origin = location.hostname === 'm.youtube.com' ? 'm.youtube.com' : 'www.youtube.com';
    const link = $('#npf-r-mobile-channel-link');
    if (link) {
      // Prefer the creator link of the current watch page, not an arbitrary recommendation.
      const creator = document.querySelector('ytm-slim-owner-renderer a[href^="/@"], ytm-slim-owner-renderer a[href^="/channel/"], ytd-video-owner-renderer a[href^="/@"], ytd-video-owner-renderer a[href^="/channel/"], #owner a[href^="/@"], #owner a[href^="/channel/"]');
      const href = creator?.getAttribute('href') || '';
      const path = href.match(/^\/(?:@[^/?#]+|channel\/UC[A-Za-z0-9_-]+|c\/[^/?#]+|user\/[^/?#]+)/)?.[0] || '';
      link.href = path ? `https://${origin}${path}/streams` : '#';
      link.hidden = !path;
    }
    const note = $('#npf-r-mobile-db-note');
    if (note) note.hidden = location.hostname !== 'm.youtube.com';
  }

  function mobileResearchOpenChannel() {
    const input = $('#npf-r-mobile-channel-input');
    const value = String(input?.value || '').trim();
    if (!value) return toast('チャンネルURLまたは @ハンドルを入力してください');
    let path = '';
    try {
      const url = new URL(value.startsWith('@') ? `https://www.youtube.com/${value}` : value);
      if (!/(^|\.)youtube\.com$/i.test(url.hostname)) throw new Error('YouTubeのURLを入力してください');
      path = url.pathname.match(/^\/(?:@[^/?#]+|channel\/UC[A-Za-z0-9_-]+|c\/[^/?#]+|user\/[^/?#]+)/)?.[0] || '';
    } catch (error) {
      toast(error?.message || 'チャンネルURLを確認してください');
      return;
    }
    if (!path) return toast('チャンネルのURLか @ハンドルを入力してください');
    location.assign(`${location.origin}${path}/streams`);
  }

  function styleMobileResearchTab() {
    if (!isYoutubeHost()) return;
    const root = $('#npf-yt-panel');
    const panel = $('#npf-research-panel');
    if (!root || !panel) return;
    const set = (node, styles) => {
      if (!node) return;
      for (const [prop, value] of Object.entries(styles)) node.style.setProperty(prop, value, 'important');
    };
    set($('#npf-research-fab'), {display:'none',visibility:'hidden'});
    set(panel, {
      position:'static',top:'auto',right:'auto',bottom:'auto',left:'auto',
      width:'100%','max-width':'100%','max-height':'none',height:'auto',
      overflow:'visible',margin:'0',padding:'0','box-sizing':'border-box',
      background:'#171c2a',color:'#f5f7ff',border:'0','border-radius':'0','box-shadow':'none',
      'font-family':'-apple-system, BlinkMacSystemFont, "Noto Sans JP", sans-serif',
      'font-size':'14px','line-height':'1.5',
      display:mobileYoutubeTab === 'research' ? 'block' : 'none'
    });
    set(panel.querySelector('.npf-r-head'), {display:'none'});
    set(panel.querySelector('.npf-r-body'), {padding:'14px 16px calc(30px + env(safe-area-inset-bottom, 0px))'});
    panel.querySelectorAll('button, input, select').forEach(el => {
      set(el, {'font-size':'14px','min-height':'40px','max-width':'100%','box-sizing':'border-box'});
    });
    panel.querySelectorAll('.npf-r-btn').forEach(el => {
      set(el, {background:el.classList.contains('primary')?'#586fe0':'#303b53',color:'#fff',
        border:'1px solid #52607e','border-radius':'10px',padding:'8px 10px'});
    });
    panel.querySelectorAll('.npf-r-input').forEach(el => {
      set(el, {background:'#101727',color:'#fff',border:'1px solid #52607e',
        'border-radius':'10px',width:'100%',padding:'8px 10px'});
    });
    panel.querySelectorAll('.npf-r-filter').forEach(el => {
      set(el, {background:el.classList.contains('excluded')?'#803746':el.classList.contains('active')?'#5147a6':'#303b53',
        color:'#fff','border-radius':'999px',padding:'7px 12px'});
    });
    set($('#npf-r-mobile-route'), {background:'#25324b',color:'#f5f7ff',
      padding:'12px',margin:'0 0 12px','border-radius':'12px',
      border:'1px solid #52607e'});
    const note = $('#npf-r-mobile-db-note');
    if (note) set(note, {color:'#f9d69e','font-size':'12px','line-height':'1.5',margin:'10px 0'});
    set($('#npf-r-mobile-channel-link'), {display:$('#npf-r-mobile-channel-link')?.hidden?'none':'block',
      color:'#dbe3ff',padding:'8px 0','font-weight':'700'});
    // Keep backup/restore available on both origins, but do not expose the
    // destructive DB reset control on the small mobile panel.
    set($('#npf-r-db-clear'), {display:'none'});
  }

  function ensureMobileYoutubeResearchTab() {
    if (!isYoutubeHost()) return;
    const parent = $('#npf-yt-panel');
    if (!parent) return;
    const panel = ensureResearchUi();
    if (!panel) return;
    if (panel.parentElement !== parent) parent.appendChild(panel);
    const body = panel.querySelector('.npf-r-body');
    if (body && !$('#npf-r-mobile-route')) {
      const hint = document.createElement('div');
      hint.id = 'npf-r-mobile-route';
      const intro = document.createElement('div');
      intro.textContent = 'チャンネルの「ライブ」または「動画」一覧を開いて、▶ 取得開始を押してください。表示中の動画だけが対象です。';
      const openCurrent = document.createElement('a');
      openCurrent.id = 'npf-r-mobile-channel-link';
      openCurrent.textContent = '↗ この動画のチャンネルのライブ一覧へ';
      openCurrent.target = '_self';
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;margin-top:8px;';
      const input = document.createElement('input');
      input.id = 'npf-r-mobile-channel-input';
      input.type = 'text';
      input.placeholder = '@ハンドル または YouTubeチャンネルURL';
      input.style.cssText = 'min-width:0;flex:1;background:#101727;color:#fff;border:1px solid #52607e;border-radius:9px;padding:8px;font-size:14px;';
      const go = document.createElement('button');
      go.type = 'button';
      go.textContent = '開く';
      go.style.cssText = 'background:#586fe0;color:#fff;border:0;border-radius:9px;padding:8px 12px;font-size:14px;';
      go.addEventListener('click', mobileResearchOpenChannel);
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); mobileResearchOpenChannel(); }
      });
      row.append(input, go);
      hint.append(intro, openCurrent, row);
      body.prepend(hint);
      const dbNote = document.createElement('div');
      dbNote.id = 'npf-r-mobile-db-note';
      dbNote.textContent = '💾 このページの調査結果はm.youtube.com専用のローカルDBに保存します。www.youtube.comやPCのDBとは自動共有されません。移す場合は「DBバックアップ」「DB復元」を使用してください。';
      body.insertBefore(dbNote, $('#npf-r-db-status'));
    }
    mobileResearchPageHint();
    styleMobileResearchTab();
  }

  function setMobileYoutubeTab(tab) {
    if (!isYoutubeHost()) return;
    mobileYoutubeTab = ['pov','sync','research','settings'].includes(tab) ? tab : 'pov';
    if (mobileYoutubeTab === 'research') {
      try {
        ensureMobileYoutubeResearchTab();
        handleResearchNavigation();
        if (isYoutubeResearchPage()) scanYoutubeResearchCards();
      }
      catch (error) { console.warn('[NRH] mobile research tab', error); toast('調査画面の表示に失敗しました'); }
      void updateResearchDbStatus();
    }
    const parent = $('#npf-yt-panel');
    if (!parent) return;
    const pov = $('#npf-yt-pov-body');
    if (pov) pov.style.setProperty('display', mobileYoutubeTab === 'pov' ? 'block' : 'none', 'important');
    const liveClockPane = $('#npf-yt-liveclock-body', parent);
    if (liveClockPane) liveClockPane.style.setProperty('display', mobileYoutubeTab === 'sync' ? 'block' : 'none', 'important');
    if (mobileYoutubeTab === 'sync') {
      syncYoutubeBroadcastClockFeature();
      youtubeLiveClockRefresh();
    }
    const settings=$('#npf-yt-settings-body',parent);
    if(settings) settings.style.setProperty('display',mobileYoutubeTab==='settings'?'block':'none','important');
    if(mobileYoutubeTab==='settings')void updateYoutubeSettingsStatus();
    const title = parent.querySelector('.npf-yt-head-title');
    if (title) title.textContent = mobileYoutubeTab === 'research' ? '🔎 アーカイブ調査'
      : mobileYoutubeTab === 'sync' ? '🕒 アーカイブ同期'
      : mobileYoutubeTab === 'settings' ? '⚙ 総合設定' : '👥 他視点';
    parent.querySelectorAll('[data-npf-tab]').forEach(btn => {
      const selected = btn.dataset.npfTab === mobileYoutubeTab;
      btn.setAttribute('aria-pressed', String(selected));
      btn.style.setProperty('background',selected?'#596fe0':'#303b53','important');
    });
    styleMobileResearchTab();
    parent.scrollTop = 0;
  }

  function syncYoutubePanelVisibility() {
    const widget = $('#npf-yt-widget');
    const panel = $('#npf-yt-panel');
    if (!panel) return;

    const mobileFab = isMobileYoutubeUi() ? $('#npf-fab.npf-mobile-fab') : null;
    const open = mobileFab ? mobileFab.getAttribute('aria-expanded') === 'true' : !!widget?.open;
    panel.classList.toggle('npf-visible', open);
    panel.setAttribute('aria-hidden', open ? 'false' : 'true');

    // YouTube 側のCSSに負けないため、表示に関する最低限だけ inline !important でも固定する。
    panel.style.setProperty('display', open ? 'block' : 'none', 'important');
    panel.style.setProperty('visibility', open ? 'visible' : 'hidden', 'important');
    panel.style.setProperty('opacity', open ? '1' : '0', 'important');
    panel.style.setProperty('pointer-events', open ? 'auto' : 'none', 'important');
    if (mobileFab) mobileFab.style.setProperty('display', open ? 'none' : 'flex', 'important');
    syncYoutubePriorityOverlayPanelVisibility(open);
  }

  function updateYoutubePanel() {
    const panel = ensureYoutubePanel();
    if (!panel) return;

    const id = currentYoutubeVideoId();
    const title = youtubeTitle();
    const channel = youtubeChannelName();
    const current = youtubeCurrentSeconds();
    const savedRaw = id ? state.syncPoints?.[id] : null;
    const saved = Number.isFinite(Number(savedRaw)) ? Number(savedRaw) : null;

    const titleEl = $('#npf-yt-title', panel);
    const channelEl = $('#npf-yt-channel', panel);
    const timeEl = $('#npf-yt-current-time', panel);
    const syncEl = $('#npf-yt-sync-status', panel);
    const clearBtn = $('#npf-yt-clear-sync', panel);
    const copyModeEl = $('#npf-yt-copy-mode', panel);

    if (titleEl) titleEl.textContent = id ? (title || 'タイトル取得中…') : 'YouTubeの動画ページで使えます';
    if (channelEl) channelEl.textContent = channel || '';
    if (timeEl) timeEl.textContent = formatClock(current);
    if (syncEl) syncEl.textContent = saved != null ? `保存済み ${formatClock(saved)}` : '同期位置なし';
    if (clearBtn) clearBtn.disabled = saved == null;
    if (copyModeEl) copyModeEl.value = state.settings.youtubeCopyMode === 'url-only' ? 'url-only' : 'title-url';

    const otherBtn = $('#npf-yt-other-pov', panel);
    const commentBtn = $('#npf-yt-comment-search', panel);
    const copyBtn = $('#npf-yt-copy', panel);
    const saveBtn = $('#npf-yt-save-sync', panel);
    [otherBtn, commentBtn, copyBtn, saveBtn].forEach(btn => { if (btn) btn.disabled = !id; });
  }

  function openYoutubePanel() {
    const panel = ensureYoutubePanel();
    const widget = $('#npf-yt-widget');
    const mobileFab = $('#npf-fab.npf-mobile-fab');
    if (!panel || (!widget && !mobileFab)) return;
    if (mobileFab) mobileFab.setAttribute('aria-expanded', 'true');
    else widget.open = true;
    syncYoutubePanelVisibility();
    updateYoutubePanel();
  }

  function closeYoutubePanel() {
    const widget = $('#npf-yt-widget');
    const mobileFab = $('#npf-fab.npf-mobile-fab');
    if (mobileFab) mobileFab.setAttribute('aria-expanded', 'false');
    if (widget) widget.open = false;
    syncYoutubePanelVisibility();
  }

  function toggleYoutubePanel() {
    const panel = ensureYoutubePanel();
    const widget = $('#npf-yt-widget');
    const mobileFab = $('#npf-fab.npf-mobile-fab');
    if (!panel || (!widget && !mobileFab)) return;
    const open = mobileFab ? mobileFab.getAttribute('aria-expanded') !== 'true' : !widget.open;
    if (mobileFab) mobileFab.setAttribute('aria-expanded', String(open));
    else widget.open = open;
    syncYoutubePanelVisibility();
    if (open) updateYoutubePanel();
  }


  // ---------- YouTube archive research (search / channel videos) ----------
  const RESEARCH_TAGS = ['FPS', 'スト鯖', '大会', 'ソロゲー', 'コラボ', '雑談', '歌'];
  const research = {
    // 一覧にアクセスしただけでは外部APIを叩かない。開始操作はページ遷移で解除。
    collectionActive: false,
    collectionRoute: '',
    autoChannelKeys: new Set(),
    observer: null,
    scanTimer: null,
    entries: new Set(),
    metaCache: new Map(),
    pendingMeta: new Map(),
    queue: [],
    queuedIds: new Set(),
    workers: 0,
    metaAttempts: new Map(),
    metaFailures: new Map(),
    metaRetryTimers: new Map(),
    holodexCooldownUntil: 0,
    holodexCooldownLevel: 0,
    holodexPaused: false,
    holodexCooldownTimer: null,
    holodexPumpTimer: null,
    holodexLastRequestAt: 0,
    dbLookupPending: new Set(),
    activeTags: new Set(),
    excludedTags: new Set(),
    gameIncluded: new Map(), // normalized game -> display name (OR)
    gameExcluded: new Map(), // exclude wins; loaded cards only
    includeText: '',
    excludeText: '',
    collaboratorFilter: '', // Full-history focus; local card filtering uses the Sets below.
    collaboratorIncluded: new Map(), // normalized person -> display name; multiple matches use OR
    collaboratorExcluded: new Map(), // normalized person -> display name; exclusions always win
    collaboratorGroupIncluded: new Set(), // nijisanji / outside, OR with individual includes
    collaboratorGroupExcluded: new Set(), // independently exclude both groups
    collaboratorChannel: '',
    collabHistoryRows: [],
    collabHistoryYears: [],
    collabHistoryYearStats: {},
    collabHistoryLoading: false,
    collabHistoryHolodexCount: 0,
    collabHistoryWikiCount: 0,
    collabHistoryResolveNote: '',
    channelResolveCache: new Map(),
    collabHistoryToken: 0,
    lastUrl: '',
    wikiPending: new Map(),
    wikiQueue: [],
    wikiQueued: new Set(),
    wikiWorkers: 0,
    wikiMatched: 0,
  };

  function refreshResearchSettingsFromState() {
    research.autoChannelKeys = new Set(Array.isArray(state.settings?.autoResearchChannels)
      ? state.settings.autoResearchChannels.filter(x => typeof x === 'string') : []);
    updateResearchCollectionControls();
    if (!isYoutubeResearchPage()) return;
    const key = researchChannelKey();
    if (key && research.autoChannelKeys.has(key) && !research.collectionActive && !research.holodexPaused)
      startResearchCollection();
  }

  function isYoutubeResearchPage() {
    if (!isYoutubeHost()) return false;
    const p = location.pathname || '';
    if (p === '/results') return true;
    return /\/(videos|streams)\/?$/i.test(p) && (/^\/@/.test(p) || /^\/channel\//.test(p) || /^\/c\//.test(p) || /^\/user\//.test(p));
  }

  function isYoutubeArchiveChannelPage() {
    if (!isYoutubeHost()) return false;
    const p = location.pathname || '';
    return /\/(videos|streams)\/?$/i.test(p) &&
      (/^\/@/.test(p) || /^\/channel\//.test(p) || /^\/c\//.test(p) || /^\/user\//.test(p));
  }

  function researchChannelKey() {
    const m = String(location.pathname || '').match(/^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/(?:videos|streams)\/?$/i);
    return m ? m[1].toLowerCase() : '';
  }

  function splitResearchWords(raw = '') {
    return String(raw).split(/[\s,、]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
  }

  function normalizeResearchText(s = '') {
    return String(s).toLowerCase().replace(/[\s　]+/g, ' ').trim();
  }

  function wikiDecodeEntities(s = '') {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return String(s)
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
        try { return String.fromCodePoint(parseInt(h, 16)); } catch { return _; }
      })
      .replace(/&#(\d+);/g, (_, n) => {
        try { return String.fromCodePoint(parseInt(n, 10)); } catch { return _; }
      })
      .replace(/&([a-z]+);/gi, (m, k) => Object.prototype.hasOwnProperty.call(named, k.toLowerCase()) ? named[k.toLowerCase()] : m);
  }

  function wikiHtmlToText(html = '') {
    return wikiDecodeEntities(String(html)
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(?:br|hr)\b[^>]*>/gi, '\n')
      .replace(/<\/(?:p|div|li|ul|ol|table|thead|tbody|tfoot|tr|td|th|h[1-6]|details|summary)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '))
      .replace(/\r/g, '')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function wikiCleanPersonName(name = '') {
    return String(name)
      .replace(/[（(](?:VC|ボイチャ|通話)?\s*(?:なし|無し|不参加)[）)]/gi, '')
      .replace(/[（(](?:敬称略|途中参加|途中離脱|視点|主催)[^）)]*[）)]/g, '')
      .replace(/^[・･\s]+|[・･\s]+$/g, '')
      .trim();
  }

  function wikiParsePeople(raw = '') {
    let text = String(raw || '').trim();
    // 「ユニット名(人A、人B…)」のような記載は括弧内を優先。
    const group = text.match(/^[^（(]{1,40}[（(]([^）)]+[、,][^）)]+)[）)]\s*$/);
    if (group) text = group[1];
    const out = [];
    const seen = new Set();
    for (const bit of text.split(/[、,，]/)) {
      let name = wikiCleanPersonName(bit)
        .replace(/^(?:・|･)+/, '')
        .replace(/(?:別窓|外部リンク|新しいタブで開く).*$/i, '')
        .trim();
      if (!name || /こちら|参照|ほか|その他|他参加者/i.test(name)) continue;
      // 次の説明文まで巻き込んだ場合は切る。
      name = name.replace(/\s+(?:案件配信|提供|に出場|MC(?:を)?担当|司会|本配信視点).*$/i, '').trim();
      if (!name) continue;
      const key = normalizeResearchText(name).replace(/\s/g, '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
    return out;
  }

  // Wiki free-text: "1:03:10~からAがVC合流、1:28:00~からB、2:15:30~からCが合流".
  // A timestamp + an explicit participation word in the SAME note are required;
  // never infer participants from ordinary timestamps, titles or interviews.
  function wikiExtractJoinPeople(line = '') {
    const text = String(line || '').replace(/[\u00a0\u3000]/g, ' ').trim();
    if (!/(?:VC|ボイチャ|通話|合流|途中参加)/i.test(text)) return [];
    const stamp = /(\d{1,2}:\d{2}(?::\d{2})?)\s*[~～〜]\s*から\s*/g;
    const hits = [...text.matchAll(stamp)];
    const out = [];
    for (let i = 0; i < hits.length; i++) {
      const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
      let segment = text.slice(hits[i].index + hits[i][0].length, end)
        .replace(/^[、，,・･\s]+|[、，,。．.!！\s]+$/g, '')
        .replace(/(?:が|と|も)?\s*(?:VC|ボイチャ|通話)?\s*(?:に)?(?:合流|途中参加)(?:した|する|予定)?\s*$/i, '')
        .replace(/[、，,。．.!！\s]+$/g, '').trim();
      // Only a short name / comma-separated names are supported. Do not turn
      // arbitrary prose, notes or the channel owner into collaborators.
      if (!segment || segment.length > 65 || /(?:https?:|[：:]|配信|コメント|時間|から|まで|実況|解説|インタビュー|不参加|なし)/i.test(segment)) continue;
      for (const raw of segment.split(/[、，,]/)) {
        const name = wikiCleanPersonName(raw).trim();
        if (!name || name.length > 32 || /[。.!！?？()（）]/.test(name)) continue;
        if (!out.some(p => p.name === name)) out.push({name, at: hits[i][1]});
      }
    }
    return out;
  }

  function wikiParsePage(html = '', sourceUrl = '') {
    const raw = String(html || '');
    const anchors = [];
    const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(raw))) {
      let href = wikiDecodeEntities(m[1]);
      // 外部リンクのリダイレクトURLではYouTube URLがURLエンコードされる。
      // href全体を数回デコードしてから動画IDを探す。
      for (let i = 0; i < 3; i++) {
        let next = href;
        try { next = decodeURIComponent(next); } catch {}
        next = wikiDecodeEntities(next);
        if (next === href) break;
        href = next;
      }
      const id = parseVideoIdFromUrl(href);
      if (!id) continue;
      anchors.push({ id, index: m.index, end: re.lastIndex, title: wikiHtmlToText(m[2]) });
    }

    const PERSON_LABEL = '(?:コラボ相手|共演者|共演|チームメンバー|チームメイト|(?:にじさんじ所属の)?対戦相手|他参加者|参加者|他出演者|出演者|ゲスト(?:出演)?)';
    const personLineRe = new RegExp(PERSON_LABEL + '[：:]\\s*(.*)$', 'i');
    const personAnyRe = new RegExp('(' + PERSON_LABEL + ')[：:]\\s*(.*)$', 'i');
    const noteRe = /(?:コラボに参加|他参加者|共演|ゲスト出演|出演|大会.{0,16}出場|に出場|MC(?:を)?担当|司会|PR配信|提供[：:]|案件配信|案件|本配信視点|視点はなし|同時視聴|主催)/i;

    const entries = {};
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      // 同じ動画への補助リンクが続く場合は最初の情報を軸に統合。
      let next = raw.length;
      for (let j = i + 1; j < anchors.length; j++) {
        if (anchors[j].id !== a.id) { next = anchors[j].index; break; }
      }
      const chunk = raw.slice(a.end, Math.min(next, a.end + 20000));
      const text = wikiHtmlToText(chunk);
      // 以前は先頭30行で打ち切っていたため、Wikiの装飾DOMが多いページで
      // 「コラボ相手」行まで届かないことがあった。ここでは全行を見る。
      const lines = text.split('\n').map(x => x.trim()).filter(Boolean);
      const collaborators = [];
      const collaboratorLabels = [];
      const collaboratorJoinTimes = {};
      const notes = [];
      let hasCollabNote = false;

      const addPeople = (label, value) => {
        let v = String(value || '').trim();
        if (!v) return;
        // 1つのテキスト行に別の注記まで連結された時の安全弁。
        v = v.replace(/\s+(?:案件配信|提供|大会.{0,20}出場|MC(?:を)?担当|司会|本配信視点|視点はなし).*$/i, '').trim();
        if (!v) return;
        hasCollabNote = true;
        collaboratorLabels.push(`${label}：${v}`);
        collaborators.push(...wikiParsePeople(v));
      };

      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        for (const {name, at} of wikiExtractJoinPeople(line)) {
          collaborators.push(name);
          collaboratorJoinTimes[name] ||= at;
          hasCollabNote = true;
        }
        // 行頭固定にしない。Wikiのテーブル記号・注記・案件文の後に
        // 「コラボ相手：」が続くケースも拾う。
        const pm = line.match(personAnyRe);
        if (pm) {
          let value = String(pm[2] || '').trim();
          // ラベル直後で改行されているHTMLにも対応。
          if (!value) {
            const cont = [];
            for (let k = li + 1; k < Math.min(lines.length, li + 5); k++) {
              const nx = lines[k];
              if (personLineRe.test(nx) || noteRe.test(nx) || /^\d{1,2}[\/月]\d{1,2}/.test(nx)) break;
              cont.push(nx);
              if (/[、,，]/.test(nx)) continue;
            }
            value = cont.join(' ');
          }
          addPeople(pm[1].replace(/^(?:にじさんじ所属の)/, ''), value);
        }
        if (noteRe.test(line)) {
          notes.push(line);
          if (/コラボ|参加者|共演|ゲスト|対戦|チームメンバー|チームメイト/i.test(line)) hasCollabNote = true;
        }
      }

      // フォールバック：HTMLの都合で「コラボ相手」と名前が別行に砕けても、
      // 動画から次の動画までの塊を平坦化してもう一度拾う。
      if (!collaborators.length && /(?:コラボ相手|共演者|チームメンバー|チームメイト|参加者|出演者|ゲスト)/i.test(text)) {
        const flat = lines.join(' ').replace(/\s+/g, ' ').trim();
        const labels = ['コラボ相手','共演者','チームメンバー','チームメイト','他参加者','参加者','他出演者','出演者','ゲスト出演','ゲスト'];
        for (const label of labels) {
          const posRe = new RegExp(label + '[：:]\\s*', 'i');
          const hit = posRe.exec(flat);
          if (!hit) continue;
          let value = flat.slice(hit.index + hit[0].length, hit.index + hit[0].length + 600);
          // 次の明確な注記・ラベルの手前まで。
          value = value.split(/\s+(?=(?:コラボ相手|共演者|チームメンバー|チームメイト|他参加者|参加者|他出演者|出演者|ゲスト出演|ゲスト)[：:])/i)[0];
          value = value.replace(/\s+(?:案件配信|提供|大会.{0,20}出場|MC(?:を)?担当|司会|本配信視点|視点はなし).*$/i, '').trim();
          addPeople(label, value);
          if (collaborators.length) break;
        }
      }

      const uniquePeople = [];
      const seenPeople = new Set();
      for (const p of collaborators) {
        const key = normalizeResearchText(p).replace(/\s/g, '');
        if (!key || seenPeople.has(key)) continue;
        seenPeople.add(key); uniquePeople.push(p);
      }
      const info = entries[a.id] || {
        videoId: a.id, wikiTitle: a.title, collaborators: [], collaboratorLabels: [], collaboratorJoinTimes: {}, notes: [], hasCollabNote: false, sourceUrl
      };
      info.wikiTitle ||= a.title;
      info.hasCollabNote = info.hasCollabNote || hasCollabNote;
      info.collaborators = [...new Set([...(info.collaborators || []), ...uniquePeople])];
      info.collaboratorLabels = [...new Set([...(info.collaboratorLabels || []), ...collaboratorLabels])];
      info.collaboratorJoinTimes = {...(info.collaboratorJoinTimes || {}), ...collaboratorJoinTimes};
      info.notes = [...new Set([...(info.notes || []), ...notes])].slice(0, 8);
      info.sourceUrl = sourceUrl;
      entries[a.id] = info;
    }
    return entries;
  }


  // ---------- WIKIWIKI source parser ----------
  // 通常ページのDOMはWIKIWIKI側の装飾・外部リンク処理の影響を受けるため、
  // sourceコマンドの整形前Wiki記法を直接読む経路を優先する。
  function wikiSourceCommandUrls(pageUrl = '') {
    try {
      const u = new URL(pageUrl);
      const prefix = '/nijisanji/';
      if (!u.pathname.startsWith(prefix)) return [];
      let page = u.pathname.slice(prefix.length);
      try { page = decodeURIComponent(page); } catch {}
      if (!page || page.startsWith('::cmd/')) return [];
      const encoded = encodeURIComponent(page);
      // 現在のWIKIWIKIで案内されている ::cmd/source を先に試す。
      // ?cmd=source はPukiWiki互換のフォールバック。
      return [
        `${WIKI_BASE}/::cmd/source?page=${encoded}`,
        `${WIKI_BASE}/?cmd=source&page=${encoded}`,
      ];
    } catch {
      return [];
    }
  }

  function wikiExtractSourceText(sourceHtml = '') {
    const raw = String(sourceHtml || '');
    // sourceページには通報・コメント等の別textarea/preが混ざることがある。
    // 最初のtextareaではなく、PukiWiki記法＋YouTube URLを最も多く含む候補を採用する。
    const candidates = [];
    const blockRes = [
      /<textarea\b[^>]*>([\s\S]*?)<\/textarea>/gi,
      /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi,
      /<code\b[^>]*>([\s\S]*?)<\/code>/gi,
    ];
    for (const re of blockRes) {
      let m;
      while ((m = re.exec(raw))) {
        const decoded = wikiDecodeEntities(String(m[1] || '').replace(/<[^>]+>/g, ''))
          .replace(/\r/g, '')
          .trim();
        if (!decoded) continue;
        const youtubeCount = (decoded.match(/https?:\/\/(?:youtu\.be|(?:www\.)?youtube\.com)\//gi) || []).length;
        const wikiMarks = (decoded.match(/\[\[|BGCOLOR|#fold|&color|コラボ相手[：:]/g) || []).length;
        const score = youtubeCount * 20 + wikiMarks * 3 + Math.min(decoded.length / 10000, 5);
        candidates.push({ text: decoded, score, youtubeCount });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    if (candidates[0]?.youtubeCount) return candidates[0].text;

    // sourceコマンドがtext/plain相当を返す実装にも対応。
    const decodedRaw = wikiDecodeEntities(raw).replace(/\r/g, '').trim();
    if (/https?:\/\/(?:youtu\.be|(?:www\.)?youtube\.com)\//i.test(decodedRaw) &&
        /\[\[|BGCOLOR|#fold|&color|コラボ相手[：:]/i.test(decodedRaw)) {
      return decodedRaw;
    }
    return '';
  }

  function wikiSourceLineToPlain(line = '') {
    let t = wikiDecodeEntities(String(line || ''));
    // PukiWikiリンク記法を表示名だけにする。
    // [[名前>URL]] / [[名前>ページ]] -> 名前, [[名前]] -> 名前
    t = t.replace(/\[\[([^\]>]+?)>[^\]]+\]\]/g, '$1');
    t = t.replace(/\[\[([^\]]+?)\]\]/g, '$1');
    // よく使われるインライン装飾を中身だけにする。
    for (let i = 0; i < 4; i++) {
      t = t.replace(/&[a-zA-Z_][\w-]*\([^)]*\)\{([^{}]*)\};/g, '$1');
    }
    t = t.replace(/&[a-zA-Z_][\w-]*\{([^{}]*)\};/g, '$1');
    t = t.replace(/\|?BGCOLOR\([^)]*\)\s*:/gi, '');
    t = t.replace(/'{2,3}/g, '');
    t = t.replace(/^\s*[-+*]+/, '');
    t = t.replace(/^\s*\|+|\|+\s*$/g, '');
    return t.replace(/[ \t\u00a0]+/g, ' ').trim();
  }

  function wikiExtractPeopleFields(plainLine = '') {
    const line = String(plainLine || '').trim();
    if (!line) return [];
    const allLabels = [
      'コラボ相手','共演者','共演','チームメンバー','チームメイト','にじさんじ所属の対戦相手','対戦相手',
      '他参加者','参加者','他出演者','出演者','ゲスト出演','ゲスト','凸者',
      // 下記は人数に含めたくない場合があるので区切り位置としても利用する
      'インタビュー相手','インタビュー','本配信','リポーター','解説','実況'
    ];
    const collabLabels = new Set([
      'コラボ相手','共演者','共演','チームメンバー','チームメイト','にじさんじ所属の対戦相手','対戦相手',
      '他参加者','参加者','他出演者','出演者','ゲスト出演','ゲスト','凸者'
    ]);
    const escaped = allLabels.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const re = new RegExp(`(${escaped})[：:]`, 'g');
    const hits = [];
    let m;
    while ((m = re.exec(line))) hits.push({ label: m[1], start: m.index, end: re.lastIndex });
    const out = [];
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      if (!collabLabels.has(h.label)) continue;
      const end = i + 1 < hits.length ? hits[i + 1].start : line.length;
      let value = line.slice(h.end, end).trim();
      value = value.replace(/^[・･\s]+|[|｜\s]+$/g, '');
      // 「～に出場。コラボ相手：」などの後続説明を誤って人名に含めない。
      value = value.replace(/\s+(?:案件配信|提供|に出場|MC(?:を)?担当|司会|本配信視点|視点はなし).*$/i, '').trim();
      if (value) out.push({ label: h.label.replace(/^にじさんじ所属の/, ''), value });
    }
    return out;
  }

  function wikiParseSourceText(sourceText = '', sourceUrl = '') {
    const entries = {};
    let currentId = '';
    const lines = String(sourceText || '').replace(/\r/g, '').split('\n');

    const ensure = (id, title = '', wikiDate = '') => {
      if (!id) return null;
      if (!entries[id]) {
        entries[id] = {
          videoId: id,
          wikiTitle: title || '',
          wikiDate: wikiDate || '',
          collaborators: [],
          collaboratorLabels: [],
          collaboratorJoinTimes: {},
          notes: [],
          hasCollabNote: false,
          sourceUrl,
          parsedFromSource: true,
        };
      } else {
        if (title && !entries[id].wikiTitle) entries[id].wikiTitle = title;
        if (wikiDate && !entries[id].wikiDate) entries[id].wikiDate = wikiDate;
      }
      return entries[id];
    };

    for (const rawLine of lines) {
      const id = parseVideoIdFromUrl(rawLine);
      if (id) {
        currentId = id;
        const plainRaw = wikiSourceLineToPlain(rawLine);
        const dm = plainRaw.match(/(?:^|[^0-9])(\d{1,2})\/(\d{1,2})(?:[^0-9]|$)/);
        const wikiDate = dm ? `${String(Number(dm[1])).padStart(2,'0')}/${String(Number(dm[2])).padStart(2,'0')}` : '';
        const plainTitle = plainRaw
          .replace(/https?:\/\/[^\s\]]+/g, '')
          .replace(/^\d{1,2}\/\d{1,2}\s+/, '')
          .trim();
        ensure(id, plainTitle, wikiDate);
      }
      if (!currentId) continue;
      const info = ensure(currentId);
      const plain = wikiSourceLineToPlain(rawLine);
      if (!plain) continue;

      for (const {name, at} of wikiExtractJoinPeople(plain)) {
        info.hasCollabNote = true;
        info.collaborators.push(name);
        info.collaboratorJoinTimes[name] ||= at;
      }
      const fields = wikiExtractPeopleFields(plain);
      for (const { label, value } of fields) {
        const people = wikiParsePeople(value);
        if (people.length) {
          info.hasCollabNote = true;
          info.collaboratorLabels.push(`${label}：${value}`);
          info.collaborators.push(...people);
        }
      }

      if (/(?:案件配信|提供|大会.{0,20}出場|に出場|MC(?:を)?担当|司会|本配信視点|視点はなし|同時視聴|主催|3D.{0,12}出演)/i.test(plain)) {
        info.notes.push(plain);
      }
    }

    for (const info of Object.values(entries)) {
      const seen = new Set();
      info.collaborators = info.collaborators.filter(name => {
        const key = normalizeResearchText(name).replace(/\s/g, '');
        if (!key || seen.has(key)) return false;
        seen.add(key); return true;
      });
      info.collaboratorLabels = [...new Set(info.collaboratorLabels)];
      info.notes = [...new Set(info.notes)].slice(0, 8);
      info.sourceUrl = sourceUrl;
    }
    return entries;
  }

  function wikiMergeEntries(base = {}, extra = {}) {
    const out = { ...base };
    for (const [id, e] of Object.entries(extra || {})) {
      const cur = out[id] || {
        videoId: id, wikiTitle: '', wikiDate: '', wikiYear: null, collaborators: [], collaboratorLabels: [], collaboratorJoinTimes: {}, notes: [], hasCollabNote: false, sourceUrl: e?.sourceUrl || ''
      };
      cur.wikiTitle ||= e?.wikiTitle || '';
      cur.wikiDate ||= e?.wikiDate || '';
      cur.wikiYear ||= e?.wikiYear || null;
      cur.collaborators = [...new Set([...(cur.collaborators || []), ...(e?.collaborators || [])])];
      cur.collaboratorLabels = [...new Set([...(cur.collaboratorLabels || []), ...(e?.collaboratorLabels || [])])];
      cur.collaboratorJoinTimes = {...(cur.collaboratorJoinTimes || {}), ...(e?.collaboratorJoinTimes || {})};
      cur.notes = [...new Set([...(cur.notes || []), ...(e?.notes || [])])].slice(0, 8);
      cur.hasCollabNote = !!(cur.hasCollabNote || e?.hasCollabNote || cur.collaborators.length);
      cur.sourceUrl = e?.sourceUrl || cur.sourceUrl || '';
      cur.parsedFromSource = !!(cur.parsedFromSource || e?.parsedFromSource);
      out[id] = cur;
    }
    return out;
  }

  async function wikiParseUrlWithSource(pageUrl, renderedHtml = '', requireSource = false) {
    let entries = wikiParsePage(renderedHtml, pageUrl);

    const embeddedSource = wikiExtractSourceText(renderedHtml);
    if (embeddedSource) {
      entries = wikiMergeEntries(entries, wikiParseSourceText(embeddedSource, pageUrl));
    }

    // 年別HTMLから動画IDを十分に抽出できた場合は別のWikiソースURLを叩かない。
    // 2025年はHTML 256件に対しソース表示15件だった。照合そのものに追加通信は不要。
    if (!requireSource && Object.keys(entries).length >= 20 && Object.values(entries).some(info => (info.collaborators || []).length)) return entries;
    const sourceCmds = wikiSourceCommandUrls(pageUrl);
    for (const sourceCmd of sourceCmds) {
      try {
        const sourceHtml = await wikiRequest(sourceCmd);
        const sourceText = wikiExtractSourceText(sourceHtml);
        if (!sourceText) continue;
        const sourceEntries = wikiParseSourceText(sourceText, pageUrl);
        if (!Object.keys(sourceEntries).length) {
          // 通報欄等の別ブロックを拾った場合は次のsource URLも試す。
          continue;
        }
        entries = wikiMergeEntries(entries, sourceEntries);
        break;
      } catch (err) {
        console.debug('[NPF][Wiki source]', sourceCmd, err?.message || err);
      }
    }
    return entries;
  }

  function wikiSanitizeChannelName(name = '') {
    let s = String(name || '').trim();
    s = s.replace(/【[^】]*(?:にじさんじ|nijisanji)[^】]*】/gi, '').trim();
    if (s.includes('/')) s = s.split('/')[0].trim();
    if (s.includes('／')) s = s.split('／')[0].trim();
    s = s.replace(/\s+/g, '');
    return s;
  }

  function wikiChannelNameForEntry(entry, meta = null) {
    // 動画タイトルの【出演者A・出演者B / にじさんじ】は投稿者名ではない。
    // v1.0.5 はタイトルを最優先して存在しない合成Wikiページへアクセスしていた。
    // チャンネル自身の名前だけを候補にする。投稿者不明なら誤アクセスせず保留する。
    const pool = [meta?.channel?.name, entry?.domChannel, entry?.channel, meta?.channel?.english_name];
    for (const candidate of pool) {
      const name = wikiSanitizeChannelName(candidate);
      if (!name || !/[ぁ-んァ-ヶ一-龠々ー]/.test(name)) continue;
      // チャンネル名にゲーム名・出演者列が混入した場合はページ名にしない。
      if (/[|｜!！]/.test(name)) continue;
      const known = wikiKnownChannelName(name);
      if (known) return known;
      return name;
    }
    return '';
  }

  function wikiKnownChannelName(name = '') {
    // 既存DB内で確認できている本人名を優先。小柳ロウ・星導ショウなどの
    // タイトル由来の連結名を小柳ロウへ戻す（有効な中点入りの名前はそのまま残す）。
    const clean = wikiSanitizeChannelName(name);
    if (!clean) return '';
    const known = Object.entries(state.wikiCache || {})
      .filter(([, ds]) => ds?.fetchOk && Object.keys(ds.entries || {}).length)
      .map(([key, ds]) => wikiSanitizeChannelName(ds?.channel || key.split('::')[0]))
      .filter(Boolean);
    if (known.includes(clean)) return clean;
    const prefix = [...new Set(known)].filter(x => clean.startsWith(x + '・')).sort((a, b) => b.length - a.length)[0];
    return prefix || '';
  }

  function wikiDatasetFresh(dataset) {
    const fetchedAt = Number(dataset?.fetchedAt || 0);
    return fetchedAt > 0 && fetchedAt + WIKI_CACHE_TTL > Date.now();
  }

  function wikiDatasetCurrent(dataset) {
    return !!dataset && dataset.fetchOk !== false
      && Number(dataset.cacheVersion || 0) >= WIKI_CACHE_FORMAT_VERSION
      && wikiDatasetFresh(dataset);
  }

  function wikiCachePredatesEntry(dataset, entry) {
    if (!wikiDatasetCurrent(dataset) || !entry?.id || dataset.entries?.[entry.id]) return false;
    const fetchedAt = Number(dataset.fetchedAt || 0);
    const started = entry.meta ? startOf(entry.meta) : null;
    return !!(fetchedAt && started && !Number.isNaN(started.getTime()) && started.getTime() > fetchedAt);
  }

  function wikiFindCachedVideo(entry) {
    // 成功した本人×年の「現行かつ期限内」キャッシュだけを動画IDで照合する。
    // 古いキャッシュは既存表示を壊さず、取得ON時に最新版へ差分更新する。
    if (!entry?.id) return null;
    const year = wikiEntryYear(entry, entry.meta);
    let fallback = null;
    for (const dataset of Object.values(state.wikiCache || {})) {
      if (!wikiDatasetCurrent(dataset)) continue;
      const info = dataset.entries?.[entry.id];
      if (!info) continue;
      const row = { info, dataset };
      if (Number(dataset.year) === Number(year)) return row;
      fallback ||= row;
    }
    return fallback;
  }

  function wikiLikelyNijisanji(entry, meta = null) {
    const hay = `${entry?.title || ''} ${entry?.domChannel || ''} ${entry?.channel || ''} ${meta?.channel?.org || ''} ${meta?.org || ''}`;
    return /にじさんじ|nijisanji/i.test(hay) || String(meta?.channel?.org || '').toLowerCase() === 'nijisanji';
  }

  function wikiEntryYear(entry, meta = null) {
    const d = meta ? startOf(meta) : null;
    if (d && !Number.isNaN(d.getTime())) return d.getFullYear();
    const m = String(entry?.date || '').match(/(20\d{2})/);
    return m ? Number(m[1]) : new Date().getFullYear();
  }

  function wikiCacheKey(channel, year) {
    return `${wikiSanitizeChannelName(channel)}::${year}`;
  }

  function wikiPageUrl(channel, suffixParts = []) {
    return `${WIKI_BASE}/${[channel, '動画一覧', ...suffixParts].map(x => encodeURIComponent(String(x))).join('/')}`;
  }

  // Wikiへの通信は年別データ未保存のときだけ。429時は自動再試行を止める。
  let wikiRequestChain = Promise.resolve();
  let wikiNextRequestAt = 0;
  let wikiCooldownUntil = 0;
  let wikiRequestsPaused = false;
  const WIKI_REQUEST_INTERVAL_MS = 2000;

  function wikiCooldownRemainingMs() {
    return Math.max(0, wikiCooldownUntil - Date.now());
  }

  function wikiRetryAfterMs(headers = '') {
    const match = String(headers).match(/^retry-after:\s*(.+)$/im);
    if (!match) return 0;
    const sec = Number(match[1].trim());
    if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
    const when = Date.parse(match[1].trim());
    return Number.isFinite(when) ? Math.max(0, when - Date.now()) : 0;
  }

  function wikiPausedError() {
    const left = wikiCooldownRemainingMs();
    const err = new Error(left
      ? `Wiki HTTP 429（あと約${Math.ceil(left / 1000)}秒。自動通信停止中）`
      : 'Wiki HTTP 429（自動通信停止中。必要なら失敗分だけ手動再試行）');
    err.status = 429;
    err.retryAfterMs = left;
    return err;
  }

  async function wikiRequest(url) {
    // 同じ画面で待機期限後に勝手に再開しない。クリック時のみ解除する。
    if (wikiRequestsPaused) throw wikiPausedError();
    const job = wikiRequestChain.catch(() => {}).then(async () => {
      if (wikiRequestsPaused) throw wikiPausedError();
      const delay = Math.max(0, wikiNextRequestAt - Date.now());
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (wikiRequestsPaused) throw wikiPausedError();
      wikiNextRequestAt = Date.now() + WIKI_REQUEST_INTERVAL_MS;
      const res = await gmRequest({ method: 'GET', url, headers: { 'Accept': 'text/html,application/xhtml+xml' } });
      if (res.status === 429) {
        // 以前は60→120→300秒の自動再試行を3回繰り返していた。
        // 1回の429で止め、最低120秒待つ。Retry-Afterの指定が長ければ尊重する。
        wikiRequestsPaused = true;
        const waitMs = Math.max(120000, wikiRetryAfterMs(res.responseHeaders));
        wikiCooldownUntil = Date.now() + waitMs;
        updateResearchStatus();
        throw wikiPausedError();
      }
      if (res.status < 200 || res.status >= 400) {
        const err = new Error(`Wiki HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return String(res.responseText || '');
    });
    wikiRequestChain = job.catch(() => {});
    return job;
  }

  function trimWikiCache() {
    const obj = state.wikiCache && typeof state.wikiCache === 'object' && !Array.isArray(state.wikiCache) ? state.wikiCache : {};
    const rows = Object.entries(obj).sort((a, b) => Number(b[1]?.fetchedAt || 0) - Number(a[1]?.fetchedAt || 0));
    state.wikiCache = Object.fromEntries(rows.slice(0, 50));
  }

  async function saveWikiCache() {
    trimWikiCache();
    await gmSet(KEY_WIKI_CACHE, state.wikiCache);
    if (nrhDbEnabled()) void nrhDbReplaceWikiCache(state.wikiCache).catch(err => console.debug('[NRH][DB wiki sync]', err?.message || err));
  }

  function wikiDiscoverYearUrls(html = '', mainUrl = '', year = new Date().getFullYear()) {
    const out = [];
    const seen = new Set();
    const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      const href = wikiDecodeEntities(m[1]);
      const text = wikiHtmlToText(m[2]);
      let decodedHref = href;
      try { decodedHref = decodeURIComponent(href); } catch {}
      const hay = `${text} ${decodedHref}`;
      if (!hay.includes(String(year))) continue;
      if (!/(?:動画一覧|ライブ一覧|ライブ配信|配信アーカイブ|個人配信)/.test(hay)) continue;
      try {
        const url = new URL(href, mainUrl).href;
        if (!/^https:\/\/wikiwiki\.jp\/nijisanji\//i.test(url) || seen.has(url)) continue;
        seen.add(url); out.push(url);
      } catch {}
    }
    return out;
  }

  async function fetchWikiDataset(channel, year) {
    const clean = wikiSanitizeChannelName(channel);
    const mainUrl = wikiPageUrl(clean, []);
    let merged = {};
    let mainHtml = '';
    let sourceUrl = mainUrl;
    let mainFetchOk = false;
    let mainEntryCount = 0;
    let yearPageSuccess = 0;
    let yearPageEntryCount = 0;
    const errors = [];

    // 診断で小柳2025の正規 /動画一覧/2025 がHTTP 200、256動画IDと判明。
    // まず正規年別ページだけを読み、成功したら存在しない候補URLを総当たりしない。
    const urls = [
      wikiPageUrl(clean, [String(year)]),
      wikiPageUrl(clean, [`ライブ配信${year}`]),
      wikiPageUrl(clean, ['ライブ配信', String(year)]),
    ];
    for (const url of urls) {
      try {
        const html = await wikiRequest(url);
        const entries = await wikiParseUrlWithSource(url, html, Number(year) === new Date().getFullYear());
        const count = Object.keys(entries).length;
        if (!count) { errors.push(`${url}: HTML解析0動画ID`); continue; }
        yearPageSuccess++;
        yearPageEntryCount = Math.max(yearPageEntryCount, count);
        for (const info of Object.values(entries)) if (!info.wikiYear) info.wikiYear = year;
        merged = wikiMergeEntries(merged, entries);
        sourceUrl = url;
        break;
      } catch (err) {
        if (err?.status === 429) throw err; // 429後に別URLを続けて叩かない
        errors.push(`${url}: ${err?.message || err}`);
        console.debug('[NRH][Wiki year]', url, err?.message || err);
      }
    }

    // 当年は年別ページがまだ更新されていない配信がメイン一覧にある場合もある。
    // 過去年は正規ページ成功後にメイン一覧を読み直さない（不要なアクセスを減らす）。
    if (!yearPageSuccess || Number(year) === new Date().getFullYear()) {
      try {
        mainHtml = await wikiRequest(mainUrl);
        mainFetchOk = true;
        const mainEntries = await wikiParseUrlWithSource(mainUrl, mainHtml);
        mainEntryCount = Object.keys(mainEntries).length;
        merged = wikiMergeEntries(merged, mainEntries);
      } catch (err) {
        if (err?.status === 429 && !yearPageSuccess) throw err;
        errors.push(`main: ${err?.message || err}`);
      }
    }

    // 正規URLが存在しないライバーではメイン一覧の年別リンクを最大2件試す。
    if (!yearPageSuccess && mainHtml) {
      const discovered = wikiDiscoverYearUrls(mainHtml, mainUrl, year);
      const seen = new Set([mainUrl, ...urls]);
      for (const url of discovered.filter(x => !seen.has(x)).slice(0, 2)) {
        try {
          const entries = await wikiParseUrlWithSource(url, await wikiRequest(url), Number(year) === new Date().getFullYear());
          const count = Object.keys(entries).length;
          if (!count) continue;
          yearPageSuccess++;
          yearPageEntryCount = Math.max(yearPageEntryCount, count);
          for (const info of Object.values(entries)) if (!info.wikiYear) info.wikiYear = year;
          merged = wikiMergeEntries(merged, entries);
          sourceUrl = url;
          break;
        } catch (err) {
          if (err?.status === 429) throw err;
          errors.push(`${url}: ${err?.message || err}`);
        }
      }
    }

    const fetchOk = yearPageSuccess > 0 || (Number(year) === new Date().getFullYear() && mainFetchOk && mainEntryCount > 0);
    return { entries: merged, sourceUrl, fetchedAt: Date.now(), channel: clean, year,
      cacheVersion: WIKI_CACHE_FORMAT_VERSION,
      fetchOk, mainFetchOk, mainEntryCount, yearPageSuccess, yearPageEntryCount, errors: errors.slice(0, 6) };
  }

  function getCachedWikiDataset(channel, year, force = false) {
    if (force) return null;
    const key = wikiCacheKey(channel, year);
    const cached = state.wikiCache?.[key];
    if (!cached) return null;
    // 失敗セットは連続アクセス防止のため保持する。成功セットだけは、
    // キャッシュ形式更新またはTTL超過時にネット上の最新版へ更新する。
    if (cached.fetchOk === false) return cached;
    const hasEntries = Object.keys(cached.entries || {}).length > 0;
    const successful = cached.fetchOk === true || hasEntries;
    if (successful && !wikiDatasetCurrent(cached)) return null;
    if (typeof cached.fetchOk !== 'boolean' && hasEntries) return { ...cached, fetchOk: true };
    return cached;
  }

  function wikiUnavailableDataset(channel, year, error = '') {
    return {
      entries: {}, channel, year, fetchedAt: Date.now(), fetchOk: false,
      cacheVersion: WIKI_CACHE_FORMAT_VERSION,
      sourceUrl: '', errors: [error || 'Wikiアクセスが停止中です'],
    };
  }

  function pumpWikiQueue() {
    if (wikiRequestsPaused) {
      // 429後に待機→再アクセスを自動で繰り返さない。未処理の年もまとめて停止。
      while (research.wikiQueue.length) {
        const job = research.wikiQueue.shift();
        research.wikiQueued.delete(job.key);
        research.wikiPending.delete(job.key);
        job.resolve(wikiUnavailableDataset(job.channel, job.year, wikiPausedError().message));
      }
      updateResearchStatus();
      return;
    }
    if (research.wikiWorkers >= 1 || !research.wikiQueue.length) return;
    const job = research.wikiQueue.shift();
    research.wikiQueued.delete(job.key);
    research.wikiWorkers++;
    fetchWikiDataset(job.channel, job.year)
      .then(async data => {
        // 成功済みを失敗データで上書きしない。失敗セットは保存して連続アクセスを防ぐ。
        if (data.fetchOk || !state.wikiCache[job.key]?.fetchOk) {
          state.wikiCache[job.key] = data;
          await saveWikiCache();
        }
        job.resolve(data);
      })
      .catch(async err => {
        const data = wikiUnavailableDataset(job.channel, job.year, err?.message || String(err));
        if (!state.wikiCache[job.key]?.fetchOk) {
          state.wikiCache[job.key] = data;
          try { await saveWikiCache(); } catch (e) { console.debug('[NRH][Wiki cache]', e); }
        }
        job.resolve(data);
      })
      .finally(() => {
        research.wikiPending.delete(job.key);
        research.wikiWorkers--;
        pumpWikiQueue();
        updateResearchStatus();
      });
  }

  function requestWikiDataset(channel, year, force = false, autoResearch = false) {
    const key = wikiCacheKey(channel, year);
    const cached = getCachedWikiDataset(channel, year, force);
    if (cached) return Promise.resolve(cached);
    if (research.wikiPending.has(key)) return research.wikiPending.get(key);
    if (wikiRequestsPaused) return Promise.resolve(wikiUnavailableDataset(channel, year, wikiPausedError().message));
    const p = new Promise((resolve, reject) => {
      research.wikiQueue.push({ key, channel, year, resolve, reject, autoResearch });
      research.wikiQueued.add(key);
      // pendingを登録した後でキューを動かす。年ごとのリクエストは1件に集約。
    });
    research.wikiPending.set(key, p);
    pumpWikiQueue();
    return p;
  }

  function wikiEntryNeedsRefresh(entry, at = Date.now()) {
    const stamp=Number(entry?.wikiFetchedAt || 0);
    return !!entry?.meta && (!entry.wikiChecked || !stamp ||
      stamp + WIKI_CACHE_TTL <= at);
  }

  function wikiApplyToEntry(entry, info, dataset = null) {
    entry.wikiChecked = true;
    entry.wikiError = '';
    entry.wikiSkipReason = '';
    // Replace corrected names from a successful Wiki dataset instead of
    // keeping obsolete participants forever via union. A missing video on
    // a transiently incomplete page never deletes last-known-good evidence.
    if (info) entry.wikiInfo = info;
    else entry.wikiInfo ||= null;
    entry.wikiSourceUrl = info?.sourceUrl || entry.wikiInfo?.sourceUrl || dataset?.sourceUrl || '';
    entry.wikiFetchedAt = Number(dataset?.fetchedAt) || Date.now();
    if (entry?.id) void nrhDbSaveWikiInfo(entry.id, entry.wikiInfo,
      entry.wikiSourceUrl, entry.wikiFetchedAt).catch(() => {});
  }

  function queueResearchWiki(entry, force = false, preferCached = true) {
    // 「失敗分だけ再試行」「全件再照合」は明示操作なのでforce=trueで実行可能。
    if ((!research.collectionActive && !force) || !entry?.id || !entry?.meta || entry.wikiLoading) return;
    entry.wikiError = '';
    entry.wikiSkipReason = '';
    if (!force && !wikiEntryNeedsRefresh(entry)) return;
    // 他の正しいチャンネル/年で取得済みの動画も、ローカルID一致で先に回収する。
    // 全件手動更新だけはpreferCached=falseにしてネット上の最新版を要求可能にする。
    const saved = preferCached ? wikiFindCachedVideo(entry) : null;
    if (saved) {
      wikiApplyToEntry(entry, saved.info, saved.dataset);
      if (entry.el?.isConnected) renderResearchEntry(entry, true);
      updateResearchStatus();
      return;
    }
    if (!wikiLikelyNijisanji(entry, entry.meta)) {
      entry.wikiChecked = false;
      entry.wikiSkipReason = 'にじさんじ判定外';
      updateResearchStatus();
      return;
    }
    const channel = wikiChannelNameForEntry(entry, entry.meta);
    const year = wikiEntryYear(entry, entry.meta);
    if (!channel || !year) {
      entry.wikiChecked = false;
      entry.wikiSkipReason = '投稿者の正式名/年を特定できず（誤ったWikiへの通信はしません）';
      updateResearchStatus();
      return;
    }
    entry.wikiLoading = true;
    entry.wikiChannel = channel;
    entry.wikiYear = year;
    const cachedDataset = state.wikiCache?.[wikiCacheKey(channel, year)] || null;
    // 同じ年別キャッシュがまだTTL内でも、そのキャッシュ作成後に公開された新規アーカイブなら
    // キャッシュだけでは答えられないため即時に年別ページを差分更新する。
    const refreshForNewArchive = !force && wikiCachePredatesEntry(cachedDataset, entry);
    requestWikiDataset(channel, year, force || refreshForNewArchive, !(force || refreshForNewArchive))
      .then(dataset => {
        // 停止時に未着手キューを破棄しても、既存のDB/失敗状態は書き換えない。
        if (dataset?.errors?.includes('手動停止')) return;
        if (!dataset?.fetchOk) {
          entry.wikiChecked = !!entry.wikiInfo;
          // 既存DBから復元したコラボ情報は、今回のWiki失敗で削除しない。
          entry.wikiError = `Wiki年別ページ取得失敗 (${channel}/${year})`;
          entry.wikiSourceUrl = dataset?.sourceUrl || '';
          return;
        }
        wikiApplyToEntry(entry, dataset?.entries?.[entry.id] || null, dataset);
        if (entry.el?.isConnected) renderResearchEntry(entry, true);
      })
      .catch(err => {
        entry.wikiChecked = !!entry.wikiInfo;
        entry.wikiError = String(err?.message || err || 'Wiki取得失敗');
        console.debug('[NPF][Wiki enrich]', channel, year, err?.message || err);
      })
      .finally(() => {
        entry.wikiLoading = false;
        updateResearchStatus();
      });
  }

  function wikiResumeManual() {
    const left = wikiCooldownRemainingMs();
    if (left) {
      toast(`Wikiは429制限中です。あと約${Math.ceil(left / 60_000)}分待ってから再試行してください`);
      return false;
    }
    wikiRequestsPaused = false;
    wikiCooldownUntil = 0;
    return true;
  }

  function retryFailedResearchWiki() {
    const failed = currentResearchEntries().filter(e => e.meta && e.wikiError && !e.wikiLoading);
    if (!failed.length) return toast('Wiki取得エラーの動画はありません');
    if (!wikiResumeManual()) return;
    const keys = new Set(failed.map(e => wikiCacheKey(wikiChannelNameForEntry(e, e.meta), wikiEntryYear(e, e.meta))));
    // 成功済みのWikiセットは絶対に削除しない。失敗した年のみ再取得。
    for (const key of keys) if (state.wikiCache?.[key]?.fetchOk === false) delete state.wikiCache[key];
    void saveWikiCache();
    for (const e of failed) queueResearchWiki(e, true);
    toast(`Wiki失敗 ${keys.size}年別セットのみ再取得します（対象動画${failed.length}本）`);
  }

  async function refreshResearchWiki() {
    const entries = currentResearchEntries();
    if (!entries.length) return toast('再取得するアーカイブがありません');
    if (!wikiResumeManual()) return;
    const keys = new Set();
    for (const e of entries) {
      const channel = wikiChannelNameForEntry(e, e.meta);
      const year = wikiEntryYear(e, e.meta);
      if (channel && year) keys.add(wikiCacheKey(channel, year));
      // 再取得が成功するまで表示中の情報・DBは保持する。
      e.wikiError = '';
      e.wikiSkipReason = '';
    }
    for (const e of entries) queueResearchWiki(e, true, false);
    toast(`Wiki ${keys.size}年別セットを手動更新します。既存のDBは残します`);
  }

  function researchGameFromText(title = '', topic = '') {
    const raw = `${topic || ''} ${title || ''}`;
    const t = normalizeResearchText(raw);
    const games = [
      ['VALORANT', /\bvalorant\b|\bvalo\b|ヴァロ(?:ラント)?/i],
      ['APEX Legends', /\bapex\b|エペ|エーペックス/i],
      ['League of Legends', /league of legends|\blol\b|リーグ・オブ・レジェンド/i],
      ['Overwatch 2', /overwatch|\bow2\b|オーバーウォッチ/i],
      ['Counter-Strike 2', /counter[ -]?strike|\bcs2\b/i],
      ['Rainbow Six Siege', /rainbow[\s_-]*six|\br6s\b|シージ/i],
      ['Escape from Tarkov', /tarkov|\beft\b|タルコフ/i],
      ['PUBG', /\bpubg\b/i],
      ['Fortnite', /fortnite|フォートナイト/i],
      ['Delta Force', /delta force|デルタフォース/i],
      ['Marvel Rivals', /marvel rivals|マーベルライバルズ/i],
      ['Minecraft', /minecraft|マイクラ|マインクラフト/i],
      ['Grand Theft Auto V', /grand theft auto|\bgta\b/i],
      ['Street Fighter 6', /street fighter\s*6|\bsf6\b|スト6|ストリートファイター6/i],
      ['Splatoon 3', /splatoon|スプラ(?:トゥーン)?/i],
      ['Dead by Daylight', /dead by daylight|\bdbd\b/i],
      ['Among Us', /among us|アモアス/i],
      ['MIMESIS', /\bmimesis\b|ミメシス/i],
      ['Stardew Valley', /stardew valley|スターデューバレー/i],
      ['ARK', /\bark\b/i],
      ['Rust', /\brust\b/i],
      ['Pokémon', /pokemon|pokémon|ポケモン/i],
      ['FGO', /fate\/grand order|\bfgo\b/i],
    ];
    for (const [name, re] of games) if (re.test(t)) return name;
    const cleanedTopic = String(topic || '').trim();
    if (cleanedTopic && !/^talking|music|other$/i.test(cleanedTopic)) return cleanedTopic;
    return '';
  }

  function isFpsGame(game = '', title = '') {
    return /valorant|apex|overwatch|counter-strike|rainbow[\s_-]*six|\br6s\b|シージ|tarkov|pubg|fortnite|delta force|marvel rivals|battlefield|call of duty/i.test(`${game} ${title}`);
  }

  // ゲームタイトルではなく、ストリーマー向け共有サーバー企画の分類。
  // GTA/RUST/ARKをプレイしているだけではスト鯖と判定しない。
  function isStreamServerSession(game = '', title = '') {
    const t = normalizeResearchText(title).normalize('NFKC');
    if (/(?:スト(?:鯖|サバ)|ストリーマー(?:専用)?(?:サーバー|鯖)|ストグラ|\bnew\s*town\b|\bmad\s*town\b)/i.test(t)) return true;
    return /\bvcr\b/i.test(t) && /(?:grand theft auto|\bgta\b|\brust\b|\bark\b|minecraft|マイクラ|マインクラフト)/i.test(`${game} ${t}`);
  }

  // ゲームタイトルとは独立した大会関連分類。スクリムや大会の練習・振り返りも含める。
  function isTournamentRelated(title = '') {
    const t = normalizeResearchText(title).normalize('NFKC');
    if (/(?:大会|選手権|トーナメント|スクリム|scrim|対抗戦|予選|準決勝|決勝|本戦|決定戦)/i.test(t)) return true;
    // 大会名をタイトルに書き、配信自体は「顔合わせ」「練習」「振り返り」のケース。
    return /(?:v最(?:協|強)?|v\s*saikyo|にじ(?:さんじ)?甲(?:子園)?|にじさんじ(?:マリカ|麻雀|スプラ|歌謡)杯|(?:cr|crazy\s*raccoon)\s*(?:cup|カップ)|(?:えぺ|エペ|apex)まつり|\bvcc\b|\bv\s*cc\b)/i.test(t);
  }

  function researchMentionList(meta) {
    const arr = Array.isArray(meta?.mentions) ? meta.mentions : [];
    const seen = new Set();
    const out = [];
    for (const m of arr) {
      const id = m?.id || m?.channel?.id || '';
      const rawNames = [
        m?.name,
        m?.channel?.name,
        m?.english_name,
        m?.channel?.english_name,
      ].filter(Boolean).map(x => String(x).trim()).filter(Boolean);

      // Holodexのmentionsは「人物名」ではなくYouTubeチャンネル表示名を返すことがある。
      // 日本語名を優先し、/ 英語名・【所属】・Channel/Ch. などを落として人物名として扱う。
      const cleaned = [...new Set(rawNames.map(collaboratorDisplayName).filter(Boolean))];
      const japanese = cleaned.find(name => /[ぁ-んァ-ヶ一-龠々]/.test(name));
      const name = japanese || cleaned.slice().sort((a, b) => a.length - b.length)[0] || '';
      const key = id || normalizeCollaboratorName(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ id, name, aliases: rawNames });
    }
    return out;
  }

  function researchMergeCollaboratorNames(wikiPeople = [], mentions = []) {
    // WikiはHolodexの代替ではなく補完元。両方を統合し、Wikiでしか拾えない参加者も
    // Holodexでしか拾えない参加者も残す。表示は常に人物名へ正規化する。
    const out = [];
    const seen = new Set();
    const add = raw => {
      const display = collaboratorDisplayName(raw);
      const key = normalizeCollaboratorName(display);
      if (!display || !key || seen.has(key)) return;
      seen.add(key);
      out.push(display);
    };
    for (const name of wikiPeople) add(name);
    for (const mention of mentions) add(mention?.name || '');
    return out;
  }

  function researchCategories(title = '', meta = null, game = '') {
    const t = normalizeResearchText(title);
    const mentions = researchMentionList(meta);
    const titleCollab = /(コラボ|collab|\bw\/?\s|with\s+|\bvs\.?\b|対戦会|チーム|フルパ)/i.test(title);
    const collab = mentions.length > 0 || titleCollab;
    const song = /(歌枠|歌ってみた|歌唱|karaoke|singing|\bcover\b|music live|3dライブ|3d live)/i.test(title);
    const chat = /(雑談|朝活|おはよう|振り返り|振返り|マシュマロ|近況|お話|talking|zatsudan)/i.test(title);
    const gameish = !!game || /(実況|初見プレイ|ゲーム|gameplay)/i.test(title);
    const tags = [];
    if (isFpsGame(game, title)) tags.push('FPS');
    if (isStreamServerSession(game, title)) tags.push('スト鯖');
    if (isTournamentRelated(title)) tags.push('大会');
    if (gameish && !collab) tags.push('ソロゲー');
    if (collab) tags.push('コラボ');
    if (chat) tags.push('雑談');
    if (song) tags.push('歌');
    return tags;
  }

  function researchDurationSeconds(meta) {
    // 配信時間はHolodexのメタ情報だけを使用する。
    // YouTubeサムネイル上の時間だけ拾えても、日時・参加者など他の調査情報と揃わないためDOMフォールバックはしない。
    if (!meta) return null;
    const ss = startOf(meta), se = endOf(meta);
    if (ss && se && se > ss) return Math.round((se - ss) / 1000);
    const d = Number(meta.duration);
    return Number.isFinite(d) && d > 0 ? d : null;
  }

  function researchDate(meta) {
    // 日時もHolodexから取得できた場合だけ表示する。
    const d = meta ? startOf(meta) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${y}/${m}/${day} ${hh}:${mm}`;
  }

  function researchDurationLabel(sec) {
    if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return '';
    sec = Math.round(Number(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return h ? `${h}時間${String(m).padStart(2, '0')}分` : `${m}分`;
  }

  function isTournamentTitle(title = '') {
    return !!detectedEvents(title).length || /(大会|cup|カップ|杯|league|リーグ|tournament|v最|にじ甲|kzh\s*cup|くずはカップ|crカップ|cr cup|ltk|vcr|madtown)/i.test(title);
  }

  function researchCardVideo(card) {
    // Include yt-mobile / modern lockup links. Restrict to real watch URLs, not shorts.
    const links = [...card.querySelectorAll('a[href*="/watch?v="], a[href*="/watch?"]')];
    for (const a of links) {
      const id = parseVideoIdFromUrl(a.href);
      if (id) return { id, link: a };
    }
    return null;
  }

  function researchTitleElement(card) {
    return card.querySelector('a#video-title, #video-title-link, h3 a[href*="/watch?v="], a[href*="/watch?v="][title], h3, .media-item-headline, .yt-lockup-metadata-view-model__title, a[href*="/watch?v="][aria-label]');
  }

  function researchMount(card, titleEl) {
    // Rich-item is the whole tile: append badges after its native video block.
    if (!isMobileYoutubeUi() && window.matchMedia?.('(min-width:701px)').matches) {
      const item = card.matches?.('ytd-rich-item-renderer')
        ? card : card.closest?.('ytd-rich-item-renderer');
      if (item && (!titleEl || item.contains(titleEl))) {
        item.classList.add('npf-r-rich-item');
        return item;
      }
      const grid = card.matches?.('ytd-grid-video-renderer')
        ? card : card.querySelector('ytd-grid-video-renderer');
      if (grid && (!titleEl || grid.contains(titleEl))) return grid;
    }
    const preferred = card.querySelector('#meta, #metadata, #video-meta, .details, .media-item-info, .yt-lockup-metadata-view-model');
    const nearTitle = titleEl?.parentElement?.parentElement;
    // A shallow mobile card may have its title link directly under the card:
    // never append annotations outside the card (would duplicate every scan).
    return preferred || (nearTitle && card.contains(nearTitle) ? nearTitle : null)
      || (titleEl?.parentElement && card.contains(titleEl.parentElement) ? titleEl.parentElement : card);
  }

  const META_MAX_ATTEMPTS = 3;
  const META_MAX_WORKERS = 2;
  const META_MIN_REQUEST_GAP = 350;
  const META_RETRY_DELAYS = [2000, 6000, 15000];
  const META_429_PAUSE_MS = 120_000;

  function metaRetryableError(err) {
    const msg = String(err?.message || err || '');
    // APIキー不正と404は待っても直らない可能性が高いので自動再試行しない。
    return !/(APIキー|401|403|404)/i.test(msg);
  }

  function metaIs429(err) {
    return /(?:\b429\b|too many requests|rate limit)/i.test(String(err?.message || err || ''));
  }

  function holodexCooldownRemainingMs() {
    return Math.max(0, Number(research.holodexCooldownUntil || 0) - Date.now());
  }

  function scheduleHolodexPump(delay = 0) {
    if (research.holodexPumpTimer) clearTimeout(research.holodexPumpTimer);
    research.holodexPumpTimer = setTimeout(() => {
      research.holodexPumpTimer = null;
      pumpResearchQueue();
      updateResearchStatus();
    }, Math.max(20, delay));
  }

  function triggerHolodex429Cooldown() {
    // 429のたびに60→120→300秒へ伸ばして自動再開する旧処理を廃止。
    // 取得済みDBは保持し、1回429が来たら未取得キューの自動通信を止める。
    if (research.holodexPaused) return holodexCooldownRemainingMs();
    research.holodexPaused = true;
    research.holodexCooldownUntil = Date.now() + META_429_PAUSE_MS;
    if (research.holodexCooldownTimer) clearTimeout(research.holodexCooldownTimer);
    research.holodexCooldownTimer = null;
    if (research.holodexPumpTimer) clearTimeout(research.holodexPumpTimer);
    research.holodexPumpTimer = null;
    for (const item of research.queue) {
      if (!item?.id || item.meta) continue;
      research.metaFailures.set(item.id, { message: 'Holodex HTTP 429（自動通信停止）', attempt: META_MAX_ATTEMPTS, at: Date.now() });
      research.metaAttempts.set(item.id, META_MAX_ATTEMPTS);
    }
    research.queue.length = 0;
    research.queuedIds.clear();
    for (const [id, timer] of research.metaRetryTimers) {
      clearTimeout(timer);
      research.metaFailures.set(id, { message: 'Holodex HTTP 429（自動通信停止）', attempt: META_MAX_ATTEMPTS, at: Date.now() });
      research.metaAttempts.set(id, META_MAX_ATTEMPTS);
    }
    research.metaRetryTimers.clear();
    updateResearchStatus();
    return META_429_PAUSE_MS;
  }

  function clearMetaRetry(id) {
    const timer = research.metaRetryTimers.get(id);
    if (timer) clearTimeout(timer);
    research.metaRetryTimers.delete(id);
  }

  function queueResearchMeta(entry, force = false, backgroundRefresh = false) {
    if (!research.collectionActive || !entry?.id || !state.apiKey || research.holodexPaused) return;
    const id = entry.id;
    if (force) {
      clearMetaRetry(id);
      research.metaAttempts.delete(id);
      research.metaFailures.delete(id);
      entry.meta = null;
      research.metaCache.delete(id);
    }
    if ((!backgroundRefresh && (entry.meta || research.metaCache.has(id))) || research.queuedIds.has(id) || research.pendingMeta.has(id)) return;
    if (!force && (research.metaAttempts.get(id) || 0) >= META_MAX_ATTEMPTS && research.metaFailures.has(id)) return;
    research.queuedIds.add(id);
    research.queue.push(entry);
    pumpResearchQueue();
  }

  function pumpResearchQueue() {
    if (!research.collectionActive || research.holodexPaused) return; // 自動再開しない。調査パネルで手動再試行する。
    const cooldownMs = holodexCooldownRemainingMs();
    if (cooldownMs > 0) {
      scheduleHolodexPump(cooldownMs + 120);
      return;
    }

    while (research.workers < META_MAX_WORKERS && research.queue.length) {
      const gap = Math.max(0, META_MIN_REQUEST_GAP - (Date.now() - Number(research.holodexLastRequestAt || 0)));
      if (gap > 0) {
        scheduleHolodexPump(gap + 20);
        return;
      }

      const entry = research.queue.shift();
      const id = entry.id;
      research.queuedIds.delete(id);
      if (!entry.el?.isConnected) continue;
      research.workers++;
      research.holodexLastRequestAt = Date.now();
      const attempt = (research.metaAttempts.get(id) || 0) + 1;
      research.metaAttempts.set(id, attempt);
      let retryDelay = 0;

      const p = apiGet(`/videos/${encodeURIComponent(id)}?lang=ja`)
        .then(meta => {
          if (!meta || typeof meta !== 'object') throw new Error('Holodex APIの動画情報が空です');
          research.metaCache.set(id, meta);
          void nrhDbSaveVideoMeta(id, meta).then(() => updateResearchDbStatus()).catch(() => {});
          research.metaFailures.delete(id);
          research.metaAttempts.delete(id);
          clearMetaRetry(id);
          // 成功済みの動画情報は引き続きIndexedDBを優先利用する。
          for (const e of research.entries) {
            if (e.id === id && e.el?.isConnected) {
              e.meta = meta;
              renderResearchEntry(e);
            }
          }
        })
        .catch(err => {
          const message = String(err?.message || err || 'Holodex取得失敗');
          research.metaFailures.set(id, { message, attempt, at: Date.now() });
          if (metaIs429(err)) {
            triggerHolodex429Cooldown();
            // 429は自動再試行しない。成功済みの動画・他の未取得分も保護する。
            retryDelay = 0;
          } else if (metaRetryableError(err) && attempt < META_MAX_ATTEMPTS && !research.holodexPaused) {
            retryDelay = META_RETRY_DELAYS[Math.min(attempt - 1, META_RETRY_DELAYS.length - 1)];
          }
          console.debug('[NRH][research metadata]', id, `attempt ${attempt}/${META_MAX_ATTEMPTS}`, message);
          for (const e of research.entries) {
            if (e.id === id && e.el?.isConnected) renderResearchEntry(e);
          }
        })
        .finally(() => {
          research.pendingMeta.delete(id);
          research.workers--;
          if (retryDelay > 0 && research.collectionActive) {
            clearMetaRetry(id);
            const timer = setTimeout(() => {
              research.metaRetryTimers.delete(id);
              const target = [...research.entries].find(e => e.id === id && e.el?.isConnected);
              if (target) queueResearchMeta(target, false, !!target.meta || research.metaCache.has(id));
            }, retryDelay);
            research.metaRetryTimers.set(id, timer);
          }
          // pending解除後の状態（再取得待ち / 最終失敗）をカードにも反映する。
          for (const e of research.entries) {
            if (e.id === id && e.el?.isConnected && !e.meta) renderResearchEntry(e);
          }
          pumpResearchQueue();
          updateResearchStatus();
        });
      research.pendingMeta.set(id, p);
    }
  }

  function retryMissingResearchMeta() {
    if (research.holodexPaused) {
      const left = holodexCooldownRemainingMs();
      if (left) {
        toast(`Holodexは429制限中です。あと約${Math.ceil(left / 60_000)}分後に再試行してください`);
        return 0;
      }
      research.holodexPaused = false;
      research.holodexCooldownUntil = 0;
    }
    let count = 0;
    for (const e of currentResearchEntries()) {
      if (e.meta || research.metaCache.has(e.id)) continue;
      queueResearchMeta(e, true);
      count++;
    }
    return count;
  }

  function makeResearchPill(text, cls = '') {
    const el = document.createElement('span');
    el.className = `npf-r-pill${cls ? ' ' + cls : ''}`;
    el.textContent = text;
    return el;
  }

  function openResearchSearch(query) {
    const q = String(query || '').trim();
    if (!q) return;
    openUrl(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`);
  }

  function titleDetectedPeople(title, meta, wikiInfo = null) {
    const t = normalizeResearchText(title).replace(/\s/g, '');
    const pool = [...researchMentionList(meta)];
    for (const name of (wikiInfo?.collaborators || [])) pool.push({ id: '', name });
    for (const f of state.favorites) pool.push({ id: f.id, name: f.name || '' });
    const seen = new Set();
    const out = [];
    for (const p of pool) {
      const name = String(p.name || '').trim();
      if (!name) continue;
      const key = normalizeResearchText(name).replace(/\s/g, '');
      if (key.length < 2 || !t.includes(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
    return out;
  }

  async function loadTournamentPovs(entry, holder, button) {
    if (!entry?.meta) {
      toast('大会視点一覧にはHolodexの動画情報が必要です');
      return;
    }
    if (!state.apiKey) {
      toast('Holodex APIキーが未設定です');
      return;
    }
    if (holder.dataset.loaded === '1') {
      holder.hidden = !holder.hidden;
      return;
    }
    const old = button.textContent;
    button.disabled = true;
    button.textContent = '取得中…';
    try {
      const candidates = await fetchCandidates(entry.meta);
      const matches = buildMatches(entry.meta, candidates, null)
        .filter(m => m.related && (m.event || m.directMention || (m.reasons || []).some(r => /共通タグ|参加者情報/.test(r))));
      const byChannel = new Map();
      for (const m of matches) {
        const cid = channelId(m.v) || m.v.id;
        if (!byChannel.has(cid)) byChannel.set(cid, m);
      }
      const list = [...byChannel.values()].slice(0, 24);
      holder.replaceChildren();
      if (!list.length) {
        holder.appendChild(makeResearchPill('対応する別視点は見つかりませんでした'));
      } else {
        for (const m of list) {
          const a = document.createElement('a');
          a.className = 'npf-r-pill';
          a.textContent = `▶ ${channelName(m.v)}`;
          const exactSecond=correctedCandidateOffset(entry.meta, m);
          a.target = '_blank';
          a.rel = 'noopener';
          bindYoutubePovTimeLink(a,m.v.id,exactSecond);
          holder.appendChild(a);
        }
      }
      holder.dataset.loaded = '1';
      holder.hidden = false;
    } catch (err) {
      toast(err?.message || '各視点の取得に失敗しました');
    } finally {
      button.disabled = false;
      button.textContent = old;
    }
  }

  function renderResearchEntry(entry, fromWiki = false) {
    if (!entry?.el?.isConnected) return;
    const meta = entry.meta || research.metaCache.get(entry.id) || null;
    if (meta) entry.meta = meta;
    entry.title = (researchTitleElement(entry.el)?.getAttribute('title') || researchTitleElement(entry.el)?.textContent || entry.title || '').trim();
    const domChannelNow = (entry.el.querySelector('ytd-channel-name a, #channel-name a, .ytm-badge-and-byline-item-byline, .byline, .yt-lockup-metadata-view-model__byline')?.textContent || entry.domChannel || '').trim();
    if (domChannelNow) entry.domChannel = domChannelNow;
    entry.channel = meta ? channelName(meta) : (entry.domChannel || entry.channel || '').trim();
    entry.game = researchGameFromText(entry.title, meta?.topic_id || '');
    entry.date = researchDate(meta);
    entry.durationSec = researchDurationSeconds(meta);
    entry.mentions = researchMentionList(meta);

    const wiki = entry.wikiInfo || null;
    const wikiPeople = [...(wiki?.collaborators || [])]
      .map(collaboratorDisplayName).filter(Boolean);
    const categoryTitle = [entry.title, meta?.title, wiki?.wikiTitle].filter(Boolean).join(' ');
    const baseCategories = researchCategories(categoryTitle, meta, entry.game);
    entry.categories = [...baseCategories];
    if ((wikiPeople.length || wiki?.hasCollabNote) && !entry.categories.includes('コラボ')) entry.categories.push('コラボ');
    if (entry.categories.includes('コラボ')) entry.categories = entry.categories.filter(x => x !== 'ソロゲー');

    // コラボ相手はWikiを正とする。Wikiに人物情報がある動画では、
    // Holodexのチャンネル表示名/mentionsを混ぜず、Wikiの人物名へ寄せる。
    // Wikiにコラボ相手記載がない場合だけHolodexをフォールバックとして使う。
    const wikiAuthoritative = entry.wikiChecked || !!entry.wikiInfo;
    entry.collaborators = wikiAuthoritative
      ? [...new Map(wikiPeople.map(name => [normalizeCollaboratorName(name), collaboratorDisplayName(name)]))
          .values()].filter(Boolean)
      : [...new Map(entry.mentions
          .map(m => collaboratorDisplayName(m?.name || ''))
          .filter(Boolean)
          .map(name => [normalizeCollaboratorName(name), name]))
          .values()];
    entry.collabCount = entry.collaborators.length
      ? entry.collaborators.length + 1
      : (entry.categories.includes('コラボ') ? null : 1);
    entry.url = youtubeUrl(entry.id);

    // The desktop badge row is mounted on the OUTER rich-item, which can be
    // outside entry.el (e.g. when entry.el is a nested yt-lockup-view-model).
    // Search the actual mount as well as the inner card and remove leftovers
    // from older renders; repeated scans must never create another row.
    const mount = researchMount(entry.el, researchTitleElement(entry.el));
    if (!mount) return;
    const bars = [...new Set([
      ...mount.querySelectorAll(':scope > .npf-research-meta'),
      ...entry.el.querySelectorAll('.npf-research-meta'),
    ])];
    let bar = bars.find(node => node.parentElement === mount) || bars[0];
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'npf-research-meta';
    }
    for (const duplicate of bars) if (duplicate !== bar) duplicate.remove();
    if (bar.parentElement !== mount) mount.appendChild(bar);
    bar.replaceChildren();

    if (!meta && state.apiKey) {
      const failure = research.metaFailures.get(entry.id);
      const attempt = research.metaAttempts.get(entry.id) || 0;
      const pending = research.pendingMeta.has(entry.id) || research.queuedIds.has(entry.id);
      const retryWaiting = research.metaRetryTimers.has(entry.id);
      const cooldownSec = Math.ceil(holodexCooldownRemainingMs() / 1000);
      let text = '';
      if (research.holodexPaused && !meta) text = cooldownSec > 0
        ? `⏸ Holodex 429停止 約${cooldownSec}秒` : '⏸ Holodex 429停止・手動再試行';
      else if (pending) text = `⏳ Holodex取得中${attempt ? ` ${attempt}/${META_MAX_ATTEMPTS}` : ''}`;
      else if (retryWaiting) text = `↻ Holodex再取得待ち ${Math.min(attempt + 1, META_MAX_ATTEMPTS)}/${META_MAX_ATTEMPTS}`;
      else if (failure) text = `⚠ Holodex取得失敗 ${attempt}/${META_MAX_ATTEMPTS}`;
      if (text) {
        const p = makeResearchPill(text, 'npf-r-meta-status');
        p.title = research.holodexPaused ? 'Holodexの429を検知したため自動取得を停止しました。待機後に「再解析・再取得」を押してください。' : (failure?.message || 'Holodexから動画メタ情報を取得中です');
        bar.appendChild(p);
      }
    }

    if (entry.date) bar.appendChild(makeResearchPill(`📅 ${entry.date}`));
    const dur = researchDurationLabel(entry.durationSec);
    if (dur) bar.appendChild(makeResearchPill(`⏱ ${dur}`));

    if (entry.game) {
      const gameBtn = document.createElement('button');
      gameBtn.type = 'button';
      gameBtn.className = 'npf-r-pill';
      gameBtn.textContent = `🎮 ${entry.game}`;
      gameBtn.title = '同じゲームのにじさんじアーカイブを横断検索';
      gameBtn.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        openResearchSearch(`にじさんじ ${entry.game}`);
      });
      bar.appendChild(gameBtn);
    }

    if (entry.collabCount && entry.collabCount > 1) {
      const sourceLabel = wikiAuthoritative ? '（Wiki）' : '（Holodex仮）';
      const p = makeResearchPill(`👥 ${entry.collabCount}人${sourceLabel}`);
      p.title = wikiAuthoritative
        ? '非公式Wikiの記載を正として人物名を表示（配信者本人を含む）'
        : 'Wiki未照合のため一時的にHolodex参加者情報を表示（Wiki照合後に置換）';
      bar.appendChild(p);
    }

    for (const cat of entry.categories) bar.appendChild(makeResearchPill(cat, `npf-r-cat-${cat}`));

    if (entry.collaborators?.length) {
      const wikiKeys = new Set(wikiPeople.map(normalizeCollaboratorName).filter(Boolean));
      for (const rawPerson of entry.collaborators) {
        const person = collaboratorDisplayName(rawPerson);
        if (!person) continue;
        const personKey = normalizeCollaboratorName(person);
        const fromWikiPerson = wikiKeys.has(personKey);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `npf-r-pill npf-r-collab-person${fromWikiPerson ? ' npf-r-wiki' : ''}`;
        const joinedAtKey = Object.keys(wiki?.collaboratorJoinTimes || {})
          .find(key => normalizeCollaboratorName(key) === personKey);
        const joinedAt = joinedAtKey ? wiki.collaboratorJoinTimes[joinedAtKey] : '';
        b.textContent = `🤝 ${person}${joinedAt ? ` (${joinedAt}〜)` : ''}`;
        b.dataset.collaborator = person;
        b.title = `${person}：絞り込み → 除外 → 解除`;
        b.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          cycleResearchCollaborator(person, entry);
        });
        bar.appendChild(b);
      }
    }
    if (wiki?.notes?.length) {
      const joined = wiki.notes.join(' / ');
      const short = joined.length > 110 ? `${joined.slice(0, 107)}…` : joined;
      const note = makeResearchPill(`📝 ${short}`, 'npf-r-wiki npf-r-wiki-note');
      note.title = joined;
      bar.appendChild(note);
    }
    if (wiki?.sourceUrl) {
      const a = document.createElement('a');
      a.className = 'npf-r-pill npf-r-wiki';
      a.textContent = 'Wiki ✓';
      a.href = wiki.sourceUrl;
      a.target = '_blank'; a.rel = 'noopener';
      a.title = wikiPeople.length
        ? `にじさんじ非公式Wiki照合済み・コラボ相手 ${wikiPeople.length}名取得${wiki?.parsedFromSource ? '（ソース解析）' : ''}`
        : `にじさんじ非公式Wiki照合済み（コラボ相手未取得）${wiki?.parsedFromSource ? '・ソース解析済み' : ''}`;
      bar.appendChild(a);
    }

    const context = detectedEvents(entry.title)[0] || entry.game || '';
    for (const p of titleDetectedPeople(entry.title, meta, wiki)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'npf-r-pill npf-r-person';
      b.textContent = `🔎 ${p.name}視点`;
      b.title = `${p.name} の同配信・同ゲーム視点を検索`;
      b.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        openResearchSearch(`${p.name}${context ? ' ' + context : ''}`);
      });
      bar.appendChild(b);
    }

    if (isTournamentTitle(entry.title) && meta) {
      const povBtn = document.createElement('button');
      povBtn.type = 'button';
      povBtn.className = 'npf-r-pill';
      povBtn.textContent = '🎯 各視点';
      povBtn.title = '同じ大会・イベントの各視点リンク一覧を生成';
      const holder = document.createElement('div');
      holder.className = 'npf-r-event-links';
      holder.hidden = true;
      povBtn.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        void loadTournamentPovs(entry, holder, povBtn);
      });
      bar.appendChild(povBtn);
      bar.appendChild(holder);
    }

    entry.el.dataset.npfResearchTags = entry.categories.join('|');
    applyResearchFilters();
    updateResearchStatus();
    if (meta && !entry.wikiChecked && !entry.wikiLoading && !fromWiki) queueResearchWiki(entry);
  }

  function bindResearchCard(card) {
    const info = researchCardVideo(card);
    if (!info) return;
    const id = info.id;
    const oldId = card.dataset.npfResearchVideoId || '';
    if (oldId && oldId !== id) {
      card.querySelectorAll('.npf-research-meta').forEach(n => n.remove());
      for (const e of [...research.entries]) if (e.el === card) research.entries.delete(e);
    }
    if (card.dataset.npfResearchVideoId === id) {
      const existing = [...research.entries].find(e => e.el === card && e.id === id);
      if (existing && !card.querySelector('.npf-research-meta')) renderResearchEntry(existing);
      return;
    }
    card.dataset.npfResearchVideoId = id;
    const titleEl = researchTitleElement(card);
    const mobileChannel = card.querySelector('.ytm-badge-and-byline-item-byline, .byline, .yt-lockup-metadata-view-model__byline')?.textContent || '';
    const entry = {
      id,
      el: card,
      title: (titleEl?.getAttribute('title') || titleEl?.textContent || '').trim(),
      channel: (card.querySelector('ytd-channel-name a, #channel-name a')?.textContent || mobileChannel).trim(),
      domChannel: (card.querySelector('ytd-channel-name a, #channel-name a')?.textContent || mobileChannel).trim(),
      meta: research.metaCache.get(id) || null,
      game: '', categories: [], date: '', durationSec: null, collabCount: null, url: youtubeUrl(id), mentions: [],
      collaborators: [], wikiInfo: null, wikiSourceUrl: '', wikiFetchedAt: 0, wikiChecked: false, wikiLoading: false, wikiError: '', wikiSkipReason: '',
    };
    research.entries.add(entry);
    renderResearchEntry(entry);
    if (nrhDbEnabled() && !research.dbLookupPending.has(id)) {
      research.dbLookupPending.add(id);
      void nrhHydrateEntryFromDb(entry).then(result => {
        if (!result?.fresh) queueResearchMeta(entry, false, !!result?.found);
      }).finally(() => research.dbLookupPending.delete(id));
    } else {
      queueResearchMeta(entry);
    }
  }

  function scanYoutubeResearchCards() {
    if (!isYoutubeResearchPage()) return;
    const cards = $$('ytd-video-renderer, ytd-grid-video-renderer, ytd-rich-item-renderer, ytm-video-with-context-renderer, ytm-rich-item-renderer, ytm-compact-video-renderer, ytm-video-renderer, yt-lockup-view-model');
    for (const card of cards) bindResearchCard(card);
    for (const e of [...research.entries]) if (!e.el?.isConnected) research.entries.delete(e);
    applyResearchFilters();
    updateResearchStatus();
  }

  function scheduleResearchScan(delay = 120) {
    clearTimeout(research.scanTimer);
    research.scanTimer = setTimeout(scanYoutubeResearchCards, delay);
  }

  function updateResearchCollectionControls() {
    const button = $('#npf-r-collection-toggle');
    if (!button) return;
    if (isMobileYoutubeUi()) mobileResearchPageHint();
    button.textContent = research.collectionActive ? '⏸ 取得を停止' : '▶ この一覧の取得を開始';
    button.setAttribute('aria-pressed', String(research.collectionActive));
    button.title = research.collectionActive
      ? '未着手のHolodex/Wiki取得を停止します。すでに通信中の1件は終了する場合があります。'
      : 'この一覧をHolodexで取得し、コラボ相手は非公式Wikiに記載があればWikiを優先します。Wikiにない場合だけHolodexを使います。';
    const auto = $('#npf-r-auto-channel-toggle');
    if (auto) {
      const key = researchChannelKey();
      auto.style.display = key ? 'block' : 'none';
      auto.textContent = research.autoChannelKeys.has(key)
        ? '☑ このチャンネルの自動取得 ON（全端末共通）'
        : '□ このチャンネルの自動取得 OFF（初期設定）';
    }
    const hint = $('#npf-r-collection-hint');
    if (hint) hint.textContent = research.collectionActive
      ? '取得中：新規・期限切れアーカイブを更新し、Holodex取得後にWikiも照合。コラボ相手はWiki人物名を正とします。'
      : (isYoutubeArchiveChannelPage()
        ? (research.autoChannelKeys.has(researchChannelKey())
          ? '自動取得ON：このチャンネルだけ、新規アーカイブと期限切れデータを差分更新します。設定はNiji Cloudで全端末共有。'
          : '自動取得OFF：初期設定です。お気に入り等、取得したいライバーだけONにしてください。設定は全端末で共有されます。')
        : '検索結果ページは手動モード：保存済みDBは表示し、必要なときだけ取得を開始します。');
  }

  function stopResearchCollection() {
    research.collectionActive = false;
    // 未着手の通信のみ止める。実行中のリクエストと既存のDBは触らない。
    research.queue.length = 0;
    research.queuedIds.clear();
    if (research.holodexPumpTimer) clearTimeout(research.holodexPumpTimer);
    research.holodexPumpTimer = null;
    for (const timer of research.metaRetryTimers.values()) clearTimeout(timer);
    research.metaRetryTimers.clear();
    const keep = [];
    for (const job of research.wikiQueue) {
      if (!job.autoResearch) { keep.push(job); continue; }
      research.wikiQueued.delete(job.key);
      research.wikiPending.delete(job.key);
      job.resolve(wikiUnavailableDataset(job.channel, job.year, '手動停止'));
    }
    research.wikiQueue = keep;
    updateResearchCollectionControls();
    updateResearchStatus();
  }

  // Refresh cards already on-screen when the source Wiki's 12-hour cache
  // expires. Only while active collection is enabled and tab is visible.
  // Bounded scans and per-(channel,year) request dedupe respect Wiki's 429.
  function refreshVisibleResearchWiki() {
    if (!isYoutubeResearchPage() || !research.collectionActive ||
        wikiRequestsPaused || document.hidden) return 0;
    const entries=currentResearchEntries().filter(e=>e.meta && !e.wikiLoading &&
      !e.wikiError && wikiLikelyNijisanji(e,e.meta));
    let queued=0;
    for(const entry of entries){
      if(queued>=12)break;
      if(!wikiEntryNeedsRefresh(entry))continue;
      if(!wikiChannelNameForEntry(entry,entry.meta))continue;
      queueResearchWiki(entry);
      queued++;
    }
    return queued;
  }

  function startResearchCollection() {
    if (!isYoutubeResearchPage()) return;
    research.collectionActive = true;
    updateResearchCollectionControls();
    scanYoutubeResearchCards();
    // 開いている間にDBから読み込んだ動画も、開始後に未取得分だけ調べる。
    for (const entry of currentResearchEntries()) {
      if (wikiEntryNeedsRefresh(entry) && !entry.wikiLoading && !entry.wikiError) queueResearchWiki(entry);
      if (!state.apiKey || research.dbLookupPending.has(entry.id)) continue;
      if (!nrhDbEnabled()) {
        if (!entry.meta) queueResearchMeta(entry);
        continue;
      }
      void nrhDbGet('videos', entry.id).then(rec => {
        if (!research.collectionActive || !entry.el?.isConnected) return;
        if (!nrhVideoRecordFresh(rec)) queueResearchMeta(entry, false, !!rec?.meta);
      }).catch(err => {
        // Private-browsing / WebKit IDB failures must not block manual research.
        console.debug('[NRH][manual start DB]', entry.id, err?.message || err);
        if (research.collectionActive && entry.el?.isConnected) queueResearchMeta(entry, false, !!entry.meta);
      });
    }
    refreshVisibleResearchWiki();
    updateResearchStatus();
  }

  function currentResearchEntries() {
    return [...research.entries].filter(e => e.el?.isConnected && e.id);
  }

  function wikiDiscoverAvailableYears(html = '') {
    const current = new Date().getFullYear();
    const years = new Set();
    const raw = String(html || '');
    const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(raw))) {
      const href = wikiDecodeEntities(m[1]);
      const text = wikiHtmlToText(m[2]);
      let decoded = href;
      try { decoded = decodeURIComponent(href); } catch {}
      const hay = `${text} ${decoded}`;
      for (const ym of hay.matchAll(/20\d{2}/g)) {
        const y = Number(ym[0]);
        if (y >= 2017 && y <= current + 1) years.add(y);
      }
    }
    // 年ナビが特殊なページでも、本文内の「2024年」等を救済。
    if (years.size < 2) {
      const plain = wikiHtmlToText(raw);
      for (const ym of plain.matchAll(/20\d{2}年?/g)) {
        const y = Number(ym[0].slice(0, 4));
        if (y >= 2017 && y <= current + 1) years.add(y);
      }
    }
    years.add(current);
    return [...years].sort((a, b) => b - a).slice(0, 10);
  }

  function primaryResearchChannel(entry = null) {
    if (entry) {
      const c = wikiChannelNameForEntry(entry, entry.meta);
      if (c) return c;
    }
    for (const e of currentResearchEntries()) {
      const c = wikiChannelNameForEntry(e, e.meta);
      if (c) return c;
    }
    return '';
  }

  // 分類の3状態: 未選択 → 含む（複数はOR）→ 除外 → 未選択。
  // 除外が優先されるため「FPS」かつ「コラボ」の動画もFPS除外中は非表示。
  function researchCategoryPassesFilters(categories = []) {
    const tags = categories || [];
    if (research.excludedTags.size && [...research.excludedTags].some(t => tags.includes(t))) return false;
    return !research.activeTags.size || [...research.activeTags].some(t => tags.includes(t));
  }

  function refreshResearchCategoryButton(button) {
    const tag = button.dataset.tag;
    const included = research.activeTags.has(tag);
    const excluded = research.excludedTags.has(tag);
    button.classList.toggle('active', included);
    button.classList.toggle('excluded', excluded);
    button.dataset.state = included ? 'include' : excluded ? 'exclude' : 'off';
    button.textContent = excluded ? `− ${tag}` : included ? `✓ ${tag}` : tag;
    button.setAttribute('aria-label', `${tag}：${included ? '絞り込み中。もう一度押すと除外' : excluded ? '除外中。もう一度押すと解除' : '未選択。押すと絞り込み'}`);
    button.setAttribute('aria-pressed', included || excluded ? 'true' : 'false');
    // Macaque can ignore GM.addStyle on mobile: update the three-state color inline.
    if (isMobileYoutubeUi()) {
      button.style.setProperty('background', excluded ? '#803746' : included ? '#5147a6' : '#303b53', 'important');
      button.style.setProperty('color', '#fff', 'important');
    }
  }

  function cycleResearchCategory(tag) {
    if (research.activeTags.has(tag)) {
      research.activeTags.delete(tag);
      research.excludedTags.add(tag);
    } else if (research.excludedTags.has(tag)) {
      research.excludedTags.delete(tag);
    } else {
      research.activeTags.add(tag);
    }
  }

  function collaboratorHistoryRowPassesFilters(row) {
    const includes = splitResearchWords(research.includeText);
    const excludes = splitResearchWords(research.excludeText);
    const hay = normalizeResearchText(`${row.title || ''} ${row.game || ''} ${(row.categories || []).join(' ')} ${(row.collaborators || []).join(' ')} ${(row.notes || []).join(' ')}`);
    const tagOk = researchCategoryPassesFilters(row.categories);
    const includeOk = !includes.length || includes.every(w => hay.includes(w));
    const excludeOk = !excludes.length || !excludes.some(w => hay.includes(w));
    const people = new Set((row.collaborators || []).map(normalizeCollaboratorName).filter(Boolean));
    const excludedPerson = [...research.collaboratorExcluded.keys()].some(key => people.has(key));
    const live = currentResearchEntries().find(entry => entry.id === row.id);
    const groups = researchCollaboratorOrgGroups(live || row);
    // The history loader already selects the focused collaborator; some wiki rows
    // list only the OTHER guests, so do not re-test individual names here.
    return tagOk && includeOk && excludeOk && !excludedPerson && researchGroupFilterPass(groups);
  }

  function renderResearchCollaboratorHistory() {
    renderResearchCollaboratorHistoryMain();
    const box = $('#npf-r-collab-history');
    if (!box) return;
    const person = String(research.collaboratorFilter || '').trim();
    if (!person) {
      box.classList.remove('show');
      box.replaceChildren();
      return;
    }
    box.classList.add('show');
    box.replaceChildren();

    const head = document.createElement('div');
    head.className = 'npf-r-history-head';
    const title = document.createElement('div');
    title.className = 'npf-r-history-title';
    title.textContent = `📚 ${research.collaboratorChannel || 'このチャンネル'} × ${person}　全期間`;
    head.appendChild(title);
    box.appendChild(head);

    const status = document.createElement('div');
    status.className = 'npf-r-history-status';
    const rows = (research.collabHistoryRows || []).filter(collaboratorHistoryRowPassesFilters);
    const total = (research.collabHistoryRows || []).length;
    const yearLabel = research.collabHistoryYears.length
      ? `${Math.min(...research.collabHistoryYears)}–${Math.max(...research.collabHistoryYears)}`
      : '';
    const sourceBits = [];
    if (research.collabHistoryHolodexCount) sourceBits.push(`Holodex ${research.collabHistoryHolodexCount}件`);
    if (research.collabHistoryWikiCount) sourceBits.push(`Wiki一致 ${research.collabHistoryWikiCount}件`);
    if (research.collabHistoryResolveNote && !sourceBits.length) sourceBits.push(research.collabHistoryResolveNote);
    if (research.collabHistoryLoading) {
      status.textContent = `全期間を検索中… 現在 ${total}件${yearLabel ? `（Wiki確認 ${yearLabel}）` : ''}${sourceBits.length ? ` ／ ${sourceBits.join('・')}` : ''}`;
    } else {
      status.textContent = total
        ? `全期間 ${total}件取得${rows.length !== total ? ` ／ 現在の条件では ${rows.length}件` : ''}${sourceBits.length ? ` ／ ${sourceBits.join('・')}` : ''}`
        : `${person} とのコラボは取得できませんでした${research.collabHistoryResolveNote ? `（${research.collabHistoryResolveNote}）` : ''}`;
    }
    box.appendChild(status);

    if (!rows.length) return;
    const list = document.createElement('div');
    list.className = 'npf-r-history-list';
    for (const row of rows) {
      const a = document.createElement('a');
      a.className = 'npf-r-history-row';
      a.href = youtubeUrl(row.id);
      a.target = '_blank'; a.rel = 'noopener';

      const d = document.createElement('div');
      d.className = 'npf-r-history-date';
      d.textContent = row.dateLabel || String(row.year || '');
      const n = document.createElement('div');
      n.className = 'npf-r-history-name';
      n.textContent = row.title || row.id;
      a.append(d, n);

      const others = (row.collaborators || []).filter(x => normalizeCollaboratorName(x) !== normalizeCollaboratorName(person));
      const meta = document.createElement('div');
      meta.className = 'npf-r-history-meta';
      const bits = [];
      if (row.game) bits.push(`🎮 ${row.game}`);
      if (others.length) bits.push(`他：${others.slice(0, 6).join('・')}${others.length > 6 ? '…' : ''}`);
      if (bits.length) meta.textContent = bits.join(' ／ ');
      if (meta.textContent) a.appendChild(meta);
      list.appendChild(a);
    }
    box.appendChild(list);

    const actions = document.createElement('div');
    actions.className = 'npf-r-history-actions';
    const copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'npf-r-btn'; copy.textContent = '📋 全期間をCSVコピー';
    copy.addEventListener('click', async () => {
      const header = ['年','日付','タイトル','ゲーム','コラボ相手','URL','動画ID','Wiki URL'];
      const lines = [header.map(csvEscape).join(',')];
      for (const r of rows) {
        lines.push([
          r.year || '', r.dateLabel || '', r.title || '', r.game || '', (r.collaborators || []).join(' / '),
          youtubeUrl(r.id), r.id, r.sourceUrl || ''
        ].map(csvEscape).join(','));
      }
      const ok = await copyText(lines.join('\r\n'));
      toast(ok ? `📋 全期間 ${rows.length}件をCSV形式でコピーしました` : 'CSVコピーに失敗しました');
    });
    actions.appendChild(copy);
    box.appendChild(actions);
  }

  function wikiHistoryCacheKey(channel, year) {
    return `history::${wikiSanitizeChannelName(channel)}::${year}`;
  }

  async function requestWikiHistoryYearDataset(channel, year, force = false) {
    const clean = wikiSanitizeChannelName(channel);
    const key = wikiHistoryCacheKey(clean, year);
    const historic = state.wikiCache?.[key];
    const standard = getCachedWikiDataset(clean, year, force);
    // 既に動画一覧で取得した年別セットを全期間検索でも共有する。
    // 「全期間」ボタンを押すたびに年別Wikiの同じHTMLを読み直さない。
    if (!force && standard?.fetchOk) {
      return {
        ...standard,
        entries: wikiMergeEntries(standard.entries || {}, historic?.entries || {}),
        method: 'ローカルDB（年別Wiki共有）',
      };
    }
    if (!force && historic?.entries && Object.keys(historic.entries).length) {
      return { ...historic, fetchOk: true, method: 'ローカルDB（旧全期間キャッシュ）' };
    }
    // 未取得年のみ通常の年別取得キューで取得。429失敗済みはネットへ再試行しない。
    return await requestWikiDataset(clean, year, force);
  }

  function historyProbeYears(discovered = []) {
    const current = new Date().getFullYear();
    // 2017年までを上限10年で探索。メインの動画一覧が「今年」しかリンクしていなくても過去年を落とさない。
    const floor = Math.max(2017, current - 9);
    const probe = Array.from({ length: current - floor + 1 }, (_, i) => current - i);
    return [...new Set([...(discovered || []), ...probe])]
      .filter(y => Number.isFinite(Number(y)) && Number(y) >= floor && Number(y) <= current)
      .map(Number)
      .sort((a, b) => b - a);
  }

  function syncLoadedCardsFromHistory(rowsMap) {
    if (!rowsMap || typeof rowsMap.get !== 'function') return;
    for (const e of currentResearchEntries()) {
      const row = rowsMap.get(e.id);
      if (!row) continue;
      const prev = e.wikiInfo || {};
      const collaborators = [...new Set([...(prev.collaborators || []), ...(row.collaborators || [])])];
      e.wikiInfo = {
        ...prev,
        videoId: e.id,
        collaborators,
        hasCollabNote: !!(prev.hasCollabNote || collaborators.length),
        notes: [...new Set([...(prev.notes || []), ...(row.notes || [])])],
        sourceUrl: prev.sourceUrl || row.sourceUrl || '',
        parsedFromHistory: true,
      };
      e.wikiChecked = true;
      void nrhDbSaveWikiInfo(e.id, e.wikiInfo, e.wikiInfo?.sourceUrl || '').catch(() => {});
      if (e.el?.isConnected) renderResearchEntry(e, true);
    }
  }


  function primaryResearchChannelId() {
    const targetName = normalizeCollaboratorName(research.collaboratorChannel || '');
    const counts = new Map();
    for (const e of currentResearchEntries()) {
      const id = e?.meta?.channel?.id || e?.meta?.channel_id || '';
      if (!id) continue;
      const name = e?.meta?.channel?.name || e?.channel || e?.domChannel || '';
      const key = normalizeCollaboratorName(name);
      const score = (counts.get(id)?.score || 0) + 1 + (targetName && key === targetName ? 1000 : 0);
      counts.set(id, { id, name, score });
    }
    const best = [...counts.values()].sort((a,b) => b.score - a.score)[0];
    return best?.id || '';
  }

  async function resolveCollaboratorChannelId(person = '') {
    const key = normalizeCollaboratorName(person);
    if (!key) return '';
    if (research.channelResolveCache?.has(key)) return research.channelResolveCache.get(key) || '';
    if (nrhDbEnabled()) {
      try {
        const cachedChannel = await nrhDbGetByIndex('channels', 'normalizedName', key);
        if (cachedChannel?.id) {
          research.channelResolveCache.set(key, cachedChannel.id);
          return cachedChannel.id;
        }
      } catch {}
    }

    // まず現在読み込み済みのHolodex mentionsから探す。通常はこれで解決できる。
    for (const e of currentResearchEntries()) {
      for (const m of (e.mentions || [])) {
        if (m?.id && normalizeCollaboratorName(m.name || '') === key) {
          research.channelResolveCache.set(key, m.id);
          void nrhDbSaveChannel(m).catch(() => {});
          return m.id;
        }
      }
      for (const m of (e.meta?.mentions || [])) {
        const id = m?.id || m?.channel?.id || '';
        const name = m?.name || m?.english_name || m?.channel?.name || '';
        if (id && normalizeCollaboratorName(name) === key) {
          research.channelResolveCache.set(key, id);
          void nrhDbSaveChannel(m?.channel || m).catch(() => {});
          return id;
        }
      }
    }

    for (const f of (state.favorites || [])) {
      if (f?.id && normalizeCollaboratorName(f.name || '') === key) {
        research.channelResolveCache.set(key, f.id);
        return f.id;
      }
    }

    // 画面上でIDが分からない場合はHolodexのにじさんじチャンネル一覧から名前一致を探す。
    if (state.apiKey) {
      for (let offset = 0, page = 0; page < 12; page++, offset += 50) {
        let arr = [];
        try {
          arr = await apiGet(`/channels?type=vtuber&org=Nijisanji&limit=50&offset=${offset}`);
        } catch {
          break;
        }
        if (!Array.isArray(arr) || !arr.length) break;
        for (const c of arr) {
          if (c?.id) void nrhDbSaveChannel(c).catch(() => {});
          const candidates = [c?.name, c?.english_name].filter(Boolean);
          if (c?.id && candidates.some(n => normalizeCollaboratorName(n) === key)) {
            research.channelResolveCache.set(key, c.id);
            return c.id;
          }
        }
        if (arr.length < 50) break;
      }
    }

    research.channelResolveCache.set(key, '');
    return '';
  }

  function historyDateFromVideo(v) {
    const d = startOf(v) || (v?.available_at ? new Date(v.available_at) : null) || (v?.published_at ? new Date(v.published_at) : null);
    if (!d || Number.isNaN(d.getTime())) return { year: 0, label: '' };
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return { year: y, label: `${y}/${mo}/${da} ${hh}:${mm}` };
  }

  async function fetchHolodexPairHistory(primaryChannelId, collaboratorChannelId, person = '') {
    if (!state.apiKey || !primaryChannelId || !collaboratorChannelId) return [];
    const key = [primaryChannelId, collaboratorChannelId].sort().join('::');
    if (nrhDbEnabled()) {
      try {
        const cached = await nrhDbGet('pairs', key);
        if (Array.isArray(cached?.videos)) return cached.videos; // 保存済みペア結果の再検索は手動更新機能を作るまで行わない
      } catch {}
    }

    const out = [];
    const seen = new Set();
    for (let offset = 0, page = 0; page < 20; page++, offset += 50) {
      const res = await apiPost('/search/videoSearch', {
        sort: 'newest',
        target: ['stream'],
        vch: [primaryChannelId, collaboratorChannelId],
        paginated: true,
        offset,
        limit: 50,
      });
      const arr = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
      if (!arr.length) break;
      for (const v of arr) {
        if (!v?.id || seen.has(v.id)) continue;
        seen.add(v.id);
        out.push(v);
        void nrhDbSaveVideoMeta(v.id, v).catch(() => {});
      }
      const total = Number(res?.total || 0);
      if (arr.length < 50 || (total && out.length >= total)) break;
    }
    if (nrhDbEnabled()) {
      void nrhDbPut('pairs', {
        key,
        channelIds: [primaryChannelId, collaboratorChannelId],
        person,
        videos: out,
        videoIds: out.map(v => v.id).filter(Boolean),
        fetchedAt: Date.now(),
      }).then(() => updateResearchDbStatus()).catch(() => {});
    }
    return out;
  }

  function holodexVideoToHistoryRow(v, person = '') {
    const { year, label } = historyDateFromVideo(v);
    const game = researchGameFromText(v?.title || '', v?.topic_id || '');
    const categories = researchCategories(v?.title || '', v, game);
    if (!categories.includes('コラボ')) categories.push('コラボ');
    const mentions = researchMentionList(v).map(x => x.name).filter(Boolean);
    const collaborators = [...mentions];
    const collaboratorOrgGroups = [...researchCollaboratorOrgGroups({ meta:v, collaborators })];
    if (person && !collaborators.some(n => normalizeCollaboratorName(n) === normalizeCollaboratorName(person))) {
      collaborators.push(person);
    }
    return {
      id: v.id,
      year,
      dateLabel: label || String(year || ''),
      title: String(v.title || '').trim() || v.id,
      game,
      categories,
      collaborators, collaboratorOrgGroups,
      notes: [],
      sourceUrl: '',
      source: 'Holodex',
    };
  }

  function wikiProfileUrl(channel = '') {
    return `${WIKI_BASE}/${encodeURIComponent(wikiSanitizeChannelName(channel))}`;
  }

  async function loadResearchCollaboratorHistory(person, channel) {
    const token = ++research.collabHistoryToken;
    research.collabHistoryRows = [];
    research.collabHistoryYears = [];
    research.collabHistoryYearStats = {};
    research.collabHistoryHolodexCount = 0;
    research.collabHistoryWikiCount = 0;
    research.collabHistoryResolveNote = '';
    research.collabHistoryLoading = true;
    renderResearchCollaboratorHistory();

    const clean = wikiSanitizeChannelName(channel || '');
    if (!clean || !person) {
      research.collabHistoryLoading = false;
      renderResearchCollaboratorHistory();
      return;
    }

    const key = normalizeCollaboratorName(person);
    const byId = new Map();

    try {
      // まずHolodexの「2チャンネルをともに含む動画」検索を使う。
      // これはYouTubeが現在DOMに読み込んでいる件数に依存せず、過去のコラボを一括取得できる。
      if (state.apiKey) {
        try {
          const primaryId = primaryResearchChannelId();
          const collaboratorId = await resolveCollaboratorChannelId(person);
          if (token !== research.collabHistoryToken) return;

          if (primaryId && collaboratorId) {
            const videos = await fetchHolodexPairHistory(primaryId, collaboratorId, person);
            if (token !== research.collabHistoryToken) return;
            for (const v of videos) {
              const row = holodexVideoToHistoryRow(v, person);
              if (row?.id) byId.set(row.id, row);
            }
            research.collabHistoryHolodexCount = byId.size;
            research.collabHistoryResolveNote = `Holodexペア検索 ${byId.size}件`;
            research.collabHistoryRows = [...byId.values()];
            renderResearchCollaboratorHistory();
            applyResearchFilters();
          } else {
            research.collabHistoryResolveNote = 'Holodex上でチャンネルIDを解決できず、Wiki中心で検索';
          }
        } catch (err) {
          research.collabHistoryResolveNote = `Holodex全期間検索は失敗（${err?.message || '不明'}）。Wikiで継続`;
          console.debug('[NRH][Holodex pair history]', err?.message || err);
        }
      } else {
        research.collabHistoryResolveNote = 'APIキー未設定のためWiki中心で検索';
      }

      // ローカルDBと既存Wikiキャッシュから対象年を確定。ページ探索のためだけの通信を避ける。
      let discovered = [];
      for (const k of Object.keys(state.wikiCache || {})) {
        const match = k.match(/^(?:history::)?(.+)::(20\d{2})$/);
        if (match && wikiSanitizeChannelName(match[1]) === clean) discovered.push(Number(match[2]));
      }
      if (nrhDbEnabled()) {
        try {
          const primaryId = primaryResearchChannelId();
          for (const rec of await nrhDbGetAll('videos')) {
            if (primaryId && rec.channelId !== primaryId) continue;
            if (!primaryId && wikiSanitizeChannelName(rec.channelName || '') !== clean) continue;
            const dateValue = rec.availableAt || rec.meta?.available_at || rec.meta?.start_actual || '';
            const d = dateValue && new Date(dateValue);
            if (d && !Number.isNaN(d.getTime())) discovered.push(d.getFullYear());
          }
        } catch (err) { console.debug('[NRH][Wiki local year discovery]', err?.message || err); }
      }
      // 新しいチャンネルでDBが空の場合に限ってWikiの目次を取得する。
      if (!discovered.length && !wikiRequestsPaused) {
        for (const url of [wikiPageUrl(clean, []), wikiProfileUrl(clean)]) {
          try {
            const html = await wikiRequest(url);
            discovered.push(...wikiDiscoverAvailableYears(html));
            if (discovered.length) break;
          } catch (err) {
            console.debug('[NRH][Wiki year discovery]', url, err?.message || err);
            if (err?.status === 429) break;
          }
        }
      }

      // Holodexで取得できた最古年までをWiki補完対象に含める。
      const hYears = [...new Set([...byId.values()].map(r => Number(r.year || 0)).filter(Boolean))];
      if (hYears.length) {
        const minY = Math.min(...hYears);
        const maxY = Math.max(new Date().getFullYear(), ...hYears);
        for (let y = maxY; y >= minY; y--) discovered.push(y);
      }
      let years = [...new Set(discovered.map(Number).filter(y => y >= 2017 && y <= new Date().getFullYear()))].sort((a,b)=>b-a);
      if (!years.length) years = historyProbeYears([]);

      for (const requestedYear of years) {
        if (token !== research.collabHistoryToken) return;
        const ds = await requestWikiHistoryYearDataset(clean, requestedYear, false).catch(err => {
          console.debug('[NRH][Wiki all-years]', requestedYear, err?.message || err);
          return null;
        });
        if (token !== research.collabHistoryToken) return;

        const entries = ds?.entries || {};
        const entryCount = Object.keys(entries).length;
        let matchCount = 0;
        research.collabHistoryYears.push(requestedYear);

        for (const [id, info] of Object.entries(entries)) {
          if (!id || !info) continue;
          const people = [...(info.collaborators || [])];
          if (!people.some(n => normalizeCollaboratorName(n) === key)) continue;
          matchCount++;
          const year = Number(info.wikiYear || requestedYear || 0) || requestedYear;
          const md = String(info.wikiDate || '').match(/(\d{1,2})\/(\d{1,2})/);
          const dateLabel = md ? `${year}/${String(Number(md[1])).padStart(2,'0')}/${String(Number(md[2])).padStart(2,'0')}` : String(year || '');
          const title = String(info.wikiTitle || '').trim() || id;
          const game = researchGameFromText(title, '');
          const categories = researchCategories(title, null, game);
          if (!categories.includes('コラボ')) categories.push('コラボ');

          const wikiRow = {
            id, year, dateLabel, title, game, categories, collaborators: people,
            notes: [...(info.notes || [])], sourceUrl: info.sourceUrl || ds?.sourceUrl || '', source: 'Wiki'
          };
          void nrhDbMergeVideo(id, {
            title: wikiRow.title,
            wikiInfo: {
              videoId: id,
              collaborators: wikiRow.collaborators,
              notes: wikiRow.notes,
              sourceUrl: wikiRow.sourceUrl,
              wikiYear: year,
              wikiDate: info.wikiDate || '',
              hasCollabNote: !!wikiRow.collaborators.length,
            },
            wikiSourceUrl: wikiRow.sourceUrl,
            wikiFetchedAt: Date.now(),
          }).catch(() => {});
          const existing = byId.get(id);
          if (existing) {
            // Wikiが見つかった動画はコラボ相手をWiki人物名へ完全に寄せる。
            // Holodexのチャンネル表示名は候補探索にだけ使い、最終表示/DBには混ぜない。
            existing.collaborators = [...new Map(people
              .map(name => collaboratorDisplayName(name))
              .filter(Boolean)
              .map(name => [normalizeCollaboratorName(name), name])).values()];
            existing.notes = [...new Set([...(existing.notes || []), ...(wikiRow.notes || [])])];
            existing.sourceUrl ||= wikiRow.sourceUrl;
            existing.source = 'Wiki';
            existing.dateLabel ||= wikiRow.dateLabel;
            existing.year ||= wikiRow.year;
            existing.game ||= wikiRow.game;
          } else {
            wikiRow.collaborators = [...new Map(people
              .map(name => collaboratorDisplayName(name))
              .filter(Boolean)
              .map(name => [normalizeCollaboratorName(name), name])).values()];
            byId.set(id, wikiRow);
          }
        }

        research.collabHistoryWikiCount += matchCount;
        research.collabHistoryYearStats[requestedYear] = {
          entries: entryCount,
          matches: matchCount,
          method: ds?.method || 'none'
        };
        research.collabHistoryYears = [...new Set(research.collabHistoryYears)].sort((a,b)=>b-a);

        const dateScore = r => {
          const m = String(r.dateLabel || '').match(/(20\d{2})\/(\d{2})\/(\d{2})/);
          return m ? Number(`${m[1]}${m[2]}${m[3]}`) : Number(r.year || 0) * 10000;
        };
        research.collabHistoryRows = [...byId.values()].sort((a, b) => dateScore(b) - dateScore(a));
        syncLoadedCardsFromHistory(byId);
        applyResearchFilters();
        renderResearchCollaboratorHistory();
        updateResearchStatus();

        await new Promise(resolve => setTimeout(resolve, 220));
      }

      // 現在表示中カードの情報も最後に合流（Wiki更新待ちの直近案件などの救済）。
      for (const e of currentResearchEntries()) {
        if (!e?.id) continue;
        if (!(e.collaborators || []).some(n => normalizeCollaboratorName(n) === key)) continue;
        if (byId.has(e.id)) continue;
        const dm = String(e.date || '').match(/(20\d{2})\/(\d{2})\/(\d{2})/);
        const year = dm ? Number(dm[1]) : (wikiEntryYear(e, e.meta) || new Date().getFullYear());
        byId.set(e.id, {
          id: e.id, year, dateLabel: e.date || String(year), title: e.title || e.id,
          game: e.game || '', categories: [...(e.categories || ['コラボ'])], collaborators: [...(e.collaborators || [])],
          notes: [...(e.wikiInfo?.notes || [])], sourceUrl: e.wikiInfo?.sourceUrl || '', source: e.wikiInfo ? 'Wiki+Holodex' : 'Holodex'
        });
      }

      const dateScore = r => {
        const m = String(r.dateLabel || '').match(/(20\d{2})\/(\d{2})\/(\d{2})/);
        return m ? Number(`${m[1]}${m[2]}${m[3]}`) : Number(r.year || 0) * 10000;
      };
      research.collabHistoryRows = [...byId.values()].sort((a, b) => dateScore(b) - dateScore(a));
      syncLoadedCardsFromHistory(byId);
    } finally {
      if (token === research.collabHistoryToken) {
        research.collabHistoryLoading = false;
        renderResearchCollaboratorHistory();
        applyResearchFilters();
        updateResearchStatus();
      }
    }
  }

  function normalizeCollaboratorName(name = '') {
    let s = String(name || '').trim();
    // Holodex表記「伊波ライ / Inami Rai【にじさんじ】」とWiki表記「伊波ライ」を同一視する。
    s = s.replace(/[【\[][^】\]]*(?:にじさんじ|nijisanji)[^】\]]*[】\]]/gi, '');
    if (/[\/／]/.test(s)) s = s.split(/\s*[\/／]\s*/)[0];
    s = s.replace(/[（(](?:視点|主催|途中参加|途中離脱|vc|ボイチャ|通話|敬称略|不参加|なし|無し)[^）)]*[）)]/gi, '');
    return normalizeResearchText(s).replace(/[\s　]+/g, '');
  }

  function renderResearchCollaboratorHistoryMain() {
    // v0.8.xではWiki/Holodex由来の「擬似カード」をYouTube一覧の上にも複製していたが、
    // YouTube標準カードとの区別がつきにくいため廃止。全期間結果は右下の「🔎 調査」パネルへ一本化する。
    $('#npf-r-history-main')?.remove();
  }

  function collaboratorDisplayName(name = '') {
    let s = String(name || '').trim();
    // 所属・配信チャンネル装飾を落として「人物名」を表示する。
    s = s.replace(/[【\[][^】\]]*(?:にじさんじ|nijisanji|hololive|ホロライブ|vtuber)[^】\]]*[】\]]/gi, '').trim();
    if (/[\/／]/.test(s)) s = s.split(/\s*[\/／]\s*/)[0].trim();
    s = s
      .replace(/[（(](?:視点|主催|途中参加|途中離脱|vc|ボイチャ|通話|敬称略|不参加|なし|無し)[^）)]*[）)]/gi, '')
      .replace(/\s*(?:[-–—|｜]\s*)?(?:official\s*)?(?:youtube\s*)?(?:channel|ch\.?|チャンネル)\s*$/i, '')
      .replace(/\s*(?:公式|official)\s*$/i, '')
      .replace(/[\s　]+$/g, '')
      .trim();

    // Holodexしか使えない場合の最低限の人物名補正。
    // Wikiが取得できた動画ではそちらの日本語人物名が優先される。
    const aliasKey = normalizeResearchText(s).replace(/[\s　._-]+/g, '');
    const aliases = {
      kanae: '叶',
    };
    if (aliases[aliasKey]) return aliases[aliasKey];
    return s || String(name || '').trim();
  }

  function collectResearchCollaboratorSuggestions() {
    const map = new Map();
    const add = raw => {
      const display = collaboratorDisplayName(raw);
      const key = normalizeCollaboratorName(display);
      if (!display || !key) return;
      const cur = map.get(key) || { name: display, count: 0 };
      cur.count++;
      if (display.length < cur.name.length) cur.name = display;
      map.set(key, cur);
    };
    for (const e of currentResearchEntries()) {
      for (const name of (e.collaborators || [])) add(name);
      for (const name of (e.wikiInfo?.collaborators || [])) add(name);
    }
    for (const row of (research.collabHistoryRows || [])) {
      for (const name of (row.collaborators || [])) add(name);
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ja'));
  }

  // Three-state collaborator selectors: off -> include (OR) -> exclude -> off.
  // Exclusions are exact normalized names from collaborator metadata, never title text.
  function researchCollaboratorKeys(entry) {
    return new Set([...(entry.collaborators || []), ...(entry.wikiInfo?.collaborators || [])]
      .map(normalizeCollaboratorName).filter(Boolean));
  }

  // The official member roster on the Nijisanji fan wiki is the ONLY box-member
  // authority. Ordinary Wiki video pages and Holodex org labels are not a roster.
  const RESEARCH_COLLAB_GROUPS = { nijisanji:'にじさんじ', outside:'にじさんじ以外' };
  const RESEARCH_ROSTER_URL = `${WIKI_BASE}/公式ライバー`;
  const RESEARCH_ROSTER_CACHE_KEY = 'npf_current_nijisanji_roster_wiki_v1';
  const RESEARCH_ROSTER_TTL = 7 * 24 * 60 * 60 * 1000;
  const researchRoster = { names:new Set(), members:0, ready:false, loading:false,
    fetchedAt:0, error:'', promise:null };

  function researchRosterKey(name = '') {
    return normalizeCollaboratorName(name).normalize('NFKC');
  }

  function parseNijisanjiRosterHtml(html = '') {
    // Do not pass remote HTML into DOMParser/innerHTML. YouTube on iOS may
    // require TrustedHTML and forbid creation of third-party TT policies.
    // Only extract text from the public roster's headings and profile links.
    const names = new Set();
    const members = new Set();
    let section = '', current = false;
    const plain = value => wikiDecodeEntities(String(value || '')
      .replace(/<[^>]*>/g, '')).replace(/\u00a0/g, ' ').trim();
    const add = (value, canonical = false) => {
      const key = researchRosterKey(value);
      if (key && (canonical || key.length >= 2) && key.length <= 100) names.add(key);
    };
    const blocks = String(html || '').matchAll(/<(h2|h3|h4|ul)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi);
    for (const block of blocks) {
      const tag = block[1].toLowerCase();
      const markup = block[2];
      if (tag === 'h2') {
        const label = plain(markup);
        section = label.includes('にじさんじ公式ライバー') ? 'jp'
          : label.includes('海外公式ライバー') ? 'other' : '';
        current = false;
      } else if (tag === 'h3') {
        const label = plain(markup);
        if (['other', 'en', 'virtual'].includes(section))
          section = label.includes('NIJISANJI EN') ? 'en'
            : label.includes('VirtuaReal') ? 'virtual' : 'other';
        current = false;
      } else if (tag === 'h4') {
        const label = plain(markup);
        current = (section === 'jp' || section === 'en')
          && /^メンバー/.test(label) && !/^元メンバー/.test(label);
      } else if (tag === 'ul' && current) {
        for (const item of markup.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi)) {
          const li = item[1];
          let name = '';
          for (const a of li.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
            const hrefMatch = a[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
            const href = wikiDecodeEntities(hrefMatch?.[1] || hrefMatch?.[2] || '');
            if (href.startsWith('/nijisanji/') && !href.includes('::')) {
              name = plain(a[2]);
              break;
            }
          }
          const key = researchRosterKey(name);
          if (!key || members.has(key)) continue;
          members.add(key);
          add(name, true);
          const alias = plain(li).match(/[（(]([^）)]+)[）)]/);
          if (alias) for (const part of alias[1].split(/[\/／]/)) add(part.trim());
        }
      }
    }
    // A changed page layout must NOT mark every actual member as outside.
    if (members.size < 180 || members.size > 260
        || !names.has(researchRosterKey('小柳ロウ'))
        || !names.has(researchRosterKey('Elira Pendora')))
      throw new Error(`公式ライバー名簿の解析結果が不正（${members.size}名）`);
    return { names: [...names], members: members.size };
  }

  async function ensureResearchRoster() {
    if (researchRoster.ready && Date.now() - researchRoster.fetchedAt < RESEARCH_ROSTER_TTL)
      return true;
    if (researchRoster.promise) return researchRoster.promise;
    researchRoster.loading = true;
    researchRoster.error = '';
    updateResearchCollaboratorGroupButtons();
    researchRoster.promise = (async () => {
      const cached = await gmGet(RESEARCH_ROSTER_CACHE_KEY, null).catch(() => null);
      if (cached && Array.isArray(cached.names) && cached.names.length >= 180
          && Number(cached.members) >= 180 && Number(cached.members) <= 260) {
        researchRoster.names = new Set(cached.names);
        researchRoster.members = Number(cached.members);
        researchRoster.fetchedAt = Number(cached.fetchedAt || 0);
        researchRoster.ready = true;
      }
      if (researchRoster.ready && Date.now() - researchRoster.fetchedAt < RESEARCH_ROSTER_TTL)
        return true;
      try {
        // Only triggered by a user's first box/outsider filter selection.
        const html = await wikiRequest(RESEARCH_ROSTER_URL);
        const parsed = parseNijisanjiRosterHtml(html);
        researchRoster.names = new Set(parsed.names);
        researchRoster.members = parsed.members;
        researchRoster.fetchedAt = Date.now();
        researchRoster.ready = true;
        await gmSet(RESEARCH_ROSTER_CACHE_KEY, { ...parsed, fetchedAt:researchRoster.fetchedAt })
          .catch(err => console.debug('[NRH][roster save]', err?.message || err));
      } catch (err) {
        researchRoster.error = String(err?.message || err || 'Wiki名簿の取得に失敗しました');
        console.debug('[NRH][roster load]', researchRoster.error);
      }
      return researchRoster.ready;
    })().finally(() => {
      researchRoster.loading = false;
      researchRoster.promise = null;
      updateResearchCollaboratorGroupButtons();
      applyResearchFilters();
    });
    return researchRoster.promise;
  }

  function researchCollaboratorOrgGroups(entry) {
    const groups = new Set();
    // When the roster is unavailable, NEITHER group can be inferred safely.
    if (!researchRoster.ready || !entry) return groups;
    const names = new Set([
      ...(entry.collaborators || []), ...(entry.wikiInfo?.collaborators || []),
    ].map(researchRosterKey).filter(Boolean));
    const mentions = Array.isArray(entry.meta?.mentions) ? entry.meta.mentions : [];
    for (const mention of mentions) {
      const channel = mention?.channel || mention || {};
      const candidates = [mention?.name, mention?.english_name, channel?.name, channel?.english_name]
        .map(researchRosterKey).filter(Boolean);
      // These aliases refer to ONE participant: do not count a romanized
      // version of a known member as an extra outside collaborator.
      if (!candidates.length) continue;
      if (candidates.some(name => researchRoster.names.has(name))) groups.add('nijisanji');
      else groups.add('outside');
      // Remove aliases of the same mention when also included in Wiki names.
      for (const candidate of candidates) names.delete(candidate);
    }
    for (const name of names) {
      groups.add(researchRoster.names.has(name) ? 'nijisanji' : 'outside');
    }
    return groups;
  }

  function researchGroupFilterPass(groups) {
    // Never hide everything, or label members as outside, if roster fetch fails.
    if (!researchRoster.ready) return true;
    if ([...research.collaboratorGroupExcluded].some(group => groups.has(group))) return false;
    return !research.collaboratorGroupIncluded.size ||
      [...research.collaboratorGroupIncluded].some(group => groups.has(group));
  }

  function updateResearchCollaboratorGroupButtons() {
    const hint = $('#npf-r-collab-group-hint');
    if (hint) {
      hint.textContent = researchRoster.loading
        ? 'にじさんじ非公式Wikiの現所属者名簿を確認中…（確認できるまで所属フィルターは保留）'
        : researchRoster.ready
          ? `にじさんじ非公式Wiki「公式ライバー」現所属 ${researchRoster.members}名の名簿で判定。名簿にないコラボ相手は箱外。${researchRoster.error ? '更新失敗のため前回名簿を使用中。' : ''}箱内・箱外の混在動画は両方に該当し、除外を優先。`
          : researchRoster.error
            ? `Wiki名簿を確認できません：${researchRoster.error}。誤判定防止のため所属フィルターは保留。もう一度ボタンを操作すると再試行します。`
            : '初回の所属フィルター選択時に非公式Wikiの現所属者名簿を取得します。名簿にないコラボ相手は箱外。卒業者・個人勢・ストリーマーも箱外扱い。';
    }
    $$('.npf-r-collab-group').forEach(btn => {
      const group = btn.dataset.collabGroup;
      const included = research.collaboratorGroupIncluded.has(group);
      const excluded = research.collaboratorGroupExcluded.has(group);
      btn.classList.toggle('active', included);
      btn.classList.toggle('excluded', excluded);
      btn.textContent = `${excluded ? '−' : included ? '✓' : '🤝'} ${RESEARCH_COLLAB_GROUPS[group]}`;
      btn.setAttribute('aria-pressed', included || excluded ? 'true' : 'false');
      if (isMobileYoutubeUi()) {
        if (included || excluded) {
          btn.style.setProperty('background', excluded ? '#803746' : '#5147a6', 'important');
          btn.style.setProperty('color', '#fff', 'important');
          btn.style.setProperty('border-color', excluded ? '#e58c96' : '#8172ea', 'important');
        } else {
          btn.style.removeProperty('background');
          btn.style.removeProperty('color');
          btn.style.removeProperty('border-color');
        }
      }
    });
  }

  function cycleResearchCollaboratorGroup(group) {
    if (!Object.prototype.hasOwnProperty.call(RESEARCH_COLLAB_GROUPS, group)) return;
    if (research.collaboratorGroupIncluded.has(group)) {
      research.collaboratorGroupIncluded.delete(group);
      research.collaboratorGroupExcluded.add(group);
    } else if (research.collaboratorGroupExcluded.has(group)) {
      research.collaboratorGroupExcluded.delete(group);
    } else {
      research.collaboratorGroupIncluded.add(group);
    }
    updateResearchCollaboratorFilterUi();
    applyResearchFilters();
    if (research.collaboratorGroupIncluded.size || research.collaboratorGroupExcluded.size)
      void ensureResearchRoster();
  }

  function paintResearchCollaboratorButton(btn, name, isCard = false) {
    const key = normalizeCollaboratorName(name);
    const included = research.collaboratorIncluded.has(key);
    const excluded = research.collaboratorExcluded.has(key);
    btn.classList.toggle('active', included);
    btn.classList.toggle('excluded', excluded);
    btn.textContent = `${excluded ? '−' : included ? '✓' : '🤝'} ${name}`;
    btn.title = `${name}：${included ? '絞り込み中。次は除外' : excluded ? '除外中。次は解除' : 'タップで絞り込み'}（複数の絞り込みはOR、除外を優先）`;
    btn.setAttribute('aria-pressed', included || excluded ? 'true' : 'false');
    // iOS Macaque can fail to inject GM.addStyle rules.
    if (isMobileYoutubeUi()) {
      if (included || excluded) {
        btn.style.setProperty('background', excluded ? '#803746' : '#5147a6', 'important');
        btn.style.setProperty('color', '#fff', 'important');
        btn.style.setProperty('border-color', excluded ? '#e58c96' : '#8172ea', 'important');
      } else {
        btn.style.removeProperty('background');
        btn.style.removeProperty('color');
        btn.style.removeProperty('border-color');
      }
    }
  }

  function updateResearchCollaboratorSuggestions() {
    const input = $('#npf-r-collab-input');
    const datalist = $('#npf-r-collab-options');
    const quick = $('#npf-r-collab-suggestions');
    const selected = $('#npf-r-collab-selected');
    if (!input || !datalist || !quick || !selected) return;

    const rows = collectResearchCollaboratorSuggestions();
    const signature = rows.map(x => `${normalizeCollaboratorName(x.name)}:${x.count}`).join('|');
    if (datalist.dataset.signature !== signature) {
      datalist.replaceChildren();
      for (const row of rows) {
        const opt = document.createElement('option');
        opt.value = row.name;
        opt.label = `${row.name}（${row.count}件）`;
        datalist.appendChild(opt);
      }
      datalist.dataset.signature = signature;
    }

    const stateSig = `${[...research.collaboratorIncluded.keys()].join(',')}::${[...research.collaboratorExcluded.keys()].join(',')}`;
    const quickSig = `${signature}::${stateSig}`;
    if (quick.dataset.signature !== quickSig) {
      quick.replaceChildren();
      const top = rows.slice(0, 12);
      // Keep selected people visible even if they have fallen outside the top 12.
      for (const [key, name] of [...research.collaboratorIncluded, ...research.collaboratorExcluded]) {
        if (!top.some(row => normalizeCollaboratorName(row.name) === key)) top.push({name, count:0});
      }
      for (const row of top) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'npf-r-collab-quick';
        b.dataset.collaborator = row.name;
        paintResearchCollaboratorButton(b, row.name);
        b.addEventListener('click', () => cycleResearchCollaborator(row.name));
        quick.appendChild(b);
      }
      quick.dataset.signature = quickSig;
    }

    selected.replaceChildren();
    for (const [kind, names] of [['include', research.collaboratorIncluded], ['exclude', research.collaboratorExcluded]]) {
      for (const [key, name] of names) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = `npf-r-collab-quick${kind === 'exclude' ? ' excluded' : ' active'}`;
        b.textContent = `${kind === 'exclude' ? '−' : '✓'} ${name} ×解除`;
        b.title = `${name} の${kind === 'exclude' ? '除外' : '絞り込み'}を解除`;
        b.addEventListener('click', () => removeResearchCollaboratorSelection(key));
        selected.appendChild(b);
      }
    }
    selected.hidden = !selected.childElementCount;
    if (document.activeElement !== input) input.value = research.collaboratorFilter || '';
  }

  function applyResearchCollaboratorInput() {
    const input = $('#npf-r-collab-input');
    const name = collaboratorDisplayName(input?.value || '');
    const key = normalizeCollaboratorName(name);
    if (!key) { toast('コラボ相手の名前を入力してください'); return; }
    research.collaboratorExcluded.delete(key);
    research.collaboratorIncluded.set(key, name);
    focusResearchCollaborator(name);
  }

  function excludeResearchCollaboratorInput() {
    const input = $('#npf-r-collab-input');
    const name = collaboratorDisplayName(input?.value || '');
    const key = normalizeCollaboratorName(name);
    if (!key) { toast('除外するコラボ相手の名前を入力してください'); return; }
    research.collaboratorIncluded.delete(key);
    research.collaboratorExcluded.set(key, name);
    if (normalizeCollaboratorName(research.collaboratorFilter) === key)
      focusResearchCollaborator([...research.collaboratorIncluded.values()].at(-1) || '');
    else { updateResearchCollaboratorFilterUi(); applyResearchFilters(); }
    toast(`− ${name} のコラボを除外します`);
  }

  function removeResearchCollaboratorSelection(key) {
    research.collaboratorIncluded.delete(key);
    research.collaboratorExcluded.delete(key);
    if (normalizeCollaboratorName(research.collaboratorFilter) === key)
      focusResearchCollaborator([...research.collaboratorIncluded.values()].at(-1) || '');
    else { updateResearchCollaboratorFilterUi(); applyResearchFilters(); }
  }

  function cycleResearchCollaborator(rawName, entry = null) {
    const name = collaboratorDisplayName(rawName);
    const key = normalizeCollaboratorName(name);
    if (!key) return;
    if (research.collaboratorIncluded.has(key)) {
      research.collaboratorIncluded.delete(key);
      research.collaboratorExcluded.set(key, name);
      if (normalizeCollaboratorName(research.collaboratorFilter) === key)
        focusResearchCollaborator([...research.collaboratorIncluded.values()].at(-1) || '');
      else { updateResearchCollaboratorFilterUi(); applyResearchFilters(); }
      toast(`− ${name} のコラボを除外します`);
    } else if (research.collaboratorExcluded.has(key)) {
      research.collaboratorExcluded.delete(key);
      updateResearchCollaboratorFilterUi(); applyResearchFilters();
      toast(`${name} の除外を解除しました`);
    } else {
      research.collaboratorIncluded.set(key, name);
      focusResearchCollaborator(name, entry);
    }
  }

  function updateResearchCollaboratorFilterUi() {
    const activeName = String(research.collaboratorFilter || '').trim();
    const activeBtn = $('#npf-r-collab-active');
    if (activeBtn) {
      activeBtn.hidden = !activeName;
      activeBtn.textContent = activeName ? `🤝 全期間履歴：${activeName}  ×解除` : '';
      activeBtn.title = activeName ? `${activeName} の絞り込みを解除` : '';
    }
    $$('.npf-r-collab-person').forEach(btn =>
      paintResearchCollaboratorButton(btn, btn.dataset.collaborator || '', true));
    updateResearchCollaboratorSuggestions();
    updateResearchCollaboratorGroupButtons();
  }

  // Full-period Wiki/Holodex history is fetched for the last selected include.
  // Already loaded YouTube cards are filtered using ALL includes (OR) and excludes.
  function focusResearchCollaborator(name = '', entry = null) {
    research.collaboratorFilter = String(name || '').trim();
    research.collaboratorChannel = research.collaboratorFilter ? primaryResearchChannel(entry) : '';
    if (!research.collaboratorFilter) {
      research.collabHistoryToken++;
      research.collabHistoryRows = [];
      research.collabHistoryYears = [];
      research.collabHistoryYearStats = {};
      research.collabHistoryHolodexCount = 0;
      research.collabHistoryWikiCount = 0;
      research.collabHistoryResolveNote = '';
      research.collabHistoryLoading = false;
      renderResearchCollaboratorHistory();
    } else {
      const panel = ensureResearchUi();
      panel?.classList.add('npf-open');
      $('#npf-research-fab')?.classList.add('npf-open');
      void loadResearchCollaboratorHistory(research.collaboratorFilter, research.collaboratorChannel);
    }
    updateResearchCollaboratorFilterUi();
    applyResearchFilters();
    if (research.collaboratorFilter) toast(`🤝 ${research.collaboratorFilter} を含むコラボを表示。全期間履歴も検索します`);
  }

  function researchGameKey(game = '') {
    return normalizeResearchText(game).normalize('NFKC');
  }
  function cycleResearchGame(game = '') {
    const name=String(game||'').trim();
    const key=researchGameKey(name);
    if(!key) return;
    if(research.gameIncluded.has(key)) {
      research.gameIncluded.delete(key);research.gameExcluded.set(key,name);
    } else if(research.gameExcluded.has(key)) {
      research.gameExcluded.delete(key);
    } else {
      research.gameIncluded.set(key,name);
    }
    applyResearchFilters();
  }
  function updateResearchGameSuggestions() {
    const container=$('#npf-r-game-suggestions');
    if(!container) return;
    const games=new Map();
    for(const e of currentResearchEntries()) {
      const name=String(e.game||'').trim();
      const key=researchGameKey(name);
      if(!key) continue;
      const v=games.get(key)||{name,count:0};v.count++;
      if(name.length<v.name.length) v.name=name;
      games.set(key,v);
    }
    const suggestions=[...games.values()].sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name,'ja')).slice(0,12);
    const selected=[...new Map([...research.gameIncluded,...research.gameExcluded]).entries()]
      .filter(([key])=>!games.has(key)).map(([key,name])=>({name,count:0}));
    const rows=[...suggestions,...selected];
    const signature=JSON.stringify(rows.map(x=>[x.name,x.count,research.gameIncluded.has(researchGameKey(x.name)),research.gameExcluded.has(researchGameKey(x.name))]));
    if(container.dataset.rendered===signature) return; // avoid YouTube's DOM observer redraw loop
    container.dataset.rendered=signature;
    container.replaceChildren();
    for(const {name,count} of rows) {
      const key=researchGameKey(name);
      const included=research.gameIncluded.has(key),excluded=research.gameExcluded.has(key);
      const b=document.createElement('button');b.type='button';
      b.className='npf-r-collab-quick'+(included?' active':excluded?' excluded':'');
      b.textContent=`${excluded?'− ':included?'✓ ':''}${name}${count?' ('+count+')':''}`;
      b.title=`${name}：タップで絞り込み→除外→解除。候補は表示中の動画から取得。`;
      b.addEventListener('click',()=>cycleResearchGame(name));container.append(b);
    }
    const note=$('#npf-r-game-hint');
    if(note) note.textContent=games.size
      ? `表示中の動画からゲーム${games.size}種類を検出。候補は最大12件、絞り込みはOR・除外は優先。`:
        'ゲーム名の取得待ちです。動画を取得すると候補が表示されます。';
  }

  // Preserve each YouTube card's original inline display when a filter is cleared.
  const researchCardOriginalDisplay = new WeakMap();

  function applyResearchFilters() {
    const includes = splitResearchWords(research.includeText);
    const excludes = splitResearchWords(research.excludeText);
    const collaboratorKey = normalizeCollaboratorName(research.collaboratorFilter || '');
    const historyMatchIds = collaboratorKey ? new Set((research.collabHistoryRows || []).map(r => r.id).filter(Boolean)) : new Set();
    for (const e of currentResearchEntries()) {
      const hay = normalizeResearchText(`${e.title} ${e.channel} ${e.game} ${(e.categories || []).join(' ')} ${(e.collaborators || []).join(' ')} ${(e.wikiInfo?.notes || []).join(' ')}`);
      const tagOk = researchCategoryPassesFilters(e.categories);
      const game=researchGameKey(e.game);
      const gameOk=![...research.gameExcluded.keys()].some(key=>game.includes(key))
        && (!research.gameIncluded.size || [...research.gameIncluded.keys()].some(key=>game.includes(key)));
      const includeOk = !includes.length || includes.every(w => hay.includes(w));
      const excludeOk = !excludes.length || !excludes.some(w => hay.includes(w));
      const people = researchCollaboratorKeys(e);
      const personExcluded = [...research.collaboratorExcluded.keys()].some(key => people.has(key));
      const groups = researchCollaboratorOrgGroups(e);
      const rosterReady = researchRoster.ready;
      const groupExcluded = rosterReady && [...research.collaboratorGroupExcluded].some(group => groups.has(group));
      const groupIncluded = rosterReady && research.collaboratorGroupIncluded.size > 0;
      const personIncluded = (!research.collaboratorIncluded.size && !groupIncluded) ||
        [...research.collaboratorIncluded.keys()].some(key => people.has(key)) ||
        (!!collaboratorKey && research.collaboratorIncluded.has(collaboratorKey) && historyMatchIds.has(e.id)) ||
        (groupIncluded && [...research.collaboratorGroupIncluded].some(group => groups.has(group)));
      const show = tagOk && gameOk && includeOk && excludeOk && !personExcluded && !groupExcluded && personIncluded;
      // Some mobile Macaque/YouTube pages do not apply GM.addStyle rules.
// Preserve YouTube's original inline display instead of blindly resetting it.
if (!show) {
  if (!researchCardOriginalDisplay.has(e.el)) {
    researchCardOriginalDisplay.set(e.el, {
      value: e.el.style.getPropertyValue('display'),
      priority: e.el.style.getPropertyPriority('display'),
    });
  }
  e.el.style.setProperty('display', 'none', 'important');
} else if (researchCardOriginalDisplay.has(e.el)) {
  const original = researchCardOriginalDisplay.get(e.el);
  if (original.value) e.el.style.setProperty('display', original.value, original.priority);
  else e.el.style.removeProperty('display');
  researchCardOriginalDisplay.delete(e.el);
}
e.el.classList.toggle('npf-r-hidden', !show);
    }
    updateResearchCollaboratorFilterUi();
    updateResearchGameSuggestions();
    renderResearchCollaboratorHistory();
    updateResearchStatus();
  }

  function csvEscape(value) {
    const s = String(value ?? '');
    return `"${s.replace(/"/g, '""')}"`;
  }

  async function copyResearchCsv() {
    const rows = currentResearchEntries().filter(e => !e.el.classList.contains('npf-r-hidden'));
    if (!rows.length) return toast('コピーできる表示中アーカイブがありません');
    const header = ['配信日','配信時間','ゲーム','分類','コラボ人数','コラボ相手','Wiki注記','情報ソース','タイトル','チャンネル','URL','動画ID','Wiki URL'];
    const lines = [header.map(csvEscape).join(',')];
    for (const e of rows) {
      const source = e.meta ? (e.wikiInfo ? 'Holodex+非公式Wiki' : 'Holodex') : (e.wikiInfo ? '非公式Wiki（Holodex未取得）' : 'タイトル推定（Holodex未取得）');
      lines.push([
        e.date || '', researchDurationLabel(e.durationSec), e.game || '', (e.categories || []).join('/'),
        e.collabCount || '', (e.collaborators || []).join(' / '), (e.wikiInfo?.notes || []).join(' / '), source,
        e.title || '', e.channel || '', e.url || youtubeUrl(e.id), e.id, e.wikiInfo?.sourceUrl || ''
      ].map(csvEscape).join(','));
    }
    const ok = await copyText(lines.join('\r\n'));
    toast(ok ? `📋 表示中 ${rows.length}件をCSV形式でコピーしました` : 'CSVコピーに失敗しました');
  }

  function updateResearchCooldownDisplay() {
    // iOS timers may be throttled in the background: derive the value from the
    // absolute deadline whenever the browser runs again, never decrement a counter.
    if (research.holodexPaused) {
      const label = $('#npf-r-status [data-npf-cooldown="Holodex"] .npf-r-status-detail');
      if (label) {
        const sec = Math.ceil(holodexCooldownRemainingMs() / 1000);
        label.textContent = sec > 0
          ? `429で自動取得停止・あと約${sec}秒（手動再試行）`
          : '429で自動取得停止・再解析・再取得で手動再試行';
      }
    }
    if (wikiRequestsPaused) {
      const label = $('#npf-r-status [data-npf-cooldown="Wiki"] .npf-r-status-detail');
      if (label) {
        const sec = Math.ceil(wikiCooldownRemainingMs() / 1000);
        // Keep the other Wiki status counters unchanged.
        label.textContent = label.textContent.replace(
          /429で自動通信停止・(?:あと約\d+秒（手動再試行）|失敗分だけ手動再試行)/,
          sec > 0 ? `429で自動通信停止・あと約${sec}秒（手動再試行）`
            : '429で自動通信停止・失敗分だけ手動再試行');
      }
    }
  }

  function updateResearchStatus() {
    const el = $('#npf-r-status');
    if (!el) return;
    const all = currentResearchEntries();
    const total = all.length;
    const visible = all.filter(e => !e.el.classList.contains('npf-r-hidden')).length;
    const enriched = all.filter(e => !!e.meta).length;
    const metaPending = all.filter(e => !e.meta && (research.pendingMeta.has(e.id) || research.queuedIds.has(e.id) || research.metaRetryTimers.has(e.id))).length;
    const metaFailed = all.filter(e => !e.meta && research.metaFailures.has(e.id) && !research.metaRetryTimers.has(e.id) && !research.pendingMeta.has(e.id)).length;
    const metaRemaining = Math.max(0, total - enriched - metaPending - metaFailed);
    const wikiChecked = all.filter(e => e.wikiChecked).length;
    const wikiMatched = all.filter(e => !!e.wikiInfo).length;
    const wikiPending = all.filter(e => e.wikiLoading).length;
    const wikiErrors = all.filter(e => !!e.wikiError && !e.wikiInfo).length;
    const wikiUpdateErrors = all.filter(e => !!e.wikiError && !!e.wikiInfo).length;
    const wikiSkipped = all.filter(e => !!e.wikiSkipReason).length;
    const wikiUnmatched = Math.max(0, wikiChecked - wikiMatched);
    const wikiTarget = enriched;
    const wikiWaiting = Math.max(0, wikiTarget - wikiChecked - wikiPending - wikiErrors - wikiSkipped);
    const cooldownSec = Math.ceil(holodexCooldownRemainingMs() / 1000);

    el.replaceChildren();
    const addRow = (label, main, detail = '', cls = '', title = '') => {
      const row = document.createElement('div');
      row.className = `npf-r-status-row${cls ? ' ' + cls : ''}`;
      if (label === 'Holodex' || label === 'Wiki') row.dataset.npfCooldown = label;
      if (title) row.title = title;
      const l = document.createElement('span'); l.className = 'npf-r-status-label'; l.textContent = label;
      const m = document.createElement('span'); m.className = 'npf-r-status-main'; m.textContent = main;
      row.append(l, m);
      if (detail) { const d = document.createElement('span'); d.className = 'npf-r-status-detail'; d.textContent = detail; row.appendChild(d); }
      el.appendChild(row);
    };

    addRow('収集', research.collectionActive ? '▶ 取得中' : '⏸ 手動開始待ち', research.collectionActive ? 'この一覧で追加表示された動画も取得' : '取得開始を押すまで外部へ自動取得しません', 'npf-r-status-info');
    addRow('YouTube', `表示 ${visible}/${total}本`, visible === total ? '読み込み済みカードはすべて表示対象' : `フィルターで ${total - visible}本非表示`, visible === total ? 'npf-r-status-ok' : 'npf-r-status-info');
    if (research.activeTags.size || research.excludedTags.size) {
      const includedTags = [...research.activeTags];
      const excludedTags = [...research.excludedTags];
      const tagOnly = all.filter(e => researchCategoryPassesFilters(e.categories)).length;
      const additional = [];
      if (splitResearchWords(research.includeText).length || splitResearchWords(research.excludeText).length) additional.push('キーワード');
      if (research.collaboratorIncluded.size || research.collaboratorExcluded.size) additional.push('個別コラボ相手');
      if (research.collaboratorGroupIncluded.size || research.collaboratorGroupExcluded.size) additional.push('所属');
      addRow('分類', [includedTags.length ? `✓ ${includedTags.join('・')}` : '', excludedTags.length ? `− ${excludedTags.join('・')}` : ''].filter(Boolean).join(' / '),
        `分類だけなら ${tagOnly}/${total}本・実際の表示 ${visible}本${additional.length ? `（ほかに${additional.join('・')}の条件も適用中）` : ''}${!tagOnly ? '。動画に分類が付いているか確認してください' : ''}`, 'npf-r-status-info');
    }


    let holodexDetail = '';
    if (research.holodexPaused) holodexDetail = cooldownSec > 0
      ? `429で自動取得停止・あと約${cooldownSec}秒（手動再試行）`
      : '429で自動取得停止・再解析・再取得で手動再試行';
    else {
      const bits = [];
      if (metaPending) bits.push(`取得中/待ち ${metaPending}`);
      if (metaFailed) bits.push(`失敗 ${metaFailed}`);
      if (metaRemaining) bits.push(`未着手 ${metaRemaining}`);
      holodexDetail = bits.join(' ・ ') || '取得完了';
    }
    const hCls = metaFailed ? 'npf-r-status-bad' : (research.holodexPaused || cooldownSec > 0 || metaPending ? 'npf-r-status-warn' : (enriched === total && total ? 'npf-r-status-ok' : 'npf-r-status-info'));
    addRow('Holodex', `成功 ${enriched}/${total}本`, holodexDetail, hCls, 'Holodexから日時・配信時間・ゲーム・mentions等の動画メタ情報を取得した件数です。');

    const wikiDetailBits = [`ID一致 ${wikiMatched}`, `ID未検出 ${wikiUnmatched}`];
    if (wikiPending) wikiDetailBits.push(`照合中 ${wikiPending}`);
    if (wikiErrors) wikiDetailBits.push(`取得エラー ${wikiErrors}`);
    if (wikiUpdateErrors) wikiDetailBits.push(`保存済み・更新エラー ${wikiUpdateErrors}`);
    const wikiCooldownSec = Math.ceil(wikiCooldownRemainingMs() / 1000);
    if (wikiRequestsPaused) wikiDetailBits.push(wikiCooldownSec
      ? `429で自動通信停止・あと約${wikiCooldownSec}秒（手動再試行）`
      : '429で自動通信停止・失敗分だけ手動再試行');
    if (wikiSkipped) wikiDetailBits.push(`対象外/判定不能 ${wikiSkipped}`);
    if (wikiWaiting) wikiDetailBits.push(`未照合 ${wikiWaiting}`);
    const wikiDone = wikiTarget > 0 && (wikiChecked + wikiErrors + wikiSkipped) >= wikiTarget && !wikiPending;
    const wikiCls = wikiErrors ? 'npf-r-status-warn' : (wikiDone ? 'npf-r-status-ok' : 'npf-r-status-info');
    const failedYearKeys = new Set(all.filter(e => e.wikiError && e.meta && wikiChannelNameForEntry(e, e.meta)).map(e => wikiCacheKey(wikiChannelNameForEntry(e, e.meta), wikiEntryYear(e, e.meta))));
    if (failedYearKeys.size) wikiDetailBits.push(`失敗年別セット ${failedYearKeys.size}件`);
    addRow('Wiki', `実照合 ${wikiChecked}/${wikiTarget || 0}本`, wikiDetailBits.join(' ・ '), wikiCls, 'ID一致はローカルDBのWiki動画ID照合を含みます。取得エラーの本数は失敗した年別ページに属する動画数です。');

    if (!state.apiKey) addRow('API', 'Holodex APIキー未設定', '日時・配信時間等は取得できません', 'npf-r-status-bad');

    if (research.collaboratorIncluded.size || research.collaboratorExcluded.size || research.collaboratorGroupIncluded.size || research.collaboratorGroupExcluded.size || research.collabHistoryLoading) {
      const included = research.collaboratorIncluded.size ? `コラボ対象 ${research.collaboratorIncluded.size}人（OR）` : '';
      const excluded = research.collaboratorExcluded.size ? `除外 ${research.collaboratorExcluded.size}人` : '';
      const groups = [...research.collaboratorGroupIncluded].map(g => RESEARCH_COLLAB_GROUPS[g]).join('・');
      const excludedGroups = [...research.collaboratorGroupExcluded].map(g => RESEARCH_COLLAB_GROUPS[g]).join('・');
      const hist = research.collaboratorFilter ?
        `${research.collaboratorFilter} の全期間 ${research.collabHistoryLoading ? '検索中…' : research.collabHistoryRows.length + '件'}` : '';
      addRow('絞り込み', [included, excluded, groups ? `所属 ${groups}` : '', excludedGroups ? `所属除外 ${excludedGroups}` : '', hist].filter(Boolean).join(' ・ '), '', 'npf-r-status-filter npf-r-status-info');
    }
  }


  // ---------- Wiki diagnosis: read-only, one channel x four years ----------
  // A card-level "Wiki取得エラー" can represent many cards sharing a single failed year dataset.
  const nrhWikiDiagState = { running: false, report: '' };

  function nrhWikiDiagGroups() {
    const groups = new Map();
    for (const e of currentResearchEntries()) {
      if (!e.meta) continue;
      const name = wikiChannelNameForEntry(e, e.meta);
      const year = wikiEntryYear(e, e.meta);
      if (!name || !year) continue;
      const key = wikiCacheKey(name, year);
      let g = groups.get(key);
      if (!g) {
        g = { name, year, count: 0, errors: 0, matches: 0, missing: 0, samples: [], ids: [] };
        groups.set(key, g);
      }
      g.count++;
      if (e.wikiError) g.errors++;
      if (e.wikiInfo) g.matches++;
      if (e.wikiChecked && !e.wikiInfo) g.missing++;
      if (g.samples.length < 3 && (e.wikiError || !e.wikiInfo)) g.samples.push(e.id);
      if (g.ids.length < 10) g.ids.push(e.id);
    }
    return [...groups.values()].sort((a,b) => b.errors-a.errors || b.count-a.count || b.year-a.year);
  }

  function nrhWikiDiagChannels() {
    const byName = new Map();
    for (const g of nrhWikiDiagGroups()) {
      const row = byName.get(g.name) || { name:g.name, count:0, errors:0 };
      row.count += g.count;
      row.errors += g.errors;
      byName.set(g.name, row);
    }
    return [...byName.values()].sort((a,b) => b.errors-a.errors || b.count-a.count);
  }

  function nrhWikiDiagFillOptions() {
    const select = $('#npf-r-wiki-diag-channel');
    const report = $('#npf-r-wiki-diag-report');
    if (!select || !report || nrhWikiDiagState.running) return;
    const old = select.value;
    const rows = nrhWikiDiagChannels();
    select.replaceChildren();
    for (const row of rows) {
      const opt = document.createElement('option');
      opt.value = row.name;
      opt.textContent = `${row.name}（エラー${row.errors} / 全${row.count}本）`;
      select.appendChild(opt);
    }
    if (rows.some(x => x.name === old)) select.value = old;
    if (!nrhWikiDiagState.report) {
      report.textContent = rows.length
        ? `動画ごとのエラーは、同じ年のWikiページの問題が複数本に波及している可能性があります。\n${rows.slice(0,8).map(x => `${x.name}: エラー${x.errors}本 / 全${x.count}本`).join('\n')}\n\n「このチャンネルの4年を診断」を押すまで追加通信しません。`
        : 'まずチャンネルの「ライブ」または「動画」一覧を開いてください。';
    }
  }

  function nrhWikiDiagHttpSummary(url, result) {
    if (result.error) return `通信失敗: ${result.error}`;
    const final = result.finalUrl && result.finalUrl !== url ? ` / 転送先 ${result.finalUrl}` : '';
    return `HTTP ${result.status} / ${result.bytes}文字${final}`;
  }

  async function nrhWikiDiagFetch(url) {
    try {
      if (wikiRequestsPaused) return { status: 0, text: '', bytes: 0, paused: true, error: 'Wiki 429自動停止中。診断の追加通信をしません' };
      const res = await gmRequest({ method:'GET', url, headers:{ 'Accept':'text/html,application/xhtml+xml' }, timeout:20000 });
      return {status:res.status, text:String(res.responseText || ''), bytes:String(res.responseText || '').length, finalUrl:String(res.finalUrl || '')};
    } catch (err) {
      return {status:0, text:'', bytes:0, error:String(err?.message || err || '通信エラー')};
    }
  }

  async function nrhWikiDiagPage(url, log, samples, readSource = true) {
    const response = await nrhWikiDiagFetch(url);
    let htmlIds = {}, srcIds = {}, sourceResult = '未取得', combined = {};
    log(`  ページ ${url.replace(WIKI_BASE + '/', '')}`);
    log(`    ${nrhWikiDiagHttpSummary(url, response)}`);
    if (response.status >= 200 && response.status < 300 && response.text) {
      try { htmlIds = wikiParsePage(response.text, url); }
      catch (err) { log(`    HTML解析例外: ${String(err?.message || err)}`); }
      log(`    HTML解析 ${Object.keys(htmlIds).length}動画ID`);
      if (readSource) {
        for (const sourceUrl of wikiSourceCommandUrls(url)) {
          const sr = await nrhWikiDiagFetch(sourceUrl);
          if (!(sr.status >= 200 && sr.status < 300)) {
            sourceResult = `source HTTP ${sr.status || sr.error}`;
            if (sr.status === 429) break;
            continue;
          }
          const source = wikiExtractSourceText(sr.text);
          if (!source) { sourceResult = 'source HTTP 200 / 本文抽出0文字'; continue; }
          try { srcIds = wikiParseSourceText(source, url); }
          catch (err) { sourceResult = `source解析例外: ${String(err?.message || err)}`; continue; }
          sourceResult = `source HTTP ${sr.status} / 本文${source.length}文字 / ${Object.keys(srcIds).length}動画ID`;
          if (Object.keys(srcIds).length) break;
        }
        log(`    ${sourceResult}`);
      }
      combined = wikiMergeEntries(htmlIds, srcIds);
      log(`    統合 ${Object.keys(combined).length}動画ID / 画面の確認例 ${samples.filter(id => combined[id]).length}/${samples.length}本`);
    }
    return { response, combined, htmlIds, srcIds, sourceResult };
  }

  async function nrhRunWikiDiagnosis() {
    if (nrhWikiDiagState.running) return;
    const select = $('#npf-r-wiki-diag-channel');
    const output = $('#npf-r-wiki-diag-report');
    const run = $('#npf-r-wiki-diag-run');
    const copy = $('#npf-r-wiki-diag-copy');
    const channel = select?.value || '';
    if (!channel || !output) return toast('先に調査するチャンネルを選んでください');
    nrhWikiDiagState.running = true;
    if (run) run.disabled = true;
    if (copy) copy.disabled = true;
    const lines = [];
    const log = text => { lines.push(String(text)); output.textContent = lines.join('\n'); nrhWikiDiagState.report = output.textContent; };
    const groups = nrhWikiDiagGroups();
    const thisGroups = groups.filter(g => g.name === channel);
    const byYear = new Map(thisGroups.map(g => [g.year, g]));
    const years = [...new Set(thisGroups.filter(g => g.count).map(g => g.year))].sort((a,b) => b-a);
    try {
      log(`Niji Research Helper v${VERSION} / Wiki原因診断`);
      log(`対象: ${channel} / 画面上 ${thisGroups.reduce((n,g)=>n+g.count,0)}本 / エラー ${thisGroups.reduce((n,g)=>n+g.errors,0)}本`);
      log('方式: 画面上に該当動画がある年だけ診断。正規ページのHTTP・HTML解析・Wikiソース解析を比較。');
      log('※ 診断中はDB・Wikiキャッシュ・Holodexを変更しません。APIキーも報告に含めません。');
      log('他のエラー集中先: ' + (groups.filter(g => g.errors).slice(0,10).map(g => `${g.name}/${g.year}:${g.errors}本`).join('、') || 'なし'));
      for (const year of years) {
        const g = byYear.get(year);
        const samples = g?.samples || [];
        const cache = state.wikiCache?.[wikiCacheKey(channel,year)];
        log(`\n【${year}年】 画面${g?.count || 0}本 / エラー${g?.errors || 0}本 / 一致${g?.matches || 0}本`);
        log(cache
          ? `  保存済みWikiセット: fetchOk=${String(cache.fetchOk)}、年別成功${cache.yearPageSuccess ?? '?'}、動画ID${Object.keys(cache.entries || {}).length}、取得${cache.fetchedAt ? new Date(cache.fetchedAt).toLocaleString('ja-JP') : '日時不明'}`
          : '  保存済みWikiセット: なし');
        if (cache?.errors?.length) log(`  保存されたエラー例: ${cache.errors.slice(0,2).join(' / ').slice(0,320)}`);
        const primaryUrl = wikiPageUrl(channel, [String(year)]);
        const primary = await nrhWikiDiagPage(primaryUrl, log, samples, true);
        const matched = samples.filter(id => primary.combined[id]).length;
        if (primary.response.paused || primary.response.status === 429 || primary.sourceResult === 'source HTTP 429') {
          log('  → Wiki側で429。追加アクセスを避けて診断を終了します。');
          break;
        }
        if (g?.count && (Object.keys(primary.combined).length === 0 || matched < samples.length)) {
          const secondaryUrl = wikiPageUrl(channel, [`ライブ配信${year}`]);
          const secondary = await nrhWikiDiagPage(secondaryUrl, log, samples, true);
          const union = wikiMergeEntries(primary.combined, secondary.combined);
          log(`  2形式合算: ${Object.keys(union).length}動画ID / 画面の確認例 ${samples.filter(id => union[id]).length}/${samples.length}本`);
          if (primary.response.status === 200 && !Object.keys(primary.combined).length && Object.keys(secondary.combined).length) log('  → 正規YYYYページの形式・URL候補が合っていない可能性');
          if (primary.response.status === 200 && Object.keys(primary.combined).length && !samples.some(id => union[id])) log('  → ページは読めるが対象動画IDがない: 年判定・別ページ掲載・パーサーを要確認');
        }
        if (primary.response.status === 200 && !Object.keys(primary.combined).length) log('  → HTTP成功でも抽出0件: 通信成功と解析成功は別問題');
        if (primary.response.status === 429) { log('  → Wiki側で429。ここで診断を終了します（連続アクセスを避けます）。'); break; }
        // 画面に動画がある年だけ。動画1本ごとのWikiアクセスは行わない。
      }
      log('\n診断終了。右の「レポートをコピー」でこの結果を共有できます。');
    } catch (err) {
      log(`\n診断処理エラー: ${String(err?.message || err)}`);
    } finally {
      nrhWikiDiagState.running = false;
      if (run) run.disabled = false;
      if (copy) copy.disabled = false;
    }
  }

  function nrhCreateWikiDiagnosisUi() {
    const details = document.createElement('details');
    details.id = 'npf-r-wiki-diagnostic';
    details.className = 'npf-r-wiki-diag';
    const summary = document.createElement('summary');
    summary.textContent = '🧪 Wiki取得エラーの原因を調べる';
    const intro = document.createElement('p');
    intro.textContent = '同じ投稿者×年の失敗をまとめ、動画がある年だけ診断します。429停止中は新たな通信を行いません。';
    const controls = document.createElement('div');
    controls.className = 'npf-r-wiki-diag-row';
    const select = document.createElement('select');
    select.id = 'npf-r-wiki-diag-channel';
    select.className = 'npf-r-wiki-diag-select';
    const run = document.createElement('button');
    run.id = 'npf-r-wiki-diag-run'; run.type = 'button'; run.className = 'npf-r-btn';
    run.textContent = '該当年だけ診断';
    run.addEventListener('click', () => void nrhRunWikiDiagnosis());
    const copy = document.createElement('button');
    copy.id = 'npf-r-wiki-diag-copy'; copy.type = 'button'; copy.className = 'npf-r-btn';
    copy.textContent = 'レポートをコピー';
    copy.addEventListener('click', () => {
      if (!nrhWikiDiagState.report) return toast('まず診断を実行してください');
      void copyText(nrhWikiDiagState.report).then(ok => toast(ok ? '📋 診断レポートをコピーしました' : 'コピーできませんでした'));
    });
    controls.append(select, run, copy);
    const report = document.createElement('pre');
    report.id = 'npf-r-wiki-diag-report';
    report.className = 'npf-r-wiki-diag-report';
    report.textContent = '開くと、エラーが集中する年とチャンネルを表示します。';
    details.append(summary, intro, controls, report);
    details.addEventListener('toggle', () => { if (details.open) nrhWikiDiagFillOptions(); });
    return details;
  }

  function closeResearchPanel() {
    $('#npf-research-panel')?.classList.remove('npf-open');
    $('#npf-research-fab')?.classList.remove('npf-open');
  }

  function ensureResearchUi() {
    let fab = $('#npf-research-fab');
    let panel = $('#npf-research-panel');
    if (fab && panel) return panel;

    fab = document.createElement('button');
    fab.id = 'npf-research-fab';
    fab.type = 'button';
    fab.textContent = '🔎 調査';
    fab.title = 'アーカイブ調査フィルター';
    (document.body || document.documentElement).appendChild(fab);

    panel = document.createElement('aside');
    panel.id = 'npf-research-panel';
    const head = document.createElement('div');
    head.className = 'npf-r-head';
    const title = document.createElement('div');
    title.className = 'npf-r-title';
    title.textContent = 'にじさんじ アーカイブ調査';
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'npf-r-close'; close.textContent = '✕'; close.title = '閉じる';
    head.append(title, close);
    panel.appendChild(head);

    const body = document.createElement('div');
    body.className = 'npf-r-body';
    const status = document.createElement('div');
    status.id = 'npf-r-status'; status.className = 'npf-r-status'; status.textContent = 'アーカイブを解析中…';
    body.appendChild(status);
    const collectionButton = document.createElement('button');
    collectionButton.id = 'npf-r-collection-toggle';
    collectionButton.type = 'button';
    collectionButton.className = 'npf-r-btn primary';
    collectionButton.style.cssText = 'display:block;width:100%;margin:8px 0 4px;padding:10px;font-weight:700;';
    collectionButton.addEventListener('click', () => {
      if (research.collectionActive) stopResearchCollection();
      else startResearchCollection();
    });
    const collectionHint = document.createElement('div');
    collectionHint.id = 'npf-r-collection-hint';
    collectionHint.className = 'npf-r-note';
    collectionHint.style.marginBottom = '10px';
    const auto = document.createElement('button');
    auto.id = 'npf-r-auto-channel-toggle'; auto.type = 'button'; auto.className = 'npf-r-btn';
    auto.style.cssText = 'display:none;width:100%;margin:6px 0;padding:10px;';
    auto.addEventListener('click', async () => {
      const key = researchChannelKey(); if (!key) return;
      if (research.autoChannelKeys.has(key)) research.autoChannelKeys.delete(key);
      else research.autoChannelKeys.add(key);
      state.settings.autoResearchChannels = [...research.autoChannelKeys];
      await gmSet(KEY_SETTINGS, state.settings);
      updateResearchCollectionControls();
      if (research.autoChannelKeys.has(key) && !research.collectionActive && !research.holodexPaused)
        startResearchCollection();
    });
    body.append(collectionButton, auto, collectionHint);

    // 旧UIの重複残骸があれば除去してからDB欄を1つだけ作る。
    $$('#npf-r-db-status').forEach(n => n.remove());
    const dbStatus = document.createElement('div');
    dbStatus.id = 'npf-r-db-status'; dbStatus.className = 'npf-r-db-status'; dbStatus.textContent = '💾 ローカルDBを確認中…';
    body.appendChild(dbStatus);
    const dbActions = document.createElement('div'); dbActions.className = 'npf-r-db-actions';
    const dbBackup = document.createElement('button'); dbBackup.type = 'button'; dbBackup.className = 'npf-r-btn'; dbBackup.textContent = '💾 DBバックアップ'; dbBackup.addEventListener('click', () => void backupResearchDb());
    const dbRestore = document.createElement('button'); dbRestore.type = 'button'; dbRestore.className = 'npf-r-btn'; dbRestore.textContent = '📥 DB復元';
    const dbFile = document.createElement('input'); dbFile.type = 'file'; dbFile.accept = 'application/json,.json'; dbFile.hidden = true;
    dbRestore.addEventListener('click', () => dbFile.click());
    dbFile.addEventListener('change', () => { const f = dbFile.files?.[0]; if (f) void restoreResearchDbFile(f); dbFile.value = ''; });
    const dbClear = document.createElement('button'); dbClear.id = 'npf-r-db-clear'; dbClear.type = 'button'; dbClear.className = 'npf-r-btn'; dbClear.textContent = '🗑 DB初期化'; dbClear.addEventListener('click', () => void clearResearchDb());
    dbActions.id='npf-r-db-actions';
    dbActions.append(dbBackup, dbRestore, dbClear, dbFile);
    const settingsDataActions=$('#npf-yt-settings-data-actions');
    if(settingsDataActions) settingsDataActions.appendChild(dbActions);
    else body.appendChild(dbActions);
    // Cloud settings are in the central NIJI Settings tab, not in archive filters.
    void updateResearchDbStatus();
    body.appendChild(nrhCreateWikiDiagnosisUi());

    const collabControl = document.createElement('div');
    collabControl.className = 'npf-r-collab-control';
    const collabLabel = document.createElement('div');
    collabLabel.className = 'npf-r-label';
    collabLabel.textContent = 'コラボ相手で絞り込み';
    const collabRow = document.createElement('div');
    collabRow.className = 'npf-r-collab-row';
    const collabInput = document.createElement('input');
    collabInput.id = 'npf-r-collab-input';
    collabInput.className = 'npf-r-input npf-r-collab-input';
    collabInput.type = 'text';
    collabInput.placeholder = '名前を入力（例：伊波ライ）';
    collabInput.setAttribute('list', 'npf-r-collab-options');
    collabInput.autocomplete = 'off';
    collabInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); applyResearchCollaboratorInput(); }
      if (e.key === 'Escape') { collabInput.value = research.collaboratorFilter || ''; collabInput.blur(); }
    });
    const collabApply = document.createElement('button');
    collabApply.type = 'button';
    collabApply.className = 'npf-r-btn npf-r-collab-apply';
    collabApply.textContent = '絞り込む';
    collabApply.addEventListener('click', applyResearchCollaboratorInput);
    const collabOptions = document.createElement('datalist');
    collabOptions.id = 'npf-r-collab-options';
    const collabSuggestions = document.createElement('div');
    collabSuggestions.id = 'npf-r-collab-suggestions';
    collabSuggestions.className = 'npf-r-collab-suggestions';
    collabRow.append(collabInput, collabApply);
    const collabExclude = document.createElement('button');
    collabExclude.type = 'button'; collabExclude.className = 'npf-r-btn';
    collabExclude.textContent = '− 入力した相手を除外';
    collabExclude.style.cssText = 'margin-top:6px;';
    collabExclude.addEventListener('click', excludeResearchCollaboratorInput);
    const collabHint = document.createElement('div'); collabHint.className = 'npf-r-filter-hint';
    collabHint.textContent = '相手をタップ：紫 ✓ 絞り込み → 赤 − 除外 → 未選択。複数の絞り込みはOR、除外を優先。全期間履歴は最後に選んだ相手を検索します。';
    const collabSelected = document.createElement('div');
    collabSelected.id = 'npf-r-collab-selected'; collabSelected.className = 'npf-r-collab-suggestions';
    collabSelected.hidden = true;
    const groupLabel = document.createElement('div');
    groupLabel.className = 'npf-r-label';
    groupLabel.textContent = 'コラボ相手の所属で絞り込み';
    const groupHint = document.createElement('div');
    groupHint.className = 'npf-r-filter-hint';
    groupHint.id = 'npf-r-collab-group-hint';
    groupHint.textContent = '所属フィルターを選ぶとWikiの現所属者名簿を確認します。';
    const groupButtons = document.createElement('div');
    groupButtons.className = 'npf-r-collab-suggestions';
    for (const [group, label] of Object.entries(RESEARCH_COLLAB_GROUPS)) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'npf-r-collab-quick npf-r-collab-group';
      b.dataset.collabGroup = group;
      b.textContent = `🤝 ${label}`;
      b.addEventListener('click', () => cycleResearchCollaboratorGroup(group));
      groupButtons.appendChild(b);
    }
    collabControl.append(collabLabel, collabHint, collabRow, collabExclude, collabOptions, collabSuggestions, collabSelected, groupLabel, groupHint, groupButtons);
    body.appendChild(collabControl);

    const activeCollab = document.createElement('button');
    activeCollab.id = 'npf-r-collab-active';
    activeCollab.type = 'button';
    activeCollab.className = 'npf-r-active-collab';
    activeCollab.hidden = true;
    activeCollab.addEventListener('click', () =>
      removeResearchCollaboratorSelection(normalizeCollaboratorName(research.collaboratorFilter)));
    body.appendChild(activeCollab);
    const collabHistory = document.createElement('div');
    collabHistory.id = 'npf-r-collab-history';
    collabHistory.className = 'npf-r-collab-history';
    body.appendChild(collabHistory);
    updateResearchCollaboratorFilterUi();
    renderResearchCollaboratorHistory();

    const label1 = document.createElement('div'); label1.className = 'npf-r-label'; label1.textContent = '分類で絞り込み（複数の絞り込みはOR・除外は優先）'; body.appendChild(label1);
    const tagHint = document.createElement('div'); tagHint.className = 'npf-r-filter-hint';
    tagHint.textContent = 'タップ：紫 ✓ 絞り込み → 赤 − 除外 → 未選択'; body.appendChild(tagHint);
    const tags = document.createElement('div'); tags.className = 'npf-r-tags';
    for (const tag of RESEARCH_TAGS) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'npf-r-filter'; b.dataset.tag = tag;
      refreshResearchCategoryButton(b);
      b.addEventListener('click', () => {
        cycleResearchCategory(tag);
        refreshResearchCategoryButton(b);
        applyResearchFilters();
      });
      tags.appendChild(b);
    }
    body.appendChild(tags);

    // Local game filter: Holodex/Wiki metadata already acquired for these cards.
    const gameLabel=document.createElement('div');gameLabel.className='npf-r-label';
    gameLabel.textContent='ゲームタイトルで絞り込み（複数選択はOR）';body.append(gameLabel);
    const gameHint=document.createElement('div');gameHint.id='npf-r-game-hint';
    gameHint.className='npf-r-filter-hint';body.append(gameHint);
    const gameRow=document.createElement('div');gameRow.className='npf-r-collab-row';
    const gameInput=document.createElement('input');gameInput.id='npf-r-game-input';
    gameInput.className='npf-r-input npf-r-collab-input';gameInput.type='text';
    gameInput.placeholder='ゲーム名（例：VALORANT）';gameInput.autocomplete='off';
    const addGame=()=>{const name=gameInput.value.trim();if(name)cycleResearchGame(name);gameInput.value='';};
    gameInput.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();addGame();}});
    const gameApply=document.createElement('button');gameApply.type='button';
    gameApply.className='npf-r-btn npf-r-collab-apply';gameApply.textContent='追加';
    gameApply.addEventListener('click',addGame);gameRow.append(gameInput,gameApply);
    body.append(gameRow);
    const gameSuggestions=document.createElement('div');gameSuggestions.id='npf-r-game-suggestions';
    gameSuggestions.className='npf-r-collab-suggestions';body.append(gameSuggestions);
    updateResearchGameSuggestions();

    const include = document.createElement('input');
    include.id = 'npf-r-include'; include.className = 'npf-r-input'; include.type = 'text'; include.placeholder = '含むキーワード（例：VALO）';
    include.addEventListener('input', () => { research.includeText = include.value; applyResearchFilters(); });
    body.appendChild(include);
    const exclude = document.createElement('input');
    exclude.id = 'npf-r-exclude'; exclude.className = 'npf-r-input'; exclude.type = 'text'; exclude.placeholder = '除外キーワード（例：VALO, APEX）';
    exclude.addEventListener('input', () => { research.excludeText = exclude.value; applyResearchFilters(); });
    body.appendChild(exclude);

    const actions = document.createElement('div'); actions.className = 'npf-r-actions';
    const csv = document.createElement('button'); csv.type = 'button'; csv.className = 'npf-r-btn primary'; csv.textContent = '📋 表示中をCSVコピー';
    csv.addEventListener('click', () => void copyResearchCsv());
    const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'npf-r-btn'; reset.textContent = 'リセット';
    reset.addEventListener('click', () => {
      research.activeTags.clear(); research.excludedTags.clear(); research.gameIncluded.clear(); research.gameExcluded.clear(); research.includeText = ''; research.excludeText = ''; research.collaboratorFilter = '';
      research.collaboratorIncluded.clear(); research.collaboratorExcluded.clear();
      research.collaboratorGroupIncluded.clear(); research.collaboratorGroupExcluded.clear();
      research.collaboratorChannel = ''; research.collabHistoryToken++; research.collabHistoryRows = []; research.collabHistoryYears = []; research.collabHistoryYearStats = {}; research.collabHistoryHolodexCount = 0; research.collabHistoryWikiCount = 0; research.collabHistoryResolveNote = ''; research.collabHistoryLoading = false;
      include.value = ''; exclude.value = ''; const gameInputNow=$('#npf-r-game-input'); if(gameInputNow) gameInputNow.value='';
      const collabInputNow = $('#npf-r-collab-input'); if (collabInputNow) collabInputNow.value = '';
      $$('.npf-r-filter', panel).forEach(refreshResearchCategoryButton);
      updateResearchCollaboratorFilterUi();
      renderResearchCollaboratorHistory();
      applyResearchFilters();
    });
    const rescan = document.createElement('button'); rescan.type = 'button'; rescan.className = 'npf-r-btn'; rescan.textContent = '再解析・再取得';
    rescan.title = '表示中カードを再解析し、Holodex未取得の動画は試行回数をリセットして再取得';
    rescan.id = 'npf-r-rescan';
    rescan.addEventListener('click', () => {
      // 明示的な「再取得」操作は、手動モードでも取得開始の意思表示と扱う。
      research.collectionActive = true;
      updateResearchCollectionControls();
      scanYoutubeResearchCards();
      if (research.holodexPaused && holodexCooldownRemainingMs() > 0) {
        retryMissingResearchMeta(); // 待機中は連打しても通信せず、残り時間だけ案内。
        return;
      }
      const count = retryMissingResearchMeta();
      toast(count ? `表示中を再解析し、Holodex未取得 ${count}件を再取得します` : '表示中を再解析しました（Holodex未取得なし）');
    });
    const wikiRetry = document.createElement('button'); wikiRetry.type = 'button'; wikiRetry.className = 'npf-r-btn'; wikiRetry.textContent = '↻ Wiki失敗分だけ再試行';
    wikiRetry.title = '取得エラーになった年別データだけ再取得。成功済みWikiとDBは維持します';
    wikiRetry.addEventListener('click', retryFailedResearchWiki);
    const wikiRefresh = document.createElement('button'); wikiRefresh.type = 'button'; wikiRefresh.className = 'npf-r-btn'; wikiRefresh.textContent = 'Wiki全件再照合';
    wikiRefresh.title = '手動で成功済みを含むWiki年別データを更新します。通常は押す必要はありません';
    wikiRefresh.addEventListener('click', () => void refreshResearchWiki());
    actions.append(csv, reset, rescan, wikiRetry, wikiRefresh); body.appendChild(actions);
    const note = document.createElement('div'); note.className = 'npf-r-note';
    note.textContent = '自動取得は初期OFF。取得したいライバーのチャンネルだけONにすると、その設定をNiji Cloudで全端末共有し、新規アーカイブを差分更新します。Wiki照合済み動画のコラボ相手はWikiの人物名を正とします。';
    body.appendChild(note);
    panel.appendChild(body);
    (document.body || document.documentElement).appendChild(panel);
    updateResearchCollectionControls();

    fab.addEventListener('click', () => {
      const open = !panel.classList.contains('npf-open');
      panel.classList.toggle('npf-open', open); fab.classList.toggle('npf-open', open);
      if (open) { scanYoutubeResearchCards(); updateResearchStatus(); void updateResearchDbStatus(); }
    });
    close.addEventListener('click', () => { if (isMobileYoutubeUi()) closeYoutubePanel(); else closeResearchPanel(); });
    return panel;
  }

  function handleResearchNavigation() {
    const active = isYoutubeResearchPage();
    const route = `${location.origin}${location.pathname}${location.search}`;
    if (research.collectionRoute && research.collectionRoute !== route) stopResearchCollection();
    research.collectionRoute = route;
    ensureResearchUi();
    const fab = $('#npf-research-fab');
    const panel = $('#npf-research-panel');
    if (fab) fab.style.setProperty('display', 'none', 'important');
    mobileResearchPageHint();
    if (!active && panel && !isMobileYoutubeUi()) closeResearchPanel();
    if (active) {
      scheduleResearchScan(250);
      const key = researchChannelKey();
      // 自動取得は初期OFF。ユーザーがこのチャンネルをONにした場合だけ開始する。
      // autoResearchChannels はNiji Cloudの共通設定として全端末で共有される。
      const shouldAutoCollect = !!(key && research.autoChannelKeys.has(key));
      if (shouldAutoCollect && !research.collectionActive && !research.holodexPaused)
        startResearchCollection();
    }
  }

  function startYoutubeResearch() {
    ensureResearchUi();
    handleResearchNavigation();
    if (!research.observer) {
      research.observer = new MutationObserver(mutations => {
        if (!isYoutubeResearchPage()) return;
        if (!isMobileYoutubeUi()) { scheduleResearchScan(120); return; }
        // Only genuine newly mounted cards trigger a mobile scan. The panel and
        // annotation bars mutate during status updates, so watching them loops.
        const selector = 'ytm-video-with-context-renderer, ytm-rich-item-renderer, ytm-compact-video-renderer, ytm-video-renderer, yt-lockup-view-model, ytd-video-renderer, ytd-grid-video-renderer, ytd-rich-item-renderer';
        const addedCards = mutations.some(m => {
          if (m.target?.closest?.('#npf-yt-panel, .npf-research-meta')) return false;
          return [...m.addedNodes].some(node => node.nodeType === 1 &&
            (node.matches?.(selector) || node.querySelector?.(selector)));
        });
        if (addedCards) scheduleResearchScan(160);
      });
      research.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    document.addEventListener('yt-navigate-finish', () => setTimeout(handleResearchNavigation, 180), true);
    window.addEventListener('popstate', () => setTimeout(handleResearchNavigation, 180), true);
  }

  function handleYoutubeNavigation() {
    if (!isYoutubeHost()) return;
    const id = currentYoutubeVideoId() || '';
    if (id !== youtubeLastVideoId) {
      youtubeLastVideoId = id;
      youtubeLiveClockResetForVideo();
      youtubeTimestampUi.manualOpen = false;
      youtubeTimestampUi.manualClosed = false;
      youtubeTimestampUi.videoId = id;
      youtubeTimestampUi.lastActiveSecond = -1;
      $('#npf-yt-ts-overlay')?.remove();
      $('#npf-yt-priority-comments')?.remove();
      $('#npf-yt-priority-overlay')?.remove();
      youtubePriorityOverlayUi.stamp = '';
      youtubePriorityOverlayUi.videoId = id;
      youtubePriorityOverlayUi.lastActive = -1;
      youtubePriorityOverlayUi.scrollTop = 0;
      resetYoutubePriorityBackground(id);
      youtubeBroadcastClockReset(id);
      closeYoutubePanel();
    }
    setTimeout(() => {
      createShell();
      ensureYoutubePanel();
      syncYoutubePanelVisibility();
      updateYoutubePanel();
      syncYoutubeTimestampFeature();
      syncYoutubeBroadcastClockFeature();
      syncYoutubeQuickSeekButtons();
      ensureYoutubeLiveClockMini();
    }, 180);
  }

  function startYoutubeHelper() {
    try {
      createShell();
      youtubeLiveClockInitialize();
      if(isYoutubePhoneSafariLayout())ensureYoutubeLiveClockMini();
      ensureYoutubePanel();
      handleYoutubeNavigation();
      syncYoutubeBroadcastClockFeature();
      syncYoutubeQuickSeekButtons();
      ensureYoutubeLiveClockMini();
      void applyYoutubeSeekHandoff();
      // Only one NIJI entry point on mobile. Research mounts as a tab inside it;
      // failures in archive initialization must not take down the proven mobile FAB.
      try {
        startYoutubeResearch();
        ensureMobileYoutubeResearchTab();
      } catch (error) {
        console.warn('[NRH] archive research initialization failed', error);
      }

      document.addEventListener('yt-navigate-finish', handleYoutubeNavigation, true);
      document.addEventListener('yt-navigate-finish', () => setTimeout(() => void applyYoutubeSeekHandoff(), 80), true);
      window.addEventListener('popstate', handleYoutubeNavigation, true);
      window.addEventListener('popstate', () => setTimeout(() => void applyYoutubeSeekHandoff(), 80), true);

      clearInterval(youtubeTimer);
      youtubeTimer = setInterval(() => {
        // Mobile YouTube can rebuild large DOM branches during SPA navigation.
        // NIJI is the single launcher, so restore both roots if either disappears.
        if (isMobileYoutubeUi()) {
          const fab = $('#npf-fab.npf-mobile-fab');
          const panel = $('#npf-yt-panel');
          if (!fab || !fab.isConnected || !panel || !panel.isConnected) {
            $('#npf-fab')?.remove();
            $('#npf-yt-panel')?.remove();
            createShell();
            ensureYoutubePanel();
          }
          const legacyChatFab = $('#marina-member-chat-search-button');
          if (legacyChatFab) legacyChatFab.style.setProperty('display', 'none', 'important');
        }
        const id = currentYoutubeVideoId() || '';
        if (id !== youtubeLastVideoId) handleYoutubeNavigation();
        if (isMobileYoutubeUi()) {
          const route = `${location.origin}${location.pathname}${location.search}`;
          if (route !== research.collectionRoute) handleResearchNavigation();
        }
        if(isYoutubePhoneSafariLayout())ensureYoutubeLiveClockMini();
        syncYoutubePanelVisibility();
        updateYoutubePanel();
        syncYoutubeTimestampFeature();
        syncYoutubeBroadcastClockFeature();
        syncYoutubeQuickSeekButtons();
        if(!isYoutubePhoneSafariLayout())ensureYoutubeLiveClockMini();
        if (research.holodexPaused || wikiRequestsPaused) updateResearchCooldownDisplay();
      }, 1000);
      ytBootBadge?.remove();
    } catch (err) {
      if (ytBootBadge) ytBootBadge.textContent = `NIJI 起動エラー: ${String(err?.message || err).slice(0, 110)}`;
      console.error('[NPF][YouTube boot]', err);
      const box = document.createElement('div');
      box.textContent = `Niji Helper 起動エラー: ${err?.message || err}`;
      box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#a4001f;color:#fff;padding:8px 10px;border-radius:8px;font:12px monospace;max-width:420px;';
      (document.body || document.documentElement).appendChild(box);
    }
  }


  // ---------- Cross-origin LiveClock transport / Twitch VOD ----------
  const LIVE_CLOCK_BRIDGE_KEY='nrh-liveclock-cross-origin-v1';
  const liveClockBridge={
    ready:false,starting:null,listenerId:null,handlers:new Set(),
    pollTimer:0,lastNonce:''
  };

  function liveClockBridgeCapable() {
    return typeof GM!=='undefined' &&
      typeof GM.setValue==='function' && typeof GM.getValue==='function';
  }

  function liveClockTransportReady(channel=null) {
    return !!channel || liveClockBridge.ready;
  }

  function liveClockBridgeDispatch(value) {
    if(!value || typeof value!=='object')return;
    const nonce=String(value.bridgeNonce||'');
    if(nonce && nonce===liveClockBridge.lastNonce)return;
    if(nonce)liveClockBridge.lastNonce=nonce;
    for(const handler of liveClockBridge.handlers){
      try{handler(value);}catch(error){
        console.debug('[NRH][LiveClock bridge handler]',String(error?.message||error));
      }
    }
  }

  async function liveClockBridgeStart(handler) {
    if(typeof handler==='function')liveClockBridge.handlers.add(handler);
    if(liveClockBridge.ready)return true;
    if(liveClockBridge.starting)return liveClockBridge.starting;
    liveClockBridge.starting=(async()=>{
      if(!liveClockBridgeCapable())return false;
      try{
        if(typeof GM.addValueChangeListener==='function'){
          liveClockBridge.listenerId=await GM.addValueChangeListener(
            LIVE_CLOCK_BRIDGE_KEY,
            (_key,_oldValue,newValue,remote)=>{
              if(remote)liveClockBridgeDispatch(newValue);
            }
          );
          liveClockBridge.ready=true;
          return true;
        }
        let initial=null;
        try{initial=await GM.getValue(LIVE_CLOCK_BRIDGE_KEY,null);}catch{}
        liveClockBridge.lastNonce=String(initial?.bridgeNonce||'');
        liveClockBridge.pollTimer=setInterval(async()=>{
          try{
            const value=await GM.getValue(LIVE_CLOCK_BRIDGE_KEY,null);
            if(value?.bridgeNonce && value.bridgeNonce!==liveClockBridge.lastNonce)
              liveClockBridgeDispatch(value);
          }catch{}
        },700);
        liveClockBridge.ready=true;
        return true;
      }catch(error){
        console.debug('[NRH][LiveClock bridge setup]',String(error?.message||error));
        return false;
      }
    })();
    const ok=await liveClockBridge.starting;
    liveClockBridge.starting=null;
    return ok;
  }

  function liveClockBridgeEmit(message) {
    if(!liveClockBridge.ready || !message || typeof message!=='object')return;
    const value={
      ...message,
      bridgeNonce:String(message.sender||'')+'-'+Date.now()+'-'+Math.random().toString(36).slice(2,9)
    };
    liveClockBridge.lastNonce=value.bridgeNonce;
    Promise.resolve(GM.setValue(LIVE_CLOCK_BRIDGE_KEY,value)).catch(error=>
      console.debug('[NRH][LiveClock bridge send]',String(error?.message||error)));
  }

  function isTwitchHost() {
    return /(^|\.)twitch\.tv$/i.test(location.hostname) && !/^clips\./i.test(location.hostname);
  }

  function currentTwitchVideoId() {
    if(!isTwitchHost())return '';
    const m=location.pathname.match(/^\/(?:videos\/|v\/|[^/]+\/videos\/|[^/]+\/v\/)(\d+)(?:\/|$)/i);
    return m?m[1]:'';
  }

  function twitchVideoElement() {
    const videos=[...document.querySelectorAll('video')];
    if(!videos.length)return null;
    const playing=videos.find(v=>!v.paused&&v.readyState>=1);
    if(playing)return playing;
    const visible=videos.find(v=>{
      const r=v.getBoundingClientRect();
      return r.width>260&&r.height>140;
    });
    return visible||videos[0];
  }

  const TWITCH_GQL_CLIENT_ID='kimne78kx3ncx6brgo4mv6wki5h1ko';
  const TWITCH_LC_CORRECTIONS_KEY='nrh-liveclock-twitch-corrections-v1';
  const twitchLiveClock={
    tabId:'nrh-tw-'+Math.random().toString(36).slice(2)+'-'+Date.now(),
    videoId:'',markedVideoId:'',startMs:null,metaSource:'',broadcastType:'',
    metadataBusy:false,lastMetadataAt:0,boundVideo:null,peers:new Map(),
    status:'',lastSyncToken:'',suppressedSeek:null,autoSeekTimer:0,
    pendingSync:null,tick:null
  };

  function twitchCorrection(videoId=currentTwitchVideoId()) {
    if(!/^\d+$/.test(String(videoId||'')))return 0;
    try{
      const values=JSON.parse(localStorage.getItem(TWITCH_LC_CORRECTIONS_KEY)||'{}');
      const n=Number(values?.[videoId]?.offset||0);
      return Number.isFinite(n)&&Math.abs(n)<=3600?Math.round(n*1000)/1000:0;
    }catch{return 0;}
  }

  function twitchSaveCorrection(videoId,offset) {
    if(!/^\d+$/.test(String(videoId||'')))return;
    const safe=Math.max(-3600,Math.min(3600,Math.round(Number(offset||0)*1000)/1000));
    if(!Number.isFinite(safe))return;
    try{
      const values=JSON.parse(localStorage.getItem(TWITCH_LC_CORRECTIONS_KEY)||'{}');
      const next=values&&typeof values==='object'&&!Array.isArray(values)?values:{};
      next[videoId]={offset:safe,updatedAt:Date.now()};
      const rows=Object.entries(next)
        .filter(([id,row])=>/^\d+$/.test(id)&&Number.isFinite(Number(row?.offset)))
        .sort((a,b)=>Number(b[1]?.updatedAt||0)-Number(a[1]?.updatedAt||0))
        .slice(0,120);
      localStorage.setItem(TWITCH_LC_CORRECTIONS_KEY,JSON.stringify(Object.fromEntries(rows)));
    }catch{}
  }

  function twitchSuppressSeek(video,target) {
    twitchLiveClock.suppressedSeek={video,target,until:Date.now()+2400};
  }

  function twitchIsSuppressedSeek(video) {
    const row=twitchLiveClock.suppressedSeek;
    return !!(row&&row.video===video&&Date.now()<row.until&&
      Number.isFinite(video?.currentTime)&&Math.abs(video.currentTime-row.target)<1.5);
  }

  function twitchAdjustCorrection(delta=0,reset=false) {
    const id=currentTwitchVideoId(),video=twitchVideoElement();
    if(!id||!video||!Number.isFinite(video.currentTime))return;
    const old=twitchCorrection(id);
    const next=reset?0:Math.max(-3600,Math.min(3600,old+delta));
    twitchSaveCorrection(id,next);
    const change=next-old;
    if(Math.abs(change)>0.0001){
      const target=Math.max(0,Math.min(Number.isFinite(video.duration)?video.duration:Infinity,
        video.currentTime+change));
      twitchSuppressSeek(video,target);
      try{video.currentTime=target;}catch{}
    }
    twitchLiveClockRefreshUi();
  }

  async function twitchResolveStart(videoId=currentTwitchVideoId()) {
    const stateTw=twitchLiveClock;
    if(!videoId||stateTw.videoId!==videoId||stateTw.metadataBusy)return;
    if(Number.isFinite(stateTw.startMs))return;
    if(Date.now()-stateTw.lastMetadataAt<15000)return;
    stateTw.lastMetadataAt=Date.now();
    stateTw.metadataBusy=true;
    stateTw.status='Twitchの実配信開始時刻を取得中…';
    twitchLiveClockRefreshUi();
    try{
      const query='query NRHVideo { video(id: "'+videoId+'") {'+
        ' id createdAt recordedAt publishedAt broadcastType lengthSeconds } }';
      const res=await gmRequest({
        method:'POST',url:'https://gql.twitch.tv/gql',
        headers:{
          'Client-ID':TWITCH_GQL_CLIENT_ID,
          'Content-Type':'application/json',
          'Accept':'application/json'
        },
        data:JSON.stringify({query}),responseType:'text',timeout:15000
      });
      if(Number(res?.status||0)<200||Number(res?.status||0)>=300)
        throw new Error('HTTP '+String(res?.status||0));
      let body={};
      try{body=JSON.parse(res.responseText||res.response||'{}');}
      catch{throw new Error('JSON解析失敗');}
      const row=body?.data?.video;
      if(!row||String(row.id||'')!==videoId)throw new Error('VOD情報なし');
      const type=String(row.broadcastType||'').toUpperCase();
      stateTw.broadcastType=type;
      if(type && type!=='ARCHIVE')
        throw new Error(type==='HIGHLIGHT'?'ハイライトは未対応':'過去配信VODではありません');
      const raw=row.recordedAt||row.createdAt;
      const ms=Date.parse(String(raw||''));
      if(!Number.isFinite(ms)||ms<Date.UTC(2010,0,1)||ms>Date.now()+60000)
        throw new Error('開始時刻が不正');
      if(stateTw.videoId!==videoId)return;
      stateTw.startMs=ms;
      stateTw.metaSource=row.recordedAt?'Twitch recordedAt':'Twitch createdAt';
      stateTw.status='実配信開始時刻を取得しました';
      const pending=stateTw.pendingSync;
      stateTw.pendingSync=null;
      if(pending&&stateTw.markedVideoId===videoId)twitchLiveClockReceiveSync(pending);
    }catch(error){
      if(stateTw.videoId===videoId){
        stateTw.startMs=null;
        stateTw.status='開始時刻を取得できません：'+String(error?.message||error);
      }
    }finally{
      stateTw.metadataBusy=false;
      twitchLiveClockRefreshUi();
    }
  }

  function twitchLiveClockIsMarked() {
    const id=currentTwitchVideoId();
    return !!id&&twitchLiveClock.markedVideoId===id;
  }

  function twitchLiveClockEmit(kind,fields={}) {
    if(!liveClockBridge.ready)return;
    liveClockBridgeEmit({
      app:'nrh-liveclock-v1',kind,sender:twitchLiveClock.tabId,
      platform:'twitch',videoId:currentTwitchVideoId()||'',at:Date.now(),...fields
    });
  }

  function twitchLiveClockAnnounce() {
    if(!liveClockBridge.ready)return;
    twitchLiveClockEmit('presence',{
      marked:twitchLiveClockIsMarked(),
      startMs:twitchLiveClock.videoId===currentTwitchVideoId()?twitchLiveClock.startMs:null
    });
  }

  function twitchLiveClockPeerCount() {
    let count=0;const now=Date.now();
    for(const [id,peer] of twitchLiveClock.peers){
      if(now-peer.at>12000){twitchLiveClock.peers.delete(id);continue;}
      if(peer.marked)count++;
    }
    return count;
  }

  function twitchLiveClockSyncFromThisTab({automatic=false}={}) {
    const stateTw=twitchLiveClock;
    if(!twitchLiveClockIsMarked()){
      if(!automatic)stateTw.status='先にこのTwitchタブを同期対象にしてください';
      twitchLiveClockRefreshUi();return false;
    }
    const id=currentTwitchVideoId(),video=twitchVideoElement();
    if(!id||!video||!Number.isFinite(video.currentTime)||!Number.isFinite(stateTw.startMs)){
      if(!automatic){
        stateTw.status='配信開始時刻を取得できていません';
        void twitchResolveStart(id);
        twitchLiveClockRefreshUi();
      }
      return false;
    }
    const wallMs=stateTw.startMs+(video.currentTime-twitchCorrection(id))*1000;
    twitchLiveClockEmit('sync',{
      token:stateTw.tabId+'-'+Date.now()+'-'+Math.random().toString(36).slice(2,8),
      wallMs,sourcePlaying:!video.paused,
      sourceRate:Number.isFinite(video.playbackRate)?video.playbackRate:1
    });
    stateTw.status=(automatic?'再生位置の変更を自動同期しました':'このTwitchタブを基準に同期しました')+
      ' ／ 他 '+twitchLiveClockPeerCount()+'タブ';
    twitchLiveClockRefreshUi();
    return true;
  }

  function twitchLiveClockReceiveSync(message) {
    const stateTw=twitchLiveClock;
    if(!twitchLiveClockIsMarked()||stateTw.lastSyncToken===message.token)return;
    if(typeof message.token!=='string'||message.token.length>150)return;
    const now=Date.now(),wallMs=Number(message.wallMs);
    if(!Number.isFinite(wallMs)||wallMs<Date.UTC(2010,0,1)||
       wallMs>now+86400000||Math.abs(now-Number(message.at))>30000)return;
    if(!Number.isFinite(stateTw.startMs)){
      stateTw.pendingSync=message;
      stateTw.status='開始時刻の取得後に同期します';
      void twitchResolveStart();
      twitchLiveClockRefreshUi();
      return;
    }
    const video=twitchVideoElement(),id=currentTwitchVideoId();
    if(!video||!Number.isFinite(video.duration)||video.duration<=0)return;
    const elapsedMs=message.sourcePlaying
      ?Math.max(0,Math.min(2000,now-Number(message.at)))*
        (Number.isFinite(message.sourceRate)?Math.max(.25,Math.min(4,message.sourceRate)):1)
      :0;
    const target=(wallMs+elapsedMs-stateTw.startMs)/1000+twitchCorrection(id);
    if(!Number.isFinite(target)||target<0||target>video.duration){
      stateTw.status='同期範囲外：その実時刻はこのTwitch VODにありません';
      twitchLiveClockRefreshUi();return;
    }
    stateTw.lastSyncToken=message.token;
    twitchSuppressSeek(video,target);
    clearTimeout(stateTw.autoSeekTimer);stateTw.autoSeekTimer=0;
    try{
      video.currentTime=target;
      stateTw.status='同期しました：'+formatClock(target);
    }catch{
      stateTw.status='Twitchの再生位置を変更できませんでした';
    }
    twitchLiveClockRefreshUi();
  }

  function twitchLiveClockHandleMessage(msg) {
    const stateTw=twitchLiveClock;
    if(!msg||msg.app!=='nrh-liveclock-v1'||
       msg.sender===stateTw.tabId||typeof msg.sender!=='string')return;
    if(msg.kind==='hello'){
      twitchLiveClockAnnounce();
    }else if(msg.kind==='presence'){
      stateTw.peers.set(msg.sender,{
        at:Date.now(),marked:msg.marked===true,
        platform:String(msg.platform||'').slice(0,16),
        videoId:String(msg.videoId||'').slice(0,48)
      });
      twitchLiveClockRefreshUi();
    }else if(msg.kind==='sync'){
      twitchLiveClockReceiveSync(msg);
    }
  }

  function twitchLiveClockOnSeeked(event) {
    const video=event?.currentTarget,stateTw=twitchLiveClock;
    if(!liveClockBridge.ready||!twitchLiveClockIsMarked()||document.hidden||
       video!==twitchVideoElement()||twitchIsSuppressedSeek(video))return;
    const id=currentTwitchVideoId();
    clearTimeout(stateTw.autoSeekTimer);
    let attempts=0;
    const send=()=>{
      stateTw.autoSeekTimer=0;
      if(!liveClockBridge.ready||!twitchLiveClockIsMarked()||
         currentTwitchVideoId()!==id||twitchVideoElement()!==video||
         document.hidden||twitchIsSuppressedSeek(video))return;
      if(twitchLiveClockSyncFromThisTab({automatic:true}))return;
      if(++attempts<7)stateTw.autoSeekTimer=setTimeout(send,550);
    };
    stateTw.autoSeekTimer=setTimeout(send,130);
  }

  function twitchLiveClockResetVideo(nextId='') {
    const stateTw=twitchLiveClock;
    if(stateTw.boundVideo)
      stateTw.boundVideo.removeEventListener('seeked',twitchLiveClockOnSeeked);
    stateTw.boundVideo=null;
    stateTw.videoId=nextId;stateTw.startMs=null;stateTw.metaSource='';
    stateTw.broadcastType='';stateTw.metadataBusy=false;stateTw.lastMetadataAt=0;
    stateTw.pendingSync=null;stateTw.suppressedSeek=null;
    clearTimeout(stateTw.autoSeekTimer);stateTw.autoSeekTimer=0;
    if(stateTw.markedVideoId&&stateTw.markedVideoId!==nextId){
      stateTw.markedVideoId='';
      stateTw.status='VODが切り替わったため同期対象を解除しました';
      twitchLiveClockAnnounce();
    }
  }

  const TWITCH_LC_COLLAPSED_KEY='npf_twitch_liveclock_collapsed_v1';

  function ensureTwitchLiveClockUi() {
    let root=document.getElementById('npf-twitch-liveclock');
    if(root)return root;
    root=document.createElement('section');
    root.id='npf-twitch-liveclock';
    root.style.cssText=[
      'position:fixed','right:14px','bottom:14px','z-index:2147483500',
      'width:260px','padding:10px','border-radius:12px',
      'background:rgba(18,18,22,.94)','color:#fff',
      'box-shadow:0 4px 18px rgba(0,0,0,.45)','font:12px/1.35 system-ui,sans-serif',
      'transition:width .14s ease,padding .14s ease'
    ].join(';');

    const head=document.createElement('div');
    head.id='npf-twitch-liveclock-head';
    head.style.cssText='display:flex;align-items:center;gap:8px;min-width:0;';
    const title=document.createElement('div');
    title.id='npf-twitch-liveclock-title';
    title.style.cssText='font-weight:800;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    const collapse=document.createElement('button');
    collapse.id='npf-twitch-liveclock-collapse';
    collapse.type='button';
    collapse.setAttribute('aria-label','Twitch同期パネルを折りたたむ');
    collapse.title='折りたたむ / 展開';
    collapse.style.cssText=[
      'border:0','background:transparent','color:#fff','padding:2px 4px',
      'font:800 15px/1 system-ui','cursor:pointer','opacity:.9','flex:none'
    ].join(';');
    head.append(title,collapse);

    const body=document.createElement('div');
    body.id='npf-twitch-liveclock-body';
    body.style.cssText='margin-top:7px;';

    const clock=document.createElement('div');
    clock.id='npf-twitch-liveclock-clock';
    clock.style.cssText='font-size:18px;font-weight:800;font-variant-numeric:tabular-nums;margin-bottom:7px;';
    const buttons=document.createElement('div');
    buttons.style.cssText='display:flex;gap:5px;flex-wrap:wrap;';
    const button=(id,label)=>{
      const b=document.createElement('button');b.id=id;b.type='button';b.textContent=label;
      b.style.cssText='border:0;border-radius:8px;padding:6px 8px;background:#9147ff;color:white;font:700 11px system-ui;cursor:pointer;';
      return b;
    };
    const mark=button('npf-twitch-liveclock-mark','🔗 同期対象');
    const sync=button('npf-twitch-liveclock-sync','🕒 同期');
    const back=button('npf-twitch-liveclock-back','−1秒');
    const ahead=button('npf-twitch-liveclock-ahead','+1秒');
    const reset=button('npf-twitch-liveclock-reset','補正0');
    buttons.append(mark,sync,back,ahead,reset);
    const status=document.createElement('div');
    status.id='npf-twitch-liveclock-status';
    status.style.cssText='margin-top:7px;opacity:.82;white-space:normal;';
    body.append(clock,buttons,status);
    root.append(head,body);
    (document.body||document.documentElement).appendChild(root);

    const applyCollapsed=collapsed=>{
      root.dataset.collapsed=collapsed?'1':'0';
      body.hidden=!!collapsed;
      root.style.width=collapsed?'150px':'260px';
      root.style.padding=collapsed?'8px 9px':'10px';
      title.textContent=collapsed?'🕒 Twitch同期':'🕒 NIJI 配信時刻同期 / Twitch';
      collapse.textContent=collapsed?'▸':'−';
      collapse.setAttribute('aria-label',collapsed?'Twitch同期パネルを展開':'Twitch同期パネルを折りたたむ');
      try{localStorage.setItem(TWITCH_LC_COLLAPSED_KEY,collapsed?'1':'0');}catch{}
    };
    let collapsed=false;
    try{collapsed=localStorage.getItem(TWITCH_LC_COLLAPSED_KEY)==='1';}catch{}
    applyCollapsed(collapsed);
    collapse.addEventListener('click',()=>applyCollapsed(root.dataset.collapsed!=='1'));

    mark.addEventListener('click',()=>{
      const id=currentTwitchVideoId(),video=twitchVideoElement();
      if(!liveClockBridge.ready){
        twitchLiveClock.status='タブ間通信の準備中です';
      }else if(twitchLiveClockIsMarked()){
        twitchLiveClock.markedVideoId='';
        twitchLiveClock.status='同期対象を解除しました';
      }else if(!id||!video||!Number.isFinite(video.duration)||video.duration<=0){
        twitchLiveClock.status='再生できるTwitch VODを開いてください';
      }else{
        twitchLiveClock.markedVideoId=id;
        twitchLiveClock.status='同期対象としてマークしました';
        void twitchResolveStart(id);
      }
      twitchLiveClockAnnounce();
      twitchLiveClockEmit('hello');
      twitchLiveClockRefreshUi();
    });
    sync.addEventListener('click',()=>twitchLiveClockSyncFromThisTab());
    back.addEventListener('click',()=>twitchAdjustCorrection(-1));
    ahead.addEventListener('click',()=>twitchAdjustCorrection(1));
    reset.addEventListener('click',()=>twitchAdjustCorrection(0,true));
    return root;
  }

  function twitchLiveClockRefreshUi() {
    const root=ensureTwitchLiveClockUi();
    const id=currentTwitchVideoId(),video=twitchVideoElement();
    const isVod=!!id;
    root.style.display=isVod?'block':'none';
    if(!isVod)return;
    const clock=document.getElementById('npf-twitch-liveclock-clock');
    const mark=document.getElementById('npf-twitch-liveclock-mark');
    const sync=document.getElementById('npf-twitch-liveclock-sync');
    const status=document.getElementById('npf-twitch-liveclock-status');
    const readyVideo=!!(video&&Number.isFinite(video.duration)&&video.duration>0);
    const readyClock=Number.isFinite(twitchLiveClock.startMs);
    const marked=twitchLiveClockIsMarked();
    if(clock){
      if(readyClock&&video&&Number.isFinite(video.currentTime)){
        const ms=twitchLiveClock.startMs+Math.max(0,video.currentTime)*1000;
        clock.textContent=new Intl.DateTimeFormat('ja-JP',{
          timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',second:'2-digit',
          hour12:false,hourCycle:'h23'
        }).format(new Date(ms));
      }else clock.textContent='--:--:--';
    }
    if(mark){
      mark.disabled=!liveClockBridge.ready||!readyVideo;
      mark.textContent=marked?'✅ 同期対象を解除':'🔗 同期対象';
      mark.style.opacity=mark.disabled?'.5':'1';
    }
    if(sync){
      sync.disabled=!liveClockBridge.ready||!marked||!readyVideo||!readyClock;
      sync.style.opacity=sync.disabled?'.5':'1';
    }
    if(status){
      const corr=twitchCorrection(id),peers=twitchLiveClockPeerCount();
      status.textContent=(marked?'このタブは同期対象':'このタブは未選択')+
        ' ／ 他 '+peers+'タブ'+
        (readyClock?' ／ 開始 '+new Intl.DateTimeFormat('ja-JP',{
          timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',second:'2-digit',
          hour12:false,hourCycle:'h23'
        }).format(new Date(twitchLiveClock.startMs)):' ／ 開始時刻待ち')+
        ' ／ 補正 '+(corr>=0?'+':'')+corr+'秒'+
        (twitchLiveClock.status?' ／ '+twitchLiveClock.status:'');
    }
  }

  function syncTwitchLiveClockFeature() {
    const id=currentTwitchVideoId(),stateTw=twitchLiveClock;
    if(id!==stateTw.videoId)twitchLiveClockResetVideo(id);
    ensureTwitchLiveClockUi();
    if(!id){twitchLiveClockRefreshUi();return;}
    const video=twitchVideoElement();
    if(video!==stateTw.boundVideo){
      stateTw.boundVideo?.removeEventListener('seeked',twitchLiveClockOnSeeked);
      stateTw.boundVideo=video;
      video?.addEventListener('seeked',twitchLiveClockOnSeeked,{passive:true});
    }
    if(!Number.isFinite(stateTw.startMs)&&!stateTw.metadataBusy&&
       Date.now()-stateTw.lastMetadataAt>=15000)
      void twitchResolveStart(id);
    twitchLiveClockRefreshUi();
  }

  function startTwitchLiveClock() {
    if(!isTwitchHost())return;
    ensureTwitchLiveClockUi();
    void liveClockBridgeStart(twitchLiveClockHandleMessage).then(ok=>{
      twitchLiveClock.status=ok?'YouTube / Twitch間の同期通信を開始しました':'タブ間通信を開始できません';
      twitchLiveClockEmit('hello');
      twitchLiveClockAnnounce();
      syncTwitchLiveClockFeature();
    });
    syncTwitchLiveClockFeature();
    twitchLiveClock.tick=setInterval(()=>{
      syncTwitchLiveClockFeature();
      if(twitchLiveClockIsMarked())twitchLiveClockAnnounce();
    },1000);
    document.addEventListener('visibilitychange',()=>{
      if(!document.hidden){syncTwitchLiveClockFeature();twitchLiveClockAnnounce();}
    });
    window.addEventListener('pagehide',()=>{
      twitchLiveClock.markedVideoId='';
      twitchLiveClockAnnounce();
      clearInterval(twitchLiveClock.tick);
      twitchLiveClock.tick=null;
    });
  }


  // ---------- boot ----------
  if (isTwitchHost()) {
    startTwitchLiveClock();
    console.info(`[Niji Research Helper] v${VERSION} Twitch LiveClock ready on ${location.hostname}`);
    return;
  }

  // スマホYouTube: GM.getValue (7回) / IndexedDB の応答を待つより先にボタンを起動。
  // 実機でここが待ち状態になると従来は「読み込み中」もボタンも出なくなりえた。
  // 起動したパネルは、保存済み設定の読込後に再描画する。
  const mobileYoutubeBoot = isMobileYoutubeUi();
  if (isYoutubeHost()) {
    installYoutubeCommentShortcut();
    installYoutubeNativeCommentAutoTranslate();
  }
  if (mobileYoutubeBoot) startYoutubeHelper();

  state.apiKey = await gmGet(KEY_API, '');
  const favoriteLoad = await loadFavoritesSafely();
  state.favoriteStorageReadable = favoriteLoad.ok;
  state.favoriteRevision = Number(favoriteLoad.rev||0);
  state.favoriteStorageStatus = favoriteLoad.status || '';
  state.favorites = favoriteLoad.value;
  if (favoriteLoad.recovered) console.info('[Niji Research Helper] channel favorites recovered from redundant storage');
  state.liverFavorites = await gmGet(KEY_LIVER_FAVS, []);
  state.settings = { ...DEFAULT_SETTINGS, ...(await gmGet(KEY_SETTINGS, DEFAULT_SETTINGS)) };
  refreshResearchSettingsFromState();
  await loadYoutubePriorityOverlayUi();
  state.syncPoints = await gmGet(KEY_SYNC, {});
  state.youtubeTimestampPins = await gmGet(KEY_YT_TS_PINS, {});
  state.calibration = await gmGet(KEY_CAL, {});
  state.preferenceRevision = Number(await gmGet(KEY_PREF_REV, 0) || 0);
  state.wikiCache = await gmGet(KEY_WIKI_CACHE, {});
  if (isYoutubeHost()) void cloudInitialize().catch(err => console.warn('[NRH][cloud init]', err));
  void favoriteCloudInitialize().catch(err => console.warn('[NRH][favorite cloud init]', err));
  void preferenceCloudInitialize().catch(err => console.warn('[NRH][preference cloud init]', err));
  void apiSecretInitialize().catch(err => console.warn('[NRH][API secret init]', err));

  if (!Array.isArray(state.favorites)) state.favorites = [];
  if (!Array.isArray(state.liverFavorites)) state.liverFavorites = [];
  if (!state.syncPoints || typeof state.syncPoints !== 'object' || Array.isArray(state.syncPoints)) state.syncPoints = {};
  if (!state.youtubeTimestampPins || typeof state.youtubeTimestampPins !== 'object' || Array.isArray(state.youtubeTimestampPins)) state.youtubeTimestampPins = {};
  if (!state.calibration || typeof state.calibration !== 'object' || Array.isArray(state.calibration)) state.calibration = {};
  if (!state.wikiCache || typeof state.wikiCache !== 'object' || Array.isArray(state.wikiCache)) state.wikiCache = {};

  if (isYoutubeHost()) {
    if (mobileYoutubeBoot) {
      // UIは起動済み。www.youtube.com のiPhoneでDB初期化待ちを起こさない。
      // IndexedDB のデータ・ストアは変更せず、必要な機能から既存DBへアクセスする。
      createShell();
      ensureYoutubePanel();
      updateYoutubePanel();
      if (isMobileYoutubeUi()) { void updateResearchDbStatus(); updateResearchStatus(); }
      handleResearchNavigation(); // Preferences loaded; enable opted-in channel.
    } else {
      await initResearchDb();
      startYoutubeHelper();
    }
  } else {
    createShell();
    bindCommentTimestamps();
    injectChannelFavorites();
    injectLiverFavorites();
    startObserver();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    refreshVisibleResearchWiki();
    if (state.preferenceCloudToken) void preferenceCloudSync({force:true});
    if (isYoutubeHost() && cloud.enabled) void cloudSyncShared({force:true});
    if (state.apiSecretReady) void apiSecretSync();
  });
  setInterval(() => {
    if (document.hidden) return;
    refreshVisibleResearchWiki();
    if (state.preferenceCloudToken) void preferenceCloudSync();
    if (isYoutubeHost() && cloud.enabled) void cloudSyncShared();
    if (state.apiSecretReady) void apiSecretSync();
  }, 60000);

  console.info(`[Niji Research Helper] v${VERSION} ready on ${location.hostname}`);
})();