/* Student record: keeps a signed-in student's textbook progress in step
   across devices (December 2026).

   Both textbooks load this one file from benjaminpacini.com:

     <script src="https://benjaminpacini.com/assets/student-record.js" data-book="learning" defer></script>

   data-book is "learning" or "econ" ("test" on the hidden test page).

   The books keep saving progress in the browser exactly as they do now. This
   script copies the progress keys to the student's record and brings them back
   on another device. It never changes how a book scores anything, so scoring
   rules can change without touching sign-in.

   Only @byui.edu accounts are saved (the server enforces this). Students who
   don't sign in see no change.

   window.StudentRecord:
     .ready            Promise: resolves with the sign-in status after the first sync
     .me               { signedIn, name, email, courses, needsSetup, isAdmin } or { signedIn: false }
     .signIn()         go to Google sign-in, then come back to this page
     .signOut()        sign out and remove this book's saved copy from this browser
     .syncNow()        save now (returns a Promise)
     .submit(summary)  save, then freeze a copy and return { url } to paste into Canvas
     .accountUrl       the page where students change their class or sign out

   Events on document:
     "studentrecord:status"   detail = me (after sign-in status is known or changes)
     "studentrecord:updated"  detail = { keys } (progress arrived from another device)
   A page that redraws itself on "studentrecord:updated" should set
   data-reload="off" on the script tag; otherwise the page reloads once so it
   reads the arrived progress. */
