import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getMessaging, getToken, onMessage } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging.js";
import { firebaseConfig, vapidKey } from './config.js';
import { StatsUI } from './premium-stats.js';
import { Sundromes } from './sundromes.js';
import { Admin } from './admin.js';
import { AdminUI } from './admin-ui.js';
import { OrdersUI } from './premium-orders.js?v=11';
import { PaySystem } from './pay.js';
import { Menu } from './menu-presets.js';
import { I18n, PushNotifications, ShiftDuty } from './shared-utils.js';
import { initKitchenSockets } from './kitchen-sockets.js'; // ✅ Import Sockets Logic
import { DNDBot } from './dnd-bot.js'; // ✅ Import DNDBot

const savedSession = localStorage.getItem('bellgo_session');
if (!savedSession) window.location.replace("login.html");
const userData = JSON.parse(savedSession || '{}');
if (userData.role !== 'admin' && userData.role !== 'kitchen') { alert(I18n.t('access_denied') || "Access Denied"); window.location.replace("login.html"); }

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

// --- PIN MODULE ---
let pinValue = '';
let tempPin = ''; // ✅ For confirmation
let pinStep = 'create'; // 'create' | 'confirm'

window.PIN = {
    add: (n) => { if(pinValue.length < 4) { pinValue += n; PIN.updateDisplay(); } },
    clear: () => { pinValue = ''; PIN.updateDisplay(); },
    reset: () => { 
        pinValue = ''; tempPin = ''; pinStep = 'create'; 
        PIN.updateDisplay(); 
        const title = document.querySelector('#pinChangeModal .modal-title');
        if(title) title.innerText = t('pin') || "PIN";
    },
    updateDisplay: () => { document.getElementById('pinDisplay').innerText = pinValue; },
    submit: () => {
        if(pinValue.length < 4) return alert(t('pin_4_digits') || "Το PIN πρέπει να είναι 4 ψηφία");
        
        if (pinStep === 'create') {
            tempPin = pinValue; pinStep = 'confirm'; pinValue = ''; PIN.updateDisplay();
            const title = document.querySelector('#pinChangeModal .modal-title');
            if(title) title.innerText = t('new_pin_title') || "ΕΠΙΒΕΒΑΙΩΣΗ";
        } else if (pinStep === 'confirm') {
            if (pinValue !== tempPin) { alert(t('pins_not_match') || "❌ Τα PIN δεν ταιριάζουν!"); PIN.reset(); return; }
            window.socket.emit('set-new-pin', { pin: pinValue, email: userData.email });
            App.closePinModal();
        }
    }
};

const DEFAULT_CATEGORIES = [
    { order: 1, name: "ΚΑΦΕΔΕΣ", items: [] },
    { order: 2, name: "SANDWICH", items: [] },
    { order: 3, name: "ΑΝΑΨΥΚΤΙΚΑ", items: [] },
    { order: 4, name: "ΡΟΦΗΜΑΤΑ", items: [] },
    { order: 5, name: "ΖΕΣΤΗ ΚΟΥΖΙΝΑ", items: [] },
    { order: 6, name: "ΚΡΥΑ ΚΟΥΖΙΝΑ", items: [] },
    { order: 7, name: "ΣΦΟΛΙΑΤΕΣ", items: [] },
    { order: 8, name: "SNACKS", items: [] }
];

