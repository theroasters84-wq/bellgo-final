require('dotenv').config(); // ✅ Απαραίτητο για να διαβάζει τα Live κλειδιά από το .env
const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const path = require('path');
const cors = require('cors');
const admin = require("firebase-admin");
const nodemailer = require('nodemailer'); // ✅ NEW: Email Module
const Logic = require('./logic'); // ✅ Import Logic Module

// ✅ EMAIL CONFIGURATION (Από μεταβλητές περιβάλλοντος .env)
const EMAIL_SERVICE = process.env.EMAIL_SERVICE || 'gmail';
const EMAIL_USER = process.env.EMAIL_USER || '';
const EMAIL_PASS = process.env.EMAIL_PASS || '';
if (!EMAIL_USER || !EMAIL_PASS) {
    console.warn('⚠️ Email Warning: EMAIL_USER or EMAIL_PASS is not set in environment variables.');
}
const transporter = nodemailer.createTransport({
    service: EMAIL_SERVICE,
    auth: {
        user: EMAIL_USER,
        pass: EMAIL_PASS
    }
});

// ✅ STRIPE SETUP (Αποκλειστικά από μεταβλητές περιβάλλοντος - χωρίς hardcoded fallbacks)
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
if (!STRIPE_SECRET_KEY) {
    console.warn('⚠️ Stripe Warning: STRIPE_SECRET_KEY is not set in environment variables.');
}
const stripe = STRIPE_SECRET_KEY ? require('stripe')(STRIPE_SECRET_KEY) : null;
const STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || '';
const STRIPE_CLIENT_ID = process.env.STRIPE_CLIENT_ID || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
if (!STRIPE_WEBHOOK_SECRET) {
    console.warn('⚠️ Stripe Warning: STRIPE_WEBHOOK_SECRET is not set in environment variables.');
}
const YOUR_DOMAIN = process.env.YOUR_DOMAIN || 'https://bellgo-final.onrender.com';

// ✅ PRICE LIST (Από μεταβλητές περιβάλλοντος .env)
const PRICE_BASIC = process.env.PRICE_BASIC || '';
const PRICE_PREMIUM = process.env.PRICE_PREMIUM || '';
const PRICE_DELIVERY = process.env.PRICE_DELIVERY || '';
const PRICE_TABLES = process.env.PRICE_TABLES || '';
const PRICE_POS = process.env.PRICE_POS || '';
const PRICE_LOYALTY = process.env.PRICE_LOYALTY || '';
const PRICE_PROMO = process.env.PRICE_PROMO || '';

// ✅ Αντιστοίχιση Stripe Price IDs με Features
const FEATURE_PRICES = {};
if (PRICE_BASIC) FEATURE_PRICES[PRICE_BASIC] = 'pack_chat';       // BellGo Basic (4€) -> Pack 1
if (PRICE_PREMIUM) FEATURE_PRICES[PRICE_PREMIUM] = 'pack_manager'; // Premium (10€) -> Pack 2
if (PRICE_DELIVERY) FEATURE_PRICES[PRICE_DELIVERY] = 'pack_delivery';
if (PRICE_TABLES) FEATURE_PRICES[PRICE_TABLES] = 'pack_tables';
if (PRICE_POS) FEATURE_PRICES[PRICE_POS] = 'pack_pos';
if (PRICE_LOYALTY) FEATURE_PRICES[PRICE_LOYALTY] = 'pack_loyalty';

/* ---------------- FIREBASE ADMIN SETUP ---------------- */
let db;
try {
    const serviceAccount = require("./serviceAccountKey.json");
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
    db = admin.firestore();
    console.log("✅ Firebase Admin & Firestore Initialized");
} catch (e) {
    console.log("⚠️ Firebase Warning: serviceAccountKey.json not found.");
}

/* ---------------- SERVER SETUP ---------------- */
const app = express();
app.set('trust proxy', 1); // ✅ Σωστή ανίχνευση client IP & protocol πίσω από reverse proxy (Render)
app.use(cors());
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" },
    pingTimeout: 60000,
    pingInterval: 25000
});

/* ---------------- DATA STORE (MULTI-TENANT MEMORY) ---------------- */
let storesData = {};
let activeUsers = {}; 
const tempBlacklist = new Set();
const verifiedOrderSessions = new Map();
const pendingOrderSessions = new Map();
const processingStripeSessions = new Set();

// ✅ STRIPE ROUTES & WEBHOOKS (Mounted BEFORE express.json)
const stripeRoutes = require('./stripe-routes')({
    stripe, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_CLIENT_ID, YOUR_DOMAIN, 
    PRICE_BASIC, PRICE_PREMIUM, PRICE_PROMO, FEATURE_PRICES, db, storesData, activeUsers, io, admin,
    verifiedOrderSessions, pendingOrderSessions, processingStripeSessions
});
app.use('/', stripeRoutes);

