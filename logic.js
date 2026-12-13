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

// ✅ Phase 5 (Stage 1 - Dual-Write, Stage 3 - Dual-Read & Stage 4 - Cutover/Compaction):
// Coalescing queue, sanitizers, hydration, reconciliation & verified compaction helpers
const monthlyStatsWriteQueue = new Map();
const monthHydrationInFlight = new Map();
const monthHydrationNotFoundCache = new Map();
const statsCompactionInFlight = new Set();
const statsCompactionCooldowns = new Map();

const MONTH_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTHLY_STATS_METADATA_KEYS = new Set(['monthKey', 'store', 'schemaVersion', 'dualWriteUpdatedAt']);
const DUAL_READ_PENDING_WRITE_WAIT_MS = 2000;
const DUAL_READ_RECENT_DISCREPANCIES_LIMIT = 50;
const DEFAULT_STATS_RETENTION_MONTHS = 2;
const MONTH_HYDRATION_NOT_FOUND_TTL_MS = 60 * 1000;
const STATS_COMPACTION_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const STATS_COMPACTION_RECENT_EVENTS_LIMIT = 50;

let cachedFirestoreDeleteSentinel = undefined;
const getFirestoreDeleteSentinel = () => {
    if (cachedFirestoreDeleteSentinel !== undefined) {
        return cachedFirestoreDeleteSentinel;
    }
    try {
        const firebaseAdmin = require('firebase-admin');
        if (
            firebaseAdmin &&
            firebaseAdmin.firestore &&
            firebaseAdmin.firestore.FieldValue &&
            typeof firebaseAdmin.firestore.FieldValue.delete === 'function'
        ) {
            cachedFirestoreDeleteSentinel = firebaseAdmin.firestore.FieldValue.delete();
            return cachedFirestoreDeleteSentinel;
        }
    } catch (_) {
        // fallback handled safely by caller
    }
    cachedFirestoreDeleteSentinel = null;
    return null;
};

const createEmptyDualReadMetrics = () => ({
    reads: 0,
    subcollectionHits: 0,
    compactedSubcollectionHits: 0,
    legacyFallbacks: 0,
    firestoreErrors: 0,
    discrepancies: 0,
    discrepanciesByType: {
        data_mismatch: 0,
        missing_in_subcollection: 0,
        missing_in_legacy: 0
    },
    recentDiscrepancies: []
});

const createEmptyCompactionMetrics = () => ({
    runs: 0,
    monthsEvaluated: 0,
    monthsCompacted: 0,
    skippedMissingInSubcollection: 0,
    skippedInvalidSubcollectionDoc: 0,
    skippedParityMismatch: 0,
    skippedPendingWriteTimeout: 0,
    skippedConcurrentMutation: 0,
    skippedCooldown: 0,
    skippedDisabled: 0,
    firestoreErrors: 0,
    recentEvents: []
});

let monthlyStatsDualReadMetrics = createEmptyDualReadMetrics();
let monthlyStatsCompactionMetrics = createEmptyCompactionMetrics();

const isDualWriteDisabled = () => process.env.DISABLE_FIRESTORE_DUAL_WRITE === 'true';
const isDualReadDisabled = () => process.env.DISABLE_FIRESTORE_DUAL_READ === 'true';
const isDualReadDebugEnabled = () => process.env.DUAL_READ_DEBUG === 'true';
const isStatsCompactionDebugEnabled = () => process.env.STATS_COMPACTION_DEBUG === 'true';
const isStatsCompactionParityCheckEnabled = () => process.env.STATS_COMPACTION_VERIFY_PARITY !== 'false';
const getMonthlyStatsReadSource = () => {
    const raw = process.env.MONTHLY_STATS_READ_SOURCE;
    if (typeof raw === 'string' && raw.trim().toLowerCase() === 'legacy') {
        return 'legacy';
    }
    return 'subcollection';
};

const getStatsRetentionMonths = () => {
    const raw = process.env.STATS_RETENTION_MONTHS;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return DEFAULT_STATS_RETENTION_MONTHS;
    }
    const parsed = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_STATS_RETENTION_MONTHS;
    }
    // Αυστηρό κατώτατο όριο = 1 ώστε ο τρέχων μήνας να ΜΗΝ γίνεται ποτέ compact
    return Math.max(1, parsed);
};

const isStatsCompactionEnabled = () => {
    if (process.env.DISABLE_LEGACY_STATS_COMPACTION === 'true') return false;
    if (process.env.ENABLE_LEGACY_STATS_COMPACTION !== 'true') return false;
    if (isDualWriteDisabled()) return false;
    if (isDualReadDisabled()) return false;
    if (getMonthlyStatsReadSource() !== 'subcollection') return false;
    return true;
};

const getAthensDateParts = (now = new Date()) => {
    const d = (now instanceof Date && !Number.isNaN(now.getTime())) ? now : new Date();
    const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
    const [year, month, day] = dateStr.split('-');
    return {
        dateStr,
        year,
        month,
        day,
        monthKey: `${year}-${month}`
    };
};

const getCurrentMonthKey = (now = new Date()) => getAthensDateParts(now).monthKey;

const parseMonthKeyToIndex = (monthKey) => {
    if (typeof monthKey !== 'string' || !MONTH_KEY_REGEX.test(monthKey)) return null;
    const [yearStr, monthStr] = monthKey.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);
    if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
    return (year * 12) + (month - 1);
};

const isMonthEligibleForCompaction = (monthKey, now = new Date(), retentionMonths = getStatsRetentionMonths()) => {
    const monthIdx = parseMonthKeyToIndex(monthKey);
    if (monthIdx === null) return false;
    const currentIdx = parseMonthKeyToIndex(getCurrentMonthKey(now));
    if (currentIdx === null) return false;
    const safeRetention = Math.max(1, Number.isFinite(retentionMonths) ? Math.floor(retentionMonths) : DEFAULT_STATS_RETENTION_MONTHS);
    const cutoffIdx = currentIdx - (safeRetention - 1);
    return monthIdx < cutoffIdx;
};

const deepClonePlain = (value) => {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch (_) {
        return value;
    }
};

const recordCompactionEvent = (event) => {
    try {
        monthlyStatsCompactionMetrics.recentEvents.push({
            ...event,
            timestamp: new Date().toISOString()
        });
        if (monthlyStatsCompactionMetrics.recentEvents.length > STATS_COMPACTION_RECENT_EVENTS_LIMIT) {
            monthlyStatsCompactionMetrics.recentEvents.shift();
        }
    } catch (_) {
        // non-fatal
    }
};

const isPlainObject = (val) => val !== null && typeof val === 'object' && !Array.isArray(val);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const normalizeFirestoreDocId = (rawId, fallbackPrefix = 'doc') => {
    const str = (rawId !== undefined && rawId !== null) ? String(rawId).trim() : '';
    const cleaned = str.replace(/\//g, '_').replace(/\s+/g, '_');
    if (!cleaned || cleaned === '.' || cleaned === '..' || /^__.*__$/.test(cleaned)) {
        return `${fallbackPrefix}_${Date.now()}`;
    }
    return cleaned.slice(0, 500);
};

const sanitizeForFirestore = (value, seen = new WeakSet()) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'object' && typeof value.toDate === 'function') {
        try {
            const d = value.toDate();
            if (d instanceof Date && !Number.isNaN(d.getTime())) {
                return d.toISOString();
            }
        } catch (_) {
            // fallback to generic object sanitization
        }
    }
    if (typeof value !== 'object') return null;

    if (seen.has(value)) return null;
    seen.add(value);

    if (Array.isArray(value)) {
        const result = value.map(item => (item === undefined ? null : sanitizeForFirestore(item, seen)));
        seen.delete(value);
        return result;
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (!k || v === undefined) continue;
        out[k] = sanitizeForFirestore(v, seen);
    }
    seen.delete(value);
    return out;
};

