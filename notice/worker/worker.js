// 해랑경희 알림 서버 (Cloudflare Workers 무료 요금제 + D1 데이터베이스)
// 앱 3개가 이 서버 하나를 같이 씁니다
//   학부모용  /notice/            관리용  /notice/admin.html      출결 태블릿  /notice/kiosk.html
// ─────────────────────────────────────────────
// 필요한 설정 (Cloudflare 대시보드 → 이 Worker → 설정 → 바인딩)
//   1) D1 데이터베이스 바인딩: 변수 이름 DB
//   2) 비밀 변수(Secret): ADMIN_PASSWORD  ← 관장님 비밀번호
//   3) (출석부 연동, 선택) 서비스 바인딩 ATT → haerang-attendance Worker, 비밀 변수 SYNC_KEY ← 출석부 서버와 같은 값
//   4) (행사 신청, 선택) 서비스 바인딩 TEAM → haerang-team Worker (SYNC_KEY 같은 값)
//      출석부 서버는 /sync/notify 로 '학부모님께 출석 보내기'를 부탁합니다 (사범님이 누를 때만)
// 표(테이블)와 푸시 서명 키는 처음 실행될 때 자동으로 만듭니다.
// ─────────────────────────────────────────────

const SITE = 'https://haerangtkd.github.io';
const BATCH = 6;                // 무료 요금제 CPU 한도(요청당 10ms) 안에서 한 번에 보낼 기기 수 — 나머지는 관리 화면이 나눠서 다시 부름
const MIN_STAY = 30 * 60 * 1000; // 등원 후 이 시간이 지나야 태블릿에서 하원 가능 (30분)
const RELATIONS = ['어머니', '아버지', '할머니', '할아버지', '고모', '이모', '엄마', '아빠', '삼촌']; // 2026-11-16 사용자: 어머니·아버지… (예전 엄마·아빠·삼촌도 받음)
// 2026-11-16 사용자: 어머니·아버지는 제자마다 한 분만 · 출결(등원·하원) 알림은 한 분에게만(기본 어머니, 도장이 바꿀 수 있음)
const relN = r => r === '엄마' ? '어머니' : r === '아빠' ? '아버지' : String(r || '');
const ONE_REL = ['어머니', '아버지'];
const relRank = r => ({ 어머니: 0, 아버지: 1 })[relN(r)] ?? 2;
function attPick(cands, chosen) { // 그 제자의 승인된 보호자 중 출결 알림 받을 한 분
  if (!cands.length) return null;
  const c = chosen && cands.find(p => p.id === chosen); if (c) return c; // 도장이 고른 분 (알림이 꺼져 있어도 다른 분께 안 감)
  // 2026-11-16 사용자: 저절로 다른 분께 넘기지 말고 도장이 고르게. 기본은 어머니, 어머니가 없으면 보호자가 한 분뿐일 때만 그분
  const m = cands.filter(p => relN(p.rel) === '어머니').sort((a, b) => (a.created || 0) - (b.created || 0))[0]; if (m) return m;
  return cands.length === 1 ? cands[0] : null;
}
async function attPicks(env, names) { // 이름 → 받는 보호자 id
  const at = (await kvj(env, 'attTo')) || {}, ps = await all(env, 'SELECT id, kids, rel, ep, created FROM parents WHERE ok = 1'), out = {};
  for (const k of names) { const p = attPick(ps.filter(x => J(x.kids, []).includes(k)), at[k]); if (p) out[k] = p.id; }
  return out;
}
const POST_TYPES = ['notice', 'journal', 'schedule', 'album', 'fee'];

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS parents (id TEXT PRIMARY KEY, tok TEXT UNIQUE, kids TEXT, rel TEXT, ph TEXT, ok INTEGER DEFAULT 0, created INTEGER, ep TEXT, p256 TEXT, auth TEXT)',
  'CREATE TABLE IF NOT EXISTS kids (name TEXT PRIMARY KEY, codes TEXT, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS att (day TEXT, name TEXT, tin TEXT, tout TEXT, PRIMARY KEY (day, name))',
  'CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, kind TEXT, title TEXT, body TEXT, date TEXT, target TEXT, photos TEXT, pin INTEGER DEFAULT 0, created INTEGER)',
  'CREATE INDEX IF NOT EXISTS posts_type ON posts (type, created)',
  'CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, full TEXT, thumb TEXT, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS fees (month TEXT, name TEXT, paid INTEGER, at INTEGER, PRIMARY KEY (month, name))',
  'CREATE TABLE IF NOT EXISTS fails (ip TEXT PRIMARY KEY, n INTEGER, until INTEGER)',
  'CREATE TABLE IF NOT EXISTS kiosks (tok TEXT PRIMARY KEY, created INTEGER)',
  // 알림 관리 로그인 (업무 앱 PIN으로 들어온 사람) — 2026-11-12
  'CREATE TABLE IF NOT EXISTS asess (tok TEXT PRIMARY KEY, mid TEXT, name TEXT, shared INTEGER, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS reads (post INTEGER, parent TEXT, at INTEGER, PRIMARY KEY (post, parent))',
  'CREATE TABLE IF NOT EXISTS acks (post INTEGER, parent TEXT, at INTEGER, PRIMARY KEY (post, parent))', // 학부모가 '확인했어요'를 누른 기록
  'CREATE TABLE IF NOT EXISTS replies (post INTEGER, kid TEXT, parent TEXT, rel TEXT, ans TEXT, at INTEGER, PRIMARY KEY (post, kid))', // 📩 봉투 답장 (제자마다 참가·불참, 2026-11-13)
  'CREATE TABLE IF NOT EXISTS famreq (id TEXT PRIMARY KEY, kids TEXT, rel TEXT, ph TEXT, by TEXT, at INTEGER)', // 학부모 앱 '도장에 가족 추가 요청'
  'CREATE TABLE IF NOT EXISTS kcodes (name TEXT PRIMARY KEY, code TEXT UNIQUE, created INTEGER)', // 제자 모드 개인 코드 (관장님이 도장에서 넣어 줌, 2026-11-14)
  'CREATE TABLE IF NOT EXISTS ksess (tok TEXT PRIMARY KEY, name TEXT, created INTEGER, seen INTEGER)',
  'CREATE TABLE IF NOT EXISTS kposts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, body TEXT, at INTEGER, del INTEGER DEFAULT 0)', // 선범단 커뮤니티 (선범단만, 글만)
  'CREATE TABLE IF NOT EXISTS kphotos (id TEXT PRIMARY KEY, name TEXT, img TEXT, at INTEGER)', // 📸 놀이터 사진관 사진 전시 — 친구들도 봄, 제자마다 한 장 (2026-11-20)
  'CREATE TABLE IF NOT EXISTS kgame (ym TEXT, g TEXT, name TEXT, v INTEGER, at INTEGER, PRIMARY KEY (ym, g, name))', // 🎮 우리 도장 놀이터 이번 달 최고 기록 (2026-11-17)
  'CREATE TABLE IF NOT EXISTS jlikes (post INTEGER, parent TEXT, at INTEGER, PRIMARY KEY (post, parent))', // 알림장 하트 (2026-11-19 사용자 요청)
  'CREATE TABLE IF NOT EXISTS jcmts (id INTEGER PRIMARY KEY AUTOINCREMENT, post INTEGER, parent TEXT, rel TEXT, kids TEXT, text TEXT, pub INTEGER DEFAULT 1, at INTEGER, upd INTEGER, del INTEGER DEFAULT 0)', // 알림장 댓글 (공개가 기본, 비공개 = 쓴 분과 도장만)
  'CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, name TEXT, kids TEXT, max INTEGER DEFAULT 2, off INTEGER DEFAULT 0, created INTEGER)', // 가정별 초대번호 (가입할 수 있는 휴대폰 수 제한)
];
let ready = false;
async function setup(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  // 나중에 추가한 칸: 등원 시각(숫자). 이미 있으면 무시
  try { await env.DB.prepare('ALTER TABLE att ADD COLUMN tin_at INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN urgent INTEGER DEFAULT 0').run(); } catch (_) {} // 긴급 공지
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN ask INTEGER DEFAULT 0').run(); } catch (_) {}    // '확인했어요' 받기
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN env INTEGER DEFAULT 0').run(); } catch (_) {}   // 📩 봉투로 보낸 글 (고른 제자만 · 참가/불참 답장)
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN ev TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN kmsg TEXT').run(); } catch (_) {} // 📩 봉투를 제자 앱에 보일 말 (2026-11-15)
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN dend TEXT').run(); } catch (_) {}                // 일정 끝나는 날 (여러 날 일정, 2026-11-13)
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN img TEXT').run(); } catch (_) {}                 // 일정 사진 (홈페이지에서 옮겨 온 photos/… 경로)                  // 일정 ↔ 업무 앱 행사 신청표 id (2026-11-13)
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN pubat INTEGER').run(); } catch (_) {}            // ⏰ 일정 예약 발행 시각 (이 때까지 학부모·홈페이지·제자 앱에 안 보임, 2026-11-24)
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN pnotify INTEGER DEFAULT 0').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE parents ADD COLUMN staff INTEGER DEFAULT 0').run(); } catch (_) {} // 👩‍🏫 지도진 휴대폰 (학부모 앱으로 알림 확인용, 2026-12-01)
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN tm TEXT').run(); } catch (_) {} // 🕐 일정 시간 (예: '18:40, 20:00' · '10:00~12:00' · '10:00 유아부, 13:00 초등부', 2026-12-01) // ⏰ 예약 발행될 때 학부모 알림 보내기
  try { await env.DB.prepare('ALTER TABLE parents ADD COLUMN inv TEXT').run(); } catch (_) {}               // 가입할 때 쓴 초대번호
  try { await env.DB.prepare('ALTER TABLE fails ADD COLUMN at INTEGER').run(); } catch (_) {} // 마지막으로 틀린 때 (잠금 시간 늘리기용)
  try { await env.DB.prepare('ALTER TABLE asess ADD COLUMN boss INTEGER DEFAULT 0').run(); } catch (_) {} // 업무 앱 관리자 (퇴관 원생은 관리자만)
  try { await env.DB.prepare('ALTER TABLE kids ADD COLUMN sid TEXT').run(); } catch (_) {} // 출석부 원생 id (2026-11-13 원생 한 명단)
  try { await env.DB.prepare('ALTER TABLE kids ADD COLUMN ano TEXT').run(); } catch (_) {} // 출석부에서 가져온 출결번호 (바뀌면 이것만 바꿈)
  for (const c of ['ep TEXT', 'p256 TEXT', 'auth TEXT']) try { await env.DB.prepare('ALTER TABLE ksess ADD COLUMN ' + c).run(); } catch (_) {} // 제자 앱 휴대폰 알림 (2026-11-15)
  ready = true;
}

export default {
  async fetch(req, env, ctx) {
    req._ctx = ctx; // 답을 먼저 보내고 뒤에서 할 일 (2026-11-16)
    if (req.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
    try {
      await setup(env);
      const url = new URL(req.url);
      return cors(await route(url.pathname, req, env));
    } catch (e) {
      return cors(json({ ok: false, error: String(e && e.message || e) }, 500));
    }
  },
};

// ─────────── 도우미 ───────────
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const all = async (env, sql, ...args) => (await q(env, sql, ...args).all()).results || [];
const one = (env, sql, ...args) => q(env, sql, ...args).first();
const run = (env, sql, ...args) => q(env, sql, ...args).run();
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (_) { return d; } };
const rid = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const str = (v, n) => String(v == null ? "" : v).slice(0, n);

