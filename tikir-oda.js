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
 *   /admin/*  (Authorization: Bearer <yönetici şifresi>)   yönetim paneli: ping, config (GET/POST), kullanici?q=, uyelikler, uyelik, uyelik-sil, ad-sil, sifre
 *   POST /hesap/kayit {pid,tok?,name,email,phone,pass} · /hesap/giris {user,pass} · /hesap/bilgi {pid,tok} · /hesap/sil {pid,tok}
 *   POST /hesap/sso {prov:'google'|'apple', token, pid, tok?, name?}  -> hesap ya da { need:'name', suggest }   · GET /hesap/ayar (Google istemci kimlikleri)
 *   /admin/kullanicilar?q=&kayitli=1 · /admin/kullanici-sifre {pid,pass} · /admin/giris-ayar (GET/POST: Google istemci kimlikleri)
 *   POST /bildirim/kayit {dev,on,pid?,tok?} -> { ok }   telefonun bildirim (APNs) anahtarını kaydeder / siler (oyun kendisi çağırır)
 *   /admin/bildirim (GET durum) · /admin/bildirim/ayar (POST: Key ID, Team ID, .p8) · /admin/bildirim/gonder (POST: başlık, metin, isteğe bağlı kullanıcı adı) · /admin/bildirim/iptal
 *
 * Kurulum: bu depo Cloudflare'e bağlıdır (Workers Builds); wrangler.jsonc Durable Object sınıflarını ve göçü (migration) tanımlar.
 */
import { DurableObject } from 'cloudflare:workers';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type,authorization', 'access-control-max-age': '86400' };
const json = (o, st = 200, extra) => new Response(JSON.stringify(o), { status: st, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, CORS, extra) });

const DAY = 24 * 3600e3;
const NAME_TTL = 150 * DAY;          // bu kadar süre hiç görünmeyen adlar yeniden alınabilir
const MAX_PLAYERS = 10;
/* Oyun türleri: oda hangi oyuna ait (istemcideki GAMES kimlikleriyle aynı). Box ringi: sunucu can/vuruş/elenme kararını verir, hareket istemcide. */
const GAMES = ['tikir-kule', 'box-ring', 'zombi-gecesi', 'go-kart'];
const KG = 'go-kart';                                                                     // Go-Kart: yarış (bitişi sunucu sayar), botları ve eşyaları oyuncular 'kr' ile herkese yollar
const ZG = 'zombi-gecesi';                                                                  // Zombi Gecesi: zombileri oda kurucusu yönetir; sunucu oyun verisini aktarır ('zr'), sonu kurucu bildirir ('zend')
const gameOf = v => (GAMES.includes(String(v)) ? String(v) : 'tikir-kule');
const BOX_HP = 100, BOX_TIME = 180e3;
/* vuruş türleri: 1 yumruk · 2 tekme · 3 aparkat · 4 kafa. d: hasar, r: en çok mesafe (gecikme payı dahil), cd: aynı kişiden art arda en kısa süre (ms) */
const BOX_MV = { 1: { d: 6, r: 2.3, cd: 130 }, 2: { d: 9, r: 2.7, cd: 270 }, 3: { d: 12, r: 2.2, cd: 300 }, 4: { d: 10, r: 2.0, cd: 290 } };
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

/* ---------- hesap yardımcıları ---------- */
/* Google Cloud projesi "TikGames" OAuth istemci kimlikleri (herkese açık bilgiler; yönetim panelinden değiştirilebilir) */
const G_IOS = '240654856634-7jm5p57eckqprpt712houmtj3nr7kp9j.apps.googleusercontent.com', G_WEB = '240654856634-n7epjpd3n3hbjp3bgd3iquaf29po3458.apps.googleusercontent.com';
const PASS_MIN = 6, PASS_MAX = 64, PBKDF2_N = 100000;
const nrec = (me, now) => (me.acc ? { pid: me.pid, name: me.name, seen: now, acc: 1 } : { pid: me.pid, name: me.name, seen: now });
const hex = u8 => [...u8].map(x => x.toString(16).padStart(2, '0')).join('');
const b64uDec = s => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
async function pbkdf2(pw, salt, n) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: n }, k, 256)));
}
async function passHash(pw) { const a = new Uint8Array(16); crypto.getRandomValues(a); const ps = hex(a); return { ps, pn: PBKDF2_N, ph: await pbkdf2(pw, ps, PBKDF2_N) }; }
async function passCheck(pw, me) { return !!me.ph && safeEq(await pbkdf2(String(pw), me.ps, me.pn || PBKDF2_N), me.ph); }
function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 254 && /^[^\s@"'<>]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/.test(e) ? e : '';
}
/* telefon: + ile ülke kodu ya da Türkiye numarası (5xx..., 05xx..., 905xx...) → +905xxxxxxxxx */
function cleanPhone(v) {
  let d = String(v || '').trim(); const plus = d.startsWith('+'); d = d.replace(/\D/g, '');
  if (!plus) { if (/^5\d{9}$/.test(d)) d = '90' + d; else if (/^05\d{9}$/.test(d)) d = '9' + d; }
  return d.length >= 10 && d.length <= 15 ? '+' + d : '';
}
const newPidSrv = () => { const a = new Uint8Array(9); crypto.getRandomValues(a); return 'p' + [...a].map(x => (x % 36).toString(36)).join('') + Date.now().toString(36).slice(-4); };
const HOUR = 3600e3, LEASE = HOUR;                     // süresiz üyelikte yayın aktarmasına verilen kiralama süresi (iptal en geç bu kadar sürede işler)

/* ---------- bildirimler (Apple APNs) ----------
 * Telefon anahtarları d:<anahtar> -> { pid, at } olarak durur. Gönderim: ES256 imzalı JWT (Key ID + Team ID + .p8) ile api.push.apple.com'a HTTP/2 POST.
 * .p8 gizli anahtarı yalnız Durable Object depolamasına yazılır, hiçbir uç onu geri vermez. Toplu gönderim küçük parçalar halinde alarm ile sürer. */
