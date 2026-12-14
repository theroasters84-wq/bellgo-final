const express = require('express');
const Logic = require('./logic');

module.exports = function(context) {
    const router = express.Router();
    const { stripe, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_CLIENT_ID, YOUR_DOMAIN, PRICE_BASIC, PRICE_PREMIUM, PRICE_PROMO, FEATURE_PRICES, db, storesData, activeUsers, io, admin } = context;
    const verifiedOrderSessions = context.verifiedOrderSessions || new Map();
    const pendingOrderSessions = context.pendingOrderSessions || new Map();
    const processingStripeSessions = context.processingStripeSessions || new Set();

    const cleanupSessionMaps = () => {
        const cutoff = Date.now() - (24 * 60 * 60 * 1000);
        for (const [sid, entry] of pendingOrderSessions.entries()) {
            if (!entry || (entry.createdAt || 0) < cutoff) pendingOrderSessions.delete(sid);
        }
        for (const [sid, entry] of verifiedOrderSessions.entries()) {
            if (!entry || (entry.verifiedAt || 0) < cutoff) verifiedOrderSessions.delete(sid);
        }
    };

    const pruneStoreStripeMaps = (store) => {
        if (!store) return;
        const now = Date.now();
        const dayAgo = now - (24 * 60 * 60 * 1000);
        const weekAgo = now - (7 * 24 * 60 * 60 * 1000);
        if (store.pendingStripeOrders && typeof store.pendingStripeOrders === 'object') {
            for (const key of Object.keys(store.pendingStripeOrders)) {
                if ((store.pendingStripeOrders[key]?.createdAt || 0) < dayAgo) {
                    delete store.pendingStripeOrders[key];
                }
            }
        }
        if (store.verifiedStripeSessions && typeof store.verifiedStripeSessions === 'object') {
            for (const key of Object.keys(store.verifiedStripeSessions)) {
                if ((store.verifiedStripeSessions[key]?.verifiedAt || 0) < weekAgo) {
                    delete store.verifiedStripeSessions[key];
                }
            }
        }
    };

    const enforcePaymentRateLimit = (req, res, scope, maxPerIp, windowMs, extraStoreName = '') => {
        const clientIp = Logic.getClientIp(req);
        const ipCheck = Logic.checkRateLimit(`http:${scope}:ip:${clientIp}`, maxPerIp, windowMs);
        if (!ipCheck.allowed) {
            res.set('Retry-After', String(ipCheck.retryAfterSeconds));
            res.status(429).json({
                verified: false,
                error: `Πολλά αιτήματα πληρωμής. Παρακαλώ δοκιμάστε ξανά σε ${ipCheck.retryAfterSeconds} δευτερόλεπτα.`,
                retryAfterSeconds: ipCheck.retryAfterSeconds
            });
            return false;
        }
        if (extraStoreName) {
            const storeCheck = Logic.checkRateLimit(`http:${scope}:store:${extraStoreName}`, Math.max(maxPerIp * 3, 60), windowMs);
            if (!storeCheck.allowed) {
                res.set('Retry-After', String(storeCheck.retryAfterSeconds));
                res.status(429).json({
                    verified: false,
                    error: `Υψηλός φόρτος αιτημάτων πληρωμής. Δοκιμάστε ξανά σε ${storeCheck.retryAfterSeconds} δευτερόλεπτα.`,
                    retryAfterSeconds: storeCheck.retryAfterSeconds
                });
                return false;
            }
        }
        return true;
    };

    const handleCompletedCheckoutSession = async (session) => {
        if (!session || typeof session !== 'object') return;
        if (session.mode !== 'payment') return;
        if (session.payment_status !== 'paid') {
            console.log(`ℹ️ [Stripe Webhook] Ignoring checkout session ${session.id} with payment_status=${session.payment_status}`);
            return;
        }

        const sessionId = typeof session.id === 'string' ? session.id.trim() : '';
        if (!sessionId || !sessionId.startsWith('cs_')) return;

        const metadata = (session.metadata && typeof session.metadata === 'object') ? session.metadata : {};
        const rawStoreName = metadata.storeName ? String(metadata.storeName).toLowerCase().trim() : '';
        const paymentType = metadata.paymentType ? String(metadata.paymentType).trim() : '';
        const metaOrderId = metadata.orderId ? String(metadata.orderId).trim() : '';
        const amountTotalCents = Number(session.amount_total);

        if (!rawStoreName) {
            console.warn(`⚠️ [Stripe Webhook] checkout.session.completed (${sessionId}) missing metadata.storeName. Skipping.`);
            return;
        }
        if (!Number.isFinite(amountTotalCents) || amountTotalCents < 50) {
            console.warn(`⚠️ [Stripe Webhook] checkout.session.completed (${sessionId}) invalid amount_total=${session.amount_total}. Skipping.`);
            return;
        }

        // Αποτροπή ταυτόχρονης διπλής επεξεργασίας (in-flight lock)
        if (processingStripeSessions.has(sessionId)) {
            console.log(`ℹ️ [Stripe Webhook] Session ${sessionId} is already being processed. Skipping duplicate.`);
            return;
        }
        processingStripeSessions.add(sessionId);

        try {
            const store = await Logic.getStoreData(rawStoreName, db, storesData);
            if (!store) {
                console.warn(`⚠️ [Stripe Webhook] Store not found for ${rawStoreName} (session ${sessionId}).`);
                return;
            }
            if (!Array.isArray(store.orders)) store.orders = [];
            if (!store.verifiedStripeSessions) store.verifiedStripeSessions = {};
            pruneStoreStripeMaps(store);

            const paidAmountEur = Math.round(amountTotalCents) / 100;
            const paymentIntentId = typeof session.payment_intent === 'string'
                ? session.payment_intent
                : (session.payment_intent && session.payment_intent.id ? session.payment_intent.id : null);

            // --- CASE 1: QR Table Payment fallback ---
            if (paymentType === 'qr_payment' || (!paymentType && metaOrderId)) {
                if (!metaOrderId) return;
                const existingEntry = store.verifiedStripeSessions[sessionId];
                if (existingEntry && existingEntry.orderSubmitted) {
                    existingEntry.webhookConfirmed = true;
                    await Logic.saveStoreToFirebase(rawStoreName, db, storesData);
                    return;
                }

                const expectedAmount = metadata.expectedAmount ? parseFloat(metadata.expectedAmount) : null;
                if (Number.isFinite(expectedAmount) && expectedAmount > 0 && paidAmountEur + 0.05 < expectedAmount) {
                    console.error(`⛔ [Stripe Webhook] QR payment amount mismatch (${sessionId}): paid=${paidAmountEur}, expected=${expectedAmount}`);
                    return;
                }

                const order = store.orders.find(o => o.id == metaOrderId);
                if (order) {
                    if (!order.text || !order.text.includes('💳 PAID')) {
                        order.text = (order.text || '') + '\n💳 PAID (QR) ✅';
                        order.stripeSessionId = sessionId;
                        if (paymentIntentId) order.stripePaymentIntentId = paymentIntentId;
                        order.structured = Logic.buildOrderStructuredData(order, {
                            payment: {
                                paid: true,
                                method: 'qr',
                                source: 'stripe_webhook',
                                stripeSessionId: sessionId,
                                stripePaymentIntentId: paymentIntentId,
                                paidAt: Date.now()
                            }
                        });
                        Logic.updateStoreClients(rawStoreName, io, storesData, activeUsers, db);
                        Logic.notifyAdmin(rawStoreName, "ΠΛΗΡΩΜΗ QR 💳", `Η παραγγελία εξοφλήθηκε!`, null, "", metaOrderId, storesData, activeUsers, io, YOUR_DOMAIN, admin);
                    }
                }
                store.verifiedStripeSessions[sessionId] = {
                    verified: true,
                    verifiedAt: Date.now(),
                    amountTotal: amountTotalCents,
                    paymentIntentId,
                    orderSubmitted: true,
                    orderId: metaOrderId,
                    submittedBy: 'webhook',
                    webhookConfirmed: true,
                    paymentType: 'qr_payment'
                };
                await Logic.saveStoreToFirebase(rawStoreName, db, storesData);
                io.to(rawStoreName).emit('payment-confirmed', { orderId: metaOrderId });
                console.log(`✅ [Stripe Webhook] Confirmed QR payment for store=${rawStoreName}, orderId=${metaOrderId} (${sessionId})`);
                return;
            }

            // --- CASE 2: Online Order Payment fallback (Delivery / Pickup / Dine-In) ---
            if (paymentType !== 'order_payment') return;

            const existingSessionRecord = store.verifiedStripeSessions[sessionId];
            const existingOrderBySession = store.orders.find(o => o && o.stripeSessionId === sessionId);
            if ((existingSessionRecord && existingSessionRecord.orderSubmitted) || existingOrderBySession) {
                if (existingSessionRecord) {
                    existingSessionRecord.webhookConfirmed = true;
                } else if (existingOrderBySession) {
                    store.verifiedStripeSessions[sessionId] = {
                        verified: true,
                        verifiedAt: Date.now(),
                        amountTotal: amountTotalCents,
                        paymentIntentId,
                        orderSubmitted: true,
                        orderId: existingOrderBySession.id,
                        submittedBy: 'client',
                        webhookConfirmed: true
                    };
                }
                pendingOrderSessions.delete(sessionId);
                if (store.pendingStripeOrders && store.pendingStripeOrders[sessionId]) {
                    delete store.pendingStripeOrders[sessionId];
                }
                await Logic.saveStoreToFirebase(rawStoreName, db, storesData);
                console.log(`ℹ️ [Stripe Webhook] Order already recorded for session ${sessionId} (store=${rawStoreName}). Idempotency preserved.`);
                return;
            }

            const pending = pendingOrderSessions.get(sessionId)
                || (store.pendingStripeOrders && store.pendingStripeOrders[sessionId])
                || null;

            const expectedAmount = (pending && Number.isFinite(pending.amount))
                ? pending.amount
                : (metadata.expectedAmount ? parseFloat(metadata.expectedAmount) : null);

            if (Number.isFinite(expectedAmount) && expectedAmount > 0 && paidAmountEur + 0.05 < expectedAmount) {
                console.error(`⛔ [Stripe Webhook] Order payment amount mismatch (${sessionId}): paid=${paidAmountEur}, expected=${expectedAmount}. Refusing to record.`);
                return;
            }

            const pendingItems = pending && typeof pending.items === 'string' ? pending.items.trim() : '';
            const pendingOrderText = pending && typeof pending.orderText === 'string' ? pending.orderText.trim() : '';
            const pendingCustomerName = (pending && pending.customerName)
                || (metadata.customerName ? String(metadata.customerName).trim() : '')
                || 'Πελάτης';
            const fromLabel = pendingCustomerName.includes('(Πελάτης)') ? pendingCustomerName : `${pendingCustomerName} (Πελάτης)`;
            const existingOrderId = pending && pending.existingOrderId ? pending.existingOrderId : null;
            const pendingCustomerToken = (pending && typeof pending.customerToken === 'string' && pending.customerToken.trim())
                ? pending.customerToken.trim().slice(0, 512)
                : null;

            let recordedOrderId = null;
            let recordedOrderText = '';
            let needsClientDetails = false;

            if (existingOrderId) {
                const targetOrder = store.orders.find(o => o.id == existingOrderId);
                if (targetOrder && pendingItems) {
                    const lines = pendingItems.split('\n').filter(l => l.trim());
                    const markedLines = lines.map(l => `++ ${l}`).join('\n');
                    targetOrder.text += `\n${markedLines}\n💳 ΚΑΡΤΑ (PAID) ✅`;
                    targetOrder.status = 'pending';
                    targetOrder.stripeSessionId = sessionId;
                    if (paymentIntentId) targetOrder.stripePaymentIntentId = paymentIntentId;
                    if (pendingCustomerToken && !targetOrder.customerToken) targetOrder.customerToken = pendingCustomerToken;
                    targetOrder.structured = Logic.buildOrderStructuredData(targetOrder, {
                        payment: {
                            paid: true,
                            method: 'card',
                            source: 'stripe_webhook',
                            stripeSessionId: sessionId,
                            stripePaymentIntentId: paymentIntentId,
                            paidAt: Date.now()
                        }
                    });
                    recordedOrderId = targetOrder.id;
                    recordedOrderText = targetOrder.text;
                    Logic.reduceStock(store, rawStoreName, pendingItems, 'WEBHOOK-ADD-ITEMS', io, db, storesData);
                }
            }

            if (!recordedOrderId) {
                recordedOrderId = (pending && pending.orderId) ? pending.orderId : Date.now();
                if (store.orders.some(o => o.id == recordedOrderId)) {
                    recordedOrderId = Date.now() + Math.floor(Math.random() * 1000);
                }

                if (pendingOrderText) {
                    recordedOrderText = /\bPAID\b/i.test(pendingOrderText)
                        ? pendingOrderText
                        : `${pendingOrderText}\n💳 ΚΑΡΤΑ (PAID) ✅`;
                } else {
                    needsClientDetails = true;
                    const fallbackBody = pendingItems || `1 Online Παραγγελία:${paidAmountEur.toFixed(2)}`;
                    recordedOrderText = `[ONLINE ORDER 💳]\n👤 ${pendingCustomerName}\n💳 ΚΑΡΤΑ (PAID) ✅\n---\n${fallbackBody}`;
                }

                const newOrder = {
                    id: recordedOrderId,
                    text: recordedOrderText,
                    from: fromLabel,
                    status: 'pending',
                    store: rawStoreName,
                    stripeSessionId: sessionId,
                    stripePaymentIntentId: paymentIntentId,
                    paidViaWebhook: true,
                    needsClientDetails
                };
                if (pendingCustomerToken) newOrder.customerToken = pendingCustomerToken;
                newOrder.structured = Logic.buildOrderStructuredData(newOrder, {
                    orderType: pending && pending.orderMode ? pending.orderMode : undefined,
                    table: pending && pending.table ? pending.table : undefined,
                    covers: pending && pending.covers ? pending.covers : undefined,
                    payment: {
                        paid: true,
                        method: 'card',
                        source: 'stripe_webhook',
                        stripeSessionId: sessionId,
                        stripePaymentIntentId: paymentIntentId,
                        paidAt: Date.now()
                    }
                });

                store.orders.push(newOrder);
                Logic.reduceStock(store, rawStoreName, pendingItems || recordedOrderText, 'WEBHOOK-NEW-ORDER', io, db, storesData);

                let locationInfo = "";
                const addrMatch = recordedOrderText.match(/📍\s*(.+)/);
                if (addrMatch) locationInfo = addrMatch[1].trim();
                const zipMatch = recordedOrderText.match(/📮\s*T\.K\.:\s*(.+)/);
                if (zipMatch && zipMatch[1].trim() !== '-') locationInfo += ', ' + zipMatch[1].trim();

                const notifTitle = recordedOrderText.includes('[PICKUP') ? "NEO PICKUP 🛍️" : "ΝΕΑ ΠΑΡΑΓΓΕΛΙΑ 🍕";
                Logic.notifyAdmin(rawStoreName, notifTitle, `Από: ${fromLabel} (💳 Stripe)`, null, locationInfo, recordedOrderId, storesData, activeUsers, io, YOUR_DOMAIN, admin, false);
            }

            verifiedOrderSessions.set(sessionId, {
                storeName: rawStoreName,
                verifiedAt: Date.now(),
                orderSubmitted: true,
                submittedBy: 'webhook',
                orderId: recordedOrderId,
                clientConfirmed: false,
                needsClientDetails
            });

            store.verifiedStripeSessions[sessionId] = {
                verified: true,
                verifiedAt: Date.now(),
                amountTotal: amountTotalCents,
                paymentIntentId,
                orderSubmitted: true,
                submittedBy: 'webhook',
                webhookConfirmed: true,
                clientConfirmed: false,
                needsClientDetails,
                orderId: recordedOrderId,
                orderText: recordedOrderText,
                items: pendingItems || null
            };

            pendingOrderSessions.delete(sessionId);
            if (store.pendingStripeOrders && store.pendingStripeOrders[sessionId]) {
                delete store.pendingStripeOrders[sessionId];
            }

            await Logic.updateStoreClients(rawStoreName, io, storesData, activeUsers, db);
            console.log(`✅ [Stripe Webhook] Server-side fallback recorded PAID order #${recordedOrderId} for ${rawStoreName} (session ${sessionId}, ${paidAmountEur.toFixed(2)}€)`);
        } catch (err) {
            console.error(`❌ [Stripe Webhook] Error processing checkout.session.completed (${sessionId}):`, err);
        } finally {
            processingStripeSessions.delete(sessionId);
        }
    };

    const normalizeItemKey = (s) => s ? String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9α-ωΑ-Ω]/g, "").toLowerCase() : "";

    const calculateServerItemsTotal = (store, itemsText) => {
        if (!store || !Array.isArray(store.menu) || typeof itemsText !== 'string' || !itemsText.trim()) {
            return { matchedAll: false, total: null };
        }
        const menuItems = [];
        for (const cat of store.menu) {
            if (!cat || !Array.isArray(cat.items)) continue;
            for (const rawItem of cat.items) {
                if (typeof rawItem === 'object' && rawItem && rawItem.name) {
                    menuItems.push({
                        key: normalizeItemKey(rawItem.name),
                        price: parseFloat(rawItem.price) || 0,
                        extras: Array.isArray(rawItem.extras) ? rawItem.extras : []
                    });
                } else if (typeof rawItem === 'string' && rawItem.trim()) {
                    const lastColon = rawItem.lastIndexOf(':');
                    const name = lastColon !== -1 ? rawItem.substring(0, lastColon).trim() : rawItem.trim();
                    const price = lastColon !== -1 ? (parseFloat(rawItem.substring(lastColon + 1)) || 0) : 0;
                    menuItems.push({ key: normalizeItemKey(name), price, extras: [] });
                }
            }
        }
        if (menuItems.length === 0) return { matchedAll: false, total: null };

        const lines = itemsText.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length === 0) return { matchedAll: false, total: null };

        let total = 0;
        for (const line of lines) {
            let qty = 1;
            let rest = line;
            const qtyMatch = line.match(/^(\d+)(?:x|X)?\s+(.*)$/);
            if (qtyMatch) {
                qty = parseInt(qtyMatch[1], 10);
                rest = qtyMatch[2].trim();
            }
            if (!Number.isInteger(qty) || qty <= 0) return { matchedAll: false, total: null };

            let itemPart = rest;
            const lastColon = rest.lastIndexOf(':');
            if (lastColon !== -1) {
                const possiblePrice = rest.substring(lastColon + 1).trim();
                if (/^[\d.,]+$/.test(possiblePrice)) {
                    itemPart = rest.substring(0, lastColon).trim();
                }
            }

            let baseName = itemPart;
            let extraNames = [];
            const extrasMatch = itemPart.match(/^(.*?)\s*\(\+\s*(.+?)\)$/);
            if (extrasMatch) {
                baseName = extrasMatch[1].trim();
                extraNames = extrasMatch[2].split(',').map(x => x.trim()).filter(Boolean);
            }

            const baseKey = normalizeItemKey(baseName);
            const matchedItem = menuItems.find(mi => mi.key === baseKey);
            if (!matchedItem) return { matchedAll: false, total: null };

            let unitPrice = matchedItem.price;
            for (const exName of extraNames) {
                const exKey = normalizeItemKey(exName);
                const matchedExtra = matchedItem.extras.find(ex => ex && normalizeItemKey(ex.name) === exKey);
                if (!matchedExtra) return { matchedAll: false, total: null };
                unitPrice += (parseFloat(matchedExtra.price) || 0);
            }

            total += qty * unitPrice;
        }

        const rounded = Math.round(total * 100) / 100;
        return { matchedAll: rounded > 0, total: rounded };
    };

    // ✅ Stripe Webhook Endpoint (Πρέπει να δέχεται raw body)
    router.post('/webhook', express.raw({type: 'application/json'}), async (req, res) => {
        const sig = req.headers['stripe-signature'];
        let event;

        if (!stripe) {
            console.error('❌ [Stripe Webhook] Stripe is not configured (STRIPE_SECRET_KEY missing). Rejecting webhook.');
            return res.status(500).json({ error: 'Stripe is not configured.' });
        }

        if (STRIPE_WEBHOOK_SECRET) {
            if (!sig) {
                console.error('❌ [Stripe Webhook] Missing stripe-signature header. Rejecting unsigned payload.');
                return res.status(400).send('Webhook Error: Missing stripe-signature header.');
            }
            try {
                event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
            } catch (err) {
                console.error(`⚠️ [Stripe Webhook] Signature Verification Failed: ${err.message}`);
                return res.status(400).send(`Webhook Error: ${err.message}`);
            }
        } else {
            const allowUnsignedDev = process.env.NODE_ENV === 'development' && !process.env.RENDER && process.env.ALLOW_UNSIGNED_WEBHOOKS === 'true';
            if (!allowUnsignedDev) {
                console.error('❌ [Stripe Webhook] STRIPE_WEBHOOK_SECRET is not set! Refusing to process unverified webhook payload.');
                return res.status(500).json({ error: 'Webhook signature verification is not configured.' });
            }
            console.warn('⚠️ [Stripe Webhook] Development override active (ALLOW_UNSIGNED_WEBHOOKS=true). Parsing unsigned payload.');
            try {
                const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body;
                event = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
            } catch (err) {
                console.error(`⚠️ [Stripe Webhook] Invalid JSON payload: ${err.message}`);
                return res.status(400).send(`Webhook Error: ${err.message}`);
            }
        }

        if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
            await handleCompletedCheckoutSession(event.data && event.data.object);
        }

        if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
            const subscription = event.data.object;
            const status = subscription.status; 
            const customerId = subscription.customer;

            try {
                const customer = await stripe.customers.retrieve(customerId);
                if (customer && customer.email) {
                    const storeName = customer.email.toLowerCase().trim();
                    console.log(`🔔 Subscription Update for ${storeName}: ${status}`);

                    if (status === 'past_due' || status === 'unpaid' || status === 'canceled') {
                        io.to(storeName).emit('force-logout'); 
                        io.to(storeName).emit('subscription-status-change', { status: status, msg: "Η συνδρομή έληξε ή απέτυχε η χρέωση." });
                    }
                }
            } catch (e) { console.error("Webhook Logic Error:", e); }
        }

        res.json({received: true});
    });

    // ✅ Body parsing μόνο για τα υπόλοιπα REST API του Stripe
    router.use(express.json());
    router.use(express.urlencoded({ extended: true }));

    // ✅ Public Stripe Publishable Key endpoint (safe fallback για frontend)
    router.get('/stripe-config', (req, res) => {
        res.json({ publishableKey: STRIPE_PUBLISHABLE_KEY || '' });
    });

    /* ---------------- STRIPE CONNECT OAUTH ---------------- */
    router.get('/connect-stripe', (req, res) => {
        const state = "BellGo_Store";
        if (!STRIPE_CLIENT_ID) return res.status(500).send("<h1>❌ Stripe Connect is not configured.</h1>");
        const url = `https://connect.stripe.com/oauth/authorize?response_type=code&client_id=${STRIPE_CLIENT_ID}&scope=read_write&state=${state}`;
        res.redirect(url);
    });

    router.get('/stripe-connect-callback', async (req, res) => {
        const { code, error } = req.query;
        if (error || !code) return res.send("<h1>❌ Σφάλμα Stripe.</h1>");
        try {
            const response = await stripe.oauth.token({ grant_type: 'authorization_code', code: code });
            const stripeId = response.stripe_user_id || '';
            res.send(`
                <h1>✅ Επιτυχία!</h1>
                <p>Σύνδεση επιτυχής. Επιστροφή...</p>
                <script>
                    localStorage.setItem('temp_stripe_connect_id', ${JSON.stringify(String(stripeId))});
                    setTimeout(() => window.location.href='/premium.html', 1000);
                </script>
            `);
        } catch (err) { res.status(500).send("Error connecting Stripe account: " + Logic.escapeHtml(err.message)); }
    });

    /* ---------------- STRIPE PAYMENTS & QR ---------------- */
    router.post('/connection-token', async (req, res) => {
      if (!stripe) return res.status(500).send({ error: "Stripe is not configured." });
      const { storeName } = req.body; 
      let stripeOptions = undefined;

      if (storeName) {
          const data = await Logic.getStoreData(storeName, db, storesData);
          if (data && data.settings && data.settings.stripeConnectId) {
              stripeOptions = { stripeAccount: data.settings.stripeConnectId };
          }
      }

      try {
        let connectionToken = await stripe.terminal.connectionTokens.create({}, stripeOptions);
        res.json({ secret: connectionToken.secret });
      } catch (error) {
        console.error("Stripe Connection Token Error:", error);
        res.status(500).send({ error: error.message });
      }
    });

    router.post('/capture-payment', async (req, res) => {
      if (!stripe) return res.status(500).send({ error: "Stripe is not configured." });
      const { paymentIntentId, storeName } = req.body;
      if (!paymentIntentId) return res.status(400).send({ error: "Missing paymentIntentId." });
      let stripeOptions = undefined;

      if (storeName) {
          const data = await Logic.getStoreData(storeName, db, storesData);
          if (data && data.settings && data.settings.stripeConnectId) {
              stripeOptions = { stripeAccount: data.settings.stripeConnectId };
          }
      }

      try {
        const intent = await stripe.paymentIntents.capture(paymentIntentId, {}, stripeOptions);
        res.send(intent);
      } catch (error) {
        res.status(500).send({ error: error.message });
      }
    });

    router.post('/check-subscription', async (req, res) => {
        const { email } = req.body;
        if (!email) return res.json({ active: false });

        const storeName = email.toLowerCase().trim();
        const storeData = await Logic.getStoreData(storeName, db, storesData);
        
        let manualFeatures = {};
        let hasManualActive = false;
        if (storeData && storeData.settings && storeData.settings.features) {
            manualFeatures = storeData.settings.features;
            // ✅ FIX: Ελέγχουμε ΜΟΝΟ τα πραγματικά πακέτα συνδρομών (αγνοούμε τα config όπως warnOnBackground)
            const subKeys = ['pack_chat', 'pack_manager', 'pack_delivery', 'pack_tables', 'pack_pos', 'pack_loyalty'];
            hasManualActive = subKeys.some(key => manualFeatures[key] === true);
        }

        if (!stripe) {
            if (hasManualActive) {
                return res.json({ active: true, plan: 'custom', features: manualFeatures, storeId: email, exists: true });
            }
            return res.json({ active: false, error: "Stripe is not configured." });
        }

        try {
            const customers = await stripe.customers.search({ query: `email:'${email}'` });
            if (customers.data.length === 0) {
                if (hasManualActive) {
                    return res.json({ active: true, plan: 'custom', features: manualFeatures, storeId: email, exists: true });
                }
                return res.json({ active: false, msg: "User not found", exists: false });
            }
            
            const subscriptions = await stripe.subscriptions.list({ customer: customers.data[0].id });
            
            let planType = 'basic';
            let activeFeatures = { ...manualFeatures }; 
            
            const activeSub = subscriptions.data.find(s => s.status === 'active' || s.status === 'trialing');

            if (activeSub) {
                activeSub.items.data.forEach(item => {
                        const priceId = item.price.id;
                        if (PRICE_PREMIUM && priceId === PRICE_PREMIUM) planType = 'premium';
                        if (FEATURE_PRICES[priceId]) {
                            activeFeatures[FEATURE_PRICES[priceId]] = true;
                            if (FEATURE_PRICES[priceId] !== 'pack_chat') planType = 'premium';
                        }
                        
                        // 🎁 PROMO PACK: Ενεργοποιεί τα πάντα ΕΚΤΟΣ από POS
                        if (PRICE_PROMO && priceId === PRICE_PROMO) {
                            planType = 'premium';
                            activeFeatures['pack_chat'] = true;
                            activeFeatures['pack_manager'] = true;
                            activeFeatures['pack_delivery'] = true;
                            activeFeatures['pack_tables'] = true;
                            activeFeatures['pack_loyalty'] = true;
                        }
                });

                if (storeData) {
                    storeData.settings.features = activeFeatures;
                    storeData.settings.plan = planType;
                    Logic.saveStoreToFirebase(storeName, db, storesData);
                }

                return res.json({ active: true, plan: planType, features: activeFeatures, storeId: email, exists: true });
            } else { 
                if (hasManualActive) {
                    return res.json({ active: true, plan: 'custom', features: activeFeatures, storeId: email, exists: true });
                }
                
                const pastDueSub = subscriptions.data.find(s => s.status === 'past_due' || s.status === 'unpaid');
                if (pastDueSub) return res.json({ active: false, exists: true, status: 'past_due' });

                return res.json({ active: false, exists: true, status: 'none' }); 
            }
        } catch (e) { 
            if (hasManualActive) {
                return res.json({ active: true, plan: 'custom', features: manualFeatures, storeId: email, exists: true });
            }
            res.json({ active: false, error: e.message }); 
        }
    });

    router.post('/create-checkout-session', async (req, res) => {
        const { email, plan, priceIds, isNative, returnUrl } = req.body; 
        let line_items = [];

        if (priceIds && Array.isArray(priceIds) && priceIds.length > 0) {
            priceIds.forEach(pid => line_items.push({ price: pid, quantity: 1 }));
        } else if (plan) {
            if (plan === 'loyalty') {
                const loyaltyPid = Object.keys(FEATURE_PRICES).find(k => FEATURE_PRICES[k] === 'pack_loyalty');
                if (loyaltyPid) line_items.push({ price: loyaltyPid, quantity: 1 });
            } else if (plan === 'promo') {
                line_items.push({ price: PRICE_PROMO, quantity: 1 });
            } else {
                line_items.push({ price: (plan === 'premium' ? PRICE_PREMIUM : PRICE_BASIC), quantity: 1 });
            }
        }
        if (line_items.length === 0) return res.status(400).json({ error: "No packages selected." });

        const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
        const host = req.get('host');
        let returnDomain = isNative ? `bellgoapp://${host}` : `${protocol}://${host}`;
        const finalReturnUrl = returnUrl ? `${returnDomain}${returnUrl}` : `${returnDomain}/login.html`;

        try {
            const session = await stripe.checkout.sessions.create({
                line_items: line_items, 
                mode: 'subscription',
                customer_email: email,
                success_url: `${finalReturnUrl}?session_id={CHECKOUT_SESSION_ID}&email=${encodeURIComponent(email)}`,
                cancel_url: finalReturnUrl,
            });
            res.json({ url: session.url });
        } catch(e) { 
            console.error("❌ Stripe Checkout Error:", e.message);
            res.status(500).json({ error: e.message }); 
        }
    });

    router.post('/create-order-payment', async (req, res) => {
        if (!stripe) return res.status(500).json({ error: "Το Stripe δεν έχει ρυθμιστεί στον server." });
        const { amount, storeName, items, isNative, orderText, customerName, existingOrderId, orderMode, table, covers, orderId, customerToken } = req.body || {};
        if (!storeName || typeof storeName !== 'string' || !storeName.trim()) {
            return res.status(400).json({ error: "Λείπει το όνομα καταστήματος." });
        }

        const normalizedStoreName = storeName.toLowerCase().trim();
        // ✅ Rate Limiting: 20 αιτήματα ανά 10 λεπτά ανά IP (ασφαλές και για κοινό Wi-Fi καταστήματος)
        if (!enforcePaymentRateLimit(req, res, 'create-order-payment', 20, 10 * 60 * 1000, normalizedStoreName)) {
            return;
        }

        const parsedAmount = parseFloat(amount);
        if (!Number.isFinite(parsedAmount) || parsedAmount < 0.5) {
            return res.status(400).json({ error: "Μη έγκυρο ποσό πληρωμής (ελάχιστο 0.50€)." });
        }

        const data = await Logic.getStoreData(normalizedStoreName, db, storesData);
        const shopStripeId = data && data.settings && typeof data.settings.stripeConnectId === 'string'
            ? data.settings.stripeConnectId.trim()
            : '';
        if (!shopStripeId) return res.status(400).json({ error: "Το κατάστημα δεν έχει συνδέσει τραπεζικό λογαριασμό (Stripe ID)." }); 

        // ✅ Υπολογισμός έγκυρου ποσού από το μενού του server όπου όλα τα είδη αντιστοιχούν στον κατάλογο
        let finalAmount = parsedAmount;
        if (typeof items === 'string' && items.trim()) {
            const serverCalc = calculateServerItemsTotal(data, items);
            if (serverCalc.matchedAll && serverCalc.total >= 0.5) {
                if (Math.abs(serverCalc.total - parsedAmount) > 0.05) {
                    console.warn(`⚠️ [ORDER PAYMENT] Amount mismatch for ${normalizedStoreName}: client=${parsedAmount}, server=${serverCalc.total}. Using server menu total.`);
                }
                finalAmount = serverCalc.total;
            }
        }
        
        const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
        const host = req.get('host');
        let returnDomain = isNative ? `bellgoapp://${host}` : `${protocol}://${host}`;

        const itemsStr = typeof items === 'string' ? items.slice(0, 6000) : '';
        const orderTextStr = typeof orderText === 'string' ? orderText.slice(0, 8000) : '';
        const safeCustomerName = typeof customerName === 'string' ? customerName.trim().slice(0, 100) : '';
        const safeOrderMode = typeof orderMode === 'string' ? orderMode.trim().slice(0, 30) : '';
        const safeTable = table !== undefined && table !== null ? String(table).trim().slice(0, 30) : '';
        const safeCovers = covers !== undefined && covers !== null && !isNaN(parseInt(covers, 10)) ? parseInt(covers, 10) : null;
        const safeExistingOrderId = existingOrderId ? String(existingOrderId).trim().slice(0, 64) : null;
        const safeOrderId = (orderId && (typeof orderId === 'number' || typeof orderId === 'string')) ? orderId : null;
        const safeCustomerToken = (typeof customerToken === 'string' && customerToken.trim()) ? customerToken.trim().slice(0, 512) : null;
        const dataQuery = (itemsStr && itemsStr.length <= 1500) ? `&data=${encodeURIComponent(itemsStr)}` : '';

        try {
            const session = await stripe.checkout.sessions.create({
                payment_method_types: ['card'],
                line_items: [{
                    price_data: {
                        currency: 'eur',
                        product_data: { name: 'Παραγγελία Delivery', description: `Κατάστημα: ${(data.settings && data.settings.name) || normalizedStoreName}` },
                        unit_amount: Math.round(finalAmount * 100),
                    },
                    quantity: 1,
                }],
                mode: 'payment',
                metadata: {
                    storeName: normalizedStoreName,
                    paymentType: 'order_payment',
                    expectedAmount: finalAmount.toFixed(2),
                    ...(safeCustomerName ? { customerName: safeCustomerName } : {})
                },
                payment_intent_data: { transfer_data: { destination: shopStripeId } },
                success_url: `${returnDomain}/shop/${encodeURIComponent(storeName)}/?payment_status=success&session_id={CHECKOUT_SESSION_ID}${dataQuery}`, 
                cancel_url: `${returnDomain}/shop/${encodeURIComponent(storeName)}/?payment_status=cancel`,
            });

            cleanupSessionMaps();
            const pendingPayload = {
                storeName: normalizedStoreName,
                items: itemsStr,
                orderText: orderTextStr,
                customerName: safeCustomerName,
                orderMode: safeOrderMode || null,
                table: safeTable || null,
                covers: safeCovers,
                existingOrderId: safeExistingOrderId,
                orderId: safeOrderId,
                customerToken: safeCustomerToken,
                amount: finalAmount,
                createdAt: Date.now()
            };
            pendingOrderSessions.set(session.id, pendingPayload);

            // ✅ Αποθήκευση εκκρεμούς συνεδρίας και στο store doc ώστε το webhook fallback να λειτουργεί και μετά από restart
            if (data) {
                if (!data.pendingStripeOrders) data.pendingStripeOrders = {};
                pruneStoreStripeMaps(data);
                data.pendingStripeOrders[session.id] = pendingPayload;
                Logic.saveStoreToFirebase(normalizedStoreName, db, storesData);
            }

            res.json({ url: session.url });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // ✅ Server-side επιβεβαίωση Stripe Checkout Session πριν καταχωρηθεί η παραγγελία ως PAID
    router.post('/verify-order-payment', async (req, res) => {
        if (!stripe) {
            return res.status(500).json({ verified: false, error: "Το Stripe δεν έχει ρυθμιστεί στον server." });
        }

        if (!enforcePaymentRateLimit(req, res, 'verify-order-payment', 30, 10 * 60 * 1000)) {
            return;
        }

        const { sessionId, storeName } = req.body || {};
        if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim().startsWith('cs_')) {
            return res.status(400).json({ verified: false, error: "Λείπει ή δεν είναι έγκυρο το αναγνωριστικό συνεδρίας πληρωμής (session_id)." });
        }
        if (!storeName || typeof storeName !== 'string' || !storeName.trim()) {
            return res.status(400).json({ verified: false, error: "Λείπει το όνομα καταστήματος." });
        }

        const cleanSessionId = sessionId.trim();
        const normalizedStoreName = storeName.toLowerCase().trim();
        const store = await Logic.getStoreData(normalizedStoreName, db, storesData);

        if (store && store.verifiedStripeSessions && store.verifiedStripeSessions[cleanSessionId]) {
            const existing = store.verifiedStripeSessions[cleanSessionId];
            // ✅ Αν η παραγγελία έχει ήδη καταγραφεί server-side από το Stripe webhook πριν επιστρέψει ο browser,
            // επιστρέφουμε επιβεβαίωση μία φορά ώστε το UI του πελάτη να συγχρονιστεί χωρίς διπλή καταχώρηση
            if (existing.orderSubmitted && existing.submittedBy === 'webhook' && !existing.clientConfirmed) {
                existing.clientConfirmed = true;
                const memEntry = verifiedOrderSessions.get(cleanSessionId);
                if (memEntry) memEntry.clientConfirmed = true;
                await Logic.saveStoreToFirebase(normalizedStoreName, db, storesData);
                return res.json({
                    verified: true,
                    alreadyRecorded: true,
                    sessionId: cleanSessionId,
                    orderId: existing.orderId || null,
                    orderText: existing.orderText || null,
                    paymentIntentId: existing.paymentIntentId || null,
                    amountTotal: (existing.amountTotal || 0) / 100,
                    items: existing.items || null
                });
            }
            return res.status(409).json({
                verified: false,
                alreadyUsed: true,
                error: "Αυτή η πληρωμή έχει ήδη επιβεβαιωθεί."
            });
        }

        try {
            const session = await stripe.checkout.sessions.retrieve(cleanSessionId);
            if (!session || session.payment_status !== 'paid') {
                return res.status(402).json({
                    verified: false,
                    status: session ? session.payment_status : 'unknown',
                    error: "Η πληρωμή δεν έχει ολοκληρωθεί στο Stripe."
                });
            }
            if (session.mode !== 'payment') {
                return res.status(400).json({ verified: false, error: "Μη έγκυρος τύπος συνεδρίας πληρωμής." });
            }
            if (session.metadata) {
                if (session.metadata.paymentType && session.metadata.paymentType !== 'order_payment') {
                    return res.status(400).json({ verified: false, error: "Η συνεδρία δεν αντιστοιχεί σε πληρωμή παραγγελίας." });
                }
                if (session.metadata.storeName && String(session.metadata.storeName).toLowerCase().trim() !== normalizedStoreName) {
                    return res.status(400).json({ verified: false, error: "Η συνεδρία πληρωμής δεν αντιστοιχεί σε αυτό το κατάστημα." });
                }
            }

            // Επανέλεγχος μετά το await σε περίπτωση που πρόλαβε να τρέξει το webhook
            if (store && store.verifiedStripeSessions && store.verifiedStripeSessions[cleanSessionId]) {
                const existing = store.verifiedStripeSessions[cleanSessionId];
                if (existing.orderSubmitted && existing.submittedBy === 'webhook' && !existing.clientConfirmed) {
                    existing.clientConfirmed = true;
                    await Logic.saveStoreToFirebase(normalizedStoreName, db, storesData);
                    return res.json({
                        verified: true,
                        alreadyRecorded: true,
                        sessionId: cleanSessionId,
                        orderId: existing.orderId || null,
                        orderText: existing.orderText || null,
                        paymentIntentId: existing.paymentIntentId || session.payment_intent || null,
                        amountTotal: (existing.amountTotal || session.amount_total || 0) / 100,
                        items: existing.items || null
                    });
                }
            }

            cleanupSessionMaps();
            const pending = pendingOrderSessions.get(cleanSessionId)
                || (store && store.pendingStripeOrders && store.pendingStripeOrders[cleanSessionId])
                || null;

            verifiedOrderSessions.set(cleanSessionId, {
                storeName: normalizedStoreName,
                verifiedAt: Date.now(),
                orderSubmitted: false
            });

            if (store) {
                if (!store.verifiedStripeSessions) store.verifiedStripeSessions = {};
                pruneStoreStripeMaps(store);
                store.verifiedStripeSessions[cleanSessionId] = {
                    verified: true,
                    verifiedAt: Date.now(),
                    amountTotal: session.amount_total || 0,
                    paymentIntentId: session.payment_intent || null,
                    orderSubmitted: false
                };
                Logic.saveStoreToFirebase(normalizedStoreName, db, storesData);
            }

            return res.json({
                verified: true,
                sessionId: cleanSessionId,
                paymentIntentId: session.payment_intent || null,
                amountTotal: (session.amount_total || 0) / 100,
                items: pending && pending.items ? pending.items : null
            });
        } catch (err) {
            console.error(`❌ [Order Payment Verify] Stripe session retrieve failed (${cleanSessionId}):`, err.message);
            return res.status(400).json({ verified: false, error: "Αποτυχία επαλήθευσης πληρωμής με το Stripe." });
        }
    });

    router.post('/create-qr-payment', async (req, res) => {
        if (!stripe) return res.status(500).json({ error: "Το Stripe δεν έχει ρυθμιστεί στον server." });
        if (!enforcePaymentRateLimit(req, res, 'create-qr-payment', 40, 10 * 60 * 1000)) {
            return;
        }
        const { amount, storeName, orderId, isNative } = req.body; 
        const parsedAmount = parseFloat(amount);
        if (!storeName || !orderId || isNaN(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ error: "Μη έγκυρα στοιχεία πληρωμής." });
        }
        const normalizedStoreName = String(storeName).toLowerCase().trim();
        const data = await Logic.getStoreData(normalizedStoreName, db, storesData);
        const shopStripeId = data && data.settings ? data.settings.stripeConnectId : null;
        if (!shopStripeId) return res.status(400).json({ error: "Το κατάστημα δεν έχει συνδέσει Stripe." });
        
        const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
        const host = req.get('host');
        let returnDomain = isNative ? `bellgoapp://${host}` : `${protocol}://${host}`;

        try {
            const session = await stripe.checkout.sessions.create({
                payment_method_types: ['card'],
                line_items: [{
                    price_data: {
                        currency: 'eur',
                        product_data: { name: `Παραγγελία #${orderId}`, description: 'Πληρωμή στο τραπέζι' },
                        unit_amount: Math.round(parsedAmount * 100),
                    },
                    quantity: 1,
                }],
                mode: 'payment',
                metadata: {
                    storeName: normalizedStoreName,
                    orderId: String(orderId),
                    paymentType: 'qr_payment',
                    expectedAmount: parsedAmount.toFixed(2)
                },
                payment_intent_data: { transfer_data: { destination: shopStripeId } },
                success_url: `${returnDomain}/qr-payment-success?store=${encodeURIComponent(normalizedStoreName)}&orderId=${encodeURIComponent(orderId)}&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${returnDomain}/qr-payment-cancel`,
            });
            res.json({ url: session.url });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    router.get('/qr-payment-success', async (req, res) => {
        const { store, orderId, session_id } = req.query;
        const renderErrorPage = (statusCode, title, msg) => {
            return res.status(statusCode).send(`
                <html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>body{background:#f4f6f8;color:#1f2937;font-family:sans-serif;text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;padding:20px;}</style></head><body>
                    <div style="font-size:60px;">⚠️</div>
                    <h1 style="color:#EF4444;">${Logic.escapeHtml(title)}</h1>
                    <p>${Logic.escapeHtml(msg)}</p>
                </body></html>
            `);
        };

        if (!store || !orderId) {
            return renderErrorPage(400, "Μη έγκυρο αίτημα", "Λείπουν τα στοιχεία της παραγγελίας.");
        }

        const normalizedStoreName = String(store).toLowerCase().trim();
        const cleanSessionId = typeof session_id === 'string' ? session_id.trim() : '';
        let verifiedSession = null;

        if (stripe) {
            if (!cleanSessionId) {
                console.warn(`⚠️ [QR Payment] Rejected unverified /qr-payment-success without session_id (store=${normalizedStoreName}, orderId=${orderId})`);
                return renderErrorPage(400, "Αδυναμία επαλήθευσης", "Λείπει το αναγνωριστικό συνεδρίας πληρωμής (session_id).");
            }
            try {
                const session = await stripe.checkout.sessions.retrieve(cleanSessionId);
                if (!session || session.payment_status !== 'paid') {
                    console.warn(`⚠️ [QR Payment] Session ${cleanSessionId} not paid (status=${session ? session.payment_status : 'unknown'}) for store=${normalizedStoreName}, orderId=${orderId}`);
                    return renderErrorPage(402, "Η πληρωμή δεν ολοκληρώθηκε", "Η κατάσταση της πληρωμής δεν έχει επιβεβαιωθεί από το Stripe.");
                }
                if (session.metadata) {
                    if (session.metadata.orderId && String(session.metadata.orderId) !== String(orderId)) {
                        console.warn(`⚠️ [QR Payment] orderId mismatch: query=${orderId}, session=${session.metadata.orderId}`);
                        return renderErrorPage(400, "Ασυμφωνία στοιχείων", "Η συνεδρία πληρωμής δεν αντιστοιχεί σε αυτή την παραγγελία.");
                    }
                    if (session.metadata.storeName && String(session.metadata.storeName).toLowerCase().trim() !== normalizedStoreName) {
                        console.warn(`⚠️ [QR Payment] store mismatch: query=${normalizedStoreName}, session=${session.metadata.storeName}`);
                        return renderErrorPage(400, "Ασυμφωνία καταστήματος", "Η συνεδρία πληρωμής δεν αντιστοιχεί σε αυτό το κατάστημα.");
                    }
                }
                verifiedSession = session;
            } catch (err) {
                console.error(`❌ [QR Payment] Stripe session retrieve failed (${cleanSessionId}):`, err.message);
                return renderErrorPage(400, "Σφάλμα επαλήθευσης", "Δεν ήταν δυνατή η επαλήθευση της πληρωμής με το Stripe.");
            }
        } else {
            console.warn('⚠️ [QR Payment] Stripe is not configured; cannot verify session_id.');
        }

        if (cleanSessionId && processingStripeSessions.has(cleanSessionId)) {
            console.log(`ℹ️ [QR Payment] Session ${cleanSessionId} is already being processed by webhook. Skipping duplicate mutations.`);
        } else {
            if (cleanSessionId) processingStripeSessions.add(cleanSessionId);
            try {
                const data = await Logic.getStoreData(normalizedStoreName, db, storesData);
                const alreadyRecorded = Boolean(
                    cleanSessionId &&
                    data &&
                    data.verifiedStripeSessions &&
                    data.verifiedStripeSessions[cleanSessionId] &&
                    data.verifiedStripeSessions[cleanSessionId].orderSubmitted
                );

                if (!alreadyRecorded) {
                    const order = (data && Array.isArray(data.orders)) ? data.orders.find(o => o.id == orderId) : null;
                    if (order) {
                         if (!order.text || !order.text.includes('💳 PAID')) {
                             order.text = (order.text || '') + '\n💳 PAID (QR) ✅';
                             if (cleanSessionId) order.stripeSessionId = cleanSessionId;
                             if (verifiedSession && verifiedSession.payment_intent) order.stripePaymentIntentId = String(verifiedSession.payment_intent);
                             order.structured = Logic.buildOrderStructuredData(order, {
                                 payment: {
                                     paid: true,
                                     method: 'qr',
                                     source: 'stripe_qr',
                                     stripeSessionId: cleanSessionId || null,
                                     stripePaymentIntentId: (verifiedSession && verifiedSession.payment_intent) ? String(verifiedSession.payment_intent) : null,
                                     paidAt: Date.now()
                                 }
                             });
                             Logic.updateStoreClients(normalizedStoreName, io, storesData, activeUsers, db);
                             // ✅ FIX: Σωστή σειρά παραμέτρων στο notifyAdmin
                             Logic.notifyAdmin(normalizedStoreName, "ΠΛΗΡΩΜΗ QR 💳", `Η παραγγελία εξοφλήθηκε!`, null, "", orderId, storesData, activeUsers, io, YOUR_DOMAIN, admin);
                         }
                    }
                    if (data && cleanSessionId) {
                        if (!data.verifiedStripeSessions) data.verifiedStripeSessions = {};
                        data.verifiedStripeSessions[cleanSessionId] = {
                            ...(data.verifiedStripeSessions[cleanSessionId] || {}),
                            verified: true,
                            verifiedAt: Date.now(),
                            amountTotal: (verifiedSession && verifiedSession.amount_total) || 0,
                            paymentIntentId: (verifiedSession && verifiedSession.payment_intent) || null,
                            orderSubmitted: true,
                            submittedBy: 'qr_redirect',
                            orderId: String(orderId),
                            paymentType: 'qr_payment'
                        };
                        await Logic.saveStoreToFirebase(normalizedStoreName, db, storesData);
                    }
                    io.to(normalizedStoreName).emit('payment-confirmed', { orderId: orderId });
                }
            } finally {
                if (cleanSessionId) processingStripeSessions.delete(cleanSessionId);
            }
        }

        res.send(`
            <html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>body{background:#f4f6f8;color:#1f2937;font-family:sans-serif;text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;padding:20px;}</style></head><body>
                <div style="font-size:60px;">✅</div>
                <h1 style="color:#10B981;">Επιτυχία!</h1>
                <p>Η πληρωμή ολοκληρώθηκε.</p>
                <div style="margin-top:30px;padding:15px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;color:#1f2937;font-weight:bold;box-shadow:0 4px 15px rgba(0,0,0,0.05);">
                    ΜΗΝ ΞΕΧΑΣΕΤΕ ΝΑ ΖΗΤΗΣΕΤΕ ΤΟ ΝΟΜΙΜΟ ΠΑΡΑΣΤΑΤΙΚΟ (ΑΠΟΔΕΙΞΗ)
                </div>
            </body></html>
        `);
    });

    router.get('/qr-payment-cancel', (req, res) => {
        res.send(`<html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>body{background:#f4f6f8;color:#1f2937;font-family:sans-serif;text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;}</style></head><body><h1 style="color:#EF4444;">❌ Ακύρωση</h1><p>Η πληρωμή δεν ολοκληρώθηκε.</p></body></html>`);
    });

    return router;
};