async function route(path, req, env) {
  // 서버끼리 부르는 길(/sync/)은 서비스 바인딩으로만 — 바깥(workers.dev 주소)에서 오면 주소 이름이 'notice'가 아니라서 막힘 (2026-11-13 보안 보강)
  if (path.startsWith('/sync/') && new URL(req.url).hostname !== 'notice') return json({ ok: false, error: 'not found' }, 404);
  const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  // 장부 서버가 관리자 비밀번호를 확인할 때 (서비스 바인딩으로만 — 주소 이름이 'notice'인 요청은 바깥에서 올 수 없음)
  if (path === '/ledger/admin-check') {
    if (new URL(req.url).hostname !== 'notice') return json({ ok: false, error: 'not found' }, 404);
    return json({ ok: !!(env.ADMIN_PASSWORD && b.password && await sameText(String(b.password), env.ADMIN_PASSWORD)) });
  }

  // 장부 서버: 회원별 이번 달 회비(가족 할인 포함)를 알려 줌 → 학부모 앱 '정보 확인' (2026-11-13)
  if (path === '/ledger/fee-info') {
    if (new URL(req.url).hostname !== 'notice') return json({ ok: false, error: 'not found' }, 404);
    const map = {}, sids = {}; for (const x of (Array.isArray(b.list) ? b.list : []).slice(0, 300)) { const n = str(x.name, 20).trim(), v = { base: Number(x.base) || 0, disc: Number(x.disc) || 0, ym: str(x.ym, 7) }; if (n) map[n] = v; const sid = str(x.sid, 60); if (sid) sids[sid] = v; }
    await run(env, "INSERT INTO kv (k, v) VALUES ('feeinfo', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify({ at: Date.now(), map, sids }));
    return json({ ok: true, n: Object.keys(map).length });
  }
  // 장부 서버: 매달 5일 미납 가정 회비 안내 (서비스 바인딩으로만 — 주소 이름이 'notice'인 요청은 바깥에서 올 수 없음) 2026-11-13
  if (path === '/ledger/fee-notice') {
    if (new URL(req.url).hostname !== 'notice') return json({ ok: false, error: 'not found' }, 404);
    const kids = cleanNames(b.kids);
    if (b.check) { // 미리 보기: 알림 앱 명단에 있는 아이 · 승인된 보호자 휴대폰 수
      const ps = await all(env, 'SELECT kids, ok, ep FROM parents WHERE ok = 1 AND ep IS NOT NULL');
      const names = new Set((await all(env, 'SELECT name FROM kids')).map(r => r.name));
      return json({ ok: true, kids: kids.map(k => ({ name: k, onApp: names.has(k), phones: ps.filter(p => J(p.kids, []).includes(k)).length })) });
    }
    if (!kids.length) return json({ ok: true, total: 0, sent: 0, next: null });
    if (!(b.offset | 0)) await run(env, 'INSERT INTO posts (type, kind, title, body, date, target, photos, pin, created, urgent, ask) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0)', // 학부모 앱 '소식'에 공지(회비)로 남김 — 그 가정만 보임 (2026-11-13)
      'notice', '회비', str(b.title, 100), str(b.body, 3000), kstDay(new Date()), JSON.stringify(kids), '[]', Date.now());
    return json(await send(env, { kind: '회비', title: str(b.title, 100), body: str(b.body, 300), children: kids, view: 'notice', offset: b.offset | 0 }));
  }

  // ═════════ 누구나 ═════════
  // 홈페이지(누구나): 도장 일정 = 알림 관리 일정표 (2026-11-13 사용자 결정: 일정은 알림 관리 한 곳에서, 홈페이지·학부모 앱·업무 앱에 똑같이)
  if (path === '/pub/schedule') {
    const from = new Date(Date.now() + 9 * 3600e3 - 120 * 864e5).toISOString().slice(0, 10), to = new Date(Date.now() + 9 * 3600e3 + 400 * 864e5).toISOString().slice(0, 10);
    const rows = await all(env, "SELECT title, kind, body, date, dend, img, tm FROM posts WHERE type = 'schedule' AND (pubat IS NULL OR pubat <= ?) AND COALESCE(dend, date) >= ? AND date <= ? ORDER BY date LIMIT 300", Date.now(), from, to);
    return json({ ok: true, items: rows.map(r => ({ date: r.date, end: r.dend || '', time: r.tm || '', title: r.title, type: r.kind || '', note: String(r.body || '').split('\n')[0].slice(0, 120), image: r.img || '' })), plan: await getPlan(env) });
  }
  if (path === '/pub/plan') return json({ ok: true, plan: await getPlan(env) }); // 수련 계획(주간 수련 주제 · 요일별 운동테마 · 이달의 공지) — 학부모 앱·홈페이지가 읽음
  // ═════════ 🥋 제자 모드 (2026-11-14) — 관장님이 도장에서 넣어 준 개인 코드로만 ═════════
  if (path === '/k/login') {
    const ip = 'kid:' + (req.headers.get('cf-connecting-ip') || 'x'), lu = await lockUntil(env, ip);
    if (lu) return json({ ok: false, error: '잠시 뒤에 다시 해 주세요 (' + Math.ceil((lu - Date.now()) / 60000) + '분)' });
    // 2026-11-14 사용자 결정: 코드는 사범님이 업무 앱(더보기 → 🔑 제자 코드)에서 본인 계정으로 만들어 줌 → 제자는 코드만 넣음
    // 2026-11-15 사용자 결정: 숫자 6자리 일회용 코드 (5분 안에 한 번만, 인바디 Touch 인증코드처럼)
    const code = String(b.code || '').replace(/\D/g, '').slice(0, 6);
    // 2026-11-25 사용자 결정: 직원 시험 이름(김사범님·이사범님·한코치님)도 제자와 똑같이 숫자 6자리 · 5분 일회용 (늘 같은 코드 없앰 — 보안)
    const r = code.length === 6 ? await one(env, 'SELECT name, created FROM kcodes WHERE code = ?', code) : null;
    if (!r) return json({ ok: false, error: failText('제자 코드가 맞지 않아요', await failAdd(env, ip)) });
    await run(env, 'UPDATE kcodes SET code = NULL WHERE name = ?', r.name); // 한 번 쓰면 끝
    if (Date.now() - (r.created || 0) > KCODE_TTL) return json({ ok: false, error: '코드 시간(5분)이 지났어요. 사범님께 새 코드를 받아 주세요' });
    await failClear(env, ip); const tok = rid(24);
    await run(env, 'INSERT INTO ksess (tok, name, created, seen) VALUES (?, ?, ?, ?)', tok, r.name, Date.now(), Date.now());
    return json(KSTAFF.includes(r.name) ? { ok: true, tok, name: r.name, staff: true } : { ok: true, tok, name: r.name });
  }
  if (path.startsWith('/k/')) {
    let ks = b.tok ? await one(env, 'SELECT name FROM ksess WHERE tok = ?', String(b.tok)) : null, viaP = null;
    if (!ks && b.ptok) { // 학부모 앱 ↔ 제자 모드 자유롭게 (2026-11-14, 의견 정리 4번 '폰 없는 제자'): 승인된 학부모 휴대폰은 코드 없이 내 제자로
      const p = await one(env, 'SELECT kids FROM parents WHERE tok = ? AND ok = 1', String(b.ptok)), pk = p ? J(p.kids, []) : [];
      if (pk.length) { viaP = pk; ks = { name: pk.includes(String(b.kid || '')) ? String(b.kid) : pk[0] }; }
    }
    if (!ks) return json({ ok: false, error: '다시 도장에서 코드를 넣어 주세요', out: true });
    // 🎮 우리 도장 놀이터 이번 달 순위 (2026-11-17 사용자) — 판마다 안 부름: 놀이터를 열 때·나갈 때·놀이 목록을 볼 때만 (기록 묶음 저장 + 순위)
    if (path === '/k/game') {
      const me = ks.name, ym = kstDay(new Date()).slice(0, 7), qym = /^\d{4}-\d{2}$/.test(String(b.ym || '')) && String(b.ym) <= ym ? String(b.ym) : ym; // 지난달 명예의 전당 보기 (2026-11-19 사용자)
      if (!(await one(env, "SELECT v FROM kv WHERE k = 'rulerReset1120c'"))) { // 2026-11-20 사용자: 자를 잡아라(3번 중 최고) 규칙 바뀜 → 기록 한 번 지움
        await run(env, "DELETE FROM kgame WHERE g = 'ruler'"); await run(env, "INSERT OR REPLACE INTO kv (k, v) VALUES ('rulerReset1120c', ?)", String(Date.now()));
      }
      if (!(await one(env, "SELECT v FROM kv WHERE k = 'runReset1120'"))) { // 2026-11-20 사용자: 왕복달리기 기록만 한 번 초기화 (중간에 나가도 기록이 남던 오류 고친 뒤)
        await run(env, "DELETE FROM kgame WHERE g = 'run'"); await run(env, "INSERT OR REPLACE INTO kv (k, v) VALUES ('runReset1120', ?)", String(Date.now()));
      }
      if (!viaP && b.recs && typeof b.recs === 'object') for (const [g, v0] of Object.entries(b.recs).slice(0, 30)) {
        const d = GAME_DIR[g], v = Math.round(Number(v0)); if (!d || !Number.isFinite(v) || v < 0 || v > 100000 || (g === 'ruler' && v < 100)) continue; // 자를 잡아라 0.1초 안 = 미리 누른 것
        const better = d > 0 ? 'excluded.v > kgame.v' : 'excluded.v < kgame.v';
        await run(env, 'INSERT INTO kgame (ym, g, name, v, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(ym, g, name) DO UPDATE SET v = CASE WHEN ' + better + ' THEN excluded.v ELSE kgame.v END, at = CASE WHEN ' + better + ' THEN excluded.at ELSE kgame.at END', ym, g, me, v, Date.now());
      }
      if (!viaP && typeof b.tag === 'string' && /^[A-Za-z0-9]{0,16}$/.test(b.tag)) { // 놀이터 이름표 테두리 → 명예의 전당에도 (2026-11-20 사용자)
        const ot = await one(env, 'SELECT v FROM kv WHERE k = ?', 'ktag:' + me);
        if ((ot ? ot.v : '') !== b.tag) await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ktag:' + me, b.tag);
      }
      if (!b.top) return json({ ok: true });
      const rows = await all(env, 'SELECT g, name, v, at FROM kgame WHERE ym = ?', qym), top = {};
      for (const g of Object.keys(GAME_DIR)) {
        const L = rows.filter(r => r.g === g).sort((x, y) => GAME_DIR[g] * (y.v - x.v) || x.at - y.at), i = L.findIndex(r => r.name === me);
        top[g] = { list: L.slice(0, 10).map(r => ({ n: r.name, v: r.v })), me: i >= 0 ? { rank: i + 1, v: L[i].v } : null, cnt: L.length };
      }
      // 이름 옆 프로필(제자 앱 꾸미기 av·bg) · 기록이 있는 달 목록 (2026-11-19 사용자)
    const pnm = [...new Set(Object.values(top).flatMap(t => t.list.map(x => x.n)))].slice(0, 90);
    const prw = pnm.length ? await all(env, 'SELECT k, v FROM kv WHERE k IN (' + pnm.map(() => '?').join(',') + ')', ...pnm.map(n => 'kprof:' + n)) : [];
    const prof = Object.fromEntries(prw.map(r => { const p = J(r.v, {}) || {}; return [String(r.k).slice(6), { av: p.av || '', bg: p.bg || '' }]; }));
    const tgw = pnm.length ? await all(env, 'SELECT k, v FROM kv WHERE k IN (' + pnm.map(() => '?').join(',') + ')', ...pnm.map(n => 'ktag:' + n)) : [];
    for (const r of tgw) { const n = String(r.k).slice(5); if (r.v) (prof[n] = prof[n] || { av: '', bg: '' }).tg = String(r.v); }
    const months = b.months ? (await all(env, 'SELECT DISTINCT ym FROM kgame ORDER BY ym DESC LIMIT 24')).map(r => r.ym) : undefined;
    return json({ ok: true, ym: qym, me, top, prof, months });
    }
    // 📸 놀이터 사진관 (2026-11-20 사용자: 다른 친구들도 보게, 명예의 전당처럼) — 놀이터 안에서 그린 캐릭터 사진만 (jpg, 작게)
    if (path === '/k/photos' || path === '/k/photo-add' || path === '/k/photo-del') {
      const me = ks.name;
      if (path === '/k/photo-add') {
        if (viaP) return json({ ok: false, error: '제자 앱에서 찍어 주세요' });
        const img = String(b.img || '');
        if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 90000) return json({ ok: false, error: '사진이 너무 커요' });
        const day = await one(env, 'SELECT COUNT(*) AS n FROM kphotos WHERE name = ? AND at > ?', me, Date.now() - 864e5);
        if (day && day.n >= 20) return json({ ok: false, error: '오늘은 사진을 많이 찍었어요. 내일 또 찍어요' });
        await run(env, 'INSERT INTO kphotos (id, name, img, at) VALUES (?, ?, ?, ?)', rid(12), me, img, Date.now());
        await run(env, 'DELETE FROM kphotos WHERE name = ? AND id NOT IN (SELECT id FROM kphotos WHERE name = ? ORDER BY at DESC LIMIT 1)', me, me); // 2026-11-20 사용자: 사진은 한 장만 (새로 올리면 바뀜)
      }
      if (path === '/k/photo-del') await run(env, 'DELETE FROM kphotos WHERE id = ? AND name = ?', String(b.id || ''), me);
      const list = await all(env, 'SELECT id, name, img, at FROM kphotos k WHERE at = (SELECT MAX(at) FROM kphotos WHERE name = k.name) ORDER BY at DESC LIMIT 30'); // 제자마다 가장 새 사진 한 장
      const nm = [...new Set(list.map(x => x.name))];
      const pr = nm.length ? await all(env, 'SELECT k, v FROM kv WHERE k IN (' + nm.flatMap(() => ['?', '?']).join(',') + ')', ...nm.flatMap(n => ['kprof:' + n, 'ktag:' + n])) : [], prof = {};
      for (const r of pr) { if (r.k.startsWith('kprof:')) { const p = J(r.v, {}) || {}; const n = r.k.slice(6); prof[n] = Object.assign(prof[n] || {}, { av: p.av || '', bg: p.bg || '' }); } else { const n = r.k.slice(5); if (r.v) (prof[n] = prof[n] || {}).tg = String(r.v); } }
      return json({ ok: true, me, list, prof });
    }
    const name = ks.name, km = J(((await one(env, "SELECT v FROM kv WHERE k = 'kmode'")) || {}).v, {}) || {};
    const t = await teamSync(env, '/sync/kmode', { name });
    if (path === '/k/home') {
      if (!viaP) await run(env, 'UPDATE ksess SET seen = ? WHERE tok = ?', Date.now(), String(b.tok));
      // 2026-11-16 사용자: 출석·출석 뱃지는 출석부(사범님이 누른 출석) 기준 — 출석부를 못 부르면 예전처럼 태블릿 등원 기록
      const today = kstDay(new Date()), info = await attSync(env, '/sync/kid-info', { names: [name], att: true }).catch(() => null), kid = info && info.ok ? (info.kids || [])[0] : null;
      const days = kid && Array.isArray(kid.odays) ? [...new Set(kid.odays)].sort() : (await all(env, 'SELECT day FROM att WHERE name = ? AND tin IS NOT NULL ORDER BY day', name)).map(r => r.day), wk = d => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - (x.getUTCDay() + 6) % 7); return x.toISOString().slice(0, 10); };
      const weeks = new Set(days.map(wk)); let streak = 0, w = wk(today); if (!weeks.has(w)) { const x = new Date(w + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - 7); w = x.toISOString().slice(0, 10); }
      while (weeks.has(w) && streak < 520) { streak++; const x = new Date(w + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - 7); w = x.toISOString().slice(0, 10); }
      const birth = kid ? String(kid.bday || kid.birth || '') : ''; // 생년월일(양력)이 있으면 생일 축하 (2026-11-14)
      const hw = await teamSync(env, '/sync/hw', { kids: [name] });
      return json({ ok: true, name, today, birth: /^\d{4}-\d{2}-\d{2}$/.test(birth) ? birth.slice(5) : '', att: { month: days.filter(d => d.slice(0, 7) === today.slice(0, 7)).length, total: days.length, streak, last: days[days.length - 1] || '', months: days.reduce((m, d) => { const k = d.slice(0, 7); m[k] = (m[k] || 0) + 1; return m; }, {}), days: kid && Array.isArray(kid.days) ? kid.days : [], dl: days.filter(d => d >= kstAdd(today, -400)), nth: Object.fromEntries([1, 10, 30, 50, 100, 200, 300, 500].filter(n => days.length >= n).map(n => [n, days[n - 1]])) }, // 월간 도전·수련 로그 (2026-11-15)
        belt: t.ok ? t.belt : '', beltPct: t.ok ? t.beltPct : null, sb: t.ok ? t.sb : false, sbList: t.ok ? t.sbList : [], events: t.ok ? t.events : [], rec: t.ok ? t.rec : {},
        hw: hw.ok ? (hw.hw || []) : [], best: mergeBest(t.ok ? t.gbest : [], km.best).slice(-36), bestProf: await bestProfiles(env, mergeBest(t.ok ? t.gbest : [], km.best), t.ok ? (t.sbList || []).map(x => x.name) : []), // + 선범단 단원 꾸민 얼굴 (2026-11-16) // 최우수 수련생 매달 + 프로필 (2026-11-15)
        comps: (km.comps || []).filter(c => c.date >= String(Number(today.slice(0, 4)) - 1) + today.slice(4, 7)).slice(-30),
        // 제자 모드 홈 (2026-11-14, 의견 정리 4·5번)
        mile: t.ok && t.mile != null ? t.mile : null, // 💰 마일리지 (상점 1개 = 100원, 2026-11-15)
        stk: t.ok && t.stk ? t.stk : null, // 🏅 랭킹 티어 (2026-11-29): 상점 누적 개수 · 순위
        gender: kid ? String(kid.gender || '') : '', // 레크리에이션 캐릭터 기본 성별 (2026-11-29)
        kids: viaP || null, kinder: !!(t.ok && t.kinder), goal: t.ok ? t.goal || '' : '', exams: t.ok ? t.exams || [] : [], prep: t.ok ? t.prep : null, sun: t.ok ? t.sun || [] : [],
        prof: (await kvj(env, 'kprof:' + name)) || {}, qr: await kidQr(env, name), dc: (await kvj(env, 'kday:' + name)) || {}, // 매일 체크 (집에서 연습 p · 바른 생활 m, 2026-11-15)
        sbCard: t.ok && t.sb ? await sbCard(env, name) : null,
        envs: await kidEnvs(env, name), // 📩 봉투 (제자 앱엔 '준비가 되었어요! 가족과 상담해 보세요!' + 부모님 답장)
        evs: (await all(env, "SELECT title, kind, date, tm FROM posts WHERE type = 'schedule' AND (pubat IS NULL OR pubat <= ?) AND kind IN ('행사', '대회', '심사') AND date >= ? AND date <= ? ORDER BY date LIMIT 5", Date.now(), today, kstAdd(today, 30))),
        // 🎉 이벤트 탭 (2026-11-15): 도장 일정 (지난 60일 ~ 앞으로 180일) + 지금 신청 받는 행사 (신청은 학부모 앱에서)
        sched: (await all(env, "SELECT title, kind, date, dend, body, tm FROM posts WHERE type = 'schedule' AND (pubat IS NULL OR pubat <= ?) AND date >= ? AND date <= ? ORDER BY date LIMIT 300", Date.now(), kstAdd(today, -400), kstAdd(today, 180))).map(x => ({ title: x.title, kind: x.kind || '', date: x.date, dend: x.dend || '', tm: x.tm || '', body: String(x.body || '').slice(0, 300) })), // 2026-11-16: 제자 앱 이벤트 달력에서 지난달도 (예전 60일 → 400일)
        tev: viaP ? [] : await teamSync(env, '/sync/events', { kids: [name] }).then(r => r.ok ? (r.events || []).map(e => ({ title: e.title, date: e.date || '', closeAt: e.close || '', desc: String(e.desc || '').slice(0, 300), prep: e.prep || '', free: !e.base && !(e.products || []).some(x => x.p), mine: !!(e.mine || []).some(m => m.kid === name && m.applied) })) : []).catch(() => []) });
    }
    if (path === '/k/prof') { // 프로필 꾸미기 · 대표 뱃지 3개 · 본 뱃지 (사진 대신 정해진 것 중에서 고르기)
      const old = (await kvj(env, 'kprof:' + name)) || {}, T = (v, n) => String(v == null ? '' : v).slice(0, n);
      const v = { av: T(b.av ?? old.av, 8), bg: /^#[0-9A-Fa-f]{6}$/.test(b.bg || '') ? b.bg : old.bg || '', fr: T(b.fr ?? old.fr, 12),
        got: Object.assign({}, b.got && typeof b.got === 'object' ? Object.fromEntries(Object.entries(b.got).slice(0, 150).map(([k, d]) => [T(k, 20), /^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? String(d) : '']).filter(x => x[0])) : {}, old.got || {}), // 뱃지 받은 날 (2026-11-15, 뒤집으면 보임) — 예전 날짜가 이김
        pledge: T(b.pledge ?? old.pledge, 200).trim(), mygoal: T(b.mygoal ?? old.mygoal, 100).trim(), // 선범단 다짐 · 내 목표 = 제자가 직접 (2026-11-15 사용자 결정)
        pins: (Array.isArray(b.pins) ? b.pins : old.pins || []).map(x => T(x, 20)).slice(0, 3), seen: Array.isArray(b.seen) ? b.seen.map(x => T(x, 20)).slice(0, 150) : old.seen }; // seen 이 없으면 '처음' (뱃지 축하 없이 기억만)
      await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'kprof:' + name, JSON.stringify(v)); return json({ ok: true, prof: v });
    }
    if (path === '/k/tier-st') { // ⭐ 레크리에이션에서 별이 바뀌면 바로 (2026-12-02 사용자) — 티어는 티어 순위에서 서버가 다시 계산
      const st = Math.max(0, Math.min(1e6, Math.floor(+b.st || 0))), o = (await kvj(env, 'ktier:' + name)) || { t: 'beg', bd: 0, r: 0, sn: 0, pt: 0 };
      await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ktier:' + name, JSON.stringify(Object.assign({}, o, { st, at: Date.now() }))); return json({ ok: true });
    }
    if (path === '/k/tier') { // 🏅 티어 순위 (2026-11-30 사용자): 폰에서 계산한 티어·별·뱃지 수를 서버에도 (별·뱃지는 폰에서 셈)
      const t = String(b.t || ''); if (!['imm', 'tra', 'dia', 'pla', 'gol', 'sil', 'bro', 'beg'].includes(t)) return json({ ok: false, error: '티어를 확인해 주세요' });
      const st = Math.max(0, Math.min(1e6, Math.floor(+b.st || 0))), bd = Math.max(0, Math.min(500, Math.floor(+b.bd || 0)));
      const N = (v, mx) => Math.max(0, Math.min(mx, Math.floor(+v || 0))), r = N(b.r, 9999), sn = N(b.sn, 1e6), pt = N(b.pt, 1e8); // 2026-12-01: 왜 그 티어인지 (상점 순위·개수·현재 포인트)
      await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ktier:' + name, JSON.stringify({ t, st, bd, r, sn, pt, at: Date.now() })); return json({ ok: true });
    }
    if (path === '/k/tier-rank') { // 재원 제자만 ('테스트' 이름 빼고), 꾸민 얼굴·띠 같이
      const r = await attSync(env, '/sync/roster', {}).catch(() => null), R = ((r && r.students) || []).filter(x => x.status === '재원' && !/테스트/.test(x.name)), belt = Object.fromEntries(R.map(x => [x.name, x.belt || '']));
      const pr = Object.fromEntries((await all(env, "SELECT k, v FROM kv WHERE k LIKE 'kprof:%'")).map(x => [String(x.k).slice(6), J(x.v, {}) || {}]));
      const list = (await all(env, "SELECT k, v FROM kv WHERE k LIKE 'ktier:%'")).map(x => ({ n: String(x.k).slice(6), ...(J(x.v, {}) || {}) })).filter(x => x.n in belt)
        .map(x => ({ n: x.n, t: x.t, st: x.st | 0, bd: x.bd | 0, r: x.r == null ? null : x.r | 0, sn: x.sn | 0, pt: x.pt | 0, av: (pr[x.n] || {}).av || '', bg: (pr[x.n] || {}).bg || '', belt: belt[x.n] }));
      try { // 🏅 2026-12-02 사용자: 상점·포인트를 주자마자 티어가 바뀌게 — 상점 순위·포인트·띠는 서버의 지금 값으로 다시 계산 (별·뱃지는 제자 폰에서 보낸 값)
        const src = await teamSync(env, '/sync/tier-src', {}), M = new Map(((src && src.ok && src.rows) || []).map(y => [y.n, y]));
        if (src && src.ok) list.forEach(x => { const y = M.get(x.n) || { r: 0, sn: 0, pt: 0 }; x.r = y.r | 0; x.sn = y.sn | 0; x.pt = Math.max(0, y.pt | 0); x.t = tierCalc(x); });
      } catch (_) {}
      return json({ ok: true, me: name, list });
    }
    if (path === '/k/day') return json({ ok: false, error: '사범님이 업무 앱에서 체크해요' }); // 2026-11-29 사용자: 점퍼·가방 정리 · 도복 접어 넣기는 사범님이 체크 (제자는 보기만)
    if (path === '/k/day-old') { // 예전: 제자가 직접 체크 (오늘·어제만, 400일 보관)
      const today = kstDay(new Date()), day = String(b.day || ''), k = String(b.k || '');
      if (![today, kstAdd(today, -1)].includes(day) || !['p', 'm'].includes(k)) return json({ ok: false, error: '오늘과 어제만 체크할 수 있어요' });
      const d = (await kvj(env, 'kday:' + name)) || {}, x = Object.assign({}, d[day] || {}); if (b.on) x[k] = 1; else delete x[k];
      if (Object.keys(x).length) d[day] = x; else delete d[day];
      const keep = kstAdd(today, -400); Object.keys(d).forEach(z => { if (z < keep) delete d[z]; });
      await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'kday:' + name, JSON.stringify(d)); return json({ ok: true, dc: d });
    }
    if (path === '/k/mile') return json(await teamSync(env, '/sync/mile-list', { name })); // 💰 나의 포인트 (2026-11-15)
    if (path === '/k/shop') return json(await teamSync(env, '/sync/shop-list', { name })); // 🛍 포인트 상점 (2026-11-27)
    if (path === '/k/shop-order') return json(await teamSync(env, '/sync/shop-order', { name, item: +b.item || 0 }));
    if (path === '/k/shop-cancel') return json(await teamSync(env, '/sync/shop-cancel', { name, id: +b.id || 0 }));
    if (path === '/k/shop-wish') return json(await teamSync(env, '/sync/shop-wish', { name, text: String(b.text || '').slice(0, 10) })); // 💡 없는 물건 건의 (2026-11-30)
    if (path === '/k/hw-check') return json({ ok: false, error: '미션 체크는 부모님이 학부모 앱에서 해요' }); // 2026-11-16 사용자 결정: 학부모만
    if (path === '/k/hw-check-old') return json(await teamSync(env, '/sync/hw-check', { kids: [name], kid: name, hw: b.hw, day: b.day, on: !!b.on, rel: '본인' }));
    if (path === '/k/sub') { // 제자 앱 알림 켜기 (2026-11-15, 제자 앱 따로) — 코드로 들어온 기기만 (학부모 휴대폰은 안 받음)
      if (viaP) return json({ ok: false, error: '제자 코드로 들어온 기기만 알림을 켤 수 있어요' });
      const sub = b.sub || {}, k = sub.keys || {}; if (!/^https:\/\//.test(String(sub.endpoint || '')) || !k.p256dh || !k.auth) return json({ ok: false, error: '알림을 켜지 못했어요' });
      await run(env, 'UPDATE ksess SET ep = ?, p256 = ?, auth = ? WHERE tok = ?', String(sub.endpoint).slice(0, 600), String(k.p256dh).slice(0, 200), String(k.auth).slice(0, 100), String(b.tok)); return json({ ok: true });
    }
    if (path === '/k/logout') { await run(env, 'DELETE FROM ksess WHERE tok = ?', String(b.tok)); return json({ ok: true }); }
    if (path === '/k/post') return json({ ok: false, error: '선범단방은 닫았어요 (제자끼리 글 주고받기 없음)' }); // 2026-11-14 의견 정리 4번
    if (!t.ok || !t.sb) return json({ ok: false, error: '선범단만 들어갈 수 있어요', notSb: true });
    if (path === '/k/posts') return json({ ok: true, me: name, posts: (await all(env, 'SELECT id, name, body, at FROM kposts WHERE del = 0 ORDER BY id DESC LIMIT 60')) });
    if (path === '/k/post') {
      const body = String(b.body || '').replace(/\s+\n/g, '\n').trim().slice(0, 300); if (!body) return json({ ok: false, error: '글을 적어 주세요' });
      const last = await one(env, 'SELECT at FROM kposts WHERE name = ? ORDER BY id DESC LIMIT 1', name); if (last && Date.now() - last.at < 20000) return json({ ok: false, error: '조금 뒤에 다시 올려 주세요' });
      await run(env, 'INSERT INTO kposts (name, body, at) VALUES (?, ?, ?)', name, body, Date.now()); return json({ ok: true });
    }
    if (path === '/k/post-del') { await run(env, 'UPDATE kposts SET del = 1 WHERE id = ? AND name = ?', b.id | 0, name); return json({ ok: true }); }
    return json({ ok: false, error: 'not found' }, 404);
  }
  if (path === '/vapid') return json({ ok: true, publicKey: (await getVapid(env)).publicKey });
  if (path === '/notices') return json({ ok: true, notices: await listPosts(env, 'notice', null, 50) });

  // ═════════ 학부모용 ═════════
  if (path === '/invite' && req.method === 'POST') { // 초대번호 확인 (가입 화면에서 미리 보기)
    const r = await checkInvite(env, req, b.code);
    if (!r.ok) return json(r);
    return json({ ok: true, name: r.inv.name || '', kids: J(r.inv.kids, []), left: r.left });
  }
  if (path === '/staff-join' && req.method === 'POST') { // 👩‍🏫 지도진이 학부모 앱으로 들어가기 (도장 전체 알림만 받음 · 읽음 수에는 안 셈, 2026-12-01)
    const sc = J((await one(env, "SELECT v FROM kv WHERE k = 'staffcode'") || {}).v, null);
    if (!sc || String(b.code || '') !== sc.code || Date.now() - sc.at > 2 * 864e5) return json({ ok: false, error: '링크가 지났어요. 알림 관리에서 새 링크를 받아 주세요' });
    const nm = String(b.name || '').replace(/[^가-힣a-zA-Z0-9 ]/g, '').trim().slice(0, 10); if (!nm) return json({ ok: false, error: '이름을 적어 주세요' });
    const sub = b.subscription && b.subscription.endpoint && b.subscription.keys ? b.subscription : null;
    const old = sub ? await one(env, 'SELECT id, tok FROM parents WHERE ep = ? AND staff = 1', sub.endpoint) : null;
    if (old) { await run(env, 'UPDATE parents SET rel = ? WHERE id = ?', '지도진 ' + nm, old.id); return json({ ok: true, token: old.tok, approved: true }); }
    const id = rid(8), tok = rid(16);
    await run(env, "INSERT INTO parents (id, tok, kids, rel, ph, ok, created, ep, p256, auth, staff) VALUES (?, ?, '[]', ?, '', 1, ?, ?, ?, ?, 1)", id, tok, '지도진 ' + nm, Date.now(), sub ? sub.endpoint : null, sub ? sub.keys.p256dh : null, sub ? sub.keys.auth : null);
    return json({ ok: true, token: tok, approved: true });
  }
  if (path === '/join' && req.method === 'POST') {
    // 가입 또는 정보 수정. token 이 있으면 그 보호자 정보를 고침
    const kids = cleanNames(b.children);
    const rel = RELATIONS.includes(b.relation) ? b.relation : '';
    const ph = String(b.phone4 || '').replace(/\D/g, '');
    if (!kids.length || !rel || ph.length !== 4) return json({ ok: false, error: '아이 이름, 관계, 전화번호 뒷자리를 확인해 주세요' }, 400);
    // 2026-11-13 사용자 결정: 도장(업무 앱 원생 정보)에 등록된 보호자 번호 뒷자리와 같아야 가입 (등록된 번호가 없는 아이는 그대로 받고 관리자가 확인)
    // 2026-11-16 테스트: 뒷자리 확인은 초대번호(새 가입) 또는 로그인(정보 수정) 뒤에만 — 초대번호 없이 뒷자리가 맞는지 알아낼 수 없게, 틀리면 잠금 횟수에 넣음
    const phKey = 'ph:' + (req.headers.get('cf-connecting-ip') || 'x');
    const phCheck = async () => { const lu = await lockUntil(env, phKey); if (lu) return json({ ok: false, error: lockText(lu) }, 429);
      const L = await kidPhoneList(env, kids); tails = new Set(L.map(x => x.t)); if (tails.size && !tails.has(ph)) return json({ ok: false, error: failText('도장에 등록된 보호자 휴대폰 번호 뒷자리와 달라요. 다른 번호라면 도장에 알려 주세요', await failAdd(env, phKey)) }, 400);
      // 번호 주인 (2026-11-16): 어머니·아버지를 골랐는데 그 뒷자리가 다른 분 번호로만 등록돼 있으면 막음. 두 분 뒷자리가 같으면 고른 관계대로
      const rn = relN(rel), mine = L.filter(x => x.t === ph), lab = mine.map(x => relN(x.r)).filter(r => ONE_REL.includes(r));
      if (ONE_REL.includes(rn) && mine.length && lab.length === mine.length && !lab.includes(rn)) return json({ ok: false, relBad: true, error: '이 번호는 도장에 ' + lab[0] + ' 번호로 등록돼 있어요. 관계를 다시 골라 주세요' }, 400);
      return null; };
    const dupRel = async selfId => { // 어머니·아버지는 제자마다 한 분만 (2026-11-16 사용자: 엄마 2명·3명 안 되게)
      const rn = relN(rel); if (!ONE_REL.includes(rn)) return null;
      const o = (await all(env, 'SELECT id, kids, rel, ok FROM parents')).find(x => x.id !== selfId && relN(x.rel) === rn && J(x.kids, []).some(k => kids.includes(k)));
      if (!o) return null; const k = J(o.kids, []).find(x => kids.includes(x));
      return json({ ok: false, relDup: true, error: k + ' 제자는 이미 ' + rn + '로 가입한 분이 있어요' + (o.ok ? '' : '(도장 확인 기다리는 중)') + '. 다른 분이면 관계를 다시 골라 주세요. 휴대폰을 바꾸셨다면 도장에 말해 주세요' }, 400); };
    let tails = new Set();
    const sub = b.subscription && b.subscription.endpoint && /^https:\/\//.test(b.subscription.endpoint) && b.subscription.keys ? b.subscription : null;
    let p = b.token ? await one(env, 'SELECT * FROM parents WHERE tok = ?', String(b.token)) : null;
    if (p) {
      const pe = await phCheck(); if (pe) return pe;
      const de = await dupRel(p.id); if (de) return de;
      const same = p.rel === rel && p.ph === ph && sameList(J(p.kids, []), kids);
      await run(env, 'UPDATE parents SET kids = ?, rel = ?, ph = ?, ok = ?, ep = COALESCE(?, ep), p256 = COALESCE(?, p256), auth = COALESCE(?, auth) WHERE id = ?',
        JSON.stringify(kids), rel, ph, same ? p.ok : 0, sub ? sub.endpoint : null, sub ? sub.keys.p256dh : null, sub ? sub.keys.auth : null, p.id);
      return json({ ok: true, token: p.tok, approved: !!(same && p.ok) });
    }
    // 새 가입: 초대번호 확인 (관리 화면에서 '초대번호 없이도 가입 받기'를 켜면 번호 없이도 됨)
    let inv = '';
    const code = String(b.invite || '').replace(/\D/g, '');
    const open = ((await one(env, "SELECT v FROM kv WHERE k = 'inviteOpen'")) || {}).v === '1';
    if (code || !open) {
      if (!code) return json({ ok: false, error: '도장에서 받은 초대번호를 넣어 주세요', needInvite: true });
      if (sub) await run(env, 'DELETE FROM parents WHERE ep = ? AND ok = 0', sub.endpoint); // 같은 휴대폰이 다시 신청하면 자리를 먼저 비움
      const r = await checkInvite(env, req, code); if (!r.ok) return json({ ...r, needInvite: true });
      const ik = J(r.inv.kids, []); // 초대번호는 그 가정 제자만 (2026-11-16 테스트: 다른 가정 번호로 가입되던 것)
      if (ik.length && kids.some(k => !ik.includes(k))) return json({ ok: false, error: '이 초대번호로는 ' + ik.join('·') + ' 제자만 가입할 수 있어요. 제자 이름을 확인해 주세요', needInvite: true });
      inv = code;
    }
    { const pe = await phCheck(); if (pe) return pe; }
    if (sub) await run(env, 'DELETE FROM parents WHERE ep = ? AND ok = 0', sub.endpoint); // 같은 휴대폰이 다시 신청하면 승인 대기 자리는 먼저 비움 (중복 검사 전에)
    { const de = await dupRel(sub ? (((await one(env, 'SELECT id FROM parents WHERE ep = ?', sub.endpoint)) || {}).id || '') : ''); if (de) return de; } // 같은 휴대폰의 예전 등록은 중복으로 안 셈
    if (sub) await run(env, 'DELETE FROM parents WHERE ep = ?', sub.endpoint); // 같은 휴대폰의 예전 등록 정리
    const id = rid(8), tok = rid(16);
    await run(env, 'INSERT INTO parents (id, tok, kids, rel, ph, ok, created, ep, p256, auth, inv) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)',
      id, tok, JSON.stringify(kids), rel, ph, Date.now(), sub ? sub.endpoint : null, sub ? sub.keys.p256dh : null, sub ? sub.keys.auth : null, inv || null);
    try { await teamSync(env, '/sync/join-alert', { kids, rel, matched: tails.size ? tails.has(ph) : null }); } catch (_) {} // 직원에게 바로 알림 (2026-11-13: 가입 요청을 늦게 알던 것)
    return json({ ok: true, token: tok, approved: false });
  }

  if (path.startsWith('/p/')) {
    const p = b.token ? await one(env, 'SELECT * FROM parents WHERE tok = ?', String(b.token)) : null;
    if (!p) return json({ ok: false, error: '등록 정보가 없습니다', removed: true });
    const myKids = J(p.kids, []);
    const me = { approved: !!p.ok, children: myKids, relation: p.rel, phone4: p.ph, push: !!p.ep };
    // 휴원 중 앱 안 보이기 (2026-12-22 사용자): 설정을 끄면 다니는 형제·자매가 없는 휴원 가정에는 내용을 하나도 안 보냄 (알림 구독·등록 해제만 됨)
    if (p.ok && !p.staff && path !== '/p/push' && path !== '/p/leave' && await pauseHidden(env) && pausedFam(await kidStatus(env), myKids)) return json(path === '/p/home' ? { ok: true, paused: true, me } : { ok: false, paused: true, error: '재원 중에 앱 내용을 확인할 수 있어요', me });

    if (path === '/p/push') { // 알림 구독 정보 갱신
      const s = b.subscription;
      if (s && s.endpoint && s.keys) await run(env, 'UPDATE parents SET ep = ?, p256 = ?, auth = ? WHERE id = ?', s.endpoint, s.keys.p256dh, s.keys.auth, p.id);
      else await run(env, 'UPDATE parents SET ep = NULL, p256 = NULL, auth = NULL WHERE id = ?', p.id);
      return json({ ok: true });
    }
    if (path === '/p/read') { // 게시물을 화면에서 본 기록 (밴드의 '읽음'처럼)
      if (!p.ok) return json({ ok: true });
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(x => x | 0).filter(x => x > 0 || (x <= -202001 && x >= -209912)).slice(0, 30); // 음수 = 그 달 공지사항 (-202612, 2026-12-01)
      if (ids.length) await env.DB.batch(ids.map(id => q(env, 'INSERT OR IGNORE INTO reads (post, parent, at) VALUES (?, ?, ?)', id, p.id, Date.now())));
      return json({ ok: true });
    }
    if (path === '/p/ack') { // '확인했어요' (읽음도 같이 남김)
      if (!p.ok) return json({ ok: false, error: '도장 확인 후에 누를 수 있어요' });
      const id = b.id | 0, now = Date.now();
      const ap = await one(env, 'SELECT id, target FROM posts WHERE id = ? AND ask = 1', id); if (!ap) return json({ ok: false, error: '지워진 게시물이에요' });
      { const tg = J(ap.target, []); if (tg.length && !tg.some(k => myKids.includes(k))) return json({ ok: false, error: '지워진 게시물이에요' }); } // 받는 가정만 (2026-11-16 테스트)
      await env.DB.batch([q(env, 'INSERT OR IGNORE INTO acks (post, parent, at) VALUES (?, ?, ?)', id, p.id, now), q(env, 'INSERT OR IGNORE INTO reads (post, parent, at) VALUES (?, ?, ?)', id, p.id, now)]);
      return json({ ok: true, at: now });
    }
    if (path === '/p/leave') { await run(env, 'DELETE FROM parents WHERE id = ?', p.id); return json({ ok: true }); }
    if (path === '/p/kid-info') { // 우리 아이 '정보 확인' (2026-11-13): 출생연도·수련 요일(임시변경)·회비(장부)·관계·번호 뒷자리
      if (!p.ok) return json({ ok: false, error: '도장 확인 후에 볼 수 있어요' });
      const r = await attSync(env, '/sync/kid-info', { names: myKids }), fee = J((await one(env, "SELECT v FROM kv WHERE k = 'feeinfo'") || {}).v, {});
      const apk = await attPicks(env, myKids), prel = {}; for (const k of myKids) if (apk[k] && apk[k] !== p.id) prel[k] = ((await one(env, 'SELECT rel FROM parents WHERE id = ?', apk[k])) || {}).rel || '다른 보호자';
      return json({ ok: true, rel: p.rel, ph: p.ph, kids: myKids.map(k => { const a = (r.kids || []).find(x => x.name === k) || {}; return { name: k, ...a, attMe: apk[k] === p.id, attRel: prel[k] || '', fee: (a.sid && (fee.sids || {})[a.sid]) || (fee.map || {})[k] || null }; }), feeAt: fee.at || 0 }); // 회비는 출석부 원생 번호로 먼저, 없으면 이름 (2026-11-13)
    }
    if (path === '/p/kid-bday') { // 학부모가 생일을 직접 고침 (2026-11-19 사용자 요청) → 출석부 원생 정보
      if (!p.ok) return json({ ok: false, error: '도장 확인 후에 할 수 있어요' });
      const kid = str(b.kid, 20), bd = String(b.bday || ''); if (!myKids.includes(kid)) return json({ ok: false, error: '제자 이름을 확인해 주세요' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(bd) || isNaN(Date.parse(bd + 'T00:00:00Z')) || bd > kstDay(new Date()) || bd < '1940-01-01') return json({ ok: false, error: '생일을 다시 골라 주세요' });
      return json(await attSync(env, '/sync/bday-set', { name: kid, bday: bd, lunar: !!b.lunar, who: kid + ' ' + (p.rel || '보호자') + ' (학부모 앱)' }));
    }
    if (path === '/p/schedule') return json({ ok: true, me, items: await listSchedule(env, b.month) });
    if (path === '/p/notices') return json({ ok: true, me, items: await withAcks(env, await listPosts(env, 'notice', myKids, 100), p.id, myKids) }); // 아이를 정한 공지(회비 안내 등)는 그 가정만
    if (path === '/p/home') {
      const today = kstDay(new Date());
      const out = { ok: true, me, today: {}, counts: {} };
      const n = (await listPosts(env, 'notice', myKids, 1))[0];
      out.counts.notice = n ? n.at : 0;
      { const nm = new Date(Date.parse(today.slice(0, 7) + '-01T00:00:00Z') + 32 * 864e5).toISOString().slice(0, 7), L = [...await listSchedule(env, today.slice(0, 7)), ...await listSchedule(env, nm)], seenS = new Set();
        out.counts.schedule = L.filter(x => (x.end || x.date) >= today && !seenS.has(x.id) && seenS.add(x.id)).slice(0, 5); } // 이번 달 + 다음 달 (2026-11-19: 행사 신청과 같이 보임)
      if (p.ok) {
        for (const k of myKids) {
          const a = await one(env, 'SELECT tin, tout FROM att WHERE day = ? AND name = ?', today, k);
          out.today[k] = a ? { in: a.tin, out: a.tout } : {};
        }
        const jn = await listPosts(env, 'journal', myKids, 1);
        out.counts.journal = jn[0] ? jn[0].at : 0;
        const al = await listPosts(env, 'album', myKids, 1);
        out.counts.album = al[0] ? al[0].at : 0;
        // 새 글 개수 (2026-11-19 사용자: 메뉴·소식 탭에 숫자) — 3주 안의 글 번호, 본 글인지는 휴대폰이 셈
        const since3 = Date.now() - 21 * 864e5, rec = t => listPosts(env, t, myKids, 40).then(L => L.filter(x => x.at > since3).map(x => ({ id: x.id, at: x.at })));
        out.recent = { notice: await rec('notice'), journal: await rec('journal') };
        const fm = kstDay(new Date()).slice(0, 7);
        out.fee = { month: fm, kids: [] }; // 납부 여부는 학부모에게 보내지 않음 (2026-11-13)
        // 확인을 기다리는 공지·알림장 (긴급 먼저, 30일 안)
        const done = new Set((await all(env, 'SELECT post FROM acks WHERE parent = ?', p.id)).map(r => r.post));
        const asks = (await all(env, "SELECT * FROM posts WHERE ask = 1 AND type IN ('notice', 'journal') AND created > ? ORDER BY urgent DESC, created DESC LIMIT 40", Date.now() - 30 * 864e5))
          .filter(r => !done.has(r.id) && (J(r.target, []).length === 0 || J(r.target, []).some(x => myKids.includes(x)))).slice(0, 5);
        out.asks = asks.map(r => ({ id: r.id, type: r.type, kind: r.kind, title: r.title, body: r.body, urgent: !!r.urgent, at: r.created }));
        // 📩 답장을 기다리는 봉투 (60일 안, 내 제자가 받는 사람인 것)
        const envs = (await all(env, "SELECT * FROM posts WHERE env = 1 AND created > ? ORDER BY created DESC LIMIT 30", Date.now() - 60 * 864e5)).filter(r => J(r.target, []).some(x => myKids.includes(x)));
        out.envs = (await withReplies(env, envs.map(r => ({ id: r.id, type: r.type, kind: r.kind, title: r.title, body: r.body, env: true, target: J(r.target, []), photos: J(r.photos, []), at: r.created })), myKids));
        { const QW = J((await one(env, "SELECT v FROM kv WHERE k = 'qwins'") || {}).v, []), qw = []; QW.forEach(q => (q.w || []).forEach(w => { if (myKids.includes(w.name)) qw.push({ key: q.key, label: q.label, ev: q.ev, unit: q.unit, at: q.at, name: w.name, grp: w.grp, v: w.v }); })); out.qwins = qw.reverse(); } // 🏆 분기 기네스 1위 (2026-11-19)
      }
      return json(out);
    }
    // 여기부터는 관장님 승인 후에만
    if (!p.ok) return json({ ok: false, error: '도장에서 확인이 끝나면 볼 수 있어요', pending: true, me });
    if (path === '/p/journal') return json({ ok: true, me, items: await withCmts(env, await withAcks(env, await listPosts(env, 'journal', myKids, 100), p.id, myKids), p.id) });
    if (['/p/jlike', '/p/jcmt', '/p/jcmt-edit', '/p/jcmt-del'].includes(path)) { // 알림장 하트 · 댓글 (2026-11-19 사용자 요청)
      const now = Date.now();
      if (path === '/p/jlike') {
        const id = b.id | 0, r = await one(env, "SELECT target FROM posts WHERE id = ? AND type = 'journal'", id); if (!r) return json({ ok: false, error: '지워진 알림장이에요' });
        { const tg = J(r.target, []); if (tg.length && !tg.some(k => myKids.includes(k))) return json({ ok: false, error: '지워진 알림장이에요' }); }
        if (b.on) await run(env, 'INSERT OR IGNORE INTO jlikes (post, parent, at) VALUES (?, ?, ?)', id, p.id, now); else await run(env, 'DELETE FROM jlikes WHERE post = ? AND parent = ?', id, p.id);
        const n = await one(env, 'SELECT COUNT(*) AS n FROM jlikes WHERE post = ?', id); return json({ ok: true, likes: n ? n.n : 0, liked: !!b.on });
      }
      const text = str(b.text, 500).trim(), pub = b.pub === false || b.pub === 0 ? 0 : 1;
      if (path === '/p/jcmt') {
        const id = b.id | 0, r = await one(env, "SELECT title, target FROM posts WHERE id = ? AND type = 'journal'", id); if (!r) return json({ ok: false, error: '지워진 알림장이에요' });
        const tg = J(r.target, []); if (tg.length && !tg.some(k => myKids.includes(k))) return json({ ok: false, error: '지워진 알림장이에요' });
        if (!text) return json({ ok: false, error: '댓글을 적어 주세요' });
        if ((await one(env, 'SELECT COUNT(*) AS n FROM jcmts WHERE parent = ? AND at > ?', p.id, now - 3600e3)).n >= 20) return json({ ok: false, error: '댓글을 너무 많이 남겼어요. 잠시 뒤에 해 주세요' });
        const ks = tg.length ? myKids.filter(k => tg.includes(k)) : myKids;
        await run(env, 'INSERT INTO jcmts (post, parent, rel, kids, text, pub, at, upd, del) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)', id, p.id, p.rel || '', JSON.stringify(ks), text, pub, now, now);
        try { await teamSync(env, '/sync/jcmt-alert', { kids: ks, rel: p.rel || '', title: str(r.title, 60), text: text.slice(0, 80), pub: !!pub }); } catch (_) {} // 직원에게 알림
      } else {
        const c = await one(env, 'SELECT id, post FROM jcmts WHERE id = ? AND parent = ? AND del = 0', b.cid | 0, p.id); if (!c) return json({ ok: false, error: '내가 쓴 댓글만 고칠 수 있어요' });
        if (path === '/p/jcmt-del') await run(env, 'UPDATE jcmts SET del = 1, upd = ? WHERE id = ?', now, c.id);
        else { if (!text) return json({ ok: false, error: '댓글을 적어 주세요' }); await run(env, 'UPDATE jcmts SET text = ?, pub = ?, upd = ? WHERE id = ?', text, pub, now, c.id); }
      }
      const it = (await withCmts(env, [{ id: (path === '/p/jcmt' ? b.id : (await one(env, 'SELECT post FROM jcmts WHERE id = ?', b.cid | 0)).post) | 0 }], p.id))[0];
      return json({ ok: true, cmts: it.cmts, likes: it.likes, liked: it.liked });
    }
    if (path === '/p/reply') { // 📩 봉투 답장: 참가·불참 (바꿀 수 있음)
      const id = b.id | 0, kid = String(b.kid || ''), ans = b.ans === 'yes' ? 'yes' : b.ans === 'no' ? 'no' : '';
      const r = await one(env, 'SELECT target, env, title, ev FROM posts WHERE id = ?', id);
      if (!r || !r.env) return json({ ok: false, error: '지워진 봉투예요' });
      if (!ans || !myKids.includes(kid) || !J(r.target, []).includes(kid)) return json({ ok: false, error: '답장할 수 없는 봉투예요' });
      const now = Date.now();
      await env.DB.batch([q(env, 'INSERT INTO replies (post, kid, parent, rel, ans, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(post, kid) DO UPDATE SET parent = excluded.parent, rel = excluded.rel, ans = excluded.ans, at = excluded.at', id, kid, p.id, p.rel || '', ans, now), q(env, 'INSERT OR IGNORE INTO reads (post, parent, at) VALUES (?, ?, ?)', id, p.id, now)]);
      // 2026-11-16 사용자: 봉투 답장이 느림 + 제자에게도 알림이 와야 함 → 업무 앱 신청표 반영·제자 앱 알림은 답을 보낸 뒤 뒤에서
      const later = async () => {
        if (r.ev) { try { await teamSync(env, '/sync/env-reply', { ev: r.ev, kid, ans, rel: p.rel || '' }); } catch (_) {} } // 참가 → 업무 앱 신청표 명단 (불참으로 바꾸면 빠짐)
        try { await kidPush(env, kid, ans === 'yes' ? '📩 부모님이 참가로 답장했어요! 🎉' : '📩 부모님이 봉투에 답장했어요', String(r.title || '').slice(0, 60) + (ans === 'yes' ? ' · 열심히 준비해요!' : ' · 불참 · 다음 기회에 도전해요 💪')); } catch (_) {} // 🥋 제자 앱 (알림 켠 기기만)
      };
      if (req._ctx && req._ctx.waitUntil) req._ctx.waitUntil(later()); else await later();
      return json({ ok: true, at: now });
    }
    if (path === '/p/albums') return json({ ok: true, me, items: await listPosts(env, 'album', myKids, 60) });
    if (path === '/p/photo') return photo(env, b.id, b.size);
    if (path === '/p/attendance') {
      const m = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : kstDay(new Date()).slice(0, 7);
      const rows = await all(env, 'SELECT day, name, tin, tout FROM att WHERE day LIKE ? ORDER BY day', m + '-%');
      return json({ ok: true, me, month: m, items: rows.filter(r => myKids.includes(r.name)).map(r => ({ day: r.day, name: r.name, in: r.tin, out: r.tout })) });
    }
    if (path === '/p/grow') { // 📈 성장 리포트 (2026-11-14): 달마다 출석 일수(최근 12달) + 성장 측정(업무 서버, 내 제자만)
      if (!p.ok) return json({ ok: false, error: '도장 확인 후에 볼 수 있어요' });
      const from = new Date(Date.now() + 9 * 3600e3); from.setUTCDate(1); from.setUTCMonth(0); from.setUTCFullYear(from.getUTCFullYear() - 2); // 올해 + 지난 2년 (2026-11-15: 한 해씩 보기)
      // 2026-11-17 사용자: 출석은 출석부(사범님이 누른 출석) 기준 · 한 주씩 평가 (태블릿은 등원 알림용) — 출석부를 못 부르면 예전처럼 태블릿 등원 기록
      const ks = myKids.slice(0, 10), f0 = from.toISOString().slice(0, 10), closed = [];
      (await all(env, "SELECT date, dend FROM posts WHERE type = 'schedule' AND kind = '휴관' AND COALESCE(dend, date) >= ?", f0)).forEach(r => { let d = r.date; const e = r.dend && r.dend > d ? r.dend : d; for (let n = 0; d <= e && n < 62; n++) { closed.push(d); d = new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10); } });
      const ws = ks.length ? await attSync(env, '/sync/week-stats', { names: ks, from: f0, closed }).catch(() => null) : null;
      let att = [], weeks = null;
      if (ws && ws.ok) { weeks = {}; (ws.kids || []).forEach(x => { weeks[x.name] = { w: x.weeks || [], days: x.days || [] }; Object.entries(x.months || {}).forEach(([m, n]) => att.push({ month: m, name: x.name, n })); }); }
      else att = (ks.length ? await all(env, 'SELECT substr(day, 1, 7) AS m, name, COUNT(*) AS n FROM att WHERE day >= ? AND tin IS NOT NULL AND name IN (' + ks.map(() => '?').join(',') + ') GROUP BY m, name', f0, ...ks) : []).map(r => ({ month: r.m, name: r.name, n: r.n }));
      const g = await teamSync(env, '/sync/grow', { names: ks });
      return json({ ok: true, att, weeks, attSrc: weeks ? 'book' : 'tablet', upto: ws && ws.ok ? ws.upto : '', events: g.ok ? g.events : [], kids: g.ok ? g.kids : [], growErr: g.ok ? '' : (g.error || '') });
    }
    // 행사 신청 (업무 앱 행사표에서 '학부모 앱에 신청 받기'를 켠 행사만)
    // 사범님께 연락 (버튼은 업무 앱에서 관리) · 숙제 체크
    if (path === '/p/family-request') { // 도장에 가족 추가 요청 (주소를 아무에게나 보내지 않도록)
      if (!p.ok) return json({ ok: false, error: '도장 확인 후에 할 수 있어요' });
      const rel = RELATIONS.includes(b.rel) ? b.rel : '기타', ph = String(b.ph || '').replace(/\D/g, '').slice(-4);
      if (ph.length !== 4) return json({ ok: false, error: '그분 전화번호 뒷자리 4개를 적어 주세요' });
      const kst = await kidStatus(env), kids = myKids.filter(k => kst[k] !== '퇴관');
      await run(env, 'INSERT INTO famreq (id, kids, rel, ph, by, at) VALUES (?, ?, ?, ?, ?, ?)', rid(8), JSON.stringify(kids), rel, ph, p.id, Date.now());
      await teamSync(env, '/sync/pmsg-send', { kids, kid: kids[0], tpl: '', text: rel + ' (전화 뒷자리 ' + ph + ') — 앱 주소를 보내 주시고, 가입하면 알림 관리에서 승인해 주세요', rel: p.rel, family: true });
      return json({ ok: true });
    }
    if (path === '/p/tpl-get' || path === '/p/tpl-set') { // 학부모 개인 템플릿 (2026-11-22 사용자: 도장이 아니라 보호자마다 관리, 10개 · 홈 표시 4개)
      if (path === '/p/tpl-get') { const r = await one(env, 'SELECT v FROM kv WHERE k = ?', 'ptpl:' + p.id); return json({ ok: true, tpl: r ? J(r.v, null) : null }); }
      const L = (Array.isArray(b.tpl) ? b.tpl : []).slice(0, 10).map(x => ({ id: String((x && x.id) || '').slice(0, 12), text: String((x && x.text) || '').trim().slice(0, 200), home: !!(x && x.home) })).filter(x => x.id && x.text);
      let n = 0; L.forEach(x => { if (x.home && ++n > 4) x.home = false; });
      await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ptpl:' + p.id, JSON.stringify(L));
      return json({ ok: true, tpl: L });
    }
    if (['/p/contact', '/p/contact-send', '/p/contact-cancel', '/p/contact-reply', '/p/contact-react', '/p/contact-photo', '/p/hw', '/p/hw-check'].includes(path)) {
      const kst = await kidStatus(env), kids = myKids.filter(k => kst[k] !== '퇴관');
      if (path === '/p/contact') { const r = await teamSync(env, '/sync/ptpl', { kids }); return json(r.ok ? { ...r, kids } : r); }
      // 사진 3장까지 (2026-11-19 사용자 요청, 예전 1장 photo도 받음)
      const phList = () => { const L = Array.isArray(b.photos) ? b.photos : b.photo && typeof b.photo === 'object' ? [b.photo] : []; const out = [];
        for (const x of L.slice(0, 3)) { const ph = { full: String((x && x.full) || ''), thumb: String((x && x.thumb) || '') }; if (!/^[A-Za-z0-9+/=]+$/.test(ph.full) || ph.full.length > 1500000 || !/^[A-Za-z0-9+/=]*$/.test(ph.thumb) || ph.thumb.length > 200000) return null; out.push(ph); }
        return out; };
      if (path === '/p/contact-send') { // · 이번 주만 다른 요일로 (swap)
        const photos = phList(); if (!photos) return json({ ok: false, error: '사진이 너무 커요. 다른 사진으로 해 주세요' });
        return json(await teamSync(env, '/sync/pmsg-send', { kids, kid: b.kid, tpl: b.tpl, who: b.who, why: b.why, text: b.text, day: b.day, rel: p.rel, dayreq: !!b.dayreq, photos, due: +b.due || 0, swap: Array.isArray(b.swap) ? b.swap.slice(0, 5) : [] }));
      }
      if (path === '/p/contact-cancel') return json(await teamSync(env, '/sync/pmsg-cancel', { kids, id: b.id | 0 })); // 예약 연락 취소 (2026-11-22)
      if (path === '/p/contact-reply') { const photos = phList(); if (!photos) return json({ ok: false, error: '사진이 너무 커요. 다른 사진으로 해 주세요' }); return json(await teamSync(env, '/sync/pmsg-reply', { kids, id: b.id | 0, text: b.text, rel: p.rel, photos })); } // 도장 답장에 다시 말하기 (2026-11-19)
      if (path === '/p/contact-react') return json(await teamSync(env, '/sync/pmsg-react', { kids, id: b.id | 0, i: b.i | 0, e: String(b.e || '') }));
      if (path === '/p/contact-photo') return json(await teamSync(env, '/sync/pmsg-photo', { kids, id: b.id | 0, ph: String(b.ph || ''), full: !!b.full }));
      if (path === '/p/hw') { const r = await teamSync(env, '/sync/hw', { kids }); return json(r.ok ? { ...r, kids } : r); }
      return json(await teamSync(env, '/sync/hw-check', { kids, kid: b.kid, hw: b.hw, day: b.day, on: !!b.on, rel: p.rel }));
    }
    if (path === '/p/events' || path === '/p/event-apply') {
      const kst = await kidStatus(env), kids = myKids.filter(k => kst[k] !== '퇴관');
      if (path === '/p/events') { const r = await teamSync(env, '/sync/events', { kids, preview: !!p.staff }); return json(r.ok ? { ok: true, me, kids, events: r.events } : { ok: false, error: r.error, events: [] }); }
      if (p.staff) return json({ ok: false, error: '지도진은 미리보기만 할 수 있어요' }); // 👩‍🏫 2026-12-01
      return json(await teamSync(env, '/sync/esign-set', { kids, kid: b.kid, ev: b.ev, data: b.data, cancel: !!b.cancel, rel: p.rel }));
    }
    if (path === '/p/fees') {
      return json({ ok: true, me, status: [], items: await listPosts(env, 'fee', myKids, 50) }); // 납부 여부는 안 보냄 (장부에서 관리)
    }
    return json({ ok: false, error: 'not found' }, 404);
  }

  // ═════════ 출결 태블릿 ═════════
  if (path.startsWith('/kiosk/')) {
    const tok = String(b.token || '');
    if (!tok || !(await one(env, 'SELECT tok FROM kiosks WHERE tok = ?', tok))) return json({ ok: false, error: '출결 태블릿 등록이 풀렸습니다. 공용 PIN으로 다시 등록해 주세요', relogin: true }, 401);
    if (path === '/kiosk/lookup') {
      const code = String(b.code || '').replace(/\D/g, ''), qn = b.qr ? await qrName(env, b.qr) : null; // 제자 QR로 출석 (2026-11-15) — 제자 앱의 내 출석 QR을 전면 카메라로
      if (b.qr) return json({ ok: true, now: Date.now(), minStay: MIN_STAY, kids: [] }); // 2026-11-17 사용자: QR 출석 없앰 (QR은 마일리지용) — 예전 화면이 남은 태블릿도 막음
      const today = kstDay(new Date());
      const kst8 = await kidStatus(env), kids = (await all(env, 'SELECT name, codes FROM kids')).filter(k => (qn ? k.name === qn : J(k.codes, []).includes(code)) && kst8[k.name] !== '퇴관').map(k => k.name).sort((a, c) => a.localeCompare(c, 'ko'));
      const att = await all(env, 'SELECT name, tin, tout, tin_at FROM att WHERE day = ?', today);
      return json({ ok: true, now: Date.now(), minStay: MIN_STAY, kids: kids.map(n => { const a = att.find(x => x.name === n) || {}; return { name: n, in: a.tin || null, out: a.tout || null, inAt: a.tin_at || null, outFrom: a.tin_at ? kstTime(new Date(a.tin_at + MIN_STAY)) : null }; }) });
    }
    if (path === '/kiosk/check') return json(await checkIn(env, b.name, b.act, true));
    // 등록 서류 (상담 모드): 비용 설정 받기 · 제출 → 업무 서버에 저장 (학부모 앱 서버에는 남기지 않음)
    if (path === '/kiosk/contract-cfg') return json(await teamSync(env, '/sync/contract-cfg', {}));
    if (path === '/kiosk/contract-save') {
      const rec = b.rec && typeof b.rec === 'object' ? b.rec : null, sign = String(b.sign || '');
      if (!rec || !String(rec.name || '').trim()) return json({ ok: false, error: '이름이 없어요' });
      if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sign) || sign.length > 400000) return json({ ok: false, error: '서명을 다시 해 주세요' });
      if (JSON.stringify(rec).length > 120000) return json({ ok: false, error: '내용이 너무 길어요' });
      return json(await teamSync(env, '/sync/contract-save', { rec, sign }));
    }
    if (path === '/kiosk/admin') { // 태블릿 관리자 모드 (모드 바꾸기·소리 확인) — 관리자 비밀번호
      const k = 'kad:' + (req.headers.get('cf-connecting-ip') || 'x'), lu = await lockUntil(env, k);
      if (lu) return json({ ok: false, error: lockText(lu) });
      const pinOk = b.pin ? !!(await teamSync(env, '/sync/pin-check', { shared: true, pin: str(b.pin, 12) })).ok : false; // 공용 PIN (업무 앱 '도장 공용' 계정)
      if (!pinOk) return json({ ok: false, error: failText('공용 PIN이 맞지 않아요', await failAdd(env, k)) }); // 예전 관리자 비밀번호는 2026-11-13부터 안 받음
      await failClear(env, k);
      return json({ ok: true });
    }
  }

  // ═════════ 출석부 서버에서 부름 (서비스 바인딩, SYNC_KEY 확인) ═════════
  if (path === '/sync/kqr-who') { const name = await qrName(env, b.qr); return json(name ? { ok: true, name } : { ok: false, error: '해랑경희 제자 QR이 아니에요' }); } // 업무 앱 마일리지에서 QR 찍기 (2026-11-15)
  if (path === '/sync/kid-push-many') { // 🥋 제자 앱 여러 명에게 (2026-11-15): items [{name,title,body}] 이름마다 다른 글 / all {title,body,except} 알림 켠 제자 모두 — 6대씩, next 로 이어서
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const cut = (x, n) => String(x || '').slice(0, n), M = new Map((Array.isArray(b.items) ? b.items : []).slice(0, 400).map(x => [cut(x.name, 20), { title: cut(x.title, 60), body: cut(x.body, 200) }]).filter(([n, x]) => n && x.title));
    const A = b.all && b.all.title ? { title: cut(b.all.title, 60), body: cut(b.all.body, 200) } : null, ex = new Set(A && Array.isArray(b.all.except) ? b.all.except.map(x => cut(x, 20)) : []);
    return json(await kidPushSome(env, M, A, ex, b.offset | 0));
  }
  if (path === '/sync/best-merge') { // 이달의 최우수 발표용: 기네스 1등(업무 서버) + 알림 관리에서 직접 넣은 이름
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const q = String(b.q || ''), km = J(((await one(env, "SELECT v FROM kv WHERE k = 'kmode'")) || {}).v, {}) || {};
    return json({ ok: true, best: mergeBest(b.auto && b.auto.q === q ? [b.auto] : [], (km.best || []).filter(x => x.q === q))[0] || null });
  }
  if (path === '/sync/kid-push') { // 🥋 제자 앱 기기에만 알림 (2026-11-15: 선범단 도장 → 그 제자만)
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    return json(await kidPush(env, String(b.name || ''), String(b.title || '').slice(0, 60), String(b.body || '').slice(0, 200)));
  }
  if (path === '/sync/notify') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const name = cleanNames([b.name])[0];
    if (!name) return json({ ok: false, error: '이름' });
    const r = await send(env, { kind: '출결', title: b.title, body: b.body, children: [name], view: b.view === 'home' ? '' : b.view === 'plan' ? 'plan' : b.view === 'contact' ? 'contact' : 'attendance', att: !b.view || b.view === 'attendance' }); // 'contact' = 사범님께 연락 창 (2026-11-19) // view 'home' = 학부모 연락 확인 알림, 'plan' = 행사 신청 취소 알림
    if (r.ok && !r.total) { // 받을 분 0명 — 원인을 나눠서 알려 줌 (2026-12-02: 행사 알림인데 '출결 알림 받을 분' 문구가 나와서)
      const ps = (await all(env, 'SELECT id, kids, ep FROM parents WHERE ok = 1')).filter(p => J(p.kids, []).includes(name)), att = !b.view || b.view === 'attendance';
      if (!ps.length) return json({ ok: false, error: name + ' 학생은 학부모 앱에 가입한 보호자가 없어요' });
      if (!ps.some(p => p.ep)) return json({ ok: false, error: name + ' 보호자님이 학부모 앱 알림을 켜지 않으셨어요 (보호자님께 알림 허용을 부탁해 주세요)' });
      if (!att && await pauseHidden(env) && pausedFam(await kidStatus(env), [name])) return json({ ok: false, error: name + ' 학생은 휴원 중이라 알림이 안 가요 (알림 관리 → 명단에서 휴원 가정에 앱을 안 보이게 해 두었어요)' });
      if (att) { const pk = (await attPicks(env, [name]))[name]; return json({ ok: false, error: pk ? name + ' 학생 출결 알림 받는 보호자님이 알림을 켜지 않으셨어요' : name + ' 학생은 출결 알림 받을 분이 정해지지 않았어요 (업무 앱 원생 정보에서 골라 주세요)' }); }
      return json({ ok: false, error: name + ' 보호자님께 알림을 보내지 못했어요' });
    }
    return json({ ...r, ok: !!r.ok && r.sent > 0, error: r.ok && !r.sent ? '보호자 휴대폰에 보내지 못했습니다 (알림이 꺼져 있을 수 있음)' : r.error });
  }

  // 업무 앱: 도장 일정(알림 관리 일정표)을 업무 앱 달력에 · 업무 앱에서 만든 신청표의 날짜를 일정표에 (2026-11-13)
  if (path === '/sync/schedule' || path === '/sync/sched-add' || path === '/sync/sched-upd') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    if (path === '/sync/schedule') {
      const from = /^\d{4}-\d{2}-\d{2}$/.test(b.from || '') ? b.from : '0000', to = /^\d{4}-\d{2}-\d{2}$/.test(b.to || '') ? b.to : '9999';
      const rows = await all(env, "SELECT id, kind, title, body, date, dend, ev, tm FROM posts WHERE type = 'schedule' AND COALESCE(dend, date) >= ? AND date <= ? ORDER BY date LIMIT 400", from, to);
      return json({ ok: true, items: rows.map(r => ({ id: r.id, kind: r.kind || '', title: r.title, body: r.body || '', date: r.date, end: r.dend || '', tm: r.tm || '', ev: r.ev || '' })) });
    }
    const title = String(b.title || '').slice(0, 100).trim(), date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null;
    if (path === '/sync/sched-add') {
      if (!title || !date) return json({ ok: false, error: '제목과 날짜가 필요해요' });
      const had = b.ev ? await one(env, "SELECT id FROM posts WHERE type = 'schedule' AND ev = ?", String(b.ev).slice(0, 40)) : null; // 같은 신청표로 두 번 안 만듦
      if (had) return json({ ok: true, id: had.id });
      const r = await run(env, 'INSERT INTO posts (type, kind, title, body, date, target, photos, pin, created, urgent, ask, ev) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?)', 'schedule', String(b.kind || '행사').slice(0, 10), title, String(b.body || '').slice(0, 3000), date, '[]', '[]', Date.now(), String(b.ev || '').slice(0, 40) || null);
      return json({ ok: true, id: r.meta && r.meta.last_row_id });
    }
    const p = await one(env, "SELECT id FROM posts WHERE type = 'schedule' AND id = ?", b.id | 0); if (!p) return json({ ok: false, error: '일정표에서 지워진 일정이에요' });
    if (b.del) { await run(env, 'UPDATE posts SET ev = NULL WHERE id = ?', p.id); return json({ ok: true }); } // 신청표를 지우면 일정은 남기고 연결만 풂
    if (!title || !date) return json({ ok: false, error: '제목과 날짜가 필요해요' });
    await run(env, 'UPDATE posts SET title = ?, date = ? WHERE id = ?', title, date, p.id);
    return json({ ok: true });
  }

  // 업무 앱 관리자: 태블릿 '하루 여러 번 등·하원 허용' (방학 등)
  if (path === '/sync/kiosk-multi') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    await run(env, "INSERT INTO kv (k, v) VALUES ('kioskMulti', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", b.on ? '1' : '0');
    return json({ ok: true });
  }
  // 출석부: 그날 제자들의 점퍼·가방 정리(p) · 도복 접어 넣기(m) 체크 보기 / 사범님이 체크 (2026-11-29 사용자 — 제자 앱은 보기만)
  if (path === '/sync/kday-get' || path === '/sync/kday-set') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const today = kstDay(new Date()), day = String(b.day || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ ok: false, error: '날짜를 확인해 주세요' });
    if (path === '/sync/kday-get') { const map = {}; for (const n of cleanNames(Array.isArray(b.names) ? b.names.slice(0, 300) : [], 300)) { const d = (await kvj(env, 'kday:' + n)) || {}; if (d[day]) map[n] = d[day]; } return json({ ok: true, map }); }
    const k = String(b.k || ''), name = cleanNames([b.name])[0];
    if (day > today || !['p', 'm'].includes(k) || !name) return json({ ok: false, error: '체크할 수 없는 날이에요' });
    const d = (await kvj(env, 'kday:' + name)) || {}, x = Object.assign({}, d[day] || {}); if (b.on) x[k] = 1; else delete x[k];
    if (Object.keys(x).length) d[day] = x; else delete d[day];
    const keep = kstAdd(today, -400); Object.keys(d).forEach(z => { if (z < keep) delete d[z]; });
    await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'kday:' + name, JSON.stringify(d)); return json({ ok: true, name, v: x });
  }
  // 출석부: 태블릿을 안 누른 제자를 사범님이 출석 처리하면서 '등원 알림 보내기'를 고른 경우 (태블릿 등원과 같게 기록 → 나중에 태블릿을 또 눌러도 겹치지 않음)
  if (path === '/sync/teacher-checkin') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const name = cleanNames([b.name])[0]; if (!name) return json({ ok: false, error: '이름' });
    if (!(await one(env, 'SELECT name FROM kids WHERE name = ?', name))) return json({ ok: false, error: name + ' 학생은 알림 앱 명단에 없어요' });
    const act = b.act === 'out' ? 'out' : 'in', force = !!b.force; // 출석부 '등·하원' 탭 (2026-11-16, 알림 관리 출결을 옮김): 하원도, 다시 보내기도
    const a = await one(env, 'SELECT tin, tout FROM att WHERE day = ? AND name = ?', kstDay(new Date()), name);
    if (!force && a && (act === 'in' ? a.tin : a.tout)) return json({ ok: true, already: true, time: act === 'in' ? a.tin : a.tout });
    const r = await checkIn(env, name, act, false);
    return json(r.ok ? { ok: true, sent: r.sent, total: r.total, time: r.time } : r);
  }
  if (path === '/sync/comp-set') { // 업무 앱 대회 신청표 결과 → 제자 앱 명예의 전당 대회 기록 (같은 신청표면 바꿔 씀, 2026-11-16)
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const T = (v, n) => String(v == null ? '' : v).trim().slice(0, n), km = J(((await one(env, "SELECT v FROM kv WHERE k = 'kmode'")) || {}).v, {}) || {}, id = T(b.id, 40);
    const c = { id, date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : kstDay(new Date()), title: T(b.title, 80), rows: (Array.isArray(b.rows) ? b.rows : []).map(r => ({ name: T(r && r.name, 20), medal: ['금', '은', '동', '참가'].includes(r && r.medal) ? r.medal : '참가', ev: T(r && r.ev, 30) })).filter(r => r.name).slice(0, 60) };
    km.comps = (km.comps || []).filter(x => x.id !== id).concat([c]).sort((a, z) => a.date.localeCompare(z.date)).slice(-200);
    await run(env, "INSERT INTO kv (k, v) VALUES ('kmode', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(km)); return json({ ok: true });
  }
  if (path === '/sync/ksb-photo' || path === '/sync/ksb-photo-get') { // 업무 앱 원생 정보에서 선범단 사진 (2026-11-16, 알림 관리 제자 탭을 뺌)
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const n = String(b.name || '').slice(0, 20); if (!n) return json({ ok: false, error: '이름이 없어요' });
    if (path === '/sync/ksb-photo-get') return json({ ok: true, data: (await kvj(env, 'ksbph:' + n)) || '' });
    const d = String(b.data || ''); if (!d) { await run(env, 'DELETE FROM kv WHERE k = ?', 'ksbph:' + n); return json({ ok: true }); }
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d) || d.length > 120000) return json({ ok: false, error: '사진이 너무 커요' });
    await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ksbph:' + n, JSON.stringify(d)); return json({ ok: true });
  }
  if (path === '/sync/today-att') { // 출석부 '등·하원' 탭: 오늘 등원·하원 시각 + 알림 받을 보호자 수
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const at = await all(env, 'SELECT name, tin, tout FROM att WHERE day = ?', kstDay(new Date())), ps = await all(env, 'SELECT kids FROM parents WHERE ok = 1'), g = {};
    ps.forEach(p => J(p.kids, []).forEach(k => { g[k] = (g[k] || 0) + 1; }));
    const kd = await all(env, 'SELECT name, sid FROM kids');
    return json({ ok: true, list: kd.map(k => { const x = at.find(y => y.name === k.name) || {}; return { name: k.name, sid: k.sid || '', in: x.tin || '', out: x.tout || '', g: g[k.name] || 0 }; }) });
  }
  // 업무 앱: 숙제 올릴 때 학부모님께 알림 (대상 제자 또는 모두)
  if (path === '/sync/qwin-set') { // 🏆 분기 기네스 1위 (업무 앱 기록장에서 발표, 2026-11-19) → 학부모 앱 홈·제자 정보에 'ㅇㅇ이가 … 1위했어요!'
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const key = str(b.key, 10); if (!/^\d{4}-Q[1-4]$/.test(key)) return json({ ok: false, error: '잘못된 분기' });
    const L = J((await one(env, "SELECT v FROM kv WHERE k = 'qwins'") || {}).v, []).filter(x => x.key !== key);
    L.push({ key, label: str(b.label, 12), ev: str(b.ev, 30), unit: str(b.unit, 8), at: Date.now(), w: (Array.isArray(b.w) ? b.w : []).slice(0, 30).map(x => ({ name: str(x.name, 20), grp: str(x.grp, 12), v: x.v })) });
    await run(env, "INSERT INTO kv (k, v) VALUES ('qwins', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(L.sort((x, y) => x.key < y.key ? -1 : 1).slice(-12)));
    return json({ ok: true });
  }
  if (path === '/sync/broadcast') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    return json(await send(env, { kind: ['심사', '성장', '대회', '기네스'].includes(b.kind) ? b.kind : '미션', title: b.title, body: b.body, children: b.children, staff: !!b.staff, view: b.view === 'grow' ? 'grow' : '', offset: b.offset | 0, att: !!b.att })); // att = 제자마다 출결 알림 받는 분(기본 어머니)만 (2026-11-19 기네스) // view 'grow' = 승급 심사 결과·성장 리포트 → 성장 리포트 // 무료 한도 때문에 6명씩 — 업무 앱이 next 로 이어서 부름
  }
  // ⏰ 일정 예약 발행 (2026-11-24): 업무 서버 cron(5분마다)이 부름. 시각이 된 일정은 이미 학부모에게 보이고(pubat 비교), 여기서 표시를 지우고 알림을 6대씩 보냄
  if (path === '/sync/sched-due') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    let job = J((await one(env, "SELECT v FROM kv WHERE k = 'schedPush'") || {}).v, null);
    { // ⏰ 예약된 '이 달 계획'(수련 주제·이달의 공지)이 시각이 되면 수련 계획에 넣음 (2026-11-30)
      const PR = await getPlanRes(env), now = Date.now(), dueP = PR.filter(x => x.at <= now);
      if (dueP.length) {
        const pl = (await getPlan(env)) || { weekday: {}, focus: [], months: [] };
        for (const x of dueP) { pl.focus = [...(pl.focus || []).filter(f => String(f.date || '').slice(0, 7) !== x.month), ...(x.focus || [])]; pl.months = [...(pl.months || []).filter(m => m.month !== x.month), ...((x.notices || []).length ? [{ month: x.month, notices: x.notices }] : [])]; }
        const p = cleanPlan(pl); if (p) await run(env, "INSERT INTO kv (k, v) VALUES ('plan', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(p));
        await run(env, "INSERT INTO kv (k, v) VALUES ('planRes', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(PR.filter(x => x.at > now)));
        const N = dueP.filter(x => x.notify); // 같이 예약한 일정이 없을 때만 여기서 알림 (일정이 있으면 일정 알림으로 한 번에 감)
        if (N.length && !job) { job = { title: '[일정] ' + (+N[0].month.slice(5)) + '월 일정이 올라왔어요', body: N.flatMap(x => (x.focus || []).map(f => (+f.date.slice(8)) + '일 ' + f.title)).join(' · ').slice(0, 150) || '이달의 수련 계획이 올라왔어요', off: 0 }; }
      }
    }
    if (!job) {
      const due = await all(env, "SELECT id, title, body, date, pubat, pnotify, tm FROM posts WHERE type = 'schedule' AND pubat IS NOT NULL AND pubat <= ? ORDER BY date LIMIT 100", Date.now());
      if (!due.length) return json({ ok: true, released: 0, next: null });
      await env.DB.batch(due.map(r => q(env, 'UPDATE posts SET pubat = NULL, pnotify = 0, created = ? WHERE id = ?', r.pubat, r.id)));
      const N = due.filter(r => r.pnotify), md = d => (+d.slice(5, 7)) + '/' + (+d.slice(8));
      if (!N.length) return json({ ok: true, released: due.length, next: null });
      const ms = [...new Set(N.map(r => r.date.slice(0, 7)))];
      job = N.length === 1 ? { title: '[일정] ' + N[0].title, body: md(N[0].date) + (N[0].tm ? ' ' + N[0].tm : '') + (N[0].body ? ' · ' + String(N[0].body).slice(0, 100) : '') }
        : { title: '[일정] ' + (ms.length === 1 ? (+ms[0].slice(5)) + '월 일정이 올라왔어요' : '새 일정 ' + N.length + '개가 올라왔어요'), body: N.map(r => md(r.date) + ' ' + tmPre(r) + r.title).join(' · ').slice(0, 150) };
      job.off = 0;
    }
    const r = await send(env, { title: job.title, body: job.body, kind: '일정', children: [], view: 'schedule', offset: job.off | 0 });
    if (!r.ok || r.next === null || r.next === undefined) await run(env, "DELETE FROM kv WHERE k = 'schedPush'");
    else await run(env, "INSERT INTO kv (k, v) VALUES ('schedPush', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify({ ...job, off: r.next }));
    return json({ ok: true, sent: r.sent || 0, next: r.ok && r.next != null ? r.next : null });
  }
  // 업무 앱 '한 파일 백업': 표 목록·표 내용 (관리자 비밀번호는 업무 서버가 먼저 확인)
  if (path === '/sync/bk-tables' || path === '/sync/bk-dump') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    return json(path === '/sync/bk-tables' ? { ok: true, tables: await bkTables(env) } : await bkDump(env, String(b.table || ''), b.after));
  }
  // 업무 앱 '백업 다시 넣기' (관리자 + 관리자 비밀번호 + 지금 상태 먼저 받기는 업무 서버가 확인) 2026-11-13
  if (path === '/sync/rs-count' || path === '/sync/rs-put' || path === '/sync/rs-sweep' || path === '/sync/rs-done') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    if (path === '/sync/rs-count') return json({ ok: true, tables: await bkTables(env), counts: await rsCounts(env), pks: await rsPks(env) });
    if (path === '/sync/rs-put') return json(await rsPut(env, String(b.table || ''), b.rows));
    if (path === '/sync/rs-sweep') return json(await rsSweep(env, String(b.table || ''), b.keep, b.n));
    await run(env, "DELETE FROM kv WHERE k = 'kidStatus'"); return json({ ok: true }); // 회원 상태는 출석부에서 다시 받음
  }
  // 업무 앱 원생 화면: 그 제자의 가족 초대번호(QR)·학부모 앱 가입 상태 (2026-11-13)
  if (path === '/sync/kid-remove') { // 출석부 원생 삭제 → 학부모 앱·태블릿에서도 (2026-11-14)
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    return json(await kidRemove(env, cleanNames([b.name])[0] || '', !!b.dry));
  }
  if (path === '/sync/kid-apps') { // 업무 앱 원생 목록 '제자 1 · 보호자 2' (2026-11-19 사용자) — 이름마다 승인된 보호자·승인 대기·제자 앱 기기 수
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const o = {}, g = n => o[n] || (o[n] = { p: 0, w: 0, k: 0 });
    for (const r of await all(env, 'SELECT kids, ok FROM parents')) for (const n of J(r.kids, [])) g(n)[r.ok ? 'p' : 'w']++;
    for (const r of await all(env, 'SELECT name, COUNT(*) AS n FROM ksess GROUP BY name')) if (!KSTAFF.includes(r.name)) g(r.name).k = r.n;
    return json({ ok: true, apps: o });
  }
  if (path === '/sync/kid-family' || path === '/sync/invite-save' || path === '/sync/fam-refresh') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    if (path === '/sync/fam-refresh') { await run(env, "DELETE FROM kv WHERE k = 'kidStatus'"); try { await kidStatus(env); } catch (_) {} return json({ ok: true }); } // 업무 앱에서 형제·자매를 묶으면 10분을 안 기다리고 바로 보호자 앱에 (2026-12-10 사용자)
    if (path === '/sync/invite-save') { await run(env, "DELETE FROM kv WHERE k = 'kidStatus'"); try { await kidStatus(env); } catch (_) {} return json(await inviteSave(env, b)); } // 방금 등록한 원생도 바로 명단에
    const name = cleanNames([b.name])[0]; if (!name) return json({ ok: false, error: '이름' });
    const k = await one(env, 'SELECT codes FROM kids WHERE name = ?', name);
    const at = (await kvj(env, 'attTo')) || {}, pick = (await attPicks(env, [name]))[name] || '';
    const parents = (await all(env, 'SELECT id, rel, ph, ok, created, inv, kids, ep FROM parents')).filter(p => J(p.kids, []).includes(name)).map(p => ({ id: p.id, rel: p.rel, ph: p.ph || '', ok: !!p.ok, push: !!p.ep, at: p.created, inv: p.inv || '', att: p.id === pick, sib: J(p.kids, []).filter(n => n !== name) }));
    return json({ ok: true, onKiosk: !!k, codes: k ? J(k.codes, []) : [], invites: await inviteList(env, name), parents, attSet: !!(at[name] && parents.some(p => p.id === at[name])) });
  }
  if (path === '/sync/parent-out') { // 업무 앱 원생 정보: 가입한 휴대폰 로그아웃 → 그 폰은 가입 화면으로 돌아가 관계(어머니·아버지)를 다시 고름 (2026-12-09 사용자)
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const name = cleanNames([b.name])[0], id = String(b.id || ''); if (!name || !id) return json({ ok: false, error: '이름' });
    const p = await one(env, 'SELECT id, kids, rel FROM parents WHERE id = ? AND (staff IS NULL OR staff = 0)', id); if (!p || !J(p.kids, []).includes(name)) return json({ ok: false, error: '이 제자의 보호자가 아니에요' });
    await run(env, 'DELETE FROM parents WHERE id = ?', id);
    const at = (await kvj(env, 'attTo')) || {}; let ch = false; for (const k of Object.keys(at)) if (at[k] === id) { delete at[k]; ch = true; }
    if (ch) await run(env, "INSERT INTO kv (k, v) VALUES ('attTo', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(at));
    return json({ ok: true, rel: p.rel || '' });
  }
  if (path === '/sync/kid-attto') { // 업무 앱 원생 정보: 출결 알림 받는 분 고르기 (id 비우면 기본 = 어머니) 2026-11-16
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const name = cleanNames([b.name])[0]; if (!name) return json({ ok: false, error: '이름' });
    const id = String(b.id || ''), at = (await kvj(env, 'attTo')) || {};
    if (id) { const p = await one(env, 'SELECT id, kids, ok FROM parents WHERE id = ?', id); if (!p || !p.ok || !J(p.kids, []).includes(name)) return json({ ok: false, error: '승인된 보호자만 고를 수 있어요' }); at[name] = id; } else delete at[name];
    await run(env, "INSERT INTO kv (k, v) VALUES ('attTo', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(at));
    return json({ ok: true });
  }
  // 출석부 로그인: 업무 앱 직원 이름·PIN 확인을 대신 전해 줌 (출석부에는 업무 서버 연결이 없음) 2026-11-13
  if (path === '/sync/cneed-ping') { // 출석부 '연락 필요' → 업무 서버가 바로 직원 알림 (2026-11-16)
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    return json(await teamSync(env, '/sync/cneed-ping', {}));
  }
  if (path === '/sync/staff-members' || path === '/sync/staff-pin' || path === '/sync/staff-tok') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    if (path === '/sync/staff-members') return json(await teamSync(env, '/sync/members', {}));
    if (path === '/sync/staff-tok') return json(await teamSync(env, '/sync/tok-check', { tok: str(b.ttok, 64) })); // 출석부 자동 로그인 (2026-11-14)
    const r = await teamSync(env, '/sync/pin-check', { mid: str(b.mid, 40), pin: str(b.pin, 12) });
    return json(r.ok ? { ok: true, id: r.id, name: r.name, boss: !!r.boss, shared: !!r.shared } : { ok: false, mustPin: !!r.mustPin, error: r.error || 'PIN이 맞지 않아요' });
  }
  // 🔑 업무 앱 더보기 → 제자 코드 만들기 (2026-11-14): 명단 + 새 코드 (예전 기기는 그대로 둠)
  if (path === '/sync/kcode-list' || path === '/sync/kcode-new') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    if (path === '/sync/kcode-list') {
      const ks = (await all(env, 'SELECT name FROM kids ORDER BY name')).map(r => r.name), ss = await all(env, 'SELECT name, COUNT(*) AS n FROM ksess GROUP BY name');
      return json({ ok: true, items: ks.map(n => { const s2 = ss.find(x => x.name === n); return { name: n, devices: s2 ? s2.n : 0 }; }), staff: KSTAFF.map(n => { const s2 = ss.find(x => x.name === n); return { name: n, devices: s2 ? s2.n : 0 }; }) });
    }
    const name = str(b.name, 20).trim(); if (!KSTAFF.includes(name) && !(await one(env, 'SELECT name FROM kids WHERE name = ?', name))) return json({ ok: false, error: '명단에 없는 제자예요' });
    const code = await newKcode(env, name); if (!code) return json({ ok: false, error: '코드를 만들지 못했어요. 다시 눌러 주세요' });
    return json({ ok: true, code, name, exp: Date.now() + KCODE_TTL });
  }
  // 업무 앱 첫 화면: 가입 승인 기다리는 보호자 수
  if (path === '/sync/pending') {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    const r = await one(env, 'SELECT COUNT(*) AS n FROM parents WHERE ok = 0');
    // 2026-11-18 업무 앱 대시보드: 기다리는 가정 이름(확인할 것 카드) + 참고 현황의 앱 가입 수 (부모님 · 제자 앱, 직원 시험 이름 빼고)
    const wait = (await all(env, 'SELECT kids, rel, created FROM parents WHERE ok = 0 ORDER BY created DESC LIMIT 5')).map(x => ({ kids: J(x.kids, []), rel: x.rel || '', at: x.created || 0 }));
    const pr = await all(env, 'SELECT kids FROM parents WHERE ok = 1'), pk = new Set(pr.flatMap(x => J(x.kids, [])));
    const ksn = (await all(env, 'SELECT DISTINCT name FROM ksess')).map(x => x.name).filter(n => !KSTAFF.includes(n));
    return json({ ok: true, pending: r ? r.n : 0, wait, apps: { parents: pr.length, families: pk.size, kids: ksn.length } });
  }

  // ═════════ 알림 관리 로그인: 직원 각자 업무 앱 PIN (공용 기기는 '도장 공용' PIN) ═════════
  if (path === '/staff/members') {
    const r = await teamSync(env, '/sync/members', {});
    return json(r.ok ? { ok: true, members: (r.members || []).map(m => ({ id: m.id, name: m.name, shared: m.shared })) } : { ok: false, error: '업무 앱에 연결하지 못했어요' });
  }
  if (path === '/staff/login') {
    const ip = 'stf:' + (req.headers.get('cf-connecting-ip') || 'x'), lu = await lockUntil(env, ip);
    if (lu) return json({ ok: false, error: lockText(lu) }, 429);
    const r = await teamSync(env, '/sync/pin-check', { mid: str(b.mid, 40), pin: str(b.pin, 12) });
    if (r.mustPin) return json({ ok: false, error: r.error }, 403);
    if (!r.ok) return json({ ok: false, error: failText('PIN이 맞지 않아요', await failAdd(env, ip)) }, 401);
    await failClear(env, ip);
    const tok = rid(24);
    await run(env, 'INSERT INTO asess (tok, mid, name, shared, created, boss) VALUES (?, ?, ?, ?, ?, ?)', tok, r.id, r.name, r.shared ? 1 : 0, Date.now(), r.boss ? 1 : 0);
    return json({ ok: true, tok, name: r.name });
  }
  // 업무 앱에서 열면 자동 로그인 (2026-11-14 사용자 결정): 업무 앱 로그인(같은 휴대폰)을 업무 서버에 확인 → 알림 관리 세션
  if (path === '/staff/sso') {
    const r = await teamSync(env, '/sync/tok-check', { tok: str(b.ttok, 64) }); if (!r.ok) return json({ ok: false });
    const tok = rid(24);
    await run(env, 'INSERT INTO asess (tok, mid, name, shared, created, boss) VALUES (?, ?, ?, ?, ?, ?)', tok, r.id, r.name, r.shared ? 1 : 0, Date.now(), r.boss ? 1 : 0);
    return json({ ok: true, tok, name: r.name });
  }
  if (path === '/staff/logout') { await run(env, 'DELETE FROM asess WHERE tok = ?', str(b.tok, 64)); return json({ ok: true }); }
  // ═════════ 관리 화면 (직원 PIN 로그인 / 태블릿 등록은 공용 PIN) ═════════
  if (path.startsWith('/admin/')) {
    const ip = req.headers.get('cf-connecting-ip') || 'x';
    const lu = await lockUntil(env, ip);
    if (lu) return json({ ok: false, error: lockText(lu) }, 429);
    const ses = b.tok ? await one(env, 'SELECT * FROM asess WHERE tok = ?', str(b.tok, 64)) : null;
    if (ses && ses.created < Date.now() - 180 * 86400e3) { await run(env, 'DELETE FROM asess WHERE tok = ?', ses.tok); return json({ ok: false, relogin: true, error: '다시 로그인해 주세요' }, 401); }
    if (ses) { if (ses.created < Date.now() - 86400e3) await run(env, 'UPDATE asess SET created = ? WHERE tok = ?', Date.now(), ses.tok); } // 쓰는 동안은 로그인 유지
    else if (b.tok) return json({ ok: false, relogin: true, error: '다시 로그인해 주세요' }, 401);
    else if (b.spin && path === '/admin/kiosk-token') { // 태블릿 등록은 공용 PIN으로 (공용 기기)
      if (!(await teamSync(env, '/sync/pin-check', { shared: true, pin: str(b.spin, 12) })).ok) return json({ ok: false, error: failText('공용 PIN이 맞지 않아요', await failAdd(env, ip)) }, 401);
      await failClear(env, ip);
    }
    else return json({ ok: false, relogin: true, error: '다시 로그인해 주세요' }, 401); // 예전 관리자 비밀번호(password)는 2026-11-13부터 안 받음 (장부·내려받기·백업의 /ledger/admin-check는 그대로)

    if (path === '/admin/status') {
      const today = kstDay(new Date());
      const parents = await all(env, 'SELECT id, kids, rel, ph, ok, created, ep, inv FROM parents ORDER BY created DESC');
      const kids = await all(env, 'SELECT name, codes FROM kids'), kst8 = await kidStatus(env);
      const att = await all(env, 'SELECT name, tin, tout FROM att WHERE day = ?', today);
      const boss = !!(ses && ses.boss), apk = await attPicks(env, kids.map(k => k.name));
      const list = kids.map(k => k.name).filter(n => boss || kst8[n] !== '퇴관').sort((a, c) => a.localeCompare(c, 'ko')).map(n => {
        const k = kids.find(x => x.name === n), a = att.find(x => x.name === n);
        return {
          name: n, codes: J(k.codes, []), today: a ? { in: a.tin, out: a.tout } : {}, status: kst8[n] || '',
          guardians: parents.filter(p => p.ok && J(p.kids, []).includes(n)).map(p => ({ id: p.id, rel: p.rel, ph: p.ph, push: !!p.ep, att: apk[n] === p.id })),
        };
      });
      const freq = await all(env, 'SELECT kids, rel, ph FROM famreq WHERE at > ?', Date.now() - 60 * 86400e3);
      const invs = await all(env, 'SELECT code, name FROM invites');
      const pl = parents.some(p => !p.ok) ? await attSync(env, '/sync/roster', { all: true, phones: true }) : {};
      const phOf = new Map(((pl && pl.students) || []).map(x => [x.name, (x.phones || []).map(v => v.slice(-4))]));
      const pending = parents.filter(p => !p.ok).map(p => ({ id: p.id, children: J(p.kids, []), rel: p.rel, ph: p.ph, at: p.created,
        phMatch: J(p.kids, []).some(k => (phOf.get(k) || []).includes(String(p.ph || '').slice(-4))) ? 'same' : J(p.kids, []).some(k => (phOf.get(k) || []).length) ? 'diff' : 'none',
        famreq: freq.some(f => f.ph === p.ph && J(f.kids, []).some(k => J(p.kids, []).includes(k))),
        inv: p.inv || '', invName: p.inv ? ((invs.find(i => i.code === p.inv) || {}).name || '') : '' }));
      const inviteOpen = ((await one(env, "SELECT v FROM kv WHERE k = 'inviteOpen'")) || {}).v === '1';
      return json({ ok: true, devices: parents.filter(p => p.ep).length, kids: list, pending, inviteOpen, pauseShow: !(await pauseHidden(env)) });
    }
    if (path === '/admin/approve') {
      const p = await one(env, 'SELECT * FROM parents WHERE id = ?', String(b.id || ''));
      if (!p) return json({ ok: false, error: '이미 지워진 등록입니다' });
      if (!b.approve) { await run(env, 'DELETE FROM parents WHERE id = ?', p.id); return json({ ok: true }); }
      // 승인하면 아이를 명단에 넣고, 보호자 휴대폰 뒷자리를 출결번호로 연결
      for (const n of J(p.kids, [])) {
        const k = await one(env, 'SELECT codes FROM kids WHERE name = ?', n);
        const codes = k ? J(k.codes, []) : [];
        if (p.ph && !codes.includes(p.ph)) codes.push(p.ph);
        await run(env, 'INSERT INTO kids (name, codes, created) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET codes = excluded.codes', n, JSON.stringify(codes), Date.now());
      }
      await run(env, 'UPDATE parents SET ok = 1 WHERE id = ?', p.id);
      // 승인됐다고 그 보호자 휴대폰에 알림 (2026-11-13 사용자 요청 · 문구 그대로)
      let pushed = false;
      if (p.ep) { try { pushed = await pushOne(env, p, '✅ 어플 인증이 완료되었습니다', '아직 승인 요청 중으로 뜬다면 어플을 완전히 종료 후 다시 이용해주세요!', ''); } catch (_) {} }
      // 같은 제자의 기존 보호자에게도 알림 (2026-11-16 테스트: 체크리스트 '새 보호자 승인됨 → 기존 보호자') — 모르는 사람이 가입했을 때 바로 알 수 있게
      let told = 0; const pk = J(p.kids, []);
      for (const o of await all(env, 'SELECT * FROM parents WHERE ok = 1 AND id <> ? AND ep IS NOT NULL', p.id)) {
        const same = J(o.kids, []).filter(k => pk.includes(k)); if (!same.length || told >= 6) continue;
        try { if (await pushOne(env, o, '👪 새 보호자가 등록되었어요', same.join('·') + ' 보호자로 ' + (p.rel || '가족') + '(번호 뒷자리 ' + String(p.ph || '').slice(-4) + ')님이 학부모 앱에 등록되었어요. 모르는 분이면 도장에 알려 주세요', '')) told++; } catch (_) {}
      }
      try { await teamSync(env, '/sync/approve-alert', { kids: pk, rel: p.rel || '', by: (ses && ses.name) || '', mid: (ses && ses.mid) || '' }); } catch (_) {} // 직원에게도 승인 알림 (2026-11-24 사용자 요청)
      return json({ ok: true, pushed, told });
    }
    // ── 초대번호 (가정마다 따로, 가입할 수 있는 휴대폰 수 제한) ──
    if (path === '/admin/invites') return json({ ok: true, items: await inviteList(env) });
    if (path === '/admin/invite-save') return json(await inviteSave(env, b));
    if (path === '/admin/invite-del') { await run(env, 'DELETE FROM invites WHERE code = ?', String(b.code || '')); return json({ ok: true }); } // 이미 가입한 보호자는 그대로
    if (path === '/admin/pause-show') { await run(env, "INSERT INTO kv (k, v) VALUES ('pauseHide', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", b.on ? '0' : '1'); return json({ ok: true }); } // 휴원 가정에 학부모 앱 보이기 (2026-12-22)
    if (path === '/admin/invite-open') { await run(env, "INSERT INTO kv (k, v) VALUES ('inviteOpen', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", b.on ? '1' : '0'); return json({ ok: true }); }
    if (path === '/admin/remove-device') { await run(env, 'DELETE FROM parents WHERE id = ?', String(b.id || '')); return json({ ok: true }); }
    if (path === '/admin/kid-save') {
      const name = cleanNames([b.name])[0];
      const codes = [...new Set((Array.isArray(b.codes) ? b.codes : []).map(c => String(c).replace(/\D/g, '')).filter(c => c.length === 4))].slice(0, 6);
      if (!name) return json({ ok: false, error: '이름을 확인해 주세요' });
      if (b.oldName && b.oldName !== name) {
        if (await one(env, 'SELECT name FROM kids WHERE name = ?', name)) return json({ ok: false, error: '같은 이름이 이미 명단에 있습니다' });
        await renameKid(env, b.oldName, name);
      }
      await run(env, 'INSERT INTO kids (name, codes, created) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET codes = excluded.codes', name, JSON.stringify(codes), Date.now());
      return json({ ok: true });
    }
    // 출석부 명단과 비교: 출석부에는 있는데 알림 앱 명단에 없는 아이, 출결번호가 빠진 아이
    if (path === '/admin/roster-diff' || path === '/admin/roster-add') {
      const r = await attSync(env, '/sync/roster', {});
      if (!r.ok) return json({ ok: false, error: r.error || '출석부에 연결하지 못했습니다' });
      const kids = await all(env, 'SELECT name, codes FROM kids');
      const missing = [], noCode = [];
      for (const s of r.students) {
        const k = kids.find(x => x.name === s.name);
        if (!k) missing.push(s);
        else if (/^\d{4}$/.test(s.no) && !J(k.codes, []).includes(s.no)) noCode.push({ ...s, codes: J(k.codes, []) });
      }
      if (path === '/admin/roster-diff') return json({ ok: true, missing, noCode, total: r.students.length });
      const want = new Set((Array.isArray(b.names) ? b.names : []).slice(0, 300).map(x => String(x || '').replace(/\s+/g, '')).filter(Boolean));
      const st = [];
      for (const s of [...missing, ...noCode]) {
        if (!want.has(s.name)) continue;
        const codes = [...new Set([...(s.codes || []), ...(/^\d{4}$/.test(s.no) ? [s.no] : [])])].slice(0, 6);
        st.push(q(env, 'INSERT INTO kids (name, codes, created) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET codes = excluded.codes', s.name, JSON.stringify(codes), Date.now()));
      }
      if (st.length) await env.DB.batch(st);
      return json({ ok: true, added: st.length });
    }
    if (path === '/admin/kid-delete') { await run(env, 'DELETE FROM kids WHERE name = ?', String(b.name || '')); return json({ ok: true }); }
    if (path === '/admin/check') return json(await checkIn(env, b.name, b.act));

    // 소식(공지·알림장·일정·앨범·회비 안내) 쓰기
    if (path === '/admin/post-save') {
      const type = POST_TYPES.includes(b.type) ? b.type : '';
      const title = String(b.title || '').slice(0, 100).trim();
      if (!type || !title) return json({ ok: false, error: '제목을 적어 주세요' });
      const target = cleanNames(b.target, 300); // 2026-12-31: 받는 사람을 많이 골라도 앞 6명만 저장되던 문제 (행사 참가자 알림장)
      const photos = (Array.isArray(b.photos) ? b.photos : []).map(String).filter(x => /^[0-9a-f]{16,32}$/.test(x)).slice(0, 30);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null;
      if (type === 'schedule' && !date) return json({ ok: false, error: '날짜를 골라 주세요' });
      const dend = type === 'schedule' && /^\d{4}-\d{2}-\d{2}$/.test(b.end || '') && b.end > date ? b.end : null;
      const urgent = type === 'notice' && b.urgent ? 1 : 0, ask = urgent || ((type === 'notice' || type === 'journal') && b.ask) ? 1 : 0; // 긴급이면 확인도 받음
      const envl = (type === 'notice' || type === 'journal') && b.env ? 1 : 0; // 📩 봉투: 고른 제자만, 참가·불참 답장
      if (envl && !target.length) return json({ ok: false, error: '봉투는 받을 제자를 골라야 해요' });
      let envEv = '', envErr = ''; // 참가하면 넣을 업무 앱 신청표 ('new' = 봉투 제목으로 새로)
      if (envl && b.envEv === 'new') { const e = await teamSync(env, '/sync/ev-new', { title, who: (ses && ses.name) || '' }); if (e.ok) envEv = String(e.id); else envErr = e.error || '신청표를 만들지 못했어요'; }
      else if (envl && b.envEv) envEv = String(b.envEv).slice(0, 40);
      const r = await run(env, 'INSERT INTO posts (type, kind, title, body, date, target, photos, pin, created, urgent, ask, env) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        type, String(b.kind || '').slice(0, 10), title, String(b.body || '').slice(0, 3000), date, JSON.stringify(target), JSON.stringify(photos), b.pin ? 1 : 0, Date.now(), urgent, envl ? 0 : ask, envl);
      const pid = r.meta && r.meta.last_row_id;
      if (envEv && pid) await run(env, 'UPDATE posts SET ev = ? WHERE id = ?', envEv, pid);
      if (envl && pid) await run(env, 'UPDATE posts SET kmsg = ? WHERE id = ?', String(b.kmsg || '').slice(0, 120).trim() || ENV_KMSG, pid); // 제자 앱: 봉투 대신 '준비가 되었어요! 가족과 상담해 보세요!'
      if (dend && pid) await run(env, 'UPDATE posts SET dend = ? WHERE id = ?', dend, pid);
      const tm = type === 'schedule' ? cleanTm(b.tm) : ''; if (tm && pid) await run(env, 'UPDATE posts SET tm = ? WHERE id = ?', tm, pid);
      const res = type === 'schedule' && Number(b.res) > Date.now() + 30e3 ? Math.round(Number(b.res)) : 0; // ⏰ 예약 발행 (2026-11-24)
      if (res && pid) await run(env, 'UPDATE posts SET pubat = ?, pnotify = ? WHERE id = ?', res, b.notify ? 1 : 0, pid);
      if (envl) return json({ ok: true, id: pid, envEv, evError: envErr || undefined });
      if (type === 'schedule' && b.mkEv && pid) { // 🎟 신청표도 만들기 (2026-11-13 사용자 결정: 도장 일정은 알림 관리에서, 신청표는 여기서 같이)
        const e = await teamSync(env, '/sync/ev-from-sched', { sp: pid, title, date, tm, body: String(b.body || '').slice(0, 1000), elig: b.elig || null, form: b.evForm || null, who: (ses && ses.name) || '', ...evWin(b, res) }); // 예약이면 신청도 발행하는 날부터
        if (e.ok && e.id) { await run(env, 'UPDATE posts SET ev = ? WHERE id = ?', String(e.id).slice(0, 40), pid); return json({ ok: true, id: pid, ev: e.id }); }
        return json({ ok: true, id: pid, evError: e.error || '업무 앱에 신청표를 만들지 못했어요' });
      }
      return json({ ok: true, id: pid });
    }
    if (path === '/admin/sched-edit') { // 일정표 수정 → 업무 앱 달력·연결된 신청표도 같이, 원하면 학부모 알림 (2026-11-13)
      const p = await one(env, "SELECT * FROM posts WHERE id = ? AND type = 'schedule'", b.id | 0); if (!p) return json({ ok: false, error: '지워진 일정이에요' });
      const title = String(b.title || '').slice(0, 100).trim(), date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null;
      if (!title || !date) return json({ ok: false, error: '제목과 날짜를 확인해 주세요' });
      const body = String(b.body || '').slice(0, 3000), kind = String(b.kind || p.kind || '').slice(0, 10);
      const dend = /^\d{4}-\d{2}-\d{2}$/.test(b.end || '') && b.end > date ? b.end : null;
      const tm = cleanTm(b.tm != null ? b.tm : p.tm); // 🕐 시간 (화면이 안 보내면 그대로)
      await run(env, 'UPDATE posts SET title = ?, body = ?, date = ?, kind = ?, dend = ?, tm = ? WHERE id = ?', title, body, date, kind, dend, tm || null, p.id);
      const out = { ok: true }, wasRes = p.pubat > Date.now(); // ⏰ 예약 발행 일정 고치기: 예약 시각·알림 바꾸기 / 예약을 끄면 지금 올림 (2026-11-24)
      if (wasRes) {
        const res = Number(b.res) > Date.now() + 30e3 ? Math.round(Number(b.res)) : 0;
        if (res) { await run(env, 'UPDATE posts SET pubat = ?, pnotify = ? WHERE id = ?', res, b.notify ? 1 : 0, p.id); b.notify = false; out.res = res; }
        else { await run(env, 'UPDATE posts SET pubat = NULL, pnotify = 0, created = ? WHERE id = ?', Date.now(), p.id); out.pub = true; }
      }
      if (p.ev && (p.title !== title || p.date !== date)) { const e = await teamSync(env, '/sync/ev-sched-upd', { ev: p.ev, title, date, who: (ses && ses.name) || '' }); if (!e.ok) out.evError = e.error || '연결된 신청표를 바꾸지 못했어요'; }
      if (!p.ev && b.mkEv) { const e = await teamSync(env, '/sync/ev-from-sched', { sp: p.id, title, date, tm, body: body.slice(0, 1000), elig: b.elig || null, form: b.evForm || null, who: (ses && ses.name) || '', ...evWin(b, out.res || 0) }); if (e.ok && e.id) { await run(env, 'UPDATE posts SET ev = ? WHERE id = ?', String(e.id).slice(0, 40), p.id); out.ev = e.id; } else out.evError = e.error || '업무 앱에 신청표를 만들지 못했어요'; }
      if (b.notify && out.pub) out.notify = { title: '[일정] ' + title, body: (+date.slice(5, 7)) + '/' + (+date.slice(8)) + (tm ? ' ' + tm : '') + (body ? ' · ' + body.slice(0, 100) : '') };
      else if (b.notify) { const md = d => (+d.slice(5, 7)) + '/' + (+d.slice(8)); out.notify = { title: '[일정 변경] ' + title, body: (p.date !== date ? md(p.date) + ' → ' + md(date) + ' · ' : '') + (body || '일정이 바뀌었어요').slice(0, 100) }; } // 보내기는 화면이 pushAll로 나눠서
      return json(out);
    }
    if (path === '/admin/kid-push') { // 🔔 제자 앱 알림 보내기 (2026-12-01 사용자: 티어 안내처럼 제자 앱 켠 기기 모두에게) — test 이름이 있으면 그 사람만
      const title = str(b.title, 60).trim(), body = str(b.body, 200).trim(), hash = ['#tier'].includes(String(b.hash || '')) ? String(b.hash) : '';
      if (!title) return json({ ok: false, error: '제목을 적어 주세요' });
      const m = { title, body, hash }, tn = str(b.test, 20).trim();
      return json(await kidPushSome(env, tn ? new Map([[tn, m]]) : new Map(), tn ? null : m, new Set(), b.offset | 0));
    }
    if (path === '/admin/env-kid') { // 📩 봉투 → 제자 앱에도 알림 (봉투 대신 '준비가 되었어요! 가족과 상담해 보세요!', 2026-11-15 사용자 요청)
      const p = await one(env, 'SELECT title, target, kmsg FROM posts WHERE id = ? AND env = 1', b.id | 0); if (!p) return json({ ok: false, error: '봉투를 찾지 못했어요' });
      const m = { title: '📩 도장에서 봉투가 왔어요!', body: String(p.kmsg || ENV_KMSG).slice(0, 200) };
      return json(await kidPushSome(env, new Map(J(p.target, []).map(n => [String(n).slice(0, 20), m])), null, new Set(), b.offset | 0));
    }
    if (path === '/admin/post-delete') {
      const p = await one(env, 'SELECT photos, ev, title FROM posts WHERE id = ?', b.id | 0);
      if (p && p.ev) { try { await teamSync(env, '/sync/ev-sched-del', { ev: p.ev, title: p.title, who: (ses && ses.name) || '' }); } catch (_) {} } // 신청표는 남기고 연결만 풂
      if (p) for (const ph of J(p.photos, [])) await run(env, 'DELETE FROM photos WHERE id = ?', ph);
      await run(env, 'DELETE FROM posts WHERE id = ?', b.id | 0);
      await run(env, 'DELETE FROM reads WHERE post = ?', b.id | 0);
      await run(env, 'DELETE FROM acks WHERE post = ?', b.id | 0);
      await run(env, 'DELETE FROM replies WHERE post = ?', b.id | 0);
      return json({ ok: true });
    }
    if (path === '/admin/ev-tables') return json(await teamSync(env, '/sync/ev-tables', {}));
    if (path === '/admin/egrps') return json(await teamSync(env, '/sync/egrps', {}));
    if (path === '/admin/sched-get') { const r = await one(env, "SELECT * FROM posts WHERE id = ? AND type = 'schedule'", b.id | 0); return json(r ? { ok: true, item: { id: r.id, kind: r.kind, title: r.title, body: r.body, date: r.date, end: r.dend || '', tm: r.tm || '', ev: r.ev || '', ...(r.pubat > Date.now() ? { res: r.pubat, resN: !!r.pnotify } : {}) } } : { ok: false, error: '지워진 일정이에요' }); }
    // 🥋 제자 모드 관리 (2026-11-14): 개인 코드 · 최우수 수련생 · 대회 기록 · 선범단 커뮤니티 지우기
    if (path === '/admin/kcodes') {
      const ks = (await all(env, 'SELECT name FROM kids ORDER BY name')).map(r => r.name), cs = (await all(env, 'SELECT name, code, created FROM kcodes WHERE code IS NOT NULL')).filter(c => Date.now() - (c.created || 0) <= KCODE_TTL), ss = await all(env, 'SELECT name, COUNT(*) AS n, MAX(seen) AS seen FROM ksess GROUP BY name');
      return json({ ok: true, items: ks.map(n => { const c = cs.find(x => x.name === n), s2 = ss.find(x => x.name === n); return { name: n, code: c ? c.code : '', devices: s2 ? s2.n : 0, seen: s2 ? s2.seen : 0 }; }) });
    }
    if (path === '/admin/kcode-make') {
      const name = String(b.name || '').trim().slice(0, 20); if (!(await one(env, 'SELECT name FROM kids WHERE name = ?', name))) return json({ ok: false, error: '명단에 없는 제자예요' });
      const code = await newKcode(env, name); if (!code) return json({ ok: false, error: '코드를 만들지 못했어요. 다시 눌러 주세요' });
      return json({ ok: true, code, exp: Date.now() + KCODE_TTL }); // 일회용 (2026-11-15) — 예전 기기는 그대로
    }
    if (path === '/admin/kcode-del') { const name = String(b.name || ''); await run(env, 'DELETE FROM kcodes WHERE name = ?', name); await run(env, 'DELETE FROM ksess WHERE name = ?', name); return json({ ok: true }); }
    if (path === '/admin/kmode-get') return json({ ok: true, km: J(((await one(env, "SELECT v FROM kv WHERE k = 'kmode'")) || {}).v, {}) || {} });
    if (path === '/admin/kmode-save') {
      const T = (v, n) => String(v == null ? '' : v).trim().slice(0, n), G = ['중고등부', '초등부 남', '초등부 여', '유치부 남', '유치부 여', '중고등부 남', '중고등부 여']; // 2026-11-15: 매달 · 중고등부 하나로 (예전 분기 기록 'YYYY-n'도 그대로 둠)
      const best = (Array.isArray(b.best) ? b.best : []).filter(x => x && /^\d{4}-(\d{2}|[1-4])$/.test(x.q || '')).map(x => ({ q: x.q, g: Object.fromEntries(G.map(k => [k, T((x.g || {})[k], 20)]).filter(([, v]) => v)) })).sort((a, c) => bestKey(a.q).localeCompare(bestKey(c.q))).slice(-60);
      const comps = (Array.isArray(b.comps) ? b.comps : []).filter(x => x && /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') && T(x.title, 80)).map(x => ({ id: T(x.id, 20) || rid(4), date: x.date, title: T(x.title, 80), rows: (Array.isArray(x.rows) ? x.rows : []).map(r => ({ name: T(r && r.name, 20), medal: ['금', '은', '동', '참가'].includes(r && r.medal) ? r.medal : '참가', ev: T(r && r.ev, 30) })).filter(r => r.name).slice(0, 60) })).sort((a, c) => a.date.localeCompare(c.date)).slice(-200);
      const km = { best, comps };
      await run(env, "INSERT INTO kv (k, v) VALUES ('kmode', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(km)); return json({ ok: true, km });
    }
    if (path === '/admin/ksb-get') { // ⭐ 선범단 카드 (2026-11-14): 번호 · 임명일 · 경고 · 사진(도장에서 넣음) · 다짐
      const t = await teamSync(env, '/sync/sb-names', {}), d = (await kvj(env, 'ksb')) || {};
      const ph = Object.fromEntries((await all(env, "SELECT k FROM kv WHERE k LIKE 'ksbph:%'")).map(r => [r.k.slice(6), 1]));
      return json({ ok: true, sb: t.ok ? t.list : [], err: t.ok ? '' : (t.error || '업무 서버에서 선범단을 받지 못했어요'), pledge: d.pledge || '', info: d.info || {}, photo: ph });
    }
    if (path === '/admin/ksb-save') {
      const T = (v, n) => String(v == null ? '' : v).trim().slice(0, n), info = {};
      Object.entries(b.info || {}).slice(0, 80).forEach(([n, x]) => { info[T(n, 20)] = { no: T(x && x.no, 10), date: /^\d{4}-\d{2}-\d{2}$/.test(x && x.date || '') ? x.date : '', warn: Math.max(0, Math.min(3, (x && x.warn) | 0)) }; });
      await run(env, "INSERT INTO kv (k, v) VALUES ('ksb', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify({ pledge: T(b.pledge, 600), info })); return json({ ok: true });
    }
    if (path === '/admin/ksb-photo') { // 작게 줄인 jpg (화면에서 줄여서 보냄), 지우려면 data 비움
      const n = String(b.name || '').slice(0, 20), d = String(b.data || ''); if (!n) return json({ ok: false, error: '이름이 없어요' });
      if (!d) { await run(env, 'DELETE FROM kv WHERE k = ?', 'ksbph:' + n); return json({ ok: true }); }
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d) || d.length > 120000) return json({ ok: false, error: '사진이 너무 커요' });
      await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ksbph:' + n, JSON.stringify(d)); return json({ ok: true });
    }
    if (path === '/admin/ksb-photo-get') return json({ ok: true, data: (await kvj(env, 'ksbph:' + String(b.name || '').slice(0, 20))) || '' });
    if (path === '/admin/kposts') return json({ ok: true, posts: await all(env, 'SELECT id, name, body, at FROM kposts WHERE del = 0 ORDER BY id DESC LIMIT 100') });
    if (path === '/admin/kpost-del') { await run(env, 'UPDATE kposts SET del = 1 WHERE id = ?', b.id | 0); return json({ ok: true }); }
    if (path === '/admin/plan-get') return json({ ok: true, plan: await getPlan(env), res: await getPlanRes(env) });
    if (path === '/admin/plan-res') { // ⏰ '이 달 계획 한 번에 적기' 예약 발행 (2026-11-30): 그 달 수련 주제·이달의 공지를 정한 때 올림
      const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : '', at = Math.round(Number(b.at) || 0);
      if (!month) return json({ ok: false, error: '달이 이상해요' });
      if (!(at > Date.now() + 30e3)) return json({ ok: false, error: '예약 시각이 지났어요' });
      const c = cleanPlan({ weekday: {}, focus: (Array.isArray(b.focus) ? b.focus : []).filter(x => x && String(x.date || '').slice(0, 7) === month), months: [{ month, notices: b.notices }] });
      const L = (await getPlanRes(env)).filter(x => x.month !== month);
      L.push({ month, at, notify: !!b.notify, focus: c.focus, notices: (c.months[0] || {}).notices || [] });
      await run(env, "INSERT INTO kv (k, v) VALUES ('planRes', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(L));
      return json({ ok: true, res: L });
    }
    if (path === '/admin/plan-res-del') { // 예약 취소 (아직 안 올라간 그 달 수련 주제·공지만 지움)
      const L = (await getPlanRes(env)).filter(x => x.month !== b.month);
      await run(env, "INSERT INTO kv (k, v) VALUES ('planRes', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(L));
      return json({ ok: true, res: L });
    }
    if (path === '/admin/plan-save') { // 수련 계획 저장 (2026-11-14: 홈페이지 data.json → 알림 관리에서 관리)
      const p = cleanPlan(b.plan); if (!p) return json({ ok: false, error: '저장할 내용이 이상해요' });
      await run(env, "INSERT INTO kv (k, v) VALUES ('plan', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(p));
      return json({ ok: true, plan: p });
    }
    if (path === '/admin/sched-import') { // 홈페이지(data.json) 일정을 알림 관리 일정표로 옮기기 — 같은 날짜·같은 제목은 건너뜀
      const L = (Array.isArray(b.items) ? b.items : []).slice(0, 100), have = new Set((await all(env, "SELECT date, title FROM posts WHERE type = 'schedule'")).map(r => r.date + '|' + String(r.title).replace(/\s/g, '')));
      let added = 0;
      for (const x of L) {
        const date = /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') ? x.date : '', title = String(x.title || '').slice(0, 100).trim(); if (!date || !title || have.has(date + '|' + title.replace(/\s/g, ''))) continue;
        const end = /^\d{4}-\d{2}-\d{2}$/.test(x.end || '') && x.end > date ? x.end : null, img = /^photos\/[\w./-]+$/.test(x.image || '') ? x.image : null;
        await run(env, 'INSERT INTO posts (type, kind, title, body, date, target, photos, pin, created, urgent, ask, dend, img) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?)', 'schedule', String(x.type || '기타').slice(0, 10), title, String(x.note || '').slice(0, 3000), date, '[]', '[]', Date.now(), end, img);
        have.add(date + '|' + title.replace(/\s/g, '')); added++;
      }
      return json({ ok: true, added, skipped: L.length - added });
    }
    if (path === '/admin/done-events') return json(await teamSync(env, '/sync/done-events', {})); // 완료한 행사표 참가자 → 알림장 받는 사람 (2026-11-13)
    if (path === '/admin/jtpl') return json(await teamSync(env, '/sync/jtpl', {})); // 알림장 양식 (업무 앱에서 관리)
    if (path === '/admin/posts') {
      const type = POST_TYPES.includes(b.type) ? b.type : 'notice';
      if (type === 'schedule') return json({ ok: true, items: await listSchedule(env, b.month, true) });
      const items = await listPosts(env, type, null, 100, true);
      // 읽음 수: 대상 보호자(승인된 사람) 중 몇 명이 봤는지
      const parents = (await all(env, 'SELECT id, kids FROM parents WHERE ok = 1 AND COALESCE(staff, 0) = 0')).map(p => ({ id: p.id, kids: J(p.kids, []) })); // 지도진 휴대폰은 안 셈
      const rr = items.length ? await all(env, 'SELECT post, parent FROM reads WHERE post IN (' + items.map(() => '?').join(',') + ')', ...items.map(it => it.id)) : [];
      const aa = items.some(it => it.ask) ? await all(env, 'SELECT post, parent FROM acks WHERE post IN (' + items.map(() => '?').join(',') + ')', ...items.map(it => it.id)) : [];
      for (const it of items) {
        const aud = parents.filter(p => !it.target.length || p.kids.some(k => it.target.includes(k)));
        const readers = new Set(rr.filter(r => r.post === it.id).map(r => r.parent));
        it.reads = aud.filter(p => readers.has(p.id)).length; it.audience = aud.length;
        if (it.ask) { const ackers = new Set(aa.filter(r => r.post === it.id).map(r => r.parent)); it.acks = aud.filter(p => ackers.has(p.id)).length; }
      }
      if (type === 'journal' && items.length) { const ids = items.map(it => it.id), qs = ids.map(() => '?').join(','), lk = await all(env, 'SELECT post, COUNT(*) AS n FROM jlikes WHERE post IN (' + qs + ') GROUP BY post', ...ids), cm = await all(env, 'SELECT post, COUNT(*) AS n FROM jcmts WHERE del = 0 AND post IN (' + qs + ') GROUP BY post', ...ids);
        for (const it of items) { it.likes = ((lk.find(r => r.post === it.id) || {}).n) || 0; it.cmts = ((cm.find(r => r.post === it.id) || {}).n) || 0; } } // 알림장 하트·댓글 수 (2026-11-19)
      const envIds = items.filter(it => it.env).map(it => it.id);
      if (envIds.length) { const rp = await all(env, 'SELECT post, ans FROM replies WHERE post IN (' + envIds.map(() => '?').join(',') + ')', ...envIds); for (const it of items) if (it.env) { const L = rp.filter(r => r.post === it.id); it.rYes = L.filter(r => r.ans === 'yes').length; it.rNo = L.filter(r => r.ans === 'no').length; } }
      return json({ ok: true, items, phEdit: 1 }); // phEdit: 사진 바꾸기를 받는 서버
    }
    if (path === '/admin/jcmts') { // 알림장 댓글 보기 (비공개 댓글도 도장은 봄)
      const rows = await all(env, 'SELECT * FROM jcmts WHERE post = ? AND del = 0 ORDER BY at', b.id | 0), lk = await one(env, 'SELECT COUNT(*) AS n FROM jlikes WHERE post = ?', b.id | 0);
      return json({ ok: true, likes: lk ? lk.n : 0, items: rows.map(r => ({ id: r.id, who: J(r.kids, []).join('·') + ' ' + (r.rel || '보호자'), text: r.text, pub: !!r.pub, at: r.at, ed: r.upd > r.at + 1000 })) });
    }
    if (path === '/admin/jcmt-del') { await run(env, 'UPDATE jcmts SET del = 1, upd = ? WHERE id = ?', Date.now(), b.cid | 0); return json({ ok: true }); }
    if (path === '/admin/replies') { // 📩 봉투 답장 보기: 제자마다 참가·불참·아직
      const r = await one(env, 'SELECT target, title FROM posts WHERE id = ? AND env = 1', b.id | 0); if (!r) return json({ ok: false, error: '지워진 봉투예요' });
      const rs = await all(env, 'SELECT kid, rel, ans, at FROM replies WHERE post = ?', b.id | 0);
      const rd = new Set((await all(env, 'SELECT parent FROM reads WHERE post = ?', b.id | 0)).map(x => x.parent));
      const ps = await all(env, 'SELECT id, kids FROM parents WHERE ok = 1');
      return json({ ok: true, title: r.title, rows: J(r.target, []).map(k => { const x = rs.find(y => y.kid === k); const fam = ps.filter(p => J(p.kids, []).includes(k)); return { kid: k, ans: x ? x.ans : '', rel: x ? x.rel : '', at: x ? x.at : 0, opened: fam.some(p => rd.has(p.id)), app: fam.length > 0 }; }) });
    }
    if (path === '/admin/staff-link') { // 👩‍🏫 지도진 학부모 앱 링크 (이틀 동안 여럿이 써도 됨)
      const code = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000); await run(env, "INSERT INTO kv (k, v) VALUES ('staffcode', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify({ code, at: Date.now() }));
      return json({ ok: true, code, link: SITE + '/notice/?staff=' + code });
    }
    if (path === '/admin/staff-list') return json({ ok: true, items: (await all(env, 'SELECT id, rel, ep, created FROM parents WHERE staff = 1 ORDER BY created')).map(r => ({ id: r.id, name: String(r.rel || '').replace(/^지도진 /, ''), push: !!r.ep, at: r.created })) });
    if (path === '/admin/staff-del') { await run(env, 'DELETE FROM parents WHERE id = ? AND staff = 1', String(b.id || '')); return json({ ok: true }); }
    if (path === '/admin/pushlog') return json({ ok: true, items: J((await one(env, "SELECT v FROM kv WHERE k = 'pushlog'") || {}).v, []) }); // 📨 보낸 알림 기록
    if (path === '/admin/reads-n') { // 그 달 공지사항 읽음 수 (음수 id)
      const id = b.id | 0; if (!(id <= -202001 && id >= -209912)) return json({ ok: false });
      const aud = await one(env, 'SELECT COUNT(*) AS n FROM parents WHERE ok = 1 AND COALESCE(staff, 0) = 0'), rd = await one(env, 'SELECT COUNT(*) AS n FROM reads r JOIN parents p ON p.id = r.parent WHERE r.post = ? AND p.ok = 1 AND COALESCE(p.staff, 0) = 0', id);
      return json({ ok: true, reads: rd ? rd.n : 0, audience: aud ? aud.n : 0 });
    }
    if (path === '/admin/post-edit') { // ✏ 공지·알림장 고치기 (제목·내용 2026-12-01, 사진 바꾸기 2026-12-15) — 알림은 안 감
      const r = await one(env, "SELECT id FROM posts WHERE id = ? AND type IN ('notice', 'journal')", b.id | 0); if (!r) return json({ ok: false, error: '지워진 글이에요' });
      const title = String(b.title || '').trim().slice(0, 100); if (!title) return json({ ok: false, error: '제목을 적어 주세요' });
      const phs = Array.isArray(b.photos) ? b.photos.map(String) : null; // 안 보내면 사진은 그대로
      if (phs) {
        if (phs.length > 30 || phs.some(x => !/^[0-9a-f]{16,32}$/.test(x))) return json({ ok: false, error: '사진을 확인해 주세요' });
        for (const x of phs) if (!(await one(env, 'SELECT id FROM photos WHERE id = ?', x))) return json({ ok: false, error: '사진을 다시 골라 주세요' });
      }
      await run(env, 'UPDATE posts SET title = ?, body = ? WHERE id = ?', title, String(b.body || '').slice(0, 3000), r.id);
      if (phs) await run(env, 'UPDATE posts SET photos = ? WHERE id = ?', JSON.stringify(phs), r.id); // 예전 사진은 지우지 않고 남김
      return json({ ok: true });
    }
    if (path === '/admin/reads') {
      const post = (b.id | 0) < 0 ? { target: '[]' } : await one(env, 'SELECT target FROM posts WHERE id = ?', b.id | 0); // 음수 = 그 달 공지사항
      if (!post) return json({ ok: false, error: '지워진 게시물입니다' });
      const target = J(post.target, []);
      const parents = (await all(env, 'SELECT id, kids, rel FROM parents WHERE ok = 1 AND COALESCE(staff, 0) = 0')).map(p => ({ id: p.id, kids: J(p.kids, []), rel: p.rel }))
        .filter(p => !target.length || p.kids.some(k => target.includes(k)));
      const reads = await all(env, 'SELECT parent, at FROM reads WHERE post = ?', b.id | 0);
      const acks = await all(env, 'SELECT parent, at FROM acks WHERE post = ?', b.id | 0), ak = {}; acks.forEach(r => ak[r.parent] = r.at);
      const at = {}; reads.forEach(r => at[r.parent] = r.at);
      const who = p => ({ kids: target.length ? p.kids.filter(k => target.includes(k)) : p.kids, rel: p.rel });
      return json({ ok: true,
        read: parents.filter(p => at[p.id]).sort((x, y) => at[x.id] - at[y.id]).map(p => ({ ...who(p), at: at[p.id], ack: ak[p.id] || null })),
        unread: parents.filter(p => !at[p.id]).map(who) });
    }
    if (path === '/admin/photo-upload') {
      const full = String(b.full || ''), thumb = String(b.thumb || '');
      if (!/^[A-Za-z0-9+/=]+$/.test(full) || full.length > 1900000 || thumb.length > 400000) return json({ ok: false, error: '사진이 너무 큽니다' });
      const id = rid(12);
      await run(env, 'INSERT INTO photos (id, full, thumb, created) VALUES (?, ?, ?, ?)', id, full, thumb, Date.now());
      return json({ ok: true, id });
    }
    if (path === '/admin/photo') return photo(env, b.id, b.size);
    if (path === '/admin/fees') {
      const m = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : kstDay(new Date()).slice(0, 7);
      const rows = await all(env, 'SELECT name, paid, at FROM fees WHERE month = ?', m);
      return json({ ok: true, month: m, items: rows });
    }
    if (path === '/admin/fee-set') {
      if (!/^\d{4}-\d{2}$/.test(b.month || '')) return json({ ok: false, error: 'month' });
      await run(env, 'INSERT INTO fees (month, name, paid, at) VALUES (?, ?, ?, ?) ON CONFLICT(month, name) DO UPDATE SET paid = excluded.paid, at = excluded.at', b.month, String(b.name || ''), b.paid ? 1 : 0, Date.now());
      return json({ ok: true });
    }
    if (path === '/admin/attendance') {
      const m = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : kstDay(new Date()).slice(0, 7);
      return json({ ok: true, month: m, items: await all(env, 'SELECT day, name, tin AS "in", tout AS out FROM att WHERE day LIKE ? ORDER BY day', m + '-%') });
    }
    if (path === '/admin/send') return json(await send(env, b));
    if (path === '/admin/kiosk-token') {
      const tok = rid(16);
      await run(env, 'INSERT INTO kiosks (tok, created) VALUES (?, ?)', tok, Date.now());
      return json({ ok: true, token: tok });
    }
    if (path === '/admin/kiosk-reset') {
      const r = await one(env, 'SELECT COUNT(*) AS n FROM kiosks');
      await run(env, 'DELETE FROM kiosks');
      return json({ ok: true, removed: r ? r.n : 0 });
    }
  }
  return json({ ok: false, error: 'not found' }, 404);
}

// ─────────── 게시물 ───────────
async function listPosts(env, type, kids, limit, admin) {
  const rows = await all(env, 'SELECT * FROM posts WHERE type = ? ORDER BY pin DESC, created DESC LIMIT ?', type, kids ? 500 : limit);
  return rows
    .filter(r => { const t = J(r.target, []); return admin || !kids || !t.length || t.some(x => kids.includes(x)); })
    .slice(0, limit)
    .map(r => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, date: r.date, target: J(r.target, []), photos: J(r.photos, []), pin: !!r.pin, urgent: !!r.urgent, ask: !!r.ask, env: !!r.env, at: r.created }));
}
// 알림장 하트·댓글 (공개 댓글은 모두, 비공개는 쓴 분에게만 — 도장은 알림 관리에서 모두 봄)
async function withCmts(env, items, parentId) {
  const ids = items.map(x => x.id | 0).filter(Boolean); if (!ids.length) return items; const qs = ids.map(() => '?').join(',');
  const [lk, my, cm] = await Promise.all([all(env, 'SELECT post, COUNT(*) AS n FROM jlikes WHERE post IN (' + qs + ') GROUP BY post', ...ids), all(env, 'SELECT post FROM jlikes WHERE parent = ? AND post IN (' + qs + ')', parentId, ...ids), all(env, 'SELECT * FROM jcmts WHERE del = 0 AND post IN (' + qs + ') AND (pub = 1 OR parent = ?) ORDER BY at', ...ids, parentId)]);
  const mine = new Set(my.map(r => r.post));
  return items.map(x => ({ ...x, likes: ((lk.find(r => r.post === x.id) || {}).n) || 0, liked: mine.has(x.id), cmts: cm.filter(r => r.post === x.id).map(r => ({ id: r.id, who: J(r.kids, []).join('·') + ' ' + (r.rel || '보호자'), text: r.text, pub: !!r.pub, mine: r.parent === parentId, at: r.at, ed: r.upd > r.at + 1000 })) }));
}
async function withAcks(env, items, parentId, myKids) { // 학부모 화면: 내가 '확인했어요'를 눌렀는지 · 봉투 답장
  if (items.some(x => x.env)) items = await withReplies(env, items, myKids || []);
  if (!items.some(x => x.ask)) return items;
  const mine = await all(env, 'SELECT post, at FROM acks WHERE parent = ?', parentId), m = {};
  mine.forEach(r => m[r.post] = r.at);
  return items.map(x => x.ask ? { ...x, acked: m[x.id] || null } : x);
}
// 수련 계획 (kv 'plan'): { weekday: {월:[…]…}, focus: [{date, end, title}], months: [{month, notices:[…]}] } — 없으면 null (홈페이지 data.json을 씀)
async function getPlan(env) { const r = await one(env, "SELECT v FROM kv WHERE k = 'plan'"); return r ? J(r.v, null) : null; }
function cleanTm(v) { return String(v || '').replace(/[^0-9:~,·\s가-힣a-zA-Z]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40); } // 🕐 일정 시간 (보기 좋게 한 줄로)
const tmPre = r => r && r.tm ? r.tm + ' ' : ''; // 알림 글 앞에 붙일 시간
function evWin(b, res) { // 🎟 신청 받는 기간 (2026-12-01): 시작일은 일정이 올라가는 날보다 빠를 수 없음
  const D = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '', r = res ? kstDay(new Date(res)) : ''; let o = D(b.evOpen); if (r && (!o || o < r)) o = r;
  return { openAt: o, closeAt: D(b.evClose) };
}
async function getPlanRes(env) { const r = await one(env, "SELECT v FROM kv WHERE k = 'planRes'"); const L = r ? J(r.v, []) : []; return Array.isArray(L) ? L : []; } // ⏰ 예약된 달 계획 [{month, at, notify, focus, notices}]
function cleanPlan(p) {
  if (!p || typeof p !== 'object') return null;
  const D = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '', T = (v, n) => String(v == null ? '' : v).trim().slice(0, n), wd = {};
  for (const w of ['월', '화', '수', '목', '금', '토']) { const L = (Array.isArray((p.weekday || {})[w]) ? p.weekday[w] : []).map(x => T(x, 40)).filter(Boolean).slice(0, 10); if (L.length) wd[w] = L; }
  const focus = (Array.isArray(p.focus) ? p.focus : []).map(x => ({ date: D(x && x.date), end: D(x && x.end), title: T(x && x.title, 60) })).filter(x => x.date && x.title).map(x => ({ ...x, end: x.end > x.date ? x.end : '' })).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 600);
  const months = (Array.isArray(p.months) ? p.months : []).filter(m => m && /^\d{4}-\d{2}$/.test(m.month || '')).map(m => ({ month: m.month, notices: (Array.isArray(m.notices) ? m.notices : []).map(x => T(x, 500)).filter(Boolean).slice(0, 12) })).sort((a, b) => a.month.localeCompare(b.month)).slice(-60);
  return { weekday: wd, focus, months };
}
async function listSchedule(env, month, admin) {
  const m = /^\d{4}-\d{2}$/.test(month || '') ? month : kstDay(new Date()).slice(0, 7), now = Date.now();
  const rows = (await all(env, "SELECT * FROM posts WHERE type = 'schedule' AND date <= ? AND COALESCE(dend, date) >= ? ORDER BY date, created", m + '-31', m + '-01')).filter(r => admin || !(r.pubat > now)); // 여러 날 일정은 걸친 달에 모두 · ⏰ 예약 발행 전 일정은 관리 화면에만
  return rows.map(r => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, date: r.date, end: r.dend || '', tm: r.tm || '', img: r.img || '', at: r.created, ev: r.ev || '', ...(admin && r.pubat > now ? { res: r.pubat, resN: !!r.pnotify } : {}) }));
}
// 📩 봉투: 내 제자(받는 사람 중)마다 답장 (학부모에게 다른 가정 이름은 안 보냄)
async function withReplies(env, items, myKids) {
  const ids = items.filter(x => x.env).map(x => x.id); if (!ids.length) return items;
  const rs = await all(env, 'SELECT post, kid, ans, at FROM replies WHERE post IN (' + ids.map(() => '?').join(',') + ')', ...ids);
  return items.map(x => x.env ? { ...x, target: [], envKids: x.target.filter(k => myKids.includes(k)).map(k => { const r = rs.find(y => y.post === x.id && y.kid === k); return { kid: k, ans: r ? r.ans : '', at: r ? r.at : 0 }; }) } : x);
}
async function photo(env, id, size) {
  const col = size === 'full' ? 'full' : 'thumb';
  const r = await one(env, `SELECT ${col} AS d FROM photos WHERE id = ?`, String(id || ''));
  return json(r ? { ok: true, data: r.d } : { ok: false });
}

