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

        // ✅ Cold-Start Queue: ουρά για update-token / set-user-status / set-duty-status που φτάνουν πριν ολοκληρωθεί το async join-store
        socket._joinInFlight = false;
        socket._pendingPostJoinEvents = [];
        const MAX_POST_JOIN_QUEUE = 20;
        const queuePostJoinEvent = (eventName, payload) => {
            if (!Array.isArray(socket._pendingPostJoinEvents)) socket._pendingPostJoinEvents = [];
            if (eventName === 'set-user-status' || eventName === 'set-duty-status') {
                socket._pendingPostJoinEvents = socket._pendingPostJoinEvents.filter(item => item.event !== eventName);
            } else if (eventName === 'update-token') {
                const tok = (payload && typeof payload === 'object') ? payload.token : payload;
                socket._pendingPostJoinEvents = socket._pendingPostJoinEvents.filter(item => {
                    if (item.event !== 'update-token') return true;
                    const existingTok = (item.payload && typeof item.payload === 'object') ? item.payload.token : item.payload;
                    return existingTok !== tok;
                });
            }
            if (socket._pendingPostJoinEvents.length >= MAX_POST_JOIN_QUEUE) {
                socket._pendingPostJoinEvents.shift();
            }
            socket._pendingPostJoinEvents.push({ event: eventName, payload, queuedAt: Date.now() });
            console.log(`⏳ [COLD-START QUEUE] Queued '${eventName}' until join-store completes (socket=${socket.id}, queueLen=${socket._pendingPostJoinEvents.length})`);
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

            const resolvedRole = Logic.normalizeRole(data.role, 'waiter');
            const isCustomer = resolvedRole === 'customer';
            const rawIncomingToken = (typeof data.token === 'string' && data.token.trim()) ? data.token.trim() : null;
            const incomingTokenInvalid = Boolean(!isCustomer && rawIncomingToken && Logic.isRecentlyInvalidatedToken(rawIncomingToken));
            const incomingToken = incomingTokenInvalid ? null : rawIncomingToken;
            const isNativeSocket = Logic.isNativeClientSocket(socket);
            const hasExplicitIsNative = typeof data.isNative === 'boolean';
            const deviceKey = !isCustomer
                ? Logic.resolveDeviceKey({
                    deviceId: data.deviceId,
                    token: incomingToken,
                    isNative: (hasExplicitIsNative ? data.isNative : false) || isNativeSocket,
                    isAndroid: Boolean(data.isAndroid) || isNativeSocket,
                    socket
                })
                : `cust:${socket.id}`;

            if (tempBlacklist.has(`${storeName}_${username}`) || (!isCustomer && tempBlacklist.has(`${storeName}_${username}::${deviceKey}`))) {
                socket.emit('force-logout');
                socket.disconnect(true);
                return;
            }

            socket._joinInFlight = true;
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
            socket.role = resolvedRole;
            socket.deviceKey = deviceKey;

            socket.join(storeName);
            if (socket.role === 'admin') {
                socket.join(`${storeName}__admin`);
            } else if (socket.role === 'customer') {
                socket.join(`${storeName}__customer`);
            } else {
                socket.join(`${storeName}__staff`);
            }
            console.log(`[🚀 JOIN] Ο ${username} (Role: ${socket.role}, Device: ${deviceKey}) μπήκε στο κατάστημα: ${storeName}`); 

            const store = storesData[storeName];
            const key = `${storeName}_${username}`;
            const now = Date.now();
            const prevUser = activeUsers[key];
            const wasRinging = Boolean(prevUser && prevUser.isRinging && (!prevUser.ringExpiresAt || now < prevUser.ringExpiresAt));
            const prevSession = (!isCustomer && prevUser && prevUser.sessions) ? prevUser.sessions[deviceKey] : null;
            const persistedDevice = (!isCustomer && store?.staffDevices?.[username]?.devices) ? store.staffDevices[username].devices[deviceKey] : null;
            const staffTokenEntry = !isCustomer ? store?.staffTokens?.[username] : null;
            const existingToken = prevSession?.fcmToken
                || persistedDevice?.token
                || (isCustomer ? prevUser?.fcmToken : null)
                || (!isCustomer && !prevUser ? staffTokenEntry?.token : null)
                || null;
            const resolvedStatus = (data && data.status)
                ? data.status
                : (prevSession && prevSession.status === 'background'
                    ? 'background'
                    : (prevUser && !prevSession && prevUser.status === 'background' ? 'background' : "online"));
            const effectiveCandidateToken = incomingToken || existingToken;
            const preservedNative = Boolean(
                isNativeSocket ||
                (prevSession && prevSession.isNative === true && (deviceKey.startsWith('dev:') || !incomingToken || !prevSession.fcmToken || prevSession.fcmToken === incomingToken)) ||
                (persistedDevice && persistedDevice.isNative === true && (deviceKey.startsWith('dev:') || !incomingToken || !persistedDevice.token || persistedDevice.token === incomingToken)) ||
                (!isCustomer && effectiveCandidateToken && Logic.findNativeFlagForToken(store, username, effectiveCandidateToken))
            );
            let resolvedIsNative;
            if (isCustomer) {
                resolvedIsNative = hasExplicitIsNative ? data.isNative : false;
            } else if (preservedNative || data.isNative === true) {
                resolvedIsNative = true;
            } else if (data.isNative === false) {
                resolvedIsNative = false;
            } else if (prevSession && typeof prevSession.isNative === 'boolean') {
                resolvedIsNative = prevSession.isNative;
            } else if (persistedDevice && typeof persistedDevice.isNative === 'boolean') {
                resolvedIsNative = persistedDevice.isNative;
            } else if (staffTokenEntry && typeof staffTokenEntry.isNative === 'boolean') {
                resolvedIsNative = staffTokenEntry.isNative;
            } else {
                resolvedIsNative = undefined;
            }
            const resolvedIsAndroid = (data.isAndroid !== undefined
                ? Boolean(data.isAndroid)
                : (prevSession?.isAndroid !== undefined ? prevSession.isAndroid : (persistedDevice?.isAndroid !== undefined ? persistedDevice.isAndroid : prevUser?.isAndroid)))
                || (resolvedIsNative === true);
            const resolvedPlatform = (resolvedIsNative === true && (!data.platform || data.platform === 'unknown' || data.platform === 'web-android' || data.platform === 'web-mobile'))
                ? 'native-android'
                : ((typeof data.platform === 'string' && data.platform.trim())
                    ? data.platform.trim()
                    : (resolvedIsNative === true ? 'native-android' : (resolvedIsAndroid ? 'web-mobile' : 'unknown')));
            const existingRingSource = wasRinging ? (prevUser?.ringSource || null) : null;
            const existingRingLocation = wasRinging ? (prevUser?.ringLocation || null) : null;
            const existingRingIsDirect = wasRinging ? Boolean(prevUser?.ringIsDirect) : false;
            const existingRingForce = wasRinging ? Boolean(prevUser?.ringForce) : false;
            const existingRingOrderId = wasRinging ? (prevUser?.ringOrderId || null) : null;

            if (isCustomer) {
                activeUsers[key] = {
                    store: storeName, username, role: socket.role, socketId: socket.id,
                    fcmToken: incomingToken || existingToken,
                    status: resolvedStatus, lastSeen: now,
                    isRinging: wasRinging, isNative: resolvedIsNative,
                    isAndroid: resolvedIsAndroid,
                    ringStartTime: wasRinging ? prevUser?.ringStartTime : undefined,
                    alarmReceived: wasRinging ? Boolean(prevUser?.alarmReceived) : false,
                    alarmFailed: wasRinging ? Boolean(prevUser?.alarmFailed) : false,
                    lastPushTime: wasRinging ? prevUser?.lastPushTime : undefined,
                    ringSource: existingRingSource,
                    ringLocation: existingRingLocation
                };
            } else {
                const resolvedToken = incomingToken || existingToken;
                if (resolvedToken) {
                    Logic.enforceGlobalTokenUniqueness({
                        token: resolvedToken,
                        storeName,
                        username,
                        deviceKey,
                        role: socket.role,
                        storesData,
                        activeUsers,
                        db,
                        admin,
                        io
                    });
                }

                const activeUser = Logic.upsertActiveUserSession(activeUsers, {
                    storeName,
                    username,
                    role: socket.role,
                    socket,
                    deviceKey,
                    fcmToken: resolvedToken,
                    status: resolvedStatus,
                    isNative: resolvedIsNative,
                    isAndroid: resolvedIsAndroid,
                    platform: resolvedPlatform,
                    store,
                    now
                });

                if (incomingTokenInvalid || !resolvedToken) {
                    socket.emit('token-refresh-required', {
                        reason: incomingTokenInvalid ? 'invalid_token' : 'missing_token',
                        invalidToken: incomingTokenInvalid ? rawIncomingToken : null
                    });
                }

                if (store) {
                    const upsertResult = Logic.upsertStaffDevice({
                        storeName,
                        store,
                        username,
                        deviceKey,
                        token: resolvedToken,
                        role: socket.role,
                        isNative: resolvedIsNative,
                        isAndroid: resolvedIsAndroid,
                        platform: resolvedPlatform,
                        now,
                        activeUser,
                        db,
                        admin
                    });

                    // Auto-resume από αυτόματο off_duty (auto_reset / stale) όταν ο χρήστης συνδέεται ενεργά online (συμβατό με Native APK!)
                    let dutyChanged = false;
                    const userRec = store.staffDevices && store.staffDevices[username];
                    if (
                        userRec &&
                        userRec.dutyStatus === 'off_duty' &&
                        userRec.dutyReason !== 'manual' &&
                        resolvedStatus === 'online'
                    ) {
                        userRec.dutyStatus = 'on_duty';
                        userRec.dutyReason = null;
                        userRec.dutyUpdatedAt = now;
                        userRec.shiftStartedAt = now;
                        activeUser.dutyStatus = 'on_duty';
                        activeUser.dutyReason = null;
                        activeUser.shiftStartedAt = now;
                        dutyChanged = true;
                        console.log(`☀️ [SHIFT HYGIENE] Auto-resumed '${username}' to on_duty on active join (${storeName})`);
                    }

                    if (upsertResult.changed || dutyChanged) {
                        Logic.saveStoreToFirebase(storeName, db, storesData);
                    }
                }
            }

            Logic.sendInitialStoreSnapshot(socket, storeName, storesData, activeUsers);
            if (!isCustomer) {
                const dutyState = Logic.evaluateUserDutyState(store, username, activeUsers[key], now);
                socket.emit('duty-status-update', {
                    status: dutyState.dutyStatus,
                    reason: dutyState.dutyReason,
                    updatedAt: now
                });
                Logic.broadcastStaffList(storeName, io, storesData, activeUsers);
            }
            if (wasRinging) {
                const dutyCheck = !isCustomer ? Logic.evaluateUserDutyState(store, username, activeUsers[key], now) : { canReceiveBroadcastPush: true, canReceiveDirectAlarm: true };
                const canDeliverRing = isCustomer || existingRingForce || (existingRingIsDirect ? dutyCheck.canReceiveDirectAlarm : dutyCheck.canReceiveBroadcastPush);
                if (canDeliverRing) {
                    const ringPayload = {
                        source: existingRingSource || "ΣΥΣΤΗΜΑ",
                        location: existingRingLocation || "ΕΠΑΝΑΦΟΡΑ"
                    };
                    if (existingRingOrderId) ringPayload.orderId = existingRingOrderId;
                    socket.emit('ring-bell', ringPayload);
                }
            }

            socket._joinInFlight = false;
            if (Array.isArray(socket._pendingPostJoinEvents) && socket._pendingPostJoinEvents.length > 0) {
                const queued = socket._pendingPostJoinEvents.splice(0, socket._pendingPostJoinEvents.length);
                console.log(`▶️ [COLD-START REPLAY] Replaying ${queued.length} queued event(s) after join-store for ${username} (${storeName})`);
                queued.forEach((item) => {
                    try {
                        if (item.event === 'update-token') handleUpdateToken(item.payload);
                        else if (item.event === 'set-user-status') handleSetUserStatus(item.payload);
                        else if (item.event === 'set-duty-status') handleSetDutyStatus(item.payload);
                    } catch (replayErr) {
                        console.error(`❌ [COLD-START REPLAY] Failed replaying '${item.event}':`, replayErr);
                    }
                });
            }
          } catch (e) {
              socket._joinInFlight = false;
              console.error("❌ Join Store Error:", e);
          } finally {
              socket._joinInFlight = false;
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

        const handleUpdateToken = (data) => {
            if (!socket.store || !data) return;
            const isObj = typeof data === 'object' && data !== null;
            const rawTokenValue = isObj ? data.token : (typeof data === 'string' ? data : null);
            const tokenValue = (typeof rawTokenValue === 'string' && rawTokenValue.trim()) ? rawTokenValue.trim() : null;
            if (!tokenValue) return;

            if (Logic.isRecentlyInvalidatedToken(tokenValue)) {
                socket.emit('token-refresh-required', { reason: 'invalid_token', invalidToken: tokenValue });
                return;
            }

            const requestedUsername = isObj ? (data.username || '').trim() : (socket.username || '').trim();
            const safeUsername = Logic.isAdminRole(socket.role)
                ? (requestedUsername || socket.username || '').trim()
                : (socket.username || requestedUsername || '').trim();
            if (!safeUsername) return;

            const key = `${socket.store}_${safeUsername}`;
            const socketNormalizedRole = Logic.normalizeRole(socket.role, 'waiter');
            let currentRole = socketNormalizedRole;
            const isNativeSocket = Logic.isNativeClientSocket(socket);
            const hasExplicitIsNative = isObj && typeof data.isNative === 'boolean';
            let currentIsNative = isNativeSocket ? true : (hasExplicitIsNative ? data.isNative : undefined);
            const hasExplicitIsAndroid = isObj && typeof data.isAndroid === 'boolean';
            let currentIsAndroid = (hasExplicitIsAndroid ? data.isAndroid : (currentIsNative === true)) || isNativeSocket;
            const incomingDeviceId = isObj ? data.deviceId : null;
            const incomingPlatform = (isObj && typeof data.platform === 'string' && data.platform.trim()) ? data.platform.trim() : 'unknown';
            const isSelfSocket = (safeUsername === socket.username);

            const store = storesData[socket.store];
            const deviceKey = Logic.resolveDeviceKey({
                deviceId: incomingDeviceId,
                token: tokenValue,
                isNative: currentIsNative === true,
                isAndroid: currentIsAndroid,
                socket: isSelfSocket ? socket : null
            });

            if (activeUsers[key]) {
                currentRole = Logic.normalizeRole(activeUsers[key].role, socketNormalizedRole);
                const existingSess = activeUsers[key].sessions && activeUsers[key].sessions[deviceKey];
                if (existingSess && existingSess.isNative === true && (deviceKey.startsWith('dev:') || !existingSess.fcmToken || existingSess.fcmToken === tokenValue)) {
                    currentIsNative = true;
                } else if (currentIsNative === undefined) {
                    if (existingSess && typeof existingSess.isNative === 'boolean') currentIsNative = existingSess.isNative;
                    else if (typeof activeUsers[key].isNative === 'boolean') currentIsNative = activeUsers[key].isNative;
                }
                if (!hasExplicitIsAndroid) {
                    currentIsAndroid = currentIsAndroid || (existingSess ? Boolean(existingSess.isAndroid) : Boolean(activeUsers[key].isAndroid || currentIsNative === true));
                }
            }

            if (store) {
                const existingLegacy = store.staffTokens && store.staffTokens[safeUsername];
                const existingRecord = store.staffDevices && store.staffDevices[safeUsername];
                const existingDev = existingRecord && existingRecord.devices && existingRecord.devices[deviceKey];
                if (!activeUsers[key] && (existingRecord || existingLegacy)) {
                    currentRole = Logic.normalizeRole((existingRecord && existingRecord.role) || (existingLegacy && existingLegacy.role), socketNormalizedRole);
                    if (currentIsNative === undefined) {
                        if (existingDev && typeof existingDev.isNative === 'boolean') currentIsNative = existingDev.isNative;
                        else if (existingLegacy && typeof existingLegacy.isNative === 'boolean') currentIsNative = existingLegacy.isNative;
                    }
                }
                // Προστασία isNative: true αν το ίδιο deviceKey ή το ίδιο token είναι ήδη καταχωρημένο ως native
                if (
                    (existingDev && existingDev.isNative === true && (deviceKey.startsWith('dev:') || !existingDev.token || existingDev.token === tokenValue)) ||
                    Logic.findNativeFlagForToken(store, safeUsername, tokenValue)
                ) {
                    currentIsNative = true;
                }
            }
            if (currentIsNative === true) {
                currentIsAndroid = true;
            }

            if (isObj && data.role) {
                const requestedRole = Logic.normalizeRole(data.role, currentRole);
                // Αποτροπή κλιμάκωσης ρόλου σε admin από non-admin socket
                if (requestedRole !== 'admin' || Logic.isAdminRole(socket.role)) {
                    currentRole = requestedRole;
                }
            }

            if (currentRole === 'customer') {
                if (activeUsers[key]) {
                    activeUsers[key].fcmToken = tokenValue;
                }
                return;
            }

            // 1. Καθολική μοναδικότητα fcmToken πριν την αποθήκευση
            Logic.enforceGlobalTokenUniqueness({
                token: tokenValue,
                storeName: socket.store,
                username: safeUsername,
                deviceKey,
                role: currentRole,
                storesData,
                activeUsers,
                db,
                admin,
                io
            });

            // 2. Ενημέρωση activeUsers session (με promotion από προσωρινό legacy key αν χρειαστεί)
            const now = Date.now();
            if (activeUsers[key]) {
                if (isSelfSocket) {
                    const prevSess = (activeUsers[key].sessions && socket.deviceKey) ? activeUsers[key].sessions[socket.deviceKey] : null;
                    Logic.upsertActiveUserSession(activeUsers, {
                        storeName: socket.store,
                        username: safeUsername,
                        role: currentRole,
                        socket,
                        deviceKey,
                        fcmToken: tokenValue,
                        status: (prevSess && prevSess.status) || activeUsers[key].status || 'online',
                        isNative: currentIsNative,
                        isAndroid: currentIsAndroid,
                        platform: incomingPlatform,
                        store,
                        now
                    });
                } else {
                    if (!activeUsers[key].sessions) activeUsers[key].sessions = {};
                    const targetSess = activeUsers[key].sessions[deviceKey];
                    if (targetSess) {
                        targetSess.fcmToken = tokenValue;
                        if (targetSess.isNative === true || currentIsNative === true) {
                            targetSess.isNative = true;
                        } else if (typeof currentIsNative === 'boolean') {
                            targetSess.isNative = currentIsNative;
                        }
                    }
                    activeUsers[key].fcmToken = tokenValue;
                    Logic.recomputeActiveUserAggregate(activeUsers[key]);
                }
            }

            // 3. Persistent dual-write σε staffDevices + staffTokens
            if (store) {
                const result = Logic.upsertStaffDevice({
                    storeName: socket.store,
                    store,
                    username: safeUsername,
                    deviceKey,
                    token: tokenValue,
                    role: currentRole,
                    isNative: currentIsNative,
                    isAndroid: Boolean(currentIsAndroid),
                    platform: incomingPlatform,
                    now,
                    activeUser: activeUsers[key] || null,
                    db,
                    admin
                });
                if (result.changed) {
                    Logic.saveStoreToFirebase(socket.store, db, storesData);
                }
            }
        };

        socket.on('update-token', (data) => {
            if (!data) return;
            if (!socket.store || socket._joinInFlight) {
                queuePostJoinEvent('update-token', data);
                return;
            }
            handleUpdateToken(data);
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
            const force = Boolean(typeof data === 'object' && data !== null && data.force);
            if (!tName) return;

            const store = getMyStore();
            const now = Date.now();
            const key = `${socket.store}_${tName}`; 
            let t = activeUsers[key];

            // Έλεγχος Shift Hygiene για manual off_duty (επιτρέπεται override με force: true)
            if (store && !force) {
                const dutyState = Logic.evaluateUserDutyState(store, tName, t, now);
                if (!dutyState.canReceiveDirectAlarm) {
                    console.log(`⏭️ [PUSH SKIP][trigger-alarm] store=${socket.store} target=${tName} reason=duty_blocked(${dutyState.dutyStatus}:${dutyState.dutyReason || 'manual'})`);
                    socket.emit('alarm-blocked-off-duty', {
                        target: tName,
                        dutyStatus: dutyState.dutyStatus,
                        dutyReason: dutyState.dutyReason
                    });
                    return;
                }
            }
            
            t = Logic.hydrateRingingStaffUser(activeUsers, {
                storeName: socket.store,
                store,
                username: tName,
                source,
                location: source,
                ringTitle: "📞 ΣΕ ΚΑΛΟΥΝ!",
                ringBody: `Ο ${source} σε ζητάει!`,
                orderId: null,
                isDirect: true,
                force,
                now
            });
            
            if (t) {
                Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                Logic.emitToUserSockets(io, t, 'ring-bell', { source: source, location: source });
            } 
            if (store) {
                const targets = Logic.getPushTargetsForUser(store, socket.store, tName, activeUsers, {
                    respectDeviceOnline: false,
                    respectDuty: !force,
                    isDirectCall: true,
                    force,
                    io,
                    now,
                    logContext: 'trigger-alarm'
                });
                if (targets.length > 0 && t) {
                    t.lastPushTime = now;
                    if (!t.deviceLastPushTime) t.deviceLastPushTime = {};
                    if (!t.deviceRetryCount) t.deviceRetryCount = {};
                }
                targets.forEach((pushTarget) => {
                    if (pushTarget.session) pushTarget.session.lastPushTime = now;
                    if (t && pushTarget.deviceKey) {
                        t.deviceLastPushTime[pushTarget.deviceKey] = now;
                        t.deviceRetryCount[pushTarget.deviceKey] = 0;
                    }
                    Logic.sendPushNotification(
                        {
                            fcmToken: pushTarget.fcmToken,
                            role: Logic.normalizeRole(pushTarget.role, 'waiter'),
                            isNative: pushTarget.isNative,
                            store: socket.store,
                            username: tName,
                            deviceKey: pushTarget.deviceKey
                        },
                        "📞 ΣΕ ΚΑΛΟΥΝ!",
                        `Ο ${source} σε ζητάει!`,
                        { type: "alarm", location: source, targetUser: tName, targetStore: socket.store, deviceKey: pushTarget.deviceKey },
                        YOUR_DOMAIN,
                        admin,
                        Logic.ALARM_PUSH_TTL_SECONDS,
                        { storeName: socket.store, username: tName, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                    );
                });
            } 
        });
        
        socket.on('alarm-received', () => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`;
            const t = activeUsers[key];
            if (t) {
                const sess = (socket.deviceKey && t.sessions) ? t.sessions[socket.deviceKey] : null;
                const isActivelyOnline = Boolean(!sess || sess.status === 'online');
                // Σημειώνουμε per-device foreground ACK ΜΟΝΟ αν η συσκευή είναι πραγματικά online —
                // σε background/sleeping/offline tab ΔΕΝ φιμώνουμε τα push retries/fallbacks!
                if (socket.deviceKey && isActivelyOnline) {
                    if (!t.deviceAlarmAcked || typeof t.deviceAlarmAcked !== 'object') {
                        t.deviceAlarmAcked = {};
                    }
                    t.deviceAlarmAcked[socket.deviceKey] = true;
                    if (sess) {
                        sess.alarmReceived = true;
                    }
                }
                if (!t.alarmReceived || t.alarmFailed) {
                    t.alarmReceived = true;
                    t.alarmFailed = false;
                    Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                }
            }
        });

        socket.on('admin-stop-ringing', () => { 
            const store = getMyStore(); 
            if (!store || !Logic.isStaffRole(socket.role)) return;
            Object.values(activeUsers).filter(u => u.store === socket.store && Logic.isStaffRole(u.role)).forEach(u => {
                Logic.clearUserRingingState(u);
                Logic.emitToUserSockets(io, u, 'stop-bell');
            });
            Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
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
                const found = Logic.findActiveUserBySocket(activeUsers, socket);
                if (found) userKey = found.key;
            }
            if (userKey) {
                const user = activeUsers[userKey];
                Logic.clearUserRingingState(user);
                // Σταματάει αμέσως τον ήχο και στις υπόλοιπες συσκευές του ίδιου χρήστη
                Logic.emitToUserSockets(io, user, 'stop-bell', undefined, socket.id);
                io.to(user.store).emit('staff-accepted-alarm', { username: user.username });
                Logic.broadcastStaffList(user.store, io, storesData, activeUsers);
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
                const found = Logic.findActiveUserBySocket(activeUsers, socket);
                if (found) userKey = found.key;
            }
            if (userKey) {
                const user = activeUsers[userKey];
                Logic.clearUserRingingState(user);
                Logic.emitToUserSockets(io, user, 'stop-bell', undefined, socket.id);
                io.to(user.store).emit('staff-coming', { username: user.username }); // Emit the new event
                Logic.broadcastStaffList(user.store, io, storesData, activeUsers);
            }
        });

        socket.on('manual-logout', (data) => { 
            if (!socket.store) return;
            const isObj = typeof data === 'object' && data !== null;
            const requestedTarget = isObj && data.targetUser ? String(data.targetUser).trim() : null;
            if (requestedTarget && requestedTarget !== socket.username && !Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked remote 'manual-logout' of '${requestedTarget}' by non-admin (${socket.username || socket.id}, role=${socket.role})`);
                return;
            }
            const tUser = requestedTarget || socket.username;
            if (!tUser) return;

            const isRemoteKick = Boolean(requestedTarget && requestedTarget !== socket.username);
            const forceAllDevices = isRemoteKick || Boolean(isObj && data.allDevices === true);
            const tKey = `${socket.store}_${tUser}`;
            const store = storesData[socket.store];

            // Περίπτωση Α: Self-logout από μία συσκευή ενώ υπάρχουν άλλες ενεργές/καταχωρημένες συσκευές του ίδιου χρήστη
            if (!forceAllDevices) {
                const incomingToken = (isObj && typeof data.token === 'string' && data.token.trim()) ? data.token.trim() : null;
                const targetDeviceKey = Logic.resolveDeviceKey({
                    deviceId: isObj ? data.deviceId : null,
                    token: incomingToken,
                    socket
                });

                const existingUser = activeUsers[tKey];
                const persistedDevices = (store && store.staffDevices && store.staffDevices[tUser] && store.staffDevices[tUser].devices)
                    ? Object.keys(store.staffDevices[tUser].devices)
                    : [];
                const activeSessionKeys = (existingUser && existingUser.sessions) ? Object.keys(existingUser.sessions) : [];
                const otherDeviceKeys = new Set([...persistedDevices, ...activeSessionKeys].filter(k => k !== targetDeviceKey));

                if (otherDeviceKeys.size > 0) {
                    const deviceBanKey = `${socket.store}_${tUser}::${targetDeviceKey}`;
                    tempBlacklist.add(deviceBanKey);
                    setTimeout(() => tempBlacklist.delete(deviceBanKey), 15000);

                    if (existingUser && existingUser.sessions && existingUser.sessions[targetDeviceKey]) {
                        const sess = existingUser.sessions[targetDeviceKey];
                        const sids = Array.isArray(sess.socketIds) ? [...sess.socketIds] : (sess.socketId ? [sess.socketId] : []);
                        sids.forEach((sid) => {
                            io.to(sid).emit('force-logout');
                            const ts = io.sockets.sockets.get(sid);
                            if (ts) setTimeout(() => ts.disconnect(true), 1000);
                        });
                        delete existingUser.sessions[targetDeviceKey];
                        if (Object.keys(existingUser.sessions).length === 0) {
                            delete activeUsers[tKey];
                        } else {
                            Logic.recomputeActiveUserAggregate(existingUser);
                        }
                    }

                    if (store) {
                        Logic.removeStaffDevice({
                            storeName: socket.store,
                            store,
                            username: tUser,
                            deviceKey: targetDeviceKey,
                            token: incomingToken,
                            db,
                            admin
                        });
                        Logic.saveStoreToFirebase(socket.store, db, storesData);
                    }
                    Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db, { staffOnly: true, persist: false });
                    console.log(`🚪 [MULTI-DEVICE LOGOUT] Logged out single device=${targetDeviceKey} for user=${tUser} (${otherDeviceKeys.size} other device(s) kept active)`);
                    return;
                }
            }

            // Περίπτωση Β: Remote kick από Admin ή self-logout της τελευταίας συσκευής (100% υφιστάμενη συμπεριφορά + καθαρισμός όλων των συσκευών)
            const banKey = `${socket.store}_${tUser}`;
            tempBlacklist.add(banKey);
            setTimeout(() => tempBlacklist.delete(banKey), 15000);
            
            if (activeUsers[tKey]) {
                const sids = Logic.getUserConnectedSocketIds(activeUsers[tKey]);
                sids.forEach((sid) => {
                    io.to(sid).emit('force-logout');
                    const targetSocket = io.sockets.sockets.get(sid);
                    if (targetSocket) {
                        setTimeout(() => targetSocket.disconnect(true), 1000);
                    }
                });
                delete activeUsers[tKey];
            }
            if (store) {
                // Συλλογή όλων των tokens από staffDevices + staffTokens για αποστολή logout push & global release
                const logoutTargets = Logic.getPushTargetsForUser(store, socket.store, tUser, null, {
                    respectDeviceOnline: false,
                    respectDuty: false
                });
                logoutTargets.forEach((lt) => {
                    if (lt.fcmToken) {
                        Logic.sendPushNotification(
                            { fcmToken: lt.fcmToken, role: Logic.normalizeRole(lt.role, 'waiter'), isNative: lt.isNative },
                            "LOGOUT",
                            "Αποσύνδεση από διαχειριστή",
                            { type: "logout" },
                            YOUR_DOMAIN,
                            admin
                        );
                        Logic.releaseGlobalTokenOwnership(lt.fcmToken, socket.store, tUser, db);
                    }
                });

                if (store.staffDevices && store.staffDevices[tUser]) {
                    delete store.staffDevices[tUser];
                    if (db) {
                        Logic.deleteStoreStaffDevicesUserFromFirestore(socket.store, tUser, db, admin);
                    }
                }
                if (store.staffTokens && store.staffTokens[tUser]) { 
                    delete store.staffTokens[tUser];
                    if (db) {
                        Logic.deleteStoreStaffTokenFromFirestore(socket.store, tUser, db, admin);
                    }
                }
                Logic.saveStoreToFirebase(socket.store, db, storesData); 
            }
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        });
        
        socket.on('client-closing', (data) => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`;
            const user = activeUsers[key];
            if (user) {
                console.log(`[🚪 TAB CLOSED] Ο ${socket.username} έκλεισε την καρτέλα.`);
                const devKey = (data && typeof data === 'object' && data.deviceId)
                    ? Logic.resolveDeviceKey({ deviceId: data.deviceId, socket })
                    : socket.deviceKey;
                if (user.sessions && devKey && user.sessions[devKey]) {
                    const sess = user.sessions[devKey];
                    if (Array.isArray(sess.socketIds)) {
                        sess.socketIds = sess.socketIds.filter(id => id !== socket.id);
                    }
                    if (!sess.socketIds || sess.socketIds.length === 0) {
                        sess.socketId = null;
                        sess.status = 'offline';
                    }
                    Logic.recomputeActiveUserAggregate(user);
                } else {
                    user.status = 'offline';
                }
                if (Logic.isStaffRole(user.role)) {
                    const store = storesData[socket.store];
                    if (store && devKey) {
                        Logic.persistStaffDeviceLastSeen(socket.store, store, socket.username, devKey, db, admin, { force: true });
                    }
                    Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                }
            }
        });

        socket.on('disconnect', () => {
            socket._pendingPostJoinEvents = [];
            socket._joinInFlight = false;
            const found = Logic.findActiveUserBySocket(activeUsers, socket);
            if (!found || !found.user) return;
            const { user, deviceKey } = found;
            const prevStatus = user.status;

            if (user.sessions && deviceKey && user.sessions[deviceKey]) {
                const sess = user.sessions[deviceKey];
                const prevSessStatus = sess.status;
                if (Array.isArray(sess.socketIds)) {
                    sess.socketIds = sess.socketIds.filter(id => id !== socket.id);
                }
                if (!sess.socketIds || sess.socketIds.length === 0) {
                    sess.socketId = null;
                    if (sess.status !== 'offline') {
                        sess.status = 'sleeping';
                    }
                } else {
                    sess.socketId = sess.socketIds[sess.socketIds.length - 1];
                }
                Logic.recomputeActiveUserAggregate(user);
                console.log(`[🔌 DISCONNECT] Ο ${user.username} (Device: ${deviceKey}) αποσυνδέθηκε! DeviceStatus: ${prevSessStatus} -> ${sess.status} | Aggregate: ${prevStatus} -> ${user.status}`);
            } else {
                // Αν έκλεισε σκόπιμα την καρτέλα, είναι ήδη offline. Αλλιώς, μπαίνει σε Αναμονή (Purple).
                if (user.status !== 'offline') {
                    user.status = 'sleeping';
                }
                console.log(`[🔌 DISCONNECT] Ο ${user.username} αποσυνδέθηκε! Status: ${prevStatus} -> ${user.status}`);
            }

            if (Logic.isStaffRole(user.role) && user.store) {
                const store = storesData[user.store];
                const resolvedDevKey = deviceKey || socket.deviceKey || null;
                if (store && resolvedDevKey) {
                    Logic.persistStaffDeviceLastSeen(user.store, store, user.username, resolvedDevKey, db, admin, { force: true });
                }
            }

            if (user.status !== prevStatus && Logic.isStaffRole(user.role)) {
                Logic.broadcastStaffList(user.store, io, storesData, activeUsers);
            }
        });

        socket.on('heartbeat', (data) => {
            if (!socket.store || !socket.username) return;
            const key = `${socket.store}_${socket.username}`; 
            const now = Date.now();
            const isObj = Boolean(data && typeof data === 'object');
            const hasExplicitStatus = Boolean(isObj && typeof data.status === 'string' && data.status);
            const isCustomer = Logic.normalizeRole(socket.role, 'waiter') === 'customer';
            const store = storesData[socket.store];
            const deviceKey = !isCustomer
                ? Logic.resolveDeviceKey({ deviceId: isObj ? data.deviceId : null, socket })
                : `cust:${socket.id}`;
            if (!isCustomer) socket.deviceKey = deviceKey;

            if (!activeUsers[key]) {
                // BUG FIX: Ο server ξέχασε τον χρήστη αλλά το κινητό στέλνει ακόμα heartbeat!
                const recoveredStatus = hasExplicitStatus ? data.status : 'online';
                const recoveredRole = Logic.normalizeRole(socket.role, 'waiter');
                const persistedDev = (!isCustomer && store?.staffDevices?.[socket.username]?.devices?.[deviceKey]) || null;
                const staffTokenEntry = (!isCustomer && store?.staffTokens?.[socket.username]) || null;
                console.log(`[⚠️ GHOST RECOVERY] Ο ${socket.username} έστελνε heartbeat αλλά έλειπε από τη μνήμη! Επαναφορά σε: ${recoveredStatus.toUpperCase()}`);
                if (isCustomer) {
                    activeUsers[key] = {
                        store: socket.store, username: socket.username, role: recoveredRole, socketId: socket.id,
                        fcmToken: null, status: recoveredStatus, lastSeen: now,
                        isRinging: false, isNative: false
                    };
                } else {
                    const isNativeSocket = Logic.isNativeClientSocket(socket);
                    const recoveredIsNative = isNativeSocket
                        ? true
                        : (typeof persistedDev?.isNative === 'boolean'
                            ? persistedDev.isNative
                            : (typeof staffTokenEntry?.isNative === 'boolean' ? staffTokenEntry.isNative : undefined));
                    const recoveredUser = Logic.upsertActiveUserSession(activeUsers, {
                        storeName: socket.store,
                        username: socket.username,
                        role: recoveredRole,
                        socket,
                        deviceKey,
                        fcmToken: persistedDev?.token || staffTokenEntry?.token || null,
                        status: recoveredStatus,
                        isNative: recoveredIsNative,
                        isAndroid: Boolean(persistedDev?.isAndroid || recoveredIsNative === true) || isNativeSocket,
                        platform: persistedDev?.platform || (isNativeSocket ? 'native-android' : 'unknown'),
                        store,
                        now
                    });
                    if (store && recoveredStatus === 'online' && store.staffDevices?.[socket.username]?.dutyStatus === 'off_duty' && store.staffDevices[socket.username].dutyReason !== 'manual') {
                        Logic.setUserDutyStatus({
                            storeName: socket.store,
                            store,
                            username: socket.username,
                            status: 'on_duty',
                            reason: null,
                            activeUsers,
                            db,
                            io,
                            storesData,
                            now
                        });
                    }
                    if (Logic.isStaffRole(recoveredUser.role)) {
                        Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                    }
                }
                return;
            }
            
            const user = activeUsers[key];
            const prevAggregateStatus = user.status;

            if (!isCustomer) {
                if (!user.sessions) user.sessions = {};
                let sess = user.sessions[deviceKey];
                const currentSessStatus = sess ? sess.status : user.status;
                const clientStatus = hasExplicitStatus
                    ? data.status
                    : (currentSessStatus === 'background' ? 'background' : 'online');

                if (!sess) {
                    const persistedDev = store?.staffDevices?.[socket.username]?.devices?.[deviceKey] || null;
                    const isNativeSocket = Logic.isNativeClientSocket(socket);
                    const recoveredIsNative = isNativeSocket
                        ? true
                        : (typeof persistedDev?.isNative === 'boolean' ? persistedDev.isNative : undefined);
                    Logic.upsertActiveUserSession(activeUsers, {
                        storeName: socket.store,
                        username: socket.username,
                        role: user.role,
                        socket,
                        deviceKey,
                        fcmToken: persistedDev?.token || null,
                        status: clientStatus,
                        isNative: recoveredIsNative,
                        isAndroid: Boolean(persistedDev?.isAndroid || recoveredIsNative === true) || isNativeSocket,
                        platform: persistedDev?.platform || (isNativeSocket ? 'native-android' : 'unknown'),
                        store,
                        now
                    });
                    sess = user.sessions[deviceKey];
                } else {
                    if (!Array.isArray(sess.socketIds)) sess.socketIds = [];
                    if (!sess.socketIds.includes(socket.id)) sess.socketIds.push(socket.id);
                    sess.socketId = socket.id;
                    sess.lastSeen = now;
                    if (currentSessStatus === 'offline' || currentSessStatus === 'sleeping') {
                        console.log(`[🟢 ΕΠΑΝΑΦΟΡΑ] Ο ${socket.username} (Device: ${deviceKey}) επανήλθε μέσω Heartbeat σε: ${clientStatus.toUpperCase()}`);
                    }
                    sess.status = clientStatus;
                    Logic.recomputeActiveUserAggregate(user);
                }

                // Ενημέρωση lastSeenAt στο persisted device (throttled Firestore persist ανά 20 λεπτά ώστε να μη χάνεται μετά από server restart)
                if (store) {
                    Logic.persistStaffDeviceLastSeen(socket.store, store, socket.username, deviceKey, db, admin, { force: false, now });
                }

                // Auto-resume από αυτόματο off_duty όταν επανέρχεται online
                if (
                    store &&
                    clientStatus === 'online' &&
                    store.staffDevices?.[socket.username]?.dutyStatus === 'off_duty' &&
                    store.staffDevices[socket.username].dutyReason !== 'manual'
                ) {
                    Logic.setUserDutyStatus({
                        storeName: socket.store,
                        store,
                        username: socket.username,
                        status: 'on_duty',
                        reason: null,
                        activeUsers,
                        db,
                        io,
                        storesData,
                        now
                    });
                }

                if (user.status !== prevAggregateStatus && Logic.isStaffRole(user.role)) {
                    Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                }
            } else {
                if (user.socketId !== socket.id) {
                    user.socketId = socket.id;
                }
                const currentStatus = user.status;
                const clientStatus = hasExplicitStatus
                    ? data.status
                    : (currentStatus === 'background' ? 'background' : 'online');
                user.lastSeen = now;
                if (currentStatus !== clientStatus) {
                    user.status = clientStatus;
                }
            }

            // ✅ NEW: Smart Heartbeat - Αν ο χρήστης πρέπει να χτυπάει (και επιτρέπεται από duty/direct/force), του ξαναστέλνουμε το σήμα διατηρώντας το αρχικό source/location!
            if (user.isRinging && (!user.ringExpiresAt || now < user.ringExpiresAt)) {
                const dutyCheck = (!isCustomer && store) ? Logic.evaluateUserDutyState(store, socket.username, user, now) : { canReceiveBroadcastPush: true, canReceiveDirectAlarm: true };
                const canDeliverRing = isCustomer || Boolean(user.ringForce) || (user.ringIsDirect ? dutyCheck.canReceiveDirectAlarm : dutyCheck.canReceiveBroadcastPush);
                if (canDeliverRing) {
                    const ringSource = user.ringSource || "ΣΥΣΤΗΜΑ";
                    const ringLocation = user.ringLocation || "ΕΠΑΝΑΦΟΡΑ";
                    const ringPayload = { source: ringSource, location: ringLocation };
                    if (user.ringOrderId) ringPayload.orderId = user.ringOrderId;
                    console.log(`[🔔 SMART HEARTBEAT] Ο ${socket.username} χτυπάει ακόμα! Επαναποστολή 'ring-bell'.`);
                    socket.emit('ring-bell', ringPayload);
                }
            }
        });
        
        const handleSetUserStatus = (payload) => {
            if (!socket.store || !socket.username) return;
            const isObj = typeof payload === 'object' && payload !== null;
            const status = isObj ? payload.status : payload;
            if (typeof status !== 'string' || !status) return;

            const key = `${socket.store}_${socket.username}`;
            const user = activeUsers[key];
            if (!user) return;

            const now = Date.now();
            const prevAggregate = user.status;
            const isCustomer = Logic.normalizeRole(user.role, 'waiter') === 'customer';
            const devKey = !isCustomer
                ? Logic.resolveDeviceKey({ deviceId: isObj ? payload.deviceId : null, socket })
                : null;

            if (!isCustomer && user.sessions && devKey && user.sessions[devKey]) {
                const sess = user.sessions[devKey];
                if (sess.status !== status) {
                    console.log(`[🔄 STATUS CHANGE] Ο ${socket.username} (Device: ${devKey}) άλλαξε κατάσταση σε: ${status.toUpperCase()}`);
                    sess.status = status;
                    sess.lastSeen = now;
                    Logic.recomputeActiveUserAggregate(user);
                } else {
                    sess.lastSeen = now;
                }
                if (user.status !== prevAggregate && Logic.isStaffRole(user.role)) {
                    Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                }
            } else if (user.status !== status) {
                console.log(`[🔄 STATUS CHANGE] Ο ${socket.username} άλλαξε κατάσταση σε: ${status.toUpperCase()}`);
                user.status = status;
                user.lastSeen = now; // Ανανέωση χρόνου για να μην πέσει σε timeout
                if (Logic.isStaffRole(user.role)) {
                    Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
                }
            }
        };

        socket.on('set-user-status', (payload) => {
            if (!payload) return;
            if (!socket.store || !socket.username || socket._joinInFlight) {
                queuePostJoinEvent('set-user-status', payload);
                return;
            }
            handleSetUserStatus(payload);
        });

        // ✅ Phase 4 (Shift Hygiene): Χειροκίνητη εναλλαγή Εντός / Εκτός Βάρδιας χωρίς logout
        const handleSetDutyStatus = (data) => {
            if (!socket.store || !socket.username || !data) return;
            const store = getMyStore();
            if (!store || !Logic.isStaffRole(socket.role)) return;

            const isObj = typeof data === 'object' && data !== null;
            const requestedStatus = isObj ? data.status : data;
            if (requestedStatus !== 'on_duty' && requestedStatus !== 'off_duty') return;

            const requestedTarget = (isObj && typeof data.targetUser === 'string' && data.targetUser.trim())
                ? data.targetUser.trim()
                : socket.username;
            if (requestedTarget !== socket.username && !Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'set-duty-status' for '${requestedTarget}' by non-admin (${socket.username})`);
                return;
            }

            Logic.setUserDutyStatus({
                storeName: socket.store,
                store,
                username: requestedTarget,
                status: requestedStatus,
                reason: requestedStatus === 'off_duty' ? 'manual' : null,
                activeUsers,
                db,
                io,
                storesData
            });
            console.log(`🌙 [SHIFT HYGIENE] User '${requestedTarget}' in store='${socket.store}' set to '${requestedStatus}' (by ${socket.username})`);
        };

        socket.on('set-duty-status', (data) => {
            if (!data) return;
            if (!socket.store || !socket.username || socket._joinInFlight) {
                queuePostJoinEvent('set-duty-status', data);
                return;
            }
            handleSetDutyStatus(data);
        });
    });
};