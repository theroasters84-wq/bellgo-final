import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getMessaging, getToken, onMessage } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging.js";
import { firebaseConfig, vapidKey, SHOW_STRIPE_PAYMENTS_UI } from './config.js';
import { StatsUI } from './premium-stats.js?v=4';
import { PaySystem } from './pay.js?v=4'; // ✅ Force Update
import { Sundromes } from './sundromes.js?v=4'; 
import { Apodiksh } from './apodiksh.js?v=4'; // ✅ Force Update
import { PrintSystem } from './premium-print.js?v=4'; 
import { Admin } from './admin.js?v=5'; 
import { AdminUI } from './admin-ui.js?v=4'; 
import { ReserveTable } from './reserve-table.js?v=6'; 
import { Menu, DEFAULT_CATEGORIES, PRESET_MENUS } from './menu-presets.js?v=4'; 
import { OrdersUI } from './premium-orders.js?v=12'; 
import { I18n, PushNotifications, ShiftDuty } from './shared-utils.js';
import { initPremiumSockets } from './premium-sockets.js?v=13'; // ✅ Persist Fake Orders

const savedSession = localStorage.getItem('bellgo_session');
if (!savedSession) window.location.replace("login.html");
let userData = {};
try { userData = JSON.parse(savedSession || '{}'); } catch(e) { 
    console.error("Session Error", e); window.location.replace("login.html"); 
}
if (userData.role !== 'admin' && userData.role !== 'kitchen' && userData.role !== 'waiter') { alert("Access Denied"); window.location.replace("login.html"); }

const app = initializeApp(firebaseConfig);
let messaging = null;
try {
    messaging = getMessaging(app);
} catch(e) { console.warn("Firebase Messaging not supported (needs HTTPS):", e); }

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
        if (window.App && typeof window.App.handleServiceWorkerMessage === 'function') {
            window.App.handleServiceWorkerMessage(event.data);
        }
    });
}

if (messaging) {
    onMessage(messaging, (payload) => {
        if (window.App && typeof window.App.handleForegroundPush === 'function') {
            window.App.handleForegroundPush(payload);
        }
    });
}

// --- I18N LOGIC (FIX FOR TRANSLATIONS) ---
const t = (key) => I18n.t(key) || key;

const calculateTotal = (text) => {
    let total = 0;
    if (!text) return 0;
    const lines = text.split('\n');
    lines.forEach(line => {
        const match = line.match(/^(\d+)?\s*(.+):(\d+(?:\.\d+)?)$/);
        if (match) {
            let qty = parseInt(match[1] || '1');
            let price = parseFloat(match[3]);
            total += qty * price;
        }
    });
    return total;
};