// ─────────── 등원·하원 (태블릿·관리 화면 공통) ───────────
async function checkIn(env, name, act, kiosk) {
  if (act !== 'in' && act !== 'out') return { ok: false, error: 'act' };
  if (!(await one(env, 'SELECT name FROM kids WHERE name = ?', String(name || '')))) return { ok: false, error: '명단에 없는 제자예요' };
  if (kiosk && (await kidStatus(env))[name] === '퇴관') return { ok: false, error: '퇴관으로 되어 있어요. 사범님께 말해 주세요' };
  const now = new Date(), t = kstTime(now), day = kstDay(now);
  if (act === 'out' && kiosk) { // 태블릿에서는 등원하고 30분이 지나야 하원 (관리 화면은 관장님이 언제든 가능)
    const a = await one(env, 'SELECT tin_at, tout FROM att WHERE day = ? AND name = ?', day, name);
    if (a && a.tin_at && !a.tout && now.getTime() - a.tin_at < MIN_STAY) return { ok: false, early: true, error: '등원하고 30분이 지나야 하원할 수 있습니다. ' + kstTime(new Date(a.tin_at + MIN_STAY)) + '부터 누를 수 있습니다' };
  }
  let repeat = false;
  if (kiosk) { // 태블릿: 하루에 등원 한 번, 하원 한 번 (관리자가 '여러 번 허용'을 켜면 허용하고 업무 앱에 확인할 일로 남김)
    const a = await one(env, 'SELECT tin, tout FROM att WHERE day = ? AND name = ?', day, name);
    repeat = !!(a && (act === 'in' ? a.tin : a.tout));
    if (repeat && (await one(env, "SELECT v FROM kv WHERE k = 'kioskMulti'") || {}).v !== '1') return { ok: false, already: true, error: '오늘 이미 ' + (act === 'in' ? '등원' : '하원') + '했어요 (' + (act === 'in' ? a.tin : a.tout) + ')' };
  }
  if (act === 'in') await run(env, 'INSERT INTO att (day, name, tin, tout, tin_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(day, name) DO UPDATE SET tin = excluded.tin, tout = NULL, tin_at = excluded.tin_at', day, name, t, now.getTime());
  else await run(env, 'INSERT INTO att (day, name, tin, tout) VALUES (?, ?, NULL, ?) ON CONFLICT(day, name) DO UPDATE SET tout = excluded.tout', day, name, t);
  if (act === 'in') await attSync(env, '/sync/checkin', { name, at: now.getTime() }); // 출석부에 자동 출석 (연결 안 됐으면 그냥 넘어감)
  if (repeat) await teamSync(env, '/sync/kiosk-repeat', { name, act, time: t, day });
  const body = act === 'in' ? name + ' 학생이 ' + t + '에 도장에 도착했습니다.' : name + ' 학생이 ' + t + '에 수련을 마치고 하원했습니다.';
  const r = await send(env, { kind: act === 'in' ? '등원' : '하원', title: (act === 'in' ? '등원 알림' : '하원 알림') + ' · ' + name, body, children: [name], view: 'attendance', att: true });
  try { // 🥋 제자 앱에도 (2026-11-15 사용자: 알림이 필요한 순간은 다)
    await kidPush(env, name, act === 'in' ? '🥋 도장에 도착했어요!' : '👋 오늘도 수고했어요!', act === 'in' ? t + ' 도착 · 오늘도 힘차게 수련해요' : t + ' 하원 · 집에서 연습·바른 생활 체크도 잊지 마요'); // 2026-11-17: 출석은 출석부에서 사범님이 → '출석 완료' 대신 '도착'
  } catch (_) {}
  return { ok: true, time: t, at: now.getTime(), sent: r.sent || 0, total: r.total || 0 };
}
// ─────────── 출석부 서버 연동 (서비스 바인딩 ATT) ───────────
const kvj = async (env, k) => { const r = await one(env, 'SELECT v FROM kv WHERE k = ?', k); return r ? J(r.v, null) : null; };
const kstAdd = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
async function qrName(env, qr) { qr = String(qr || '').trim().toUpperCase(); if (!/^HRK1-[A-Z0-9]{6,20}$/.test(qr)) return null; const r = await one(env, "SELECT k FROM kv WHERE k LIKE 'kqr:%' AND v = ?", JSON.stringify(qr)); return r ? r.k.slice(4) : null; }
async function kidQr(env, name) { // 제자마다 내 출석 QR (2026-11-14) — 나중에 출결 태블릿 전면 카메라가 읽음. 코드·이름과 다른 값
  let q = await kvj(env, 'kqr:' + name); if (q) return q;
  q = 'HRK1-' + rid(6).toUpperCase(); await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO NOTHING', 'kqr:' + name, JSON.stringify(q)); return (await kvj(env, 'kqr:' + name)) || q;
}
const GAME_DIR = { rope: 1, tg: -1, brk: 1, belt: -1, whack: 1, mem: -1, quiz: 1, run: -1, tg2: -1, tg3: -1, tg4: -1, tg5: -1, tg6: -1, tg7: -1, tg8: -1, bag: 1, ruler: -1, kyo: 1, rps: 1, balloon: 1, order: -1, lr: 1, tug: 1 }; /* 2026-11-28: 겨루기·가위바위보 점수 순위 */ // 2026-11-20: 샌드백 치기(20초 횟수) · 자를 잡아라(평균 반응 ms) // 2026-11-19: 왕복달리기(0.1초) · 태극 2~8장(틀린 수) // 🎮 놀이터 기록: 1 = 클수록 좋음, -1 = 작을수록 좋음 (태극 1장 틀린 수 · 띠 순서 0.1초 · 짝 맞추기 횟수)
const KCODE_TTL = 5 * 60000; // 제자 코드 = 숫자 6자리, 5분 안에 한 번만 (2026-11-15)
// 직원 시험용 제자 앱 이름 (2026-11-18) — 2026-11-25부터 제자와 똑같이 일회용 코드 (업무 앱 제자 코드에서 만듦)
const KSTAFF = ['김사범님', '이사범님', '한코치님'];
async function newKcode(env, name) {
  for (let t = 0; t < 20; t++) {
    const c = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000), o = await one(env, 'SELECT name, created FROM kcodes WHERE code = ?', c);
    if (o && o.name !== name && Date.now() - (o.created || 0) <= KCODE_TTL) continue; // 다른 제자가 지금 쓰는 번호
    if (o && o.name !== name) await run(env, 'UPDATE kcodes SET code = NULL WHERE name = ?', o.name);
    await run(env, 'INSERT INTO kcodes (name, code, created) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET code = excluded.code, created = excluded.created', name, c, Date.now()); return c;
  }
  return '';
}
const bestKey = q => /^\d{4}-[1-4]$/.test(q) ? q.slice(0, 5) + String(+q.slice(5) * 3).padStart(2, '0') + 'q' : q; // 예전 분기 = 그 분기 마지막 달 뒤에
function mergeBest(auto, manual) { // 기네스 1등(자동) + 알림 관리에서 직접 넣은 이름(그 부는 직접 넣은 게 먼저)
  const M = new Map(); (auto || []).forEach(x => M.set(x.q, Object.assign({}, x, { g: Object.assign({}, x.g) })));
  (manual || []).forEach(x => { const o = M.get(x.q) || { q: x.q, g: {} }; Object.entries(x.g || {}).forEach(([k, n]) => { if (n) { o.g[k] = [].concat(n); if (o.v) delete o.v[k]; } }); M.set(x.q, o); });
  return [...M.values()].filter(x => Object.keys(x.g || {}).length).sort((a, c) => bestKey(a.q).localeCompare(bestKey(c.q)));
}
async function bestProfiles(env, best, more) { // 최우수 수련생 프로필 (꾸민 캐릭터·배경색·띠)
  const names = [...new Set(best.slice(-36).flatMap(x => Object.values(x.g || {}).flat()).concat(more || []))].slice(0, 150); if (!names.length) return {};
  const pr = await all(env, 'SELECT k, v FROM kv WHERE k IN (' + names.map(() => '?').join(',') + ')', ...names.map(n => 'kprof:' + n));
  const r = await attSync(env, '/sync/roster', { all: true }).catch(() => null), belt = Object.fromEntries(((r && r.students) || []).map(s => [s.name, s.belt || '']));
  return Object.fromEntries(names.map(n => { const p = J((pr.find(x => x.k === 'kprof:' + n) || {}).v, {}) || {}; return [n, { av: p.av || '', bg: p.bg || '', belt: belt[n] || '' }]; }));
}
async function sbCard(env, name) { const d = (await kvj(env, 'ksb')) || {}; return Object.assign({ no: '', date: '', warn: 0 }, (d.info || {})[name] || {}, { pledge: d.pledge || '', photo: (await kvj(env, 'ksbph:' + name)) || '' }); }
// 🏅 랭킹 티어 (제자 앱 TIERS와 같은 조건, 2026-11-29·30 사용자 결정) — 위에서부터 조건을 모두 채운 첫 티어
const TIER_Q = [['imm', 1, 3, 30000, 70, 2000], ['tra', 2, 2, 20000, 50, 1500], ['dia', 5, 2, 10000, 30, 1000], ['pla', 10, 2, 5000, 20, 800], ['gol', 20, 1, 3000, 10, 500], ['sil', 25, 1, 1500, 0, 300], ['bro', 40, 0, 0, 0, 100]];
function tierCalc(x) { const m = /^(\d)품$/.exec(x.belt || ''), pum = m ? +m[1] : 0;
  const q = TIER_Q.find(([, r, p, pt, bd, st]) => (!r || (x.r && x.r <= r)) && pum >= p && x.pt >= pt && x.bd >= bd && x.st >= st); return q ? q[0] : 'beg'; }
