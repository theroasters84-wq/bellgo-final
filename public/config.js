export const firebaseConfig = { 
    apiKey: "AIzaSyBDOAlwLn4P5PMlwkg_Hms6-4f9fEcBKn8", 
    authDomain: "bellgo-5dbe5.firebaseapp.com", 
    projectId: "bellgo-5dbe5", 
    storageBucket: "bellgo-5dbe5.firebasestorage.app", 
    messagingSenderId: "799314495253", 
    appId: "1:799314495253:web:baf6852f2a065c3a2e8b1c"
};

// ✅ Safe Publishable Key fallback (ορίζεται runtime μέσω window.STRIPE_PUBLISHABLE_KEY ή /stripe-config, χωρίς broken placeholder)
export const stripeKey = (typeof window !== 'undefined' && typeof window.STRIPE_PUBLISHABLE_KEY === 'string') ? window.STRIPE_PUBLISHABLE_KEY : '';

export const vapidKey = "BDUWH0UaYagUPXGB8BM59VFRBW8FMbgOy7YcbBHxT4aJ6rN0Jms-0dGWXIODGYWoSSHomos4gg1GOTZn6k70JcM";

// ✅ Κεντρικός διακόπτης εμφάνισης UI πληρωμών πελατών Stripe (Connect / Online Card / Stripe QR)
// Αλλάξτε σε `true` για άμεση επαναφορά όλων των Stripe UI στοιχείων σε όλες τις οθόνες.
export const SHOW_STRIPE_PAYMENTS_UI = false;

if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.classList.toggle('stripe-payments-ui-hidden', !SHOW_STRIPE_PAYMENTS_UI);
    document.documentElement.classList.toggle('stripe-payments-ui-visible', !!SHOW_STRIPE_PAYMENTS_UI);
}