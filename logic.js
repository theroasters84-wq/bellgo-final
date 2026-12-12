const path = require('path');
const crypto = require('crypto');

const PIN_RESET_TTL_MS = 20 * 60 * 1000; // 20 λεπτά
const SCRYPT_PREFIX = 'scrypt';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;

// ✅ In-memory Rate Limiter buckets (με αυτόματο cleanup για αποφυγή memory leaks)
const rateLimitBuckets = new Map();
const RATE_LIMIT_MAX_BUCKETS = 20000;

const cleanupRateLimitBuckets = () => {
    const now = Date.now();
    for (const [key, entry] of rateLimitBuckets.entries()) {
        if (!entry || now >= entry.resetAt) {
            rateLimitBuckets.delete(key);
        }
    }
};

const rateLimitCleanupTimer = setInterval(cleanupRateLimitBuckets, 5 * 60 * 1000);
if (typeof rateLimitCleanupTimer.unref === 'function') {
    rateLimitCleanupTimer.unref();
}

const hashResetToken = (token) => {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
};

const safeTimingEqualHex = (hexA, hexB) => {
    if (typeof hexA !== 'string' || typeof hexB !== 'string' || hexA.length !== hexB.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(hexA, 'hex'), Buffer.from(hexB, 'hex'));
    } catch (e) {
        return false;
    }
};

const safeTimingEqualUtf8 = (strA, strB) => {
    const bufA = Buffer.from(String(strA), 'utf8');
    const bufB = Buffer.from(String(strB), 'utf8');
    if (bufA.length !== bufB.length) return false;
    try {
        return crypto.timingSafeEqual(bufA, bufB);
    } catch (e) {
        return false;
    }
};

const scryptAsync = (password, salt, keylen, options) => {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
            if (err) return reject(err);
            resolve(derivedKey);
        });
    });
};

const normalizeTextKey = (s) => {
    return s ? String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9α-ωΑ-Ω]/g, "").toLowerCase() : "";
};

const defaultSettings = { 
    name: "BellGo Delivery", 
    pin: null, 
    adminEmail: "", 
    adminPin: null, // ✅ NEW: Admin Lock PIN
    statusCustomer: true, 
    statusStaff: true,
    resetTime: "04:00",
    stripeConnectId: "",
    coverPrice: 0, 
    googleMapsUrl: "", 
    autoPrint: false, 
    printerEnabled: true, 
    autoClosePrint: false, 
    plan: 'basic', 
    visibility: 'public', 
    staffCharge: false, 
    reservationsEnabled: false, 
    totalTables: 0, 
    einvoicing: {}, 
    whitelistEnabled: false,
    pos: { provider: '', id: '', key: '' }, 
    cashRegButtons: [], 
    reward: { enabled: false, gift: "Δωρεάν Προϊόν", target: 5 }, 
    features: {
        pack_chat: false,
        pack_manager: false,
        pack_delivery: false,
        pack_tables: false,
        pack_pos: false,
        pack_loyalty: false
    }
}; 