window.App = {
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
    adminMode: 'kitchen', // ✅ FIX: Πάντα σε λειτουργία Κουζίνας, αποφεύγει bugs από το LocalStorage
    coverPrice: 0,
    sidebarMode: 'paso', // ✅ Default Mode
    kitchenSettings: JSON.parse(localStorage.getItem('bellgo_kitchen_settings') || '{"autoPrint":false, "autoClose":false}'), // ✅ NEW: Local Settings
    
    // EXTRAS STATE
    currentExtrasItemIndex: null,
    currentExtrasCatIndex: null,
    tempExtras: [],
    cachedStats: null, // ✅ Store stats for navigation
    autoPrint: false, // ✅ Auto Print State
    autoClosePrint: false, // ✅ Auto Close Window State
    knownOrderIds: new Set(), // ✅ Track printed orders

    softPosSettings: {}, // ✅ NEW: SoftPOS Settings
    posSettings: {}, // ✅ NEW: Physical POS Settings
    posMode: 'auto', // ✅ NEW: POS Mode
    features: {}, // ✅ NEW: Local Features State
    _lastTokenSyncAt: 0,
    _pendingTokenRefresh: null,
    userData: userData, // ✅ FIX: Εξασφαλίζει ότι το admin-ui.js μπορεί να διαβάσει το κατάστημα (store) για το ξεκλείδωμα
    ...(StatsUI || {}), // ✅ Import Statistics Logic (Safe Spread)
    ...(Admin || {}), // ✅ Import Admin Logic
    ...(AdminUI || {}), // ✅ Import Admin UI Logic
    ...(OrdersUI || {}), // ✅ Import Orders UI
    ...(PaySystem || {}), // ✅ Import PaySystem
    ...(Menu || {}), // ✅ Import Menu Logic
    
    // ==========================================
    // 2. INITIALIZATION (ΕΚΚΙΝΗΣΗ)
    // ==========================================
    init: () => {
        // ✅ FIX: Initialize features from local storage
        if (userData.features) {
            App.features = { ...userData.features };
        }

        // ✅ FIX: Κρύβουμε την "Πόρτα" (ΕΞΟΔΟΣ) από την κεντρική οθόνη μόνιμα με CSS
        if (!document.getElementById('hideDoorStyle')) {
            const hideDoorStyle = document.createElement('style');
            hideDoorStyle.id = 'hideDoorStyle';
            hideDoorStyle.innerHTML = `button[onclick*="logout"]:not(#btnSettingsLogoutDynamic), button[onclick*="Logout"]:not(#btnSettingsLogoutDynamic) { display: none !important; }`;
            document.head.appendChild(hideDoorStyle);
        }

        // ✅ iOS INSTALL PROMPT (Admin/Staff Only)
        App.setupIosPrompt();
        App.setupAudioUnlock();
        App.applyKitchenUI();

        App.connectSocket();
        App.startHeartbeat();
        PushNotifications.checkPermission(messaging, (token) => {
            App._emitSyncedKitchenToken(token);
        }, false);
        
        App.setupVisibilityListener();
        App.setupSettingsModalBehavior();
        App.startStaffListLoop();
        App.setupCustomHacks();

        DNDBot.init();
        App.checkSoftPosReturn();
        App.initKitchenSettingsUI();

        App.applyFeatureVisibility();

        const savedLang = localStorage.getItem('bellgo_lang') || 'el';
        I18n.setLanguage(savedLang);
    },

    setupIosPrompt: () => {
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
    },

    setupAudioUnlock: () => {
        document.body.addEventListener('click', () => { 
            if(window.AudioEngine) window.AudioEngine.init();
        }, {once:true});
        
        // ✅ UI SETUP BASED ON MODE
        // ✅ FIX: Άμεση εμφάνιση ονόματος (για να μην φαίνεται κενό μέχρι να συνδεθεί)
    },

    applyKitchenUI: () => {
        const cachedName = localStorage.getItem('bellgo_store_name');
        const displayName = cachedName || userData.store || "Kitchen View";
        const inpHeader = document.getElementById('inpStoreNameHeader');
        if (inpHeader) inpHeader.value = displayName;

        if (App.adminMode === 'kitchen') {
            // 👨‍🍳 KITCHEN MODE: Καθαρό περιβάλλον
            const btnNew = document.getElementById('btnNewOrderSidebar'); if(btnNew) btnNew.style.display = 'none';
            const btnMenu = document.getElementById('btnMenuToggle'); if(btnMenu) btnMenu.style.display = 'none';
            const btnExit = document.getElementById('btnKitchenExit'); if(btnExit) btnExit.style.display = 'none';
            const inpHeader = document.getElementById('inpStoreNameHeader'); if(inpHeader) inpHeader.disabled = true;
            // 🔒 ΚΟΥΖΙΝΑ: Απενεργοποίηση Sidebar
            const sb = document.getElementById('orderSidebar');
            if(sb) sb.style.display = 'none';
            const staffContainer = document.getElementById('staffContainer');
            if(staffContainer) staffContainer.style.display = 'none';
            const adminChatOverlay = document.getElementById('adminChatOverlay');
            if(adminChatOverlay) adminChatOverlay.style.display = 'none';
        } else {
            // 🏪 CASHIER MODE
            const btnNew = document.getElementById('btnNewOrderSidebar'); if(btnNew) btnNew.style.display = 'flex';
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
    },

    setupVisibilityListener: () => {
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
    },

    _emitSyncedKitchenToken: (token) => {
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
                App._emitSyncedKitchenToken(token);
            }, options);
        } catch (e) {
            console.warn("Kitchen Token Sync Error:", e && e.message ? e.message : e);
        }
    },

    handleTokenRefreshRequired: (payload = {}) => {
        const reason = payload && payload.reason ? String(payload.reason) : 'missing_token';
        const invalidToken = (payload && typeof payload.invalidToken === 'string' && payload.invalidToken.trim())
            ? payload.invalidToken.trim()
            : null;
        console.log(`🔄 [Kitchen Push] Token refresh requested by server (reason=${reason})`);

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
        const notifTitle = title || '🚨 ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 👨‍🍳';
        const notifOptions = {
            body: body || 'Πατήστε για προβολή',
            icon: '/admin.png',
            badge: '/admin.png',
            tag: 'bellgo-alarm',
            renotify: true,
            requireInteraction: true,
            vibrate: [1000, 500, 1000, 500, 2000],
            data: { url: window.location.pathname || '/manage/kitchen.html', type: 'alarm', orderId: orderId ? String(orderId) : '' }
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
        console.log('🔔 [Kitchen] Foreground Push:', payload);
        const data = (payload && payload.data) ? payload.data : {};
        const notif = (payload && payload.notification) ? payload.notification : {};
        const type = data.type || 'info';

        if (type === 'logout') {
            localStorage.removeItem('bellgo_session');
            window.location.replace("login.html");
            return;
        }

        if (PushNotifications.isAlarmPayload(payload)) {
            const title = data.title || notif.title || 'ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 👨‍🍳';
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

    setupSettingsModalBehavior: () => {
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
                closeBtn.onclick = () => settingsModal.style.display = 'none';
                box.appendChild(closeBtn);
            }

            // ✅ ΕΞΟΔΟΣ μέσα στις ρυθμίσεις (αν δεν υπάρχει ήδη)
            const hasLogout = Array.from(box.querySelectorAll('button')).some(b => (b.getAttribute('onclick') || '').includes('logout'));
            if (!hasLogout && !document.getElementById('btnSettingsLogoutDynamic')) {
                const logoutBtn = document.createElement('button');
                logoutBtn.id = 'btnSettingsLogoutDynamic';
                logoutBtn.setAttribute('data-i18n', 'exit');
                logoutBtn.innerHTML = '🚪 ΕΞΟΔΟΣ';
                logoutBtn.style.cssText = 'width:100%; padding:15px; margin-top:20px; background:#EF4444; color:white; border:none; border-radius:8px; font-weight:bold; font-size:16px; cursor:pointer; box-shadow:0 4px 10px rgba(239,68,68,0.3); display:block !important;';
                logoutBtn.onclick = () => { 
                    const msg = (window.App && window.App.t) ? window.App.t('logout_confirm') : "Είστε σίγουροι ότι θέλετε να αποσυνδεθείτε;";
                    if(confirm(msg)) { 
                        if(window.socket) window.socket.emit('manual-logout', { deviceId: PushNotifications.getDeviceId(), token: localStorage.getItem('fcm_token') || null });
                        setTimeout(() => {
                            localStorage.removeItem('bellgo_session'); 
                            window.location.replace("login.html"); 
                        }, 100);
                    } 
                };
                const existingCloseBtn = Array.from(box.children).find(el => (el.innerText || '').includes('ΚΛΕΙΣΙΜΟ') || el.getAttribute('data-i18n') === 'close');
                if (existingCloseBtn) {
                    box.insertBefore(logoutBtn, existingCloseBtn);
                } else {
                    box.appendChild(logoutBtn);
                }
            }
        }
    },

    startStaffListLoop: () => {
        setInterval(() => {
            if (Object.keys(App.tempComingState).length > 0 && App.lastStaffList.length > 0) {
                App.renderStaffList(App.lastStaffList);
            }
        }, 1000);
    },

    setupCustomHacks: () => {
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
        }, 500);
    },

    initKitchenSettingsUI: () => {
        const swAP = document.getElementById('swKitchenAutoPrint'); if(swAP) swAP.checked = App.kitchenSettings.autoPrint;
        const swAC = document.getElementById('swKitchenAutoClose'); if(swAC) swAC.checked = App.kitchenSettings.autoClose;

        // ✅ NEW: Apply Feature Visibility Initial Check
        App.applyFeatureVisibility();

        // ✅ LOAD LANGUAGE ON INIT
        const savedLang = localStorage.getItem('bellgo_lang') || 'el';
        I18n.setLanguage(savedLang);

        // ✅ FIX: Initialize Smart Reconnect to prevent "zombie" sockets
        if(window.KeepAlive) window.KeepAlive.init();
    },
    
    connectSocket: () => {
        initKitchenSockets(window.App, userData);
    },

    hasFeature: (key) => {
        const userContext = { ...userData, features: { ...userData.features, ...App.features } };
        return Sundromes.hasAccess(userContext, key);
    },

    applyFeatureVisibility: () => {
        // Package 1 (Chat) is base.
        // Package Manager (pack_manager) is needed for Orders & Settings.
        const hasManager = App.hasFeature('pack_manager');
        const hasChat = App.hasFeature('pack_chat');
        
        // Hide/Show Orders
        const desktop = document.getElementById('desktopArea');
        if(desktop) desktop.style.display = hasManager ? 'grid' : 'none';
        
        // Hide/Show Settings
        const btnSet = document.getElementById('btnSettings');
        if(btnSet) btnSet.style.display = hasManager ? 'flex' : 'none';
        
        // Hide/Show Menu
        const btnMenu = document.getElementById('btnMenuToggle');
        if(btnMenu) btnMenu.style.display = hasManager ? 'flex' : 'none';
        
        // ✅ NEW: Staff Container (Call Staff) - Visible if Chat or Manager is active
        const staffContainer = document.getElementById('staffContainer');
        if(staffContainer) {
            staffContainer.style.display = hasChat ? 'flex' : 'none';
        }

        // ✅ NEW: Chat Button
        const chatBtn = document.getElementById('adminChatBtn');
        if(chatBtn && chatBtn.parentElement.classList.contains('btn-icon-wrapper')) {
             chatBtn.parentElement.style.display = hasChat ? 'flex' : 'none';
        }
    },
    
    toggleKitchenSetting: (key) => {
        App.kitchenSettings[key] = !App.kitchenSettings[key];
        localStorage.setItem('bellgo_kitchen_settings', JSON.stringify(App.kitchenSettings));
    },
    
    printOrder: (id) => {
        window.socket.emit('print-order', { id });
    }
};

window.onload = App.init;