// ✅ Global Body Parsers (Πρέπει να μπουν ΕΔΩ, μετά το Stripe και ΠΡΙΝ το API)
app.use(express.json());
app.use(express.urlencoded({ extended: true })); 

// ✅ API ROUTES (PIN Resets, Rewards, etc.)
const apiRoutes = require('./api-routes')({ db, storesData, activeUsers, io });
app.use('/', apiRoutes);

// ✅ NEW: Redirect Root to Login (Admin PWA)
app.get('/', (req, res) => {
    res.redirect('/manage/login.html');
});

// ✅ FIX: Redirect Root Admin pages to /manage/ to isolate PWA Scope
// Αυτό διασφαλίζει ότι το Admin PWA έχει scope /manage/ και ΔΕΝ πιάνει τα QR παραγγελιών (/shop/...)
app.get(['/login.html', '/index.html', '/premium.html'], (req, res) => {
    const q = new URLSearchParams(req.query).toString();
    res.redirect(`/manage${req.path}${q ? '?' + q : ''}`);
});

// ✅ FIX: Redirect direct Staff access to /staff/ scope
app.get('/stafpremium.html', (req, res) => {
    const q = new URLSearchParams(req.query).toString();
    res.redirect(`/staff/app${q ? '?' + q : ''}`);
});

// ✅ FIX: Αυστηρό no-cache + Service-Worker-Allowed για /sw.js και /firebase-messaging-sw.js
// ώστε οι PWA/Web clients να λαμβάνουν πάντα άμεσα το τελευταίο Service Worker.
const sendNoCacheServiceWorker = (fileName) => (req, res) => {
    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Surrogate-Control': 'no-store',
        'Service-Worker-Allowed': '/'
    });
    res.sendFile(path.join(__dirname, 'public', fileName));
};
app.get(['/sw.js', '/manage/sw.js', '/staff/sw.js'], sendNoCacheServiceWorker('sw.js'));
app.get(['/firebase-messaging-sw.js', '/manage/firebase-messaging-sw.js', '/staff/firebase-messaging-sw.js'], sendNoCacheServiceWorker('firebase-messaging-sw.js'));

app.use(express.static(path.join(__dirname, 'public'))); 
app.use('/manage', express.static(path.join(__dirname, 'public'))); // ✅ NEW: Εικονικός φάκελος για Admin PWA Isolation
app.use('/mini', express.static(path.join(__dirname, 'mini_app'))); // ✅ NEW: Εντελώς ξεχωριστός φάκελος (Isolated App)
app.use('/staff', express.static(path.join(__dirname, 'public'))); // ✅ NEW: Static files for Staff App

/* ---------------- VIRTUAL ROUTES (PWA ISOLATION) ---------------- */
// 🔥 NEW: Αυτό το route επιτρέπει URLs τύπου /shop/roasters/ που σερβίρουν το order.html
// αλλά ο browser τα βλέπει σαν ξεχωριστούς φακέλους για το PWA Scope.
app.get('/shop/:storeName/*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'order.html'));
});

// Επίσης κρατάμε και το παλιό για backward compatibility
app.get('/shop/:storeName', (req, res) => { 
    res.sendFile(path.join(__dirname, 'public', 'order.html')); 
});

// ✅ NEW: Dine-In Route (Pure Web - No PWA Scope)
app.get('/dinein/:storeName', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'order.html'));
});

// ✅ NEW: Fallback για το Mini App (για να ανοίγει σωστά πάντα)
app.get('/mini*', (req, res) => {
    res.sendFile(path.join(__dirname, 'mini_app', 'index.html'));
});

// ✅ NEW: Virtual Route για το Staff App (για να έχει δικό του PWA Scope)
app.get('/manage/kitchen.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'kitchen.html'));
});

app.get('/staff/app', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'stafpremium.html')); });
app.get('/staff/driver', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'dianomeas.html')); });

// ✅ NEW: Explicit Route για το Trapaizei (Table Ordering)
app.get('/trapaizei.html', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'trapaizei.html')); });

// ✅ Backward compatibility για legacy Android QR links (/reward.html -> /loyalty.html)
app.get('/reward.html', (req, res) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query || {})) {
        if (k === 'orderId' && !req.query.order) q.set('order', String(v));
        else q.set(k, String(v));
    }
    const qs = q.toString();
    res.redirect(`/loyalty.html${qs ? '?' + qs : ''}`);
});

app.get('/staff/login', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'login.html')); });
app.get('/admin', (req, res) => { res.redirect('/manage/login.html'); }); // ✅ Redirect στο νέο isolated path

