// Entry point για τα WebSockets
const Logic = require('./logic');
const authHandler = require('./socket-authHandler');
const ordersHandler = require('./socket-ordersHandler');
const reservationsHandler = require('./socket-reservationsHandler');

module.exports = function(context) {
    const { io, storesData, activeUsers, tempBlacklist, db, admin, stripe, YOUR_DOMAIN, transporter } = context;

    io.on('connection', (socket) => {
        // ✅ ΠΑΝΤΟΔΥΝΑΜΟΣ LOGGER - Καταγράφει ΟΛΑ τα εισερχόμενα σήματα
        socket.onAny((eventName, ...args) => {
            if (eventName === 'heartbeat' || eventName === 'get-stats' || eventName === 'get-wallet-data' || eventName === 'get-reservations') return;
            console.log(`[⚡ EVENT LOG] Πήρα σήμα: '${eventName}' από: ${socket.username || socket.id}`);
        });

        const getMyStore = () => {
            if (!socket.store) return null;
            return storesData[socket.store];
        };

        // --- Handlers ---
        authHandler(socket, context, getMyStore);
        ordersHandler(socket, context, getMyStore);
        reservationsHandler(socket, context, getMyStore);

        socket.on('join-store', async (data) => {
          try {
            let rawStore = data.storeName || '';
            if ((!rawStore || rawStore === 'null') && data.role === 'customer') {
                console.log("⚠️ Customer tried to join without storeName");
                return;
            }
            if (!rawStore) { return; } 

            if (rawStore.endsWith('premium')) rawStore = rawStore.replace('premium', '');
            const storeName = rawStore.toLowerCase().trim();
            const username = (data.username || '').trim();
            if (!storeName || !username) return;

            if (tempBlacklist.has(`${storeName}_${username}`)) {
                socket.emit('force-logout');
                socket.disconnect(true);
                return;
            }

            await Logic.getStoreData(storeName, db, storesData);

            if (socket.store && socket.store !== storeName) {
                socket.leave(socket.store);
                socket.leave(`${socket.store}__admin`);
                socket.leave(`${socket.store}__staff`);
                socket.leave(`${socket.store}__customer`);
            }
            socket.leave(`${storeName}__admin`);
            socket.leave(`${storeName}__staff`);
            socket.leave(`${storeName}__customer`);

            socket.store = storeName;
            socket.username = username;
            socket.role = Logic.normalizeRole(data.role, 'waiter');

            socket.join(storeName);
            if (socket.role === 'admin') {
                socket.join(`${storeName}__admin`);
            } else if (socket.role === 'customer') {
                socket.join(`${storeName}__customer`);
            } else {
                socket.join(`${storeName}__staff`);
            }
            console.log(`[🚀 JOIN] Ο ${username} (Role: ${socket.role}) μπήκε στο κατάστημα: ${storeName}`); 

            const key = `${storeName}_${username}`;
            const wasRinging = activeUsers[key]?.isRinging || false;
            const existingToken = activeUsers[key]?.fcmToken;

            activeUsers[key] = {
                store: storeName, username, role: socket.role, socketId: socket.id,
                fcmToken: data.token || existingToken, 
                status: data.status || "online", lastSeen: Date.now(),
                isRinging: wasRinging, isNative: data.isNative 
            };

            if (storesData[storeName]) {
                if (!storesData[storeName].staffTokens) storesData[storeName].staffTokens = {};
                const existing = storesData[storeName].staffTokens[username];
                if (data.token || !existing) {
                    storesData[storeName].staffTokens[username] = { 
                        token: data.token || (existing ? existing.token : null), 
                        role: socket.role,
                        isNative: data.isNative 
                    };
                    Logic.saveStoreToFirebase(storeName, db, storesData);
                }
            }

            socket.emit('menu-update', storesData[storeName].menu || []);
            Logic.updateStoreClients(storeName, io, storesData, activeUsers, db);
            if (wasRinging) {
                socket.emit('ring-bell');
            }
          } catch (e) {
              console.error("❌ Join Store Error:", e);
          }
        });

        socket.on('check-table-status', (data) => {
            const store = getMyStore();
            if (!store || !data || !data.table) return;
            
            const safeTable = String(data.table).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const tableRegex = new RegExp(`\\[ΤΡ:\\s*${safeTable}(?:\\s+|\\]|\\|)`);
            const activeOrder = store.orders.find(o => {
                return o && typeof o.text === 'string' && tableRegex.test(o.text) && !o.text.includes('💳 PAID');
            });

            if (activeOrder) {
                socket.emit('table-status', { active: true, orderId: activeOrder.id, text: activeOrder.text });
            } else {
                socket.emit('table-status', { active: false });
            }
        });

        socket.on('update-token', (data) => {
            if (!socket.store || !data) return;
            const isObj = typeof data === 'object' && data !== null;
            const tokenValue = isObj ? data.token : (typeof data === 'string' ? data : null);
            if (!tokenValue) return;

            const requestedUsername = isObj ? (data.username || '').trim() : (socket.username || '').trim();
            const safeUsername = Logic.isAdminRole(socket.role)
                ? (requestedUsername || socket.username || '').trim()
                : (socket.username || requestedUsername || '').trim();
            if (!safeUsername) return;

            const key = `${socket.store}_${safeUsername}`;
            const socketNormalizedRole = Logic.normalizeRole(socket.role, 'waiter');
            let currentRole = socketNormalizedRole;
            let currentIsNative = isObj ? !!data.isNative : false;

            if (activeUsers[key]) {
                activeUsers[key].fcmToken = tokenValue;
                currentRole = Logic.normalizeRole(activeUsers[key].role, socketNormalizedRole);
                currentIsNative = activeUsers[key].isNative;
            }
            if (storesData[socket.store]) {
                if (!storesData[socket.store].staffTokens) {
                    storesData[socket.store].staffTokens = {};
                }
                const existing = storesData[socket.store].staffTokens[safeUsername];
                if (!activeUsers[key] && existing) {
                    currentRole = Logic.normalizeRole(existing.role, socketNormalizedRole);
                    currentIsNative = existing.isNative;
                }
                if (isObj && data.role) {
                    const requestedRole = Logic.normalizeRole(data.role, currentRole);
                    // Αποτροπή κλιμάκωσης ρόλου σε admin από non-admin socket
                    if (requestedRole !== 'admin' || Logic.isAdminRole(socket.role)) {
                        currentRole = requestedRole;
                    }
                }
                storesData[socket.store].staffTokens[safeUsername] = {
                    token: tokenValue,
                    role: currentRole,
                    isNative: currentIsNative
                };
                Logic.saveStoreToFirebase(socket.store, db, storesData);
            }
        });

        socket.on('save-menu', (data) => {
            const store = getMyStore();
            if (!store || !data) return;
            if (!Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'save-menu' from non-admin (${socket.username || socket.id}, role=${socket.role})`);
                return;
            }
            try {
                let newMenuData = [];
                let mode = 'permanent';
                if (Array.isArray(data)) {
                    newMenuData = data;
                } else if (data.menu) {
                    newMenuData = data.menu;
                    mode = data.mode || 'permanent';
                }
                store.menu = JSON.parse(JSON.stringify(newMenuData));
                if (mode === 'permanent') {
                    store.permanentMenu = JSON.parse(JSON.stringify(newMenuData));
                }
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            } catch (e) {
                console.error(e);
            }
        });

        socket.on('chat-message', (data) => {
            if (!socket.store || !data || !data.text) return;
            if (!Logic.isStaffRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'chat-message' from non-staff (${socket.username || socket.id}, role=${socket.role})`);
                return;
            }
            io.to(socket.store).emit('chat-message', { sender: socket.username, text: data.text });
        });

        socket.on('reset-wallet', (targetName) => {
            const store = getMyStore();
            if (!store) return;
            if (!Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'reset-wallet' from non-admin (${socket.username || socket.id}, role=${socket.role}) for store ${socket.store}`);
                return;
            }
            if (store.wallets) {
                if (targetName === 'ALL') {
                    store.wallets = {};
                } else if (store.wallets[targetName] !== undefined) {
                    delete store.wallets[targetName];
                }
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            }
        });

        socket.on('get-wallet-data', () => {
            const store = getMyStore();
            if (!store) return;
            if (!Logic.isStaffRole(socket.role)) {
                socket.emit('wallet-update', {});
                return;
            }
            socket.emit('wallet-update', store.wallets || {});
        });

        socket.on('save-expenses', async (data) => {
          try {
            const store = getMyStore();
            if (!store || !data || typeof data !== 'object') return;
            if (!Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'save-expenses' from non-admin (${socket.username || socket.id}, role=${socket.role}) for store ${socket.store}`);
                return;
            }
            const { day, monthKey } = Logic.getAthensDateParts();
            await Logic.ensureMonthStatsLoaded(socket.store, store, monthKey, db, { source: 'save-expenses' });
            if (!store.stats) store.stats = {};
            if (!store.stats[monthKey]) store.stats[monthKey] = { orders: 0, turnover: 0, days: {} };
            if (!store.stats[monthKey].days) store.stats[monthKey].days = {};
            if (!store.stats[monthKey].days[day]) store.stats[monthKey].days[day] = { orders: 0, turnover: 0 };
            store.stats[monthKey].days[day].expenses = { text: data.text, total: data.total, wages: data.wages, wagesList: data.wagesList || [] };
            Logic.dualWriteMonthlyStats(socket.store, monthKey, store.stats[monthKey], db);
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
          } catch (e) {
              console.error("❌ Save Expenses Error:", e);
          }
        });

        socket.on('get-stats', async () => {
            const store = getMyStore();
            if (!store || !Logic.isAdminRole(socket.role)) {
                socket.emit('stats-data', {});
                return;
            }
            try {
                const statsPayload = await Logic.readMonthlyStatsMap(socket.store, store, db, { source: 'get-stats' });
                socket.emit('stats-data', (statsPayload && typeof statsPayload === 'object') ? statsPayload : {});
            } catch (err) {
                console.warn(`⚠️ [DUAL-READ][get-stats] Fallback to legacy store.stats for store=${socket.store}:`, err && err.message ? err.message : err);
                socket.emit('stats-data', (store && store.stats && typeof store.stats === 'object') ? store.stats : {});
            }
        });

        socket.on('trigger-alarm', (data) => {
            if (!socket.store) return;
            if (!Logic.isStaffRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'trigger-alarm' from non-staff (${socket.username || socket.id}, role=${socket.role})`);
                return;
            }
            const tName = (typeof data === 'object' && data !== null) ? data.target : data;
            const source = (typeof data === 'object' && data !== null) ? data.source : "Admin";
            if (!tName) return;
            const key = `${socket.store}_${tName}`; 
            let t = activeUsers[key];
            
            if (!t) {
                const store = getMyStore();
                if (store && store.staffTokens && store.staffTokens[tName]) {
                    const tokenData = store.staffTokens[tName];
                    activeUsers[key] = {
                        store: socket.store, username: tName, role: Logic.normalizeRole(tokenData.role, 'waiter'), socketId: null,
                        fcmToken: tokenData.token, status: 'offline', lastSeen: Date.now(),
                        isRinging: false, isNative: tokenData.isNative
                    };
                    t = activeUsers[key];
                }
            }
            
            if (t) {
                t.isRinging = true;
                t.ringStartTime = Date.now();
                t.alarmReceived = false;
                t.alarmFailed = false;
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
                if (t.socketId) io.to(t.socketId).emit('ring-bell', { source: source, location: source });
            } 
            const store = getMyStore();
            if (store && store.staffTokens && store.staffTokens[tName]) {
                const tokenData = store.staffTokens[tName];
                Logic.sendPushNotification({ fcmToken: tokenData.token, role: Logic.normalizeRole(tokenData.role, 'waiter'), isNative: tokenData.isNative }, "📞 ΣΕ ΚΑΛΟΥΝ!", `Ο ${source} σε ζητάει!`, { type: "alarm", location: source, targetUser: tName, targetStore: socket.store }, YOUR_DOMAIN, admin, 10);
            } 
        });
        
        socket.on('alarm-received', () => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`;
            const t = activeUsers[key];
            if (t) {
                t.alarmReceived = true;
                t.alarmFailed = false;
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            }
        });

        socket.on('admin-stop-ringing', () => { 
            const store = getMyStore(); 
            if (!store || !Logic.isStaffRole(socket.role)) return;
            Object.values(activeUsers).filter(u => u.store === socket.store && Logic.isStaffRole(u.role)).forEach(u => {
                u.isRinging = false;
                u.alarmFailed = false;
                u.alarmReceived = false;
                if (u.socketId) {
                    io.to(u.socketId).emit('stop-bell');
                }
            });
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        });

        socket.on('alarm-accepted', (data) => {
            let userKey = null;
            if (data && data.store && data.username) {
                const normalizedDataStore = String(data.store).toLowerCase().trim();
                if (!socket.store || socket.store === normalizedDataStore) {
                    const directKey = `${normalizedDataStore}_${data.username}`;
                    if (activeUsers[directKey]) userKey = directKey;
                }
            }
            if (!userKey) {
                for (const [key, user] of Object.entries(activeUsers)) {
                    if (user.socketId === socket.id) {
                        userKey = key;
                        break;
                    }
                }
            }
            if (userKey) {
                const user = activeUsers[userKey];
                user.isRinging = false;
                user.alarmFailed = false;
                user.alarmReceived = false;
                io.to(user.store).emit('staff-accepted-alarm', { username: user.username });
                Logic.updateStoreClients(user.store, io, storesData, activeUsers, db);
            }
        });
        
        // ✅ NEW: Handler for the native mobile app's "coming" event
        socket.on('staff-coming', (data) => {
            let userKey = null;
            if (data && data.store && data.username) {
                const normalizedDataStore = String(data.store).toLowerCase().trim();
                if (!socket.store || socket.store === normalizedDataStore) {
                    const directKey = `${normalizedDataStore}_${data.username}`;
                    if (activeUsers[directKey]) userKey = directKey;
                }
            }
            if (!userKey) {
                for (const [key, user] of Object.entries(activeUsers)) {
                    if (user.socketId === socket.id) {
                        userKey = key;
                        break;
                    }
                }
            }
            if (userKey) {
                const user = activeUsers[userKey];
                user.isRinging = false;
                user.alarmFailed = false;
                user.alarmReceived = false;
                io.to(user.store).emit('staff-coming', { username: user.username }); // Emit the new event
                Logic.updateStoreClients(user.store, io, storesData, activeUsers, db);
            }
        });

        socket.on('manual-logout', (data) => { 
            if (!socket.store) return;
            const requestedTarget = data && data.targetUser ? String(data.targetUser).trim() : null;
            if (requestedTarget && requestedTarget !== socket.username && !Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked remote 'manual-logout' of '${requestedTarget}' by non-admin (${socket.username || socket.id}, role=${socket.role})`);
                return;
            }
            const tUser = requestedTarget || socket.username;
            if (!tUser) return;
            const tKey = `${socket.store}_${tUser}`; 
            const banKey = `${socket.store}_${tUser}`;
            tempBlacklist.add(banKey);
            setTimeout(() => tempBlacklist.delete(banKey), 15000);
            
            if (activeUsers[tKey]) {
                if (activeUsers[tKey].socketId) {
                    io.to(activeUsers[tKey].socketId).emit('force-logout');
                    const targetSocket = io.sockets.sockets.get(activeUsers[tKey].socketId);
                    if (targetSocket) {
                        setTimeout(() => targetSocket.disconnect(true), 1000);
                    }
                }
                delete activeUsers[tKey];
            }
            if (storesData[socket.store] && storesData[socket.store].staffTokens) { 
                const tokenData = storesData[socket.store].staffTokens[tUser];
                if (tokenData && tokenData.token) {
                    Logic.sendPushNotification( { fcmToken: tokenData.token, role: Logic.normalizeRole(tokenData.role, 'waiter'), isNative: tokenData.isNative }, "LOGOUT", "Αποσύνδεση από διαχειριστή", { type: "logout" }, YOUR_DOMAIN, admin );
                }
                delete storesData[socket.store].staffTokens[tUser];
                if (db) {
                    db.collection('stores').doc(socket.store).update({ [`staffTokens.${tUser}`]: admin.firestore.FieldValue.delete() }).catch(e => console.log("Firestore delete error (ignored):", e.message));
                }
                Logic.saveStoreToFirebase(socket.store, db, storesData); 
            }
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        });
        
        socket.on('client-closing', () => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`;
            if (activeUsers[key]) {
                console.log(`[🚪 TAB CLOSED] Ο ${socket.username} έκλεισε την καρτέλα.`);
                activeUsers[key].status = 'offline';
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            }
        });

        socket.on('disconnect', () => { 
            let user = null;
            const key = `${socket.store}_${socket.username}`;
            if (activeUsers[key] && activeUsers[key].socketId === socket.id) {
                user = activeUsers[key];
            } else {
                for (const k in activeUsers) {
                    if (activeUsers[k].socketId === socket.id) {
                        user = activeUsers[k];
                        break;
                    }
                }
            }
            if (user) {
                const prevStatus = user.status;
                // Αν έκλεισε σκόπιμα την καρτέλα, είναι ήδη offline. Αλλιώς, μπαίνει σε Αναμονή (Purple).
                if (user.status !== 'offline') {
                    user.status = 'sleeping';
                }
                console.log(`[🔌 DISCONNECT] Ο ${user.username} αποσυνδέθηκε! Status: ${prevStatus} -> ${user.status}`);
                Logic.updateStoreClients(user.store, io, storesData, activeUsers, db);
            } 
        });

        socket.on('heartbeat', (data) => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`; 
            
            // Αν το client στέλνει την κατάστασή του (online/background), την παίρνουμε. Αλλιώς υποθέτουμε online.
            const clientStatus = (data && data.status) ? data.status : 'online';

            if (!activeUsers[key]) {
                // BUG FIX: Ο server ξέχασε τον χρήστη αλλά το κινητό στέλνει ακόμα heartbeat!
                console.log(`[⚠️ GHOST RECOVERY] Ο ${socket.username} έστελνε heartbeat αλλά έλειπε από τη μνήμη! Επαναφορά σε: ${clientStatus.toUpperCase()}`);
                activeUsers[key] = {
                    store: socket.store, username: socket.username, role: Logic.normalizeRole(socket.role, 'waiter'), socketId: socket.id,
                    fcmToken: (storesData[socket.store]?.staffTokens?.[socket.username]?.token) || null,
                    status: clientStatus, lastSeen: Date.now(),
                    isRinging: false, isNative: false 
                };
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
                return;
            }
            
            // ✅ FIX: Ενημέρωση του Socket ID σε περίπτωση Zombie Socket
            if (activeUsers[key].socketId !== socket.id) {
                activeUsers[key].socketId = socket.id;
            }

            activeUsers[key].lastSeen = Date.now(); 
            if (activeUsers[key].status === 'offline' || activeUsers[key].status === 'sleeping') {
                console.log(`[🟢 ΕΠΑΝΑΦΟΡΑ] Ο ${socket.username} επανήλθε μέσω Heartbeat σε: ${clientStatus.toUpperCase()}`);
                activeUsers[key].status = clientStatus;
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            } else if (activeUsers[key].status !== clientStatus) {
                activeUsers[key].status = clientStatus;
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            }

            // ✅ NEW: Smart Heartbeat - Αν ο χρήστης πρέπει να χτυπάει, του ξαναστέλνουμε το σήμα!
            if (activeUsers[key].isRinging) {
                console.log(`[🔔 SMART HEARTBEAT] Ο ${socket.username} χτυπάει ακόμα! Επαναποστολή 'ring-bell'.`);
                socket.emit('ring-bell', { source: "ΣΥΣΤΗΜΑ", location: "ΕΠΑΝΑΦΟΡΑ" });
            }
        });
        
        socket.on('set-user-status', (status) => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`;
            if (activeUsers[key] && activeUsers[key].status !== status) {
                console.log(`[🔄 STATUS CHANGE] Ο ${socket.username} άλλαξε κατάσταση σε: ${status.toUpperCase()}`);
                activeUsers[key].status = status;
                activeUsers[key].lastSeen = Date.now(); // Ανανέωση χρόνου για να μην πέσει σε timeout
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            }
        });
    });
};