window.App = {
    t: t, // ✅ Expose for dynamic UI
    tMenu: (text) => I18n.tMenu(text), // ✅ Expose menu translator
    // ==========================================
    // 1. STATE & DATA (ΜΕΤΑΒΛΗΤΕΣ)
    // ==========================================
    activeOrders: [],
    currentCategoryIndex: null,
    isChatOpen: false, 
    pendingAction: null, 
    lastRingingState: {}, 
    tempComingState: {},
    lastStaffList: [],
    scheduleData: {},
    adminMode: localStorage.getItem('bellgo_admin_mode') || 'cashier', // 'cashier' or 'kitchen'
    coverPrice: 0,
    sidebarMode: 'paso', // ✅ Default Mode
    
    // EXTRAS STATE
    currentExtrasItemIndex: null,
    currentExtrasCatIndex: null,
    tempExtras: [],
    customExtraPresets: [], // ✅ NEW: Αποθήκευση των δικών μας Custom Presets
    cachedStats: null, // ✅ Store stats for navigation
    autoPrint: false, // ✅ Auto Print State
    autoClosePrint: false, // ✅ Auto Close Window State
    printerEnabled: true, // ✅ NEW: Master Printer Switch
    knownOrderIds: new Set(), // ✅ Track printed orders
    
    rewardSettings: { enabled: false, gift: '', target: 5 }, // ✅ NEW: Reward Settings
    softPosSettings: {}, // ✅ NEW: SoftPOS Settings
    posSettings: {}, // ✅ NEW: Physical POS Settings
    posMode: 'auto', // ✅ NEW: POS Mode (auto/ask)
    einvoicingEnabled: false, // ✅ NEW: E-Invoicing State
    features: {}, // ✅ NEW: Local Features State
    tempFeatures: {}, // ✅ NEW: Temporary Features for Editing
    cashRegButtons: [], // ✅ Store custom buttons
    tempPasoText: "", // ✅ Store PASO order text temporarily

    hasCheckedPendingReservations: false, // ✅ NEW: Flag για έλεγχο κρατήσεων κατά την είσοδο
    staffChargeMode: false, // ✅ NEW: Staff Charge Setting
    _lastTokenSyncAt: 0,
    _pendingTokenRefresh: null,
    userData: userData, // ✅ Expose userData for Admin module
    ...(StatsUI || {}), // ✅ Import Statistics Logic (Safe Spread)
    ...(PaySystem || {}), // ✅ Import Pay Logic
    ...(Apodiksh || {}), // ✅ Import Receipt Logic
    ...(PrintSystem || {}), // ✅ Import Print Logic
    ...(Admin || {}), // ✅ Import Admin Logic (Safe Spread)
    ...(AdminUI || {}), // ✅ Import Admin UI Logic
    ...(ReserveTable || {}), // ✅ Import Reservation Logic
    ...(Menu || {}), // ✅ Import Menu Logic
        ...(OrdersUI || {}), // ✅ Import Orders UI
    
    
    init: () => {
        // ✅ FIX: Initialize features from local storage to prevent empty state
        if (userData.features) {
            App.features = { ...userData.features };
        }

        // ✅ FIX: Connect Socket FIRST to allow real-time unlock
        App.connectSocket();

        // ✅ NEW: Enforce Subscription (Overlay if none)
        Sundromes.checkSubscriptionAndEnforce({ ...userData, features: App.features });

        // ✅ FIX: Hide sensitive elements immediately to prevent FOUC (Flash of Unauthorized Content)
        ['desktopArea', 'btnMenuToggle', 'btnCashRegister', 'btnNewOrderSidebar', 'btnModeTable', 'btnSettings', 'btnWallet', 'btnFakeLock'].forEach(id => { // ✅ Added more IDs
            const el = document.getElementById(id);
            if(el) el.style.display = 'none';
        });
        const btnRes = document.getElementById('btnReservations');
        if(btnRes && btnRes.parentElement) btnRes.parentElement.style.display = 'none';

        // ✅ FIX: Κρύβουμε την "Πόρτα" (ΕΞΟΔΟΣ) από την κεντρική οθόνη μόνιμα με CSS
        if (!document.getElementById('hideDoorStyle')) {
            const hideDoorStyle = document.createElement('style');
            hideDoorStyle.id = 'hideDoorStyle';
            hideDoorStyle.innerHTML = `button[onclick*="logout"]:not(#btnSettingsLogoutDynamic), button[onclick*="Logout"]:not(#btnSettingsLogoutDynamic) { display: none !important; }`;
            document.head.appendChild(hideDoorStyle);
        }

        // ✅ iOS INSTALL PROMPT (Admin/Staff Only)
        const isIos = () => /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());
        const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;

        if (isIos() && !isStandalone) {
            const div = document.createElement('div');
            div.id = 'iosInstallPrompt';
            div.style.cssText = "position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.4); backdrop-filter:blur(8px); z-index:20000; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:30px; text-align:center; color:#1f2937;";
            div.innerHTML = `
                <div style="font-size:60px; margin-bottom:20px;">📲</div>
                <h2 style="color:#10B981; margin-bottom:10px;">ΕΓΚΑΤΑΣΤΑΣΗ APP</h2>
                <p style="color:#6b7280; font-size:15px; margin-bottom:20px;">Για να λειτουργούν οι <b>Ειδοποιήσεις</b> και ο <b>Ήχος</b> στο iPhone, η εφαρμογή πρέπει να εγκατασταθεί.</p>
                
                <div style="background:#ffffff; border:1px solid #e5e7eb; padding:20px; border-radius:15px; width:100%; text-align:left; font-size:14px; color:#1f2937; box-shadow:0 10px 30px rgba(0,0,0,0.1);">
                    <div style="margin-bottom:15px;">1. Πατήστε το κουμπί <b>Share</b> <span style="font-size:18px;">⎋</span> κάτω στο Safari.</div>
                    <div>2. Επιλέξτε <b>"Προσθήκη στην Οθόνη Αφετηρίας"</b> (Add to Home Screen).</div>
                </div>
                
                <button onclick="document.getElementById('iosInstallPrompt').remove()" style="margin-top:30px; background:none; border:none; color:#6b7280; text-decoration:underline; cursor:pointer; font-weight:bold;">Συνέχεια στον Browser (Χωρίς Ήχο)</button>
            `;
            document.body.appendChild(div);
        }
        
        // ✅ UI SETUP BASED ON MODE
        // ✅ FIX: Άμεση εμφάνιση ονόματος (για να μην φαίνεται κενό μέχρι να συνδεθεί)
        const cachedName = localStorage.getItem('bellgo_store_name');
        const inpHeader = document.getElementById('inpStoreNameHeader');
        if (inpHeader) {
            if (cachedName) inpHeader.value = cachedName;
            inpHeader.readOnly = true; // Κλειδώνει την άμεση πληκτρολόγηση
            inpHeader.style.outline = 'none'; // Αφαίρεση focus ring
            
            // Προσθήκη εικονιδίου "Μολύβι" για επεξεργασία
            if (!document.getElementById('btnEditStoreName')) {
                const editBtn = document.createElement('button');
                editBtn.id = 'btnEditStoreName';
                editBtn.innerHTML = '✏️';
                editBtn.title = 'Επεξεργασία Ονόματος';
                editBtn.style.cssText = 'background:transparent; border:none; cursor:pointer; font-size:16px; margin-left:5px; padding:0; outline:none;';
                editBtn.onclick = App.editStoreNamePrompt;
                inpHeader.parentNode.insertBefore(editBtn, inpHeader.nextSibling);
            }
        }

        if (App.adminMode === 'kitchen') {
            // 👨‍🍳 KITCHEN MODE: Καθαρό περιβάλλον
            const btnNew = document.getElementById('btnNewOrderSidebar'); if(btnNew) btnNew.style.display = 'none';
            const btnMenu = document.getElementById('btnMenuToggle'); if(btnMenu) btnMenu.style.display = 'none';
            const btnExit = document.getElementById('btnKitchenExit'); if(btnExit) btnExit.style.display = 'none';
            const inpHeader = document.getElementById('inpStoreNameHeader'); if(inpHeader) inpHeader.disabled = true;
            const editBtn = document.getElementById('btnEditStoreName'); if(editBtn) editBtn.style.display = 'none'; // Κρύβουμε το μολύβι στην κουζίνα
            // 🔒 ΚΟΥΖΙΝΑ: Απενεργοποίηση Sidebar
            const sb = document.getElementById('orderSidebar');
            if(sb) sb.style.display = 'none';
        } else {
            // 🏪 CASHIER MODE
            // ❌ REMOVED: Μην το εμφανίζεις με το ζόρι. Άσε το applyFeatureVisibility να αποφασίσει.
            // const btnNew = document.getElementById('btnNewOrderSidebar'); if(btnNew) btnNew.style.display = 'flex';
            // ✅ ΤΑΜΕΙΟ: Η μπάρα υπάρχει αλλά ξεκινάει ΚΛΕΙΣΤΗ
            const sb = document.getElementById('orderSidebar');
            if(sb) { sb.style.display = 'flex'; sb.style.left = '-100%'; }
        }

        // ✅ ΕΜΦΑΝΙΣΗ StartScreen για απαιτούμενη αλληλεπίδραση (ξεκλείδωμα ήχου & keepalive)
        const startScreen = document.getElementById('startScreen');
        if (startScreen) {
            startScreen.style.display = 'flex';
            startScreen.onclick = () => {
                if (window.AudioEngine) window.AudioEngine.init();
                ShiftDuty.setStatus('on_duty');
                startScreen.style.display = 'none';
            };
        } else {
            document.body.addEventListener('click', () => { 
                if (window.AudioEngine) window.AudioEngine.init();
            }, {once:true});
        }

        App.startHeartbeat();
        // App.requestNotifyPermission(); 
        PushNotifications.checkPermission(messaging, (token) => {
            App._emitSyncedAdminToken(token);
        }, false);

        // ✅ NEW: Detect Background/Foreground State + Περιοδικός συγχρονισμός FCM Token
        document.addEventListener('visibilitychange', () => {
            if (window.socket && window.socket.connected) {
                window.socket.emit('set-user-status', { status: document.hidden ? 'background' : 'online', deviceId: PushNotifications.getDeviceId() });
            }
            if (!document.hidden) {
                const hasCachedToken = Boolean((() => { try { return localStorage.getItem('fcm_token'); } catch (e) { return null; } })());
                const staleSync = !App._lastTokenSyncAt || (Date.now() - App._lastTokenSyncAt) > 10 * 60 * 1000;
                if (App._pendingTokenRefresh) {
                    const req = App._pendingTokenRefresh;
                    App._pendingTokenRefresh = null;
                    App.syncPushToken({ silent: true, force: true, forceDelete: Boolean(req.forceDelete), invalidToken: req.invalidToken || null });
                } else if (!hasCachedToken || staleSync) {
                    App.syncPushToken({ silent: true });
                }
            }
        });

        window.addEventListener('pagehide', () => {
            if (window.socket && window.socket.connected) {
                window.socket.emit('set-user-status', { status: 'background', deviceId: PushNotifications.getDeviceId() });
            }
        });
        
        // ✅ FIX: Close Settings on Background Click & Add Back Button
        const settingsModal = document.getElementById('settingsModal');
        if (settingsModal) {
            settingsModal.addEventListener('click', (e) => {
                if (e.target === settingsModal) {
                    if (window.App && window.App.autoSaveSettings) window.App.autoSaveSettings();
                    settingsModal.style.display = 'none';
                }
            });
            const box = settingsModal.querySelector('.modal-box') || settingsModal.firstElementChild;
            if (box) {
                if (window.getComputedStyle(box).position === 'static') box.style.position = 'relative';
                const closeBtn = document.createElement('button');
                closeBtn.innerHTML = '✕';
                closeBtn.style.cssText = "position:absolute; top:15px; right:15px; background:transparent; border:none; color:#aaa; font-size:20px; font-weight:bold; cursor:pointer; z-index:10;";
                closeBtn.onclick = () => {
                    if (window.App && window.App.autoSaveSettings) window.App.autoSaveSettings();
                    settingsModal.style.display = 'none';
                };
                box.appendChild(closeBtn);
            }
        }

        setInterval(() => {
            if (Object.keys(App.tempComingState).length > 0 && App.lastStaffList.length > 0) {
                App.renderStaffList(App.lastStaffList);
            }
        }, 1000);

        // ✅ UI CUSTOMIZATIONS: Hidden Stats, Moved Auto-Reset, Renamed Plugins
        setTimeout(() => {
            // 1. Hide Stats Button & Add 5-Click Secret on Settings
            const btnStats = document.querySelector('button[onclick="App.openStatsModal()"]');
            if(btnStats) btnStats.style.display = 'none';

            const btnSet = document.getElementById('btnSettings');
            if(btnSet) {
                const originalClick = btnSet.onclick;
                let c = 0, t = null;
                btnSet.onclick = (e) => {
                    c++;
                    if(t) clearTimeout(t);
                    t = setTimeout(() => c=0, 2000);
                    if(c === 5) { 
                        e.preventDefault(); e.stopPropagation(); 
                        App.openStatsModal(); 
                        document.getElementById('settingsModal').style.display = 'none'; 
                        c=0; 
                    } else {
                        if(originalClick) originalClick.call(btnSet, e);
                    }
                };
            }

            // ✅ NEW: Κουμπί Αυξομείωσης (Toggle) για το Textarea της παραγγελίας
            const txt = document.getElementById('sidebarOrderText');
            if (txt && txt.parentNode) {
                const btnContainer = document.createElement('div');
                btnContainer.style.cssText = 'display: flex; justify-content: flex-end; margin-bottom: 5px; width: 100%; flex-shrink: 0;';
                
                const btnToggle = document.createElement('button');
                btnToggle.id = 'btnToggleCart'; // ✅ Προσθήκη ID για να το βρίσκουμε
                btnToggle.innerHTML = '<span id="btnToggleCartText">▲</span><span id="cartBadgeAdmin" style="display:none; background:#EF4444; color:white; border-radius:50%; padding:2px 6px; font-size:11px; margin-left:8px; font-weight:bold; box-shadow:0 1px 3px rgba(0,0,0,0.3);">0</span>';
                btnToggle.title = 'Εμφάνιση/Απόκρυψη Καλαθιού';
                btnToggle.style.cssText = 'background: #ffffff; color: #1f2937; border: 1px solid #d1d5db; border-radius: 6px; padding: 4px 15px; cursor: pointer; font-size: 12px; font-weight: bold; box-shadow: 0 1px 3px rgba(0,0,0,0.05); transition: 0.2s; display:flex; align-items:center; justify-content:center;';
                
                let isExpanded = false;
                
                // ✅ Αρχικά το πεδίο είναι τελείως κρυμμένο
                txt.style.setProperty('display', 'none', 'important');

                btnToggle.onclick = (e) => { 
                    e.preventDefault(); 
                    isExpanded = !isExpanded;
                    
                    // ✅ Εξαφανίζουμε το μενού για να απλώσει το πεδίο σε όλη την οθόνη και να σπρώξει το Total/Κουμπί κάτω
                    const menu = document.getElementById('sidebarMenuContainer');
                    const textSpan = document.getElementById('btnToggleCartText');
                    if (isExpanded) {
                        if (menu) menu.style.display = 'none';
                        txt.style.setProperty('display', 'block', 'important');
                        txt.style.setProperty('flex', '1', 'important');
                        txt.style.setProperty('height', 'auto', 'important');
                        txt.style.setProperty('max-height', 'none', 'important');
                        if(textSpan) textSpan.innerText = '▼';
                    } else {
                        if (menu) menu.style.display = '';
                        txt.style.setProperty('display', 'none', 'important');
                        txt.style.setProperty('flex', 'none', 'important');
                        txt.style.setProperty('height', '80px', 'important');
                        txt.style.setProperty('max-height', '60vh', 'important');
                        if(textSpan) textSpan.innerText = '▲';
                    }
                    // ✅ Ενημέρωση Visual Cart κατά το άνοιγμα/κλείσιμο
                    if (window.App && window.App.calcSidebarTotal) window.App.calcSidebarTotal();
                };

                // Ενημέρωση του Badge αν πληκτρολογείς με το χέρι
                if (!txt.dataset.hasInputListener) {
                    txt.addEventListener('input', () => { if(window.App && window.App.calcSidebarTotal) window.App.calcSidebarTotal(); });
                    txt.dataset.hasInputListener = 'true';
                }
                
                btnContainer.appendChild(btnToggle);
                txt.parentNode.insertBefore(btnContainer, txt);
            }
        }, 500);

        // ✅ Start Bot
        // if(window.DNDBot) window.DNDBot.init();
        
        // ✅ Init Pay System
        PaySystem.init();

        // ✅ Check SoftPOS Return
        PaySystem.checkSoftPosReturn();

        // ✅ NEW: Apply Feature Visibility Initial Check
        App.applyFeatureVisibility();
        
        // ✅ NEW: Re-apply visibility after a moment to ensure no overrides (Double Check)
        setTimeout(App.applyFeatureVisibility, 500);

        // ✅ LOAD LANGUAGE ON INIT
        const savedLang = localStorage.getItem('bellgo_lang') || 'el';
        I18n.setLanguage(savedLang);

        // ✅ FIX: Initialize Smart Reconnect to prevent "zombie" sockets
        if(window.KeepAlive) window.KeepAlive.init();
    },
    
    connectSocket: () => {
        initPremiumSockets(window.App, userData);
    },

    _emitSyncedAdminToken: (token) => {
        if (!token) return;
        const devMeta = PushNotifications.getDeviceMeta();
        App._lastTokenSyncAt = Date.now();
        PushNotifications.syncToken({
            token: token,
            username: userData.name,
            role: userData.role,
            isNative: devMeta.isNative,
            isAndroid: devMeta.isAndroid,
            platform: devMeta.platform,
            deviceId: devMeta.deviceId
        });
    },

    syncPushToken: async (options = {}) => {
        const now = Date.now();
        const force = Boolean(options && (options.force || options.forceDelete || options.invalidToken || options.allowPrompt));
        if (!force && App._lastTokenSyncAt && (now - App._lastTokenSyncAt) < 120000) {
            return;
        }
        try {
            await PushNotifications.refreshToken(messaging, (token) => {
                App._emitSyncedAdminToken(token);
            }, options);
        } catch (e) {
            console.warn("Admin Token Sync Error:", e && e.message ? e.message : e);
        }
    },

    handleTokenRefreshRequired: (payload = {}) => {
        const reason = payload && payload.reason ? String(payload.reason) : 'missing_token';
        const invalidToken = (payload && typeof payload.invalidToken === 'string' && payload.invalidToken.trim())
            ? payload.invalidToken.trim()
            : null;
        console.log(`🔄 [Admin Push] Token refresh requested by server (reason=${reason})`);

        if (invalidToken) {
            try {
                if (localStorage.getItem('fcm_token') === invalidToken) {
                    localStorage.removeItem('fcm_token');
                }
            } catch (e) {}
        }

        if (reason === 'token_transferred' && document.hidden) {
            App._pendingTokenRefresh = { forceDelete: false, invalidToken: null };
            return;
        }

        App.syncPushToken({
            force: true,
            forceDelete: reason === 'invalid_token',
            invalidToken,
            silent: true
        });
    },

    showFallbackNotification: (title, body, orderId = '') => {
        if (PushNotifications.isNativeDevice()) return;
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        const notifTitle = title || '🚨 ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕';
        const notifOptions = {
            body: body || 'Πατήστε για προβολή',
            icon: '/admin.png',
            badge: '/admin.png',
            tag: 'bellgo-alarm',
            renotify: true,
            requireInteraction: true,
            vibrate: [1000, 500, 1000, 500, 2000],
            data: { url: window.location.pathname || '/manage/premium.html', type: 'alarm', orderId: orderId ? String(orderId) : '' }
        };
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.getRegistration(window.location.href)
                .then((reg) => reg || navigator.serviceWorker.ready)
                .then((reg) => {
                    if (reg && typeof reg.showNotification === 'function') {
                        return reg.showNotification(notifTitle, notifOptions);
                    }
                    try { new Notification(notifTitle, notifOptions); } catch (e) {}
                })
                .catch(() => {
                    try { new Notification(notifTitle, notifOptions); } catch (e) {}
                });
        } else {
            try { new Notification(notifTitle, notifOptions); } catch (e) {}
        }
    },

    handleForegroundPush: (payload) => {
        console.log('🔔 [Admin] Foreground Push:', payload);
        const data = (payload && payload.data) ? payload.data : {};
        const notif = (payload && payload.notification) ? payload.notification : {};
        const type = data.type || 'info';

        if (type === 'logout') {
            localStorage.removeItem('bellgo_session');
            window.location.replace("login.html");
            return;
        }

        if (PushNotifications.isAlarmPayload(payload)) {
            const title = data.title || notif.title || 'ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕';
            const body = data.body || notif.body || 'Πατήστε για προβολή';
            const socketWasConnected = Boolean(window.socket && window.socket.connected);

            if (socketWasConnected) {
                window.socket.emit('alarm-received');
            } else {
                PushNotifications.sendHttpAlarmAck(data, userData.store, userData.name);
                if (window.socket && !window.socket.connected) {
                    window.socket.connect();
                }
            }

            if (window.AudioEngine) {
                const isActivelyRinging = typeof window.AudioEngine.isActivelyRinging === 'function'
                    ? window.AudioEngine.isActivelyRinging()
                    : Boolean(window.AudioEngine.isRinging && (
                        (window.AudioEngine.alarmPlayer && !window.AudioEngine.alarmPlayer.paused && !window.AudioEngine.alarmPlayer.ended) ||
                        window.AudioEngine.synthInterval
                    ));
                if (!isActivelyRinging) {
                    window.AudioEngine.isRinging = false;
                    window.AudioEngine.triggerAlarm(title);
                }
            } else {
                const audio = new Audio('/alert.mp3');
                audio.play().catch(() => {
                    App.showFallbackNotification(title, body, data.orderId);
                });
                if (navigator.vibrate) navigator.vibrate([1000, 500, 1000]);
            }

            const bell = document.getElementById('adminBellBtn');
            if (bell) {
                bell.style.display = 'flex';
                bell.innerText = '🔔 ' + title;
            }

            if (document.hidden || !socketWasConnected) {
                App.showFallbackNotification(title, body, data.orderId);
            }
        }
    },

    handleServiceWorkerMessage: (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'logout') {
            localStorage.removeItem('bellgo_session');
            window.location.replace("login.html");
            return;
        }
        if (msg.type === 'notification-click') {
            if (window.socket && !window.socket.connected) {
                window.socket.connect();
            }
            if (msg.notifType === 'alarm' && window.socket && window.socket.connected) {
                window.socket.emit('alarm-received');
            }
            if (msg.orderId && Array.isArray(App.activeOrders)) {
                const targetOrder = App.activeOrders.find(o => String(o.id) === String(msg.orderId));
                if (targetOrder && typeof App.openOrderWindow === 'function') {
                    App.openOrderWindow(targetOrder);
                }
            }
        }
    },
    
    // ✅ NEW: Feature Check Logic (Database OR Year Hack)
    hasFeature: (key) => {
        // Χρήση της κεντρικής λογικής από το sundromes.js
        // Περνάμε το userData που περιέχει plan, features και store (email)
        // Επίσης ελέγχουμε και τα τοπικά App.features αν έχουν ενημερωθεί
        const userContext = { ...userData, features: { ...userData.features, ...App.features } };
        return Sundromes.hasAccess(userContext, key);
    },

    // ✅ NEW: Apply Visibility based on Features
    applyFeatureVisibility: () => {
        // 1. Συλλογή όλων των IDs που ελέγχονται από τα πακέτα (για να τα κρύψουμε αρχικά)
        const allControllableIds = new Set();
        Sundromes.packages.forEach(p => {
            if(p.ui_ids) p.ui_ids.forEach(id => allControllableIds.add(id));
        });

        // 2. Συλλογή των IDs που ΠΡΕΠΕΙ να φαίνονται (βάσει ενεργών πακέτων)
        const visibleIds = new Set();
        Sundromes.packages.forEach(p => {
            if (App.hasFeature(p.key) && p.ui_ids) {
                p.ui_ids.forEach(id => visibleIds.add(id));
            }
        });
        
        // ✅ NEW: Custom Logic for Settings Restructuring
        // 3. Εφαρμογή (Εμφάνιση/Απόκρυψη) - GENERIC LOOP FIRST
        allControllableIds.forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                if (visibleIds.has(id)) {
                    if (id === 'btnFakeLock' && window.disableFakeLock) {
                        el.style.display = 'none';
                        return;
                    }
                    
                    // ✅ NEW: Overrides based on Internal Store Settings (Even if they have the subscription)
                    if (id === 'resWrapper') {
                        const swRes = document.getElementById('switchReservations');
                        if (swRes && !swRes.checked) {
                            el.style.display = 'none';
                            return;
                        }
                    }
                    if (id === 'btnWallet' && !App.staffChargeMode) {
                        el.style.display = 'none';
                        return;
                    }
                    if (id === 'btnCashRegister' && !App.einvoicingEnabled) {
                        el.style.display = 'none';
                        return;
                    }

                    // Αν είναι εικονίδιο header, συνήθως θέλει flex, αλλιώς block
                    const isIcon = el.classList.contains('btn-icon') || el.classList.contains('btn-icon-wrapper');
                    const isSwitch = el.classList.contains('switch-row'); // ✅ FIX: Keep flex for switches
                    
                    if (id === 'desktopArea') el.style.display = 'grid'; // ✅ FIX: Keep grid for desktopArea
                    else if (isIcon || isSwitch) el.style.display = 'flex';
                    else el.style.display = 'block';
                } else {
                    el.style.display = 'none';
                }
            }
        });

        // ✅ NEW: Custom Logic for Settings Restructuring - RUNS AFTER GENERIC LOOP TO OVERRIDE
        const hasPos = App.hasFeature('pack_pos');
        const hasManager = App.hasFeature('pack_manager');
        const hasDelivery = App.hasFeature('pack_delivery');
        const hasTables = App.hasFeature('pack_tables');
        const hasChat = App.hasFeature('pack_chat');
        const hasLoyalty = App.hasFeature('pack_loyalty');
        
        const isMidTier = hasManager || hasDelivery || hasTables; // 2, 3, 4

        const btnAdmin = document.getElementById('btnSettingsAdmin');
        const btnPinMain = document.getElementById('btnPinMain');
        const btnEinvMain = document.getElementById('btnSettingsEinvoicing');

        // Containers inside Admin Settings
        const softPos = document.getElementById('softPosSettingsContainer');
        const physPos = document.getElementById('physicalPosSettingsContainer');
        const stripe = document.getElementById('stripeSettingsContainer');
        const einvInner = document.getElementById('einvSettingsContainer');

        if (visibleIds.has('btnSettingsAdmin')) {
            if(btnAdmin) btnAdmin.style.display = 'flex';
            if(btnPinMain) btnPinMain.style.display = 'none';

            if (hasPos) {
                // Category 5: Show All inside Admin
                if(softPos) softPos.style.display = 'block';
                if(physPos) physPos.style.display = 'block';
                if(stripe) stripe.style.display = SHOW_STRIPE_PAYMENTS_UI ? 'block' : 'none';
                if(einvInner) einvInner.style.display = 'block';
                if(btnEinvMain) btnEinvMain.style.display = 'none'; // Hide from main
            } else {
                // Hide POS specific things
                if(softPos) softPos.style.display = 'none';
                if(physPos) physPos.style.display = 'none';
                if(einvInner) einvInner.style.display = 'none';
                if(btnEinvMain) btnEinvMain.style.display = 'none';
                
                // Show Stripe only for MidTier (2,3,4) where it's needed
                if(stripe) stripe.style.display = (SHOW_STRIPE_PAYMENTS_UI && isMidTier) ? 'block' : 'none';
            }
        } else {
            // Fallback (e.g. no Admin Settings needed)
            if(btnAdmin) btnAdmin.style.display = 'none';
            if(btnPinMain) btnPinMain.style.display = 'flex';
            if(btnEinvMain) btnEinvMain.style.display = 'none';
        }
    },

    saveStoreName: () => {
        const newName = document.getElementById('inpStoreNameHeader').value.trim();
        if(newName) window.socket.emit('save-store-name', newName);
    },

    editStoreNamePrompt: () => {
        const hasAnyPin = Boolean(App.hasAdminPin || App.hasStorePin || App.adminPin || App.storePin);
        if (!hasAnyPin) {
            alert("⏳ Παρακαλώ περιμένετε να φορτώσουν οι ρυθμίσεις...");
            return;
        }

        const enteredPin = prompt("🔐 Εισάγετε τον Κωδικό Διαχειριστή (PIN) για αλλαγή ονόματος:");
        if (enteredPin === null) return;

        const pinType = (App.hasAdminPin || App.adminPin) ? 'adminPin' : 'pin';
        const onVerified = (res) => {
            if (!res || !res.success) {
                if (res && res.reason === 'rate_limited') {
                    alert(res.message || "⏳ Πολλές αποτυχημένες προσπάθειες. Δοκιμάστε ξανά σε λίγα λεπτά.");
                } else {
                    alert("❌ Λάθος κωδικός!");
                }
                return;
            }
            const currentName = document.getElementById('inpStoreNameHeader').value || "";
            const newName = prompt("📝 Ορίστε το νέο όνομα του καταστήματος:", currentName);
            
            if (newName && newName.trim() !== "" && newName.trim() !== currentName) {
                window.socket.emit('save-store-name', newName.trim());
                document.getElementById('inpStoreNameHeader').value = newName.trim();
                localStorage.setItem('bellgo_store_name', newName.trim());
            }
        };

        if (typeof App.verifyPinWithServer === 'function') {
            App.verifyPinWithServer(enteredPin.trim(), pinType, onVerified);
        } else {
            window.socket.emit('verify-pin', { pin: enteredPin.trim(), email: userData.store, pinType });
            window.socket.once('pin-verified', onVerified);
        }
    },

    toggleStatus: (type) => {
        const isOpen = (type === 'customer') 
            ? document.getElementById('switchCust').checked 
            : document.getElementById('switchStaff').checked;
        window.socket.emit('toggle-status', { type: type, isOpen: isOpen });
    },

    showLink: () => {
        document.getElementById('settingsModal').style.display = 'none'; 
        const el = document.getElementById('qrOverlay');
        const linkEl = document.getElementById('storeLink');
        const qrEl = document.getElementById('qrcode');
        const baseUrl = window.location.origin;
        const customName = document.getElementById('inpStoreNameHeader').value.trim();
        
        // 🔥 FIX: Χρήση του userData.store (email/room ID) για να συνδέονται στο ίδιο δωμάτιο
        let fullLink = `${baseUrl}/shop/${encodeURIComponent(userData.store)}/`;
        if(customName) fullLink += `?name=${encodeURIComponent(customName)}`;
        
        const titleEl = el.querySelector('div[data-i18n="store_link"]');
        if(titleEl) titleEl.innerText = "📲 Link Καταστήματος";

        linkEl.href = fullLink;
        linkEl.innerText = fullLink;
        qrEl.innerHTML = "";
        new QRCode(qrEl, { text: fullLink, width: 200, height: 200 });
        el.style.display = 'flex';
    },

    showReviewQr: () => {
        const url = document.getElementById('inpGoogleMaps').value.trim();
        if (!url) return alert("Παρακαλώ εισάγετε πρώτα το Link Αξιολόγησης!");

        document.getElementById('settingsModal').style.display = 'none'; 
        const el = document.getElementById('qrOverlay');
        const linkEl = document.getElementById('storeLink');
        const qrEl = document.getElementById('qrcode');
        
        const titleEl = el.querySelector('div[data-i18n="store_link"]');
        if(titleEl) titleEl.innerText = "⭐ QR Αξιολόγησης";

        linkEl.href = url;
        linkEl.innerText = url;
        qrEl.innerHTML = "";
        new QRCode(qrEl, { text: url, width: 200, height: 200 });
        el.style.display = 'flex';
    },

    openPinModal: () => {
        document.getElementById('pinChangeModal').style.display = 'flex';
        if(window.PIN) window.PIN.reset();
    },
    closePinModal: () => {
        document.getElementById('pinChangeModal').style.display = 'none';
    },
    changeAdminLockPass: () => {
        const p1 = prompt("🔐 ΝΕΟΣ ΚΩΔΙΚΟΣ ΔΙΑΧΕΙΡΙΣΤΗ\n\nΟρίστε κωδικό για το κλείδωμα των ρυθμίσεων:");
        if (!p1) return;
        const p2 = prompt("🔐 ΕΠΙΒΕΒΑΙΩΣΗ\n\nΠληκτρολογήστε ξανά τον κωδικό:");
        if (p1 === p2) {
            window.socket.emit('save-store-settings', { adminPin: p1.trim() });
            alert("✅ Ο κωδικός αποθηκεύτηκε!");
        } else {
            alert("❌ Οι κωδικοί δεν ταιριάζουν.");
        }
    },
};

