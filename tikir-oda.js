/* Tıkır Kule: oda sunucusu (Cloudflare Worker + Durable Objects).
 *
 *   • Benzersiz kullanıcı adı  (Registry nesnesi, kalıcı depolama)
 *   • "Arkadaşlarınla oyna" odaları: oda kur / açık odalar / oda no ile ara / şifreli oda / en çok 10 kişi
 *   • Aynı parkurda eşzamanlı yarış: oyuncuların konumları WebSocket ile yayınlanır (Room nesnesi)
 *
 * Uçlar (hepsi CORS açık):
 *   GET  /health
 *   GET  /ad?ad=AD&pid=PID                -> { ok, free, valid, why }
 *   POST /ad {pid,name,tok?}              -> { ok, name, tok }  | 409 { error:'taken' } | 400 { error:'invalid', why }
 *   GET  /odalar                          -> { rooms:[{id,host,n,max,lock,st,course}] }   (listede görünenler)
 *   GET  /oda/1234                        -> { ok, id, host, n, max, lock, st, course }   | 404
 *   POST /oda {pid,tok,pass?,max?,pub?,course?} -> { ok, id }
 *   GET  /ws/1234  (WebSocket)            -> ilk mesaj {t:'join',pid,tok,pass?}
 *   GET  /turn                            -> { ice:[...] }  sesli sohbet için STUN / TURN sunucuları
 *   WebSocket: {t:'sig',to,d} sesli sohbet sinyali (aynı odadaki oyuncuya aktarılır), {t:'vc',on} mikrofon durumu
 *   GET  /config                          -> oyun ayarları (parkur sayısı, uzunluklar, odada izinli parkurlar)   [herkese açık]
 *   POST /uyelik {pid,tok}                -> { ok, grant, exp, until }   yöneticinin verdiği ücretsiz yayın üyeliği var mı (oyun + yayın aktarması sorar)
 *   /admin/*  (Authorization: Bearer <yönetici şifresi>)   yönetim paneli: ping, config (GET/POST), kullanici?q=, uyelikler, uyelik, uyelik-sil, sifre
 *
 * Kurulum: bu depo Cloudflare'e bağlıdır (Workers Builds); wrangler.jsonc Durable Object sınıflarını ve göçü (migration) tanımlar.
 */
import { DurableObject } from 'cloudflare:workers';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type,authorization', 'access-control-max-age': '86400' };
const json = (o, st = 200, extra) => new Response(JSON.stringify(o), { status: st, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, CORS, extra) });

const DAY = 24 * 3600e3;
const NAME_TTL = 150 * DAY;          // bu kadar süre hiç görünmeyen adlar yeniden alınabilir
const MAX_PLAYERS = 10;
const COURSES = 100;

