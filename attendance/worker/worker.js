// 해랑 출석부 서버 (Cloudflare Workers 무료 요금제 + D1 데이터베이스)
// 화면: https://haerangtkd.github.io/attendance/
// ─────────────────────────────────────────────
// 필요한 설정 (Cloudflare 대시보드 → 이 Worker → 설정)
//   1) D1 데이터베이스 바인딩: 변수 이름 DB  (출석부 전용 데이터베이스 haerang-att)
//   2) 비밀 변수(Secret) ADMIN_PASSWORD : 관장님 비밀번호 — 맨 처음 설정(첫 사범님 만들기)에만 씀
//   3) 비밀 변수(Secret) SYNC_KEY       : 알림 서버와 같은 값 — 태블릿 등원 연동, 명단 비교에 씀
//   4) (선택) 서비스 바인딩 NOTICE → haerang-push : 학부모님께 출석 보내기에 씀
// 표(테이블)는 처음 실행될 때 자동으로 만듭니다.
// ─────────────────────────────────────────────

// 틀린 횟수 잠금은 아래 failAdd (5번마다 1분·2분·3분…)
const SESSION_DAYS = 180; // 이 기간 동안 한 번도 안 열면 다시 PIN
const PERIODS = [['2', 14 * 60], ['3', 15 * 60], ['4', 16 * 60], ['5', 17 * 60], ['6', 18 * 60 + 40], ['8', 20 * 60], ['9', 21 * 60]];

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS teachers (id TEXT PRIMARY KEY, name TEXT, salt TEXT, pin TEXT, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS sessions (tok TEXT PRIMARY KEY, tid TEXT, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS students (id TEXT PRIMARY KEY, data TEXT, upd INTEGER)',
  'CREATE TABLE IF NOT EXISTS att (day TEXT, sid TEXT, r TEXT, p TEXT, w TEXT, mk INTEGER DEFAULT 0, who TEXT, at INTEGER, PRIMARY KEY (day, sid))',
  'CREATE TABLE IF NOT EXISTS absences (sid TEXT, date TEXT, why TEXT, PRIMARY KEY (sid, date))',
  'CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, data TEXT, upd INTEGER)',
  'CREATE TABLE IF NOT EXISTS history (id TEXT PRIMARY KEY, sid TEXT, tid TEXT, at INTEGER, text TEXT, who TEXT)',
  'CREATE INDEX IF NOT EXISTS history_sid ON history (sid)',
  'CREATE TABLE IF NOT EXISTS closed (day TEXT PRIMARY KEY, why TEXT)',
  'CREATE TABLE IF NOT EXISTS fails (ip TEXT PRIMARY KEY, n INTEGER, until INTEGER)',
  'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)', // dlpin: 내려받기 비밀번호 (명단·출결·백업 파일)
];
let ready = false;
async function setup(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  try { await env.DB.prepare('ALTER TABLE att ADD COLUMN tin TEXT').run(); } catch (_) {} // 태블릿 등원 시각
  try { await env.DB.prepare('ALTER TABLE fails ADD COLUMN at INTEGER').run(); } catch (_) {} // 마지막으로 틀린 때 (잠금 시간 늘리기용)
  ready = true;
  try { await env.DB.prepare('ALTER TABLE teachers ADD COLUMN boss INTEGER DEFAULT 0').run(); } catch (_) {} // 업무 앱 관리자 (2026-11-13: 퇴관 원생은 관리자만)
}

export default {
  async fetch(req, env) {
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
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const cleanP = p => [...new Set(String(p || '').split('/').map(x => x.replace(/[^0-9]/g, '')).filter(Boolean))].sort((a, b) => a - b).join('/');

async function route(path, req, env) {
  // 서버끼리 부르는 길(/sync/)은 서비스 바인딩으로만 — 바깥(workers.dev 주소)에서 오면 주소 이름이 'attendance'가 아니라서 막힘 (2026-11-13 보안 보강)
  if (path.startsWith('/sync/') && new URL(req.url).hostname !== 'attendance') return json({ ok: false, error: 'not found' }, 404);
  const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const ip = req.headers.get('cf-connecting-ip') || 'x';

  // ═════════ 알림 서버 연동 (서비스 바인딩으로만 부름) ═════════
  if (path.startsWith('/sync/')) {
    if (!env.SYNC_KEY || !(await sameText(req.headers.get('X-Sync-Key') || '', env.SYNC_KEY))) return json({ ok: false, error: 'sync key' }, 401);
    if (path === '/sync/roster') {
      const list = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, ...J(r.data, {}) }))
        .filter(s => s.name && (b.all || s.status !== '퇴관')) // all: 퇴관까지 (알림 앱 알림 멈춤·기네스 회원 상태용)
        .map(s => ({ id: s.id, name: s.name, no: s.no || '', status: s.status || '재원', birth: s.birth || '', belt: s.belt || '', sb: !!s.sb, gender: s.gender || '', ...(b.phones ? { phones: [s.phone, s.phone2, ...(s.phx || []).map(x => x.v)].map(v => String(v || '').replace(/\D/g, '')).filter(Boolean) } : {}), ...(b.phones ? { phl: [[s.guardian, s.phone], [s.guardian2, s.phone2], ...(s.phx || []).map(x => [x.r, x.v])].map(([r, v]) => ({ r: String(r || ''), v: String(v || '').replace(/\D/g, '') })).filter(x => x.v) } : {}), ...(b.fam ? { famId: s.famId || '' } : {}), ...(b.bday ? { bday: s.lunar ? '' : (s.bday || '') } : {}) })); // id: 다른 앱이 이름이 바뀌어도 같은 원생으로 알아봄 (2026-11-13)
      return json({ ok: true, students: list });
    }
    if (path === '/sync/kid-info') { // 학부모 앱 '정보 확인': 이름으로 출생연도·수련 요일·임시변경(오늘 이후) (2026-11-13)
      const names = (Array.isArray(b.names) ? b.names : []).map(x => str(x, 20)).slice(0, 10), day = kstDay();
      const L = (await all(env, 'SELECT id, data FROM students')).map(r => ({ ...J(r.data, {}), id: r.id })).filter(s => names.includes(s.name) && s.status !== '퇴관');
      // 2026-11-16 사용자: 제자 앱 출석·출석 뱃지는 출석부(사범님이 누른 출석 'o') 기준 → att:true면 출석한 날 목록도 줌
      const OD = b.att && L.length ? await all(env, "SELECT sid, day FROM att WHERE r = 'o' AND sid IN (" + L.map(() => '?').join(',') + ') ORDER BY day', ...L.map(s => s.id)) : null;
      return json({ ok: true, kids: L.map(s => ({ ...(OD ? { odays: OD.filter(r => r.sid === s.id).map(r => r.day) } : {}), sid: s.id, name: s.name, birth: s.birth || '', bday: s.lunar ? '' : (s.bday || ''), bdayRaw: s.bday || '', lunar: !!s.lunar, belt: s.belt || '', sb: !!s.sb, gender: s.gender || '', days: Array.isArray(s.days) ? s.days : [], status: s.status || '재원', temp: (Array.isArray(s.temporarySchedules) ? s.temporarySchedules : []).filter(t => !t.end || t.end >= day).map(t => ({ start: t.start || '', end: t.end || '', days: t.days || [] })) })) });
    }
    if (path === '/sync/day-absent') { // 업무 앱 등원표: 그날 결석(출석부 '결석' + 미리 연락 온 결석 예정)
      const day = isDay(b.day) ? b.day : kstDay();
      const names = new Map((await all(env, 'SELECT id, data FROM students')).map(r => [r.id, J(r.data, {}).name]));
      const x = await all(env, "SELECT sid FROM att WHERE day = ? AND r = 'x'", day), ab = await all(env, 'SELECT sid FROM absences WHERE date = ?', day);
      return json({ ok: true, names: [...new Set([...x, ...ab].map(r => names.get(r.sid)).filter(Boolean))] });
    }
    // 업무 앱 '원생' 메뉴: 명단 보기·등록·회원 상태·임시변경 (출석부와 같은 원생 기록을 씀)
    if (path === '/sync/students') {
      const rows = await all(env, 'SELECT id, data, upd FROM students');
      const day = kstDay(), att = await all(env, "SELECT sid, r FROM att WHERE day = ? AND r IN ('o', 'x')", day), ab = await all(env, 'SELECT sid FROM absences WHERE date = ?', day);
      const here = att.filter(r => r.r === 'o').map(r => r.sid), absent = [...new Set([...att.filter(r => r.r === 'x'), ...ab].map(r => r.sid))].filter(id => !here.includes(id)); // 결석 = 출석부 '결석' + 미리 연락 온 결석 (2026-11-13)
      return json({ ok: true, day, students: rows.map(r => ({ id: r.id, upd: r.upd, ...J(r.data, {}) })), here, absent, cneed: await cneedList(env, rows) });
    }
    if (path === '/sync/student-save') {
      const cur = b.student && b.student.id ? await one(env, 'SELECT upd, data FROM students WHERE id = ?', str(b.student.id, 60)) : null;
      if (cur && b.upd && cur.upd !== b.upd) return json({ ok: false, error: '다른 곳에서 먼저 바뀌었어요. 새로 불러온 뒤 다시 해 주세요', stale: true });
      if (cur && b.noRevive && J(cur.data, {}).status === '퇴관' && (b.student || {}).status !== '퇴관') return json({ ok: false, error: '퇴관한 제자를 다시 바꾸는 건 관리자만 할 수 있어요' });
      return json(await saveStudentRow(env, b, str(b.who, 20) || '업무 앱'));
    }
    if (path === '/sync/cneed') return json({ ok: true, list: await cneedList(env, null) }); // 업무 앱 크론·대시보드: 연락 필요
    if (path === '/sync/kid-today') { // 업무 앱 보호자 하원 알림: 오늘 그 제자가 들은 마지막 수업 시작 + 45분 (50분 수업, 끝나기 5분 전)
      const day = isDay(b.day) ? b.day : kstDay(), name = str(b.name, 20).replace(/\s+/g, '');
      const st = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, ...J(r.data, {}) })).find(x => x.name === name && x.status !== '퇴관');
      if (!st) return json({ ok: false, error: '출석부에 없는 이름' });
      const a = await one(env, 'SELECT r, p, tin FROM att WHERE day = ? AND sid = ?', day, st.id);
      if (!a || a.r !== 'o') return json({ ok: true, alertAt: null });
      let ps = String(a.p || '').split('/').filter(Boolean);
      if (!ps.length && a.tin) { const [h, mi] = a.tin.split(':').map(Number); const pf = periodFor(h * 60 + mi); if (pf) ps = [pf]; }
      const starts = ps.map(p => (PERIODS.find(x => x[0] === p) || [])[1]).filter(x => x != null); if (!starts.length) return json({ ok: true, alertAt: null });
      const t = Math.max(...starts) + 45;
      return json({ ok: true, alertAt: String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0') });
    }
    if (path === '/sync/notes-due') { // 업무 앱 크론: 오늘 '알림'을 켠 중요사항 → 출석한 수업 시작 45분 뒤
      const day = isDay(b.day) ? b.day : kstDay(), out = [];
      for (const r of await all(env, 'SELECT id, data FROM students')) {
        const s = J(r.data, {}); if (s.status === '퇴관') continue;
        const ns = (s.notes || []).filter(n => n.alarm && noteOn(n, day)); if (!ns.length) continue;
        const at = await alertAtFor(env, day, r.id); if (!at) continue;
        for (const n of ns) out.push({ sid: r.id, name: s.name, nid: n.id, text: n.text, alertAt: at });
      }
      return json({ ok: true, day, items: out });
    }
    if (path === '/sync/month-stats') { // 📈 성장 측정지 출석 자동 (2026-11-14): 원생마다 달별 출석일·수련 대상일 — 출석부 '월별 기록'의 출석률과 같은 계산(화면 monthStats)
      const months = (Array.isArray(b.months) ? b.months : []).filter(m => /^\d{4}-\d{2}$/.test(m)).slice(0, 6); if (!months.length) return json({ ok: true, students: [] });
      const extra = new Set((Array.isArray(b.closed) ? b.closed : []).filter(isDay)), td = isDay(b.upto) && b.upto < kstDay() ? b.upto : kstDay(), first = months[0] + '-01', last = months[months.length - 1] + '-31';
      const [studs, att, abs, cl] = await Promise.all([all(env, 'SELECT id, data FROM students'), all(env, 'SELECT day, sid, r FROM att WHERE day >= ? AND day <= ?', first, last),
        all(env, 'SELECT sid, date FROM absences WHERE date >= ? AND date <= ?', first, last), all(env, 'SELECT day FROM closed WHERE day >= ? AND day <= ?', first, last)]);
      const closed = new Set([...cl.map(r => r.day), ...extra]), A = new Map(); att.forEach(r => A.set(r.sid + '|' + r.day, r.r)); const AB = new Set(abs.map(r => r.sid + '|' + r.date));
      const W = ['일', '월', '화', '수', '목', '금', '토'], wdOf = d => W[new Date(d + 'T00:00:00Z').getUTCDay()];
      const days = m => { const [y, mo] = m.split('-').map(Number), n = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return Array.from({ length: n }, (_, i) => m + '-' + String(i + 1).padStart(2, '0')); };
      const out = studs.map(r => ({ id: r.id, ...J(r.data, {}) })).filter(s => s.name).map(s => {
        const lp = s.leavePeriods || [], onLeave = d => lp.some(p => (!p.start || p.start <= d) && (!p.end || d < p.end)) || (s.status === '휴원' && !lp.some(p => !p.end));
        const daysOn = d => { const t = (s.temporarySchedules || []).find(t => t.start && t.start <= d && (!t.end || d <= t.end)); return t ? t.days || [] : (s.days || []); };
        const j0 = (() => { const f = att.filter(r => r.sid === s.id && r.r === 'o').map(r => r.day).sort()[0]; if (!(s.joined && f && f < s.joined)) return s.joined; const t = new Date(f + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - (t.getUTCDay() + 6) % 7); return t.toISOString().slice(0, 10); })(); // 등록일보다 먼저 출석한 날이 있으면 그 주 월요일부터 셈 (2026-11-19 김태권: 등록일 11/13인데 11/3부터 출석 → 3/3으로 보였음)
        const sched = d => !closed.has(d) && s.status !== '퇴관' && (!j0 || d >= j0) && !onLeave(d) && daysOn(d).includes(wdOf(d));
        const m = {};
        months.forEach(ym => { let o = 0, tot = 0; days(ym).forEach(d => { if (d > td) return; const r = A.get(s.id + '|' + d), k = r === 'o' ? 'o' : r === 'x' ? 'x' : (AB.has(s.id + '|' + d) && sched(d)) ? 'x' : closed.has(d) ? 'closed' : (s.status !== '퇴관' && onLeave(d) && (!j0 || d >= j0)) ? 'leave' : 'u';
          if (k === 'o') o++; if (k !== 'closed' && k !== 'leave' && (sched(d) || k === 'o')) tot++; }); m[ym] = { o, tot }; });
        return { id: s.id, name: s.name, m };
      });
      return json({ ok: true, students: out, closed: [...closed].sort() });
    }
    if (path === '/sync/week-stats') { // 📈 성장 리포트 출석 = 출석부 · 한 주씩 (2026-11-17 사용자: 주 5일이면 5일 중 몇 번, 3일이면 3일 중 몇 번) — 끝난 주(월~일)만
      // 이름마다 weeks [{w: 월요일, o: 출석, tot: 수련 대상일}] + months {YYYY-MM: 출석한 날 수(오늘까지)} — 계산은 month-stats 와 같음(휴관·휴원·임시변경·등록일 반영)
      const names = (Array.isArray(b.names) ? b.names : []).map(x => str(x, 20)).filter(Boolean).slice(0, 10), td = kstDay();
      const from = isDay(b.from) && b.from < td ? b.from : addDaysA(td, -800), extra = new Set((Array.isArray(b.closed) ? b.closed : []).filter(isDay));
      const L = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, ...J(r.data, {}) })).filter(s => s.name && names.includes(s.name)); if (!L.length) return json({ ok: true, kids: [], upto: '' });
      const ids = L.map(s => s.id), q = ids.map(() => '?').join(',');
      const [att, abs, cl] = await Promise.all([all(env, 'SELECT day, sid, r FROM att WHERE day >= ? AND sid IN (' + q + ')', from, ...ids), all(env, 'SELECT sid, date FROM absences WHERE date >= ? AND sid IN (' + q + ')', from, ...ids), all(env, 'SELECT day FROM closed WHERE day >= ?', from)]);
      const closed = new Set([...cl.map(r => r.day), ...extra]), A = new Map(); att.forEach(r => A.set(r.sid + '|' + r.day, r.r)); const AB = new Set(abs.map(r => r.sid + '|' + r.date));
      const W = ['일', '월', '화', '수', '목', '금', '토'], dow = d => new Date(d + 'T00:00:00Z').getUTCDay(), mon = d => addDaysA(d, -((dow(d) + 6) % 7));
      const upto = addDaysA(mon(td), -1), w0 = mon(from); // 지난주 일요일까지
      const kids = L.map(s => {
        const lp = s.leavePeriods || [], onLeave = d => lp.some(p => (!p.start || p.start <= d) && (!p.end || d < p.end)) || (s.status === '휴원' && !lp.some(p => !p.end));
        const daysOn = d => { const t = (s.temporarySchedules || []).find(t => t.start && t.start <= d && (!t.end || d <= t.end)); return t ? t.days || [] : (s.days || []); };
        const j0 = (() => { const f = att.filter(r => r.sid === s.id && r.r === 'o').map(r => r.day).sort()[0]; if (!(s.joined && f && f < s.joined)) return s.joined; const t = new Date(f + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - (t.getUTCDay() + 6) % 7); return t.toISOString().slice(0, 10); })(); // 등록일보다 먼저 출석한 날이 있으면 그 주 월요일부터 셈 (2026-11-19 김태권: 등록일 11/13인데 11/3부터 출석 → 3/3으로 보였음)
        const sched = d => !closed.has(d) && s.status !== '퇴관' && (!j0 || d >= j0) && !onLeave(d) && daysOn(d).includes(W[dow(d)]);
        const weeks = [], months = {};
        for (let w = w0; w <= td; w = addDaysA(w, 7)) { let o = 0, tot = 0;
          for (let i = 0; i < 7; i++) { const d = addDaysA(w, i); if (d < from || d > td) continue; const r = A.get(s.id + '|' + d), k = r === 'o' ? 'o' : r === 'x' ? 'x' : (AB.has(s.id + '|' + d) && sched(d)) ? 'x' : closed.has(d) ? 'closed' : (s.status !== '퇴관' && onLeave(d) && (!j0 || d >= j0)) ? 'leave' : 'u';
            if (k === 'o') months[d.slice(0, 7)] = (months[d.slice(0, 7)] || 0) + 1;
            if (d > upto) continue; if (k === 'o') o++; if (k !== 'closed' && k !== 'leave' && (sched(d) || k === 'o')) tot++; }
          if (w <= addDaysA(upto, -6) && (tot || o)) weeks.push({ w, o: Math.min(o, tot || o), tot: tot || o }); }
        return { name: s.name, sid: s.id, days: Array.isArray(s.days) ? s.days : [], weeks, months };
      });
      return json({ ok: true, kids, upto });
    }
    if (path === '/sync/closed') return json({ ok: true, closed: !!(await one(env, 'SELECT day FROM closed WHERE day = ?', isDay(b.day) ? b.day : kstDay())) });
    if (path === '/sync/dlpin-set') { // 업무 앱 이사범님이 정함
      const pin = String(b.pin || ''); if (!/^\d{4,8}$/.test(pin)) return json({ ok: false, error: '숫자 4~8자리로 정해 주세요' });
      const salt = rid(8); await run(env, "INSERT INTO kv (k, v) VALUES ('dlpin', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify({ salt, h: await pinHash(salt, pin) }));
      return json({ ok: true });
    }
    if (path === '/sync/export') return json({ ok: true, backup: await exportAll(env) }); // 업무 앱 '한 파일 백업' (관리자 비밀번호는 업무 서버가 먼저 확인)
    if (path === '/sync/dlpin-check') return json(await dlCheck(env, b.pin, 'team:' + str(b.who, 20)));
    if (path === '/sync/history') return json({ ok: true, items: await all(env, 'SELECT id, sid, tid, at, text, who FROM history WHERE sid = ? ORDER BY at DESC LIMIT 100', str(b.sid, 60)) });
    if (path === '/sync/teachers') { // 업무 앱: 사범님 이름·PIN(암호화된 값)을 그대로 가져가 같은 PIN으로 로그인
      return json({ ok: true, teachers: await all(env, 'SELECT id, name, salt, pin FROM teachers ORDER BY created') });
    }
    if (path === '/sync/checkin') {
      const name = str(b.name, 30).replace(/\s+/g, '');
      const at = Number(b.at) || Date.now();
      const st = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, ...J(r.data, {}) }))
        .filter(s => (s.name || '').replace(/\s+/g, '') === name && s.status !== '퇴관');
      if (!st.length) return json({ ok: false, error: '출석부에 없는 이름' });
      const k = new Date(at + 9 * 3600e3), day = k.toISOString().slice(0, 10), min = k.getUTCHours() * 60 + k.getUTCMinutes();
      const per = periodFor(min);
      const s = st[0];
      const tin = String(k.getUTCHours()).padStart(2, '0') + ':' + String(k.getUTCMinutes()).padStart(2, '0');
      const cur = await one(env, 'SELECT r, p FROM att WHERE day = ? AND sid = ?', day, s.id);
      if (cur && cur.r === 'x') { // 사범님이 결석으로 해 둔 아이는 바꾸지 않고 태블릿 시각만 남김 → 출석부에 '기록 다름'으로 표시
        await run(env, 'UPDATE att SET tin = ? WHERE day = ? AND sid = ?', tin, day, s.id);
        return json({ ok: true, day, period: per, mismatch: true });
      }
      // 2026-11-17 사용자: 자동 출석 끔 — 태블릿은 등원 알림용, 출석은 사범님이 출석부에서 누름 → 태블릿 시각(tin)만 남김 (출석부에 '태블릿 hh:mm' 표시)
      await run(env, "INSERT INTO att (day, sid, r, p, w, mk, who, at, tin) VALUES (?, ?, '', '', '', 0, '', ?, ?) ON CONFLICT(day, sid) DO UPDATE SET tin = excluded.tin", day, s.id, Date.now(), tin);
      await cneedDrop(env, day, [s.id]); // 태블릿 등원도 출석이라 '연락 필요' 끝
      return json({ ok: true, day, period: per });
    }
    if (path === '/sync/absence') { // 업무 앱 채팅 '#등원 ○○ 결석' → 결석 예정
      const st = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, ...J(r.data, {}) })).filter(s => s.status !== '퇴관');
      const out = [];
      for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 10)) {
        const s = st.find(x => x.name === str(it.name, 20).replace(/\s+/g, '')); if (!s || !isDay(it.date)) continue;
        await run(env, 'INSERT INTO absences (sid, date, why) VALUES (?, ?, ?) ON CONFLICT(sid, date) DO UPDATE SET why = excluded.why', s.id, it.date, str(it.why || '연락옴', 40));
        out.push(s.name);
      }
      return json({ ok: true, added: out });
    }
    if (path === '/sync/student-delete') return json(await studentDelete(env, str(b.sid, 60), !!b.dry)); // 업무 앱 '원생 삭제'(관리자만, 업무 서버가 확인) — dry: 무엇이 지워지는지만
    if (path === '/sync/sb-init') { // 한 번만: 예전 📈 성장 선범단 → 원생 정보 (2026-11-15)
      const ids = (Array.isArray(b.sids) ? b.sids : []).map(x => str(x, 60)).filter(Boolean).slice(0, 300), stmts = [], upd = Date.now(); let n = 0;
      for (const sid of ids) { const r = await one(env, 'SELECT data FROM students WHERE id = ?', sid); if (!r) continue; const d = J(r.data, {}); if (d.sb) continue; d.sb = true; n++; stmts.push(q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(d), upd, sid)); }
      for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
      return json({ ok: true, n });
    }
    if (path === '/sync/belt-set') { // 띠 바꾸기 (2026-11-15): 업무 앱 심사 마감·마감 풀기, 예전 📈 성장 띠 옮기기(onlyEmpty)
      const L = (Array.isArray(b.items) ? b.items : []).slice(0, 300), stmts = [], upd = Date.now(); let n = 0;
      for (const it of L) { const sid = str(it && it.sid, 60), nb = BELTS.includes(it && it.belt) ? it.belt : ''; if (!sid) continue;
        const r = await one(env, 'SELECT data FROM students WHERE id = ?', sid); if (!r) continue; const d = J(r.data, {}), prev = d.belt || '';
        if (prev === nb || (b.onlyEmpty && prev) || (it.ifBelt != null && prev !== it.ifBelt)) continue; d.belt = nb; n++;
        stmts.push(q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(d), upd, sid));
        if (!b.quiet) stmts.push(q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), sid, '', upd, '띠: ' + (prev || '없음') + ' → ' + (nb || '없음') + (it.why ? ' (' + str(it.why, 40) + ')' : ''), str(b.who, 20) || '업무 앱')); }
      for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
      return json({ ok: true, n });
    }
    if (path === '/sync/student-fill') { // 등록 서류를 원생과 연결하면 원생 정보의 빈 칸만 채움 (2026-11-14) — 이미 있는 값은 안 바꿈
      const r = await one(env, 'SELECT data FROM students WHERE id = ?', str(b.sid, 60)); if (!r) return json({ ok: false, error: '원생을 찾지 못했어요' });
      const d = J(r.data, {}), f = cleanStudent({ ...d, ...(b.fill || {}) }), got = [];
      const lab = { belt: '띠', gender: '성별', bday: '생년월일', addr: '주소', inst: '학교·유치원', cls: '반', sno: '번호', phone: '연락처' };
      for (const k of Object.keys(lab)) if (!d[k] && f[k]) { d[k] = f[k]; got.push(lab[k]); }
      if (got.includes('생년월일')) { d.lunar = f.lunar; d.birth = +d.bday.slice(0, 4); }
      if (!got.length) return json({ ok: true, got });
      const upd = Date.now();
      await env.DB.batch([q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(d), upd, str(b.sid, 60)), q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), str(b.sid, 60), '', upd, '등록 서류에서 채움: ' + got.join(', '), str(b.who, 20) || '업무 앱')]);
      return json({ ok: true, got });
    }
    if (path === '/sync/bday-set') { // 학부모 앱 '정보 확인'에서 생일을 직접 고침 (2026-11-19 사용자 요청) — 이름으로 찾음(퇴관 빼고), 출생연도도 같이
      const name = str(b.name, 30).replace(/\s+/g, ''), bd = String(b.bday || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(bd)) return json({ ok: false, error: '생일을 다시 골라 주세요' });
      const rows = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, d: J(r.data, {}) })).filter(x => String(x.d.name || '').replace(/\s+/g, '') === name && x.d.status !== '퇴관');
      if (rows.length !== 1) return json({ ok: false, error: '도장에 알려 주세요 (원생 정보를 찾지 못했어요)' });
      const x = rows[0], old = (x.d.bday || '') + (x.d.lunar ? ' (음력)' : ''); x.d.bday = bd; x.d.lunar = !!b.lunar; x.d.birth = +bd.slice(0, 4);
      const upd = Date.now();
      await env.DB.batch([q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(x.d), upd, x.id), q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), x.id, '', upd, '생일: ' + (old || '없음') + ' → ' + bd + (b.lunar ? ' (음력)' : ''), str(b.who, 40) || '학부모 앱')]);
      return json({ ok: true, bday: bd, lunar: !!b.lunar });
    }
    if (path === '/sync/fam-set') { // 업무 앱: 형제·자매 묶기/풀기 {sids, famId}
      const ids = (Array.isArray(b.sids) ? b.sids : []).slice(0, 10).map(x => str(x, 60)), fam = str(b.famId, 40), now = Date.now(), st = [];
      for (const id of ids) {
        const r = await one(env, 'SELECT data FROM students WHERE id = ?', id); if (!r) continue;
        const d = J(r.data, {}); if ((d.famId || '') === fam) continue; d.famId = fam;
        st.push(q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(d), now, id));
        st.push(q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), id, '', now, fam ? '형제·자매 묶음' : '형제·자매 묶음 풀기', str(b.who, 20) || '업무 앱'));
      }
      if (st.length) await env.DB.batch(st);
      return json({ ok: true });
    }
    if (path === '/sync/staff-gone') { // 업무 앱에서 직원을 지우면 출석부 로그인도 끝
      const tid = 'm:' + str(b.mid, 40);
      await env.DB.batch([q(env, 'DELETE FROM sessions WHERE tid = ?', tid), q(env, 'DELETE FROM teachers WHERE id = ?', tid)]);
      return json({ ok: true });
    }
    if (path === '/sync/absence-clear') { // 업무 앱 픽업표에서 결석을 취소하면, 픽업표가 넣은 결석 예정만 지움 (2026-11-13)
      const st = (await all(env, 'SELECT id, data FROM students')).map(r => ({ id: r.id, ...J(r.data, {}) }));
      const out = [];
      for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 10)) {
        const s = st.find(x => x.name === str(it.name, 20).replace(/\s+/g, '')); if (!s || !isDay(it.date)) continue;
        const r = await run(env, "DELETE FROM absences WHERE sid = ? AND date = ? AND why = '픽업표 결석'", s.id, it.date);
        if (r && r.meta && r.meta.changes) out.push(s.name);
      }
      return json({ ok: true, removed: out });
    }
    return json({ ok: false, error: 'not found' }, 404);
  }

  if (!path.startsWith('/api/')) return json({ ok: true, app: '해랑 출석부' });

  // ═════════ 로그인 전 ═════════
  if (path === '/api/teachers') { // 업무 앱 직원 (공용 계정 빼고). 업무 앱에 못 닿으면 예전 출석부 사범님
    const r = await noticeCall(env, '/sync/staff-members', {});
    if (r.ok && Array.isArray(r.members)) return json({ ok: true, teachers: r.members.filter(m => !m.shared).map(m => ({ id: 'm:' + m.id, name: m.name })), needSetup: false, team: true });
    const t = await all(env, 'SELECT id, name FROM teachers ORDER BY created');
    return json({ ok: true, teachers: t, needSetup: !t.length });
  }
  if (path === '/api/setup') { // 처음 한 번: 관장님 비밀번호 + 첫 사범님
    if ((await one(env, 'SELECT COUNT(*) AS n FROM teachers')).n) return json({ ok: false, error: '이미 설정되어 있습니다' });
    const e = await checkAdmin(env, ip, b.password); if (e) return e;
    const r = await addTeacher(env, b.name, b.pin); if (!r.ok) return json(r);
    return json({ ok: true, ...(await newSession(env, r.id)), name: r.name });
  }
  if (path === '/api/sso') { // 업무 앱에서 열면 자동 로그인 (2026-11-14): 업무 앱 로그인 확인 (도장 공용은 안 됨 — PIN 로그인과 같게)
    const r = await noticeCall(env, '/sync/staff-tok', { ttok: str(b.ttok, 64) });
    if (!r.ok || r.shared) return json({ ok: false });
    const tid = 'm:' + str(r.id, 40);
    await run(env, 'INSERT INTO teachers (id, name, salt, pin, created, boss) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, boss = excluded.boss', tid, str(r.name, 20), rid(8), rid(16), Date.now(), r.boss ? 1 : 0);
    return json({ ok: true, ...(await newSession(env, tid)), name: r.name });
  }
  if (path === '/api/login') {
    const lu = await lockUntil(env, ip);
    if (lu) return json({ ok: false, error: lockText(lu) }, 429);
    const tid = str(b.tid, 60);
    if (tid.startsWith('m:')) { // 업무 앱 PIN으로
      const r = await noticeCall(env, '/sync/staff-pin', { mid: tid.slice(2), pin: str(b.pin, 12) });
      if (!r.ok && /연결/.test(r.error || '')) return json({ ok: false, error: r.error }, 503);
      if (r.mustPin) return json({ ok: false, error: r.error }, 403); // 처음 받은 PIN이면 업무 앱에서 먼저 바꾸기 (2026-11-16)
      if (!r.ok || r.shared) return json({ ok: false, error: failText('PIN이 맞지 않아요', await failAdd(env, ip)) }, 401);
      await failClear(env, ip);
      await run(env, 'INSERT INTO teachers (id, name, salt, pin, created, boss) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, boss = excluded.boss', tid, str(r.name, 20), rid(8), rid(16), Date.now(), r.boss ? 1 : 0);
      return json({ ok: true, ...(await newSession(env, tid)), name: r.name });
    }
    const t = await one(env, 'SELECT * FROM teachers WHERE id = ?', tid);
    if (!t || !(await sameText(await pinHash(t.salt, b.pin), t.pin))) return json({ ok: false, error: failText('PIN이 맞지 않아요', await failAdd(env, ip)) }, 401);
    await failClear(env, ip);
    return json({ ok: true, ...(await newSession(env, t.id)), name: t.name });
  }

  // ═════════ 관장님 비밀번호가 필요한 일 ═════════
  if (path.startsWith('/api/admin/')) { // 로그인한 사범님(PIN)이면 됨. 관장님 비밀번호로도 가능
    const am = await auth(env, b.tok); // 백업 불러오기·초기화 등은 관리자만 (업무 앱 관리자로 로그인했거나 관리자 비밀번호) 2026-11-13
    if (!am || !am.boss) { const e = await checkAdmin(env, ip, b.password); if (e) return e; }
    if (path === '/api/admin/check') return json({ ok: true });
    if (/^\/api\/admin\/teacher-/.test(path)) return json({ ok: false, error: '사범님 추가·PIN·삭제는 업무 앱 → 설정 → 직원 관리에서 해요' }); // 2026-11-13
    if (path === '/api/admin/teacher-add') return json(await addTeacher(env, b.name, b.pin));
    if (path === '/api/admin/teacher-pin') {
      const pin = String(b.pin || '');
      if (!/^\d{4,6}$/.test(pin)) return json({ ok: false, error: 'PIN은 숫자 4~6자리로 정해 주세요' });
      const salt = rid(8);
      await run(env, 'UPDATE teachers SET salt = ?, pin = ? WHERE id = ?', salt, await pinHash(salt, pin), str(b.tid, 40));
      await run(env, 'DELETE FROM sessions WHERE tid = ?', str(b.tid, 40));
      return json({ ok: true });
    }
    if (path === '/api/admin/teacher-del') {
      await run(env, 'DELETE FROM teachers WHERE id = ?', str(b.tid, 40));
      await run(env, 'DELETE FROM sessions WHERE tid = ?', str(b.tid, 40));
      return json({ ok: true });
    }
    if (path === '/api/admin/wipe') { // 출석부 초기화 (사범님 PIN은 그대로)
      await env.DB.batch(['students', 'att', 'absences', 'trials', 'history', 'closed'].map(t => env.DB.prepare('DELETE FROM ' + t)));
      return json({ ok: true });
    }
    if (path === '/api/admin/import') return json(await importChunk(env, b));
    return json({ ok: false, error: 'not found' }, 404);
  }

  // ═════════ 사범님 로그인 후 ═════════
  const me = await auth(env, b.tok);
  if (!me) return json({ ok: false, error: '다시 로그인해 주세요', relogin: true }, 401);
  const who = me.name;

  if (path === '/api/logout') { await run(env, 'DELETE FROM sessions WHERE tok = ?', str(b.tok, 64)); return json({ ok: true }); }
  if (path === '/api/pin-change') {
    if (String(me.id).startsWith('m:')) return json({ ok: false, error: 'PIN은 업무 앱 → 설정에서 바꿔요 (출석부도 같은 PIN을 써요)' });
    const t = await one(env, 'SELECT * FROM teachers WHERE id = ?', me.id);
    if (!(await sameText(await pinHash(t.salt, b.old), t.pin))) return json({ ok: false, error: '지금 PIN이 맞지 않습니다' });
    if (!/^\d{4,6}$/.test(String(b.pin || ''))) return json({ ok: false, error: '새 PIN은 숫자 4~6자리로 정해 주세요' });
    const salt = rid(8);
    await run(env, 'UPDATE teachers SET salt = ?, pin = ? WHERE id = ?', salt, await pinHash(salt, String(b.pin)), me.id);
    return json({ ok: true });
  }

  if (path === '/api/boot') {
    const [students, absences, trials, closed, th, teachers] = await Promise.all([
      all(env, 'SELECT id, data FROM students'),
      all(env, 'SELECT sid, date, why FROM absences WHERE date >= ?', addDays(kstDay(), -100)),
      all(env, 'SELECT id, data FROM trials'),
      all(env, 'SELECT day, why FROM closed'),
      all(env, "SELECT id, sid, tid, at, text, who FROM history WHERE tid <> '' ORDER BY at DESC LIMIT 500"),
      all(env, 'SELECT id, name FROM teachers ORDER BY created'),
    ]);
    const kOff = await one(env, "SELECT v FROM kv WHERE k = 'kioskOff'");
    return json({ ok: true, me: { id: me.id, name: me.name, boss: me.boss }, teachers, kioskOff: !!(kOff && kOff.v === '1'),
      students: students.map(r => ({ id: r.id, ...J(r.data, {}) })).filter(x => me.boss || x.status !== '퇴관'), // 퇴관 원생은 관리자만 (2026-11-13)
      trials: trials.map(r => ({ id: r.id, ...J(r.data, {}) })),
      absences, closed, trialHistory: th });
  }

  if (path === '/api/att') {
    let rows;
    if (b.year && !me.boss) return json({ ok: false, error: '1년 전체 출결은 관리자만 받을 수 있어요' }, 403); // 2026-11-13 사용자 결정
    if (/^\d{4}$/.test(String(b.year || ''))) rows = await all(env, 'SELECT day, sid, r, p, w, mk, who, at, tin FROM att WHERE day LIKE ?', b.year + '-%');
    else if (/^\d{4}-\d{2}$/.test(String(b.ym || ''))) rows = await all(env, 'SELECT day, sid, r, p, w, mk, who, at, tin FROM att WHERE day LIKE ?', b.ym + '-%');
    else if (isDay(b.day)) rows = await all(env, 'SELECT day, sid, r, p, w, mk, who, at, tin FROM att WHERE day = ?', b.day);
    else return json({ ok: false, error: '기간을 확인해 주세요' });
    const ym = b.ym || (b.day ? b.day.slice(0, 7) : null);
    const ab = ym ? await all(env, 'SELECT sid, date, why FROM absences WHERE date LIKE ?', ym + '-%') : await all(env, 'SELECT sid, date, why FROM absences WHERE date LIKE ?', b.year + '-%');
    const quiet = {}; for (const r of await all(env, 'SELECT k, v FROM kv WHERE k LIKE ?', 'quiet:' + (ym || b.year) + '%')) quiet[r.k.slice(6)] = J(r.v, []); // 오늘만 등원 알림 안 보냄
    const cneed = {}; for (const r of await all(env, 'SELECT k, v FROM kv WHERE k LIKE ?', 'cneed:' + (ym || b.year) + '%')) cneed[r.k.slice(6)] = J(r.v, {}); // 연락 필요 (2026-11-13)
    return json({ ok: true, rows, absences: ab, quiet, cneed });
  }

  if (path === '/api/att-set') { // 여러 명 한 번에: r 'o' 출석 / 'x' 결석 / '' 미확인, del 이면 줄 지움(보강 취소 등)
    if (!isDay(b.day)) return json({ ok: false, error: '날짜를 확인해 주세요' });
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 200);
    const now = Date.now(), st = [];
    for (const it of items) {
      const sid = str(it.sid, 60); if (!sid) continue;
      if (it.del) { // 태블릿 기록이 있으면 줄은 남기고 출결만 비움
        st.push(q(env, "DELETE FROM att WHERE day = ? AND sid = ? AND (tin IS NULL OR tin = '')", b.day, sid));
        st.push(q(env, "UPDATE att SET r = '', p = '', w = '', who = ?, at = ? WHERE day = ? AND sid = ?", who, now, b.day, sid));
        continue; }
      const r = ['o', 'x', ''].includes(it.r) ? it.r : '';
      st.push(q(env, 'INSERT INTO att (day, sid, r, p, w, mk, who, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, sid) DO UPDATE SET r = excluded.r, p = excluded.p, w = excluded.w, mk = MAX(att.mk, excluded.mk), who = excluded.who, at = excluded.at',
        b.day, sid, r, r === 'o' ? cleanP(it.p) : '', r === 'x' ? str(it.w, 40) : '', it.mk ? 1 : 0, who, now));
    }
    if (st.length) await env.DB.batch(st);
    await cneedDrop(env, b.day, items.filter(it => !it.del && (it.r === 'o' || it.r === 'x')).map(it => str(it.sid, 60))); // 출·결을 넣으면 '연락 필요'는 끝 (2026-11-13)
    return json({ ok: true, rows: await all(env, 'SELECT day, sid, r, p, w, mk, who, at, tin FROM att WHERE day = ?', b.day), cneed: await cneedGet(env, b.day) });
  }

  // 🎒 점퍼·가방 정리 · 🥋 도복 접어 넣기 — 사범님이 출석부에서 체크하면 제자 앱 수련 로그에 들어감 (2026-11-29 사용자, 기록은 알림 서버)
  if (path === '/api/kday') return json(isDay(b.day) ? await noticeCall(env, '/sync/kday-get', { day: b.day, names: (Array.isArray(b.names) ? b.names : []).slice(0, 300) }) : { ok: false, error: '날짜를 확인해 주세요' });
  if (path === '/api/kday-set') return json(isDay(b.day) ? await noticeCall(env, '/sync/kday-set', { day: b.day, name: str(b.name, 40), k: b.k, on: !!b.on, who }) : { ok: false, error: '날짜를 확인해 주세요' });
  if (path === '/api/student-save') return json(await saveStudentRow(env, b, who));
  // 중요사항 저장 (그 제자의 notes만 바꿈, 2026-11-13)
  if (path === '/api/student-notes') {
    const r = await one(env, 'SELECT data FROM students WHERE id = ?', str(b.id, 60));
    if (!r) return json({ ok: false, error: '원생을 찾지 못했어요' });
    const d = J(r.data, {}), before = (d.notes || []).length; d.notes = cleanNotes((Array.isArray(b.notes) ? b.notes : []).map(n => ({ ...n, who: n.who || who }))); const upd = Date.now();
    const st = [q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(d), upd, str(b.id, 60))];
    if (b.log) st.push(q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), str(b.id, 60), '', upd, '중요사항 ' + str(b.log, 120), who));
    await env.DB.batch(st);
    return json({ ok: true, upd, notes: d.notes, before });
  }
  // 태블릿 출결을 잠깐 안 쓸 때: 출석부에서 '등원 알림 보낼까요?' 창과 '태블릿 안 누름' 표시를 끔 (kv 'kioskOff', 2026-11-13)
  if (path === '/api/kiosk-off') {
    if (!me.boss) return json({ ok: false, error: '태블릿 출결 켜기·끄기는 관리자만 할 수 있어요' }, 403); // 2026-11-13 사용자 결정
    await run(env, "INSERT INTO kv (k, v) VALUES ('kioskOff', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", b.on ? '1' : '0');
    return json({ ok: true, kioskOff: !!b.on });
  }
  // '연락 필요' (2026-11-13): 오늘 출석에서 누르면 업무 앱 대시보드에 긴급 카드 + 직원 알림. 그 제자를 출석·결석으로 넣으면 사라짐 (kv 'cneed:날짜' = {sid: {at, who, why}})
  if (path === '/api/cneed') {
    if (!isDay(b.day)) return json({ ok: false, error: '날짜를 확인해 주세요' });
    const sid = str(b.sid, 60), k = 'cneed:' + b.day, cur = await cneedGet(env, b.day); if (!sid) return json({ ok: false, error: '제자를 확인해 주세요' });
    if (b.on === false) delete cur[sid]; else cur[sid] = { at: Date.now(), who, why: str(b.why, 60) };
    await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(cur));
    let pushed = null; if (b.on !== false) { const r2 = await noticeCall(env, '/sync/cneed-ping', {}); pushed = !!(r2 && r2.ok); } // 누르자마자 직원 알림 (예전엔 5분 크론만 — 2026-11-16)
    return json({ ok: true, day: b.day, cneed: cur, pushed });
  }
  // '오늘만 안 보내기': 그날 그 제자는 '태블릿 안 누름' 표시를 하지 않음 (kv 'quiet:날짜' = [sid], 2026-11-13)
  if (path === '/api/quiet') {
    if (!isDay(b.day)) return json({ ok: false, error: '날짜를 확인해 주세요' });
    const k = 'quiet:' + b.day, cur = new Set(J((await one(env, 'SELECT v FROM kv WHERE k = ?', k) || {}).v, []));
    for (const id of (Array.isArray(b.sids) ? b.sids : []).slice(0, 200)) { const s = str(id, 60); if (b.on === false) cur.delete(s); else cur.add(s); }
    await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify([...cur]));
    return json({ ok: true, day: b.day, sids: [...cur] });
  }
  // '알림은 안 보내도 돼요' → 그 제자만 noAsk 켜기 (다른 칸은 건드리지 않음, 2026-11-13)
  if (path === '/api/student-noask') {
    const r = await one(env, 'SELECT data FROM students WHERE id = ?', str(b.id, 60));
    if (!r) return json({ ok: false, error: '원생을 찾지 못했어요' });
    const d = J(r.data, {}); d.noAsk = !!b.v; const upd = Date.now();
    await env.DB.batch([q(env, 'UPDATE students SET data = ?, upd = ? WHERE id = ?', JSON.stringify(d), upd, str(b.id, 60)),
      q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), str(b.id, 60), '', upd, b.v ? '등원 알림 묻지 않기 켬' : '등원 알림 묻지 않기 끔', who)]);
    return json({ ok: true, upd });
  }
  if (path === '/api/dl-check') return json(await dlCheck(env, b.pin, 'att:' + me.id));
  if (path === '/api/checkin-notify') { // 태블릿을 안 누른 제자 출석 + '등원 알림 보내기' → 학부모 앱에 등원으로 기록하고 알림
    const st = await one(env, 'SELECT data FROM students WHERE id = ?', str(b.sid, 60)); if (!st) return json({ ok: false, error: '원생을 찾지 못했어요' });
    if (!env.NOTICE || !env.SYNC_KEY) return json({ ok: false, error: '학부모 알림 앱이 연결되지 않았어요' });
    try { const r = await env.NOTICE.fetch('https://notice/sync/teacher-checkin', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': env.SYNC_KEY }, body: JSON.stringify({ name: J(st.data, {}).name, act: b.act === 'out' ? 'out' : 'in', force: !!b.force }) }); return json(await r.json()); }
    catch (_) { return json({ ok: false, error: '학부모 알림 앱에 연결하지 못했어요' }); }
  }
  if (path === '/api/today-att') { // '등·하원' 탭 (2026-11-16): 학부모 앱 등원·하원 시각
    if (!env.NOTICE || !env.SYNC_KEY) return json({ ok: false, error: '학부모 알림 앱이 연결되지 않았어요' });
    try { const r = await env.NOTICE.fetch('https://notice/sync/today-att', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': env.SYNC_KEY }, body: '{}' }); return json(await r.json()); }
    catch (_) { return json({ ok: false, error: '학부모 알림 앱에 연결하지 못했어요' }); }
  }
  if (path === '/api/student-delete') { // 원생 삭제는 관리자만 (2026-11-14 사용자 결정) — 학부모 앱·태블릿 쪽도 같이 지움
    if (!me.boss) return json({ ok: false, error: '원생 삭제는 관리자만 할 수 있어요' }, 403);
    return json(await studentDelete(env, str(b.id, 60), false));
  }
  if (path === '/api/history') return json({ ok: true, items: await all(env, 'SELECT id, sid, tid, at, text, who FROM history WHERE sid = ? ORDER BY at DESC LIMIT 200', str(b.sid, 60)) });

  if (path === '/api/absence-set') { // 미리 연락 온 결석
    const st = [];
    for (const a of (Array.isArray(b.add) ? b.add : []).slice(0, 100)) if (a.sid && isDay(a.date)) st.push(q(env, 'INSERT INTO absences (sid, date, why) VALUES (?, ?, ?) ON CONFLICT(sid, date) DO UPDATE SET why = excluded.why', str(a.sid, 60), a.date, str(a.why, 40)));
    for (const a of (Array.isArray(b.remove) ? b.remove : []).slice(0, 100)) if (a.sid && isDay(a.date)) st.push(q(env, 'DELETE FROM absences WHERE sid = ? AND date = ?', str(a.sid, 60), a.date));
    if (st.length) await env.DB.batch(st);
    return json({ ok: true });
  }

  if (path === '/api/trial-save') {
    const t = b.trial || {};
    const d = { name: str(t.name, 20).trim(), date: isDay(t.date) ? t.date : '', per: cleanP(t.per), birth: str(t.birth, 4), guardian: str(t.guardian, 10), phone: str(t.phone, 20).replace(/[^0-9]/g, ''), inst: str(t.inst, 20), memo: str(t.memo, 500), status: ['예정', '등록', '등록 안 함', '미확인'].includes(t.status) ? t.status : '예정', studentId: str(t.studentId, 60) };
    if (!d.name || !d.date) return json({ ok: false, error: '이름과 날짜를 적어 주세요' });
    const id = str(t.id, 60) || rid(16);
    const st = [q(env, 'INSERT INTO trials (id, data, upd) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, upd = excluded.upd', id, JSON.stringify(d), Date.now())];
    for (const x of (Array.isArray(b.history) ? b.history : []).slice(0, 10)) st.push(q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), d.studentId, id, Date.now(), str(x, 200), who));
    await env.DB.batch(st);
    return json({ ok: true, id });
  }
  if (path === '/api/trial-delete') { await env.DB.batch([q(env, 'DELETE FROM trials WHERE id = ?', str(b.id, 60)), q(env, "DELETE FROM history WHERE tid = ? AND sid = ''", str(b.id, 60))]); return json({ ok: true }); }

  if (path === '/api/closed-set') {
    if (!isDay(b.day)) return json({ ok: false, error: '날짜를 확인해 주세요' });
    if (b.on) await run(env, 'INSERT INTO closed (day, why) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET why = excluded.why', b.day, str(b.why, 40));
    else await run(env, 'DELETE FROM closed WHERE day = ?', b.day);
    return json({ ok: true });
  }

  if (path === '/api/notify-parent') { // 사범님이 누를 때만: 그 아이 보호자 앱으로 출석 알림
    const s = await one(env, 'SELECT data FROM students WHERE id = ?', str(b.sid, 60));
    if (!s) return json({ ok: false, error: '원생을 찾지 못했습니다' });
    const name = J(s.data, {}).name, title = str(b.title, 100).trim(), body = str(b.body, 300).trim();
    if (!title) return json({ ok: false, error: '보낼 내용을 적어 주세요' });
    if (!env.NOTICE || !env.SYNC_KEY) return json({ ok: false, error: '학부모 알림 앱이 아직 연결되지 않았습니다 (출석부 서버 설정의 NOTICE 연결)' });
    try {
      const r = await env.NOTICE.fetch('https://notice/sync/notify', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': env.SYNC_KEY }, body: JSON.stringify({ name, title, body }) });
      const j = await r.json();
      if (j.ok) await run(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), str(b.sid, 60), '', Date.now(), '학부모님께 출석 보냄: ' + title, who);
      return json(j);
    } catch (e) { return json({ ok: false, error: '학부모 알림 앱에 연결하지 못했습니다' }); }
  }

  if (path === '/api/export') { // 백업 파일 (예전 출석부와 같은 모양) — 내려받기 비밀번호 필요
    if (!me.boss) return json({ ok: false, error: '백업 파일은 관리자만 받을 수 있어요' }, 403); // 2026-11-13 사용자 결정
    const dl = await dlCheck(env, b.dlpin, 'att:' + me.id); if (!dl.ok) return json(dl);
    return json({ ok: true, backup: await exportAll(env) });
  }

  return json({ ok: false, error: 'not found' }, 404);
}

// 백업 파일 불러오기: 화면이 조각(part)으로 나눠 보냄 — 무료 요금제 계산 한도 때문
async function importChunk(env, b) {
  const part = b.part, d = b.data || {}, st = [];
  if (part === 'students') {
    for (const [id, s] of Object.entries(d)) st.push(q(env, 'INSERT INTO students (id, data, upd) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, upd = excluded.upd', str(id, 60), JSON.stringify(cleanStudent(s)), Date.now()));
  } else if (part === 'att') { // [[day, sid, r, p, w, mk], ...]
    for (const a of (Array.isArray(d) ? d : [])) {
      if (!isDay(a[0]) || !a[1]) continue;
      const r = ['o', 'x'].includes(a[2]) ? a[2] : '';
      st.push(q(env, "INSERT INTO att (day, sid, r, p, w, mk, who, at) VALUES (?, ?, ?, ?, ?, ?, '예전 출석부', 0) ON CONFLICT(day, sid) DO UPDATE SET r = excluded.r, p = excluded.p, w = excluded.w, mk = excluded.mk",
        a[0], str(a[1], 60), r, cleanP(a[3]), str(a[4], 40), a[5] ? 1 : 0));
    }
  } else if (part === 'absences') {
    for (const a of (Array.isArray(d) ? d : [])) if (a.sid && isDay(a.date)) st.push(q(env, 'INSERT INTO absences (sid, date, why) VALUES (?, ?, ?) ON CONFLICT(sid, date) DO UPDATE SET why = excluded.why', str(a.sid, 60), a.date, str(a.why, 40)));
  } else if (part === 'trials') {
    for (const [id, t] of Object.entries(d)) st.push(q(env, 'INSERT INTO trials (id, data, upd) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data', str(id, 60), JSON.stringify(t || {}), Date.now()));
  } else if (part === 'history') {
    for (const [id, h] of Object.entries(d)) st.push(q(env, 'INSERT OR REPLACE INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', str(id, 60), str(h.sid, 60), str(h.tid, 60), Date.parse(h.at) || 0, str(h.text, 200), str(h.who, 20)));
  } else if (part === 'closed') {
    for (const [day, why] of Object.entries(d)) if (isDay(day)) st.push(q(env, 'INSERT OR REPLACE INTO closed (day, why) VALUES (?, ?)', day, str(typeof why === 'string' ? why : (why && why.why) || '', 40)));
  } else return { ok: false, error: 'part' };
  if (st.length > 400) return { ok: false, error: '한 번에 너무 많습니다' };
  if (st.length) await env.DB.batch(st);
  return { ok: true, n: st.length };
}

// 내려받기 비밀번호 확인 (5번마다 잠금, 1분·2분·3분…)
// 업무 앱 직원·PIN은 알림 서버를 거쳐 업무 서버에서 확인 (출석부에는 업무 서버 연결이 없음) — 2026-11-13 사용자 결정: 사범님 PIN은 업무 앱에서만
// 원생 삭제 (2026-11-14 사용자 결정: 한쪽에서 지우면 다 같이, 관리자만): 출석부 기록 + 학부모 앱·태블릿(이름이 같은 다른 원생이 있으면 알림 쪽은 건드리지 않음)
async function studentDelete(env, sid, dry) {
  const r = sid ? await one(env, 'SELECT data FROM students WHERE id = ?', sid) : null; if (!r) return { ok: false, error: '원생을 찾지 못했어요' };
  const name = String(J(r.data, {}).name || ''), same = (await all(env, 'SELECT data FROM students WHERE id <> ?', sid)).some(x => J(x.data, {}).name === name);
  const cnt = async t => ((await one(env, 'SELECT COUNT(*) AS n FROM ' + t + ' WHERE sid = ?', sid)) || {}).n || 0;
  const att = { att: await cnt('att'), absences: await cnt('absences'), history: await cnt('history') };
  const notice = same ? { ok: true, skip: true } : await noticeCall(env, '/sync/kid-remove', { name, dry });
  if (!dry) await env.DB.batch(['students WHERE id', 'att WHERE sid', 'absences WHERE sid', 'history WHERE sid'].map(t => q(env, 'DELETE FROM ' + t + ' = ?', sid)));
  return { ok: true, name, same, att, notice };
}
async function noticeCall(env, path, body) {
  if (!env.NOTICE || !env.SYNC_KEY) return { ok: false, error: '업무 앱에 연결되지 않았어요' };
  try { return await (await env.NOTICE.fetch('https://notice' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Key': env.SYNC_KEY }, body: JSON.stringify(body) })).json(); }
  catch (_) { return { ok: false, error: '업무 앱에 연결하지 못했어요' }; }
}
// 내려받기(명단·출결·백업 파일)는 관리자 비밀번호 (알림 앱 관리자 비밀번호 = 장부 기기 등록과 같은 것) — 2026-11-13 사용자 결정
async function dlCheck(env, pin, key) {
  const k = 'dl:' + key, lu = await lockUntil(env, k);
  if (lu) return { ok: false, error: lockText(lu) };
  let ok = false, reached = false;
  if (env.NOTICE) { try { const r = await (await env.NOTICE.fetch('https://notice/ledger/admin-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: String(pin || '').slice(0, 100) }) })).json(); reached = !r.error; ok = !!r.ok; } catch (_) {} }
  if (!reached) ok = !!(env.ADMIN_PASSWORD && await sameText(String(pin || ''), env.ADMIN_PASSWORD)); // 알림 서버에 못 닿으면 출석부 관리자 비밀번호로
  if (!ok) return { ok: false, error: failText('관리자 비밀번호가 맞지 않아요', await failAdd(env, k)) };
  await failClear(env, k);
  return { ok: true };
}
async function dlCheckOld(env, pin, key) { // 예전 '내려받기 비밀번호' (안 씀, 기록용)
  const r = await one(env, "SELECT v FROM kv WHERE k = 'dlpin'"); if (!r) return { ok: false, notSet: true, error: '아직 내려받기 비밀번호가 없어요. 이사범님이 업무 앱 설정에서 먼저 정해 주세요' };
  const k = 'dl:' + key, lu = await lockUntil(env, k);
  if (lu) return { ok: false, error: lockText(lu) };
  const d = J(r.v, {});
  if (!(await sameText(await pinHash(d.salt, String(pin || '')), d.h))) return { ok: false, error: failText('내려받기 비밀번호가 맞지 않아요', await failAdd(env, k)) };
  await failClear(env, k);
  return { ok: true };
}

async function saveStudentRow(env, b, who) {
  const s = cleanStudent(b.student || {});
  if (s.bday) s.birth = +s.bday.slice(0, 4); // 생년월일이 있으면 출생연도는 거기서 (2026-11-14)
  if (!s.name) return { ok: false, error: '이름을 적어 주세요' };
  const id = str(b.student && b.student.id, 60) || crypto.randomUUID(), upd = Date.now();
  // 동명이인 막기 (2026-11-14 사용자 결정): 학부모 앱·태블릿·행사·픽업이 이름으로 찾아서, 같은 이름이면 다른 가정에 알림이 감 → 새로 넣거나 이름을 바꿀 때 같은 이름(퇴관 포함)이 있으면 저장 안 함
  const nm = x => String(x || '').replace(/\s+/g, ''), cur = await one(env, 'SELECT data FROM students WHERE id = ?', id);
  if (!cur || nm(J(cur.data, {}).name) !== nm(s.name)) {
    const dup = (await all(env, 'SELECT id, data FROM students WHERE id <> ?', id)).map(r => J(r.data, {})).find(x => nm(x.name) === nm(s.name));
    if (dup) return { ok: false, dupName: true, error: '같은 이름(' + s.name + ') 제자가 이미 있어요' + (dup.status === '퇴관' ? ' (퇴관한 제자)' : '') + '. 이름 뒤에 구분 글자를 붙여 주세요 (예: ' + s.name + 'B)' };
  }
  if (cur) { const o = J(cur.data, {}); if (!(b.student && 'belt' in b.student)) s.belt = o.belt || ''; if (!(b.student && 'sb' in b.student)) s.sb = !!o.sb; } // 띠를 모르는 화면(출석부 원생 수정)에서 저장해도 띠는 그대로
  const st = [q(env, 'INSERT INTO students (id, data, upd) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, upd = excluded.upd', id, JSON.stringify(s), upd)];
  for (const t of (Array.isArray(b.history) ? b.history : []).slice(0, 20)) st.push(q(env, 'INSERT INTO history (id, sid, tid, at, text, who) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), id, str(b.tid, 60), upd, str(t, 200), who));
  await env.DB.batch(st);
  return { ok: true, id, upd };
}

const BELTS = ['흰띠', '노란줄띠', '노란띠', '초록줄띠', '초록띠', '초록검은띠', '보라띠', '보라검은띠', '파란띠', '파란검은띠', '주황띠', '주황검은띠', '분홍띠', '밤띠', '빨간띠', '1품', '2품', '3품', '4품', '5품', '6품'];
function addDaysA(d, n) { return new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10); }
function cleanStudent(s) {
  const DAYS = ['월', '화', '수', '목', '금', '토', '일'];
  const days = arr => (Array.isArray(arr) ? arr : []).filter(x => DAYS.includes(x)).sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b));
  const okDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : '');
  return {
    name: str(s.name, 20).trim(),
    birth: (+s.birth > 1900 && +s.birth < 2100) ? +s.birth : '',
    days: days(s.days),
    status: ['재원', '휴원', '퇴관'].includes(s.status) ? s.status : '재원',
    joined: okDay(s.joined),
    gender: ['남', '여'].includes(s.gender) ? s.gender : '',
    // 원생 정보 칸 (2026-11-14 사용자 결정: 이름·성별·생년월일·주소·학교·반·번호·연락처) — 등록 서류를 연결하면 빈 칸만 채움
    sb: !!s.sb, // 선범단 (2026-11-15: 📈 성장 측정지 없애면서 원생 정보로)
    belt: BELTS.includes(s.belt) ? s.belt : '', // 띠 (2026-11-15 사용자 결정: 띠는 원생 정보 한 곳 — 계약서 신규=흰띠/경험 있음=그때 띠, 도장이 고침, 심사 합격하면 바로 올라감)
    bday: okDay(s.bday), lunar: !!s.lunar, addr: str(s.addr, 80).trim(), cls: str(s.cls, 10).trim(), sno: str(s.sno, 3).replace(/\D/g, ''),
    memo: str(s.memo, 500),
    no: str(s.no, 4).replace(/\D/g, ''),
    guardian: str(s.guardian, 10),
    phone: str(s.phone, 20).replace(/[^0-9]/g, ''),
    phone2: str(s.phone2, 20).replace(/[^0-9]/g, ''), // 다른 보호자 연락처 (학부모 앱 가입 확인용, 2026-11-13)
    guardian2: str(s.guardian2, 10), // 연락처2가 누구 번호인지 (2026-11-16 사용자: 번호가 누구 것인지 안 나옴)
    phx: (Array.isArray(s.phx) ? s.phx : []).map(x => ({ r: str(x && x.r, 10), v: str(x && x.v, 20).replace(/[^0-9]/g, '') })).filter(x => x.v).slice(0, 6), // 다른 가족 번호 (할머니·고모 등 여러 분, 2026-11-16)
    famId: str(s.famId, 40), // 형제·자매 묶음 (업무 앱에서 묶음, 2026-11-13)
    inst: str(s.inst, 20),
    leavePeriods: (Array.isArray(s.leavePeriods) ? s.leavePeriods : []).slice(0, 20).map(p => ({ start: okDay(p.start), end: okDay(p.end) })).filter(p => p.start || p.end),
    temporarySchedules: (Array.isArray(s.temporarySchedules) ? s.temporarySchedules : []).slice(0, 20).map(p => ({ start: okDay(p.start), end: okDay(p.end), days: days(p.days) })).filter(p => p.start),
    noInfo: !!s.noInfo, // 정보 입력이 필요 없는 제자 (2026-11-15 사용자 요청: 출석번호·학부모 연락처가 없어도 '없는 원생' 알림에서 빠짐)
    noAsk: !!s.noAsk, // 태블릿을 안 눌러도 '등원 알림 보낼까요?'를 묻지 않음 (보호자가 데려다주는 제자)
    notes: cleanNotes(s.notes), // 중요사항 (오늘 출석 이름 밑, 2026-11-13)
    // 회원 상태 바뀐 기록 (날짜·사유) — 업무 앱 원생 메뉴와 출석부가 같이 씀
    statusLog: (Array.isArray(s.statusLog) ? s.statusLog : []).slice(-40).map(p => ({ date: okDay(p.date), from: ['재원', '휴원', '퇴관', ''].includes(p.from) ? p.from : '', to: ['재원', '휴원', '퇴관'].includes(p.to) ? p.to : '재원', why: str(p.why, 100), who: str(p.who, 20), at: +p.at || 0 })),
  };
}

// 중요사항: always(지속) / temp(임시: once 그날만 · weekly 매주 그 요일, end까지)
function cleanNotes(a) {
  const okDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : '');
  return (Array.isArray(a) ? a : []).slice(0, 20).map(n => ({ id: str(n.id, 12) || rid(6), text: str(n.text, 120).trim(), type: n.type === 'temp' ? 'temp' : 'always',
    start: okDay(n.start), end: okDay(n.end), rep: n.rep === 'weekly' ? 'weekly' : 'once', alarm: !!n.alarm, who: str(n.who, 20), at: +n.at || Date.now() })).filter(n => n.text && (n.type === 'always' || n.start));
}
const dowOf = day => new Date(Date.parse(day + 'T00:00:00Z')).getUTCDay();
function noteOn(n, day) {
  if (n.type !== 'temp') return true;
  if (n.rep === 'weekly') return day >= n.start && (!n.end || day <= n.end) && dowOf(day) === dowOf(n.start);
  return day === n.start;
}
// 오늘 그 제자가 출석한 마지막 수업 시작 + 45분 ('HH:MM') — 보호자 하원·중요사항 알림이 같이 씀
async function alertAtFor(env, day, sid) {
  const a = await one(env, 'SELECT r, p, tin FROM att WHERE day = ? AND sid = ?', day, sid);
  if (!a || a.r !== 'o') return null;
  let ps = String(a.p || '').split('/').filter(Boolean);
  if (!ps.length && a.tin) { const [h, mi] = a.tin.split(':').map(Number); const pf = periodFor(h * 60 + mi); if (pf) ps = [pf]; }
  const starts = ps.map(p => (PERIODS.find(x => x[0] === p) || [])[1]).filter(x => x != null); if (!starts.length) return null;
  const t = Math.max(...starts) + 45;
  return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
}

function periodFor(min) { // 도착 시각 → 수업 시간부 (시작 1시간 전 ~ 시작 25분 뒤에 온 수업)
  for (const [k, start] of PERIODS) if (min >= start - 60 && min <= start + 25) return k;
  return '';
}

// ─────────── 로그인 ───────────
async function addTeacher(env, name, pin) {
  name = str(name, 12).trim(); pin = String(pin || '');
  if (!name) return { ok: false, error: '사범님 이름을 적어 주세요' };
  if (!/^\d{4,6}$/.test(pin)) return { ok: false, error: 'PIN은 숫자 4~6자리로 정해 주세요' };
  if (await one(env, 'SELECT id FROM teachers WHERE name = ?', name)) return { ok: false, error: '같은 이름이 이미 있습니다' };
  const id = rid(8), salt = rid(8);
  await run(env, 'INSERT INTO teachers (id, name, salt, pin, created) VALUES (?, ?, ?, ?, ?)', id, name, salt, await pinHash(salt, pin), Date.now());
  return { ok: true, id, name };
}
async function newSession(env, tid) {
  const tok = rid(24);
  await run(env, 'INSERT INTO sessions (tok, tid, created) VALUES (?, ?, ?)', tok, tid, Date.now());
  await run(env, 'DELETE FROM sessions WHERE created < ?', Date.now() - SESSION_DAYS * 86400e3);
  return { tok };
}
async function auth(env, tok) {
  if (!tok) return null;
  const s = await one(env, 'SELECT s.tid, s.created, t.name, t.boss FROM sessions s JOIN teachers t ON t.id = s.tid WHERE s.tok = ?', str(tok, 64));
  if (!s || s.created < Date.now() - SESSION_DAYS * 86400e3) return null;
  if (s.created < Date.now() - 86400e3) await run(env, 'UPDATE sessions SET created = ? WHERE tok = ?', Date.now(), str(tok, 64)); // 쓰는 동안은 로그인 계속 유지
  return { id: s.tid, name: s.name, boss: !!s.boss };
}
async function checkAdmin(env, ip, password) {
  const lu = await lockUntil(env, ip);
  if (lu) return json({ ok: false, error: lockText(lu) }, 429);
  if (!env.ADMIN_PASSWORD || !(await sameText(password || '', env.ADMIN_PASSWORD))) return json({ ok: false, error: failText('관리자 비밀번호가 맞지 않아요', await failAdd(env, ip)) }, 401);
  return null;
}
// ── 틀린 횟수 잠금 (비밀번호·PIN·초대번호 공통) ──
// 5번 틀릴 때마다 잠금: 1분 → 2분 → 3분 … (틀릴수록 길어짐). 맞히면 처음부터, 하루 동안 안 틀리면 처음부터.
const FAIL_STEP = 5;
// 연락 필요 (2026-11-13)
async function cneedGet(env, day) { return J((await one(env, 'SELECT v FROM kv WHERE k = ?', 'cneed:' + day) || {}).v, {}); }
async function cneedDrop(env, day, sids) {
  if (!sids.length || !isDay(day)) return; const cur = await cneedGet(env, day); let ch = false;
  for (const id of sids) if (cur[id]) { delete cur[id]; ch = true; }
  if (ch) await run(env, 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'cneed:' + day, JSON.stringify(cur));
}
async function cneedList(env, rows) { // 오늘까지 7일 안의 아직 끝나지 않은 '연락 필요' → [{sid, name, day, why, who, at}]
  const day = kstDay(), from = new Date(Date.parse(day) - 6 * 864e5).toISOString().slice(0, 10);
  const ks = (await all(env, "SELECT k, v FROM kv WHERE k >= ? AND k <= ?", 'cneed:' + from, 'cneed:' + day)).filter(r => Object.keys(J(r.v, {})).length);
  if (!ks.length) return []; // 없으면 원생 표를 읽지 않음 (자주 불러서)
  const names = new Map((rows || await all(env, 'SELECT id, data FROM students')).map(r => [r.id, J(r.data, {}).name || '']));
  const out = [];
  for (const r of ks) {
    const d = r.k.slice(6); for (const [sid, x] of Object.entries(J(r.v, {}))) if (names.get(sid)) out.push({ sid, name: names.get(sid), day: d, why: x.why || '', who: x.who || '', at: x.at || 0 });
  }
  return out.sort((a, b) => a.at - b.at);
}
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
async function pinHash(salt, pin) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc(salt + ':' + String(pin || ''))))); }
async function sameText(a, b) {
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', enc(String(v)))));
  const p = new Uint8Array(x), r = new Uint8Array(y);
  let d = 0; for (let i = 0; i < p.length; i++) d |= p[i] ^ r[i];
  return d === 0;
}

// ─────────── 도구 ───────────
function kstDay(d = new Date()) { return new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10); }
function addDays(day, n) { return new Date(Date.parse(day + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10); }
function enc(s) { return new TextEncoder().encode(s); }
function hex(b) { return [...b].map(x => x.toString(16).padStart(2, '0')).join(''); }
async function exportAll(env) { // 백업 파일 (예전 출석부와 같은 모양 — '백업 불러오기'로 다시 넣을 수 있음)
  const [students, att, absences, trials, history, closed] = await Promise.all([
    all(env, 'SELECT id, data FROM students'), all(env, 'SELECT day, sid, r, p, w, mk FROM att ORDER BY day'),
    all(env, 'SELECT sid, date, why FROM absences'), all(env, 'SELECT id, data FROM trials'),
    all(env, 'SELECT id, sid, tid, at, text, who FROM history'), all(env, 'SELECT day, why FROM closed'),
  ]);
  const out = { app: '해랑 출석부', exportedAt: new Date().toISOString(), att: {}, absences: {}, trials: {}, students: {}, history: {}, closed: {}, makeup: {} };
  for (const s of students) out.students[s.id] = J(s.data, {});
  for (const a of att) {
    const d = out.att[a.day] || (out.att[a.day] = { ym: a.day.slice(0, 7), r: {}, p: {}, w: {} });
    d.r[a.sid] = a.r; if (a.p) d.p[a.sid] = a.p; if (a.w) d.w[a.sid] = a.w;
    if (a.mk) (out.makeup[a.day] || (out.makeup[a.day] = [])).push(a.sid);
  }
  for (const a of absences) out.absences[a.sid + '_' + a.date] = { sid: a.sid, date: a.date, why: a.why, ym: a.date.slice(0, 7) };
  for (const t of trials) out.trials[t.id] = J(t.data, {});
  for (const h of history) out.history[h.id] = { sid: h.sid, tid: h.tid, at: new Date(h.at).toISOString(), text: h.text, who: h.who || '' };
  for (const c of closed) out.closed[c.day] = c.why || '';
  return out;
}
function json(o, status = 200) { return new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } }); }
function cors(r) {
  const h = new Headers(r.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(r.body, { status: r.status, headers: h });
}
