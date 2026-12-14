/* -----------------------------------------------------------
   BELLGO KEEPALIVE MODULE
   Prevents screen sleep, accidental exits, and browser throttling.
----------------------------------------------------------- */

const KeepAlive = {
    // 1. WAKE LOCK: Κρατάει την οθόνη ανοιχτή (Screen Always On)
    enableWakeLock: async () => {
        try {
            if ('wakeLock' in navigator) {
                let wakeLock = null;
                const requestLock = async () => {
                    try {
                        wakeLock = await navigator.wakeLock.request('screen');
                        console.log('💡 Screen Wake Lock active');
                        wakeLock.addEventListener('release', () => {
                            console.log('💡 Wake Lock released');
                            wakeLock = null;
                        });
                    } catch (err) {
                        console.log(`❌ Wake Lock error: ${err.name}, ${err.message}`);
                    }
                };
                // Ζητάμε το lock σε κάθε visibility change (αν ο χρήστης βγει και ξαναμπεί)
                document.addEventListener('visibilitychange', async () => {
                    if (document.visibilityState === 'visible') {
                        await requestLock();
                    }
                });
                // ✅ AGGRESSIVE RETRY: Ελέγχουμε κάθε 5 δευτερόλεπτα αν χάθηκε το Lock
                setInterval(async () => {
                    if (!wakeLock && document.visibilityState === 'visible') {
                        console.log("🔄 Re-applying Wake Lock...");
                        await requestLock();
                    }
                }, 5000);

                // Ζητάμε το lock με το που πατήσει ο χρήστης οτιδήποτε (User Gesture)
                document.addEventListener('click', requestLock, { once: true });
            }
        } catch (e) { console.log("WakeLock logic error", e); }
    },

    // 2. BACK BUTTON TRAP: Ακυρώνει το κουμπί 'Πίσω'
    preventBackExit: () => {
        // ✅ FIX: Χρήση Hash (#) για 100% ασφαλή παγίδευση χωρίς να κάνει reload ο browser (που προκαλεί τη λευκή/splash οθόνη)
        if (window.location.hash !== '#locked') {
            window.history.pushState(null, null, window.location.href.split('#')[0] + '#locked');
        }
        window.addEventListener('popstate', function (event) {
            window.history.pushState(null, null, window.location.href.split('#')[0] + '#locked');
            
            // --- Custom App Back Navigation ---
            if (window.App) {
                // 1. Δυναμικά Modals (π.χ. μηνύματα επιτυχίας/σφάλματος χωρίς ID)
                const dynamicModals = document.querySelectorAll('.modal-overlay:not([id])');
                for (let i = dynamicModals.length - 1; i >= 0; i--) {
                    const modal = dynamicModals[i];
                    if (modal.style.display !== 'none') {
                        modal.remove();
                        return;
                    }
                }

                // 2. Συγκεκριμένα Overlays / Modals (από το πιο "μπροστινό" στο πιο "πίσω")
                const overlays = [
                    'dndBotOverlay', 'botOverlay', 'startScreen', 'pinUnlockModal', 'fakeLockOverlay',
                    'productInfoModal', 'readyPickupModal', 'detailsOverlay', 'paymentOverlay',
                    'bookingModal', 'myReservationsModal', 'myBillModal',
                    'qrOverlay', 'qrModal', 'pinChangeModal', 'saveModeModal', 
                    'bulkPasteModal', 'extrasModal', 'managePresetsModal', 'whitelistModal',
                    'reservationsModal', 'cashRegisterModal', 'einvoicingModal', 
                    'qrPaymentModal', 'pasoCheckoutModal', 'deliveryAssignModal', 'scheduleModal', 
                    'walletModal', 'statsModal', 'settingsModal', 'choiceModal', 'tableChoiceModal'
                ];
                
                for (let id of overlays) {
                    const el = document.getElementById(id);
                    if (el && el.style.display !== 'none' && el.style.display !== '') {
                        // Ειδική διαχείριση για τα Στατιστικά (ώστε να πηγαίνει πίσω μήνα-μήνα)
                        if (id === 'statsModal') {
                            const btnBack = document.getElementById('btnStatsBack');
                            if (btnBack && btnBack.style.display !== 'none') {
                                btnBack.click();
                                return;
                            }
                        }
                        // Ειδική διαχείριση για Choice Modals πελατών
                        if (id === 'choiceModal') {
                            const btnClose = document.getElementById('btnCloseChoiceModal');
                            if (btnClose && btnClose.style.display !== 'none') {
                                btnClose.click();
                                return;
                            }
                            return; // Μην το κλείσεις αν δεν υπάρχει κουμπί ακύρωσης (π.χ. 1η είσοδος)
                        }
                        // Εξαιρέσεις (Αυτά δεν πρέπει να κλείνουν τυχαία με το πίσω)
                        if (id === 'fakeLockOverlay' || id === 'startScreen' || id === 'tableChoiceModal') return;
                        
                        el.style.display = 'none';
                        return; 
                    }
                }
                
                // 3. Κλείσιμο του πιο πάνω Παραθύρου Παραγγελίας (αν υπάρχουν ανοιχτά)
                const orderWindows = Array.from(document.querySelectorAll('.order-window')).filter(w => w.style.display === 'flex');
                if (orderWindows.length > 0) {
                    let topWin = orderWindows[0];
                    let maxZ = parseInt(window.getComputedStyle(topWin).zIndex) || 0;
                    for (let i = 1; i < orderWindows.length; i++) {
                        let z = parseInt(window.getComputedStyle(orderWindows[i]).zIndex) || 0;
                        if (z > maxZ) { maxZ = z; topWin = orderWindows[i]; }
                    }
                    if (topWin) {
                        topWin.style.display = 'none';
                        return;
                    }
                }

                // 4. Επιστροφή στις κατηγορίες (Κατάλογος) αν είμαστε μέσα σε Προϊόντα
                if (window.App && window.App.currentCategoryIndex !== null) {
                    window.App.currentCategoryIndex = null;
                    if (typeof window.App.renderMenu === 'function') window.App.renderMenu();
                    return;
                }
                
                // 5. Κλείσιμο Sidebar (Ταμείο)
                const sb = document.getElementById('orderSidebar');
                if (sb && (sb.style.left === '0px' || sb.style.left === '0%')) {
                    if (typeof window.App.toggleOrderSidebar === 'function') window.App.toggleOrderSidebar();
                    return;
                }

                // 6. Κλείσιμο Επεξεργασίας Μενού (Menu Editor)
                const menuPanel = document.getElementById('menuFullPanel');
                if (menuPanel && (menuPanel.style.display === 'flex' || menuPanel.style.display === 'block')) {
                    if (window.AdminUI && window.AdminUI.toggleMenuMode) {
                        window.AdminUI.toggleMenuMode();
                    } else if (window.App && window.App.toggleMenuMode) {
                        window.App.toggleMenuMode();
                    } else {
                        menuPanel.style.display = 'none';
                    }
                    return;
                }
            }
        });
    },

    // 3. CONFIRM CLOSE: Ρωτάει πριν κλείσει το Tab
    preventTabClose: () => {
        window.addEventListener('beforeunload', function (e) {
            if (window.allowSoftPosExit) return; // ✅ NEW: Bypasses prompt when opening SoftPOS
            const lang = document.documentElement.lang || 'el';
            const msg = lang === 'en' ? 'Are you sure you want to close the application?' : 'Είστε σίγουροι ότι θέλετε να κλείσετε την εφαρμογή;';
            e.preventDefault();
            e.returnValue = msg;
            return msg;
        });
    },

    // 4. BACKGROUND WARNING: Προειδοποιεί αν κλειδώσουν την οθόνη ή βγουν από το app
    warnOnBackground: () => {

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                // ✅ FRESH CHECK: Διαβάζουμε ΠΑΝΤΑ ζωντανά την τοπική μνήμη
                const keepAliveState = localStorage.getItem('bellgo_keepalive');
                console.log("🕵️‍♂️ [KeepAlive] App hidden! keepAliveState =", keepAliveState);
                
                // ✅ FIX: Αν ο διακόπτης είναι κλειστός ('false') Ή δεν έχει φορτώσει ακόμα (null), ΔΕΝ χτυπάμε
                if (keepAliveState === 'false' || keepAliveState === null) {
                    console.log("🕵️‍♂️ [KeepAlive] 🛑 Aborting alarm (Switch is OFF or Loading)");
                    return;
                }

                // ✅ Phase 4 (Shift Hygiene): Αν ο χρήστης είναι Εκτός Βάρδιας, ΔΕΝ βαράει προειδοποίηση background
                if (localStorage.getItem('bellgo_duty_status') === 'off_duty') {
                    console.log("🌙 [KeepAlive] User is off_duty — skipping background warning.");
                    return;
                }

                // Έλεγχος αν ο χρήστης έχει ήδη ανοιχτό το Fake Lock
                const fakeLock = document.getElementById('fakeLockOverlay');
                if (fakeLock && fakeLock.style.display === 'flex') {
                    return; // Είναι ήδη στο Fake Lock, άρα έκανε το σωστό! Δεν τον ενοχλούμε.
                }

                // ✅ Ήχος προειδοποίησης (Σαν κλήση) — χωρίς να παρεμβαίνει σε πραγματικό alarm ή στο 12s throttle του AudioEngine
                const hasActiveRealAlarm = Boolean(
                    window.AudioEngine &&
                    window.AudioEngine.isRinging &&
                    !window.AudioEngine._isKeepAliveWarning
                );
                if (window.AudioEngine && window.AudioEngine.triggerAlarm) {
                    const isActivelyRinging = typeof window.AudioEngine.isActivelyRinging === 'function'
                        ? window.AudioEngine.isActivelyRinging()
                        : Boolean(window.AudioEngine.isRinging && (
                            (window.AudioEngine.alarmPlayer && !window.AudioEngine.alarmPlayer.paused && !window.AudioEngine.alarmPlayer.ended) ||
                            window.AudioEngine.synthInterval
                        ));
                    if (!isActivelyRinging) {
                        window.AudioEngine.isRinging = false; // ✅ Safe recovery only if stuck/stopped
                        window.AudioEngine.triggerAlarm(null, { isWarning: true });
                    }
                } else {
                    new Audio('/alert.mp3').play().catch(e => console.log("Fallback audio error", e));
                }
                
                const lang = document.documentElement.lang || 'el';
                const wrongLockTxt = lang === 'en' ? "🔔 WRONG LOCK" : "🔔 ΛΑΘΟΣ ΚΛΕΙΔΩΜΑ";
                const stopSoundTxt = lang === 'en' ? "🔔 STOP SOUND (WRONG LOCK)" : "🔔 ΣΤΑΜΑΤΗΣΤΕ ΤΟΝ ΗΧΟ (ΛΑΘΟΣ ΚΛΕΙΔΩΜΑ)";

                // Εμφάνιση του κουμπιού αποδοχής (ΜΟΝΟ αν δεν υπάρχει ήδη ενεργό πραγματικό alarm)
                const staffBell = document.getElementById('staffBellBtn');
                const driverBell = document.getElementById('driverBellBtn');
                const adminBell = document.getElementById('adminBellBtn');
                
                if (!hasActiveRealAlarm) {
                    if (staffBell) { 
                        staffBell.style.display = 'flex'; 
                        staffBell.innerText = wrongLockTxt; 
                        staffBell.classList.add('ringing'); 
                    } else if (driverBell) { 
                        driverBell.style.display = 'flex'; 
                        driverBell.innerText = wrongLockTxt; 
                        driverBell.classList.add('ringing'); 
                    } else if (adminBell) {
                        adminBell.style.display = 'flex'; 
                        adminBell.innerText = wrongLockTxt; 
                        adminBell.classList.add('ringing'); 
                    } else {
                        let warnBtn = document.getElementById('warningStopBtn');
                        if (!warnBtn) {
                            warnBtn = document.createElement('button');
                            warnBtn.id = 'warningStopBtn';
                            warnBtn.innerHTML = stopSoundTxt;
                            warnBtn.style.cssText = "position:fixed; top:20px; left:50%; transform:translateX(-50%); background:#EF4444; color:white; border:none; padding:15px 30px; border-radius:30px; font-weight:bold; font-size:14px; z-index:40000; box-shadow:0 10px 30px rgba(239,68,68,0.5); cursor:pointer; animation:pulse 1s infinite alternate;";
                            warnBtn.onclick = () => { if (window.AudioEngine) window.AudioEngine.stopAlarm(); warnBtn.style.display = 'none'; };
                            document.body.appendChild(warnBtn);
                        }
                        warnBtn.innerHTML = stopSoundTxt;
                        warnBtn.style.display = 'block';
                    }
                }

                // Αν ΔΕΝ έχει Fake Lock και βγει / κλειδώσει την οθόνη
                if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && !window.Capacitor) {
                    try {
                        if (navigator.serviceWorker && navigator.serviceWorker.ready) {
                            const lang = document.documentElement.lang || 'el';
                            const warningTitle = lang === 'en' ? "⚠️ WARNING (BellGo)" : "⚠️ ΠΡΟΣΟΧΗ (BellGo)";
                            const warningBody = lang === 'en' ? "Don't lock/hide the app! Use the 🌙 'Black Screen' to not miss orders." : "Μην κλειδώνεις/κρύβεις την εφαρμογή! Πάτα τη 🌙 'Μαύρη Οθόνη' για να μην χάνεις παραγγελίες.";
                            
                            navigator.serviceWorker.ready.then(reg => {
                                reg.showNotification(warningTitle, {
                                    body: warningBody,
                                    icon: "/admin.png",
                                    tag: "lock-warning",
                                    vibrate: [200, 100, 200],
                                    sound: "/alert.mp3", // ✅ Προσθήκη Ήχου στην ειδοποίηση
                                    requireInteraction: true
                                });
                            });
                        }
                    } catch(e) {
                        console.log("Warning notification failed", e);
                    }
                }
            }
        });
    },

    init: () => {
        if (window._keepAliveInitialized) return;
        window._keepAliveInitialized = true;

        console.log("🛡️ Initializing KeepAlive Shields...");
        KeepAlive.enableWakeLock();
        KeepAlive.preventBackExit();
        KeepAlive.preventTabClose();
        KeepAlive.warnOnBackground();

        // ✅ GLOBAL INTERCEPTOR: Διασφαλίζει ότι το KeepAlive λαμβάνει τις ρυθμίσεις
        // Ακόμα και αν η σελίδα του Σερβιτόρου έχει παλιό κώδικα (inline scripts)!
        const syncKeepAliveSettings = () => {
            if (window.socket && !window._keepAliveSyncDone) {
                window._keepAliveSyncDone = true;
                window.socket.on('store-settings-update', (settings) => {
                    window._keepAliveSettingsArrived = true;
                    if (!settings) return;
                    
                    let warnVal = settings.warnOnBackground;
                    if (warnVal === undefined && settings.features && settings.features.warnOnBackground !== undefined) {
                        warnVal = settings.features.warnOnBackground;
                    }
                    
                    if (warnVal !== undefined) {
                        const isWarnEnabled = warnVal === true;
                        localStorage.setItem('bellgo_keepalive', isWarnEnabled ? 'true' : 'false');
                        console.log("🕵️‍♂️ [KeepAlive Global] Synced from Server:", isWarnEnabled);
                    } else {
                        const saved = localStorage.getItem('bellgo_keepalive');
                        if (saved === null) {
                            localStorage.setItem('bellgo_keepalive', 'true');
                        }
                    }
                });

                const fetchGlobal = () => {
                    if (window._keepAliveSettingsArrived) return;
                    if (window.socket && window.socket.connected) {
                        const userData = JSON.parse(localStorage.getItem('bellgo_session') || '{}');
                        if (userData.store) window.socket.emit('get-store-settings', { storeName: userData.store });
                    }
                    setTimeout(fetchGlobal, 2000);
                };
                fetchGlobal();
            }
        };
        
        syncKeepAliveSettings();
        const checkSocketInt = setInterval(() => { 
            if (window.socket) { syncKeepAliveSettings(); clearInterval(checkSocketInt); } 
        }, 500);
    },
};

