// worker.js
import { handleSaasRequest } from './saas-api.js';
import { getValidToken } from './auth.js';
import { getActiveClient } from './clients.js';
import { processIvrFlow } from './payment.js';
import { processManagementFlow, BACK_TO_MAIN } from './management.js';
import { processTerminalFlow } from './terminals.js';
import { dashboardHTML } from './dashboard-html.js';
import { handlePublicApi } from './public-api.js';
import { ensureSchema } from './schema.js';
import { loadSettings } from './settings.js';
import apiDocs from './API.md';

const ADMIN_SITE = "https://prod.xn--8dbba8a7b.com";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/mikve' || path === '/mikve/') {
      return new Response(dashboardHTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }

    // תיעוד API להורדה (Markdown - מתאים להעברה ל-AI)
    if (path === '/mikve/docs/api.md' || path === '/mikve/api/docs') {
      const docs = apiDocs.replaceAll('{{BASE_URL}}', `${url.origin}/mikve/api/v1`);
      const headers = { "Content-Type": "text/markdown; charset=utf-8", "Access-Control-Allow-Origin": "*" };
      if (url.searchParams.has('download')) headers["Content-Disposition"] = 'attachment; filename="mikve-api-docs.md"';
      return new Response(docs, { headers });
    }

    // כתובת קבועה לכניסה אוטומטית לאתר ניהול המקווה: /mikve/go/<קוד>
    if (path.startsWith('/mikve/go/')) {
      const code = decodeURIComponent(path.substring('/mikve/go/'.length)).trim();
      const goErr = (msg) => new Response(
        `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>כניסה לאתר המקווה</title>`
        + `<style>body{font-family:system-ui,Arial;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}`
        + `.c{background:#1e293b;padding:28px 32px;border-radius:14px;max-width:420px;text-align:center;border:1px solid #334155}h1{font-size:1.2rem;margin:0 0 10px}p{color:#94a3b8;line-height:1.6}</style>`
        + `</head><body><div class="c"><h1>לא ניתן להיכנס</h1><p>${msg}</p></div></body></html>`,
        { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } });
      if (!code) return goErr("חסר קוד בכתובת.");
      try { await ensureSchema(env); } catch (e) {}
      let link;
      try {
        link = await env.DB.prepare(`
          SELECT l.code, l.token_id, t.target_club_id, t.target_username, t.target_password
          FROM admin_links l JOIN saas_tokens t ON t.id = l.token_id
          WHERE l.code = ? AND l.active = 1`).bind(code).first();
      } catch (e) { return goErr("שגיאה במסד הנתונים."); }
      if (!link) return goErr("הכתובת אינה פעילה. ייתכן שהוחלפה. יש לפנות למנהל המערכת לקבלת כתובת חדשה.");
      let token;
      try {
        token = await getValidToken({ club: link.target_club_id, user: link.target_username, pass: link.target_password }, env);
      } catch (e) { return goErr("ההתחברות למערכת המקווה נכשלה. ייתכן שפרטי ההתחברות של המערכת השתנו."); }
      try {
        await env.DB.prepare("UPDATE admin_links SET last_used_at = CURRENT_TIMESTAMP, uses = uses + 1 WHERE code = ?").bind(code).run();
      } catch (e) {}
      const dest = `${ADMIN_SITE}/adminUi/?loginToken=${encodeURIComponent(token)}`;
      return new Response(null, { status: 302, headers: { "Location": dest, "Referrer-Policy": "no-referrer" } });
    }

    if (path.startsWith('/mikve/api')) {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, X-Act-As"
      };
      
      if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
      
      let response;
      if (path === '/mikve/api/v1' || path.startsWith('/mikve/api/v1/')) {
        await ensureSchema(env);
        response = await handlePublicApi(request, env, path.substring('/mikve/api/v1'.length));
      } else {
        response = await handleSaasRequest(request, env);
      }
      const responseHeaders = new Headers(response.headers);
      for (const [key, value] of Object.entries(corsHeaders)) responseHeaders.set(key, value);
      
      return new Response(response.body, { status: response.status, headers: responseHeaders });
    }

    if (path.startsWith('/mikve/yemot')) {
      let params = {};
      if (request.method === 'GET') {
        for (const [key, value] of url.searchParams.entries()) {
          params[key] = value;
        }
      } else if (request.method === 'POST') {
        try {
          const contentType = request.headers.get("content-type") || "";
          if (contentType.includes("application/x-www-form-urlencoded")) {
            const formData = await request.formData();
            for (const [key, value] of formData.entries()) {
              params[key] = value;
            }
          } else {
            params = await request.json();
          }
        } catch (e) {
          return respond("id_list_message=t-שגיאה פורמט בקשה לא תקין");
        }
      }

      try { await ensureSchema(env); } catch (e) {}

      const userToken = params.token;
      
      if (!userToken) {
         return respond("id_list_message=t-המערכת עודכנה לשיטת חיבור חדשה אנא פנו למנהל המערכת");
      }

      let clubCreds;
      try {
          clubCreds = await env.DB.prepare(`
              SELECT t.id AS token_id, t.target_club_id, t.target_username, t.target_password, u.can_use_payment, u.can_use_terminal 
              FROM saas_tokens t 
              JOIN saas_users u ON t.user_id = u.id 
              WHERE t.token = ?
          `).bind(userToken).first();
      } catch(e) {
          return respond("id_list_message=t-שגיאה במסד הנתונים");
      }

      if (!clubCreds) {
          return respond("id_list_message=t-שגיאה מזהה מערכת לא חוקי");
      }

      if (path === '/mikve/yemot/terminal' && !clubCreds.can_use_terminal) {
          return respond("id_list_message=t-אין לחשבון זה הרשאה למערכת פתיחת דלתות");
      }

      if (path === '/mikve/yemot' && !clubCreds.can_use_payment) {
          return respond("id_list_message=t-אין לחשבון זה הרשאה למערכת סליקת אשראי");
      }

      params.club = clubCreds.target_club_id;
      params.user = clubCreds.target_username;
      params.pass = clubCreds.target_password;

      try {
        const token = await getValidToken(params, env);

        if (path === '/mikve/yemot/terminal') {
          const terminalResponse = await processTerminalFlow(params, token, env);
          return respond(terminalResponse);
        }

        const settings = await loadSettings(env, clubCreds.token_id);
        const { clientData, yemotResponse, loginMethod } = await getActiveClient(params, token, settings);
        
        if (yemotResponse) {
          return respond(yemotResponse);
        }

        let main_menus = [];
        let i = 1;
        while(params[`main_menu_${i}`] !== undefined) {
          main_menus.push(params[`main_menu_${i}`]);
          i++;
        }
        
        let validMainMenus = main_menus.filter(v => ['1','2','3','4'].includes(v));
        let selectedMenu = validMainMenus.length > 0 ? validMainMenus[validMainMenus.length - 1] : null;

        let finalResponse = "";
        
        if (selectedMenu === '4' && settings.menu_management) {
          finalResponse = await processManagementFlow(clientData, params, token, env, loginMethod, settings);
          // כוכבית בתפריט ניהול אמצעי התשלום - חזרה לתפריט הראשי
          if (finalResponse === BACK_TO_MAIN) finalResponse = await processIvrFlow(clientData, params, token, env, settings, { backToMain: true });
        } else {
          finalResponse = await processIvrFlow(clientData, params, token, env, settings);
        }

        return respond(finalResponse);

      } catch (error) {
        return respond(`id_list_message=t-שגיאה במערכת ${error.message.replace(/[\.\-]/g, ' ')}`);
      }
    }

    return new Response("נתיב לא נמצא. הגישה נדחתה.", { 
      status: 404, 
      headers: { "Content-Type": "text/plain; charset=utf-8" } 
    });
  }
};

function respond(text) {
  return new Response(text + "&", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
