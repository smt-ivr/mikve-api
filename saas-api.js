import { ensureSchema } from './schema.js';
import { SETTINGS_SCHEMA, DEFAULT_SETTINGS, loadSettings, saveSettings } from './settings.js';
import { SCOPES, parseScopes, userAllowedScopes, effectiveKeyScopes } from './scopes.js';
import { sha256Hex } from './public-api.js';
import { queryPurchases, queryTerminalLogs, queryAccountLogs, resolveTerminalClients } from './history.js';
import { smtPass } from './smt-pass.js';
import { hashPassword, checkUserPassword, tooManyFails, logLogin, findByPassword, findByIp, findByEmailRule, touchRule, clientIp,
  listAccess, createAccess, updateAccess, deleteAccess, listTenants, deleteTenant, loginLogList, HttpError, normEmail } from './access.js';

// אותו Client ID של גוגל כמו באתר סלומון (ניתן לדרוס עם משתנה סביבה GOOGLE_CLIENT_ID)
export const DEFAULT_GOOGLE_CLIENT_ID = "89500817024-tbvsuu4dci6bqh173l65ua9lc65pe24p.apps.googleusercontent.com";
const SESSION_TTL = 60 * 60 * 24 * 30; // 30 יום

const USER_FIELDS = "id, name, email, max_tokens, is_admin, can_view_history, can_use_payment, can_use_terminal, api_scopes, avatar_url, active";

