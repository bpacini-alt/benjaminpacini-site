// Student sign-in and the student record (December 2026).
//
// Students sign in with their BYU-Idaho Google account. Progress from both
// textbooks (learning.benjaminpacini.com and econ.benjaminpacini.com) is saved
// to the STUDENT_RECORDS_DB database so it follows them across devices.
// Only @byui.edu accounts are saved. Anyone else keeps reading with progress
// saved in their own browser, as before.
//
// Settings (see README.md, "Student sign-in"):
//   GOOGLE_CLIENT_ID      text variable in wrangler.jsonc (not a secret)
//   GOOGLE_CLIENT_SECRET  Cloudflare secret, never in this repository
//   ADMIN_EMAILS          text variable in wrangler.jsonc: comma-separated
//                         addresses (Benjamin and his TAs) that may open any submission
//   STUDENT_RECORDS_DB    D1 binding in wrangler.jsonc

const STUDENT_DOMAIN = "byui.edu";
const SITE_HOSTS = new Set(["benjaminpacini.com", "www.benjaminpacini.com"]);
const BOOK_HOSTS = new Set(["learning.benjaminpacini.com", "econ.benjaminpacini.com"]);
const BOOKS = new Set(["learning", "econ", "test"]);
const COURSES = ["ECON 150", "EDCOR 310"];
const SESSION_COOKIE = "bp_student";
const STATE_COOKIE = "bp_signin";
const SESSION_DAYS = 180;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_KEYS = 600;
const MAX_KEY_LENGTH = 200;
const MAX_VALUE_LENGTH = 64 * 1024;
const MAX_SUMMARY_BYTES = 64 * 1024;

let schemaReady = false;

/* ---------- small helpers ---------- */

function allowedOrigin(origin) {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return null;
    if (SITE_HOSTS.has(url.hostname) || BOOK_HOSTS.has(url.hostname)) return url.origin;
  } catch { /* not a URL */ }
  return null;
}

function corsHeaders(request) {
  const origin = allowedOrigin(request.headers.get("Origin"));
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin"
  };
}

function json(request, body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request),
      ...extraHeaders
    }
  });
}

function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function base64url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(byteCount = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(byteCount)));
}