const stripMonthlyStatsMetadata = (docData) => {
    if (!isPlainObject(docData)) return docData;
    const cleaned = {};
    for (const [k, v] of Object.entries(docData)) {
        if (MONTHLY_STATS_METADATA_KEYS.has(k)) continue;
        cleaned[k] = v;
    }
    return cleaned;
};

const canonicalizeForComparison = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return 0;
        return Object.is(value, -0) ? 0 : value;
    }
    if (typeof value === 'boolean' || typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(canonicalizeForComparison);
    if (typeof value === 'object') {
        const sorted = {};
        for (const key of Object.keys(value).sort()) {
            const v = value[key];
            if (v === undefined) continue;
            sorted[key] = canonicalizeForComparison(v);
        }
        return sorted;
    }
    return null;
};

const deepEqualCanonical = (a, b) => {
    return JSON.stringify(canonicalizeForComparison(a)) === JSON.stringify(canonicalizeForComparison(b));
};

const summarizeMonthStats = (monthData) => {
    if (!isPlainObject(monthData)) {
        return { orders: 0, turnover: 0, rewardsGiven: 0, daysCount: 0, treatsCount: 0 };
    }
    const orders = (typeof monthData.orders === 'number' && Number.isFinite(monthData.orders)) ? monthData.orders : 0;
    const turnover = (typeof monthData.turnover === 'number' && Number.isFinite(monthData.turnover)) ? monthData.turnover : 0;
    const rewardsGiven = (typeof monthData.rewardsGiven === 'number' && Number.isFinite(monthData.rewardsGiven)) ? monthData.rewardsGiven : 0;
    const daysCount = isPlainObject(monthData.days) ? Object.keys(monthData.days).length : 0;
    const treatsCount = Array.isArray(monthData.treats) ? monthData.treats.length : 0;
    return { orders, turnover, rewardsGiven, daysCount, treatsCount };
};

const compareMonthlyStatsPayloads = (subMonth, legacyMonth) => {
    const subComparable = sanitizeForFirestore(stripMonthlyStatsMetadata(subMonth));
    const legacyComparable = sanitizeForFirestore(stripMonthlyStatsMetadata(legacyMonth));

    const subSummary = summarizeMonthStats(subComparable);
    const legacySummary = summarizeMonthStats(legacyComparable);
    const deltas = {
        orders: subSummary.orders - legacySummary.orders,
        turnover: Number((subSummary.turnover - legacySummary.turnover).toFixed(4)),
        rewardsGiven: subSummary.rewardsGiven - legacySummary.rewardsGiven,
        daysCount: subSummary.daysCount - legacySummary.daysCount,
        treatsCount: subSummary.treatsCount - legacySummary.treatsCount
    };

    if (deepEqualCanonical(subComparable, legacyComparable)) {
        return {
            equal: true,
            changedTopLevelKeys: [],
            changedDays: [],
            summary: { subcollection: subSummary, legacy: legacySummary },
            deltas
        };
    }

    const keys = new Set([
        ...Object.keys(isPlainObject(subComparable) ? subComparable : {}),
        ...Object.keys(isPlainObject(legacyComparable) ? legacyComparable : {})
    ]);
    const changedTopLevelKeys = [];
    for (const key of Array.from(keys).sort()) {
        const a = isPlainObject(subComparable) ? subComparable[key] : undefined;
        const b = isPlainObject(legacyComparable) ? legacyComparable[key] : undefined;
        if (a === undefined || b === undefined || !deepEqualCanonical(a, b)) {
            changedTopLevelKeys.push(key);
        }
    }

    const changedDays = [];
    if (changedTopLevelKeys.includes('days')) {
        const subDays = isPlainObject(subComparable && subComparable.days) ? subComparable.days : {};
        const legacyDays = isPlainObject(legacyComparable && legacyComparable.days) ? legacyComparable.days : {};
        const dayKeys = new Set([...Object.keys(subDays), ...Object.keys(legacyDays)]);
        for (const dayKey of Array.from(dayKeys).sort()) {
            const a = hasOwn(subDays, dayKey) ? subDays[dayKey] : undefined;
            const b = hasOwn(legacyDays, dayKey) ? legacyDays[dayKey] : undefined;
            if (a === undefined || b === undefined || !deepEqualCanonical(a, b)) {
                changedDays.push(dayKey);
            }
        }
    }

    return {
        equal: false,
        changedTopLevelKeys,
        changedDays,
        summary: { subcollection: subSummary, legacy: legacySummary },
        deltas
    };
};

const recordAndLogDiscrepancy = (report) => {
    try {
        monthlyStatsDualReadMetrics.discrepancies++;
        if (report && report.type && hasOwn(monthlyStatsDualReadMetrics.discrepanciesByType, report.type)) {
            monthlyStatsDualReadMetrics.discrepanciesByType[report.type]++;
        }
        monthlyStatsDualReadMetrics.recentDiscrepancies.push(report);
        if (monthlyStatsDualReadMetrics.recentDiscrepancies.length > DUAL_READ_RECENT_DISCREPANCIES_LIMIT) {
            monthlyStatsDualReadMetrics.recentDiscrepancies.shift();
        }

        const diffKeysText = (report.changedTopLevelKeys && report.changedTopLevelKeys.length > 0)
            ? ` diffKeys=[${report.changedTopLevelKeys.join(',')}]`
            : '';
        const diffDaysText = (report.changedDays && report.changedDays.length > 0)
            ? ` diffDays=[${report.changedDays.join(',')}]`
            : '';
        const subS = report.summary && report.summary.subcollection;
        const legS = report.summary && report.summary.legacy;
        const deltas = report.deltas;
        const metricsText = (subS && legS && deltas)
            ? ` orders(sub=${subS.orders},legacy=${legS.orders},delta=${deltas.orders}) turnover(sub=${subS.turnover.toFixed(2)},legacy=${legS.turnover.toFixed(2)},delta=${deltas.turnover.toFixed(2)})`
            : '';
        const extraFlags = [];
        if (report.dualWriteDisabled) extraFlags.push('dualWriteDisabled=true');
        if (report.pendingWriteTimedOut) extraFlags.push('pendingWriteTimedOut=true');
        const extraText = extraFlags.length > 0 ? ` ${extraFlags.join(' ')}` : '';

        console.warn(
            `⚠️ [DUAL-READ][DISCREPANCY] store=${report.store} month=${report.month} source=${report.source} type=${report.type} servedFrom=${report.servedFrom}${diffKeysText}${diffDaysText}${metricsText}${extraText}`
        );
    } catch (_) {
        // Ποτέ δεν επιτρέπουμε σε logging σφάλμα να επηρεάσει τη ροή ανάγνωσης
    }
};

