/* Tıkır Kule: yayın aktarma sunucusu (Cloudflare Worker).
 *
 * Uygulama (iPhone) bu sunucuya WebSocket ile bağlanır ve ilk mesajda Apple'ın imzaladığı abonelik belgesini (JWS) ile
 * TikTok kullanıcı adını yollar. Sunucu:
 *   1) belgenin Apple imzasını, süresini, uygulama kimliğini ve ürünü doğrular (abonelik yoksa bağlanmaz),
 *   2) Eulerstream'e (wss://ws.eulerstream.com) kendi API anahtarıyla bağlanır (anahtar uygulamada durmaz),
 *   3) yayından yalnız HEDİYE olaylarını sadeleştirip uygulamaya iletir.
 *
 * Gizli değerler (Cloudflare > Worker > Settings > Variables and Secrets):
 *   EULER_KEY      (Secret, zorunlu)  Eulerstream API anahtarı
 *   BUNDLE_ID      (isteğe bağlı)     varsayılan com.tikirkule.oyun
 *   PRODUCT_IDS    (isteğe bağlı)     virgüllü ürün kimlikleri, varsayılan com.tikirkule.oyun.yayin_aylik,com.tikirkule.oyun.box_yayin_aylik,com.tikirkule.oyun.kar_yayin_aylik,com.tikirkule.oyun.zombi_yayin_aylik,com.tikirkule.oyun.halay_yayin_aylik (oyuna özel abonelikler)
 *   ALLOW_SANDBOX  (isteğe bağlı)     "0": TestFlight / App Review (Sandbox) abonelikleri reddedilir (varsayılan: kabul)
 *   MAX_CONN       (isteğe bağlı)     bu sunucunun aynı anda açabileceği yayın sayısı, varsayılan 90
 *   DEBUG          (isteğe bağlı)     "1": ilk gelen Euler mesajlarını günlüğe yazar (biçimi görmek için)
 *   ODA_URL        (isteğe bağlı)     yönetici ücretsiz üyeliğini sormak için oda sunucusu, varsayılan https://tikir-oda.iboloradd.workers.dev
 *   ODA            (isteğe bağlı)     oda sunucusuna Service binding (varsa ODA_URL yerine bu kullanılır)
 */

const APPLE_ROOT_G3_SHA256 = '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179';
const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2', ecdsaSha384: '1.2.840.10045.4.3.3',
  p256: '1.2.840.10045.3.1.7', p384: '1.3.132.0.34',
  leafMark: '1.2.840.113635.100.6.11.1', // App Store alındı imzalama sertifikası
  interMark: '1.2.840.113635.100.6.2.1' // Apple Worldwide Developer Relations ara sertifikası
};
const NAME = /^[A-Za-z0-9._]{2,24}$/;
const EULER = 'https://ws.eulerstream.com/';

/* ---------- küçük yardımcılar ---------- */
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = s => { const t = atob(s.replace(/-/g, '+').replace(/_/g, '/')); const u = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i); return u; };
const hex = u => [...new Uint8Array(u)].map(x => x.toString(16).padStart(2, '0')).join('');
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/* ---------- DER çözümleyici (yalnız sertifikadan gereken alanlar) ---------- */
function node(buf, off) {
  if (off + 2 > buf.length) throw new Error('der');
  const tag = buf[off]; let len = buf[off + 1], hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f; if (n < 1 || n > 4 || off + 2 + n > buf.length) throw new Error('der');
    len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i]; hdr = 2 + n;
  }
  if (off + hdr + len > buf.length) throw new Error('der');
  return { tag, start: off, vs: off + hdr, end: off + hdr + len };
}
function kids(buf, n) { const out = []; for (let p = n.vs; p < n.end;) { const k = node(buf, p); out.push(k); p = k.end; } return out; }
function oid(buf, n) {
  const b = buf.subarray(n.vs, n.end), out = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { out.push(v); v = 0; } }
  return out.join('.');
}
function time(buf, n) {
  const s = dec.decode(buf.subarray(n.vs, n.end));
  const m = n.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s) : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s);
  if (!m) throw new Error('time');
  let y = +m[1]; if (n.tag === 0x17) y += y >= 50 ? 1900 : 2000;
  return Date.UTC(y, +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}
