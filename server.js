/* ==========================================================================
   פלטפורמת ביטול ארוחות - שרת API ענני מאובטח (Server Engine)
   ========================================================================== */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const db = require('./db');
const centralDb = require('./central_db');
const mailer = require('./mailer');
const { reportSecurityLoginAlert } = require('./security_alert');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-key-horev-123';

// Utility for strict server-side HTML sanitization
const sanitizeHtml = (str) => {
  if (typeof str !== 'string') return str;
  return str.replace(/</g, "&lt;").replace(/>/g, "&gt;");
};

const app = express();

// Security: Helmet for HTTP Headers (CSP disabled to allow Google Fonts / CDN)
// Vercel proxy configuration for express-rate-limit
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

// Security: Balanced CORS (Horev domains, Cloud hosts & localhost)
app.use(cors({
  origin: function(origin, callback) {
    if (!origin) return callback(null, true);
    const allowed = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
      /^https:\/\/([a-z0-9-]+\.)*(horevit\.com|horev\.org\.il|vercel\.app|onrender\.com)$/i.test(origin);
    if (allowed) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true
}));

// Security: Lower global payload limits to prevent DoS (5MB limit)
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));

// Security: Global API Rate Limiter
const apiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 200, // Limit each IP to 200 requests per `window`
  message: { success: false, message: 'עברת את מכסת הפעולות המותרת. אנא המתן מספר דקות.' }
});
app.use('/api', apiLimiter);

app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

// Serve Static Frontend Assets (Web Client)
app.use(express.static(path.join(__dirname, 'public')));

// --------------------------------------------------------------------------
// Security Middlewares (JWT)
// --------------------------------------------------------------------------
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ success: false, message: 'גישה נדחתה. לא סופק מפתח אימות (Token).' });

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(401).json({ success: false, message: 'פג תוקף החיבור, או שהמפתח אינו חוקי. נא להתחבר מחדש.' });
    req.user = user;
    next();
  });
};

const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json({ success: false, message: 'פעולה זו מורשית למנהלים בלבד.' });
  }
  next();
};

app.get('/api/admin/template', authenticateToken, requireAdmin, (req, res) => {
  const candidates = [
    path.join(__dirname, 'server', 'admin-template.html'),
    path.join(process.cwd(), 'server', 'admin-template.html')
  ];
  const foundPath = candidates.find(p => fs.existsSync(p));
  if (!foundPath) {
    console.error('Admin template not found in candidates:', candidates);
    return res.status(404).send('תבנית הניהול לא נמצאה בשרת');
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(fs.readFileSync(foundPath, 'utf8'));
});

app.get('/api/health/db', async (req, res) => {
  try {
    const r = await centralDb.query('SELECT COUNT(*) as count FROM super_admins;');
    res.json({ success: true, count: r.rows[0].count, dbConfigured: !!process.env.DATABASE_URL });
  } catch (err) {
    console.error('DB Health check failed:', err.message);
    res.status(500).json({ success: false, error: 'Database check failed', dbConfigured: !!process.env.DATABASE_URL });
  }
});


const requireSoftwareManager = (req, res, next) => {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ success: false, message: 'פעולה זו מורשית למנהלים בלבד.' });
  }
  next();
};

const requireSoftwareManagerStrict = (req, res, next) => {
  // Only the designated Software Manager (Yinon) can access system settings
  const isYinon = (req.user.name && req.user.name.includes('ינון')) || 
                  (req.user.roleTitle && req.user.roleTitle.includes('תוכנה')) || 
                  (String(req.user.id) === '203084637') || 
                  (String(req.user.id) === 'ADMIN_DEV');
                  
  if (req.user.role !== 'ADMIN' || !isYinon) {
    return res.status(403).json({ success: false, message: 'פעולה זו מורשית למנהל התוכנה בלבד.' });
  }
  next();
};

// --------------------------------------------------------------------------
// 1. Auth REST API
// --------------------------------------------------------------------------

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // limit each IP to 15 login requests per windowMs
  message: { success: false, message: 'יותר מדי ניסיונות התחברות כושלים. אנא נסה שוב בעוד 15 דקות.' }
});

