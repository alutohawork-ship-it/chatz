// Chat-Z · Cloudflare Worker + Supabase
// Secret (wrangler secret put ...): SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY, BOT_KEY
// Var biasa: ALLOW_ORIGIN (mis. https://chat-z.pages.dev), ADMIN_PHONES (mis. +628123456789,+60123456789)

const DEFAULT_CHATS = ['ch_signal', 'gr_vip'];

export default {
  async fetch(req, env) {
    const url = new URL(req.url), cors = {
      'Access-Control-Allow-Origin': env.ALLOW_ORIGIN || '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Bot-Key',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Vary': 'Origin'
    };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...cors } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const p = url.pathname, body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      if (p === '/chatz/otp/request') return out(await otpRequest(env, body));
      if (p === '/chatz/otp/verify') return out(await otpVerify(env, body));
      if (p === '/chatz/bot/signal') return out(await botSignal(env, req, body));
      if (p === '/chatz/bot/update') return out(await botUpdate(env, req, body));
      const me = await authUser(env, req);
      if (p === '/chatz/sync') return out(await sync(env, me, Number(url.searchParams.get('since')) || 0));
      if (p === '/chatz/send') return out(await send(env, me, body));
      return out({ ok: false, msg: 'Tidak ditemukan' }, 404);
    } catch (e) {
      const s = e.status || 500;
      return out({ ok: false, msg: s === 500 ? 'Terjadi kesalahan server' : e.message }, s);
    }
  }
};

const fail = (status, msg) => Object.assign(new Error(msg), { status });
const normPhone = v => { const d = String(v || '').replace(/[^\d+]/g, ''); const p = d.startsWith('+') ? d : '+' + d; if (!/^\+\d{8,15}$/.test(p)) throw fail(400, 'Nomor ponsel tidak valid'); return p; };

// ---------- Supabase ----------
async function db(env, path, { method = 'GET', body, prefer } = {}) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) }
  });
  const t = await r.text();
  if (!r.ok) throw new Error('db ' + r.status + ' ' + t.slice(0, 160));
  return t ? JSON.parse(t) : null;
}
async function authCall(env, path, payload) {
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/${path}`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail(r.status === 429 ? 429 : 400, r.status === 429 ? 'Terlalu sering meminta kode. Coba lagi beberapa menit lagi.' : (j.msg || j.error_description || 'Verifikasi gagal'));
  return j;
}

// ---------- Login nomor ponsel (OTP SMS via Supabase Auth) ----------
async function otpRequest(env, b) {
  await authCall(env, 'otp', { phone: normPhone(b.phone), create_user: true });
  return { ok: true };
}
async function otpVerify(env, b) {
  const phone = normPhone(b.phone), name = String(b.name || '').trim().slice(0, 30) || phone;
  const j = await authCall(env, 'verify', { type: 'sms', phone, token: String(b.code || '').trim() });
  const uid = j.user && j.user.id; if (!uid || !j.access_token) throw fail(400, 'Kode salah atau kedaluwarsa');
  await db(env, 'profiles?on_conflict=id', { method: 'POST', prefer: 'resolution=ignore-duplicates', body: { id: uid, phone, name } });
  const admins = String(env.ADMIN_PHONES || '').split(',').map(s => s.trim());
  await db(env, 'members?on_conflict=chat_id,user_id', { method: 'POST', prefer: 'resolution=ignore-duplicates',
    body: DEFAULT_CHATS.map(c => ({ chat_id: c, user_id: uid, role: admins.includes(phone) ? 'admin' : 'member' })) });
  const prof = (await db(env, `profiles?id=eq.${uid}&select=name`))[0];
  const me = { id: uid, phone, name: prof ? prof.name : name };
  const chats = await chatsOf(env, uid);
  return { ok: true, token: j.access_token, user: me, chats, msgs: await recent(env, chats) };
}
async function authUser(env, req) {
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) throw fail(401, 'Belum masuk');
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${tok}` } });
  if (!r.ok) throw fail(401, 'Sesi berakhir, masuk lagi');
  const u = await r.json();
  const prof = (await db(env, `profiles?id=eq.${u.id}&select=name,phone`))[0];
  if (!prof) throw fail(401, 'Akun tidak ditemukan');
  return { id: u.id, phone: prof.phone, name: prof.name };
}