function cert(der) {
  const top = node(der, 0), [tbs, algo, sig] = kids(der, top);
  const t = kids(der, tbs); let i = 0;
  if (t[0].tag === 0xa0) i++; // sürüm
  const validity = kids(der, t[i + 3]), spki = t[i + 5];
  const ap = kids(der, kids(der, spki)[0]);
  const exts = new Set();
  // uzantılar: [3] { SEQUENCE { SEQUENCE { OID, [BOOLEAN], OCTET STRING } ... } }
  const ex = t.slice(i + 6).find(x => x.tag === 0xa3);
  if (ex) { const list = kids(der, kids(der, ex)[0]); for (const e of list) exts.add(oid(der, kids(der, e)[0])); }
  return {
    tbs: der.subarray(tbs.start, tbs.end),
    sigAlg: oid(der, kids(der, algo)[0]),
    sig: der.subarray(sig.vs + 1, sig.end), // BIT STRING: ilk bayt kullanılmayan bit sayısı
    spki: der.subarray(spki.start, spki.end),
    curve: oid(der, ap[1]), keyAlg: oid(der, ap[0]),
    from: time(der, validity[0]), to: time(der, validity[1]), exts
  };
}
// X.509'daki DER imza (SEQ{r,s}) -> WebCrypto'nun beklediği ham r||s
function rawSig(der, size) {
  const [r, s] = kids(der, node(der, 0)), out = new Uint8Array(size * 2);
  for (const [k, n] of [[0, r], [1, s]]) {
    let b = der.subarray(n.vs, n.end); while (b.length > size && b[0] === 0) b = b.subarray(1);
    if (b.length > size) throw new Error('sig');
    out.set(b, k * size + size - b.length);
  }
  return out;
}
async function importKey(c) {
  const namedCurve = c.curve === OID.p256 ? 'P-256' : c.curve === OID.p384 ? 'P-384' : null;
  if (!namedCurve) throw new Error('curve');
  return { key: await crypto.subtle.importKey('spki', c.spki, { name: 'ECDSA', namedCurve }, false, ['verify']), size: namedCurve === 'P-256' ? 32 : 48 };
}
// c, imzayı veren sertifika (issuer) tarafından imzalanmış mı
async function signedBy(c, issuer) {
  const hash = c.sigAlg === OID.ecdsaSha256 ? 'SHA-256' : c.sigAlg === OID.ecdsaSha384 ? 'SHA-384' : null;
  if (!hash) throw new Error('sigalg');
  const { key, size } = await importKey(issuer);
  return crypto.subtle.verify({ name: 'ECDSA', hash }, key, rawSig(c.sig, size), c.tbs);
}

/* ---------- Apple abonelik belgesi (JWS) doğrulaması ---------- */
async function verifyJws(jws, env = {}) {
  const parts = String(jws || '').split('.');
  if (parts.length !== 3 || jws.length > 12000) throw new Error('biçim');
  const header = JSON.parse(dec.decode(b64(parts[0])));
  if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length < 3) throw new Error('başlık');
  const chain = header.x5c.slice(0, 3).map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0)));
  // kök sertifika Apple Root CA - G3 olmalı (parmak izi sabit)
  const want = String(env.APPLE_ROOT_SHA256 || APPLE_ROOT_G3_SHA256).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex(await crypto.subtle.digest('SHA-256', chain[2])) !== want) throw new Error('kök');
  const [leaf, inter, root] = chain.map(cert);
  if (!leaf.exts.has(OID.leafMark) || !inter.exts.has(OID.interMark)) throw new Error('apple işareti');
  if (!(await signedBy(leaf, inter)) || !(await signedBy(inter, root))) throw new Error('zincir');
  // belge imzası (ES256, ham r||s) yaprak sertifikanın anahtarıyla
  const { key } = await importKey(leaf);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64(parts[2]), enc.encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new Error('imza');
  const p = JSON.parse(dec.decode(b64(parts[1])));
  // sertifikalar belgenin imzalandığı anda geçerli olmalı (yoksa şimdi)
  const at = Number(p.signedDate) || Date.now();
  for (const c of [leaf, inter]) if (at < c.from || at > c.to) throw new Error('sertifika süresi');
  const bundle = env.BUNDLE_ID || 'com.tikirkule.oyun';
  const products = String(env.PRODUCT_IDS || 'com.tikirkule.oyun.yayin_aylik,com.tikirkule.oyun.box_yayin_aylik,com.tikirkule.oyun.kar_yayin_aylik,com.tikirkule.oyun.zombi_yayin_aylik,com.tikirkule.oyun.halay_yayin_aylik').split(',').map(s => s.trim());
  if (p.bundleId !== bundle) throw new Error('uygulama');
  if (!products.includes(p.productId)) throw new Error('ürün');
  if (p.revocationDate) throw new Error('iptal');
  if (!(Number(p.expiresDate) > Date.now())) throw new Error('süre bitti');
  const sandbox = p.environment && p.environment !== 'Production';
  if (sandbox && env.ALLOW_SANDBOX === '0') throw new Error('sandbox kapalı');
  if (!p.originalTransactionId) throw new Error('işlem');
  return { id: String(p.originalTransactionId), exp: Number(p.expiresDate), product: p.productId, env: p.environment || '' };
}
globalThis.hamamVerify = verifyJws; // yalnız deneme için
globalThis.hamamEntitle = (m, env) => entitle(m, env); // yalnız deneme için (aşağıda tanımlı; çağrılınca çözülür)