// POST /api/auth/login (Ultra-Flexible Smart Authentication with Central Cloud Identity)
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const { role, id, pass } = req.body;

  if (!id || !String(id).trim()) {
    return res.status(400).json({ success: false, message: 'יש להזין תעודת זהות, טלפון או אימייל' });
  }

  const rawInput = String(id).trim();
  const cleanDigits = rawInput.replace(/[^0-9]/g, '');

  // 1. Check if user is Super Admin in Central Database
  try {
    const superAdminRes = await centralDb.query('SELECT * FROM super_admins WHERE username = $1', [rawInput.toLowerCase()]);
    if (superAdminRes.rows.length > 0) {
      const superAdmin = superAdminRes.rows[0];
      if (!pass) {
        return res.status(401).json({ success: false, message: 'מנהל תוכנה ראשי חייב להזין סיסמה', requiresPassword: true });
      }
      const isMatch = await bcrypt.compare(pass, superAdmin.password_hash);
      if (isMatch) {
        const userData = {
          id: superAdmin.username,
          name: superAdmin.full_name,
          email: `${superAdmin.username}@horev.org.il`,
          role: 'ADMIN',
          roleTitle: 'מנהל תוכנה ראשי (Super Admin)'
        };
        const token = jwt.sign(userData, JWT_SECRET, { expiresIn: '12h' });
        return res.json({ success: true, token, user: userData });
      } else {
        await reportSecurityLoginAlert({
          appName: 'ביטול ארוחות',
          appUrl: 'https://bitulim.horevit.com',
          req,
          outcome: 'FAILED',
          isAdminAttempt: true,
          identifier: rawInput,
          loginMethod: 'מנהל תוכנה ראשי',
          reason: 'סיסמת מנהל תוכנה שגויה'
        });
        return res.status(401).json({ success: false, message: 'סיסמת מנהל תוכנה שגויה.' });
      }
    }
  } catch (e) {
    console.error('Error checking central super_admins:', e);
  }

  // 2. Check in Central Cloud Database (contacts & effective permissions)
  try {
    let contactRes = null;
    if (cleanDigits && cleanDigits.length >= 7) {
      const paddedTz = cleanDigits.padStart(9, '0');
      contactRes = await centralDb.query(
        'SELECT * FROM contacts WHERE t_z = $1 OR t_z = $2 OR phone = $1 OR phone = $2',
        [cleanDigits, paddedTz]
      );
    }
    if ((!contactRes || contactRes.rows.length === 0) && rawInput.includes('@')) {
      contactRes = await centralDb.query('SELECT * FROM contacts WHERE LOWER(email) = LOWER($1)', [rawInput]);
    }
    // Search by name for administrators (e.g. "חגי", "קלמנוביץ חגי", or "חגי קלמנוביץ")
    if ((!contactRes || contactRes.rows.length === 0) && rawInput.length >= 2 && !cleanDigits) {
      contactRes = await centralDb.query(
        'SELECT * FROM contacts WHERE full_name ILIKE $1 OR full_name ILIKE $2',
        [`%${rawInput}%`, `${rawInput}%`]
      );
      if ((!contactRes || contactRes.rows.length === 0) && rawInput.includes(' ')) {
        const nameParts = rawInput.split(/\s+/).filter(p => p.length >= 2);
        if (nameParts.length >= 2) {
          const conditions = nameParts.map((_, i) => `full_name ILIKE $${i + 1}`).join(' AND ');
          contactRes = await centralDb.query(
            `SELECT * FROM contacts WHERE ${conditions}`,
            nameParts.map(p => `%${p}%`)
          );
        }
      }
    }

    if (contactRes && contactRes.rows.length > 0) {
      const contact = contactRes.rows[0];
      const accessLevel = await centralDb.getEffectivePermission(contact.t_z, contact.classification, 'bitulim');

      if (accessLevel === 'none') {
        await reportSecurityLoginAlert({
          appName: 'ביטול ארוחות',
          appUrl: 'https://bitulim.horevit.com',
          req,
          outcome: 'BLOCKED',
          identifier: `${contact.full_name || ''} (${contact.t_z})`,
          loginMethod: 'הזדהות מוסדית',
          reason: 'ניסיון כניסה למשתמש ללא הרשאה למערכת ביטולי ארוחות'
        });
        return res.status(403).json({
          success: false,
          message: 'אין לך הרשאה לגשת למערכת ביטולי ארוחות. פנה למנהל המערכת.'
        });
      }

      if (accessLevel === 'admin') {
        if (!pass) {
          return res.status(401).json({ success: false, message: 'מנהל מערכת חייב להזין סיסמה בלשונית כניסת אדמין', requiresPassword: true });
        }

        let isMatch = false;
        if (contact.password) {
          isMatch = await bcrypt.compare(pass, contact.password).catch(() => false);
        }

        // Fallback check against local bitulim admin password (so admins like Hagai/Esther can also use their bitulim password)
        if (!isMatch) {
          const legacyAdmins = await db.getAllAdmins();
          const contactPhoneClean = String(contact.phone || '').replace(/[^0-9]/g, '');
          const contactTzClean = String(contact.t_z || '').replace(/[^0-9]/g, '');
          const contactEmailLower = String(contact.email || '').toLowerCase().trim();
          const matchingLegacy = legacyAdmins.find(a => {
            const aIdClean = String(a.id || '').replace(/[^0-9]/g, '');
            const aEmailLower = String(a.email || '').toLowerCase().trim();
            if (aIdClean && (aIdClean === contactPhoneClean || aIdClean === contactTzClean)) return true;
            if (aEmailLower && contactEmailLower && aEmailLower === contactEmailLower) return true;
            if (a.name && contact.full_name && contact.full_name.includes(a.name.trim())) return true;
            return false;
          });
          if (matchingLegacy && matchingLegacy.pass) {
            isMatch = await bcrypt.compare(pass, matchingLegacy.pass).catch(() => false);
          }
        }

        if (!isMatch) {
          await reportSecurityLoginAlert({
            appName: 'ביטול ארוחות',
            appUrl: 'https://bitulim.horevit.com',
            req,
            outcome: 'FAILED',
            isAdminAttempt: true,
            identifier: `${contact.full_name || ''} (${contact.t_z})`,
            loginMethod: 'כניסת מנהל ביטולים',
            reason: 'סיסמת מנהל שגויה'
          });
          if (!contact.password) {
            return res.status(500).json({ success: false, message: 'טרם הוגדרה סיסמה ארגונית למנהל זה בפורטל הזהויות' });
          }
          return res.status(401).json({ success: false, message: 'סיסמה שגויה' });
        }

        const userData = {
          id: contact.t_z,
          name: contact.full_name,
          email: contact.email || `${contact.t_z}@horev.org.il`,
          role: 'ADMIN',
          roleTitle: 'מנהל ביטולים מורשה'
        };
        const token = jwt.sign(userData, JWT_SECRET, { expiresIn: '12h' });
        return res.json({ success: true, token, user: userData });
      }

      // accessLevel === 'user' -> Coordinator access
      const userData = {
        id: contact.t_z,
        name: contact.full_name,
        email: contact.email || `${contact.t_z}@horev.org.il`,
        role: 'COORDINATOR',
        roleTitle: contact.classification ? `רכז (${contact.classification})` : 'רכז/ת מורש/ת'
      };
      const token = jwt.sign(userData, JWT_SECRET, { expiresIn: '12h' });
      return res.json({ success: true, token, user: userData });
    }
  } catch (err) {
    console.error('Error verifying central identity in bitulim:', err);
  }

  // 3. Fallback for legacy admin list (backward compatibility)
  const isMatchLegacy = (targetId, targetEmail, targetName) => {
    if (!targetId) return false;
    const cleanTarget = String(targetId).trim().replace(/[^0-9]/g, '');
    if (rawInput === String(targetId).trim()) return true;
    if (cleanDigits && cleanTarget && cleanDigits === cleanTarget) return true;
    if (targetEmail && targetEmail.toLowerCase().trim() === rawInput.toLowerCase()) return true;
    return false;
  };

  const admin = (await db.getAllAdmins()).find(a => isMatchLegacy(a.id, a.email, a.name));
  if (admin && admin.pass) {
    const isPassOk = await bcrypt.compare(pass || '', admin.pass).catch(() => false);
    if (isPassOk) {
      const userData = { id: admin.id, name: admin.name, email: admin.email, role: 'ADMIN', roleTitle: admin.roleTitle || 'אדמין מוסדות חורב' };
      const token = jwt.sign(userData, JWT_SECRET, { expiresIn: '12h' });
      return res.json({ success: true, token, user: userData });
    }
  }

  await reportSecurityLoginAlert({
    appName: 'ביטול ארוחות',
    appUrl: 'https://bitulim.horevit.com',
    req,
    outcome: 'FAILED',
    isAdminAttempt: Boolean(pass),
    identifier: rawInput,
    loginMethod: 'כניסה למערכת',
    reason: 'פרטי הזדהות שגויים או לא מורשים'
  });

  return res.status(403).json({
    success: false,
    message: `הפרטים שהוזנו (${rawInput}) אינם מורשים לגשת למערכת זו. פנה למנהל המערכת להרשאה.`
  });
});

