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

// ✅ Phase 4 (Push Notifications): Multi-Device, Global Token Uniqueness & Shift Hygiene
const globalTokenOwners = new Map();
const tokenUniquenessQueues = new Map();
const recentlyInvalidatedTokens = new Map();
const INVALIDATED_TOKEN_TTL_MS = 15 * 60 * 1000;
const INVALIDATED_TOKEN_MAX_ENTRIES = 5000;
const MAX_DEVICES_PER_USER = 5;
const DEFAULT_STALE_SHIFT_HOURS = 14;
const ONLINE_DEVICE_GRACE_MS = 20 * 1000;
const ALARM_PUSH_TTL_SECONDS = 300;
const ALARM_RETRY_SCHEDULE_MS = [15000, 15000, 30000, 30000, 60000, 60000];
const ALARM_MAX_RING_WINDOW_MS = 5 * 60 * 1000;
const LAST_SEEN_PERSIST_INTERVAL_MS = 20 * 60 * 1000;
const LAST_SEEN_DISCONNECT_DEBOUNCE_MS = 60 * 1000;
const lastSeenPersistedAt = new Map();
const DEFAULT_SHIFT_HYGIENE = {
    enabled: true,
    autoEndShiftOnReset: true,
    staleShiftHours: DEFAULT_STALE_SHIFT_HOURS,
    includeAdminsInAutoOffDuty: false,
    respectStoreClosedForStaff: false
};
const DEFAULT_CARD_PAYMENTS = {
    acceptCard: true,
    acceptCardDelivery: true
};

const normalizeCardPaymentsSettings = (raw) => {
    const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const acceptCard = src.acceptCard !== undefined ? Boolean(src.acceptCard) : DEFAULT_CARD_PAYMENTS.acceptCard;
    const rawDelivery = src.acceptCardDelivery !== undefined ? Boolean(src.acceptCardDelivery) : DEFAULT_CARD_PAYMENTS.acceptCardDelivery;
    return {
        acceptCard,
        acceptCardDelivery: acceptCard ? rawDelivery : false
    };
};

const isMultiDevicePushDisabled = () => process.env.DISABLE_MULTI_DEVICE_PUSH === 'true';
const isGlobalTokenUniquenessDisabled = () => process.env.DISABLE_GLOBAL_TOKEN_UNIQUENESS === 'true';
const isShiftHygieneDisabled = () => process.env.DISABLE_SHIFT_HYGIENE === 'true';

const hashFcmTokenInternal = (token) => {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
};

const sanitizeDeviceIdInternal = (rawId) => {
    if (rawId === null || rawId === undefined) return '';
    const cleaned = String(rawId).trim().replace(/[^a-zA-Z0-9._:-]/g, '_');
    if (!cleaned) return '';
    return cleaned.slice(0, 80);
};

const normalizeShiftHygieneSettings = (raw) => {
    const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const parsedHours = Number(src.staleShiftHours);
    const staleShiftHours = Number.isFinite(parsedHours)
        ? Math.min(48, Math.max(4, Math.floor(parsedHours)))
        : DEFAULT_SHIFT_HYGIENE.staleShiftHours;
    return {
        enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_SHIFT_HYGIENE.enabled,
        autoEndShiftOnReset: src.autoEndShiftOnReset !== undefined ? Boolean(src.autoEndShiftOnReset) : DEFAULT_SHIFT_HYGIENE.autoEndShiftOnReset,
        staleShiftHours,
        includeAdminsInAutoOffDuty: src.includeAdminsInAutoOffDuty !== undefined ? Boolean(src.includeAdminsInAutoOffDuty) : DEFAULT_SHIFT_HYGIENE.includeAdminsInAutoOffDuty,
        respectStoreClosedForStaff: src.respectStoreClosedForStaff !== undefined ? Boolean(src.respectStoreClosedForStaff) : DEFAULT_SHIFT_HYGIENE.respectStoreClosedForStaff
    };
};