/* ---------- kullanıcı adı kuralları (istemcideki ile aynı) ---------- */
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{1,14}[\p{L}\p{N}]$/u;
const fold = s => String(s).normalize('NFKC').replace(/[İIıi]/g, 'i').toLowerCase().replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c').replace(/[._-]/g, '');
const RESERVED = ['oyuncu', 'admin', 'yonetici', 'moderator', 'sistem', 'system', 'tikir', 'tikirkule', 'kule', 'anonim', 'misafir', 'guest', 'player', 'null', 'undefined'];
const BAD = ['orospu', 'yarrak', 'amcik', 'siktir', 'sikik', 'pezevenk', 'gavat', 'fuck', 'nigger', 'nigga', 'bitch', 'hitler', 'ibne', 'puşt', 'pust'];
function checkName(raw) {
  const name = String(raw == null ? '' : raw).normalize('NFKC').trim();
  if (name.length < 3) return { ok: false, why: 'short' };
  if (name.length > 16) return { ok: false, why: 'long' };
  if (!NAME_RE.test(name)) return { ok: false, why: 'chars' };
  const key = fold(name);
  if (key.length < 3) return { ok: false, why: 'short' };
  if (RESERVED.includes(key)) return { ok: false, why: 'reserved' };
  if (BAD.some(b => key.includes(fold(b)))) return { ok: false, why: 'bad' };
  return { ok: true, name, key };
}
const PID = /^[A-Za-z0-9_-]{6,40}$/;
const TOK = /^[A-Za-z0-9]{16,48}$/;
const newTok = () => { const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map(x => x.toString(36).padStart(2, '0')).join('').slice(0, 24); };
const safeEq = (a, b) => { a = String(a); b = String(b); if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const readJson = async (req, max = 4096) => { try { const t = await req.text(); return t.length > max ? null : JSON.parse(t); } catch (e) { return null; } };
const stubOf = (ns, name) => ns.get(ns.idFromName(name));

/* ---------- oyun ayarları (yönetim panelinden değişir) ---------- */
const COUNT_MIN = 10, COUNT_MAX = 500, COUNT_DEF = COURSES, LEN_MIN = 20, LEN_MAX = 600, LEN_DEF = 150;
/* parkur sayısı, tuş sayısı (uzunluk) ve odalarda seçilebilecek parkurlar. room.allow: null = hepsi. room.len: 0 = normal uzunluk. lenBy: { parkurNo(0 tabanlı): uzunluk } */
function cleanCfg(x, rev) {
  const o = x && typeof x === 'object' ? x : {};
  const int = (v, lo, hi, d) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const courses = int(o.courses, COUNT_MIN, COUNT_MAX, COUNT_DEF), len = int(o.len, LEN_MIN, LEN_MAX, LEN_DEF);
  const by = src => {
    const out = {};
    if (src && typeof src === 'object') for (const k of Object.keys(src)) { const i = Number(k), v = Math.round(Number(src[k])); if (Number.isInteger(i) && i >= 0 && i < courses && Number.isFinite(v) && v >= LEN_MIN && v <= LEN_MAX) out[i] = v; }
    return out;
  };
  const r = o.room && typeof o.room === 'object' ? o.room : {};
  let allow = null;
  if (Array.isArray(r.allow)) { const a = [...new Set(r.allow.map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < courses))].sort((a, b) => a - b); if (a.length && a.length < courses) allow = a; }
  return { rev: rev | 0, courses, len, lenBy: by(o.lenBy), room: { allow, len: r.len ? int(r.len, LEN_MIN, LEN_MAX, 0) : 0, lenBy: by(r.lenBy) } };
}
const roomAllowed = (cfg, c) => c >= 0 && c < cfg.courses && (!cfg.room.allow || cfg.room.allow.includes(c));
/* istenen parkur odada yasaksa sıradaki izinli parkura (yoksa ilk izinliye) geçilir */
function roomPick(cfg, want) {
  const c = Math.max(0, Math.min(cfg.courses - 1, want | 0));
  if (roomAllowed(cfg, c)) return c;
  const a = cfg.room.allow || [0];
  return a.find(i => i >= c) != null ? a.find(i => i >= c) : a[a.length - 1];
}
const roomLen = (cfg, c) => cfg.room.lenBy[c] || cfg.room.len || cfg.lenBy[c] || cfg.len;

/* ---------- yönetici şifresi ----------
 * Kodda yalnız tuzlu özet durur (şifrenin kendisi değil). Panelden "Şifre değiştir" yeni özeti depolamaya yazar ve bu ilk özetin yerine geçer.
 * İstenirse Cloudflare'de ADMIN_TOKEN gizli değişkeni de tanımlanabilir; o da her zaman geçerlidir (yedek anahtar). */
const ADMIN_SALT = '9fd5800d7ff461f2', ADMIN_HASH = 'ffb09b4d7e9fbf6e85dc4d79ff246bef5f1f0db19b6fb990bf92aabe08d1877f';
const sha256hex = async str => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)))].map(x => x.toString(16).padStart(2, '0')).join('');
const HOUR = 3600e3, LEASE = HOUR;                     // süresiz üyelikte yayın aktarmasına verilen kiralama süresi (iptal en geç bu kadar sürede işler)

/* ============================================================
 *  Registry: adlar + açık oda listesi (tek örnek: "main")
 * ============================================================ */