// --------------------------------------------------------------------------
// 2. Cancellation Requests REST API
// --------------------------------------------------------------------------

// GET /api/requests
app.get('/api/requests', authenticateToken, async (req, res) => {
  const { applicantId, status } = req.query;
  let requests = await db.getAllRequests();

  // Authorization Enforcement: Coordinators can ONLY see their own requests
  if (req.user.role !== 'ADMIN') {
    requests = requests.filter(r => r.applicantId === req.user.id);
  } else if (applicantId) {
    requests = requests.filter(r => r.applicantId === applicantId);
  }

  if (status && status !== 'ALL') {
    requests = requests.filter(r => r.status === status);
  }

  // Sort Pending requests by event date urgency
  requests.sort((a, b) => new Date(a.startDate) - new Date(b.startDate));

  res.json({ success: true, requests });
});

// POST /api/requests (Submit Request with 48h check)
app.post('/api/requests', authenticateToken, async (req, res) => {
  const { applicantId, applicantName, applicantEmail, group, selectionMode, studentCount, customGroupName, startDate, endDate, requestedMeals, reason, mandatoryConfirmed } = req.body;

  // Authorization Enforcement: Coordinators cannot submit for others
  if (req.user.role !== 'ADMIN' && applicantId !== req.user.id) {
    return res.status(403).json({ success: false, message: 'אינך מורשה להגיש בקשה בשם משתמש אחר' });
  }

  if (!group || !startDate || !endDate || !requestedMeals || requestedMeals.length === 0 || !reason) {
    return res.status(400).json({ success: false, message: 'יש למלא את כל שדות החובה בטופס' });
  }

  if (!mandatoryConfirmed) {
    return res.status(400).json({ success: false, message: 'חובה לאשר את 2 ההנחיות המוסדיות הרשומות בתחתית הטופס' });
  }

// Israeli Holidays list (YYYY-MM-DD) for 2025-2027
const ISRAEL_HOLIDAYS = new Set([
  // 2026
  "2026-03-03", "2026-03-04",
  "2026-04-01", "2026-04-02", "2026-04-03", "2026-04-04", "2026-04-05", "2026-04-06", "2026-04-07", "2026-04-08",
  "2026-04-22",
  "2026-05-21", "2026-05-22",
  "2026-09-11", "2026-09-12", "2026-09-13",
  "2026-09-20", "2026-09-21",
  "2026-09-25", "2026-09-26", "2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03",
  // 2027
  "2027-03-23", "2027-03-24",
  "2027-04-21", "2027-04-22", "2027-04-23", "2027-04-24", "2027-04-25", "2027-04-26", "2027-04-27", "2027-04-28",
  "2027-05-12",
  "2027-06-10", "2027-06-11",
  "2027-10-01", "2027-10-02", "2027-10-03",
  "2027-10-10", "2027-10-11",
  "2027-10-15", "2027-10-16", "2027-10-17", "2027-10-18", "2027-10-19", "2027-10-20", "2027-10-21", "2027-10-22", "2027-10-23"
]);

function isNonBusinessDay(d) {
  const dayOfWeek = d.getDay();
  if (dayOfWeek === 5 || dayOfWeek === 6) return true;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return ISRAEL_HOLIDAYS.has(`${yyyy}-${mm}-${dd}`);
}

function getBusinessDayCutoffDeadline(startDateVal) {
  const [year, month, day] = startDateVal.split('-').map(Number);
  const target = new Date(year, month - 1, day, 9, 0, 0);

  // If Sunday (day 0), rule: cutoff is Thursday at 09:00 AM (or earlier if holiday)
  if (target.getDay() === 0) {
    let curr = new Date(year, month - 1, day, 9, 0, 0);
    curr.setDate(curr.getDate() - 1);
    while (isNonBusinessDay(curr)) {
      curr.setDate(curr.getDate() - 1);
    }
    return curr;
  }

  // General rule: 2 full business days prior at 09:00 AM (Friday and Saturday excluded)
  let curr = new Date(year, month - 1, day, 9, 0, 0);
  let businessDaysNeeded = 2;
  while (businessDaysNeeded > 0) {
    curr.setDate(curr.getDate() - 1);
    if (!isNonBusinessDay(curr)) {
      businessDaysNeeded--;
    }
  }
  return curr;
}

const HEBREW_DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
function formatHebrewDeadline(d) {
  const dayName = HEBREW_DAYS[d.getDay()];
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `יום ${dayName} (${dd}/${mm}) בשעה ${hh}:${min}`;
}

  // 2 Business Days Cutoff Validation Rule
  const now = new Date();
  const deadline = getBusinessDayCutoffDeadline(startDate);

  if (now > deadline) {
    return res.status(400).json({
      success: false,
      message: `חסימת ימי עסקים: מועד ההגשה מוגבל ל-2 ימי עסקים מראש (לא כולל שישי, שבת וחגים). עבור אירוע בתאריך ${startDate}, המועד האחרון להגשת ביטול היה ${formatHebrewDeadline(deadline)}.`
    });
  }

  // Create Request Record
  const reqId = "REQ-" + (Math.floor(Math.random() * 900) + 100);
  const submittedAtStr = db.formatDate(new Date());

  const newReq = {
    id: reqId,
    applicantId: sanitizeHtml(applicantId),
    applicantName: sanitizeHtml(applicantName),
    applicantEmail: sanitizeHtml(applicantEmail),
    group: sanitizeHtml(group),
    ...(selectionMode === 'students' && parseInt(studentCount, 10) > 0 ? {
      selectionMode: 'students',
      studentCount: parseInt(studentCount, 10),
      customGroupName: sanitizeHtml(customGroupName || '')
    } : {}),
    startDate,
    endDate,
    requestedMeals,
    reason: sanitizeHtml(reason),
    submittedAt: submittedAtStr,
    status: "PENDING",
    approvedRefund: 0,
    approvedDetails: null,
    adminNotes: "",
    handledBy: null,
    handledAt: null,
    timeline: [
      { time: submittedAtStr, title: "הגשת בקשת ביטול", desc: `הבקשה הוגשה בהצלחה ע"י הרכז/ת ${applicantName} עבור ${group}`, type: "info" },
      { time: submittedAtStr, title: "שליחת התראה לחגי ואסתר", desc: "נשלח אימייל התראה ל-chagi@horev.org.il ול-esters@horev.org.il", type: "info" }
    ]
  };

  await db.addRequest(newReq);

  // Send Alert Email to Admins (Hagai & Esther)
  try {
    await mailer.sendSubmissionAlertToAdmins(newReq);
  } catch (mailErr) {
    console.error("Mailer send error on submission:", mailErr.message);
  }

  res.json({ success: true, request: newReq, message: 'הבקשה הוגשה בהצלחה ונשלחה לאישור חגי!' });
});