/* ---------- Yöneticinin verdiği ücretsiz üyelik ----------
   Oyun sunucusuna (POST /uyelik {pid,tok}) sorulur. Süresiz üyelik de en çok 1 saatlik kiralama verir; istemci düzenli yeniler,
   üyelik silinirse bağlantı en geç bir saat sonra kapanır. Ayar: ODA_URL (varsayılan canlı oda sunucusu) ya da ODA servis bağlantısı. */
async function grantOf(pid, tok, env = {}) {
  pid = String(pid || ''); tok = String(tok || '');
  if (!pid || !tok || pid.length > 64 || tok.length > 128) throw new Error('kimlik yok');
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pid, tok }) };
  const res = env.ODA && typeof env.ODA.fetch === 'function'
    ? await env.ODA.fetch('https://oda/uyelik', init)
    : await fetch(String(env.ODA_URL || 'https://tikir-oda.iboloradd.workers.dev').replace(/\/+$/, '') + '/uyelik', init);
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || !j.ok || !j.grant) throw new Error('üyelik yok');
  return { id: 'g:' + pid, exp: Number(j.exp) || Date.now() + 3600e3, product: 'grant', env: 'grant' };
}
/* Apple belgesi geçerliyse o; değilse yönetici üyeliği */
async function entitle(m, env) {
  let err;
  if (m.jws) { try { return await verifyJws(m.jws, env); } catch (e) { err = e; } }
  if (m.pid && m.tok) { try { return await grantOf(m.pid, m.tok, env); } catch (e) { err = err || e; } }
  throw err || new Error('abonelik yok');
}

