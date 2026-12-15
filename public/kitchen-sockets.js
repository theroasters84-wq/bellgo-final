import { DEFAULT_CATEGORIES } from './menu-presets.js';
import { Sundromes } from './sundromes.js';
import { PushNotifications, ShiftDuty } from './shared-utils.js';

export function initKitchenSockets(App, userData) {
    if (!window.socket) {
        const forceLive = localStorage.getItem('use_live_backend') === 'true';
        const isLocal = !window.location.hostname.includes('onrender.com');
        const serverUrl = (isLocal && !forceLive) ? "" : "https://bellgo-final.onrender.com";
        window.socket = io(serverUrl, { transports: ['polling', 'websocket'], reconnection: true });
    }
    const socket = window.socket;
    
    // ✅ FIX: Καθαρισμός παλιών listeners για να μην διπλασιάζονται, αλλά επανασύνδεση
    socket.removeAllListeners();

    socket.on('connect', () => {
        document.getElementById('connDot').style.background = '#00E676';
        const devMeta = PushNotifications.getDeviceMeta();

        socket.emit('join-store', { 
            storeName: userData.store, 
            username: userData.name, 
            role: userData.role, 
            token: PushNotifications.getPendingTokenValue() || localStorage.getItem('fcm_token'), 
            deviceId: devMeta.deviceId,
            platform: devMeta.platform,
            isNative: devMeta.isNative,
            isAndroid: devMeta.isAndroid,
            status: document.hidden ? 'background' : 'online'
        });
        PushNotifications.flushPendingToken(socket);
        ShiftDuty.flushPendingStatus(socket);
        PushNotifications.flushPendingUserStatus(socket);
        if (App && typeof App.syncPushToken === 'function') {
            App.syncPushToken({ silent: true });
        }

        // ✅ NEW: Handle SoftPOS Completion
        if (App.pendingSoftPosCompletion) {
            const { id, amount } = App.pendingSoftPosCompletion;
            window.socket.emit('pay-order', { id: id, method: 'card' });
            App.pendingSoftPosCompletion = null;
        }

        // ✅ ROBUST FETCH: Επαναλαμβανόμενο αίτημα ρυθμίσεων μέχρι να μας απαντήσει ο Server
        const fetchSettings = () => {
            if (window._settingsArrivedKitchen) return;
            if (socket.connected) socket.emit('get-store-settings', { storeName: userData.store });
            setTimeout(fetchSettings, 2000);
        };
        fetchSettings();

        socket.once('menu-update', () => {
            const pendingStripe = localStorage.getItem('temp_stripe_connect_id');
            if (pendingStripe) {
                socket.emit('save-store-settings', { stripeConnectId: pendingStripe });
                localStorage.removeItem('temp_stripe_connect_id');
                alert((window.App && window.App.t ? window.App.t('stripe_connected') : null) || "Ο λογαριασμός Stripe συνδέθηκε επιτυχώς!");
            }
        });
    });

    // ✅ FIX: Αν είναι ήδη συνδεδεμένο, κάνε trigger το join χειροκίνητα
    if(socket.connected) {
        const devMeta = PushNotifications.getDeviceMeta();
        socket.emit('join-store', { storeName: userData.store, username: userData.name, role: userData.role, token: PushNotifications.getPendingTokenValue() || localStorage.getItem('fcm_token'), deviceId: devMeta.deviceId, platform: devMeta.platform, isNative: devMeta.isNative, isAndroid: devMeta.isAndroid, status: document.hidden ? 'background' : 'online' });
        PushNotifications.flushPendingToken(socket);
        ShiftDuty.flushPendingStatus(socket);
        PushNotifications.flushPendingUserStatus(socket);
        socket.emit('get-store-settings', { storeName: userData.store });
    }

    socket.on('disconnect', () => { document.getElementById('connDot').style.background = 'red'; });
    
    socket.on('menu-update', (data) => {
        try {
            if (!data) {
                App.menuData = JSON.parse(JSON.stringify(DEFAULT_CATEGORIES));
            } else if (typeof data === 'string' && !data.startsWith('[')) {
                App.menuData = [{ id: 1, order: 1, name: "ΓΕΝΙΚΑ", items: data.split('\n').filter(x=>x) }];
            } else {
                App.menuData = typeof data === 'string' ? JSON.parse(data) : data;
            }
        } catch(e) { App.menuData = JSON.parse(JSON.stringify(DEFAULT_CATEGORIES)); }
        
        // ✅ FIX: Κάνουμε render το μενού ΜΟΝΟ αν υπάρχει ο αντίστοιχος πίνακας στο HTML
        if (typeof App.renderMenu === 'function' && document.getElementById('menuInputContainer')) {
            App.renderMenu();
        }
    });
    
    socket.on('store-settings-update', (settings) => {
        window._settingsArrivedKitchen = true; // ✅ Σταματάει το loop
        if(settings) {
            const inpHeader = document.getElementById('inpStoreNameHeader');
            if(settings.name && inpHeader) {
                inpHeader.value = settings.name;
                localStorage.setItem('bellgo_store_name', settings.name);
            }
            if(settings.features) {
                const fStr = JSON.stringify(settings.features);
                if (window.lastFeatsStr !== fStr) {
                    App.features = settings.features;
                    App.applyFeatureVisibility(); // ✅ Update UI based on features
                    Sundromes.checkSubscriptionAndEnforce({ ...userData, features: App.features }); // ✅ Ζωντανό μπλοκάρισμα
                    window.lastFeatsStr = fStr;
                }
                
                // ✅ ΕΞΥΠΝΟ ΤΡΙΚ: Ανάκτηση από τα features (αν ο server το ξέχασε)
                if (settings.features.softPosConfig) settings.softPos = settings.features.softPosConfig;
                if (settings.features.posConfig) settings.pos = settings.features.posConfig;
                if (settings.features.posModeConfig) settings.posMode = settings.features.posModeConfig;
                if (settings.features.warnOnBackground !== undefined) settings.warnOnBackground = settings.features.warnOnBackground;
                if (settings.features.fakeLockEnabled !== undefined) settings.fakeLockEnabled = settings.features.fakeLockEnabled;
            }
            
            // ✅ FIX: Ασφαλείς αναθέσεις (γιατί στην κουζίνα λείπουν αυτά τα κουμπιά)
            const swCust = document.getElementById('switchCust');
            if(swCust) swCust.checked = settings.statusCustomer;
            const swStaff = document.getElementById('switchStaff');
            if(swStaff) swStaff.checked = settings.statusStaff;
            const inpReset = document.getElementById('inpResetTime');
            if(settings.resetTime && inpReset) inpReset.value = settings.resetTime;
            const inpHours = document.getElementById('inpHours');
            if(settings.hours && inpHours) inpHours.value = settings.hours;
            if(settings.schedule) App.scheduleData = settings.schedule;
            
            // ✅ Server-side PIN status flags (χωρίς έκθεση raw/hashed PIN)
            App.hasAdminPin = Boolean(settings.hasAdminPin || settings.adminPin);
            App.hasStorePin = Boolean(settings.hasPin || settings.pin);
            App.adminPin = App.hasAdminPin;
            App.storePin = App.hasStorePin;

            // ✅ FIX: Να δέχεται και το 0 ως τιμή
            if(settings.coverPrice !== undefined) { 
                App.coverPrice = parseFloat(settings.coverPrice); 
                const inpCover = document.getElementById('inpCoverPrice');
                if(inpCover) inpCover.value = App.coverPrice; 
            }
            if(settings.googleMapsUrl !== undefined) {
                const inpMap = document.getElementById('inpGoogleMaps');
                if(inpMap) inpMap.value = settings.googleMapsUrl;
            }
            if(settings.autoPrint !== undefined) {
                App.autoPrint = settings.autoPrint;
                const selAuto = document.getElementById('selAutoPrint');
                if(selAuto) selAuto.value = App.autoPrint.toString();
            }
            if(settings.autoClosePrint !== undefined) {
                App.autoClosePrint = settings.autoClosePrint;
                const sw = document.getElementById('switchAutoClosePrint');
                if(sw) sw.checked = App.autoClosePrint;
            }
            if(settings.staffWhitelist) App.staffWhitelist = settings.staffWhitelist;
            if(settings.whitelistEnabled !== undefined) App.whitelistEnabled = settings.whitelistEnabled;
            
            // ✅ NEW: Load SoftPOS Settings
            if(settings.softPos) App.softPosSettings = settings.softPos;
            if(settings.posMode) App.posMode = settings.posMode;
            if(settings.pos) App.posSettings = settings.pos; // ✅ Load Physical POS

            const statusEl = document.getElementById('stripeStatus');
            if (statusEl) {
                if (settings.stripeConnectId) {
                    statusEl.innerHTML = "✅ <b>Συνδεδεμένο!</b> ID: " + settings.stripeConnectId;
                    statusEl.style.color = "#00E676";
                } else {
                    statusEl.innerText = "Μη συνδεδεμένο";
                    statusEl.style.color = "#aaa";
                }
            }
        
            if (settings.warnOnBackground !== undefined) {
                const isWarnEnabled = settings.warnOnBackground === true;
                console.log("🕵️‍♂️ [Kitchen-Socket] KeepAlive Setting arrived:", settings.warnOnBackground, "-> Saving as:", String(isWarnEnabled));
                document.querySelectorAll('[id="switchWarnOnBackgroundKitchen"]').forEach(el => el.checked = isWarnEnabled);
                localStorage.setItem('bellgo_keepalive', isWarnEnabled ? 'true' : 'false');
            } else {
                const saved = localStorage.getItem('bellgo_keepalive');
                if (saved !== null) {
                    document.querySelectorAll('[id="switchWarnOnBackgroundKitchen"]').forEach(el => el.checked = (saved === 'true'));
                } else {
                    document.querySelectorAll('[id="switchWarnOnBackgroundKitchen"]').forEach(el => el.checked = true);
                    localStorage.setItem('bellgo_keepalive', 'true');
                }
            }

            if (settings.fakeLockEnabled !== undefined) {
                const isFakeLockEnabled = settings.fakeLockEnabled !== false;
                document.querySelectorAll('[id="switchFakeLockKitchen"]').forEach(el => el.checked = isFakeLockEnabled);
                window.disableFakeLock = !isFakeLockEnabled;
                localStorage.setItem('bellgo_fakelock', isFakeLockEnabled);
            } else {
                const saved = localStorage.getItem('bellgo_fakelock');
                if (saved !== null) {
                    const isFakeLockEnabled = saved === 'true';
                    document.querySelectorAll('[id="switchFakeLockKitchen"]').forEach(el => el.checked = isFakeLockEnabled);
                    window.disableFakeLock = !isFakeLockEnabled;
                }
            }
            
            const btnFakeLock = document.getElementById('btnFakeLock');
            if (btnFakeLock) btnFakeLock.style.display = window.disableFakeLock ? 'none' : 'flex';
        }
    });

    // ✅ Κεντρικός server-side έλεγχος PIN (συμβατός με scrypt hashing & rate limiting)
    App.verifyPinWithServer = (pin, pinType = 'any', callback) => {
        const storeEmail = (userData && userData.store) || (App.userData && App.userData.store) || null;
        if (!storeEmail || !socket) {
            if (callback) callback({ success: false, message: "Δεν υπάρχει σύνδεση με τον server." });
            return;
        }
        const requestId = `pin_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const onVerified = (res) => {
            if (res && res.requestId !== undefined && res.requestId !== requestId) return;
            socket.off('pin-verified', onVerified);
            if (callback) callback(res || { success: false });
        };
        socket.on('pin-verified', onVerified);
        socket.emit('verify-pin', { pin, email: storeEmail, pinType, requestId });
    };

    socket.on('pin-success', () => { alert((window.App && window.App.t ? window.App.t('pin_changed') : null) || "Το PIN άλλαξε επιτυχώς!"); });
    socket.on('pin-error', (data) => { if (data && data.error) alert("❌ " + data.error); });
    socket.on('forgot-pin-response', (res) => { if (res && res.message) alert(res.message); });
    socket.on('chat-message', (data) => App.appendChat(data));
    

    socket.on('staff-list-update', (list) => {
        App.lastStaffList = list; 
        App.renderStaffList(list);
    });

    socket.on('duty-status-update', (data) => {
        ShiftDuty.applyServerState(data);
    });

    socket.on('token-refresh-required', (payload) => {
        if (App && typeof App.handleTokenRefreshRequired === 'function') {
            App.handleTokenRefreshRequired(payload);
        }
    });
    
    socket.on('staff-accepted-alarm', (data) => {
        if(!App.tempComingState) App.tempComingState = {};
        App.tempComingState[data.username] = Date.now();
        App.renderStaffList(App.lastStaffList);
    });

    // ✅ FIX: Προσθήκη listener για τα στατιστικά που έλειπε
    socket.on('stats-data', (data) => App.renderStats(data));
    
    // ✅ Update Full Order List
    socket.on('orders-update', (orders) => {
        // ✅ AUTO PRINT LOGIC
        orders.forEach(o => {
            if (!App.knownOrderIds.has(o.id)) {
                App.knownOrderIds.add(o.id);
            }
        });
        App.isInitialized = true; // Mark as initialized after first batch
        App.activeOrders = orders;

        // ✅ Καθαρισμός «φαντασμάτων» ανοιχτών παραθύρων για παραγγελίες που ακυρώθηκαν/έκλεισαν
        const activeIdSet = new Set((orders || []).map(o => String(o.id)));
        document.querySelectorAll('.order-window').forEach(winEl => {
            if (winEl.id && winEl.id.startsWith('win-')) {
                const winOrderId = winEl.id.slice(4);
                if (!activeIdSet.has(winOrderId)) {
                    winEl.remove();
                }
            }
        });

        App.renderDesktopIcons(orders);
    });

    // ✅ Άμεσος καθαρισμός ακυρωμένης παραγγελίας στην Κουζίνα
    socket.on('order-cancelled', (data) => {
        if (!data || data.id === undefined || data.id === null) return;
        const cancelledId = String(data.id);
        App.activeOrders = (App.activeOrders || []).filter(o => String(o.id) !== cancelledId);

        const openWin = document.getElementById(`win-${cancelledId}`);
        if (openWin) openWin.remove();

        const hasRemainingPending = App.activeOrders.some(o => o && o.status === 'pending');
        if (!hasRemainingPending && window.AudioEngine) {
            window.AudioEngine.stopAlarm();
        }

        if (typeof App.renderDesktopIcons === 'function') {
            App.renderDesktopIcons(App.activeOrders);
        }
    });

    // ✅ IMMEDIATE STATUS CHANGE (Fixes delays)
    socket.on('order-changed', (data) => {
        const existing = App.activeOrders.find(o => o.id == data.id);
        if (existing) {
            existing.status = data.status;
            if (data.startTime) existing.startTime = data.startTime;
            App.renderDesktopIcons(App.activeOrders);
            
            // ✅ NEW: Update Open Window if exists (Live Sync)
            const openWin = document.getElementById(`win-${data.id}`);
            if (openWin && openWin.style.display !== 'none') {
                App.openOrderWindow(existing);
            }

            // ✅ AUTO PRINT: Τυπώνει αυτόματα μόλις γίνει ΑΠΟΔΟΧΗ (Cooking)
            if (App.kitchenSettings.autoPrint && data.status === 'cooking') { 
                App.printOrder(data.id);
            }
        }
    });

    socket.on('ring-bell', (data) => {
        // ✅ FIX: Ensure alert.mp3 plays (Fallback if AudioEngine missing) and only ACK if foreground+audible
        if(window.AudioEngine) {
            const audioPromise = window.AudioEngine.triggerAlarm(data ? data.source : null);
            PushNotifications.emitAlarmReceivedIfForeground(socket, audioPromise);
        } else {
            const audioPromise = new Audio('/alert.mp3').play()
                .then(() => ({ audioPlaying: true }))
                .catch(e => {
                    console.error("Audio Play Error:", e);
                    return { audioPlaying: false };
                });
            PushNotifications.emitAlarmReceivedIfForeground(socket, audioPromise);
        }

        // ✅ SHOW OVERLAY INFO ONLY IF LOCKED
        const fakeLock = document.getElementById('fakeLockOverlay');
        const overlay = document.getElementById('alarmOverlay');
        if (overlay && fakeLock && fakeLock.style.display === 'flex') {
            const text = document.getElementById('alarmText');
            if (text && data && data.source) text.innerText = data.source;
        }
    });

    // ✅ NEW: Stop Alarm when someone else accepts
    socket.on('stop-bell', () => {
        if(window.AudioEngine) window.AudioEngine.stopAlarm();
    });

    // ✅ NEW: Force Logout (Kick)
    socket.on('force-logout', () => {
        localStorage.removeItem('bellgo_session');
        window.location.replace("login.html");
    });
}