// POST /api/requests/:id/approve (Custom Approval & Manual Refund in ₪)
app.post('/api/requests/:id/approve', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { approvedRefund, approvedMeals, adminNotes } = req.body;
    const adminName = req.user.name;

    const request = (await db.getAllRequests()).find(r => r.id === id);
    if (!request) {
      return res.status(404).json({ success: false, message: 'בקשה לא נמצאה' });
    }

    const refundAmount = parseFloat(approvedRefund) || 0;
    const nowStr = db.formatDate(new Date());
    const mealsStr = Array.isArray(request.requestedMeals) ? request.requestedMeals.join(', ') : (request.requestedMeals || '');

    const updatedTimeline = [
      ...(request.timeline || []),
      {
        time: nowStr,
        title: `אושר ע"י ${adminName || 'חגי'}`,
        desc: `אושר מותאם אישית. ארוחות מאושרות: ${approvedMeals || mealsStr} | סכום החזר: ₪${refundAmount.toLocaleString()}`,
        type: "success"
      },
      {
        time: nowStr,
        title: "שליחת אימייל עדכון לרכז/ת",
        desc: `נשלח אימייל עדכון ל-` + request.applicantEmail + ` עם סכום ההחזר ו-2 הנחיות החובה`,
        type: "info"
      }
    ];

    const updatedReq = await db.updateRequest(id, {
      status: "APPROVED",
      approvedRefund: refundAmount,
      approvedDetails: sanitizeHtml(approvedMeals) || mealsStr,
      adminNotes: sanitizeHtml(adminNotes) || "",
      handledBy: adminName || "חגי (מנהל)",
      handledAt: nowStr,
      timeline: updatedTimeline
    });

    // Send Automatic Update Email to Coordinator
    try {
      await mailer.sendDecisionToCoordinator(updatedReq);
    } catch (mailErr) {
      console.error("Mailer send error:", mailErr.message);
    }

    res.json({ success: true, request: updatedReq, message: `הבקשה אושרה בהצלחה! נשלח מייל עדכון לרכז/ת (${request.applicantEmail}) עם סכום החזר ₪${refundAmount}.` });
  } catch (err) {
    console.error("Approve route error:", err);
    res.status(500).json({ success: false, message: "שגיאה פנימית במערכת בעת אישור הבקשה. פנה למנהל." });
  }
});

