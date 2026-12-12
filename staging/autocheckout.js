// ==========================================================================
// AUTOMATIC CHECK OUT ALL (rooms with "autoCheckout" in config.js only)
//
// When the teacher turns it on, every phone and pass that is still out when
// a period ends is checked back in, exactly like the dashboard's "Check Out
// All" button (logged as "COA (Auto)" / "BP-I (Auto)" etc.). Period end times
// come from BELL_SCHEDULES in config.js.
//
// There is no server, so a ClassPass page has to be open for this to run.
// If the page was asleep or in the background when a bell rang (a laptop that
// went to sleep, a tablet screen that timed out), it CATCHES UP the moment the
// page wakes: it clears whoever checked in BEFORE the last bell and leaves
// alone anyone who checked in after it. It only catches up on bells that
// rang while the switch was on.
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

const LATE_MS = 150000;        // fired later than this after the bell = a catch-up; log it at the bell time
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

// Checks out everything that checked in BEFORE `cutoffMs` (the bell time).
// Anyone who checked in after the bell is left alone, which is what makes it
// safe to run late (a catch-up) without clearing students who just arrived.
// Removes entries one student at a time (allowed for both the kiosk and a
// teacher under the existing rules) and re-reads the data first, so a second
// page running at the same moment just finds nothing left.
// An entry with no usable timestamp is cleared, same as before.
async function runAutoCheckout(db, cutoffMs) {
    const nowMs = Date.now();
    const late = nowMs - cutoffMs > LATE_MS;
    const endMs = late ? cutoffMs : nowMs; // a catch-up is logged at the bell, not hours later
    const before = p => !(typeof p.timestamp === 'number') || p.timestamp < cutoffMs;
    let cleared = 0;

    if (APP_CONFIG.enablePhoneStorage) {
        const phones = (await get(ref(db, 'active_phones_in_class'))).val() || {};
        for (const [id, phone] of Object.entries(phones)) {
            const p = phone || {};
            if (!before(p)) continue;
            const name = p.studentName || `${p.firstName || ''} ${p.lastName || ''}`.trim() || id;
            await remove(ref(db, `active_phones_in_class/${id}`));
            await push(ref(db, 'system_logs'), {
                studentId: id, name, type: 'Phone', details: 'COA (Auto)', timestamp: endMs, duration: formatDuration(endMs - (p.timestamp || endMs))
            });
            cleared++;
        }
    }

    for (const pt of APP_CONFIG.enabledPassTypes) {
        const meta = PASS_TYPES[pt];
        const passes = (await get(ref(db, `active_passes/${pt}`))).val() || {};
        for (const [id, pass] of Object.entries(passes)) {
            const p = pass || {};
            if (!before(p)) continue;
            await remove(ref(db, `active_passes/${pt}/${id}`));
            await push(ref(db, 'system_logs'), {
                studentId: id, name: p.studentName || id, type: meta.logCode, details: `${meta.logCode}-I (Auto)`, timestamp: endMs, duration: formatDuration(endMs - (p.timestamp || endMs))
            });
            cleared++;
        }
    }
    return cleared;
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

    // Looks at every bell that has already rung today. Only the LATEST one
    // matters (it clears everyone who checked in before it, which also covers
    // any earlier bell that was missed), and each bell is only ever run once
    // per browser tab. Called every 10 seconds AND whenever the page wakes up,
    // comes back to the foreground, or gets its network back.
    let busy = false;
    async function tick() {
        const st = getState();
        if (!st.enabled || busy) return;
        const nowMs = Date.now();
        const now = new Date(nowMs);
        const passed = getFireTimes(now, st.earlyRelease).filter(b => nowMs >= b.time.getTime() + delay);
        if (!passed.length) return;
        const bell = passed[passed.length - 1];
        const key = `${dateKey(now)} ${pad(bell.time.getHours())}:${pad(bell.time.getMinutes())}`;
        for (const b of passed) { // an earlier bell we slept through must not fire after the latest one
            const k = `${dateKey(now)} ${pad(b.time.getHours())}:${pad(b.time.getMinutes())}`;
            if (b !== bell && !firedThisPage.has(k)) firedThisPage.add(k);
        }
        if (firedThisPage.has(key) || hasFired(key)) return;
        // Turned on after this bell rang: leave it for the next one.
        if (typeof raw.enabledAt === 'number' && bell.time.getTime() <= raw.enabledAt) { firedThisPage.add(key); return; }
        firedThisPage.add(key);
        markFired(key);
        busy = true;
        try {
            const n = await runAutoCheckout(db, bell.time.getTime());
            const late = nowMs - bell.time.getTime() > LATE_MS;
            console.log(`Auto check-out ran for the end of ${bell.name} (${who})${late ? ' [catch-up]' : ''}: ${n} cleared.`);
        } catch (err) {
            firedThisPage.delete(key); // let the next tick try again
            try { sessionStorage.removeItem('autoCheckoutFired:' + key); } catch (e) { /* ignore */ }
            console.error('Auto check-out failed:', err);
        } finally {
            busy = false;
        }
    }

    onValue(ref(db, 'kiosk_settings/autoCheckout'), snap => {
        raw = snap.val() || {};
        if (onState) onState(getState());
        tick(); // setting just arrived (page load) or changed
    }, err => console.warn('Auto check-out setting unavailable:', err && (err.code || err.message)));

    // Wake-up hooks: a sleeping page's timers don't run, so check right away
    // when it comes back instead of waiting for the next 10 s tick.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
    window.addEventListener('focus', tick);
    window.addEventListener('online', tick);
    window.addEventListener('pageshow', tick);
    setInterval(tick, 10000);
    tick();
}
