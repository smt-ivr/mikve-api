// settings.js - הגדרות אישיות לכל מערכת (מוסד)
// כל ברירות המחדל שומרות על ההתנהגות שהייתה לפני שהיו הגדרות.

export const SETTINGS_SCHEMA = [
  { group: 'greeting', title: 'מה מוקרא בכניסה', items: [
    { key: 'say_temp_balance', type: 'bool', default: true, label: 'זיכוי ביתרה הזמנית', hint: '"יש לכם זיכוי ביתרה הזמנית בסך..." מיד אחרי השלום (רק כשיש זיכוי)' },
    { key: 'say_group', type: 'bool', default: true, label: 'סוג המנוי', hint: '"סוג המנוי שלך הוא..." לפי הקבוצה של הלקוח' },
    { key: 'say_balance', type: 'bool', default: true, label: 'יתרת פעימות', hint: '"יתרת הפעימות שלך היא..."' },
    { key: 'say_sub_exp', type: 'bool', default: true, label: 'תוקף המנוי', hint: '"תוקף המנוי שלכם הוא עד..."' },
    { key: 'say_lic_exp', type: 'bool', default: true, label: 'תוקף הרישיון', hint: '"ותוקף הרישיון שלכם הוא עד..."' },
  ] },
  { group: 'menus', title: 'אפשרויות בתפריט הטלפוני', items: [
    { key: 'menu_credit', type: 'bool', default: true, label: 'טעינת פעימות (1)' },
    { key: 'menu_subscription', type: 'bool', default: true, label: 'חידוש מנוי חודשי (2)' },
    { key: 'menu_license', type: 'bool', default: true, label: 'חידוש רישיון שנתי (3)' },
    { key: 'menu_management', type: 'bool', default: true, label: 'ניהול אמצעי תשלום וחידוש אוטומטי (4)' },
  ] },
  { group: 'payment', title: 'תשלום', items: [
    { key: 'temp_balance_enabled', type: 'bool', default: true, label: 'אפשר תשלום מהיתרה הזמנית', hint: 'הלקוח יכול לבחור לנצל את הזיכוי (לא חובה). כבוי = תמיד תשלום מלא באשראי' },
    { key: 'license_restrict', type: 'bool', default: true, label: 'הגבל את מועד חידוש הרישיון', hint: 'חידוש רישיון רק כשהתוקף קרוב לסיום (או שכבר פג). חל גם ב-API' },
    { key: 'license_window_days', type: 'int', default: 30, min: 1, max: 365, label: 'כמה ימים לפני תום התוקף מותר לחדש', dependsOn: 'license_restrict' },
  ] },
  { group: 'security', title: 'זיהוי ואבטחה', items: [
    { key: 'allow_id_login', type: 'bool', default: true, label: 'אפשר כניסה עם מספר תעודת זהות', hint: 'כבוי = רק לקוח שמתקשר מהטלפון הרשום במערכת יכול להיכנס' },
    { key: 'id_block_auto_renew', type: 'bool', default: true, label: 'בכניסה עם ת"ז – לחסום שינוי חידוש אוטומטי', dependsOn: 'allow_id_login' },
    { key: 'id_block_cards', type: 'bool', default: false, label: 'בכניסה עם ת"ז – לחסום הוספה ומחיקה של כרטיס אשראי', dependsOn: 'allow_id_login' },
    { key: 'say_registered_phone', type: 'bool', default: true, label: 'כשחוסמים – להקריא את מספר הטלפון הרשום', hint: 'כדי שהלקוח ידע מאיזה טלפון להתקשר' },
    { key: 'office_name', type: 'text', default: 'הנהלת המקווה', maxLength: 40, label: 'למי לפנות לעדכון פרטים', hint: 'מוקרא: "לעדכון מספר הטלפון יש לפנות ל..."' },
  ] },
];

const ITEMS = SETTINGS_SCHEMA.flatMap(g => g.items);
export const DEFAULT_SETTINGS = Object.fromEntries(ITEMS.map(i => [i.key, i.default]));

// מחזיר הגדרות שלמות ותקינות (ערכים לא מוכרים נזרקים, חסרים מקבלים ברירת מחדל)
export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const it of ITEMS) {
    let v = src[it.key];
    if (it.type === 'bool') v = v === undefined || v === null ? it.default : (v === true || v === 1 || v === '1' || v === 'true');
    else if (it.type === 'int') { v = parseInt(v, 10); if (!Number.isFinite(v)) v = it.default; v = Math.min(it.max, Math.max(it.min, v)); }
    else if (it.type === 'text') { v = typeof v === 'string' ? v.replace(/[.\-=&,]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, it.maxLength) : ''; if (!v) v = it.default; }
    out[it.key] = v;
  }
  return out;
}

export async function loadSettings(env, tokenId) {
  if (!tokenId) return { ...DEFAULT_SETTINGS };
  try {
    const row = await env.DB.prepare('SELECT settings FROM system_settings WHERE token_id = ?').bind(tokenId).first();
    return normalizeSettings(row ? JSON.parse(row.settings || '{}') : {});
  } catch (e) {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(env, tokenId, raw, userId) {
  const s = normalizeSettings(raw);
  await env.DB.prepare(`INSERT INTO system_settings (token_id, settings, updated_by, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(token_id) DO UPDATE SET settings = excluded.settings, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`)
    .bind(tokenId, JSON.stringify(s), userId || null).run();
  return s;
}