const APNS_TOPIC = 'com.tikirkule.oyun', APNS_URL = 'https://api.push.apple.com';
const DEV_RE = /^[0-9a-f]{64,200}$/;
const PUSH_BATCH = 24, PUSH_GAP = 1000, PUSH_TITLE = 60, PUSH_BODY = 240, PUSH_HIST = 15;
const b64u = u8 => { let s = ''; for (const x of u8) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const b64uStr = s => b64u(new TextEncoder().encode(s));
async function importP8(pem) {
  const b = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  if (b.length < 60 || !/^[A-Za-z0-9+/=]+$/.test(b)) throw new Error('p8');
  const bin = atob(b), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return crypto.subtle.importKey('pkcs8', u, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}
const cleanTxt = (v, n) => Array.from(String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim()).slice(0, n).join('').trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PUSH_GONE = new Set(['Unregistered', 'BadDeviceToken', 'DeviceTokenNotForTopic']);          // bu anahtar artık geçersiz: silinir
const PUSH_FATAL = new Set(['InvalidProviderToken', 'ExpiredProviderToken', 'MissingProviderToken', 'BadCertificate', 'BadCertificateEnvironment', 'Forbidden', 'BadTopic', 'TopicDisallowed', 'MissingTopic', 'TooManyProviderTokenUpdates']);   // ayar hatası: gönderim durur
const pubJob = j => { const o = Object.assign({}, j); delete o.tokens; delete o.cur; return o; };

/* ============================================================
 *  Registry: adlar + açık oda listesi (tek örnek: "main")
 * ============================================================ */
export class Registry extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.rooms = new Map(); this.fails = new Map(); this.regs = new Map(); this._cfg = null; this._cfgAt = 0; this._jwt = null; this.busy = false; }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname, m = req.method;
    try {
      if (p === '/ad' && m === 'GET') return this.avail(url);
      if (p === '/ad' && m === 'POST') return this.claim(await readJson(req));
      if (p === '/odalar' && m === 'GET') return this.list();
      if (p === '/config' && m === 'GET') return json(Object.assign({ ok: true }, await this.cfg()), 200, { 'cache-control': 'public, max-age=20' });
      if (p === '/_cfg' && m === 'POST') return json(Object.assign({ ok: true }, await this.cfg()));                 // yalnız Room nesnesi çağırır
      if (p === '/uyelik' && m === 'POST') return this.grantCheck(await readJson(req));
      if (p === '/bildirim/kayit' && m === 'POST') return this.devReg(await readJson(req), req);
      if (p.startsWith('/admin/')) return this.admin(req, p, m, url);
      if (p.startsWith('/hesap/') && m === 'POST') return this.account(req, p);
      if (p === '/hesap/ayar' && m === 'GET') return json(Object.assign({ ok: true }, await this.authCfg()));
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

  /* ---- bildirimler ---- */
  /* Oyun, bildirimleri açınca / her açılışta telefonun APNs anahtarını yollar; kapatınca on:false ile siler. pid+tok doğruysa anahtar oyuncu adına bağlanır (tek kişiye deneme gönderimi için). */
  async devReg(b, req) {
    const dev = String(b && b.dev || '').toLowerCase();
    if (!DEV_RE.test(dev)) return json({ error: 'dev' }, 400);
    const ip = (req && req.headers.get('cf-connecting-ip')) || 'x', now = Date.now(), r = this.regs.get(ip);
    if (r && now - r.t < 10 * 60e3) { if (r.n >= 40) return json({ error: 'slow' }, 429); r.n++; } else this.regs.set(ip, { n: 1, t: now });
    if (this.regs.size > 2000) this.regs.clear();
    const st = this.ctx.storage;
    if (b.on === false) { await st.delete('d:' + dev); return json({ ok: true, on: false }); }
    let pid = '';
    if (PID.test(String(b.pid || '')) && TOK.test(String(b.tok || ''))) { const me = await st.get('p:' + b.pid); if (me && safeEq(me.tok, b.tok)) pid = b.pid; }
    const cur = await st.get('d:' + dev);
    if (!cur || cur.pid !== pid || now - (cur.at || 0) > 12 * HOUR) await st.put('d:' + dev, { pid, at: now, first: cur && cur.first || now });
    return json({ ok: true, on: true, link: !!pid });
  }

  async apnsCfg() {
    const s = await this.ctx.storage.get('apns'); if (s && s.keyId && s.teamId && s.p8) return s;
    const e = this.env || {}; if (e.APNS_KEY_ID && e.APNS_TEAM_ID && e.APNS_P8) return { keyId: String(e.APNS_KEY_ID), teamId: String(e.APNS_TEAM_ID), p8: String(e.APNS_P8), env: true };
    return null;
  }

  async apnsJwt(cfg) {
    const now = Date.now(), id = cfg.keyId + cfg.teamId + cfg.p8.length;
    if (this._jwt && this._jwt.id === id && now - this._jwt.t < 45 * 60e3) return this._jwt.v;     // Apple: en az 20 dk, en çok 60 dk aralıkla yenilenmeli
    const key = await importP8(cfg.p8);
    const head = b64uStr(JSON.stringify({ alg: 'ES256', kid: cfg.keyId })), pay = b64uStr(JSON.stringify({ iss: cfg.teamId, iat: Math.floor(now / 1000) }));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + pay)));   // WebCrypto doğrudan r||s verir (JWT ES256 biçimi)
    const v = head + '.' + pay + '.' + b64u(sig);
    this._jwt = { id, t: now, v };
    return v;
  }

  async apnsOne(jwt, tok, payload) {
    const e = this.env || {}, host = e.APNS_HOST || APNS_URL, topic = e.APNS_TOPIC || APNS_TOPIC;
    for (let a = 0; a < 2; a++) {
      let r;
      try {
        r = await fetch(host + '/3/device/' + tok, { method: 'POST', body: payload, headers: { authorization: 'bearer ' + jwt, 'apns-topic': topic, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400), 'content-type': 'application/json' } });
      } catch (err) { if (a === 0) { await sleep(300); continue; } return { st: 0, reason: 'net' }; }
      if (r.status === 200) { try { await r.arrayBuffer(); } catch (err) { /* gövde gerekmez */ } return { st: 200, reason: '' }; }
      let reason = ''; try { reason = String((await r.json()).reason || ''); } catch (err) { /* gövde yok */ }
      if ((r.status === 429 || r.status >= 500) && a === 0) { await sleep(400); continue; }
      return { st: r.status, reason };
    }
    return { st: 0, reason: 'net' };
  }

  async pushStatus() {
    const st = this.ctx.storage, cfg = await this.apnsCfg(), d = await st.list({ prefix: 'd:' });
    let linked = 0; for (const v of d.values()) if (v && v.pid) linked++;
    const job = await st.get('job'), hist = (await st.get('hist')) || [];
    return json({ ok: true, configured: !!cfg, keyId: cfg ? cfg.keyId : '', teamId: cfg ? cfg.teamId : '', src: cfg ? (cfg.env ? 'env' : 'panel') : '', topic: (this.env && this.env.APNS_TOPIC) || APNS_TOPIC, devices: d.size, linked, job: job ? pubJob(job) : null, hist });
  }

  async pushSetup(b) {
    if (!b) return json({ error: 'json' }, 400);
    const st = this.ctx.storage, cur = (await st.get('apns')) || {};
    const keyId = String(b.keyId || cur.keyId || '').trim().toUpperCase(), teamId = String(b.teamId || cur.teamId || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(keyId)) return json({ error: 'keyId' }, 400);
    if (!/^[A-Z0-9]{10}$/.test(teamId)) return json({ error: 'teamId' }, 400);
    let p8 = String(b.p8 || '').trim(); if (!p8) p8 = cur.p8 || '';
    if (!p8 || p8.length > 4000) return json({ error: 'p8' }, 400);
    try { await importP8(p8); } catch (e) { return json({ error: 'p8' }, 400); }
    await st.put('apns', { keyId, teamId, p8, at: Date.now() }); this._jwt = null;
    return json({ ok: true, keyId, teamId });
  }

  async pushSend(b) {
    if (!b) return json({ error: 'json' }, 400);
    const st = this.ctx.storage, title = cleanTxt(b.title, PUSH_TITLE), body = cleanTxt(b.body, PUSH_BODY);
    if (!body) return json({ error: 'body' }, 400);
    if (!(await this.apnsCfg())) return json({ error: 'nocfg' }, 400);
    if (await st.get('job')) return json({ error: 'busy' }, 409);
    let tokens = null, total = 0, target = 'all';
    const nm = String(b.name || '').trim();
    if (nm) {
      const own = await st.get('n:' + fold(nm)); if (!own) return json({ error: 'noname' }, 404);
      const all = await st.list({ prefix: 'd:' }); tokens = [];
      for (const [k, v] of all) if (v && v.pid === own.pid) tokens.push(k.slice(2));
      if (!tokens.length) return json({ error: 'nodev', name: own.name }, 404);
      total = tokens.length; target = own.name;
    } else {
      total = (await st.list({ prefix: 'd:' })).size; if (!total) return json({ error: 'nodev' }, 404);
    }
    const now = Date.now();
    await st.put('job', { id: now.toString(36), at: now, title, body, target, status: 'run', total, i: 0, cur: '', tokens, sent: 0, failed: 0, removed: 0, errs: {}, err: '' });
    return json(Object.assign({ ok: true }, await this.pushRun()));
  }

  async pushFinish(job, status, err) {
    const st = this.ctx.storage, hist = (await st.get('hist')) || [];
    job.status = status; job.err = err || ''; job.end = Date.now();
    hist.unshift(pubJob(job)); hist.length = Math.min(hist.length, PUSH_HIST);
    await st.put('hist', hist); await st.delete('job');
    return hist[0];
  }

  /* bir parça gönderir; iş bitmediyse bir sonraki parça için alarm kurar. Dönüş: { job } (sürüyorsa) ya da { done } */
  async pushRun() {
    const st = this.ctx.storage;
    if (this.busy) { const j = await st.get('job'); return j ? { job: pubJob(j) } : { done: ((await st.get('hist')) || [])[0] || null }; }
    this.busy = true;
    try {
      const job = await st.get('job'); if (!job || job.status !== 'run') return { done: ((await st.get('hist')) || [])[0] || null };
      const cfg = await this.apnsCfg(); if (!cfg) return { done: await this.pushFinish(job, 'error', 'nocfg') };
      let jwt; try { jwt = await this.apnsJwt(cfg); } catch (e) { return { done: await this.pushFinish(job, 'error', 'p8') }; }
      let rows, last;
      if (job.tokens) { rows = job.tokens.slice(job.i, job.i + PUSH_BATCH); job.i += rows.length; last = job.i >= job.tokens.length; }
      else {
        const o = { prefix: 'd:', limit: PUSH_BATCH }; if (job.cur) o.startAfter = job.cur;
        const l = await st.list(o); rows = [...l.keys()].map(k => k.slice(2)); if (rows.length) job.cur = 'd:' + rows[rows.length - 1]; job.i += rows.length; last = l.size < PUSH_BATCH;
      }
      await st.put('job', job);                                                              // imleç önce kaydedilir: çökse bile aynı kişilere ikinci kez gitmez
      const payload = JSON.stringify({ aps: Object.assign({ alert: job.title ? { title: job.title, body: job.body } : { body: job.body }, sound: 'default' }) });
      let fatal = '', n = 0;
      const gone = [], work = async () => {
        while (n < rows.length && !fatal) {
          const tok = rows[n++], r = await this.apnsOne(jwt, tok, payload);
          if (r.st === 200) job.sent++;
          else if (PUSH_GONE.has(r.reason) || r.st === 410) { job.removed++; gone.push('d:' + tok); }
          else if (r.st === 403 || PUSH_FATAL.has(r.reason)) { fatal = r.reason || String(r.st); job.failed++; }
          else { job.failed++; const k = r.reason || ('http' + r.st); job.errs[k] = (job.errs[k] || 0) + 1; }
        }
      };
      await Promise.all([work(), work(), work(), work(), work(), work()]);
      if (gone.length) await st.delete(gone);
      if (fatal) { this._jwt = null; return { done: await this.pushFinish(job, 'error', fatal) }; }
      if (last || (job.tokens ? false : !rows.length)) return { done: await this.pushFinish(job, 'done', '') };
      await st.put('job', job);
      if (st.setAlarm) await st.setAlarm(Date.now() + PUSH_GAP);
      return { job: pubJob(job) };
    } finally { this.busy = false; }
  }

  async alarm() {
    try { await this.pushRun(); }
    catch (e) { const j = await this.ctx.storage.get('job'); if (j) { j.fails = (j.fails || 0) + 1; if (j.fails >= 3) await this.pushFinish(j, 'error', 'crash'); else { await this.ctx.storage.put('job', j); if (this.ctx.storage.setAlarm) await this.ctx.storage.setAlarm(Date.now() + 3000); } } }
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
    if (p === '/admin/ad-sil' && m === 'POST') {                                                  // { pid }: adı serbest bırakır (kaydı silinen oyuncu yeni ad alır; üyeliği de gider)
      const b = await readJson(req); if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
      const me = await st.get('p:' + b.pid); if (!me) return json({ error: 'nf' }, 404);
      await this.accDrop(me);
      return json({ ok: true, name: me.name });
    }
    if (p === '/admin/kullanicilar' && m === 'GET') return this.userList(url);
    if (p === '/admin/kullanici-sifre' && m === 'POST') {                                       // { pid, pass }: hesabın şifresini yönetici belirler
      const b = await readJson(req); if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
      const me = await st.get('p:' + b.pid); if (!me) return json({ error: 'nf' }, 404);
      const pw = String(b.pass || ''); if (pw.length < PASS_MIN || pw.length > PASS_MAX) return json({ error: 'pass' }, 400);
      Object.assign(me, await passHash(pw), { acc: 1 }); await st.put({ ['p:' + b.pid]: me, ['n:' + me.key]: nrec(me, me.seen || Date.now()) });
      return json({ ok: true, name: me.name });
    }
    if (p === '/admin/giris-ayar' && m === 'GET') return json(Object.assign({ ok: true }, await this.authCfg()));
    if (p === '/admin/giris-ayar' && m === 'POST') {                                             // Google istemci kimlikleri (web + iOS)
      const b = await readJson(req); if (!b) return json({ error: 'json' }, 400);
      const cid = v => { v = String(v || '').trim(); return /^[0-9]{6,20}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/.test(v) ? v : ''; };
      const a = { gWeb: cid(b.gWeb), gIos: cid(b.gIos) }; await st.put('auth', a); this._auth = a;
      return json(Object.assign({ ok: true }, a));
    }
    if (p === '/admin/bildirim' && m === 'GET') return this.pushStatus();
    if (p === '/admin/bildirim/ayar' && m === 'POST') return this.pushSetup(await readJson(req, 16384));
    if (p === '/admin/bildirim/ayar-sil' && m === 'POST') { await st.delete('apns'); this._jwt = null; return json({ ok: true }); }
    if (p === '/admin/bildirim/gonder' && m === 'POST') return this.pushSend(await readJson(req, 4096));
    if (p === '/admin/bildirim/iptal' && m === 'POST') {
      const j = await st.get('job'); if (!j) return json({ ok: true, had: false });
      await this.pushFinish(j, 'cancel', ''); return json({ ok: true, had: true });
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

  /* ---- hesaplar: kullanıcı adı + e-posta + telefon + şifre, Google ve Apple ile giriş ----
   * Kimlik yine pid + tok'tur; hesap, bu kimliğe e-posta/telefon/şifre bağlar. Başka telefondan ya da uygulama silinip
   * yüklenince kullanıcı adı + şifre (veya Google/Apple) ile aynı pid + tok geri alınır. Kayıtlı adlar süre dolsa da kimseye geçmez. */
  async authCfg() { if (!this._auth) this._auth = (await this.ctx.storage.get('auth')) || { gWeb: G_WEB, gIos: G_IOS }; return { gWeb: this._auth.gWeb || '', gIos: this._auth.gIos || '' }; }
  limit(key, max, win) {
    const now = Date.now(), r = this.fails.get(key);
    if (r && now - r.t < win) { if (r.n >= max) return false; r.n++; } else this.fails.set(key, { n: 1, t: now });
    return true;
  }
  async accDrop(me) {
    const st = this.ctx.storage, keys = ['p:' + me.pid, 'g:' + me.pid];
    const own = me.key ? await st.get('n:' + me.key) : null; if (own && own.pid === me.pid) keys.push('n:' + me.key);
    if (me.email) { const e = await st.get('em:' + me.email); if (e && e.pid === me.pid) keys.push('em:' + me.email); }
    if (me.gg) keys.push('gg:' + me.gg); if (me.aa) keys.push('aa:' + me.aa);
    await st.delete(keys);
  }
  accOut(me) { return { ok: true, pid: me.pid, tok: me.tok, name: me.name, email: me.email || '', phone: me.phone || '', acc: !!me.acc, via: me.via || '', google: !!me.gg, apple: !!me.aa }; }
  async me(b) {
    if (!b || !PID.test(String(b.pid || '')) || !TOK.test(String(b.tok || ''))) return null;
    const me = await this.ctx.storage.get('p:' + b.pid); return me && safeEq(me.tok, b.tok) ? me : null;
  }
  async account(req, p) {
    const ip = req.headers.get('cf-connecting-ip') || 'x', b = await readJson(req, 8192), st = this.ctx.storage, now = Date.now();
    if (!b) return json({ error: 'json' }, 400);
    if (p === '/hesap/bilgi') { const me = await this.me(b); return me ? json(this.accOut(me)) : json({ error: 'auth' }, 403); }
    if (p === '/hesap/sil') { const me = await this.me(b); if (!me) return json({ error: 'auth' }, 403); await this.accDrop(me); return json({ ok: true }); }
    if (p === '/hesap/giris') {
      if (!this.limit('li:' + ip, 12, 15 * 60e3)) return json({ error: 'slow' }, 429);
      const u = String(b.user || '').trim(), pw = String(b.pass || '');
      let pid = '';
      if (u.includes('@')) { const e = await st.get('em:' + cleanEmail(u)); pid = e ? e.pid : ''; }
      else { const c = checkName(u); if (c.ok) { const o = await st.get('n:' + c.key); pid = o ? o.pid : ''; } }
      const me = pid ? await st.get('p:' + pid) : null;
      if (!me) return json({ error: 'bad' }, 401);
      if (!me.ph) return json({ error: me.gg ? 'google' : me.aa ? 'apple' : 'nopass' }, 401);
      if (!this.limit('la:' + pid, 10, 15 * 60e3)) return json({ error: 'slow' }, 429);
      if (!(await passCheck(pw, me))) return json({ error: 'bad' }, 401);
      this.fails.delete('la:' + pid);
      me.seen = now; await st.put({ ['p:' + pid]: me, ['n:' + me.key]: nrec(me, now) });
      return json(this.accOut(me));
    }
    if (p === '/hesap/kayit') {
      if (!PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
      const c = checkName(b.name); if (!c.ok) return json({ error: 'name', why: c.why }, 400);
      const email = cleanEmail(b.email); if (!email) return json({ error: 'email' }, 400);
      const phone = cleanPhone(b.phone); if (!phone) return json({ error: 'phone' }, 400);
      const pw = String(b.pass || ''); if (pw.length < PASS_MIN || pw.length > PASS_MAX) return json({ error: 'pass' }, 400);
      if (!this.limit('rg:' + ip, 12, 60 * 60e3)) return json({ error: 'slow' }, 429);
      let me = await st.get('p:' + b.pid);
      if (me && me.tok && !safeEq(me.tok, String(b.tok || ''))) { me = null; b.pid = newPidSrv(); }            // bu kimlik başkasının: yeni kimlik
      if (me && me.acc) return json({ error: 'has' }, 409);
      const em = await st.get('em:' + email); if (em && em.pid !== b.pid) return json({ error: 'emailTaken' }, 409);
      const r = await this.takeName(me, b.pid, c, now); if (r) return r;
      const pid = b.pid, rec = Object.assign({}, me || {}, { pid, name: c.name, key: c.key, tok: (me && me.tok) || newTok(), seen: now, ch: (me && me.ch) || now,
        acc: 1, email, phone, reg: now, via: 'sifre' }, await passHash(pw));
      await st.put({ ['p:' + pid]: rec, ['n:' + c.key]: nrec(rec, now), ['em:' + email]: { pid } });
      return json(this.accOut(rec));
    }
    if (p === '/hesap/sso') {                                                  // { prov:'google'|'apple', token, pid, tok?, name? }
      if (!this.limit('ss:' + ip, 30, 15 * 60e3)) return json({ error: 'slow' }, 429);
      const prov = b.prov === 'apple' ? 'apple' : b.prov === 'google' ? 'google' : '';
      if (!prov) return json({ error: 'prov' }, 400);
      let claims;
      try { claims = await this.ssoVerify(prov, String(b.token || '')); } catch (e) { return json({ error: 'token', why: String(e && e.message || e).slice(0, 60) }, 401); }
      const idx = (prov === 'google' ? 'gg:' : 'aa:') + claims.sub, field = prov === 'google' ? 'gg' : 'aa';
      const email = claims.email && (prov === 'apple' || claims.email_verified !== false) ? cleanEmail(claims.email) : '';
      const hit = await st.get(idx);
      if (hit) { const me = await st.get('p:' + hit.pid); if (me) { me.seen = now; await st.put({ ['p:' + me.pid]: me, ['n:' + me.key]: nrec(me, now) }); return json(this.accOut(me)); } await st.delete(idx); }
      if (email) {                                                             // aynı e-postayla kayıtlı hesap: ona bağlanır
        const e = await st.get('em:' + email), me = e ? await st.get('p:' + e.pid) : null;
        if (me) { me[field] = claims.sub; me.acc = 1; me.seen = now; await st.put({ ['p:' + me.pid]: me, [idx]: { pid: me.pid }, ['n:' + me.key]: nrec(me, now) }); return json(this.accOut(me)); }
      }
      let me = await this.me(b);                                               // bu cihazda zaten adı olan oyuncu: hesabına bağlanır
      if (me && me.acc && me[field] && me[field] !== claims.sub) me = null;
      if (me) {
        me[field] = claims.sub; me.acc = 1; me.via = me.via || prov; me.reg = me.reg || now; me.seen = now;
        const put = { ['p:' + me.pid]: me, [idx]: { pid: me.pid } };
        if (email && !me.email && !(await st.get('em:' + email))) { me.email = email; put['em:' + email] = { pid: me.pid }; }
        put['n:' + me.key] = nrec(me, now); await st.put(put); return json(this.accOut(me));
      }
      const c = checkName(b.name);                                             // yeni hesap: kullanıcı adı gerekir
      if (!c.ok) return json({ need: 'name', why: b.name ? c.why : '', suggest: await this.suggest(claims, email) }, 200);
      const pid = PID.test(String(b.pid || '')) && !(await st.get('p:' + b.pid)) ? b.pid : newPidSrv();
      const r = await this.takeName(null, pid, c, now); if (r) return r;
      const rec = { pid, name: c.name, key: c.key, tok: newTok(), seen: now, ch: now, acc: 1, reg: now, via: prov, [field]: claims.sub };
      const put = { ['p:' + pid]: rec, [idx]: { pid } };
      if (email && !(await st.get('em:' + email))) { rec.email = email; put['em:' + email] = { pid }; }
      put['n:' + c.key] = nrec(rec, now); await st.put(put);
      return json(this.accOut(rec));
    }
    return json({ error: 'nf' }, 404);
  }
  /* ad boşsa / bu kimliğinse alınır; doluysa 409 döner. me: bu kimliğin eski kaydı (adı değişiyorsa eski ad serbest kalır) */
  async takeName(me, pid, c, now) {
    const st = this.ctx.storage, owner = await st.get('n:' + c.key);
    if (owner && owner.pid !== pid && (owner.acc || now - (owner.seen || 0) < NAME_TTL)) return json({ error: 'taken' }, 409);
    if (owner && owner.pid !== pid) await st.delete('p:' + owner.pid);
    if (me && me.key && me.key !== c.key) await st.delete('n:' + me.key);
    return null;
  }
  async suggest(claims, email) {
    const base = String(claims.given_name || claims.name || (email ? email.split('@')[0] : '') || 'oyuncu').normalize('NFKC').replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 12);
    for (let i = 0; i < 6; i++) {
      const cand = (base.length >= 3 ? base : 'oyuncu' + base) + (i ? String(Math.floor(Math.random() * 900) + 100) : '');
      const c = checkName(cand); if (!c.ok) continue;
      const o = await this.ctx.storage.get('n:' + c.key); if (!o) return c.name;
    }
    return '';
  }
  async jwks(url) {
    this._jw = this._jw || {}; const c = this._jw[url];
    if (c && Date.now() - c.at < 6 * HOUR) return c.keys;
    const r = await fetch(url); if (!r.ok) throw new Error('jwks ' + r.status);
    const keys = (await r.json()).keys || []; this._jw[url] = { at: Date.now(), keys }; return keys;
  }
  async ssoVerify(prov, token) {
    const parts = token.split('.'); if (parts.length !== 3 || token.length > 4096) throw new Error('bicim');
    const dec = s => JSON.parse(new TextDecoder().decode(b64uDec(s)));
    const head = dec(parts[0]), cl = dec(parts[1]);
    if (head.alg !== 'RS256') throw new Error('alg');
    const url = prov === 'google' ? 'https://www.googleapis.com/oauth2/v3/certs' : 'https://appleid.apple.com/auth/keys';
    let keys = await this.jwks(url), jwk = keys.find(k => k.kid === head.kid);
    if (!jwk) { delete this._jw[url]; keys = await this.jwks(url); jwk = keys.find(k => k.kid === head.kid); }
    if (!jwk) throw new Error('kid');
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uDec(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!ok) throw new Error('imza');
    const now = Date.now() / 1000;
    if (!(cl.exp > now - 60) || (cl.iat && cl.iat > now + 300)) throw new Error('sure');
    const aud = Array.isArray(cl.aud) ? cl.aud : [cl.aud];
    if (prov === 'google') {
      if (cl.iss !== 'accounts.google.com' && cl.iss !== 'https://accounts.google.com') throw new Error('iss');
      const a = await this.authCfg(), ok2 = [a.gWeb, a.gIos].filter(Boolean);
      if (!aud.some(x => ok2.includes(x))) throw new Error('aud');
    } else {
      if (cl.iss !== 'https://appleid.apple.com') throw new Error('iss');
      if (!aud.includes(APNS_TOPIC)) throw new Error('aud');
    }
    if (!cl.sub || String(cl.sub).length > 255) throw new Error('sub');
    return cl;
  }
  async userList(url) {
    const st = this.ctx.storage, q = (url.searchParams.get('q') || '').trim(), qf = fold(q), ql = q.toLowerCase(), qd = q.replace(/\D/g, '');
    const only = url.searchParams.get('kayitli') === '1', now = Date.now();
    const all = await st.list({ prefix: 'p:' }), rows = []; let total = 0, acc = 0;
    for (const [, me] of all) {
      total++; if (me.acc) acc++;
      if (only && !me.acc) continue;
      if (q && !((qf && fold(me.name || '').includes(qf)) || (me.email && me.email.includes(ql)) || (qd.length >= 3 && (me.phone || '').replace(/\D/g, '').includes(qd)))) continue;
      rows.push({ pid: me.pid, name: me.name, email: me.email || '', phone: me.phone || '', acc: !!me.acc, via: me.via || '', google: !!me.gg, apple: !!me.aa, pass: !!me.ph, reg: me.reg || 0, seen: me.seen || 0 });
    }
    rows.sort((a, b) => (b.acc - a.acc) || (b.reg - a.reg) || (b.seen - a.seen));
    const page = rows.slice(0, 300);
    for (const r of page) { const g = await st.get('g:' + r.pid); r.grant = g && (!g.exp || g.exp > now) ? { exp: g.exp || 0 } : null; }
    return json({ ok: true, total, acc, found: rows.length, rows: page });
  }

  async avail(url) {
    const c = checkName(url.searchParams.get('ad')); if (!c.ok) return json({ ok: true, valid: false, free: false, why: c.why });
    const pid = url.searchParams.get('pid') || '', owner = await this.ctx.storage.get('n:' + c.key);
    const free = !owner || owner.pid === pid || (!owner.acc && Date.now() - (owner.seen || 0) > NAME_TTL);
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
      await st.put({ ['p:' + pid]: rec, ['n:' + c.key]: nrec(rec, now) });
      return json({ ok: true, name: c.name, tok: me.tok });
    }
    if (me && now - (me.ch || 0) < 5e3) return json({ error: 'slow' }, 429);              // ad değiştirmeyi art arda yapma
    const owner = await st.get('n:' + c.key);
    if (owner && owner.pid !== pid && (owner.acc || now - (owner.seen || 0) < NAME_TTL)) return json({ error: 'taken' }, 409);
    if (owner && owner.pid !== pid) await st.delete('p:' + owner.pid);                    // çok eski ad: eski sahibinden alınır
    if (me) await st.delete('n:' + me.key);
    const tok = me && me.tok ? me.tok : newTok();
    const rec = Object.assign({}, me || {}, { pid, name: c.name, key: c.key, tok, seen: now, ch: now });
    await st.put({ ['p:' + pid]: rec, ['n:' + c.key]: nrec(rec, now) });
    return json({ ok: true, name: c.name, tok });
  }

  async who(b) {
    if (!b || !PID.test(String(b.pid || '')) || !TOK.test(String(b.tok || ''))) return json({ ok: false }, 200);
    const me = await this.ctx.storage.get('p:' + b.pid);
    if (!me || !safeEq(me.tok, b.tok)) return json({ ok: false }, 200);
    const now = Date.now();
    if (now - (me.seen || 0) > 3600e3) { me.seen = now; await this.ctx.storage.put({ ['p:' + b.pid]: me, ['n:' + me.key]: nrec(me, now) }); }
    return json({ ok: true, name: me.name });
  }

  /* ---- oda dizini (bellekte; odalar canlıyken kendilerini bildirir) ---- */
  sweep() { const now = Date.now(); for (const [id, r] of this.rooms) if (now - r.ts > 150e3) this.rooms.delete(id); }
  put(b) {
    if (!b || !/^\d{4,6}$/.test(String(b.id))) return json({ ok: false });
    this.rooms.set(String(b.id), { id: String(b.id), host: String(b.host || ''), hostPid: String(b.hostPid || ''), n: b.n | 0, max: b.max | 0, lock: !!b.lock, pub: !!b.pub, st: String(b.st || 'lobby'), course: b.course | 0, game: gameOf(b.game), ts: Date.now() });
    return json({ ok: true });
  }
  list() {
    this.sweep();
    const rows = [...this.rooms.values()].filter(r => r.pub && r.n > 0).sort((a, b) => (a.st === 'lobby' ? 0 : 1) - (b.st === 'lobby' ? 0 : 1) || b.ts - a.ts).slice(0, 60)
      .map(r => ({ id: r.id, host: r.host, n: r.n, max: r.max, lock: r.lock, st: r.st, course: r.course, game: r.game || 'tikir-kule' }));
    return json({ ok: true, rooms: rows });
  }
  info(id) {
    this.sweep(); const r = this.rooms.get(id);
    if (!r) return json({ ok: false, error: 'nf' }, 404);
    return json({ ok: true, id: r.id, host: r.host, n: r.n, max: r.max, lock: r.lock, st: r.st, course: r.course, game: r.game || 'tikir-kule' });
  }
  async create(b) {
    if (!b || !PID.test(String(b.pid || ''))) return json({ error: 'pid' }, 400);
    const me = await this.ctx.storage.get('p:' + b.pid);
    if (!me || !TOK.test(String(b.tok || '')) || !safeEq(me.tok, b.tok)) return json({ error: 'auth' }, 403);
    this.sweep();
    for (const r of this.rooms.values()) if (r.hostPid === b.pid) return json({ error: 'has', id: r.id }, 409);   // zaten bir odan var
    const pass = String(b.pass || '').slice(0, 12), max = Math.min(MAX_PLAYERS, Math.max(2, b.max | 0 || MAX_PLAYERS));
    const game = gameOf(b.game), cfg = await this.cfg(), course = game === 'box-ring' ? 0 : roomPick(cfg, b.course | 0), len = game === 'box-ring' ? LEN_DEF : roomLen(cfg, course);
    for (let k = 0; k < 8; k++) {
      const id = String(1000 + Math.floor(Math.random() * 9000));
      if (this.rooms.has(id)) continue;
      const r = await stubOf(this.env.ROOMS, 'r' + id).fetch('https://room/init', { method: 'POST', body: JSON.stringify({ id, hostPid: b.pid, host: me.name, pass, max, pub: b.pub !== false, course, len, game }) });
      if (r.status === 200) {
        this.rooms.set(id, { id, host: me.name, hostPid: b.pid, n: 0, max, lock: !!pass, pub: b.pub !== false, st: 'lobby', course, game, ts: Date.now() });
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
  reset() { this.cfg = null; this.starting = false; this.players = new Map(); this.st = 'lobby'; this.seed = 1; this.t0 = 0; this.finN = 0; this.deadline = 0; this.banned = new Set(); this.dirty = false; this.last = null; this.hostName = ''; this.tgo = 0; this.koN = 0; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/init' && req.method === 'POST') {
      if (this.cfg) return json({ error: 'exists' }, 409);
      const b = await readJson(req); if (!b) return json({ error: 'json' }, 400);
      this.cfg = { id: String(b.id), hostPid: b.hostPid, pass: String(b.pass || ''), max: b.max | 0 || MAX_PLAYERS, pub: b.pub !== false, course: b.course | 0, len: b.len | 0 || LEN_DEF, game: gameOf(b.game) };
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
      p = { zrT: 0, zrN: 0, pid, name: who.name, ws, slot, away: 0, seen: Date.now(), w: 0, x: 0, y: 0, z: 0, yaw: 0, c: 0, f: 0, fin: null, lastP: 0, joined: Date.now(), vc: 0, sigT: 0, sigN: 0, vcT: 0, hp: BOX_HP, ko: 0, out: 0, kos: 0, dmg: 0, hitT: {} };
      this.players.set(pid, p);
    }
    this.send(p, { t: 'hi', you: pid, room: this.snap() });
    if (this.st === 'race') this.send(p, { t: 'go', in: 0, game: this.cfg.game, course: this.cfg.course, len: this.cfg.len, seed: this.seed, rejoin: true, ms: Date.now() - this.t0, hp: p.hp, ko: p.ko });
    else if (this.st === 'count') this.send(p, { t: 'go', in: Math.max(0, this.tgo - Date.now()), game: this.cfg.game, course: this.cfg.course, len: this.cfg.len, seed: this.seed });
    this.broadcastRoom(); this.report();
    if (!this.tickTimer) this.tickTimer = setInterval(() => this.tick(), this.cfg.game === 'box-ring' ? 70 : 100);
    if (!this.reportTimer) this.reportTimer = setInterval(() => this.report(), 25e3);
    return p;
  }

  snap() {
    const c = this.cfg;
    return { id: c.id, game: c.game, lock: !!c.pass, max: c.max, pub: c.pub, host: c.hostPid, st: this.st, course: c.course, len: c.len, players: [...this.players.values()].map(p => ({ pid: p.pid, name: p.name, slot: p.slot, away: p.away ? 1 : 0, w: p.w, v: p.vc ? 1 : 0 })) };
  }
  broadcastRoom() { this.all({ t: 'room', room: this.snap() }); }
  report() {
    if (!this.cfg) return;
    const c = this.cfg, host = this.players.get(c.hostPid);
    try { stubOf(this.env.REGISTRY, 'main').fetch('https://r/_put', { method: 'POST', body: JSON.stringify({ id: c.id, host: host ? host.name : this.hostName, hostPid: c.hostPid, n: this.players.size, max: c.max, lock: !!c.pass, pub: c.pub, st: this.st, course: c.course, game: c.game }) }); } catch (e) { /* geç */ }
  }

  /* ---- oyuncu ayrıldı / koptu ---- */
  drop(p, final) {
    if (final) { this.players.delete(p.pid); try { p.ws && p.ws.close(1000, 'bye'); } catch (e) { /* geç */ } p.ws = null; this.afterLeave(); return; }
    p.away = Date.now(); p.ws = null;                                                      // kısa süre yer tutulur (iOS arka plan, ağ değişimi)
    this.broadcastRoom();
    if (this.st === 'race' && this.cfg && this.cfg.game === 'box-ring') this.checkEnd();          // box: bağlantısı kopan maçtan düşer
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
      case 'hit': {                                                                        // Box ringi: vuruş bildirimi. Hasarı ve elenmeyi sunucu belirler
        if (this.cfg.game !== 'box-ring' || this.st !== 'race' || p.ko || p.away) return;
        const mv = BOX_MV[m.k | 0], q = [...this.players.values()].find(x => x.slot === (m.to | 0));
        if (!mv || !q || q === p || q.ko || q.away) return;
        const now = Date.now(); if (now - (p.hitT[m.k | 0] || 0) < mv.cd) return; p.hitT[m.k | 0] = now;
        if (Math.hypot(p.x - q.x, p.z - q.z) > mv.r) return;                               // çok uzaktan vuruş olmaz
        q.hp = Math.max(0, q.hp - mv.d); p.dmg += mv.d;
        const ko = q.hp <= 0;
        if (ko) { q.ko = 1; q.out = ++this.koN; p.kos++; }
        this.all({ t: 'hit', f: p.slot, to: q.slot, k: m.k | 0, hp: q.hp, ko: ko ? 1 : 0 });
        if (ko) this.checkEnd();
        return;
      }
      case 'zr': {                                                                         // Zombi Gecesi oyun verisi: kurucudan herkese, diğerlerinden yalnız kurucuya
        if (this.cfg.game !== ZG || this.st !== 'race') return;
        const now = Date.now(); if (now - p.zrT >= 1000) { p.zrT = now; p.zrN = 0; } if (++p.zrN > 40) return;
        const d = m.d; if (!d || typeof d !== 'object') return; const raw = JSON.stringify(d); if (raw.length > 24000) return;
        p.seen = now;
        if (host) { for (const q of this.players.values()) if (q !== p && q.ws && !q.away) this.send(q, { t: 'zr', from: p.slot, d }); }
        else { const h = this.players.get(this.cfg.hostPid); if (h && h.ws && !h.away) this.send(h, { t: 'zr', from: p.slot, d }); if (d.k === 'g') for (const q of this.players.values()) if (q !== p && q !== h && q.ws && !q.away) this.send(q, { t: 'zr', from: p.slot, d }); }
        return;
      }
      case 'kr': {                                                                         // Go-Kart oyun verisi (bot konumları, kullanılan eşyalar): herkese aktarılır
        if (this.cfg.game !== KG || (this.st !== 'race' && this.st !== 'count')) return;
        const now = Date.now(); if (now - p.zrT >= 1000) { p.zrT = now; p.zrN = 0; } if (++p.zrN > 30) return;
        const d = m.d; if (!d || typeof d !== 'object') return; if (JSON.stringify(d).length > 4000) return;
        p.seen = now;
        for (const q of this.players.values()) if (q !== p && q.ws && !q.away) this.send(q, { t: 'kr', from: p.slot, d });
        return;
      }
      case 'zend': {                                                                       // kurucu: herkes öldü ya da 100 tur bitti
        if (this.cfg.game !== ZG || !host || this.st !== 'race') return;
        const sb = Array.isArray(m.sb) ? m.sb.slice(0, 10).filter(r => Array.isArray(r)).map(r => [Math.max(0, Math.min(9, r[0] | 0)), Math.max(0, Math.min(1e6, r[1] | 0)), Math.max(0, Math.min(1e8, r[2] | 0)), Math.max(0, Math.min(999, r[3] | 0))]) : [];
        this.endZombi(Math.max(1, Math.min(100, m.round | 0)), Math.max(0, m.score | 0), !!m.win, sb); return;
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
    const box = this.cfg.game === 'box-ring';
    if (box && [...this.players.values()].filter(x => !x.away).length < 2) { const h = this.players.get(this.cfg.hostPid); if (h) this.send(h, { t: 'tip', c: 'need2' }); return; }
    this.st = 'count'; this.seed = 1 + Math.floor(Math.random() * 99999); this.finN = 0; this.deadline = 0; this.tgo = Date.now() + 3000; this.koN = 0;
    for (const p of this.players.values()) { p.fin = null; p.rank = 0; p.c = 0; p.f = 0; p.hp = BOX_HP; p.ko = 0; p.out = 0; p.kos = 0; p.dmg = 0; p.hitT = {}; }
    this.all({ t: 'go', in: 3000, game: this.cfg.game, course: this.cfg.course, len: this.cfg.len, seed: this.seed });
    this.broadcastRoom(); this.report();
    this.after(3000, () => { if (this.st === 'count') { this.st = 'race'; this.t0 = Date.now(); this.broadcastRoom(); this.report(); } });
  }
  tick() {
    if (!this.cfg) return;
    const now = Date.now();
    if (this.st === 'race' || this.st === 'count') {
      if (this.dirty) {
        this.dirty = false; const rows = [];
        for (const p of this.players.values()) if (!p.away) rows.push(this.cfg.game === 'box-ring' ? [p.slot, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.yaw.toFixed(2), p.hp, p.f, p.ko ? 1 : 0] : [p.slot, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.yaw.toFixed(2), p.c, p.f, p.fin == null ? 0 : 1]);
        if (rows.length > 1) this.all({ t: 's', p: rows });
      }
      if (this.st === 'race' && this.cfg.game === 'box-ring') { if (now - this.t0 > BOX_TIME) this.endBox(); }
      else if (this.st === 'race' && this.cfg.game === ZG) { if (now - this.t0 > 3 * 3600e3) this.endZombi(0, 0, false); }
      else if (this.st === 'race' && ((this.deadline && now > this.deadline) || now - this.t0 > 15 * 60e3)) this.endRace();
    }
    for (const p of this.players.values()) if (p.ws && now - p.seen > 40e3) { p.seen = now; try { p.ws.close(4004, 'idle'); } catch (e) { /* geç */ } }      // sessiz bağlantı
  }
  checkEnd() {
    if (this.st !== 'race') return;
    if (this.cfg.game === 'box-ring') { if ([...this.players.values()].filter(p => !p.ko && !p.away).length <= 1) this.endBox(); return; }
    if (this.cfg.game === ZG) { if (![...this.players.values()].some(p => !p.away)) this.endZombi(0, 0, false); return; }
    const live = [...this.players.values()].filter(p => !p.away);
    if (!live.length || live.every(p => p.fin != null)) this.endRace();
  }
  endBox() {                                                                                // son ayakta kalan kazanır; süre dolarsa en çok canı olan
    if (this.st !== 'race') return;
    const rows = [...this.players.values()].map(p => ({ pid: p.pid, name: p.name, slot: p.slot, hp: p.hp, kos: p.kos, dmg: p.dmg, ko: p.ko, out: p.out, away: p.away ? 1 : 0 }))
      .sort((a, b) => (a.ko !== b.ko ? a.ko - b.ko : a.ko ? b.out - a.out : (b.away ? 0 : 1) - (a.away ? 0 : 1) || b.hp - a.hp || b.dmg - a.dmg));
    rows.forEach((r, i) => { r.rank = i + 1; });
    const win = rows.length && !rows[0].ko && !rows[0].away ? rows[0].pid : null;
    if (win) { const w = this.players.get(win); if (w) w.w++; }
    this.st = 'lobby'; this.last = rows;
    this.all({ t: 'end', game: 'box-ring', res: rows.map(r => ({ pid: r.pid, name: r.name, slot: r.slot, hp: r.hp, kos: r.kos, dmg: r.dmg, rank: r.rank })), win }); this.broadcastRoom(); this.report();
  }
  endZombi(round, score, win, sb) {                                                         // takım oyunu; sıralama: öldürülen zombi (kurucunun saydığı)
    if (this.st !== 'race') return;
    sb = sb || [];
    const rows = [...this.players.values()].map(p => { const r = sb.find(x => x[0] === p.slot) || [p.slot, 0, 0, 0]; return { pid: p.pid, name: p.name, slot: p.slot, kills: r[1], boss: r[2], deaths: r[3] }; })
      .sort((a, b) => b.kills - a.kills || b.boss - a.boss || a.deaths - b.deaths);
    rows.forEach((r, i) => { r.rank = i + 1; });
    if (win) for (const p of this.players.values()) p.w++;
    this.st = 'lobby'; this.last = null;
    this.all({ t: 'end', game: ZG, round, score, win: win ? 1 : 0, res: rows, sb }); this.broadcastRoom(); this.report();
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
      if (p === '/ad' || p === '/odalar' || p === '/oda' || p === '/config' || p === '/uyelik' || p === '/bildirim/kayit' || p.startsWith('/admin/') || p.startsWith('/hesap/') || /^\/oda\/\d{4,6}$/.test(p)) {
        const r = await stubOf(env.REGISTRY, 'main').fetch(req);
        return new Response(r.body, { status: r.status, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': r.headers.get('cache-control') || 'no-store' }, CORS) });
      }
      const m = /^\/ws\/(\d{4,6})$/.exec(p);
      if (m) {
        if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'ws' }, 426);
        return stubOf(env.ROOMS, 'r' + m[1]).fetch(req);
      }
      if (p === '/') return new Response('TikGames oda sunucusu', { status: 200, headers: CORS });
      return json({ error: 'nf' }, 404);
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
  }
};
