// schema.js - יצירה/עדכון אוטומטי של טבלאות נדרשות (פעם אחת לכל isolate)
let schemaReady = false;

export async function ensureSchema(env) {
  if (schemaReady) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS saas_sessions (
       token TEXT PRIMARY KEY,
       user_id INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS saas_api_keys (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       token_id INTEGER NOT NULL,
       name TEXT,
       key_prefix TEXT NOT NULL,
       key_hash TEXT NOT NULL UNIQUE,
       scopes TEXT NOT NULL DEFAULT '',
       revoked INTEGER NOT NULL DEFAULT 0,
       last_used_at TEXT,
       created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_api_keys_user ON saas_api_keys(user_id)`,
    // דרכי כניסה למוסד (שם משתמש+סיסמה / IP), והיסטוריית כניסות
    `CREATE TABLE IF NOT EXISTS access_rules (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       rule_type TEXT NOT NULL,
       username TEXT,
       password_hash TEXT,
       password_salt TEXT,
       email TEXT,
       ip TEXT,
       description TEXT,
       active INTEGER NOT NULL DEFAULT 1,
       last_used_at TEXT,
       created_at TEXT)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS access_rules_username ON access_rules(username COLLATE NOCASE) WHERE rule_type = 'user'`,
    `CREATE UNIQUE INDEX IF NOT EXISTS access_rules_ip ON access_rules(ip) WHERE rule_type = 'ip'`,
    `CREATE UNIQUE INDEX IF NOT EXISTS access_rules_email ON access_rules(email) WHERE email IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS login_log (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       created_at TEXT NOT NULL,
       success INTEGER NOT NULL,
       method TEXT,
       username TEXT,
       user_id INTEGER,
       ip TEXT,
       user_agent TEXT,
       note TEXT)`,
    `CREATE INDEX IF NOT EXISTS login_log_ip ON login_log(ip, created_at)`,
    // הגדרות אישיות לכל מערכת (JSON)
    `CREATE TABLE IF NOT EXISTS system_settings (
       token_id INTEGER PRIMARY KEY,
       settings TEXT NOT NULL DEFAULT '{}',
       updated_by INTEGER,
       updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    // יומן שינויים בחשבון לקוח (כרטיס אשראי, חידוש אוטומטי וכו')
    `CREATE TABLE IF NOT EXISTS account_logs (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       club_id TEXT,
       client_id TEXT,
       client_name TEXT,
       personal_id TEXT,
       client_phone TEXT,
       event TEXT NOT NULL,
       details TEXT,
       card_last4 TEXT,
       status TEXT,
       message TEXT,
       source TEXT,
       caller_phone TEXT,
       api_key_name TEXT,
       logged_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_account_logs_club ON account_logs(club_id, logged_at)`,
    // כתובת קבועה לכניסה אוטומטית לאתר הניהול של המקווה (קוד סודי לכל מערכת)
    `CREATE TABLE IF NOT EXISTS admin_links (
       code TEXT PRIMARY KEY,
       token_id INTEGER NOT NULL,
       active INTEGER NOT NULL DEFAULT 1,
       created_at TEXT DEFAULT CURRENT_TIMESTAMP,
       created_by INTEGER,
       last_used_at TEXT,
       uses INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS idx_admin_links_token ON admin_links(token_id)`,
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();

  // עמודות חדשות בטבלאות קיימות - מתעלמים אם כבר קיימות
  const alters = [
    `ALTER TABLE saas_users ADD COLUMN api_scopes TEXT DEFAULT ''`,
    `ALTER TABLE saas_users ADD COLUMN google_sub TEXT`,
    `ALTER TABLE saas_users ADD COLUMN avatar_url TEXT`,
    `ALTER TABLE saas_users ADD COLUMN active INTEGER DEFAULT 1`,
    `ALTER TABLE saas_users ADD COLUMN password_hash TEXT`,
    `ALTER TABLE saas_users ADD COLUMN password_salt TEXT`,
    `ALTER TABLE saas_sessions ADD COLUMN rule_id INTEGER`,
    `ALTER TABLE saas_sessions ADD COLUMN method TEXT`,
    // פירוט היסטוריית רכישות
    `ALTER TABLE charge_logs ADD COLUMN amount_agorot INTEGER`,
    `ALTER TABLE charge_logs ADD COLUMN item_type TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN item_name TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN start_date TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN end_date TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN card_last4 TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN client_phone TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN source TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN api_key_name TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN logged_at TEXT`,
    // פירוט יתרה זמנית (זיכוי) בתשלום
    `ALTER TABLE charge_logs ADD COLUMN payment_method TEXT`,
    `ALTER TABLE charge_logs ADD COLUMN card_amount_agorot INTEGER`,
    `ALTER TABLE charge_logs ADD COLUMN temp_used_agorot INTEGER`,
    `ALTER TABLE charge_logs ADD COLUMN temp_balance_before_agorot INTEGER`,
    `ALTER TABLE charge_logs ADD COLUMN temp_balance_after_agorot INTEGER`,
    `ALTER TABLE charge_logs ADD COLUMN temp_deduct_ok INTEGER`,
    // פירוט היסטוריית מסופים
    `ALTER TABLE terminal_logs ADD COLUMN terminal_name TEXT`,
    `ALTER TABLE terminal_logs ADD COLUMN source TEXT`,
    `ALTER TABLE terminal_logs ADD COLUMN api_key_name TEXT`,
  ];
  for (const sql of alters) {
    try { await env.DB.prepare(sql).run(); } catch (e) { /* duplicate column */ }
  }

  // ניקוי סשנים שפג תוקפם
  try {
    await env.DB.prepare("DELETE FROM saas_sessions WHERE expires_at < ?").bind(Math.floor(Date.now() / 1000)).run();
  } catch (e) {}

  schemaReady = true;
}