(function () {
  "use strict";

  const script = document.currentScript;
  const book = (script && script.dataset.book) || "learning";
  const SITE_HOSTS = ["benjaminpacini.com", "www.benjaminpacini.com"];
  const BOOK_HOSTS = ["learning.benjaminpacini.com", "econ.benjaminpacini.com"];
  const onSite = SITE_HOSTS.includes(location.hostname);
  const supported = onSite || BOOK_HOSTS.includes(location.hostname);
  const API = onSite ? "" : "https://benjaminpacini.com";

  // Which browser keys hold progress. Reader settings (font, theme) stay per device.
  const DEFAULT_PREFIXES = {
    learning: ["etb:", "textbook-reader-progress:", "pp:"],
    econ: ["etb:", "textbook-reader-progress:", "pp:"],
    test: ["bp-test:"]
  };
  const prefixes = (script && script.dataset.prefixes)
    ? script.dataset.prefixes.split(",").map((p) => p.trim()).filter(Boolean)
    : (DEFAULT_PREFIXES[book] || DEFAULT_PREFIXES.learning);
  const EXCLUDE = new Set(["pp:session"]);
  const META_KEY = "bp-sync:" + book;
  const RELOAD_FLAG = "bp-sync-reloaded:" + book;
  const handlesUpdates = script && script.dataset.reload === "off";

  let me = { signedIn: false };
  let syncing = null;
  let pageReady = document.readyState === "complete";
  addEventListener("load", () => { pageReady = true; });

  /* ---------- storage helpers ---------- */

  function hash(value) {
    if (value === null || value === undefined) return "none";
    let h = 0x811c9dc5;
    for (let i = 0; i < value.length; i += 1) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16) + ":" + value.length;
  }

  function tracked(key) {
    return !EXCLUDE.has(key) && prefixes.some((p) => key.startsWith(p));
  }

  function localItems() {
    const items = {};
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && tracked(key)) items[key] = localStorage.getItem(key);
      }
    } catch (e) { /* storage blocked */ }
    return items;
  }

  function loadMeta() {
    try {
      const meta = JSON.parse(localStorage.getItem(META_KEY));
      if (meta && typeof meta === "object" && meta.keys) return meta;
    } catch (e) { /* start fresh */ }
    return { student: null, keys: {} };
  }

  function saveMeta(meta) {
    try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) { /* storage blocked */ }
  }

  // Removes this book's progress that is safely saved in the record. Anything
  // changed since the last save stays, so nothing unsaved is lost.
  function clearSaved(meta) {
    try {
      for (const [key, info] of Object.entries(meta.keys || {})) {
        if (hash(localStorage.getItem(key)) === info.h) localStorage.removeItem(key);
      }
      localStorage.removeItem(META_KEY);
    } catch (e) { /* storage blocked */ }
  }

  function emit(name, detail) {
    document.dispatchEvent(new CustomEvent(name, { detail }));
  }

  /* ---------- server calls ---------- */

  async function call(path, options) {
    const response = await fetch(API + path, Object.assign({ credentials: "include" }, options || {}));
    let body = null;
    try { body = await response.json(); } catch (e) { body = null; }
    if (!response.ok) {
      const error = new Error((body && body.error) || ("HTTP " + response.status));
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function post(path, data, keepalive) {
    const body = JSON.stringify(data);
    return call(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: Boolean(keepalive) && body.length < 60000
    });
  }

  /* ---------- sync ---------- */

  async function sync(keepalive) {
    if (!me.signedIn || me.needsSetup) return;
    let meta = loadMeta();
    if (meta.student && meta.student !== me.email) {
      // Someone else's progress was saved in this browser: put it away first.
      clearSaved(meta);
      meta = { student: null, keys: {} };
    }
    const firstSync = !meta.student;
    meta.student = me.email;

    const local = localItems();
    const now = Date.now();
    const changes = {};
    for (const [key, value] of Object.entries(local)) {
      const info = meta.keys[key];
      // Progress from before this browser was ever synced gets the oldest
      // possible time, so the record's copy wins where both have one.
      if (!info) changes[key] = { v: value, t: 1 };
      else if (info.h !== hash(value)) changes[key] = { v: value, t: now };
    }
    for (const [key, info] of Object.entries(meta.keys)) {
      if (!(key in local) && info.h !== "none") changes[key] = { v: null, t: now };
    }
    if (!firstSync && !Object.keys(changes).length && !sync.pullNext) return;
    sync.pullNext = false;

    const result = await post("/api/record?book=" + encodeURIComponent(book), { items: changes }, keepalive);
    const arrived = [];
    for (const [key, item] of Object.entries((result && result.items) || {})) {
      if (!tracked(key)) continue;
      const current = (() => { try { return localStorage.getItem(key); } catch (e) { return null; } })();
      const sentOrRead = key in changes ? changes[key].v : (key in local ? local[key] : null);
      if (item.v !== current) {
        // If the page changed this key while we were saving, keep the page's
        // newer copy; it goes up on the next save.
        if (current !== sentOrRead) continue;
        try {
          if (item.v === null) localStorage.removeItem(key);
          else localStorage.setItem(key, item.v);
        } catch (e) { continue; }
        arrived.push(key);
      }
      meta.keys[key] = { t: item.t, h: hash(item.v) };
    }
    saveMeta(meta);

    if (arrived.length) {
      emit("studentrecord:updated", { keys: arrived });
      if (!handlesUpdates) reloadOnce();
    }
  }

  function reloadOnce() {
    try {
      const last = Number(sessionStorage.getItem(RELOAD_FLAG) || 0);
      if (Date.now() - last < 15000) return;
      sessionStorage.setItem(RELOAD_FLAG, String(Date.now()));
    } catch (e) { return; }
    location.reload();
  }

  function syncNow(keepalive) {
    if (syncing) return syncing;
    syncing = sync(keepalive)
      .catch((error) => {
        if (error.status === 401) setMe({ signedIn: false, available: true });
        else console.warn("Student record: could not save just now.", error);
      })
      .finally(() => { syncing = null; });
    return syncing;
  }

  function setMe(next) {
    const changed = JSON.stringify(next) !== JSON.stringify(me);
    me = next;
    api.me = me;
    if (!me.signedIn) {
      // Signed out (here, in the other book, or the sign-in ran out): take
      // this book's saved progress off this browser. It's safe in the record.
      const meta = loadMeta();
      if (meta.student) clearSaved(meta);
    }
    if (changed) emit("studentrecord:status", me);
  }

  async function start() {
    if (!supported) {
      setMe({ signedIn: false, available: false });
      return me;
    }
    try {
      setMe(await call("/api/auth/me"));
    } catch (e) {
      me = { signedIn: false, available: false };
      api.me = me;
      return me;
    }
    sync.pullNext = true; // always fetch the record when a page opens
    await syncNow();
    if (me.signedIn && !me.needsSetup) {
      setInterval(() => { if (document.visibilityState === "visible") syncNow(); }, 30000);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") syncNow(true);
        else { sync.pullNext = true; syncNow(); }
      });
      addEventListener("pagehide", () => syncNow(true));
    }
    return me;
  }

  const api = {
    book,
    me,
    accountUrl: "https://benjaminpacini.com/signin/",
    ready: null,
    signIn() {
      location.href = API + "/api/auth/start?return=" + encodeURIComponent(location.href);
    },
    async signOut() {
      try { await post("/api/auth/signout", {}); } catch (e) { /* sign out here regardless */ }
      setMe({ signedIn: false, available: true });
    },
    syncNow() { return syncNow(false); },
    async submit(summary) {
      if (!me.signedIn) throw new Error("signed_out");
      await syncNow(false);
      return post("/api/record/submit?book=" + encodeURIComponent(book), { summary: summary || {} });
    }
  };
  api.ready = start();
  window.StudentRecord = api;
})();
