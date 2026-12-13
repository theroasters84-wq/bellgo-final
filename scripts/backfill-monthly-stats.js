#!/usr/bin/env node
'use strict';

/**
 * BellGo — Phase 5 (Stage 2): Idempotent Backfill Script for `monthlyStats/{YYYY-MM}`
 *
 * Copies historical monthly stats from:
 *   stores/{storeName}.stats[YYYY-MM]
 * into subcollection documents:
 *   stores/{storeName}/monthlyStats/{YYYY-MM}
 *
 * Safety guarantees:
 * - Dry-run by default (NO Firestore writes unless `--apply` is explicitly passed).
 * - NEVER modifies or deletes `stores/{storeName}` or `stores/{storeName}.stats`.
 * - Exact schema & metadata parity with `Logic.dualWriteMonthlyStats` in `logic.js`.
 * - Idempotent: compares sanitized payload ignoring `dualWriteUpdatedAt`; skips identical docs.
 * - Supports `--only-missing`, `--store=<name>`, `--month=YYYY-MM`, `--verbose`.
 */

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
try {
    require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), quiet: true });
} catch (_) {
    // dotenv is optional if env vars or serviceAccountKey.json are already provided
}

const MONTH_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const VOLATILE_METADATA_KEYS = new Set(['dualWriteUpdatedAt']);
const MONTHLY_STATS_METADATA_KEYS = new Set(['monthKey', 'store', 'schemaVersion', 'dualWriteUpdatedAt']);
const LARGE_DOC_WARN_BYTES = 800 * 1024; // 800 KB warning threshold (Firestore doc limit is 1 MiB)

/* ---------------- HELPERS (PARITY WITH logic.js) ---------------- */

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

const isPlainObject = (val) => {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
};

/**
 * Builds the exact payload structure produced by `Logic.dualWriteMonthlyStats` in `logic.js`.
 */
const buildMonthlyStatsPayload = (storeName, monthKey, monthStats, timestampMs = Date.now()) => {
    const safeStoreName = String(storeName).trim();
    const safeMonthKey = normalizeFirestoreDocId(monthKey, 'month');

    return sanitizeForFirestore({
        ...monthStats,
        monthKey: safeMonthKey,
        store: safeStoreName,
        schemaVersion: 2,
        dualWriteUpdatedAt: timestampMs
    });
};

/**
 * Strips volatile timestamp metadata (e.g., `dualWriteUpdatedAt`) before deep comparison
 * so re-runs are genuinely idempotent and avoid redundant writes.
 */
const stripVolatileMetadata = (docData) => {
    if (!isPlainObject(docData)) return docData;
    const copy = {};
    for (const [k, v] of Object.entries(docData)) {
        if (VOLATILE_METADATA_KEYS.has(k)) continue;
        copy[k] = v;
    }
    return copy;
};

/**
 * Strips all subcollection metadata keys (matching `Logic.stripMonthlyStatsMetadata`)
 * for safe comparison or optional `--restore-legacy` rollback.
 */
const stripMonthlyStatsMetadata = (docData) => {
    if (!isPlainObject(docData)) return docData;
    const copy = {};
    for (const [k, v] of Object.entries(docData)) {
        if (MONTHLY_STATS_METADATA_KEYS.has(k)) continue;
        copy[k] = v;
    }
    return copy;
};

/**
 * Canonical deterministic representation for deep equality checks across sanitized Firestore objects.
 */
const canonicalize = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return 0;
        return Object.is(value, -0) ? 0 : value;
    }
    if (typeof value === 'boolean' || typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    if (typeof value === 'object') {
        const sorted = {};
        for (const key of Object.keys(value).sort()) {
            const v = value[key];
            if (v === undefined) continue;
            sorted[key] = canonicalize(v);
        }
        return sorted;
    }
    return null;
};

const deepEqualCanonical = (a, b) => {
    return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
};

/**
 * Returns the list of top-level keys that differ between two stripped payloads (for audit logs).
 */
const getTopLevelChangedKeys = (existingStripped, targetStripped) => {
    const keys = new Set([
        ...Object.keys(isPlainObject(existingStripped) ? existingStripped : {}),
        ...Object.keys(isPlainObject(targetStripped) ? targetStripped : {})
    ]);
    const changed = [];
    for (const key of Array.from(keys).sort()) {
        const a = isPlainObject(existingStripped) ? existingStripped[key] : undefined;
        const b = isPlainObject(targetStripped) ? targetStripped[key] : undefined;
        if (a === undefined || b === undefined || !deepEqualCanonical(a, b)) {
            changed.push(key);
        }
    }
    return changed;
};

