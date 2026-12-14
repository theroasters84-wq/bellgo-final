/* --------------------------------------------------------------------------
   AUDIO ENGINE & BACKGROUND NOTIFICATIONS
   --------------------------------------------------------------------------
   1. Alarm Player (/alert.mp3 + Web Audio Synth Fallback)
   2. Background Web Notifications
-------------------------------------------------------------------------- */

const AudioEngine = {
    alarmPlayer: null,     // Κάνει τον θόρυβο (alert)
    isRinging: false,
    _isStarting: false,
    _audioBlocked: false,
    _isKeepAliveWarning: false,
    _lastNotifAt: 0,
    _lastNotifSource: null,
    _lastAlarmSource: null,
    _gestureRetryHandler: null,
    audioCtx: null,
    wakeLock: null,
    vibInt: null,
    useSynth: false, // ✅ Flag for fallback
    synthInterval: null, // ✅ Interval for synth loop

    _isNativeHost() {
        return Boolean(
            window.Capacitor ||
            (window.PushNotifications && typeof window.PushNotifications.isNativeDevice === 'function' && window.PushNotifications.isNativeDevice())
        );
    },

    _isFakeLockActive() {
        const fakeLock = document.getElementById('fakeLockOverlay');
        return Boolean(fakeLock && fakeLock.style.display === 'flex');
    },

    _isPageUnfocused() {
        return Boolean(typeof document.hasFocus === 'function' && !document.hasFocus());
    },

    _needsNotification() {
        return Boolean(document.hidden || this._isPageUnfocused() || this._isFakeLockActive() || this._audioBlocked);
    },

    isActivelyRinging() {
        if (!this.isRinging) return false;
        if (this._isStarting) return true;
        const audioPlaying = Boolean(this.alarmPlayer && !this.alarmPlayer.paused && !this.alarmPlayer.ended);
        const synthPlaying = Boolean(this.synthInterval && !this._audioBlocked);
        return audioPlaying || synthPlaying;
    },

    _attachGestureRecovery() {
        if (this._gestureRetryHandler) return;
        this._gestureRetryHandler = () => {
            this._detachGestureRecovery();
            if (!this.isRinging) return;
            this._audioBlocked = false;
            if (!this.useSynth && this.alarmPlayer) {
                this.alarmPlayer.currentTime = 0;
                this.alarmPlayer.play().catch(() => {
                    if (this.isRinging) this.startSynthLoop();
                });
            } else {
                this.startSynthLoop();
            }
        };
        window.addEventListener('pointerdown', this._gestureRetryHandler, { once: true, passive: true });
        window.addEventListener('touchstart', this._gestureRetryHandler, { once: true, passive: true });
        window.addEventListener('keydown', this._gestureRetryHandler, { once: true });
    },

    _detachGestureRecovery() {
        if (!this._gestureRetryHandler) return;
        window.removeEventListener('pointerdown', this._gestureRetryHandler);
        window.removeEventListener('touchstart', this._gestureRetryHandler);
        window.removeEventListener('keydown', this._gestureRetryHandler);
        this._gestureRetryHandler = null;
    },

    async init() {
        console.log("🔊 AudioEngine: ALARM PLAYER INIT");

        // --- SETUP ALARM SOUND ---
        if (!this.alarmPlayer) {
            this.alarmPlayer = document.createElement("audio");
            this.alarmPlayer.id = 'alarmSound';
            this.alarmPlayer.src = "/alert.mp3"; 
            this.alarmPlayer.loop = true;
            this.alarmPlayer.volume = 1.0;
            
            // ✅ NEW: Detect missing file -> Switch to Synth
            this.alarmPlayer.onerror = () => {
                console.warn("⚠️ alert.mp3 missing! Switching to Synth.");
                this.useSynth = true;
            };
            
            document.body.appendChild(this.alarmPlayer);
        }

        this.requestWakeLock();
    },

    // --- ΚΛΗΣΗ (Triggered by Socket / Foreground Push) ---
    async triggerAlarm(source = null, options = {}) {
        const isWarning = Boolean(options && options.isWarning);
        if (source && !isWarning) this._lastAlarmSource = source;

        const fakeLockActive = this._isFakeLockActive();
        const overlay = document.getElementById('alarmOverlay');

        if (this.isActivelyRinging()) {
            if (!isWarning) {
                const upgradingFromWarning = this._isKeepAliveWarning;
                this._isKeepAliveWarning = false;
                if (overlay && fakeLockActive) {
                    overlay.style.display = 'flex';
                }
                if ((this._needsNotification() || upgradingFromWarning) && !this._isNativeHost()) {
                    this.sendNotification(source || this._lastAlarmSource, { force: upgradingFromWarning || Boolean(options && options.forceNotif) });
                }
            }
            return {
                started: true,
                audioPlaying: Boolean(!this._audioBlocked),
                audioBlocked: Boolean(this._audioBlocked)
            };
        }

        // ✅ Lazy init ώστε να υπάρχει alarmPlayer ακόμα κι αν δεν πατήθηκε ακόμα το "Έναρξη Βάρδιας"
        if (!this.alarmPlayer && document.body) {
            await this.init();
        }

        this.isRinging = true;
        this._isStarting = true;
        this._audioBlocked = false;
        this._isKeepAliveWarning = isWarning;

        console.log(isWarning ? "⚠️ KEEP-ALIVE WARNING ALARM" : "🚨 ALARM TRIGGERED");

        // 1. Άμεσο UI Overlay (Fake Lock) + Δόνηση + Notification ΠΡΙΝ το await play()
        // ώστε να μην μπλοκάρεται ποτέ η ειδοποίηση αν ο browser παγώσει/καθυστερήσει το play() στο background ή με κατεβασμένη μπάρα
        if (!isWarning && overlay && fakeLockActive) {
            overlay.style.display = 'flex';
        }
        this.vibrate(true);

        let notifSentPrePlay = false;
        if (!isWarning && this._needsNotification() && !this._isNativeHost()) {
            this.sendNotification(source || this._lastAlarmSource, { force: Boolean(options && options.forceNotif) });
            notifSentPrePlay = true;
        }

        // 2. Ξεκινάμε τον ΘΟΡΥΒΟ (File or Synth) με ασφαλές timeout στο play() για να μην κολλάει ποτέ το _isStarting
        try {
            if (this.useSynth) {
                this.startSynthLoop();
            } else if (this.alarmPlayer) {
                this.alarmPlayer.currentTime = 0;
                let playTimeoutId = null;
                try {
                    const playOutcome = await Promise.race([
                        Promise.resolve(this.alarmPlayer.play()).then(() => 'playing'),
                        new Promise((resolve) => {
                            playTimeoutId = setTimeout(() => resolve('timeout'), 2500);
                        })
                    ]);
                    if (playTimeoutId) clearTimeout(playTimeoutId);
                    if (playOutcome === 'timeout' && this.isRinging) {
                        const actuallyPlaying = Boolean(this.alarmPlayer && !this.alarmPlayer.paused && !this.alarmPlayer.ended);
                        if (!actuallyPlaying) {
                            console.warn("⚠️ Audio play() timed out in background/throttled tab — falling back to Synth/Notification.");
                            this._audioBlocked = true;
                            this.startSynthLoop();
                        }
                    }
                } catch (e) {
                    if (playTimeoutId) clearTimeout(playTimeoutId);
                    console.error("Audio Play Error:", e);
                    if (this.isRinging) this.startSynthLoop(); // Fallback if play fails
                }
            } else {
                this.startSynthLoop(); // Fallback if player not ready
            }
        } finally {
            this._isStarting = false;
        }

        if (!this.isRinging) {
            if (this.alarmPlayer) {
                this.alarmPlayer.pause();
                this.alarmPlayer.currentTime = 0;
            }
            this.stopSynthLoop();
            this._detachGestureRecovery();
            return { started: false, audioPlaying: false, audioBlocked: Boolean(this._audioBlocked) };
        }

        if (this._audioBlocked) {
            this._attachGestureRecovery();
        }

        // 3. Αν ο ήχος μπλοκαρίστηκε ή η κατάσταση έγινε hidden/unfocused/FakeLock κατά το play(), στέλνουμε άμεσα Notification
        if (!isWarning && !notifSentPrePlay && this._needsNotification() && !this._isNativeHost()) {
            this.sendNotification(source || this._lastAlarmSource, { force: Boolean(this._audioBlocked) });
        }

        const audioPlaying = Boolean(
            (this.alarmPlayer && !this.alarmPlayer.paused && !this.alarmPlayer.ended) ||
            (this.synthInterval && !this._audioBlocked)
        );
        return {
            started: true,
            audioPlaying,
            audioBlocked: Boolean(this._audioBlocked || !audioPlaying)
        };
    },

    // --- ΑΠΟΔΟΧΗ ---
    stopAlarm() {
        if (!this.isRinging && !this._isStarting) return; 
        this.isRinging = false;
        this._isStarting = false;
        this._audioBlocked = false;
        this._isKeepAliveWarning = false;
        this._detachGestureRecovery();

        console.log("✅ ALARM STOPPED (Audio Engine)");

        // 1. Σταματάμε ΜΟΝΟ τον θόρυβο
        if (this.alarmPlayer) {
            this.alarmPlayer.pause();
            this.alarmPlayer.currentTime = 0;
        }
        this.stopSynthLoop(); // ✅ Stop Synth

        // 2. UI Hide
        const overlay = document.getElementById('alarmOverlay');
        if (overlay) overlay.style.display = 'none';

        this.vibrate(false);
    },

    vibrate(active) {
        if (!navigator.vibrate) return;
        if (active) {
            navigator.vibrate([1000, 500]);
            if (this.vibInt) clearInterval(this.vibInt);
            this.vibInt = setInterval(() => navigator.vibrate([1000, 500]), 1600);
        } else {
            if (this.vibInt) clearInterval(this.vibInt);
            navigator.vibrate(0);
        }
    },

    async requestWakeLock() {
        if ('wakeLock' in navigator) {
            try { this.wakeLock = await navigator.wakeLock.request("screen"); } catch (e) {}
        }
    },

    // Τοπικό Notification για Background / Unfocused / Fake Lock / Blocked Audio (Android Chrome SW-safe + Backup στο Server Loop)
    sendNotification(source = null, options = {}) {
        if (this._isNativeHost()) return;
        if (typeof Notification === 'undefined' || Notification.permission !== "granted") return;

        const now = Date.now();
        const normalizedSource = source ? String(source) : '';
        const isForce = Boolean(options && options.force);
        const isSameSource = Boolean(normalizedSource && normalizedSource === this._lastNotifSource);

        if (isForce) {
            // Μικρή προστασία 1.5s μόνο για στιγμιαίο διπλό trigger του ίδιου event
            if (this._lastNotifAt && isSameSource && (now - this._lastNotifAt) < 1500) return;
        } else if (this._lastNotifAt && (now - this._lastNotifAt) < 12000 && (!normalizedSource || isSameSource)) {
            return;
        }
        this._lastNotifAt = now;
        this._lastNotifSource = normalizedSource || null;

        const title = source ? `🚨 ${source}` : "🚨 ΚΛΗΣΗ!";
        const notifOptions = {
            body: "Πατήστε για αποδοχή",
            icon: "/admin.png",
            badge: "/admin.png",
            tag: 'bellgo-alarm', // Ίδιο tag με το sw.js για να μην γεμίζει
            renotify: true,
            requireInteraction: true,
            vibrate: [1000, 500, 1000, 500, 2000],
            data: { url: window.location.pathname || '/staff/driver', type: 'alarm' }
        };

        const showViaWindowNotif = () => {
            try {
                const notif = new Notification(title, notifOptions);
                notif.onclick = () => {
                    window.focus();
                    if (window.App && window.App.acceptAlarm) {
                        window.App.acceptAlarm();
                    }
                    notif.close();
                };
            } catch (e) {}
        };

        if ('serviceWorker' in navigator) {
            const getRegPromise = (typeof navigator.serviceWorker.getRegistration === 'function')
                ? navigator.serviceWorker.getRegistration(window.location.href).then((reg) => reg || navigator.serviceWorker.ready)
                : navigator.serviceWorker.ready;

            let settled = false;
            const swFallbackTimer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    showViaWindowNotif();
                }
            }, 2500);

            Promise.resolve(getRegPromise)
                .then((reg) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(swFallbackTimer);
                    if (reg && typeof reg.showNotification === 'function') {
                        return reg.showNotification(title, notifOptions);
                    }
                    showViaWindowNotif();
                })
                .catch(() => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(swFallbackTimer);
                    showViaWindowNotif();
                });
            return;
        }

        showViaWindowNotif();
    },

    // ✅ NEW: SYNTHESIZER FUNCTIONS (No File Needed — Reuses single AudioContext)
    startSynthLoop() {
        if (this.synthInterval) return;
        const ok = this.playBeep();
        if (!ok) {
            this._audioBlocked = true;
        }
        this.synthInterval = setInterval(() => this.playBeep(), 1000);
    },

    stopSynthLoop() {
        if (this.synthInterval) {
            clearInterval(this.synthInterval);
            this.synthInterval = null;
        }
    },

    playBeep() {
        try {
            const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextCtor) {
                this._audioBlocked = true;
                return false;
            }
            if (!this.audioCtx || this.audioCtx.state === 'closed') {
                this.audioCtx = new AudioContextCtor();
            }
            const ctx = this.audioCtx;
            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
            }
            if (ctx.state !== 'running') {
                this._audioBlocked = true;
                return false;
            }
            this._audioBlocked = false;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            
            osc.type = 'square';
            osc.frequency.setValueAtTime(600, ctx.currentTime);
            osc.frequency.exponentialRampToValueAtTime(900, ctx.currentTime + 0.1);
            
            gain.gain.setValueAtTime(0.5, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
            
            osc.connect(gain);
            gain.connect(ctx.destination);
            
            osc.start();
            osc.stop(ctx.currentTime + 0.5);
            return true;
        } catch(e) {
            this._audioBlocked = true;
            return false;
        }
    }
};

// Volume Buttons Listener (Hardware Keys -> Accept)
window.addEventListener('keydown', (e) => {
    // 24=VolUp, 25=VolDown (Android WebView specific often)
    // ArrowUp/Down for PC testing
    if (AudioEngine.isRinging && (e.keyCode === 24 || e.keyCode === 25 || e.code === 'ArrowUp' || e.code === 'ArrowDown')) { 
        if (window.App && window.App.acceptAlarm) {
            window.App.acceptAlarm();
        } else {
            AudioEngine.stopAlarm();
        }
    }
});

// Export to Window
window.AudioEngine = AudioEngine;
