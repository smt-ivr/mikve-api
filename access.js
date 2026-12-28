import { chargeTime } from './history.js';
// ============================================================
//  access.js — כניסה למערכת וניהול מוסדות (באותה שיטה של אסיפת הורים)
//
//  מוסד = חשבון לקוח (saas_users). לכל מוסד אפשר להגדיר כמה דרכי כניסה (access_rules):
//    user — שם משתמש + סיסמה (ואפשר גם מייל, לכניסה עם Google)
//    ip   — כתובת IP מורשית: כניסה אוטומטית בלי סיסמה
//  הכניסה הישנה (מייל + סיסמה של החשבון עצמו, או Google לפי המייל) ממשיכה לעבוד.
//  מנהל-על = חשבון עם is_admin. מנהל-על יכול "להיכנס למוסד" (כותרת X-Act-As) ולעבוד בדיוק כמוהו.
//  סיסמאות נשמרות מוצפנות (PBKDF2). סיסמה ישנה שנשמרה כטקסט מוצפנת אוטומטית בכניסה הראשונה.
//  יותר מ-8 ניסיונות כושלים מאותה כתובת ברבע שעה — חסימה זמנית. כל ניסיון נרשם ב-login_log.
// ============================================================

const ITERATIONS = 100000;
const MAX_FAILS = 8;
const FAIL_WINDOW_MIN = 15;

const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));

export async function hashPassword(password, salt = b64(crypto.getRandomValues(new Uint8Array(16)))) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: ITERATIONS }, key, 256);
  return { hash: b64(bits), salt };
}

function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function checkPassword(password, hash, salt) {
  if (!hash || !salt || !password) return false;
  return sameHash((await hashPassword(password, salt)).hash, hash);
}

// סיסמת החשבון עצמו: מוצפנת, או ישנה כטקסט (מוצפנת עכשיו אם נכונה)
export async function checkUserPassword(env, user, password) {
  if (!user || !password) return false;
  if (user.password_hash) return checkPassword(password, user.password_hash, user.password_salt);
  const plain = user.password || '';
  if (!plain || plain.startsWith('google:') || plain !== password) return false;
  const h = await hashPassword(password);
  await env.DB.prepare("UPDATE saas_users SET password_hash = ?, password_salt = ?, password = 'hashed:' WHERE id = ?").bind(h.hash, h.salt, user.id).run();
  return true;
}