module.exports = {
    defaultSettings,

    escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;')
            .replace(/`/g, '&#96;');
    },

    normalizeRole(role, fallback = 'waiter') {
        if (!role || typeof role !== 'string') return fallback;
        const r = role.toLowerCase().trim();
        if (r === 'admin' || r === 'administrator') return 'admin';
        if (r === 'kitchen' || r === 'staff_kitchen') return 'kitchen';
        if (r === 'driver' || r === 'staff_driver') return 'driver';
        if (r === 'waiter' || r === 'staff_waiter' || r === 'staff') return 'waiter';
        if (r === 'customer') return 'customer';
        return fallback;
    },

    isAdminRole(role) {
        return this.normalizeRole(role, '') === 'admin';
    },

    isStaffRole(role) {
        const normalized = this.normalizeRole(role, '');
        return normalized === 'admin' || normalized === 'kitchen' || normalized === 'waiter' || normalized === 'driver';
    },

    cleanupExpiredResetTokens(store) {
        if (!store || !store.pinResetTokens || typeof store.pinResetTokens !== 'object') return;
        const now = Date.now();
        for (const key of Object.keys(store.pinResetTokens)) {
            const entry = store.pinResetTokens[key];
            if (!entry || !entry.expiresAt || now > entry.expiresAt) {
                delete store.pinResetTokens[key];
            }
        }
    },

    createPinResetToken(store, type = 'pin', ttlMs = PIN_RESET_TTL_MS) {
        if (!store) return null;
        if (!store.pinResetTokens || typeof store.pinResetTokens !== 'object') {
            store.pinResetTokens = {};
        }
        this.cleanupExpiredResetTokens(store);
        const token = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashResetToken(token);
        const expiresAt = Date.now() + ttlMs;
        // Ένα ενεργό token ανά τύπο ('pin' / 'adminPin') ώστε να ακυρώνεται το προηγούμενο αν ζητηθεί νέο
        store.pinResetTokens[type] = {
            tokenHash,
            type,
            createdAt: Date.now(),
            expiresAt
        };
        return { token, expiresAt };
    },

    verifyPinResetToken(store, type = 'pin', token) {
        if (!token || typeof token !== 'string' || !token.trim()) {
            return { valid: false, reason: 'missing' };
        }
        if (!store || !store.pinResetTokens || !store.pinResetTokens[type]) {
            return { valid: false, reason: 'invalid' };
        }
        const entry = store.pinResetTokens[type];
        if (!entry.expiresAt || Date.now() > entry.expiresAt) {
            delete store.pinResetTokens[type];
            return { valid: false, reason: 'expired' };
        }
        const incomingHash = hashResetToken(token.trim());
        if (!safeTimingEqualHex(entry.tokenHash, incomingHash)) {
            return { valid: false, reason: 'invalid' };
        }
        return { valid: true };
    },

    consumePinResetToken(store, type = 'pin', token) {
        const result = this.verifyPinResetToken(store, type, token);
        if (!result.valid) return result;
        // Μονοχρηστικό: διαγράφεται αμέσως μετά την επιτυχή επαλήθευση
        delete store.pinResetTokens[type];
        return { valid: true };
    },

    /* ---------------- SECURE PIN HASHING (SCRYPT + BACKWARD COMPATIBILITY) ---------------- */
    isHashedPin(value) {
        if (typeof value !== 'string') return false;
        const parts = value.split('$');
        return parts.length === 6 && parts[0] === SCRYPT_PREFIX && /^[0-9a-f]+$/i.test(parts[4]) && /^[0-9a-f]+$/i.test(parts[5]);
    },

    async hashPin(rawPin) {
        if (rawPin === null || rawPin === undefined) return null;
        const trimmed = String(rawPin).trim();
        if (!trimmed) return null;
        // Αποτροπή διπλού hashing αν περαστεί ήδη hashed τιμή
        if (this.isHashedPin(trimmed)) return trimmed;
        const saltHex = crypto.randomBytes(SCRYPT_SALT_BYTES).toString('hex');
        const derived = await scryptAsync(trimmed, saltHex, SCRYPT_KEYLEN, {
            N: SCRYPT_N,
            r: SCRYPT_R,
            p: SCRYPT_P
        });
        return `${SCRYPT_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltHex}$${derived.toString('hex')}`;
    },

    async verifyPin(candidatePin, storedPin) {
        if (candidatePin === null || candidatePin === undefined || storedPin === null || storedPin === undefined) {
            return { valid: false, needsUpgrade: false };
        }
        const candidate = String(candidatePin).trim();
        const stored = String(storedPin).trim();
        if (!candidate || !stored) {
            return { valid: false, needsUpgrade: false };
        }

        if (this.isHashedPin(stored)) {
            const parts = stored.split('$');
            const N = parseInt(parts[1], 10);
            const r = parseInt(parts[2], 10);
            const p = parseInt(parts[3], 10);
            const saltHex = parts[4];
            const hashHex = parts[5];
            if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !saltHex || !hashHex) {
                return { valid: false, needsUpgrade: false };
            }
            try {
                const keylen = Buffer.from(hashHex, 'hex').length || SCRYPT_KEYLEN;
                const derived = await scryptAsync(candidate, saltHex, keylen, { N, r, p });
                const valid = safeTimingEqualHex(derived.toString('hex'), hashHex);
                return { valid, needsUpgrade: false };
            } catch (e) {
                console.error('❌ [PIN Verify] scrypt error:', e.message);
                return { valid: false, needsUpgrade: false };
            }
        }

        // ✅ Backward compatible fallback για παλαιότερα plaintext PINs
        const valid = safeTimingEqualUtf8(candidate, stored);
        return { valid, needsUpgrade: valid };
    },

    /* ---------------- RATE LIMITING (HTTP & SOCKET.IO) ---------------- */
    getClientIp(reqOrSocket) {
        if (!reqOrSocket) return 'unknown';
        const headers = reqOrSocket.headers || (reqOrSocket.handshake && reqOrSocket.handshake.headers) || {};
        const forwarded = headers['x-forwarded-for'];
        if (typeof forwarded === 'string' && forwarded.trim()) {
            return forwarded.split(',')[0].trim();
        }
        if (Array.isArray(forwarded) && forwarded.length > 0 && forwarded[0]) {
            return String(forwarded[0]).split(',')[0].trim();
        }
        const rawIp = reqOrSocket.ip
            || (reqOrSocket.socket && reqOrSocket.socket.remoteAddress)
            || (reqOrSocket.handshake && reqOrSocket.handshake.address)
            || 'unknown';
        return String(rawIp).replace(/^::ffff:/, '').trim() || 'unknown';
    },

    checkRateLimit(bucketKey, maxAttempts, windowMs, options = {}) {
        const { consume = true } = options;
        const now = Date.now();
        let entry = rateLimitBuckets.get(bucketKey);

        if (!entry || now >= entry.resetAt) {
            if (!consume) {
                return { allowed: true, remaining: maxAttempts, retryAfterSeconds: 0, count: 0 };
            }
            if (rateLimitBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
                cleanupRateLimitBuckets();
            }
            entry = { count: 1, resetAt: now + windowMs };
            rateLimitBuckets.set(bucketKey, entry);
            return { allowed: true, remaining: Math.max(0, maxAttempts - 1), retryAfterSeconds: 0, count: 1 };
        }

        if (entry.count >= maxAttempts) {
            const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            return { allowed: false, remaining: 0, retryAfterSeconds, count: entry.count };
        }

        if (consume) {
            entry.count += 1;
        }
        return {
            allowed: true,
            remaining: Math.max(0, maxAttempts - entry.count),
            retryAfterSeconds: 0,
            count: entry.count
        };
    },

    recordRateLimitHit(bucketKey, windowMs) {
        const now = Date.now();
        let entry = rateLimitBuckets.get(bucketKey);
        if (!entry || now >= entry.resetAt) {
            if (rateLimitBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
                cleanupRateLimitBuckets();
            }
            entry = { count: 1, resetAt: now + windowMs };
            rateLimitBuckets.set(bucketKey, entry);
            return entry.count;
        }
        entry.count += 1;
        return entry.count;
    },

    resetRateLimit(bucketKey) {
        rateLimitBuckets.delete(bucketKey);
    },

    /* ---------------- STRUCTURED ORDER DATA (BACKWARD COMPATIBLE) ---------------- */
    buildOrderStructuredData(order, extra = {}) {
        const text = (order && typeof order.text === 'string') ? order.text : '';
        const prev = (order && order.structured && typeof order.structured === 'object') ? order.structured : {};
        const prevPayment = (prev.payment && typeof prev.payment === 'object') ? prev.payment : {};
        const now = Date.now();

        let orderType = extra.orderType || prev.orderType || 'other';
        let table = extra.table !== undefined ? extra.table : (prev.table || null);
        let covers = extra.covers !== undefined ? extra.covers : (prev.covers || null);

        const tableHeaderMatch = text.match(/\[ΤΡ:\s*([^|\]]+)(?:\|\s*AT:\s*([^|\]]+))?/);
        if (tableHeaderMatch) {
            table = tableHeaderMatch[1].trim();
            if (tableHeaderMatch[2]) {
                const parsedCovers = parseInt(tableHeaderMatch[2].trim(), 10);
                if (Number.isFinite(parsedCovers)) covers = parsedCovers;
            }
            orderType = (order && order.from === 'ΚΛΗΣΗ ΤΡΑΠΕΖΙΟΥ') ? 'table_call' : 'dinein';
        } else if (text.includes('[DELIVERY')) {
            orderType = 'delivery';
        } else if (text.includes('[PICKUP')) {
            orderType = 'pickup';
        } else if (order && typeof order.from === 'string' && order.from.includes('(Paso)')) {
            orderType = 'paso';
        } else if (text.includes('[ΤΑΜΕΙΑΚΗ')) {
            orderType = 'paso';
        } else if (text.includes('[ONLINE ORDER')) {
            orderType = 'delivery';
        }

        let driver = prev.driver || null;
        const driverMatch = text.match(/\[DRIVER:\s*([^\]]+)\]/);
        if (driverMatch) driver = driverMatch[1].trim();

        const items = [];
        let total = 0;
        const lines = text.split('\n');
        for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith('[') || trimmed === '---') continue;
            if (/^(👤|📍|📮|🏢|📞|📝|❗|💳|💵|✅\s*PAID)/.test(trimmed)) continue;

            let partialPaid = null;
            if (trimmed.includes('✅ 💶')) partialPaid = 'cash';
            else if (trimmed.includes('✅ 💳')) partialPaid = 'card';
            else if (trimmed.includes('✅')) partialPaid = 'paid';

            const treated = trimmed.includes('(KERASMA)') || trimmed.includes('(LATHOS)');
            const cleanLine = trimmed
                .replace(/^\+\+\s*/, '')
                .replace(/ ✅ 💶| ✅ 💳| ✅/g, '')
                .replace(/\s*\((KERASMA|LATHOS)\)\s*/g, '')
                .trim();

            const match = cleanLine.match(/^(\d+)(?:x|X)?\s+(.*)$/);
            if (!match) continue;
            const qty = parseInt(match[1], 10);
            const rest = match[2].trim();
            if (!Number.isInteger(qty) || qty <= 0 || !rest) continue;

            let name = rest;
            let unitPrice = 0;
            const lastColon = rest.lastIndexOf(':');
            if (lastColon !== -1) {
                const possiblePrice = rest.substring(lastColon + 1).trim();
                if (/^[\d.,]+$/.test(possiblePrice)) {
                    unitPrice = parseFloat(possiblePrice.replace(',', '.')) || 0;
                    name = rest.substring(0, lastColon).trim();
                }
            }
            if (name) {
                const lineTotal = Math.round(qty * unitPrice * 100) / 100;
                items.push({ name, qty, unitPrice, lineTotal, treated, partialPaid });
                total += lineTotal;
            }
        }
        total = Math.round(total * 100) / 100;

        const hasPaidMarker = /\bPAID\b/i.test(text);
        let paymentMethod = (extra.payment && extra.payment.method) || prevPayment.method || 'unknown';
        if (paymentMethod === 'unknown') {
            if (text.includes('PAID (QR)') || text.includes('QR')) paymentMethod = 'qr';
            else if (text.includes('POS')) paymentMethod = 'pos';
            else if (text.includes('💳') || text.includes('CARD') || text.includes('ΚΑΡΤΑ')) paymentMethod = 'card';
            else if (text.includes('💵') || text.includes('CASH') || text.includes('ΜΕΤΡΗΤΑ')) paymentMethod = 'cash';
        }

        const isPaid = Boolean((extra.payment && extra.payment.paid) || prevPayment.paid || hasPaidMarker);
        const payment = {
            paid: isPaid,
            method: paymentMethod,
            source: (extra.payment && extra.payment.source) || prevPayment.source || null,
            stripeSessionId: (extra.payment && extra.payment.stripeSessionId) || (order && order.stripeSessionId) || prevPayment.stripeSessionId || null,
            stripePaymentIntentId: (extra.payment && extra.payment.stripePaymentIntentId) || (order && order.stripePaymentIntentId) || prevPayment.stripePaymentIntentId || null,
            paidAt: isPaid ? ((extra.payment && extra.payment.paidAt) || prevPayment.paidAt || now) : null
        };

        return {
            schemaVersion: 2,
            orderType,
            table,
            covers,
            items,
            total,
            payment,
            driver,
            receiptIssued: text.includes('[🧾 ΑΠΟΔΕΙΞΗ]'),
            createdAt: prev.createdAt || (typeof (order && order.id) === 'number' ? order.id : now),
            updatedAt: now
        };
    },

    /* ---------------- SHARED STOCK REDUCTION ---------------- */
    reduceStock(store, storeName, text, actionName, io, db, storesData) {
        if (!store || !store.menu || !Array.isArray(store.menu) || typeof text !== 'string' || !text.trim()) return false;
        let menuChanged = false;
        console.log(`\n[STOCK DEBUG] === CHECKING STOCK FOR ${actionName} ===`);

        const lines = text.split('\n');
        lines.forEach(line => {
            let cleanLine = line.replace(/✅/g, '').replace(/💶/g, '').replace(/💳/g, '').replace(/\+\+/g, '').replace(/PAID/gi, '').replace(/[\r\n\t]/g, '').trim();
            if (!cleanLine || cleanLine.startsWith('[') || cleanLine === '---') return;

            let qty = 1;
            let restLine = cleanLine;
            const qtyMatch = cleanLine.match(/^(\d+)(?:x|X)?\s+(.*)$/);
            if (qtyMatch) { qty = parseInt(qtyMatch[1], 10); restLine = qtyMatch[2].trim(); }

            let itemName = restLine;
            const lastColonIdx = restLine.lastIndexOf(':');
            if (lastColonIdx !== -1) {
                const possiblePrice = restLine.substring(lastColonIdx + 1).trim();
                if (/^[\d.,]+$/.test(possiblePrice)) { itemName = restLine.substring(0, lastColonIdx).trim(); }
            }

            let baseName = itemName.replace(/\s*\(\+.*?\)$/, '').trim();
            let safeItemName = normalizeTextKey(itemName);
            let safeBaseName = normalizeTextKey(baseName);

            console.log(`[STOCK DEBUG] Line: "${cleanLine}" | Qty: ${qty} | Item: "${itemName}"`);

            let itemFound = false;
            for (let cat of store.menu) {
                if (!cat.items || !Array.isArray(cat.items)) continue;
                let item = cat.items.find(i => {
                    if (typeof i !== 'object' || !i.name) return false;
                    let dbName = normalizeTextKey(i.name);
                    return dbName === safeItemName || dbName === safeBaseName;
                });
                if (item) {
                    itemFound = true;
                    if (item.useStock) {
                        console.log(`[STOCK DEBUG] MATCH: "${item.name}" (Stock: ${item.stock}) - Reducing by ${qty}`);
                        item.stock = (parseInt(item.stock) || 0) - qty;
                        if (item.stock <= 0) {
                            item.stock = 0;
                            item.enabled = false;
                            console.log(`[STOCK DEBUG] 🚫 OUT OF STOCK! Disabled "${item.name}"`);
                        }
                        menuChanged = true;
                    }
                }
            }
            if (!itemFound) console.log(`[STOCK DEBUG] ⚠️ NOT FOUND in DB!`);
        });

        if (menuChanged) {
            console.log(`[STOCK DEBUG] Saving menu changes to DB...`);
            if (db && storesData && storeName) this.saveStoreToFirebase(storeName, db, storesData);
            if (io && storeName) io.to(storeName).emit('menu-update', store.menu);
        }
        console.log(`[STOCK DEBUG] === END STOCK CHECK ===\n`);
        return menuChanged;
    },

    async getStoreData(storeName, db, storesData) {
        if (storesData[storeName]) return storesData[storeName];
        console.log(`📥 Loading data for: ${storeName}`);
        let data = { settings: { ...defaultSettings }, menu: [], orders: [], staffTokens: {}, wallets: {}, reservations: [] };

        try {
            if (db) {
                const doc = await db.collection('stores').doc(storeName).get();
                if (doc.exists) {
                    const firebaseData = doc.data();
                    if (firebaseData.settings) data.settings = { ...defaultSettings, ...firebaseData.settings };
                    if (firebaseData.menu) data.menu = firebaseData.menu;
                    if (firebaseData.staffTokens) data.staffTokens = firebaseData.staffTokens;
                    if (firebaseData.stats) data.stats = firebaseData.stats;
                    if (firebaseData.wallets) data.wallets = firebaseData.wallets;
                    if (firebaseData.rewards) data.rewards = firebaseData.rewards;
                    if (firebaseData.claimedRewards) data.claimedRewards = firebaseData.claimedRewards;
                    if (firebaseData.reservations) data.reservations = firebaseData.reservations;
                    if (firebaseData.pinResetTokens) data.pinResetTokens = firebaseData.pinResetTokens;
                    if (firebaseData.verifiedStripeSessions) data.verifiedStripeSessions = firebaseData.verifiedStripeSessions;
                    if (firebaseData.pendingStripeOrders) data.pendingStripeOrders = firebaseData.pendingStripeOrders;
                    data.permanentMenu = firebaseData.permanentMenu || JSON.parse(JSON.stringify(data.menu || []));
                    if (firebaseData.orders) {
                        const yesterday = Date.now() - (24 * 60 * 60 * 1000);
                        data.orders = (firebaseData.orders || []).filter(o => o.id > yesterday);
                    }
                } else {
                    await db.collection('stores').doc(storeName).set(data);
                }
            }
        } catch (e) {
            console.error(`❌ Error loading store ${storeName}:`, e.message);
        }
        storesData[storeName] = data;
        return data;
    },

    async saveStoreToFirebase(storeName, db, storesData) {
        if (!storesData[storeName] || !db) return;
        try { 
            await db.collection('stores').doc(storeName).set(storesData[storeName], { merge: true }); 
        } catch(e){ console.error(`❌ Save Error (${storeName}):`, e.message); }
    },

    sanitizeSettingsForRole(settings, role) {
        if (!settings) return {};
        const normalizedRole = this.normalizeRole(role, 'customer');
        if (normalizedRole === 'admin') {
            // ✅ Αφαίρεση raw/hashed PINs από το payload προς admin clients (κρατάμε boolean flags για UI checks)
            const adminSafe = { ...settings };
            adminSafe.hasPin = !!settings.pin;
            adminSafe.hasAdminPin = !!settings.adminPin;
            delete adminSafe.pin;
            delete adminSafe.adminPin;
            return adminSafe;
        }

        if (normalizedRole === 'customer') {
            return {
                name: settings.name,
                statusCustomer: settings.statusCustomer,
                hours: settings.hours,
                schedule: settings.schedule,
                coverPrice: settings.coverPrice,
                googleMapsUrl: settings.googleMapsUrl,
                visibility: settings.visibility,
                reservationsEnabled: settings.reservationsEnabled,
                stripeConnectId: settings.stripeConnectId ? true : ""
            };
        }

        // Staff (waiter / driver / kitchen / non-admin): αφαίρεση ευαίσθητων credentials & εσωτερικών admin δεδομένων
        const safe = { ...settings };
        delete safe.pin;
        delete safe.adminPin;
        delete safe.adminEmail;
        delete safe.staffWhitelist;
        delete safe.fixedExpenses;
        delete safe.expensePresets;

        if (safe.einvoicing) {
            safe.einvoicing = {
                enabled: !!safe.einvoicing.enabled,
                provider: safe.einvoicing.provider || ''
            };
        }
        if (safe.pos) {
            safe.pos = {
                provider: safe.pos.provider || '',
                id: safe.pos.id || ''
            };
        }
        if (safe.features) {
            safe.features = { ...safe.features };
            if (safe.features.posConfig) {
                safe.features.posConfig = {
                    provider: safe.features.posConfig.provider || '',
                    id: safe.features.posConfig.id || ''
                };
            }
        }
        if (safe.stripeConnectId) {
            safe.stripeConnectId = true;
        }
        return safe;
    },

    async updateStoreClients(storeName, io, storesData, activeUsers, db) {
        if (!storeName || !storesData[storeName]) return;
        const store = storesData[storeName];
        
        let activeList = Object.values(activeUsers)
            .filter(u => u.store === storeName && this.normalizeRole(u.role, 'customer') !== 'customer');

        let list = [];
        const seenUsers = new Set();

        activeList.forEach(u => {
            const lower = u.username.toLowerCase();
            if (!seenUsers.has(lower)) {
                seenUsers.add(lower);
                list.push({ 
                    name: u.username, username: u.username, role: this.normalizeRole(u.role, 'waiter'), status: u.status, 
                    isRinging: u.isRinging, alarmFailed: u.alarmFailed, alarmReceived: u.alarmReceived, isAndroid: u.isAndroid,
                    secondsSinceSeen: (Date.now() - u.lastSeen) / 1000 
                });
            }
        });

        if (store.staffTokens) {
            Object.keys(store.staffTokens).forEach(username => {
                if (!seenUsers.has(username.toLowerCase())) {
                    const tokenData = store.staffTokens[username];
                    const tokenRole = this.normalizeRole(tokenData && tokenData.role, 'waiter');
                    if (tokenRole !== 'admin' && tokenRole !== 'customer') {
                        list.push({
                            name: username, username: username, 
                            role: tokenRole, 
                            status: 'offline', isRinging: false 
                        });
                        seenUsers.add(username.toLowerCase());
                    }
                }
            });
        }

        io.to(storeName).emit('staff-list-update', list);
        io.to(storeName).emit('orders-update', store.orders);
        io.to(storeName).emit('menu-update', store.menu || []); 
        io.to(`${storeName}__admin`).emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, 'admin'));
        io.to(`${storeName}__staff`).emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, 'staff'));
        io.to(`${storeName}__customer`).emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, 'customer'));
        io.to(storeName).emit('wallet-update', store.wallets || {});
        
        await this.saveStoreToFirebase(storeName, db, storesData);
    },

    updateStoreStats(store, order) {
        if (!store.stats) store.stats = {};
        
        let total = 0;
        let items = {};
        const lines = (order.text || "").split('\n');
        
        lines.forEach(line => {
            let cleanLine = line.replace('++ ', '').replace('✅ ', '').trim();
            if (cleanLine.startsWith('[')) return;

            const match = cleanLine.match(/^(\d+)\s+(.*)/);
            if (match) {
                let qty = parseInt(match[1]);
                let rest = match[2];
                let price = 0;
                let name = rest;

                if (rest.includes(':')) {
                    const parts = rest.split(':');
                    const priceStr = parts[parts.length - 1];
                    price = parseFloat(priceStr) || 0;
                    name = parts.slice(0, -1).join(':').trim();
                }

                if (name) {
                    if (!items[name]) items[name] = 0;
                    items[name] += qty;
                    total += qty * price;
                }
            }
        });

        const now = new Date();
        const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
        const [year, month, day] = dateStr.split('-');
        const monthKey = `${year}-${month}`;
        const hourStr = now.toLocaleTimeString('en-US', { timeZone: 'Europe/Athens', hour: '2-digit', hour12: false });
        const hour = hourStr.padStart(2, '0');

        if (!store.stats[monthKey]) store.stats[monthKey] = { orders: 0, turnover: 0, days: {}, products: {} };
        const mStats = store.stats[monthKey];

        mStats.orders++;
        mStats.turnover += total;

        if (!mStats.hours) mStats.hours = {};
        if (!mStats.hours[hour]) mStats.hours[hour] = 0;
        mStats.hours[hour]++;

        if (!mStats.days) mStats.days = {};
        if (!mStats.days[day]) mStats.days[day] = { orders: 0, turnover: 0, products: {}, staff: {} };
        mStats.days[day].orders++;
        mStats.days[day].turnover += total;

        if (!mStats.days[day].hours) mStats.days[day].hours = {};
        if (!mStats.days[day].hours[hour]) mStats.days[day].hours[hour] = 0;
        mStats.days[day].hours[hour]++;

        const isQr = (order.from && order.from.includes('(Πελάτης)'));
        if (isQr) {
            let qrType = null;
            if (order.text.includes('[ΤΡ:') || order.text.includes('[ΤΡ')) qrType = 'dineIn';
            else if (order.text.includes('[DELIVERY')) qrType = 'delivery';

            if (qrType) {
                if (!mStats.qrStats) mStats.qrStats = { dineIn: { turnover: 0, orders: 0 }, delivery: { turnover: 0, orders: 0 } };
                if (!mStats.qrStats[qrType]) mStats.qrStats[qrType] = { turnover: 0, orders: 0 };
                mStats.qrStats[qrType].turnover += total;
                mStats.qrStats[qrType].orders++;

                if (!mStats.days[day].qrStats) mStats.days[day].qrStats = { dineIn: { turnover: 0, orders: 0 }, delivery: { turnover: 0, orders: 0 } };
                if (!mStats.days[day].qrStats[qrType]) mStats.days[day].qrStats[qrType] = { turnover: 0, orders: 0 };
                mStats.days[day].qrStats[qrType].turnover += total;
                mStats.days[day].qrStats[qrType].orders++;
            }
        }

        const staffName = (order.from && order.from.trim()) ? order.from : "Άγνωστος";
        if (!mStats.days[day].staff) mStats.days[day].staff = {};
        if (!mStats.days[day].staff[staffName]) mStats.days[day].staff[staffName] = { orders: 0, turnover: 0, products: {} };
        
        const sStats = mStats.days[day].staff[staffName];
        sStats.orders++;
        sStats.turnover += total;

        if (!mStats.products) mStats.products = {};
        for (const [prodName, qty] of Object.entries(items)) {
            if (!mStats.products[prodName]) mStats.products[prodName] = 0;
            mStats.products[prodName] += qty;
            
            if (!mStats.days[day].products) mStats.days[day].products = {};
            if (!mStats.days[day].products[prodName]) mStats.days[day].products[prodName] = 0;
            mStats.days[day].products[prodName] += qty;
            
            if (!sStats.products[prodName]) sStats.products[prodName] = 0;
            sStats.products[prodName] += qty;
        }
    },

    logTreatStats(store, staffName, items) {
        if (!store.stats) store.stats = {};
        const now = new Date();
        const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
        const [year, month, day] = dateStr.split('-');
        const monthKey = `${year}-${month}`;

        if (!store.stats[monthKey]) store.stats[monthKey] = { orders: 0, turnover: 0, days: {}, products: {}, treats: [] };
        if (!store.stats[monthKey].treats) store.stats[monthKey].treats = [];

        items.forEach(item => {
            store.stats[monthKey].treats.push({
                date: now.toISOString(),
                staff: staffName,
                item: item.name,
                price: item.price
            });
        });
    },

    sendPushNotification(target, title, body, dataPayload = { type: "alarm" }, YOUR_DOMAIN, admin) {
        if (target && target.fcmToken) { 
            const targetRole = this.normalizeRole(target.role, 'waiter');
            let targetUrl = "/staff/app";
            if (targetRole === 'admin') targetUrl = "/manage/premium.html";
            else if (targetRole === 'kitchen') targetUrl = "/manage/kitchen.html";
            else if (targetRole === 'driver') targetUrl = "/staff/driver";
            
            // ✅ NEW: Append Order ID if available (for auto-open)
            if (dataPayload.orderId && (targetRole === 'admin' || targetRole === 'kitchen')) {
                targetUrl += `?orderId=${dataPayload.orderId}`;
            }

            if (targetRole === 'customer') {
                targetUrl = target.store ? `/shop/${encodeURIComponent(target.store)}/` : "/order.html";
            }

            const msg = {
                token: target.fcmToken,
                
                android: { 
                    priority: "high", 
                },
                webpush: { 
                    headers: { "Urgency": "high" }, 
                    fcm_options: { link: `${YOUR_DOMAIN}${targetUrl}` },
                },
                apns: {
                    headers: {
                        'apns-priority': '10',
                        'apns-push-type': 'alert',
                    },
                    payload: {
                        aps: {
                            'content-available': 1,
                            badge: 1,
                            sound: 'alert.mp3'
                        }
                    }
                },
                data: { type: "alarm", ...Object.fromEntries(Object.entries(dataPayload).map(([k, v]) => [k, String(v)])), title: title, body: body, url: targetUrl } // ✅ NEW: Ensure only string values
            };

            // ✅ FIX: ΠΑΝΤΑ στέλνουμε το notification payload για να ξυπνάει το Native App!
            msg.notification = { title: title, body: body };
            msg.android.notification = { channelId: "bellgo_alarm_channel" };

            admin.messaging().send(msg).catch(e => console.log("Push Error:", e.message));
        }
    },

    notifyAdmin(storeName, title, body, excludeSocketId = null, location = "", orderId = null, storesData, activeUsers, io, YOUR_DOMAIN, admin, skipAdmins = false) {
        const store = storesData[storeName];
        if (!store) return;

        Object.values(activeUsers).filter(u => {
            const uRole = this.normalizeRole(u.role, 'customer');
            return u.store === storeName && (uRole === 'admin' || uRole === 'kitchen' || uRole === 'waiter');
        }).forEach(u => {
            if (excludeSocketId && u.socketId === excludeSocketId) return;
            const uRole = this.normalizeRole(u.role, 'customer');
            
            // ✅ NEW: Αν ζητήθηκε skipAdmins (π.χ. παραγγελία από Admin), μην χτυπάς στους άλλους Admin
            if (skipAdmins && uRole === 'admin') return;

            u.isRinging = true;
            if (u.socketId) io.to(u.socketId).emit('ring-bell', { source: title, location: location });
        });

        if (!store.staffTokens) store.staffTokens = {};
        Object.entries(store.staffTokens).forEach(([username, data]) => {
            const dRole = this.normalizeRole(data && data.role, 'waiter');
            if (dRole === 'admin' || dRole === 'kitchen' || dRole === 'waiter') {
                // ✅ NEW: Skip Admins if requested
                if (skipAdmins && dRole === 'admin') return;

                // ✅ FIX: Αν είναι Online (ανοιχτή οθόνη), μην στέλνεις Push
                const key = `${storeName}_${username}`;
                if (activeUsers[key] && activeUsers[key].status === 'online') return;

                this.sendPushNotification({ fcmToken: data.token, role: dRole, isNative: data.isNative }, title, body, { type: "alarm", location: location, orderId: orderId }, YOUR_DOMAIN, admin);
            }
        });
    },

    async sendDailyReport(store, transporter) {
        const email = store.settings.adminEmail;
        if (!email) return;

        const now = new Date();
        const todayStr = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
        
        const yesterday = new Date(now);
        yesterday.setDate(yesterday.getDate() - 1);
        const yesterdayStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });

        const getStats = (d) => {
            const [y, m, day] = d.split('-');
            return store.stats?.[`${y}-${m}`]?.days?.[day];
        };

        const sToday = getStats(todayStr);
        const sYesterday = getStats(yesterdayStr);

        if (!sToday && !sYesterday) return;

        let html = `<h1>📊 BellGo Report: ${store.settings.name}</h1>`;
        
        if (sYesterday) {
            html += `<h3>📅 Χθες (${yesterdayStr})</h3><p>💰 Τζίρος: <b>${sYesterday.turnover.toFixed(2)}€</b></p><p>📦 Παραγγελίες: ${sYesterday.orders}</p><hr>`;
        }
        if (sToday) {
            html += `<h3>📅 Σήμερα (${todayStr}) - Έως τώρα</h3><p>💰 Τζίρος: <b>${sToday.turnover.toFixed(2)}€</b></p><p>📦 Παραγγελίες: ${sToday.orders}</p><hr>`;
        }

        try {
            await transporter.sendMail({
                from: '"BellGo Bot" <noreply@bellgo.com>',
                to: email,
                subject: `📊 Ημερήσια Αναφορά - ${store.settings.name}`,
                html: html
            });
            console.log(`📧 Report sent to ${email}`);
        } catch (e) { console.error("Email Error:", e.message); }
    }
};