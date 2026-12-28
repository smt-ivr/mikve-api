// payment.js
import { logPurchase } from './history.js';

const BASE_URL = "https://prod.xn--8dbba8a7b.com";

function cleanText(text) {
  return text ? text.replace(/[\.\-\"\'\,\:\;\!\?\(\)\[\]]/g, ' ').replace(/\s+/g, ' ').trim() : "";
}

function formatDateIL(dateString) {
  if (!dateString) return null;
  const datePart = dateString.split('T')[0]; 
  if (!datePart) return null;
  const parts = datePart.split('-'); 
  if (parts.length !== 3) return null;
  const year = parseInt(parts[0], 10);
  const month = parts[1];
  const day = parts[2];
  return { 
    year: year, 
    formatted: `${day}/${month}/${year}` 
  };
}

function getAllParams(params, prefix) {
  let arr = [];
  let i = 1;
  while(params[`${prefix}_${i}`] !== undefined) {
    arr.push(params[`${prefix}_${i}`]);
    i++;
  }
  return arr;
}

function isValidLuhn(ccNum) {
  if (!ccNum || ccNum.length < 8 || ccNum.length > 19 || !/^\d+$/.test(ccNum)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = ccNum.length - 1; i >= 0; i--) {
    let digit = parseInt(ccNum.charAt(i), 10);
    if (shouldDouble) {
      if ((digit *= 2) > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return (sum % 10) === 0;
}

function isValidExp(exp) {
  if (!exp || exp.length !== 4 || !/^\d+$/.test(exp)) return false;
  const month = parseInt(exp.substring(0, 2), 10);
  const year = parseInt(exp.substring(2, 4), 10);
  if (month < 1 || month > 12) return false;

  const now = new Date();
  const currentYear = parseInt(now.getFullYear().toString().substring(2, 4), 10);
  const currentMonth = now.getMonth() + 1;

  if (year < currentYear) return false;
  if (year === currentYear && month < currentMonth) return false;
  return true;
}

export async function processIvrFlow(clientData, params, token, env, settings = {}, opts = {}) {
  const on = (k) => settings[k] !== false; // ברירת מחדל: מופעל
  // תפריטים פעילים לפי הגדרות המערכת
  const MENUS = [
    { key: '1', on: on('menu_credit'), tts: 't-לטעינת פעימות הקישו 1' },
    { key: '2', on: on('menu_subscription'), tts: 't-לחידוש מנוי חודשי הקישו 2' },
    { key: '3', on: on('menu_license'), tts: 't-לחידוש רישיון שנתי הקישו 3' },
    { key: '4', on: on('menu_management'), tts: 't-לניהול אמצעי תשלום והוראות קבע הקישו 4' },
  ].filter(m => m.on);
  const enabledKeys = MENUS.map(m => m.key);
  const actualClubId = clientData.clubId;
  const actualClientId = clientData.id;

  const main_menus = getAllParams(params, 'main_menu');
  const peima_steps = getAllParams(params, 'peima_step');
  const sub_confirms = getAllParams(params, 'sub_confirm');
  const lic_confirms = getAllParams(params, 'lic_confirm'); 
  const cc_numbers = getAllParams(params, 'cc_number');
  const cc_exps = getAllParams(params, 'cc_exp');
  const cc_cvvs = getAllParams(params, 'cc_cvv');
  const fail_retries = getAllParams(params, 'fail_retry');

  if (fail_retries.includes('*')) return "&";

  let validMainMenus = main_menus.filter(v => enabledKeys.includes(v));
  let isMainMenuSelected = validMainMenus.length > 0;
  let selectedMenu = isMainMenuSelected ? validMainMenus[validMainMenus.length - 1] : null;

  // חזרה מתפריט ניהול אמצעי התשלום: מקריאים רק את התפריט הראשי (בלי הברכה)
  if (opts.backToMain) {
    const nextIdx = main_menus.length + 1;
    if (!MENUS.length) return `id_list_message=t-אין פעולות זמינות בטלפון כעת`;
    const keys = enabledKeys.join('') + (settings.allow_id_login === false ? '' : '*');
    return `read=t-תפריט ראשי.${MENUS.map(m => m.tts).join('.')}=main_menu_${nextIdx},,1,,,NO,,,,${keys},,,,,no`;
  }

  if (!isMainMenuSelected) {
    const nextIdx = main_menus.length + 1;
    const balanceInShekels = (clientData.lastBalance || 0) / 100;

    // --- סוג המנוי של הלקוח (שם הקבוצה) - להקראה בלבד ---
    let groupName = "";
    if (on('say_group')) try {
      const grpRes = await fetch(`${BASE_URL}/Group`, {
        method: 'GET',
        headers: { "Authorization": `Bearer ${token}`, "clubExternalId": params.club }
      });
      if (grpRes.ok) {
        const grpRaw = await grpRes.json();
        const grpList = Array.isArray(grpRaw) ? grpRaw : (grpRaw.data || []);
        const myGroup = grpList.find(g => g.id === clientData.groupId);
        if (myGroup) groupName = (myGroup.name || "").replace(/^\s*\d+\s*[.\-)]\s*/, '').trim();
      }
    } catch (e) { /* אם לא הצלחנו לשלוף - ממשיכים בלי שם */ }

    // הקראת סוג המנוי של הלקוח
    const typeParts = groupName ? [`t-סוג המנוי שלך הוא`, `t-${cleanText(groupName)}`] : [];

    let subEndParts = [`t-לא נמצא תוקף למנוי במערכת`];

    const subDate = formatDateIL(clientData.subscriptionEndDate);
    if (subDate) subEndParts = subDate.year >= 2124 ? [`t-תוקף המנוי שלכם הוא ללא הגבלה`] : [`t-תוקף המנוי שלכם הוא עד`, `dateH-${subDate.formatted}`];

    const licDate = formatDateIL(clientData.licenceExp);
    let licExpParts = [];
    if (licDate) licExpParts = licDate.year >= 2124 ? [`t-ותוקף הרישיון הוא ללא הגבלה`] : [`t-ותוקף הרישיון שלכם הוא עד`, `dateH-${licDate.formatted}`];

    // יתרה זמנית (זיכוי) - מוקראת מיד אחרי השלום, לפני כל השאר
    const tempBalGreet = Math.max(0, Math.round(clientData.lastTempBalance || 0));
    const tempGreetParts = tempBalGreet > 0 && on('say_temp_balance') ? [`t-יש לכם זיכוי ביתרה הזמנית בסך`, moneyTts(tempBalGreet)] : [];

    let ttsParts = [
      `t-שלום`, `t-${cleanText(`${clientData.firstName}${clientData.lastName}`)}`,
      ...tempGreetParts,
      ...typeParts,
      ...(on('say_balance') ? [`t-יתרת הפעימות שלך היא`, `n-${balanceInShekels}`, `t-שקלים`] : []),
      ...(on('say_sub_exp') ? subEndParts : []),
      ...(on('say_lic_exp') ? (on('say_sub_exp') ? licExpParts : licExpParts.map(x => x.replace('t-ותוקף', 't-תוקף'))) : []),
    ];
    if (!MENUS.length) return `id_list_message=${ttsParts.join(".")}.t-אין פעולות זמינות בטלפון כעת`;
    ttsParts.push(...MENUS.map(m => m.tts));
    // כוכבית = כניסה עם ת"ז אחרת (רק אם מותר בהגדרות)
    const keys = enabledKeys.join('') + (settings.allow_id_login === false ? '' : '*');

    return `read=${ttsParts.join(".")}=main_menu_${nextIdx},,1,,,NO,,,,${keys},,,,,no`;
  }

  const amountCancels = cc_numbers.filter(v => v === '*').length + fail_retries.filter(v => v === '2').length;
  let isAmountAccepted = false;
  let finalAmountAgorot = 0;
  let paymentItemType = 0;
  let subDates = {};
  let licDates = {};

  if (selectedMenu === '1') {
    paymentItemType = 2; 
    
    if (peima_steps.includes('*')) return "&"; 

    let peimaAcceptances = peima_steps.filter(v => v === '1').length;
    isAmountAccepted = peimaAcceptances > amountCancels;

    const groupRes = await fetch(`${BASE_URL}/Group`, {
      method: 'GET',
      headers: { "Authorization": `Bearer ${token}`, "clubExternalId": params.club }
    });
    const groupsRaw = await groupRes.json();
    const groups = Array.isArray(groupsRaw) ? groupsRaw : (groupsRaw.data || []);
    const clientGroup = groups.find(g => g.id === clientData.groupId) || {};
    
    const minAmountAgorot = clientGroup.minimumAmountToCharge != null ? clientGroup.minimumAmountToCharge : 3000;
    const stepAmountAgorot = clientGroup.stepAmountToCharge != null ? clientGroup.stepAmountToCharge : 600;
    
    const minAmount = minAmountAgorot / 100;
    const stepAmount = stepAmountAgorot / 100;

    let currentPeimaAmountShekels = minAmount;
    for (let val of peima_steps) {
      if (val === '2') currentPeimaAmountShekels += stepAmount;
      if (val === '3') {
        currentPeimaAmountShekels -= stepAmount;
        if (currentPeimaAmountShekels < minAmount) currentPeimaAmountShekels = minAmount;
      }
    }

    if (!isAmountAccepted) {
      const nextIdx = peima_steps.length + 1;
      let promptMsg = `read=t-הסכום לתשלום הוא.n-${currentPeimaAmountShekels}.t-שקלים.t-לאישור ומעבר לתשלום הקישו 1.t-להוספת.n-${stepAmount}.t-שקלים הקישו 2`;
      let allowedKeys = "12*";
      if (currentPeimaAmountShekels > minAmount) {
        promptMsg += `.t-להפחתת.n-${stepAmount}.t-שקלים הקישו 3`;
        allowedKeys = "123*";
      }
      promptMsg += `=peima_step_${nextIdx},,1,,,NO,,,,${allowedKeys},,,,,no`;
      return promptMsg;
    }
    finalAmountAgorot = currentPeimaAmountShekels * 100;

  } else if (selectedMenu === '2') {
    paymentItemType = 1;

    if (sub_confirms.includes('*')) return "&";

    // בכניסה הראשונה לחידוש מנוי חודשי - בדיקה מהשרת: אם לקבוצה לא מוגדר מנוי חודשי (useSubscription),
    // מודיעים שאין אפשרות למנוי חודשי במנוי זה (למשל ערך צבור / פעימות). פרמטר מהשרת בלבד.
    if (sub_confirms.length === 0) {
      let groupHasSubscription = true;
      let groupName = "";
      try {
        const grpRes = await fetch(`${BASE_URL}/Group`, {
          method: 'GET',
          headers: { "Authorization": `Bearer ${token}`, "clubExternalId": params.club }
        });
        if (grpRes.ok) {
          const grpRaw = await grpRes.json();
          const grpList = Array.isArray(grpRaw) ? grpRaw : (grpRaw.data || []);
          const myGroup = grpList.find(g => g.id === clientData.groupId);
          if (myGroup) {
            groupHasSubscription = myGroup.useSubscription === true; // ההחלטה - פרמטר מהשרת בלבד
            groupName = (myGroup.name || "").replace(/^\s*\d+\s*[.\-)]\s*/, '').trim(); // השם - רק להקראה בהודעה
          }
        }
      } catch (e) { /* לא הצלחנו לשלוף - ממשיכים כרגיל */ }

      if (!groupHasSubscription) {
        const msgParts = [`t-במנוי שלך`];
        if (groupName) msgParts.push(`t-${cleanText(groupName)}`);
        msgParts.push(`t-אין אפשרות לחידוש מנוי חודשי`);
        return `id_list_message=${msgParts.join(".")}`;
      }
    }

    let subAcceptances = sub_confirms.filter(v => v === '1').length;
    isAmountAccepted = subAcceptances > amountCancels;

    const subRes = await fetch(`${BASE_URL}/GetRenewSubscriptionStartAndEndDatesAndPrice/${actualClientId}`, {
      method: 'POST',
      headers: { "Authorization": `Bearer ${token}`, "clubExternalId": params.club, "Content-Type": "application/json" },
      body: JSON.stringify({})
    });

    if (!subRes.ok) return `id_list_message=t-שגיאה בשליפת נתוני המנוי`;
    const subData = await subRes.json();

    const priceAgorot = subData.price || 0;
    const priceShekels = priceAgorot / 100;
    const fromDate = formatDateIL(subData.fromDate);
    const toDate = formatDateIL(subData.toDate);

    if (!isAmountAccepted) {
      const nextIdx = sub_confirms.length + 1;
      return `read=t-חידוש מנוי מתאריך.dateH-${fromDate ? fromDate.formatted : ""}.t-עד תאריך.dateH-${toDate ? toDate.formatted : ""}.t-בסך.n-${priceShekels}.t-שקלים.t-לאישור ומעבר לתשלום הקישו 1=sub_confirm_${nextIdx},,1,,,NO,,,,1*,,,,,no`;
    }
    finalAmountAgorot = priceAgorot;
    subDates = { startDate: subData.fromDate, endDate: subData.toDate };

  } else if (selectedMenu === '3') {
    paymentItemType = 6; 
    
    if (lic_confirms.includes('*')) return "&"; 

    // חידוש רישיון מותר רק כשנותר חודש או פחות לתום התוקף (או שכבר פג)
    const licBlock = licenceRenewBlock(clientData.licenceExp, new Date(), settings);
    if (licBlock) return `id_list_message=${licBlock}`;

    let licAcceptances = lic_confirms.filter(v => v === '1').length;
    isAmountAccepted = licAcceptances > amountCancels;

    const clubRes = await fetch(`${BASE_URL}/Club/GetCurrent`, {
      method: 'GET',
      headers: { "Authorization": `Bearer ${token}`, "clubExternalId": params.club }
    });

    if (!clubRes.ok) return `id_list_message=t-שגיאה בשליפת נתוני המערכת`;
    const clubData = await clubRes.json();

    const priceAgorot = clubData.licensePrice || 0;
    const priceShekels = priceAgorot / 100;
    
    let currentLicDate = new Date();
    if (clientData.licenceExp) {
       const parsed = new Date(clientData.licenceExp);
       if (!isNaN(parsed.getTime())) currentLicDate = parsed;
    }
    
    const newLicDate = new Date(currentLicDate);
    newLicDate.setFullYear(newLicDate.getFullYear() + 1);
    
    const formattedNewLicDate = `${newLicDate.getDate()}/${newLicDate.getMonth() + 1}/${newLicDate.getFullYear()}`;

    if (!isAmountAccepted) {
      const nextIdx = lic_confirms.length + 1;
      return `read=t-חידוש רשיון שנתי בסך.n-${priceShekels}.t-שקלים.t-הרישיון יחודש עד תאריך.dateH-${formattedNewLicDate}.t-לאישור ומעבר לתשלום הקישו 1=lic_confirm_${nextIdx},,1,,,NO,,,,1*,,,,,no`;
    }
    finalAmountAgorot = priceAgorot;
    licDates = { startDate: currentLicDate.toISOString(), endDate: newLicDate.toISOString() };
  }

  finalAmountAgorot = Math.round(finalAmountAgorot);
  if (finalAmountAgorot === 0) {
    return `id_list_message=t-אין סכום לתשלום`;
  }

  let actionName = "";
  if (paymentItemType === 2) actionName = "טעינת פעימות";
  else if (paymentItemType === 1) actionName = "חידוש מנוי חודשי";
  else if (paymentItemType === 6) actionName = "חידוש רישיון שנתי";
  const periodDates = paymentItemType === 1 ? subDates : (paymentItemType === 6 ? licDates : {});

  // ------------------------------------------------------------------
  // יתרה זמנית (זיכוי): הלקוח בוחר אם לנצל אותה. לא חובה.
  // ------------------------------------------------------------------
  const tempBalAgorot = Math.max(0, Math.round(clientData.lastTempBalance || 0));
  const canUseTemp = on('temp_balance_enabled') && tempBalAgorot > 0 && [1, 2, 6].includes(paymentItemType);
  const temp_uses = getAllParams(params, 'temp_use');
  if (temp_uses.includes('*')) return "&";
  const tempAnswers = temp_uses.filter(v => v === '1' || v === '2');
  let useTemp = false;

  if (canUseTemp) {
    if (tempAnswers.length <= amountCancels) {
      const usable = Math.min(tempBalAgorot, finalAmountAgorot);
      const rest = finalAmountAgorot - usable;
      const parts = [
        `t-יש לכם זיכוי ביתרה הזמנית בסך`, moneyTts(tempBalAgorot),
        `t-אינכם חייבים לנצל אותו`,
        `t-לניצול הזיכוי הקישו 1`,
        `t-במקרה זה ינוכו מהזיכוי`, moneyTts(usable),
        ...(rest > 0 ? [`t-ויתרת התשלום בסך`, moneyTts(rest), `t-תחויב בכרטיס אשראי`] : [`t-ולא יתבצע חיוב בכרטיס אשראי`]),
        `t-לתשלום מלא בכרטיס אשראי בסך`, moneyTts(finalAmountAgorot), `t-ללא ניצול הזיכוי הקישו 2`
      ];
      return `read=${parts.join(".")}=temp_use_${temp_uses.length + 1},,1,,,NO,,,,12*,,,,,no`;
    }
    useTemp = tempAnswers[tempAnswers.length - 1] === '1';
  }

  const tempUsedAgorot = useTemp ? Math.min(tempBalAgorot, finalAmountAgorot) : 0;
  const chargeAgorot = finalAmountAgorot - tempUsedAgorot;
  const paymentMethod = tempUsedAgorot > 0 ? (chargeAgorot > 0 ? 'mixed' : 'temp_balance') : 'card';

  const logBase = {
    clubId: params.club, clientId: actualClientId, amountAgorot: finalAmountAgorot,
    callerPhone: params.ApiPhone || "", clientName: cleanText(`${clientData.firstName || ""} ${clientData.lastName || ""}`),
    personalId: clientData.personalId || "", clientPhone: clientData.phone || null,
    itemType: paymentItemType, startDate: periodDates.startDate, endDate: periodDates.endDate,
    source: 'phone', paymentMethod, tempUsedAgorot, cardAmountAgorot: chargeAgorot, tempBalanceBeforeAgorot: tempBalAgorot
  };

  // ------------------------------------------------------------------
  // הזיכוי מכסה את כל הסכום - בלי כרטיס אשראי בכלל
  // ------------------------------------------------------------------
  if (useTemp && chargeAgorot === 0) {
    const U = tempUsedAgorot;
    let failMsg = null, dedOk = false;

    if (paymentItemType === 2) {
      dedOk = await mkBalanceOp(actualClientId, actualClubId, 2, -U, token, params.club);   // זיכוי יורד
      if (!dedOk) failMsg = "ניצול הזיכוי נכשל";
      else {
        const addOk = await mkBalanceOp(actualClientId, actualClubId, 1, U, token, params.club); // פעימות עולות
        if (!addOk) {
          await mkBalanceOp(actualClientId, actualClubId, 2, U, token, params.club);           // מחזירים את הזיכוי
          dedOk = false; failMsg = "טעינת הפעימות נכשלה והזיכוי הוחזר";
        }
      }
    } else {
      // מנוי / רישיון: מעדכנים תאריך, מוודאים מול השרת שהתעדכן, ורק אז מורידים מהזיכוי
      const renewed = await renewPeriod(paymentItemType, clientData, periodDates, token, params.club);
      if (!renewed.ok) failMsg = paymentItemType === 1 ? "עדכון תאריך המנוי נכשל" : "עדכון תאריך הרישיון נכשל";
      else {
        dedOk = await mkBalanceOp(actualClientId, actualClubId, 2, -U, token, params.club);
        if (!dedOk) failMsg = "החידוש בוצע אך ההורדה מהזיכוי נכשלה";
      }
    }

    const after = await fetchClient(actualClientId, token, params.club);
    const remain = after && after.lastTempBalance != null ? Math.max(0, Math.round(after.lastTempBalance)) : (tempBalAgorot - (dedOk ? U : 0));
    const productOk = failMsg === null || failMsg === "החידוש בוצע אך ההורדה מהזיכוי נכשלה";

    await logPurchase(env, { ...logBase, success: productOk, message: failMsg || "הצלחה", cardLast4: null,
      tempUsedAgorot: dedOk ? U : 0, tempDeductOk: dedOk, tempBalanceAfterAgorot: remain, cardAmountAgorot: 0 });

    if (!productOk) {
      return `id_list_message=t-${failMsg}.t-לא נוכה דבר מהזיכוי ולא בוצע חיוב.t-ניתן לנסות שוב או לשלם בכרטיס אשראי`;
    }
    const parts = [`t-${actionName}`, `t-בוצע בהצלחה מתוך הזיכוי`, `t-נוכו מהזיכוי`, moneyTts(U), `t-ללא חיוב בכרטיס אשראי`];
    parts.push(...periodTts(paymentItemType, periodDates));
    if (!dedOk) parts.push(`t-שימו לב`, `t-אירעה שגיאה בעדכון יתרת הזיכוי`);
    else parts.push(...remainTts(remain));
    return `id_list_message=${parts.join(".")}`;
  }

  // ------------------------------------------------------------------
  // תשלום בכרטיס אשראי (מלא, או רק ההפרש אחרי הזיכוי)
  // ------------------------------------------------------------------
  const ccNumCancels = cc_exps.filter(v => v === '*').length + fail_retries.length;
  let validCcNumbers = cc_numbers.filter(v => v !== '*' && isValidLuhn(v));
  let isCcNumValid = validCcNumbers.length > ccNumCancels;
  let currentCcNumber = isCcNumValid ? validCcNumbers[validCcNumbers.length - 1] : null;

  if (!isCcNumValid) {
    const nextIdx = cc_numbers.length + 1;
    let msg = "m-1422";
    if (cc_numbers.length > 0) {
      const lastEntered = cc_numbers[cc_numbers.length - 1];
      if (lastEntered !== '*' && !isValidLuhn(lastEntered)) {
        msg = "t-מספר כרטיס שגוי.m-1422";
      }
    }
    if (msg === "m-1422" && canUseTemp) msg = `t-חיוב בכרטיס אשראי בסך.${moneyTts(chargeAgorot)}.m-1422`;
    return `read=${msg}=cc_number_${nextIdx},,16,,,NO,,,,,,,,,no`;
  }

  const ccExpCancels = cc_cvvs.filter(v => v === '*').length + fail_retries.length;
  let validCcExps = cc_exps.filter(v => v !== '*' && isValidExp(v));
  let isCcExpValid = validCcExps.length > ccExpCancels;
  let currentCcExp = isCcExpValid ? validCcExps[validCcExps.length - 1] : null;

  if (!isCcExpValid) {
    const nextIdx = cc_exps.length + 1;
    let msg = "m-1424";
    if (cc_exps.length > 0) {
      const lastEntered = cc_exps[cc_exps.length - 1];
      if (lastEntered !== '*' && !isValidExp(lastEntered)) {
        msg = "t-תוקף שגוי.m-1424";
      }
    }
    return `read=${msg}=cc_exp_${nextIdx},,4,,,NO,,,,,,,,,no`;
  }

  const ccCvvCancels = fail_retries.length;
  let validCcCvvs = cc_cvvs.filter(v => v !== '*' && v.length >= 3);
  let isCcCvvValid = validCcCvvs.length > ccCvvCancels;
  let currentCcCvv = isCcCvvValid ? validCcCvvs[validCcCvvs.length - 1] : null;

  if (!isCcCvvValid) {
    const nextIdx = cc_cvvs.length + 1;
    return `read=m-1428=cc_cvv_${nextIdx},,4,3,,NO,,,,,,,,,no`;
  }

  const paymentPayload = {
    payments: [{ clientId: actualClientId, clubId: actualClubId, amount: chargeAgorot, paymentType: 1, creditCardNumber: currentCcNumber, expDate: currentCcExp, cvv: currentCcCvv, personalId: "" }],
    purchaseItems: [{
      transactionType: 1,
      itemType: paymentItemType,
      clientId: actualClientId,
      clubId: actualClubId,
      price: chargeAgorot,
      qty: 1,
      totalPrice: chargeAgorot
    }],
    IsAdminUser: true, clientId: actualClientId, clubId: actualClubId, amount: chargeAgorot
  };

  if (paymentItemType === 2) {
    paymentPayload.purchaseItems[0].moneyValue = chargeAgorot;
  } else if (paymentItemType === 1) {
    paymentPayload.purchaseItems[0].startDate = subDates.startDate;
    paymentPayload.purchaseItems[0].endDate = subDates.endDate;
  }

  const cardLast4 = String(currentCcNumber || '').slice(-4);
  const payRes = await executePayment(paymentPayload, token, params.club);

  if (!payRes.isSuccess) {
    await logPurchase(env, { ...logBase, success: false, message: payRes.message, cardLast4,
      tempUsedAgorot: 0, tempDeductOk: null, tempBalanceAfterAgorot: tempBalAgorot });

    const nextRetryIdx = fail_retries.length + 1;
    let retryMsg = `read=t-התשלום נכשל.t-השגיאה מהסליקה היא.t-${payRes.message}.t-להקשת אשראי מחדש הקישו 1`;
    let allowed = "1*";
    if (paymentItemType === 2) {
      retryMsg += `.t-לבחירת סכום אחר הקישו 2`;
      allowed = "12*";
    }
    retryMsg += `.t-לחזרה לתפריט הראשי הקישו כוכבית=fail_retry_${nextRetryIdx},,1,,,NO,,,,${allowed},,,,,no`;
    return retryMsg;
  }

  // החיוב הצליח. אם נבחר ניצול זיכוי - מורידים ממנו את החלק שנוצל
  let tempOk = null;       // null = לא נוצל זיכוי
  let productNote = null;  // הערה אם המנוי/הרישיון לא התעדכן
  if (tempUsedAgorot > 0) {
    if (paymentItemType === 2) {
      const dedOk = await mkBalanceOp(actualClientId, actualClubId, 2, -tempUsedAgorot, token, params.club);
      tempOk = false;
      if (dedOk) {
        const addOk = await mkBalanceOp(actualClientId, actualClubId, 1, tempUsedAgorot, token, params.club);
        if (addOk) tempOk = true;
        else await mkBalanceOp(actualClientId, actualClubId, 2, tempUsedAgorot, token, params.club); // מחזירים את הזיכוי
      }
    } else {
      // מוודאים מול השרת שהמנוי/הרישיון התחדש. אם לא - מחדשים ידנית ומוודאים שוב
      let renewed = await verifyRenewed(paymentItemType, clientData, token, params.club);
      if (!renewed) renewed = (await renewPeriod(paymentItemType, clientData, periodDates, token, params.club)).ok;
      if (renewed) tempOk = await mkBalanceOp(actualClientId, actualClubId, 2, -tempUsedAgorot, token, params.club);
      else { tempOk = false; productNote = paymentItemType === 1 ? "המנוי לא התעדכן" : "הרישיון לא התעדכן"; }
    }
  }

  let remain = tempBalAgorot;
  if (tempBalAgorot > 0) {
    const after = await fetchClient(actualClientId, token, params.club);
    remain = after && after.lastTempBalance != null ? Math.max(0, Math.round(after.lastTempBalance)) : (tempBalAgorot - (tempOk ? tempUsedAgorot : 0));
  }

  const usedNow = tempOk ? tempUsedAgorot : 0;
  const logMsg = productNote ? `החיוב בוצע אך ${productNote}` : (tempOk === false ? "החיוב בוצע אך ניצול הזיכוי נכשל" : "הצלחה");
  await logPurchase(env, { ...logBase, success: true, message: logMsg, cardLast4,
    paymentMethod: usedNow > 0 ? 'mixed' : 'card', tempUsedAgorot: usedNow,
    amountAgorot: usedNow > 0 ? finalAmountAgorot : chargeAgorot,
    tempDeductOk: tempOk, tempBalanceAfterAgorot: remain });

  const parts = [`t-${actionName}`, `t-בוצע בהצלחה`];
  if (usedNow > 0) parts.push(`t-נוכו מהזיכוי`, moneyTts(usedNow), `t-וחויבו בכרטיס האשראי`, moneyTts(chargeAgorot));
  else parts.push(`t-חויבו בכרטיס האשראי`, moneyTts(chargeAgorot));
  if (!productNote) parts.push(...periodTts(paymentItemType, periodDates));
  if (productNote) parts.push(`t-שימו לב`, `t-${productNote} במערכת`, `t-הזיכוי לא נוצל`, `t-נא לפנות להנהלת המקווה`);
  else if (tempOk === false) parts.push(`t-שימו לב`, `t-ניצול הזיכוי לא הצליח והזיכוי נשאר בעינו`);
  if (tempBalAgorot > 0) parts.push(...remainTts(remain));
  return `id_list_message=${parts.join(".")}`;
}

// סכום באגורות -> הקראה (שקלים ואגורות, בלי נקודה עשרונית שמפרידה בין קטעים)
function moneyTts(agorot) {
  const a = Math.max(0, Math.round(agorot || 0));
  const sh = Math.floor(a / 100), ag = a % 100;
  if (!ag) return `n-${sh}.t-שקלים`;
  if (!sh) return `n-${ag}.t-אגורות`;
  return `n-${sh}.t-שקלים ו.n-${ag}.t-אגורות`;
}

function remainTts(remainAgorot) {
  return remainAgorot > 0
    ? [`t-יתרת הזיכוי שנשארה לכם היא`, moneyTts(remainAgorot)]
    : [`t-לא נשארה לכם יתרה בזיכוי`];
}

function periodTts(itemType, period) {
  const d = formatDateIL(period && period.endDate);
  if (!d) return [];
  if (itemType === 1) return [`t-המנוי בתוקף עד`, `dateH-${d.formatted}`];
  if (itemType === 6) return [`t-הרישיון בתוקף עד`, `dateH-${d.formatted}`];
  return [];
}

async function fetchClient(clientId, token, club) {
  try {
    const r = await fetch(`${BASE_URL}/Client/${clientId}`, { headers: { "Authorization": `Bearer ${token}`, "clubExternalId": club } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

// האם תאריך הסיום התקדם לפחות 20 יום (מנוי) / 300 יום (רישיון) לעומת לפני
function advanced(oldDate, newDate, minDays) {
  const n = newDate ? new Date(newDate).getTime() : NaN;
  if (isNaN(n)) return false;
  const o = oldDate ? new Date(oldDate).getTime() : NaN;
  const base = isNaN(o) ? Date.now() : Math.max(o, 0);
  return n - base >= minDays * 86400000 || (isNaN(o) && n > Date.now());
}

// בדיקה מול השרת שהמנוי / הרישיון התחדש
async function verifyRenewed(itemType, clientBefore, token, club) {
  const after = await fetchClient(clientBefore.id, token, club);
  if (!after) return false;
  return itemType === 1
    ? advanced(clientBefore.subscriptionEndDate, after.subscriptionEndDate, 20)
    : advanced(clientBefore.licenceExp, after.licenceExp, 300);
}

// חידוש תאריך בלי חיוב: מנוי - SubscriptionDates, רישיון - עדכון licenceExp. תמיד מאומת מול השרת אחרי העדכון
async function renewPeriod(itemType, clientData, period, token, club) {
  if (!period || !period.endDate) return { ok: false };
  if (itemType === 1) {
    await setSubscriptionEndDate(clientData.id, null, period.endDate, token, club);
  } else {
    await fetch(`${BASE_URL}/Client/${clientData.id}`, {
      method: 'PATCH',
      headers: { "Authorization": `Bearer ${token}`, "clubExternalId": club, "Content-Type": "application/json" },
      body: JSON.stringify({ ...clientData, licenceExp: period.endDate })
    });
  }
  return { ok: await verifyRenewed(itemType, clientData, token, club) };
}

// עדכון תאריך סיום המנוי — PATCH /Client/{id}/SubscriptionDates (כמו שאומת ב-capture).
// endDate = מה שהשרת החזיר ב-GetRenewSubscriptionStartAndEndDatesAndPrice (לא מנחשים — השרת יודע).
async function setSubscriptionEndDate(clientId, startDate, endDate, token, club) {
  const r = await fetch(`${BASE_URL}/Client/${clientId}/SubscriptionDates`, {
    method: 'PATCH',
    headers: { "Authorization": `Bearer ${token}`, "clubExternalId": club, "Content-Type": "application/json" },
    body: JSON.stringify({ subscriptionStartDate: startDate ?? null, subscriptionEndDate: endDate })
  });
  return r.ok;
}

// פעולת יתרה במקווה בלי אשראי (payments:[]) — moneyValue חתום באגורות (+ מוסיף, − מוריד).
// transactionType: 2 = זיכוי (יתרה זמנית) · 1 = פעימות (balance). itemType תמיד 2. (מאומת ב-captures.)
async function mkBalanceOp(clientId, clubId, transactionType, moneyValueAgorot, token, club) {
  const payload = {
    payments: [],
    purchaseItems: [{ transactionType, itemType: 2, clientId, clubId, moneyValue: moneyValueAgorot }],
    IsAdminUser: true, clientId, clubId
  };
  const r = await fetch(`${BASE_URL}/Client/AdminPurchase`, {
    method: 'POST',
    headers: { "Authorization": `Bearer ${token}`, "clubExternalId": club, "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  let res = {};
  try { res = await r.json(); } catch (e) {}
  return r.ok && (res.isSuccess !== false);
}

// חיוב בכרטיס אשראי. הרישום להיסטוריה נעשה ע"י הקורא, עם כל פרטי הזיכוי
async function executePayment(paymentPayload, token, club) {
  const payReq = await fetch(`${BASE_URL}/Client/AdminPurchase`, {
    method: 'POST',
    headers: { "Authorization": `Bearer ${token}`, "clubExternalId": club, "Content-Type": "application/json" },
    body: JSON.stringify(paymentPayload)
  });

  let payRes = {};
  try { payRes = await payReq.json(); } catch (e) {}

  const ok = !!(payReq.ok && payRes.isSuccess);
  return { isSuccess: ok, message: ok ? "הצלחה" : cleanText(payRes.message || "שגיאה בחיוב") };
}

// מחזיר הודעה אם אסור לחדש את הרישיון כרגע, אחרת null
export function licenceRenewBlock(licenceExp, now = new Date(), settings = {}) {
  if (settings.license_restrict === false) return null;
  if (!licenceExp) return null;
  const exp = new Date(licenceExp);
  if (isNaN(exp.getTime())) return null;
  const d = formatDateIL(licenceExp);
  if (d && d.year >= 2124) return `t-הרישיון שלכם בתוקף ללא הגבלה.t-אין צורך בחידוש`;
  const days = settings.license_window_days || 30;
  const limit = new Date(now);
  if (days === 30) limit.setMonth(limit.getMonth() + 1); else limit.setDate(limit.getDate() + days);
  if (exp > limit) {
    const when = days === 30 ? `t-חודש` : `n-${days}.t-ימים`;
    return `t-ניתן לחדש את הרישיון רק כאשר ${days === 30 ? 'נותר' : 'נותרו'}.${when}.t-או פחות לתום התוקף.t-תוקף הרישיון שלכם הוא עד.dateH-${d ? d.formatted : ""}`;
  }
  return null;
}