const enqueueTokenUniquenessTask = (tokenHash, taskFn) => {
    const prev = tokenUniquenessQueues.get(tokenHash) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(() => taskFn())
        .catch((err) => {
            console.warn(`⚠️ [TOKEN UNIQUENESS] Async reconciliation warning (${tokenHash.slice(0, 12)}):`, err && err.message ? err.message : err);
        })
        .finally(() => {
            if (tokenUniquenessQueues.get(tokenHash) === next) {
                tokenUniquenessQueues.delete(tokenHash);
            }
        });
    tokenUniquenessQueues.set(tokenHash, next);
    return next;
};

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
    shiftHygiene: { ...DEFAULT_SHIFT_HYGIENE },
    cardPayments: { ...DEFAULT_CARD_PAYMENTS },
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
    DEFAULT_CARD_PAYMENTS,
    normalizeCardPaymentsSettings,
    ALARM_PUSH_TTL_SECONDS,
    ALARM_RETRY_SCHEDULE_MS,
    ALARM_MAX_RING_WINDOW_MS,
    LAST_SEEN_PERSIST_INTERVAL_MS,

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

    /* ---------------- SHARED STOCK RESTORATION (ORDER CANCELLATION) ---------------- */
    restoreStock(store, storeName, text, actionName, io, db, storesData) {
        if (!store || !store.menu || !Array.isArray(store.menu) || typeof text !== 'string' || !text.trim()) return false;
        let menuChanged = false;
        console.log(`\n[STOCK RESTORE] === RESTORING STOCK FOR ${actionName} ===`);

        const lines = text.split('\n');
        lines.forEach(line => {
            let cleanLine = line
                .replace(/✅/g, '')
                .replace(/💶/g, '')
                .replace(/💳/g, '')
                .replace(/💵/g, '')
                .replace(/\+\+/g, '')
                .replace(/PAID/gi, '')
                .replace(/\s*\((KERASMA|LATHOS)\)\s*/g, '')
                .replace(/[\r\n\t]/g, '')
                .trim();
            if (!cleanLine || cleanLine.startsWith('[') || cleanLine === '---') return;
            if (/^(👤|📍|📮|🏢|📞|📝|❗)/.test(cleanLine)) return;

            let qty = 1;
            let restLine = cleanLine;
            const qtyMatch = cleanLine.match(/^(\d+)(?:x|X)?\s+(.*)$/);
            if (qtyMatch) { qty = parseInt(qtyMatch[1], 10); restLine = qtyMatch[2].trim(); }
            if (!Number.isInteger(qty) || qty <= 0) return;

            let itemName = restLine;
            const lastColonIdx = restLine.lastIndexOf(':');
            if (lastColonIdx !== -1) {
                const possiblePrice = restLine.substring(lastColonIdx + 1).trim();
                if (/^[\d.,]+$/.test(possiblePrice)) { itemName = restLine.substring(0, lastColonIdx).trim(); }
            }

            let baseName = itemName.replace(/\s*\(\+.*?\)$/, '').trim();
            let safeItemName = normalizeTextKey(itemName);
            let safeBaseName = normalizeTextKey(baseName);
            if (!safeItemName && !safeBaseName) return;

            for (let cat of store.menu) {
                if (!cat.items || !Array.isArray(cat.items)) continue;
                let item = cat.items.find(i => {
                    if (typeof i !== 'object' || !i.name) return false;
                    let dbName = normalizeTextKey(i.name);
                    return dbName === safeItemName || dbName === safeBaseName;
                });
                if (item && item.useStock) {
                    const prevStock = parseInt(item.stock) || 0;
                    item.stock = prevStock + qty;
                    if (prevStock <= 0 && item.stock > 0) {
                        item.enabled = true;
                        console.log(`[STOCK RESTORE] ✅ RE-ENABLED "${item.name}" (Stock: ${item.stock})`);
                    } else {
                        console.log(`[STOCK RESTORE] MATCH: "${item.name}" (${prevStock} -> ${item.stock})`);
                    }
                    menuChanged = true;
                    break;
                }
            }
        });

        if (menuChanged) {
            console.log(`[STOCK RESTORE] Saving restored menu stock to DB...`);
            if (db && storesData && storeName) this.saveStoreToFirebase(storeName, db, storesData);
            if (io && storeName) io.to(storeName).emit('menu-update', store.menu);
        }
        console.log(`[STOCK RESTORE] === END STOCK RESTORE ===\n`);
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
        let data = { settings: { ...defaultSettings, shiftHygiene: { ...DEFAULT_SHIFT_HYGIENE }, cardPayments: { ...DEFAULT_CARD_PAYMENTS } }, menu: [], orders: [], staffTokens: {}, staffDevices: {}, wallets: {}, reservations: [] };

        try {
            if (db) {
                const doc = await db.collection('stores').doc(storeName).get();
                if (doc.exists) {
                    const firebaseData = doc.data();
                    if (firebaseData.settings) {
                        data.settings = {
                            ...defaultSettings,
                            ...firebaseData.settings,
                            shiftHygiene: normalizeShiftHygieneSettings(firebaseData.settings.shiftHygiene),
                            cardPayments: normalizeCardPaymentsSettings(firebaseData.settings.cardPayments)
                        };
                    }
                    if (firebaseData.menu) data.menu = firebaseData.menu;
                    if (firebaseData.staffTokens) data.staffTokens = firebaseData.staffTokens;
                    if (firebaseData.staffDevices && isPlainObject(firebaseData.staffDevices)) data.staffDevices = firebaseData.staffDevices;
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
        this.hydrateStaffDevicesFromLegacyTokens(storeName, data, db, null);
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
            adminSafe.cardPayments = normalizeCardPaymentsSettings(settings.cardPayments);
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
                cardPayments: normalizeCardPaymentsSettings(settings.cardPayments)
            };
        }

        // Staff (waiter / driver / kitchen / non-admin): αφαίρεση ευαίσθητων credentials & εσωτερικών admin δεδομένων
        const safe = { ...settings };
        safe.cardPayments = normalizeCardPaymentsSettings(settings.cardPayments);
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

    buildStaffList(storeName, storesData, activeUsers) {
        if (!storeName || !storesData || !storesData[storeName]) return [];
        const store = storesData[storeName];
        const safeActiveUsers = (activeUsers && typeof activeUsers === 'object') ? activeUsers : {};

        let activeList = Object.values(safeActiveUsers)
            .filter(u => u && u.store === storeName && this.normalizeRole(u.role, 'customer') !== 'customer');

        let list = [];
        const seenUsers = new Set();

        const now = Date.now();
        activeList.forEach(u => {
            if (!u.username) return;
            const lower = u.username.toLowerCase();
            if (!seenUsers.has(lower)) {
                seenUsers.add(lower);
                const dutyState = this.evaluateUserDutyState(store, u.username, u, now);
                const deviceCount = this.countUserDevices(store, u.username, u);
                list.push({
                    name: u.username, username: u.username, role: this.normalizeRole(u.role, 'waiter'), status: u.status,
                    isRinging: u.isRinging, alarmFailed: u.alarmFailed, alarmReceived: u.alarmReceived, isAndroid: u.isAndroid,
                    secondsSinceSeen: (now - u.lastSeen) / 1000,
                    dutyStatus: dutyState.dutyStatus,
                    dutyReason: dutyState.dutyReason,
                    deviceCount
                });
            }
        });

        const persistedUsers = new Map();
        if (store.staffDevices && isPlainObject(store.staffDevices)) {
            Object.entries(store.staffDevices).forEach(([username, record]) => {
                if (username && isPlainObject(record)) {
                    persistedUsers.set(username, record.role);
                }
            });
        }
        if (store.staffTokens && isPlainObject(store.staffTokens)) {
            Object.entries(store.staffTokens).forEach(([username, tokenData]) => {
                if (username && !persistedUsers.has(username)) {
                    persistedUsers.set(username, tokenData && tokenData.role);
                }
            });
        }

        persistedUsers.forEach((rawRole, username) => {
            if (!seenUsers.has(username.toLowerCase())) {
                const tokenRole = this.normalizeRole(rawRole, 'waiter');
                if (tokenRole !== 'admin' && tokenRole !== 'customer') {
                    const dutyState = this.evaluateUserDutyState(store, username, null, now);
                    const deviceCount = this.countUserDevices(store, username, null);
                    list.push({
                        name: username, username: username,
                        role: tokenRole,
                        status: 'offline', isRinging: false,
                        dutyStatus: dutyState.dutyStatus,
                        dutyReason: dutyState.dutyReason,
                        deviceCount
                    });
                    seenUsers.add(username.toLowerCase());
                }
            }
        });

        return list;
    },

    broadcastStaffList(storeName, io, storesData, activeUsers) {
        if (!storeName || !io || !storesData || !storesData[storeName]) return [];
        const list = this.buildStaffList(storeName, storesData, activeUsers);
        io.to(`${storeName}__admin`).emit('staff-list-update', list);
        io.to(`${storeName}__staff`).emit('staff-list-update', list);
        return list;
    },

    sendInitialStoreSnapshot(socket, storeName, storesData, activeUsers, options = {}) {
        if (!socket || !storeName || !storesData || !storesData[storeName]) return;
        const store = storesData[storeName];
        const normalizedRole = this.normalizeRole(socket.role, 'customer');

        socket.emit('menu-update', store.menu || []);
        socket.emit('orders-update', store.orders || []);
        socket.emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, normalizedRole));

        if (this.isStaffRole(normalizedRole)) {
            socket.emit('wallet-update', store.wallets || {});
            if (options && options.includeStaffList) {
                socket.emit('staff-list-update', this.buildStaffList(storeName, storesData, activeUsers));
            }
        }
    },

    async updateStoreClients(storeName, io, storesData, activeUsers, db, options = {}) {
        if (!storeName || !storesData || !storesData[storeName]) return;
        const store = storesData[storeName];
        const opts = (options && typeof options === 'object') ? options : {};
        const staffOnly = Boolean(opts.staffOnly);
        const persist = opts.persist !== undefined ? Boolean(opts.persist) : !staffOnly;

        if (staffOnly) {
            this.broadcastStaffList(storeName, io, storesData, activeUsers);
            if (persist) {
                await this.saveStoreToFirebase(storeName, db, storesData);
            }
            return;
        }

        const list = this.buildStaffList(storeName, storesData, activeUsers);

        io.to(storeName).emit('staff-list-update', list);
        io.to(storeName).emit('orders-update', store.orders);
        io.to(storeName).emit('menu-update', store.menu || []); 
        io.to(`${storeName}__admin`).emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, 'admin'));
        io.to(`${storeName}__staff`).emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, 'staff'));
        io.to(`${storeName}__customer`).emit('store-settings-update', this.sanitizeSettingsForRole(store.settings, 'customer'));
        io.to(storeName).emit('wallet-update', store.wallets || {});
        
        if (persist) {
            await this.saveStoreToFirebase(storeName, db, storesData);
        }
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
            const resolvedHistoryStatus = (meta && meta.status)
                ? String(meta.status)
                : (order.status === 'cancelled' ? 'cancelled' : 'completed');
            const payload = sanitizeForFirestore({
                schemaVersion: 2,
                id: order.id !== undefined && order.id !== null ? order.id : docId,
                store: safeStoreName,
                from: order.from || null,
                text: typeof order.text === 'string' ? order.text : '',
                status: resolvedHistoryStatus,
                startTime: order.startTime || null,
                readyTime: order.readyTime || null,
                closedAt: now,
                cancelledAt: resolvedHistoryStatus === 'cancelled' ? now : null,
                cancelReason: (meta && meta.cancelReason) ? String(meta.cancelReason) : null,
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

    /* ---------------- PHASE 4: MULTI-DEVICE PUSH, GLOBAL TOKEN UNIQUENESS & SHIFT HYGIENE ---------------- */
    resetPushPhase4State() {
        globalTokenOwners.clear();
        tokenUniquenessQueues.clear();
    },

    getGlobalTokenOwnersSnapshot() {
        const out = {};
        for (const [hash, owner] of globalTokenOwners.entries()) {
            out[hash] = { ...owner };
        }
        return out;
    },

    normalizeShiftHygieneSettings(raw) {
        return normalizeShiftHygieneSettings(raw);
    },

    hashFcmToken(token) {
        if (typeof token !== 'string' || !token.trim()) return '';
        return hashFcmTokenInternal(token.trim());
    },

    isAndroidWebViewSocket(socket) {
        try {
            const headers = (socket && socket.handshake && socket.handshake.headers) || {};
            const ua = headers['user-agent'] ? String(headers['user-agent']) : '';
            const requestedWith = headers['x-requested-with'] ? String(headers['x-requested-with']).trim().toLowerCase() : '';
            if (requestedWith && requestedWith !== 'xmlhttprequest' && !requestedWith.includes('chrome') && !requestedWith.includes('browser') && /bellgo|roasters/i.test(requestedWith)) {
                return true;
            }
            if (!ua || !/Android/i.test(ua)) return false;
            return /;\s*wv\)|\bwv\b/i.test(ua) || (/Version\/\d+\.\d+/i.test(ua) && /Chrome\//i.test(ua));
        } catch (_) {
            return false;
        }
    },

    isNativeClientSocket(socket) {
        try {
            if (this.isAndroidWebViewSocket(socket)) return true;
            const headers = (socket && socket.handshake && socket.handshake.headers) || {};
            const ua = headers['user-agent'] ? String(headers['user-agent']) : '';
            if (ua && /\b(?:okhttp|dalvik)\b/i.test(ua)) {
                return true;
            }
            return false;
        } catch (_) {
            return false;
        }
    },

    resolveTriStateIsNative(incomingIsNative, ...protectedFlags) {
        if (incomingIsNative === true || protectedFlags.some(f => f === true)) {
            return true;
        }
        if (incomingIsNative === false) {
            return false;
        }
        if (protectedFlags.some(f => f === false) && !protectedFlags.some(f => f === undefined)) {
            return false;
        }
        return undefined;
    },

    markTokenInvalidated(token, now = Date.now()) {
        if (typeof token !== 'string' || !token.trim()) return;
        const tokenHash = hashFcmTokenInternal(token.trim());
        if (recentlyInvalidatedTokens.size >= INVALIDATED_TOKEN_MAX_ENTRIES) {
            for (const [k, ts] of recentlyInvalidatedTokens.entries()) {
                if ((now - ts) > INVALIDATED_TOKEN_TTL_MS) {
                    recentlyInvalidatedTokens.delete(k);
                }
            }
        }
        recentlyInvalidatedTokens.set(tokenHash, now);
    },

    isRecentlyInvalidatedToken(token, now = Date.now()) {
        if (typeof token !== 'string' || !token.trim()) return false;
        const tokenHash = hashFcmTokenInternal(token.trim());
        const ts = recentlyInvalidatedTokens.get(tokenHash);
        if (!ts) return false;
        if ((now - ts) > INVALIDATED_TOKEN_TTL_MS) {
            recentlyInvalidatedTokens.delete(tokenHash);
            return false;
        }
        return true;
    },

    findNativeFlagForToken(store, username, token) {
        if (!store || !username || typeof token !== 'string' || !token.trim()) return false;
        const cleanTok = token.trim();
        const devices = store.staffDevices && store.staffDevices[username] && store.staffDevices[username].devices;
        if (isPlainObject(devices)) {
            for (const dev of Object.values(devices)) {
                if (dev && dev.token === cleanTok && dev.isNative) {
                    return true;
                }
            }
        }
        if (store.staffTokens && store.staffTokens[username] && store.staffTokens[username].token === cleanTok && store.staffTokens[username].isNative) {
            return true;
        }
        return false;
    },

    resolveDeviceKey({ deviceId = null, token = null, isNative = false, isAndroid = false, socket = null } = {}) {
        const cleanDeviceId = sanitizeDeviceIdInternal(deviceId);
        if (cleanDeviceId) {
            return cleanDeviceId.startsWith('dev:') ? cleanDeviceId : `dev:${cleanDeviceId}`;
        }

        const existingKey = (socket && typeof socket.deviceKey === 'string') ? socket.deviceKey : '';
        if (existingKey && existingKey.startsWith('dev:')) {
            return existingKey;
        }

        const cleanToken = (typeof token === 'string') ? token.trim() : '';
        if (cleanToken) {
            return `tok:${hashFcmTokenInternal(cleanToken).slice(0, 16)}`;
        }

        if (existingKey) {
            return existingKey;
        }

        const platformTag = isNative ? 'native' : (isAndroid ? 'android' : 'web');
        const sockTag = (socket && socket.id) ? sanitizeDeviceIdInternal(socket.id) : String(Date.now());
        return `legacy:${platformTag}:${sockTag}`;
    },

    deleteStoreStaffDeviceFromFirestore(storeName, username, deviceKey, db, admin) {
        if (!db || !storeName || !username || !deviceKey) return;
        const deleteSentinel = (
            admin &&
            admin.firestore &&
            admin.firestore.FieldValue &&
            typeof admin.firestore.FieldValue.delete === 'function'
        )
            ? admin.firestore.FieldValue.delete()
            : getFirestoreDeleteSentinel();
        if (!deleteSentinel) return;

        const docRef = db.collection('stores').doc(storeName);
        const FieldPathCtor = (admin && admin.firestore && typeof admin.firestore.FieldPath === 'function')
            ? admin.firestore.FieldPath
            : null;

        try {
            if (FieldPathCtor) {
                const fieldPath = new FieldPathCtor('staffDevices', String(username), 'devices', String(deviceKey));
                return Promise.resolve(docRef.update(fieldPath, deleteSentinel))
                    .catch(e => console.log("Firestore device delete error (ignored):", e && e.message ? e.message : e));
            }
            if (!String(username).includes('.') && !String(deviceKey).includes('.')) {
                return Promise.resolve(docRef.update({ [`staffDevices.${username}.devices.${deviceKey}`]: deleteSentinel }))
                    .catch(e => console.log("Firestore device delete error (ignored):", e && e.message ? e.message : e));
            }
        } catch (e) {
            console.log("Firestore device delete error (ignored):", e && e.message ? e.message : e);
        }
    },

    deleteStoreStaffDevicesUserFromFirestore(storeName, username, db, admin) {
        if (!db || !storeName || !username) return;
        const deleteSentinel = (
            admin &&
            admin.firestore &&
            admin.firestore.FieldValue &&
            typeof admin.firestore.FieldValue.delete === 'function'
        )
            ? admin.firestore.FieldValue.delete()
            : getFirestoreDeleteSentinel();
        if (!deleteSentinel) return;

        const docRef = db.collection('stores').doc(storeName);
        const FieldPathCtor = (admin && admin.firestore && typeof admin.firestore.FieldPath === 'function')
            ? admin.firestore.FieldPath
            : null;

        try {
            if (FieldPathCtor) {
                const fieldPath = new FieldPathCtor('staffDevices', String(username));
                return Promise.resolve(docRef.update(fieldPath, deleteSentinel))
                    .catch(e => console.log("Firestore staffDevices user delete error (ignored):", e && e.message ? e.message : e));
            }
            if (!String(username).includes('.')) {
                return Promise.resolve(docRef.update({ [`staffDevices.${username}`]: deleteSentinel }))
                    .catch(e => console.log("Firestore staffDevices user delete error (ignored):", e && e.message ? e.message : e));
            }
        } catch (e) {
            console.log("Firestore staffDevices user delete error (ignored):", e && e.message ? e.message : e);
        }
    },

    ensureUserDeviceRecord(store, username, role = 'waiter', now = Date.now()) {
        if (!store || !username) return null;
        if (!isPlainObject(store.staffDevices)) store.staffDevices = {};
        let record = store.staffDevices[username];
        if (!isPlainObject(record)) {
            const legacy = (store.staffTokens && isPlainObject(store.staffTokens[username])) ? store.staffTokens[username] : null;
            record = {
                role: this.normalizeRole(role || (legacy && legacy.role), 'waiter'),
                dutyStatus: 'on_duty',
                dutyReason: null,
                dutyUpdatedAt: now,
                shiftStartedAt: now,
                devices: {}
            };
            if (legacy && typeof legacy.token === 'string' && legacy.token.trim()) {
                const legacyToken = legacy.token.trim();
                const legacyDevKey = `tok:${hashFcmTokenInternal(legacyToken).slice(0, 16)}`;
                const legacyDevice = {
                    token: legacyToken,
                    role: this.normalizeRole(legacy.role, record.role),
                    isAndroid: legacy.isNative === true,
                    platform: legacy.isNative === true ? 'native-android' : (legacy.isNative === false ? 'web' : 'unknown'),
                    updatedAt: now,
                    lastSeenAt: now
                };
                if (typeof legacy.isNative === 'boolean') {
                    legacyDevice.isNative = legacy.isNative;
                }
                record.devices[legacyDevKey] = legacyDevice;
            }
            store.staffDevices[username] = record;
        } else {
            if (!isPlainObject(record.devices)) record.devices = {};
            if (!record.dutyStatus) record.dutyStatus = 'on_duty';
            if (record.dutyReason === undefined) record.dutyReason = null;
            if (!record.shiftStartedAt) record.shiftStartedAt = record.dutyUpdatedAt || now;
            if (role) {
                const normalizedRole = this.normalizeRole(role, record.role || 'waiter');
                if (normalizedRole && normalizedRole !== 'customer') {
                    record.role = normalizedRole;
                }
            }
        }
        return record;
    },

    hydrateStaffDevicesFromLegacyTokens(storeName, store, db = null, admin = null) {
        if (!store || typeof store !== 'object') return false;
        if (!isPlainObject(store.staffDevices)) store.staffDevices = {};
        if (!isPlainObject(store.staffTokens)) store.staffTokens = {};

        const now = Date.now();
        let mutated = false;

        // 1. Lazy hydration από legacy staffTokens για υφιστάμενα καταστήματα
        Object.entries(store.staffTokens).forEach(([username, legacy]) => {
            if (!username || !isPlainObject(legacy)) return;
            const role = this.normalizeRole(legacy.role, 'waiter');
            if (role === 'customer') return;
            const token = (typeof legacy.token === 'string') ? legacy.token.trim() : '';
            const record = this.ensureUserDeviceRecord(store, username, role, now);
            if (!record) return;
            if (token) {
                const existingSameToken = Object.values(record.devices).find(d => d && d.token === token);
                if (!existingSameToken) {
                    const devKey = `tok:${hashFcmTokenInternal(token).slice(0, 16)}`;
                    const hydratedDevice = {
                        token,
                        role,
                        isAndroid: legacy.isNative === true,
                        platform: legacy.isNative === true ? 'native-android' : (legacy.isNative === false ? 'web' : 'unknown'),
                        updatedAt: now,
                        lastSeenAt: now
                    };
                    if (typeof legacy.isNative === 'boolean') {
                        hydratedDevice.isNative = legacy.isNative;
                    }
                    record.devices[devKey] = hydratedDevice;
                } else if (legacy.isNative === true && existingSameToken.isNative !== true) {
                    // Προστασία isNative: true — αναβάθμιση τυχόν υποβαθμισμένου record που έχει το ίδιο native token
                    existingSameToken.isNative = true;
                    existingSameToken.isAndroid = true;
                    if (!existingSameToken.platform || existingSameToken.platform === 'unknown' || existingSameToken.platform === 'web-android' || existingSameToken.platform === 'web-mobile') {
                        existingSameToken.platform = 'native-android';
                    }
                    mutated = true;
                }
            }
        });

        // 2. Reconciliation με in-memory globalTokenOwners (αν κάποιο token ανήκει ήδη σε νεότερο κατάστημα)
        if (!isGlobalTokenUniquenessDisabled()) {
            Object.entries(store.staffDevices).forEach(([username, record]) => {
                if (!isPlainObject(record) || !isPlainObject(record.devices)) return;
                const role = this.normalizeRole(record.role, 'waiter');
                if (role === 'customer') return;

                Object.entries({ ...record.devices }).forEach(([devKey, dev]) => {
                    const token = (dev && typeof dev.token === 'string') ? dev.token.trim() : '';
                    if (!token) return;
                    const tokenHash = hashFcmTokenInternal(token);
                    const existingOwner = globalTokenOwners.get(tokenHash);
                    const devUpdatedAt = Number(dev.updatedAt) || 0;

                    if (existingOwner && (existingOwner.storeName !== storeName || existingOwner.username !== username)) {
                        if (existingOwner.updatedAt >= devUpdatedAt) {
                            // Το token ανήκει ήδη σε νεότερο κάτοχο — καθαρίζουμε το παλιό entry από το store που μόλις φορτώθηκε
                            delete record.devices[devKey];
                            mutated = true;
                            if (db) {
                                this.deleteStoreStaffDeviceFromFirestore(storeName, username, devKey, db, admin);
                            }
                            this.syncLegacyStaffTokenFromDevices(storeName, store, username, db, admin);
                            console.log(`🧹 [TOKEN UNIQUENESS] Pruned stale hydrated token from store=${storeName}, user=${username} (owned by store=${existingOwner.storeName}, user=${existingOwner.username})`);
                        } else {
                            globalTokenOwners.set(tokenHash, {
                                storeName,
                                username,
                                deviceKey: devKey,
                                role,
                                updatedAt: devUpdatedAt || now
                            });
                        }
                    } else if (!existingOwner) {
                        globalTokenOwners.set(tokenHash, {
                            storeName,
                            username,
                            deviceKey: devKey,
                            role,
                            updatedAt: devUpdatedAt || now
                        });
                    }
                });
            });
        }

        return mutated;
    },

    syncLegacyStaffTokenFromDevices(storeName, store, username, db = null, admin = null) {
        if (!store || !username) return false;
        if (!isPlainObject(store.staffTokens)) store.staffTokens = {};

        const record = (isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]))
            ? store.staffDevices[username]
            : null;
        const devicesMap = (record && isPlainObject(record.devices)) ? record.devices : {};

        const validDevices = Object.entries(devicesMap)
            .filter(([, d]) => d && typeof d.token === 'string' && d.token.trim())
            .map(([key, d]) => ({ key, ...d, token: d.token.trim() }));

        if (validDevices.length === 0) {
            const hadLegacy = hasOwn(store.staffTokens, username);
            if (hadLegacy) {
                delete store.staffTokens[username];
                if (db) {
                    this.deleteStoreStaffTokenFromFirestore(storeName, username, db, admin);
                }
                return true;
            }
            return false;
        }

        // Προτεραιότητα στο Native APK token (true > legacy undefined > false), αλλιώς το πιο πρόσφατο
        const nativeRank = (d) => (d.isNative === true ? 2 : (d.isNative === undefined ? 1 : 0));
        validDevices.sort((a, b) => {
            const nativeDiff = nativeRank(b) - nativeRank(a);
            if (nativeDiff !== 0) return nativeDiff;
            return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
        });

        const chosen = validDevices[0];
        const existing = store.staffTokens[username];
        const nextEntry = {
            token: chosen.token,
            role: this.normalizeRole(chosen.role || (record && record.role), 'waiter')
        };
        if (chosen.isNative === true || (existing && existing.token === chosen.token && existing.isNative === true)) {
            nextEntry.isNative = true;
        } else if (chosen.isNative === false) {
            nextEntry.isNative = false;
        }

        const unchanged = Boolean(
            existing &&
            existing.token === nextEntry.token &&
            existing.role === nextEntry.role &&
            existing.isNative === nextEntry.isNative
        );

        if (!unchanged) {
            store.staffTokens[username] = nextEntry;
            return true;
        }
        return false;
    },

    upsertStaffDevice({
        storeName,
        store,
        username,
        deviceKey,
        token = null,
        role = 'waiter',
        isNative = undefined,
        isAndroid = false,
        platform = 'unknown',
        now = Date.now(),
        activeUser = null,
        db = null,
        admin = null
    } = {}) {
        if (!store || !username || !deviceKey) return { changed: false, record: null };
        const normalizedRole = this.normalizeRole(role, 'waiter');
        if (normalizedRole === 'customer') return { changed: false, record: null };

        const record = this.ensureUserDeviceRecord(store, username, normalizedRole, now);
        if (!record) return { changed: false, record: null };

        const cleanToken = (typeof token === 'string' && token.trim()) ? token.trim() : null;
        let changed = false;

        if (record.role !== normalizedRole) {
            record.role = normalizedRole;
            changed = true;
        }

        // Προσωρινά legacy:... keys χωρίς token διατηρούνται μόνο in-memory (activeUsers.sessions) έως ότου φτάσει το token
        if (deviceKey.startsWith('legacy:') && !cleanToken) {
            return { changed, record };
        }

        // Καθαρισμός τυχόν προηγούμενου προσωρινού legacy deviceKey από το persisted map
        if (activeUser && isPlainObject(record.devices)) {
            Object.entries({ ...record.devices }).forEach(([k, d]) => {
                if (k !== deviceKey && k.startsWith('legacy:') && (!d || !d.token)) {
                    delete record.devices[k];
                    changed = true;
                    if (db && storeName) {
                        this.deleteStoreStaffDeviceFromFirestore(storeName, username, k, db, admin);
                    }
                }
            });
        }

        // 1. Deduplicate ίδιο token κάτω από άλλο deviceKey του ίδιου χρήστη (π.χ. clear localStorage / legacy migration)
        let dedupWasNative = false;
        if (cleanToken) {
            Object.entries({ ...record.devices }).forEach(([otherKey, otherDev]) => {
                if (otherKey !== deviceKey && otherDev && otherDev.token === cleanToken) {
                    if (otherDev.isNative) dedupWasNative = true;
                    delete record.devices[otherKey];
                    changed = true;
                    if (db && storeName) {
                        this.deleteStoreStaffDeviceFromFirestore(storeName, username, otherKey, db, admin);
                    }
                }
            });
        }

        const existingDev = record.devices[deviceKey];
        const nextToken = cleanToken || (existingDev ? existingDev.token : null);
        // Προστασία isNative: true — δεν υποβαθμίζεται ποτέ σε false για ίδιο native token ή ίδια native συσκευή (π.χ. Android WebView / APK token rotation)
        const existingSameTokenNative = Boolean(
            cleanToken && (
                dedupWasNative ||
                (existingDev && existingDev.isNative === true && (!existingDev.token || existingDev.token === cleanToken)) ||
                (store.staffTokens && store.staffTokens[username] && store.staffTokens[username].token === cleanToken && store.staffTokens[username].isNative === true)
            )
        );
        const existingSameDeviceNative = Boolean(
            existingDev && existingDev.isNative === true && (
                deviceKey.startsWith('dev:') ||
                !cleanToken ||
                !existingDev.token ||
                existingDev.token === cleanToken
            )
        );
        let nextIsNative;
        if (isNative === true || existingSameTokenNative || existingSameDeviceNative) {
            nextIsNative = true;
        } else if (isNative === false) {
            nextIsNative = false;
        } else if (existingDev && typeof existingDev.isNative === 'boolean') {
            nextIsNative = existingDev.isNative;
        } else {
            nextIsNative = undefined;
        }
        const nextIsAndroid = Boolean(isAndroid || nextIsNative === true || (existingDev && existingDev.isAndroid));
        const nextPlatform = (nextIsNative === true && (!platform || platform === 'unknown' || platform === 'web-android' || platform === 'web-mobile'))
            ? (existingDev && existingDev.platform && existingDev.platform.startsWith('native') ? existingDev.platform : 'native-android')
            : (platform && platform !== 'unknown'
                ? platform
                : (existingDev && existingDev.platform ? existingDev.platform : (nextIsNative === true ? 'native-android' : (nextIsAndroid ? 'web-mobile' : 'unknown'))));

        const devChanged = !existingDev
            || (existingDev.token || null) !== (nextToken || null)
            || existingDev.role !== normalizedRole
            || existingDev.isNative !== nextIsNative
            || Boolean(existingDev.isAndroid) !== nextIsAndroid
            || existingDev.platform !== nextPlatform;

        if (devChanged) {
            const nextDevRecord = {
                token: nextToken,
                role: normalizedRole,
                isAndroid: nextIsAndroid,
                platform: nextPlatform,
                updatedAt: now,
                lastSeenAt: now
            };
            if (typeof nextIsNative === 'boolean') {
                nextDevRecord.isNative = nextIsNative;
            }
            record.devices[deviceKey] = nextDevRecord;
            if (storeName && username && deviceKey) {
                lastSeenPersistedAt.set(`${storeName}::${username}::${deviceKey}`, now);
            }
            changed = true;
        } else if (existingDev) {
            existingDev.lastSeenAt = now;
        }

        // 2. Επιβολή ορίου MAX_DEVICES_PER_USER = 5 (eviction παλαιότερων ανενεργών, με προστασία Native συσκευών)
        const deviceKeys = Object.keys(record.devices);
        if (deviceKeys.length > MAX_DEVICES_PER_USER) {
            const activeSessionKeys = new Set(
                activeUser && isPlainObject(activeUser.sessions)
                    ? Object.entries(activeUser.sessions)
                        .filter(([, s]) => s && Array.isArray(s.socketIds) && s.socketIds.length > 0)
                        .map(([k]) => k)
                    : []
            );

            const ranked = deviceKeys
                .filter(k => k !== deviceKey)
                .map(k => ({ key: k, dev: record.devices[k] }))
                .sort((a, b) => {
                    const aActive = activeSessionKeys.has(a.key) ? 1 : 0;
                    const bActive = activeSessionKeys.has(b.key) ? 1 : 0;
                    if (aActive !== bActive) return aActive - bActive; // evict inactive first
                    const aNative = (a.dev && a.dev.isNative) ? 1 : 0;
                    const bNative = (b.dev && b.dev.isNative) ? 1 : 0;
                    if (aNative !== bNative) return aNative - bNative; // keep native longer
                    return (Number(a.dev && a.dev.lastSeenAt) || 0) - (Number(b.dev && b.dev.lastSeenAt) || 0);
                });

            const toEvictCount = deviceKeys.length - MAX_DEVICES_PER_USER;
            for (let i = 0; i < toEvictCount && i < ranked.length; i++) {
                const victimKey = ranked[i].key;
                delete record.devices[victimKey];
                changed = true;
                if (db && storeName) {
                    this.deleteStoreStaffDeviceFromFirestore(storeName, username, victimKey, db, admin);
                }
            }
        }

        // 3. Dual-Write συγχρονισμός προς legacy staffTokens[username]
        if (this.syncLegacyStaffTokenFromDevices(storeName, store, username, db, admin)) {
            changed = true;
        }

        return { changed, record };
    },

    persistStaffDeviceLastSeen(storeName, store, username, deviceKey, db, admin = null, options = {}) {
        if (!storeName || !store || !username || !deviceKey) return false;
        const dev = store.staffDevices && store.staffDevices[username] && store.staffDevices[username].devices
            ? store.staffDevices[username].devices[deviceKey]
            : null;
        if (!dev || typeof dev !== 'object') return false;

        const now = Number(options.now) || Date.now();
        const force = Boolean(options.force);
        const minIntervalMs = Number(options.minIntervalMs) || LAST_SEEN_PERSIST_INTERVAL_MS;
        dev.lastSeenAt = now;

        if (!db) return false;
        const persistKey = `${storeName}::${username}::${deviceKey}`;
        const lastPersisted = lastSeenPersistedAt.get(persistKey) || Number(dev.updatedAt) || 0;
        const thresholdMs = force ? LAST_SEEN_DISCONNECT_DEBOUNCE_MS : minIntervalMs;
        if (lastPersisted > 0 && (now - lastPersisted) < thresholdMs) {
            return false;
        }

        if (lastSeenPersistedAt.size > 10000) {
            lastSeenPersistedAt.clear();
        }
        lastSeenPersistedAt.set(persistKey, now);

        try {
            const docRef = db.collection('stores').doc(storeName);
            const FieldPathCtor = (admin && admin.firestore && typeof admin.firestore.FieldPath === 'function')
                ? admin.firestore.FieldPath
                : null;
            if (FieldPathCtor) {
                const fieldPath = new FieldPathCtor('staffDevices', String(username), 'devices', String(deviceKey), 'lastSeenAt');
                Promise.resolve(docRef.update(fieldPath, now)).catch(() => {
                    Promise.resolve(docRef.set({
                        staffDevices: { [username]: { devices: { [deviceKey]: { lastSeenAt: now } } } }
                    }, { merge: true })).catch(() => {});
                });
            } else {
                Promise.resolve(docRef.set({
                    staffDevices: { [username]: { devices: { [deviceKey]: { lastSeenAt: now } } } }
                }, { merge: true })).catch(() => {});
            }
            return true;
        } catch (e) {
            console.log("Firestore lastSeenAt persist error (ignored):", e && e.message ? e.message : e);
            return false;
        }
    },

    removeStaffDevice({ storeName, store, username, deviceKey = null, token = null, db = null, admin = null } = {}) {
        if (!store || !username) return { removed: false, remainingCount: 0, removedTokens: [] };
        const cleanToken = (typeof token === 'string' && token.trim()) ? token.trim() : null;
        const removedTokens = [];
        let removed = false;

        if (isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]) && isPlainObject(store.staffDevices[username].devices)) {
            const devicesMap = store.staffDevices[username].devices;
            Object.entries({ ...devicesMap }).forEach(([k, dev]) => {
                const matchKey = Boolean(deviceKey && k === deviceKey);
                const matchTok = Boolean(cleanToken && dev && dev.token === cleanToken);
                if (matchKey || matchTok) {
                    if (dev && typeof dev.token === 'string' && dev.token.trim()) {
                        removedTokens.push(dev.token.trim());
                    }
                    delete devicesMap[k];
                    removed = true;
                    if (db && storeName) {
                        this.deleteStoreStaffDeviceFromFirestore(storeName, username, k, db, admin);
                    }
                }
            });
        }

        const remainingDevices = (isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]) && isPlainObject(store.staffDevices[username].devices))
            ? Object.keys(store.staffDevices[username].devices)
            : [];

        if (remainingDevices.length === 0 && isPlainObject(store.staffDevices) && hasOwn(store.staffDevices, username)) {
            delete store.staffDevices[username];
            if (db && storeName) {
                this.deleteStoreStaffDevicesUserFromFirestore(storeName, username, db, admin);
            }
        }

        if (cleanToken && isPlainObject(store.staffTokens) && store.staffTokens[username] && store.staffTokens[username].token === cleanToken) {
            if (!removedTokens.includes(cleanToken)) removedTokens.push(cleanToken);
            removed = true;
        }

        this.syncLegacyStaffTokenFromDevices(storeName, store, username, db, admin);

        removedTokens.forEach((tok) => {
            this.releaseGlobalTokenOwnership(tok, storeName, username, db);
        });

        return { removed, remainingCount: remainingDevices.length, removedTokens };
    },

    releaseGlobalTokenOwnership(token, storeName, username, db = null) {
        if (typeof token !== 'string' || !token.trim()) return;
        const tokenHash = hashFcmTokenInternal(token.trim());
        const existing = globalTokenOwners.get(tokenHash);
        if (existing && existing.storeName === storeName && existing.username === username) {
            globalTokenOwners.delete(tokenHash);
            if (db && typeof db.collection === 'function') {
                enqueueTokenUniquenessTask(tokenHash, async () => {
                    const regRef = db.collection('fcmTokenRegistry').doc(tokenHash);
                    const snap = await regRef.get();
                    if (snap && snap.exists && typeof snap.data === 'function') {
                        const docData = snap.data();
                        if (docData && docData.storeName === storeName && docData.username === username) {
                            await regRef.delete();
                        }
                    }
                });
            }
        }
    },

    async purgeTokenFromRemoteStoreDoc(prevStoreName, prevUsername, token, db, admin) {
        if (!db || !prevStoreName || !token) return false;
        try {
            const docRef = db.collection('stores').doc(prevStoreName);
            const snap = await docRef.get();
            if (!snap || !snap.exists || typeof snap.data !== 'function') return false;
            const data = snap.data();
            if (!isPlainObject(data)) return false;

            let modified = false;
            const cleanToken = token.trim();
            const targetUsers = new Set();
            if (prevUsername) targetUsers.add(prevUsername);
            if (isPlainObject(data.staffDevices)) {
                Object.keys(data.staffDevices).forEach(u => targetUsers.add(u));
            }
            if (isPlainObject(data.staffTokens)) {
                Object.keys(data.staffTokens).forEach(u => targetUsers.add(u));
            }

            const deleteSentinel = (
                admin &&
                admin.firestore &&
                admin.firestore.FieldValue &&
                typeof admin.firestore.FieldValue.delete === 'function'
            )
                ? admin.firestore.FieldValue.delete()
                : getFirestoreDeleteSentinel();

            for (const u of targetUsers) {
                const record = isPlainObject(data.staffDevices) && isPlainObject(data.staffDevices[u]) ? data.staffDevices[u] : null;
                let userModified = false;

                if (record && isPlainObject(record.devices)) {
                    for (const [devKey, dev] of Object.entries({ ...record.devices })) {
                        if (dev && dev.token === cleanToken) {
                            delete record.devices[devKey];
                            userModified = true;
                            modified = true;
                            await this.deleteStoreStaffDeviceFromFirestore(prevStoreName, u, devKey, db, admin);
                        }
                    }
                    if (userModified && Object.keys(record.devices).length === 0) {
                        await this.deleteStoreStaffDevicesUserFromFirestore(prevStoreName, u, db, admin);
                    }
                }

                const legacyEntry = isPlainObject(data.staffTokens) && isPlainObject(data.staffTokens[u]) ? data.staffTokens[u] : null;
                if (legacyEntry && legacyEntry.token === cleanToken) {
                    modified = true;
                    const remaining = (record && isPlainObject(record.devices))
                        ? Object.values(record.devices).filter(d => d && typeof d.token === 'string' && d.token.trim())
                        : [];
                    if (remaining.length > 0) {
                        const nativeRank = (d) => (d.isNative === true ? 2 : (d.isNative === undefined ? 1 : 0));
                        remaining.sort((a, b) => {
                            const nd = nativeRank(b) - nativeRank(a);
                            if (nd !== 0) return nd;
                            return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
                        });
                        const replacement = {
                            token: remaining[0].token.trim(),
                            role: this.normalizeRole(remaining[0].role || (record && record.role), 'waiter')
                        };
                        if (typeof remaining[0].isNative === 'boolean') {
                            replacement.isNative = remaining[0].isNative;
                        }
                        await docRef.set({ staffTokens: { [u]: replacement } }, { merge: true });
                    } else if (deleteSentinel) {
                        await this.deleteStoreStaffTokenFromFirestore(prevStoreName, u, db, admin);
                    }
                }
            }

            if (modified) {
                console.log(`🧹 [TOKEN UNIQUENESS] Purged cross-store token from unloaded Firestore store=${prevStoreName}`);
            }
            return modified;
        } catch (err) {
            console.warn(`⚠️ [TOKEN UNIQUENESS] Remote store purge failed for store=${prevStoreName}:`, err && err.message ? err.message : err);
            return false;
        }
    },

    enforceGlobalTokenUniqueness({
        token,
        storeName,
        username,
        deviceKey,
        role = 'waiter',
        storesData = null,
        activeUsers = null,
        db = null,
        admin = null,
        io = null
    } = {}) {
        if (isGlobalTokenUniquenessDisabled()) return { cleanedCount: 0, asyncPromise: null };
        if (typeof token !== 'string' || !token.trim()) return { cleanedCount: 0, asyncPromise: null };
        const normalizedRole = this.normalizeRole(role, 'waiter');
        if (normalizedRole === 'customer') return { cleanedCount: 0, asyncPromise: null };
        if (!storeName || !username) return { cleanedCount: 0, asyncPromise: null };

        const cleanToken = token.trim();
        const tokenHash = hashFcmTokenInternal(cleanToken);
        const now = Date.now();
        let cleanedCount = 0;
        const affectedStores = new Set();

        // Βήμα 1: Άμεσος in-memory καθαρισμός σε ΟΛΑ τα φορτωμένα καταστήματα & activeUsers
        if (storesData && isPlainObject(storesData)) {
            Object.entries(storesData).forEach(([otherStoreName, otherStore]) => {
                if (!isPlainObject(otherStore)) return;
                let storeModified = false;

                // 1a. Καθαρισμός σε staffDevices
                if (isPlainObject(otherStore.staffDevices)) {
                    Object.entries({ ...otherStore.staffDevices }).forEach(([otherUser, record]) => {
                        if (!isPlainObject(record) || !isPlainObject(record.devices)) return;
                        const isSameTargetUser = (otherStoreName === storeName && otherUser === username);
                        let userModified = false;

                        Object.entries({ ...record.devices }).forEach(([otherDevKey, dev]) => {
                            if (!dev || dev.token !== cleanToken) return;
                            if (isSameTargetUser && otherDevKey === deviceKey) return;

                            delete record.devices[otherDevKey];
                            cleanedCount++;
                            userModified = true;
                            storeModified = true;
                            if (db) {
                                this.deleteStoreStaffDeviceFromFirestore(otherStoreName, otherUser, otherDevKey, db, admin);
                            }
                            console.log(`🔒 [TOKEN UNIQUENESS] Evicted duplicate token from store=${otherStoreName}, user=${otherUser}, device=${otherDevKey} -> reassigned to store=${storeName}, user=${username}`);
                        });

                        if (!isSameTargetUser && Object.keys(record.devices).length === 0) {
                            delete otherStore.staffDevices[otherUser];
                            if (db) {
                                this.deleteStoreStaffDevicesUserFromFirestore(otherStoreName, otherUser, db, admin);
                            }
                        }

                        if (!isSameTargetUser && userModified) {
                            this.syncLegacyStaffTokenFromDevices(otherStoreName, otherStore, otherUser, db, admin);
                        }
                    });
                }

                // 1b. Καθαρισμός σε legacy staffTokens (για entries που δεν είχαν ακόμα staffDevices)
                if (isPlainObject(otherStore.staffTokens)) {
                    Object.entries({ ...otherStore.staffTokens }).forEach(([otherUser, legacyEntry]) => {
                        const isSameTargetUser = (otherStoreName === storeName && otherUser === username);
                        if (isSameTargetUser) return;
                        if (legacyEntry && legacyEntry.token === cleanToken) {
                            cleanedCount++;
                            storeModified = true;
                            if (!this.syncLegacyStaffTokenFromDevices(otherStoreName, otherStore, otherUser, db, admin)) {
                                delete otherStore.staffTokens[otherUser];
                                if (db) {
                                    this.deleteStoreStaffTokenFromFirestore(otherStoreName, otherUser, db, admin);
                                }
                            }
                            console.log(`🔒 [TOKEN UNIQUENESS] Evicted legacy staffToken from store=${otherStoreName}, user=${otherUser} -> reassigned to store=${storeName}, user=${username}`);
                        }
                    });
                }

                if (storeModified) {
                    affectedStores.add(otherStoreName);
                    if (db) {
                        this.saveStoreToFirebase(otherStoreName, db, storesData);
                    }
                }
            });
        }

        // 1c. Καθαρισμός σε activeUsers (όλες οι άλλες εγγραφές / sessions με το ίδιο token)
        const evictedNotifySockets = new Set();
        if (activeUsers && isPlainObject(activeUsers)) {
            Object.entries(activeUsers).forEach(([, u]) => {
                if (!u || this.normalizeRole(u.role, 'customer') === 'customer') return;
                const isSameTargetUser = (u.store === storeName && u.username === username);
                let userTouched = false;

                if (isPlainObject(u.sessions)) {
                    Object.entries(u.sessions).forEach(([sKey, s]) => {
                        if (!s || s.fcmToken !== cleanToken) return;
                        if (isSameTargetUser && sKey === deviceKey) return;
                        s.fcmToken = null;
                        userTouched = true;
                        if (!isSameTargetUser) {
                            const sids = Array.isArray(s.socketIds) ? s.socketIds : (s.socketId ? [s.socketId] : []);
                            sids.forEach((sid) => { if (sid) evictedNotifySockets.add(sid); });
                        }
                    });
                }
                if (!isSameTargetUser && u.fcmToken === cleanToken) {
                    u.fcmToken = null;
                    userTouched = true;
                    if (u.socketId) evictedNotifySockets.add(u.socketId);
                }
                if (userTouched) {
                    this.recomputeActiveUserAggregate(u);
                    if (u.store) affectedStores.add(u.store);
                }
            });
        }

        if (io && evictedNotifySockets.size > 0) {
            evictedNotifySockets.forEach((sid) => {
                io.to(sid).emit('token-refresh-required', {
                    reason: 'token_transferred',
                    invalidToken: cleanToken
                });
            });
        }

        if (io && storesData && activeUsers) {
            affectedStores.forEach((sName) => {
                if (sName !== storeName) {
                    this.broadcastStaffList(sName, io, storesData, activeUsers);
                }
            });
        }

        // Βήμα 2: Global Registry Cache + Async Cross-Store Firestore Reconciliation (fcmTokenRegistry/{tokenHash})
        const prevCachedOwner = globalTokenOwners.get(tokenHash);
        const ownerUnchanged = Boolean(
            prevCachedOwner &&
            prevCachedOwner.storeName === storeName &&
            prevCachedOwner.username === username &&
            prevCachedOwner.deviceKey === deviceKey
        );

        const nextOwner = {
            storeName,
            username,
            deviceKey,
            role: normalizedRole,
            updatedAt: now
        };
        globalTokenOwners.set(tokenHash, nextOwner);

        let asyncPromise = null;
        if (!ownerUnchanged && db && typeof db.collection === 'function') {
            asyncPromise = enqueueTokenUniquenessTask(tokenHash, async () => {
                const regRef = db.collection('fcmTokenRegistry').doc(tokenHash);
                try {
                    const snap = await regRef.get();
                    if (snap && snap.exists && typeof snap.data === 'function') {
                        const prevDoc = snap.data();
                        if (
                            prevDoc &&
                            prevDoc.storeName &&
                            (prevDoc.storeName !== storeName || prevDoc.username !== username)
                        ) {
                            // Αν το παλιό κατάστημα ΔΕΝ ήταν στη μνήμη, καθαρίζουμε απευθείας το Firestore doc του
                            if (!storesData || !storesData[prevDoc.storeName]) {
                                await this.purgeTokenFromRemoteStoreDoc(prevDoc.storeName, prevDoc.username, cleanToken, db, admin);
                            }
                        }
                    }
                    await regRef.set(nextOwner, { merge: true });
                } catch (err) {
                    console.warn(`⚠️ [TOKEN UNIQUENESS] Firestore registry sync failed (${tokenHash.slice(0, 12)}):`, err && err.message ? err.message : err);
                }
            });
        }

        return { cleanedCount, asyncPromise };
    },

    recomputeActiveUserAggregate(user) {
        if (!user || typeof user !== 'object') return user;
        if (!isPlainObject(user.sessions)) return user;

        const sessions = Object.values(user.sessions).filter(Boolean);
        if (sessions.length === 0) {
            user.socketId = null;
            user.status = 'offline';
            return user;
        }

        const statusRank = { online: 4, background: 3, sleeping: 2, offline: 1 };
        let bestStatus = 'offline';
        let bestRank = 0;
        let maxLastSeen = Number(user.lastSeen) || 0;
        let latestSocketId = null;
        let latestSocketSeen = -1;
        let anyNativeTrue = false;
        let anyNativeUndefined = false;
        let anyAndroid = false;
        let chosenToken = null;
        let chosenTokenNativeRank = -1;
        let chosenTokenSeen = -1;

        for (const s of sessions) {
            const st = s.status || 'offline';
            const rank = statusRank[st] || 1;
            if (rank > bestRank) {
                bestRank = rank;
                bestStatus = st;
            }
            const seen = Number(s.lastSeen) || 0;
            if (seen > maxLastSeen) maxLastSeen = seen;
            if (s.isNative === true) anyNativeTrue = true;
            else if (s.isNative === undefined) anyNativeUndefined = true;
            if (s.isAndroid || s.isNative === true) anyAndroid = true;

            const activeSids = Array.isArray(s.socketIds) ? s.socketIds.filter(Boolean) : (s.socketId ? [s.socketId] : []);
            if (activeSids.length > 0 && seen >= latestSocketSeen) {
                latestSocketSeen = seen;
                latestSocketId = activeSids[activeSids.length - 1];
            }

            if (typeof s.fcmToken === 'string' && s.fcmToken.trim()) {
                const tokRank = s.isNative === true ? 2 : (s.isNative === undefined ? 1 : 0);
                if (!chosenToken || tokRank > chosenTokenNativeRank || (tokRank === chosenTokenNativeRank && seen >= chosenTokenSeen)) {
                    chosenToken = s.fcmToken.trim();
                    chosenTokenNativeRank = tokRank;
                    chosenTokenSeen = seen;
                }
            }
        }

        user.status = bestStatus;
        user.lastSeen = maxLastSeen || Date.now();
        user.socketId = latestSocketId;
        user.isNative = anyNativeTrue ? true : (anyNativeUndefined ? undefined : false);
        user.isAndroid = anyAndroid;
        if (chosenToken !== null) {
            user.fcmToken = chosenToken;
        } else if (!sessions.some(s => s.fcmToken)) {
            user.fcmToken = null;
        }

        return user;
    },

    upsertActiveUserSession(activeUsers, {
        storeName,
        username,
        role = 'waiter',
        socket = null,
        deviceKey,
        fcmToken = null,
        status = 'online',
        isNative = undefined,
        isAndroid = false,
        platform = 'unknown',
        store = null,
        now = Date.now()
    } = {}) {
        if (!activeUsers || !storeName || !username || !deviceKey) return null;
        const key = `${storeName}_${username}`;
        const normalizedRole = this.normalizeRole(role, 'waiter');
        const prevUser = activeUsers[key];
        const wasRinging = Boolean(prevUser && prevUser.isRinging && (!prevUser.ringExpiresAt || now < prevUser.ringExpiresAt));

        let user = prevUser;
        if (!user) {
            user = {
                store: storeName,
                username,
                role: normalizedRole,
                socketId: socket ? socket.id : null,
                fcmToken: fcmToken || null,
                status,
                lastSeen: now,
                isHydratedForRing: false,
                isRinging: false,
                isNative: typeof isNative === 'boolean' ? isNative : undefined,
                isAndroid: Boolean(isAndroid || isNative === true),
                ringStartTime: undefined,
                ringExpiresAt: undefined,
                alarmReceived: false,
                alarmFailed: false,
                lastPushTime: undefined,
                ringSource: null,
                ringLocation: null,
                ringTitle: null,
                ringBody: null,
                ringIsDirect: false,
                ringForce: false,
                ringOrderId: null,
                sessions: {},
                deviceLastPushTime: {},
                deviceRetryCount: {},
                deviceAlarmAcked: {},
                devicePushAcked: {},
                deviceFallbackLogged: {},
                deviceMaxRetriesLogged: {}
            };
            activeUsers[key] = user;
        } else {
            user.role = normalizedRole;
            user.isHydratedForRing = false;
            if (!isPlainObject(user.sessions)) user.sessions = {};
            if (!isPlainObject(user.deviceLastPushTime)) user.deviceLastPushTime = {};
            if (!isPlainObject(user.deviceRetryCount)) user.deviceRetryCount = {};
            if (!isPlainObject(user.deviceAlarmAcked)) user.deviceAlarmAcked = {};
            if (!isPlainObject(user.devicePushAcked)) user.devicePushAcked = {};
            if (!isPlainObject(user.deviceFallbackLogged)) user.deviceFallbackLogged = {};
            if (!isPlainObject(user.deviceMaxRetriesLogged)) user.deviceMaxRetriesLogged = {};
            if (!wasRinging) {
                this.clearUserRingingState(user);
            }
        }

        // Promotion από προσωρινό legacy deviceKey στο ίδιο socket αν το socket πήρε τώρα deviceKey/token
        if (socket && socket.deviceKey && socket.deviceKey !== deviceKey && user.sessions[socket.deviceKey]) {
            const oldSess = user.sessions[socket.deviceKey];
            const oldIsTemporary = socket.deviceKey.startsWith('legacy:') || (socket.deviceKey.startsWith('tok:') && deviceKey.startsWith('tok:'));
            if (oldIsTemporary) {
                if (!user.sessions[deviceKey]) {
                    user.sessions[deviceKey] = { ...oldSess, deviceKey };
                } else {
                    const mergedSids = new Set([...(user.sessions[deviceKey].socketIds || []), ...(oldSess.socketIds || [])]);
                    user.sessions[deviceKey].socketIds = Array.from(mergedSids);
                }
                delete user.sessions[socket.deviceKey];
            } else if (Array.isArray(oldSess.socketIds)) {
                oldSess.socketIds = oldSess.socketIds.filter(id => id !== socket.id);
                oldSess.socketId = oldSess.socketIds.length > 0 ? oldSess.socketIds[oldSess.socketIds.length - 1] : null;
            }
        }

        if (socket) {
            socket.deviceKey = deviceKey;
        }

        const existingSess = user.sessions[deviceKey];
        const persistedDev = (store && isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]) && isPlainObject(store.staffDevices[username].devices))
            ? store.staffDevices[username].devices[deviceKey]
            : null;
        const resolvedToken = (typeof fcmToken === 'string' && fcmToken.trim())
            ? fcmToken.trim()
            : ((existingSess && existingSess.fcmToken) || (persistedDev && persistedDev.token) || null);

        const socketIds = existingSess && Array.isArray(existingSess.socketIds) ? [...existingSess.socketIds] : [];
        if (socket && socket.id && !socketIds.includes(socket.id)) {
            socketIds.push(socket.id);
        }

        const existingNativeProtected = Boolean(
            (existingSess && existingSess.isNative === true && (deviceKey.startsWith('dev:') || !resolvedToken || !existingSess.fcmToken || existingSess.fcmToken === resolvedToken)) ||
            (persistedDev && persistedDev.isNative === true && (deviceKey.startsWith('dev:') || !resolvedToken || !persistedDev.token || persistedDev.token === resolvedToken)) ||
            (resolvedToken && this.findNativeFlagForToken(store, username, resolvedToken))
        );
        let resolvedSessionIsNative;
        if (isNative === true || existingNativeProtected) {
            resolvedSessionIsNative = true;
        } else if (isNative === false) {
            resolvedSessionIsNative = false;
        } else if (existingSess && typeof existingSess.isNative === 'boolean') {
            resolvedSessionIsNative = existingSess.isNative;
        } else if (persistedDev && typeof persistedDev.isNative === 'boolean') {
            resolvedSessionIsNative = persistedDev.isNative;
        } else {
            resolvedSessionIsNative = undefined;
        }
        const resolvedSessionIsAndroid = (isAndroid !== undefined ? Boolean(isAndroid) : false) || (resolvedSessionIsNative === true) || Boolean((existingSess && existingSess.isAndroid) || (persistedDev && persistedDev.isAndroid));
        const resolvedSessionPlatform = (resolvedSessionIsNative === true && (!platform || platform === 'unknown' || platform === 'web-android' || platform === 'web-mobile'))
            ? ((existingSess && existingSess.platform && existingSess.platform.startsWith('native')) ? existingSess.platform : 'native-android')
            : ((platform && platform !== 'unknown') ? platform : ((existingSess && existingSess.platform) || (persistedDev && persistedDev.platform) || 'unknown'));

        user.sessions[deviceKey] = {
            deviceKey,
            socketId: (socket && socket.id) ? socket.id : (existingSess ? existingSess.socketId : null),
            socketIds,
            fcmToken: resolvedToken,
            role: normalizedRole,
            isNative: resolvedSessionIsNative,
            isAndroid: resolvedSessionIsAndroid,
            platform: resolvedSessionPlatform,
            status: status || (existingSess && existingSess.status) || 'online',
            lastSeen: now,
            lastPushTime: existingSess ? existingSess.lastPushTime : undefined,
            alarmReceived: existingSess ? Boolean(existingSess.alarmReceived) : false
        };

        // Ενημέρωση duty status cache από store
        if (store && isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username])) {
            user.dutyStatus = store.staffDevices[username].dutyStatus || 'on_duty';
            user.dutyReason = store.staffDevices[username].dutyReason || null;
            user.shiftStartedAt = store.staffDevices[username].shiftStartedAt || now;
        } else if (!user.dutyStatus) {
            user.dutyStatus = 'on_duty';
            user.dutyReason = null;
        }

        this.recomputeActiveUserAggregate(user);
        return user;
    },

    clearUserRingingState(user) {
        if (!user || typeof user !== 'object') return;
        user.isRinging = false;
        user.alarmFailed = false;
        user.alarmReceived = false;
        user.ringStartTime = undefined;
        user.ringExpiresAt = undefined;
        user.ringSource = null;
        user.ringLocation = null;
        user.ringTitle = null;
        user.ringBody = null;
        user.ringIsDirect = false;
        user.ringForce = false;
        user.ringOrderId = null;
        user.retryCount = 0;
        user.deviceRetryCount = {};
        user.deviceAlarmAcked = {};
        user.devicePushAcked = {};
        user.deviceFallbackLogged = {};
        user.deviceMaxRetriesLogged = {};
        if (isPlainObject(user.sessions)) {
            Object.values(user.sessions).forEach((s) => {
                if (s) s.alarmReceived = false;
            });
        }
    },

    hydrateRingingStaffUser(activeUsers, {
        storeName,
        store = null,
        username,
        role = null,
        targets = [],
        source = null,
        location = null,
        ringTitle = null,
        ringBody = null,
        orderId = null,
        isDirect = false,
        force = false,
        now = Date.now(),
        ringWindowMs = ALARM_MAX_RING_WINDOW_MS
    } = {}) {
        if (!activeUsers || !storeName || !username) return null;
        const key = `${storeName}_${username}`;
        let user = activeUsers[key];

        if (!user) {
            const devRecord = (store && isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]))
                ? store.staffDevices[username]
                : null;
            const tokenData = (store && isPlainObject(store.staffTokens) && isPlainObject(store.staffTokens[username]))
                ? store.staffTokens[username]
                : null;
            const targetList = Array.isArray(targets) ? targets.filter(Boolean) : [];
            if (!devRecord && !tokenData && targetList.length === 0) return null;

            const devEntries = (devRecord && isPlainObject(devRecord.devices))
                ? Object.values(devRecord.devices).filter(Boolean)
                : [];
            const nativeDev = devEntries.find(d => d.isNative && d.token);
            const firstTokenDev = nativeDev || devEntries.find(d => d.token);
            const resolvedRole = this.normalizeRole(
                role || (devRecord && devRecord.role) || (tokenData && tokenData.role) || (targetList[0] && targetList[0].role),
                'waiter'
            );
            const anyNativeTrue = Boolean(
                targetList.some(pt => pt.isNative === true) ||
                nativeDev ||
                (tokenData && tokenData.isNative === true)
            );
            const anyNativeUndefined = Boolean(
                targetList.some(pt => pt.isNative === undefined) ||
                devEntries.some(d => d && d.token && d.isNative === undefined) ||
                (tokenData && tokenData.token && tokenData.isNative === undefined)
            );
            const resolvedHydratedIsNative = anyNativeTrue ? true : (anyNativeUndefined ? undefined : false);
            const anyAndroid = Boolean(anyNativeTrue || devEntries.some(d => Boolean(d.isAndroid)));
            const firstToken = (targetList[0] && targetList[0].fcmToken)
                || (firstTokenDev && firstTokenDev.token)
                || (tokenData && tokenData.token)
                || null;

            let persistedLastSeen = 0;
            if (devRecord && Number(devRecord.shiftStartedAt)) persistedLastSeen = Math.max(persistedLastSeen, Number(devRecord.shiftStartedAt));
            if (devRecord && Number(devRecord.dutyUpdatedAt)) persistedLastSeen = Math.max(persistedLastSeen, Number(devRecord.dutyUpdatedAt));
            devEntries.forEach(d => {
                if (Number(d.lastSeenAt)) persistedLastSeen = Math.max(persistedLastSeen, Number(d.lastSeenAt));
                if (Number(d.updatedAt)) persistedLastSeen = Math.max(persistedLastSeen, Number(d.updatedAt));
            });

            user = {
                store: storeName,
                username,
                role: resolvedRole,
                socketId: null,
                fcmToken: firstToken,
                status: 'offline',
                lastSeen: persistedLastSeen,
                isHydratedForRing: true,
                isRinging: false,
                isNative: resolvedHydratedIsNative,
                isAndroid: anyAndroid,
                dutyStatus: (devRecord && devRecord.dutyStatus) || 'on_duty',
                dutyReason: (devRecord && devRecord.dutyReason) || null,
                sessions: {},
                deviceLastPushTime: {},
                deviceRetryCount: {},
                deviceAlarmAcked: {},
                devicePushAcked: {},
                deviceFallbackLogged: {},
                deviceMaxRetriesLogged: {}
            };
            activeUsers[key] = user;
        }

        if (!isPlainObject(user.sessions)) user.sessions = {};
        user.isRinging = true;
        user.ringStartTime = now;
        user.ringExpiresAt = now + (Number(ringWindowMs) > 0 ? Number(ringWindowMs) : ALARM_MAX_RING_WINDOW_MS);
        user.alarmReceived = false;
        user.alarmFailed = false;
        user.ringSource = source || null;
        user.ringLocation = location || null;
        user.ringTitle = ringTitle || source || null;
        user.ringBody = ringBody || null;
        user.ringIsDirect = Boolean(isDirect);
        user.ringForce = Boolean(force);
        user.ringOrderId = orderId !== undefined && orderId !== null ? orderId : null;
        user.retryCount = 0;
        user.deviceLastPushTime = {};
        user.deviceRetryCount = {};
        user.deviceAlarmAcked = {};
        user.devicePushAcked = {};
        user.deviceFallbackLogged = {};
        user.deviceMaxRetriesLogged = {};
        Object.values(user.sessions).forEach((s) => {
            if (s) {
                s.alarmReceived = false;
                s.lastPushTime = undefined;
            }
        });

        return user;
    },

    findActiveUserBySocket(activeUsers, socket) {
        if (!activeUsers || !socket) return null;
        if (socket.store && socket.username) {
            const directKey = `${socket.store}_${socket.username}`;
            const directUser = activeUsers[directKey];
            if (directUser) {
                if (directUser.socketId === socket.id) return { key: directKey, user: directUser };
                if (isPlainObject(directUser.sessions)) {
                    for (const [sKey, s] of Object.entries(directUser.sessions)) {
                        if (s && (s.socketId === socket.id || (Array.isArray(s.socketIds) && s.socketIds.includes(socket.id)))) {
                            return { key: directKey, user: directUser, deviceKey: sKey };
                        }
                    }
                }
            }
        }
        for (const [k, u] of Object.entries(activeUsers)) {
            if (!u) continue;
            if (isPlainObject(u.sessions)) {
                for (const [sKey, s] of Object.entries(u.sessions)) {
                    if (s && (s.socketId === socket.id || (Array.isArray(s.socketIds) && s.socketIds.includes(socket.id)))) {
                        return { key: k, user: u, deviceKey: sKey };
                    }
                }
            }
            if (u.socketId === socket.id) {
                return { key: k, user: u, deviceKey: socket.deviceKey || null };
            }
        }
        return null;
    },

    getUserConnectedSocketIds(user) {
        if (!user || typeof user !== 'object') return [];
        const sids = new Set();
        if (isPlainObject(user.sessions)) {
            Object.values(user.sessions).forEach((s) => {
                if (!s) return;
                if (Array.isArray(s.socketIds)) {
                    s.socketIds.forEach(id => { if (id) sids.add(id); });
                } else if (s.socketId) {
                    sids.add(s.socketId);
                }
            });
        }
        if (sids.size === 0 && user.socketId) {
            sids.add(user.socketId);
        }
        return Array.from(sids);
    },

    emitToUserSockets(io, user, eventName, payload = undefined, excludeSocketId = null) {
        if (!io || !user || !eventName) return 0;
        const sids = this.getUserConnectedSocketIds(user);
        let sent = 0;
        for (const sid of sids) {
            if (excludeSocketId && sid === excludeSocketId) continue;
            if (payload !== undefined) {
                io.to(sid).emit(eventName, payload);
            } else {
                io.to(sid).emit(eventName);
            }
            sent++;
        }
        return sent;
    },

    countUserDevices(store, username, activeUser = null) {
        const keys = new Set();
        if (store && isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]) && isPlainObject(store.staffDevices[username].devices)) {
            Object.keys(store.staffDevices[username].devices).forEach(k => keys.add(k));
        }
        if (activeUser && isPlainObject(activeUser.sessions)) {
            Object.keys(activeUser.sessions).forEach(k => keys.add(k));
        }
        if (keys.size === 0 && store && isPlainObject(store.staffTokens) && store.staffTokens[username] && store.staffTokens[username].token) {
            return 1;
        }
        return keys.size;
    },

    evaluateUserDutyState(store, username, activeUser = null, now = Date.now()) {
        if (isShiftHygieneDisabled()) {
            return {
                canReceiveBroadcastPush: true,
                canReceiveDirectAlarm: true,
                dutyStatus: 'on_duty',
                dutyReason: null
            };
        }

        const hygiene = normalizeShiftHygieneSettings(store && store.settings && store.settings.shiftHygiene);
        if (!hygiene.enabled) {
            return {
                canReceiveBroadcastPush: true,
                canReceiveDirectAlarm: true,
                dutyStatus: 'on_duty',
                dutyReason: null
            };
        }

        const record = (store && isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]))
            ? store.staffDevices[username]
            : null;
        const legacy = (store && isPlainObject(store.staffTokens) && isPlainObject(store.staffTokens[username]))
            ? store.staffTokens[username]
            : null;
        const role = this.normalizeRole((activeUser && activeUser.role) || (record && record.role) || (legacy && legacy.role), 'waiter');

        let dutyStatus = (record && record.dutyStatus) || (activeUser && activeUser.dutyStatus) || 'on_duty';
        let dutyReason = (record && record.dutyReason !== undefined)
            ? record.dutyReason
            : ((activeUser && activeUser.dutyReason !== undefined) ? activeUser.dutyReason : null);

        // Έλεγχος αδράνειας βάρδιας (staleShiftHours) μόνο για non-admin (ή αν includeAdminsInAutoOffDuty === true)
        const subjectToAutoOffDuty = (role !== 'admin') || Boolean(hygiene.includeAdminsInAutoOffDuty);
        if (dutyStatus !== 'off_duty' && subjectToAutoOffDuty && hygiene.staleShiftHours > 0) {
            const hasLiveOnlineSession = Boolean(
                activeUser && isPlainObject(activeUser.sessions) && Object.values(activeUser.sessions).some((s) => {
                    if (!s) return false;
                    const age = now - (Number(s.lastSeen) || 0);
                    if (age >= 300000) return false;
                    const hasSocket = Array.isArray(s.socketIds) && s.socketIds.length > 0;
                    return (hasSocket && (s.status === 'online' || s.status === 'background')) || s.status === 'sleeping';
                })
            );
            if (!hasLiveOnlineSession) {
                let latestActivity = 0;
                if (activeUser && !activeUser.isHydratedForRing && Number(activeUser.lastSeen)) latestActivity = Math.max(latestActivity, Number(activeUser.lastSeen));
                if (record && Number(record.shiftStartedAt)) latestActivity = Math.max(latestActivity, Number(record.shiftStartedAt));
                if (record && Number(record.dutyUpdatedAt)) latestActivity = Math.max(latestActivity, Number(record.dutyUpdatedAt));
                if (record && isPlainObject(record.devices)) {
                    Object.values(record.devices).forEach(d => {
                        if (d && Number(d.lastSeenAt)) latestActivity = Math.max(latestActivity, Number(d.lastSeenAt));
                        if (d && Number(d.updatedAt)) latestActivity = Math.max(latestActivity, Number(d.updatedAt));
                    });
                }
                const staleMs = hygiene.staleShiftHours * 60 * 60 * 1000;
                if (latestActivity > 0 && (now - latestActivity) > staleMs) {
                    dutyStatus = 'off_duty';
                    dutyReason = 'stale';
                    if (record) {
                        record.dutyStatus = 'off_duty';
                        record.dutyReason = 'stale';
                        record.dutyUpdatedAt = now;
                    }
                    if (activeUser) {
                        activeUser.dutyStatus = 'off_duty';
                        activeUser.dutyReason = 'stale';
                    }
                }
            }
        }

        if (dutyStatus === 'off_duty') {
            return {
                canReceiveBroadcastPush: false,
                canReceiveDirectAlarm: dutyReason !== 'manual',
                dutyStatus: 'off_duty',
                dutyReason: dutyReason || 'manual'
            };
        }

        if (hygiene.respectStoreClosedForStaff && store && store.settings && store.settings.statusStaff === false && role !== 'admin') {
            return {
                canReceiveBroadcastPush: false,
                canReceiveDirectAlarm: true,
                dutyStatus: 'on_duty',
                dutyReason: 'store_closed'
            };
        }

        return {
            canReceiveBroadcastPush: true,
            canReceiveDirectAlarm: true,
            dutyStatus: 'on_duty',
            dutyReason: null
        };
    },

    setUserDutyStatus({
        storeName,
        store,
        username,
        status = 'on_duty',
        reason = null,
        activeUsers = null,
        db = null,
        io = null,
        storesData = null,
        persist = true,
        now = Date.now()
    } = {}) {
        if (!store || !storeName || !username) return null;
        const normalizedStatus = (status === 'off_duty') ? 'off_duty' : 'on_duty';
        const resolvedReason = normalizedStatus === 'off_duty' ? (reason || 'manual') : null;
        const key = `${storeName}_${username}`;
        const activeUser = (activeUsers && activeUsers[key]) ? activeUsers[key] : null;
        const resolvedRole = (activeUser && activeUser.role)
            || (store.staffDevices && store.staffDevices[username] && store.staffDevices[username].role)
            || (store.staffTokens && store.staffTokens[username] && store.staffTokens[username].role)
            || 'waiter';

        const record = this.ensureUserDeviceRecord(store, username, resolvedRole, now);
        const changed = !record || record.dutyStatus !== normalizedStatus || record.dutyReason !== resolvedReason;

        if (record) {
            record.dutyStatus = normalizedStatus;
            record.dutyReason = resolvedReason;
            record.dutyUpdatedAt = now;
            if (normalizedStatus === 'on_duty') {
                record.shiftStartedAt = now;
            }
        }

        if (activeUser) {
            activeUser.dutyStatus = normalizedStatus;
            activeUser.dutyReason = resolvedReason;
            if (normalizedStatus === 'on_duty') {
                activeUser.shiftStartedAt = now;
            } else if (activeUser.isRinging) {
                this.clearUserRingingState(activeUser);
                if (io) {
                    this.emitToUserSockets(io, activeUser, 'stop-bell');
                }
            }
            if (io) {
                this.emitToUserSockets(io, activeUser, 'duty-status-update', {
                    status: normalizedStatus,
                    reason: resolvedReason,
                    updatedAt: now
                });
            }
        }

        if (changed) {
            if (persist && db && storesData) {
                this.saveStoreToFirebase(storeName, db, storesData);
            }
            if (io && storesData && activeUsers) {
                this.broadcastStaffList(storeName, io, storesData, activeUsers);
            }
        }

        return { status: normalizedStatus, reason: resolvedReason, changed };
    },

    applyDailyResetShiftHygiene(storeName, store, activeUsers = null, io = null, now = Date.now()) {
        if (isShiftHygieneDisabled() || !store) return { updatedUsers: [] };
        const hygiene = normalizeShiftHygieneSettings(store.settings && store.settings.shiftHygiene);
        if (!hygiene.enabled || !hygiene.autoEndShiftOnReset) return { updatedUsers: [] };

        this.hydrateStaffDevicesFromLegacyTokens(storeName, store);
        if (!isPlainObject(store.staffDevices)) return { updatedUsers: [] };

        const updatedUsers = [];
        Object.entries(store.staffDevices).forEach(([username, record]) => {
            if (!isPlainObject(record)) return;
            const role = this.normalizeRole(record.role, 'waiter');
            if (role === 'customer') return;
            if (role === 'admin' && !hygiene.includeAdminsInAutoOffDuty) return;
            if (record.dutyStatus === 'off_duty') return;

            const key = `${storeName}_${username}`;
            const activeUser = activeUsers && activeUsers[key] ? activeUsers[key] : null;
            const hasActiveOnlineSocket = Boolean(
                activeUser && isPlainObject(activeUser.sessions) && Object.values(activeUser.sessions).some((s) => {
                    if (!s) return false;
                    const age = now - (Number(s.lastSeen) || 0);
                    if (age >= 300000) return false;
                    const hasSocket = Array.isArray(s.socketIds) && s.socketIds.length > 0;
                    return (hasSocket && (s.status === 'online' || s.status === 'background')) || s.status === 'sleeping';
                })
            );
            if (hasActiveOnlineSocket) return;

            record.dutyStatus = 'off_duty';
            record.dutyReason = 'auto_reset';
            record.dutyUpdatedAt = now;
            if (activeUser) {
                activeUser.dutyStatus = 'off_duty';
                activeUser.dutyReason = 'auto_reset';
                if (activeUser.isRinging) {
                    this.clearUserRingingState(activeUser);
                    if (io) this.emitToUserSockets(io, activeUser, 'stop-bell');
                }
                if (io) {
                    this.emitToUserSockets(io, activeUser, 'duty-status-update', {
                        status: 'off_duty',
                        reason: 'auto_reset',
                        updatedAt: now
                    });
                }
            }
            updatedUsers.push(username);
        });

        if (updatedUsers.length > 0) {
            console.log(`🌙 [SHIFT HYGIENE] Daily reset set ${updatedUsers.length} user(s) to auto off_duty for store=${storeName}: [${updatedUsers.join(', ')}]`);
        }

        return { updatedUsers };
    },

    getPushTargetsForUser(store, storeName, username, activeUsers = null, options = {}) {
        if (!store || !storeName || !username) return [];
        const {
            respectDeviceOnline = true,
            allowUnackedOnlineDevices = false,
            respectDuty = true,
            isDirectCall = false,
            force = false,
            excludeSocketId = null,
            io = null,
            now = Date.now(),
            logContext = null
        } = options;

        const key = `${storeName}_${username}`;
        const activeUser = (activeUsers && activeUsers[key]) ? activeUsers[key] : null;
        const logSkip = (reason, extra = '') => {
            if (!logContext) return;
            console.log(`⏭️ [PUSH SKIP][${logContext}] store=${storeName} user=${username} reason=${reason}${extra ? ` ${extra}` : ''}`);
        };

        if (respectDuty && !force) {
            const duty = this.evaluateUserDutyState(store, username, activeUser, now);
            if (isDirectCall ? !duty.canReceiveDirectAlarm : !duty.canReceiveBroadcastPush) {
                logSkip(`duty_blocked(${duty.dutyStatus}:${duty.dutyReason || 'none'})`);
                return [];
            }
        }

        const isSessionCurrentlyOnline = (session) => {
            if (!session || session.status !== 'online') return false;
            const sids = Array.isArray(session.socketIds) ? session.socketIds.filter(Boolean) : (session.socketId ? [session.socketId] : []);
            if (sids.length === 0) return false;
            if (io && io.sockets && io.sockets.sockets && typeof io.sockets.sockets.get === 'function') {
                const anyConnected = sids.some(sid => {
                    const s = io.sockets.sockets.get(sid);
                    return Boolean(s && s.connected !== false);
                });
                if (!anyConnected) return false;
            }
            const lastSeen = Number(session.lastSeen) || 0;
            const graceMs = session.isNative === true ? 30000 : ONLINE_DEVICE_GRACE_MS;
            if (lastSeen > 0 && (now - lastSeen) > graceMs) {
                return false;
            }
            return true;
        };

        const sessionContainsSocket = (session, targetSid) => {
            if (!session || !targetSid) return false;
            if (session.socketId === targetSid) return true;
            return Array.isArray(session.socketIds) && session.socketIds.includes(targetSid);
        };

        // Fallback single-token mode αν ενεργοποιηθεί το env kill-switch DISABLE_MULTI_DEVICE_PUSH=true
        if (isMultiDevicePushDisabled()) {
            const legacy = (store.staffTokens && store.staffTokens[username]) ? store.staffTokens[username] : null;
            const token = (legacy && legacy.token) || (activeUser && activeUser.fcmToken) || null;
            if (!token || typeof token !== 'string' || !token.trim()) {
                logSkip('no_fcm_token(single_mode)');
                return [];
            }
            if (respectDeviceOnline && activeUser && activeUser.status === 'online') {
                logSkip('user_online(single_mode)');
                return [];
            }
            if (excludeSocketId && activeUser && activeUser.socketId === excludeSocketId) {
                logSkip('excluded_sender_socket(single_mode)');
                return [];
            }
            return [{
                fcmToken: token.trim(),
                role: this.normalizeRole((legacy && legacy.role) || (activeUser && activeUser.role), 'waiter'),
                isNative: legacy && legacy.isNative !== undefined ? legacy.isNative : (activeUser ? activeUser.isNative : undefined),
                store: storeName,
                username,
                deviceKey: `tok:${hashFcmTokenInternal(token.trim()).slice(0, 16)}`,
                session: null
            }];
        }

        // Συγκέντρωση όλων των συσκευών (staffDevices + active sessions + legacy staffTokens fallback), deduplicated ανά token
        const candidatesByToken = new Map();
        const record = (isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]))
            ? store.staffDevices[username]
            : null;
        const sessionsMap = (activeUser && isPlainObject(activeUser.sessions)) ? activeUser.sessions : {};

        const findSessionForDevice = (devKey, tok) => {
            if (devKey && sessionsMap[devKey]) return sessionsMap[devKey];
            if (tok) {
                for (const s of Object.values(sessionsMap)) {
                    if (s && s.fcmToken === tok) return s;
                }
            }
            return null;
        };

        const mergeNativeFlag = (currentVal, incomingVal) => {
            if (currentVal === true || incomingVal === true) return true;
            if (currentVal === undefined || incomingVal === undefined) {
                return (currentVal === false || incomingVal === false) ? false : undefined;
            }
            return false;
        };

        if (record && isPlainObject(record.devices)) {
            Object.entries(record.devices).forEach(([devKey, dev]) => {
                if (!dev || typeof dev.token !== 'string' || !dev.token.trim()) return;
                const cleanTok = dev.token.trim();
                const session = findSessionForDevice(devKey, cleanTok);
                candidatesByToken.set(cleanTok, {
                    fcmToken: cleanTok,
                    role: this.normalizeRole(dev.role || record.role, 'waiter'),
                    isNative: mergeNativeFlag(dev.isNative, session ? session.isNative : undefined),
                    store: storeName,
                    username,
                    deviceKey: devKey,
                    session
                });
            });
        }

        Object.entries(sessionsMap).forEach(([devKey, sess]) => {
            if (!sess || typeof sess.fcmToken !== 'string' || !sess.fcmToken.trim()) return;
            const cleanTok = sess.fcmToken.trim();
            if (!candidatesByToken.has(cleanTok)) {
                candidatesByToken.set(cleanTok, {
                    fcmToken: cleanTok,
                    role: this.normalizeRole(sess.role || (activeUser && activeUser.role), 'waiter'),
                    isNative: sess.isNative,
                    store: storeName,
                    username,
                    deviceKey: devKey,
                    session: sess
                });
            } else {
                const existing = candidatesByToken.get(cleanTok);
                if (!existing.session) existing.session = sess;
                existing.isNative = mergeNativeFlag(existing.isNative, sess.isNative);
            }
        });

        const legacy = (store.staffTokens && isPlainObject(store.staffTokens[username])) ? store.staffTokens[username] : null;
        if (legacy && typeof legacy.token === 'string' && legacy.token.trim()) {
            const cleanTok = legacy.token.trim();
            if (!candidatesByToken.has(cleanTok)) {
                const legacyDevKey = `tok:${hashFcmTokenInternal(cleanTok).slice(0, 16)}`;
                const session = findSessionForDevice(legacyDevKey, cleanTok);
                candidatesByToken.set(cleanTok, {
                    fcmToken: cleanTok,
                    role: this.normalizeRole(legacy.role, 'waiter'),
                    isNative: mergeNativeFlag(legacy.isNative, session ? session.isNative : undefined),
                    store: storeName,
                    username,
                    deviceKey: legacyDevKey,
                    session
                });
            } else if (legacy.isNative === true) {
                candidatesByToken.get(cleanTok).isNative = true;
            }
        }

        if (candidatesByToken.size === 0) {
            logSkip('no_fcm_token');
            return [];
        }

        const targets = [];
        for (const candidate of candidatesByToken.values()) {
            const sess = candidate.session;
            if (excludeSocketId && sessionContainsSocket(sess, excludeSocketId)) {
                logSkip('excluded_sender_socket', `device=${candidate.deviceKey}`);
                continue;
            }
            if (respectDeviceOnline && isSessionCurrentlyOnline(sess)) {
                const devAcked = Boolean(
                    (sess && sess.alarmReceived) ||
                    (activeUser && isPlainObject(activeUser.deviceAlarmAcked) && candidate.deviceKey && activeUser.deviceAlarmAcked[candidate.deviceKey])
                );
                if (!allowUnackedOnlineDevices || devAcked) {
                    // Φιμώνουμε ΜΟΝΟ τη συγκεκριμένη συσκευή που είναι ενεργά online (και έχει επιβεβαιώσει αν πέρασε το fallback grace) — ΠΟΤΕ τις άλλες συσκευές του χρήστη!
                    logSkip(devAcked ? 'device_online_acked' : 'device_online_grace', `device=${candidate.deviceKey} status=${sess ? sess.status : 'unknown'} isNative=${String(candidate.isNative)}`);
                    continue;
                }
            }
            targets.push(candidate);
        }

        return targets;
    },

    getStoreStaffUsernames(store) {
        const users = new Map();
        if (!store || typeof store !== 'object') return users;
        if (isPlainObject(store.staffDevices)) {
            Object.entries(store.staffDevices).forEach(([username, record]) => {
                if (username && isPlainObject(record)) {
                    users.set(username, this.normalizeRole(record.role, 'waiter'));
                }
            });
        }
        if (isPlainObject(store.staffTokens)) {
            Object.entries(store.staffTokens).forEach(([username, entry]) => {
                if (username && !users.has(username) && isPlainObject(entry)) {
                    users.set(username, this.normalizeRole(entry.role, 'waiter'));
                }
            });
        }
        return users;
    },

    deleteStoreStaffTokenFromFirestore(storeName, username, db, admin) {
        if (!db || !storeName || !username) return;
        const deleteSentinel = (
            admin &&
            admin.firestore &&
            admin.firestore.FieldValue &&
            typeof admin.firestore.FieldValue.delete === 'function'
        )
            ? admin.firestore.FieldValue.delete()
            : getFirestoreDeleteSentinel();
        if (!deleteSentinel) return;

        const docRef = db.collection('stores').doc(storeName);
        const FieldPathCtor = (admin && admin.firestore && typeof admin.firestore.FieldPath === 'function')
            ? admin.firestore.FieldPath
            : null;

        try {
            if (FieldPathCtor) {
                const fieldPath = new FieldPathCtor('staffTokens', String(username));
                return Promise.resolve(docRef.update(fieldPath, deleteSentinel))
                    .catch(e => console.log("Firestore delete error (ignored):", e && e.message ? e.message : e));
            }
            if (!String(username).includes('.')) {
                return Promise.resolve(docRef.update({ [`staffTokens.${username}`]: deleteSentinel }))
                    .catch(e => console.log("Firestore delete error (ignored):", e && e.message ? e.message : e));
            }
        } catch (e) {
            console.log("Firestore delete error (ignored):", e && e.message ? e.message : e);
        }
    },

    cleanupInvalidPushToken(target, failedToken, admin, cleanupContext = null) {
        if (!failedToken) return false;
        const ctx = (cleanupContext && typeof cleanupContext === 'object') ? cleanupContext : {};
        const storeName = ctx.storeName || (target && target.store) || null;
        const username = ctx.username || (target && target.username) || null;
        const activeUsers = ctx.activeUsers || null;
        const storesData = ctx.storesData || null;
        let db = ctx.db || null;

        if (!db && admin && typeof admin.firestore === 'function') {
            try {
                if (!Array.isArray(admin.apps) || admin.apps.length > 0) {
                    db = admin.firestore();
                }
            } catch (_) {
                db = null;
            }
        }

        let cleaned = false;
        const affectedSocketsForRefresh = new Set();
        this.markTokenInvalidated(failedToken);

        if (target && target.fcmToken === failedToken) {
            target.fcmToken = null;
            cleaned = true;
        }

        if (activeUsers && storeName && username) {
            const activeKey = `${storeName}_${username}`;
            const activeUser = activeUsers[activeKey];
            if (activeUser) {
                if (isPlainObject(activeUser.sessions)) {
                    Object.values(activeUser.sessions).forEach((s) => {
                        if (s && s.fcmToken === failedToken) {
                            s.fcmToken = null;
                            cleaned = true;
                            const sids = Array.isArray(s.socketIds) ? s.socketIds : (s.socketId ? [s.socketId] : []);
                            sids.forEach((sid) => { if (sid) affectedSocketsForRefresh.add(sid); });
                        }
                    });
                }
                if (activeUser.fcmToken === failedToken) {
                    activeUser.fcmToken = null;
                    cleaned = true;
                    if (activeUser.socketId) affectedSocketsForRefresh.add(activeUser.socketId);
                }
                this.recomputeActiveUserAggregate(activeUser);
            }
        }

        const targetRole = this.normalizeRole(target && target.role, 'waiter');

        if (targetRole !== 'customer' && storesData && storeName && username && storesData[storeName]) {
            const store = storesData[storeName];
            const targetDeviceKey = ctx.deviceKey || (target && target.deviceKey) || null;
            let deviceRemoved = false;

            if (isPlainObject(store.staffDevices) && isPlainObject(store.staffDevices[username]) && isPlainObject(store.staffDevices[username].devices)) {
                const devicesMap = store.staffDevices[username].devices;
                Object.entries({ ...devicesMap }).forEach(([devKey, dev]) => {
                    if (dev && dev.token === failedToken) {
                        delete devicesMap[devKey];
                        deviceRemoved = true;
                        cleaned = true;
                        this.deleteStoreStaffDeviceFromFirestore(storeName, username, devKey, db, admin);
                        console.log(`🧹 [PUSH CLEANUP] Removed invalid staff device token for store=${storeName}, username=${username}, device=${devKey}`);
                    }
                });
                if (deviceRemoved && Object.keys(devicesMap).length === 0) {
                    delete store.staffDevices[username];
                    this.deleteStoreStaffDevicesUserFromFirestore(storeName, username, db, admin);
                }
            }

            if (deviceRemoved) {
                // Dual-write sync: αν υπάρχει άλλη υγιής συσκευή, ενημερώνουμε το legacy staffTokens με εκείνη· αλλιώς το διαγράφουμε
                const legacyChanged = this.syncLegacyStaffTokenFromDevices(storeName, store, username, db, admin);
                if (legacyChanged && db && store.staffTokens && store.staffTokens[username]) {
                    this.saveStoreToFirebase(storeName, db, storesData);
                }
            } else if (store.staffTokens) {
                const entry = store.staffTokens[username];
                if (entry && entry.token === failedToken) {
                    delete store.staffTokens[username];
                    cleaned = true;
                    this.deleteStoreStaffTokenFromFirestore(storeName, username, db, admin);
                    console.log(`🧹 [PUSH CLEANUP] Removed invalid staff token for store=${storeName}, username=${username}`);
                }
            }

            if (cleaned) {
                this.releaseGlobalTokenOwnership(failedToken, storeName, username, db);
            }
            if (!cleaned && targetDeviceKey && isPlainObject(store.staffDevices) && store.staffDevices[username]?.devices?.[targetDeviceKey]?.token === failedToken) {
                delete store.staffDevices[username].devices[targetDeviceKey];
                cleaned = true;
                this.deleteStoreStaffDeviceFromFirestore(storeName, username, targetDeviceKey, db, admin);
                this.syncLegacyStaffTokenFromDevices(storeName, store, username, db, admin);
                this.releaseGlobalTokenOwnership(failedToken, storeName, username, db);
            }
        }

        if (targetRole === 'customer' && storesData && storeName && storesData[storeName] && Array.isArray(storesData[storeName].reservations)) {
            let reservationUpdated = false;
            storesData[storeName].reservations.forEach(r => {
                if (r && r.customerToken === failedToken) {
                    r.customerToken = null;
                    reservationUpdated = true;
                    cleaned = true;
                }
            });
            if (reservationUpdated && db) {
                this.saveStoreToFirebase(storeName, db, storesData);
                console.log(`🧹 [PUSH CLEANUP] Cleared invalid customer reservation token for store=${storeName}`);
            }
        }

        if (cleaned && ctx.io && affectedSocketsForRefresh.size > 0) {
            affectedSocketsForRefresh.forEach((sid) => {
                ctx.io.to(sid).emit('token-refresh-required', {
                    reason: 'invalid_token',
                    invalidToken: failedToken
                });
            });
        }

        return cleaned;
    },

    sendPushNotification(target, title, body, dataPayload = { type: "alarm" }, YOUR_DOMAIN, admin, ttlSeconds = undefined, cleanupContext = null) {
        const safeDataPayload = (dataPayload && typeof dataPayload === 'object') ? dataPayload : { type: "alarm" };
        const logStore = (cleanupContext && cleanupContext.storeName) || (target && target.store) || safeDataPayload.targetStore || 'unknown';
        const logUser = (cleanupContext && cleanupContext.username) || (target && target.username) || safeDataPayload.targetUser || 'unknown';
        const logDev = (cleanupContext && cleanupContext.deviceKey) || (target && target.deviceKey) || safeDataPayload.deviceKey || 'default';
        const logType = safeDataPayload.type || 'alarm';

        if (!target || typeof target.fcmToken !== 'string' || !target.fcmToken.trim()) {
            console.warn(`⚠️ [PUSH SKIP] reason=missing_token store=${logStore} user=${logUser} device=${logDev} type=${logType}`);
            return;
        }
        if (!admin || typeof admin.messaging !== 'function') {
            console.warn(`⚠️ [PUSH SKIP] reason=firebase_admin_unavailable store=${logStore} user=${logUser} device=${logDev} type=${logType}`);
            return;
        }
        if (Array.isArray(admin.apps) && admin.apps.length === 0) {
            console.warn(`⚠️ [PUSH SKIP] reason=firebase_not_initialized store=${logStore} user=${logUser} device=${logDev} type=${logType}`);
            return;
        }

        const fcmToken = target.fcmToken.trim();
        const tokenTail = fcmToken.length > 8 ? `...${fcmToken.slice(-8)}` : '***';
        const parsedTtl = (ttlSeconds !== undefined && ttlSeconds !== null) ? Number(ttlSeconds) : NaN;
        const defaultTtlSeconds = safeDataPayload.type === 'info' ? 3600 : ALARM_PUSH_TTL_SECONDS;
        const resolvedTtlSeconds = (Number.isFinite(parsedTtl) && parsedTtl > 0)
            ? Math.min(2419200, Math.max(1, Math.floor(parsedTtl)))
            : defaultTtlSeconds;

        const targetRole = this.normalizeRole(target.role, 'waiter');
        let targetUrl = "/staff/app";
        if (targetRole === 'admin') targetUrl = "/manage/premium.html";
        else if (targetRole === 'kitchen') targetUrl = "/manage/kitchen.html";
        else if (targetRole === 'driver') targetUrl = "/staff/driver";
        
        // ✅ NEW: Append Order ID if available (for auto-open)
        if (safeDataPayload.orderId && (targetRole === 'admin' || targetRole === 'kitchen')) {
            targetUrl += `?orderId=${safeDataPayload.orderId}`;
        }

        if (targetRole === 'customer') {
            targetUrl = target.store ? `/shop/${encodeURIComponent(target.store)}/` : "/order.html";
        }

        if (safeDataPayload.type === 'logout') {
            if (targetRole === 'admin' || targetRole === 'kitchen') {
                targetUrl = "/manage/login.html";
            } else if (targetRole !== 'customer') {
                targetUrl = "/staff/login";
            }
        }

        // Fail-safe υπέρ του Native APK:
        // - isNative === true (Native Android APK) -> full native payload (100% ανέπαφο)
        // - isNative === undefined για staff (legacy Firestore token) -> full native payload (fail-safe)
        // - isNative === false ή customer Web/PWA -> data-only Web Push ώστε το sw.js να χειρίζεται αποκλειστικά την ειδοποίηση
        const isWebPush = (target.isNative === false) || (targetRole === 'customer' && target.isNative !== true);

        const filteredDataEntries = Object.entries(safeDataPayload)
            .filter(([, v]) => v !== null && v !== undefined)
            .map(([k, v]) => [k, String(v)]);
        const normalizedData = {
            type: "alarm",
            ...Object.fromEntries(filteredDataEntries),
            title: String(title || ''),
            body: String(body || ''),
            url: targetUrl,
            role: targetRole
        };
        if (!normalizedData.targetStore && target.store !== null && target.store !== undefined && String(target.store).trim()) {
            normalizedData.targetStore = String(target.store);
        }
        if (!normalizedData.targetUser && target.username !== null && target.username !== undefined && String(target.username).trim()) {
            normalizedData.targetUser = String(target.username);
        }
        if (!normalizedData.deviceKey && target.deviceKey !== null && target.deviceKey !== undefined && String(target.deviceKey).trim()) {
            normalizedData.deviceKey = String(target.deviceKey);
        }

        let msg;
        if (isWebPush) {
            msg = {
                token: fcmToken,
                webpush: {
                    headers: {
                        "Urgency": "high",
                        "TTL": String(resolvedTtlSeconds)
                    },
                    fcm_options: { link: `${YOUR_DOMAIN}${targetUrl}` }
                },
                data: normalizedData
            };
        } else {
            const apnsExpiration = String(Math.floor(Date.now() / 1000) + resolvedTtlSeconds);
            msg = {
                token: fcmToken,
                android: { 
                    priority: "high",
                    ttl: resolvedTtlSeconds * 1000,
                    notification: { channelId: "bellgo_alarm_channel" }
                },
                webpush: { 
                    headers: {
                        "Urgency": "high",
                        "TTL": String(resolvedTtlSeconds)
                    }, 
                    fcm_options: { link: `${YOUR_DOMAIN}${targetUrl}` }
                },
                apns: {
                    headers: {
                        'apns-priority': '10',
                        'apns-push-type': 'alert',
                        'apns-expiration': apnsExpiration
                    },
                    payload: {
                        aps: {
                            'content-available': 1,
                            badge: 1,
                            sound: 'alert.mp3'
                        }
                    }
                },
                // ✅ FIX: ΠΑΝΤΑ στέλνουμε το notification payload για να ξυπνάει το Native App!
                notification: { title: title, body: body },
                data: normalizedData
            };
        }

        const invalidTokenCodes = new Set([
            'messaging/registration-token-not-registered',
            'messaging/invalid-registration-token',
            'registration-token-not-registered',
            'invalid-registration-token'
        ]);

        try {
            const messagingInstance = admin.messaging();
            if (!messagingInstance || typeof messagingInstance.send !== 'function') {
                console.warn(`⚠️ [PUSH SKIP] reason=messaging_instance_unavailable store=${logStore} user=${logUser} role=${targetRole} device=${logDev} type=${normalizedData.type}`);
                return;
            }
            const pushMode = isWebPush ? 'webpush' : 'native';
            Promise.resolve(messagingInstance.send(msg)).catch(e => {
                const errCode = (e && (e.code || (e.errorInfo && e.errorInfo.code))) || 'unknown';
                const errMsg = (e && e.message) ? e.message : String(e);
                console.error(`❌ [PUSH FAILED] store=${logStore} user=${logUser} role=${targetRole} device=${logDev} mode=${pushMode} isNative=${String(target.isNative)} type=${normalizedData.type} token=${tokenTail} code=[${errCode}] msg=${errMsg}`);
                if (invalidTokenCodes.has(errCode)) {
                    this.cleanupInvalidPushToken(target, fcmToken, admin, cleanupContext);
                }
            });
        } catch (e) {
            const errCode = (e && (e.code || (e.errorInfo && e.errorInfo.code))) || 'sync_error';
            console.error(`❌ [PUSH FAILED] store=${logStore} user=${logUser} role=${targetRole} device=${logDev} mode=${isWebPush ? 'webpush' : 'native'} isNative=${String(target.isNative)} type=${normalizedData.type} token=${tokenTail} code=[${errCode}] msg=${e && e.message ? e.message : e}`);
        }
    },

    notifyAdmin(storeName, title, body, excludeSocketId = null, location = "", orderId = null, storesData, activeUsers, io, YOUR_DOMAIN, admin, skipAdmins = false, db = null) {
        const store = storesData[storeName];
        if (!store) return;

        const now = Date.now();
        let resolvedDb = db || null;
        if (!resolvedDb && admin && typeof admin.firestore === 'function') {
            try {
                if (!Array.isArray(admin.apps) || admin.apps.length > 0) {
                    resolvedDb = admin.firestore();
                }
            } catch (_) {
                resolvedDb = null;
            }
        }
        let staffListNeedsBroadcast = false;

        Object.values(activeUsers).filter(u => {
            const uRole = this.normalizeRole(u.role, 'customer');
            return u.store === storeName && (uRole === 'admin' || uRole === 'kitchen' || uRole === 'waiter');
        }).forEach(u => {
            const uRole = this.normalizeRole(u.role, 'customer');
            
            // ✅ NEW: Αν ζητήθηκε skipAdmins (π.χ. παραγγελία από Admin), μην χτυπάς στους άλλους Admin
            if (skipAdmins && uRole === 'admin') return;

            // ✅ Phase 4 (Shift Hygiene): Παράλειψη χρηστών εκτός βάρδιας σε αυτόματα broadcasts
            const duty = this.evaluateUserDutyState(store, u.username, u, now);
            if (!duty.canReceiveBroadcastPush) return;

            const sids = this.getUserConnectedSocketIds(u);
            const isOnlyExcludedSocket = Boolean(excludeSocketId && sids.length === 1 && sids[0] === excludeSocketId);
            if (isOnlyExcludedSocket) return;

            this.hydrateRingingStaffUser(activeUsers, {
                storeName,
                store,
                username: u.username,
                role: uRole,
                source: title,
                location,
                ringTitle: title,
                ringBody: body,
                orderId,
                isDirect: false,
                force: false,
                now
            });
            staffListNeedsBroadcast = true;
            this.emitToUserSockets(io, u, 'ring-bell', { source: title, location: location }, excludeSocketId);
        });

        if (!store.staffTokens) store.staffTokens = {};
        const staffUsers = this.getStoreStaffUsernames(store);
        staffUsers.forEach((dRole, username) => {
            if (dRole === 'admin' || dRole === 'kitchen' || dRole === 'waiter') {
                // ✅ NEW: Skip Admins if requested
                if (skipAdmins && dRole === 'admin') return;

                const targets = this.getPushTargetsForUser(store, storeName, username, activeUsers, {
                    respectDeviceOnline: true,
                    respectDuty: true,
                    excludeSocketId,
                    io,
                    now,
                    logContext: 'notifyAdmin'
                });
                if (targets.length === 0) return;

                const key = `${storeName}_${username}`;
                // Ενυδάτωση offline (>1h / post-restart) ή μη-ringing on-duty staff ώστε να τρέχει το bounded retry loop, το /api/ack-alarm & το ring-bell στο reconnect
                if (!activeUsers[key] || !activeUsers[key].isRinging) {
                    const hydrated = this.hydrateRingingStaffUser(activeUsers, {
                        storeName,
                        store,
                        username,
                        role: dRole,
                        targets,
                        source: title,
                        location,
                        ringTitle: title,
                        ringBody: body,
                        orderId,
                        isDirect: false,
                        force: false,
                        now
                    });
                    if (hydrated) staffListNeedsBroadcast = true;
                }
                if (activeUsers[key]) {
                    activeUsers[key].lastPushTime = now;
                    if (!isPlainObject(activeUsers[key].deviceLastPushTime)) {
                        activeUsers[key].deviceLastPushTime = {};
                    }
                    if (!isPlainObject(activeUsers[key].deviceRetryCount)) {
                        activeUsers[key].deviceRetryCount = {};
                    }
                }

                targets.forEach((pushTarget) => {
                    if (pushTarget.session) {
                        pushTarget.session.lastPushTime = now;
                    }
                    if (activeUsers[key] && pushTarget.deviceKey) {
                        activeUsers[key].deviceLastPushTime[pushTarget.deviceKey] = now;
                        activeUsers[key].deviceRetryCount[pushTarget.deviceKey] = 0;
                    }
                    this.sendPushNotification(
                        {
                            fcmToken: pushTarget.fcmToken,
                            role: pushTarget.role || dRole,
                            isNative: pushTarget.isNative,
                            store: storeName,
                            username,
                            deviceKey: pushTarget.deviceKey
                        },
                        title,
                        body,
                        { type: "alarm", location: location, orderId: orderId, targetUser: username, targetStore: storeName, deviceKey: pushTarget.deviceKey },
                        YOUR_DOMAIN,
                        admin,
                        ALARM_PUSH_TTL_SECONDS,
                        { storeName, username, deviceKey: pushTarget.deviceKey, storesData, activeUsers, db: resolvedDb, io }
                    );
                });
            }
        });

        if (staffListNeedsBroadcast && io) {
            this.broadcastStaffList(storeName, io, storesData, activeUsers);
        }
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