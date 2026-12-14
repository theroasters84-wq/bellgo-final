const Logic = require('./logic');

module.exports = function(socket, context, getMyStore) {
    const { io, storesData, activeUsers, db, admin, stripe, YOUR_DOMAIN, verifiedOrderSessions, pendingOrderSessions, processingStripeSessions } = context;

    // ✅ Κεντρικός μηχανισμός μείωσης αποθέματος (κοινός με Stripe webhook fallback)
    const reduceStock = (store, text, actionName) => {
        return Logic.reduceStock(store, socket.store, text, actionName, io, db, storesData);
    };

    socket.on('new-order', async (data) => {
      try {
        const store = getMyStore();
        if (!store || !data) return; 
        const callerRole = Logic.normalizeRole(socket.role, 'customer');
        const activeRole = Logic.normalizeRole(activeUsers[`${socket.store}_${socket.username}`]?.role, callerRole);
        if (!store.settings.statusCustomer && (callerRole === 'customer' || activeRole === 'customer')) return;
        let orderText = (typeof data === 'object' && data !== null && data.text !== undefined) ? String(data.text) : String(data); 
        const orderId = (typeof data === 'object' && data !== null && data.id) ? data.id : Date.now(); 
        const stripeSessionId = (typeof data === 'object' && data !== null && typeof data.stripeSessionId === 'string') ? data.stripeSessionId.trim() : '';
        const stripePaymentIntentId = (typeof data === 'object' && data !== null && typeof data.stripePaymentIntentId === 'string') ? data.stripePaymentIntentId.trim() : null;
        const incomingCustomerToken = (typeof data === 'object' && data !== null && typeof data.customerToken === 'string') ? data.customerToken.trim().slice(0, 512) : '';
        const resolvedCustomerToken = incomingCustomerToken || (callerRole === 'customer' ? (activeUsers[`${socket.store}_${socket.username}`]?.fcmToken || '') : '');
        let acquiredSessionLock = false;

        try {
        // ✅ Προστασία από πλαστή δήλωση PAID από customer χωρίς επαληθευμένη Stripe συνεδρία + idempotency με webhook
        if (callerRole === 'customer' && /\bPAID\b/i.test(orderText)) {
            if (stripeSessionId && processingStripeSessions) {
                if (processingStripeSessions.has(stripeSessionId)) {
                    console.log(`ℹ️ [ORDER VERIFY] Session ${stripeSessionId} currently processed by webhook. Skipping duplicate client emit.`);
                    return;
                }
                processingStripeSessions.add(stripeSessionId);
                acquiredSessionLock = true;
            }

            // ✅ Idempotency: Έλεγχος αν η πληρωμή καταχωρήθηκε ήδη server-side από το Stripe webhook
            const persistedSession = (stripeSessionId && store.verifiedStripeSessions) ? store.verifiedStripeSessions[stripeSessionId] : null;
            const existingBySession = stripeSessionId ? store.orders.find(o => o && o.stripeSessionId === stripeSessionId) : null;
            if (stripeSessionId && ((persistedSession && persistedSession.orderSubmitted) || existingBySession)) {
                if (persistedSession && persistedSession.submittedBy === 'webhook') {
                    // Αν παλαιότερος client δεν είχε στείλει orderText στο /create-order-payment, εμπλουτίζουμε την ήδη καταχωρημένη παραγγελία χωρίς διπλοεγγραφή
                    const targetOrder = existingBySession || store.orders.find(o => o.id == persistedSession.orderId);
                    if (targetOrder && resolvedCustomerToken && !targetOrder.customerToken) {
                        targetOrder.customerToken = resolvedCustomerToken;
                    }
                    if (targetOrder && targetOrder.needsClientDetails) {
                        targetOrder.text = orderText;
                        targetOrder.from = socket.username || targetOrder.from;
                        targetOrder.needsClientDetails = false;
                        targetOrder.structured = Logic.buildOrderStructuredData(targetOrder, {
                            payment: {
                                paid: true,
                                method: 'card',
                                source: 'stripe_webhook',
                                stripeSessionId,
                                stripePaymentIntentId: stripePaymentIntentId || targetOrder.stripePaymentIntentId || null
                            }
                        });
                        persistedSession.needsClientDetails = false;
                        persistedSession.orderText = orderText;
                    }
                    persistedSession.clientConfirmed = true;
                    if (verifiedOrderSessions && verifiedOrderSessions.has(stripeSessionId)) {
                        const memEntry = verifiedOrderSessions.get(stripeSessionId);
                        memEntry.clientConfirmed = true;
                        memEntry.needsClientDetails = false;
                    }
                    Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
                    console.log(`ℹ️ [ORDER VERIFY] Idempotent sync for webhook-recorded session ${stripeSessionId} in store ${socket.store}.`);
                    return;
                }
                console.warn(`⛔ [PAYMENT] Duplicate PAID order emit blocked for already-used session ${stripeSessionId} in store ${socket.store}`);
                return;
            }

            let paymentAuthorized = false;

            if (stripeSessionId && verifiedOrderSessions && verifiedOrderSessions.has(stripeSessionId)) {
                const sessionEntry = verifiedOrderSessions.get(stripeSessionId);
                if (sessionEntry && sessionEntry.storeName === socket.store && !sessionEntry.orderSubmitted) {
                    sessionEntry.orderSubmitted = true;
                    sessionEntry.submittedBy = 'client';
                    sessionEntry.orderId = orderId;
                    if (!store.verifiedStripeSessions) store.verifiedStripeSessions = {};
                    store.verifiedStripeSessions[stripeSessionId] = {
                        ...(store.verifiedStripeSessions[stripeSessionId] || {}),
                        verified: true,
                        verifiedAt: sessionEntry.verifiedAt || Date.now(),
                        paymentIntentId: stripePaymentIntentId || (store.verifiedStripeSessions[stripeSessionId] && store.verifiedStripeSessions[stripeSessionId].paymentIntentId) || null,
                        orderSubmitted: true,
                        submittedBy: 'client',
                        clientConfirmed: true,
                        orderId
                    };
                    paymentAuthorized = true;
                }
            } else if (stripeSessionId && stripeSessionId.startsWith('cs_') && stripe) {
                try {
                    const session = await stripe.checkout.sessions.retrieve(stripeSessionId);
                    const metaStore = session && session.metadata && session.metadata.storeName
                        ? String(session.metadata.storeName).toLowerCase().trim()
                        : '';
                    const alreadyUsed = store.verifiedStripeSessions && store.verifiedStripeSessions[stripeSessionId] && store.verifiedStripeSessions[stripeSessionId].orderSubmitted;
                    if (session && session.payment_status === 'paid' && (!metaStore || metaStore === socket.store) && !alreadyUsed) {
                        if (!store.verifiedStripeSessions) store.verifiedStripeSessions = {};
                        store.verifiedStripeSessions[stripeSessionId] = {
                            ...(store.verifiedStripeSessions[stripeSessionId] || {}),
                            verified: true,
                            verifiedAt: Date.now(),
                            amountTotal: session.amount_total || 0,
                            paymentIntentId: session.payment_intent || stripePaymentIntentId || null,
                            orderSubmitted: true,
                            submittedBy: 'client',
                            clientConfirmed: true,
                            orderId
                        };
                        paymentAuthorized = true;
                    }
                } catch (verifyErr) {
                    console.error(`❌ [ORDER VERIFY] Stripe session check failed (${stripeSessionId}):`, verifyErr.message);
                }
            }

            if (!paymentAuthorized) {
                console.warn(`⛔ [PAYMENT] Rejected unverified customer PAID order in store ${socket.store} from ${socket.username || socket.id}`);
                socket.emit('payment-error', { id: orderId, error: "Η online πληρωμή δεν επαληθεύτηκε από το Stripe." });
                return;
            }

            if (pendingOrderSessions) pendingOrderSessions.delete(stripeSessionId);
            if (store.pendingStripeOrders && store.pendingStripeOrders[stripeSessionId]) {
                delete store.pendingStripeOrders[stripeSessionId];
            }
        }
        
        const existingOrder = store.orders.find(o => o.id == orderId);
        
        if (existingOrder) {
            if (callerRole === 'customer' && existingOrder.from !== socket.username) {
                console.warn(`⛔ [AUTH] Blocked customer '${socket.username}' from modifying another order (${orderId}) in ${socket.store}`);
                return;
            }
            existingOrder.text = orderText; 
            existingOrder.status = 'pending'; 
            if (resolvedCustomerToken) existingOrder.customerToken = resolvedCustomerToken;
            existingOrder.structured = Logic.buildOrderStructuredData(existingOrder);
            Logic.notifyAdmin(socket.store, "ΤΡΟΠΟΠΟΙΗΣΗ 📝", `Αλλαγή στην παραγγελία: ${socket.username}`, null, "", orderId, storesData, activeUsers, io, YOUR_DOMAIN, admin);
        } else {
            const tableMatch = orderText.match(/\[ΤΡ:\s*([^|\]]+)/);
            if (tableMatch) {
                const tVal = tableMatch[1].trim().toLowerCase();
                if (tVal === 'la' || tVal === 'λα') {
                    const lines = orderText.split('\n');
                    let treatedItems = [];
                    const newLines = lines.map(line => {
                        if (line.trim().startsWith('[')) {
                            return line;
                        }
                        const lastColon = line.lastIndexOf(':');
                        if (lastColon !== -1) {
                            const price = parseFloat(line.substring(lastColon + 1));
                            if (!isNaN(price) && price > 0) {
                                treatedItems.push({ name: line.substring(0, lastColon).trim(), price: price });
                                return `${line.substring(0, lastColon).trim()}:0 (LATHOS)`; 
                            }
                        }
                        return line;
                    });
                    if (treatedItems.length > 0) {
                        await Logic.ensureCurrentMonthStatsLoaded(socket.store, store, db, { source: 'new-order:lathos' });
                        const treatMonthKey = Logic.logTreatStats(store, `${socket.username} (LATHOS)`, treatedItems);
                        Logic.dualWriteMonthlyStats(socket.store, treatMonthKey, store.stats && store.stats[treatMonthKey], db);
                    }
                    orderText = newLines.join('\n');
                }
            }

            let initialStatus = 'pending';
            let startTime = null;
            if (callerRole === 'admin') {
                initialStatus = 'cooking';
                startTime = Date.now();
            }
            const newOrder = { id: orderId, text: orderText, from: socket.username, status: initialStatus, store: socket.store };
            if (startTime) newOrder.startTime = startTime;
            if (stripeSessionId) newOrder.stripeSessionId = stripeSessionId;
            if (stripePaymentIntentId) newOrder.stripePaymentIntentId = stripePaymentIntentId;
            if (resolvedCustomerToken) newOrder.customerToken = resolvedCustomerToken;
            newOrder.structured = Logic.buildOrderStructuredData(newOrder, stripeSessionId ? {
                payment: {
                    paid: true,
                    method: 'card',
                    source: 'stripe_checkout',
                    stripeSessionId,
                    stripePaymentIntentId
                }
            } : {});
            store.orders.push(newOrder);
            
            reduceStock(store, orderText, 'NEW-ORDER');

            let locationInfo = "";
            const addrMatch = orderText.match(/📍\s*(.+)/);
            if (addrMatch) locationInfo = addrMatch[1].trim();
            const zipMatch = orderText.match(/📮\s*T\.K\.:\s*(.+)/);
            if (zipMatch && zipMatch[1].trim() !== '-') locationInfo += ', ' + zipMatch[1].trim();
            
            let notifTitle = orderText.includes('[PICKUP') ? "NEO PICKUP 🛍️" : "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕";
            
            if (callerRole !== 'admin') {
                Logic.notifyAdmin(socket.store, notifTitle, `Από: ${socket.username}`, socket.id, locationInfo, orderId, storesData, activeUsers, io, YOUR_DOMAIN, admin, false);
            } else {
                // Όταν η παραγγελία μπαίνει από τον Admin, είναι ήδη 'cooking' (αποδεκτή).
                // Δεν χρειάζεται να χτυπάει ο συναγερμός σε Σερβιτόρους. Ενημερώνουμε απλά για εκτύπωση:
                setTimeout(() => {
                    io.to(socket.store).emit('order-changed', { id: orderId, status: 'cooking', startTime: startTime });
                }, 500);
            }
        }
        Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        } finally {
            if (acquiredSessionLock && processingStripeSessions && stripeSessionId) {
                processingStripeSessions.delete(stripeSessionId);
            }
        }
      } catch (e) {
          console.error("❌ New Order Error:", e);
      }
    });

    socket.on('add-items', (data) => {
        const store = getMyStore();
        if (!store || !data) return;
        const { id, items, stripeSessionId, customerToken } = data;
        if (stripeSessionId && store.verifiedStripeSessions && store.verifiedStripeSessions[stripeSessionId] && store.verifiedStripeSessions[stripeSessionId].orderSubmitted) {
            return;
        }
        const existingOrder = store.orders.find(o => o.id == id);
        if (existingOrder) {
            const lines = (items || "").split('\n').filter(l => l.trim());
            const markedLines = lines.map(l => `++ ${l}`).join('\n');
            existingOrder.text += `\n${markedLines}`;
            existingOrder.status = 'pending';
            if (Logic.normalizeRole(socket.role, 'customer') === 'customer') {
                const addCustomerToken = (typeof customerToken === 'string' && customerToken.trim())
                    ? customerToken.trim().slice(0, 512)
                    : (activeUsers[`${socket.store}_${socket.username}`]?.fcmToken || '');
                if (addCustomerToken) existingOrder.customerToken = addCustomerToken;
            }
            existingOrder.structured = Logic.buildOrderStructuredData(existingOrder);

            reduceStock(store, items, 'ADD-ITEMS');

            // ✅ Αφαιρέθηκε η ειδοποίηση "ΠΡΟΣΘΗΚΗ ΠΡΟΪΟΝΤΩΝ +" (ώστε να μην πετάγεται το καμπανάκι στον Admin)
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
    });

    socket.on('admin-only-call', (data, callback) => {
        try {
            console.log(`[SERVER] 🛎️ Κλήση τραπεζιού: ${data.table} για το κατάστημα ${socket.store}`);
            const store = getMyStore();
            if (!store) {
                console.log(`[SERVER] ❌ Δεν βρέθηκε το κατάστημα ${socket.store}`);
                if (callback) callback({ success: false, error: 'Store not found' });
                return;
            }
            const table = data.table || '?';
            const msg = data.msg || 'Ζητάει εξυπηρέτηση';
            
            let foundOrder = false;
            // Ψάχνουμε τον ενεργό φάκελο του τραπεζιού
            store.orders.forEach(o => {
                if (o.text) { // ✅ Ασφάλεια αποφυγής κρασαρίσματος
                    const textMatch = o.text.match(/\[ΤΡ:\s*([^|\]]+)/);
                    if (textMatch && textMatch[1].trim() === String(table).trim() && o.status !== 'completed') {
                        o.isCalling = true;
                        foundOrder = true;
                    }
                }
            });

            // Αν δεν έχει παραγγείλει ακόμα, δημιουργούμε προσωρινό φάκελο Κλήσης
            if (!foundOrder) {
                const orderId = Date.now();
                const newOrder = { id: orderId, text: `[ΤΡ: ${table} | AT: - | 🛎️]\n👤 Πελάτης\n---\n❗ ΖΗΤΑΕΙ ΕΞΥΠΗΡΕΤΗΣΗ`, from: "ΚΛΗΣΗ ΤΡΑΠΕΖΙΟΥ", status: "pending", store: socket.store, isCalling: true };
                newOrder.structured = Logic.buildOrderStructuredData(newOrder, { orderType: 'table_call', table: String(table) });
                store.orders.push(newOrder);
            }

            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);

            // ✅ Phase 4: Εκπομπή socket ring-bell στους on-duty Admins (όλες οι συνδεδεμένες συσκευές τους) + Hydration για offline (>1h / post-restart)
            const now = Date.now();
            const tableCallSource = `🛎️ ΤΡΑΠΕΖΙ ${table}`;
            const tableCallTitle = `🛎️ ΚΛΗΣΗ: ΤΡΑΠΕΖΙ ${table}`;
            let adminCallBroadcastNeeded = false;
            const activeAdmins = Object.values(activeUsers).filter(u => u && u.store === socket.store && Logic.normalizeRole(u.role, '') === 'admin');
            if (activeAdmins.length > 0) {
                activeAdmins.forEach(u => {
                    const duty = Logic.evaluateUserDutyState(store, u.username, u, now);
                    if (!duty.canReceiveBroadcastPush) return;
                    Logic.hydrateRingingStaffUser(activeUsers, {
                        storeName: socket.store,
                        store,
                        username: u.username,
                        role: 'admin',
                        source: tableCallSource,
                        location: msg,
                        ringTitle: tableCallTitle,
                        ringBody: msg,
                        isDirect: false,
                        force: false,
                        now
                    });
                    adminCallBroadcastNeeded = true;
                    Logic.emitToUserSockets(io, u, 'ring-bell', { source: tableCallSource, location: msg, roleTarget: 'admin' });
                });
            } else {
                io.to(`${socket.store}__admin`).emit('ring-bell', { source: tableCallSource, location: msg, roleTarget: 'admin' });
            }

            const staffUsers = Logic.getStoreStaffUsernames(store);
            staffUsers.forEach((tRole, username) => {
                if (tRole === 'admin') {
                    const targets = Logic.getPushTargetsForUser(store, socket.store, username, activeUsers, {
                        respectDeviceOnline: true,
                        respectDuty: true,
                        io,
                        now,
                        logContext: 'admin-only-call'
                    });
                    if (targets.length === 0) return;
                    const key = `${socket.store}_${username}`;
                    if (!activeUsers[key] || !activeUsers[key].isRinging) {
                        const hydrated = Logic.hydrateRingingStaffUser(activeUsers, {
                            storeName: socket.store,
                            store,
                            username,
                            role: 'admin',
                            targets,
                            source: tableCallSource,
                            location: msg,
                            ringTitle: tableCallTitle,
                            ringBody: msg,
                            isDirect: false,
                            force: false,
                            now
                        });
                        if (hydrated) adminCallBroadcastNeeded = true;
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
                                role: pushTarget.role || tRole,
                                isNative: pushTarget.isNative,
                                store: socket.store,
                                username,
                                deviceKey: pushTarget.deviceKey
                            },
                            tableCallTitle,
                            msg,
                            { type: "alarm", location: msg, targetUser: username, targetStore: socket.store, deviceKey: pushTarget.deviceKey },
                            YOUR_DOMAIN,
                            admin,
                            Logic.ALARM_PUSH_TTL_SECONDS,
                            { storeName: socket.store, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                        );
                    });
                }
            });
            if (adminCallBroadcastNeeded) {
                Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
            }
            if (callback) callback({ success: true });
        } catch (e) {
            console.error("❌ Admin Only Call Error:", e);
            if (callback) callback({ success: false, error: e.message });
        }
    });

    // ✅ Καθαρισμός Καμπάνας μόλις το ανοίξει ο Admin
    socket.on('clear-call', (orderId) => {
        const store = getMyStore();
        if (!store || !Logic.isStaffRole(socket.role)) return;
        const o = store.orders.find(x => x.id == orderId);
        if (o && o.isCalling) {
            o.isCalling = false;
            
            // Αν ήταν απλή κλήση χωρίς παραγγελία, διαγράφουμε τον φάκελο εντελώς
            if (o.from === "ΚΛΗΣΗ ΤΡΑΠΕΖΙΟΥ") {
                store.orders = store.orders.filter(x => x.id != orderId);
            }
            
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
    });

    socket.on('accept-order', (id) => {
        const store = getMyStore();
        if (!store || !Logic.isStaffRole(socket.role)) return;
        const o = store.orders.find(x => x.id == id);
        if (o) {
            o.status = 'cooking';
            o.startTime = Date.now();
            io.to(socket.store).emit('order-changed', { id: o.id, status: 'cooking', startTime: o.startTime });
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
    });
    
    socket.on('pos-pay', async (data) => {
        const store = getMyStore();
        if (!store || !Logic.isStaffRole(socket.role)) return;
        const pos = store.settings.pos || {};
        if (!pos.provider || !pos.id) {
            return socket.emit('pos-result', { success: false, error: "Δεν έχουν οριστεί ρυθμίσεις POS." });
        }
        try {
            await new Promise(r => setTimeout(r, 3000));
            socket.emit('pos-result', { success: true });
        } catch (e) {
            socket.emit('pos-result', { success: false, error: e.message || "Σφάλμα επικοινωνίας" });
        }
    });

    // ✅ Επαλήθευση Stripe PaymentIntent (όταν υπάρχει stripeId τύπου pi_...)
    const verifyStripePaymentIntent = async (stripeId, store) => {
        if (!stripeId || typeof stripeId !== 'string') return { ok: true, skipped: true };
        // Αν δεν είναι Stripe PaymentIntent ID (π.χ. εξωτερική αναφορά POS/SoftPOS), δεν μπλοκάρουμε τη ροή
        if (!stripeId.startsWith('pi_')) {
            console.log(`[STRIPE VERIFY] Non-PaymentIntent reference '${stripeId}', skipping Stripe retrieve.`);
            return { ok: true, skipped: true };
        }
        if (!stripe) {
            console.warn(`⚠️ [STRIPE VERIFY] Stripe is not configured; cannot verify PaymentIntent ${stripeId}.`);
            return { ok: true, skipped: true };
        }
        const stripeOptions = (store && store.settings && store.settings.stripeConnectId)
            ? { stripeAccount: store.settings.stripeConnectId }
            : undefined;
        try {
            let paymentIntent;
            try {
                paymentIntent = await stripe.paymentIntents.retrieve(stripeId, stripeOptions);
            } catch (innerErr) {
                // Fallback σε platform account αν το PaymentIntent δημιουργήθηκε στον κεντρικό λογαριασμό (transfer_data)
                if (stripeOptions && (innerErr.code === 'resource_missing' || innerErr.statusCode === 404)) {
                    paymentIntent = await stripe.paymentIntents.retrieve(stripeId);
                } else {
                    throw innerErr;
                }
            }
            if (!paymentIntent || paymentIntent.status !== 'succeeded') {
                const status = paymentIntent ? paymentIntent.status : 'unknown';
                console.error(`❌ [STRIPE VERIFY] PaymentIntent ${stripeId} not succeeded (status: ${status}).`);
                return { ok: false, status, error: `Η πληρωμή Stripe δεν έχει ολοκληρωθεί (κατάσταση: ${status}).` };
            }
            console.log(`✅ [STRIPE VERIFY] PaymentIntent ${stripeId} verified (succeeded).`);
            return { ok: true, paymentIntent };
        } catch (e) {
            console.error(`❌ [STRIPE VERIFY] Failed to retrieve PaymentIntent ${stripeId}:`, e.message);
            return { ok: false, error: `Αποτυχία επαλήθευσης πληρωμής Stripe: ${e.message}` };
        }
    };

    socket.on('quick-order', async (data) => {
        const store = getMyStore();
        if (!store || !data) return;
        if (!Logic.isStaffRole(socket.role)) {
            console.warn(`⛔ [AUTH] Blocked 'quick-order' from non-staff (${socket.username || socket.id}, role=${socket.role})`);
            return;
        }
        if (data.method === 'card' && data.stripeId) {
            const verification = await verifyStripePaymentIntent(data.stripeId, store);
            if (!verification.ok) {
                socket.emit('payment-error', { id: data.id || null, stripeId: data.stripeId, error: verification.error });
                return;
            }
        }
        // ✅ FIX: Ensure (Paso) is always appended for quick orders
        const fromUser = socket.username || 'Admin';
        const tempOrder = { id: data.id || Date.now(), text: data.text, from: `${fromUser} (Paso)`, status: 'completed' };
        if (data.method === 'card') {
            tempOrder.text += '\n💳 PAID';
        } else {
            tempOrder.text += '\n💵 PAID';
        }
        if (data.issueReceipt) {
            tempOrder.text += '\n[🧾 ΑΠΟΔΕΙΞΗ]';
            tempOrder.aadeQr = "https://www1.aade.gr/tarl/myDATA/timologio/qrcode?mark=mock";
        }
        tempOrder.structured = Logic.buildOrderStructuredData(tempOrder, {
            orderType: 'paso',
            payment: {
                paid: true,
                method: data.method === 'card' ? 'card' : 'cash',
                source: 'staff',
                stripePaymentIntentId: (data.stripeId && String(data.stripeId).startsWith('pi_')) ? String(data.stripeId) : null
            }
        });
        
        // ✅ STAFF CHARGE LOGIC (PASO)
        if (store.settings && store.settings.staffCharge) {
            console.log(`[STAFF CHARGE] PASO: Staff charge is ON for ${socket.store}`);
            if (!store.wallets) store.wallets = {};
            const targetWallet = data.method === 'card' ? 'BANK_CARD' : (socket.username || 'Admin');
            if (!store.wallets[targetWallet]) store.wallets[targetWallet] = 0;
            const amount = parseFloat(data.total || 0);
            store.wallets[targetWallet] += amount;
            console.log(`[STAFF CHARGE] PASO: Charged ${amount.toFixed(2)}€ to ${targetWallet}. New balance: ${store.wallets[targetWallet].toFixed(2)}€`);
        } else {
            console.log(`[STAFF CHARGE] PASO: Staff charge is OFF for ${socket.store}`);
        }

        await Logic.ensureCurrentMonthStatsLoaded(socket.store, store, db, { source: 'quick-order' });
        const statsMonthKey = Logic.updateStoreStats(store, tempOrder);
        Logic.dualWriteOrderHistory(socket.store, tempOrder, db, {
            closedBy: fromUser,
            closeAction: 'quick-order',
            paymentMethod: data.method === 'card' ? 'card' : 'cash',
            chargedWallet: (store.settings && store.settings.staffCharge)
                ? (data.method === 'card' ? 'BANK_CARD' : (socket.username || 'Admin'))
                : null,
            chargedAmount: (store.settings && store.settings.staffCharge)
                ? (parseFloat(data.total || 0) || 0)
                : null
        });
        Logic.dualWriteMonthlyStats(socket.store, statsMonthKey, store.stats && store.stats[statsMonthKey], db);

        reduceStock(store, tempOrder.text, 'QUICK-ORDER');

        // ✅ FIX: Use updateStoreClients to broadcast wallet changes immediately
        Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        socket.emit('print-quick-order', { text: tempOrder.text, id: tempOrder.id, signature: null });
    });

    socket.on('issue-receipt', (id) => {
        const store = getMyStore();
        if (!store || !Logic.isStaffRole(socket.role)) return;
        const o = store.orders.find(x => x.id == id);
        if (o && !o.text.includes('[🧾 ΑΠΟΔΕΙΞΗ]')) {
            const einv = store.settings.einvoicing || {};
            o.text += '\n[🧾 ΑΠΟΔΕΙΞΗ]';
            if (einv.enabled) {
                o.aadeQr = "https://www1.aade.gr/tarl/myDATA/timologio/qrcode?mark=mock";
            }
            o.structured = Logic.buildOrderStructuredData(o);
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
    });
    
    socket.on('charge-order-to-staff', async (data) => {
      try {
        const store = getMyStore();
        if (!store || !data) return;
        if (!Logic.isStaffRole(socket.role)) {
            console.warn(`⛔ [AUTH] Blocked 'charge-order-to-staff' from non-staff (${socket.username || socket.id}, role=${socket.role})`);
            return;
        }
        const { orderId, staffName, amount, method } = data;
        if (!store.wallets) store.wallets = {};
        const targetWallet = method === 'card' ? 'BANK_CARD' : (staffName || 'Admin');
        if (!store.wallets[targetWallet]) store.wallets[targetWallet] = 0;
        store.wallets[targetWallet] += parseFloat(amount);
        if (staffName && socket.username !== staffName) {
            const key = `${socket.store}_${staffName}`;
            const staffUser = activeUsers[key];
            if (staffUser) {
                Logic.emitToUserSockets(io, staffUser, 'ring-bell', { source: "ΤΑΜΕΙΟ 💸", location: "ΝΕΑ ΑΝΑΘΕΣΗ" });
            }
        }
        const o = store.orders.find(x => x.id == orderId);
        if (o) {
            await Logic.ensureCurrentMonthStatsLoaded(socket.store, store, db, { source: 'charge-order-to-staff' });
            o.text += `\n✅ PAID (${method === 'card' ? '💳' : '💵'} ${staffName})`;
            o.structured = Logic.buildOrderStructuredData(o, {
                payment: { paid: true, method: method === 'card' ? 'card' : 'cash', source: 'staff' }
            });
            const statsMonthKey = Logic.updateStoreStats(store, o);
            Logic.dualWriteOrderHistory(socket.store, o, db, {
                closedBy: socket.username || staffName || 'Admin',
                closeAction: 'charge-order-to-staff',
                paymentMethod: method === 'card' ? 'card' : 'cash',
                chargedWallet: targetWallet,
                chargedAmount: parseFloat(amount) || 0
            });
            Logic.dualWriteMonthlyStats(socket.store, statsMonthKey, store.stats && store.stats[statsMonthKey], db);
            store.orders = store.orders.filter(x => x.id != orderId);
        }
        Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
      } catch (e) {
          console.error("❌ Charge Order To Staff Error:", e);
      }
    });

    socket.on('ready-order', (id, silent = false) => {
        const store = getMyStore();
        if (!store || !Logic.isStaffRole(socket.role)) return;
        const o = store.orders.find(x => x.id == id);
        if (o) {
            o.status = 'ready';
            o.readyTime = Date.now();
            io.to(socket.store).emit('order-changed', { id: o.id, status: 'ready', readyTime: o.readyTime });
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            
            if (!silent) {
                const tKey = `${socket.store}_${o.from}`;
                const tUser = activeUsers[tKey];
                let notifTitle = o.text.includes('[PICKUP') ? "ΕΤΟΙΜΟ ΓΙΑ ΠΑΡΑΛΑΒΗ! 🛍️" : "ΕΤΟΙΜΟ! 🛵";
                let notifBody = o.text.includes('[PICKUP') ? "Μπορείτε να περάσετε από το κατάστημα." : "Η παραγγελία έρχεται!";
                
                if (tUser && tUser.fcmToken) {
                    Logic.sendPushNotification(
                        tUser,
                        notifTitle,
                        notifBody,
                        { type: "alarm" },
                        YOUR_DOMAIN,
                        admin,
                        3600,
                        { storeName: socket.store, username: tUser.username, storesData, activeUsers, db }
                    );
                } else if (o.customerToken) {
                    Logic.sendPushNotification(
                        { fcmToken: o.customerToken, role: 'customer', store: socket.store, username: o.from },
                        notifTitle,
                        notifBody,
                        { type: "alarm" },
                        YOUR_DOMAIN,
                        admin,
                        3600,
                        { storeName: socket.store, username: o.from, storesData, activeUsers, db }
                    );
                } else {
                    console.log(`⏭️ [PUSH SKIP][ready-order] store=${socket.store} orderId=${o.id} customer=${o.from} reason=no_customer_token`);
                }
                
            }
        }
    });
    
    socket.on('assign-delivery', (data) => {
        const store = getMyStore();
        if (!store || !data || !Logic.isStaffRole(socket.role)) return;
        const { orderId, targetDriver } = data;
        const order = store.orders.find(o => o.id == orderId);
        if(order) {
            if (targetDriver === 'ALL') {
                const now = Date.now();
                const driverUsernames = new Set();
                Object.values(activeUsers).filter(u => u && u.store === socket.store && Logic.normalizeRole(u.role, '') === 'driver').forEach(u => {
                    driverUsernames.add(u.username);
                    const duty = Logic.evaluateUserDutyState(store, u.username, u, now);
                    if (!duty.canReceiveBroadcastPush) {
                        console.log(`⏭️ [PUSH SKIP][assign-delivery:ALL] store=${socket.store} user=${u.username} reason=duty_blocked(${duty.dutyStatus}:${duty.dutyReason || 'none'})`);
                        return;
                    }
                    Logic.hydrateRingingStaffUser(activeUsers, {
                        storeName: socket.store,
                        store,
                        username: u.username,
                        role: 'driver',
                        source: "ΑΝΑΘΕΣΗ 🛵",
                        location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ",
                        ringTitle: "ΝΕΑ ΔΙΑΝΟΜΗ 🛵",
                        ringBody: "Έτοιμη παραγγελία για διανομή!",
                        orderId: order.id,
                        isDirect: false,
                        force: false,
                        now
                    });
                    Logic.emitToUserSockets(io, u, 'ring-bell', { source: "ΑΝΑΘΕΣΗ 🛵", location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ", orderId: order.id });
                });
                const staffUsers = Logic.getStoreStaffUsernames(store);
                staffUsers.forEach((dRole, username) => {
                    if (dRole === 'driver') {
                        driverUsernames.add(username);
                    }
                });
                if (driverUsernames.size === 0) {
                    console.warn(`⚠️ [PUSH SKIP][assign-delivery:ALL] store=${socket.store} orderId=${order.id} reason=no_drivers_registered`);
                }
                driverUsernames.forEach((username) => {
                    const targets = Logic.getPushTargetsForUser(store, socket.store, username, activeUsers, {
                        respectDeviceOnline: true,
                        respectDuty: true,
                        io,
                        now,
                        logContext: 'assign-delivery:ALL'
                    });
                    if (targets.length === 0) return;
                    const key = `${socket.store}_${username}`;
                    // Hydrate sleeping/offline/post-restart on-duty driver ώστε να τρέχει το cron retry loop & το ring-bell στο reconnect
                    if (!activeUsers[key] || !activeUsers[key].isRinging) {
                        Logic.hydrateRingingStaffUser(activeUsers, {
                            storeName: socket.store,
                            store,
                            username,
                            role: 'driver',
                            targets,
                            source: "ΑΝΑΘΕΣΗ 🛵",
                            location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ",
                            ringTitle: "ΝΕΑ ΔΙΑΝΟΜΗ 🛵",
                            ringBody: "Έτοιμη παραγγελία για διανομή!",
                            orderId: order.id,
                            isDirect: false,
                            force: false,
                            now
                        });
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
                                role: 'driver',
                                isNative: pushTarget.isNative,
                                store: socket.store,
                                username,
                                deviceKey: pushTarget.deviceKey
                            },
                            "ΝΕΑ ΔΙΑΝΟΜΗ 🛵",
                            "Έτοιμη παραγγελία για διανομή!",
                            { type: "alarm", orderId: order.id, location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ", targetUser: username, targetStore: socket.store, deviceKey: pushTarget.deviceKey },
                            YOUR_DOMAIN,
                            admin,
                            Logic.ALARM_PUSH_TTL_SECONDS,
                            { storeName: socket.store, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                        );
                    });
                });
                Logic.broadcastStaffList(socket.store, io, storesData, activeUsers);
            } else {
                const now = Date.now();
                if (!order.text.includes(`[DRIVER: ${targetDriver}]`)) {
                    order.text += `\n[DRIVER: ${targetDriver}]`;
                    order.structured = Logic.buildOrderStructuredData(order);
                }
                const targets = Logic.getPushTargetsForUser(store, socket.store, targetDriver, activeUsers, {
                    respectDeviceOnline: false,
                    respectDuty: false,
                    isDirectCall: true,
                    force: true,
                    io,
                    now,
                    logContext: 'assign-delivery:direct'
                });
                const t = Logic.hydrateRingingStaffUser(activeUsers, {
                    storeName: socket.store,
                    store,
                    username: targetDriver,
                    role: 'driver',
                    targets,
                    source: "ΑΝΑΘΕΣΗ 🛵",
                    location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ",
                    ringTitle: "ΝΕΑ ΔΙΑΝΟΜΗ 🛵",
                    ringBody: "Σου ανατέθηκε μια παραγγελία!",
                    orderId: order.id,
                    isDirect: true,
                    force: true,
                    now
                });
                if (t) {
                    Logic.emitToUserSockets(io, t, 'ring-bell', { source: "ΑΝΑΘΕΣΗ 🛵", location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ", orderId: order.id });
                }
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
                            role: Logic.normalizeRole(pushTarget.role, 'driver'),
                            isNative: pushTarget.isNative,
                            store: socket.store,
                            username: targetDriver,
                            deviceKey: pushTarget.deviceKey
                        },
                        "ΝΕΑ ΔΙΑΝΟΜΗ 🛵",
                        "Σου ανατέθηκε μια παραγγελία!",
                        { type: "alarm", orderId: order.id, location: "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ", targetUser: targetDriver, targetStore: socket.store, deviceKey: pushTarget.deviceKey },
                        YOUR_DOMAIN,
                        admin,
                        Logic.ALARM_PUSH_TTL_SECONDS,
                        { storeName: socket.store, username: targetDriver, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db, io }
                    );
                });
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
            } 
        } 
    });

    socket.on('driver-take-order', (data) => {
        const store = getMyStore();
        if (!store || !data || !Logic.isStaffRole(socket.role)) return;
        const { orderId } = data;
        const order = store.orders.find(o => o.id == orderId);
        if (order) {
            if (order.text.includes('[DRIVER:')) return;
            order.text += `\n[DRIVER: ${socket.username}]`;
            order.structured = Logic.buildOrderStructuredData(order);
            // Σταματάμε καθαρά τυχόν ενεργή κλήση broadcast που αφορούσε αποκλειστικά αυτή την παραγγελία
            Object.values(activeUsers)
                .filter(u => u && u.store === socket.store && Logic.normalizeRole(u.role, '') === 'driver' && u.isRinging && u.ringOrderId && String(u.ringOrderId) === String(orderId))
                .forEach(u => {
                    Logic.clearUserRingingState(u);
                    Logic.emitToUserSockets(io, u, 'stop-bell');
                });
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
    });
    
    socket.on('pay-order', async (data) => { 
        const store = getMyStore();
        if (!store || !Logic.isStaffRole(socket.role)) {
            if (store) console.warn(`⛔ [AUTH] Blocked 'pay-order' from non-staff (${socket.username || socket.id}, role=${socket.role})`);
            return;
        }
        const isObj = data && typeof data === 'object';
        const orderId = isObj ? data.id : data;
        const method = (isObj && data.method) ? data.method : 'cash';
        const stripeId = (isObj && data.stripeId) ? data.stripeId : null;
        console.log(`[STAFF CHARGE] Received 'pay-order' event for orderId: ${orderId} with method: ${method}`);

        if(store) { 
            let issueReceipt = (isObj && data.issueReceipt) || false;
            const o = store.orders.find(x => x.id == orderId);
            
            if (o) {
                if (method === 'card' && stripeId) {
                    const verification = await verifyStripePaymentIntent(stripeId, store);
                    if (!verification.ok) {
                        socket.emit('payment-error', { id: orderId, stripeId: stripeId, error: verification.error });
                        return;
                    }
                }
                if (store.settings.einvoicing && store.settings.einvoicing.enabled) {
                    issueReceipt = true;
                }
                if (method === 'card') {
                    o.text += `\n💳 PAID (CARD${stripeId ? ': ' + stripeId : ''})`;
                } else {
                    o.text += '\n💵 PAID (CASH)';
                }
                if (issueReceipt) {
                    o.text += '\n[🧾 ΑΠΟΔΕΙΞΗ]';
                    o.aadeQr = "https://www1.aade.gr/tarl/myDATA/timologio/qrcode?mark=mock";
                }
                o.structured = Logic.buildOrderStructuredData(o, {
                    payment: {
                        paid: true,
                        method: method === 'card' ? 'card' : 'cash',
                        source: 'staff',
                        stripePaymentIntentId: (stripeId && String(stripeId).startsWith('pi_')) ? String(stripeId) : null
                    }
                });
                await Logic.ensureCurrentMonthStatsLoaded(socket.store, store, db, { source: 'pay-order' });
                const statsMonthKey = Logic.updateStoreStats(store, o);
                Logic.dualWriteOrderHistory(socket.store, o, db, {
                    closedBy: socket.username || 'Admin',
                    closeAction: 'pay-order',
                    paymentMethod: method === 'card' ? 'card' : 'cash'
                });
                Logic.dualWriteMonthlyStats(socket.store, statsMonthKey, store.stats && store.stats[statsMonthKey], db);
                store.orders = store.orders.filter(x => x.id != orderId);
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
                socket.emit('print-order', { text: o.text, aadeQr: o.aadeQr });
            }
        } 
    });

    socket.on('treat-order', async (data) => {
      try {
        const store = getMyStore();
        if (!store || !data || !Logic.isStaffRole(socket.role)) return;
        const o = store.orders.find(x => x.id == data.id);
        if (o) {
            const lines = o.text.split('\n');
            let treatedItems = [];
            const treatLine = (line) => {
                if (line.includes('(KERASMA)')) return line;
                const lastColonIndex = line.lastIndexOf(':');
                if (lastColonIndex !== -1) {
                    const before = line.substring(0, lastColonIndex);
                    const after = line.substring(lastColonIndex + 1);
                    if (/^\d/.test(after.trim())) {
                        const price = parseFloat(after) || 0;
                        if (price > 0) treatedItems.push({ name: before.trim(), price: price });
                        return `${before}:0 (KERASMA)`;
                    }
                }
                return line;
            };
            
            if (data.type === 'full') {
                o.text = lines.map(treatLine).join('\n');
            } else if (data.type === 'partial' && typeof data.index === 'number') {
                if (lines[data.index]) {
                    lines[data.index] = treatLine(lines[data.index]);
                    o.text = lines.join('\n');
                }
            }
            if (treatedItems.length > 0) {
                await Logic.ensureCurrentMonthStatsLoaded(socket.store, store, db, { source: 'treat-order' });
                const treatMonthKey = Logic.logTreatStats(store, socket.username, treatedItems);
                Logic.dualWriteMonthlyStats(socket.store, treatMonthKey, store.stats && store.stats[treatMonthKey], db);
            }
            o.structured = Logic.buildOrderStructuredData(o);
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
      } catch (e) {
          console.error("❌ Treat Order Error:", e);
      }
    });

    socket.on('pay-partial', (data) => { 
        const store = getMyStore(); 
        if (!store || !data || !Logic.isStaffRole(socket.role)) return;
        const o = store.orders.find(x => x.id == data.id); 
        if(o){ 
            let lines = o.text.split('\n'); 
            if(lines[data.index]) { 
                let line = lines[data.index];
                const clean = line.replace(/ ✅ 💶| ✅ 💳| ✅/g, '');
                let newTag = '';
                if (data.method === 'cash') {
                    if (!line.includes('✅ 💶')) newTag = ' ✅ 💶';
                } else if (data.method === 'card') {
                    if (!line.includes('✅ 💳')) newTag = ' ✅ 💳';
                } else {
                    if (!line.includes('✅')) newTag = ' ✅';
                }
                lines[data.index] = clean + newTag;
                o.text = lines.join('\n'); 
                o.structured = Logic.buildOrderStructuredData(o);
                Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db); 
            } 
        } 
    });
};