/* ---------------- DYNAMIC MANIFEST ---------------- */
app.get('/manifest.json', async (req, res) => {
    const iconType = req.query.icon || 'admin'; 
    const storeParam = req.query.store || "general";
    const safeStoreId = storeParam.replace(/[^a-zA-Z0-9@._-]/g, ''); // Allow emails
    
    let storeName = "BellGo App";
    if (safeStoreId !== "general") {
        const data = await Logic.getStoreData(safeStoreId, db, storesData);
        storeName = data.settings.name || `Shop ${safeStoreId}`;
    }
    if (req.query.name) storeName = req.query.name;

    let appId = `bellgo_${iconType}_${safeStoreId}`; 
    let iconFile = "admin.png"; 
    let startUrl = ".";  
    let scopeUrl = "/";        

    if (iconType === 'shop') {
        iconFile = "shop.png"; 
        // 🔥 PWA ISOLATION: Start URL & Scope are specific to this shop folder
        // This tricks the browser into thinking it's a separate app/folder
        startUrl = `/shop/${safeStoreId}/?name=${encodeURIComponent(storeName)}`;
        scopeUrl = `/shop/${safeStoreId}/`; 
    } else if (req.query.id === 'staff_app') {
        // ✅ FIX: Staff App Isolation
        iconFile = "admin.png";
        startUrl = `/staff/app?store=${encodeURIComponent(storeParam)}`;
        scopeUrl = "/staff/";
    } else if (req.query.id === 'genitria') {
        // ✅ NEW: QR Generator App Isolation (No Blob URL Hack needed)
        return res.json({
            "id": "bellgo_genitria",
            "name": "QR Generator",
            "short_name": "QR Gen",
            "start_url": "/genitria.html",
            "scope": "/genitria.html",
            "display": "standalone",
            "background_color": "#f4f6f8",
            "theme_color": "#10B981",
            "icons": [{
                "src": "data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><rect width=%22100%22 height=%22100%22 fill=%22%2310B981%22 rx=%2220%22/><text y=%2275%22 x=%2212%22 font-size=%2270%22>🔲</text></svg>",
                "sizes": "192x192 512x512",
                "type": "image/svg+xml",
                "purpose": "any maskable"
            }]
        });
    } else if (req.query.id === 'loyalty_app') {
        return res.json({
            "id": "bellgo_loyalty_admin",
            "name": "Loyalty Admin",
            "short_name": "Loyalty",
            "start_url": "/loyalty.html",
            "scope": "/loyalty.html",
            "display": "standalone",
            "background_color": "#f4f6f8",
            "theme_color": "#e1306c",
            "icons": [{
                "src": "data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><rect width=%22100%22 height=%22100%22 fill=%22%23e1306c%22 rx=%2220%22/><text y=%2275%22 x=%2212%22 font-size=%2270%22>🎁</text></svg>",
                "sizes": "192x192 512x512",
                "type": "image/svg+xml",
                "purpose": "any maskable"
            }]
        });
    } else {
        iconFile = "admin.png";
        startUrl = `/manage/login.html`; // ✅ Αλλαγή Start URL
        scopeUrl = "/manage/";           // ✅ FIX: Scope στο /manage/ για να ΜΗΝ πιάνει τα QR πελατών
    }

    res.set('Content-Type', 'application/manifest+json');
    res.json({
        "id": appId,              
        "name": storeName,            
        "short_name": storeName,
        "start_url": startUrl,   
        "scope": scopeUrl,        
        "display": "standalone",
        "background_color": "#ffffff",
        "icons": [
            { "src": `/${iconFile}`, "sizes": "192x192", "type": "image/png", "purpose": "any maskable" },
            { "src": `/${iconFile}`, "sizes": "512x512", "type": "image/png", "purpose": "any maskable" }
        ]
    });
});

/* ---------------- SOCKET.IO ---------------- */

// ✅ NEW: Global Server Logger (Παρακολουθεί ΟΛΑ τα events)
io.on('connection', (socket) => {
    socket.onAny((eventName, ...args) => {
        if (eventName === 'heartbeat') return; // Κρύβουμε το heartbeat για να μη γεμίζει η οθόνη
        console.log(`[SERVER] 📥 EVENT: '${eventName}' | Από: ${socket.username || socket.id}`);
    });
});

require('./socket-events')({ io, storesData, activeUsers, tempBlacklist, db, admin, stripe, YOUR_DOMAIN, transporter, verifiedOrderSessions, pendingOrderSessions, processingStripeSessions });

/* ---------------- CRON JOBS & TIMERS ---------------- */
require('./cron-jobs')({ io, storesData, activeUsers, db, transporter, YOUR_DOMAIN, admin });

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