// --- BELLGO BOT (Interactive Setup) ---
const BellGoBot = {
    currentStep: 0,
    
    start: () => {
        BellGoBot.currentStep = 0;
        BellGoBot.showOverlay();
        BellGoBot.nextStep();
    },

    showOverlay: () => {
        if(document.getElementById('botOverlay')) return;
        const div = document.createElement('div');
        div.id = 'botOverlay';
        div.style.cssText = "position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.95); z-index:20000; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:20px; text-align:center; font-family:sans-serif;";
        document.body.appendChild(div);
    },

    nextStep: () => {
        BellGoBot.currentStep++;
        const box = document.getElementById('botOverlay');
        if(!box) return;
        box.innerHTML = ''; // Clear

        if(BellGoBot.currentStep === 1) {
            // Step 1: Intro & Permissions (Audio/WakeLock)
            box.innerHTML = `
                <div style="font-size:60px; margin-bottom:20px;">🤖</div>
                <h2 style="color:#FFD700; margin:0 0 10px 0;">Γεια! Είμαι ο BellGo Bot.</h2>
                <p style="color:#ccc; margin-bottom:30px; font-size:14px;">Θα σε βοηθήσω να "θωρακίσεις" την εφαρμογή για να μη χάνεις παραγγελίες!</p>
                <button onclick="BellGoBot.activateShields()" style="background:#00E676; color:black; padding:15px 30px; border:none; border-radius:30px; font-weight:bold; font-size:16px; cursor:pointer; box-shadow:0 4px 15px rgba(0,230,118,0.4);">ΕΝΕΡΓΟΠΟΙΗΣΗ ΠΡΟΣΤΑΣΙΑΣ 🛡️</button>
            `;
        } else if(BellGoBot.currentStep === 2) {
            // Step 2: Pinning Instructions
            const isIos = /iphone|ipad|ipod/.test(navigator.userAgent.toLowerCase());
            let instructions = "";
            let title = "";
            
            if(isIos) {
                title = "🍎 Guided Access (iPhone)";
                instructions = `
                    <ol style="text-align:left; color:#6b7280; line-height:1.6; font-size:14px; padding-left:20px;">
                        <li>Πήγαινε <b>Settings > Accessibility > Guided Access</b> και ενεργοποίησέ το.</li>
                        <li>Γύρνα εδώ και πάτα <b>3 φορές</b> γρήγορα το πλαϊνό κουμπί (Power).</li>
                        <li>Πάτα <b>Start</b> (πάνω δεξιά).</li>
                    </ol>`;
            } else {
                title = "🤖 App Pinning (Android)";
                instructions = `
                    <ol style="text-align:left; color:#6b7280; line-height:1.6; font-size:14px; padding-left:20px;">
                        <li>Πήγαινε <b>Ρυθμίσεις > Ασφάλεια > Καρφίτσωμα (App Pinning)</b> και ενεργοποίησέ το.</li>
                        <li>Άνοιξε τις <b>Πρόσφατες Εφαρμογές</b> (Τετράγωνο ή Swipe Up).</li>
                        <li>Πάτα το εικονίδιο της εφαρμογής (πάνω μέρος) και επίλεξε <b>Καρφίτσωμα (Pin)</b>.</li>
                    </ol>`;
            }

            const innerBox = document.createElement('div');
            innerBox.style.cssText = "background:#ffffff; color:#1f2937; border-radius:20px; padding:25px; max-width:360px; width:100%; box-shadow:0 10px 30px rgba(0,0,0,0.3); text-align:center;";
            innerBox.innerHTML = `
                <div style="font-size:50px; margin-bottom:10px;">🔒</div>
                <h2 style="color:#10B981; margin:0 0 10px 0;">Κλείδωμα Εφαρμογής</h2>
                <p style="color:#1f2937; font-size:14px;">Για να μην κλείνει κατά λάθος, πρέπει να την "καρφιτσώσεις":</p>
                <div style="background:#f9fafb; padding:15px; border-radius:15px; margin-bottom:20px; border:1px solid #e5e7eb; text-align:left;">
                    <h4 style="color:#2196F3; margin:0 0 10px 0;">${title}</h4>
                    ${instructions}
                </div>
                <button onclick="BellGoBot.finish()" style="background:#2196F3; color:white; padding:12px 30px; border:none; border-radius:30px; font-weight:bold; font-size:16px; cursor:pointer;">ΤΟ ΕΚΑΝΑ ✅</button>
                <button onclick="BellGoBot.finish()" style="background:none; border:none; color:#6b7280; margin-top:15px; cursor:pointer; font-size:12px; font-weight:bold;">Κλείσιμο</button>
            `;
            box.appendChild(innerBox);
        }
    },

    activateShields: () => {
        // 1. Trigger KeepAlive (Audio & WakeLock)
        if(typeof KeepAlive !== 'undefined') {
            KeepAlive.init();
        }
        // 2. Request Notification Permission if needed
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            Notification.requestPermission().then(() => {
                BellGoBot.nextStep();
            });
        } else {
            BellGoBot.nextStep();
        }
    },

    finish: () => {
        const box = document.getElementById('botOverlay');
        if(box) box.remove();
    }
};