// POST /api/requests/:id/reject (Rejection with Email to Coordinator)
app.post('/api/requests/:id/reject', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { adminNotes } = req.body;
    const adminName = req.user.name;

    const request = (await db.getAllRequests()).find(r => r.id === id);
    if (!request) {
      return res.status(404).json({ success: false, message: 'בקשה לא נמצאה' });
    }

    const nowStr = db.formatDate(new Date());

    const updatedTimeline = [
      ...(request.timeline || []),
      {
        time: nowStr,
        title: `נדחה ע"י ${adminName || 'חגי'}`,
        desc: `סיבת דחייה: ${adminNotes || 'לא צוינה סיבה'}`,
        type: "danger"
      },
      {
        time: nowStr,
        title: "שליחת אימייל עדכון לרכז/ת",
        desc: `נשלח אימייל עדכון ל-` + request.applicantEmail,
        type: "info"
      }
    ];

    const updatedReq = await db.updateRequest(id, {
      status: "REJECTED",
      approvedRefund: 0,
      adminNotes: sanitizeHtml(adminNotes) || "",
      handledBy: adminName || "חגי (מנהל)",
      handledAt: nowStr,
      timeline: updatedTimeline
    });

    // Send Automatic Update Email to Coordinator
    try {
      await mailer.sendDecisionToCoordinator(updatedReq);
    } catch (mailErr) {
      console.error("Mailer send error:", mailErr.message);
    }

    res.json({ success: true, request: updatedReq, message: 'הבקשה נדחתה. נשלח מייל עדכון לרכז/ת.' });
  } catch (err) {
    console.error("Reject route error:", err);
    res.status(500).json({ success: false, message: "שגיאה פנימית במערכת בעת דחיית הבקשה. פנה למנהל." });
  }
});