export class Registry extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.rooms = new Map(); this.fails = new Map(); this._cfg = null; this._cfgAt = 0; }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname, m = req.method;
    try {
      if (p === '/ad' && m === 'GET') return this.avail(url);
      if (p === '/ad' && m === 'POST') return this.claim(await readJson(req));
      if (p === '/odalar' && m === 'GET') return this.list();
      if (p === '/config' && m === 'GET') return json(Object.assign({ ok: true }, await this.cfg()), 200, { 'cache-control': 'public, max-age=20' });
      if (p === '/_cfg' && m === 'POST') return json(Object.assign({ ok: true }, await this.cfg()));                 // yalnız Room nesnesi çağırır
      if (p === '/uyelik' && m === 'POST') return this.grantCheck(await readJson(req));
      if (p.startsWith('/admin/')) return this.admin(req, p, m, url);
      if (p === '/oda' && m === 'POST') return this.create(await readJson(req));
      const r = /^\/oda\/(\d{4,6})$/.exec(p); if (r && m === 'GET') return this.info(r[1]);
      if (p === '/_who' && m === 'POST') return this.who(await readJson(req));            // yalnız Room nesnesi çağırır (Worker bu yolu dışarı açmaz)
      if (p === '/_put' && m === 'POST') return this.put(await readJson(req));
      if (p === '/_del' && m === 'POST') { const b = await readJson(req); if (b) this.rooms.delete(String(b.id)); return json({ ok: true }); }
      return json({ error: 'nf' }, 404);
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
  }

  /* ---- ayarlar ---- */
  async cfg() {
    const now = Date.now();
    if (this._cfg && now - this._cfgAt < 5000) return this._cfg;
    const st = await this.ctx.storage.get('cfg');
    this._cfg = cleanCfg(st || {}, st ? st.rev : 0); this._cfgAt = now;
    return this._cfg;
  }

  /* ---- ücretsiz yayın üyeliği: oyun ve yayın aktarması kimlik + anahtarla sorar ---- */
  async grantCheck(b) {
    if (!b || !PID.test(String(b.pid || '')) || !TOK.test(String(b.tok || ''))) return json({ ok: false });
    const st = this.ctx.storage, me = await st.get('p:' + b.pid);
    if (!me || !safeEq(me.tok, b.tok)) return json({ ok: false });
    const g = await st.get('g:' + b.pid), now = Date.now();
    if (!g) return json({ ok: true, grant: false });
    if (g.exp && g.exp <= now) { await st.delete('g:' + b.pid); return json({ ok: true, grant: false }); }
    return json({ ok: true, grant: true, until: g.exp || 0, exp: Math.min(g.exp || Infinity, now + LEASE) });
  }

  /* ---- yönetim paneli ---- */
  async adminOk(req) {
    const h = req.headers.get('authorization') || '', tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok || tok.length > 200) return false;
    if (this.env && this.env.ADMIN_TOKEN && safeEq(String(this.env.ADMIN_TOKEN), tok)) return true;
    const st = await this.ctx.storage.get('adm');
    return safeEq(await sha256hex(((st && st.salt) || ADMIN_SALT) + ':' + tok), (st && st.hash) || ADMIN_HASH);
  }

  async admin(req, p, m, url) {
    const ip = req.headers.get('cf-connecting-ip') || 'x', now = Date.now(), f = this.fails.get(ip), live = f && now - f.t < 15 * 60e3;
    if (live && f.n >= 8) return json({ error: 'locked' }, 429);                                  // art arda yanlış şifre: 15 dk bekle
    if (!(await this.adminOk(req))) { this.fails.set(ip, { n: (live ? f.n : 0) + 1, t: now }); return json({ error: 'auth' }, 401); }
    this.fails.delete(ip);
    const st = this.ctx.storage;
    if (p === '/admin/ping' && m === 'GET') {
      this.sweep(); const cfg = await this.cfg(), g = await st.list({ prefix: 'g:' });
      return json({ ok: true, rev: cfg.rev, rooms: this.rooms.size, grants: g.size });
    }
    if (p === '/admin/config' && m === 'GET') return json(Object.assign({ ok: true }, await this.cfg()));
    if (p === '/admin/config' && m === 'POST') {
      const b = await readJson(req, 65536); if (!b) return json({ error: 'json' }, 400);
      const prev = await this.cfg(), next = cleanCfg(b, prev.rev + 1);
      await st.put('cfg', next); this._cfg = next; this._cfgAt = Date.now();
      return json(Object.assign({ ok: true }, next));
    }
    if (p === '/admin/kullanici' && m === 'GET') {                                                // ad ara (tam ya da içeren)
      const q = fold(url.searchParams.get('q') || ''); if (q.length < 2) return json({ ok: true, users: [] });
      const all = await st.list({ prefix: 'n:' }), hits = [];
      for (const [k, v] of all) { const key = k.slice(2); if (key.includes(q)) hits.push({ key, v }); }
      hits.sort((a, b) => (b.key === q) - (a.key === q) || a.key.length - b.key.length);
      const users = [];
      for (const h of hits.slice(0, 20)) {
        const g = await st.get('g:' + h.v.pid);
        users.push({ pid: h.v.pid, name: h.v.name, seen: h.v.seen || 0, exact: h.key === q, grant: g && (!g.exp || g.exp > now) ? { exp: g.exp || 0, at: g.at || 0 } : null });
      }
      return json({ ok: true, users });
    }
    if (p === '/admin/uyelikler' && m === 'GET') {
      const all = await st.list({ prefix: 'g:' }), rows = [];
      for (const [k, g] of all) {
        if (g.exp && g.exp <= now) { await st.delete(k); continue; }
        const me = await st.get('p:' + g.pid);
        rows.push({ pid: g.pid, name: me ? me.name : g.name, exp: g.exp || 0, at: g.at || 0 });
      }
      rows.sort((a, b) => b.at - a.at);
      return json({ ok: true, rows });
    }
    if (p === '/admin/uyelik' && m === 'POST') {                                                  // { pid, days } days: 0 = süresiz
      const b = await readJson(req); if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
      const me = await st.get('p:' + b.pid); if (!me) return json({ error: 'nf' }, 404);
      const days = Math.max(0, Math.min(3650, Math.round(Number(b.days) || 0)));
      const g = { pid: b.pid, name: me.name, exp: days ? now + days * DAY : 0, at: now };
      await st.put('g:' + b.pid, g);
      return json({ ok: true, grant: { exp: g.exp, at: g.at }, name: me.name });
    }
    if (p === '/admin/uyelik-sil' && m === 'POST') {
      const b = await readJson(req); if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
      const had = !!(await st.get('g:' + b.pid)); await st.delete('g:' + b.pid);
      return json({ ok: true, had });
    }
    if (p === '/admin/sifre' && m === 'POST') {
      const b = await readJson(req); const yeni = String(b && b.yeni || '');
      if (yeni.length < 10 || yeni.length > 100) return json({ error: 'short' }, 400);
      const salt = newTok();
      await st.put('adm', { salt, hash: await sha256hex(salt + ':' + yeni) });
      return json({ ok: true });
    }
    return json({ error: 'nf' }, 404);
  }

  async avail(url) {
    const c = checkName(url.searchParams.get('ad')); if (!c.ok) return json({ ok: true, valid: false, free: false, why: c.why });
    const pid = url.searchParams.get('pid') || '', owner = await this.ctx.storage.get('n:' + c.key);
    const free = !owner || owner.pid === pid || Date.now() - (owner.seen || 0) > NAME_TTL;
    return json({ ok: true, valid: true, free });
  }

  async claim(b) {
    if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
    const c = checkName(b.name); if (!c.ok) return json({ error: 'invalid', why: c.why }, 400);
    const st = this.ctx.storage, pid = b.pid, now = Date.now();
    const me = await st.get('p:' + pid);
    if (me && me.tok && !safeEq(me.tok, b.tok || '')) return json({ error: 'tok' }, 403);
    if (me && me.key === c.key) {                                                         // aynı ad (büyük/küçük harf değişebilir)
      const rec = Object.assign({}, me, { name: c.name, seen: now });
      await st.put({ ['p:' + pid]: rec, ['n:' + c.key]: { pid, name: c.name, seen: now } });
      return json({ ok: true, name: c.name, tok: me.tok });
    }
    if (me && now - (me.ch || 0) < 5e3) return json({ error: 'slow' }, 429);              // ad değiştirmeyi art arda yapma
    const owner = await st.get('n:' + c.key);
    if (owner && owner.pid !== pid && now - (owner.seen || 0) < NAME_TTL) return json({ error: 'taken' }, 409);
    if (owner && owner.pid !== pid) await st.delete('p:' + owner.pid);                    // çok eski ad: eski sahibinden alınır
    if (me) await st.delete('n:' + me.key);
    const tok = me && me.tok ? me.tok : newTok();
    await st.put({ ['p:' + pid]: { pid, name: c.name, key: c.key, tok, seen: now, ch: now }, ['n:' + c.key]: { pid, name: c.name, seen: now } });
    return json({ ok: true, name: c.name, tok });
  }

  async who(b) {
    if (!b || !PID.test(String(b.pid || '')) || !TOK.test(String(b.tok || ''))) return json({ ok: false }, 200);
    const me = await this.ctx.storage.get('p:' + b.pid);
    if (!me || !safeEq(me.tok, b.tok)) return json({ ok: false }, 200);
    const now = Date.now();
    if (now - (me.seen || 0) > 3600e3) { me.seen = now; await this.ctx.storage.put({ ['p:' + b.pid]: me, ['n:' + me.key]: { pid: me.pid, name: me.name, seen: now } }); }
    return json({ ok: true, name: me.name });
  }

  /* ---- oda dizini (bellekte; odalar canlıyken kendilerini bildirir) ---- */
  sweep() { const now = Date.now(); for (const [id, r] of this.rooms) if (now - r.ts > 150e3) this.rooms.delete(id); }
  put(b) {
    if (!b || !/^\d{4,6}$/.test(String(b.id))) return json({ ok: false });
    this.rooms.set(String(b.id), { id: String(b.id), host: String(b.host || ''), hostPid: String(b.hostPid || ''), n: b.n | 0, max: b.max | 0, lock: !!b.lock, pub: !!b.pub, st: String(b.st || 'lobby'), course: b.course | 0, ts: Date.now() });
    return json({ ok: true });
  }
  list() {
    this.sweep();
    const rows = [...this.rooms.values()].filter(r => r.pub && r.n > 0).sort((a, b) => (a.st === 'lobby' ? 0 : 1) - (b.st === 'lobby' ? 0 : 1) || b.ts - a.ts).slice(0, 60)
      .map(r => ({ id: r.id, host: r.host, n: r.n, max: r.max, lock: r.lock, st: r.st, course: r.course }));
    return json({ ok: true, rooms: rows });
  }
  info(id) {
    this.sweep(); const r = this.rooms.get(id);
    if (!r) return json({ ok: false, error: 'nf' }, 404);
    return json({ ok: true, id: r.id, host: r.host, n: r.n, max: r.max, lock: r.lock, st: r.st, course: r.course });
  }
  async create(b) {
    if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
    const me = await this.ctx.storage.get('p:' + b.pid);
    if (!me || !TOK.test(String(b.tok || '')) || !safeEq(me.tok, b.tok)) return json({ error: 'auth' }, 403);
    this.sweep();
    for (const r of this.rooms.values()) if (r.hostPid === b.pid) return json({ error: 'has', id: r.id }, 409);   // zaten bir odan var
    const pass = String(b.pass || '').slice(0, 12), max = Math.min(MAX_PLAYERS, Math.max(2, b.max | 0 || MAX_PLAYERS));
    const cfg = await this.cfg(), course = roomPick(cfg, b.course | 0), len = roomLen(cfg, course);
    for (let k = 0; k < 8; k++) {
      const id = String(1000 + Math.floor(Math.random() * 9000));
      if (this.rooms.has(id)) continue;
      const r = await stubOf(this.env.ROOMS, 'r' + id).fetch('https://room/init', { method: 'POST', body: JSON.stringify({ id, hostPid: b.pid, host: me.name, pass, max, pub: b.pub !== false, course, len }) });
      if (r.status === 200) {
        this.rooms.set(id, { id, host: me.name, hostPid: b.pid, n: 0, max, lock: !!pass, pub: b.pub !== false, st: 'lobby', course, ts: Date.now() });
        return json({ ok: true, id });
      }
    }
    return json({ error: 'busy' }, 503);
  }
}