function randomToken(bytes = 24) {
  const arr = crypto.getRandomValues(new Uint8Array(bytes));
  return [...arr].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function createSession(env, userId, ruleId = null, method = null) {
  const token = 'sess_' + randomToken(24);
  await env.DB.prepare("INSERT INTO saas_sessions (token, user_id, expires_at, rule_id, method) VALUES (?, ?, ?, ?, ?)")
    .bind(token, userId, Math.floor(Date.now() / 1000) + SESSION_TTL, ruleId, method).run();
  await touchRule(env, ruleId);
  return token;
}

const METHOD_LABELS = { user: 'שם משתמש', password: 'מייל וסיסמה', google: 'Google', ip: 'כתובת IP', smt: 'האזור האישי של SMT' };

function publicUser(u) {
  if (!u) return u;
  return { ...u, allowed_api_scopes: userAllowedScopes(u) };
}

export async function handleSaasRequest(request, env) {
  await ensureSchema(env);

  const url = new URL(request.url);
  const apiIndex = url.pathname.indexOf('/api');
  const path = apiIndex !== -1 ? url.pathname.substring(apiIndex + 4) : url.pathname;
  const parts = path.split('/');

  const jsonResponse = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
  const readBody = async () => { try { return await request.json(); } catch (e) { return {}; } };

  // ----------------------------------------------------
  // נתיבים ציבוריים (ללא התחברות)
  // ----------------------------------------------------
  if (request.method === 'GET' && path === '/config') {
    return jsonResponse({ success: true, google_client_id: env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID, scopes: SCOPES });
  }

  if (request.method === 'POST' && path === '/register') {
    const { name, email, password } = await readBody();
    if (!email || !password) return jsonResponse({ success: false, message: "חובה להזין מייל וסיסמה" }, 400);
    if (String(password).length < 6) return jsonResponse({ success: false, message: "הסיסמה חייבת להכיל לפחות 6 תווים" }, 400);
    try {
      const h = await hashPassword(String(password));
      await env.DB.prepare("INSERT INTO saas_users (name, email, password, password_hash, password_salt) VALUES (?, ?, 'hashed:', ?, ?)").bind(name || "", normEmail(email), h.hash, h.salt).run();
      return jsonResponse({ success: true, message: "המשתמש נוצר בהצלחה" });
    } catch (e) {
      return jsonResponse({ success: false, message: "שגיאה ביצירת משתמש ייתכן שהמייל כבר קיים" }, 400);
    }
  }

  // כניסה: { username|email, password } — או בלי פרטים: בדיקה שקטה לפי כתובת IP מורשית
  if (request.method === 'POST' && path === '/login') {
    const body = await readBody();
    const login = body.username || body.email || '';
    const password = body.password || '';
    if (await tooManyFails(env, request)) return jsonResponse({ success: false, message: "יותר מדי ניסיונות כניסה שגויים. נסו שוב בעוד רבע שעה" }, 429);
    let found = null;
    if (login || password) {
      if (!login || !password) return jsonResponse({ success: false, message: "יש להזין שם משתמש (או מייל) וסיסמה" }, 400);
      found = await findByPassword(env, login, password);
    } else {
      found = await findByIp(env, request);
    }
    let user = found ? await env.DB.prepare(`SELECT ${USER_FIELDS} FROM saas_users WHERE id = ?`).bind(found.user_id).first() : null;
    const inactive = user && user.active === 0;
    if (inactive) user = null;
    if (login || user) await logLogin(env, request, { success: !!user, method: found ? found.method : 'user', username: login || clientIp(request), userId: found ? found.user_id : null, note: inactive ? 'מוסד לא פעיל' : null });
    if (!user) {
      if (!login) return jsonResponse({ success: true, authorized: false, ip: clientIp(request) });
      return jsonResponse({ success: false, message: inactive ? "החשבון אינו פעיל. פנו למנהל המערכת" : "שם משתמש או סיסמה שגויים" }, 401);
    }
    const token = await createSession(env, user.id, found.rule_id, found.method);
    return jsonResponse({ success: true, authorized: true, token, user: publicUser({ ...user, login_method: found.method }) });
  }

  if (request.method === 'POST' && path === '/login/google') {
    const { credential } = await readBody();
    if (!credential) return jsonResponse({ success: false, message: "חסר אסימון גוגל" }, 400);
    if (await tooManyFails(env, request)) return jsonResponse({ success: false, message: "יותר מדי ניסיונות כניסה שגויים. נסו שוב בעוד רבע שעה" }, 429);

    const clientId = env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
    let g = await smtPass(credential, 'mikve', clientId);
    if (!g) {
      const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
      if (!verifyRes.ok) return jsonResponse({ success: false, message: "אימות מול גוגל נכשל" }, 401);
      g = await verifyRes.json();
    }

    const validIssuer = g.iss === 'accounts.google.com' || g.iss === 'https://accounts.google.com';
    const notExpired = Number(g.exp) * 1000 > Date.now();
    if (g.aud !== clientId || !validIssuer || !notExpired || String(g.email_verified) !== 'true' || !g.email) {
      return jsonResponse({ success: false, message: "אסימון גוגל לא תקף" }, 401);
    }

    const email = g.email.toLowerCase();
    const method = g.smt ? 'smt' : 'google';
    // 1. הרשאת משתמש של מוסד עם המייל הזה  2. חשבון עם המייל הזה
    const rule = await findByEmailRule(env, email);
    let user = rule
      ? await env.DB.prepare(`SELECT ${USER_FIELDS} FROM saas_users WHERE id = ?`).bind(rule.user_id).first()
      : await env.DB.prepare(`SELECT ${USER_FIELDS} FROM saas_users WHERE lower(email) = ?`).bind(email).first();
    if (user && user.active === 0) {
      await logLogin(env, request, { success: false, method, username: email, userId: user.id, note: 'מוסד לא פעיל' });
      return jsonResponse({ success: false, message: "החשבון אינו פעיל. פנו למנהל המערכת" }, 401);
    }

    if (rule) {
      // כניסה דרך הרשאת משתמש של מוסד - לא משנים את פרטי החשבון
    } else if (g.smt) {
      // כניסה מהאזור האישי של SMT: רק למי שכבר רשום, ובלי לשנות את הפרטים שלו
      if (!user) { await logLogin(env, request, { success: false, method, username: email }); return jsonResponse({ success: false, message: "אין משתמש עם המייל הזה" }, 401); }
    } else if (!user) {
      // משתמש חדש נוצר ללא הרשאות - מנהל צריך לאשר לו הרשאות
      await env.DB.prepare(`INSERT INTO saas_users (name, email, password, max_tokens, can_view_history, can_use_payment, can_use_terminal, api_scopes, google_sub, avatar_url)
                            VALUES (?, ?, ?, 1, 0, 0, 0, '', ?, ?)`)
        .bind(g.name || "", email, 'google:' + randomToken(16), g.sub, g.picture || null).run();
      user = await env.DB.prepare(`SELECT ${USER_FIELDS} FROM saas_users WHERE lower(email) = ?`).bind(email).first();
    } else {
      await env.DB.prepare("UPDATE saas_users SET google_sub = ?, avatar_url = ?, name = CASE WHEN name IS NULL OR name = '' THEN ? ELSE name END WHERE id = ?")
        .bind(g.sub, g.picture || null, g.name || "", user.id).run();
      user.avatar_url = g.picture || user.avatar_url;
    }

    await logLogin(env, request, { success: true, method, username: email, userId: user.id });
    const token = await createSession(env, user.id, rule ? rule.rule_id : null, method);
    return jsonResponse({ success: true, token, user: publicUser({ ...user, login_method: method }) });
  }

  // ----------------------------------------------------
  // אימות: Bearer sess_... (חדש) או Basic (תאימות לאחור)
  // ----------------------------------------------------
  const authHeader = request.headers.get("Authorization") || "";
  let currentUser = null;
  let sessionToken = null;

  let sessionRuleId = null, sessionMethod = null;
  if (authHeader.startsWith("Bearer sess_")) {
    sessionToken = authHeader.slice(7).trim();
    const row = await env.DB.prepare(`
      SELECT ${USER_FIELDS.split(', ').map(f => 'u.' + f).join(', ')}, s.rule_id AS s_rule_id, s.method AS s_method,
        r.active AS r_active, r.rule_type AS r_type, r.ip AS r_ip
      FROM saas_sessions s JOIN saas_users u ON u.id = s.user_id LEFT JOIN access_rules r ON r.id = s.rule_id
      WHERE s.token = ? AND s.expires_at > ?`).bind(sessionToken, Math.floor(Date.now() / 1000)).first();
    if (row) {
      // הרשאה שהושבתה/נמחקה, מוסד לא פעיל, או כניסת IP מכתובת אחרת — החיבור לא תקף
      const ruleGone = row.s_rule_id && (row.r_active === null || row.r_active === 0);
      const ipChanged = row.r_type === 'ip' && row.r_ip !== clientIp(request);
      if (!ruleGone && !ipChanged && row.active !== 0) {
        const { s_rule_id, s_method, r_active, r_type, r_ip, ...u } = row;
        currentUser = u; sessionRuleId = s_rule_id; sessionMethod = s_method;
      }
    }
  } else if (authHeader.startsWith("Basic ")) {
    let email, password;
    try {
      const decoded = atob(authHeader.replace("Basic ", ""));
      const idx = decoded.indexOf(':');
      email = decoded.slice(0, idx); password = decoded.slice(idx + 1);
    } catch (e) {
      return jsonResponse({ success: false, message: "טוקן אימות לא חוקי" }, 401);
    }
    const u = await env.DB.prepare(`SELECT ${USER_FIELDS}, password, password_hash, password_salt FROM saas_users WHERE lower(email) = ?`).bind(normEmail(email)).first();
    if (u && u.active !== 0 && await checkUserPassword(env, u, password)) {
      const { password: _p, password_hash: _h, password_salt: _s, ...clean } = u;
      currentUser = clean;
    }
  } else {
    return jsonResponse({ success: false, message: "חסר זיהוי משתמש או פורמט שגוי" }, 401);
  }

  if (!currentUser) {
    return jsonResponse({ success: false, message: "פרטי התחברות שגויים או שהחיבור פג תוקף" }, 401);
  }

  // מנהל-על שנכנס למוסד: כל הבקשות מתבצעות בשם המוסד (כותרת X-Act-As)
  const realUser = currentUser;
  const actAs = parseInt(request.headers.get('X-Act-As') || '', 10);
  if (actAs && realUser.is_admin && actAs !== realUser.id) {
    const target = await env.DB.prepare(`SELECT ${USER_FIELDS} FROM saas_users WHERE id = ?`).bind(actAs).first();
    if (!target) return jsonResponse({ success: false, message: "המוסד לא נמצא" }, 404);
    currentUser = target;
  }
  const acting = currentUser !== realUser;

  if (request.method === 'GET' && path === '/me') {
    return jsonResponse({ success: true, user: publicUser({ ...realUser, login_method: sessionMethod, login_method_label: METHOD_LABELS[sessionMethod] || null }),
      acting_as: acting ? publicUser(currentUser) : null });
  }

  if (request.method === 'POST' && path === '/logout') {
    if (sessionToken) await env.DB.prepare("DELETE FROM saas_sessions WHERE token = ?").bind(sessionToken).run();
    return jsonResponse({ success: true });
  }

  // הצגת הטוקנים כולל פרטי ההתחברות ללקוח
  if (request.method === 'GET' && path === '/tokens') {
    const { results } = await env.DB.prepare("SELECT id, token, target_club_id, target_username, target_password, label, created_at FROM saas_tokens WHERE user_id = ?").bind(currentUser.id).all();
    return jsonResponse({ success: true, tokens: results });
  }

  if (request.method === 'POST' && path === '/tokens') {
    const { club_id, username, password, label } = await readBody();
    if (!club_id || !username || !password) return jsonResponse({ success: false, message: "נא למלא את כל השדות" }, 400);

    const { results: existingTokens } = await env.DB.prepare("SELECT id FROM saas_tokens WHERE user_id = ?").bind(currentUser.id).all();
    if (existingTokens.length >= currentUser.max_tokens) {
      return jsonResponse({ success: false, message: "הגעת למגבלת הטוקנים בחשבונך" }, 403);
    }

    const newToken = crypto.randomUUID().replace(/-/g, '');
    await env.DB.prepare("INSERT INTO saas_tokens (user_id, token, target_club_id, target_username, target_password, label) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(currentUser.id, newToken, club_id, username, password, label || "מערכת ללא שם")
      .run();

    return jsonResponse({ success: true, token: newToken });
  }

  // עדכון פרטי טוקן קיים
  if (request.method === 'POST' && parts[1] === 'tokens' && parts[3] === 'update') {
    const tokenId = parts[2];
    const { club_id, username, password, label } = await readBody();
    await env.DB.prepare("UPDATE saas_tokens SET target_club_id = ?, target_username = ?, target_password = ?, label = ? WHERE id = ? AND user_id = ?")
      .bind(club_id, username, password, label, tokenId, currentUser.id).run();
    return jsonResponse({ success: true, message: "הטוקן עודכן בהצלחה" });
  }

  // ----------------------------------------------------
  // הגדרות אישיות למערכת (בעל המערכת או מנהל)
  // ----------------------------------------------------
  if (request.method === 'GET' && path === '/settings/schema') {
    return jsonResponse({ success: true, schema: SETTINGS_SCHEMA, defaults: DEFAULT_SETTINGS });
  }
  if (parts[1] === 'tokens' && parts[3] === 'settings' && parts.length === 4 && (request.method === 'GET' || request.method === 'POST')) {
    const tokenId = parseInt(parts[2], 10);
    const sys = await env.DB.prepare("SELECT id, user_id, label, target_club_id FROM saas_tokens WHERE id = ?").bind(tokenId).first();
    if (!sys || (sys.user_id !== currentUser.id && !currentUser.is_admin)) return jsonResponse({ success: false, message: "המערכת לא נמצאה" }, 404);
    if (request.method === 'POST') {
      const body = await readBody();
      await saveSettings(env, tokenId, body.settings || {}, realUser.id);
    }
    const meta = await env.DB.prepare(`SELECT s.updated_at, u.name AS updated_by_name, u.email AS updated_by_email
      FROM system_settings s LEFT JOIN saas_users u ON u.id = s.updated_by WHERE s.token_id = ?`).bind(tokenId).first();
    return jsonResponse({ success: true, system: { id: sys.id, label: sys.label, club_id: sys.target_club_id },
      settings: await loadSettings(env, tokenId), defaults: DEFAULT_SETTINGS, schema: SETTINGS_SCHEMA,
      updated_at: meta ? meta.updated_at : null, updated_by: meta ? (meta.updated_by_name || meta.updated_by_email) : null,
      message: request.method === 'POST' ? "ההגדרות נשמרו" : undefined });
  }

  if (request.method === 'DELETE' && parts[1] === 'tokens' && parts[2] && parts.length === 3) {
    const tokenId = parts[2];
    await env.DB.prepare("DELETE FROM saas_tokens WHERE id = ? AND user_id = ?").bind(tokenId, currentUser.id).run();
    await env.DB.prepare("DELETE FROM system_settings WHERE token_id = ? AND NOT EXISTS (SELECT 1 FROM saas_tokens WHERE id = ?)").bind(tokenId, tokenId).run();
    await env.DB.prepare("UPDATE saas_api_keys SET revoked = 1 WHERE token_id = ? AND user_id = ?").bind(tokenId, currentUser.id).run();
    return jsonResponse({ success: true, message: "הטוקן נמחק בהצלחה" });
  }

  // ----------------------------------------------------
  // מפתחות API
  // ----------------------------------------------------
  if (request.method === 'GET' && path === '/api-keys') {
    const { results } = await env.DB.prepare(`
      SELECT k.id, k.name, k.key_prefix, k.scopes, k.token_id, k.last_used_at, k.created_at, t.label AS system_label, t.target_club_id
      FROM saas_api_keys k LEFT JOIN saas_tokens t ON t.id = k.token_id
      WHERE k.user_id = ? AND k.revoked = 0 ORDER BY k.id DESC`).bind(currentUser.id).all();
    const keys = results.map(k => ({ ...k, requested_scopes: parseScopes(k.scopes), scopes: effectiveKeyScopes(k.scopes, currentUser) }));
    return jsonResponse({ success: true, api_keys: keys, allowed_scopes: userAllowedScopes(currentUser) });
  }

  if (request.method === 'POST' && path === '/api-keys') {
    const { name, token_id, scopes } = await readBody();
    const allowed = userAllowedScopes(currentUser);
    if (allowed.length === 0) return jsonResponse({ success: false, message: "לחשבון שלך אין הרשאת API. פנה למנהל המערכת" }, 403);

    const system = await env.DB.prepare("SELECT id FROM saas_tokens WHERE id = ? AND user_id = ?").bind(token_id, currentUser.id).first();
    if (!system) return jsonResponse({ success: false, message: "יש לבחור מערכת (טוקן חיבור) קיימת" }, 400);

    let requested = parseScopes(scopes);
    if (requested.includes('*')) {
      requested = allowed.length === SCOPES.length ? ['*'] : allowed; // '*' רק אם יש למשתמש את כל ההרשאות
    } else {
      const bad = requested.filter(s => !allowed.includes(s));
      if (bad.length) return jsonResponse({ success: false, message: `אין לך הרשאה להעניק: ${bad.join(', ')}` }, 403);
    }
    if (requested.length === 0) return jsonResponse({ success: false, message: "יש לבחור לפחות הרשאה אחת" }, 400);

    const { results: existing } = await env.DB.prepare("SELECT id FROM saas_api_keys WHERE user_id = ? AND revoked = 0").bind(currentUser.id).all();
    if (existing.length >= 20) return jsonResponse({ success: false, message: "הגעת למגבלה של 20 מפתחות פעילים" }, 403);

    const plainKey = 'mk_live_' + randomToken(24);
    const keyHash = await sha256Hex(plainKey);
    await env.DB.prepare("INSERT INTO saas_api_keys (user_id, token_id, name, key_prefix, key_hash, scopes) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(currentUser.id, system.id, (name || 'מפתח ללא שם').slice(0, 80), plainKey.slice(0, 14), keyHash, requested.join(',')).run();

    // המפתח המלא מוחזר פעם אחת בלבד
    return jsonResponse({ success: true, api_key: plainKey, scopes: requested });
  }

  if (request.method === 'DELETE' && parts[1] === 'api-keys' && parts[2] && parts.length === 3) {
    await env.DB.prepare("UPDATE saas_api_keys SET revoked = 1 WHERE id = ? AND user_id = ?").bind(parts[2], currentUser.id).run();
    return jsonResponse({ success: true, message: "המפתח בוטל" });
  }

  // היסטוריה מפורטת: רכישות ופעולות מסופים
  if (request.method === 'GET' && (path === '/logs' || path === '/purchase-logs' || path === '/account-logs')) {
    if (!currentUser.can_view_history && !currentUser.is_admin) {
      return jsonResponse({ success: false, message: "אין הרשאה לצפות בהיסטוריה" }, 403);
    }
    const f = Object.fromEntries(['from', 'to', 'client_id', 'personal_id', 'phone', 'status', 'type', 'source', 'search', 'terminal_id', 'action', 'event', 'payment_method', 'limit', 'offset'].map(k => [k, url.searchParams.get(k)]));
    // מנהל רואה את כל המערכות (או מערכת מסוימת עם club_id), לקוח רק את המערכות שלו
    const scope = currentUser.is_admin
      ? (url.searchParams.get('club_id') ? { clubId: url.searchParams.get('club_id') } : { all: true })
      : (url.searchParams.get('club_id') ? { userId: currentUser.id, clubId: url.searchParams.get('club_id') } : { userId: currentUser.id });
    if (scope.userId && scope.clubId) {
      const own = await env.DB.prepare("SELECT 1 FROM saas_tokens WHERE user_id = ? AND target_club_id = ?").bind(currentUser.id, scope.clubId).first();
      if (!own) return jsonResponse({ success: false, message: "מערכת לא נמצאה" }, 404);
      delete scope.userId;
    }

    if (path === '/account-logs') {
      return jsonResponse({ success: true, ...(await queryAccountLogs(env, scope, f)) });
    }
    if (path === '/purchase-logs') {
      return jsonResponse({ success: true, ...(await queryPurchases(env, scope, f)) });
    }
    const r = await queryTerminalLogs(env, scope, f);
    if (url.searchParams.get('resolve_clients') !== '0') await resolveTerminalClients(env, r.logs);
    return jsonResponse({ success: true, ...r });
  }

  // ----------------------------------------------------
  // אזור ניהול - למנהלים בלבד
  // ----------------------------------------------------
  if (!realUser.is_admin || acting) {
     return jsonResponse({ success: false, message: "נתיב לא נמצא" }, 404);
  }

  // ---------- מוסדות, דרכי כניסה והיסטוריית כניסות ----------
  try {
    if (request.method === 'GET' && path === '/admin/tenants') return jsonResponse({ success: true, tenants: await listTenants(env) });
    if (request.method === 'DELETE' && parts[1] === 'admin' && parts[2] === 'tenants' && parts[3]) {
      const body = await readBody();
      return jsonResponse({ success: true, ...(await deleteTenant(env, parseInt(parts[3], 10), body.confirm_name, realUser.id)) });
    }
    if (request.method === 'GET' && path === '/admin/access') {
      return jsonResponse({ success: true, rules: await listAccess(env, parseInt(url.searchParams.get('user_id'), 10) || 0) });
    }
    if (request.method === 'POST' && path === '/admin/access') return jsonResponse({ success: true, rule: await createAccess(env, await readBody()) });
    if (request.method === 'PATCH' && parts[1] === 'admin' && parts[2] === 'access' && parts[3]) {
      return jsonResponse({ success: true, rule: await updateAccess(env, parseInt(parts[3], 10), await readBody(), sessionRuleId) });
    }
    if (request.method === 'DELETE' && parts[1] === 'admin' && parts[2] === 'access' && parts[3]) {
      return jsonResponse({ success: true, ...(await deleteAccess(env, parseInt(parts[3], 10), sessionRuleId)) });
    }
    if (request.method === 'GET' && path === '/admin/login-log') {
      return jsonResponse({ success: true, log: await loginLogList(env, { userId: parseInt(url.searchParams.get('user_id'), 10) || 0, limit: url.searchParams.get('limit') }) });
    }
    if (request.method === 'GET' && path === '/admin/my-ip') return jsonResponse({ success: true, ip: clientIp(request) });
  } catch (e) {
    if (e instanceof HttpError) return jsonResponse({ success: false, message: e.message }, e.status);
    throw e;
  }

  if (request.method === 'GET' && path === '/users') {
    const { results } = await env.DB.prepare(`SELECT ${USER_FIELDS}, created_at FROM saas_users`).all();
    return jsonResponse({ success: true, users: results.map(u => ({ ...u, api_scopes: parseScopes(u.api_scopes) })) });
  }

  if (request.method === 'POST' && path === '/users') {
    const { name, email, password, max_tokens, can_view_history, can_use_payment, can_use_terminal, api_scopes } = await readBody();
    if (!email) return jsonResponse({ success: false, message: "חובה להזין מייל" }, 400);
    try {
      if (password && String(password).length < 6) return jsonResponse({ success: false, message: "הסיסמה חייבת להכיל לפחות 6 תווים" }, 400);
      const h = password ? await hashPassword(String(password)) : null;
      const r = await env.DB.prepare("INSERT INTO saas_users (name, email, password, password_hash, password_salt, max_tokens, can_view_history, can_use_payment, can_use_terminal, api_scopes, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)")
        .bind(name || "", normEmail(email), h ? 'hashed:' : ('google:' + randomToken(16)), h ? h.hash : null, h ? h.salt : null, max_tokens || 1, can_view_history ? 1 : 0, can_use_payment ? 1 : 0, can_use_terminal ? 1 : 0, parseScopes(api_scopes).join(',')).run();
      return jsonResponse({ success: true, message: "המוסד נוצר", id: r.meta.last_row_id });
    } catch (e) {
      return jsonResponse({ success: false, message: "שגיאה, ייתכן שהמייל קיים" }, 400);
    }
  }

  if (request.method === 'PATCH' && parts[1] === 'users' && parts[2]) {
    const targetUserId = parts[2];
    const { name, max_tokens, can_view_history, can_use_payment, can_use_terminal, api_scopes, active, email, password } = await readBody();
    if (String(targetUserId) === String(realUser.id) && active === false) return jsonResponse({ success: false, message: "לא ניתן להשבית את החשבון שדרכו נכנסתם" }, 403);
    await env.DB.prepare("UPDATE saas_users SET name = COALESCE(?, name), max_tokens = ?, can_view_history = ?, can_use_payment = ?, can_use_terminal = ?, api_scopes = ?, active = COALESCE(?, active) WHERE id = ?")
      .bind(name === undefined ? null : name, max_tokens || 1, can_view_history ? 1 : 0, can_use_payment ? 1 : 0, can_use_terminal ? 1 : 0, parseScopes(api_scopes).join(','), active === undefined ? null : (active ? 1 : 0), targetUserId).run();
    if (active === false) await env.DB.prepare("DELETE FROM saas_sessions WHERE user_id = ?").bind(targetUserId).run();
    if (email !== undefined && normEmail(email)) {
      try { await env.DB.prepare("UPDATE saas_users SET email = ? WHERE id = ?").bind(normEmail(email), targetUserId).run(); }
      catch (e) { return jsonResponse({ success: false, message: "המייל כבר שייך לחשבון אחר" }, 409); }
    }
    if (password) {
      if (String(password).length < 6) return jsonResponse({ success: false, message: "הסיסמה חייבת להכיל לפחות 6 תווים" }, 400);
      const h = await hashPassword(String(password));
      await env.DB.prepare("UPDATE saas_users SET password = 'hashed:', password_hash = ?, password_salt = ? WHERE id = ?").bind(h.hash, h.salt, targetUserId).run();
      await env.DB.prepare("DELETE FROM saas_sessions WHERE user_id = ? AND rule_id IS NULL AND token != ?").bind(targetUserId, sessionToken || '').run();
    }
    return jsonResponse({ success: true, message: "הגדרות לקוח עודכנו" });
  }

  if (request.method === 'GET' && path === '/admin/tokens') {
    const { results } = await env.DB.prepare(`
      SELECT t.id, t.user_id, t.token, t.target_club_id, t.target_username, t.target_password, t.label, t.created_at, u.email as owner_email, u.name as owner_name,
        (SELECT COUNT(*) FROM saas_api_keys k WHERE k.token_id = t.id AND k.revoked = 0) AS active_keys
      FROM saas_tokens t
      JOIN saas_users u ON t.user_id = u.id
    `).all();
    return jsonResponse({ success: true, tokens: results });
  }

  if (request.method === 'GET' && path === '/admin/api-keys') {
    const { results } = await env.DB.prepare(`
      SELECT k.id, k.name, k.key_prefix, k.scopes, k.last_used_at, k.created_at, k.revoked, t.label AS system_label, u.email AS owner_email, u.name AS owner_name,
        su.email AS system_owner_email, su.name AS system_owner_name
      FROM saas_api_keys k JOIN saas_users u ON u.id = k.user_id LEFT JOIN saas_tokens t ON t.id = k.token_id LEFT JOIN saas_users su ON su.id = t.user_id
      ${url.searchParams.get('include_revoked') === '1' ? '' : 'WHERE k.revoked = 0'} ORDER BY k.revoked, k.id DESC`).all();
    return jsonResponse({ success: true, api_keys: results.map(k => ({ ...k, scopes: parseScopes(k.scopes) })) });
  }

  // שחזור מפתח שבוטל: המפתח חוזר לעבוד, ושייך לבעלים הנוכחי של המערכת
  if (request.method === 'POST' && parts[1] === 'admin' && parts[2] === 'api-keys' && parts[3] && parts[4] === 'restore') {
    const k = await env.DB.prepare("SELECT k.id, t.user_id AS owner FROM saas_api_keys k JOIN saas_tokens t ON t.id = k.token_id WHERE k.id = ?").bind(parts[3]).first();
    if (!k) return jsonResponse({ success: false, message: "המפתח או המערכת שלו לא נמצאו" }, 404);
    await env.DB.prepare("UPDATE saas_api_keys SET revoked = 0, user_id = ? WHERE id = ?").bind(k.owner, k.id).run();
    return jsonResponse({ success: true, message: "המפתח שוחזר וחזר לעבוד" });
  }

  if (request.method === 'DELETE' && parts[1] === 'admin' && parts[2] === 'api-keys' && parts[3]) {
    await env.DB.prepare("UPDATE saas_api_keys SET revoked = 1 WHERE id = ?").bind(parts[3]).run();
    return jsonResponse({ success: true, message: "המפתח בוטל" });
  }

  // העברת טוקן (POST במקום PATCH)
  if (request.method === 'POST' && parts[1] === 'admin' && parts[2] === 'tokens' && parts[4] === 'transfer') {
    const tokenId = parts[3];
    const { new_user_id, keys } = await readBody();
    // מה עושים עם מפתחות ה-API של המערכת: move = עוברים לבעלים החדש וממשיכים לעבוד, revoke = מבוטלים
    if (keys !== 'move' && keys !== 'revoke') return jsonResponse({ success: false, message: "יש לבחור מה לעשות עם מפתחות ה-API של המערכת" }, 400);
    const target = await env.DB.prepare("SELECT id FROM saas_users WHERE id = ?").bind(new_user_id).first();
    if (!target) return jsonResponse({ success: false, message: "הלקוח החדש לא נמצא" }, 404);
    await env.DB.prepare("UPDATE saas_tokens SET user_id = ? WHERE id = ?").bind(new_user_id, tokenId).run();
    if (keys === 'move') await env.DB.prepare("UPDATE saas_api_keys SET user_id = ? WHERE token_id = ? AND revoked = 0").bind(new_user_id, tokenId).run();
    else await env.DB.prepare("UPDATE saas_api_keys SET revoked = 1 WHERE token_id = ? AND user_id != ?").bind(tokenId, new_user_id).run();
    return jsonResponse({ success: true, message: "הטוקן הועבר בהצלחה" });
  }

  return jsonResponse({ success: false, message: "נתיב לא נמצא" }, 404);
}