/* ---------------- CLI ARGUMENT PARSING ---------------- */

const printUsage = () => {
    console.log(`
BellGo MonthlyStats Backfill & Reversibility Script (Phase 5 - Stages 2 & 4)

Usage:
  node scripts/backfill-monthly-stats.js [options]

Options:
  --apply                     Execute writes to Firestore (default is DRY-RUN: read-only)
  --only-missing              Skip months that already exist at the destination
  --restore-legacy            Reverse mode: restore compacted months from monthlyStats/{YYYY-MM}
                              back into stores/{storeName}.stats (dry-run unless --apply is set)
  --store=<storeName>         Process only a single store document ID
  --month=<YYYY-MM>           Process only a single month key (format: YYYY-MM)
  --service-account=<path>    Custom path to Firebase serviceAccountKey.json
  --verbose                   Print per-month details including unchanged/skipped entries
  -h, --help                  Show this help message

Examples:
  # Dry-run across all stores and months (default, safe read-only):
  node scripts/backfill-monthly-stats.js

  # Dry-run for a specific store and month:
  node scripts/backfill-monthly-stats.js --store=myshop --month=2026-11 --verbose

  # Apply backfill for all missing or drifted months:
  node scripts/backfill-monthly-stats.js --apply

  # Apply backfill only for missing months (never overwrite existing monthlyStats docs):
  node scripts/backfill-monthly-stats.js --apply --only-missing

  # Dry-run restore of compacted months from monthlyStats back into stores/{store}.stats:
  node scripts/backfill-monthly-stats.js --restore-legacy --only-missing
`.trim());
};

const parseArgs = (argv) => {
    const options = {
        apply: false,
        onlyMissing: false,
        restoreLegacy: false,
        store: null,
        month: null,
        serviceAccount: null,
        verbose: false,
        help: false
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '--apply') {
            options.apply = true;
        } else if (arg === '--dry-run') {
            options.apply = false;
        } else if (arg === '--only-missing') {
            options.onlyMissing = true;
        } else if (arg === '--restore-legacy') {
            options.restoreLegacy = true;
        } else if (arg === '--verbose' || arg === '-v') {
            options.verbose = true;
        } else if (arg === '--help' || arg === '-h') {
            options.help = true;
        } else if (arg.startsWith('--store=')) {
            options.store = arg.slice('--store='.length).trim();
        } else if (arg === '--store') {
            if (i + 1 >= argv.length) throw new Error('Missing value for --store');
            options.store = String(argv[++i]).trim();
        } else if (arg.startsWith('--month=')) {
            options.month = arg.slice('--month='.length).trim();
        } else if (arg === '--month') {
            if (i + 1 >= argv.length) throw new Error('Missing value for --month');
            options.month = String(argv[++i]).trim();
        } else if (arg.startsWith('--service-account=')) {
            options.serviceAccount = arg.slice('--service-account='.length).trim();
        } else if (arg === '--service-account') {
            if (i + 1 >= argv.length) throw new Error('Missing value for --service-account');
            options.serviceAccount = String(argv[++i]).trim();
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (options.store !== null && !options.store) {
        throw new Error('--store cannot be empty.');
    }

    if (options.month !== null && !MONTH_KEY_REGEX.test(options.month)) {
        throw new Error(`Invalid --month value "${options.month}". Expected format YYYY-MM (e.g. 2026-11).`);
    }

    return options;
};

/* ---------------- FIREBASE INITIALIZATION ---------------- */

const initFirestore = (customServiceAccountPath) => {
    if (admin.apps.length > 0) {
        return { db: admin.firestore(), credentialSource: 'existing-firebase-admin-app' };
    }

    const defaultKeyPath = path.resolve(__dirname, '..', 'serviceAccountKey.json');
    const resolvedKeyPath = customServiceAccountPath
        ? path.resolve(process.cwd(), customServiceAccountPath)
        : (process.env.FIREBASE_SERVICE_ACCOUNT_PATH
            ? path.resolve(process.cwd(), process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
            : defaultKeyPath);

    if (fs.existsSync(resolvedKeyPath)) {
        const serviceAccount = JSON.parse(fs.readFileSync(resolvedKeyPath, 'utf8'));
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
        });
        return { db: admin.firestore(), credentialSource: resolvedKeyPath };
    }

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
        admin.initializeApp({
            credential: admin.credential.applicationDefault()
        });
        return { db: admin.firestore(), credentialSource: `ADC (${process.env.GOOGLE_APPLICATION_CREDENTIALS})` };
    }

    throw new Error(
        `Firebase credentials not found. Checked "${resolvedKeyPath}" and GOOGLE_APPLICATION_CREDENTIALS.`
    );
};