/* ============================================================
 *  Room: tek oda (oyuncular, şifre, yarış akışı, konum yayını)
 * ============================================================ */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.timers = []; this.tickTimer = null; this.reportTimer = null; this.reset();
  }
  reset() { this.cfg = null; this.starting = false; this.players = new Map(); this.st = 'lobby'; this.seed = 1; this.t0 = 0; this.finN = 0; this.deadline = 0; this.banned = new Set(); this.dirty = false; this.last = null; this.hostName = ''; this.tgo = 0; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/init' && req.method === 'POST') {
      if (this.cfg) return json({ error: 'exists' }, 409);
      const b = await readJson(req); if (!b) return json({ error: 'json' }, 400);
      this.cfg = { id: String(b.id), hostPid: b.hostPid, pass: String(b.pass || ''), max: b.max | 0 || MAX_PLAYERS, pub: b.pub !== false, course: b.course | 0, len: b.len | 0 || LEN_DEF };
      this.hostName = String(b.host || '');
      this.after(90e3, () => { if (!this.players.size) this.destroy(); });                  // kimse girmezse oda kapanır
      return json({ ok: true });
    }
    if (req.headers.get('Upgrade') === 'websocket') {
      if (!this.cfg) return json({ error: 'nf' }, 404);
      const pair = new WebSocketPair(), client = pair[0], server = pair[1];
      server.accept(); this.attach(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: 'nf' }, 404);
  }

  /* ---- zamanlayıcılar ---- */
  after(ms, fn) { const t = setTimeout(fn, ms); this.timers.push(t); return t; }
  destroy() {
    for (const t of this.timers) clearTimeout(t); this.timers = [];
    clearInterval(this.tickTimer); clearInterval(this.reportTimer); this.tickTimer = this.reportTimer = null;
    const id = this.cfg && this.cfg.id, ps = [...this.players.values()];
    this.reset();
    for (const p of ps) { const w = p.ws; p.ws = null; try { w && w.close(1000, 'bye'); } catch (e) { /* kapalı */ } }
    if (id) { try { stubOf(this.env.REGISTRY, 'main').fetch('https://r/_del', { method: 'POST', body: JSON.stringify({ id }) }); } catch (e) { /* geç */ } }
  }

  /* ---- bağlantı ---- */
  attach(ws) {
    let me = null, dead = false;
    const guard = setTimeout(() => { if (!me && !dead) { try { ws.close(4001, 'join'); } catch (e) { /* geç */ } } }, 8000);
    ws.addEventListener('message', async ev => {
      if (dead) return;
      let m; try { const d = typeof ev.data === 'string' ? ev.data : ''; if (d.length > 2048) return; m = JSON.parse(d); } catch (e) { return; }
      if (!m || typeof m.t !== 'string') return;
      if (!me) {
        if (m.t !== 'join') return;
        me = 'busy'; me = await this.join(ws, m); if (!me) { dead = true; clearTimeout(guard); }
        return;
      }
      if (me === 'busy') return;
      this.onMsg(me, m);
    });
    const gone = () => { if (dead) return; dead = true; clearTimeout(guard); if (me && me !== 'busy' && me.ws === ws && this.cfg && this.players.get(me.pid) === me) this.drop(me, false); };
    ws.addEventListener('close', gone); ws.addEventListener('error', gone);
  }

  send(p, o) { if (!p.ws || p.away) return; try { p.ws.send(typeof o === 'string' ? o : JSON.stringify(o)); } catch (e) { /* kapanıyor */ } }
  all(o) { const s = JSON.stringify(o); for (const p of this.players.values()) this.send(p, s); }
  fail(ws, c) { try { ws.send(JSON.stringify({ t: 'err', c })); ws.close(4000, c); } catch (e) { /* geç */ } }

  async join(ws, m) {
    if (!this.cfg) { this.fail(ws, 'nf'); return null; }
    const pid = String(m.pid || ''), tok = String(m.tok || '');
    let who; try { const r = await stubOf(this.env.REGISTRY, 'main').fetch('https://r/_who', { method: 'POST', body: JSON.stringify({ pid, tok }) }); who = await r.json(); } catch (e) { who = null; }
    if (!who || !who.ok) { this.fail(ws, 'auth'); return null; }
    if (!this.cfg) { this.fail(ws, 'nf'); return null; }
    if (this.banned.has(pid)) { this.fail(ws, 'kick'); return null; }
    let p = this.players.get(pid);
    if (p) {                                                                                // yeniden bağlanma / ikinci sekme: eskisinin yerini al
      const old = p.ws; p.ws = ws; p.away = 0; p.seen = Date.now(); p.name = who.name;
      if (old && old !== ws) { try { old.close(4002, 'replaced'); } catch (e) { /* geç */ } }
    } else {
      if (this.cfg.pass && !safeEq(this.cfg.pass, String(m.pass || ''))) { this.fail(ws, 'pass'); return null; }
      if (this.st !== 'lobby') { this.fail(ws, 'busy'); return null; }
      if (this.players.size >= this.cfg.max) { this.fail(ws, 'full'); return null; }
      let slot = 0; const used = new Set([...this.players.values()].map(x => x.slot)); while (used.has(slot)) slot++;
      p = { pid, name: who.name, ws, slot, away: 0, seen: Date.now(), w: 0, x: 0, y: 0, z: 0, yaw: 0, c: 0, f: 0, fin: null, lastP: 0, joined: Date.now(), vc: 0, sigT: 0, sigN: 0, vcT: 0 };
      this.players.set(pid, p);
    }
    this.send(p, { t: 'hi', you: pid, room: this.snap() });
    if (this.st === 'race') this.send(p, { t: 'go', in: 0, course: this.cfg.course, len: this.cfg.len, seed: this.seed, rejoin: true, ms: Date.now() - this.t0 });
    else if (this.st === 'count') this.send(p, { t: 'go', in: Math.max(0, this.tgo - Date.now()), course: this.cfg.course, len: this.cfg.len, seed: this.seed });
    this.broadcastRoom(); this.report();
    if (!this.tickTimer) this.tickTimer = setInterval(() => this.tick(), 100);
    if (!this.reportTimer) this.reportTimer = setInterval(() => this.report(), 25e3);
    return p;
  }

  snap() {
    const c = this.cfg;
    return { id: c.id, lock: !!c.pass, max: c.max, pub: c.pub, host: c.hostPid, st: this.st, course: c.course, len: c.len, players: [...this.players.values()].map(p => ({ pid: p.pid, name: p.name, slot: p.slot, away: p.away ? 1 : 0, w: p.w, v: p.vc ? 1 : 0 })) };
  }
  broadcastRoom() { this.all({ t: 'room', room: this.snap() }); }
  report() {
    if (!this.cfg) return;
    const c = this.cfg, host = this.players.get(c.hostPid);
    try { stubOf(this.env.REGISTRY, 'main').fetch('https://r/_put', { method: 'POST', body: JSON.stringify({ id: c.id, host: host ? host.name : this.hostName, hostPid: c.hostPid, n: this.players.size, max: c.max, lock: !!c.pass, pub: c.pub, st: this.st, course: c.course }) }); } catch (e) { /* geç */ }
  }

  /* ---- oyuncu ayrıldı / koptu ---- */
  drop(p, final) {
    if (final) { this.players.delete(p.pid); try { p.ws && p.ws.close(1000, 'bye'); } catch (e) { /* geç */ } p.ws = null; this.afterLeave(); return; }
    p.away = Date.now(); p.ws = null;                                                      // kısa süre yer tutulur (iOS arka plan, ağ değişimi)
    this.broadcastRoom();
    this.after(45e3, () => { const q = this.players.get(p.pid); if (q && q.away && q === p) { this.players.delete(p.pid); this.afterLeave(); } });
  }
  afterLeave() {
    if (!this.cfg) return;
    if (!this.players.size) { this.destroy(); return; }
    if (!this.players.has(this.cfg.hostPid)) {                                              // oda sahibi çıktı: en eski oyuncu devralır
      const next = [...this.players.values()].filter(x => !x.away).sort((a, b) => a.joined - b.joined)[0] || [...this.players.values()][0];
      this.cfg.hostPid = next.pid;
    }
    this.broadcastRoom(); this.report();
    if (this.st === 'race') this.checkEnd();
  }

  /* ---- gelen mesajlar ---- */
  onMsg(p, m) {
    const host = p.pid === this.cfg.hostPid;
    switch (m.t) {
      case 'p': {                                                                          // konum
        const now = Date.now(); if (now - p.lastP < 40) return; p.lastP = now;
        const n = v => (typeof v === 'number' && isFinite(v) ? Math.max(-9999, Math.min(9999, v)) : 0);
        p.x = n(m.x); p.y = n(m.y); p.z = n(m.z); p.yaw = n(m.w); p.c = Math.max(0, Math.min(999, m.c | 0)); p.f = m.f | 0; p.seen = now; this.dirty = true; return;
      }
      case 'ping': this.send(p, { t: 'pong' }); p.seen = Date.now(); return;
      case 'sig': {                                                                        // sesli sohbet: WebRTC sinyali yalnız aynı odadaki başka bir oyuncuya aktarılır
        const now = Date.now(); if (now - p.sigT >= 1000) { p.sigT = now; p.sigN = 0; } if (++p.sigN > 240) return;
        const q = this.players.get(String(m.to || '')); if (!q || q === p || !q.ws || q.away) return;
        const d = m.d; if (!d || typeof d !== 'object' || JSON.stringify(d).length > 9000) return;
        this.send(q, { t: 'sig', from: p.pid, d }); p.seen = now; return;
      }
      case 'vc': {                                                                         // mikrofonum açık / kapalı (yalnız bilgi: ses sunucudan geçmez)
        const now = Date.now(); if (now - p.vcT < 300) return; p.vcT = now; const v = m.on ? 1 : 0; if (v === p.vc) return;
        p.vc = v; this.broadcastRoom(); return;
      }
      case 'start': if (host && this.st === 'lobby' && !this.starting) this.begin(); return;
      case 'set':
        if (host && this.st === 'lobby' && m.course != null) this.pickCourse(m.course | 0);
        return;
      case 'kick': {
        if (!host || this.st !== 'lobby') return; const q = this.players.get(String(m.pid || '')); if (!q || q.pid === p.pid) return;
        this.banned.add(q.pid); this.send(q, { t: 'err', c: 'kick' }); this.players.delete(q.pid); try { q.ws && q.ws.close(4003, 'kick'); } catch (e) { /* geç */ } q.ws = null;
        this.broadcastRoom(); this.report(); return;
      }
      case 'fin': {
        if (this.st !== 'race' || p.fin != null) return;
        const ms = Date.now() - this.t0; if (ms < 2500) return;                              // imkânsız süre
        p.fin = ms; p.rank = ++this.finN;
        this.all({ t: 'fin', pid: p.pid, slot: p.slot, ms, rank: p.rank });
        if (p.rank === 1 && !this.deadline) this.deadline = Date.now() + 25e3;
        this.checkEnd(); return;
      }
      case 'leave': this.drop(p, true); return;
    }
  }

  /* ---- parkur seçimi / yarış akışı ---- */
  async regCfg() { try { const r = await stubOf(this.env.REGISTRY, 'main').fetch('https://r/_cfg', { method: 'POST' }); const j = await r.json(); return cleanCfg(j, j.rev); } catch (e) { return cleanCfg({}, 0); } }
  async pickCourse(want) {                                                                  // yalnız odada izinli parkurlar seçilebilir; uzunluk ayardan gelir
    const cfg = await this.regCfg();
    if (!this.cfg || this.st !== 'lobby' || !roomAllowed(cfg, want)) return;
    this.cfg.course = want; this.cfg.len = roomLen(cfg, want);
    this.broadcastRoom(); this.report();
  }
  async begin() {                                                                           // başlamadan önce ayar yeniden okunur (yönetici bu arada değiştirmiş olabilir)
    this.starting = true;
    try {
      const cfg = await this.regCfg();
      if (this.cfg) { this.cfg.course = roomPick(cfg, this.cfg.course); this.cfg.len = roomLen(cfg, this.cfg.course); }
    } finally { this.starting = false; }
    if (this.cfg && this.st === 'lobby') this.start();
  }
  start() {
    this.st = 'count'; this.seed = 1 + Math.floor(Math.random() * 99999); this.finN = 0; this.deadline = 0; this.tgo = Date.now() + 3000;
    for (const p of this.players.values()) { p.fin = null; p.rank = 0; p.c = 0; p.f = 0; }
    this.all({ t: 'go', in: 3000, course: this.cfg.course, len: this.cfg.len, seed: this.seed });
    this.broadcastRoom(); this.report();
    this.after(3000, () => { if (this.st === 'count') { this.st = 'race'; this.t0 = Date.now(); this.broadcastRoom(); this.report(); } });
  }
  tick() {
    if (!this.cfg) return;
    const now = Date.now();
    if (this.st === 'race' || this.st === 'count') {
      if (this.dirty) {
        this.dirty = false; const rows = [];
        for (const p of this.players.values()) if (!p.away) rows.push([p.slot, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.yaw.toFixed(2), p.c, p.f, p.fin == null ? 0 : 1]);
        if (rows.length > 1) this.all({ t: 's', p: rows });
      }
      if (this.st === 'race' && ((this.deadline && now > this.deadline) || now - this.t0 > 15 * 60e3)) this.endRace();
    }
    for (const p of this.players.values()) if (p.ws && now - p.seen > 40e3) { p.seen = now; try { p.ws.close(4004, 'idle'); } catch (e) { /* geç */ } }      // sessiz bağlantı
  }
  checkEnd() {
    if (this.st !== 'race') return;
    const live = [...this.players.values()].filter(p => !p.away);
    if (!live.length || live.every(p => p.fin != null)) this.endRace();
  }
  endRace() {
    if (this.st !== 'race') return;
    const rows = [...this.players.values()].map(p => ({ pid: p.pid, name: p.name, slot: p.slot, ms: p.fin, c: p.c }))
      .sort((a, b) => (a.ms != null && b.ms != null ? a.ms - b.ms : a.ms != null ? -1 : b.ms != null ? 1 : b.c - a.c));
    const win = rows.length && rows[0].ms != null ? rows[0].pid : null;
    if (win) { const w = this.players.get(win); if (w) w.w++; }
    this.st = 'lobby'; this.last = rows;
    this.all({ t: 'end', res: rows, win }); this.broadcastRoom(); this.report();
  }
}

