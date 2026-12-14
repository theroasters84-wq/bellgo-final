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
    _lastNotifAt: 0,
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

    // --- ΚΛΗΣΗ (Triggered by Socket) ---
    async triggerAlarm(source = null) {
        if (source) this._lastAlarmSource = source;
        if (this.isActivelyRinging()) return;

        // ✅ Lazy init ώστε να υπάρχει alarmPlayer ακόμα κι αν δεν πατήθηκε ακόμα το "Έναρξη Βάρδιας"
        if (!this.alarmPlayer && document.body) {
            await this.init();
        }

        this.isRinging = true;
        this._isStarting = true;
        this._audioBlocked = false;

        console.log("🚨 ALARM TRIGGERED");

        // 1. Ξεκινάμε τον ΘΟΡΥΒΟ (File or Synth)
        try {
            if (this.useSynth) {
                this.startSynthLoop();
            } else {
                if (this.alarmPlayer) {
                    this.alarmPlayer.currentTime = 0;
                    try {
                        await this.alarmPlayer.play();
                    } catch(e) { 
                        console.error("Audio Play Error:", e); 
                        if (this.isRinging) this.startSynthLoop(); // Fallback if play fails
                    }
                } else {
                    this.startSynthLoop(); // Fallback if player not ready
                }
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
            return;
        }

        if (this._audioBlocked) {
            this._attachGestureRecovery();
        }

        // 3. UI Overlay (Αν υπάρχει στο HTML)
        const overlay = document.getElementById('alarmOverlay');
        const fakeLock = document.getElementById('fakeLockOverlay');
        if (overlay) {
            // Δείχνουμε το μεγάλο κουμπί ΜΟΝΟ αν είναι κλειδωμένη η οθόνη (Fake Lock)
            if (fakeLock && fakeLock.style.display === 'flex') {
                overlay.style.display = 'flex';
            }
        }

        this.vibrate(true);
        
        // 4. ΕΛΕΓΧΟΣ BACKGROUND / AUDIO BLOCKED: Αν η καρτέλα δεν φαίνεται Ή ο ήχος μπλοκαρίστηκε, στείλε ασφαλές Notification
        // (Μόνο αν ΔΕΝ είμαστε σε Native App/WebView, γιατί εκεί το κάνει το Native Layer)
        if ((document.hidden || this._audioBlocked) && !this._isNativeHost()) {
            this.sendNotification(source || this._lastAlarmSource);
        }
    },

    // --- ΑΠΟΔΟΧΗ ---
    stopAlarm() {
        if (!this.isRinging && !this._isStarting) return; 
        this.isRinging = false;
        this._isStarting = false;
        this._audioBlocked = false;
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

    // Τοπικό Notification για Background / Blocked Audio (Android Chrome SW-safe + Backup στο Server Loop)
    sendNotification(source = null) {
        if (this._isNativeHost()) return;
        if (typeof Notification === 'undefined' || Notification.permission !== "granted") return;

        const now = Date.now();
        if (this._lastNotifAt && (now - this._lastNotifAt) < 12000) return;
        this._lastNotifAt = now;

        const title = source ? `🚨 ${source}` : "🚨 ΚΛΗΣΗ!";
        const options = {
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
                const notif = new Notification(title, options);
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

            Promise.resolve(getRegPromise)
                .then((reg) => {
                    if (reg && typeof reg.showNotification === 'function') {
                        return reg.showNotification(title, options);
                    }
                    showViaWindowNotif();
                })
                .catch(() => {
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
