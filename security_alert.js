const https = require('https');

const GOOGLE_MAILER_WEBHOOK_URL = process.env.MAILER_WEBHOOK_URL || 'https://script.google.com/macros/s/AKfycbygzoipBy6omG2rtrJPnSJJIFK-IJF6P6szb0y-YVzzxro45Ht9rlb5l9-_Zdd-Fx6h/exec';
const MAILER_SECRET_KEY = process.env.MAILER_SECRET_KEY || 'HOREV_SECURE_MAIL_2026_SECRET_KEY';
const SECURITY_ALERT_RECIPIENT = (process.env.SECURITY_ALERT_EMAIL || 'yinonshvat@horev.org.il').trim();

const SECURITY_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
const FAILED_WINDOW_MS = 15 * 60 * 1000;
const FAILED_THRESHOLD_FOR_EMAIL = 3;

const securityAlertCooldownMap = new Map();
const failedAttemptsByIpMap = new Map();

function extractClientIp(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  const realIp = req?.headers?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function trackFailedAttemptForIp(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const list = (failedAttemptsByIpMap.get(key) || []).filter(ts => (now - ts) <= FAILED_WINDOW_MS);
  list.push(now);
  failedAttemptsByIpMap.set(key, list);
  return list.length;
}

function postMailWebhook(payload) {
  const jsonBody = JSON.stringify({
    secretKey: MAILER_SECRET_KEY,
    to: payload.to || '',
    cc: '',
    subject: payload.subject || 'התראת אבטחה - מוסדות חורב ירושלים',
    html: payload.html || '',
    text: payload.text || ''
  });
  const payloadBuffer = Buffer.from(jsonBody, 'utf8');

  return new Promise((resolve) => {
    const sendRequest = (urlStr, isRedirect = false, redirectCount = 0) => {
      if (redirectCount > 5) return resolve(false);
      const url = new URL(urlStr);
      const options = {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: isRedirect ? 'GET' : 'POST',
        rejectUnauthorized: false,
        headers: isRedirect ? {} : {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payloadBuffer.length
        },
        timeout: 12000
      };
      const req = https.request(options, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return sendRequest(res.headers.location, true, redirectCount + 1);
        }
        res.on('data', () => {});
        res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 400));
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      if (!isRedirect) req.write(payloadBuffer);
      req.end();
    };
    sendRequest(GOOGLE_MAILER_WEBHOOK_URL);
  });
}

/**
 * התראת אבטחה חכמה על ניסיונות כניסה לא תקינים (זהה למדיניות מפות חורב)
 */
async function reportSecurityLoginAlert({
  appName,
  appUrl = '',
  req,
  outcome = 'FAILED', // 'BLOCKED' | 'FAILED'
  isAdminAttempt = false,
  identifier = '',
  loginMethod = '',
  reason = ''
}) {
  if (!SECURITY_ALERT_RECIPIENT || outcome === 'SUCCESS') return;

  try {
    const ip = extractClientIp(req);
    const userAgent = req?.headers?.['user-agent'] || '—';
    const isBlocked = outcome === 'BLOCKED';
    const failCount = outcome === 'FAILED' ? trackFailedAttemptForIp(ip) : 1;

    const shouldAlert = isBlocked || isAdminAttempt || failCount >= FAILED_THRESHOLD_FOR_EMAIL;
    if (!shouldAlert) return;

    const alertType = isBlocked ? 'BLOCKED_ACCESS' : (isAdminAttempt ? 'ADMIN_FAILED' : 'REPEATED_FAILED');
    const cooldownKey = `${appName}::${ip}::${alertType}`;
    const lastSent = securityAlertCooldownMap.get(cooldownKey) || 0;
    if (Date.now() - lastSent < SECURITY_ALERT_COOLDOWN_MS) return;
    securityAlertCooldownMap.set(cooldownKey, Date.now());

    const nowHe = new Date().toLocaleString('he-IL', {
      timeZone: 'Asia/Jerusalem',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });

    const severityTitle = isBlocked
      ? '🚫 ניסיון כניסה חסום (ללא הרשאה)'
      : isAdminAttempt
      ? '🔐 ניסיון כניסה כושל לחשבון מנהל!'
      : `⚠️ זוהו ${failCount} ניסיונות כניסה כושלים רצופים מאותה כתובת IP`;

    const subject = `🚨 התראת אבטחה – ${appName}: ${severityTitle}`;
    const html = `
      <div dir="rtl" style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 580px; margin: 0 auto; border: 2px solid #b89535; border-radius: 12px; overflow: hidden; background: #ffffff;">
        <div style="background: linear-gradient(135deg, #0f172a 0%, #136b94 100%); color: #ffffff; padding: 16px 20px; border-bottom: 3px solid #b89535;">
          <div style="font-size: 13px; color: #fde047; font-weight: bold;">${escapeHtml(appName)} • מוסדות חורב ירושלים</div>
          <h2 style="margin: 6px 0 0 0; font-size: 18px;">${escapeHtml(severityTitle)}</h2>
        </div>
        <div style="padding: 18px 20px; color: #0f172a; font-size: 14px; line-height: 1.6;">
          <div style="background: #fef2f2; border: 1.5px solid #fca5a5; color: #991b1b; padding: 10px 14px; border-radius: 8px; font-weight: bold; margin-bottom: 14px;">
            סיבה: ${escapeHtml(reason || 'ניסיון התחברות לא תקין')}
          </div>
          <table style="width: 100%; border-collapse: collapse; font-size: 13.5px;">
            <tr><td style="padding: 6px 8px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0; width: 34%;">תאריך ושעה:</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(nowHe)}</td></tr>
            <tr><td style="padding: 6px 8px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">מזהה שהוזן:</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;"><strong>${escapeHtml(identifier || 'לא צוין')}</strong></td></tr>
            <tr><td style="padding: 6px 8px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">שיטת ניסיון:</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(loginMethod || 'התחברות למערכת')}</td></tr>
            <tr><td style="padding: 6px 8px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">כתובת IP:</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0; font-family: monospace;">${escapeHtml(ip)}</td></tr>
            ${failCount > 1 ? `<tr><td style="padding: 6px 8px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">ניסיונות כושלים (15 דק׳):</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0; color: #dc2626; font-weight: bold;">${failCount}</td></tr>` : ''}
            <tr><td style="padding: 6px 8px; font-weight: bold; color: #475569;">מכשיר / דפדפן:</td><td style="padding: 6px 8px; font-size: 11.5px; color: #64748b;">${escapeHtml(String(userAgent).slice(0, 140))}</td></tr>
          </table>
          ${appUrl ? `<div style="margin-top: 16px; text-align: center;"><a href="${escapeHtml(appUrl)}" style="display: inline-block; padding: 9px 18px; background: #136b94; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: bold; border: 1.5px solid #b89535;">🛡️ פתח מערכת</a></div>` : ''}
        </div>
      </div>
    `;

    await postMailWebhook({
      to: SECURITY_ALERT_RECIPIENT,
      subject,
      html,
      text: `${appName}: ${severityTitle}\nתאריך: ${nowHe}\nמזהה: ${identifier || '—'}\nשיטה: ${loginMethod || '—'}\nסיבה: ${reason || '—'}\nIP: ${ip}`
    });
  } catch (err) {
    console.warn('Security alert email warning:', err?.message);
  }
}

module.exports = { reportSecurityLoginAlert };