async function teamSync(env, path, body) {
  if (!env.TEAM || !env.SYNC_KEY) return { ok: false, error: '행사 신청은 아직 준비 중이에요' };
  try { const r = await env.TEAM.fetch('https://team' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': env.SYNC_KEY }, body: JSON.stringify(body) }); return await r.json(); }
  catch (_) { return { ok: false, error: '잠시 후 다시 해 주세요' }; }
}
async function attSync(env, path, body) {
  if (!env.ATT || !env.SYNC_KEY) return { ok: false, error: '출석부가 아직 연결되지 않았습니다 (알림 서버 설정의 ATT 바인딩·SYNC_KEY)' };
  try {
    const r = await env.ATT.fetch('https://attendance' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': env.SYNC_KEY }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) { return { ok: false, error: '출석부에 연결하지 못했습니다' }; }
}
function kst(d) { return new Date(d.getTime() + 9 * 3600 * 1000); }
function kstDay(d) { return kst(d).toISOString().slice(0, 10); }
function kstTime(d) { const k = kst(d); const h = k.getUTCHours(), m = k.getUTCMinutes(); return (h < 12 ? '오전 ' : '오후 ') + ((h % 12) || 12) + '시' + (m ? ' ' + m + '분' : ''); }

// ─────────── 가족 초대번호 (알림 관리 · 업무 앱 원생 화면이 같이 씀) ───────────
async function inviteList(env, kid) {
  const invs = await all(env, 'SELECT code, name, kids, max, off, created FROM invites ORDER BY created DESC');
  const ps = await all(env, 'SELECT id, kids, rel, ph, ok, created, inv FROM parents WHERE inv IS NOT NULL');
  return invs.map(i => ({ code: i.code, name: i.name || '', kids: J(i.kids, []), max: i.max, off: !!i.off, created: i.created,
    used: ps.filter(p => p.inv === i.code).map(p => ({ id: p.id, rel: p.rel, ph: p.ph, ok: !!p.ok, at: p.created, kids: J(p.kids, []) })) }))
    .filter(i => !kid || i.kids.includes(kid));
}
async function inviteSave(env, b) {
  const name = String(b.name || '').trim().slice(0, 30), kids = cleanNames(Array.isArray(b.kids) ? b.kids : []);
  const max = Math.max(1, Math.min(9, b.max | 0 || 2));
  if (b.code) {
    const i = await one(env, 'SELECT code FROM invites WHERE code = ?', String(b.code)); if (!i) return ({ ok: false, error: '없는 초대번호예요' });
    await run(env, 'UPDATE invites SET name = ?, kids = ?, max = ?, off = ? WHERE code = ?', name, JSON.stringify(kids), max, b.off ? 1 : 0, i.code);
    return ({ ok: true, code: i.code });
  }
  let code = '';
  for (let t = 0; t < 20 && !code; t++) { const c = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)); if (!(await one(env, 'SELECT code FROM invites WHERE code = ?', c))) code = c; }
  if (!code) return ({ ok: false, error: '번호를 만들지 못했어요. 다시 눌러 주세요' });
  await run(env, 'INSERT INTO invites (code, name, kids, max, off, created) VALUES (?, ?, ?, ?, 0, ?)', code, name, JSON.stringify(kids), max, Date.now());
  return ({ ok: true, code });
}

// ─────────── 원생 한 명단 (2026-11-13): 출석부가 기준, 10분마다 자동으로 맞춤 ───────────
// · 출석부 원생 id(sid)로 같은 아이를 알아봄 → 출석부에서 이름을 바꾸면 여기 이름(보호자·출결 기록·회비·글 대상·초대번호)도 같이 바뀜
// · 출석부에 새로 들어온 아이(퇴관 빼고)는 태블릿 명단에 자동 등록 (출결번호 4자리가 있으면 그 번호로)
// · 출석부에서 출결번호를 바꾸면 예전 번호(출석부에서 가져온 것만) 대신 새 번호. 직접 넣은 다른 번호(형제 등)는 그대로
// · 아무것도 지우지 않음
async function renameKid(env, from, to) {
  if (!from || !to || from === to) return;
  await env.DB.batch([
    q(env, 'UPDATE kids SET name = ? WHERE name = ?', to, from),
    q(env, 'UPDATE att SET name = ? WHERE name = ?', to, from),
    q(env, 'UPDATE fees SET name = ? WHERE name = ?', to, from),
    ...['kday:', 'kprof:', 'kqr:', 'ksbph:', 'ktag:'].map(p => q(env, 'UPDATE OR IGNORE kv SET k = ? WHERE k = ?', p + to, p + from)), q(env, 'UPDATE kphotos SET name = ? WHERE name = ?', to, from), // 제자 앱 기록도 같이 (2026-11-15)
  ]);
  const swap = a => [...new Set(a.map(k => (k === from ? to : k)))];
  for (const p of await all(env, 'SELECT id, kids FROM parents')) { const ks = J(p.kids, []); if (ks.includes(from)) await run(env, 'UPDATE parents SET kids = ? WHERE id = ?', JSON.stringify(swap(ks)), p.id); }
  for (const p of await all(env, 'SELECT id, target FROM posts WHERE target LIKE ?', '%' + from + '%')) { const t = J(p.target, []); if (t.includes(from)) await run(env, 'UPDATE posts SET target = ? WHERE id = ?', JSON.stringify(swap(t)), p.id); }
  for (const i of await all(env, 'SELECT code, kids FROM invites WHERE kids LIKE ?', '%' + from + '%')) { const t = J(i.kids, []); if (t.includes(from)) await run(env, 'UPDATE invites SET kids = ? WHERE code = ?', JSON.stringify(swap(t)), i.code); }
  for (const f of await all(env, 'SELECT id, kids FROM famreq WHERE kids LIKE ?', '%' + from + '%')) { const t = J(f.kids, []); if (t.includes(from)) await run(env, 'UPDATE famreq SET kids = ? WHERE id = ?', JSON.stringify(swap(t)), f.id); }
}
async function rosterFollow(env, students) {
  const kids = await all(env, 'SELECT name, codes, sid, ano FROM kids');
  const bySid = new Map(kids.filter(k => k.sid).map(k => [k.sid, k])), byName = new Map(kids.map(k => [k.name, k]));
  const seen = new Set();
  for (const s of students) {
    const sid = String(s.id || ''), name = String(s.name || '').replace(/\s+/g, ''); if (!sid || !name || seen.has(sid)) continue; seen.add(sid);
    const no = /^\d{4}$/.test(String(s.no || '')) ? String(s.no) : '';
    let k = bySid.get(sid);
    if (!k) { const n = byName.get(name); if (n && !n.sid) k = n; } // 처음 한 번: 이름이 같은 아이와 연결
    if (!k) {
      if (s.status === '퇴관' || byName.has(name)) continue; // 퇴관은 새로 넣지 않음, 같은 이름이 다른 아이로 이미 있으면 건드리지 않음
      await run(env, 'INSERT INTO kids (name, codes, created, sid, ano) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO NOTHING', name, JSON.stringify(no ? [no] : []), Date.now(), sid, no);
      byName.set(name, { name, sid }); continue;
    }
    if (k.name !== name && !byName.has(name)) { await renameKid(env, k.name, name); byName.delete(k.name); k.name = name; byName.set(name, k); }
    let codes = J(k.codes, []).filter(c => !k.ano || c !== k.ano || c === no); // 출석부에서 가져온 예전 번호만 뺌 (직접 넣은 번호는 그대로)
    if (no && !codes.includes(no)) codes = [...codes, no].slice(-6);
    const nc = JSON.stringify(codes);
    if (k.sid !== sid || (k.ano || '') !== no || nc !== (k.codes || '[]')) await run(env, 'UPDATE kids SET sid = ?, ano = ?, codes = ? WHERE name = ?', sid, no, nc, k.name);
  }
}

// ─────────── 출석부 회원 상태 (재원이 아닌 아이만: {이름: '휴원'|'퇴관'}) — 10분마다 새로 받음, 연결 안 되면 마지막 값 ───────────
// 퇴관: 휴대폰 알림이 가지 않고 태블릿 출결 번호도 막힘. 출석부에서 다시 재원으로 바꾸면 그대로 돌아옴. 휴원: 표시만.
// 도장에 등록된 보호자 번호(업무 앱 원생 정보의 연락처·연락처2) 뒷자리 — 가입 확인용
// 원생 삭제 (2026-11-14 사용자 결정: 한쪽에서 지우면 다 같이): 명단·태블릿 번호, 그 제자만 있는 보호자 가입·초대번호는 지우고, 형제와 같이 있으면 그 이름만 뺌
async function kidRemove(env, name, dry) {
  if (!name) return { ok: false, error: '이름이 없어요' };
  const kid = await one(env, 'SELECT codes FROM kids WHERE name = ?', name);
  const ps = (await all(env, 'SELECT id, kids, rel FROM parents')).filter(p => J(p.kids, []).includes(name));
  const ivs = (await all(env, 'SELECT code, kids FROM invites')).filter(i => J(i.kids, []).includes(name));
  const only = x => J(x.kids, []).length === 1;
  const out = { ok: true, kid: !!kid, codes: kid ? J(kid.codes, []) : [], parentsGone: ps.filter(only).map(p => p.rel), parentsKeep: ps.filter(p => !only(p)).map(p => p.rel), invitesGone: ivs.filter(only).length, invitesKeep: ivs.filter(i => !only(i)).length, kcode: !!(await one(env, 'SELECT name FROM kcodes WHERE name = ?', name)) };
  if (dry) return out;
  const st = [];
  for (const p of ps) st.push(only(p) ? q(env, 'DELETE FROM parents WHERE id = ?', p.id) : q(env, 'UPDATE parents SET kids = ? WHERE id = ?', JSON.stringify(J(p.kids, []).filter(k => k !== name)), p.id));
  for (const i of ivs) st.push(only(i) ? q(env, 'DELETE FROM invites WHERE code = ?', i.code) : q(env, 'UPDATE invites SET kids = ? WHERE code = ?', JSON.stringify(J(i.kids, []).filter(k => k !== name)), i.code));
  for (const t of ['kids', 'att', 'kcodes', 'ksess']) st.push(q(env, 'DELETE FROM ' + t + ' WHERE name = ?', name));
  st.push(q(env, 'DELETE FROM kv WHERE k IN (?, ?, ?, ?, ?)', 'kqr:' + name, 'kprof:' + name, 'ksbph:' + name, 'kday:' + name, 'ktag:' + name), q(env, 'DELETE FROM kphotos WHERE name = ?', name), q(env, "DELETE FROM kv WHERE k = 'kidStatus'"));
  await env.DB.batch(st);
  return out;
}
async function kidPhoneList(env, kids) { // [{t: 뒷자리, r: 누구 번호}] (2026-11-16)
  const r = await attSync(env, '/sync/roster', { all: true, phones: true }), out = []; if (!r.ok) return out;
  for (const s of r.students || []) if (kids.includes(s.name)) { const pl = s.phl || (s.phones || []).map(v => ({ r: '', v })); for (const x of pl) if (String(x.v || '').length >= 4) out.push({ t: String(x.v).slice(-4), r: x.r || '' }); }
  return out;
}
async function kidPhoneTails(env, kids) {
  const r = await attSync(env, '/sync/roster', { all: true, phones: true });
  const out = new Set(); if (!r.ok) return out;
  for (const s of r.students || []) if (kids.includes(s.name)) for (const v of s.phones || []) if (v.length >= 4) out.add(v.slice(-4));
  return out;
}
async function famFollow(env, students) {
  const fam = {}; for (const s of students) if (s.famId && s.name && s.status !== '퇴관') (fam[s.famId] = fam[s.famId] || []).push(String(s.name).replace(/\s+/g, ''));
  const famOf = {}; Object.values(fam).forEach(L => { if (L.length > 1) L.forEach(n => { famOf[n] = L; }); }); if (!Object.keys(famOf).length) return;
  for (const p of await all(env, 'SELECT id, kids FROM parents WHERE ok = 1')) {
    const ks = J(p.kids, []), add = [...new Set(ks.flatMap(k => famOf[k] || []))].filter(n => !ks.includes(n)); if (!add.length) continue;
    await run(env, 'UPDATE parents SET kids = ? WHERE id = ?', JSON.stringify([...ks, ...add].slice(0, 6)), p.id);
  }
}
// 휴원 가정 앱 안 보이기 (2026-12-22): 기본은 보이기. 휴원 제자가 있고 다니는 제자가 한 명도 없는 가정만
async function pauseHidden(env) { return ((await one(env, "SELECT v FROM kv WHERE k = 'pauseHide'")) || {}).v === '1'; }
function pausedFam(st, ks) { return ks.some(k => st[k] === '휴원') && ks.every(k => st[k] === '휴원' || st[k] === '퇴관'); }
async function kidStatus(env) {
  const c = await one(env, "SELECT v FROM kv WHERE k = 'kidStatus'"), old = c ? J(c.v, {}) : {};
  if (old.at && Date.now() - old.at < 600000) return old.map || {};
  const r = await attSync(env, '/sync/roster', { all: true, fam: true });
  if (!r.ok || !Array.isArray(r.students)) return old.map || {};
  try { await rosterFollow(env, r.students); } catch (_) {}
  try { await famFollow(env, r.students); } catch (_) {} // 형제·자매가 업무 앱에서 묶이면 보호자 앱에 저절로 (2026-11-19 사용자: 지금은 앱을 새로 깔아야 함) // 원생 한 명단: 새 원생·이름·출결번호를 출석부에 맞춤
  const map = {}; for (const s of r.students) if (s.name && s.status && s.status !== '재원') map[s.name] = s.status;
  // 아이가 모두 퇴관인 보호자는 등록 해제 (2026-11-13 사용자 결정: 학부모 앱의 '등록 해제' 버튼 대신 업무 앱에서 퇴관하면 해제)
  for (const p of await all(env, 'SELECT id, kids FROM parents')) { const ks = J(p.kids, []); if (ks.length && ks.every(k => map[k] === '퇴관')) await run(env, 'DELETE FROM parents WHERE id = ?', p.id); }
  await run(env, "INSERT INTO kv (k, v) VALUES ('kidStatus', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify({ at: Date.now(), map }));
  return map;
}

// ─────────── 푸시 발송 ───────────
// children 이 비어 있으면 전체, 있으면 그 아이의 승인된 보호자에게만. 관리 화면이 offset 을 늘려 가며 나눠 부릅니다.
async function send(env, b) {
  const title = String(b.title || '').slice(0, 100).trim();
  const body = String(b.body || '').slice(0, 300).trim();
  if (!title) return { ok: false, error: '제목이 비어 있습니다' };
  const st = await kidStatus(env), gone = c => st[c] === '퇴관';
  const targets = cleanNames(b.children, 300).filter(c => !gone(c));
  if (b.children && cleanNames(b.children, 300).length && !targets.length) return { ok: true, total: 0, sent: 0, failed: 0, removed: 0, next: null, left: true }; // 퇴관한 아이에게만 보내는 알림
  const offset = Math.max(0, b.offset | 0);
  let subs = await all(env, 'SELECT id, kids, ok, ep, p256, auth, staff FROM parents WHERE ep IS NOT NULL ORDER BY id');
  subs = subs.filter(s => { const k = J(s.kids, []); return !k.length || k.some(c => !gone(c)); }); // 아이가 모두 퇴관인 보호자는 빼기
  if (!b.att && await pauseHidden(env)) subs = subs.filter(s => s.staff || !pausedFam(st, J(s.kids, []))); // 휴원 가정에 앱을 안 보이는 동안은 알림도 안 감 (등원·하원 알림은 그대로, 2026-12-22)
  if (targets.length) subs = subs.filter(s => s.ok && (b.staff && s.staff || J(s.kids, []).some(c => targets.includes(c)))); // staff = 지도진 휴대폰도 같이 받음 (행사 신청 알림, 2026-12-21 사용자)
  if (b.att && targets.length) { const pk = new Set(Object.values(await attPicks(env, targets))); subs = subs.filter(s => pk.has(s.id)); } // 출결 알림은 제자마다 한 분 (2026-11-16)
  const total = subs.length;
  const slice = subs.slice(offset, offset + BATCH);
  const vapid = await getVapid(env);
  const auths = new Map(); // 같은 푸시 회사(구글·애플 등)에는 서명 하나를 같이 씀
  const view = /^[a-z]+$/.test(b.view || '') ? b.view : '';
  const payload = JSON.stringify({ title, body, kind: String(b.kind || ''), url: SITE + '/notice/' + (view ? '#' + view : ''), tag: (b.tag || view || 'n') + '-' + Date.now() });

  let sent = 0, failed = 0, removed = 0;
  await Promise.all(slice.map(async s => {
    try {
      const aud = new URL(s.ep).origin;
      if (!auths.has(aud)) auths.set(aud, vapidHeader(s.ep, vapid));
      const pl = /\{kid\}/.test(title + body) ? (() => { const ks = J(s.kids, []).filter(c => !targets.length || targets.includes(c)).join('·') || (s.staff ? '지도진 확인용' : '제자'); return payload.split('{kid}').join(ks); })() : payload; // 봉투: '김태권 참가 여부를 확인해 주세요' (보호자마다 자기 제자 이름)
      const res = await webPush({ endpoint: s.ep, p256dh: s.p256, auth: s.auth }, pl, await auths.get(aud));
      if (res.status === 404 || res.status === 410) { await run(env, 'UPDATE parents SET ep = NULL WHERE id = ?', s.id); removed++; }
      else if (res.ok) sent++;
      else failed++;
    } catch (e) { failed++; }
  }));
  const nextAt = offset + slice.length - removed;   // 만료된 기기가 빠지면 뒤 순서가 당겨짐
  if (!b.att) try { // 📨 보낸 알림 기록 (출결 알림은 빼고, 최근 40개, 2026-12-01)
    const L = J((await one(env, "SELECT v FROM kv WHERE k = 'pushlog'") || {}).v, []), last = L[0];
    if (offset > 0 && last && last.title === title) { last.sent += sent; last.failed += failed + removed; } else L.unshift({ at: Date.now(), title, kind: String(b.kind || ''), to: targets.length ? targets.length + '명' : '전체', total, sent, failed: failed + removed });
    await run(env, "INSERT INTO kv (k, v) VALUES ('pushlog', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(L.slice(0, 40)));
  } catch (_) {}
  return { ok: true, total, sent, failed, removed, next: nextAt < total - removed ? nextAt : null };
}

async function kidPushSome(env, M, A, ex, offset) { // 제자 앱 여러 명 (M: 이름 → {title, body} / A: 모두에게) — 6대씩, next 로 이어서
  const L = (await all(env, 'SELECT tok, name, ep, p256, auth FROM ksess WHERE ep IS NOT NULL ORDER BY name, tok')).filter(x => M.has(x.name) || (A && !ex.has(x.name)));
  const off = Math.max(0, offset | 0), part = L.slice(off, off + 6); let sent = 0;
  if (part.length) { const vapid = await getVapid(env);
    for (const x of part) { const m = M.get(x.name) || A; try { const res = await webPush({ endpoint: x.ep, p256dh: x.p256, auth: x.auth }, JSON.stringify({ title: m.title, body: m.body, kind: '제자', url: SITE + '/kids/' + (m.hash || ''), tag: 'kid-' + Date.now() + '-' + sent }), await vapidHeader(x.ep, vapid)); if (res.status === 404 || res.status === 410) await run(env, 'UPDATE ksess SET ep = NULL WHERE tok = ?', x.tok); else if (res.ok) sent++; } catch (_) {} } }
  return { ok: true, sent, total: L.length, next: off + 6 < L.length ? off + 6 : 0 };
}
async function kidEnvs(env, name) { // 제자 앱: 나에게 온 봉투 60일 (답장은 부모님이 학부모 앱에서)
  const L = (await all(env, "SELECT id, title, target, kmsg, created FROM posts WHERE env = 1 AND created > ? ORDER BY created DESC LIMIT 30", Date.now() - 60 * 864e5)).filter(x => J(x.target, []).includes(name)).slice(0, 5);
  const out = []; for (const x of L) { const r = await one(env, 'SELECT ans, at FROM replies WHERE post = ? AND kid = ?', x.id, name); out.push({ id: x.id, title: x.title, msg: x.kmsg || ENV_KMSG, at: x.created, ans: r ? r.ans : '', rat: r ? r.at : 0 }); }
  return out;
}
const ENV_KMSG = '심사를 보러 갈 준비가 되었어요! 가족과 상담해 보세요!';
async function kidPush(env, name, title, body) {
  const L = name ? await all(env, 'SELECT tok, ep, p256, auth FROM ksess WHERE name = ? AND ep IS NOT NULL ORDER BY seen DESC LIMIT 4', name) : [];
  if (!L.length) return { ok: true, sent: 0, total: 0 };
  const vapid = await getVapid(env), payload = JSON.stringify({ title, body, kind: '제자', url: SITE + '/kids/', tag: 'kid-' + Date.now() }); let sent = 0;
  for (const s of L) { try { const res = await webPush({ endpoint: s.ep, p256dh: s.p256, auth: s.auth }, payload, await vapidHeader(s.ep, vapid)); if (res.status === 404 || res.status === 410) await run(env, 'UPDATE ksess SET ep = NULL WHERE tok = ?', s.tok); else if (res.ok) sent++; } catch (_) {} }
  return { ok: true, sent, total: L.length };
}
// 보호자 한 사람(휴대폰 한 대)에게만 보내기 — 가입 승인 알림 (승인 전이라도 보냄)
async function pushOne(env, s, title, body, view) {
  const vapid = await getVapid(env);
  const payload = JSON.stringify({ title, body, kind: '가입', url: SITE + '/notice/' + (view ? '#' + view : ''), tag: 'ok-' + Date.now() });
  const res = await webPush({ endpoint: s.ep, p256dh: s.p256, auth: s.auth }, payload, await vapidHeader(s.ep, vapid));
  if (res.status === 404 || res.status === 410) { await run(env, 'UPDATE parents SET ep = NULL WHERE id = ?', s.id); return false; }
  return !!res.ok;
}

// ── 틀린 횟수 잠금 (비밀번호·PIN·초대번호 공통) ──
// 5번 틀릴 때마다 잠금: 1분 → 2분 → 3분 … (틀릴수록 길어짐). 맞히면 처음부터, 하루 동안 안 틀리면 처음부터.
const FAIL_STEP = 5;
async function lockUntil(env, key) { const f = await one(env, 'SELECT until FROM fails WHERE ip = ?', key); return f && f.until > Date.now() ? f.until : 0; }
async function failAdd(env, key) {
  const f = await one(env, 'SELECT n, until, at FROM fails WHERE ip = ?', key), now = Date.now();
  const n = f && (f.at || 0) > now - 86400e3 ? (f.n | 0) + 1 : 1;
  const lock = n % FAIL_STEP === 0 ? now + (n / FAIL_STEP) * 60000 : 0;
  await run(env, 'INSERT INTO fails (ip, n, until, at) VALUES (?, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET n = excluded.n, until = excluded.until, at = excluded.at', key, n, lock, now);
  return { n, lock, left: FAIL_STEP - (n % FAIL_STEP) };
}
async function failClear(env, key) { await run(env, 'DELETE FROM fails WHERE ip = ?', key); }
function lockText(until) { const s = Math.max(1, Math.ceil((until - Date.now()) / 1000)); return '여러 번 틀려서 잠겼어요. ' + (s >= 60 ? Math.floor(s / 60) + '분 ' + (s % 60 ? s % 60 + '초 ' : '') : s + '초 ') + '뒤에 다시 해 주세요'; }
function failText(msg, r) { return r.lock ? FAIL_STEP + '번 틀려서 ' + Math.round((r.lock - Date.now()) / 60000) + '분 동안 잠겼어요. 더 틀리면 더 길게 잠겨요' : msg + ' (' + (r.n % FAIL_STEP) + '/' + FAIL_STEP + '번 틀림)'; }

// 초대번호 확인: 틀린 번호는 5번마다 잠금(1분·2분·3분…), 꺼졌거나 가입 수가 다 차면 막음
async function checkInvite(env, req, raw) {
  const code = String(raw || '').replace(/\D/g, '');
  const k = 'inv:' + (req.headers.get('cf-connecting-ip') || 'x'), lu = await lockUntil(env, k);
  if (lu) return { ok: false, error: lockText(lu) };
  const inv = code.length === 6 ? await one(env, 'SELECT * FROM invites WHERE code = ?', code) : null;
  if (!inv) return { ok: false, error: failText('초대번호가 맞지 않아요. 도장에서 받은 6자리를 확인해 주세요', await failAdd(env, k)) };
  await failClear(env, k);
  if (inv.off) return { ok: false, error: '지금은 쓸 수 없는 초대번호예요. 도장에 문의해 주세요' };
  const used = (await one(env, 'SELECT COUNT(*) AS n FROM parents WHERE inv = ?', code)).n;
  if (used >= inv.max) return { ok: false, error: '이 초대번호로 가입할 수 있는 휴대폰 수(' + inv.max + '대)가 다 찼어요. 도장에 문의해 주세요' };
  return { ok: true, inv, left: inv.max - used };
}

function cleanNames(arr, max) { // max: 몇 명까지 (기본 6) — 여러 제자에게 보내는 알림은 300 (2026-11-30: 심사 결과가 6가정에만 가던 문제)
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  for (const x of arr) { const n = String(x || '').replace(/\s+/g, '').slice(0, 20); if (n) seen.add(n); }
  return [...seen].slice(0, max || 6);
}
function sameList(a, b) { return JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort()); }
async function sameText(a, b) {
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', enc(String(v)))));
  const p = new Uint8Array(x), r = new Uint8Array(y);
  let d = 0; for (let i = 0; i < p.length; i++) d |= p[i] ^ r[i];
  return d === 0;
}

// ─────────── VAPID 키 ───────────
async function getVapid(env) {
  const row = await one(env, "SELECT v FROM kv WHERE k = 'vapid'");
  if (row) return JSON.parse(row.v);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const v = { publicKey: b64u(raw), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
  await run(env, "INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)", JSON.stringify(v));
  return JSON.parse((await one(env, "SELECT v FROM kv WHERE k = 'vapid'")).v); // 동시에 만들어져도 하나로
}

async function vapidHeader(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE })));
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(head + '.' + claims)));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// ─────────── Web Push 암호화 (RFC 8291, aes128gcm) ───────────
async function encryptPayload(p256dhB64, authB64, text) {
  const uaPub = unb64u(p256dhB64);
  const authSecret = unb64u(authB64);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const prkKey = await hmac(authSecret, shared);
  const ikm = await hmac(prkKey, cat(enc('WebPush: info\0'), uaPub, asPub, [1]));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc('Content-Encoding: aes128gcm\0'), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc('Content-Encoding: nonce\0'), [1]))).slice(0, 12);

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = cat(enc(text), [2]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  const header = cat(salt, [0, 0, 16, 0], [asPub.length], asPub); // rs = 4096
  return cat(header, ct);
}