/* ============================================================
 *  Worker girişi
 * ============================================================ */
/* Sesli sohbet için ICE sunucuları: STUN her zaman; Cloudflare TURN anahtarı tanımlıysa (TURN_KEY_ID + TURN_KEY_API_TOKEN gizli değişkenleri) kısa ömürlü TURN kimliği de verilir. */
async function iceServers(env) {
  const out = { ok: true, ice: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }], turn: false };
  if (!env || !env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return out;
  try {
    const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate-ice-servers', {
      method: 'POST', headers: { authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 6 * 3600 })
    });
    if (!r.ok) return out;
    const j = await r.json();
    if (Array.isArray(j.iceServers) && j.iceServers.length) { out.ice = j.iceServers; out.turn = true; }
  } catch (e) { /* TURN olmadan STUN ile devam */ }
  return out;
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p === '/health') return json({ ok: true, v: 1 });
      if (p === '/turn') return json(await iceServers(env));
      if (p === '/ad' || p === '/odalar' || p === '/oda' || p === '/config' || p === '/uyelik' || p.startsWith('/admin/') || /^\/oda\/\d{4,6}$/.test(p)) {
        const r = await stubOf(env.REGISTRY, 'main').fetch(req);
        return new Response(r.body, { status: r.status, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': r.headers.get('cache-control') || 'no-store' }, CORS) });
      }
      const m = /^\/ws\/(\d{4,6})$/.exec(p);
      if (m) {
        if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'ws' }, 426);
        return stubOf(env.ROOMS, 'r' + m[1]).fetch(req);
      }
      if (p === '/') return new Response('Tıkır Kule oda sunucusu', { status: 200, headers: CORS });
      return json({ error: 'nf' }, 404);
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
  }
};