/* ---------------- CORE BACKFILL EXECUTION ---------------- */

const runBackfill = async (options, runtime = {}) => {
    const startedAt = Date.now();
    const isRestoreLegacy = Boolean(options.restoreLegacy);
    const modeLabel = options.apply ? 'APPLY (LIVE WRITES ENABLED)' : 'DRY-RUN (READ-ONLY)';
    const directionLabel = isRestoreLegacy
        ? 'RESTORE-LEGACY (monthlyStats/{YYYY-MM} -> stores/{store}.stats)'
        : 'BACKFILL (stores/{store}.stats -> monthlyStats/{YYYY-MM})';

    console.log('====================================================================');
    console.log(' BellGo Phase 5 (Stages 2 & 4) — monthlyStats Backfill / Reversibility');
    console.log('====================================================================');
    console.log(`Direction       : ${directionLabel}`);
    console.log(`Mode            : ${modeLabel}`);
    console.log(`Only Missing    : ${options.onlyMissing ? 'YES (skip existing destination entries)' : 'NO (create missing + sync drifted entries)'}`);
    console.log(`Store Filter    : ${options.store || 'ALL STORES'}`);
    console.log(`Month Filter    : ${options.month || 'ALL MONTHS'}`);

    const { db, credentialSource } = runtime && runtime.db
        ? { db: runtime.db, credentialSource: runtime.credentialSource || 'injected-db' }
        : initFirestore(options.serviceAccount);
    console.log(`Credentials     : ${credentialSource}`);
    console.log('--------------------------------------------------------------------');

    const summary = {
        direction: isRestoreLegacy ? 'restore-legacy' : 'backfill',
        mode: options.apply ? 'apply' : 'dry-run',
        onlyMissing: options.onlyMissing,
        storesScanned: 0,
        storesWithStats: 0,
        storesWithoutStats: 0,
        storesNotFound: 0,
        monthsChecked: 0,
        subcollectionOnlyMonths: 0,
        created: 0,
        updated: 0,
        wouldCreate: 0,
        wouldUpdate: 0,
        skippedUnchanged: 0,
        skippedExistingOnlyMissing: 0,
        skippedInvalidMonthKeys: 0,
        skippedInvalidPayloads: 0,
        largeDocWarnings: 0,
        errors: []
    };

    // 1. Load target store document(s) (read-only)
    const storeDocs = [];
    if (options.store) {
        const snap = await db.collection('stores').doc(options.store).get();
        if (!snap.exists) {
            summary.storesNotFound++;
            console.warn(`⚠️ Store not found in Firestore: stores/${options.store}`);
        } else {
            storeDocs.push(snap);
        }
    } else {
        const snap = await db.collection('stores').get();
        snap.forEach(doc => storeDocs.push(doc));
        storeDocs.sort((a, b) => a.id.localeCompare(b.id));
    }

    // 2. Process each store independently
    for (const storeDoc of storeDocs) {
        summary.storesScanned++;
        const rawStoreId = storeDoc.id;
        const safeStoreName = String(rawStoreId || '').trim();

        if (!safeStoreName || safeStoreName !== rawStoreId) {
            const msg = `Unsafe store document ID "${rawStoreId}" (skipped to preserve exact path integrity)`;
            console.warn(`⚠️ ${msg}`);
            summary.errors.push({ store: rawStoreId, month: null, message: msg });
            continue;
        }

        const storeData = storeDoc.data() || {};
        const statsMap = isPlainObject(storeData.stats) ? storeData.stats : {};
        const hasLegacyStats = Object.keys(statsMap).length > 0;

        // Load existing monthlyStats docs (needed both for comparison and Stage 4 compacted-month visibility)
        const existingMonthlyDocs = new Map();
        try {
            if (options.month) {
                const safeMonthKey = normalizeFirestoreDocId(options.month, 'month');
                const existingSnap = await db
                    .collection('stores')
                    .doc(safeStoreName)
                    .collection('monthlyStats')
                    .doc(safeMonthKey)
                    .get();
                if (existingSnap.exists) {
                    existingMonthlyDocs.set(safeMonthKey, existingSnap.data());
                }
            } else {
                const subSnap = await db
                    .collection('stores')
                    .doc(safeStoreName)
                    .collection('monthlyStats')
                    .get();
                subSnap.forEach(doc => {
                    existingMonthlyDocs.set(doc.id, doc.data());
                });
            }
        } catch (readErr) {
            const errMsg = readErr && readErr.message ? readErr.message : String(readErr);
            console.error(`❌ [ERROR] Failed reading existing monthlyStats for store=${safeStoreName}: ${errMsg}`);
            summary.errors.push({ store: safeStoreName, month: options.month || '*', message: `Read failed: ${errMsg}` });
            continue;
        }

        if (!hasLegacyStats && existingMonthlyDocs.size === 0) {
            summary.storesWithoutStats++;
            if (options.verbose) {
                console.log(`[SKIP] stores/${safeStoreName} — no legacy stats or monthlyStats present.`);
            }
            continue;
        }

        summary.storesWithStats++;

        // Count months that already live only in monthlyStats/{YYYY-MM} (e.g. post-Stage 4 compaction)
        for (const subMonthKey of existingMonthlyDocs.keys()) {
            if (MONTH_KEY_REGEX.test(subMonthKey) && !Object.prototype.hasOwnProperty.call(statsMap, subMonthKey)) {
                summary.subcollectionOnlyMonths++;
                if (options.verbose && !isRestoreLegacy) {
                    console.log(`[SUBCOLLECTION-ONLY] stores/${safeStoreName}/monthlyStats/${subMonthKey} (compacted/absent from legacy stats)`);
                }
            }
        }

        if (isRestoreLegacy) {
            // Reverse mode: copy monthlyStats/{YYYY-MM} back into stores/{storeName}.stats[YYYY-MM]
            const subMonthKeys = Array.from(existingMonthlyDocs.keys()).sort();
            for (const monthKey of subMonthKeys) {
                if (!MONTH_KEY_REGEX.test(monthKey)) {
                    summary.skippedInvalidMonthKeys++;
                    console.warn(`⚠️ [WARN] stores/${safeStoreName}/monthlyStats has non-YYYY-MM doc "${monthKey}" — skipped.`);
                    continue;
                }
                if (options.month && monthKey !== options.month) continue;

                const rawSub = existingMonthlyDocs.get(monthKey);
                if (!isPlainObject(rawSub)) {
                    summary.skippedInvalidPayloads++;
                    console.warn(`⚠️ [WARN] stores/${safeStoreName}/monthlyStats/${monthKey} is not a plain object — skipped.`);
                    continue;
                }

                summary.monthsChecked++;
                const restoredPayload = stripMonthlyStatsMetadata(sanitizeForFirestore(rawSub));
                const legacyPath = `stores/${safeStoreName}.stats.${monthKey}`;
                const hasExistingLegacy = Object.prototype.hasOwnProperty.call(statsMap, monthKey) && isPlainObject(statsMap[monthKey]);

                try {
                    if (hasExistingLegacy && options.onlyMissing) {
                        summary.skippedExistingOnlyMissing++;
                        if (options.verbose) {
                            console.log(`[SKIP:ONLY-MISSING] ${legacyPath} already exists.`);
                        }
                        continue;
                    }

                    if (hasExistingLegacy) {
                        const existingComparable = stripMonthlyStatsMetadata(sanitizeForFirestore(statsMap[monthKey]));
                        if (deepEqualCanonical(existingComparable, restoredPayload)) {
                            summary.skippedUnchanged++;
                            if (options.verbose) {
                                console.log(`[UNCHANGED] ${legacyPath}`);
                            }
                            continue;
                        }
                        const changedKeys = getTopLevelChangedKeys(existingComparable, restoredPayload);
                        if (options.apply) {
                            await db.collection('stores').doc(safeStoreName).set({ stats: { [monthKey]: restoredPayload } }, { merge: true });
                            summary.updated++;
                            console.log(`🔄 [RESTORED:UPDATED] ${legacyPath} (diff keys: ${changedKeys.join(', ')})`);
                        } else {
                            summary.wouldUpdate++;
                            console.log(`🟡 [DRY-RUN][WOULD-RESTORE-UPDATE] ${legacyPath} (diff keys: ${changedKeys.join(', ')})`);
                        }
                    } else {
                        if (options.apply) {
                            await db.collection('stores').doc(safeStoreName).set({ stats: { [monthKey]: restoredPayload } }, { merge: true });
                            summary.created++;
                            console.log(`✅ [RESTORED:CREATED] ${legacyPath}`);
                        } else {
                            summary.wouldCreate++;
                            console.log(`🟢 [DRY-RUN][WOULD-RESTORE-CREATE] ${legacyPath}`);
                        }
                    }
                } catch (restoreErr) {
                    const errMsg = restoreErr && restoreErr.message ? restoreErr.message : String(restoreErr);
                    console.error(`❌ [ERROR] ${legacyPath}: ${errMsg}`);
                    summary.errors.push({ store: safeStoreName, month: monthKey, message: errMsg });
                }
            }
            continue;
        }

        // Standard forward mode: Collect candidate month keys from stores/{storeName}.stats
        const allKeys = Object.keys(statsMap).sort();
        const validMonthKeys = [];

        for (const key of allKeys) {
            if (!MONTH_KEY_REGEX.test(key)) {
                summary.skippedInvalidMonthKeys++;
                console.warn(`⚠️ [WARN] stores/${safeStoreName}.stats has non-YYYY-MM key "${key}" — skipped.`);
                continue;
            }
            if (options.month && key !== options.month) {
                continue;
            }
            validMonthKeys.push(key);
        }

        if (validMonthKeys.length === 0) {
            if (options.verbose) {
                console.log(`[SKIP] stores/${safeStoreName} — no matching legacy months${options.month ? ` for ${options.month}` : ''}.`);
            }
            continue;
        }

        // Evaluate and optionally write each month
        for (const monthKey of validMonthKeys) {
            const rawMonthStats = statsMap[monthKey];
            if (!isPlainObject(rawMonthStats)) {
                summary.skippedInvalidPayloads++;
                console.warn(`⚠️ [WARN] stores/${safeStoreName}.stats["${monthKey}"] is not a plain object — skipped.`);
                continue;
            }

            summary.monthsChecked++;
            const safeMonthKey = normalizeFirestoreDocId(monthKey, 'month');
            const docPath = `stores/${safeStoreName}/monthlyStats/${safeMonthKey}`;

            try {
                const targetPayload = buildMonthlyStatsPayload(safeStoreName, safeMonthKey, rawMonthStats, Date.now());
                const approxBytes = Buffer.byteLength(JSON.stringify(targetPayload), 'utf8');
                if (approxBytes >= LARGE_DOC_WARN_BYTES) {
                    summary.largeDocWarnings++;
                    console.warn(`⚠️ [SIZE] ${docPath} is ${(approxBytes / 1024).toFixed(1)} KB (approaching Firestore 1 MiB limit).`);
                }

                const hasExisting = existingMonthlyDocs.has(safeMonthKey);

                if (hasExisting && options.onlyMissing) {
                    summary.skippedExistingOnlyMissing++;
                    if (options.verbose) {
                        console.log(`[SKIP:ONLY-MISSING] ${docPath} already exists.`);
                    }
                    continue;
                }

                if (hasExisting) {
                    const existingSanitized = sanitizeForFirestore(existingMonthlyDocs.get(safeMonthKey));
                    const existingComparable = stripVolatileMetadata(existingSanitized);
                    const targetComparable = stripVolatileMetadata(targetPayload);

                    if (deepEqualCanonical(existingComparable, targetComparable)) {
                        summary.skippedUnchanged++;
                        if (options.verbose) {
                            console.log(`[UNCHANGED] ${docPath}`);
                        }
                        continue;
                    }

                    const changedKeys = getTopLevelChangedKeys(existingComparable, targetComparable);
                    if (options.apply) {
                        await db
                            .collection('stores')
                            .doc(safeStoreName)
                            .collection('monthlyStats')
                            .doc(safeMonthKey)
                            .set(targetPayload);
                        summary.updated++;
                        console.log(`🔄 [UPDATED] ${docPath} (diff keys: ${changedKeys.join(', ')})`);
                    } else {
                        summary.wouldUpdate++;
                        console.log(`🟡 [DRY-RUN][WOULD-UPDATE] ${docPath} (diff keys: ${changedKeys.join(', ')})`);
                    }
                } else {
                    if (options.apply) {
                        await db
                            .collection('stores')
                            .doc(safeStoreName)
                            .collection('monthlyStats')
                            .doc(safeMonthKey)
                            .set(targetPayload);
                        summary.created++;
                        console.log(`✅ [CREATED] ${docPath}`);
                    } else {
                        summary.wouldCreate++;
                        console.log(`🟢 [DRY-RUN][WOULD-CREATE] ${docPath}`);
                    }
                }
            } catch (writeErr) {
                const errMsg = writeErr && writeErr.message ? writeErr.message : String(writeErr);
                console.error(`❌ [ERROR] ${docPath}: ${errMsg}`);
                summary.errors.push({ store: safeStoreName, month: safeMonthKey, message: errMsg });
            }
        }
    }

    const durationMs = Date.now() - startedAt;
    const totalWritten = summary.created + summary.updated;
    const totalPendingInDryRun = summary.wouldCreate + summary.wouldUpdate;

    console.log('====================================================================');
    console.log(' BACKFILL SUMMARY');
    console.log('====================================================================');
    console.log(`Mode                          : ${modeLabel}`);
    console.log(`Duration                      : ${(durationMs / 1000).toFixed(2)}s`);
    console.log(`Stores scanned                : ${summary.storesScanned}`);
    console.log(`  - with stats                : ${summary.storesWithStats}`);
    console.log(`  - without stats             : ${summary.storesWithoutStats}`);
    if (summary.storesNotFound > 0) {
        console.log(`  - not found (filter)        : ${summary.storesNotFound}`);
    }
    console.log(`Months checked                : ${summary.monthsChecked}`);
    if (summary.subcollectionOnlyMonths > 0) {
        console.log(`Subcollection-only (compacted): ${summary.subcollectionOnlyMonths}`);
    }
    if (options.apply) {
        console.log(`Documents written (total)     : ${totalWritten}`);
        console.log(`  - created                   : ${summary.created}`);
        console.log(`  - updated (drifted)         : ${summary.updated}`);
    } else {
        console.log(`Documents pending (dry-run)   : ${totalPendingInDryRun}`);
        console.log(`  - would create              : ${summary.wouldCreate}`);
        console.log(`  - would update (drifted)    : ${summary.wouldUpdate}`);
    }
    console.log(`Skipped (unchanged)           : ${summary.skippedUnchanged}`);
    if (options.onlyMissing || summary.skippedExistingOnlyMissing > 0) {
        console.log(`Skipped (exists/--only-missing): ${summary.skippedExistingOnlyMissing}`);
    }
    if (summary.skippedInvalidMonthKeys > 0) {
        console.log(`Skipped (invalid month key)   : ${summary.skippedInvalidMonthKeys}`);
    }
    if (summary.skippedInvalidPayloads > 0) {
        console.log(`Skipped (invalid payload)     : ${summary.skippedInvalidPayloads}`);
    }
    if (summary.largeDocWarnings > 0) {
        console.log(`Large document warnings       : ${summary.largeDocWarnings}`);
    }
    console.log(`Errors                        : ${summary.errors.length}`);

    if (summary.errors.length > 0) {
        console.log('--------------------------------------------------------------------');
        console.log(' ERROR DETAILS:');
        summary.errors.forEach((e, idx) => {
            console.log(`  ${idx + 1}. store=${e.store}, month=${e.month || '-'}: ${e.message}`);
        });
    }
    console.log('====================================================================');

    return summary;
};

/* ---------------- ENTRYPOINT ---------------- */

const main = async () => {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (argErr) {
        console.error(`❌ Argument error: ${argErr.message}`);
        console.error('Run with --help to see supported options.');
        process.exitCode = 1;
        return;
    }

    if (options.help) {
        printUsage();
        return;
    }

    try {
        const summary = await runBackfill(options);
        if (summary.errors.length > 0) {
            process.exitCode = 1;
        }
    } catch (fatalErr) {
        console.error(`❌ Fatal error: ${fatalErr && fatalErr.message ? fatalErr.message : fatalErr}`);
        process.exitCode = 1;
    } finally {
        if (admin.apps.length > 0) {
            await Promise.all(admin.apps.map(app => app.delete().catch(() => {})));
        }
    }
};

if (require.main === module) {
    main();
}

module.exports = {
    MONTH_KEY_REGEX,
    normalizeFirestoreDocId,
    sanitizeForFirestore,
    buildMonthlyStatsPayload,
    stripVolatileMetadata,
    stripMonthlyStatsMetadata,
    canonicalize,
    deepEqualCanonical,
    getTopLevelChangedKeys,
    parseArgs,
    runBackfill
};