async function webPush(sub, text, authHeader) {
  const body = await encryptPayload(sub.p256dh, sub.auth, text);
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: '86400',
      Urgency: 'high',
      Authorization: authHeader,
    },
    body,
  });
}

// ─────────── 도구 ───────────
async function hmac(keyBytes, data) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
function enc(s) { return new TextEncoder().encode(s); }
function cat(...parts) {
  const arrs = parts.map(p => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
function b64u(bytes) {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
}
function hex(b) { return [...b].map(x => x.toString(16).padStart(2, '0')).join(''); }
// ─────────── 한 파일 백업 (업무 앱 관리자가 매달 말일에 받음, 2026-11-13) — 로그인 열쇠·PIN 값은 빼고 ───────────
const BK_SKIP = ['sessions', 'subs', 'fails', 'kiosks', 'asess', 'devices', 'pushhold', 'pushq', 'pushq2', 'ksess'];
const BK_HIDE = ['salt', 'pin', 'tok', 'asrc', 'p256', 'auth', 'ep'];
async function bkTables(env) { return (await all(env, "SELECT name FROM sqlite_master WHERE type = 'table'")).map(r => r.name).filter(n => /^[a-z0-9]+$/.test(n) && !BK_SKIP.includes(n)); }
async function bkDump(env, table, after) {
  if (!(await bkTables(env)).includes(String(table))) return { ok: false, error: '없는 표' };
  const lim = ['photos', 'contracts', 'kphotos'].includes(table) ? 10 : 500;
  const rows = await all(env, 'SELECT rowid AS _r, * FROM ' + table + ' WHERE rowid > ? ORDER BY rowid LIMIT ?', Math.max(0, Number(after) || 0), lim);
  const out = rows.filter(r => !(table === 'kv' && /vapid|dlpin|^sent:|^bktok:/i.test(r.k || ''))).map(r => { const o = {}; for (const [k, v] of Object.entries(r)) if (k !== '_r' && !BK_HIDE.includes(k)) o[k] = v; return o; });
  return { ok: true, rows: out, next: rows.length === lim ? rows[rows.length - 1]._r : 0 };
}
// ─────────── 백업 다시 넣기 (2026-11-13) — 보관용 백업 {tables:{표:[행]}}을 지금 표에 맞춤 ───────────
// 백업에 없는 칸(로그인 열쇠·PIN·푸시 구독)은 지금 값을 그대로 둠. 같은 줄은 다시 쓰지 않음(D1 쓰기 한도 절약).
const RS_KEEPKV = /vapid|dlpin|^sent:|^bktok:|^rstok:|^restoredAt$|^bk:|^mig/i; // 열쇠·보낸 기록·한 번만 하는 정리 표시는 건드리지 않음
async function rsCols(env, table) {
  if (!(await bkTables(env)).includes(String(table))) return null;
  const info = await all(env, 'PRAGMA table_info(' + table + ')');
  const pk = info.filter(c => c.pk > 0).sort((a, c) => a.pk - c.pk).map(c => c.name);
  return pk.length ? { cols: info.map(c => c.name), pk, where: pk.map(k => k + ' = ?').join(' AND ') } : null;
}
async function rsPks(env) { const o = {}; for (const t of await bkTables(env)) { const c = await rsCols(env, t); if (c) o[t] = c.pk; } return o; }
async function rsCounts(env) { const o = {}; for (const t of await bkTables(env)) o[t] = ((await one(env, 'SELECT COUNT(*) AS n FROM ' + t)) || {}).n || 0; return o; }
const rsSame = (a, b) => (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));
async function rsPut(env, table, rows) {
  const t = await rsCols(env, table); if (!t) return { ok: false, error: table + ': 넣을 수 없는 표' };
  rows = (Array.isArray(rows) ? rows : []).filter(r => r && typeof r === 'object' && t.pk.every(k => r[k] != null)).slice(0, 300);
  if (table === 'kv') rows = rows.filter(r => !RS_KEEPKV.test(String(r.k)));
  if (!rows.length) return { ok: true, put: 0 };
  const cur = await env.DB.batch(rows.map(r => env.DB.prepare('SELECT * FROM ' + table + ' WHERE ' + t.where).bind(...t.pk.map(k => r[k]))));
  const val = v => v != null && typeof v === 'object' ? JSON.stringify(v) : v;
  const st = [];
  rows.forEach((r, i) => {
    const old = ((cur[i] && cur[i].results) || [])[0] || null;
    let cols = t.cols.filter(c => c in r && !BK_HIDE.includes(c));
    if (table === 'members') { if (!old) return; cols = ['name', 'role'].filter(c => c in r); } // 직원은 이름·직책만 맞춤 (PIN 그대로, 없는 사람은 만들지 않음)
    if (old) {
      const ch = cols.filter(c => !t.pk.includes(c) && !rsSame(old[c], val(r[c])));
      if (ch.length) st.push(env.DB.prepare('UPDATE ' + table + ' SET ' + ch.map(c => c + ' = ?').join(', ') + ' WHERE ' + t.where).bind(...ch.map(c => val(r[c])), ...t.pk.map(k => r[k])));
    } else st.push(env.DB.prepare('INSERT INTO ' + table + ' (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ')').bind(...cols.map(c => val(r[c]))));
  });
  if (st.length) await env.DB.batch(st);
  return { ok: true, put: st.length };
}
async function rsSweep(env, table, keep, n) { // 백업에 없는 줄 지우기 (keep = 백업에 있는 줄의 열쇠 값 목록)
  const t = await rsCols(env, table); if (!t) return { ok: false, error: table + ': 넣을 수 없는 표' };
  if (!Array.isArray(keep) || keep.length !== (n | 0)) return { ok: false, error: table + ': 줄 수가 맞지 않아요' };
  if (table === 'members') return { ok: true, del: 0 }; // 직원은 지우지 않음
  const ks = new Set(keep.map(k => JSON.stringify((Array.isArray(k) ? k : [k]).map(String))));
  const gone = (await all(env, 'SELECT ' + t.pk.join(', ') + ' FROM ' + table)).filter(r => !ks.has(JSON.stringify(t.pk.map(k => String(r[k])))) && !(table === 'kv' && RS_KEEPKV.test(String(r.k))));
  for (let i = 0; i < gone.length; i += 100) await env.DB.batch(gone.slice(i, i + 100).map(r => env.DB.prepare('DELETE FROM ' + table + ' WHERE ' + t.where).bind(...t.pk.map(k => r[k]))));
  return { ok: true, del: gone.length };
}
function json(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
function cors(r) {
  const h = new Headers(r.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type,X-Admin-Password');
  return new Response(r.body, { status: r.status, headers: h });
}