export const clientIp = request => request.headers.get('cf-connecting-ip') || '';
const utcNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
export const normEmail = v => String(v || '').trim().toLowerCase();
const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
export const validUsername = u => /^[\p{L}\p{N}][\p{L}\p{N} ._@'-]{1,59}$/u.test(u);
export const validIp = ip => /^[0-9a-fA-F:.]{3,45}$/.test(ip);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

export async function tooManyFails(env, request) {
  const since = new Date(Date.now() - FAIL_WINDOW_MIN * 60000).toISOString().replace('T', ' ').slice(0, 19);
  const r = await env.DB.prepare('SELECT COUNT(*) n FROM login_log WHERE ip = ? AND success = 0 AND created_at > ?').bind(clientIp(request), since).first();
  return (r ? r.n : 0) >= MAX_FAILS;
}

export async function logLogin(env, request, { success, method, username, userId, note }) {
  try {
    await env.DB.prepare('INSERT INTO login_log (created_at, success, method, username, user_id, ip, user_agent, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(utcNow(), success ? 1 : 0, method, username || null, userId || null, clientIp(request), (request.headers.get('user-agent') || '').slice(0, 300), note || null).run();
  } catch (e) { /* רישום לא חוסם כניסה */ }
}

// מחפש דרך כניסה לפי שם משתמש/מייל + סיסמה. מחזיר { user_id, rule_id, method } או null
export async function findByPassword(env, login, password) {
  const name = str(login, 100).replace(/\s+/g, ' ');
  if (!name || !password) return null;
  // 1. הרשאת משתמש (שם משתמש או מייל)
  const rule = await env.DB.prepare(`SELECT * FROM access_rules WHERE rule_type = 'user' AND active = 1 AND (username = ? COLLATE NOCASE OR email = ?)`)
    .bind(name, normEmail(name)).first();
  if (rule && await checkPassword(password, rule.password_hash, rule.password_salt)) return { user_id: rule.user_id, rule_id: rule.id, method: 'user' };
  // 2. מייל + סיסמה של החשבון עצמו (כמו קודם)
  const user = await env.DB.prepare('SELECT * FROM saas_users WHERE lower(email) = ?').bind(normEmail(name)).first();
  if (user && await checkUserPassword(env, user, password)) return { user_id: user.id, rule_id: null, method: 'password' };
  return null;
}

export async function findByIp(env, request) {
  const ip = clientIp(request);
  if (!ip) return null;
  const rule = await env.DB.prepare("SELECT * FROM access_rules WHERE rule_type = 'ip' AND ip = ? AND active = 1").bind(ip).first();
  return rule ? { user_id: rule.user_id, rule_id: rule.id, method: 'ip' } : null;
}

export async function findByEmailRule(env, email) {
  const rule = await env.DB.prepare("SELECT * FROM access_rules WHERE rule_type = 'user' AND active = 1 AND email = ?").bind(normEmail(email)).first();
  return rule ? { user_id: rule.user_id, rule_id: rule.id, method: 'google' } : null;
}

export async function touchRule(env, ruleId) {
  if (ruleId) await env.DB.prepare('UPDATE access_rules SET last_used_at = ? WHERE id = ?').bind(utcNow(), ruleId).run();
}

// ---------- ניהול (מנהל-על) ----------
const ruleShape = r => ({ id: r.id, user_id: r.user_id, rule_type: r.rule_type, username: r.username, ip: r.ip, email: r.email || null,
  description: r.description, active: !!r.active, last_used_at: r.last_used_at, created_at: r.created_at });

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
export { HttpError };

async function unique(env, col, value, exceptId) {
  if (!value) return;
  const r = await env.DB.prepare(`SELECT id FROM access_rules WHERE ${col} = ?${col === 'username' ? ' COLLATE NOCASE' : ''} AND id != ?`).bind(value, exceptId || 0).first();
  if (r) throw new HttpError(409, col === 'username' ? 'שם המשתמש כבר קיים במערכת' : col === 'ip' ? 'כתובת ה-IP כבר מורשית (במוסד זה או באחר)' : 'כתובת המייל כבר שייכת להרשאה אחרת');
}

export async function listAccess(env, userId) {
  const { results } = await env.DB.prepare('SELECT * FROM access_rules WHERE user_id = ? ORDER BY rule_type DESC, id').bind(userId).all();
  return results.map(ruleShape);
}

export async function createAccess(env, body) {
  const userId = parseInt(body.user_id, 10);
  if (!userId || !(await env.DB.prepare('SELECT id FROM saas_users WHERE id = ?').bind(userId).first())) throw new HttpError(404, 'המוסד לא נמצא');
  const type = body.rule_type === 'ip' ? 'ip' : 'user';
  const description = str(body.description, 100) || null;
  let r;
  if (type === 'user') {
    const username = str(body.username, 60).replace(/\s+/g, ' ');
    if (!validUsername(username)) throw new HttpError(400, 'שם משתמש: 2–60 תווים – אותיות בעברית או באנגלית, ספרות, רווח');
    if (String(body.password || '').length < 6) throw new HttpError(400, 'הסיסמה חייבת להכיל לפחות 6 תווים');
    const email = normEmail(body.email) || null;
    if (email && !validEmail(email)) throw new HttpError(400, 'כתובת המייל אינה תקינה');
    await unique(env, 'username', username); await unique(env, 'email', email);
    const h = await hashPassword(String(body.password));
    r = await env.DB.prepare(`INSERT INTO access_rules (user_id, rule_type, username, password_hash, password_salt, email, description, active, created_at)
      VALUES (?, 'user', ?, ?, ?, ?, ?, 1, ?)`).bind(userId, username, h.hash, h.salt, email, description, utcNow()).run();
  } else {
    const ip = str(body.ip, 45);
    if (!validIp(ip)) throw new HttpError(400, 'כתובת IP לא תקינה');
    await unique(env, 'ip', ip);
    r = await env.DB.prepare(`INSERT INTO access_rules (user_id, rule_type, ip, description, active, created_at) VALUES (?, 'ip', ?, ?, 1, ?)`)
      .bind(userId, ip, description, utcNow()).run();
  }
  return ruleShape(await env.DB.prepare('SELECT * FROM access_rules WHERE id = ?').bind(r.meta.last_row_id).first());
}

export async function updateAccess(env, id, body, currentRuleId) {
  const r = await env.DB.prepare('SELECT * FROM access_rules WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'ההרשאה לא נמצאה');
  if (r.id === currentRuleId && body.active === false) throw new HttpError(403, 'לא ניתן להשבית את ההרשאה שדרכה נכנסתם');
  const description = body.description !== undefined ? (str(body.description, 100) || null) : r.description;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : r.active;
  const stmts = [];
  if (r.rule_type === 'user') {
    const username = body.username !== undefined ? str(body.username, 60).replace(/\s+/g, ' ') : r.username;
    if (!validUsername(username)) throw new HttpError(400, 'שם משתמש: 2–60 תווים – אותיות בעברית או באנגלית, ספרות, רווח');
    const email = body.email !== undefined ? (normEmail(body.email) || null) : r.email;
    if (email && !validEmail(email)) throw new HttpError(400, 'כתובת המייל אינה תקינה');
    await unique(env, 'username', username, id); await unique(env, 'email', email, id);
    stmts.push(env.DB.prepare('UPDATE access_rules SET username = ?, email = ?, description = ?, active = ? WHERE id = ?').bind(username, email, description, active, id));
    if (body.password) {
      if (String(body.password).length < 6) throw new HttpError(400, 'הסיסמה חייבת להכיל לפחות 6 תווים');
      const h = await hashPassword(String(body.password));
      stmts.push(env.DB.prepare('UPDATE access_rules SET password_hash = ?, password_salt = ? WHERE id = ?').bind(h.hash, h.salt, id));
      stmts.push(env.DB.prepare('DELETE FROM saas_sessions WHERE rule_id = ?').bind(id)); // סיסמה חדשה מנתקת חיבורים קיימים
    }
  } else {
    const ip = body.ip !== undefined ? str(body.ip, 45) : r.ip;
    if (!validIp(ip)) throw new HttpError(400, 'כתובת IP לא תקינה');
    await unique(env, 'ip', ip, id);
    stmts.push(env.DB.prepare('UPDATE access_rules SET ip = ?, description = ?, active = ? WHERE id = ?').bind(ip, description, active, id));
  }
  if (!active) stmts.push(env.DB.prepare('DELETE FROM saas_sessions WHERE rule_id = ?').bind(id));
  await env.DB.batch(stmts);
  return ruleShape(await env.DB.prepare('SELECT * FROM access_rules WHERE id = ?').bind(id).first());
}

export async function deleteAccess(env, id, currentRuleId) {
  if (id === currentRuleId) throw new HttpError(403, 'לא ניתן למחוק את ההרשאה שדרכה נכנסתם');
  const r = await env.DB.prepare('SELECT id FROM access_rules WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'ההרשאה לא נמצאה');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM saas_sessions WHERE rule_id = ?').bind(id),
    env.DB.prepare('DELETE FROM access_rules WHERE id = ?').bind(id),
  ]);
  return { deleted: true };
}

// רשימת מוסדות עם נתונים: מערכות, מפתחות, רכישות ב-30 יום, כניסה אחרונה, דרכי כניסה
export async function listTenants(env) {
  const t = await chargeTime(env); // עמודת הזמן של רכישה שונה בין מסדי נתונים ישנים לחדשים
  const since = new Date(Date.now() - 30 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
  const { results } = await env.DB.prepare(`SELECT u.id, u.name, u.email, u.is_admin, COALESCE(u.active, 1) AS active, u.max_tokens,
      u.can_use_payment, u.can_use_terminal, u.can_view_history, u.api_scopes, u.created_at,
      CASE WHEN u.password_hash IS NOT NULL OR (u.password IS NOT NULL AND u.password NOT LIKE 'google:%' AND u.password NOT LIKE 'hashed:%' AND u.password != '') THEN 1 ELSE 0 END AS has_password,
      (SELECT COUNT(*) FROM saas_tokens t WHERE t.user_id = u.id) AS systems,
      (SELECT COUNT(*) FROM saas_api_keys k WHERE k.user_id = u.id AND k.revoked = 0) AS api_keys,
      (SELECT COUNT(*) FROM access_rules r WHERE r.user_id = u.id AND r.rule_type = 'user') AS rule_users,
      (SELECT COUNT(*) FROM access_rules r WHERE r.user_id = u.id AND r.rule_type = 'ip') AS rule_ips,
      (SELECT MAX(created_at) FROM login_log l WHERE l.user_id = u.id AND l.success = 1) AS last_login,
      (SELECT COUNT(*) FROM charge_logs c WHERE c.status = 'SUCCESS' AND c.club_id IN (SELECT target_club_id FROM saas_tokens t WHERE t.user_id = u.id)
         AND ${t} > ?) AS purchases_30d,
      (SELECT COALESCE(SUM(COALESCE(c.amount_agorot, ROUND(c.amount * 100))), 0) FROM charge_logs c WHERE c.status = 'SUCCESS' AND c.club_id IN (SELECT target_club_id FROM saas_tokens t WHERE t.user_id = u.id)
         AND ${t} > ?) AS purchases_30d_agorot
    FROM saas_users u ORDER BY u.is_admin DESC, u.name COLLATE NOCASE, u.email`).bind(since, since).all();
  return results.map(t => ({ ...t, active: !!t.active, is_admin: !!t.is_admin, has_password: !!t.has_password }));
}

export async function deleteTenant(env, id, confirmName, realUserId) {
  const u = await env.DB.prepare('SELECT * FROM saas_users WHERE id = ?').bind(id).first();
  if (!u) throw new HttpError(404, 'המוסד לא נמצא');
  if (u.id === realUserId) throw new HttpError(403, 'לא ניתן למחוק את החשבון שדרכו נכנסתם');
  const name = u.name || u.email;
  if (str(confirmName, 200) !== name) throw new HttpError(400, 'לאישור המחיקה יש להקליד את שם המוסד בדיוק');
  // לא מוחקים מוסד שיש לו מערכות: קודם מעבירים אותן (עם בחירה מה לעשות במפתחות) — כדי שלא יימחקו מערכות ומפתחות בטעות
  const sys = await env.DB.prepare('SELECT COUNT(*) n FROM saas_tokens WHERE user_id = ?').bind(id).first();
  if (sys && sys.n) throw new HttpError(409, `למוסד יש ${sys.n} מערכות. יש להעביר אותן למוסד אחר (ב"כל המערכות") לפני המחיקה`);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM system_settings WHERE token_id IN (SELECT id FROM saas_tokens WHERE user_id = ?)').bind(id),
    env.DB.prepare('UPDATE saas_api_keys SET revoked = 1 WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM saas_tokens WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM saas_sessions WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM access_rules WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM saas_users WHERE id = ?').bind(id),
  ]);
  return { deleted: true };
}

export async function loginLogList(env, { userId, limit = 200 } = {}) {
  const lim = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));
  const q = `SELECT l.*, u.name AS user_name, u.email AS user_email FROM login_log l LEFT JOIN saas_users u ON u.id = l.user_id
    ${userId ? 'WHERE l.user_id = ?' : ''} ORDER BY l.id DESC LIMIT ${lim}`;
  const st = env.DB.prepare(q);
  const { results } = userId ? await st.bind(userId).all() : await st.all();
  return results;
}