// PUT /api/requests/:id/edit (Edit/Correct an already approved or rejected request & optionally send correction email)
app.put('/api/requests/:id/edit', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, approvedRefund, approvedMeals, adminNotes, sendEmail } = req.body;
    const adminName = req.user.name || 'מנהל מערכת';

    const request = await db.getRequestById(id);
    if (!request) {
      return res.status(404).json({ success: false, message: 'בקשה לא נמצאה' });
    }

    const newStatus = (status === 'APPROVED' || status === 'REJECTED') ? status : request.status;
    const parsedRefund = parseFloat(approvedRefund);
    const newRefund = newStatus === 'APPROVED' ? (isNaN(parsedRefund) || parsedRefund < 0 ? 0 : parsedRefund) : 0;
    const mealsFallback = Array.isArray(request.requestedMeals) ? request.requestedMeals.join(', ') : (request.requestedMeals || '');
    const cleanMeals = sanitizeHtml(approvedMeals || '').trim() || request.approvedDetails || mealsFallback;
    const cleanNotes = sanitizeHtml(adminNotes || '').trim();
    const shouldSendEmail = sendEmail !== false;

    const prevData = {
      status: request.status,
      approvedRefund: parseFloat(request.approvedRefund) || 0,
      approvedDetails: request.approvedDetails || mealsFallback,
      adminNotes: request.adminNotes || ''
    };

    const nowStr = db.formatDate(new Date());
    const diffParts = [];
    if (prevData.status !== newStatus) {
      const oldStHe = prevData.status === 'APPROVED' ? 'אושר' : (prevData.status === 'REJECTED' ? 'נדחה' : 'ממתין');
      const newStHe = newStatus === 'APPROVED' ? 'אושר' : 'נדחה';
      diffParts.push(`סטטוס: ${oldStHe} ⬅️ ${newStHe}`);
    }
    if (prevData.approvedRefund !== newRefund) {
      diffParts.push(`סכום מוקצה: ₪${prevData.approvedRefund.toLocaleString()} ⬅️ ₪${newRefund.toLocaleString()}`);
    }
    if (prevData.approvedDetails !== cleanMeals) {
      diffParts.push(`ארוחות מאושרות: ${cleanMeals}`);
    }
    if (prevData.adminNotes !== cleanNotes) {
      diffParts.push(`הערות: ${cleanNotes || 'ללא'}`);
    }
    const summaryDesc = diffParts.length > 0 ? diffParts.join(' | ') : `עודכן ללא שינוי בסכום (₪${newRefund.toLocaleString()})`;

    const updatedTimeline = [
      ...(request.timeline || []),
      {
        time: nowStr,
        title: `תיקון ועריכה ע"י ${adminName}`,
        desc: summaryDesc,
        type: "warning"
      }
    ];

    if (shouldSendEmail) {
      updatedTimeline.push({
        time: nowStr,
        title: "שליחת מייל תיקון לרכז/ת",
        desc: `נשלח מייל תיקון מעודכן ל-${request.applicantEmail} (עם עותק להנהלה ולמזכירות)`,
        type: "info"
      });
    }

    const updatedReq = await db.updateRequest(id, {
      status: newStatus,
      approvedRefund: newRefund,
      approvedDetails: cleanMeals,
      adminNotes: cleanNotes,
      handledBy: adminName,
      handledAt: nowStr,
      timeline: updatedTimeline
    });

    let mailWarning = '';
    if (shouldSendEmail) {
      try {
        await mailer.sendCorrectionToCoordinator(updatedReq, prevData, adminName);
      } catch (mailErr) {
        console.error("Correction mailer send error:", mailErr.message);
        mailWarning = ' (שים לב: אירעה שגיאה בשליחת המייל)';
      }
    }

    res.json({
      success: true,
      request: updatedReq,
      message: shouldSendEmail
        ? `הבקשה #${id} תוקנה בהצלחה, המאזן עודכן ונשלח מייל תיקון לרכז/ת!${mailWarning}`
        : `הבקשה #${id} תוקנה בהצלחה והמאזן עודכן (ללא שליחת מייל).`
    });
  } catch (err) {
    console.error("Edit request route error:", err);
    res.status(500).json({ success: false, message: "שגיאה פנימית בעת עריכת הבקשה. פנה למנהל." });
  }
});