const waitForPendingMonthlyStatsWrites = async (storeName, monthKeys = null, timeoutMs = DUAL_READ_PENDING_WRITE_WAIT_MS) => {
    try {
        const safeStoreName = String(storeName || '').trim();
        if (!safeStoreName || monthlyStatsWriteQueue.size === 0) {
            return { waited: false, timedOut: false };
        }

        const pendingPromises = [];
        if (Array.isArray(monthKeys) && monthKeys.length > 0) {
            for (const mk of monthKeys) {
                const safeMonthKey = normalizeFirestoreDocId(mk, 'month');
                const state = monthlyStatsWriteQueue.get(`${safeStoreName}::${safeMonthKey}`);
                if (state && state.running && state.donePromise) {
                    pendingPromises.push(state.donePromise);
                }
            }
        } else {
            const prefix = `${safeStoreName}::`;
            for (const [key, state] of monthlyStatsWriteQueue.entries()) {
                if (key.startsWith(prefix) && state && state.running && state.donePromise) {
                    pendingPromises.push(state.donePromise);
                }
            }
        }

        if (pendingPromises.length === 0) {
            return { waited: false, timedOut: false };
        }

        let timedOut = false;
        let timerId = null;
        await Promise.race([
            Promise.all(pendingPromises),
            new Promise((resolve) => {
                timerId = setTimeout(() => {
                    timedOut = true;
                    resolve();
                }, timeoutMs);
                if (typeof timerId.unref === 'function') {
                    timerId.unref();
                }
            })
        ]);
        if (timerId) clearTimeout(timerId);
        return { waited: true, timedOut };
    } catch (_) {
        return { waited: false, timedOut: false };
    }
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
        if (storesData[storeName]) {
            const cachedStore = storesData[storeName];
            const currentMonthKey = this.getCurrentMonthKey();
            if (
                db &&
                !isDualReadDisabled() &&
                (!isPlainObject(cachedStore.stats) || !isPlainObject(cachedStore.stats[currentMonthKey]))
            ) {
                await this.ensureMonthStatsLoaded(storeName, cachedStore, currentMonthKey, db, {
                    source: 'getStoreData:cached',
                    useNotFoundCache: true
                });
            }
            return cachedStore;
        }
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

                // ✅ Phase 5 (Stage 4): Ενυδάτωση τρέχοντος μήνα από monthlyStats/{YYYY-MM} αν λείπει από store.stats
                const currentMonthKey = this.getCurrentMonthKey();
                if (
                    !isDualReadDisabled() &&
                    (!isPlainObject(data.stats) || !isPlainObject(data.stats[currentMonthKey]))
                ) {
                    await this.ensureMonthStatsLoaded(storeName, data, currentMonthKey, db, {
                        source: 'getStoreData',
                        useNotFoundCache: false
                    });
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
        const store = storesData[storeName];
        try { 
            await db.collection('stores').doc(storeName).set(store, { merge: true }); 
        } catch(e){
            console.error(`❌ Save Error (${storeName}):`, e.message);
            return;
        }

        // ✅ Phase 5 (Stage 4): Ελεγχόμενη compaction παλαιότερων μηνών από stores/{storeName}.stats
        // Εκτελείται μόνο αν είναι ενεργοποιημένη μέσω env flag και υπάρχουν υποψήφιοι παλαιότεροι μήνες.
        if (isStatsCompactionEnabled() && isPlainObject(store.stats)) {
            const hasCandidate = Object.keys(store.stats).some((mk) =>
                isPlainObject(store.stats[mk]) && isMonthEligibleForCompaction(mk)
            );
            if (hasCandidate) {
                try {
                    await this.compactLegacyStoreStats(storeName, store, db, { source: 'saveStoreToFirebase' });
                } catch (compactErr) {
                    console.warn(
                        `⚠️ [COMPACTION] Safe non-fatal error for store=${storeName}:`,
                        compactErr && compactErr.message ? compactErr.message : compactErr
                    );
                }
            }
        }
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

        return monthKey;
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

        return monthKey;
    },

    /* ---------------- PHASE 5 (STAGE 1): NON-BLOCKING FIRESTORE DUAL-WRITE ---------------- */
    dualWriteOrderHistory(storeName, order, db, meta = {}) {
        try {
            if (isDualWriteDisabled() || !db || !storeName || !order || typeof order !== 'object') return;
            const safeStoreName = String(storeName).trim();
            if (!safeStoreName) return;

            const now = Date.now();
            const nowDate = new Date(now);
            const dateKey = nowDate.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
            const [year, month] = dateKey.split('-');
            const monthKey = `${year}-${month}`;
            const rawHour = nowDate.toLocaleTimeString('en-US', { timeZone: 'Europe/Athens', hour: '2-digit', hour12: false }).padStart(2, '0');
            const hour = rawHour === '24' ? '00' : rawHour;

            const structured = (order.structured && typeof order.structured === 'object')
                ? order.structured
                : this.buildOrderStructuredData(order);
            const paymentInfo = (structured && structured.payment && typeof structured.payment === 'object') ? structured.payment : {};

            const docId = normalizeFirestoreDocId(order.id !== undefined && order.id !== null ? order.id : now, 'order');
            const payload = sanitizeForFirestore({
                schemaVersion: 2,
                id: order.id !== undefined && order.id !== null ? order.id : docId,
                store: safeStoreName,
                from: order.from || null,
                text: typeof order.text === 'string' ? order.text : '',
                status: 'completed',
                startTime: order.startTime || null,
                readyTime: order.readyTime || null,
                closedAt: now,
                dateKey,
                monthKey,
                hour,
                closedBy: (meta && meta.closedBy) ? String(meta.closedBy) : null,
                closeAction: (meta && meta.closeAction) ? String(meta.closeAction) : 'pay-order',
                paymentMethod: (meta && meta.paymentMethod) ? String(meta.paymentMethod) : (paymentInfo.method || 'unknown'),
                chargedWallet: (meta && meta.chargedWallet) ? String(meta.chargedWallet) : null,
                chargedAmount: (meta && typeof meta.chargedAmount === 'number' && Number.isFinite(meta.chargedAmount)) ? meta.chargedAmount : null,
                aadeQr: order.aadeQr || null,
                stripeSessionId: order.stripeSessionId || paymentInfo.stripeSessionId || null,
                stripePaymentIntentId: order.stripePaymentIntentId || paymentInfo.stripePaymentIntentId || null,
                paidViaWebhook: Boolean(order.paidViaWebhook),
                total: (structured && typeof structured.total === 'number' && Number.isFinite(structured.total)) ? structured.total : 0,
                orderType: (structured && structured.orderType) ? structured.orderType : 'other',
                table: (structured && structured.table !== undefined) ? structured.table : null,
                structured
            });

            // Fire-and-forget εκτός critical path του socket event
            setImmediate(() => {
                try {
                    Promise.resolve(
                        db.collection('stores')
                            .doc(safeStoreName)
                            .collection('orderHistory')
                            .doc(docId)
                            .set(payload, { merge: true })
                    ).then(() => {
                        if (process.env.DUAL_WRITE_DEBUG === 'true') {
                            console.log(`✅ [DUAL-WRITE][orderHistory] stores/${safeStoreName}/orderHistory/${docId}`);
                        }
                    }).catch(err => {
                        console.error(`⚠️ [DUAL-WRITE][orderHistory] Failed for store=${safeStoreName}, orderId=${docId}:`, err && err.message ? err.message : err);
                    });
                } catch (syncErr) {
                    console.error(`⚠️ [DUAL-WRITE][orderHistory] Sync error for store=${safeStoreName}, orderId=${docId}:`, syncErr && syncErr.message ? syncErr.message : syncErr);
                }
            });
        } catch (err) {
            console.error(`⚠️ [DUAL-WRITE][orderHistory] Prepare error for store=${storeName}:`, err && err.message ? err.message : err);
        }
    },

    dualWriteMonthlyStats(storeName, monthKey, monthStats, db) {
        try {
            if (isDualWriteDisabled() || !db || !storeName || !monthKey || !monthStats || typeof monthStats !== 'object') return;
            const safeStoreName = String(storeName).trim();
            if (!safeStoreName) return;
            const safeMonthKey = normalizeFirestoreDocId(monthKey, 'month');

            const payload = sanitizeForFirestore({
                ...monthStats,
                monthKey: safeMonthKey,
                store: safeStoreName,
                schemaVersion: 2,
                dualWriteUpdatedAt: Date.now()
            });

            const queueKey = `${safeStoreName}::${safeMonthKey}`;
            const existing = monthlyStatsWriteQueue.get(queueKey);
            if (existing && existing.running) {
                // Coalescing: κρατάμε μόνο το πιο πρόσφατο snapshot ώστε να αποφεύγονται out-of-order εγγραφές
                existing.pending = payload;
                return;
            }

            let resolveDone;
            const donePromise = new Promise((resolve) => { resolveDone = resolve; });
            const state = { running: true, pending: null, donePromise, resolveDone };
            monthlyStatsWriteQueue.set(queueKey, state);

            // Fire-and-forget σειριοποιημένο drain ανά (storeName, monthKey)
            setImmediate(async () => {
                let currentPayload = payload;
                try {
                    while (currentPayload) {
                        try {
                            await db.collection('stores')
                                .doc(safeStoreName)
                                .collection('monthlyStats')
                                .doc(safeMonthKey)
                                .set(currentPayload);
                            monthHydrationNotFoundCache.delete(queueKey);
                            statsCompactionCooldowns.delete(queueKey);
                            if (process.env.DUAL_WRITE_DEBUG === 'true') {
                                console.log(`✅ [DUAL-WRITE][monthlyStats] stores/${safeStoreName}/monthlyStats/${safeMonthKey}`);
                            }
                        } catch (writeErr) {
                            console.error(`⚠️ [DUAL-WRITE][monthlyStats] Failed for store=${safeStoreName}, month=${safeMonthKey}:`, writeErr && writeErr.message ? writeErr.message : writeErr);
                        }
                        currentPayload = state.pending;
                        state.pending = null;
                    }
                } finally {
                    state.running = false;
                    if (!state.pending) {
                        monthlyStatsWriteQueue.delete(queueKey);
                    }
                    if (typeof state.resolveDone === 'function') {
                        state.resolveDone();
                    }
                }
            });
        } catch (err) {
            console.error(`⚠️ [DUAL-WRITE][monthlyStats] Prepare error for store=${storeName}, month=${monthKey}:`, err && err.message ? err.message : err);
        }
    },

    /* ---------------- PHASE 5 (STAGE 4): HYDRATION & VERIFIED LEGACY COMPACTION ---------------- */
    getAthensDateParts(now = new Date()) {
        return getAthensDateParts(now);
    },

    getCurrentMonthKey(now = new Date()) {
        return getCurrentMonthKey(now);
    },

    getStatsRetentionMonths() {
        return getStatsRetentionMonths();
    },

    isStatsCompactionEnabled() {
        return isStatsCompactionEnabled();
    },

    isMonthEligibleForCompaction(monthKey, now = new Date(), retentionMonths = getStatsRetentionMonths()) {
        return isMonthEligibleForCompaction(monthKey, now, retentionMonths);
    },

    getMonthlyStatsCompactionMetrics() {
        return {
            ...monthlyStatsCompactionMetrics,
            recentEvents: [...monthlyStatsCompactionMetrics.recentEvents]
        };
    },

    resetMonthlyStatsCompactionMetrics() {
        monthlyStatsCompactionMetrics = createEmptyCompactionMetrics();
    },

    resetStatsMigrationState() {
        monthHydrationNotFoundCache.clear();
        statsCompactionCooldowns.clear();
        monthlyStatsDualReadMetrics = createEmptyDualReadMetrics();
        monthlyStatsCompactionMetrics = createEmptyCompactionMetrics();
    },

    async ensureMonthStatsLoaded(storeName, store, monthKey, db, options = {}) {
        const safeStoreName = (storeName !== undefined && storeName !== null) ? String(storeName).trim() : '';
        const safeMonthKeyRaw = (monthKey !== undefined && monthKey !== null) ? String(monthKey).trim() : '';
        const source = options.source || 'hydrate';
        const useNotFoundCache = Boolean(options.useNotFoundCache);

        if (!store || typeof store !== 'object' || !safeMonthKeyRaw) {
            return { loaded: false, source: 'invalid_args', monthKey: safeMonthKeyRaw || null };
        }

        if (isPlainObject(store.stats) && isPlainObject(store.stats[safeMonthKeyRaw])) {
            return { loaded: true, source: 'memory', monthKey: safeMonthKeyRaw, data: store.stats[safeMonthKeyRaw] };
        }

        if (!db || !safeStoreName || isDualReadDisabled()) {
            return {
                loaded: false,
                source: isDualReadDisabled() ? 'dual_read_disabled' : (!db ? 'no_db' : 'no_store_name'),
                monthKey: safeMonthKeyRaw
            };
        }

        const safeMonthKey = normalizeFirestoreDocId(safeMonthKeyRaw, 'month');
        const cacheKey = `${safeStoreName}::${safeMonthKey}`;

        if (useNotFoundCache) {
            const notFoundUntil = monthHydrationNotFoundCache.get(cacheKey);
            if (notFoundUntil && Date.now() < notFoundUntil) {
                return { loaded: false, source: 'not_found_cached', monthKey: safeMonthKeyRaw };
            }
        }

        const inFlight = monthHydrationInFlight.get(cacheKey);
        if (inFlight) {
            try {
                const sharedDoc = await inFlight;
                if (sharedDoc && (!isPlainObject(store.stats) || !isPlainObject(store.stats[safeMonthKeyRaw]))) {
                    if (!isPlainObject(store.stats)) store.stats = {};
                    store.stats[safeMonthKeyRaw] = deepClonePlain(sharedDoc);
                }
                if (isPlainObject(store.stats) && isPlainObject(store.stats[safeMonthKeyRaw])) {
                    return { loaded: true, source: 'subcollection', monthKey: safeMonthKeyRaw, data: store.stats[safeMonthKeyRaw] };
                }
                return { loaded: false, source: 'not_found', monthKey: safeMonthKeyRaw };
            } catch (_) {
                return { loaded: false, source: 'error', monthKey: safeMonthKeyRaw };
            }
        }

        const fetchPromise = (async () => {
            await waitForPendingMonthlyStatsWrites(safeStoreName, [safeMonthKey]);
            const snap = await db
                .collection('stores')
                .doc(safeStoreName)
                .collection('monthlyStats')
                .doc(safeMonthKey)
                .get();

            if (!snap || !snap.exists || typeof snap.data !== 'function') {
                return null;
            }
            const rawData = snap.data();
            if (!isPlainObject(rawData)) {
                return null;
            }
            return stripMonthlyStatsMetadata(sanitizeForFirestore(rawData));
        })();

        monthHydrationInFlight.set(cacheKey, fetchPromise);
        try {
            const hydratedMonth = await fetchPromise;
            if (!hydratedMonth) {
                monthHydrationNotFoundCache.set(cacheKey, Date.now() + MONTH_HYDRATION_NOT_FOUND_TTL_MS);
                return { loaded: false, source: 'not_found', monthKey: safeMonthKeyRaw };
            }

            monthHydrationNotFoundCache.delete(cacheKey);
            if (!isPlainObject(store.stats)) store.stats = {};
            if (!isPlainObject(store.stats[safeMonthKeyRaw])) {
                store.stats[safeMonthKeyRaw] = deepClonePlain(hydratedMonth);
                if (isDualReadDebugEnabled() || isStatsCompactionDebugEnabled()) {
                    console.log(`💧 [HYDRATE][monthlyStats] Hydrated store=${safeStoreName} month=${safeMonthKeyRaw} into memory (source=${source})`);
                }
            }
            return { loaded: true, source: 'subcollection', monthKey: safeMonthKeyRaw, data: store.stats[safeMonthKeyRaw] };
        } catch (err) {
            console.warn(
                `⚠️ [HYDRATE][monthlyStats] Failed to hydrate store=${safeStoreName} month=${safeMonthKeyRaw} (source=${source}):`,
                err && err.message ? err.message : err
            );
            return { loaded: false, source: 'error', monthKey: safeMonthKeyRaw };
        } finally {
            monthHydrationInFlight.delete(cacheKey);
        }
    },

    async ensureCurrentMonthStatsLoaded(storeName, store, db, options = {}) {
        const monthKey = getCurrentMonthKey(options && options.now ? options.now : new Date());
        return this.ensureMonthStatsLoaded(storeName, store, monthKey, db, options);
    },

    async compactLegacyStoreStats(storeName, store, db, options = {}) {
        const source = options.source || 'compactLegacyStoreStats';
        const now = (options.now instanceof Date && !Number.isNaN(options.now.getTime())) ? options.now : new Date();
        const retentionMonths = (options.retentionMonths !== undefined && options.retentionMonths !== null)
            ? Math.max(1, parseInt(options.retentionMonths, 10) || DEFAULT_STATS_RETENTION_MONTHS)
            : getStatsRetentionMonths();
        const force = Boolean(options.force);
        const safeStoreName = (storeName !== undefined && storeName !== null) ? String(storeName).trim() : '';

        if (!isStatsCompactionEnabled()) {
            monthlyStatsCompactionMetrics.skippedDisabled++;
            return { compactedMonths: [], skippedMonths: [], reason: 'disabled' };
        }

        if (!db || !safeStoreName || !store || !isPlainObject(store.stats)) {
            return { compactedMonths: [], skippedMonths: [], reason: 'invalid_args' };
        }

        const candidateMonths = Object.keys(store.stats)
            .sort()
            .filter((mk) => isPlainObject(store.stats[mk]) && isMonthEligibleForCompaction(mk, now, retentionMonths));

        if (candidateMonths.length === 0) {
            return { compactedMonths: [], skippedMonths: [], reason: 'no_candidates' };
        }

        if (statsCompactionInFlight.has(safeStoreName)) {
            return { compactedMonths: [], skippedMonths: [], reason: 'in_flight' };
        }

        const deleteSentinel = (options.deleteSentinel !== undefined) ? options.deleteSentinel : getFirestoreDeleteSentinel();
        if (!deleteSentinel) {
            console.warn(`⚠️ [COMPACTION] Firestore FieldValue.delete() unavailable — aborting compaction for store=${safeStoreName}.`);
            return { compactedMonths: [], skippedMonths: candidateMonths.map((m) => ({ month: m, reason: 'no_delete_sentinel' })), reason: 'no_delete_sentinel' };
        }

        statsCompactionInFlight.add(safeStoreName);
        monthlyStatsCompactionMetrics.runs++;

        const verifiedMonths = [];
        const verifiedSnapshots = {};
        const skippedMonths = [];
        const verifyParity = (options.verifyParity !== undefined)
            ? Boolean(options.verifyParity)
            : isStatsCompactionParityCheckEnabled();
        const nowMs = Date.now();

        try {
            for (const mk of candidateMonths) {
                const safeMonthKey = normalizeFirestoreDocId(mk, 'month');
                const cooldownKey = `${safeStoreName}::${safeMonthKey}`;

                if (!force) {
                    const retryAfter = statsCompactionCooldowns.get(cooldownKey);
                    if (retryAfter && nowMs < retryAfter) {
                        monthlyStatsCompactionMetrics.skippedCooldown++;
                        skippedMonths.push({ month: mk, reason: 'cooldown' });
                        continue;
                    }
                }

                monthlyStatsCompactionMetrics.monthsEvaluated++;

                const writeWait = await waitForPendingMonthlyStatsWrites(safeStoreName, [safeMonthKey]);
                if (writeWait.timedOut) {
                    monthlyStatsCompactionMetrics.skippedPendingWriteTimeout++;
                    statsCompactionCooldowns.set(cooldownKey, Date.now() + STATS_COMPACTION_RETRY_COOLDOWN_MS);
                    skippedMonths.push({ month: mk, reason: 'pending_write_timeout' });
                    console.warn(`⚠️ [COMPACTION][SKIP] store=${safeStoreName} month=${mk} reason=pending_write_timeout`);
                    continue;
                }

                const legacyBeforeRead = store.stats && store.stats[mk];
                if (!isPlainObject(legacyBeforeRead)) {
                    continue;
                }
                const legacySnapshot = sanitizeForFirestore(legacyBeforeRead);

                let snap;
                try {
                    snap = await db
                        .collection('stores')
                        .doc(safeStoreName)
                        .collection('monthlyStats')
                        .doc(safeMonthKey)
                        .get();
                } catch (readErr) {
                    monthlyStatsCompactionMetrics.firestoreErrors++;
                    statsCompactionCooldowns.set(cooldownKey, Date.now() + STATS_COMPACTION_RETRY_COOLDOWN_MS);
                    skippedMonths.push({ month: mk, reason: 'firestore_read_error' });
                    console.warn(
                        `⚠️ [COMPACTION][SKIP] store=${safeStoreName} month=${mk} reason=firestore_read_error:`,
                        readErr && readErr.message ? readErr.message : readErr
                    );
                    continue;
                }

                if (!snap || !snap.exists || typeof snap.data !== 'function') {
                    monthlyStatsCompactionMetrics.skippedMissingInSubcollection++;
                    statsCompactionCooldowns.set(cooldownKey, Date.now() + STATS_COMPACTION_RETRY_COOLDOWN_MS);
                    skippedMonths.push({ month: mk, reason: 'missing_in_subcollection' });
                    recordCompactionEvent({ store: safeStoreName, month: mk, action: 'skipped', reason: 'missing_in_subcollection', source });
                    console.warn(`⚠️ [COMPACTION][SKIP] store=${safeStoreName} month=${mk} reason=missing_in_subcollection (kept safely in legacy store.stats)`);
                    continue;
                }

                const rawSubData = snap.data();
                if (!isPlainObject(rawSubData)) {
                    monthlyStatsCompactionMetrics.skippedInvalidSubcollectionDoc++;
                    statsCompactionCooldowns.set(cooldownKey, Date.now() + STATS_COMPACTION_RETRY_COOLDOWN_MS);
                    skippedMonths.push({ month: mk, reason: 'invalid_subcollection_doc' });
                    recordCompactionEvent({ store: safeStoreName, month: mk, action: 'skipped', reason: 'invalid_subcollection_doc', source });
                    console.warn(`⚠️ [COMPACTION][SKIP] store=${safeStoreName} month=${mk} reason=invalid_subcollection_doc (kept safely in legacy store.stats)`);
                    continue;
                }

                if (verifyParity) {
                    const comparison = compareMonthlyStatsPayloads(rawSubData, legacySnapshot);
                    if (!comparison.equal) {
                        monthlyStatsCompactionMetrics.skippedParityMismatch++;
                        statsCompactionCooldowns.set(cooldownKey, Date.now() + STATS_COMPACTION_RETRY_COOLDOWN_MS);
                        skippedMonths.push({
                            month: mk,
                            reason: 'parity_mismatch',
                            changedTopLevelKeys: comparison.changedTopLevelKeys,
                            deltas: comparison.deltas
                        });
                        recordCompactionEvent({
                            store: safeStoreName,
                            month: mk,
                            action: 'skipped',
                            reason: 'parity_mismatch',
                            changedTopLevelKeys: comparison.changedTopLevelKeys,
                            source
                        });
                        console.warn(
                            `⚠️ [COMPACTION][SKIP] store=${safeStoreName} month=${mk} reason=parity_mismatch diffKeys=[${comparison.changedTopLevelKeys.join(',')}] (kept safely in legacy store.stats)`
                        );
                        continue;
                    }
                }

                // Επαλήθευση ότι δεν υπήρξε παράλληλη τροποποίηση του store.stats[mk] κατά το async Firestore read
                const legacyAfterRead = store.stats && store.stats[mk];
                if (!isPlainObject(legacyAfterRead) || !deepEqualCanonical(sanitizeForFirestore(legacyAfterRead), legacySnapshot)) {
                    monthlyStatsCompactionMetrics.skippedConcurrentMutation++;
                    skippedMonths.push({ month: mk, reason: 'concurrent_mutation' });
                    console.warn(`⚠️ [COMPACTION][SKIP] store=${safeStoreName} month=${mk} reason=concurrent_mutation`);
                    continue;
                }

                verifiedMonths.push(mk);
                verifiedSnapshots[mk] = legacyAfterRead;
            }

            if (verifiedMonths.length === 0) {
                return { compactedMonths: [], skippedMonths };
            }

            // Αφαιρούμε από τη μνήμη ΠΡΙΝ τη Firestore διαγραφή (με backup για rollback σε σφάλμα)
            // ώστε τυχόν παράλληλο saveStoreToFirebase να μην επανεγγράψει τους υπό διαγραφή μήνες.
            const deleteMap = {};
            const backups = {};
            for (const mk of verifiedMonths) {
                backups[mk] = store.stats[mk];
                delete store.stats[mk];
                deleteMap[mk] = deleteSentinel;
            }

            try {
                await db
                    .collection('stores')
                    .doc(safeStoreName)
                    .set({ stats: deleteMap }, { merge: true });

                monthlyStatsCompactionMetrics.monthsCompacted += verifiedMonths.length;
                for (const mk of verifiedMonths) {
                    const safeMonthKey = normalizeFirestoreDocId(mk, 'month');
                    statsCompactionCooldowns.delete(`${safeStoreName}::${safeMonthKey}`);
                    recordCompactionEvent({ store: safeStoreName, month: mk, action: 'compacted', source });
                }
                console.log(
                    `🧹 [COMPACTION] Removed ${verifiedMonths.length} verified month(s) from legacy stores/${safeStoreName}.stats: [${verifiedMonths.join(', ')}] (retentionMonths=${retentionMonths}, source=${source})`
                );
                return { compactedMonths: verifiedMonths, skippedMonths };
            } catch (deleteErr) {
                // Rollback in-memory state σε περίπτωση αποτυχίας Firestore delete
                if (!isPlainObject(store.stats)) store.stats = {};
                for (const mk of verifiedMonths) {
                    if (!hasOwn(store.stats, mk)) {
                        store.stats[mk] = backups[mk];
                    }
                    const safeMonthKey = normalizeFirestoreDocId(mk, 'month');
                    statsCompactionCooldowns.set(`${safeStoreName}::${safeMonthKey}`, Date.now() + STATS_COMPACTION_RETRY_COOLDOWN_MS);
                }
                monthlyStatsCompactionMetrics.firestoreErrors++;
                console.error(
                    `❌ [COMPACTION] Failed deleting compacted months [${verifiedMonths.join(', ')}] from stores/${safeStoreName}.stats (restored in memory):`,
                    deleteErr && deleteErr.message ? deleteErr.message : deleteErr
                );
                return {
                    compactedMonths: [],
                    skippedMonths: [
                        ...skippedMonths,
                        ...verifiedMonths.map((m) => ({ month: m, reason: 'firestore_delete_error' }))
                    ],
                    error: deleteErr && deleteErr.message ? deleteErr.message : String(deleteErr)
                };
            }
        } finally {
            statsCompactionInFlight.delete(safeStoreName);
        }
    },

    /* ---------------- PHASE 5 (STAGE 3): DUAL-READ, SAFE FALLBACK & RECONCILIATION ---------------- */
    stripMonthlyStatsMetadata(docData) {
        return stripMonthlyStatsMetadata(docData);
    },

    getMonthlyStatsDualReadMetrics() {
        return {
            ...monthlyStatsDualReadMetrics,
            discrepanciesByType: { ...monthlyStatsDualReadMetrics.discrepanciesByType },
            recentDiscrepancies: [...monthlyStatsDualReadMetrics.recentDiscrepancies]
        };
    },

    resetMonthlyStatsDualReadMetrics() {
        monthlyStatsDualReadMetrics = createEmptyDualReadMetrics();
    },

    reconcileMonthlyStatsEntry(storeName, monthKey, subMonth, legacyMonth, options = {}) {
        const source = options.source || 'dual-read';
        const servedFrom = options.servedFrom || 'subcollection';
        const pendingWriteTimedOut = Boolean(options.pendingWriteTimedOut);
        const safeStoreName = String(storeName || '').trim() || 'unknown';
        const safeMonthKey = String(monthKey || '').trim() || 'unknown';

        try {
            const hasSub = isPlainObject(subMonth);
            const hasLegacy = isPlainObject(legacyMonth);

            if (!hasSub && !hasLegacy) {
                return { match: true, discrepancy: null };
            }

            if (!hasSub && hasLegacy) {
                const legacySummary = summarizeMonthStats(sanitizeForFirestore(stripMonthlyStatsMetadata(legacyMonth)));
                const report = {
                    store: safeStoreName,
                    month: safeMonthKey,
                    source,
                    type: 'missing_in_subcollection',
                    changedTopLevelKeys: [],
                    changedDays: [],
                    summary: {
                        subcollection: summarizeMonthStats(null),
                        legacy: legacySummary
                    },
                    deltas: {
                        orders: -legacySummary.orders,
                        turnover: Number((-legacySummary.turnover).toFixed(4)),
                        rewardsGiven: -legacySummary.rewardsGiven,
                        daysCount: -legacySummary.daysCount,
                        treatsCount: -legacySummary.treatsCount
                    },
                    servedFrom,
                    dualWriteDisabled: isDualWriteDisabled(),
                    pendingWriteTimedOut,
                    timestamp: new Date().toISOString()
                };
                recordAndLogDiscrepancy(report);
                return { match: false, discrepancy: report };
            }

            if (hasSub && !hasLegacy) {
                const subSummary = summarizeMonthStats(sanitizeForFirestore(stripMonthlyStatsMetadata(subMonth)));
                const report = {
                    store: safeStoreName,
                    month: safeMonthKey,
                    source,
                    type: 'missing_in_legacy',
                    changedTopLevelKeys: [],
                    changedDays: [],
                    summary: {
                        subcollection: subSummary,
                        legacy: summarizeMonthStats(null)
                    },
                    deltas: {
                        orders: subSummary.orders,
                        turnover: Number(subSummary.turnover.toFixed(4)),
                        rewardsGiven: subSummary.rewardsGiven,
                        daysCount: subSummary.daysCount,
                        treatsCount: subSummary.treatsCount
                    },
                    servedFrom,
                    dualWriteDisabled: isDualWriteDisabled(),
                    pendingWriteTimedOut,
                    timestamp: new Date().toISOString()
                };
                recordAndLogDiscrepancy(report);
                return { match: false, discrepancy: report };
            }

            const comparison = compareMonthlyStatsPayloads(subMonth, legacyMonth);
            if (comparison.equal) {
                return { match: true, discrepancy: null };
            }

            const report = {
                store: safeStoreName,
                month: safeMonthKey,
                source,
                type: 'data_mismatch',
                changedTopLevelKeys: comparison.changedTopLevelKeys,
                changedDays: comparison.changedDays,
                summary: comparison.summary,
                deltas: comparison.deltas,
                servedFrom,
                dualWriteDisabled: isDualWriteDisabled(),
                pendingWriteTimedOut,
                timestamp: new Date().toISOString()
            };
            recordAndLogDiscrepancy(report);
            return { match: false, discrepancy: report };
        } catch (err) {
            console.error(
                `⚠️ [DUAL-READ][RECONCILE] Safe error for store=${safeStoreName}, month=${safeMonthKey}:`,
                err && err.message ? err.message : err
            );
            return { match: false, discrepancy: null };
        }
    },

    async readMonthlyStatsMap(storeName, store, db, options = {}) {
        const source = options.source || 'get-stats';
        const legacyStats = (store && isPlainObject(store.stats)) ? store.stats : {};
        monthlyStatsDualReadMetrics.reads++;

        const safeStoreName = (storeName !== undefined && storeName !== null) ? String(storeName).trim() : '';
        if (isDualReadDisabled() || !db || !safeStoreName) {
            monthlyStatsDualReadMetrics.legacyFallbacks++;
            if (isDualReadDebugEnabled()) {
                const reason = isDualReadDisabled() ? 'disabled_by_env' : (!db ? 'no_firestore_db' : 'no_store_name');
                console.log(`ℹ️ [DUAL-READ][monthlyStats] Using legacy store.stats for store=${safeStoreName || 'unknown'} (source=${source}, reason=${reason})`);
            }
            return legacyStats;
        }

        const readSource = getMonthlyStatsReadSource();

        try {
            const writeWait = await waitForPendingMonthlyStatsWrites(safeStoreName, null);

            const snap = await db
                .collection('stores')
                .doc(safeStoreName)
                .collection('monthlyStats')
                .get();

            const subcollectionStats = {};
            if (snap && typeof snap.forEach === 'function') {
                snap.forEach((doc) => {
                    try {
                        const docId = doc && doc.id ? String(doc.id).trim() : '';
                        const rawData = doc && typeof doc.data === 'function' ? doc.data() : null;
                        if (!docId || !isPlainObject(rawData)) return;
                        subcollectionStats[docId] = stripMonthlyStatsMetadata(sanitizeForFirestore(rawData));
                    } catch (_) {
                        // Αγνοούμε κατεστραμμένο doc ώστε να ενεργοποιηθεί ασφαλώς το fallback για αυτόν τον μήνα
                    }
                });
            }

            const subMonthKeys = Object.keys(subcollectionStats);
            const legacyMonthKeys = Object.keys(legacyStats).filter((k) => isPlainObject(legacyStats[k]));

            if (subMonthKeys.length === 0) {
                monthlyStatsDualReadMetrics.legacyFallbacks++;
                for (const mk of legacyMonthKeys) {
                    this.reconcileMonthlyStatsEntry(safeStoreName, mk, null, legacyStats[mk], {
                        source,
                        servedFrom: 'legacy',
                        pendingWriteTimedOut: writeWait.timedOut
                    });
                }
                if (isDualReadDebugEnabled()) {
                    console.log(`ℹ️ [DUAL-READ][monthlyStats] Empty subcollection for store=${safeStoreName} (source=${source}) — falling back to legacy (${legacyMonthKeys.length} months)`);
                }
                return legacyStats;
            }

            const allMonthKeys = Array.from(new Set([...legacyMonthKeys, ...subMonthKeys])).sort();
            const resolved = {};
            const nowForRead = (options.now instanceof Date && !Number.isNaN(options.now.getTime())) ? options.now : new Date();
            const currentMonthKey = getCurrentMonthKey(nowForRead);
            const compactionEnabled = isStatsCompactionEnabled();
            let usedSubcollectionCount = 0;
            let usedLegacyFallbackCount = 0;

            for (const mk of allMonthKeys) {
                const hasSub = hasOwn(subcollectionStats, mk);
                const hasLegacy = hasOwn(legacyStats, mk) && isPlainObject(legacyStats[mk]);

                if (hasSub && hasLegacy) {
                    const servedFrom = (readSource === 'legacy') ? 'legacy' : 'subcollection';
                    this.reconcileMonthlyStatsEntry(safeStoreName, mk, subcollectionStats[mk], legacyStats[mk], {
                        source,
                        servedFrom,
                        pendingWriteTimedOut: writeWait.timedOut
                    });
                    if (servedFrom === 'legacy') {
                        resolved[mk] = legacyStats[mk];
                        usedLegacyFallbackCount++;
                    } else {
                        resolved[mk] = subcollectionStats[mk];
                        usedSubcollectionCount++;
                    }
                } else if (hasSub && !hasLegacy) {
                    const isExpectedCompacted = compactionEnabled && isMonthEligibleForCompaction(mk, nowForRead);
                    const servedFrom = (readSource === 'legacy') ? 'subcollection_fallback' : 'subcollection';

                    // ✅ Phase 5 (Stage 4): Ενυδάτωση τρέχοντος μήνα στη μνήμη αν έλειπε από store.stats
                    // (Παλαιότεροι compacted μήνες ΔΕΝ επανεγγράφονται στο store.stats ώστε να μην αναιρείται η compaction)
                    if (
                        store &&
                        typeof store === 'object' &&
                        options.hydrateInMemory !== false &&
                        mk === currentMonthKey
                    ) {
                        if (!isPlainObject(store.stats)) store.stats = {};
                        if (!isPlainObject(store.stats[mk])) {
                            store.stats[mk] = deepClonePlain(subcollectionStats[mk]);
                        }
                    }

                    if (isExpectedCompacted) {
                        monthlyStatsDualReadMetrics.compactedSubcollectionHits++;
                    } else {
                        this.reconcileMonthlyStatsEntry(safeStoreName, mk, subcollectionStats[mk], null, {
                            source,
                            servedFrom,
                            pendingWriteTimedOut: writeWait.timedOut
                        });
                    }
                    resolved[mk] = subcollectionStats[mk];
                    usedSubcollectionCount++;
                } else if (!hasSub && hasLegacy) {
                    this.reconcileMonthlyStatsEntry(safeStoreName, mk, null, legacyStats[mk], {
                        source,
                        servedFrom: 'legacy',
                        pendingWriteTimedOut: writeWait.timedOut
                    });
                    resolved[mk] = legacyStats[mk];
                    usedLegacyFallbackCount++;
                }
            }

            if (usedSubcollectionCount > 0) {
                monthlyStatsDualReadMetrics.subcollectionHits++;
            } else {
                monthlyStatsDualReadMetrics.legacyFallbacks++;
            }

            if (isDualReadDebugEnabled()) {
                console.log(
                    `✅ [DUAL-READ][monthlyStats] store=${safeStoreName} source=${source} mode=${readSource} months=${allMonthKeys.length} (sub=${usedSubcollectionCount}, legacyFallback=${usedLegacyFallbackCount})`
                );
            }

            return resolved;
        } catch (readErr) {
            monthlyStatsDualReadMetrics.firestoreErrors++;
            monthlyStatsDualReadMetrics.legacyFallbacks++;
            console.warn(
                `⚠️ [DUAL-READ][monthlyStats] Firestore read failed for store=${safeStoreName} (source=${source}) — falling back to legacy store.stats:`,
                readErr && readErr.message ? readErr.message : readErr
            );
            return legacyStats;
        }
    },

    async readMonthlyStatsForMonths(storeName, store, db, monthKeys = [], options = {}) {
        const source = options.source || 'sendDailyReport';
        const legacyStats = (store && isPlainObject(store.stats)) ? store.stats : {};
        monthlyStatsDualReadMetrics.reads++;

        const uniqueMonths = Array.from(
            new Set(
                (Array.isArray(monthKeys) ? monthKeys : [])
                    .map((k) => (k !== undefined && k !== null ? String(k).trim() : ''))
                    .filter(Boolean)
            )
        );

        const buildLegacySubset = () => {
            const out = {};
            for (const mk of uniqueMonths) {
                if (hasOwn(legacyStats, mk) && isPlainObject(legacyStats[mk])) {
                    out[mk] = legacyStats[mk];
                }
            }
            return out;
        };

        if (uniqueMonths.length === 0) {
            return {};
        }

        const safeStoreName = (storeName !== undefined && storeName !== null) ? String(storeName).trim() : '';
        if (isDualReadDisabled() || !db || !safeStoreName) {
            monthlyStatsDualReadMetrics.legacyFallbacks++;
            if (isDualReadDebugEnabled()) {
                const reason = isDualReadDisabled() ? 'disabled_by_env' : (!db ? 'no_firestore_db' : 'no_store_name');
                console.log(`ℹ️ [DUAL-READ][monthlyStats] Targeted read using legacy store.stats for store=${safeStoreName || 'unknown'} months=[${uniqueMonths.join(',')}] (source=${source}, reason=${reason})`);
            }
            return buildLegacySubset();
        }

        const readSource = getMonthlyStatsReadSource();
        const writeWait = await waitForPendingMonthlyStatsWrites(safeStoreName, uniqueMonths);

        const resolved = {};
        const nowForRead = (options.now instanceof Date && !Number.isNaN(options.now.getTime())) ? options.now : new Date();
        const currentMonthKey = getCurrentMonthKey(nowForRead);
        const compactionEnabled = isStatsCompactionEnabled();
        let usedSubcollectionCount = 0;
        let usedLegacyFallbackCount = 0;

        await Promise.all(uniqueMonths.map(async (mk) => {
            const safeMonthKey = normalizeFirestoreDocId(mk, 'month');
            const hasLegacy = hasOwn(legacyStats, mk) && isPlainObject(legacyStats[mk]);
            const legacyMonth = hasLegacy ? legacyStats[mk] : null;

            try {
                const snap = await db
                    .collection('stores')
                    .doc(safeStoreName)
                    .collection('monthlyStats')
                    .doc(safeMonthKey)
                    .get();

                const rawData = (snap && snap.exists && typeof snap.data === 'function') ? snap.data() : null;
                const hasSub = isPlainObject(rawData);
                const subMonth = hasSub ? stripMonthlyStatsMetadata(sanitizeForFirestore(rawData)) : null;

                if (hasSub && hasLegacy) {
                    const servedFrom = (readSource === 'legacy') ? 'legacy' : 'subcollection';
                    this.reconcileMonthlyStatsEntry(safeStoreName, mk, subMonth, legacyMonth, {
                        source,
                        servedFrom,
                        pendingWriteTimedOut: writeWait.timedOut
                    });
                    if (servedFrom === 'legacy') {
                        resolved[mk] = legacyMonth;
                        usedLegacyFallbackCount++;
                    } else {
                        resolved[mk] = subMonth;
                        usedSubcollectionCount++;
                    }
                } else if (hasSub && !hasLegacy) {
                    const isExpectedCompacted = compactionEnabled && isMonthEligibleForCompaction(mk, nowForRead);
                    const servedFrom = (readSource === 'legacy') ? 'subcollection_fallback' : 'subcollection';

                    if (
                        store &&
                        typeof store === 'object' &&
                        options.hydrateInMemory !== false &&
                        mk === currentMonthKey
                    ) {
                        if (!isPlainObject(store.stats)) store.stats = {};
                        if (!isPlainObject(store.stats[mk])) {
                            store.stats[mk] = deepClonePlain(subMonth);
                        }
                    }

                    if (isExpectedCompacted) {
                        monthlyStatsDualReadMetrics.compactedSubcollectionHits++;
                    } else {
                        this.reconcileMonthlyStatsEntry(safeStoreName, mk, subMonth, null, {
                            source,
                            servedFrom,
                            pendingWriteTimedOut: writeWait.timedOut
                        });
                    }
                    resolved[mk] = subMonth;
                    usedSubcollectionCount++;
                } else if (!hasSub && hasLegacy) {
                    this.reconcileMonthlyStatsEntry(safeStoreName, mk, null, legacyMonth, {
                        source,
                        servedFrom: 'legacy',
                        pendingWriteTimedOut: writeWait.timedOut
                    });
                    resolved[mk] = legacyMonth;
                    usedLegacyFallbackCount++;
                }
            } catch (readErr) {
                monthlyStatsDualReadMetrics.firestoreErrors++;
                console.warn(
                    `⚠️ [DUAL-READ][monthlyStats] Firestore targeted read failed for store=${safeStoreName}, month=${safeMonthKey} (source=${source}) — falling back to legacy:`,
                    readErr && readErr.message ? readErr.message : readErr
                );
                if (hasLegacy) {
                    resolved[mk] = legacyMonth;
                    usedLegacyFallbackCount++;
                }
            }
        }));

        if (usedSubcollectionCount > 0) {
            monthlyStatsDualReadMetrics.subcollectionHits++;
        } else {
            monthlyStatsDualReadMetrics.legacyFallbacks++;
        }

        if (isDualReadDebugEnabled()) {
            console.log(
                `✅ [DUAL-READ][monthlyStats] Targeted read store=${safeStoreName} source=${source} mode=${readSource} months=[${uniqueMonths.join(',')}] (sub=${usedSubcollectionCount}, legacyFallback=${usedLegacyFallbackCount})`
            );
        }

        return resolved;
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

    async sendDailyReport(store, transporter, options = {}) {
        const email = store.settings.adminEmail;
        if (!email) return;

        const now = new Date();
        const todayStr = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });
        
        const yesterday = new Date(now);
        yesterday.setDate(yesterday.getDate() - 1);
        const yesterdayStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'Europe/Athens' });

        const [todayY, todayM] = todayStr.split('-');
        const [yestY, yestM] = yesterdayStr.split('-');
        const targetMonths = Array.from(new Set([`${todayY}-${todayM}`, `${yestY}-${yestM}`]));

        let resolvedStats = (store && isPlainObject(store.stats)) ? store.stats : {};
        if (options && options.storeName && options.db) {
            try {
                resolvedStats = await this.readMonthlyStatsForMonths(
                    options.storeName,
                    store,
                    options.db,
                    targetMonths,
                    { source: 'sendDailyReport' }
                );
            } catch (readErr) {
                console.warn(
                    `⚠️ [DUAL-READ][sendDailyReport] Unexpected error for store=${options.storeName} — falling back to legacy store.stats:`,
                    readErr && readErr.message ? readErr.message : readErr
                );
                resolvedStats = (store && isPlainObject(store.stats)) ? store.stats : {};
            }
        }

        const getStats = (d) => {
            const [y, m, day] = d.split('-');
            return resolvedStats?.[`${y}-${m}`]?.days?.[day];
        };

        const sToday = getStats(todayStr);
        const sYesterday = getStats(yesterdayStr);

        if (!sToday && !sYesterday) return;

        let html = `<h1>📊 BellGo Report: ${store.settings.name}</h1>`;
        
        if (sYesterday) {
            html += `<h3>📅 Χθες (${yesterdayStr})</h3><p>💰 Τζίρος: <b>${(Number(sYesterday.turnover) || 0).toFixed(2)}€</b></p><p>📦 Παραγγελίες: ${sYesterday.orders || 0}</p><hr>`;
        }
        if (sToday) {
            html += `<h3>📅 Σήμερα (${todayStr}) - Έως τώρα</h3><p>💰 Τζίρος: <b>${(Number(sToday.turnover) || 0).toFixed(2)}€</b></p><p>📦 Παραγγελίες: ${sToday.orders || 0}</p><hr>`;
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