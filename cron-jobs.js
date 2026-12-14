const Logic = require('./logic');

module.exports = function(context) {
    const { io, storesData, activeUsers, db, transporter, YOUR_DOMAIN, admin } = context;

    // 1. ΗΜΕΡΗΣΙΟ RESET & ΥΠΕΝΘΥΜΙΣΕΙΣ ΚΡΑΤΗΣΕΩΝ (Κάθε 1 λεπτό)
    setInterval(() => { 
        try { 
            const nowInGreece = new Date().toLocaleTimeString('el-GR', { timeZone: 'Europe/Athens', hour: '2-digit', minute: '2-digit', hour12: false }); 
            Object.keys(storesData).forEach(storeName => { 
                const store = storesData[storeName]; 
                let storeNeedsSave = false;
                let staffListChanged = false;
                
                // --- A. Daily Reset & Emails ---
                if (store.settings.resetTime && nowInGreece === store.settings.resetTime) { 
                    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
                    if (store.lastResetDate !== today) {
                        store.lastResetDate = today;
                        if (store.permanentMenu) {
                            store.menu = JSON.parse(JSON.stringify(store.permanentMenu));
                            io.to(storeName).emit('menu-update', store.menu); 
                            console.log(`🔄 Menu reset for ${storeName}`);
                        }
                        Logic.sendDailyReport(store, transporter, { storeName, db }).catch(err => {
                            console.error(`❌ Daily Report Error (${storeName}):`, err && err.message ? err.message : err);
                        });
                        // ✅ Phase 4 (Shift Hygiene): Αυτόματη λήξη βάρδιας για offline/sleeping non-admin staff στο ημερήσιο reset (χωρίς διαγραφή tokens)
                        const resetShiftRes = Logic.applyDailyResetShiftHygiene(storeName, store, activeUsers, io);
                        if (resetShiftRes && resetShiftRes.updatedUsers && resetShiftRes.updatedUsers.length > 0) {
                            staffListChanged = true;
                        }
                        storeNeedsSave = true;
                    }
                } 
                
                // --- B. Reservation Notifications ---
                if (store.reservations) {
                    const now = Date.now();
                    store.reservations.forEach(r => {
                        const rTime = new Date(`${r.date}T${r.time}`).getTime();
                        
                        if (rTime > now && rTime - now <= 10800000 && !r.notifiedCustomer3h && r.customerToken) {
                            r.notifiedCustomer3h = true;
                            Logic.sendPushNotification(
                                { fcmToken: r.customerToken, role: 'customer', store: storeName },
                                "ΥΠΕΝΘΥΜΙΣΗ ΚΡΑΤΗΣΗΣ 📅",
                                `Έχετε κράτηση σε 3 ώρες (${r.time})!`,
                                { type: "info" },
                                YOUR_DOMAIN,
                                admin,
                                3600,
                                { storeName, storesData, activeUsers, db }
                            );
                            storeNeedsSave = true;
                        }

                        if (r.status !== 'completed' && rTime > now && rTime - now <= 3600000 && !r.notified) {
                            r.notified = true;
                            const title = "ΥΠΕΝΘΥΜΙΣΗ ΚΡΑΤΗΣΗΣ ⏰";
                            const body = `Σε 1 ώρα:\n${r.name} (${r.pax} άτ.)`;

                            Object.values(activeUsers).filter(u => u.store === storeName && u.role === 'admin').forEach(u => {
                                const duty = Logic.evaluateUserDutyState(store, u.username, u, now);
                                if (!duty.canReceiveBroadcastPush) return;
                                Logic.hydrateRingingStaffUser(activeUsers, {
                                    storeName,
                                    store,
                                    username: u.username,
                                    role: 'admin',
                                    source: "ΚΡΑΤΗΣΗ",
                                    location: "Σε 1 ώρα",
                                    ringTitle: title,
                                    ringBody: body,
                                    isDirect: false,
                                    force: false,
                                    now
                                });
                                staffListChanged = true;
                                Logic.emitToUserSockets(io, u, 'ring-bell', { source: "ΚΡΑΤΗΣΗ", location: "Σε 1 ώρα" });
                            });

                            const storeStaffUsers = Logic.getStoreStaffUsernames(store);
                            storeStaffUsers.forEach((uRole, username) => {
                                if (uRole === 'admin') {
                                    const targets = Logic.getPushTargetsForUser(store, storeName, username, activeUsers, {
                                        respectDeviceOnline: true,
                                        respectDuty: true,
                                        io,
                                        now,
                                        logContext: 'cron:reservation-1h:admin'
                                    });
                                    if (targets.length === 0) return;
                                    const key = `${storeName}_${username}`;
                                    if (!activeUsers[key] || !activeUsers[key].isRinging) {
                                        const hydrated = Logic.hydrateRingingStaffUser(activeUsers, {
                                            storeName,
                                            store,
                                            username,
                                            role: 'admin',
                                            targets,
                                            source: "ΚΡΑΤΗΣΗ",
                                            location: "Σε 1 ώρα",
                                            ringTitle: title,
                                            ringBody: body,
                                            isDirect: false,
                                            force: false,
                                            now
                                        });
                                        if (hydrated) staffListChanged = true;
                                    }
                                    if (activeUsers[key]) {
                                        activeUsers[key].lastPushTime = now;
                                        if (!activeUsers[key].deviceLastPushTime) activeUsers[key].deviceLastPushTime = {};
                                        if (!activeUsers[key].deviceRetryCount) activeUsers[key].deviceRetryCount = {};
                                    }
                                    targets.forEach((pushTarget) => {
                                        if (pushTarget.session) pushTarget.session.lastPushTime = now;
                                        if (activeUsers[key] && pushTarget.deviceKey) {
                                            activeUsers[key].deviceLastPushTime[pushTarget.deviceKey] = now;
                                            activeUsers[key].deviceRetryCount[pushTarget.deviceKey] = 0;
                                        }
                                        Logic.sendPushNotification(
                                            {
                                                fcmToken: pushTarget.fcmToken,
                                                role: pushTarget.role || 'admin',
                                                isNative: pushTarget.isNative,
                                                store: storeName,
                                                username,
                                                deviceKey: pushTarget.deviceKey
                                            },
                                            title,
                                            body,
                                            { type: "alarm", location: "Σε 1 ώρα", targetUser: username, targetStore: storeName, deviceKey: pushTarget.deviceKey },
                                            YOUR_DOMAIN,
                                            admin,
                                            Logic.ALARM_PUSH_TTL_SECONDS,
                                            { storeName, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                                        );
                                    });
                                }
                            });

                            if (r.status === 'confirmed') {
                                Object.values(activeUsers).filter(u => u.store === storeName && u.role === 'waiter').forEach(u => {
                                    const duty = Logic.evaluateUserDutyState(store, u.username, u, now);
                                    if (!duty.canReceiveBroadcastPush) return;
                                    Logic.hydrateRingingStaffUser(activeUsers, {
                                        storeName,
                                        store,
                                        username: u.username,
                                        role: 'waiter',
                                        source: "ΚΡΑΤΗΣΗ",
                                        location: "Σε 1 ώρα",
                                        ringTitle: title,
                                        ringBody: body,
                                        isDirect: false,
                                        force: false,
                                        now
                                    });
                                    staffListChanged = true;
                                    Logic.emitToUserSockets(io, u, 'ring-bell', { source: "ΚΡΑΤΗΣΗ", location: "Σε 1 ώρα" });
                                });
                                storeStaffUsers.forEach((uRole, username) => {
                                    if (uRole === 'waiter') {
                                        const targets = Logic.getPushTargetsForUser(store, storeName, username, activeUsers, {
                                            respectDeviceOnline: true,
                                            respectDuty: true,
                                            io,
                                            now,
                                            logContext: 'cron:reservation-1h:waiter'
                                        });
                                        if (targets.length === 0) return;
                                        const key = `${storeName}_${username}`;
                                        if (!activeUsers[key] || !activeUsers[key].isRinging) {
                                            const hydrated = Logic.hydrateRingingStaffUser(activeUsers, {
                                                storeName,
                                                store,
                                                username,
                                                role: 'waiter',
                                                targets,
                                                source: "ΚΡΑΤΗΣΗ",
                                                location: "Σε 1 ώρα",
                                                ringTitle: title,
                                                ringBody: body,
                                                isDirect: false,
                                                force: false,
                                                now
                                            });
                                            if (hydrated) staffListChanged = true;
                                        }
                                        if (activeUsers[key]) {
                                            activeUsers[key].lastPushTime = now;
                                            if (!activeUsers[key].deviceLastPushTime) activeUsers[key].deviceLastPushTime = {};
                                            if (!activeUsers[key].deviceRetryCount) activeUsers[key].deviceRetryCount = {};
                                        }
                                        targets.forEach((pushTarget) => {
                                            if (pushTarget.session) pushTarget.session.lastPushTime = now;
                                            if (activeUsers[key] && pushTarget.deviceKey) {
                                                activeUsers[key].deviceLastPushTime[pushTarget.deviceKey] = now;
                                                activeUsers[key].deviceRetryCount[pushTarget.deviceKey] = 0;
                                            }
                                            Logic.sendPushNotification(
                                                {
                                                    fcmToken: pushTarget.fcmToken,
                                                    role: pushTarget.role || 'waiter',
                                                    isNative: pushTarget.isNative,
                                                    store: storeName,
                                                    username,
                                                    deviceKey: pushTarget.deviceKey
                                                },
                                                title,
                                                body,
                                                { type: "alarm", location: "Σε 1 ώρα", targetUser: username, targetStore: storeName, deviceKey: pushTarget.deviceKey },
                                                YOUR_DOMAIN,
                                                admin,
                                                Logic.ALARM_PUSH_TTL_SECONDS,
                                                { storeName, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                                            );
                                        });
                                    }
                                });
                            }
                            storeNeedsSave = true;
                        }
                    });
                }

                if (storeNeedsSave) {
                    Logic.saveStoreToFirebase(storeName, db, storesData);
                }
                if (staffListChanged) {
                    Logic.broadcastStaffList(storeName, io, storesData, activeUsers);
                }
            }); 
        } catch (e) { console.error("Cron Error (Daily Check):", e); } 
    }, 60000); 

    // 2. ΔΙΑΓΡΑΦΗ ΑΝΕΝΕΡΓΩΝ ΧΡΗΣΤΩΝ / SESSIONS & STALE SHIFT CHECK (Κάθε 1 λεπτό)
    setInterval(() => {
        const now = Date.now();
        const affectedStores = new Set();
        for (const key in activeUsers) {
            const user = activeUsers[key];
            if (!user) continue;
            const hasActiveRecentCall = Boolean(
                user.isRinging &&
                user.ringStartTime &&
                (user.ringExpiresAt ? now < user.ringExpiresAt : (now - user.ringStartTime) < Logic.ALARM_MAX_RING_WINDOW_MS)
            );
            if (user.sessions && typeof user.sessions === 'object') {
                let sessionsChanged = false;
                for (const sKey of Object.keys(user.sessions)) {
                    const sess = user.sessions[sKey];
                    if (sess && (now - (Number(sess.lastSeen) || 0)) > 3600000) {
                        delete user.sessions[sKey];
                        sessionsChanged = true;
                    }
                }
                if (sessionsChanged) {
                    if (Object.keys(user.sessions).length === 0) {
                        if (!hasActiveRecentCall) {
                            const store = user.store;
                            const wasStaff = Logic.isStaffRole(user.role);
                            delete activeUsers[key];
                            if (wasStaff && store) affectedStores.add(store);
                            continue;
                        } else {
                            Logic.recomputeActiveUserAggregate(user);
                        }
                    } else {
                        Logic.recomputeActiveUserAggregate(user);
                        if (Logic.isStaffRole(user.role) && user.store) affectedStores.add(user.store);
                    }
                }
            }
            if (!hasActiveRecentCall && (now - user.lastSeen > 3600000)) {
                const store = user.store;
                const wasStaff = Logic.isStaffRole(user.role);
                delete activeUsers[key];
                if (wasStaff && store) {
                    affectedStores.add(store);
                }
            }
        }

        // Stale shift hygiene sweep (in-memory check για non-admin staff που ξεχάστηκαν εκτός βάρδιας > staleShiftHours)
        Object.keys(storesData).forEach((storeName) => {
            const store = storesData[storeName];
            if (!store || !store.staffDevices) return;
            let storeStaleChanged = false;
            Object.entries(store.staffDevices).forEach(([username, record]) => {
                if (!record || record.dutyStatus === 'off_duty') return;
                const activeUser = activeUsers[`${storeName}_${username}`] || null;
                const prevStatus = record.dutyStatus;
                const evaluated = Logic.evaluateUserDutyState(store, username, activeUser, now);
                if (prevStatus !== 'off_duty' && evaluated.dutyStatus === 'off_duty' && evaluated.dutyReason === 'stale') {
                    storeStaleChanged = true;
                    affectedStores.add(storeName);
                }
            });
            if (storeStaleChanged) {
                Logic.saveStoreToFirebase(storeName, db, storesData);
            }
        });

        affectedStores.forEach(storeName => {
            Logic.broadcastStaffList(storeName, io, storesData, activeUsers);
        });
    }, 60000);

    // 3. PUSH NOTIFICATION LOOP (BOUNDED PROGRESSIVE BACKOFF PER-DEVICE - Κάθε 1 δευτερόλεπτο)
    setInterval(() => { 
        const now = Date.now(); 
        const retrySchedule = Logic.ALARM_RETRY_SCHEDULE_MS || [15000, 15000, 30000, 30000, 60000, 60000];
        const maxRetries = retrySchedule.length;
        const maxRingWindowMs = Logic.ALARM_MAX_RING_WINDOW_MS || 300000;
        const affectedStores = new Set();

        for (const key in activeUsers) { 
            const user = activeUsers[key]; 
            if (!user || !user.isRinging) continue;

            // Καθαρός τερματισμός του isRinging μόλις λήξει το max retry window (~5 λεπτά)
            const ringExpiresAt = user.ringExpiresAt || (user.ringStartTime ? user.ringStartTime + maxRingWindowMs : 0);
            if (ringExpiresAt && now >= ringExpiresAt) {
                console.log(`[⏱️ ALARM EXPIRED] Λήξη παραθύρου ειδοποίησης για ${user.username} (${user.store || 'unknown'}).`);
                Logic.clearUserRingingState(user);
                Logic.emitToUserSockets(io, user, 'stop-bell');
                if (user.store && Logic.isStaffRole(user.role)) {
                    affectedStores.add(user.store);
                }
                continue;
            }

            const store = user.store ? storesData[user.store] : null;
            const buildRetryContent = () => {
                const uniqueId = Math.floor(Math.random() * 10000);
                const bells = "🔔".repeat((Math.floor(now / 1000) % 3) + 1);
                const isDriverDelivery = user.role === 'driver' && Boolean(user.ringOrderId);
                const defaultTitle = user.role === 'admin'
                    ? "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕"
                    : (isDriverDelivery ? "🛵 ΝΕΑ ΔΙΑΝΟΜΗ!" : "📞 ΣΕ ΚΑΛΟΥΝ!");
                const resolvedBaseTitle = (user.ringTitle && String(user.ringTitle).trim())
                    || (user.ringSource && String(user.ringSource).trim())
                    || defaultTitle;
                const defaultBody = user.role === 'admin'
                    ? "Πατήστε για προβολή"
                    : (isDriverDelivery ? "Έτοιμη παραγγελία για διανομή!" : "ΑΠΑΝΤΗΣΕ ΤΩΡΑ!");
                const rawRingLoc = (user.ringLocation && String(user.ringLocation).trim()) ? String(user.ringLocation).trim() : null;
                const resolvedBaseBody = (user.ringBody && String(user.ringBody).trim())
                    || (rawRingLoc && rawRingLoc !== resolvedBaseTitle ? rawRingLoc : null)
                    || defaultBody;
                return {
                    title: `${resolvedBaseTitle} #${uniqueId}`,
                    body: `${resolvedBaseBody} ${bells} [${uniqueId}]`
                };
            };

            if (store && Logic.isStaffRole(user.role)) {
                // Per-device ACK fallback: μετά από 5s, ενεργοποιούμε Push fallback για online συσκευές που ΔΕΝ έχουν στείλει foreground alarm-received
                const pastFallbackGrace = Boolean(
                    user.ringStartTime &&
                    (now - user.ringStartTime >= 5000)
                );
                const targets = Logic.getPushTargetsForUser(store, user.store, user.username, activeUsers, {
                    respectDeviceOnline: true,
                    allowUnackedOnlineDevices: pastFallbackGrace,
                    respectDuty: !user.ringForce,
                    isDirectCall: Boolean(user.ringIsDirect),
                    force: Boolean(user.ringForce),
                    io,
                    now
                });
                if (targets.length === 0) continue;
                if (!user.deviceLastPushTime) user.deviceLastPushTime = {};
                if (!user.deviceRetryCount) user.deviceRetryCount = {};
                if (!user.deviceFallbackLogged) user.deviceFallbackLogged = {};
                if (!user.deviceMaxRetriesLogged) user.deviceMaxRetriesLogged = {};

                targets.forEach((pushTarget) => {
                    const devKey = pushTarget.deviceKey || 'default';
                    const retryCount = Number(user.deviceRetryCount[devKey]) || 0;
                    if (retryCount >= maxRetries) {
                        if (!user.deviceMaxRetriesLogged[devKey]) {
                            user.deviceMaxRetriesLogged[devKey] = true;
                            console.log(`🛑 [PUSH RETRIES EXHAUSTED] store=${user.store} user=${user.username} device=${devKey} retries=${maxRetries}`);
                        }
                        return;
                    }

                    const lastDevicePush = (pushTarget.session && pushTarget.session.lastPushTime)
                        || user.deviceLastPushTime[devKey]
                        || 0;
                    const requiredInterval = retrySchedule[retryCount];

                    if (!lastDevicePush || (now - lastDevicePush >= requiredInterval)) {
                        if (!lastDevicePush && pastFallbackGrace && pushTarget.session && pushTarget.session.status === 'online' && !user.deviceFallbackLogged[devKey]) {
                            user.deviceFallbackLogged[devKey] = true;
                            console.log(`🔁 [PUSH FALLBACK] store=${user.store} user=${user.username} device=${devKey} reason=unacked_online_after_5s_grace`);
                        }
                        if (pushTarget.session) pushTarget.session.lastPushTime = now;
                        user.deviceLastPushTime[devKey] = now;
                        user.deviceRetryCount[devKey] = retryCount + 1;
                        user.lastPushTime = now;

                        const { title, body } = buildRetryContent();
                        const pushData = {
                            type: "alarm",
                            targetUser: user.username,
                            targetStore: user.store,
                            deviceKey: pushTarget.deviceKey
                        };
                        if (user.ringOrderId) pushData.orderId = user.ringOrderId;
                        if (user.ringLocation) pushData.location = user.ringLocation;
                        Logic.sendPushNotification(
                            {
                                fcmToken: pushTarget.fcmToken,
                                role: pushTarget.role || user.role,
                                isNative: pushTarget.isNative,
                                store: user.store,
                                username: user.username,
                                deviceKey: pushTarget.deviceKey
                            },
                            title,
                            body,
                            pushData,
                            YOUR_DOMAIN,
                            admin,
                            Logic.ALARM_PUSH_TTL_SECONDS,
                            { storeName: user.store, username: user.username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                        );
                    }
                });
            } else if (user.fcmToken) {
                if (user.status === 'online') continue;
                const retryCount = Number(user.retryCount) || 0;
                if (retryCount >= maxRetries) continue;
                const requiredInterval = retrySchedule[retryCount];
                if (!user.lastPushTime || (now - user.lastPushTime >= requiredInterval)) {
                    user.lastPushTime = now;
                    user.retryCount = retryCount + 1;
                    const { title, body } = buildRetryContent();
                    Logic.sendPushNotification(
                        user,
                        title,
                        body,
                        { type: "alarm", targetUser: user.username, targetStore: user.store },
                        YOUR_DOMAIN,
                        admin,
                        Logic.ALARM_PUSH_TTL_SECONDS,
                        { storeName: user.store, username: user.username, storesData, activeUsers, db, io }
                    ); 
                }
            }
        }

        affectedStores.forEach(storeName => {
            Logic.broadcastStaffList(storeName, io, storesData, activeUsers);
        });
    }, 1000);

    // 4. HEARTBEAT CHECK (PER-DEVICE - Κάθε 10 δευτερόλεπτα)
    setInterval(() => {
        const now = Date.now();
        const affectedStores = new Set();
        for (const key in activeUsers) {
            const user = activeUsers[key];
            if (!user) continue;

            if (user.sessions && typeof user.sessions === 'object' && Object.keys(user.sessions).length > 0) {
                const prevAggregateStatus = user.status;
                let anySessionChanged = false;

                for (const [sKey, sess] of Object.entries(user.sessions)) {
                    if (!sess) continue;
                    const timeSinceLastSeen = now - (Number(sess.lastSeen) || 0);
                    if (sess.status !== 'offline' && timeSinceLastSeen > 300000) {
                        console.log(`[🔴 TIMEOUT] Ο ${user.username} (Device: ${sKey}) αγνοείται για 5 λεπτά! Τον κάνω OFFLINE.`);
                        sess.status = 'offline';
                        anySessionChanged = true;
                    } else if (sess.status !== 'offline' && sess.status !== 'sleeping' && timeSinceLastSeen > 60000) {
                        console.log(`[🟣 TIMEOUT] Ο ${user.username} (Device: ${sKey}) δεν έστειλε σήμα για 60s. Τον βάζω σε ΑΝΑΜΟΝΗ (Sleeping).`);
                        sess.status = 'sleeping';
                        anySessionChanged = true;
                    }
                }

                if (anySessionChanged) {
                    Logic.recomputeActiveUserAggregate(user);
                    if (user.status !== prevAggregateStatus && user.store && Logic.isStaffRole(user.role)) {
                        affectedStores.add(user.store);
                    }
                }
            } else {
                const timeSinceLastSeen = now - user.lastSeen;
                if (user.status !== 'offline' && timeSinceLastSeen > 300000) {
                    console.log(`[🔴 TIMEOUT] Ο ${user.username} αγνοείται για 5 λεπτά! Τον κάνω OFFLINE.`);
                    user.status = 'offline';
                    if (user.store && Logic.isStaffRole(user.role)) {
                        affectedStores.add(user.store);
                    }
                } else if (user.status !== 'offline' && user.status !== 'sleeping' && timeSinceLastSeen > 60000) {
                    console.log(`[🟣 TIMEOUT] Ο ${user.username} δεν έστειλε σήμα για 60s. Τον βάζω σε ΑΝΑΜΟΝΗ (Sleeping).`);
                    user.status = 'sleeping';
                    if (user.store && Logic.isStaffRole(user.role)) {
                        affectedStores.add(user.store);
                    }
                }
            }
        }
        affectedStores.forEach(storeName => {
            Logic.broadcastStaffList(storeName, io, storesData, activeUsers);
        });
    }, 10000);

    // 5. FAILED ALARM CHECK (Κάθε 10 δευτερόλεπτα)
    setInterval(() => {
        const now = Date.now();
        const affectedStores = new Set();
        for (const key in activeUsers) {
            const user = activeUsers[key];
            if (user.isRinging && !user.alarmReceived && user.ringStartTime && (now - user.ringStartTime > 60000)) {
                if (!user.alarmFailed) {
                    console.log(`[⚠️ ALARM FAILED] Ο χρήστης ${user.username} δεν έλαβε την κλήση μετά από 60 δευτερόλεπτα.`);
                    user.alarmFailed = true;
                    if (user.store) {
                        affectedStores.add(user.store);
                    }
                }
            }
        }
        affectedStores.forEach(storeName => {
            Logic.broadcastStaffList(storeName, io, storesData, activeUsers);
        });
    }, 10000);
};