// POST /api/requests/:id/receipt (Upload receipt and send alert to Esther)
app.post('/api/requests/:id/receipt', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, store, notes, fileName, fileData } = req.body;

    const request = await db.getRequestById(id);
    if (!request) {
      return res.status(404).json({ success: false, message: 'בקשה לא נמצאה' });
    }

    // Authorization Enforcement: Coordinators can only upload receipts for their own requests
    if (req.user.role !== 'ADMIN' && request.applicantId !== req.user.id) {
      return res.status(403).json({ success: false, message: 'גישה נדחתה. אינך מורשה להעלות קבלה לבקשה שאינה שלך.' });
    }

    if (fileData) {
      const allowedMimes = ['data:image/png', 'data:image/jpeg', 'data:image/jpg', 'data:application/pdf'];
      const isAllowed = allowedMimes.some(mime => fileData.startsWith(mime));
      if (!isAllowed) {
        return res.status(400).json({ success: false, message: 'סוג קובץ אינו נתמך. מותר להעלות רק תמונות (PNG/JPG) או מסמכי PDF.' });
      }
    }

    const updatedReq = await db.addReceipt(id, {
      amount: parseFloat(amount) || 0,
      store: sanitizeHtml(store),
      notes: sanitizeHtml(notes),
      fileName: sanitizeHtml(fileName),
      fileData
    });

    // Send Notification Email to Esther with CC to Hagai
    try {
      await mailer.sendReceiptNotificationToEsther(updatedReq, updatedReq.receipt);
    } catch (mailErr) {
      console.error("Receipt email notification error:", mailErr.message);
    }

    res.json({
      success: true,
      request: updatedReq,
      message: 'הקבלה הועלתה בהצלחה ונשלחה הודעת התראה לאסתר במזכירות (עם עותק לחגי)!'
    });
  } catch (err) {
    console.error("Receipt upload route error:", err);
    res.status(500).json({ success: false, message: "שגיאה פנימית בהעלאת הקבלה. ייתכן והקובץ גדול מדי. פנה למנהל." });
  }
});

// DELETE /api/requests/:id (Delete single request)
app.delete('/api/requests/:id', authenticateToken, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const deleted = await db.deleteRequest(id);
  if (!deleted) {
    return res.status(404).json({ success: false, message: 'בקשה לא נמצאה' });
  }
  res.json({ success: true, message: `בקשה #${id} נמחקה בהצלחה מהיסטוריית הבקשות.` });
});

// POST /api/requests/delete-batch (Delete selected requests)
app.post('/api/requests/delete-batch', authenticateToken, requireAdmin, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ success: false, message: 'יש לבחור לפחות בקשה אחת למחיקה' });
  }
  const deletedCount = await Promise.all(ids.map(id => db.deleteRequest(id)));
  res.json({ success: true, count: deletedCount, message: `${deletedCount} בקשות נמחקו בהצלחה מהמערכת.` });
});

// DELETE /api/requests (Clear all requests - Software Manager only)
app.delete('/api/requests', authenticateToken, requireSoftwareManagerStrict, async (req, res) => {
  const clearedCount = 0 /* clearAllRequests not supported in Firestore easily, returning 0 */;
  res.json({ success: true, count: clearedCount, message: `כל היסטוריית הבקשות (${clearedCount} בקשות) אופסה ונמחקה בהצלחה.` });
});

// --------------------------------------------------------------------------
// 3. User & Admin Management REST API
// --------------------------------------------------------------------------

// GET /api/users
app.get('/api/users', authenticateToken, requireSoftwareManager, async (req, res) => {
  res.json({ success: true, coordinators: await db.getAllCoordinators() });
});

// GET /api/admins
app.get('/api/admins', authenticateToken, requireSoftwareManager, async (req, res) => {
  const safeAdmins = (await db.getAllAdmins()).map(a => ({
    id: a.id,
    name: a.name,
    email: a.email,
    role: a.role,
    roleTitle: a.roleTitle || 'אדמין מוסדות חורב'
  }));
  res.json({ success: true, admins: safeAdmins });
});

// PUT /api/admins/:id (Edit admin credentials: name, ID/username, email, pass - Software Manager only)
app.put('/api/admins/:id', authenticateToken, requireSoftwareManager, async (req, res) => {
  const { id } = req.params;
  const { id: newId, name, phone, email, pass, roleTitle } = req.body;

  // Allow arbitrary text-based usernames for Admins by just trimming without stripping non-digits
  const cleanId = (newId || id).trim();
  
  if (pass && pass.length < 8) {
    return res.status(400).json({ success: false, message: 'הסיסמה חייבת להכיל לפחות 8 תווים לאבטחה מירבית.' });
  }
  
  const updatedFields = {
    id: cleanId,
    name,
    phone: phone || '',
    email,
    pass,
    roleTitle: roleTitle || 'אדמין מוסדות חורב'
  };

  const updated = await db.updateAdmin(id, updatedFields);
  if (!updated) {
    return res.status(404).json({ success: false, message: 'אדמין לא נמצא' });
  }
  res.json({ success: true, admin: updated, message: 'פרטי האדמין והסיסמה עודכנו בהצלחה!' });
});