// Short codes for submission links: no look-alike letters.
function randomCode(length = 10) {
  const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64url(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return base64url(new Uint8Array(digest));
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

// On the live site the session cookie covers benjaminpacini.com and both book
// subdomains. Anywhere else (a preview address) it stays on that host.
function cookieDomain(url) {
  return url.hostname === "benjaminpacini.com" || url.hostname.endsWith(".benjaminpacini.com")
    ? "; Domain=.benjaminpacini.com"
    : "";
}

function sessionCookie(url, token, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax${cookieDomain(url)}`;
}

function adminEmails(env) {
  return new Set(String(env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean));
}

function isConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.STUDENT_RECORDS_DB);
}

// Where to send the student after sign-in: only our own pages.
function safeReturn(value, fallback) {
  if (!value) return fallback;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && (SITE_HOSTS.has(url.hostname) || BOOK_HOSTS.has(url.hostname))) return url.href;
  } catch { /* fall through */ }
  return fallback;
}

// State-changing requests must come from one of our pages and carry JSON,
// which stops other websites from posting to these addresses.
function trustedPost(request, url, { siteOnly = false } = {}) {
  if (request.method !== "POST") return false;
  const origin = request.headers.get("Origin");
  const allowed = siteOnly ? (origin === url.origin) : (origin === url.origin || allowedOrigin(origin));
  if (!allowed) return false;
  return /^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "");
}

async function readJson(request, limit) {
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > limit) throw new Error("too_large");
  return JSON.parse(text);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/* ---------- database ---------- */

async function ensureSchema(env) {
  if (schemaReady) return;
  const db = env.STUDENT_RECORDS_DB;
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS students (" +
      "id TEXT PRIMARY KEY NOT NULL, google_sub TEXT NOT NULL UNIQUE, email TEXT NOT NULL, name TEXT NOT NULL, " +
      "courses_json TEXT NOT NULL DEFAULT '[]', consent_at TEXT, setup_at TEXT, " +
      "created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL) STRICT"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS sessions (" +
      "token_hash TEXT PRIMARY KEY NOT NULL, student_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL) STRICT"
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS sessions_student_idx ON sessions(student_id)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS progress (" +
      "student_id TEXT NOT NULL, book TEXT NOT NULL, key TEXT NOT NULL, value TEXT, updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY (student_id, book, key)) STRICT"
    ),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS submissions (" +
      "code TEXT PRIMARY KEY NOT NULL, student_id TEXT NOT NULL, book TEXT NOT NULL, submitted_at TEXT NOT NULL, " +
      "summary_json TEXT NOT NULL, items_json TEXT NOT NULL) STRICT"
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS submissions_student_idx ON submissions(student_id)")
  ]);
  schemaReady = true;
}

async function currentStudent(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || token.length > 100) return null;
  const row = await env.STUDENT_RECORDS_DB.prepare(
    "SELECT st.id, st.email, st.name, st.courses_json, st.setup_at FROM sessions se " +
    "JOIN students st ON st.id = se.student_id WHERE se.token_hash = ? AND se.expires_at > ?"
  ).bind(await sha256Hex(token), new Date().toISOString()).first();
  if (!row) return null;
  let courses = [];
  try { courses = JSON.parse(row.courses_json); } catch { courses = []; }
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    courses: Array.isArray(courses) ? courses : [],
    needsSetup: !row.setup_at,
    isAdmin: adminEmails(env).has(row.email)
  };
}

/* ---------- sign-in with Google ---------- */

async function handleStart(request, env, url) {
  const fallback = `${url.origin}/signin/`;
  const returnTo = safeReturn(url.searchParams.get("return"), fallback);
  if (!isConfigured(env)) return redirect(`${url.origin}/signin/?error=not_configured`);

  const state = randomToken(24);
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/api/auth/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    code_challenge: await sha256Base64url(verifier),
    code_challenge_method: "S256",
    hd: STUDENT_DOMAIN,
    prompt: "select_account"
  });
  const stateValue = [state, verifier, base64url(new TextEncoder().encode(returnTo))].join(".");
  return redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`, [
    `${STATE_COOKIE}=${stateValue}; Path=/api/auth/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`
  ]);
}

function decodeJwtPayload(jwt) {
  const part = String(jwt || "").split(".")[1];
  if (!part) return null;
  const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function handleCallback(request, env, url) {
  const clearState = `${STATE_COOKIE}=; Path=/api/auth/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
  const signinPage = `${url.origin}/signin/`;
  if (!isConfigured(env)) return redirect(`${signinPage}?error=not_configured`, [clearState]);

  const stored = (readCookie(request, STATE_COOKIE) || "").split(".");
  const [state, verifier, encodedReturn] = stored;
  let returnTo = signinPage;
  try {
    returnTo = safeReturn(new TextDecoder().decode(Uint8Array.from(
      atob(encodedReturn.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encodedReturn.length + 3) % 4)),
      (char) => char.charCodeAt(0)
    )), signinPage);
  } catch { /* keep the fallback */ }
  const backParam = `&return=${encodeURIComponent(returnTo)}`;

  if (url.searchParams.get("error")) return redirect(`${signinPage}?error=cancelled${backParam}`, [clearState]);
  if (!state || !verifier || !constantTimeEqual(state, url.searchParams.get("state") || "")) {
    return redirect(`${signinPage}?error=expired${backParam}`, [clearState]);
  }

  let claims;
  try {
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: url.searchParams.get("code") || "",
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/api/auth/callback`,
        grant_type: "authorization_code",
        code_verifier: verifier
      })
    });
    if (!tokenResponse.ok) throw new Error(`token exchange ${tokenResponse.status}`);
    // The ID token came straight from Google over HTTPS, so its contents can be
    // trusted without checking its signature (OpenID Connect Core 3.1.3.7).
    claims = decodeJwtPayload((await tokenResponse.json()).id_token);
  } catch (error) {
    console.error("Google sign-in failed.", error);
    return redirect(`${signinPage}?error=failed${backParam}`, [clearState]);
  }

  const now = Math.floor(Date.now() / 1000);
  const email = String(claims?.email || "").trim().toLowerCase();
  const valid = claims &&
    ["https://accounts.google.com", "accounts.google.com"].includes(claims.iss) &&
    claims.aud === env.GOOGLE_CLIENT_ID &&
    Number(claims.exp) > now &&
    claims.email_verified === true &&
    typeof claims.sub === "string" && claims.sub.length > 0 && claims.sub.length <= 255 &&
    email.length > 3 && email.length <= 254;
  if (!valid) return redirect(`${signinPage}?error=failed${backParam}`, [clearState]);

  const isStudent = claims.hd === STUDENT_DOMAIN && email.endsWith(`@${STUDENT_DOMAIN}`);
  const isAdmin = adminEmails(env).has(email);
  if (!isStudent && !isAdmin) return redirect(`${signinPage}?error=not_byui${backParam}`, [clearState]);

  try {
    await ensureSchema(env);
    const db = env.STUDENT_RECORDS_DB;
    const nowIso = new Date().toISOString();
    const name = String(claims.name || email.split("@")[0]).trim().slice(0, 120);
    await db.prepare(
      "INSERT INTO students (id, google_sub, email, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(google_sub) DO UPDATE SET email = excluded.email, name = excluded.name, last_seen_at = excluded.last_seen_at"
    ).bind(crypto.randomUUID(), claims.sub, email, name, nowIso, nowIso).run();
    const student = await db.prepare("SELECT id, setup_at FROM students WHERE google_sub = ?").bind(claims.sub).first();

    const token = randomToken(32);
    const expires = new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
    await db.batch([
      db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowIso),
      db.prepare("INSERT INTO sessions (token_hash, student_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .bind(await sha256Hex(token), student.id, nowIso, expires)
    ]);

    const cookies = [clearState, sessionCookie(url, token, SESSION_DAYS * 86400)];
    if (!student.setup_at) return redirect(`${signinPage}?setup=1${backParam}`, cookies);
    return redirect(returnTo, cookies);
  } catch (error) {
    console.error("Could not save the student sign-in.", error);
    return redirect(`${signinPage}?error=failed${backParam}`, [clearState]);
  }
}

