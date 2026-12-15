import { Sundromes } from './sundromes.js';
import { PushNotifications, ShiftDuty } from './shared-utils.js';

export function initDriverSockets(App, userData) {
    if (!window.socket) {
        const forceLive = localStorage.getItem('use_live_backend') === 'true';
        const isLocal = !window.location.hostname.includes('onrender.com');
        const serverUrl = (isLocal && !forceLive) ? "" : "https://bellgo-final.onrender.com";
        window.socket = io(serverUrl, { transports: ['polling', 'websocket'], reconnection: true });
    }
    
    // Καθαρισμός παλιών listeners για να μην διπλασιάζονται
    window.socket.removeAllListeners();
    
    const socket = window.socket;

    socket.on('connect', () => {
        document.getElementById('connDot').style.background = '#00E676';
        const devMeta = PushNotifications.getDeviceMeta();
        socket.emit('join-store', { 
            storeName: userData.store, 
            username: userData.name, 
            role: userData.role || 'driver', 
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

        // ✅ NEW: Handle SoftPOS Completion after reload
        if (App.pendingSoftPosCompletion) {
            const { id, amount } = App.pendingSoftPosCompletion;
            window.socket.emit('charge-order-to-staff', { orderId: id, staffName: userData.name, amount: parseFloat(amount), method: 'card' });
            App.pendingSoftPosCompletion = null;
        }
        
        // ✅ ROBUST FETCH: Επαναλαμβανόμενο αίτημα ρυθμίσεων μέχρι να μας απαντήσει ο Server
        const fetchSettings = () => {
            if (window._settingsArrivedDriver) return;
            if (socket.connected) socket.emit('get-store-settings', { storeName: userData.store });
            setTimeout(fetchSettings, 2000);
        };
        fetchSettings();
    });

    if (socket.connected) {
        const devMeta = PushNotifications.getDeviceMeta();
        socket.emit('join-store', { storeName: userData.store, username: userData.name, role: userData.role || 'driver', token: PushNotifications.getPendingTokenValue() || localStorage.getItem('fcm_token'), deviceId: devMeta.deviceId, platform: devMeta.platform, isNative: devMeta.isNative, isAndroid: devMeta.isAndroid, status: document.hidden ? 'background' : 'online' });
        PushNotifications.flushPendingToken(socket);
        ShiftDuty.flushPendingStatus(socket);
        PushNotifications.flushPendingUserStatus(socket);
        socket.emit('get-store-settings', { storeName: userData.store });
    }
    socket.on('disconnect', () => { document.getElementById('connDot').style.background = 'red'; });

    socket.on('duty-status-update', (data) => {
        ShiftDuty.applyServerState(data);
    });

    socket.on('token-refresh-required', (payload) => {
        if (App && typeof App.handleTokenRefreshRequired === 'function') {
            App.handleTokenRefreshRequired(payload);
        }
    });

    socket.on('orders-update', (orders) => {
        App.activeOrders = orders || [];
        const activeIdSet = new Set(App.activeOrders.map(o => String(o.id)));

        // ✅ Καθαρισμός ανοιχτών modals/παραθύρων για ακυρωμένες/διαγραμμένες παραγγελίες
        if (App.currentQrOrderId && !activeIdSet.has(String(App.currentQrOrderId))) {
            const qrModal = document.getElementById('qrModal');
            if (qrModal) qrModal.style.display = 'none';
            App.currentQrOrderId = null;
        }
        document.querySelectorAll('.order-window').forEach(winEl => {
            if (winEl.id && winEl.id.startsWith('win-') && !activeIdSet.has(winEl.id.slice(4))) {
                winEl.remove();
            }
        });

        App.renderOrders();
    });

    // ✅ Άμεσος καθαρισμός ακυρωμένης παραγγελίας & συναγερμού στους Διανομείς
    socket.on('order-cancelled', (data) => {
        if (!data || data.id === undefined || data.id === null) return;
        const cancelledId = String(data.id);
        App.activeOrders = (App.activeOrders || []).filter(o => String(o.id) !== cancelledId);

        const openWin = document.getElementById(`win-${cancelledId}`);
        if (openWin) openWin.remove();

        if (App.currentQrOrderId && String(App.currentQrOrderId) === cancelledId) {
            const qrModal = document.getElementById('qrModal');
            if (qrModal) qrModal.style.display = 'none';
            App.currentQrOrderId = null;
        }

        if (window.AudioEngine) window.AudioEngine.stopAlarm();
        const overlay = document.getElementById('alarmOverlay');
        if (overlay) overlay.style.display = 'none';
        const bell = document.getElementById('driverBellBtn');
        if (bell) {
            bell.style.display = 'none';
            bell.classList.remove('ringing');
        }

        App.renderOrders();
    });
    
    socket.on('order-changed', (data) => {
        const o = App.activeOrders.find(x => x.id === data.id);
        if(o) { 
            o.status = data.status; 
            App.renderOrders(); 
        }
    });

    socket.on('force-logout', () => App.logout(true));
    socket.on('chat-message', (data) => App.appendChat(data)); // ✅ NEW: Chat Listener

    // ✅ NEW: Listen for Settings (Name & SoftPOS)
    socket.on('store-settings-update', (settings) => {
        window._settingsArrivedDriver = true; // ✅ Σταματάει το loop
        if(settings) {
            if(settings.name) {
                document.getElementById('storeNameHeader').innerText = settings.name + " 🛵";
                localStorage.setItem('bellgo_store_name', settings.name); // ✅ Cache Name
            }
            if(settings.softPos) App.softPosSettings = settings.softPos;
            if(settings.features) {
                const fStr = JSON.stringify(settings.features);
                if (window.lastFeatsStr !== fStr) {
                    App.features = settings.features;
                    // ✅ Re-check subscription (Real-time unlock)
                    Sundromes.checkSubscriptionAndEnforce({ ...userData, features: App.features });
                    App.applyFeatureVisibility();
                    window.lastFeatsStr = fStr;
                }
                
                // ✅ ΕΞΥΠΝΟ ΤΡΙΚ: Ανάκτηση από τα features
                if (settings.features.softPosConfig) settings.softPos = settings.features.softPosConfig;
                if (settings.features.warnOnBackground !== undefined) settings.warnOnBackground = settings.features.warnOnBackground;
                if (settings.features.fakeLockEnabled !== undefined) settings.fakeLockEnabled = settings.features.fakeLockEnabled;
            }
            
            if (settings.warnOnBackground !== undefined) {
                const isWarnEnabled = settings.warnOnBackground === true;
                console.log("🕵️‍♂️ [Driver-Socket] KeepAlive Setting arrived:", settings.warnOnBackground, "-> Saving as:", String(isWarnEnabled));
                document.querySelectorAll('[id="switchWarnOnBackgroundDriver"]').forEach(el => el.checked = isWarnEnabled);
                localStorage.setItem('bellgo_keepalive', isWarnEnabled ? 'true' : 'false');
            } else {
                const saved = localStorage.getItem('bellgo_keepalive');
                if (saved !== null) {
                    document.querySelectorAll('[id="switchWarnOnBackgroundDriver"]').forEach(el => el.checked = (saved === 'true'));
                } else {
                    document.querySelectorAll('[id="switchWarnOnBackgroundDriver"]').forEach(el => el.checked = true);
                    localStorage.setItem('bellgo_keepalive', 'true');
                }
            }

            if (settings.fakeLockEnabled !== undefined) {
                const isFakeLockEnabled = settings.fakeLockEnabled !== false;
                document.querySelectorAll('[id="switchFakeLockDriver"]').forEach(el => el.checked = isFakeLockEnabled);
                window.disableFakeLock = !isFakeLockEnabled;
                localStorage.setItem('bellgo_fakelock', isFakeLockEnabled);
            } else {
                const saved = localStorage.getItem('bellgo_fakelock');
                if (saved !== null) {
                    const isFakeLockEnabled = saved === 'true';
                    document.querySelectorAll('[id="switchFakeLockDriver"]').forEach(el => el.checked = isFakeLockEnabled);
                    window.disableFakeLock = !isFakeLockEnabled;
                }
            }
            
            const btnFakeLock = document.getElementById('btnFakeLock');
            if (btnFakeLock) btnFakeLock.style.display = window.disableFakeLock ? 'none' : 'flex';
        }
    });

    // ✅ NEW: ALARM LISTENERS
    socket.on('ring-bell', (data) => {
        if (App && typeof App.handleIncomingAlarm === 'function') {
            const audioPromise = App.handleIncomingAlarm(data || {});
            PushNotifications.emitAlarmReceivedIfForeground(socket, audioPromise);
            return;
        }

        // ✅ FIX: Ensure alert.mp3 plays without resetting actively ringing AudioEngine
        let audioPromise = null;
        if(window.AudioEngine) {
            audioPromise = window.AudioEngine.triggerAlarm(data ? data.source : null);
            PushNotifications.emitAlarmReceivedIfForeground(socket, audioPromise);
        } else {
            // ✅ FIX: Try file, fallback to Synth if missing
            const audio = new Audio('/alert.mp3');
            audioPromise = audio.play().then(() => ({ audioPlaying: true })).catch(e => {
                console.error("Audio Play Error (Using Synth):", e);
                try {
                    const AudioContext = window.AudioContext || window.webkitAudioContext;
                    if (AudioContext) {
                        const ctx = new AudioContext();
                        const osc = ctx.createOscillator();
                        const gain = ctx.createGain();
                        osc.type = 'square';
                        osc.frequency.setValueAtTime(600, ctx.currentTime);
                        gain.gain.setValueAtTime(0.5, ctx.currentTime);
                        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
                        osc.connect(gain);
                        gain.connect(ctx.destination);
                        osc.start();
                        osc.stop(ctx.currentTime + 0.5);
                    }
                } catch(err){}
                return { audioPlaying: false };
            });
            PushNotifications.emitAlarmReceivedIfForeground(socket, audioPromise);
            if (navigator.vibrate) navigator.vibrate([1000, 500, 1000, 500, 2000]);
        }
        
        // Εμφάνιση κουμπιού
        const bell = document.getElementById('driverBellBtn');
        if(bell) {
            bell.style.display = 'flex';
            bell.classList.add('ringing');
            bell.innerText = data && data.source ? `🔔 ${data.source}` : "🔔";
        }

        // ✅ SHOW OVERLAY INFO ONLY IF LOCKED
        const fakeLock = document.getElementById('fakeLockOverlay');
        const overlay = document.getElementById('alarmOverlay');
        if (overlay && fakeLock && fakeLock.style.display === 'flex') {
            overlay.style.display = 'flex';
            const text = document.getElementById('alarmText');
            if (text && data && data.source) text.innerText = data.source;
        }
    });

    socket.on('stop-bell', () => {
        if(window.AudioEngine) window.AudioEngine.stopAlarm();
        const overlay = document.getElementById('alarmOverlay');
        if (overlay) overlay.style.display = 'none';
        const bell = document.getElementById('driverBellBtn');
        if(bell) {
            bell.style.display = 'none';
            bell.classList.remove('ringing');
        }
    });

    // ✅ NEW: Αυτόματο κλείσιμο QR
    socket.on('payment-confirmed', (data) => {
        if (App.currentQrOrderId && App.currentQrOrderId == data.orderId) {
            document.getElementById('qrModal').style.display = 'none';
            alert(App.t('payment_accepted') || "Η πληρωμή έγινε δεκτή! ✅");
            App.currentQrOrderId = null;
        }
    });
}