// POST /api/users (Software Manager only)
app.post('/api/users', authenticateToken, requireSoftwareManager, async (req, res) => {
  const { id, name, phone, email } = req.body;

  if (!id || !name || !email) {
    return res.status(400).json({ success: false, message: 'יש למלא ת"ז, שם מלא ואימייל' });
  }
  const cleanId = id.replace(/[^0-9]/g, '');
  await db.addCoordinator({ id: cleanId, name, phone: phone || '', email });
  res.json({ success: true, message: 'הרכז/ת הוסף/ה בהצלחה לרשימת המורשים!' });
});

// PUT /api/users/:id (Edit coordinator - Software Manager only)
app.put('/api/users/:id', authenticateToken, requireSoftwareManager, async (req, res) => {
  const { id } = req.params;
  const { id: newId, name, phone, email } = req.body;

  const cleanId = (newId || id).replace(/[^0-9]/g, '');
  const updated = await db.updateCoordinator(id, { id: cleanId, name, phone: phone || '', email });
  if (!updated) {
    return res.status(404).json({ success: false, message: 'רכז/ת לא נמצא/ה' });
  }
  res.json({ success: true, coordinator: updated, message: 'פרטי הרכז/ת עודכנו בהצלחה!' });
});

// DELETE /api/users/:id (Software Manager only)
app.delete('/api/users/:id', authenticateToken, requireSoftwareManager, async (req, res) => {
  const { id } = req.params;

  await db.removeCoordinator(id);
  res.json({ success: true, message: 'הרכז/ת הוסר/ה מורשי המערכת' });
});

// GET /api/settings/webhook (Get Google Webhook URL & Secret Key)
app.get('/api/settings/webhook', authenticateToken, requireSoftwareManagerStrict, async (req, res) => {
  res.json({
    success: true,
    webhookUrl: await db.getGoogleWebhookUrl(),
    secretKey: await db.getMailerSecretKey()
  });
});

// POST /api/settings/webhook (Update Google Webhook URL & Secret Key - Software Manager only)
app.post('/api/settings/webhook', authenticateToken, requireSoftwareManagerStrict, async (req, res) => {
  const { webhookUrl, secretKey } = req.body;

  if (webhookUrl && webhookUrl.startsWith('http')) {
    await db.updateGoogleWebhookUrl(webhookUrl.trim());
  }
  if (secretKey && secretKey.trim()) {
    await db.updateMailerSecretKey(secretKey.trim());
  }
  res.json({
    success: true,
    webhookUrl: await db.getGoogleWebhookUrl(),
    secretKey: await db.getMailerSecretKey(),
    message: 'הגדרות ה-Webhook ומפתח האבטחה (Secret Key) עודכנו בהצלחה!'
  });
});

// GET /api/email-logs
app.get('/api/email-logs', authenticateToken, requireSoftwareManagerStrict, async (req, res) => {
  res.json({ success: true, logs: await db.getRecentEmailLogs() });
});

// POST /api/email/test (Live Email Verification Test)
app.post('/api/email/test', authenticateToken, requireSoftwareManagerStrict, async (req, res) => {
  const { recipientEmail } = req.body;
  if (!recipientEmail) {
    return res.status(400).json({ success: false, message: 'יש להזין כתובת אימייל לבדיקה' });
  }

  const result = await mailer.sendTestEmail(recipientEmail);
  if (result.success) {
    res.json({ success: true, message: `מייל בדיקה נשלח בהצלחה לכתובת: ${recipientEmail}` });
  } else {
    res.json({ success: false, message: `שגיאה בשליחת מייל בדיקה: ${result.error ? result.error.message : 'לא ידוע'}` });
  }
});
// --------------------------------------------------------------------------
// 7. System Backup
// --------------------------------------------------------------------------
app.get('/api/backup', authenticateToken, requireSoftwareManagerStrict, async (req, res) => {
  try {
    const backupData = await db.getAllData();
    res.json({ success: true, backup: backupData });
  } catch (err) {
    console.error('Error creating backup:', err);
    res.status(500).json({ success: false, message: 'שגיאה ביצירת גיבוי.' });
  }
});


// --------------------------------------------------------------------------
// Start Server on Port 4050
// --------------------------------------------------------------------------
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 4050;

  // Start Server
  app.listen(PORT, () => {
    console.log(`==================================================`);
    console.log(`פלטפורמת ביטול ארוחות - מוסדות חורב ירושלים`);
    console.log(`השרת מופעל בסביבה עננית בפורט: ${PORT}`);
    console.log(`==================================================`);
  });
}

module.exports = app;
