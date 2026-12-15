const Logic = require('./logic');

const isPlainObject = (val) => val !== null && typeof val === 'object' && !Array.isArray(val);

module.exports = function(socket, context, getMyStore) {
    const { io, storesData, activeUsers, db, transporter, YOUR_DOMAIN } = context;

    socket.on('get-store-settings', async (data) => {
        const targetStore = socket.store || (data && data.storeName ? String(data.storeName).toLowerCase().trim() : null);
        if (!targetStore) return;
        const store = await Logic.getStoreData(targetStore, db, storesData);
        if (store) {
            const effectiveRole = (socket.store === targetStore) ? Logic.normalizeRole(socket.role, 'customer') : 'customer';
            socket.emit('store-settings-update', Logic.sanitizeSettingsForRole(store.settings, effectiveRole));
        }
    });

    socket.on('verify-pin', async (data) => {
        if (!data) return;
        const pin = (typeof data === 'object' && data !== null) ? data.pin : data;
        let email = (typeof data === 'object' && data !== null && data.email) ? data.email : socket.store;
        let personalEmail = (typeof data === 'object' && data !== null && data.personalEmail) ? data.personalEmail : "";
        const pinType = (typeof data === 'object' && data !== null && typeof data.pinType === 'string') ? data.pinType : 'any';
        const requestId = (typeof data === 'object' && data !== null && data.requestId !== undefined) ? data.requestId : undefined;

        const emitResult = (payload) => {
            if (requestId !== undefined) {
                socket.emit('pin-verified', { ...payload, requestId });
            } else {
                socket.emit('pin-verified', payload);
            }
        };

        if (!email) return;
        email = String(email).toLowerCase().trim();
        if (!email) return;

        const clientIp = Logic.getClientIp(socket);
        const failIpStoreKey = `socket:verify-pin:fail:${clientIp}:${email}`;
        const failStoreKey = `socket:verify-pin:store-fail:${email}`;

        // ✅ Rate Limiting (προστασία brute-force χωρίς να μπλοκάρει νόμιμα logins από κοινό Wi-Fi καταστήματος)
        const ipFloodCheck = Logic.checkRateLimit(`socket:verify-pin:ip:${clientIp}`, 30, 5 * 60 * 1000);
        if (!ipFloodCheck.allowed) {
            console.warn(`⛔ [RATE LIMIT] Blocked 'verify-pin' flood from IP=${clientIp} for store=${email}`);
            return emitResult({
                success: false,
                reason: 'rate_limited',
                retryAfterSeconds: ipFloodCheck.retryAfterSeconds,
                message: `Πολλές προσπάθειες. Δοκιμάστε ξανά σε ${ipFloodCheck.retryAfterSeconds} δευτερόλεπτα.`
            });
        }

        const failCheck = Logic.checkRateLimit(failIpStoreKey, 8, 15 * 60 * 1000, { consume: false });
        if (!failCheck.allowed) {
            console.warn(`⛔ [RATE LIMIT] Blocked 'verify-pin' brute-force from IP=${clientIp} for store=${email}`);
            return emitResult({
                success: false,
                reason: 'rate_limited',
                retryAfterSeconds: failCheck.retryAfterSeconds,
                message: `Πολλές αποτυχημένες προσπάθειες PIN. Δοκιμάστε ξανά σε ${Math.ceil(failCheck.retryAfterSeconds / 60)} λεπτά.`
            });
        }

        const storeFailCheck = Logic.checkRateLimit(failStoreKey, 25, 15 * 60 * 1000, { consume: false });
        if (!storeFailCheck.allowed) {
            console.warn(`⛔ [RATE LIMIT] Blocked distributed 'verify-pin' brute-force for store=${email}`);
            return emitResult({
                success: false,
                reason: 'rate_limited',
                retryAfterSeconds: storeFailCheck.retryAfterSeconds,
                message: `Υπερβολικές αποτυχημένες προσπάθειες για αυτό το κατάστημα. Δοκιμάστε ξανά σε ${Math.ceil(storeFailCheck.retryAfterSeconds / 60)} λεπτά.`
            });
        }

        const store = await Logic.getStoreData(email, db, storesData);
        if (!store || !store.settings) {
            Logic.recordRateLimitHit(failIpStoreKey, 15 * 60 * 1000);
            Logic.recordRateLimitHit(failStoreKey, 15 * 60 * 1000);
            return emitResult({ success: false });
        }

        const pinCheck = store.settings.pin
            ? await Logic.verifyPin(pin, store.settings.pin)
            : { valid: false, needsUpgrade: false };
        const adminPinCheck = store.settings.adminPin
            ? await Logic.verifyPin(pin, store.settings.adminPin)
            : { valid: false, needsUpgrade: false };

        let isValid = false;
        let matchedType = null;
        if (pinType === 'adminPin') {
            if (store.settings.adminPin) {
                isValid = adminPinCheck.valid;
                if (isValid) matchedType = 'adminPin';
            } else {
                isValid = pinCheck.valid;
                if (isValid) matchedType = 'pin';
            }
        } else if (pinType === 'pin') {
            isValid = pinCheck.valid;
            if (isValid) matchedType = 'pin';
        } else {
            isValid = pinCheck.valid || adminPinCheck.valid;
            if (adminPinCheck.valid && !pinCheck.valid) matchedType = 'adminPin';
            else if (pinCheck.valid) matchedType = 'pin';
        }

        if (isValid) {
            // ✅ Αυτόματη & αόρατη αναβάθμιση παλαιών plaintext PINs σε scrypt hash μόλις επαληθευτούν
            let upgraded = false;
            if (pinCheck.valid && pinCheck.needsUpgrade) {
                store.settings.pin = await Logic.hashPin(pin);
                upgraded = true;
            }
            if (adminPinCheck.valid && adminPinCheck.needsUpgrade) {
                store.settings.adminPin = await Logic.hashPin(pin);
                upgraded = true;
            }
            if (upgraded) {
                console.log(`🔐 [PIN UPGRADE] Upgraded legacy plaintext PIN to scrypt hash for store=${email}`);
                await Logic.saveStoreToFirebase(email, db, storesData);
            }

            // ✅ Check Whitelist (Μόνο κατά την Είσοδο - Login)
            // Αν το socket.store δεν είναι ορισμένο, ο χρήστης βρίσκεται στη φόρμα εισόδου.
            if (!socket.store && store.settings.whitelistEnabled) {
                const list = store.settings.staffWhitelist || [];
                const pEmail = String(personalEmail).toLowerCase().trim();
                const isApproved = list.includes(pEmail);
                const usedMasterPin = adminPinCheck.valid && !pinCheck.valid;
                
                if (!isApproved && !usedMasterPin) {
                    return emitResult({ success: false, reason: 'whitelist_rejected' });
                }
            }

            Logic.resetRateLimit(failIpStoreKey);
            emitResult({ success: true, storeId: email, matchedType });
        } else {
            Logic.recordRateLimitHit(failIpStoreKey, 15 * 60 * 1000);
            Logic.recordRateLimitHit(failStoreKey, 15 * 60 * 1000);
            emitResult({ success: false });
        }
    });

    socket.on('check-pin-status', async (data) => {
        const clientIp = Logic.getClientIp(socket);
        const limit = Logic.checkRateLimit(`socket:check-pin-status:ip:${clientIp}`, 30, 10 * 60 * 1000);
        if (!limit.allowed) return;
        const targetEmail = data && data.email ? String(data.email).toLowerCase().trim() : '';
        if (!targetEmail) return;
        const store = await Logic.getStoreData(targetEmail, db, storesData);
        const hasPin = !!(store.settings.pin || store.settings.adminPin);
        socket.emit('pin-status', { hasPin: hasPin });
    });

    socket.on('set-new-pin', async (data) => {
        if (!data || typeof data !== 'object') return;
        const clientIp = Logic.getClientIp(socket);
        const limit = Logic.checkRateLimit(`socket:set-new-pin:ip:${clientIp}`, 10, 15 * 60 * 1000);
        if (!limit.allowed) {
            socket.emit('pin-error', { error: `Πολλές προσπάθειες αλλαγής PIN. Δοκιμάστε ξανά σε ${limit.retryAfterSeconds} δευτερόλεπτα.` });
            return;
        }
        const rawPin = data.pin !== undefined && data.pin !== null ? String(data.pin).trim() : '';
        const rawAdminPin = data.adminPin !== undefined && data.adminPin !== null ? String(data.adminPin).trim() : '';
        if (!rawPin) return;

        // Περίπτωση 1: Υπάρχει ενεργό store context (π.χ. Android PremiumSettingsActivity με μόνο { pin } ή Web Settings)
        if (socket.store) {
            if (!Logic.isAdminRole(socket.role)) {
                console.warn(`⛔ [AUTH] Blocked 'set-new-pin' from non-admin (${socket.username || socket.id}, role=${socket.role}) for store ${socket.store}`);
                socket.emit('pin-error', { error: "Δεν έχετε δικαίωμα αλλαγής PIN." });
                return;
            }
            const targetStore = socket.store;
            const store = await Logic.getStoreData(targetStore, db, storesData);
            if (!store) return;
            if (!store.settings) store.settings = { ...Logic.defaultSettings };
            store.settings.pin = await Logic.hashPin(rawPin);
            if (rawAdminPin) store.settings.adminPin = await Logic.hashPin(rawAdminPin);
            if (!store.settings.adminEmail) store.settings.adminEmail = targetStore;
            socket.emit('pin-success', { msg: "Ο κωδικός ορίστηκε!" });
            Logic.updateStoreClients(targetStore, io, storesData, activeUsers, db);
            return;
        }

        // Περίπτωση 2: Πρώτη εγγραφή / αρχική ρύθμιση PIN από login screen (χωρίς socket.store)
        const targetEmail = data.email ? String(data.email).toLowerCase().trim() : '';
        if (!targetEmail) return;

        const store = await Logic.getStoreData(targetEmail, db, storesData);
        if (!store) return;
        if (!store.settings) store.settings = { ...Logic.defaultSettings };

        // ✅ Ασφάλεια: Χωρίς ενεργό admin session επιτρέπεται ΜΟΝΟ αν δεν έχει οριστεί ήδη PIN στο κατάστημα
        if (store.settings.pin || store.settings.adminPin) {
            console.warn(`⛔ [AUTH] Blocked unauthenticated 'set-new-pin' overwrite attempt for existing store ${targetEmail} from ${socket.id}`);
            socket.emit('pin-error', { error: "Το κατάστημα έχει ήδη ορισμένο PIN. Χρησιμοποιήστε επαναφορά μέσω email." });
            return;
        }

        store.settings.pin = await Logic.hashPin(rawPin);
        if (rawAdminPin) store.settings.adminPin = await Logic.hashPin(rawAdminPin); // ✅ Save hashed Admin PIN during registration
        store.settings.adminEmail = targetEmail;
        socket.emit('pin-success', { msg: "Ο κωδικός ορίστηκε!" });
        Logic.updateStoreClients(targetEmail, io, storesData, activeUsers, db);
    });
    
    socket.on('forgot-pin', async (data) => {
        const rawEmail = (data && data.email) || socket.store || '';
        const email = String(rawEmail).toLowerCase().trim();
        const clientIp = Logic.getClientIp(socket);

        const ipLimit = Logic.checkRateLimit(`socket:forgot-pin:ip:${clientIp}`, 10, 15 * 60 * 1000);
        if (!ipLimit.allowed) {
            socket.emit('forgot-pin-response', {
                success: false,
                reason: 'rate_limited',
                retryAfterSeconds: ipLimit.retryAfterSeconds,
                message: `Πολλά αιτήματα επαναφοράς PIN. Παρακαλώ δοκιμάστε ξανά σε ${Math.ceil(ipLimit.retryAfterSeconds / 60)} λεπτά.`
            });
            return;
        }
        if (email) {
            const emailLimit = Logic.checkRateLimit(`socket:forgot-pin:email:${email}`, 3, 15 * 60 * 1000);
            if (!emailLimit.allowed) {
                socket.emit('forgot-pin-response', {
                    success: false,
                    reason: 'rate_limited',
                    retryAfterSeconds: emailLimit.retryAfterSeconds,
                    message: `Έχει ήδη σταλεί πρόσφατα email επαναφοράς PIN. Δοκιμάστε ξανά σε ${Math.ceil(emailLimit.retryAfterSeconds / 60)} λεπτά.`
                });
                return;
            }
        }
        
        if (!transporter.options.auth.user || !transporter.options.auth.pass || transporter.options.auth.pass.includes('xxxx')) {
            socket.emit('forgot-pin-response', { success: false, message: "Σφάλμα συστήματος (Email Config)." });
            return;
        }

        if (email) {
            const store = await Logic.getStoreData(email, db, storesData);
            const hasSub = store.settings.plan === 'premium' || store.settings.plan === 'custom';

            if (!hasSub) {
                socket.emit('forgot-pin-response', { success: false, message: "Δεν βρέθηκε ενεργή συνδρομή για αυτό το email." });
                return;
            }

            const tokenObj = Logic.createPinResetToken(store, 'pin');
            await Logic.saveStoreToFirebase(email, db, storesData);

            const link = `${YOUR_DOMAIN}/reset-pin?email=${encodeURIComponent(email)}&token=${encodeURIComponent(tokenObj.token)}`;
            const mailOptions = {
                from: 'BellGo System',
                to: email,
                subject: '🔑 Επαναφορά PIN',
                text: `Πατήστε εδώ για να ορίσετε νέο PIN (ο σύνδεσμος ισχύει για 20 λεπτά και για μία μόνο χρήση): ${link}`
            };
            transporter.sendMail(mailOptions, (err, info) => {
                if (err) {
                    socket.emit('forgot-pin-response', { success: false, message: "Απέτυχε η αποστολή email." });
                } else {
                    socket.emit('forgot-pin-response', { success: true, message: "Το email εστάλη! Ελέγξτε τα εισερχόμενά σας." });
                }
            });
        }
    });
    
    socket.on('forgot-admin-pin', async (data) => {
        const rawEmail = (data && data.email) || socket.store || '';
        const email = String(rawEmail).toLowerCase().trim();
        const clientIp = Logic.getClientIp(socket);

        const ipLimit = Logic.checkRateLimit(`socket:forgot-admin-pin:ip:${clientIp}`, 10, 15 * 60 * 1000);
        if (!ipLimit.allowed) {
            socket.emit('forgot-pin-response', {
                success: false,
                reason: 'rate_limited',
                retryAfterSeconds: ipLimit.retryAfterSeconds,
                message: `Πολλά αιτήματα επαναφοράς Admin PIN. Παρακαλώ δοκιμάστε ξανά σε ${Math.ceil(ipLimit.retryAfterSeconds / 60)} λεπτά.`
            });
            return;
        }
        if (email) {
            const emailLimit = Logic.checkRateLimit(`socket:forgot-admin-pin:email:${email}`, 3, 15 * 60 * 1000);
            if (!emailLimit.allowed) {
                socket.emit('forgot-pin-response', {
                    success: false,
                    reason: 'rate_limited',
                    retryAfterSeconds: emailLimit.retryAfterSeconds,
                    message: `Έχει ήδη σταλεί πρόσφατα email επαναφοράς Admin PIN. Δοκιμάστε ξανά σε ${Math.ceil(emailLimit.retryAfterSeconds / 60)} λεπτά.`
                });
                return;
            }
        }

        if (!transporter.options.auth.user || !transporter.options.auth.pass || transporter.options.auth.pass.includes('xxxx')) {
            socket.emit('forgot-pin-response', { success: false, message: "Σφάλμα συστήματος (Email Config)." });
            return;
        }
        if (email) {
            const store = await Logic.getStoreData(email, db, storesData);
            const tokenObj = Logic.createPinResetToken(store, 'adminPin');
            await Logic.saveStoreToFirebase(email, db, storesData);

            const link = `${YOUR_DOMAIN}/reset-admin-pin?email=${encodeURIComponent(email)}&token=${encodeURIComponent(tokenObj.token)}`;
            const mailOptions = {
                from: 'BellGo System',
                to: email,
                subject: '🛡️ Επαναφορά Admin PIN',
                text: `Πατήστε εδώ για να ορίσετε νέο Κωδικό Διαχειριστή (ο σύνδεσμος ισχύει για 20 λεπτά και για μία μόνο χρήση): ${link}`
            };
            transporter.sendMail(mailOptions, (err, info) => {
                if (err) {
                    socket.emit('forgot-pin-response', { success: false, message: "Απέτυχε η αποστολή email." });
                } else {
                    socket.emit('forgot-pin-response', { success: true, message: "Το email εστάλη! Ελέγξτε τα εισερχόμενά σας." });
                }
            });
        }
    });

    socket.on('toggle-status', (data) => {
        const store = getMyStore();
        if (!store || !data) return;
        if (!Logic.isAdminRole(socket.role)) {
            console.warn(`⛔ [AUTH] Blocked 'toggle-status' from non-admin (${socket.username || socket.id}, role=${socket.role})`);
            return;
        }
        if (data.type === 'customer') store.settings.statusCustomer = data.isOpen;
        if (data.type === 'staff') store.settings.statusStaff = data.isOpen;
        Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
    });

    socket.on('save-store-name', (newName) => {
        const store = getMyStore();
        if (!store) return;
        if (!Logic.isAdminRole(socket.role)) {
            console.warn(`⛔ [AUTH] Blocked 'save-store-name' from non-admin (${socket.username || socket.id}, role=${socket.role})`);
            return;
        }
        if (typeof newName === 'string' && newName.trim()) {
            store.settings.name = newName.trim();
            Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
        }
    });

    socket.on('save-store-settings', async (data) => {
        const store = getMyStore();
        if (!store || !isPlainObject(data)) return;
        if (!Logic.isAdminRole(socket.role)) {
            console.warn(`⛔ [AUTH] Blocked 'save-store-settings' from non-admin (${socket.username || socket.id}, role=${socket.role}) for store ${socket.store}`);
            return;
        }
        if (!store.settings) store.settings = { ...Logic.defaultSettings };

        if (typeof data.resetTime === 'string' && data.resetTime.trim() !== '') store.settings.resetTime = data.resetTime;
        if (typeof data.stripeConnectId === 'string' && data.stripeConnectId.trim() !== '') store.settings.stripeConnectId = data.stripeConnectId.trim();
        if (isPlainObject(data.schedule)) store.settings.schedule = { ...(isPlainObject(store.settings.schedule) ? store.settings.schedule : {}), ...data.schedule };
        if (data.hours !== undefined) store.settings.hours = data.hours;
        if (data.coverPrice !== undefined) store.settings.coverPrice = data.coverPrice;
        if (data.googleMapsUrl !== undefined) store.settings.googleMapsUrl = data.googleMapsUrl;
        if (data.autoPrint !== undefined) store.settings.autoPrint = data.autoPrint;
        if (data.printerEnabled !== undefined) store.settings.printerEnabled = data.printerEnabled;
        if (data.autoClosePrint !== undefined) store.settings.autoClosePrint = data.autoClosePrint;
        if (data.visibility !== undefined) store.settings.visibility = data.visibility;
        if (data.staffCharge !== undefined) store.settings.staffCharge = data.staffCharge;
        if (data.reservationsEnabled !== undefined) store.settings.reservationsEnabled = data.reservationsEnabled;
        if (data.totalTables !== undefined) store.settings.totalTables = data.totalTables;
        if (isPlainObject(data.einvoicing)) store.settings.einvoicing = { ...(isPlainObject(store.settings.einvoicing) ? store.settings.einvoicing : {}), ...data.einvoicing };
        if (isPlainObject(data.pos)) store.settings.pos = { ...(isPlainObject(store.settings.pos) ? store.settings.pos : {}), ...data.pos };
        if (data.softPos !== undefined) {
            store.settings.softPos = isPlainObject(data.softPos)
                ? { ...(isPlainObject(store.settings.softPos) ? store.settings.softPos : {}), ...data.softPos }
                : data.softPos;
        }
        if (data.posMode !== undefined) store.settings.posMode = data.posMode;
        if (Array.isArray(data.cashRegButtons)) store.settings.cashRegButtons = data.cashRegButtons;
        if (data.customExtraPresets !== undefined) store.settings.customExtraPresets = data.customExtraPresets;
        if (isPlainObject(data.reward)) store.settings.reward = { ...(isPlainObject(store.settings.reward) ? store.settings.reward : {}), ...data.reward };
        if (isPlainObject(data.features)) {
            const existingFeatures = isPlainObject(store.settings.features) ? store.settings.features : {};
            const mergedFeatures = { ...existingFeatures, ...data.features };
            if (isPlainObject(existingFeatures.softPosConfig) && isPlainObject(data.features.softPosConfig)) {
                mergedFeatures.softPosConfig = { ...existingFeatures.softPosConfig, ...data.features.softPosConfig };
            }
            if (isPlainObject(existingFeatures.posConfig) && isPlainObject(data.features.posConfig)) {
                mergedFeatures.posConfig = { ...existingFeatures.posConfig, ...data.features.posConfig };
            }
            store.settings.features = mergedFeatures;
        }
        if (data.adminPin !== undefined && data.adminPin !== null && String(data.adminPin).trim() !== '') {
            store.settings.adminPin = await Logic.hashPin(String(data.adminPin).trim());
        }
        if (data.pin !== undefined && data.pin !== null && String(data.pin).trim() !== '') {
            store.settings.pin = await Logic.hashPin(String(data.pin).trim());
        }
        if (Array.isArray(data.staffWhitelist)) store.settings.staffWhitelist = data.staffWhitelist;
        if (data.whitelistEnabled !== undefined) store.settings.whitelistEnabled = data.whitelistEnabled;
        if (data.warnOnBackground !== undefined) store.settings.warnOnBackground = data.warnOnBackground;
        if (data.fakeLockEnabled !== undefined) store.settings.fakeLockEnabled = data.fakeLockEnabled;
        if (isPlainObject(data.shiftHygiene)) {
            const currentHygiene = Logic.normalizeShiftHygieneSettings(store.settings.shiftHygiene);
            store.settings.shiftHygiene = Logic.normalizeShiftHygieneSettings({
                ...currentHygiene,
                ...data.shiftHygiene
            });
        }
        if (isPlainObject(data.cardPayments)) {
            const currentCardPayments = Logic.normalizeCardPaymentsSettings(store.settings.cardPayments);
            store.settings.cardPayments = Logic.normalizeCardPaymentsSettings({
                ...currentCardPayments,
                ...data.cardPayments
            });
        }
        Logic.updateStoreClients(socket.store, io, storesData, activeUsers, db);
    });
};