/* ---------- Eulerstream mesajını uygulamanın okuduğu düz biçime çevirir ---------- */
const pick = (...v) => v.find(x => x !== undefined && x !== null && x !== '');
/* profil resmi adresi: kullanıcı nesnesinin her biçiminden (düz yazı, dizi, { urls | url | urlList }, avatarThumb…) https olanı, mümkünse .heic olmayanı seçer */
function picOf(...vals) {
  const bad = /badge|fans|medal|honor|border|frame|gift|sticker|rank/i;
  const grab = re => {
    const out = [];
    const walk = (v, d, ok) => {
      if (!v || d > 5) return;
      if (typeof v === 'string') { if (ok && /^https?:\/\//i.test(v)) out.push(v.replace(/^http:/i, 'https:')); }
      else if (Array.isArray(v)) v.forEach(x => walk(x, d + 1, ok));
      else if (typeof v === 'object') for (const k of Object.keys(v)) { if (!bad.test(k)) walk(v[k], d + 1, ok || re.test(k)); }
    };
    vals.forEach(v => walk(v, 0, typeof v === 'string'));
    return out;
  };
  let l = grab(/profile.?pic|avatar/i); if (!l.length) l = grab(/pic|thumb|image/i);
  return (l.find(x => !/\.heic/i.test(x)) || l[0] || '').slice(0, 1000);
}
function flat(d) {
  const g = d.gift || d.giftDetails || d.extendedGiftInfo || {}, u = d.user || d.sender || d.fromUser || {};
  const end = pick(d.repeatEnd, g.repeatEnd, g.repeat_end, d.isRepeatEnd);
  const pic = picOf(d.pic, d.profilePictureUrl, u.profilePictureUrl, u.profilePicture, d.profilePicture, u);
  if (!pic) console.log('profil resmi yok; kullanıcı alanları: ' + Object.keys(u).slice(0, 30).join(','));
  return {
    userId: pick(u.userId, u.id, d.userId, d.senderId), uniqueId: pick(u.uniqueId, u.unique_id, d.uniqueId),
    nickname: pick(u.nickname, u.displayName, d.nickname),
    pic: pic || undefined,
    giftId: pick(d.giftId, g.id, g.giftId, g.gift_id), giftName: pick(d.giftName, g.name, g.giftName),
    giftType: pick(d.giftType, g.giftType, g.gift_type, g.type),
    repeatCount: pick(d.repeatCount, d.comboCount, g.repeatCount, g.repeat_count, d.count),
    repeatEnd: end === undefined ? undefined : (end === true || end === 'true' || Number(end) === 1 ? 1 : 0),
    groupId: pick(d.groupId, g.groupId, g.group_id)
  };
}
const GIFT_TYPES = new Set(['gift', 'giftmessage', 'webcastgift', 'webcastgiftmessage', 'webcastgiftevent']);
const kindOf = m => String(pick(m.type, m.event, m.eventType, m.name, m.messageType) || '').toLowerCase().replace(/[^a-z]/g, '');
function* gifts(text, log) {
  let j; try { j = JSON.parse(text); } catch (e) { return; }
  const list = Array.isArray(j.messages) ? j.messages : Array.isArray(j) ? j : [j];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    if (log) log(m);
    const k = kindOf(m);
    if (GIFT_TYPES.has(k)) yield flat(m.data || m.payload || m);
    else if (CHAT_TYPES.has(k)) { const c = chat(m.data || m.payload || m); if (c) yield c; }
  }
}
/* yorumlar (Düğün Halayı: "katıl", "kadın", "erkek") — yalnız kısa metin ve kimlik aktarılır */
const CHAT_TYPES = new Set(['chat', 'chatmessage', 'webcastchatmessage', 'comment', 'webcastcomment']);
function chat(d) {
  const u = d.user || d.sender || {}, text = String(pick(d.comment, d.content, d.text, d.message) || '').slice(0, 120);
  if (!text) return null;
  const pic = picOf(d.pic, d.profilePictureUrl, u.profilePictureUrl, u.profilePicture, d.profilePicture, u);
  return { chat: 1, userId: pick(u.userId, u.id, d.userId), uniqueId: pick(u.uniqueId, u.unique_id, d.uniqueId), nickname: pick(u.nickname, u.displayName, d.nickname), pic: pic || undefined, comment: text };
}
// Eulerstream'in hata cümlelerinden uygulamaya anlaşılır bir kod çıkarır
function errCode(text) {
  const s = String(text).toLowerCase();
  if (/not.?found|invalid.?(user|unique)|no such user|does.?not.?exist/.test(s)) return 'user';
  if (/not.?live|offline|ended|room.?(id|not)|no.?stream/.test(s)) return 'offline';
  if (/limit|rate|concurr|capacity|too many|quota/.test(s)) return 'busy';
  return 'offline';
}

/* ---------- aktarma ---------- */
const taken = new Map(); // abonelik no -> açık oturum (aynı abonelik tek yayında)
let active = 0;

function session(server, env) {
  server.accept();
  let upstream = null, owner = '', exp = 0, expTimer = 0, ping = 0, closed = false, sent = 0, warned = false;
  const say = o => { try { server.send(JSON.stringify(o)); } catch (e) { /* kapandı */ } };
  const end = (code, why) => {
    if (closed) return; closed = true;
    clearTimeout(expTimer); clearTimeout(authTimer); clearInterval(ping);
    if (owner && taken.get(owner) === me) taken.delete(owner);
    if (upstream) { active--; try { upstream.close(1000, 'bitti'); } catch (e) { /* kapalı */ } }
    try { server.close(code, String(why || '').slice(0, 100)); } catch (e) { /* kapalı */ }
  };
  const fail = (code, message, close = 4000) => { console.log('kapatıldı:', code, close, message); say({ t: 'err', code, message }); end(close, code); };
  const me = { kick: () => fail('busy', 'Başka bir cihazda açıldı', 4009) };
  const authTimer = setTimeout(() => fail('server', 'Giriş zaman aşımı'), 10000);
  const watch = () => { // abonelik bitince bağlantıyı kapat (1 dk tolerans)
    clearTimeout(expTimer);
    const left = exp + (env.GRACE_MS === undefined ? 60000 : Number(env.GRACE_MS)) - Date.now();
    if (left <= 0) { fail('sub', 'Abonelik süresi doldu', 4001); return; }
    expTimer = setTimeout(watch, Math.min(left, 6 * 3600 * 1000));
  };

  server.addEventListener('message', async ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    try {
      if (m.t === 'renew' && owner) {
        const s = await entitle(m, env);
        if (s.id === owner) { exp = s.exp; watch(); }
        return;
      }
      if (m.t !== 'auth' || owner || closed) return;
      const user = String(m.user || '').replace(/^@+/, '');
      if (!NAME.test(user)) return fail('user', 'Kullanıcı adı geçersiz');
      let sub;
      try { sub = await entitle(m, env); } catch (e) { console.log('abonelik reddedildi:', e.message); return fail('sub', 'Abonelik doğrulanamadı', 4001); }
      if (!env.EULER_KEY) return fail('server', 'Sunucu ayarı eksik');
      if (active >= (Number(env.MAX_CONN) || 90)) return fail('busy', 'Sunucu şu an dolu');
      clearTimeout(authTimer);
      owner = sub.id; exp = sub.exp;
      const old = taken.get(owner); if (old) old.kick();
      taken.set(owner, me);
      watch();
      const res = await fetch(`${EULER}?uniqueId=${encodeURIComponent(user)}&apiKey=${encodeURIComponent(env.EULER_KEY)}`, { headers: { Upgrade: 'websocket' } });
      if (closed) { if (res.webSocket) { res.webSocket.accept(); res.webSocket.close(1000, 'bitti'); } return; }
      upstream = res.webSocket;
      if (!upstream) {
        const body = (await res.text().catch(() => '')).slice(0, 300);
        console.log('euler bağlanamadı:', res.status, body);
        const code = res.status === 404 ? 'user' : res.status === 429 ? 'busy' : res.status === 401 || res.status === 403 ? 'server' : errCode(body);
        return fail(code, code === 'server' ? 'Yayın hizmeti anahtarı geçersiz' : code === 'user' ? 'Kullanıcı bulunamadı' : code === 'busy' ? 'Yayın hizmeti dolu' : 'Yayın açık değil');
      }
      upstream.accept(); active++;
      upstream.addEventListener('message', e => {
        const text = typeof e.data === 'string' ? e.data : dec.decode(e.data);
        // tanı: yayın hizmetinden gelen hata/uyarı benzeri ilk iletiyi bir kez yaz (izleyici verisi içermeyen kısa iletiler)
        if (!warned && text.length < 400 && /error|fail|offline|live|limit|invalid|denied/i.test(text)) { warned = true; console.log('euler ileti:', text.slice(0, 200)); }
        for (const g of gifts(text, env.DEBUG === '1' && sent++ < 8 ? x => console.log('euler:', JSON.stringify(x).slice(0, 600)) : null)) say(g.chat ? { t: 'chat', data: g } : { t: 'gift', data: g });
      });
      upstream.addEventListener('close', e => { if (!closed) { console.log('euler kapandı:', e.code, String(e.reason || '').slice(0, 120)); active--; upstream = null; fail('offline', 'Yayın bağlantısı koptu', 4003); } });
      upstream.addEventListener('error', () => { if (!closed) { console.log('euler hata'); active--; upstream = null; fail('offline', 'Yayın bağlantısı koptu', 4003); } });
      console.log('hazır:', sub.env || '');
      say({ t: 'ready', user });
      ping = setInterval(() => say({ t: 'ping' }), 25000);
    } catch (e) { console.log('hata:', e && e.message); fail('server', 'Sunucu hatası', 4002); }
  });
  server.addEventListener('close', () => end(1000, ''));
  server.addEventListener('error', () => end(1011, ''));
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return new Response(JSON.stringify({ ok: true, active, key: !!env.EULER_KEY, sandbox: env.ALLOW_SANDBOX !== '0' }), { headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/live' && req.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      session(pair[1], env);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response('Tıkır Kule yayın aktarması', { status: 200 });
  }
};