// ---------- Chat ----------
async function chatsOf(env, uid) {
  const rows = await db(env, `members?user_id=eq.${uid}&select=role,chats(id,type,name)`);
  return rows.filter(r => r.chats).map(r => ({ id: r.chats.id, type: r.chats.type, name: r.chats.name, admin: r.role === 'admin' }));
}
const toMsg = r => ({ id: r.id, chat: r.chat_id, t: r.t, u: r.u, from: r.from_phone, name: r.name, type: r.type, text: r.text, sig: r.sig });
async function recent(env, chats) {
  if (!chats.length) return [];
  const rows = await db(env, `messages?chat_id=in.(${chats.map(c => c.id).join(',')})&order=u.desc&limit=150`);
  return rows.reverse().map(toMsg);
}
async function sync(env, me, since) {
  const chats = await chatsOf(env, me.id);
  if (!chats.length) return { ok: true, chats: [], msgs: [] };
  const rows = await db(env, `messages?chat_id=in.(${chats.map(c => c.id).join(',')})&u=gt.${since}&order=u.asc&limit=300`);
  return { ok: true, chats, msgs: rows.map(toMsg) };
}
async function send(env, me, b) {
  const chat = String(b.chat || ''), text = String(b.text || '').trim().slice(0, 2000), id = String(b.id || '');
  if (!text) throw fail(400, 'Pesan kosong');
  if (!/^[\w-]{4,40}$/.test(id)) throw fail(400, 'ID pesan tidak valid');
  const m = (await db(env, `members?user_id=eq.${me.id}&chat_id=eq.${encodeURIComponent(chat)}&select=role,chats(type)`))[0];
  if (!m) throw fail(403, 'Anda bukan anggota chat ini');
  if (m.chats.type === 'channel' && m.role !== 'admin') throw fail(403, 'Hanya admin yang bisa mengirim ke channel');
  const now = Date.now();
  await db(env, 'messages', { method: 'POST', prefer: 'resolution=ignore-duplicates', body: { id, chat_id: chat, sender_id: me.id, from_phone: me.phone, name: me.name, type: 'text', text, t: now, u: now } });
  return { ok: true };
}

// ---------- Bot Alu Signal Z → channel ----------
function needBot(env, req) { if (!env.BOT_KEY || req.headers.get('X-Bot-Key') !== env.BOT_KEY) throw fail(401, 'Kunci bot salah'); }
async function botSignal(env, req, b) {
  needBot(env, req);
  const n = k => { const v = Number(b[k]); if (!isFinite(v)) throw fail(400, 'Field ' + k + ' tidak valid'); return v; };
  const side = b.side === 'SELL' ? 'SELL' : 'BUY', now = Date.now(), id = String(b.id || 's' + now).replace(/[^\w-]/g, '').slice(0, 40);
  const sig = { pair: String(b.pair || 'XAUUSD').toUpperCase(), side, mode: b.mode === 'intraday' || b.mode === 'Intraday' ? 'Intraday' : 'Scalping',
    entry: n('entry'), sl: n('sl'), tp1: n('tp1'), tp2: n('tp2'), tp3: n('tp3'), status: b.status === 'RUN' ? 'RUN' : 'WAIT' };
  await db(env, 'messages', { method: 'POST', prefer: 'resolution=ignore-duplicates', body: { id, chat_id: 'ch_signal', from_phone: 'bot', name: 'Alu Signal Z', type: 'signal', sig, t: now, u: now } });
  return { ok: true, id };
}
async function botUpdate(env, req, b) {   // status: WAIT | RUN | WIN | LOSS | CANCEL
  needBot(env, req);
  const id = String(b.id || ''), now = Date.now();
  const row = (await db(env, `messages?id=eq.${encodeURIComponent(id)}&select=sig`))[0];
  if (!row || !row.sig) throw fail(404, 'Signal tidak ditemukan');
  const status = ['WAIT', 'RUN', 'WIN', 'LOSS', 'CANCEL'].includes(b.status) ? b.status : row.sig.status;
  await db(env, `messages?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: { sig: { ...row.sig, status }, u: now } });
  if (b.text) await db(env, 'messages', { method: 'POST', body: { id: 'u' + now, chat_id: 'ch_signal', from_phone: 'bot', name: 'Alu Signal Z', type: 'sys', text: String(b.text).slice(0, 200), t: now, u: now } });
  return { ok: true };
}

/* ---- Sambungkan bot di worker_v6.js (sekali panggil per kejadian) ----
async function chatzPost(path, data) {
  try { await fetch(CHATZ_URL + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bot-Key': CHATZ_BOT_KEY }, body: JSON.stringify(data) }); } catch (e) {}
}
// signal baru (di __autoBotScheduled setelah list.push(sig)):
chatzPost('/chatz/bot/signal', { id: sig.id, pair: sig.symbol, side: sig.signal, mode: sig.mode, entry: sig.entry, sl: sig.sl, tp1: sig.tp1, tp2: sig.tp2, tp3: sig.tp3 });
// entry / TP / SL / selesai (di tempat __autoPushNotice dipanggil):
chatzPost('/chatz/bot/update', { id: sig.id, status: 'RUN', text: 'XAUUSD BUY: entry aktif' });   // RUN | WIN | LOSS | CANCEL
*/