// ✅ BELLGO BOT: Οδηγός για "Override Do Not Disturb" (Android)
const DNDBot = {
    init: () => {
        // Τρέχει μόνο σε Android και αν δεν έχει ξαναγίνει
        if(localStorage.getItem('bellgo_dnd_setup') === 'true') return;
        if(!/android/i.test(navigator.userAgent)) return;
        
        setTimeout(DNDBot.showIntro, 1500); // Μικρή καθυστέρηση
    },
    showIntro: () => {
        if(document.getElementById('dndBotOverlay')) return;
        const div = document.createElement('div');
        div.id = 'dndBotOverlay';
        div.style.cssText = "position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.4); backdrop-filter:blur(8px); z-index:20000; display:flex; align-items:center; justify-content:center; padding:20px;";
        div.innerHTML = `
            <div class="bot-box" style="background:#ffffff; color:#1f2937; border-radius:20px; padding:30px; box-shadow:0 10px 30px rgba(0,0,0,0.1); width:100%; max-width:350px; text-align:center;">
                <div class="bot-icon">🤖</div>
                <div class="bot-title" style="color:#10B981; font-size:22px; font-weight:bold; margin-bottom:10px;">BellGo Bot</div>
                <div class="bot-text" style="color:#6b7280; margin-bottom:20px; font-size:14px;">
                    Γεια! Είμαι ο βοηθός σου.<br><br>
                    Για να μη χάνεις παραγγελίες, πρέπει να ρυθμίσουμε το κινητό να χτυπάει <b>ΔΥΝΑΤΑ</b> ακόμα και στο <b>ΑΘΟΡΥΒΟ</b>.
                </div>
                <button class="bot-btn" style="background:#10B981; color:white; border:none; padding:12px 20px; border-radius:30px; font-weight:bold; width:100%; margin-bottom:10px; cursor:pointer;" onclick="DNDBot.step1()">Ξεκίνα Ρύθμιση 🚀</button>
                <button class="bot-skip" style="background:none; border:none; color:#6b7280; cursor:pointer; font-size:14px; text-decoration:underline;" onclick="DNDBot.skip()">Όχι τώρα</button>
            </div>
        `;
        document.body.appendChild(div);
    },
    step1: () => {
        Notification.requestPermission().then(perm => {
            if(perm === 'granted') { DNDBot.step2(); } 
            else { alert("⚠️ Πρέπει να πατήσεις 'Allow' / 'Επιτρέπεται' για να λειτουργήσει!"); }
        });
    },
    step2: () => {
        const box = document.querySelector('#dndBotOverlay > div');
        box.innerHTML = `
            <div class="bot-icon">📢</div>
            <div class="bot-title" style="color:#2196F3; font-size:22px; font-weight:bold; margin-bottom:10px;">Δημιουργία Καναλιού</div>
            <div class="bot-text" style="color:#6b7280; margin-bottom:20px; font-size:14px;">Θα στείλω τώρα μια δοκιμαστική ειδοποίηση για να εμφανιστεί η ρύθμιση στο κινητό σου.</div>
            <button class="bot-btn" style="background:#2196F3; color:white; border:none; padding:12px 20px; border-radius:30px; font-weight:bold; width:100%; cursor:pointer;" onclick="DNDBot.step3()">Στείλε Δοκιμή 🔔</button>
        `;
    },
    step3: () => {
        const userData = JSON.parse(localStorage.getItem('bellgo_session') || '{}');
        if(window.socket) window.socket.emit('trigger-alarm', { target: userData.name || 'User', source: 'BellGo Setup' });
        const box = document.querySelector('#dndBotOverlay > div');
        box.innerHTML = `
            <div class="bot-icon">⚙️</div>
            <div class="bot-title" style="color:#10B981; font-size:22px; font-weight:bold; margin-bottom:10px;">Τελικό Βήμα</div>
            <div class="bot-text" style="font-size:14px; text-align:left; color:#1f2937; margin-bottom:20px;">
                1. Μόλις έρθει η ειδοποίηση, πήγαινε:<br><b>Ρυθμίσεις > Εφαρμογές > Chrome > Ειδοποιήσεις</b><br>
                2. Βρες το <b>"bellgo_alarm_channel"</b>.<br>
                3. Ενεργοποίησε: <b>"Παράκαμψη Μην Ενοχλείτε"</b> (Override Do Not Disturb).
            </div>
            <button class="bot-btn" style="background:#10B981; color:white; border:none; padding:12px 20px; border-radius:30px; font-weight:bold; width:100%; cursor:pointer;" onclick="DNDBot.finish()">Το Έκανα! ✅</button>
        `;
    },
    finish: () => {
        localStorage.setItem('bellgo_dnd_setup', 'true');
        document.getElementById('dndBotOverlay').remove();
        if(window.AudioEngine) window.AudioEngine.stopAlarm();
        if(window.socket) window.socket.emit('admin-stop-ringing');
    },
    skip: () => { localStorage.setItem('bellgo_dnd_setup', 'true'); document.getElementById('dndBotOverlay').remove(); }
};
window.DNDBot = DNDBot;

// Auto-init on load
if (document.readyState === 'loading') {  
    document.addEventListener('DOMContentLoaded', KeepAlive.init);
} else {  
    KeepAlive.init();
}