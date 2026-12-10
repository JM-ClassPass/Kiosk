// ==========================================================================
// AUTOMATIC CHECK OUT ALL (rooms with "autoCheckout" in config.js only)
//
// When the teacher turns it on, every phone and pass that is still out when
// a period ends is checked back in, exactly like the dashboard's "Check Out
// All" button (logged as "COA (Auto)" / "BP-I (Auto)" etc.). Period end times
// come from BELL_SCHEDULES in config.js.
//
// There is no server, so a ClassPass page has to be open for this to run.
// It runs in BOTH the teacher dashboard and the kiosk, whichever is open:
//   - the dashboard fires right at the bell,
//   - the kiosk waits 30 seconds first, so when both are open the dashboard
//     goes first and the kiosk simply finds nothing left to clear.
// Settings live in the room's own database at kiosk_settings/autoCheckout
// (enabled, earlyReleaseDate). The kiosk only READS them; only a teacher can
// change them, which matches the existing database rules (no rules change).
// ==========================================================================
import { ref, get, onValue, push, remove } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { APP_CONFIG, PASS_TYPES, BELL_SCHEDULES } from "./config.js";

const cfg = APP_CONFIG.autoCheckout || null;
export const autoCheckoutAvailable = !!(cfg && BELL_SCHEDULES[cfg.schedule]);

const FIRE_WINDOW_MS = 150000; // how long after a bell we are still willing to fire it
const KIOSK_DELAY_MS = 30000;  // kiosk waits so the dashboard (if open) goes first

const pad = n => String(n).padStart(2, '0');

// Local calendar date as YYYY-MM-DD. Used for the "early release today"
// switch, which turns itself off simply because tomorrow's date won't match.
export function dateKey(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// TESTING AID, dev room only: add &testbell=14:35 (or several, comma
// separated, 24-hour) to the dashboard and/or kiosk URL to add extra bells at
// those times today, so the feature can be tried for real without waiting for
// a period to end. Ignored in every other room, so it can never fire in a
// real classroom.
function testBells(now) {
    if (APP_CONFIG.roomKey !== 'dev') return [];
    const raw = new URLSearchParams(window.location.search).get('testbell');
    if (!raw) return [];
    return raw.split(',').map(x => x.trim()).filter(x => /^\d{1,2}:\d{2}$/.test(x)).map(x => {
        const [h, m] = x.split(':').map(Number);
        const t = new Date(now);
        t.setHours(h, m, 0, 0);
        return { name: 'Test bell', time: t };
    });
}

// Today's bell times (one per period, lunch excluded) as Date objects.
export function getFireTimes(now = new Date(), earlyRelease = false) {
    if (!autoCheckoutAvailable) return [];
    const sched = BELL_SCHEDULES[cfg.schedule];
    const list = earlyRelease ? sched.earlyRelease : sched.schedules[sched.days[now.getDay()]];
    const bells = (list || []).filter(p => p.fire !== false).map(p => { // no list = weekend
        const [h, m] = p.end.split(':').map(Number);
        const t = new Date(now);
        t.setHours(h, m, 0, 0);
        return { name: p.name, time: t };
    });
    return bells.concat(testBells(now)).sort((a, b) => a.time - b.time);
}

// The next bell still ahead of `now` today, or null once the day is done.
export function nextFire(now = new Date(), earlyRelease = false) {
    return getFireTimes(now, earlyRelease).find(f => f.time.getTime() > now.getTime()) || null;
}

export function formatClock(d) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDuration(ms) {
    if (!ms || ms < 0) return '--';
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes === 0) return `${seconds}s`;
    if (minutes < 60) return `${minutes}m ${seconds}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// Remembers which bells already fired in this browser tab, so a page reload
// right after a bell can't fire it a second time.
function hasFired(key) {
    try { return sessionStorage.getItem('autoCheckoutFired:' + key) === '1'; } catch (e) { return false; }
}
function markFired(key) {
    try { sessionStorage.setItem('autoCheckoutFired:' + key, '1'); } catch (e) { /* storage blocked: the in-memory set below still covers this page */ }
}

// Checks out everything that is still out. Removes entries one student at a
// time (allowed for both the kiosk and a teacher under the existing rules)
// and re-reads the data first, so a second page running at the same moment
// just finds nothing left.
async function runAutoCheckout(db) {
    const now = Date.now();

    if (APP_CONFIG.enablePhoneStorage) {
        const phones = (await get(ref(db, 'active_phones_in_class'))).val() || {};
        for (const [id, phone] of Object.entries(phones)) {
            const p = phone || {};
            const name = p.studentName || `${p.firstName || ''} ${p.lastName || ''}`.trim() || id;
            await remove(ref(db, `active_phones_in_class/${id}`));
            await push(ref(db, 'system_logs'), {
                studentId: id, name, type: 'Phone', details: 'COA (Auto)', timestamp: now, duration: formatDuration(now - (p.timestamp || now))
            });
        }
    }

    for (const pt of APP_CONFIG.enabledPassTypes) {
        const meta = PASS_TYPES[pt];
        const passes = (await get(ref(db, `active_passes/${pt}`))).val() || {};
        for (const [id, pass] of Object.entries(passes)) {
            const p = pass || {};
            await remove(ref(db, `active_passes/${pt}/${id}`));
            await push(ref(db, 'system_logs'), {
                studentId: id, name: p.studentName || id, type: meta.logCode, details: `${meta.logCode}-I (Auto)`, timestamp: now, duration: formatDuration(now - (p.timestamp || now))
            });
        }
    }
}

// Starts watching the room's setting and firing at the bells. `who` is
// 'teacher' or 'kiosk'. `onState` (optional) is called with
// { enabled, earlyRelease } whenever the setting changes, for the dashboard UI.
export function startAutoCheckout({ db, who, onState }) {
    if (!autoCheckoutAvailable) return;
    const delay = who === 'kiosk' ? KIOSK_DELAY_MS : 0;
    const firedThisPage = new Set();
    let raw = {};

    const getState = () => ({
        enabled: raw.enabled === true,
        earlyRelease: raw.earlyReleaseDate === dateKey()
    });

    onValue(ref(db, 'kiosk_settings/autoCheckout'), snap => {
        raw = snap.val() || {};
        if (onState) onState(getState());
    }, err => console.warn('Auto check-out setting unavailable:', err && (err.code || err.message)));

    let busy = false;
    async function tick() {
        const st = getState();
        if (!st.enabled || busy) return;
        const nowMs = Date.now();
        const now = new Date(nowMs);
        for (const bell of getFireTimes(now, st.earlyRelease)) {
            const due = bell.time.getTime() + delay;
            if (nowMs < due || nowMs >= due + FIRE_WINDOW_MS) continue;
            const key = `${dateKey(now)} ${pad(bell.time.getHours())}:${pad(bell.time.getMinutes())}`;
            if (firedThisPage.has(key) || hasFired(key)) continue;
            firedThisPage.add(key);
            markFired(key);
            busy = true;
            try {
                await runAutoCheckout(db);
                console.log(`Auto check-out ran at the end of ${bell.name} (${who}).`);
            } catch (err) {
                console.error('Auto check-out failed:', err);
            } finally {
                busy = false;
            }
        }
    }

    setInterval(tick, 10000);
    tick();
}