// --- PIN MODULE ---
let pinValue = '';
let tempPin = ''; // ✅ For confirmation
let pinStep = 'create'; // 'create' | 'confirm'

window.PIN = {
    add: (n) => { if(pinValue.length < 4) { pinValue += n; PIN.updateDisplay(); } },
    clear: () => { pinValue = ''; PIN.updateDisplay(); },
    reset: () => { 
        pinValue = ''; 
        tempPin = ''; 
        pinStep = 'create'; 
        PIN.updateDisplay(); 
        const title = document.getElementById('pinModalTitle'); // Assuming ID exists or generic
        if(title) title.innerText = "ΝΕΟ PIN";
    },
    updateDisplay: () => { document.getElementById('pinDisplay').innerText = pinValue; },
    submit: () => {
        if(pinValue.length < 4) return alert("Το PIN πρέπει να είναι 4 ψηφία");
        
        // ✅ FIX: Double Confirmation Logic
        if (pinStep === 'create') {
            tempPin = pinValue;
            pinStep = 'confirm';
            pinValue = ''; // ✅ Clear for confirmation
            PIN.updateDisplay();
            alert("Επιβεβαίωση: Πληκτρολογήστε το ξανά.");
        } else if (pinStep === 'confirm') {
            if (pinValue !== tempPin) {
                alert("❌ Τα PIN δεν ταιριάζουν! Προσπαθήστε ξανά.");
                PIN.reset();
                return;
            }
            window.socket.emit('set-new-pin', { pin: pinValue, email: userData.email });
            App.closePinModal();
        }
    }
};

window.onload = App.init;