async function handleMe(request, env) {
  if (!isConfigured(env)) return json(request, { signedIn: false, available: false });
  await ensureSchema(env);
  const student = await currentStudent(request, env);
  if (!student) return json(request, { signedIn: false, available: true });
  return json(request, {
    signedIn: true,
    available: true,
    name: student.name,
    email: student.email,
    courses: student.courses,
    needsSetup: student.needsSetup,
    isAdmin: student.isAdmin
  });
}

// The first-time screen: which class the student is in, and that they've read
// who can see their record. Only the sign-in page on benjaminpacini.com sends this.
async function handleSetup(request, env, url) {
  if (!trustedPost(request, url, { siteOnly: true })) return json(request, { error: "bad_request" }, 400);
  await ensureSchema(env);
  const student = await currentStudent(request, env);
  if (!student) return json(request, { error: "signed_out" }, 401);

  let body;
  try { body = await readJson(request, 8192); } catch { return json(request, { error: "bad_request" }, 400); }
  const term = String(body?.term || "");
  if (!/^(Winter|Spring|Fall) 20\d\d$/.test(term)) return json(request, { error: "Please choose a semester." }, 400);
  const picked = Array.isArray(body?.courses) ? body.courses : [];
  if (picked.length > COURSES.length || picked.some((course) => !COURSES.includes(course))) {
    return json(request, { error: "Please check the classes you picked." }, 400);
  }
  if (body?.agreed !== true) return json(request, { error: "Please confirm you've read who can see your progress." }, 400);

  const courses = picked.map((course) => ({ course, term }));
  const nowIso = new Date().toISOString();
  await env.STUDENT_RECORDS_DB.prepare(
    "UPDATE students SET courses_json = ?, setup_at = ?, consent_at = COALESCE(consent_at, ?) WHERE id = ?"
  ).bind(JSON.stringify(courses), nowIso, nowIso, student.id).run();
  return json(request, { ok: true, courses });
}

async function handleSignout(request, env, url) {
  if (!trustedPost(request, url)) return json(request, { error: "bad_request" }, 400);
  const token = readCookie(request, SESSION_COOKIE);
  if (token && isConfigured(env)) {
    await ensureSchema(env);
    await env.STUDENT_RECORDS_DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  }
  return json(request, { ok: true }, 200, { "Set-Cookie": sessionCookie(url, "", 0) });
}

/* ---------- the record ---------- */

function bookFrom(url) {
  const book = url.searchParams.get("book");
  return BOOKS.has(book) ? book : null;
}

async function loadItems(env, studentId, book) {
  const rows = await env.STUDENT_RECORDS_DB.prepare(
    "SELECT key, value, updated_at FROM progress WHERE student_id = ? AND book = ?"
  ).bind(studentId, book).all();
  const items = {};
  for (const row of rows.results || []) items[row.key] = { v: row.value, t: row.updated_at };
  return items;
}

