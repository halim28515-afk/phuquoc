/* 여행 플래너 – 함께 편집: 여행을 Firebase(Firestore)에 올리고 링크로 여러 사람이 같이 고침 */
(function () {
  'use strict';
  const PQ = window.PQ;
  const TS = window.TripStore;
  const $ = sel => document.querySelector(sel);
  const esc = PQ.esc;

  const CFG_STORE = 'share-cfg';     // { p: 프로젝트 ID, k: 웹 API 키 } (이 기기에만 저장)
  const DEV_STORE = 'share-device';  // 이 기기 표시용 id
  const POLL_MS = 4000;              // 다른 사람 변경 확인 간격

  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
  const store = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* noop */ } };
  const getCfg = () => { const c = load(CFG_STORE, null); return c && c.p && c.k ? c : null; };
  const setCfg = c => store(CFG_STORE, c);
  const device = (() => { let d = load(DEV_STORE, ''); if (!d) { d = TS.uid() + TS.uid(); store(DEV_STORE, d); } return d; })();

  // 공유 id: 추측하기 어려운 24글자
  function newShareId() {
    const a = new Uint8Array(18);
    (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach((_, i) => { a[i] = Math.random() * 256; });
    return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  const b64e = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const b64d = s => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));

  // 서버에 올리는 내용: 공유 정보(share)는 빼고 여행 내용만
  function payload(t) {
    const c = Object.assign({}, t);
    delete c.share;
    delete c.updatedAt;
    return JSON.stringify(c);
  }
  // 짧은 지문 (내용이 바뀌었는지 비교용)
  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return h;
  }

  // ---------- Firestore REST ----------
  const fail = (code, detail) => { const e = new Error(code); e.code = code; e.detail = detail; return e; };
  const docUrl = (cfg, id, extra) => `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.p)}/databases/(default)/documents/trips/${encodeURIComponent(id)}?key=${encodeURIComponent(cfg.k)}${extra || ''}`;

  async function req(url, opts) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let r;
    try { r = await fetch(url, Object.assign({ signal: ctrl.signal }, opts)); }
    catch (e) { throw fail('net'); }
    finally { clearTimeout(timer); }
    if (r.status === 404) {
      const j = await r.json().catch(() => null);
      // 문서가 없는 것과 프로젝트·DB가 없는 것을 구분
      if (j && j.error && /database|project/i.test(j.error.message || '')) throw fail('setup', j.error.message);
      return null;
    }
    if (!r.ok) {
      const j = await r.json().catch(() => null);
      const g = (j && j.error) || {};
      throw fail(r.status === 403 || r.status === 401 || r.status === 400 ? 'perm' : 'http', [`HTTP ${r.status}`, g.status, g.message].filter(Boolean).join(' · '));
    }
    return r.json();
  }
  const fieldNum = f => (f && (f.integerValue != null ? Number(f.integerValue) : f.doubleValue != null ? Number(f.doubleValue) : 0)) || 0;

  async function fetchMeta(cfg, id) {
    const j = await req(docUrl(cfg, id, '&mask.fieldPaths=updatedAt&mask.fieldPaths=updatedBy'));
    if (!j) return null;
    const f = j.fields || {};
    return { rev: fieldNum(f.updatedAt), by: (f.updatedBy && f.updatedBy.stringValue) || '' };
  }
  async function fetchTrip(cfg, id) {
    const j = await req(docUrl(cfg, id));
    if (!j) return null;
    const f = j.fields || {};
    const raw = JSON.parse((f.data && f.data.stringValue) || 'null');
    return { rev: fieldNum(f.updatedAt), by: (f.updatedBy && f.updatedBy.stringValue) || '', raw };
  }
  async function pushTrip(cfg, id, text) {
    const rev = Date.now();
    await req(docUrl(cfg, id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: {
        data: { stringValue: text },
        updatedAt: { integerValue: String(rev) },
        updatedBy: { stringValue: device },
      } }),
    });
    return rev;
  }

  const errMsg = e => ({
    net: '인터넷에 연결되지 않아 함께 편집 내용을 주고받지 못했어요. 연결되면 다시 맞춰요.',
    perm: 'Firebase가 접근을 막았어요. Firestore 규칙과 API 키 설정을 확인하세요.',
    setup: 'Firebase 프로젝트 ID를 확인하거나 Firestore 데이터베이스를 먼저 만들어 주세요.',
  }[e.code] || '함께 편집 중 문제가 생겼어요.') + (e.detail ? `\n(Firebase 응답: ${e.detail})` : '');

  // ---------- 여행 내용 바꾸기 ----------
  // 화면이 들고 있는 여행 객체를 그대로 두고 내용만 바꿔야 편집 중인 화면이 안 깨짐
  function replaceInPlace(t, fresh) {
    const share = t.share;
    Object.keys(t).forEach(k => { delete t[k]; });
    Object.assign(t, fresh, { share });
  }

  // 동시에 고쳤을 때: 일정·지출·참여자는 id 기준으로 합치고, 같은 항목은 내 것을 씀
  function mergeTrip(remote, local) {
    const out = JSON.parse(JSON.stringify(remote));
    const byId = (a, b) => {
      const map = new Map();
      (a || []).forEach(x => map.set(x.id, x));
      (b || []).forEach(x => map.set(x.id, x));
      return [...map.values()];
    };
    ['name', 'city', 'country', 'start', 'end', 'currency', 'fx', 'fare', 'center'].forEach(k => { if (local[k] !== undefined) out[k] = local[k]; });
    out.days = Object.assign({}, remote.days);
    Object.keys(local.days || {}).forEach(d => {
      const r = remote.days[d] || [];
      const l = local.days[d] || [];
      const rIds = new Set(r.map(x => x.id));
      const lMap = new Map(l.map(x => [x.id, x]));
      out.days[d] = r.map(x => lMap.get(x.id) || x).concat(l.filter(x => !rIds.has(x.id)));
    });
    out.expenses = byId(remote.expenses, local.expenses);
    out.people = byId(remote.people, local.people);
    return out;
  }

  // ---------- 주고받기 ----------
  let busy = false, lastOk = 0, lastErr = null, errShown = '';

  async function syncNow() {
    const t = PQ.state;
    const cfg = getCfg();
    if (busy || !cfg || !t || !t.share || document.hidden) return;
    busy = true;
    try {
      const local = payload(t);
      const dirty = hash(local) !== t.share.h;
      const meta = await fetchMeta(cfg, t.share.id);
      if (!meta) {
        // 서버에서 지워졌으면 내 것을 다시 올림
        t.share.rev = await pushTrip(cfg, t.share.id, local);
        t.share.h = hash(local);
        TS.save();
      } else if (dirty) {
        let text = local;
        if (meta.rev > (t.share.rev || 0) && meta.by !== device) {
          // 그 사이 다른 사람도 고쳤으면 합쳐서 올림
          const remote = await fetchTrip(cfg, t.share.id);
          if (remote && remote.raw) {
            const merged = TS.normalize(mergeTrip(remote.raw, JSON.parse(local)));
            replaceInPlace(t, merged);
            text = payload(t);
            PQ.render();
          }
        }
        t.share.rev = await pushTrip(cfg, t.share.id, text);
        t.share.h = hash(text);
        TS.save();
      } else if (meta.rev > (t.share.rev || 0)) {
        // 다른 사람이 고친 내용 받기
        const remote = await fetchTrip(cfg, t.share.id);
        if (remote && remote.raw && PQ.state === t && hash(payload(t)) === t.share.h) {
          const fresh = TS.normalize(remote.raw);
          fresh.id = t.id;
          replaceInPlace(t, fresh);
          t.share.rev = remote.rev;
          t.share.h = hash(payload(t));
          TS.save();
          PQ.render();
          if (remote.by !== device) PQ.toast('함께 편집: 다른 사람이 고친 내용을 받았어요');
        }
      }
      lastOk = Date.now();
      lastErr = null;
      errShown = '';
    } catch (e) {
      lastErr = e;
      // 같은 오류는 한 번만 알림
      if (errShown !== e.code) { errShown = e.code; PQ.toast(errMsg(e).split('\n')[0]); }
    } finally {
      busy = false;
      if (!$('#shareSheet').hidden) renderSheet();
    }
  }
  setInterval(syncNow, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
  document.addEventListener('pq:trip', () => { lastErr = null; errShown = ''; setTimeout(syncNow, 300); });

  // ---------- 공유 시작 / 참여 ----------
  const linkFor = (cfg, id) => `${location.origin}${location.pathname}#join=${b64e(JSON.stringify({ p: cfg.p, k: cfg.k, s: id }))}`;

  async function startSharing() {
    const t = PQ.state;
    const cfg = getCfg();
    if (!cfg || !t || t.id === '__blank__') return;
    const btn = $('#btnShareStart');
    btn.disabled = true;
    try {
      const id = newShareId();
      const text = payload(t);
      const rev = await pushTrip(cfg, id, text);
      t.share = { id, rev, h: hash(text) };
      TS.save();
      lastOk = Date.now();
      PQ.render();
      PQ.toast('공유 링크를 만들었어요');
    } catch (e) {
      lastErr = e;
    } finally {
      btn.disabled = false;
      renderSheet();
    }
  }

  async function joinFromHash() {
    const m = /^#join=([A-Za-z0-9_-]+)$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    let info;
    try { info = JSON.parse(b64d(m[1])); } catch (e) { PQ.toast('공유 링크가 올바르지 않아요'); return; }
    if (!info || !info.p || !info.k || !info.s) { PQ.toast('공유 링크가 올바르지 않아요'); return; }
    const cfg = { p: info.p, k: info.k };
    PQ.toast('함께 편집할 여행을 불러오는 중…');
    try {
      const remote = await fetchTrip(cfg, info.s);
      if (!remote || !remote.raw) { PQ.toast('공유된 여행을 찾지 못했어요. 링크를 다시 받아 주세요.'); return; }
      setCfg(cfg);
      const trip = TS.normalize(remote.raw);
      const existing = TS.trips.find(x => (x.share && x.share.id === info.s) || x.id === trip.id);
      if (existing) {
        trip.id = existing.id;
        replaceInPlace(existing, trip);
        existing.share = { id: info.s, rev: remote.rev, h: hash(payload(existing)) };
        TS.save();
        PQ.openTrip(existing.id);
      } else {
        trip.share = { id: info.s, rev: remote.rev, h: hash(payload(trip)) };
        TS.addImported(trip, true);
        PQ.openTrip(trip.id);
      }
      PQ.toast(`‘${trip.name}’ 함께 편집을 시작했어요`);
    } catch (e) {
      PQ.toast(errMsg(e).split('\n')[0]);
    }
  }

  // ---------- 화면 ----------
  const fmtTime = ms => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

  function renderSheet() {
    const t = PQ.state;
    const cfg = getCfg();
    $('#shareSetup').hidden = !!cfg && !showSetup;
    $('#shareOff').hidden = !cfg || showSetup || !!(t && t.share);
    $('#shareOn').hidden = !cfg || showSetup || !(t && t.share);
    if (cfg && showSetup) { $('#fShareProject').value = cfg.p; $('#fShareKey').value = cfg.k; }
    if (cfg && t && t.share) {
      $('#shareLink').value = linkFor(cfg, t.share.id);
      $('#btnShareNative').hidden = !navigator.share;
    }
    $('#btnShareSetupEdit').parentElement.hidden = !cfg || showSetup;
    const st = $('#shareStatus');
    st.classList.toggle('warn', !!lastErr);
    st.textContent = lastErr ? errMsg(lastErr) : lastOk ? `${fmtTime(lastOk)} 맞춤 · 4초마다 다른 사람 변경을 확인해요` : '';
    st.hidden = !st.textContent;
  }

  let showSetup = false;
  $('#btnShare').addEventListener('click', () => {
    PQ.closeSheet('#menuSheet');
    showSetup = false;
    renderSheet();
    PQ.openSheet('#shareSheet');
  });
  $('#shareSetupForm').addEventListener('submit', e => {
    e.preventDefault();
    const p = $('#fShareProject').value.trim();
    const k = $('#fShareKey').value.trim();
    if (!p || !k) { PQ.toast('프로젝트 ID와 API 키를 모두 넣어 주세요'); return; }
    setCfg({ p, k });
    showSetup = false;
    lastErr = null;
    renderSheet();
    PQ.toast('Firebase 설정을 저장했어요');
  });
  $('#btnShareSetupEdit').addEventListener('click', () => { showSetup = true; renderSheet(); });
  $('#btnShareStart').addEventListener('click', startSharing);
  $('#btnShareCopy').addEventListener('click', () => {
    const box = $('#shareLink');
    const fallback = () => { box.select(); PQ.toast('링크를 길게 눌러 복사하세요'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(box.value).then(() => PQ.toast('링크를 복사했어요'), fallback);
    else fallback();
  });
  $('#btnShareNative').addEventListener('click', () => {
    navigator.share({ title: PQ.state.name, text: `‘${PQ.state.name}’ 여행 같이 편집해요`, url: $('#shareLink').value }).catch(() => {});
  });
  $('#btnShareStop').addEventListener('click', async () => {
    if (!await PQ.ask('이 폰에서 함께 편집을 끌까요? 여행은 이 폰에 그대로 남고, 다른 사람의 변경은 더 받지 않아요.', '끄기', true)) return;
    delete PQ.state.share;
    TS.save();
    PQ.render();
    renderSheet();
    PQ.toast('이 폰에서 함께 편집을 껐어요');
  });

  PQ.isShared = t => !!(t && t.share);
  joinFromHash();
  window.addEventListener('hashchange', joinFromHash);
})();
