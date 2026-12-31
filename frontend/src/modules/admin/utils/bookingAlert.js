// The alert sound of the admin panel. There is only ever one: bookings that arrive together share it instead of playing over
// each other, and it repeats until every open booking is taken, cancelled, opened or silenced. Made with the Web Audio API (no sound file to load).
// Browsers only allow sound after the person has clicked or typed on the page once, so the panel calls
// `unlockBookingSound` on the first interaction; until then a new booking is still shown, just silently.

const KEY = 'adminBookingSound';
let context = null;

export const isBookingSoundOn = () => {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
};

export const setBookingSoundOn = (on) => {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // the choice just is not remembered
  }
};

const audio = () => {
  if (typeof window === 'undefined') return null;
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return null;
  if (!context) context = new Context();
  return context;
};

export const unlockBookingSound = () => {
  const ctx = audio();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
};

/// True once the browser lets the panel make sound.
export const isBookingSoundReady = () => Boolean(context && context.state === 'running');

// A two-phrase chime, loud enough to notice from across the room.
const CHIME = [[880, 0], [1175, 0.16], [1568, 0.32], [880, 0.7], [1175, 0.86], [1568, 1.02]];

const RING_EVERY_MS = 4000;
export const RING_FOR_MS = 60 * 1000; // nobody took it in a minute: stop, the booking stays in the lists
const CHIME_GAP_MS = 3500; // longer than the chime, shorter than the repeat

let lastChimeAt = 0;

const chime = (ctx) => {
  lastChimeAt = Date.now();
  const now = ctx.currentTime;
  CHIME.forEach(([frequency, offset]) => {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, now + offset);
    gain.gain.exponentialRampToValueAtTime(0.4, now + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.3);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(now + offset);
    oscillator.stop(now + offset + 0.32);
  });
};

/// One chime. Skipped while another is sounding, here or in a second admin tab; `now` plays it regardless (the test chime).
export const playBookingAlert = ({ now = false } = {}) => {
  const ctx = isBookingSoundOn() ? audio() : null;
  if (!ctx) return;
  // While the browser blocks sound nothing is queued: queued chimes would all play at once on the first click.
  if (ctx.state !== 'running') {
    ctx.resume().catch(() => {});
    if (!now) return;
  }
  if (now) {
    chime(ctx);
    return;
  }
  if (Date.now() - lastChimeAt < CHIME_GAP_MS) return;
  if (!navigator.locks) {
    chime(ctx);
    return;
  }
  navigator.locks.request('admin-chime', { ifAvailable: true }, (lock) => {
    if (!lock) return undefined;
    chime(ctx);
    return new Promise((resolve) => { setTimeout(resolve, CHIME_GAP_MS); });
  }).catch(() => {});
};

const ringing = new Map(); // booking id -> when to give up
let timer = null;

/// Silence one booking, or all of them without an id.
export const stopRinging = (id) => {
  if (id === undefined) ringing.clear();
  else ringing.delete(id);
  if (!ringing.size) {
    clearInterval(timer);
    timer = null;
  }
};

export const startRinging = (id, forMs = RING_FOR_MS) => {
  ringing.set(id, Date.now() + forMs);
  playBookingAlert();
  timer ??= setInterval(() => {
    for (const [key, until] of ringing) if (until <= Date.now()) stopRinging(key);
    if (ringing.size) playBookingAlert();
  }, RING_EVERY_MS);
};