// Saves the keys the browser sends. For each key, the newer copy wins, so a
// quiz that lowers a concept on one device isn't undone by an older copy on another.
async function handleRecord(request, env, url) {
  if (!isConfigured(env)) return json(request, { error: "not_configured" }, 503);
  const book = bookFrom(url);
  if (!book) return json(request, { error: "bad_book" }, 400);
  await ensureSchema(env);
  const student = await currentStudent(request, env);
  if (!student) return json(request, { error: "signed_out" }, 401);

  if (request.method === "GET") {
    return json(request, { items: await loadItems(env, student.id, book) });
  }
  if (!trustedPost(request, url)) return json(request, { error: "bad_request" }, 400);

  let body;
  try { body = await readJson(request, MAX_BODY_BYTES); } catch { return json(request, { error: "too_large" }, 413); }
  const incoming = isObject(body?.items) ? body.items : null;
  if (!incoming) return json(request, { error: "bad_request" }, 400);
  const entries = Object.entries(incoming);
  if (entries.length > MAX_KEYS) return json(request, { error: "too_many" }, 413);

  const db = env.STUDENT_RECORDS_DB;
  const now = Date.now();
  const statements = [];
  for (const [key, item] of entries) {
    if (key.length < 1 || key.length > MAX_KEY_LENGTH || !isObject(item)) continue;
    const value = item.v === null ? null : (typeof item.v === "string" && item.v.length <= MAX_VALUE_LENGTH ? item.v : undefined);
    const time = Number(item.t);
    if (value === undefined || !Number.isFinite(time) || time <= 0) continue;
    statements.push(db.prepare(
      "INSERT INTO progress (student_id, book, key, value, updated_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(student_id, book, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at " +
      "WHERE excluded.updated_at > progress.updated_at"
    ).bind(student.id, book, key, value, Math.min(Math.floor(time), now)));
  }
  if (statements.length) await db.batch(statements);
  return json(request, { items: await loadItems(env, student.id, book) });
}

// Freezes a copy of the student's progress and returns a private link they can
// paste into Canvas. Only that student, Benjamin, and his TAs (ADMIN_EMAILS) can open it.
async function handleSubmit(request, env, url) {
  if (!isConfigured(env)) return json(request, { error: "not_configured" }, 503);
  const book = bookFrom(url);
  if (!book) return json(request, { error: "bad_book" }, 400);
  if (!trustedPost(request, url)) return json(request, { error: "bad_request" }, 400);
  await ensureSchema(env);
  const student = await currentStudent(request, env);
  if (!student) return json(request, { error: "signed_out" }, 401);

  let body;
  try { body = await readJson(request, MAX_SUMMARY_BYTES); } catch { return json(request, { error: "too_large" }, 413); }
  const summary = isObject(body?.summary) ? body.summary : {};
  const items = await loadItems(env, student.id, book);
  const code = randomCode();
  await env.STUDENT_RECORDS_DB.prepare(
    "INSERT INTO submissions (code, student_id, book, submitted_at, summary_json, items_json) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(code, student.id, book, new Date().toISOString(), JSON.stringify(summary), JSON.stringify(items)).run();
  return json(request, { code, url: `https://benjaminpacini.com/record/?c=${code}` }, 201);
}

async function handleSubmission(request, env, url) {
  if (!isConfigured(env)) return json(request, { error: "not_configured" }, 503);
  await ensureSchema(env);
  const student = await currentStudent(request, env);
  if (!student) return json(request, { error: "signed_out" }, 401);
  const code = String(url.searchParams.get("c") || "");
  if (!/^[a-z0-9]{6,20}$/.test(code)) return json(request, { error: "not_found" }, 404);

  const row = await env.STUDENT_RECORDS_DB.prepare(
    "SELECT su.student_id, su.book, su.submitted_at, su.summary_json, st.name, st.email, st.courses_json " +
    "FROM submissions su JOIN students st ON st.id = su.student_id WHERE su.code = ?"
  ).bind(code).first();
  if (!row || (row.student_id !== student.id && !student.isAdmin)) return json(request, { error: "not_found" }, 404);
  return json(request, {
    name: row.name,
    email: row.email,
    courses: JSON.parse(row.courses_json || "[]"),
    book: row.book,
    submittedAt: row.submitted_at,
    summary: JSON.parse(row.summary_json || "{}")
  });
}

/* ---------- routing ---------- */

export async function handleStudentRequest(request, env, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  try {
    switch (url.pathname) {
      case "/api/auth/start": return await handleStart(request, env, url);
      case "/api/auth/callback": return await handleCallback(request, env, url);
      case "/api/auth/me": return await handleMe(request, env);
      case "/api/auth/setup": return await handleSetup(request, env, url);
      case "/api/auth/signout": return await handleSignout(request, env, url);
      case "/api/record": return await handleRecord(request, env, url);
      case "/api/record/submit": return await handleSubmit(request, env, url);
      case "/api/record/submission": return await handleSubmission(request, env, url);
    }
  } catch (error) {
    console.error("Student record request failed.", error);
    return json(request, { error: "Something went wrong. Try again in a minute." }, 500);
  }
  return json(request, { error: "not_found" }, 404);
}

export function isStudentPath(pathname) {
  return pathname.startsWith("/api/auth/") || pathname === "/api/record" || pathname.startsWith("/api/record/");
}
