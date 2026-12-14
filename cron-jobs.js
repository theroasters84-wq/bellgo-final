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
                                u.isRinging = true;
                                u.ringStartTime = now;
                                u.alarmReceived = false;
                                u.alarmFailed = false;
                                u.ringSource = "ΚΡΑΤΗΣΗ";
                                u.ringLocation = "Σε 1 ώρα";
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
                                        now
                                    });
                                    if (targets.length === 0) return;
                                    const key = `${storeName}_${username}`;
                                    if (activeUsers[key]) {
                                        activeUsers[key].lastPushTime = now;
                                        if (!activeUsers[key].deviceLastPushTime) activeUsers[key].deviceLastPushTime = {};
                                    }
                                    targets.forEach((pushTarget) => {
                                        if (pushTarget.session) pushTarget.session.lastPushTime = now;
                                        if (activeUsers[key] && pushTarget.deviceKey) activeUsers[key].deviceLastPushTime[pushTarget.deviceKey] = now;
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
                                            { type: "alarm", location: "Σε 1 ώρα" },
                                            YOUR_DOMAIN,
                                            admin,
                                            3600,
                                            { storeName, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db }
                                        );
                                    });
                                }
                            });

                            if (r.status === 'confirmed') {
                                Object.values(activeUsers).filter(u => u.store === storeName && u.role === 'waiter').forEach(u => {
                                    const duty = Logic.evaluateUserDutyState(store, u.username, u, now);
                                    if (!duty.canReceiveBroadcastPush) return;
                                    u.isRinging = true;
                                    u.ringStartTime = now;
                                    u.alarmReceived = false;
                                    u.alarmFailed = false;
                                    u.ringSource = "ΚΡΑΤΗΣΗ";
                                    u.ringLocation = "Σε 1 ώρα";
                                    staffListChanged = true;
                                    Logic.emitToUserSockets(io, u, 'ring-bell', { source: "ΚΡΑΤΗΣΗ", location: "Σε 1 ώρα" });
                                });
                                storeStaffUsers.forEach((uRole, username) => {
                                    if (uRole === 'waiter') {
                                        const targets = Logic.getPushTargetsForUser(store, storeName, username, activeUsers, {
                                            respectDeviceOnline: true,
                                            respectDuty: true,
                                            io,
                                            now
                                        });
                                        if (targets.length === 0) return;
                                        const key = `${storeName}_${username}`;
                                        if (activeUsers[key]) {
                                            activeUsers[key].lastPushTime = now;
                                            if (!activeUsers[key].deviceLastPushTime) activeUsers[key].deviceLastPushTime = {};
                                        }
                                        targets.forEach((pushTarget) => {
                                            if (pushTarget.session) pushTarget.session.lastPushTime = now;
                                            if (activeUsers[key] && pushTarget.deviceKey) activeUsers[key].deviceLastPushTime[pushTarget.deviceKey] = now;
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
                                                { type: "alarm", location: "Σε 1 ώρα" },
                                                YOUR_DOMAIN,
                                                admin,
                                                3600,
                                                { storeName, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db }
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
                        const store = user.store;
                        const wasStaff = Logic.isStaffRole(user.role);
                        delete activeUsers[key];
                        if (wasStaff && store) affectedStores.add(store);
                        continue;
                    } else {
                        Logic.recomputeActiveUserAggregate(user);
                        if (Logic.isStaffRole(user.role) && user.store) affectedStores.add(user.store);
                    }
                }
            }
            if (now - user.lastSeen > 3600000) {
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

    // 3. PUSH NOTIFICATION LOOP (ANTI-SPAM PER-DEVICE - Κάθε 1 δευτερόλεπτο)
    setInterval(() => { 
        const now = Date.now(); 
        for (const key in activeUsers) { 
            const user = activeUsers[key]; 
            if (!user || !user.isRinging) continue;
            const store = user.store ? storesData[user.store] : null;
            const interval = 15000;

            if (store && Logic.isStaffRole(user.role)) {
                const targets = Logic.getPushTargetsForUser(store, user.store, user.username, activeUsers, {
                    respectDeviceOnline: true,
                    respectDuty: true,
                    io,
                    now
                });
                if (targets.length === 0) continue;
                if (!user.deviceLastPushTime) user.deviceLastPushTime = {};

                targets.forEach((pushTarget) => {
                    const lastDevicePush = (pushTarget.session && pushTarget.session.lastPushTime)
                        || user.deviceLastPushTime[pushTarget.deviceKey]
                        || 0;
                    if (!lastDevicePush || (now - lastDevicePush >= interval)) {
                        if (pushTarget.session) pushTarget.session.lastPushTime = now;
                        if (pushTarget.deviceKey) user.deviceLastPushTime[pushTarget.deviceKey] = now;
                        user.lastPushTime = now;

                        const uniqueId = Math.floor(Math.random() * 10000);
                        const bells = "🔔".repeat((Math.floor(now / 1000) % 3) + 1);
                        const title = user.role === 'admin' ? `ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕 #${uniqueId}` : `📞 ΣΕ ΚΑΛΟΥΝ! #${uniqueId}`;
                        const baseBody = user.role === 'admin' ? "Πατήστε για προβολή" : "ΑΠΑΝΤΗΣΕ ΤΩΡΑ!"; 
                        const body = `${baseBody} ${bells} [${uniqueId}]`;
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
                            { type: "alarm" },
                            YOUR_DOMAIN,
                            admin,
                            undefined,
                            { storeName: user.store, username: user.username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db }
                        );
                    }
                });
            } else if (user.fcmToken) {
                if (user.status === 'online') continue;
                if (!user.lastPushTime || (now - user.lastPushTime >= interval)) {
                    user.lastPushTime = now;
                    const uniqueId = Math.floor(Math.random() * 10000);
                    const bells = "🔔".repeat((Math.floor(now / 1000) % 3) + 1);
                    const title = user.role === 'admin' ? `ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕 #${uniqueId}` : `📞 ΣΕ ΚΑΛΟΥΝ! #${uniqueId}`;
                    const baseBody = user.role === 'admin' ? "Πατήστε για προβολή" : "ΑΠΑΝΤΗΣΕ ΤΩΡΑ!"; 
                    const body = `${baseBody} ${bells} [${uniqueId}]`;
                    Logic.sendPushNotification(
                        user,
                        title,
                        body,
                        { type: "alarm" },
                        YOUR_DOMAIN,
                        admin,
                        undefined,
                        { storeName: user.store, username: user.username, storesData, activeUsers, db }
                    ); 
                }
            }
        } 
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