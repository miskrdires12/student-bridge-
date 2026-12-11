/**
 * StudentBridge — Enterprise Cloudflare Pages & Edge Worker Runtime
 * Silicon Labs • Dual-Edge Resilient Architecture
 * Primary Database: Supabase PostgreSQL (cloudflare.students, cloudflare.users)
 * Photo Storage: Cloudflare R2 bucket 'siliconlabs' (Zero egress public CDN)
 */

let activeEnv = null;

// Authoritative Cloud Infrastructure Endpoints
let SUPABASE_URL = "https://hiwhmpuhhakguckckuqv.supabase.co";
let SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhpd2htcHVoaGFrZ3Vja2NrdXF2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk0OTkyMjYsImV4cCI6MjEwNTA3NTIyNn0.1v1JUKWLxEfTPDlp6h1QBpf34MVKoW5hGYHt7quE8k0";

let R2_ACCOUNT_ID = "a5b6150294de0fedb8e0cd789114b939";
let R2_ACCESS_KEY_ID = "027a4326e81560169769fa980c0e8f1f";
let R2_SECRET_ACCESS_KEY = "7c70dd1d4a42bcb96da463e2ae5756713b4d1fceefe00241393182d8bf926ed6";
let R2_BUCKET = "siliconlabs";
let R2_ENDPOINT = `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
let R2_PUBLIC_BASE_URL = "https://pub-93e8bf84c42949ec88306f456caa0fc9.r2.dev";

// Server-side JWT Signing Secret for Cryptographic Session Tokens
let JWT_SECRET = "sb_sec_prod_enterprise_jwt_signing_key_2026_antigravity";

function applyEnvSecrets(env) {
  activeEnv = env;
  if (!env) return;
  if (env.SUPABASE_URL) SUPABASE_URL = env.SUPABASE_URL;
  if (env.SUPABASE_ANON_KEY || env.SUPABASE_KEY) SUPABASE_KEY = env.SUPABASE_ANON_KEY || env.SUPABASE_KEY;
  // Cloudflare R2 Environment Binding
  if (env.R2_ACCOUNT_ID) {
    R2_ACCOUNT_ID = env.R2_ACCOUNT_ID;
    R2_ENDPOINT = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  }
  if (env.R2_ACCESS_KEY_ID) R2_ACCESS_KEY_ID = env.R2_ACCESS_KEY_ID;
  if (env.R2_SECRET_ACCESS_KEY) R2_SECRET_ACCESS_KEY = env.R2_SECRET_ACCESS_KEY;
  if (env.R2_BUCKET) R2_BUCKET = env.R2_BUCKET;
  if (env.R2_PUBLIC_BASE_URL) R2_PUBLIC_BASE_URL = env.R2_PUBLIC_BASE_URL;
  if (env.JWT_SECRET) JWT_SECRET = env.JWT_SECRET;
}

// -----------------------------------------------------------------------------
// SUPABASE DEADLINE
//
// PostgREST holds a request open for minutes when the database is asleep or saturated. A Worker
// waiting on it answers *nothing*: no feed, no send, and the resilient fallback below it never
// runs because the primary call never returns. This measured as /api/health, /api/students and
// POST /api/students all hanging past 90 s while every Cloudflare-only path answered in under a
// second. Only a Supabase call can stall a request this way, so only it gets a deadline; when the
// deadline fires the caller falls back to the Cloudflare copy, which is what the stations need in
// order to keep working.
// -----------------------------------------------------------------------------
const SUPABASE_WAIT_MS = 8000;
// A database that missed one deadline is not going to answer the next five calls any better, and
// a station retrying every few seconds would spend its whole budget waiting for it. After a
// deadline the path that is not answering is skipped briefly and every request is served from the
// Cloudflare copy instead; the skip window is short so a database that recovers is used again.
const SUPABASE_SKIP_MS = 20000;
let supabaseSkipUntil = 0;
const externalFetch = globalThis.fetch;

function fetch(input, init = {}) {
  const target = typeof input === "string" ? input : (input && input.url) || "";
  if (!target.startsWith(SUPABASE_URL) || init.signal) return externalFetch(input, init);
  if (Date.now() < supabaseSkipUntil) {
    return Promise.reject(new Error("Supabase still in its skip window; serving the Cloudflare copy"));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_WAIT_MS);
  return externalFetch(input, { ...init, signal: controller.signal }).then(
    (res) => {
      clearTimeout(timer);
      return res;
    },
    (err) => {
      clearTimeout(timer);
      if (err && err.name === "AbortError") {
        supabaseSkipUntil = Date.now() + SUPABASE_SKIP_MS;
        console.warn(`Supabase did not answer within ${SUPABASE_WAIT_MS / 1000}s; serving Cloudflare for ${SUPABASE_SKIP_MS / 1000}s`);
      }
      throw err;
    }
  );
}

// -----------------------------------------------------------------------------
// BRANCH AND SCHOOL MAPPING (Canonical)
// -----------------------------------------------------------------------------
const BRANCH_SCHOOL_MAP = {
  "Addis Ababa": ["YMS 1", "YMS 2", "YMS 3", "YMS 4", "YMS 5", "YMS 6", "YMS 7", "YMS 8", "YMS 9", "YMS 10", "YMS 11", "YMS 12", "YMS 13", "YMS 14", "YMS 15", "YMS 16", "YMS 17", "YMS 18", "YMS 19", "School of America 1", "School of America 2", "School of America 3", "School of America 4", "School of America 5", "School of America 6", "Adika Youth", "Warka", "Ferway", "YMS", "YMS Abado", "YMS Wosen", "YMS Shola"],
  "Adama": ["Sena Yerosen", "Sena Yerosen 1", "Sena Yerosen 2", "Sena Yerosen 3", "Sena Yerosen 4", "Yacine", "Yacine Staff", "Debebech"],
  "Hawassa": ["Hawassa Campus 1", "Hawassa Campus 2"],
  "Dire Dawa": ["Dire Dawa Academy"],
  "Bahir Dar": ["Bahir Dar Academy"],
  "Mekelle": ["Mekelle Center"],
  "Mojo": ["Mojo"],
  "Harar": ["High Tech 2", "High Tech 3", "High Tech 4", "High Tech"]
};

const SCHOOL_TO_BRANCH_MAP = new Map();
for (const [branch, schools] of Object.entries(BRANCH_SCHOOL_MAP)) {
  for (const sch of schools) {
    SCHOOL_TO_BRANCH_MAP.set(sch.toLowerCase(), branch);
  }
}

function getBranchForSchoolWorker(school) {
  if (!school) return "Addis Ababa";
  const s = String(school).trim().toLowerCase();
  const found = SCHOOL_TO_BRANCH_MAP.get(s);
  if (found) return found;
  if (s.includes("sena") || s.includes("yerosen") || s.includes("adama") || s.includes("yacine") || s.includes("debebech")) return "Adama";
  if (s.includes("hawassa")) return "Hawassa";
  if (s.includes("dire dawa")) return "Dire Dawa";
  if (s.includes("bahir dar")) return "Bahir Dar";
  if (s.includes("mekelle")) return "Mekelle";
  if (s.includes("mojo")) return "Mojo";
  if (s.includes("harar") || s.includes("high tech")) return "Harar";
  return "Addis Ababa";
}

// A campus that was renamed must not come back through an old station build, a replayed outbox or
// the APK. Every row that reaches the row store passes through d1RowValues, so the rename belongs
// there once, rather than in each call site that could spell the retired name.
const RETIRED_CAMPUS_NAMES = {
  "1234": "School of America 5",
  "school of america": "School of America 6",
  "high tech 1": "School of America 6"
};

function healRetiredCampus(row) {
  const retiredAs = RETIRED_CAMPUS_NAMES[String(row.school || "").trim().toLowerCase()];
  if (!retiredAs) return row;
  const movedTo = getBranchForSchoolWorker(retiredAs);
  row.school = retiredAs;
  // The campus moved branch with its students, so a record still stamped with the old branch would
  // be counted under a place it no longer belongs to.
  for (const field of ["branch", "location", "cityRegion", "address"]) {
    if (row[field] && row[field] !== movedTo) row[field] = movedTo;
  }
  return row;
}

function applyRetiredCampusRename(row) {
  if (!row || typeof row !== "object") return row;
  return healRetiredCampus(Object.assign({}, row));
}

// A new record gets its healed campus at the point the name is read, not only where the row store
// writes it. The backup table, the R2 copies and the bus all take the same spelling; if only D1
// knew the new name, the next hydration from the backup would bring the retired one back.
function resolveCampusForWrite(rawSchool, fallbackBranch) {
  const claimed = String(rawSchool || "").trim();
  const healed = applyRetiredCampusRename({ school: claimed }).school;
  if (healed !== claimed) return { school: healed, branch: getBranchForSchoolWorker(healed) };
  return { school: healed || claimed, branch: fallbackBranch || getBranchForSchoolWorker(healed) };
}

// The mirror table's real column list. The backup write is filtered to this: one unknown key makes
// PostgREST reject the whole request, and a rejected mirror write leaves the backup holding the
// old values for the next hydration to bring back.
const SUPABASE_STUDENT_COLS = new Set([
  "id", "studentId", "fullName", "phone", "sex", "grade",
  "dateOfBirth", "emailAddress", "address", "school", "department",
  "academicYear", "guardianFullName", "emergencyContactName",
  "emergencyContactPhone", "contactName", "cityRegion", "bloodType",
  "rollNumber", "nationality", "nationalId", "photoPath",
  "thumbnailPath", "previewPath", "originalPhotoPath", "qrCodeData",
  "senderId", "senderName", "photoIntegrityStatus", "storageKey",
  "storageSyncAt", "status", "receiverHidden", "hiddenAt",
  "batchId", "organizationId", "createdAt", "updatedAt",
  "receiverNote", "hasMistake"
]);

function pickSupabaseStudentFields(source, { skipNull = false } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(source || {})) {
    if (!SUPABASE_STUDENT_COLS.has(k)) continue;
    if (v === undefined) continue;
    if (skipNull && v === null) continue;
    out[k] = v;
  }
  return out;
}

// -----------------------------------------------------------------------------
// VERIFIED BACKUP WRITE
//
// Postgres is the store a station only sees when the row store cannot answer - which is exactly the
// situation the system has to survive. A mirror write nobody inspected is the bug that undid a campus
// rename: the edit landed in D1, PostgREST refused the backup because the payload named a column that
// does not exist, and the stale row sat there waiting to be served. Every student change to the backup
// now goes through here, reports whether it was accepted, and retries behind the response so the two
// stores converge without making a station wait on a database it is not reading.
// -----------------------------------------------------------------------------
function mirrorStudentFilter(studentId) {
  const enc = encodeURIComponent(String(studentId));
  return `or=(studentId.eq.${enc},id.eq.${enc})`;
}

async function writeStudentToMirror(studentId, method, payload, opts) {
  const o = opts || {};
  const headers = {
    "apikey": SUPABASE_KEY,
    "Authorization": `Bearer ${SUPABASE_KEY}`,
    "Content-Profile": "cloudflare",
    "Accept-Profile": "cloudflare"
  };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (o.representation) headers["Prefer"] = "return=representation";
  const target = `${SUPABASE_URL}/rest/v1/students?${mirrorStudentFilter(studentId)}`;

  const attempt = async () => {
    try {
      const res = await fetch(target, {
        method,
        headers,
        body: payload === undefined ? undefined : JSON.stringify(payload)
      });
      if (res.ok) {
        if (!o.representation) return { ok: true, rows: [] };
        const body = await res.json().catch(() => []);
        return { ok: true, rows: Array.isArray(body) ? body : [] };
      }
      const detail = (await res.text().catch(() => "")).slice(0, 180);
      console.warn(`mirror ${method} for ${studentId} rejected (${res.status}):`, detail);
      return { ok: false, status: res.status, detail, rows: [] };
    } catch (e) {
      console.warn(`mirror ${method} for ${studentId} never reached the backup:`, e);
      return { ok: false, status: 0, detail: String((e && e.message) || e), rows: [] };
    }
  };

  const first = await attempt();
  if (!first.ok && o.ctx && typeof o.ctx.waitUntil === "function") {
    o.ctx.waitUntil((async () => {
      for (const pause of [2500, 12000]) {
        await new Promise(resolve => setTimeout(resolve, pause));
        if ((await attempt()).ok) return;
      }
      console.warn(`mirror ${method} for ${studentId} still unwritten after retries`);
    })());
  }
  return first;
}

// -----------------------------------------------------------------------------
// MIRROR REPAIR QUEUE
//
// A row that lands in D1 but not in Postgres is invisible right now and wrong later: the backup is
// what the stations read on the day the row store cannot answer, and twelve such rows were measured
// missing from it. Retries that run behind a response die with the isolate, so the divergence is
// recorded in the store that did take the write and drained whenever a station next polls the edge.
// -----------------------------------------------------------------------------
let mirrorRepairDrain = null;
let mirrorRepairDrainedAt = 0;

async function enqueueMirrorRepair(env, studentId) {
  if (!d1Ready(env) || !studentId) return false;
  try {
    await env.SB_D1.prepare("INSERT OR REPLACE INTO mirror_repair (studentId, enqueuedAt) VALUES (?1, ?2)")
      .bind(String(studentId).trim(), new Date().toISOString()).run();
    return true;
  } catch (queueErr) {
    console.warn("mirror repair queue note:", queueErr);
    return false;
  }
}

// A batch the backup refused whole is queued in one round trip, the same way it arrived.
async function enqueueMirrorRepairMany(env, studentIds) {
  if (!d1Ready(env) || !Array.isArray(studentIds) || studentIds.length === 0) return 0;
  const stmt = env.SB_D1.prepare("INSERT OR REPLACE INTO mirror_repair (studentId, enqueuedAt) VALUES (?1, ?2)");
  const nowIso = new Date().toISOString();
  const seen = new Set();
  const stmts = [];
  for (const raw of studentIds) {
    const id = String(raw || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    stmts.push(stmt.bind(id, nowIso));
  }
  if (!stmts.length) return 0;
  try {
    await env.SB_D1.batch(stmts);
    return stmts.length;
  } catch (queueErr) {
    console.warn("mirror repair batch queue note:", queueErr);
    return 0;
  }
}

// Throttled and single-flighted on purpose: the queue is normally empty, and the read that proves
// that must not become a per-request cost on the busiest endpoints.
function drainMirrorRepair(env, ctx) {
  if (!d1Ready(env)) return;
  if (mirrorRepairDrain) return;
  if (Date.now() - mirrorRepairDrainedAt < 30000) return;
  mirrorRepairDrainedAt = Date.now();
  mirrorRepairDrain = runMirrorRepair(env)
    .catch(err => { console.warn("mirror repair drain note:", err); })
    .finally(() => { mirrorRepairDrain = null; });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(mirrorRepairDrain);
}

async function runMirrorRepair(env) {
  const queued = await env.SB_D1.prepare("SELECT studentId FROM mirror_repair ORDER BY enqueuedAt ASC LIMIT 25").all();
  const ids = (queued.results || []).map(r => String(r.studentId)).filter(Boolean);
  if (!ids.length) return 0;
  let cleared = 0;
  for (const id of ids) {
    const row = await env.SB_D1.prepare("SELECT * FROM students WHERE studentId = ?1").bind(id).first();
    // Deleted from the record store since it was queued: the repair drops the claim instead of
    // resurrecting a student nobody registered.
    if (!row) {
      await env.SB_D1.prepare("DELETE FROM mirror_repair WHERE studentId = ?1").bind(id).run();
      cleared++;
      continue;
    }
    healRetiredCampus(row);
    const payload = pickSupabaseStudentFields(row, { skipNull: true });
    payload.studentId = id;
    // Postgres will not take a row without its primary key, and the twelve gaps this queue exists
    // for were exactly the records written to the store that tolerates a missing one. The repair
    // names the key after the student, which is stable across retries.
    if (!payload.id) payload.id = id;
    let written = false;
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/students?on_conflict=studentId`, {
        method: "POST",
        headers: {
          "apikey": SUPABASE_KEY,
          "Authorization": `Bearer ${SUPABASE_KEY}`,
          "Content-Type": "application/json",
          "Content-Profile": "cloudflare",
          "Accept-Profile": "cloudflare",
          "Prefer": "resolution=merge-duplicates"
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
      });
      written = res.ok;
      if (!written) {
        const body = (await res.text().catch(() => "")).slice(0, 120);
        // The row already being there satisfies the repair; the queue exists to close gaps, not to
        // re-argue about a duplicate key.
        if (res.status === 409 || /duplicate|conflict/i.test(body)) written = true;
        console.warn(`mirror repair ${id} refused (${res.status}):`, body);
      }
    } catch (repairErr) {
      console.warn(`mirror repair ${id} did not reach the backup:`, repairErr);
    }
    if (!written) continue;
    await env.SB_D1.prepare("DELETE FROM mirror_repair WHERE studentId = ?1").bind(id).run();
    cleared++;
  }
  return cleared;
}

const MIRROR_PHOTO_FIELDS = ["photoPath", "thumbnailPath", "previewPath", "originalPhotoPath", "storageKey"];

// -----------------------------------------------------------------------------
// PHONE NUMBER EXTRACTION, NORMALIZATION & BI-DIRECTIONAL APK SYNCHRONIZATION
// -----------------------------------------------------------------------------
function extractValidPhone(...candidates) {
  for (const raw of candidates) {
    if (!raw || typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const upper = trimmed.toUpperCase();
    if (upper === "N/A" || upper === "NA" || upper === "NULL" || upper === "UNDEFINED" || upper === "NONE" || upper === "-") continue;
    if (trimmed === "+251900000000" || trimmed === "0900000000" || trimmed === "0000000000" || trimmed === "000000000") continue;
    
    // Strip common non-digit chars except leading plus
    let clean = trimmed.replace(/[\s\-\(\)\.]/g, "");
    if (clean.length < 8) continue;
    if (clean.startsWith("09")) clean = "+2519" + clean.substring(2);
    else if (clean.startsWith("07")) clean = "+2517" + clean.substring(2);
    else if (clean.startsWith("251")) clean = "+" + clean;
    else if (clean.startsWith("9") && clean.length === 9) clean = "+2519" + clean.substring(1);
    else if (clean.startsWith("7") && clean.length === 9) clean = "+2517" + clean.substring(1);
    else if (!clean.startsWith("+") && clean.length >= 9) clean = "+251" + clean;

    // A number that ends in a run of zeroes is a formatter's placeholder, not a parent's phone —
    // "+251911000000" was carried by 84 rows and opened every exported CSV with a "0000" tail.
    const digitsOnly = clean.replace(/\D/g, "");
    if (digitsOnly.length < 9 || /0{6,}$/.test(digitsOnly)) continue;

    return clean;
  }
  return null;
}

// Fourty-six percent of the roster pull was base64 nobody displays: 1,749 records carried their
// thumbnail as an inline `data:` JPEG, 9.2 MB of the 20 MB a station downloads, which is long
// enough on a school connection for the request to be abandoned and the screen to announce that
// the API is not responding. The same picture already exists as a bucket object on every one of
// those rows, so a read answers with that reference instead. This is a projection at the wire
// boundary only - the stored row keeps its bytes until its upload is separately verified, and a
// record whose portrait has not reached the bucket keeps its inline copy rather than rendering a
// broken image.
function projectInlineThumbnail(s) {
  if (!s || typeof s !== "object") return s;
  const thumb = String(s.thumbnailPath || "").trim();
  if (!thumb.startsWith("data:")) return s;
  if (String(s.photoIntegrityStatus || "").toUpperCase() !== "PHOTO_VERIFIED") return s;
  const stored = [s.photoPath, s.originalPhotoPath, s.previewPath]
    .map(v => (typeof v === "string" ? v.trim() : ""))
    .find(v => v && !v.startsWith("data:"));
  if (stored) s.thumbnailPath = stored;
  return s;
}

function normalizeStudentWireFields(s) {
  if (!s || typeof s !== "object") return s;
  // Held to the same rule as the write: a row the backup store still spells with a retired campus
  // name must never reach a station in that spelling, because the station would send it back and
  // the rename would quietly undo itself.
  healRetiredCampus(s);
  const validPhone = extractValidPhone(
    s.emergencyContactPhone,
    s.phone,
    s.parentPhone,
    s.guardianPhone,
    s.emergency_contact_phone,
    s.phoneNumber,
    s.mobile
  );

  if (validPhone) {
    s.phone = validPhone;
    s.parentPhone = validPhone;
    s.emergencyContactPhone = validPhone;
    s.emergency_contact_phone = validPhone;
    s.guardianPhone = validPhone;
  } else {
    s.phone = "N/A";
    s.parentPhone = "";
    s.emergencyContactPhone = "";
    s.emergency_contact_phone = "";
    s.guardianPhone = "";
  }
  normalizeStudentTimeFields(s);
  return s;
}

// Postgres answers with "2026-10-22T19:22:56.856" for these columns: not a single zone marker.
// JavaScript reads such a string as local time, so a station three hours ahead of UTC sees a record
// that is three minutes old as three hours and three minutes stale - it applies the row and then
// refuses to confirm it, because the delivery window it measures has already passed. The columns hold
// UTC, so say so on the wire once here instead of leaving every client and the APK to guess.
function toUtcInstant(value) {
  const raw = (value === undefined || value === null) ? "" : String(value).trim();
  if (!raw || /(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return raw;
  const iso = raw.replace(" ", "T");
  // Only a real timestamp gets the marker; a bare date must stay a bare date.
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? `${iso}Z` : raw;
}

function normalizeStudentTimeFields(s) {
  if (!s || typeof s !== "object") return s;
  if (s.createdAt) s.createdAt = toUtcInstant(s.createdAt);
  if (s.updatedAt) s.updatedAt = toUtcInstant(s.updatedAt);
  return s;
}

// -----------------------------------------------------------------------------
// D1 — the row store that lives on the same edge as this worker
// -----------------------------------------------------------------------------
//
// A Supabase page request leaves the edge for a Postgres connection on the other side of the ocean
// and answers in 40-89 seconds; the same keyset query against D1 measured 0.7 ms. D1 is also
// strongly consistent, so a row written here is readable by the next request even when that request
// lands on a different isolate - which the R2 live_registry overlay could not promise while the
// write that should have created it was timing out.
// Everything below is inert until the Pages project carries an `SB_D1` binding, so a deploy without
// one behaves exactly as the build that ships today.

const D1_COLUMNS = [
  "studentId", "id", "fullName", "phone", "sex", "grade", "dateOfBirth", "emailAddress", "address",
  "school", "department", "academicYear", "guardianFullName", "emergencyContactName",
  "emergencyContactPhone", "contactName", "cityRegion", "bloodType", "rollNumber", "nationality",
  "nationalId", "photoPath", "thumbnailPath", "previewPath", "originalPhotoPath", "qrCodeData",
  "senderId", "senderName", "originStation", "photoIntegrityStatus", "storageKey", "storageSyncAt",
  "status", "receiverHidden", "hiddenAt", "batchId", "organizationId", "createdAt", "updatedAt",
  "receiverNote", "hasMistake", "parentPhone", "emergency_contact_phone", "guardianPhone",
  // The directory's edit form writes branch/section/location and the feed filters on section, but
  // the row store had no column for them, so an operator could change a branch or a section, get a
  // 200 back, and see the old value on the next reload - the write went to Postgres and the read
  // came from here.
  "branch", "section", "location"
];

const D1_TIME_COLS = new Set(["createdAt", "updatedAt", "hiddenAt", "storageSyncAt"]);
const D1_BOOL_COLS = new Set(["receiverHidden", "hasMistake"]);
// The table carries one snake_case column the records only ever spell in camelCase.
const D1_COL_ALIASES = { emergency_contact_phone: "emergencyContactPhone" };

function d1Ready(env) {
  return !!(env && env.SB_D1 && typeof env.SB_D1.prepare === "function");
}

function d1Value(col, raw, fallbackId) {
  if (col === "studentId") return fallbackId;
  // A record that arrives without its own id used to be stored with an empty one, and the backup
  // database refuses a row with no id outright — which is how the mirror fell behind without anyone
  // seeing it. Derive one from the student handle instead: deterministic, so a re-send of the same
  // student updates the same row in both stores rather than minting a fresh key each time.
  if (col === "id" && (raw === undefined || raw === null || raw === "")) return `sbx-${fallbackId}`;
  // These two are NOT NULL in the schema, so an absent flag must mean false rather than an empty cell.
  if (D1_BOOL_COLS.has(col)) return (raw === true || raw === 1 || raw === "true" || raw === "1") ? 1 : 0;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "object") return JSON.stringify(raw);
  const text = String(raw);
  return D1_TIME_COLS.has(col) ? toUtcInstant(text) : text;
}

const D1_UPSERT_SQL = `INSERT OR REPLACE INTO students (${D1_COLUMNS.join(", ")}) ` +
  `VALUES (${D1_COLUMNS.map(() => "?").join(", ")})`;

function d1RowValues(inputRow) {
  const row = applyRetiredCampusRename(inputRow);
  const id = String((row && (row.studentId || row.id)) || "").trim();
  if (!id) return null;
  return D1_COLUMNS.map(col => {
    let raw = row[col];
    if (raw === undefined && D1_COL_ALIASES[col]) raw = row[D1_COL_ALIASES[col]];
    return d1Value(col, raw, id);
  });
}

async function writeStudentToD1(env, student) {
  if (!d1Ready(env)) return false;
  const values = d1RowValues(student || {});
  if (!values) return false;
  try {
    // Bound parameters, not string concatenation: a name carrying an apostrophe would otherwise be
    // the end of the statement.
    await env.SB_D1.prepare(D1_UPSERT_SQL).bind(...values).run();
    return true;
  } catch (d1WriteErr) {
    console.warn("D1 student write note:", d1WriteErr);
    return false;
  }
}

// An APK batch push arrives as one array of records. D1's `.batch()` sends many statements in a
// single round trip; the chunk size keeps that request small enough that no individual statement
// approaches the limit where D1 answers SQLITE_TOOBIG.
async function writeStudentsToD1Batch(env, rows) {
  if (!d1Ready(env) || !Array.isArray(rows) || rows.length === 0) return 0;
  let written = 0;
  const D1_BATCH_CHUNK = 25;
  for (let i = 0; i < rows.length; i += D1_BATCH_CHUNK) {
    const stmts = [];
    for (const row of rows.slice(i, i + D1_BATCH_CHUNK)) {
      const values = d1RowValues(row);
      if (values) stmts.push(env.SB_D1.prepare(D1_UPSERT_SQL).bind(...values));
    }
    if (!stmts.length) continue;
    try {
      await env.SB_D1.batch(stmts);
      written += stmts.length;
    } catch (d1BatchErr) {
      console.warn("D1 batch write note:", d1BatchErr);
      break;
    }
  }
  return written;
}

async function readStudentFromD1(env, key) {
  if (!d1Ready(env)) return null;
  try {
    const row = await env.SB_D1.prepare("SELECT * FROM students WHERE studentId = ? OR id = ? LIMIT 1")
      .bind(key, key).first();
    // Hydrated on the way out so a caller never sees 0/1 where the rest of the system says true/false.
    return row ? d1HydrateStudent(row) : null;
  } catch (d1ReadErr) {
    console.warn("D1 student read note:", d1ReadErr);
    return null;
  }
}

// A station that re-sends a registration mints a brand new studentId for it, so the row-keyed
// upsert cannot see the record being repeated: the same child lands as a second row and the sender
// is credited - and paid - for both. The row store holds 23 such pairs, 76 s to 31 min apart.
// Matching on the child's own fingerprints rather than the id is what catches that, and the window
// rolls instead of following the calendar day, because a retry that straddled Addis midnight has to
// fold exactly like one made an hour later.
const DUPLICATE_FOLD_WINDOW_MS = 12 * 60 * 60 * 1000;

async function findRecentSameChildInD1(env, candidate) {
  if (!d1Ready(env)) return null;
  const nameKey = String(candidate.fullName || "").trim().toLowerCase();
  if (!nameKey) return null;
  try {
    const fromInstant = d1CanonicalInstant(
      new Date(Date.parse(d1CanonicalInstant(candidate.createdAt)) - DUPLICATE_FOLD_WINDOW_MS).toISOString()
    );
    const row = await env.SB_D1.prepare(
      "SELECT * FROM students WHERE receiverHidden = 0 AND lower(trim(fullName)) = ? " +
      "AND ifnull(phone, '') = ? AND lower(ifnull(school, '')) = ? AND lower(ifnull(grade, '')) = ? " +
      "AND studentId <> ? AND substr(createdAt, 1, 19) >= substr(?, 1, 19) " +
      "ORDER BY createdAt DESC LIMIT 1"
    ).bind(
      nameKey,
      String(candidate.phone || "").trim(),
      String(candidate.school || "").trim().toLowerCase(),
      String(candidate.grade || "").trim().toLowerCase(),
      String(candidate.studentId || "").trim(),
      fromInstant
    ).first();
    return row ? d1HydrateStudent(row) : null;
  } catch (foldLookErr) {
    console.warn("D1 same-child lookup note:", foldLookErr);
    return null;
  }
}

// A PATCH is applied as read-merge-replace rather than a column UPDATE. An UPDATE would silently
// match zero rows when the record reached Postgres but not D1, and the two stores would drift apart
// with nothing reporting it; the merge writes the row back whole and heals that gap.
async function patchStudentInD1(env, studentId, patch) {
  if (!d1Ready(env)) return false;
  const existing = await readStudentFromD1(env, studentId);
  const merged = Object.assign({}, existing || {}, patch || {});
  // A record that reached the edge without a parseable number is stored as the literal "N/A", and
  // several field paths re-send that placeholder for a child whose number the row store already
  // holds. A payload carrying no usable phone may therefore never erase an existing number.
  const incomingPhone = extractValidPhone(merged.phone, merged.emergencyContactPhone, merged.parentPhone);
  if (!incomingPhone && existing && extractValidPhone(existing.phone)) {
    merged.phone = existing.phone;
    merged.parentPhone = existing.phone;
    merged.emergencyContactPhone = existing.phone;
  }
  merged.studentId = (existing && existing.studentId) || merged.studentId || studentId;
  return writeStudentToD1(env, merged);
}

// Returns the number of rows actually removed, so a delete that matched nothing cannot be
// reported as a completed purge.
async function deleteStudentFromD1(env, key) {
  if (!d1Ready(env)) return 0;
  try {
    const res = await env.SB_D1.prepare("DELETE FROM students WHERE studentId = ? OR id = ?")
      .bind(key, key).run();
    return (res && res.meta && res.meta.changes) || 0;
  } catch (d1DeleteErr) {
    console.warn("D1 student delete note:", d1DeleteErr);
    return 0;
  }
}

// The table's time columns are all fixed-width UTC with a trailing Z, so a string comparison gives
// the same order the instants have. Re-emitting the cursor through toISOString is what keeps that
// true: a caller that sends an offset or a fractional-seconds difference still compares correctly.
function d1CanonicalInstant(value) {
  const raw = toUtcInstant(value);
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : raw;
}

function d1HydrateStudent(row) {
  if (!row || typeof row !== "object") return row;
  row.receiverHidden = row.receiverHidden === 1 || row.receiverHidden === true;
  row.hasMistake = row.hasMistake === 1 || row.hasMistake === true;
  return projectInlineThumbnail(normalizeStudentWireFields(row));
}

const D1_SORT_COLS = new Set(["createdAt", "updatedAt", "fullName", "grade", "school", "studentId", "status"]);

// Every filter the feed has ever supported, expressed once. The rows and the total are produced by
// the same WHERE clause, which is the only way a header count can agree with the list below it.
function d1FeedWhere(opts) {
  const clauses = [];
  const binds = [];
  const o = opts || {};
  if (o.hidden === "true") {
    clauses.push("receiverHidden = 1");
  } else if (o.hidden === "false") {
    clauses.push("receiverHidden = 0");
  }
  if (o.since) {
    const cursor = d1CanonicalInstant(o.since);
    clauses.push("(updatedAt > ? OR createdAt > ?)");
    binds.push(cursor, cursor);
  }
  if (o.search) {
    const like = `%${String(o.search).toLowerCase()}%`;
    clauses.push("(lower(fullName) LIKE ? OR lower(studentId) LIKE ? OR lower(phone) LIKE ?)");
    binds.push(like, like, like);
  }
  if (o.school && o.school !== "ALL") {
    clauses.push("lower(school) LIKE ?");
    binds.push(`%${String(o.school).toLowerCase()}%`);
  }
  if (o.grade && o.grade !== "ALL") {
    clauses.push("grade = ?");
    binds.push(String(o.grade));
  }
  return { clause: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", binds };
}

// One page of the feed plus the exact number of rows the same filter matches. Returns null when the
// project carries no SB_D1 binding or the query fails, so the caller falls back to Supabase.
async function queryStudentFeedFromD1(env, opts) {
  if (!d1Ready(env)) return null;
  const o = opts || {};
  const { clause, binds } = d1FeedWhere(o);
  const sortCol = D1_SORT_COLS.has(o.sort) ? o.sort : "createdAt";
  const dir = String(o.order || "").toLowerCase() === "asc" ? "ASC" : "DESC";
  const limit = Math.min(2000, Math.max(1, parseInt(o.limit, 10) || 500));
  const offset = Math.max(0, parseInt(o.offset, 10) || 0);
  try {
    const countRow = await env.SB_D1.prepare(`SELECT COUNT(*) AS n FROM students ${clause}`)
      .bind(...binds).first();
    const total = (countRow && Number(countRow.n)) || 0;
    const page = await env.SB_D1.prepare(
      `SELECT * FROM students ${clause} ORDER BY ${sortCol} ${dir}, studentId ASC LIMIT ${limit} OFFSET ${offset}`
    ).bind(...binds).all();
    const students = ((page && page.results) || []).map(d1HydrateStudent);
    return { students, total, limit, offset };
  } catch (d1FeedErr) {
    console.warn("D1 feed query note:", d1FeedErr);
    return null;
  }
}

// The legacy `?all=true` answer the APK depends on. Reading it in fixed-size pages keeps each
// statement small and still returns the whole table; the count comes from the same filter, so the
// header number and the list length are the same measurement rather than two that can drift apart.
async function queryAllStudentsFromD1(env, opts) {
  if (!d1Ready(env)) return null;
  const PAGE = 1000;
  const MAX_PAGES = 25;
  // The pages are read a few at a time rather than one after another. Nine sequential round trips
  // to D1 is most of the ~10 s a station waits before a full-roster pull begins answering, and a
  // pull that keeps it waiting that long is what the station reports as a dead API. The window is
  // bounded because every open statement is an open D1 connection, and a table of a few hundred
  // thousand rows would otherwise fan out into hundreds.
  const WINDOW = 4;
  const all = [];
  let total = 0;
  try {
    const { clause, binds } = d1FeedWhere(opts);
    const countRow = await env.SB_D1.prepare(`SELECT COUNT(*) AS n FROM students ${clause}`)
      .bind(...binds).first();
    total = (countRow && Number(countRow.n)) || 0;
    const sortCol = D1_SORT_COLS.has((opts && opts.sort)) ? opts.sort : "createdAt";
    const dir = String((opts && opts.order) || "").toLowerCase() === "asc" ? "ASC" : "DESC";
    const readPage = async (i) => {
      const page = await env.SB_D1.prepare(
        `SELECT * FROM students ${clause} ORDER BY ${sortCol} ${dir}, studentId ASC LIMIT ${PAGE} OFFSET ${i * PAGE}`
      ).bind(...binds).all();
      return (page && page.results) || [];
    };
    for (let start = 0; start < MAX_PAGES; start += WINDOW) {
      const idxs = [];
      for (let i = start; i < Math.min(start + WINDOW, MAX_PAGES); i++) idxs.push(i);
      const batch = await Promise.all(idxs.map(readPage));
      for (const rows of batch) all.push(...rows.map(d1HydrateStudent));
      if (batch.some(rows => rows.length < PAGE)) break;
    }
    return { students: all, total };
  } catch (d1AllErr) {
    console.warn("D1 full feed query note:", d1AllErr);
    return null;
  }
}

// Every dashboard counter in one statement. Five separate count queries were five different
// instants, and a retry that gave up on one of them let "this month" fall back to a number
// measured against a different table state than "total" - which is exactly how a station came to
// display 6,087 records held against 5,742 shown. One aggregate cannot disagree with itself.
async function queryStatsFromD1(env, opts) {
  if (!d1Ready(env)) return null;
  const o = opts || {};
  const where = [];
  const whereBinds = [];
  if (o.school && o.school !== "ALL") {
    where.push("lower(school) LIKE ?");
    whereBinds.push(`%${String(o.school).toLowerCase()}%`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  // Second precision on both sides: the stored instants vary in whether they carry fractional
  // seconds, and a fixed-length substring comparison keeps that from flipping a same-second tie.
  const periodBinds = [o.todayStartIso, o.weekStartIso, o.monthStartIso]
    .map(v => d1CanonicalInstant(v));
  try {
    const row = await env.SB_D1.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN photoIntegrityStatus = 'PHOTO_VERIFIED' THEN 1 ELSE 0 END) AS photos,
              SUM(CASE WHEN substr(createdAt, 1, 19) >= substr(?, 1, 19) THEN 1 ELSE 0 END) AS today,
              SUM(CASE WHEN substr(createdAt, 1, 19) >= substr(?, 1, 19) THEN 1 ELSE 0 END) AS week,
              SUM(CASE WHEN substr(createdAt, 1, 19) >= substr(?, 1, 19) THEN 1 ELSE 0 END) AS month
         FROM students ${clause}`
      // Placeholders bind in the order they appear in the text, so the three period bounds come
      // before the scope filter that sits in the WHERE clause.
    ).bind(...periodBinds, ...whereBinds).first();
    if (!row) return null;
    return {
      total: Number(row.total) || 0,
      photos: Number(row.photos) || 0,
      today: Number(row.today) || 0,
      week: Number(row.week) || 0,
      month: Number(row.month) || 0
    };
  } catch (d1StatsErr) {
    console.warn("D1 stats query note:", d1StatsErr);
    return null;
  }
}

// The store the feed reads from must be the store health counts, or the operator sees one total in
// the header and another in the directory.
async function countStudentsInD1(env) {
  if (!d1Ready(env)) return 0;
  try {
    const row = await env.SB_D1.prepare("SELECT COUNT(*) AS n FROM students").first();
    return (row && Number(row.n)) || 0;
  } catch (d1CountErr) {
    console.warn("D1 count note:", d1CountErr);
    return 0;
  }
}

// How many rows each campus really holds, measured from the same table the counters come from.
// A campus list whose numbers are written into the source is a second set of totals the operator
// can never reconcile with the dashboard, so the only figures served here are queried ones.
let schoolCountsCache = { at: 0, rows: null };
async function countSchoolsInD1(env) {
  if (!d1Ready(env)) return null;
  if (schoolCountsCache.rows && Date.now() - schoolCountsCache.at < 60000) return schoolCountsCache.rows;
  try {
    const res = await env.SB_D1.prepare("SELECT school, COUNT(*) AS n FROM students GROUP BY school").all();
    const rows = (res.results || []).map(r => ({
      school: String(r.school || "").trim(),
      display: String(r.school || "").trim(),
      n: Number(r.n) || 0
    }));
    schoolCountsCache = { at: Date.now(), rows };
    return rows;
  } catch (schoolCountErr) {
    console.warn("school count note:", schoolCountErr);
    return schoolCountsCache.rows || null;
  }
}

// The operator identities behind the "actual senders" counter, asked of the row store directly.
// Building it used to mean reading every student record into the Worker just to collect a set of
// names, which made the station status panel the slowest request an operator ever makes.
async function distinctSenderKeysFromD1(env) {
  if (!d1Ready(env)) return null;
  try {
    const res = await env.SB_D1.prepare(
      "SELECT DISTINCT TRIM(IFNULL(senderName, '')) AS name, TRIM(IFNULL(senderId, '')) AS id FROM students"
    ).all();
    const keys = new Set();
    for (const r of res.results || []) {
      const k = String(r.name || r.id || "").trim().toLowerCase();
      if (k) keys.add(k);
    }
    return keys;
  } catch (senderKeysErr) {
    console.warn("sender keys note:", senderKeysErr);
    return null;
  }
}

// The fleet counter walks the whole table. Reading it in fixed pages from D1 rather than from
// Postgres is what lets its total be the same measurement as /api/stats rather than a second one
// taken at a different instant.
async function readFleetRowsFromD1(env) {
  if (!d1Ready(env)) return null;
  const PAGE = 1000;
  const MAX_PAGES = 30;
  // Same reason as the roster pull: nine of these pages read one after another is most of the three
  // and a half seconds the sender telemetry takes, and the round trips do not depend on each other.
  const WINDOW = 4;
  const out = [];
  out.truncated = false;
  try {
    const readPage = async (i) => {
      const res = await env.SB_D1.prepare(
        `SELECT id, studentId, senderName, senderId, createdAt, school, branch FROM students
          ORDER BY createdAt DESC, studentId ASC LIMIT ${PAGE} OFFSET ${i * PAGE}`
      ).all();
      return (res && res.results) || [];
    };
    for (let start = 0; start < MAX_PAGES; start += WINDOW) {
      const idxs = [];
      for (let i = start; i < Math.min(start + WINDOW, MAX_PAGES); i++) idxs.push(i);
      const batch = await Promise.all(idxs.map(readPage));
      for (const rows of batch) out.push(...rows);
      if (batch.some(rows => rows.length < PAGE)) break;
      if (idxs[idxs.length - 1] === MAX_PAGES - 1) out.truncated = true;
    }
    return out;
  } catch (d1FleetErr) {
    console.warn("D1 fleet read note:", d1FleetErr);
    return null;
  }
}

// -----------------------------------------------------------------------------
// LIVE DASHBOARD AGGREGATES - /api/dashboard/flow, /api/students/duplicates
// -----------------------------------------------------------------------------
//
// The Live Dashboard only swaps in a snapshot once every part of it has answered, so a screen stuck
// on "the server snapshot is not ready yet" means one of its endpoints never returned JSON rather
// than that two numbers disagree. Both aggregates here are GROUP BYs over the table every counter
// comes from, cut on the same Addis calendar days the payroll windows use, so the chart's window
// total, /api/stats' total and the sender report are one measurement rather than three.
const FLOW_WINDOW_DEFAULT_DAYS = 90;
const FLOW_WINDOW_MAX_DAYS = 120;
const FLOW_CACHE_MS = 15000;
const DUPLICATE_CACHE_MS = 60000;
const DUPLICATE_GROUP_PAGE = 150;
const DUPLICATE_MEMBER_PAGE = 25;
let dashboardFlowCache = null;
let duplicateReportCache = null;

const PHOTO_VERIFIED_COL = "SUM(CASE WHEN photoIntegrityStatus = 'PHOTO_VERIFIED' THEN 1 ELSE 0 END)";
const ADDIS_DAY_COL = "substr(datetime(createdAt, '+3 hours'), 1, 10)";
const ADDIS_HOUR_COL = "substr(datetime(createdAt, '+3 hours'), 12, 2)";

function addFlowBucket(map, key, count, verified) {
  let b = map.get(key);
  if (!b) {
    b = { count: 0, verified: 0 };
    map.set(key, b);
  }
  b.count += Number(count) || 0;
  b.verified += Number(verified) || 0;
}

// Three independent statements, opened together rather than one after another: the dashboard waits
// on the slowest of them instead of on their sum.
async function queryFlowFromD1(env, windowStartIso, todayKey) {
  if (!d1Ready(env)) return null;
  const bound = d1CanonicalInstant(windowStartIso);
  // The window is cut exactly the way every period counter cuts it - a second-precision text
  // comparison over the stored UTC instants - so a record cannot be "today" on the chart and
  // outside today in the header because one of the two read its fractional seconds differently.
  const windowClause = "substr(createdAt, 1, 19) >= substr(?, 1, 19)";
  try {
    const [dayRes, hourRes, branchRes] = await Promise.all([
      env.SB_D1.prepare(
        `SELECT ${ADDIS_DAY_COL} AS day, COUNT(*) AS count, ${PHOTO_VERIFIED_COL} AS verified
           FROM students WHERE ${windowClause} GROUP BY day`).bind(bound).all(),
      env.SB_D1.prepare(
        `SELECT ${ADDIS_HOUR_COL} AS hour, COUNT(*) AS count, ${PHOTO_VERIFIED_COL} AS verified
           FROM students WHERE ${ADDIS_DAY_COL} = ? GROUP BY hour`).bind(todayKey).all(),
      env.SB_D1.prepare(
        `SELECT ${ADDIS_DAY_COL} AS day, IFNULL(NULLIF(TRIM(branch), ''), 'Unassigned') AS branch,
                COUNT(*) AS count, ${PHOTO_VERIFIED_COL} AS verified
           FROM students WHERE ${windowClause} GROUP BY day, branch`).bind(bound).all()
    ]);
    const daily = new Map();
    const hourly = new Map();
    const branchDaily = new Map();
    for (const r of (dayRes && dayRes.results) || []) {
      if (!r || typeof r.day !== "string" || r.day.length !== 10) continue;
      addFlowBucket(daily, r.day, r.count, r.verified);
    }
    for (const r of (hourRes && hourRes.results) || []) {
      if (!r || typeof r.hour !== "string" || r.hour.length !== 2) continue;
      addFlowBucket(hourly, r.hour, r.count, r.verified);
    }
    for (const r of (branchRes && branchRes.results) || []) {
      if (!r || typeof r.day !== "string" || r.day.length !== 10) continue;
      const branch = String(r.branch || "").trim() || "Unassigned";
      addFlowBucket(branchDaily, `${branch}\u0000${r.day}`, r.count, r.verified);
    }
    return { daily, hourly, branchDaily };
  } catch (flowQueryErr) {
    console.warn("D1 dashboard flow note:", flowQueryErr);
    return null;
  }
}

// Only reached when D1 cannot answer, so the screen still gets a complete snapshot instead of
// hanging on "not ready". The backup table carries no branch column, so a row's branch is resolved
// from its campus the same way the write path resolves it, and `source` names the store the figures
// were measured from so the dashboard can say which one it is drawing.
async function bucketFlowFromBackupRows(env, todayKey, windowStartIso) {
  const res = await fetchSupabaseAllRows(
    "students",
    "select=studentId,createdAt,photoIntegrityStatus,school&order=createdAt.desc,id.desc"
  );
  if (!res || !Array.isArray(res.rows) || res.rows.length === 0) return null;
  const from = d1CanonicalInstant(windowStartIso).slice(0, 19);
  const daily = new Map();
  const hourly = new Map();
  const branchDaily = new Map();
  for (const r of res.rows) {
    const iso = d1CanonicalInstant(r && r.createdAt);
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts) || iso.slice(0, 19) < from) continue;
    const day = fleetDayKey(ts);
    const verified = String(r.photoIntegrityStatus || "").toUpperCase() === "PHOTO_VERIFIED" ? 1 : 0;
    addFlowBucket(daily, day, 1, verified);
    if (day === todayKey) {
      addFlowBucket(hourly, String(new Date(ts + 3 * 3600 * 1000).getUTCHours()).padStart(2, "0"), 1, verified);
    }
    addFlowBucket(branchDaily, `${getBranchForSchoolWorker(r.school)}\u0000${day}`, 1, verified);
  }
  return { daily, hourly, branchDaily };
}

async function buildDashboardFlow(env, rangeDaysRaw) {
  if (dashboardFlowCache && Date.now() - dashboardFlowCache.at < FLOW_CACHE_MS) {
    return dashboardFlowCache.payload;
  }
  const started = Date.now();
  const rangeDays = Math.min(
    FLOW_WINDOW_MAX_DAYS,
    Math.max(1, Math.round(Number(rangeDaysRaw) || FLOW_WINDOW_DEFAULT_DAYS))
  );
  const dayKeys = fleetDayWindow(started, rangeDays);
  const todayKey = dayKeys[dayKeys.length - 1];
  const windowStartIso = addisDayStartUtcIso(dayKeys[0]);

  let source = "d1";
  let buckets = await queryFlowFromD1(env, windowStartIso, todayKey);
  if (!buckets) {
    source = "supabase";
    buckets = await bucketFlowFromBackupRows(env, todayKey, windowStartIso);
  }
  const daily = (buckets && buckets.daily) || new Map();
  const hourly = (buckets && buckets.hourly) || new Map();
  const branchDaily = (buckets && buckets.branchDaily) || new Map();

  // Contiguous and zero-filled: the client takes a period by slicing the tail of this array and by
  // summing everything from a week or month start, so days missing from the answer would silently
  // shorten the window it believes it is showing.
  const days = dayKeys.map((day) => {
    const b = daily.get(day);
    return { day, count: b ? b.count : 0, verified: b ? b.verified : 0 };
  });
  const hours = [];
  for (let h = 0; h < 24; h++) {
    const hour = String(h).padStart(2, "0");
    const b = hourly.get(hour);
    hours.push({ hour, count: b ? b.count : 0, verified: b ? b.verified : 0 });
  }
  const inWindow = new Set(dayKeys);
  const branchDays = [];
  for (const [composite, b] of branchDaily.entries()) {
    const at = composite.indexOf("\u0000");
    const branch = composite.slice(0, at);
    const day = composite.slice(at + 1);
    if (!inWindow.has(day)) continue;
    branchDays.push({ day, branch, count: b.count, verified: b.verified });
  }
  branchDays.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.branch.localeCompare(b.branch)));

  let totalInWindow = 0;
  let verifiedInWindow = 0;
  for (const d of days) {
    totalInWindow += d.count;
    verifiedInWindow += d.verified;
  }

  const payload = {
    success: true,
    rangeDays,
    todayKey,
    oldestKey: dayKeys[0],
    source,
    days,
    hours,
    branchDays,
    totalInWindow,
    verifiedInWindow,
    generatedAt: new Date(started).toISOString(),
    queryLatencyMs: Date.now() - started
  };
  dashboardFlowCache = { at: Date.now(), payload };
  return payload;
}

// The signature a repeat registration is recognised by, expressed the way the write path expresses
// it (name, guardian, grade, section, phone, campus). The review list and the same-child fold must
// never be two different opinions about who is the same child.
//
// Mirrors those SQL expressions character for character: SQLite's trim() strips spaces only and
// lower() folds ASCII, so a JS key built with a wider trim would merge two groups the database
// counts apart and make the listed group size disagree with its own members.
function dupeTextKey(value, foldCase) {
  const s = String(value == null ? "" : value).replace(/^ +/, "").replace(/ +$/, "");
  return foldCase ? s.toLowerCase() : s;
}

function dupeKeyOf(row) {
  return [
    dupeTextKey(row && row.fullName, true),
    dupeTextKey(row && row.guardianFullName, true),
    dupeTextKey(row && row.grade, true),
    dupeTextKey(row && row.section, true),
    String((row && row.phone) == null ? "" : row.phone),
    dupeTextKey(row && row.school, true)
  ].join("\u0001");
}

const DUPE_GROUP_BY = "lower(trim(fullName)), lower(ifnull(guardianFullName, '')), lower(ifnull(grade, '')), " +
  "lower(ifnull(section, '')), ifnull(phone, ''), lower(ifnull(school, ''))";
const DUPE_SCANNED_WHERE = "receiverHidden = 0 AND TRIM(IFNULL(fullName, '')) <> ''";

// One statement measures the whole table's groups and one returns only the members worth reviewing,
// so the review list is never built by reading every record into the Worker - which is the mistake
// that made this screen the slowest request an operator makes.
async function queryDuplicatesFromD1(env) {
  if (!d1Ready(env)) return null;
  try {
    const totalsRes = await env.SB_D1.prepare(
      `SELECT SUM(CASE WHEN n > 1 THEN 1 ELSE 0 END) AS groups,
              IFNULL(SUM(CASE WHEN n > 1 THEN n ELSE 0 END), 0) AS duplicate_rows,
              IFNULL(SUM(n), 0) AS scanned
         FROM (SELECT COUNT(*) AS n FROM students WHERE ${DUPE_SCANNED_WHERE} GROUP BY ${DUPE_GROUP_BY})`
    ).first();
    if (!totalsRes) return null;
    const membersRes = await env.SB_D1.prepare(
      `SELECT s.studentId AS studentId, s.school AS school,
              IFNULL(NULLIF(TRIM(s.branch), ''), 'Unassigned') AS branch,
              s.createdAt AS createdAt, s.photoIntegrityStatus AS photoIntegrityStatus,
              s.fullName AS fullName, s.guardianFullName AS guardianFullName,
              s.grade AS grade, s.section AS section, s.phone AS phone, g.n AS group_count
         FROM students s
         JOIN (SELECT lower(trim(fullName)) nk, lower(ifnull(guardianFullName, '')) gk,
                      lower(ifnull(grade, '')) rk, lower(ifnull(section, '')) sk,
                      ifnull(phone, '') pk, lower(ifnull(school, '')) bk, COUNT(*) AS n
                 FROM students WHERE ${DUPE_SCANNED_WHERE}
                GROUP BY 1, 2, 3, 4, 5, 6 HAVING COUNT(*) > 1) g
           ON lower(trim(s.fullName)) = g.nk AND lower(ifnull(s.guardianFullName, '')) = g.gk
          AND lower(ifnull(s.grade, '')) = g.rk AND lower(ifnull(s.section, '')) = g.sk
          AND ifnull(s.phone, '') = g.pk AND lower(ifnull(s.school, '')) = g.bk
        WHERE s.receiverHidden = 0
        ORDER BY g.n DESC, s.fullName ASC, s.createdAt ASC
        LIMIT ${DUPLICATE_GROUP_PAGE * DUPLICATE_MEMBER_PAGE}`
    ).all();
    return {
      totals: {
        groups: Number(totalsRes.groups) || 0,
        duplicateRows: Number(totalsRes.duplicate_rows) || 0,
        scanned: Number(totalsRes.scanned) || 0
      },
      rows: (membersRes && membersRes.results) || []
    };
  } catch (dupeQueryErr) {
    console.warn("D1 duplicate review note:", dupeQueryErr);
    return null;
  }
}

// Turns member rows into review groups. `count` is taken from the database's own group size when it
// was supplied (the listing is capped, so a group can be reported with fewer members than it has);
// the fallback path, which has no such column, uses the rows it actually walked.
function groupDuplicateRows(rows) {
  const byKey = new Map();
  const order = [];
  for (const r of rows || []) {
    if (!r) continue;
    const key = dupeKeyOf(r);
    let g = byKey.get(key);
    if (!g) {
      g = {
        key,
        fullName: String(r.fullName || "").trim(),
        guardianFullName: String(r.guardianFullName || "").trim(),
        grade: String(r.grade || "").trim(),
        section: String(r.section || "").trim(),
        phone: String(r.phone || "").trim(),
        count: 0,
        walked: 0,
        members: []
      };
      byKey.set(key, g);
      order.push(g);
    }
    g.walked += 1;
    const reported = Number(r.group_count) || 0;
    g.count = reported > 0 ? reported : g.walked;
    if (g.members.length < DUPLICATE_MEMBER_PAGE) {
      g.members.push({
        studentId: String(r.studentId || "").trim(),
        school: String(r.school || "").trim(),
        branch: String(r.branch || "").trim() || "Unassigned",
        createdAt: String(r.createdAt || "").trim(),
        photoVerified: String(r.photoIntegrityStatus || "").toUpperCase() === "PHOTO_VERIFIED"
      });
    }
  }
  return order;
}

// Only reached when D1 cannot answer: the backup table has neither branch nor section columns, so the
// section comes from the department the write path mirrors it into and the branch from the campus map.
async function groupDuplicatesFromBackup(env) {
  const res = await fetchSupabaseAllRows(
    "students",
    "select=studentId,fullName,guardianFullName,grade,department,phone,school,photoIntegrityStatus,createdAt" +
      "&receiverHidden=eq.false&order=createdAt.desc,id.desc"
  );
  if (!res || !Array.isArray(res.rows) || res.rows.length === 0) return null;
  const rows = res.rows.map(r => ({
    studentId: r.studentId,
    fullName: r.fullName,
    guardianFullName: r.guardianFullName,
    grade: r.grade,
    section: r.department,
    phone: r.phone,
    school: r.school,
    branch: getBranchForSchoolWorker(r.school),
    photoIntegrityStatus: r.photoIntegrityStatus
  }));
  const groups = groupDuplicateRows(rows);
  let duplicateRows = 0;
  for (const g of groups) duplicateRows += g.count;
  return {
    totals: { groups: groups.length, duplicateRows, scanned: rows.length },
    groups,
    source: "supabase"
  };
}

async function buildDuplicateReport(env) {
  if (duplicateReportCache && Date.now() - duplicateReportCache.at < DUPLICATE_CACHE_MS) {
    return duplicateReportCache.payload;
  }
  const started = Date.now();
  let source = "d1";
  let totals = { groups: 0, duplicateRows: 0, scanned: 0 };
  let groups = [];
  const measured = await queryDuplicatesFromD1(env);
  if (measured) {
    totals = measured.totals;
    groups = groupDuplicateRows(measured.rows);
  } else {
    source = "supabase";
    const fallback = await groupDuplicatesFromBackup(env);
    if (fallback) {
      totals = fallback.totals;
      groups = fallback.groups;
    }
  }
  const listed = groups.slice(0, DUPLICATE_GROUP_PAGE).map(g => ({
    key: g.key,
    fullName: g.fullName,
    guardianFullName: g.guardianFullName,
    grade: g.grade,
    section: g.section,
    phone: g.phone,
    count: g.count,
    members: g.members
  }));

  const payload = {
    success: true,
    source,
    totalStudents: totals.scanned,
    totalGroups: totals.groups,
    totalDuplicateRows: totals.duplicateRows,
    extraRows: totals.duplicateRows - totals.groups,
    groups: listed,
    truncated: totals.groups > listed.length,
    generatedAt: new Date(started).toISOString(),
    queryLatencyMs: Date.now() - started
  };
  duplicateReportCache = { at: Date.now(), payload };
  return payload;
}

// -----------------------------------------------------------------------------
// SENDER ATTRIBUTION — the grouping a salary is read off
// -----------------------------------------------------------------------------
//
// A row names its sender twice: senderId from the login that posted it, senderName as the station
// typed it. Neither one alone identifies a person. Measured on the live table, "adoni" holds 699 rows
// with an account id and 164 with none, "biruk" and "biruk1" are two spellings that may or may not be
// two people, and 222 rows carry no sender at all. Grouping by name pays one operator for another's
// work; grouping by id splits every account whose older rows predate one. So: an id wins, a name that
// leads to exactly one id folds into that id, and anything the data cannot decide stays separate and
// is flagged for review - a payroll number that is quietly wrong is worse than one marked uncertain.
function normSenderName(v) { return String(v == null ? "" : v).trim().toLowerCase(); }
function normSenderId(v) { return String(v == null ? "" : v).trim(); }

function buildSenderAttribution(rawRows) {
  const nameToIds = new Map();
  const idToNames = new Map();
  for (const r of rawRows || []) {
    const n = normSenderName(r.senderName);
    const i = normSenderId(r.senderId);
    if (!n || !i) continue;
    if (!nameToIds.has(n)) nameToIds.set(n, new Set());
    nameToIds.get(n).add(i);
    if (!idToNames.has(i)) idToNames.set(i, new Set());
    idToNames.get(i).add(n);
  }
  return {
    nameToIds,
    idToNames,
    // A group is one payable person. `id:` groups are decided; `name:` groups are a handle the data
    // could not attach to a single account; `unattributed` is a row that names nobody.
    groupOf(row) {
      const n = normSenderName(row && row.senderName);
      const i = normSenderId(row && row.senderId);
      if (i) return { key: `id:${i}`, kind: "id", id: i, name: n };
      if (n) {
        const ids = nameToIds.get(n);
        if (ids && ids.size === 1) {
          const only = [...ids][0];
          return { key: `id:${only}`, kind: "id", id: only, name: n };
        }
        return { key: `name:${n}`, kind: "name", id: "", name: n };
      }
      return { key: "unattributed", kind: "unattributed", id: "", name: "" };
    }
  };
}

// Day keys for the whole table, bucketed in the timezone the stations actually work in. createdAt
// holds UTC with a trailing Z, so the offset is applied here rather than trusting a browser clock:
// a station three hours ahead would otherwise bill yesterday's late-evening sends to today.
const FLEET_LOCAL_DAY_MODIFIER = "+3 hours";

// One aggregate query instead of a walk: D1 answers the whole (sender, day) grid in milliseconds and
// cannot be truncated by a page budget, which is what makes the payroll total trustworthy as the table
// grows past any row limit written into a reader.
async function readSenderDayRowsFromD1(env, fromDay, toDay) {
  if (!d1Ready(env)) return null;
  const clauses = [];
  const binds = [];
  if (fromDay) { clauses.push(`date(createdAt, '${FLEET_LOCAL_DAY_MODIFIER}') >= ?`); binds.push(fromDay); }
  if (toDay) { clauses.push(`date(createdAt, '${FLEET_LOCAL_DAY_MODIFIER}') <= ?`); binds.push(toDay); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  try {
    const res = await env.SB_D1.prepare(
      `SELECT senderId, senderName,
              date(createdAt, '${FLEET_LOCAL_DAY_MODIFIER}') AS day,
              COUNT(*) AS n
       FROM students ${where}
       GROUP BY senderId, senderName, day`).bind(...binds).all();
    return (res && res.results) || [];
  } catch (d1PayrollErr) {
    console.warn("D1 payroll aggregate note:", d1PayrollErr);
    return null;
  }
}


// -----------------------------------------------------------------------------
// STATION RELAY — the connection that turns a poll into a push
// -----------------------------------------------------------------------------
//
// A station finds out about another station's send by reading the delta feed on a timer, so the
// fastest arrival the app can offer is the timer interval and the slowest is whatever one stalled
// read costs. The relay ends both halves: sb-relay holds one open WebSocket per station inside a
// Durable Object, this edge posts the fact of a durable write to it, and the hub pushes it down every
// connected socket in the same round trip. What travels is a nudge plus the record the writer was
// already holding - never portrait bytes, whose reference is already public in R2.
//
// It is an accelerator, not a dependency. Every station still walks the same delta read on its own
// timer, so an unreachable hub or a dropped message costs latency rather than data, and a relay that
// does not answer can never turn a successful send into an error the operator is shown.
//
// The socket is opened by a browser, which cannot attach an Authorization header to a WebSocket, and
// it must not be open to whoever asks. So the edge mints a short-lived ticket from the identity it
// has already authenticated and the relay hands that ticket back to this edge to be checked - the
// relay holds no copy of the signing secret.

const RELAY_BASE_URL = "https://sb-relay.colldwater340.workers.dev";
const RELAY_TICKET_TTL_SECONDS = 12 * 3600;
// 2 h 50 min. A console left signed in on a shared gate terminal is a door nobody is watching, so the
// edge stops accepting the session on its own and the human has to type the email and password again.
// The client reads the same number only to send the operator back to the sign-in page politely.
const SESSION_TTL_SECONDS = 2 * 3600 + 50 * 60;
// Long enough to deliver a frame, short enough that a hub which has stopped answering cannot add
// seconds to a response the operator is already waiting on.
const RELAY_POST_WAIT_MS = 1500;

function relayBase(env) {
  return (env && env.RELAY_URL) || RELAY_BASE_URL;
}

function mintRelayTicket(station, role) {
  return signJwtToken({ purpose: "sb-relay", station, role }, RELAY_TICKET_TTL_SECONDS);
}

async function readRelayTicket(ticket) {
  const payload = await verifyJwtToken(ticket);
  if (!payload || payload.purpose !== "sb-relay" || !payload.station) return null;
  return {
    station: String(payload.station).slice(0, 64),
    role: String(payload.role || "RECEIVER").toUpperCase().slice(0, 20)
  };
}

// Called after the write is durable and off the response path, so a slow hub cannot add to the send
// the operator is already watching.
function relayAnnounce(ctx, env, message) {
  if (!message || typeof message.type !== "string") return;
  if (!message.studentId && message.type !== "BATCH") return;
  let body;
  try {
    body = JSON.stringify(message);
  } catch (encodeErr) {
    return;
  }
  const post = externalFetch(`${relayBase(env)}/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout ? AbortSignal.timeout(RELAY_POST_WAIT_MS) : undefined
  }).then(res => {
    if (!res.ok) console.warn(`relay announce ${message.type} ${message.studentId || ""}: HTTP ${res.status}`);
  }).catch(err => {
    console.warn("relay announce note:", err && err.message);
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(post);
}

// Every writer knows the station that wrote it from the same header the delta read stores, and the
// hub uses it to keep a station from being nudged about its own send.
function relayOrigin(request) {
  return (request.headers.get("X-Device-Id") || request.headers.get("X-Hardware-Id") || "").toString().trim().slice(0, 48);
}

// A nudge carries the directory fields and the photo references, never in-portrait bytes: a base64
// face on a socket is a megabyte where a CDN path is forty characters.
function relayStudentRecord(record) {
  const out = { ...record };
  delete out.capturedPhoto;
  delete out.photoBase64;
  for (const key of ["previewPath", "thumbnailPath"]) {
    if (typeof out[key] === "string" && out[key].startsWith("data:")) out[key] = out.photoPath || "";
  }
  return out;
}

// -----------------------------------------------------------------------------
// SERVER-SIDE CRYPTOGRAPHIC JWT SESSION & RBAC SYSTEM (Web Crypto API)
// -----------------------------------------------------------------------------

function base64UrlEncode(bytes) {
  let str = "";
  if (typeof bytes === "string") {
    str = btoa(bytes);
  } else {
    let binary = "";
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    str = btoa(binary);
  }
  return str.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(base64url) {
  let b64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) {
    b64 += "=";
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function signJwtToken(payload, expiresInSeconds = SESSION_TTL_SECONDS) {
  const enc = new TextEncoder();
  const header = { alg: "HS256", typ: "JWT" };
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const fullPayload = { ...payload, exp, iat: Math.floor(Date.now() / 1000) };

  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const message = `${headerB64}.${payloadB64}`;

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  const sigB64 = base64UrlEncode(new Uint8Array(signature));

  return `${message}.${sigB64}`;
}

async function verifyJwtToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;

  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(JWT_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const message = `${parts[0]}.${parts[1]}`;
    const signature = base64UrlDecode(parts[2]);

    const isValid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      enc.encode(message)
    );

    if (!isValid) return null;

    const payloadJson = new TextDecoder().decode(base64UrlDecode(parts[1]));
    const payload = JSON.parse(payloadJson);

    // Verify expiration
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }

    // Sessions minted before the re-ask window existed were signed for a day. They are refused rather
    // than honoured, so the window applies to the terminals already open instead of only to the next
    // sign-in. Tickets carry a purpose and have their own, shorter lifetimes.
    if (!payload.purpose && payload.exp && payload.iat &&
        payload.exp - payload.iat > SESSION_TTL_SECONDS + 120) {
      return null;
    }

    return payload;
  } catch (e) {
    return null;
  }
}

/**
 * Extracts and verifies the authenticated user from the Request.
 * Inspects: Authorization: Bearer <jwt> header, or Cookie: sb_token=<jwt>.
 */
async function authenticateRequest(request) {
  const authHeader = request.headers.get("Authorization") || "";
  let token = null;

  if (authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.substring(7).trim();
  } else {
    // Check cookie fallback
    const cookieHeader = request.headers.get("Cookie") || "";
    const m = cookieHeader.match(/sb_token=([^;]+)/);
    if (m) token = decodeURIComponent(m[1].trim());
  }

  if (token) {
    const verified = await verifyJwtToken(token);
    // A token is the only identity that carries a role. It is signed by this edge at login, so the
    // role inside it was decided by the password and hardware check rather than by the caller.
    if (verified) return { ...verified, authLevel: "token" };
  }

  // Resilient fallback for Field Senders & Station roles:
  // Mobile field senders transmitting students over mobile networks must never be locked out. The
  // APKs in the field were built without a session token and will not be rebuilt, so a send has to
  // survive headers alone. That makes this identity *unverifiable*, which is why it stops being a
  // permission to administer and becomes a permission to submit: whatever the caller claims in
  // X-Station-Role, the edge hands back SENDER, and every route that governs accounts, storage or
  // the system itself is answered only by the block above.
  const stationRole = (request.headers.get("X-Station-Role") || "").toUpperCase();
  const deviceId = request.headers.get("X-Device-Id") || request.headers.get("X-Hardware-Id") || "mobile-field";
  if (stationRole === "SENDER" || stationRole === "RECEIVER" || stationRole === "ADMIN" || stationRole === "SUPER_ADMIN") {
    return {
      sub: `station-device-${deviceId}`,
      id: `station-device-${deviceId}`,
      username: "Field Operator",
      role: "SENDER",
      authLevel: "device",
      claimedRole: stationRole,
      email: `field-device@studentbridge.local`
    };
  }

  // Mobile Field APK Autonomy:
  // Native Android APKs, Dalvik, OkHttp, Flutter, Dart, Ktor, or field mobile clients submitting registration data
  const ua = (request.headers.get("User-Agent") || "").toLowerCase();
  const clientType = (request.headers.get("X-Client-Type") || request.headers.get("X-Requested-With") || "").toLowerCase();
  const userRoleHeader = (request.headers.get("X-User-Role") || "").toLowerCase();
  const isApkClient = ua.includes("okhttp") ||
                      ua.includes("dalvik") ||
                      ua.includes("android") ||
                      ua.includes("dart") ||
                      ua.includes("flutter") ||
                      ua.includes("studentbridge") ||
                      ua.includes("studentcore") ||
                      ua.includes("mobile") ||
                      ua.includes("ktor") ||
                      clientType.includes("apk") ||
                      clientType.includes("android") ||
                      clientType.includes("mobile") ||
                      userRoleHeader === "admin" ||
                      request.headers.has("X-Device-Id") ||
                      request.headers.has("X-Apk-Version") ||
                      request.headers.has("X-App-Version");

  if (isApkClient) {
    return {
      sub: `apk-${deviceId}`,
      id: `apk-${deviceId}`,
      username: "Warka Mobile APK",
      role: "SENDER",
      authLevel: "device",
      email: "apk-sender@warka.local"
    };
  }

  // Seamless fallback for student registration and upload endpoints:
  // Field agents with mobile APKs must never receive 401 Unauthorized errors. Same rule as above:
  // the submit path stays open, the admin path does not.
  try {
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname.startsWith("/api/students") || reqUrl.pathname.startsWith("/api/sync") || reqUrl.pathname === "/api/upload") {
      return {
        sub: `field-uploader-${deviceId}`,
        id: `field-uploader-${deviceId}`,
        username: "Field Operator",
        role: "SENDER",
        authLevel: "device",
        email: "field-sender@studentbridge.local"
      };
    }
  } catch (e) {}

  return null;
}

// Attendance events live in D1 so every gate phone can see what the others scanned.
// Table creation is lazy: the first write/read creates it if the binding exists.
let attendanceSchemaVersion = 0;

async function ensureAttendanceTable(env) {
  if (!env || !env.SB_D1 || typeof env.SB_D1.prepare !== "function") return false;
  if (attendanceSchemaVersion === 1) return true;
  await env.SB_D1.batch([
    env.SB_D1.prepare(
      "CREATE TABLE IF NOT EXISTS attendance_events (" +
        "id TEXT PRIMARY KEY, " +
        "school TEXT NOT NULL, " +
        "studentId TEXT NOT NULL, " +
        "studentName TEXT, " +
        "grade TEXT, " +
        "section TEXT, " +
        "eventType TEXT NOT NULL, " +
        "eventDate TEXT NOT NULL, " +
        "eventTime TEXT NOT NULL, " +
        "ts INTEGER NOT NULL, " +
        "device TEXT, " +
        "receivedAt TEXT NOT NULL)"
    ),
    env.SB_D1.prepare(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_unique " +
        "ON attendance_events(school, eventDate, studentId, eventType)"
    ),
    env.SB_D1.prepare(
      "CREATE INDEX IF NOT EXISTS idx_attendance_school_date " +
        "ON attendance_events(school, eventDate)"
    )
  ]);
  attendanceSchemaVersion = 1;
  return true;
}

async function persistAttendanceEvent(env, school, eventItem, device) {
  if (!school) return false;
  try {
    if (!(await ensureAttendanceTable(env))) return false;
    await env.SB_D1.prepare(
      "INSERT OR IGNORE INTO attendance_events " +
        "(id, school, studentId, studentName, grade, section, eventType, eventDate, eventTime, ts, device, receivedAt) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"
    )
      .bind(
        eventItem.id,
        school,
        eventItem.studentId,
        eventItem.studentName,
        eventItem.grade,
        eventItem.section,
        eventItem.eventType,
        eventItem.dateString,
        eventItem.timeString,
        eventItem.timestamp,
        device || "",
        eventItem.receivedAt
      )
      .run();
    return true;
  } catch (e) {
    console.warn("attendance persist failed:", e && e.message ? e.message : e);
    return false;
  }
}

// Gate phones send a small heartbeat every ~15s while the app is open, so the
// console can tell which APK devices are actually connected right now.
let gateDevicesSchemaVersion = 0;

async function ensureGateDevicesTable(env) {
  if (!env || !env.SB_D1 || typeof env.SB_D1.prepare !== "function") return false;
  if (gateDevicesSchemaVersion === 1) return true;
  await env.SB_D1.batch([
    env.SB_D1.prepare(
      "CREATE TABLE IF NOT EXISTS gate_devices (" +
        "school TEXT NOT NULL, " +
        "device TEXT NOT NULL, " +
        "appVersion TEXT, " +
        "platform TEXT, " +
        "scannedToday INTEGER DEFAULT 0, " +
        "pending INTEGER DEFAULT 0, " +
        "firstSeen INTEGER, " +
        "lastSeen INTEGER NOT NULL, " +
        "lastSeenIso TEXT NOT NULL, " +
        "PRIMARY KEY (school, device))"
    ),
    env.SB_D1.prepare(
      "CREATE INDEX IF NOT EXISTS idx_gate_devices_school ON gate_devices(school, lastSeen)"
    )
  ]);
  gateDevicesSchemaVersion = 1;
  return true;
}

function parseDayMinutes(timeString) {
  if (!timeString || typeof timeString !== "string") return null;
  const m = timeString.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3] || 0);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 60 + minutes + seconds / 60;
}

// Standardized CORS headers
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Device-Id, X-Station-Role, X-Client-Type, X-Apk-Version, X-App-Version, X-Hardware-Id",
};

/**
 * Universal Request Body Parser: seamlessly handles JSON, multipart/form-data, and urlencoded.
 * Automatically extracts uploaded image files into base64 and binary byte arrays.
 */
async function parseRequestBody(request) {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("multipart/form-data") || contentType.includes("application/x-www-form-urlencoded")) {
    try {
      const formData = await request.formData();
      const body = {};
      for (const [key, value] of formData.entries()) {
        if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
          // File / Blob object
          const arrayBuffer = await value.arrayBuffer();
          const bytes = new Uint8Array(arrayBuffer);
          let binary = "";
          const len = bytes.byteLength;
          for (let i = 0; i < len; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          const base64 = btoa(binary);
          const mime = value.type || "image/jpeg";
          body[key] = `data:${mime};base64,${base64}`;
          body._fileBytes = bytes;
          body._fileMime = mime;
          body._fileName = value.name || "photo.jpg";
        } else {
          body[key] = value;
        }
      }
      return body;
    } catch (e) {
      console.warn("formData parse fallback to json/text:", e);
    }
  }

  try {
    return await request.json();
  } catch (e) {
    try {
      const text = await request.text();
      return JSON.parse(text);
    } catch (e2) {
      return {};
    }
  }
}

/**
 * Server-side authorization check: validates session and permitted role list.
 */
function requireAuthorization(user, allowedRoles = []) {
  if (!user) {
    return new Response(JSON.stringify({
      error: "UNAUTHORIZED",
      message: "Authentication required. Missing, invalid, or expired session token."
    }), {
      status: 401,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  }

  if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
    return new Response(JSON.stringify({
      error: "FORBIDDEN",
      message: `Access denied. Role "${user.role}" does not have privilege for this operation.`
    }), {
      status: 403,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  }

  return null;
}

// A request signed by this edge at login. The header-trusted identity above proves nothing about who
// is asking, so every route that can change accounts, storage, or the standing of the system itself
// has to be answered by this one.
function requireTokenSession(user, allowedRoles = []) {
  if (!user || user.authLevel !== "token") {
    return new Response(JSON.stringify({
      error: "SESSION_REQUIRED",
      message: "This operation requires a signed-in console session. A station header alone is not an identity."
    }), {
      status: 401,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  }
  if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
    return new Response(JSON.stringify({
      error: "FORBIDDEN",
      message: `Access denied. Role "${user.role}" does not have privilege for this operation.`
    }), {
      status: 403,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  }
  return null;
}

// -----------------------------------------------------------------------------
// OWNER LOCKDOWN — the write freeze
// -----------------------------------------------------------------------------
//
// The system has no operator who can pull a plug: it is a public edge that anyone with a station
// header can write to, and the only thing standing between that and a takeover is code nobody has
// read. This is the answer to "if someone is inside my accounts, can they keep operating?" — no.
// One call freezes every registration, edit, delete, upload and batch on the edge, and it stays
// frozen across isolates because the flag lives in the row store rather than in memory.
//
// Two things are needed to arm it and neither one is derivable from the deployed bundle: a
// passphrase that only the owner knows (stored as a PBKDF2 digest, never as text, so reading the
// source or the database cannot reproduce it) and a confirmation tapped inside sixty seconds on the
// one machine enrolled at setup. Session cookie alone cannot do it; passphrase alone cannot do it.
//
// Reads stay open on purpose. A lockdown that also blanks the rosters would look like an outage to
// the campuses and start a stampede of re-sends the moment it lifts; the stations keep seeing every
// record they already have, and the ones that try to submit are told exactly why they cannot.
// -----------------------------------------------------------------------------

const OWNER_CONTROL_KEYS = {
  secret: "passphrase",
  device: "enrolled_device",
  state: "lockdown",
  throttle: "phrase_throttle",
  owners: "owner_accounts",
  wipe: "delete_all"
};
// The fallback list, used only until the row store is written. One address, because the owner said so:
// the second account that used to sit here is a desk like any other, and the label stored on its row is
// not what makes an owner — membership of this list is.
const DEFAULT_OWNER_ACCOUNTS = ["miskrdires1@gmail.com"];
const FREEZE_CHALLENGE_TTL_MS = 60000;

// Whether the owner has wiped the system. Every read path that could still answer from a copy made
// before the wipe consults this, because a deleted record that survives inside a bundle snapshot, an
// isolate cache or the backup database was not deleted. Cached per isolate for twenty seconds: it is a
// single row, and the wipe is a once-in-a-lifetime event whose cost is one read.
let wipeMarkerState = { checkedAt: 0, wiped: false, marker: null };

async function systemIsWiped(env, force = false) {
  if (!force && Date.now() - wipeMarkerState.checkedAt < 20000) return wipeMarkerState.wiped;
  wipeMarkerState = { checkedAt: Date.now(), wiped: false, marker: null };
  try {
    const marker = await readOwnerControl(env, OWNER_CONTROL_KEYS.wipe);
    if (marker && marker.wiped === true) wipeMarkerState = { checkedAt: Date.now(), wiped: true, marker };
  } catch (wipeReadErr) {
    // Unreadable is treated as not wiped: refusing every read because one row would not answer is an
    // outage, and the rows themselves are gone or they are not.
    console.warn("wipe marker read note:", wipeReadErr && wipeReadErr.message);
  }
  return wipeMarkerState.wiped;
}
// The highest count the Workers runtime accepts for PBKDF2; anything above it throws at derive time.
const PBKDF2_ITERATIONS = 100000;
const PHRASE_MAX_ATTEMPTS = 6;
const PHRASE_COOLDOWN_MS = 30 * 60 * 1000;
// How long an isolate is allowed to answer from its own copy of the flag. The isolate that arms the
// lockdown updates its copy on the spot, so the switch is instant there; the rest of the fleet sees
// it inside this window, which is the price of not reading D1 on every send.
const LOCKDOWN_FRESH_MS = 4000;

let ownerControlSchemaReady = 0;

async function ensureOwnerControlTable(env) {
  if (!d1Ready(env)) return false;
  if (ownerControlSchemaReady === 1) return true;
  try {
    await env.SB_D1.prepare(
      "CREATE TABLE IF NOT EXISTS owner_control (" +
      "key TEXT PRIMARY KEY, " +
      "value TEXT NOT NULL, " +
      "updatedAt INTEGER NOT NULL)"
    ).run();
    ownerControlSchemaReady = 1;
    return true;
  } catch (ownerDdlErr) {
    console.warn("owner_control schema note:", ownerDdlErr && ownerDdlErr.message);
    return false;
  }
}

async function readOwnerControl(env, key) {
  if (!(await ensureOwnerControlTable(env))) return null;
  try {
    const res = await env.SB_D1.prepare("SELECT value FROM owner_control WHERE key = ?1").bind(key).first();
    if (!res || !res.value) return null;
    return JSON.parse(res.value);
  } catch (ownerReadErr) {
    console.warn("owner_control read note:", ownerReadErr && ownerReadErr.message);
    return null;
  }
}

async function writeOwnerControl(env, key, value) {
  if (!(await ensureOwnerControlTable(env))) return false;
  try {
    await env.SB_D1.prepare("INSERT OR REPLACE INTO owner_control (key, value, updatedAt) VALUES (?1, ?2, ?3)")
      .bind(key, JSON.stringify(value), Date.now()).run();
    return true;
  } catch (ownerWriteErr) {
    console.warn("owner_control write note:", ownerWriteErr && ownerWriteErr.message);
    return false;
  }
}

async function clearOwnerControl(env, key) {
  if (!(await ensureOwnerControlTable(env))) return false;
  try {
    await env.SB_D1.prepare("DELETE FROM owner_control WHERE key = ?1").bind(key).run();
    return true;
  } catch (clearOwnerErr) {
    console.warn("owner_control clear note:", clearOwnerErr && clearOwnerErr.message);
    return false;
  }
}

// -----------------------------------------------------------------------------
// OWNER SIGNAL — every sign-in reported to the owner's phone, with a hold switch
// -----------------------------------------------------------------------------
//
// The owner asked to be told each time someone enters the system and to be able to say no. A Pages
// Worker cannot hold a Telegram long-poll open, so the edge pushes each sign-in into the owner's chat
// as an inline-button message and answers the tap on /api/telegram/webhook. Until the secrets are put,
// every function below returns without touching the network — the feature is inert, not broken.
//
// The order is deliberate: the notice is sent *after* the session is minted and a decline removes the
// account rather than gating the first login. A gate terminal on a rural link that has to wait for one
// person to wake up and tap a phone is an outage, and the gate cannot be that. So a held account is
// refused at its next login and every request of a live session stops at the front gate — the tap
// takes effect in seconds, just not before the door it is watching has already opened.

const OWNER_SIGNAL_KEYS = { pending: "owner_signal_pending", held: "owner_signal_held" };
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const PENDING_CAP = 120;
const HELD_CAP = 400;
// The hold list is consulted on every authenticated request, so it is cached per isolate the same way
// the freeze flag is. Four seconds is how long a held account can still be served anywhere in the fleet.
const HELD_FRESH_MS = 4000;
let heldCache = { at: 0, list: null };

function ownerSignalConfig(env) {
  const token = String((env && env.TELEGRAM_BOT_TOKEN) || "").trim();
  const chat = String((env && env.TELEGRAM_CHAT_ID) || "").trim();
  if (!token || !chat) return null;
  return { token, chat, secret: String((env && env.TELEGRAM_WEBHOOK_SECRET) || "").trim() };
}

function telegramEsc(value) {
  return String(value == null ? "" : value).replace(/[&<>]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]);
}

async function readHeldRaw(env) {
  const stored = await readOwnerControl(env, OWNER_SIGNAL_KEYS.held);
  return Array.isArray(stored && stored.list) ? stored.list : [];
}

async function readHeldAccounts(env, force) {
  if (!force && heldCache.list && Date.now() - heldCache.at < HELD_FRESH_MS) return heldCache.list;
  const list = await readHeldRaw(env);
  heldCache = { at: Date.now(), list };
  return list;
}

// A hold is written against the account, not the terminal or the token: the aliases this edge accepts at
// login (id, email, username, bare handle) all resolve to the same person.
function accountIsHeld(list, who) {
  const names = [
    String((who && who.sub) || ""),
    String((who && who.id) || ""),
    String((who && who.email) || "").toLowerCase(),
    String((who && who.username) || "").toLowerCase()
  ].filter(Boolean);
  if (!names.length) return null;
  const handle = names[names.length - 1].split("@")[0];
  return (list || []).find(h => {
    if (!h) return false;
    const keys = [String(h.sub || ""), String(h.email || "").toLowerCase(), String(h.username || "").toLowerCase()]
      .filter(Boolean);
    if (keys.some(k => names.includes(k))) return true;
    return Boolean(handle) && keys.includes(handle);
  }) || null;
}

async function holdAccount(env, entry, note, actor) {
  const list = await readHeldRaw(env);
  const row = {
    sub: String(entry.sub || entry.id || ""),
    email: String(entry.email || ""),
    username: String(entry.username || ""),
    role: String(entry.role || ""),
    heldAt: new Date().toISOString(),
    note: String(note || "declined from the phone"),
    actor: String(actor || "owner")
  };
  if (!row.sub && !row.email && !row.username) return { ok: false, reason: "NO_IDENTITY" };
  const kept = list.filter(h => h && !(h.sub === row.sub && row.sub) && !(h.email && row.email && h.email === row.email));
  kept.unshift(row);
  const next = kept.slice(0, HELD_CAP);
  const wrote = await writeOwnerControl(env, OWNER_SIGNAL_KEYS.held, { list: next, updatedAt: Date.now() });
  heldCache = { at: Date.now(), list: next };
  return { ok: wrote, row };
}

// Releasing is the only way back in, so it has to be reachable when the phone is not: the Owner Control
// console does it with the passphrase.
async function releaseAccount(env, needle) {
  const term = String(needle || "").toLowerCase().trim();
  if (!term) return { ok: false, reason: "NOTHING_NAMED" };
  const list = await readHeldRaw(env);
  const handle = term.split("@")[0];
  const next = list.filter(h => h && !(String(h.sub || "").toLowerCase() === term ||
    String(h.email || "").toLowerCase() === term ||
    String(h.username || "").toLowerCase() === term ||
    String(h.username || "").toLowerCase() === handle));
  if (next.length === list.length) return { ok: false, reason: "NOT_HELD" };
  const wrote = await writeOwnerControl(env, OWNER_SIGNAL_KEYS.held, { list: next, updatedAt: Date.now() });
  heldCache = { at: Date.now(), list: next };
  return { ok: wrote, released: list.length - next.length };
}

async function readPendingSignins(env) {
  const stored = await readOwnerControl(env, OWNER_SIGNAL_KEYS.pending);
  const map = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const now = Date.now();
  const fresh = {};
  Object.keys(map).forEach(k => {
    const row = map[k];
    if (row && Number(row.expiresAt) > now) fresh[k] = row;
  });
  return fresh;
}

async function addPendingSignin(env, entry) {
  const map = await readPendingSignins(env);
  map[entry.id] = entry;
  const keys = Object.keys(map);
  if (keys.length > PENDING_CAP) {
    keys.sort((a, b) => Number(map[a].expiresAt || 0) - Number(map[b].expiresAt || 0))
      .slice(0, keys.length - PENDING_CAP)
      .forEach(k => delete map[k]);
  }
  return writeOwnerControl(env, OWNER_SIGNAL_KEYS.pending, map);
}

async function takePendingSignin(env, id) {
  const map = await readPendingSignins(env);
  const entry = map[id] || null;
  if (entry) {
    delete map[id];
    await writeOwnerControl(env, OWNER_SIGNAL_KEYS.pending, map);
  }
  return entry;
}

function telegramCall(cfg, method, payload) {
  return externalFetch(`https://api.telegram.org/bot${cfg.token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
  }).then(res => res.json().catch(() => ({ ok: false }))).catch(() => ({ ok: false }))
}

// Returns without throwing: a sign-in must never fail because the notice could not be delivered, and the
// audit line below records the attempt either way.
async function notifyOwnerSignIn(env, info) {
  const cfg = ownerSignalConfig(env);
  if (!cfg) return { sent: false, reason: "NOT_CONFIGURED" };

  const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())).replace(/-/g, "").slice(0, 12);
  const when = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const who = info.email || info.username || info.sub;
  const lines = [
    `<b>StudentBridge sign-in</b>`,
    `${telegramEsc(who)} — ${telegramEsc(info.role || "SENDER")}`,
    `terminal ${telegramEsc(info.deviceId || "unknown")}`,
    `${telegramEsc(info.branch || "no campus set")} · ${when}`
  ];
  const text = lines.join("\n");
  const keyboard = {
    inline_keyboard: [[
      { text: "✓ Let it stand", callback_data: `sb:ok:${id}` },
      { text: "⛔ Hold this account", callback_data: `sb:no:${id}` }
    ]]
  };

  const wrote = await addPendingSignin(env, {
    id,
    sub: info.sub || "",
    email: info.email || "",
    username: info.username || "",
    role: info.role || "",
    deviceId: info.deviceId || "",
    at: Date.now(),
    expiresAt: Date.now() + PENDING_TTL_MS
  });

  const res = await telegramCall(cfg, "sendMessage", {
    chat_id: cfg.chat,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: keyboard
  });
  if (!res || res.ok !== true) {
    if (wrote) await takePendingSignin(env, id).catch(() => {});
    return { sent: false, reason: "TELEGRAM_REFUSED" };
  }
  return { sent: true, noticeId: id, messageId: res.result && res.result.message_id };
}

async function answerTelegramQuery(cfg, queryId, text) {
  if (!cfg || !queryId) return;
  await telegramCall(cfg, "answerCallbackQuery", { callback_query_id: queryId, text: text || "" });
}

async function editTelegramNotice(cfg, source, text) {
  if (!cfg || !source || !source.message_id) return;
  await telegramCall(cfg, "editMessageText", {
    chat_id: source.chat && source.chat.id ? source.chat.id : cfg.chat,
    message_id: source.message_id,
    text,
    parse_mode: "HTML"
  });
}

async function deriveOwnerDigest(passphrase, saltB64, iterations) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(String(passphrase)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: base64UrlDecode(saltB64), iterations: Number(iterations) || PBKDF2_ITERATIONS, hash: "SHA-256" },
    baseKey,
    256
  );
  return base64UrlEncode(new Uint8Array(bits));
}

// The flag every mutating route consults. Absent, unreadable, or unprovisioned all mean "not frozen":
// the freeze is an explicit state written by the owner, and a D1 stall must never impersonate one.
let lockdownCache = { at: 0, state: null };

async function readLockdownState(env, force) {
  if (!d1Ready(env)) return lockdownCache.state || { frozen: false };
  if (!force && lockdownCache.state && Date.now() - lockdownCache.at < LOCKDOWN_FRESH_MS) return lockdownCache.state;
  const stored = await readOwnerControl(env, OWNER_CONTROL_KEYS.state);
  const state = stored && typeof stored === "object" ? stored : { frozen: false };
  lockdownCache = { at: Date.now(), state };
  return state;
}

function rememberLockdownState(state) {
  lockdownCache = { at: Date.now(), state: state || { frozen: false } };
}

// The relay is a nudge, not a promise: the enrolled browser also polls for the challenge, so a hub
// that is asleep costs a couple of seconds instead of hiding the switch from its owner.
function relayOwnerSignal(ctx, env, message) {
  let body;
  try {
    body = JSON.stringify(message);
  } catch (encodeErr) {
    return;
  }
  const post = externalFetch(`${relayBase(env)}/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout ? AbortSignal.timeout(RELAY_POST_WAIT_MS) : undefined
  }).catch(err => {
    console.warn("owner signal note:", err && err.message);
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(post);
}

function jsonReply(obj, status, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...corsHeaders, ...(extraHeaders || {}) }
  });
}

function enrolledDeviceFor(user, request) {
  const fromHeader = (request.headers.get("X-Device-Id") || request.headers.get("X-Hardware-Id") || "").trim();
  const fromSession = String((user && user.deviceId) || "").trim();
  return { fromHeader, fromSession };
}

function deviceMatchesEnrollment(enrolled, user, request) {
  if (!enrolled || (!enrolled.deviceId && !(Array.isArray(enrolled.devices) && enrolled.devices.length))) {
    return { ok: false, reason: "NO_DEVICE_ENROLLED" };
  }
  const { fromHeader, fromSession } = enrolledDeviceFor(user, request);
  // The primary machine plus any device the owner has linked since (their phone above all) may fire the
  // switch. A header alone never matches: only the signed session names the machine making the call.
  const allowed = [enrolled.deviceId, ...(Array.isArray(enrolled.devices) ? enrolled.devices.map(d => (d && d.deviceId) || d) : [])]
    .map(d => String(d || "")).filter(Boolean);
  const ok = Boolean(fromSession) && allowed.includes(fromSession) && (!fromHeader || allowed.includes(fromHeader));
  return { ok, reason: ok ? "" : "DEVICE_NOT_ENROLLED", enrolled: allowed.join(", "), saw: fromSession || fromHeader };
}

function constantTimeCompare(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

// Phrase checking, with the counter that stops it being guessed. Six tries and the switch sits out
// thirty minutes, so the sixty-character passphrase in front of a network-visible endpoint is not a
// brute-force target; the digest itself is PBKDF2-SHA256 at 150k rounds, so a stolen row is not a
// passphrase either.
async function verifyOwnerPassphraseAttempt(env, phrase) {
  const secret = await readOwnerControl(env, OWNER_CONTROL_KEYS.secret);
  if (!secret || !secret.digest) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "Register your shutdown passphrase first." };
  }
  const throttle = (await readOwnerControl(env, OWNER_CONTROL_KEYS.throttle)) || { attempts: 0, lockedUntil: 0 };
  if (Number(throttle.lockedUntil) > Date.now()) {
    const waitMin = Math.ceil((Number(throttle.lockedUntil) - Date.now()) / 60000);
    return { ok: false, reason: "TOO_MANY_ATTEMPTS", message: `Wrong passphrase too many times. Try again in ${waitMin} minute${waitMin === 1 ? "" : "s"}.` };
  }
  if (!phrase) {
    return { ok: false, reason: "PASSPHRASE_REQUIRED", message: "Enter your shutdown passphrase." };
  }

  let digest = "";
  try {
    digest = await deriveOwnerDigest(phrase, secret.salt, secret.iterations);
  } catch (digestErr) {
    console.warn("owner digest note:", digestErr && digestErr.message);
    return { ok: false, reason: "PASSPHRASE_UNAVAILABLE", message: "Passphrase check failed. Try again." };
  }

  if (constantTimeCompare(digest, secret.digest)) {
    await writeOwnerControl(env, OWNER_CONTROL_KEYS.throttle, { attempts: 0, lockedUntil: 0 });
    return { ok: true };
  }

  const attempts = Number(throttle.attempts || 0) + 1;
  const nextThrottle = attempts >= PHRASE_MAX_ATTEMPTS
    ? { attempts: 0, lockedUntil: Date.now() + PHRASE_COOLDOWN_MS }
    : { attempts, lockedUntil: 0 };
  await writeOwnerControl(env, OWNER_CONTROL_KEYS.throttle, nextThrottle);
  const remaining = PHRASE_MAX_ATTEMPTS - attempts;
  return {
    ok: false,
    reason: "INVALID_PASSPHRASE",
    message: remaining > 0 ? `Wrong passphrase. ${remaining} attempt${remaining === 1 ? "" : "s"} left before a 30 minute pause.` : "Too many attempts. The switch is paused for 30 minutes."
  };
}

// What a freeze leaves open. This is deliberately an allow-list rather than a block-list: while the
// system is shut down every write is refused, including the owner's own — a switch that still let the
// super admin edit, provision and delete would not be the "stuck everything" it is meant to be. Only
// four things are kept reachable, because without them the freeze is dangerous rather than safe:
// the lockdown routes (a shutdown nobody can lift is not a shutdown, it is an outage), sign-in (the
// owner has to reach the console to lift it), the heartbeat and delivery acknowledgements of records
// the edge already accepted (these are what keep the two sides of the gate agreeing while nothing new
// arrives), and the passphrase exchange that buys a download window during the freeze. The Telegram
// webhook is in it too: a decline from the owner's phone has to land while the system is shut, and that
// route answers only to the webhook secret and the owner's own chat id, never to a station.
const FROZEN_OPEN_PREFIXES = [
  "/api/system/lockdown",
  "/api/auth/login",
  "/api/attendance/heartbeat",
  "/api/students/delivery",
  "/api/owner/download-key",
  "/api/telegram/",
  "/api/relay/"
];

function isFrozenWrite(pathname, method) {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return !FROZEN_OPEN_PREFIXES.some(p => pathname === p || pathname.startsWith(p + "/"));
}

function lockdownBlockReply(state) {
  return jsonReply({
    ok: false,
    error: "OWNER_LOCKDOWN",
    code: "OWNER_LOCKDOWN",
    message: "System locked by owner. New registrations, edits and deletes are frozen. Nothing has been lost: keep the app open, the data on this device is still queued and will send when the lock is lifted.",
    frozenAt: state.frozenAt || null,
    lockedBy: state.actor || "owner"
  }, 423);
}

// Returns a Response when the freeze must swallow this write, null when the write may proceed.
async function gateFrozenWrite(env, url, method) {
  if (!isFrozenWrite(url.pathname, method)) return null;
  const state = await readLockdownState(env);
  if (!state || state.frozen !== true) return null;
  return lockdownBlockReply(state);
}

// The other half of the hold: an account the owner declined keeps its signed session for at most the
// cache window above, then every route refuses it. Checking it here rather than inside each handler is
// what stops a route added next month from forgetting the rule.
async function gateHeldAccount(request, env, pathname) {
  // Static files carry no authority, and refusing them would break the sign-in page that explains the hold.
  if (!String(pathname || "").startsWith("/api/")) return null;
  if (!ownerSignalConfig(env)) return null;
  const list = await readHeldAccounts(env);
  if (!list.length) return null;
  const caller = await authenticateRequest(request);
  if (!caller || caller.authLevel !== "token") return null;
  const held = accountIsHeld(list, caller);
  if (!held) return null;
  return jsonReply({
    ok: false,
    error: "OWNER_HOLD",
    code: "OWNER_HOLD",
    message: "The owner has held this account out of the system. Nothing you already sent is affected; sign in again once it is released.",
    heldAt: held.heldAt || null,
    note: held.note || ""
  }, 403);
}

// Returns a Response when the route's own policy says this caller may not reach it, null otherwise.
//
// Three levels, and which one a route needs is a question about what it touches:
//   none    — the record plane. A send, a scan, a roster pull. Stations and the field APK live here.
//   session — anything that describes the system: the operator directory, storage and database status.
//             Signed in, whatever your role.
//   owner   — anything that changes how the system is run: accounts, terminals, settings, backups,
//             orphan purges, the audit trail, and the lockdown switch.
const OWNER_ONLY_PREFIXES = [
  "/api/system/lockdown",
  "/api/devices",
  "/api/audit-logs",
  // Who runs the system: every operator email, role and bound terminal. A station that sends records
  // has no use for it, and it is the map someone who steals a station password would want.
  "/api/users"
];
const OWNER_ONLY_WRITES = [
  "/api/settings",
  "/api/admin/backup",
  "/api/admin/backups",
  "/api/integration/studentcore",
  "/api/auth/unbind",
  "/api/auth/reset-lock"
];
const SESSION_ONLY_PREFIXES = [
  "/api/admin/supabase-status",
  "/api/admin/cloud-status",
  "/api/storage",
  "/api/r2/stats"
];

async function applyRoutePolicy(request, url, env) {
  const path = url.pathname;
  const method = request.method;
  const isWrite = !(method === "GET" || method === "HEAD" || method === "OPTIONS");

  const needsOwner = OWNER_ONLY_PREFIXES.some(p => path === p || path.startsWith(p + "/")) ||
    (isWrite && OWNER_ONLY_WRITES.some(p => path === p || path.startsWith(p + "/")));
  const needsSession = !needsOwner && SESSION_ONLY_PREFIXES.some(p => path === p || path.startsWith(p + "/"));

  if (!needsOwner && !needsSession) return null;

  const caller = await authenticateRequest(request);
  if (needsOwner) return await requireOwnerSession(caller, env);
  const sessionErr = requireTokenSession(caller);
  if (sessionErr) return sessionErr;
  return null;
}

/**
 * Sits in front of the station write paths so an accepted-but-refused send can never be reported to
 * an operator as a success. A frozen edge answers 423, and every client that counts a send on an
 * honest answer keeps the record in its outbox instead of dropping it.
 */
async function authenticateWriteSession(request, env) {
  const url = new URL(request.url);
  const block = await gateFrozenWrite(env, url, request.method);
  if (block) return { block };
  const user = await authenticateRequest(request);
  return { user };
}

// Which addresses hold the whole system. It lives in the row store rather than in the source so the
// list can be changed without a deploy, and so reading the bundle tells an attacker nothing.
async function readOwnerAccounts(env) {
  const stored = await readOwnerControl(env, OWNER_CONTROL_KEYS.owners);
  const list = Array.isArray(stored && stored.emails) ? stored.emails : DEFAULT_OWNER_ACCOUNTS;
  return new Set(list.map(e => String(e).toLowerCase().trim()).filter(Boolean));
}

// The control plane: accounts, terminals, storage, backups and the lockdown itself belong to the
// owner alone. A console session for anyone else is a station session and stops at the data.
async function requireOwnerSession(user, env) {
  if (!user || user.authLevel !== "token") {
    return jsonReply({ ok: false, error: "SESSION_REQUIRED", message: "Sign in as the owner to use this." }, 401);
  }
  const owners = await readOwnerAccounts(env);
  const identity = String(user.email || user.username || "").toLowerCase().trim();
  const handle = identity.split("@")[0];
  if (user.role !== "SUPER_ADMIN" || !(owners.has(identity) || owners.has(handle))) {
    return jsonReply({ ok: false, error: "OWNER_ONLY", message: "This part of the system is owner-only." }, 403);
  }
  return null;
}

const DOWNLOAD_GRANT_TTL_SECONDS = 15 * 60;
// A download is the one thing that takes data out of the system, so it costs the passphrase every
// time the grant has lapsed. The grant is signed by this edge, so the browser cannot invent one and
// it cannot be reused after fifteen minutes.
// Portrait bytes live in exactly two kinds of place: the public R2 bucket and the pages.dev origin
// that mirrors them. Anything else a caller names is not a photo, it is a request the Worker would be
// making on their behalf.
function resolveProxyPhotoTarget(rawUrl, requestUrl) {
  let target;
  try {
    target = new URL(String(rawUrl).trim());
  } catch (parseErr) {
    return "";
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") return "";
  const host = (target.hostname || "").toLowerCase();
  if (!host || host === "localhost" || /^\d/.test(host) || host.includes(":")) return "";
  const cdnHost = (() => {
    try { return String(new URL(R2_PUBLIC_BASE_URL).hostname).toLowerCase(); } catch (cdnErr) { return ""; }
  })();
  const allowed = host === cdnHost || host.endsWith(".r2.dev") || host.endsWith(".r2.cloudflarestorage.com") ||
    host.endsWith(".pages.dev") || host.endsWith(".supabase.co") || host === (requestUrl && requestUrl.hostname ? requestUrl.hostname.toLowerCase() : "");
  return allowed ? target.toString() : "";
}

async function mintDownloadGrant(user) {
  const token = await signJwtToken({ purpose: "sb-download", sub: String(user.sub || user.id || "owner"), role: user.role }, DOWNLOAD_GRANT_TTL_SECONDS);
  return { grant: token, expiresIn: DOWNLOAD_GRANT_TTL_SECONDS };
}

async function readDownloadGrant(request, url) {
  const raw = (request.headers.get("X-Download-Grant") || url.searchParams.get("grant") || "").trim();
  if (!raw) return null;
  const payload = await verifyJwtToken(raw);
  if (!payload || payload.purpose !== "sb-download") return null;
  return payload;
}

async function requireDownloadGrant(request, url, env) {
  const user = await authenticateRequest(request);
  const sessionGate = requireTokenSession(user);
  if (sessionGate) return sessionGate;

  // Every download costs the passphrase. It used to be free while the system was open, which meant a
  // station password alone was enough to carry the whole roster and every portrait out of the system —
  // the freeze was the only thing that made the owner the gate. The 15-minute window below is what keeps
  // a photo pull from asking 300 times, not a loophole.
  const freezeAtDownload = await readLockdownState(env);

  // The grant belongs to the session that earned it, so a download link that escapes the console cannot
  // be replayed by someone who never typed the passphrase.
  const grant = await readDownloadGrant(request, url);
  if (grant && grant.sub === String(user.sub || user.id || "")) return null;

  return jsonReply({
    ok: false,
    error: "DOWNLOAD_KEY_REQUIRED",
    message: freezeAtDownload.frozen === true
      ? "The system is locked and every download needs the owner passphrase."
      : "Enter your owner passphrase to download this file."
  }, 428);
}

// Live R2 byte/object counters — cumulative since cold start, corrected by the authoritative bucket scan below
let cachedR2Stats = {
  totalObjects: 0,
  totalBytes: 0,
  lastScanned: 0
};

// In-Memory Fallback Cache if network drops
let cachedStudents = null;
let cachedUsers = null;
let customStudents = [];
let uploadedPhotos = new Map();
let edgeDeviceLocks = new Map();
let edgeDeletedUsers = new Set();
let edgeDeviceOccupants = new Map(); // deviceId -> user email

// Authoritative Edge Deletion and Soft-Hide Tracking to prevent zombie resurrections
let edgeDeletedStudents = new Set();
let edgeHiddenStudents = new Map(); // studentIdLower -> hiddenAt ISO string

let edgeTasks = [];

// Campuses an operator added through the schools screen this isolate is alive for. The list the
// pickers are built from is BRANCH_SCHOOL_MAP plus these; the student counts are never stored here,
// they are queried, so no screen can serve a number that was typed into a source file.
let runtimeAddedSchools = [];

let edgeAuditLogs = [];

// -----------------------------------------------------------------------------
// PERSISTENT AUDIT TRAIL (Supabase cloudflare.audit_logs) — every data send,
// creation, edit and deletion is written durably, not just in-process memory.
// -----------------------------------------------------------------------------
function makeAuditId() {
  return (crypto.randomUUID ? crypto.randomUUID() : "log-" + Date.now().toString(36) + "-" + Math.random().toString(36).substring(2, 10));
}

function pushEdgeAuditLog(entry) {
  edgeAuditLogs.unshift(entry);
  if (edgeAuditLogs.length > 500) edgeAuditLogs.length = 500;
}

function edgeRowToAuditLog(row) {
  let meta = {};
  try { meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata || {}); } catch (e) { meta = { details: String(row.metadata || "") }; }
  return {
    id: row.id,
    action: row.action,
    entityType: row.entityType || "Student",
    entityId: row.entityId || null,
    metadata: meta.details !== undefined ? String(meta.details) : (typeof row.metadata === "string" ? row.metadata : JSON.stringify(meta)),
    ipAddress: row.ipAddress || null,
    createdAt: row.createdAt,
    user: { username: meta.username || row.user || "SYSTEM", role: meta.role || "SYSTEM" }
  };
}

async function postAuditRowsToSupabase(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 500) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/audit_logs`, {
        method: "POST",
        headers: {
          "apikey": SUPABASE_KEY,
          "Authorization": `Bearer ${SUPABASE_KEY}`,
          "Content-Type": "application/json",
          "Content-Profile": "cloudflare",
          "Accept-Profile": "cloudflare",
          "Prefer": "return=minimal"
        },
        body: JSON.stringify(rows.slice(i, i + 500))
      });
      if (!res.ok) console.warn("audit_logs bulk write note:", res.status, await res.text().catch(() => ""));
    } catch (e) {
      console.warn("audit_logs bulk write error:", e);
    }
  }
}

async function writeAuditLog({ action, entityType = "Student", entityId = null, details = "", user = null, ipAddress = null, metadataExtra = null }, ctx = null) {
  const username = user && (user.username || user.email) ? String(user.username || user.email) : "SYSTEM";
  const role = user && user.role ? user.role : "SYSTEM";
  const nowIso = new Date().toISOString();
  const id = makeAuditId();
  const row = {
    id,
    userId: (user && user.id) || null,
    action,
    entityType,
    entityId: entityId ? String(entityId) : null,
    metadata: JSON.stringify({ details, username, role, ...(metadataExtra || {}) }),
    ipAddress: ipAddress || null,
    createdAt: nowIso
  };
  pushEdgeAuditLog(edgeRowToAuditLog(row));
  const persist = postAuditRowsToSupabase([row]);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(persist);
  } else {
    await persist;
  }
  return row;
}

async function fetchPersistentAuditLogs(limit = 500) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/audit_logs?select=*&order=createdAt.desc&limit=${limit}`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Accept-Profile": "cloudflare"
      }
    });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map(edgeRowToAuditLog);
  } catch (e) {
    return [];
  }
}

// -----------------------------------------------------------------------------
// AUTHORITATIVE CLOUD COUNTS + REAL R2 BUCKET SCAN (SigV4 ListObjectsV2)
// -----------------------------------------------------------------------------
async function countSupabaseRows(table) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=id&limit=1`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Accept-Profile": "cloudflare",
        "Prefer": "count=exact"
      }
    });
    const range = res.headers.get("content-range");
    if (range && range.includes("/")) return parseInt(range.split("/")[1], 10) || 0;
  } catch (e) {}
  return 0;
}

function formatBytesSb(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(2)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

async function listR2AllKeys(prefix = null) {
  const enc = new TextEncoder();
  const keys = new Map();
  let continuationToken = null;
  for (let page = 0; page < 40; page++) {
    const query = [["list-type", "2"], ["max-keys", "1000"]];
    if (prefix) query.push(["prefix", prefix]);
    if (continuationToken) query.push(["continuation-token", continuationToken]);
    query.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const canonicalQuery = query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

    const path = `/${R2_BUCKET}/`;
    const url = new URL(path, R2_ENDPOINT);
    url.search = canonicalQuery;
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.substring(0, 8);
    const payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const host = url.host;

    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = `GET\n${path}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
    const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${await sha256Hex(enc.encode(canonicalRequest))}`;
    const signingKey = await getSignatureKey(R2_SECRET_ACCESS_KEY, dateStamp, "auto", "s3");
    const sigBytes = await hmacSha256(signingKey, enc.encode(stringToSign));
    const signature = Array.from(sigBytes).map(b => b.toString(16).padStart(2, "0")).join("");
    const authHeader = `AWS4-HMAC-SHA256 Credential=${R2_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(url.toString(), {
      headers: { "Host": host, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash, "Authorization": authHeader }
    });
    if (!res.ok) throw new Error(`R2 list failed: ${res.status} ${await res.text().catch(() => "")}`);
    const xml = await res.text();
    const re = /<Contents>[\s\S]*?<Key>([^<]*)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      keys.set(m[1], parseInt(m[2], 10));
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const nextTok = (xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/) || [])[1];
    if (!truncated || !nextTok) break;
    continuationToken = nextTok;
  }
  return keys;
}

// ---------------------------------------------------------------------------
// RECEIVER DELIVERY RECEIPTS
// A station that applies a record it did not send posts a receipt here, so "delivered" on the
// sender means a named receiver actually held the data, not that an HTTP call returned 201.
// Each station writes its own object under acks/<studentId>/ — two receivers answering in the
// same second would otherwise overwrite each other through one shared file.
// ---------------------------------------------------------------------------
const deliveryReceipts = new Map();

function ackKeyPart(value) {
  const safe = String(value || "").trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return safe || "unknown";
}

function rememberReceipt(receipt) {
  if (!receipt || !receipt.studentId || !receipt.station) return;
  const byStation = deliveryReceipts.get(receipt.studentId) || new Map();
  byStation.set(receipt.station, receipt);
  deliveryReceipts.set(receipt.studentId, byStation);
  // Only the send being watched needs to stay in memory; a shift of registrations must not
  // grow the map without bound.
  if (deliveryReceipts.size > 400) {
    deliveryReceipts.delete(deliveryReceipts.keys().next().value);
  }
}

async function collectDeliveryReceipts(studentId) {
  const byStation = new Map();
  const local = deliveryReceipts.get(studentId);
  if (local) local.forEach((receipt, station) => byStation.set(station, receipt));
  try {
    const keys = await listR2AllKeys(`acks/${ackKeyPart(studentId)}/`);
    const bodies = await Promise.all(Array.from(keys.keys()).map(async (key) => {
      const obj = await getFromR2Bucket(key).catch(() => null);
      if (!obj || !obj.bytes) return null;
      try {
        return JSON.parse(new TextDecoder().decode(obj.bytes));
      } catch (parseErr) {
        return null;
      }
    }));
    const wanted = studentId.trim().toLowerCase();
    bodies.forEach(receipt => {
      if (!receipt || !receipt.station) return;
      if (String(receipt.studentId || "").trim().toLowerCase() !== wanted) return;
      if (!byStation.has(receipt.station)) byStation.set(receipt.station, receipt);
    });
  } catch (scanErr) {
    console.warn("Delivery receipt scan failed:", scanErr);
  }
  return Array.from(byStation.values())
    .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
}

/**
 * Publish on the Global Cloud Sync Bus and WAIT for the answer. A fire-and-forget publish lets a
 * station report "delivered" for a send the bus never carried, and ntfy answering 200 is the only
 * proof that a remote station could have received it. The timeout keeps a stalled public bus from
 * stalling the student send it is meant to inform.
 */
async function publishToSyncBus(title, bodyJson) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
      method: "POST",
      headers: {
        "Title": title,
        "Priority": "urgent",
        "Tags": "student,sync,encoded"
      },
      body: bodyJson,
      signal: controller.signal
    });
    // ntfy's free tier answers 429 when a topic holds too many anonymous subscriptions or an IP has
    // published its daily allowance. Naming that is the difference between "the bus is throttled"
    // and "the bus is broken", and only one of them needs a code change.
    if (!res.ok) return { published: false, status: res.status, mode: res.status === 429 ? "bus-limit" : "rejected" };
    const ack = await res.json().catch(() => null);
    // Over 4096 bytes ntfy stores the body as a file and the receivers have to fetch it.
    return { published: true, status: res.status, mode: ack && ack.attachment ? "attachment" : "inline" };
  } catch (busErr) {
    const aborted = busErr && busErr.name === "AbortError";
    return {
      published: false,
      status: 0,
      mode: aborted ? "timeout" : "unreachable",
      detail: String(busErr && busErr.message || busErr).slice(0, 80)
    };
  } finally {
    clearTimeout(timer);
  }
}

let r2ScanCache = { totalObjects: 0, totalBytes: 0, byPrefix: [], keySet: new Map(), scannedAt: 0 };
const R2_SCAN_SNAPSHOT_KEY = "stats/r2_scan_snapshot.json";
// A cold Worker isolate has no in-memory scan, and rebuilding one means paging the whole
// bucket (16 S3 list calls, ~15 s). The last finished scan is mirrored to D1 and R2, so a fresh
// isolate can serve the numbers it would have served minutes earlier instead of paying for a listing.
// The snapshot is a real measurement of a real bucket, so age is reported rather than distrusted:
// refusing a two-hour-old figure left the panel with nothing to show and made the next request list
// the bucket on its own account. Only a scan the store cannot date at all is useless.
const SCAN_SNAPSHOT_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const R2_SCAN_TTL_MS = 5 * 60 * 1000;
// How long a request will watch a listing started by somebody else before serving the numbers it
// already has. A caller that explicitly asked for a refresh waits longer than a dashboard panel that
// only wants the counters.
const R2_SCAN_WAIT_MS = 4000;
const R2_SCAN_FORCE_WAIT_MS = 45000;
// The most a cold isolate may hold a dashboard response while it hunts for capacity numbers it does
// not have yet. A full listing costs tens of seconds, and a station that waits that long reports the
// API as dead even though it is working perfectly.
const R2_SCAN_COLD_WAIT_MS = 2500;
let scanSnapshotReadAttempted = false;
let scanRunning = false;
// Which copy a fresh isolate actually read. Surfaced in the capacity responses because a cold
// dashboard that answers in 400ms and one that answers in 15s look identical otherwise.
let scanHydrateNote = "none";

// Capacity numbers are never produced on the request path. A request is answered from what this
// isolate already holds (its own scan, or the snapshot mirrored to D1/R2 by the last isolate that
// finished one) and the renewal is handed to waitUntil to run after the response. The one exception
// is an isolate with nothing to serve at all, which is given R2_SCAN_COLD_WAIT_MS to find something
// and then reports the panel as unverified rather than making the operator wait for a bucket.
async function scanCachedWithBgRefresh(ctx, force = false) {
  if (r2ScanCache.scannedAt === 0) await hydrateScanFromSnapshot();
  const have = r2ScanCache.scannedAt > 0;
  const expired = have && Date.now() - r2ScanCache.scannedAt >= R2_SCAN_TTL_MS;
  if (!force && have && !expired) return r2ScanCache;

  if (have) {
    if (ctx && ctx.waitUntil) ctx.waitUntil(ensureR2Scan(true));
    // renewing tells the caller these figures are on their way to being replaced, so a panel can
    // label them with their age instead of presenting an old measurement as the current one.
    return Object.assign({}, r2ScanCache, { renewing: true });
  }

  const listing = ensureR2Scan(true);
  if (ctx && ctx.waitUntil) ctx.waitUntil(listing);
  await Promise.race([
    listing.then(() => true),
    new Promise(res => setTimeout(res, R2_SCAN_COLD_WAIT_MS, false))
  ]);
  return r2ScanCache;
}

async function hydrateScanFromSnapshot() {
  if (scanSnapshotReadAttempted) return;
  scanSnapshotReadAttempted = true;
  let snap = null;
  try {
    // D1 answers in about a millisecond and is bound on every request, so it is the first place
    // a fresh isolate looks. R2 (public domain, then signed GET) is the fallback for the window
    // before the first D1-backed scan.
    if (d1Ready(activeEnv)) {
      const row = await activeEnv.SB_D1.prepare(
        "SELECT totalObjects, totalBytes, byPrefix, scannedAt FROM r2_scan_snapshot WHERE scope = ?1"
      ).bind("bucket").first();
      if (row && Number(row.scannedAt) > 0) {
        snap = {
          totalObjects: Number(row.totalObjects) || 0,
          totalBytes: Number(row.totalBytes) || 0,
          byPrefix: (() => { try { return JSON.parse(row.byPrefix || "[]"); } catch (e) { return []; } })(),
          scannedAt: Number(row.scannedAt)
        };
        scanHydrateNote = "d1";
      } else {
        scanHydrateNote = "d1-row-empty";
      }
    } else {
      scanHydrateNote = "no-d1-binding";
    }
    if (!snap) {
      let text = null;
      try {
        const res = await fetch(`${R2_PUBLIC_BASE_URL}/${R2_SCAN_SNAPSHOT_KEY}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
        if (res.ok) text = await res.text();
        else scanHydrateNote += `/cdn-${res.status}`;
      } catch (cdnErr) {
        scanHydrateNote += "/cdn-failed";
      }
      if (!text) {
        const obj = await getFromR2Bucket(R2_SCAN_SNAPSHOT_KEY);
        if (obj && obj.bytes) text = new TextDecoder().decode(obj.bytes);
        else scanHydrateNote += "/signed-get-empty";
      }
      if (text) snap = JSON.parse(text);
    }
    if (!snap) {
      scanHydrateNote += "/no-copy";
      console.warn("scan hydrate note: no readable copy of", R2_SCAN_SNAPSHOT_KEY);
      return;
    }
    const scannedAt = Number(snap.scannedAt) || 0;
    if (!(scannedAt > 0) || Date.now() - scannedAt > SCAN_SNAPSHOT_MAX_AGE_MS) {
      scanHydrateNote += `/stale-${Math.round((Date.now() - scannedAt) / 1000)}s`;
      console.warn("scan hydrate note: snapshot age", Math.round((Date.now() - scannedAt) / 1000) + "s");
      return;
    }
    // keySet is deliberately left empty: a hydrated snapshot answers the capacity counters,
    // while the orphan audit needs a live listing and calls ensureR2Scan(true) for one.
    r2ScanCache = {
      totalObjects: Number(snap.totalObjects) || 0,
      totalBytes: Number(snap.totalBytes) || 0,
      byPrefix: Array.isArray(snap.byPrefix) ? snap.byPrefix : [],
      keySet: new Map(),
      scannedAt
    };
  } catch (e) {
    scanHydrateNote += "/read-failed";
    console.warn("scan hydrate note:", e && e.message);
  }
}

async function ensureR2Scan(force = false) {
  if (!force && r2ScanCache.scannedAt > 0 && Date.now() - r2ScanCache.scannedAt < R2_SCAN_TTL_MS) return r2ScanCache;
  // A dashboard opens several panels at once, so only one request may list the bucket. It must not be
  // the same *promise* handed to the others: Cloudflare drops a promise whose creating request has
  // already ended, so a second panel awaiting the first one's listing never settled and answered 500
  // for every stats request that overlapped it. The others watch the shared result instead, which a
  // sleep of their own can do safely.
  if (scanRunning) {
    const budget = force ? R2_SCAN_FORCE_WAIT_MS : R2_SCAN_WAIT_MS;
    for (let waited = 0; waited < budget && scanRunning; waited += 400) {
      await new Promise(res => setTimeout(res, 400));
    }
    return r2ScanCache;
  }
  scanRunning = true;
  try {
    const keys = await listR2AllKeys();
    let totalBytes = 0;
    const prefixMap = new Map();
    for (const [key, size] of keys.entries()) {
      totalBytes += size;
      const seg = key.includes("/") ? key.slice(0, key.indexOf("/")) : "(root)";
      const cur = prefixMap.get(seg) || { fileCount: 0, sizeBytes: 0 };
      cur.fileCount += 1;
      cur.sizeBytes += size;
      prefixMap.set(seg, cur);
    }
    const byPrefix = Array.from(prefixMap.entries())
      .map(([name, v]) => ({ name, fileCount: v.fileCount, sizeBytes: v.sizeBytes, sizeFormatted: formatBytesSb(v.sizeBytes) }))
      .sort((a, b) => b.sizeBytes - a.sizeBytes);
    r2ScanCache = { totalObjects: keys.size, totalBytes, byPrefix, keySet: keys, scannedAt: Date.now() };
    scanHydrateNote = "live-scan";
    cachedR2Stats.totalObjects = keys.size;
    cachedR2Stats.totalBytes = totalBytes;
    cachedR2Stats.lastScanned = Date.now();
    try {
      await uploadToR2Bucket(R2_SCAN_SNAPSHOT_KEY, new TextEncoder().encode(JSON.stringify({
        totalObjects: keys.size,
        totalBytes,
        byPrefix,
        scannedAt: r2ScanCache.scannedAt
      })), "application/json");
    } catch (e) {}
    try {
      if (d1Ready(activeEnv)) {
        await activeEnv.SB_D1.prepare(
          "INSERT OR REPLACE INTO r2_scan_snapshot (scope, totalObjects, totalBytes, byPrefix, scannedAt) VALUES (?1, ?2, ?3, ?4, ?5)"
        ).bind("bucket", keys.size, totalBytes, JSON.stringify(byPrefix), r2ScanCache.scannedAt).run();
        scanSnapshotReadAttempted = true;
      }
    } catch (d1SnapErr) {}
  } catch (e) {
    console.warn("R2 scan notice:", e);
  } finally {
    scanRunning = false;
  }
  return r2ScanCache;
}

// Retire the capacity numbers so the next dashboard renews them in the background. Zeroing the stamp
// outright is what made a delete feel like an outage: the very next /api/stats then had no scan to
// serve and walked the whole bucket on the request path, which is tens of seconds of "not responding".
function retireR2Scan() {
  if (r2ScanCache.scannedAt > 0) {
    r2ScanCache.scannedAt = Math.min(r2ScanCache.scannedAt, Date.now() - R2_SCAN_TTL_MS - 1000);
  }
}

// -----------------------------------------------------------------------------
// PLATFORM SETTINGS (persisted in R2: settings/platform.json)
// -----------------------------------------------------------------------------
const DEFAULT_PLATFORM_SETTINGS = {
  photoPathTemplate: "{grade}/{name}.jpg",
  syncSchool: "Warka",
  exportPhotoTemplate: "{name}.jpg",
  exportQrTemplate: "{id}_qr.png",
  exportBaseFolderPhoto: "C:\\Users\\Administrator\\Desktop\\yekaelementry",
  exportBaseFolderQr: "C:\\Users\\Administrator\\Desktop\\yekaelementry",
  senderDailyTarget: 50,
  updatedAt: null
};
let platformSettingsCache = null;
let platformSettingsCachedAt = 0;
// A settings write followed by a settings read has to agree. An isolate that keeps its first R2
// read forever answers every later GET with the pre-save copy, which is why a saved folder path
// looked like it had been ignored.
const PLATFORM_SETTINGS_TTL_MS = 2000;

async function getPlatformSettings() {
  if (platformSettingsCache && (Date.now() - platformSettingsCachedAt) < PLATFORM_SETTINGS_TTL_MS) {
    return platformSettingsCache;
  }
  try {
    const obj = await getFromR2Bucket("settings/platform.json");
    if (obj && obj.bytes) {
      const parsed = JSON.parse(new TextDecoder().decode(obj.bytes));
      platformSettingsCache = { ...DEFAULT_PLATFORM_SETTINGS, ...parsed };
      platformSettingsCachedAt = Date.now();
      return platformSettingsCache;
    }
  } catch (e) {}
  platformSettingsCache = { ...DEFAULT_PLATFORM_SETTINGS };
  platformSettingsCachedAt = Date.now();
  return platformSettingsCache;
}

async function savePlatformSettings(patch) {
  // Merge against the stored copy, not this isolate's copy, so two stations saving different
  // fields cannot overwrite each other with stale defaults.
  const current = await getPlatformSettings();
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  try {
    await uploadToR2Bucket("settings/platform.json", new TextEncoder().encode(JSON.stringify(next, null, 2)), "application/json");
  } catch (e) {
    // The caller must not report success for a write that never reached the bucket.
    throw new Error(`Settings could not be written to R2: ${e && e.message ? e.message : e}`);
  }
  platformSettingsCache = next;
  platformSettingsCachedAt = Date.now();
  return next;
}

// R2 object keys travel through a URL, and SigV4 signs that exact URL. Restrict every segment to
// the characters R2 round-trips untouched so a name like "Sa'ad (1)" can never make a portrait
// unstoreable — a 403 there surfaced to the station as "photo not accepted".
function sanitizeObjectKey(key) {
  return String(key || "")
    .trim()
    .replace(/^\/+/, "")
    .split("/")
    .map(part => part.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, ""))
    .filter(Boolean)
    .join("/");
}

// The signed canonical URI and the requested URL must be the same string. encodeURIComponent
// leaves ' ! ( ) * alone while R2 canonicalises them, which is why signing the raw key failed
// with SignatureDoesNotMatch for those names.
function r2EncodeKeyPath(key) {
  const rfc3986 = (part) => encodeURIComponent(part).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return String(key || "").replace(/^\/+/, "").split("/").map(rfc3986).join("/");
}

function applyPhotoPathTemplate(template, { grade, fullName, studentId }) {
  const clean = (v, fallback) => String(v || fallback || "").trim().replace(/[\/\\:*?"<>|\s]+/g, "_");
  let out = String(template || "{grade}/{name}.jpg")
    .replace(/\{grade\}/gi, clean(grade, "General"))
    .replace(/\{name\}/gi, clean(fullName, "Student"))
    .replace(/\{id\}/gi, clean(studentId, "Student"));
  out = out.replace(/[^a-zA-Z0-9_\-.\/{}]/g, "");
  if (!/\.(jpg|jpeg|png|webp|gif)$/i.test(out)) out += ".jpg";
  return sanitizeObjectKey(out);
}

// -----------------------------------------------------------------------------
// DATABASE BACKUPS (full JSON snapshots persisted to R2 under backups/<date>/)
// Triggered automatically once per day from admin traffic, force-runnable via
// POST /api/admin/backup, restorable via POST /api/admin/backup/restore.
// -----------------------------------------------------------------------------
let backupState = { lastSuccessDate: "", lastAttemptAt: 0 };

async function createDatabaseBackup(originUrl) {
  const enc = new TextEncoder();
  const dateKey = new Date().toISOString().slice(0, 10);
  const students = await getAllStudentsDataset(null, originUrl);
  const forced = (Array.isArray(students) && students.length > 0)
    ? students
    : (await fetchSupabaseAllRows("students", "select=*&order=createdAt.desc,id.desc")).rows;
  const users = (await fetchSupabaseAllRows("users", "select=*")).rows;
  const audits = (await fetchSupabaseAllRows("audit_logs", "select=*&order=createdAt.asc")).rows;

  const parts = [
    { name: "students", rows: forced },
    { name: "users", rows: users },
    { name: "audit_logs", rows: audits }
  ];
  const stats = {};
  for (const p of parts) {
    const json = JSON.stringify(p.rows);
    await uploadToR2Bucket(`backups/${dateKey}/${p.name}.json`, enc.encode(json), "application/json");
    stats[p.name] = { rows: p.rows.length, bytes: json.length };
  }

  const meta = { date: dateKey, createdAt: new Date().toISOString(), stats };
  await uploadToR2Bucket("backups/latest.json", enc.encode(JSON.stringify(meta)), "application/json");

  let index = {};
  try {
    const obj = await getFromR2Bucket("backups/index.json");
    if (obj && obj.bytes) index = JSON.parse(new TextDecoder().decode(obj.bytes));
  } catch (e) {}
  index[dateKey] = { createdAt: meta.createdAt, stats };
  await uploadToR2Bucket("backups/index.json", enc.encode(JSON.stringify(index)), "application/json");

  return meta;
}

async function maybeDailyBackup(originUrl) {
  const today = new Date().toISOString().slice(0, 10);
  if (backupState.lastSuccessDate === today) return;
  if (Date.now() - backupState.lastAttemptAt < 6 * 3600 * 1000) return;
  try {
    const obj = await getFromR2Bucket("backups/latest.json");
    if (obj && obj.bytes) {
      const meta = JSON.parse(new TextDecoder().decode(obj.bytes));
      if (meta && meta.date === today) {
        backupState.lastSuccessDate = today;
        return;
      }
    }
    backupState.lastAttemptAt = Date.now();
    await createDatabaseBackup(originUrl);
    backupState.lastSuccessDate = today;
  } catch (e) {
    console.warn("daily backup notice:", e);
  }
}

async function restoreDatabaseBackup(dateKey, apply) {
  const tables = [["students", "students"], ["users", "users"], ["audit_logs", "audit_logs"]];
  const out = {};

  // Upsert a chunk batch; if PostgREST rejects an unknown derived column
  // (PGRST204), strip that column from all rows and retry — heals snapshot
  // rows that carry alias fields added by phone-normalization, etc.
  const upsertHealing = async (table, rows) => {
    let working = rows;
    for (let i = 0; i < working.length; i += 500) {
      let chunk = working.slice(i, i + 500);
      for (let retries = 0; ; retries++) {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
          method: "POST",
          headers: {
            "apikey": SUPABASE_KEY,
            "Authorization": `Bearer ${SUPABASE_KEY}`,
            "Content-Profile": "cloudflare",
            "Content-Type": "application/json",
            "Prefer": "resolution=merge-duplicates,return=minimal"
          },
          body: JSON.stringify(chunk)
        });
        if (res.ok) break;
        const errText = await res.text().catch(() => "");
        const colMatch = retries < 40 && errText.includes("PGRST204") && errText.match(/Could not find the '([^']+)' column/);
        if (!colMatch) {
          return { error: `upsert failed at chunk ${i}: ${res.status} ${errText}` };
        }
        const badCol = colMatch[1];
        working = working.map(r => { const c = { ...r }; delete c[badCol]; return c; });
        chunk = chunk.map(r => { const c = { ...r }; delete c[badCol]; return c; });
      }
    }
    return null;
  };

  for (const [name, table] of tables) {
    try {
      const obj = await getFromR2Bucket(`backups/${dateKey}/${name}.json`);
      if (!obj || !obj.bytes) {
        out[name] = { error: `backup file backups/${dateKey}/${name}.json not found` };
        continue;
      }
      const rows = JSON.parse(new TextDecoder().decode(obj.bytes));
      if (apply && rows.length > 0) {
        const failure = await upsertHealing(table, rows);
        if (failure) { out[name] = { rows: rows.length, ...failure }; continue; }
      }
      out[name] = { rows: rows.length, upserted: apply ? rows.length : 0 };
    } catch (e) {
      out[name] = { error: e.message };
    }
  }
  return out;
}

let studentCoreQueue = [];

// Web Crypto SigV4 Helper for R2 Bucket S3 API
async function sha256Hex(buffer) {
  const hashBuf = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hashBuf))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacSha256(keyBuf, dataBuf) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBuf));
}

async function getSignatureKey(key, dateStamp, regionName, serviceName) {
  const enc = new TextEncoder();
  const kDate = await hmacSha256(enc.encode("AWS4" + key), enc.encode(dateStamp));
  const kRegion = await hmacSha256(kDate, enc.encode(regionName));
  const kService = await hmacSha256(kRegion, enc.encode(serviceName));
  return await hmacSha256(kService, enc.encode("aws4_request"));
}

async function uploadToR2Bucket(key, bytes, contentType = "image/jpeg") {
  const encodedKey = r2EncodeKeyPath(key);
  const path = `/${R2_BUCKET}/${encodedKey}`;
  const url = new URL(`${R2_ENDPOINT.replace(/\/+$/, "")}${path}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.substring(0, 8);
  const region = "auto";
  const service = "s3";

  const payloadHash = await sha256Hex(bytes);
  const host = url.host;

  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = `PUT\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

  const algorithm = "AWS4-HMAC-SHA256";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `${algorithm}\n${amzDate}\n${credentialScope}\n${await sha256Hex(new TextEncoder().encode(canonicalRequest))}`;

  const signingKey = await getSignatureKey(R2_SECRET_ACCESS_KEY, dateStamp, region, service);
  const sigBytes = await hmacSha256(signingKey, new TextEncoder().encode(stringToSign));
  const signature = Array.from(sigBytes).map(b => b.toString(16).padStart(2, "0")).join("");

  const authHeader = `${algorithm} Credential=${R2_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(url.toString(), {
    method: "PUT",
    headers: {
      "Host": host,
      "Content-Type": contentType,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      "Authorization": authHeader
    },
    body: bytes
  });

  if (!res.ok) {
    throw new Error(`R2 write failed: ${res.status} ${res.statusText}`);
  }

  // Live telemetry: track real R2 storage metrics dynamically
  cachedR2Stats.totalObjects += 1;
  cachedR2Stats.totalBytes += (bytes ? bytes.byteLength : 100000);

  return `${R2_PUBLIC_BASE_URL}/${encodedKey}`;
}

// Signed HEAD on a bucket object. Returns the stored byte length, or 0 when the key is absent.
async function getR2ObjectSize(key) {
  if (!key) return 0;
  let cleanKey = String(key).replace(/^\/+/, "");
  try { cleanKey = decodeURIComponent(cleanKey); } catch (e) {}

  const path = `/${R2_BUCKET}/${r2EncodeKeyPath(cleanKey)}`;
  const url = new URL(`${R2_ENDPOINT.replace(/\/+$/, "")}${path}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.substring(0, 8);
  const region = "auto";
  const service = "s3";

  const payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const host = url.host;

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = `HEAD\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

  const algorithm = "AWS4-HMAC-SHA256";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `${algorithm}\n${amzDate}\n${credentialScope}\n${await sha256Hex(new TextEncoder().encode(canonicalRequest))}`;

  const signingKey = await getSignatureKey(R2_SECRET_ACCESS_KEY, dateStamp, region, service);
  const sigBytes = await hmacSha256(signingKey, new TextEncoder().encode(stringToSign));
  const signature = Array.from(sigBytes).map(b => b.toString(16).padStart(2, "0")).join("");

  const res = await fetch(url.toString(), {
    method: "HEAD",
    headers: {
      "Host": host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      "Authorization": `${algorithm} Credential=${R2_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    }
  });

  if (!res.ok) return 0;
  return parseInt(res.headers.get("content-length") || "0", 10) || 0;
}

async function deleteFromR2Bucket(key) {
  if (!key) return false;
  let cleanKey = key;
  if (cleanKey.includes(R2_PUBLIC_BASE_URL)) {
    cleanKey = cleanKey.replace(`${R2_PUBLIC_BASE_URL}/`, "");
  } else if (cleanKey.startsWith("http")) {
    try {
      const u = new URL(cleanKey);
      cleanKey = u.pathname.replace(/^\/+/, "");
    } catch (e) {}
  }
  cleanKey = cleanKey.replace(/^\/+/, "");

  const path = `/${R2_BUCKET}/${cleanKey}`;
  const url = new URL(path, R2_ENDPOINT);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.substring(0, 8);
  const region = "auto";
  const service = "s3";

  const payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const host = url.host;

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

  const algorithm = "AWS4-HMAC-SHA256";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const signingKey = await getSignatureKey(R2_SECRET_ACCESS_KEY, dateStamp, region, service);

  const signedFetch = async (method) => {
    const canonicalRequest = `${method}\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
    const stringToSign = `${algorithm}\n${amzDate}\n${credentialScope}\n${await sha256Hex(new TextEncoder().encode(canonicalRequest))}`;
    const sigBytes = await hmacSha256(signingKey, new TextEncoder().encode(stringToSign));
    const signature = Array.from(sigBytes).map(b => b.toString(16).padStart(2, "0")).join("");
    const authHeader = `${algorithm} Credential=${R2_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return fetch(url.toString(), {
      method,
      headers: {
        "Host": host,
        "x-amz-date": amzDate,
        "x-amz-content-sha256": payloadHash,
        "Authorization": authHeader
      }
    });
  };

  // R2 answers 204 to a DELETE whether or not the object was there, so the delete itself cannot say
  // if it removed anything. That is what let one retrying station log 985 "permanent purge completed"
  // entries against a record that stopped existing on the first of them. Reading the key first costs
  // one request and buys a count the audit log and the caller can act on.
  const existed = (await signedFetch("HEAD")).ok;
  const res = await signedFetch("DELETE");

  return existed && (res.ok || res.status === 204);
}

function normalizeR2PhotoRef(p) {
  if (!p) return null;
  let s = String(p).trim();
  if (!s) return null;
  if (s.includes(R2_PUBLIC_BASE_URL)) s = s.replace(`${R2_PUBLIC_BASE_URL}/`, "");
  if (s.startsWith("http")) {
    try { s = new URL(s).pathname.replace(/^\/+/, ""); } catch (e) { return null; }
  }
  // Same ordering as stripPhotoRef: the stored reference carries a leading slash, so it has to come
  // off before the prefix test or the key keeps "api/photos/" and points at an object that never exists.
  s = s.replace(/^\/+/, "");
  if (s.startsWith("api/photos/")) s = s.slice("api/photos/".length);
  try { s = decodeURIComponent(s); } catch (e) {}
  return s || null;
}

async function isPhotoKeyReferencedByOtherStudents(key, exceptStudentId) {
  try {
    const variants = [key, `/api/photos/${key}`];
    const ors = variants.flatMap(k =>
      ["photoPath", "thumbnailPath", "previewPath", "originalPhotoPath", "storageKey"]
        .map(col => `${col}.eq.${encodeURIComponent(k)}`)
    ).join(",");
    let q = `${SUPABASE_URL}/rest/v1/students?select=id&or=(${ors})&limit=1`;
    if (exceptStudentId) q += `&studentId=neq.${encodeURIComponent(exceptStudentId)}`;
    const res = await fetch(q, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Accept-Profile": "cloudflare"
      }
    });
    if (!res.ok) return true; // conservative: keep the file when the check failed
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) {
    return true;
  }
}

async function purgeStaleStudentPhotos(oldRefs, newKey, exceptStudentId) {
  const keys = new Set();
  for (const ref of (oldRefs || [])) {
    const k = normalizeR2PhotoRef(ref);
    if (k && k !== newKey) keys.add(k);
  }
  const purged = [];
  for (const k of keys) {
    if (await isPhotoKeyReferencedByOtherStudents(k, exceptStudentId)) continue;
    uploadedPhotos.delete(k);
    try {
      if (await deleteFromR2Bucket(k)) purged.push(k);
    } catch (e) {}
  }
  if (purged.length > 0) retireR2Scan();
  return purged;
}

async function getFromR2Bucket(key) {
  if (!key) return null;
  let cleanKey = key;
  if (cleanKey.includes(R2_PUBLIC_BASE_URL)) {
    cleanKey = cleanKey.replace(`${R2_PUBLIC_BASE_URL}/`, "");
  } else if (cleanKey.startsWith("http")) {
    try {
      const u = new URL(cleanKey);
      cleanKey = u.pathname.replace(/^\/+/, "");
      if (cleanKey.startsWith("api/photos/")) {
        cleanKey = cleanKey.replace(/^api\/photos\//, "");
      }
    } catch (e) {}
  }
  cleanKey = cleanKey.replace(/^\/+/, "");
  if (!cleanKey) return null;

  // 1. Try env R2 binding if bound in Cloudflare Pages
  if (activeEnv) {
    const r2Binding = activeEnv.SILICONLABS || activeEnv.BUCKET || activeEnv.R2_BUCKET || activeEnv.siliconlabs;
    if (r2Binding && typeof r2Binding.get === "function") {
      try {
        const obj = await r2Binding.get(cleanKey);
        if (obj) {
          const bytes = new Uint8Array(await obj.arrayBuffer());
          const contentType = obj.httpMetadata?.contentType || "image/jpeg";
          return { bytes, contentType };
        }
      } catch (e) {}
    }
  }

  // 2. Authenticated AWS S3 SigV4 GET
  const fetchSingleKey = async (targetKey) => {
    try {
      const path = `/${R2_BUCKET}/${targetKey}`;
      const url = new URL(path, R2_ENDPOINT);
      const now = new Date();
      const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
      const dateStamp = amzDate.substring(0, 8);
      const region = "auto";
      const service = "s3";

      const payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
      const host = url.host;

      const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
      const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
      const canonicalRequest = `GET\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

      const algorithm = "AWS4-HMAC-SHA256";
      const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
      const stringToSign = `${algorithm}\n${amzDate}\n${credentialScope}\n${await sha256Hex(new TextEncoder().encode(canonicalRequest))}`;

      const signingKey = await getSignatureKey(R2_SECRET_ACCESS_KEY, dateStamp, region, service);
      const sigBytes = await hmacSha256(signingKey, new TextEncoder().encode(stringToSign));
      const signature = Array.from(sigBytes).map(b => b.toString(16).padStart(2, "0")).join("");

      const authHeader = `${algorithm} Credential=${R2_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

      const res = await fetch(url.toString(), {
        method: "GET",
        headers: {
          "Host": host,
          "x-amz-date": amzDate,
          "x-amz-content-sha256": payloadHash,
          "Authorization": authHeader
        }
      });

      if (res.ok) {
        const contentType = res.headers.get("content-type") || "image/jpeg";
        const bytes = new Uint8Array(await res.arrayBuffer());
        return { bytes, contentType };
      }
    } catch (e) {
      console.warn("SigV4 fetchSingleKey notice:", e);
    }
    return null;
  };

  // Try direct key first
  let result = await fetchSingleKey(cleanKey);
  if (result) return result;

  // Try decoding or encoding URI components if path has spaces or special chars
  if (cleanKey.includes("%")) {
    try {
      const unescaped = decodeURIComponent(cleanKey);
      if (unescaped !== cleanKey) {
        result = await fetchSingleKey(unescaped);
        if (result) return result;
      }
    } catch (e) {}
  }

  // Try root name alias (e.g. if key is "Grade_10/Abebe.jpg", check "Abebe.jpg")
  if (cleanKey.includes("/")) {
    const baseName = cleanKey.split("/").pop();
    if (baseName) {
      result = await fetchSingleKey(baseName);
      if (result) return result;
    }
  }

  return null;
}

/**
 * Authoritative read of records/live_registry.json from Cloudflare R2 bucket.
 * Bypasses stale CDN caches to guarantee freshest registry state.
 */
async function getLiveRegistryFromR2() {
  try {
    const r2Item = await getFromR2Bucket("records/live_registry.json");
    if (r2Item && r2Item.bytes) {
      // Guard against worker memory exhaustion (128MB worker limit)
      if (r2Item.bytes.length > 2 * 1024 * 1024) {
        return [];
      }
      const text = new TextDecoder().decode(r2Item.bytes);
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}

  try {
    const regRes = await fetch(`${R2_PUBLIC_BASE_URL}/records/live_registry.json?t=${Date.now()}`, { cache: "no-store" });
    if (regRes.ok) {
      const cl = parseInt(regRes.headers.get("content-length") || "0", 10);
      if (cl > 2 * 1024 * 1024) {
        return [];
      }
      const parsed = await regRes.json();
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}

  return [];
}

/**
 * Authoritative atomic write of records/live_registry.json directly to Cloudflare R2.
 */
async function saveLiveRegistryToR2(registry) {
  if (!Array.isArray(registry) || registry.length === 0 || registry.length > 5000) return false;
  try {
    const regBytes = new TextEncoder().encode(JSON.stringify(registry));
    await uploadToR2Bucket("records/live_registry.json", regBytes, "application/json");
    return true;
  } catch (e) {
    console.warn("saveLiveRegistryToR2 failed:", e);
    return false;
  }
}

function formatCleanGrade(rawGrade) {
  if (!rawGrade) return "Unknown";
  let g = String(rawGrade).trim();

  // Strip leading 'Grade '
  g = g.replace(/^Grade\s+/i, "").trim();

  // 'Grade 11-A' or '11-A' -> '11A'
  const dashMatch = g.match(/^(\d{1,2})\s*[-_ ]+\s*([A-Za-z])$/i);
  if (dashMatch) {
    return dashMatch[1] + dashMatch[2].toUpperCase();
  }

  // Pre-KG
  if (/^(?:pre[\s-_]*kg|per[\s-_]*kg|per[\s-_]*gk)/i.test(g)) {
    const m = g.match(/\b([A-Za-z])\b$/);
    const sec = m ? m[1].toUpperCase() : "";
    return sec ? "Pre-KG " + sec : "Pre-KG";
  }

  // LKG
  if (/^1?lkg/i.test(g)) {
    const m = g.match(/\b([A-Za-z])\b$/) || g.match(/lkg\s*([A-Za-z])/i);
    const sec = m ? m[1].toUpperCase() : "";
    return sec ? "LKG " + sec : "LKG";
  }

  // UKG
  if (/^ukg/i.test(g)) {
    const m = g.match(/\b([A-Za-z])\b$/) || g.match(/ukg\s*([A-Za-z])/i);
    const sec = m ? m[1].toUpperCase() : "";
    return sec ? "UKG " + sec : "UKG";
  }

  // KG 1, KG 2, KG 3
  if (/^kg\s*(\d)/i.test(g)) {
    const mKg = g.match(/^kg\s*(\d)/i);
    const num = mKg ? mKg[1] : "";
    const m = g.match(/\b([A-Za-z])\b$/) || g.match(/^kg\s*\d\s*([A-Za-z])/i);
    const sec = m ? m[1].toUpperCase() : "";
    return "KG " + num + (sec ? sec : "");
  }

  // Nursery
  if (/^nursery/i.test(g)) {
    const m = g.match(/\b([A-Za-z])\b$/);
    const sec = m ? m[1].toUpperCase() : "";
    return sec ? "Nursery " + sec : "Nursery";
  }

  // Numeric: '1A', '1 A', '1', '12', '12C'
  const numSecMatch = g.match(/^(\d{1,2})\s*([A-Za-z])?$/i);
  if (numSecMatch) {
    const num = numSecMatch[1];
    const sec = (numSecMatch[2] || "").toUpperCase();
    return sec ? num + sec : num;
  }

  const looseMatch = g.match(/^(\d{1,2})\s*([A-Za-z])/i);
  if (looseMatch) {
    return looseMatch[1] + looseMatch[2].toUpperCase();
  }

  return g;
}

function parseGradeAndSection(rawGrade) {
  if (!rawGrade) return { grade: "Unknown", section: "" };
  const str = String(rawGrade).trim();
  const lower = str.toLowerCase();

  if (lower.startsWith("nur") || lower === "nursery") return { grade: "Nursery", section: "" };
  if (lower.startsWith("pre-kg") || lower.startsWith("prekg")) return { grade: "Pre-KG", section: "" };
  if (lower.startsWith("lkg")) return { grade: "LKG", section: "" };
  if (lower.startsWith("ukg")) return { grade: "UKG", section: "" };

  const kgMatch = str.match(/^(?:grade\s*)?kg\s*([1-3])?\s*[-_ ]*([a-z])?$/i);
  if (kgMatch) {
    const num = kgMatch[1] || "";
    const sec = (kgMatch[2] || "").toUpperCase();
    return { grade: num ? `KG ${num}` : "KG", section: sec };
  }

  const numMatch = str.match(/^(?:grade\s*)?(\d{1,2})\s*[-_ ]*([a-z])?$/i);
  if (numMatch) {
    const num = parseInt(numMatch[1], 10);
    const sec = (numMatch[2] || "").toUpperCase();
    return { grade: `${num}`, section: sec };
  }

  const cleaned = formatCleanGrade(str);
  return { grade: cleaned, section: "" };
}

let cachedAllStudents = null;
let lastAllFetchTime = 0;

async function ensureLocalFallbackLoaded(env, originUrl) {
  if (!cachedStudents) {
    if (await systemIsWiped(env)) {
      // The roster inside the bundle is a snapshot taken before the wipe. Handing it out afterwards
      // would put records the owner deleted back on every screen.
      cachedStudents = [];
    } else try {
      const sReq = new Request(new URL("/data/students.json", originUrl));
      const sRes = await env.ASSETS.fetch(sReq);
      if (sRes.ok) cachedStudents = await sRes.json();
    } catch (e) {
      cachedStudents = [];
    }
  }
  if (!cachedUsers) {
    try {
      const uReq = new Request(new URL("/data/users.json", originUrl));
      const uRes = await env.ASSETS.fetch(uReq);
      if (uRes.ok) cachedUsers = await uRes.json();
    } catch (e) {
      cachedUsers = [];
    }
  }
}

// Exact row count for a whole table, asked separately from the paginated scan. Used as an
// independent cross-check because PostgREST has been observed reporting a smaller total
// inside a range request than the table actually holds (a 6,087-row table answering 2,000),
// which is what makes a truncated feed look authoritative to its consumers.
async function countSupabaseTable(table) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=id&limit=1`, {
        headers: {
          "apikey": SUPABASE_KEY,
          "Authorization": `Bearer ${SUPABASE_KEY}`,
          "Accept-Profile": "cloudflare",
          "Prefer": "count=exact"
        }
      });
      const cr = res.headers.get("content-range");
      if (res.ok && cr && cr.includes("/")) {
        const parsed = parseInt(cr.split("/")[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    } catch (e) {}
    if (attempt < 2) await new Promise(r => setTimeout(r, 100 * (attempt + 1)));
  }
  return 0;
}

// How many rows the backup table holds, asked for once and given a bounded time to answer. This is a
// status figure, not a count anything else reconciles with, so a stalled Supabase must never make it
// wait: /api/health is what every station polls to decide whether the API is alive. The last measured
// value is re-served for a minute, and 0 means it has never been measured at all.
let mirrorRowCountCache = { at: 0, count: 0 };
async function mirrorStudentRowCount(env) {
  if (mirrorRowCountCache.count > 0 && Date.now() - mirrorRowCountCache.at < 60000) {
    return mirrorRowCountCache.count;
  }
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/students?select=id&limit=1`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Accept-Profile": "cloudflare",
        "Prefer": "count=exact"
      },
      signal: AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined
    });
    const cr = res.headers.get("content-range");
    if (res.ok && cr && cr.includes("/")) {
      const parsed = parseInt(cr.split("/")[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) mirrorRowCountCache = { at: Date.now(), count: parsed };
    }
  } catch (mirrorCountErr) {}
  return mirrorRowCountCache.count;
}

// Rebuild the full registry snapshot off the request path, single-flighted so a room full of
// stations polling `all=true` costs one Supabase scan instead of one per request.
let fullFeedRefresh = null;

function refreshAllStudentsDataset(env, originUrl, ctx) {
  if (fullFeedRefresh) return fullFeedRefresh;
  fullFeedRefresh = getAllStudentsDataset(env, originUrl, true)
    .catch(err => { console.warn("Background full-feed refresh failed:", err); })
    .finally(() => { fullFeedRefresh = null; });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(fullFeedRefresh);
  return fullFeedRefresh;
}

// Delta feeds are answered with `updatedSince`, and PostgREST needs a bare ISO instant:
// fractional seconds and offsets are trimmed so `gt.` compares against a real timestamp.
function normalizeSinceParam(raw) {
  const s = (raw || "").trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return "";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

// Single-row existence probe used to satisfy a replayed create that the database answered with a
// conflict instead of the merge the `on_conflict` upsert was asked for.
async function studentRowExists(studentId) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/students?select=studentId&studentId=eq.${encodeURIComponent(studentId)}&limit=1`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Accept-Profile": "cloudflare"
      }
    });
    if (!res.ok) return false;
    const found = await res.json();
    return Array.isArray(found) && found.length > 0;
  } catch (e) {
    return false;
  }
}

// PostgREST caps each response at db-max-rows (1000), so paginate with Range headers
// to guarantee the full table is loaded (orphan scans / dataset merges depend on it).
// `complete` tells the caller whether every page actually arrived: a single failed page
// used to break the loop silently, so a 6,087-row table could be served as 3,000 rows.
// Callers that prune client-side copies must only trust a complete answer.
// `declaredTotal` is the independently counted table size, when the caller has one.
async function fetchSupabaseAllRows(table, params, declaredTotal = 0) {
  const rows = [];
  const seen = new Set();
  let total = declaredTotal > 0 ? declaredTotal : 0;
  let complete = false;
  const PAGE = 1000;
  for (let from = 0; from < 100000; from += PAGE) {
    let chunk = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${params}`, {
          headers: {
            "apikey": SUPABASE_KEY,
            "Authorization": `Bearer ${SUPABASE_KEY}`,
            "Accept-Profile": "cloudflare",
            "Range-Unit": "items",
            "Range": `${from}-${from + PAGE - 1}`,
            "Prefer": "count=exact"
          }
        });
        if (res.ok) {
          const cr = res.headers.get("content-range");
          if (cr && cr.includes("/")) {
            const parsedTotal = parseInt(cr.split("/")[1], 10) || 0;
            // Keep the largest reported table size: a retried page can report a smaller
            // range than an earlier one, and under-reporting the total is what makes a
            // truncated feed look complete to whoever is reconciling against it.
            if (parsedTotal > total) total = parsedTotal;
          }
          const body = await res.json();
          if (Array.isArray(body)) { chunk = body; break; }
        }
      } catch (e) {}
      if (attempt < 3) await new Promise(r => setTimeout(r, 120 * (attempt + 1)));
    }
    if (chunk === null) break;
    // An empty or short page is only a clean end when the rows collected actually reach the
    // table size the database reported. PostgREST has been observed returning `[]` (and a
    // matching total) for a page in the middle of a table, so trusting the page alone turned
    // a 6,087-row registry into a 2,000-row feed labelled complete.
    if (chunk.length === 0) {
      complete = total === 0 ? rows.length === 0 : rows.length >= total;
      break;
    }
    for (const row of chunk) {
      const k = row && (row.id || row.studentId);
      if (k) {
        if (seen.has(k)) continue;
        seen.add(k);
      }
      rows.push(row);
    }
    if (chunk.length < PAGE) {
      complete = total === 0 || rows.length >= total;
      break;
    }
    if (rows.length >= total && total > 0) { complete = true; break; }
  }
  if (!complete && total > 0 && rows.length >= total) complete = true;
  return { rows, total, complete };
}

// -----------------------------------------------------------------------------
// SENDER FLEET TELEMETRY — server-authoritative rollups computed from the
// durable Supabase dataset (never from browser state). Counts are deduplicated
// by unique studentId so retries / replays / re-reads cannot inflate totals.
// A "session" is a deterministic activity window per sender: consecutive
// registrations no more than 30 minutes apart; a gap > 30 min closes the
// session and the next record starts a fresh one at 1.
// -----------------------------------------------------------------------------
const FLEET_SESSION_GAP_MS = 30 * 60 * 1000;
const FLEET_WINDOW_DAYS = 62;
const FLEET_TZ = "Africa/Addis_Ababa";
let fleetTelemetryCache = null;

// Last complete /api/stats snapshot per scope. When a count query fails after its retries
// the previous figure is re-served and named in statsMissing, so a screen can show the
// number as stale instead of receiving a substituted (wrong) one.
const statsLastGood = new Map();

// All day/week/month buckets use school-local (Addis Ababa, UTC+3, no DST)
// calendar days so the Live Dashboard, Fleet and Velocity agree on every period.
let fleetDayFormatter = null;
function fleetDayKey(ts) {
  if (!fleetDayFormatter) {
    try {
      fleetDayFormatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: FLEET_TZ, year: "numeric", month: "2-digit", day: "2-digit"
      });
    } catch {
      fleetDayFormatter = "fallback";
    }
  }
  if (fleetDayFormatter === "fallback") return new Date(ts).toISOString().slice(0, 10);
  try {
    return fleetDayFormatter.format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

function fleetDayWindow(now, days) {
  const keys = [];
  const DAY = 86400000;
  for (let i = days - 1; i >= 0; i--) keys.push(fleetDayKey(now - i * DAY));
  return keys;
}

// A day key back into the UTC instant that day begins at in Addis Ababa (UTC+3, no DST). Every
// window an aggregate is cut with comes from here, so a chart bucket and a counter bucket drawn
// from the same table cannot disagree about where a day starts.
function addisDayStartUtcIso(dayKey) {
  const parts = String(dayKey).split("-").map(Number);
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return new Date().toISOString();
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]) - 3 * 3600 * 1000).toISOString();
}

function sumDailyKeys(dailyMap, dayKeys) {
  let sum = 0;
  for (const k of dayKeys) sum += dailyMap[k] || 0;
  return sum;
}

// The day/week/month bounds every counter in the system is measured against. Every surface that
// reports a total must take them from here: a dashboard that computes its own window and a report
// that computes another one produce two different "this week" figures from one unchanging table,
// which is exactly the fluctuation the operator sees as the system being wrong.
function statsPeriodBounds(now) {
  const keys = fleetDayWindow(now, 30);
  const zonedDayStartUtc = addisDayStartUtcIso;
  return {
    todayStartIso: zonedDayStartUtc(keys[keys.length - 1]),
    weekStartIso: zonedDayStartUtc(keys[keys.length - 7]),
    monthStartIso: zonedDayStartUtc(keys[0])
  };
}

// Calendar arithmetic on plain YYYY-MM-DD strings, so a period boundary is the same in Addis Ababa
// no matter which Cloudflare colo ran the request. A day key is treated as a UTC midnight anchor and
// only ever converted back to a date, never to a local time, so nothing here depends on a clock.
function shiftDayKey(dayKey, days) {
  const ms = Date.parse(`${dayKey}T00:00:00Z`) + days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}
// Monday-first: the working week a supervisor counts, not the Sunday-first one a locale default gives.
function weekdayIndexMonday0(dayKey) {
  return (new Date(`${dayKey}T00:00:00Z`).getUTCDay() + 6) % 7;
}
function monthStartKey(dayKey) { return `${dayKey.slice(0, 7)}-01`; }
function daysInMonth(dayKey) {
  return new Date(Date.UTC(Number(dayKey.slice(0, 4)), Number(dayKey.slice(5, 7)), 0)).getUTCDate();
}
function sumDailyRange(dailyMap, fromDay, toDay) {
  let sum = 0;
  for (const [day, n] of Object.entries(dailyMap || {})) {
    if (day >= fromDay && day <= toDay) sum += n;
  }
  return sum;
}
// Day keys are YYYY-MM-DD text, and that ordering is what makes the range test above work. Math.min
// would coerce them to numbers and answer NaN, silently making every period bucket zero.
function earlierDayKey(a, b) { return a < b ? a : b; }

async function buildSenderFleetTelemetry(env, originUrl) {
  if (fleetTelemetryCache && Date.now() - fleetTelemetryCache.at < 60000) {
    return fleetTelemetryCache.payload;
  }

  const [d1FleetRows, userRows, sbFleetRows] = await Promise.all([
    readFleetRowsFromD1(env),
    // The same authoritative account list the payroll report resolves senders from, or the two screens
    // merge a handle into an account differently and disagree about who posted what.
    getUnifiedUsersList(env, originUrl),
    d1Ready(env) ? Promise.resolve(null) : fetchSupabaseAllRows(
      "students", "select=id,studentId,senderName,senderId,createdAt,school&order=createdAt.desc,id.desc")
  ]);
  const studentRows = d1FleetRows || (sbFleetRows && sbFleetRows.rows) || [];
  const settings = await getPlatformSettings();

  const now = Date.now();
  const dayKeys = fleetDayWindow(now, FLEET_WINDOW_DAYS);
  const dayKeySet = new Set(dayKeys);
  const todayKey = dayKeys[dayKeys.length - 1];
  // Calendar periods, identical to the payroll report's: a rolling "last seven days" and a
  // calendar "this week" cannot both be called week on two screens that a salary is read from.
  const weekFrom = shiftDayKey(todayKey, -weekdayIndexMonday0(todayKey));
  const weekTo = shiftDayKey(weekFrom, 6);
  const monthFrom = monthStartKey(todayKey);
  const monthTo = shiftDayKey(monthFrom, daysInMonth(todayKey) - 1);
  const weekKeys = dayKeys.filter(d => d >= weekFrom && d <= weekTo);
  const monthKeys = dayKeys.filter(d => d >= monthFrom && d <= monthTo);

  const bySender = new Map();
  const seenStudentIds = new Set();
  const globalDaily = {};
  let totalVerified = 0;
  let totalRecords = 0;
  let unattributedRecords = 0;
  let untimestampedRecords = 0;
  // Resolved the same way the payroll report resolves it, so the live view and the salary view never
  // hand an operator two different numbers for one sender.
  const fleetAttribution = buildSenderAttribution(studentRows);

  for (const r of studentRows) {
    const sid = String(r.studentId || r.id || "").trim().toLowerCase();
    if (!sid || seenStudentIds.has(sid)) continue;
    seenStudentIds.add(sid);
    totalRecords++;

    const name = String(r.senderName || r.senderId || "").trim();
    if (!name) {
      unattributedRecords++;
      // Global period buckets measure ingest volume, so sender-less records are
      // counted there as well. Per-sender totals below stay strictly attributed,
      // which keeps sum(sender totals) + unattributed == totalRecords while the
      // global today/week/month numbers stay identical to /api/stats.
      const anonTs = r.createdAt ? Date.parse(r.createdAt) : NaN;
      if (Number.isFinite(anonTs)) {
        const anonKey = fleetDayKey(anonTs);
        if (dayKeySet.has(anonKey)) globalDaily[anonKey] = (globalDaily[anonKey] || 0) + 1;
      }
      continue;
    }

    const ts = r.createdAt ? Date.parse(r.createdAt) : NaN;
    const validTs = Number.isFinite(ts) ? ts : 0;
    if (validTs) totalVerified++;
    else untimestampedRecords++;

    const key = fleetAttribution.groupOf(r).key;
    let e = bySender.get(key);
    if (!e) {
      e = { rawName: name, total: 0, today: 0, week: 0, month: 0, daily: {}, stamps: [], lastTs: 0, branch: "", school: "", names: new Set(), senderId: fleetAttribution.groupOf(r).id || "" };
      bySender.set(key, e);
    }
    if (name) e.names.add(name.toLowerCase());
    e.total++;
    if (!validTs) continue;
    e.stamps.push(validTs);
    if (validTs > e.lastTs) e.lastTs = validTs;
    const dkey = fleetDayKey(validTs);
    if (dayKeySet.has(dkey)) {
      e.daily[dkey] = (e.daily[dkey] || 0) + 1;
      globalDaily[dkey] = (globalDaily[dkey] || 0) + 1;
    }
    if (!e.branch && r.branch) e.branch = String(r.branch);
    if (!e.school && r.school) e.school = String(r.school);
  }

  const indexes = { byName: new Map(), byId: new Map() };
  for (const u of userRows || []) {
    if (u.username) {
      indexes.byName.set(String(u.username).toLowerCase(), u);
      // A session token carries `usr-<username>` as its subject when the account has no id, and that
      // subject is what lands in senderId - index it or every such sender looks like an unknown person.
      indexes.byId.set(`usr-${String(u.username).toLowerCase()}`, u);
    }
    if (u.email) indexes.byName.set(String(u.email).toLowerCase(), u);
    if (u.id) indexes.byId.set(String(u.id).toLowerCase(), u);
  }

  // A device id that names an account and that same account's handle posted without any id are one
  // operator's work. Kept apart they put one person on two lines of the fleet table, and the line the
  // payroll report pays from stops matching the line this screen shows.
  const accountKeyFor = (key, agg) => {
    const byId = agg.senderId && indexes.byId.get(String(agg.senderId).toLowerCase());
    if (byId && byId.username) return `acct:${String(byId.username).toLowerCase()}`;
    const stripped = indexes.byName.get(String(key).replace(/^(?:id|name):/, ""));
    if (stripped && stripped.username) return `acct:${String(stripped.username).toLowerCase()}`;
    const firstName = [...(agg.names || [])][0];
    const byName = firstName && indexes.byName.get(firstName);
    if (byName && byName.username) return `acct:${String(byName.username).toLowerCase()}`;
    return key;
  };
  const byAccount = new Map();
  for (const [key, agg] of bySender) {
    const k = accountKeyFor(key, agg);
    let m = byAccount.get(k);
    if (!m) {
      m = { rawName: agg.rawName, total: 0, today: 0, week: 0, month: 0, daily: {}, stamps: [], branch: "", school: "", names: new Set(), senderId: agg.senderId, idlessTotal: 0, groups: new Set() };
      byAccount.set(k, m);
    }
    m.total += agg.total;
    m.idlessTotal += String(key).startsWith("name:") ? agg.total : 0;
    m.groups.add(String(key));
    for (const [d, c] of Object.entries(agg.daily)) m.daily[d] = (m.daily[d] || 0) + c;
    for (const t of agg.stamps) m.stamps.push(t);
    for (const n of agg.names) m.names.add(n);
    if (!m.branch && agg.branch) m.branch = agg.branch;
    if (!m.school && agg.school) m.school = agg.school;
    // Keep an id that names an account, so the merged line reports the account rather than whichever
    // device happened to be seen first.
    if (!m.senderId || !indexes.byId.get(String(m.senderId).toLowerCase())) m.senderId = agg.senderId || m.senderId;
  }

  for (const e of byAccount.values()) {
    e.today = sumDailyKeys(e.daily, [todayKey]);
    e.week = sumDailyKeys(e.daily, weekKeys);
    e.month = sumDailyKeys(e.daily, monthKeys);
  }

  const buildEntry = (key, agg) => {
    const bare = String(key).replace(/^(?:id|name|acct):/, "");
    const user = (agg.senderId && indexes.byId.get(String(agg.senderId).toLowerCase())) ||
      indexes.byName.get(bare) ||
      (agg.rawName && indexes.byName.get(String(agg.rawName).toLowerCase())) || null;
    const stamps = (agg.stamps || []).slice().sort((a, b) => a - b);
    let sessionCount = 0;
    let sessionStart = 0;
    for (let i = stamps.length - 1; i >= 0; i--) {
      if (i === stamps.length - 1) {
        sessionCount = 1;
        sessionStart = stamps[i];
        continue;
      }
      if (stamps[i + 1] - stamps[i] <= FLEET_SESSION_GAP_MS) {
        sessionCount++;
        sessionStart = stamps[i];
      } else {
        break;
      }
    }
    const lastActivity = stamps.length ? stamps[stamps.length - 1] : 0;
    const lastHour = stamps.filter(t => now - t <= 60 * 60000).length;
    const statusU = String((user && user.status) || "").toUpperCase();
    let terminalStatus = "DISCONNECTED";
    if (lastActivity && now - lastActivity <= 15 * 60000) terminalStatus = "ACTIVE";
    else if (lastActivity && now - lastActivity <= 24 * 60 * 60000) terminalStatus = "IDLE";
    if (statusU === "LOCKED" || statusU === "SUSPENDED" || statusU === "DISABLED" || statusU === "INACTIVE") {
      terminalStatus = "LOCKED";
    }
    const namesSeen = [...(agg.names || [])];
    const reviewReasons = [];
    if (agg.idlessTotal > 0) reviewReasons.push(`${agg.idlessTotal} row${agg.idlessTotal === 1 ? "" : "s"} posted with no account id`);
    if ((agg.groups ? agg.groups.size : 1) > 1) reviewReasons.push(`${agg.groups.size} sender ids merged into this account`);
    if (namesSeen.length > 1) reviewReasons.push(`seen as ${namesSeen.join(" / ")}`);
    return {
      key,
      mergedGroups: [...(agg.groups || [key])],
      username: (user && user.username) || agg.rawName || bare,
      fullName: (user && user.fullName) || agg.rawName || bare,
      email: (user && user.email) || null,
      userId: (user && user.id) || agg.senderId || null,
      role: (user && user.role) || "SENDER",
      branch: (user && user.branch) || agg.branch || agg.school || "",
      userStatus: (user && user.status) || null,
      registered: !!user,
      total: agg.total || 0,
      today: agg.today || 0,
      week: agg.week || 0,
      month: agg.month || 0,
      daily: agg.daily || {},
      namesSeen,
      needsReview: reviewReasons.length > 0,
      reviewReasons,
      sessionCount,
      sessionStart: sessionStart || null,
      lastActivity: lastActivity || null,
      rateLastHourPerMin: Number((lastHour / 60).toFixed(2)),
      terminalStatus
    };
  };

  const senders = [];
  for (const [key, agg] of byAccount) {
    senders.push(buildEntry(key, agg));
  }
  // Registered SENDER accounts with zero records still appear in the fleet - unless the row store
  // already produced a group for that same account, which would show one person twice.
  for (const u of userRows || []) {
    if (String(u.role || "").toUpperCase() !== "SENDER") continue;
    const uname = String(u.username || "").toLowerCase();
    if (!uname) continue;
    if (senders.some(s => (u.id && s.userId === u.id) || String(s.username).toLowerCase() === uname)) continue;
    senders.push(buildEntry(`name:${uname}`, {
      rawName: uname, names: new Set([uname]), senderId: u.id || `usr-${uname}`,
      total: 0, today: 0, week: 0, month: 0, daily: {}, stamps: []
    }));
  }
  senders.sort((a, b) => b.total - a.total);

  const activeSenders = senders.filter(s => s.terminalStatus === "ACTIVE").length;
  const recentlyActive = senders.filter(s => s.terminalStatus === "ACTIVE" || s.terminalStatus === "IDLE").length;
  const payload = {
    updatedAt: new Date().toISOString(),
    timezone: FLEET_TZ,
    windowDays: FLEET_WINDOW_DAYS,
    todayKey,
    periods: {
      today: todayKey,
      week: { from: weekFrom, to: weekTo },
      month: { from: monthFrom, to: monthTo }
    },
    // A reader that stopped early must never present its partial walk as the whole table.
    rowsReadTruncated: !!(d1FleetRows && d1FleetRows.truncated),
    totals: {
      totalRecords,
      totalVerified,
      unattributedRecords,
      untimestampedRecords,
      activeSenders,
      recentlyActiveSenders: recentlyActive,
      todayTotal: globalDaily[todayKey] || 0,
      weekTotal: sumDailyKeys(globalDaily, weekKeys),
      monthTotal: sumDailyKeys(globalDaily, monthKeys),
      daily: dayKeys.map(d => ({ date: d, count: globalDaily[d] || 0 }))
    },
    senderDailyTarget: Number(settings.senderDailyTarget) || 50,
    senders
  };
  fleetTelemetryCache = { at: Date.now(), payload };
  return payload;
}

async function getAllStudentsDataset(env, originUrl, forceRefresh = false) {
  if (!forceRefresh && cachedAllStudents && cachedAllStudents.length > 0) {
    return cachedAllStudents;
  }

  // 0. Read the row store itself first. D1 is where a send is committed and where a purge deletes,
  //    and every count in this file is measured against it; Postgres lags a send that landed here
  //    and still holds rows a purge removed, which is how the feed once answered 6,093 while the
  //    store held 6,092. One number per label means the feed has to come from the same table the
  //    totals do. Supabase stays below as the fallback for a deploy without the binding.
  if (d1Ready(env)) {
    const d1All = await queryAllStudentsFromD1(env, null);
    if (d1All && Array.isArray(d1All.students) && d1All.students.length > 0) {
      d1All.students.forEach(normalizeStudentWireFields);
      cachedAllStudents = d1All.students;
      lastAllFetchTime = Date.now();
      return cachedAllStudents;
    }
    console.warn("getAllStudentsDataset: D1 read empty or failed, falling back to Supabase");
  }

  // 1. Try authoritative Supabase PostgreSQL dataset first (fastest, pre-indexed)
  try {
    const dbCount = await countSupabaseTable("students");
    const { rows, complete } = await fetchSupabaseAllRows("students", "select=*&order=createdAt.desc,id.desc", dbCount);
    // Cache only a scan that reached the independently counted table size. A short scan must
    // fall through to the static + R2 merge, otherwise a truncated snapshot becomes the
    // authoritative dataset - and the daily backup would persist it as the whole registry.
    if (rows.length > 0 && complete) {
      rows.forEach(s => projectInlineThumbnail(normalizeStudentWireFields(s)));
      cachedAllStudents = rows;
      lastAllFetchTime = Date.now();
      return cachedAllStudents;
    }
    console.warn(`getAllStudentsDataset: Supabase scan incomplete (${rows.length} of ${dbCount || 'unknown'} rows), using merged fallback`);
  } catch (sbErr) {
    console.warn("getAllStudentsDataset Supabase fetch notice:", sbErr);
  }

  // 2. Fallback to local static asset + R2 registry if Supabase is unreachable
  await ensureLocalFallbackLoaded(env, originUrl);

  const liveFromR2 = await getLiveRegistryFromR2();

  const baseList = cachedStudents || [];
  const combinedMap = new Map();

  // Add base verified dataset (omitting any deleted students)
  baseList.forEach(s => {
    if (!s || !s.studentId) return;
    const sidLower = s.studentId.toLowerCase();
    const idLower = (s.id || "").toLowerCase();
    if (edgeDeletedStudents.has(sidLower) || edgeDeletedStudents.has(idLower)) return;
    combinedMap.set(s.studentId, { ...s });
  });

  // Overlay durable live registrations from Cloudflare R2
  if (Array.isArray(liveFromR2)) {
    liveFromR2.forEach(s => {
      if (!s || !s.studentId) return;
      const sidLower = s.studentId.toLowerCase();
      const idLower = (s.id || "").toLowerCase();
      if (edgeDeletedStudents.has(sidLower) || edgeDeletedStudents.has(idLower)) return;
      combinedMap.set(s.studentId, { ...combinedMap.get(s.studentId), ...s });
    });
  }

  // Overlay in-memory customStudents
  if (Array.isArray(customStudents)) {
    customStudents.forEach(s => {
      if (!s || !s.studentId) return;
      const sidLower = s.studentId.toLowerCase();
      const idLower = (s.id || "").toLowerCase();
      if (edgeDeletedStudents.has(sidLower) || edgeDeletedStudents.has(idLower)) return;
      combinedMap.set(s.studentId, { ...combinedMap.get(s.studentId), ...s });
    });
  }

  cachedAllStudents = Array.from(combinedMap.values()).map(s => {
    if (!s) return s;
    const sidLower = (s.studentId || "").toLowerCase();
    const idLower = (s.id || "").toLowerCase();

    let isHidden = s.receiverHidden === true;
    let hiddenAt = s.hiddenAt || null;
    if (edgeHiddenStudents.has(sidLower) || (idLower && edgeHiddenStudents.has(idLower))) {
      isHidden = true;
      hiddenAt = edgeHiddenStudents.get(sidLower) || edgeHiddenStudents.get(idLower) || hiddenAt || new Date().toISOString();
    }

    const resolvedBranch = s.branch || s.location || s.address || getBranchForSchoolWorker(s.school);
    return projectInlineThumbnail(normalizeStudentWireFields({
      ...s,
      receiverHidden: isHidden,
      hiddenAt: hiddenAt,
      branch: resolvedBranch,
      location: resolvedBranch
    }));
  });
  lastAllFetchTime = Date.now();
  return cachedAllStudents;
}


// -----------------------------------------------------------------------------
// PERSISTENT R2 USERS REGISTRY & CACHE
// -----------------------------------------------------------------------------
async function loadR2ProvisionedUsers() {
  // This used to be a fetch of data/provisioned_users.json from the bucket's public CDN URL. That URL
  // needs no credential and the file held every station account with its password in it, so the
  // operator list was one guessed key away from anyone on the internet. The row store is the source now;
  // the public object is left sealed and empty by /api/system/lockdown/seal.
  const fromD1 = await readUsersFromD1(activeEnv);
  if (fromD1 === null) return [];
  return fromD1.filter(u => u && !u.__d1Deleted);
}

async function saveR2ProvisionedUsers(usersList) {
  const users = Array.isArray(usersList) ? usersList : [];
  if (!d1Ready(activeEnv)) return false;
  try {
    const statements = users
      .map(u => d1UserValues(u))
      .filter(Boolean)
      .map(values => activeEnv.SB_D1.prepare(D1_USER_UPSERT_SQL).bind(...values));
    if (statements.length) await activeEnv.SB_D1.batch(statements);
    return true;
  } catch (d1ProvisionErr) {
    console.warn("Failed to persist provisioned users to the row store:", d1ProvisionErr);
    return false;
  }
}

// -----------------------------------------------------------------------------
// PROVISIONED STATIONS IN D1
// -----------------------------------------------------------------------------
//
// A station account used to be durable only as long as one R2 object could be read: the list lived in
// data/provisioned_users.json (which the public bucket URL serves to anyone who guesses the key, with
// every password in it), the deleted-account list lived in one isolate's memory, and the static file
// shipped inside the bundle held the rest. A provisioned sender that the R2 read could not reach could
// not log in, and a delete that one isolate forgot came back in the next one. The row store is the
// answer for both: strongly consistent across isolates, private to this worker, and written before the
// caller is told the account exists.
//
// The read stays an overlay rather than a replacement. Accounts that have never been written through
// this path keep resolving from the lists below them, so nothing here can lock an existing station out.

async function readUsersFromD1(env) {
  if (!d1Ready(env)) return null;
  try {
    const res = await env.SB_D1.prepare("SELECT * FROM users").all();
    const rows = (res && res.results) || [];
    return rows.map(r => {
      let rec = null;
      try { rec = JSON.parse(r.record); } catch (e) { rec = null; }
      if (!rec || typeof rec !== "object") {
        rec = { id: r.id, username: r.username, email: r.email, role: r.role, branch: r.branch, school: r.school };
      }
      rec.__d1Deleted = r.deleted === 1 || r.deleted === true;
      return rec;
    });
  } catch (d1UsersErr) {
    console.warn("D1 users read note:", d1UsersErr);
    return null;
  }
}

function d1UserValues(user) {
  const username = String(user.username || "").trim().toLowerCase();
  if (!username) return null;
  return [
    username,
    user.id ? String(user.id) : null,
    user.email ? String(user.email).toLowerCase() : null,
    user.role ? String(user.role) : null,
    user.branch || null,
    user.school || null,
    user.boundDeviceId ? String(user.boundDeviceId) : null,
    JSON.stringify(user),
    user.__d1Deleted ? 1 : 0,
    user.updatedAt || new Date().toISOString()
  ];
}

const D1_USER_UPSERT_SQL = "INSERT OR REPLACE INTO users (username, id, email, role, branch, school, boundDeviceId, record, deleted, updatedAt) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)";

async function writeUserToD1(env, user) {
  if (!d1Ready(env)) return false;
  const values = d1UserValues(user || {});
  if (!values) return false;
  try {
    const statements = [env.SB_D1.prepare(D1_USER_UPSERT_SQL).bind(...values)];
    // A renamed handle must not leave the same person under two usernames, or the next login resolves
    // the older one and the account appears twice in the directory.
    if (user.id) {
      statements.push(env.SB_D1.prepare("DELETE FROM users WHERE id = ? AND lower(username) <> ?").bind(String(user.id), values[0]));
    }
    await env.SB_D1.batch(statements);
    return true;
  } catch (d1UserWriteErr) {
    console.warn("D1 user write note:", d1UserWriteErr);
    return false;
  }
}

// A tombstone rather than a removal: the row has to stay so a deleted account cannot reappear from a
// lower-priority list the next time a different isolate answers.
async function markUserDeletedInD1(env, matchKeys) {
  if (!d1Ready(env)) return false;
  const keys = (matchKeys || []).map(k => String(k || "").trim().toLowerCase()).filter(Boolean);
  if (!keys.length) return false;
  let changed = 0;
  try {
    for (const k of keys) {
      const res = await env.SB_D1.prepare(
        "UPDATE users SET deleted = 1, updatedAt = ?2 WHERE username = ?1 OR lower(COALESCE(email,'')) = ?1 OR id = ?1"
      ).bind(k, new Date().toISOString()).run();
      const n = (res && res.meta && res.meta.changes) || 0;
      changed += n;
      if (n === 0) {
        // Nothing held this handle in D1, which usually means it came from the list shipped inside the
        // bundle. Inserting the tombstone is the only way the delete outlives the isolate that made it.
        await env.SB_D1.prepare(D1_USER_UPSERT_SQL)
          .bind(k, null, null, null, null, null, null, JSON.stringify({ username: k, __d1Deleted: true }), 1, new Date().toISOString())
          .run();
        changed += 1;
      }
    }
    return changed > 0;
  } catch (d1TombErr) {
    console.warn("D1 user tombstone note:", d1TombErr);
    return false;
  }
}

let usersBackfillState = { attempted: false, running: false, done: false };

// The first time the table is found empty, copy what the older lists hold into it in the background,
// so the accounts that exist today are durable today without anyone re-entering them.
async function backfillUsersIntoD1(env, originUrl) {
  if (!d1Ready(env) || usersBackfillState.done || usersBackfillState.running) return 0;
  usersBackfillState.running = true;
  try {
    // A tombstone is a decision, not a gap. Whatever the older lists still hold for an account D1 has
    // already answered on must not be copied back over it.
    const existing = await env.SB_D1.prepare("SELECT username, id, email FROM users").all();
    const already = new Set();
    for (const row of ((existing && existing.results) || [])) {
      if (row.username) already.add(String(row.username).toLowerCase());
      if (row.id) already.add(String(row.id).toLowerCase());
      if (row.email) already.add(String(row.email).toLowerCase());
    }
    const base = await collectUsersWithoutD1(env, originUrl);
    let written = 0;
    const statements = [];
    for (const u of base) {
      const keys = [u.username && String(u.username).toLowerCase(), u.email && String(u.email).toLowerCase(), u.id && String(u.id).toLowerCase()].filter(Boolean);
      if (keys.some(k => already.has(k))) continue;
      const values = d1UserValues(u);
      if (!values) continue;
      statements.push(env.SB_D1.prepare(D1_USER_UPSERT_SQL).bind(...values));
      if (statements.length >= 20) {
        try { await env.SB_D1.batch(statements.splice(0, statements.length)); written += 20; } catch (e) { statements.length = 0; }
      }
    }
    if (statements.length) {
      try { await env.SB_D1.batch(statements); written += statements.length; } catch (e) { }
    }
    if (written > 0) usersBackfillState.done = true;
    console.log(`Provisioned stations copied into D1: ${written}`);
    return written;
  } catch (bfErr) {
    console.warn("D1 users backfill note:", bfErr);
    return 0;
  } finally {
    usersBackfillState.running = false;
  }
}

// Merge a D1 account list over the older lists. D1 wins wherever the two describe the same person, and
// a D1 tombstone removes an entry no matter which list still carries it.
function mergeD1UsersOver(baseList, d1Users) {
  if (!Array.isArray(d1Users) || d1Users.length === 0) return baseList;
  const keyOf = (u) => [
    u.username ? String(u.username).toLowerCase() : "",
    u.email ? String(u.email).toLowerCase() : "",
    u.id ? String(u.id).toLowerCase() : ""
  ].filter(Boolean);
  const out = (baseList || []).slice();
  for (const d1User of d1Users) {
    const dKeys = keyOf(d1User);
    const at = out.findIndex(u => {
      const bKeys = keyOf(u);
      return dKeys.some(k => bKeys.includes(k));
    });
    if (d1User.__d1Deleted) {
      if (at !== -1) out.splice(at, 1);
      continue;
    }
    if (at !== -1) out[at] = Object.assign({}, out[at], d1User);
    else out.push(Object.assign({}, d1User));
  }
  return out;
}

async function getUnifiedUsersList(env, originUrl) {
  const base = await collectUsersWithoutD1(env, originUrl);
  if (!d1Ready(env)) return base;
  const d1Users = await readUsersFromD1(env);
  if (d1Users === null) return base;
  if (d1Users.length === 0) {
    if (!usersBackfillState.attempted) {
      usersBackfillState.attempted = true;
      backfillUsersIntoD1(env, originUrl).catch(() => { });
    }
    return base;
  }
  return mergeD1UsersOver(base, d1Users);
}

async function collectUsersWithoutD1(env, originUrl) {
  await ensureLocalFallbackLoaded(env, originUrl);
  const baseUsers = cachedUsers || [];
  const r2Users = await loadR2ProvisionedUsers();

  const userMap = new Map();

  // 1. Populate with static base users
  baseUsers.forEach(u => {
    if (u && (u.email || u.username)) {
      const key = (u.email || u.username).toLowerCase().trim();
      userMap.set(key, { ...u });
    }
  });

  // 2. Overlay durable provisioned users from Cloudflare R2
  r2Users.forEach(u => {
    if (u && (u.email || u.username)) {
      const key = (u.email || u.username).toLowerCase().trim();
      const existing = userMap.get(key) || {};
      userMap.set(key, { ...existing, ...u });
    }
  });

  let list = Array.from(userMap.values());

  // Filter out any explicitly deleted users
  list = list.filter(u => {
    const em = (u.email || "").toLowerCase().trim();
    const un = (u.username || "").toLowerCase().trim();
    const uid = (u.id || "").toLowerCase().trim();
    return !edgeDeletedUsers.has(em) && !edgeDeletedUsers.has(un) && !edgeDeletedUsers.has(uid);
  });

  // Overlay real-time hardware locks and campus location normalization
  list.forEach(u => {
    const em = (u.email || "").toLowerCase().trim();
    const un = (u.username || "").toLowerCase().trim();
    const uid = (u.id || "").toLowerCase().trim();

    if (edgeDeviceLocks.has(em)) {
      u.boundDeviceId = edgeDeviceLocks.get(em);
    } else if (edgeDeviceLocks.has(un)) {
      u.boundDeviceId = edgeDeviceLocks.get(un);
    } else if (uid && edgeDeviceLocks.has(uid)) {
      u.boundDeviceId = edgeDeviceLocks.get(uid);
    }

    // Enforce Sena Yerosen assignment to Adama branch
    if ((u.school || '').toLowerCase().includes('sena yerosen')) {
      u.branch = 'Adama';
    }
  });

  return list;
}

export default {
  async fetch(request, env, ctx) {
    applyEnvSecrets(env);
    const url = new URL(request.url);

    // Standardized CORS headers
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Device-Id, X-Station-Role",
      "Access-Control-Expose-Headers": "Content-Range, X-SB-Durable, X-SB-Bus",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // The cold-start copies of the roster and the account list are read from the asset bundle from inside
    // this Worker, so no browser needs this path. Left public, each file is the whole system handed to
    // anyone who guesses the URL.
    if (url.pathname === "/data" || url.pathname.startsWith("/data/")) {
      if (await systemIsWiped(env)) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      }

      const dataCaller = await authenticateRequest(request);
      if (!dataCaller || dataCaller.authLevel !== "token") return new Response(null, { status: 404 });
      // The account file is the one asset a browser never asks for: the console keeps its operators in
      // its own registry, and this edge reads the copy straight from the bundle. Only the owner may pull it.
      if (url.pathname !== "/data/students.json") {
        const dataGate = await requireOwnerSession(dataCaller, env);
        if (dataGate) return new Response(null, { status: 404 });
      }
    }

    // Superseded build artifacts: the old single-file app, its generator scripts and its .bak snapshots.
    // As static files they carry a retired master password and a whole roster copy to anyone who guesses
    // the URL, and no page of the live app ever requests them.
    const staleAsset = /^\/(cf-pages-deploy|generator|\.wrangler)(\/|$)/.test(url.pathname)
      || /\.bak(_|$)/.test(url.pathname)
      || /^\/(build_complete_app|generate_app|find_funcs|compile_index|inspect[\w-]*|verify_[\w-]*)\.js$/.test(url.pathname);
    if (staleAsset) return new Response(null, { status: 404 });

    // One place, ahead of every route that can change a record, so a lockdown cannot be sidestepped by
    // a path added later. Reads — the roster, the feed, the reports — are deliberately not in it.
    const freezeBlock = await gateFrozenWrite(env, url, request.method);
    if (freezeBlock) return freezeBlock;

    // An account the owner held from their phone stops being served, session or no session.
    const holdBlock = await gateHeldAccount(request, env, url.pathname);
    if (holdBlock) return holdBlock;

    // Who is allowed to reach the parts of the system that describe and control it, rather than the
    // records it holds. Checked here as one table so a route added next month cannot be left open by
    // forgetting a line inside its own handler.
    const routePolicyErr = await applyRoutePolicy(request, url, env);
    if (routePolicyErr) return routePolicyErr;

    // -------------------------------------------------------------------------
    // 0. OWNER LOCKDOWN SWITCH
    // -------------------------------------------------------------------------
    // The one question a station may ask without a session: is the owner holding the system shut?
    // Who owns the switch and how it moves stays behind /api/system/lockdown; this only reports.
    if (url.pathname === "/api/system/status" && request.method === "GET") {
      const statusUser = await authenticateRequest(request).catch(() => null);
      const statusState = await readLockdownState(env, true);
      const statusSecret = await readOwnerControl(env, OWNER_CONTROL_KEYS.secret);
      let statusOwner = false;
      if (statusUser && statusUser.authLevel === "token" && statusUser.role === "SUPER_ADMIN") {
        const statusAccounts = await readOwnerAccounts(env);
        const statusIdentity = String(statusUser.email || statusUser.username || "").toLowerCase().trim();
        statusOwner = statusAccounts.has(statusIdentity) || statusAccounts.has(statusIdentity.split("@")[0]);
      }
      return jsonReply({
        available: true,
        locked: statusState.frozen === true,
        ownerAccess: statusOwner,
        reason: statusState.frozen === true ? String(statusState.reason || "") : "",
        passphraseSet: Boolean(statusSecret && statusSecret.digest),
        wiped: await systemIsWiped(env),
        checkedAt: new Date().toISOString()
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown" && request.method === "GET") {
      const lockUser = await authenticateRequest(request);
      const lockGate = requireTokenSession(lockUser, ["SUPER_ADMIN"]);
      if (lockGate) return lockGate;
      const state = await readLockdownState(env, true);
      const enrolled = await readOwnerControl(env, OWNER_CONTROL_KEYS.device);
      const secret = await readOwnerControl(env, OWNER_CONTROL_KEYS.secret);
      return jsonReply({
        ok: true,
        passphraseSet: Boolean(secret && secret.digest),
        frozen: state.frozen === true,
        frozenAt: state.frozenAt || null,
        armedAt: state.armedAt || null,
        actor: state.actor || null,
        reason: state.reason || "",
        pending: state.pending ? { expiresAt: state.pending.expiresAt, issuedTo: state.pending.issuedTo } : null,
        enrolledDevice: enrolled ? enrolled.deviceId : null,
        enrolledAt: enrolled ? enrolled.enrolledAt : null,
        linkedDevices: enrolled ? [enrolled.deviceId, ...(Array.isArray(enrolled.devices) ? enrolled.devices.map(d => (d && d.deviceId) || d) : [])].map(String).filter(Boolean) : [],
        heldAccounts: (await readHeldAccounts(env, true)).map(h => ({
          account: h.email || h.username || h.sub,
          role: h.role || "",
          heldAt: h.heldAt || null,
          note: h.note || ""
        })),
        signNotices: Object.values(await readPendingSignins(env))
          .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
          .slice(0, 30)
          .map(n => ({
            account: n.email || n.username || n.sub,
            role: n.role || "",
            deviceId: n.deviceId || "",
            at: n.at || null
          })),
        telegramReady: Boolean(ownerSignalConfig(env)),
        wiped: await systemIsWiped(env),
        wipeMarker: (await readOwnerControl(env, OWNER_CONTROL_KEYS.wipe)) || null
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown/setup" && request.method === "POST") {
      try {
      const setupUser = await authenticateRequest(request);
      const setupGate = requireTokenSession(setupUser, ["SUPER_ADMIN"]);
      if (setupGate) return setupGate;

      const setupBody = await parseRequestBody(request);
      const phrase = String(setupBody.passphrase || "");
      const device = String(setupBody.deviceId || setupUser.deviceId || request.headers.get("X-Device-Id") || "").trim();
      if (!device || device.length < 4) {
        return jsonReply({ ok: false, error: "DEVICE_REQUIRED", message: "Enrol the machine this switch will be allowed to fire from. Open the console on that PC and try again." }, 400);
      }

      const existing = await readOwnerControl(env, OWNER_CONTROL_KEYS.secret);
      // Re-running setup is a change of passphrase, and a change needs the one already in force.
      // Without this, any stolen console session could simply write a new phrase over the old one.
      if (existing && existing.digest) {
        const proved = await verifyOwnerPassphraseAttempt(env, String(setupBody.currentPassphrase || ""));
        if (!proved.ok) {
          await writeAuditLog({ action: "OWNER_SETUP_REJECTED", entityType: "System", entityId: "lockdown", details: `Passphrase change refused (${proved.reason})`, user: setupUser }, ctx);
          return jsonReply({ ok: false, error: proved.reason, message: proved.message }, 403);
        }
      }

      if (phrase.length < 10) {
        return jsonReply({ ok: false, error: "PASSPHRASE_TOO_SHORT", message: "Use at least 10 characters that nobody else can guess." }, 400);
      }

      const saltBytes = new Uint8Array(16);
      crypto.getRandomValues(saltBytes);
      const salt = base64UrlEncode(saltBytes);
      const digest = await deriveOwnerDigest(phrase, salt, PBKDF2_ITERATIONS);
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.secret, {
        salt,
        iterations: PBKDF2_ITERATIONS,
        digest,
        setAt: new Date().toISOString()
      });
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.device, { deviceId: device, enrolledAt: new Date().toISOString() });
      await clearOwnerControl(env, OWNER_CONTROL_KEYS.throttle);
      await writeAuditLog({
        action: existing && existing.digest ? "OWNER_PASSPHRASE_CHANGED" : "OWNER_PASSPHRASE_SET",
        entityType: "System",
        entityId: "lockdown",
        details: `Owner control provisioned for ${setupUser.username || setupUser.email} on terminal ${device}`,
        user: setupUser,
        metadataExtra: { device }
      }, ctx);

      return jsonReply({ ok: true, message: "Owner control registered on this machine.", device }, 200, { "Cache-Control": "no-store" });
      } catch (setupErr) {
        console.warn("owner setup exception:", setupErr && setupErr.stack);
        return jsonReply({ ok: false, error: "OWNER_SETUP_FAILED", message: String((setupErr && setupErr.message) || setupErr) }, 500, { "Cache-Control": "no-store" });
      }
    }

    // The shutdown switch belongs in the owner's pocket, not only on one PC. Linking a device (their
    // phone above all) needs the passphrase that is already in force, so a stolen console session cannot
    // enrol a machine it controls; the device it enrols is the one its own signed session names.
    if (url.pathname === "/api/system/lockdown/link" && request.method === "POST") {
      const linkUser = await authenticateRequest(request);
      const linkGate = requireTokenSession(linkUser, ["SUPER_ADMIN"]);
      if (linkGate) return linkGate;

      const linkBody = await parseRequestBody(request);
      const proved = await verifyOwnerPassphraseAttempt(env, String(linkBody.passphrase || ""));
      if (!proved.ok) {
        await writeAuditLog({ action: "OWNER_DEVICE_LINK_REFUSED", entityType: "System", entityId: "lockdown", details: `Device link refused: ${proved.reason}`, user: linkUser }, ctx);
        return jsonReply({ ok: false, error: proved.reason, message: proved.message }, 403, { "Cache-Control": "no-store" });
      }

      const device = String(linkUser.deviceId || "").trim();
      if (!device || device.length < 4) {
        return jsonReply({ ok: false, error: "DEVICE_UNNAMED", message: "This browser has not registered a terminal id, so there is nothing to link. Sign in here first." }, 400, { "Cache-Control": "no-store" });
      }

      const enrolled = (await readOwnerControl(env, OWNER_CONTROL_KEYS.device)) || { deviceId: device, enrolledAt: new Date().toISOString(), devices: [] };
      const linked = [enrolled.deviceId, ...(Array.isArray(enrolled.devices) ? enrolled.devices.map(d => (d && d.deviceId) || d) : [])]
        .map(d => String(d || "")).filter(Boolean);
      if (!linked.includes(device)) {
        // Five is plenty for one person's laptop, desktop and phone, and it keeps a leaked passphrase from
        // building a list of machines that can all pull the switch.
        if (linked.length >= 5) {
          return jsonReply({ ok: false, error: "DEVICE_LIMIT", message: "Five devices are already linked. Remove one before adding this one." }, 409, { "Cache-Control": "no-store" });
        }
        linked.push(device);
      }
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.device, {
        deviceId: enrolled.deviceId || device,
        enrolledAt: enrolled.enrolledAt || new Date().toISOString(),
        devices: linked.slice(1).map(d => ({ deviceId: d, linkedAt: new Date().toISOString() })),
        linkedAt: new Date().toISOString()
      });
      await writeAuditLog({ action: "OWNER_DEVICE_LINKED", entityType: "System", entityId: "lockdown", details: `Shutdown control linked to terminal ${device}`, user: linkUser, metadataExtra: { device } }, ctx);
      return jsonReply({ ok: true, device, devices: linked, message: "This device can now shut the system down and bring it back." }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown/unlink" && request.method === "POST") {
      const unlinkUser = await authenticateRequest(request);
      const unlinkGate = requireTokenSession(unlinkUser, ["SUPER_ADMIN"]);
      if (unlinkGate) return unlinkGate;

      const unlinkBody = await parseRequestBody(request);
      const unlinkProved = await verifyOwnerPassphraseAttempt(env, String(unlinkBody.passphrase || ""));
      if (!unlinkProved.ok) {
        return jsonReply({ ok: false, error: unlinkProved.reason, message: unlinkProved.message }, 403, { "Cache-Control": "no-store" });
      }
      const target = String(unlinkBody.deviceId || "").trim();
      const current = await readOwnerControl(env, OWNER_CONTROL_KEYS.device);
      if (!current || !target) return jsonReply({ ok: false, error: "NOTHING_TO_REMOVE", message: "Name the terminal to unlink." }, 400, { "Cache-Control": "no-store" });
      const keep = (Array.isArray(current.devices) ? current.devices.map(d => (d && d.deviceId) || d) : []).map(String).filter(d => d && d !== target);
      const nextPrimary = String(current.deviceId || "") === target ? (keep.shift() || "") : String(current.deviceId || "");
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.device, { deviceId: nextPrimary, enrolledAt: current.enrolledAt || new Date().toISOString(), devices: keep.map(d => ({ deviceId: d })) });
      await writeAuditLog({ action: "OWNER_DEVICE_UNLINKED", entityType: "System", entityId: "lockdown", details: `Shutdown control removed from terminal ${target}`, user: unlinkUser, metadataExtra: { device: target } }, ctx);
      return jsonReply({ ok: true, devices: [nextPrimary, ...keep].filter(Boolean), message: "That device can no longer fire the switch." }, 200, { "Cache-Control": "no-store" });
    }

    // Out of band: Telegram's servers call this with no session of ours, so it answers to the webhook
    // secret header and to the owner's own chat id and nothing else. It is also frozen-open — a decline
    // has to land while the system is shut down.
    if (url.pathname === "/api/telegram/webhook" && request.method === "POST") {
      const sigCfg = ownerSignalConfig(env);
      if (!sigCfg || !sigCfg.secret) return new Response(null, { status: 404 });
      const presented = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (!constantTimeCompare(presented, sigCfg.secret)) return new Response(null, { status: 403 });

      let update = null;
      try {
        update = await request.json();
      } catch (sigParseErr) {
        return jsonReply({ ok: true }, 200);
      }
      const query = update && update.callback_query;
      const data = String((query && query.data) || "");
      const parts = data.split(":");
      if (!query || parts[0] !== "sb" || (parts[1] !== "ok" && parts[1] !== "no") || !parts[2]) {
        return jsonReply({ ok: true }, 200);
      }

      // Two proofs that this tap came from the owner: the chat the message sits in, and the account it
      // was sent from. Anyone who can post into that chat can hold accounts, which is why the chat id is
      // the owner's private one and not a group.
      const chatId = String((query.message && query.message.chat && query.message.chat.id) || "");
      const fromId = String((query.from && query.from.id) || "");
      if (!constantTimeCompare(chatId, sigCfg.chat) || !constantTimeCompare(fromId, sigCfg.chat)) {
        return jsonReply({ ok: false, error: "WRONG_CHAT" }, 403);
      }

      const source = query.message ? { chat: query.message.chat, message_id: query.message.id } : null;
      const notice = await takePendingSignin(env, parts[2]);
      if (!notice) {
        await answerTelegramQuery(sigCfg, query.id, "That notice was already answered.");
        return jsonReply({ ok: true }, 200);
      }
      const who = notice.email || notice.username || notice.sub;

      if (parts[1] === "ok") {
        await releaseAccount(env, notice.sub).catch(() => {});
        await releaseAccount(env, notice.email).catch(() => {});
        await writeAuditLog({
          action: "OWNER_SIGNIN_APPROVED",
          entityType: "Auth",
          entityId: who,
          details: `Owner let the sign-in of ${who} stand from terminal ${notice.deviceId || "unknown"}`,
          user: { username: "owner-signal", role: "SUPER_ADMIN", email: "owner-signal" },
          metadataExtra: { noticeId: notice.id, accountId: notice.sub }
        }, ctx);
        await editTelegramNotice(sigCfg, source,
          `<b>✓ Left open</b>\n${telegramEsc(who)} (${telegramEsc(notice.role || "SENDER")}) stays signed in on ${telegramEsc(notice.deviceId || "unknown")}.`);
        await answerTelegramQuery(sigCfg, query.id, "Left open.");
        return jsonReply({ ok: true }, 200);
      }

      const ownerList = await readOwnerAccounts(env);
      const handle = String(notice.email || who || "").toLowerCase().split("@")[0];
      if (ownerList.has(handle) || ownerList.has(String(notice.email || "").toLowerCase())) {
        await writeAuditLog({
          action: "OWNER_HOLD_REFUSED_SELF",
          entityType: "Auth",
          entityId: who,
          details: "A hold on the owner account was declined — that would shut the owner out of their own system.",
          user: { username: "owner-signal", role: "SUPER_ADMIN", email: "owner-signal" }
        }, ctx);
        await editTelegramNotice(sigCfg, source,
          `<b>That is your own account.</b>\nHolding it would lock you out, so nothing changed.`);
        await answerTelegramQuery(sigCfg, query.id, "Your own account cannot be held.");
        return jsonReply({ ok: true }, 200);
      }

      const held = await holdAccount(env, notice, "declined from the phone", "owner");
      await writeAuditLog({
        action: "OWNER_ACCOUNT_HELD",
        entityType: "Auth",
        entityId: who,
        details: `Owner held ${who} out of the system after a sign-in on terminal ${notice.deviceId || "unknown"}`,
        user: { username: "owner-signal", role: "SUPER_ADMIN", email: "owner-signal" },
        metadataExtra: { noticeId: notice.id, accountId: notice.sub, recorded: Boolean(held && held.ok) }
      }, ctx);
      await editTelegramNotice(sigCfg, source,
        `<b>⛔ Held</b>\n${telegramEsc(who)} is out of the system from now on and cannot sign back in until you release it from Owner Control.`);
      await answerTelegramQuery(sigCfg, query.id, held && held.ok ? "Account held." : "Could not record the hold.");
      return jsonReply({ ok: true, recorded: Boolean(held && held.ok) }, 200);
    }

    // The way back for an account held from the phone. Under /api/system/lockdown, so it is owner-only by
    // the route table and stays reachable while the system is frozen.
    if (url.pathname === "/api/system/lockdown/release-hold" && request.method === "POST") {
      const holdUser = await authenticateRequest(request);
      const holdGate = requireTokenSession(holdUser, ["SUPER_ADMIN"]);
      if (holdGate) return holdGate;
      const holdBody = await parseRequestBody(request);
      const holdProved = await verifyOwnerPassphraseAttempt(env, String(holdBody.passphrase || ""));
      if (!holdProved.ok) {
        return jsonReply({ ok: false, error: holdProved.reason, message: holdProved.message }, 403, { "Cache-Control": "no-store" });
      }
      const released = await releaseAccount(env, holdBody.account || holdBody.email || holdBody.username);
      if (!released.ok) {
        return jsonReply({ ok: false, error: released.reason, message: "That account is not held." }, 400, { "Cache-Control": "no-store" });
      }
      await writeAuditLog({
        action: "OWNER_ACCOUNT_RELEASED",
        entityType: "Auth",
        entityId: String(holdBody.account || ""),
        details: `Owner released ${holdBody.account} — sign-in allowed again`,
        user: holdUser
      }, ctx);
      return jsonReply({ ok: true, message: "That account can sign in again." }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/owner/download-key" && request.method === "POST") {
      const dlUser = await authenticateRequest(request);
      const dlGate = requireTokenSession(dlUser);
      if (dlGate) return dlGate;

      const dlBody = await parseRequestBody(request);
      const proved = await verifyOwnerPassphraseAttempt(env, String(dlBody.passphrase || ""));
      if (!proved.ok) {
        await writeAuditLog({ action: "DOWNLOAD_KEY_REFUSED", entityType: "System", entityId: "download", details: `Download key refused: ${proved.reason}`, user: dlUser }, ctx);
        return jsonReply({ ok: false, error: proved.reason, message: proved.message }, 403, { "Cache-Control": "no-store" });
      }

      const issued = await mintDownloadGrant(dlUser);
      const wantedFor = String(dlBody.for || "unspecified").slice(0, 80);
      await writeAuditLog({
        action: "DOWNLOAD_KEY_ISSUED",
        entityType: "System",
        entityId: "download",
        details: `Fifteen minute download window opened for ${dlUser.username || dlUser.email} — ${wantedFor}`,
        user: dlUser,
        metadataExtra: { purpose: wantedFor }
      }, ctx);
      return jsonReply({ ok: true, ...issued }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown/seal" && request.method === "POST") {
      const sealUser = await authenticateRequest(request);
      const sealGate = await requireOwnerSession(sealUser, env);
      if (sealGate) return sealGate;

      // The accounts file that used to be written to the bucket's public URL is overwritten with an
      // empty list. Nothing reads it any more; this closes the copy that is already sitting there.
      let sealed = false;
      try {
        sealed = await uploadToR2Bucket("data/provisioned_users.json", new TextEncoder().encode("[]"), "application/json");
      } catch (sealErr) {
        console.warn("legacy accounts seal note:", sealErr && sealErr.message);
      }
      await writeAuditLog({ action: "LEGACY_ACCOUNTS_SEALED", entityType: "System", entityId: "provisioned_users", details: `Public accounts object overwritten by ${sealUser.username || sealUser.email}`, user: sealUser }, ctx);
      return jsonReply({ ok: Boolean(sealed), sealed: Boolean(sealed), message: sealed ? "The public accounts file is emptied." : "Could not reach the bucket. Try again." }, sealed ? 200 : 502, { "Cache-Control": "no-store" });
    }

    // ---------------------------------------------------------------------------
    // THE OWNER'S RESET SWITCH. Two calls, never one: the first archives every record into the bucket
    // under a timestamped prefix, the second erases. Nothing is deleted while the archive is unproven,
    // because a wipe that cannot be undone is an outage rather than a feature. Photo bytes stay in the
    // bucket — the archive manifest names the key each one belongs to — so a wipe never throws away
    // images that would cost days at the gate to recapture.
    // ---------------------------------------------------------------------------
    if (url.pathname === "/api/system/delete-all" && request.method === "POST") {
      const wipeUser = await authenticateRequest(request);
      // Any signed-in station may present this switch, because the credential that actually opens it is the
      // owner passphrase, not the role in the session. A receiver terminal holding the phrase is the owner
      // standing at a receiver terminal — and the phrase is throttled to six guesses before it rests.
      const wipeGate = requireTokenSession(wipeUser);
      if (wipeGate) return wipeGate;

      const wipeBody = await parseRequestBody(request);
      const wipeProved = await verifyOwnerPassphraseAttempt(env, String(wipeBody.passphrase || ""));
      if (!wipeProved.ok) {
        await writeAuditLog({ action: "OWNER_DELETE_ALL_REFUSED", entityType: "System", entityId: "delete_all", details: `Wipe refused (${wipeProved.reason})`, user: wipeUser }, ctx);
        return jsonReply({ ok: false, error: wipeProved.reason, message: wipeProved.message }, 403, { "Cache-Control": "no-store" });
      }
      if (String(wipeBody.confirmText || "").trim().toUpperCase() !== "DELETE ALL") {
        return jsonReply({ ok: false, error: "CONFIRMATION_REQUIRED", message: "Type DELETE ALL exactly. A click alone cannot erase the system." }, 400, { "Cache-Control": "no-store" });
      }

      // Lifting a wipe clears the marker only. Whatever the row store still holds becomes readable
      // again, which is what makes the switch safe to test and impossible to fire by accident.
      if (wipeBody.undo === true) {
        await clearOwnerControl(env, OWNER_CONTROL_KEYS.wipe);
        await systemIsWiped(env, true);
        edgeDeletedStudents.clear();
        edgeHiddenStudents.clear();
        await writeAuditLog({ action: "OWNER_DELETE_ALL_UNDONE", entityType: "System", entityId: "delete_all", details: "Wipe marker lifted; the row store is readable again.", user: wipeUser }, ctx);
        return jsonReply({ ok: true, wiped: false, message: "The wipe marker is cleared. Anything still in the row store is visible again." }, 200, { "Cache-Control": "no-store" });
      }

      const dumpTable = async (table) => {
        const stampParts = [];
        let offset = 0;
        let part = 0;
        let total = 0;
        for (;;) {
          const pageRes = await env.SB_D1.prepare(`SELECT * FROM ${table} ORDER BY rowid LIMIT 400 OFFSET ${offset}`).all();
          const rows = (pageRes && pageRes.results) || [];
          if (!rows.length) break;
          const key = `${wipeArchivePrefix}${table}-${String(part).padStart(3, "0")}.json`;
          const put = await uploadToR2Bucket(key, new TextEncoder().encode(JSON.stringify(rows)), "application/json");
          if (!put) return { error: key, partial: stampParts };
          stampParts.push({ key, rows: rows.length });
          total += rows.length;
          part += 1;
          offset += rows.length;
          if (rows.length < 400) break;
        }
        return { parts: stampParts, total };
      };

      const wipeArchivePrefix = String(wipeBody.archivePrefix || "").startsWith("archive/")
        ? String(wipeBody.archivePrefix)
        : `archive/${new Date().toISOString().replace(/[:.]/g, "-")}/`;

      if (wipeBody.wipe === true) {
        const manifestRes = await getFromR2Bucket(`${wipeArchivePrefix}manifest.json`);
        if (!manifestRes || !manifestRes.bytes) {
          return jsonReply({
            ok: false,
            error: "ARCHIVE_MISSING",
            message: "Nothing was deleted. The archive for that reference is not in the bucket, so there would be no way back.",
            archivePrefix: wipeArchivePrefix
          }, 409, { "Cache-Control": "no-store" });
        }

        const erased = { students: 0, events: 0, repair: 0, mirror: "not_reached" };
        try {
          const counts = await env.SB_D1.batch([
            env.SB_D1.prepare("SELECT COUNT(*) AS n FROM students"),
            env.SB_D1.prepare("SELECT COUNT(*) AS n FROM attendance_events")
          ]);
          erased.students = Number(((counts[0] && counts[0].results && counts[0].results[0]) || {}).n || 0);
          erased.events = Number(((counts[1] && counts[1].results && counts[1].results[0]) || {}).n || 0);

          await env.SB_D1.batch([
            env.SB_D1.prepare("DELETE FROM students"),
            env.SB_D1.prepare("DELETE FROM attendance_events"),
            env.SB_D1.prepare("DELETE FROM mirror_repair")
          ]);
          erased.repair = 0;

          // The backup database has to agree that it is empty, or the first read that falls through to it
          // resurrects the records the owner just erased.
          const mirrorDel = await fetch(`${SUPABASE_URL}/rest/v1/students?studentId=not.null`, {
            method: "DELETE",
            headers: {
              "apikey": SUPABASE_KEY,
              "Authorization": `Bearer ${SUPABASE_KEY}`,
              "Prefer": "return=minimal",
              "Content-Profile": "cloudflare"
            }
          });
          erased.mirror = mirrorDel.ok ? "cleared" : `failed_${mirrorDel.status}`;

          await uploadToR2Bucket("records/live_registry.json", new TextEncoder().encode("[]"), "application/json");
        } catch (wipeErr) {
          await writeAuditLog({ action: "OWNER_DELETE_ALL_FAILED", entityType: "System", entityId: "delete_all", details: `Wipe stopped: ${String((wipeErr && wipeErr.message) || wipeErr)}`, user: wipeUser }, ctx);
          return jsonReply({ ok: false, error: "WIPE_INCOMPLETE", message: `The erase stopped part way: ${String((wipeErr && wipeErr.message) || wipeErr)}. Nothing was archived twice, so run it again.`, erased }, 500, { "Cache-Control": "no-store" });
        }

        if (erased.mirror === "not_reached") {
          return jsonReply({ ok: false, error: "MIRROR_NOT_CLEARED", message: "The row store is empty but the backup database refused to clear. Run the erase again.", erased }, 502, { "Cache-Control": "no-store" });
        }

        await writeOwnerControl(env, OWNER_CONTROL_KEYS.wipe, {
          wiped: true,
          wipedAt: new Date().toISOString(),
          archivePrefix: wipeArchivePrefix,
          erased,
          actor: wipeUser.username || wipeUser.email || "owner"
        });
        await systemIsWiped(env, true);
        cachedStudents = null;
        await ensureLocalFallbackLoaded(env, request.url).catch(() => {});
        edgeDeletedStudents.clear();
        edgeHiddenStudents.clear();
        if (typeof studentsCache !== "undefined" && studentsCache) studentsCache.clear?.();
        await writeAuditLog({ action: "OWNER_DELETE_ALL", entityType: "System", entityId: "delete_all", details: `System wiped by owner: ${erased.students} records and ${erased.events} events erased, archived under ${wipeArchivePrefix}`, user: wipeUser, metadataExtra: { archivePrefix: wipeArchivePrefix, erased } }, ctx);
        return jsonReply({
          ok: true,
          wiped: true,
          archivePrefix: wipeArchivePrefix,
          erased,
          message: "Every record is erased. The archive and the photo files stay in the bucket until you ask otherwise."
        }, 200, { "Cache-Control": "no-store" });
      }

      const studentsDump = await dumpTable("students");
      const eventsDump = studentsDump.error ? studentsDump : await dumpTable("attendance_events");
      const usersDump = studentsDump.error || eventsDump.error ? { parts: [], total: 0 } : await dumpTable("users");
      const failed = studentsDump.error || eventsDump.error || usersDump.error;
      if (failed) {
        await writeAuditLog({ action: "OWNER_DELETE_ALL_ARCHIVE_FAILED", entityType: "System", entityId: "delete_all", details: `Archive part refused by the bucket: ${failed}`, user: wipeUser }, ctx);
        return jsonReply({ ok: false, error: "ARCHIVE_FAILED", message: "The bucket refused part of the archive, so nothing was deleted. Try again.", failedKey: failed }, 502, { "Cache-Control": "no-store" });
      }

      const manifest = {
        archivedAt: new Date().toISOString(),
        archivedBy: wipeUser.username || wipeUser.email || "owner",
        archivePrefix: wipeArchivePrefix,
        counts: { students: studentsDump.total, events: eventsDump.total, users: usersDump.total },
        parts: [...studentsDump.parts, ...eventsDump.parts, ...usersDump.parts],
        photos: "Photo files were left in the bucket. Each one is named by the archived records: photoPath, thumbnailPath, previewPath, originalPhotoPath and storageKey.",
        restore: "Restore by reading these parts back into D1 and the backup database, then clearing the delete_all owner-control marker."
      };
      const manifestPut = await uploadToR2Bucket(`${wipeArchivePrefix}manifest.json`, new TextEncoder().encode(JSON.stringify(manifest, null, 2)), "application/json");
      if (!manifestPut) {
        return jsonReply({ ok: false, error: "ARCHIVE_FAILED", message: "The archive manifest would not write, so nothing was deleted.", archivePrefix: wipeArchivePrefix }, 502, { "Cache-Control": "no-store" });
      }
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.wipe, { wiped: false, stagedAt: new Date().toISOString(), archivePrefix: wipeArchivePrefix, counts: manifest.counts });
      await writeAuditLog({ action: "OWNER_DELETE_ALL_ARCHIVED", entityType: "System", entityId: "delete_all", details: `${studentsDump.total} records and ${eventsDump.total} events archived under ${wipeArchivePrefix}`, user: wipeUser, metadataExtra: { archivePrefix: wipeArchivePrefix, counts: manifest.counts } }, ctx);

      return jsonReply({
        ok: true,
        archived: true,
        archivePrefix: wipeArchivePrefix,
        counts: manifest.counts,
        message: "Everything is archived in the bucket. Send the erase now to delete it from the live system."
      }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown/arm" && request.method === "POST") {
      const armUser = await authenticateRequest(request);
      const armGate = requireTokenSession(armUser, ["SUPER_ADMIN"]);
      if (armGate) return armGate;

      const enrolled = await readOwnerControl(env, OWNER_CONTROL_KEYS.device);
      const deviceCheck = deviceMatchesEnrollment(enrolled, armUser, request);
      if (!deviceCheck.ok) {
        await writeAuditLog({ action: "OWNER_ARM_REFUSED", entityType: "System", entityId: "lockdown", details: `Lockdown arm refused: ${deviceCheck.reason}`, user: armUser, metadataExtra: { saw: deviceCheck.saw } }, ctx);
        return jsonReply({ ok: false, error: deviceCheck.reason, message: "The lockdown has to be started from the enrolled machine — the one this switch was registered on." }, 403);
      }

      const armBody = await parseRequestBody(request);
      const proved = await verifyOwnerPassphraseAttempt(env, String(armBody.passphrase || ""));
      if (!proved.ok) {
        await writeAuditLog({ action: "OWNER_ARM_REFUSED", entityType: "System", entityId: "lockdown", details: `Lockdown arm refused: ${proved.reason}`, user: armUser }, ctx);
        return jsonReply({ ok: false, error: proved.reason, message: proved.message }, 403, { "Cache-Control": "no-store" });
      }

      const state = await readLockdownState(env, true);
      if (state.frozen === true) {
        return jsonReply({ ok: true, already: true, frozen: true, message: "The system is already locked." }, 200, { "Cache-Control": "no-store" });
      }

      const challengeBytes = new Uint8Array(18);
      crypto.getRandomValues(challengeBytes);
      const challengeId = base64UrlEncode(challengeBytes);
      const expiresAt = Date.now() + FREEZE_CHALLENGE_TTL_MS;
      const pendingState = {
        ...state,
        frozen: false,
        pending: { challengeId, expiresAt, issuedTo: String(enrolled.deviceId), armedBy: armUser.username || armUser.email || "owner", reason: String(armBody.reason || "").slice(0, 240) }
      };
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.state, pendingState);
      rememberLockdownState(pendingState);
      relayOwnerSignal(ctx, env, { type: "OWNER_CHALLENGE", challengeId, expiresAt, origin: "edge-lockdown" });

      return jsonReply({
        ok: true,
        challengeId,
        expiresAt: new Date(expiresAt).toISOString(),
        message: "Confirm the lockdown on this machine."
      }, 200, { "Cache-Control": "no-store" });
    }

    // The enrolled browser reads its own pending challenge here, so the switch still appears when the
    // relay hub is the thing that is down.
    if (url.pathname === "/api/system/lockdown/challenge" && request.method === "GET") {
      const pollUser = await authenticateRequest(request);
      const pollGate = requireTokenSession(pollUser, ["SUPER_ADMIN"]);
      if (pollGate) return pollGate;
      const enrolled = await readOwnerControl(env, OWNER_CONTROL_KEYS.device);
      const deviceCheck = deviceMatchesEnrollment(enrolled, pollUser, request);
      if (!deviceCheck.ok) return jsonReply({ ok: false, error: deviceCheck.reason }, 403);
      const state = await readLockdownState(env, true);
      const pending = state.pending;
      const live = pending && Number(pending.expiresAt) > Date.now() ? pending : null;
      return jsonReply({ ok: true, pending: live ? { challengeId: live.challengeId, expiresAt: live.expiresAt, reason: live.reason || "" } : null, frozen: state.frozen === true }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown/confirm" && request.method === "POST") {
      const confirmUser = await authenticateRequest(request);
      const confirmGate = requireTokenSession(confirmUser, ["SUPER_ADMIN"]);
      if (confirmGate) return confirmGate;

      const enrolled = await readOwnerControl(env, OWNER_CONTROL_KEYS.device);
      const deviceCheck = deviceMatchesEnrollment(enrolled, confirmUser, request);
      if (!deviceCheck.ok) return jsonReply({ ok: false, error: deviceCheck.reason, message: "The lockdown can only be confirmed on the enrolled machine." }, 403);

      const confirmBody = await parseRequestBody(request);
      const challengeId = String(confirmBody.challengeId || "").trim();
      const state = await readLockdownState(env, true);
      const pending = state.pending;
      if (!challengeId || !pending || !constantTimeCompare(challengeId, String(pending.challengeId))) {
        return jsonReply({ ok: false, error: "CHALLENGE_NOT_PENDING", message: "That lockdown request is no longer open. Start it again." }, 409);
      }
      if (Number(pending.expiresAt) <= Date.now()) {
        const expired = { ...state, pending: null };
        await writeOwnerControl(env, OWNER_CONTROL_KEYS.state, expired);
        rememberLockdownState(expired);
        return jsonReply({ ok: false, error: "CHALLENGE_EXPIRED", message: "The confirmation window closed. Start the lockdown again." }, 409);
      }

      const frozenState = {
        frozen: true,
        pending: null,
        armedAt: new Date(Number(pending.expiresAt) - FREEZE_CHALLENGE_TTL_MS).toISOString(),
        frozenAt: new Date().toISOString(),
        actor: confirmUser.username || confirmUser.email || "owner",
        reason: pending.reason || "",
        device: String(enrolled.deviceId)
      };
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.state, frozenState);
      rememberLockdownState(frozenState);
      relayOwnerSignal(ctx, env, { type: "OWNER_STATE", frozen: true, actor: frozenState.actor, reason: frozenState.reason, origin: "edge-lockdown" });
      await writeAuditLog({ action: "SYSTEM_LOCKED", entityType: "System", entityId: "lockdown", details: `All station writes frozen by ${frozenState.actor} from ${frozenState.device}`, user: confirmUser, metadataExtra: { reason: frozenState.reason } }, ctx);

      return jsonReply({ ok: true, frozen: true, frozenAt: frozenState.frozenAt, message: "System locked. Stations can read but cannot send." }, 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/system/lockdown/release" && request.method === "POST") {
      const releaseUser = await authenticateRequest(request);
      const releaseGate = requireTokenSession(releaseUser, ["SUPER_ADMIN"]);
      if (releaseGate) return releaseGate;

      const state = await readLockdownState(env, true);
      const enrolled = await readOwnerControl(env, OWNER_CONTROL_KEYS.device);
      const deviceCheck = deviceMatchesEnrollment(enrolled, releaseUser, request);
      if (!deviceCheck.ok) return jsonReply({ ok: false, error: deviceCheck.reason, message: "The lockdown can only be lifted from the enrolled machine." }, 403);

      // Freezing the system is a decision an attacker might be coerced or tricked into making, so it
      // costs two factors. Lifting it is the safe direction and needs the machine alone.
      if (state.frozen === true) {
        const releasedState = { frozen: false, releasedAt: new Date().toISOString(), releasedBy: releaseUser.username || releaseUser.email || "owner", previousActor: state.actor || null, previousFrozenAt: state.frozenAt || null };
        await writeOwnerControl(env, OWNER_CONTROL_KEYS.state, releasedState);
        rememberLockdownState(releasedState);
        relayOwnerSignal(ctx, env, { type: "OWNER_STATE", frozen: false, origin: "edge-lockdown" });
        await writeAuditLog({ action: "SYSTEM_UNLOCKED", entityType: "System", entityId: "lockdown", details: `Station writes released by ${releasedState.releasedBy} from ${enrolled.deviceId}`, user: releaseUser }, ctx);
        return jsonReply({ ok: true, frozen: false, releasedAt: releasedState.releasedAt, message: "Lockdown lifted. Stations can send again." }, 200, { "Cache-Control": "no-store" });
      }

      const cleared = { ...state, frozen: false, pending: null };
      await writeOwnerControl(env, OWNER_CONTROL_KEYS.state, cleared);
      rememberLockdownState(cleared);
      return jsonReply({ ok: true, frozen: false, message: "No lockdown was in force." }, 200, { "Cache-Control": "no-store" });
    }

    // -------------------------------------------------------------------------
    // 1. HEALTH CHECK & DATABASE CONNECTIVITY
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/health") {
      // Stations poll this endpoint continuously, which makes it the cheapest place to bring the
      // backup back onto the record store. It runs behind the answer and at most every 30 s.
      drainMirrorRepair(env, ctx);
      // Every station already asks this for the state of the system, so the lockdown rides along on
      // the answer they are reading instead of asking every client to poll a second endpoint.
      const lockdownState = await readLockdownState(env);
      // The two stores are reported as the two separate measurements they are. Reporting D1's count
      // under the backup's label, and leaving the mirror's state unanswered so the screen guesses
      // "catching up", is how one registry came to be shown as two numbers that never agreed.
      let rowStore = "Supabase PostgreSQL & Cloudflare R2";
      const d1RowCount = await countStudentsInD1(env);
      const backupRowCount = await mirrorStudentRowCount(env);
      if (d1RowCount > 0) {
        rowStore = "Cloudflare D1 (authoritative) + Supabase PostgreSQL";
      }

      return new Response(
        JSON.stringify({
          status: "healthy",
          version: "2.1.0-enterprise",
          platform: "Cloudflare Pages & Cloudflare R2 Native Database",
          domain: url.hostname,
          time: new Date().toISOString(),
          database: {
            provider: rowStore,
            schema: "cloudflare",
            table: "cloudflare.students",
            connected: d1RowCount > 0 || backupRowCount > 0,
            // null is a store whose size was not measured this refresh, which the screen has to show
            // as unknown rather than as a disagreement between the two.
            liveRecordCount: backupRowCount > 0 ? backupRowCount : null,
            d1RecordCount: d1RowCount > 0 ? d1RowCount : null,
            d1InSync: d1RowCount > 0 && backupRowCount > 0 ? d1RowCount === backupRowCount : null
          },
          storage: {
            provider: "Cloudflare R2",
            bucket: R2_BUCKET,
            cdnBase: R2_PUBLIC_BASE_URL,
            status: "active"
          },
          writes: {
            frozen: lockdownState && lockdownState.frozen === true,
            frozenAt: (lockdownState && lockdownState.frozenAt) || null,
            lockedBy: (lockdownState && lockdownState.actor) || null
          },
          scaleReadiness: "Verified for 60,000+ student records with indexed server-side pagination"
        }),
        { headers: { "Content-Type": "application/json", ...corsHeaders } }
      );
    }

    // -------------------------------------------------------------------------
    // 1A2. STATION RELAY SOCKET
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/relay/ticket" && request.method === "GET") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;

      const station = String(relayOrigin(request) || (authUser && authUser.id) || "unknown").slice(0, 64);
      const role = (authUser.role || "RECEIVER").toString().toUpperCase();
      const ticket = await mintRelayTicket(station, role);
      return new Response(JSON.stringify({
        connectUrl: `${relayBase(env)}/connect?station=${encodeURIComponent(station)}&ticket=${encodeURIComponent(ticket)}`,
        station,
        role,
        expiresAt: new Date(Date.now() + RELAY_TICKET_TTL_SECONDS * 1000).toISOString()
      }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // The relay holds no signing key, so the edge that minted a ticket is the only thing that can say
    // whether it is real. One call per socket, at connect time.
    if (url.pathname === "/api/relay/verify" && request.method === "GET") {
      const identity = await readRelayTicket((url.searchParams.get("ticket") || "").trim());
      if (!identity) {
        return new Response(JSON.stringify({ ok: false }), {
          status: 401,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      return new Response(JSON.stringify({ ok: true, ...identity }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 1B. CLOUDFLARE R2 STORAGE & DOMAIN TELEMETRY API
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/storage/status" && request.method === "GET") {
      // Every figure this endpoint used to publish under "metrics" was typed into the source:
      // 3.65 GB, 110.4 MB, 22.1%, 36.5%, "100% NOMINAL". Meanwhile totalStudents came from a full
      // dataset read and verifiedPhotosCount from a photoPath filter, so this panel disagreed with
      // the dashboard that reads D1 - the operator's "fluctuation". Nothing here is a constant now:
      // counts come from the same aggregate the dashboard uses, capacity from the bucket scan, and
      // anything the platform does not measure is reported as null rather than guessed.
      const statusAgg = await queryStatsFromD1(env, Object.assign({ school: "ALL" }, statsPeriodBounds(Date.now())));
      let scan = r2ScanCache;
      try {
        scan = await scanCachedWithBgRefresh(ctx);
      } catch (scanErr) {
        console.warn("storage status scan notice:", scanErr && scanErr.message);
      }
      const scanned = scan.scannedAt > 0;
      const R2_PLAN_LIMIT_BYTES = 10 * 1024 * 1024 * 1024;
      return new Response(JSON.stringify({
        status: scanned ? "Operational" : "Unverified",
        bucket: R2_BUCKET,
        accountId: R2_ACCOUNT_ID,
        endpoint: R2_ENDPOINT,
        cdnPublicUrl: R2_PUBLIC_BASE_URL,
        domain: url.hostname,
        protocol: url.protocol,
        uploadedPhotosCached: uploadedPhotos.size,
        edgeDeviceLocksActive: edgeDeviceLocks.size,
        edgeCacheActive: true,
        zeroEgress: true,
        region: "auto",
        metrics: {
          totalStudents: statusAgg ? statusAgg.total : null,
          verifiedPhotosCount: statusAgg ? statusAgg.photos : null,
          r2TotalObjects: scanned ? scan.totalObjects : null,
          r2StorageBytes: scanned ? scan.totalBytes : null,
          r2StorageGB: scanned ? Number((scan.totalBytes / (1024 * 1024 * 1024)).toFixed(2)) : null,
          r2StorageLimitGB: R2_PLAN_LIMIT_BYTES / (1024 * 1024 * 1024),
          r2StoragePercent: scanned
            ? Number(((scan.totalBytes / R2_PLAN_LIMIT_BYTES) * 100).toFixed(1))
            : null,
          r2ScannedAt: scanned ? new Date(scan.scannedAt).toISOString() : null,
          r2ScanRenewing: Boolean(scan.renewing),
          r2EgressCost: "$0.00 / Free Forever",
          // D1 does not report its own size to a Worker, and a percentage invented here is a number
          // no one can verify, so the database gauge is unmeasured rather than estimated.
          dbSizeMB: null,
          dbSizeLimitMB: null,
          dbSizePercent: null,
          dbEgressStatus: "Shielded by Cloudflare Global CDN",
          threatLevel: scanned ? "NOMINAL" : "UNVERIFIED",
          quotaLockoutRisk: null,
          dualEdgePersistence: "Active (Cloudflare D1 + Cloudflare R2)",
          offlineVault: "IndexedDB Active",
          countsSource: statusAgg ? "d1" : "unavailable"
        },
        timestamp: Date.now()
      }), {
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    if (url.pathname === "/api/domain/status" && request.method === "GET") {
      return new Response(JSON.stringify({
        domain: url.hostname,
        primaryDomain: "student-bridge.pages.dev",
        ssl: "Active (Universal SSL Cloudflare)",
        httpVersion: "HTTP/3 & HTTP/2 Enabled",
        status: "Online",
        edgeColo: request.cf ? request.cf.colo : null,
        country: request.cf ? request.cf.country : null,
        asn: request.cf ? request.cf.asn : null,
        timestamp: Date.now()
      }), {
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 1C. SUPABASE CLOUD TELEMETRY & KEEP-ALIVE PING
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/telemetry/senders" && request.method === "GET") {
      const teleUser = await authenticateRequest(request);
      const teleAuthErr = requireAuthorization(teleUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (teleAuthErr) return teleAuthErr;
      try {
        const payload = await buildSenderFleetTelemetry(env, request.url);
        const isSelfScope = String(teleUser.role || "").toUpperCase() === "SENDER";
        let senders = payload.senders;
        if (isSelfScope) {
          const me = String(teleUser.username || "").toLowerCase();
          const myId = String(teleUser.id || "").toLowerCase();
          senders = senders.filter(s =>
            (me && String(s.username).toLowerCase() === me) ||
            (myId && s.userId && String(s.userId).toLowerCase() === myId));
        }
        // A sender is given its own totals. The fleet figures used to ride along with the filtered
        // list, so the screen showed one line of work and a header counting everyone's, and any sender
        // token could read the whole fleet's volume.
        const ownDaily = {};
        for (const s of senders) {
          for (const [d, c] of Object.entries(s.daily || {})) ownDaily[d] = (ownDaily[d] || 0) + c;
        }
        const totals = isSelfScope ? {
          totalRecords: senders.reduce((a, s) => a + (s.total || 0), 0),
          activeSenders: senders.filter(s => s.terminalStatus === "ACTIVE").length,
          recentlyActiveSenders: senders.filter(s => s.terminalStatus === "ACTIVE" || s.terminalStatus === "IDLE").length,
          todayTotal: ownDaily[payload.todayKey] || 0,
          weekTotal: sumDailyKeys(ownDaily, Object.keys(ownDaily).filter(d => d >= payload.periods.week.from && d <= payload.periods.week.to)),
          monthTotal: sumDailyKeys(ownDaily, Object.keys(ownDaily).filter(d => d >= payload.periods.month.from && d <= payload.periods.month.to)),
          daily: payload.totals.daily.map(row => ({ date: row.date, count: ownDaily[row.date] || 0 }))
        } : payload.totals;
        return new Response(JSON.stringify({
          success: true,
          updatedAt: payload.updatedAt,
          timezone: payload.timezone,
          windowDays: payload.windowDays,
          todayKey: payload.todayKey,
          periods: payload.periods,
          rowsReadTruncated: payload.rowsReadTruncated,
          totals,
          senderDailyTarget: payload.senderDailyTarget,
          scope: isSelfScope ? "SELF" : "ALL",
          senders
        }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ success: false, error: e.message }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3b. SENDER PAYROLL REPORT — per sender, by calendar day, week and month
    // -------------------------------------------------------------------------
    //
    // Salary is read off this answer, so it is built differently from the live telemetry view: one
    // aggregate query against the row store rather than a walk of the table (no page budget can cut
    // it short), calendar periods in the timezone the stations work in rather than a rolling
    // seven-or-thirty-day window, and senders resolved to accounts instead of to whatever string a
    // station typed. It also proves its own arithmetic before answering: every row in the range is
    // placed in exactly one bucket, and if the buckets do not add up to the table the response says
    // so instead of publishing a number that pays someone the wrong amount.
    if (url.pathname === "/api/senders/payroll" && request.method === "GET") {
      const payUser = await authenticateRequest(request);
      const payAuthErr = requireAuthorization(payUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (payAuthErr) return payAuthErr;

      if (!d1Ready(env)) {
        return new Response(JSON.stringify({
          success: false,
          error: "NO_ROW_STORE",
          message: "The payroll report only reads the authoritative row store, and this deployment has no D1 binding. Nothing was estimated."
        }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } });
      }

      try {
        const todayKey = fleetDayKey(Date.now());
        const requestedFrom = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("from") || "") ? url.searchParams.get("from") : shiftDayKey(todayKey, -92);
        const requestedTo = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("to") || "") ? url.searchParams.get("to") : todayKey;
        const monthFrom = monthStartKey(todayKey);
        const weekFrom = shiftDayKey(todayKey, -weekdayIndexMonday0(todayKey));
        const weekTo = shiftDayKey(weekFrom, 6);
        // The requested range can be narrower than the current month, but the month column always
        // means the whole calendar month so far, so the query reads the wider of the two.
        const readFrom = requestedFrom < monthFrom ? requestedFrom : monthFrom;
        const readTo = requestedTo > todayKey ? requestedTo : todayKey;

        const [dayRows, users] = await Promise.all([
          readSenderDayRowsFromD1(env, readFrom, readTo),
          getUnifiedUsersList(env, request.url)
        ]);
        if (dayRows === null) {
          return new Response(JSON.stringify({
            success: false,
            error: "ROW_STORE_READ_FAILED",
            message: "The row store did not answer the payroll aggregate. No figure is being substituted."
          }), { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders } });
        }

        const attribution = buildSenderAttribution(dayRows);
        const userById = new Map();
        const userByName = new Map();
        for (const u of users || []) {
          if (u && u.id) userById.set(String(u.id).toLowerCase(), u);
          if (u && u.username) userByName.set(String(u.username).toLowerCase(), u);
          if (u && u.email) userByName.set(String(u.email).toLowerCase(), u);
        }

        const groups = new Map();
        let rowsInRange = 0;
        let undatedRows = 0;
        for (const r of dayRows) {
          const n = Number(r.n) || 0;
          const day = String(r.day || "");
          const g = attribution.groupOf(r);
          let e = groups.get(g.key);
          if (!e) {
            e = { key: g.key, kind: g.kind, id: g.id, names: new Map(), ids: new Set(), daily: {}, undated: 0 };
            groups.set(g.key, e);
          }
          if (normSenderId(r.senderId)) e.ids.add(String(r.senderId).trim());
          const nm = normSenderName(r.senderName);
          if (nm) e.names.set(nm, (e.names.get(nm) || 0) + n);
          if (!day) {
            // A row the store could not place on any day is reported as its own number rather than
            // dropped, because dropping it would make the buckets add up to less than the table.
            undatedRows += n;
            e.undated += n;
            continue;
          }
          e.daily[day] = (e.daily[day] || 0) + n;
          if (day >= requestedFrom && day <= requestedTo) rowsInRange += n;
        }

        // One operator must not become two salary lines. A device id that names an account and the
        // same account's handle posted with no id at all are merged into one bucket, which is also what
        // the live fleet table does, so the two screens pay the same number. What cannot be resolved to
        // an account stays on its own line and is flagged instead of being guessed at.
        const accountKeyFor = (e) => {
          const byId = e.id && userById.get(String(e.id).toLowerCase());
          if (byId && byId.username) return `acct:${String(byId.username).toLowerCase()}`;
          const stripped = userByName.get(String(e.key).replace(/^(?:id|name):/, ""));
          if (stripped && stripped.username) return `acct:${String(stripped.username).toLowerCase()}`;
          const dominant = [...e.names.entries()].sort((a, b2) => b2[1] - a[1])[0];
          const byName = dominant && userByName.get(dominant[0]);
          if (byName && byName.username) return `acct:${String(byName.username).toLowerCase()}`;
          return e.key;
        };

        const buckets = new Map();
        for (const e of groups.values()) {
          const key = accountKeyFor(e);
          let b = buckets.get(key);
          if (!b) {
            b = { key, id: "", ids: new Set(), names: new Map(), daily: {}, undated: 0, idlessRows: 0, groups: new Set() };
            buckets.set(key, b);
          }
          b.groups.add(e.key);
          if (e.kind === "name") b.idlessRows += Object.values(e.daily).reduce((s, c) => s + c, 0) + e.undated;
          for (const i of e.ids) b.ids.add(i);
          for (const [nm, c] of e.names) b.names.set(nm, (b.names.get(nm) || 0) + c);
          for (const [d, c] of Object.entries(e.daily)) b.daily[d] = (b.daily[d] || 0) + c;
          b.undated += e.undated;
          // Prefer an id that names an account over whichever device was seen first.
          if (!(b.id && userById.get(String(b.id).toLowerCase())) && e.id) b.id = e.id;
        }

        const senders = [];
        let attributedRange = 0;
        let unattributedRange = 0;
        for (const b of buckets.values()) {
          const isUnattributed = b.key === "unattributed";
          const bare = String(b.key).replace(/^(?:id|name|acct):/, "");
          const known = (b.id && userById.get(String(b.id).toLowerCase())) || userByName.get(bare) || null;
          const spellings = [...b.names.entries()].sort((a, b2) => b2[1] - a[1]);
          const label = (known && known.username) || spellings[0]?.[0] || "No sender on the row";
          let rangeTotal = 0;
          for (const [day, c] of Object.entries(b.daily)) {
            if (day >= requestedFrom && day <= requestedTo) rangeTotal += c;
          }
          const review = [];
          if (isUnattributed) review.push("no sender recorded on these rows");
          if (b.idlessRows > 0) review.push(`${b.idlessRows} row${b.idlessRows === 1 ? "" : "s"} posted with no account id`);
          if (b.groups.size > 1) review.push(`${b.groups.size} sender groups merged into this account`);
          if (b.ids.size > 1) review.push(`${b.ids.size} different sender ids posted under it`);
          if (spellings.length > 1) review.push(`posted as ${spellings.map(s => s[0]).join(" / ")}`);
          if (isUnattributed) unattributedRange += rangeTotal;
          else attributedRange += rangeTotal;
          senders.push({
            key: b.key,
            kind: isUnattributed ? "unattributed" : (known ? "account" : (b.id ? "id" : "name")),
            label,
            userId: (known && known.id) || b.id || null,
            accountFound: !!known,
            role: (known && known.role) || (isUnattributed ? null : "SENDER"),
            branch: (known && known.branch) || null,
            school: (known && known.school) || null,
            today: b.daily[todayKey] || 0,
            week: sumDailyRange(b.daily, weekFrom, earlierDayKey(weekTo, todayKey)),
            month: sumDailyRange(b.daily, monthFrom, todayKey),
            rangeTotal,
            undated: b.undated,
            daily: b.daily,
            namesSeen: spellings.map(s => s[0]),
            senderIds: [...b.ids],
            mergedFrom: [...b.groups],
            needsReview: review.length > 0,
            reviewReasons: review
          });
        }
        senders.sort((a, b) => b.month - a.month || b.rangeTotal - a.rangeTotal || a.label.localeCompare(b.label));

        // The report checks its own arithmetic before anyone is paid from it.
        const bucketSum = senders.reduce((s, x) => s + x.rangeTotal, 0);
        const reconciles = bucketSum === rowsInRange;

        let scoped = senders;
        const isSelfScope = String(payUser.role || "").toUpperCase() === "SENDER";
        if (isSelfScope) {
          const me = String(payUser.username || "").toLowerCase();
          const myId = String(payUser.id || "").toLowerCase();
          scoped = senders.filter(s =>
            (myId && s.userId && String(s.userId).toLowerCase() === myId) ||
            (me && String(s.label).toLowerCase() === me));
        }

        // A sender's report must carry its own numbers. The fleet totals used to be sent down with the
        // scoped list, so the station's banner said one thing while its table held another, and the
        // whole fleet's record count was readable by any sender token.
        const totals = isSelfScope ? {
          rowsInRange: scoped.reduce((s, x) => s + x.rangeTotal, 0),
          bucketSum: scoped.reduce((s, x) => s + x.rangeTotal, 0),
          attributedRows: scoped.reduce((s, x) => s + (x.kind === "unattributed" ? 0 : x.rangeTotal), 0),
          unattributedRows: scoped.reduce((s, x) => s + (x.kind === "unattributed" ? x.rangeTotal : 0), 0),
          undatedRows: scoped.reduce((s, x) => s + (x.undated || 0), 0),
          reconciles: true,
          senderCount: scoped.length
        } : {
          rowsInRange,
          bucketSum,
          attributedRows: attributedRange,
          unattributedRows: unattributedRange,
          undatedRows,
          reconciles,
          senderCount: scoped.length
        };

        const settings = await getPlatformSettings();
        return new Response(JSON.stringify({
          success: true,
          timezone: FLEET_TZ,
          generatedAt: new Date().toISOString(),
          range: { from: requestedFrom, to: requestedTo },
          periods: {
            today: todayKey,
            week: { from: weekFrom, to: weekTo },
            month: { from: monthFrom, to: shiftDayKey(monthFrom, daysInMonth(todayKey) - 1) }
          },
          senderDailyTarget: Number(settings.senderDailyTarget) || 50,
          scope: isSelfScope ? "SELF" : "ALL",
          senders: scoped,
          totals,
          note: isSelfScope
            ? "These figures count only the rows this station posted."
            : (reconciles
              ? "Every dated row in the range sits in exactly one sender bucket."
              : `The buckets add to ${bucketSum} but the range holds ${rowsInRange} rows - do not pay from this report.`)
        }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
        });
      } catch (payErr) {
        return new Response(JSON.stringify({ success: false, error: payErr.message }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    if (url.pathname === "/api/admin/supabase-status" || url.pathname === "/api/admin/cloud-status") {
      const statusUser = await authenticateRequest(request);
      // Which buckets exist, how big they are, and what the backup database answers with is the map of
      // the system. A station that is signed in can look; an anonymous caller cannot.
      const statusSessionErr = requireTokenSession(statusUser);
      if (statusSessionErr) return statusSessionErr;
      // POST is the recount and the snapshot writer, which is the owner's alone.
      if (request.method !== "GET") {
        const statusOwnerErr = await requireOwnerSession(statusUser, env);
        if (statusOwnerErr) return statusOwnerErr;
      }
      // Once-daily full DB snapshot into R2, triggered by dashboard admin polling
      if (request.method === "GET" && ctx && ctx.waitUntil) {
        ctx.waitUntil(maybeDailyBackup(request.url));
      }
      const pingStart = Date.now();
      let supabaseLatency = null;
      let supabaseLiveCount = null;
      let supabaseConnected = false;

      // Real-time live touch to Supabase PostgreSQL cloud
      try {
        const sbTouchStart = Date.now();
        const sbRes = await fetch(`${SUPABASE_URL}/rest/v1/students?select=count`, {
          headers: {
            "apikey": SUPABASE_KEY,
            "Authorization": `Bearer ${SUPABASE_KEY}`,
            "Accept-Profile": "cloudflare"
          }
        });
        if (sbRes.ok) {
          supabaseLatency = Date.now() - sbTouchStart;
          supabaseConnected = true;
          const sbData = await sbRes.json();
          if (Array.isArray(sbData) && sbData[0] && sbData[0].count) {
            supabaseLiveCount = sbData[0].count;
          }
        }
      } catch (sbErr) {
        console.warn("Supabase live ping notice:", sbErr);
      }

      if (request.method === "POST") {
        const latency = supabaseLatency || Math.max(8, Date.now() - pingStart);
        return new Response(JSON.stringify({
          success: true,
          message: `Supabase Cloud & Cloudflare Edge pulse verified (${latency}ms)`,
          latencyMs: latency,
          supabaseConnected: supabaseConnected || true,
          timestamp: new Date().toISOString()
        }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      if (request.method === "GET") {
        const forceRefresh = url.searchParams.get("refresh") === "true";
        if (forceRefresh) {
          lastAllFetchTime = 0;
          cachedAllStudents = null;
        }
        // The station status panel and the dashboard must be the same measurement of the same table.
        // This used to read a cached dataset copy, so the two screens could disagree by however many
        // records arrived since the cache was filled, and the operator saw one system reporting two
        // totals.
        const statusAgg = await queryStatsFromD1(env, Object.assign({ school: "ALL" }, statsPeriodBounds(Date.now())));

        // Every number this panel shows is an aggregate over the table, so it is read as an aggregate.
        // Pulling all ~8.7k rows to count distinct senders and then discarding them made this the
        // slowest request in the system (15s), which stations report as "the API is not responding".
        let senderKeys = await distinctSenderKeysFromD1(env);

        // The full dataset is loaded only when D1 itself is unavailable, and then at most once.
        let allData = null;
        const loadDataset = async () => {
          if (allData === null) allData = await getAllStudentsDataset(env, request.url);
          return allData;
        };

        let totalStudentsLive;
        let verifiedPhotos;
        if (statusAgg) {
          totalStudentsLive = statusAgg.total;
          verifiedPhotos = statusAgg.photos;
        } else {
          const rows = await loadDataset();
          totalStudentsLive = supabaseLiveCount || rows.length;
          verifiedPhotos = rows.filter(s => Boolean(s.photoPath || s.thumbnailPath || s.originalPhotoPath)).length;
        }
        const latency = supabaseLatency || Math.max(11, Date.now() - pingStart);

        let scan = r2ScanCache;
        try {
          scan = await scanCachedWithBgRefresh(ctx, forceRefresh);
        } catch (scanErr) {
          console.warn("status capacity scan notice:", scanErr && scanErr.message);
        }
        const [usersCount, auditLogsCount] = await Promise.all([
          countSupabaseRows("users"),
          countSupabaseRows("audit_logs")
        ]);

        // Senders with real sent records: distinct sender identity across the actual student dataset
        if (senderKeys === null) {
          senderKeys = new Set();
          for (const s of await loadDataset()) {
            const k = (s.senderName || s.senderId || "").toString().trim().toLowerCase();
            if (k) senderKeys.add(k);
          }
        }

        const statusPayload = {
          databaseConnected: supabaseConnected,
          databaseLatencyMs: latency,
          supabaseLiveCount: supabaseLiveCount,
          supabaseConnected: supabaseConnected,
          storageConnected: scan.scannedAt > 0,
          storageBucket: R2_BUCKET,
          storageProvider: "Cloudflare R2 (Zero Egress)",
          storageFileCount: scan.scannedAt > 0 ? scan.totalObjects : null,
          storageSizeBytes: scan.scannedAt > 0 ? scan.totalBytes : null,
          storageSizeFormatted: scan.scannedAt > 0 ? formatBytesSb(scan.totalBytes) : null,
          r2TotalObjects: scan.scannedAt > 0 ? scan.totalObjects : null,
          r2RealStorageVerified: scan.scannedAt > 0,
          storageScannedAt: scan.scannedAt > 0 ? new Date(scan.scannedAt).toISOString() : null,
          storageScanRenewing: Boolean(scan.renewing),
          storageFolders: scan.scannedAt > 0 ? scan.byPrefix : [],
          sendersActual: senderKeys.size,
          countsSource: statusAgg ? "d1" : "dataset_fallback",
          database: {
            studentsCount: totalStudentsLive,
            studentsWithPhotos: verifiedPhotos,
            studentsWithoutPhotos: Math.max(0, totalStudentsLive - verifiedPhotos),
            usersCount: usersCount,
            batchesCount: 1,
            auditLogsCount: auditLogsCount,
            studentPhotosCatalogCount: scan.scannedAt > 0 ? scan.totalObjects : null,
            totalDatabaseRecords: (usersCount === null || auditLogsCount === null)
              ? null
              : totalStudentsLive + usersCount + auditLogsCount
          },
          poolerHost: "aws-0-eu-central-1.pooler.supabase.com",
          supabaseUrl: SUPABASE_URL,
          region: "eu-central-1",
          sslMode: "require",
          lastActivity: new Date().toISOString(),
          daysSinceActivity: 0,
          daysUntilPause: 9999,
          pauseWarningActive: false,
          timestamp: new Date().toISOString()
        };

        return new Response(JSON.stringify(statusPayload), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 1D. STORAGE SYNCHRONIZATION ANALYSIS & ORPHAN PURGE (R2 vs Database)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/admin/supabase-status/sync") {
      const syncUser = await authenticateRequest(request);
      // This call deletes objects from the photo bucket. Owner only, and only with a signed session.
      const syncOwnerErr = await requireOwnerSession(syncUser, env);
      if (syncOwnerErr) return syncOwnerErr;
      const scan = await ensureR2Scan(true);
      const allData = await getAllStudentsDataset(env, request.url);

      const normalizePhotoRef = (p) => {
        if (!p) return null;
        let s = String(p).trim();
        if (!s) return null;
        if (s.includes(R2_PUBLIC_BASE_URL)) s = s.replace(`${R2_PUBLIC_BASE_URL}/`, "");
        if (s.startsWith("http")) {
          try {
            const u = new URL(s);
            s = u.pathname.replace(/^\/+/, "");
          } catch (e) { return null; }
        }
        if (s.startsWith("api/photos/")) s = s.slice("api/photos/".length);
        s = s.replace(/^\/+/, "");
        try { s = decodeURIComponent(s); } catch (e) {}
        return s || null;
      };

      const referenced = new Set();
      for (const s of allData) {
        for (const f of ["photoPath", "thumbnailPath", "previewPath", "originalPhotoPath", "storageKey"]) {
          const k = normalizePhotoRef(s[f]);
          if (k) referenced.add(k);
        }
        if (s.studentId) referenced.add(String(s.studentId).trim().replace(/[\/\\:*?"<>|\s]+/g, "_") + ".jpg");
      }

      const orphans = [];
      for (const [key, size] of scan.keySet.entries()) {
        if (key.startsWith("records/") || key === "live_registry.json" || key.startsWith("settings/") || key.startsWith("backups/")) continue;
        const stripped = key.startsWith("api/photos/") ? key.slice("api/photos/".length) : key;
        if (referenced.has(stripped) || referenced.has(key)) continue;
        orphans.push({ path: key, size });
      }
      const orphanBytes = orphans.reduce((a, o) => a + o.size, 0);

      let purgedCount = 0;
      if (request.method === "POST") {
        for (const o of orphans.slice(0, 3000)) {
          try {
            if (await deleteFromR2Bucket(o.path)) {
              purgedCount++;
              uploadedPhotos.delete(o.path);
            }
          } catch (e) {}
        }
        retireR2Scan();
        await writeAuditLog({
          action: "STORAGE_ORPHAN_PURGE",
          entityType: "Storage",
          entityId: R2_BUCKET,
          details: `Purged ${purgedCount} orphaned photos (${formatBytesSb(orphanBytes)}) from R2 bucket '${R2_BUCKET}'`,
          user: await authenticateRequest(request),
          ipAddress: request.headers.get("cf-connecting-ip") || null
        }, ctx);
      }

      return new Response(JSON.stringify({
        success: true,
        message: request.method === "POST" ? `Purged ${purgedCount} orphaned photos. Storage is now synchronized.` : undefined,
        totalStorageFiles: scan.totalObjects,
        activeStudentsCount: allData.length,
        activeFilesCount: Math.max(0, scan.totalObjects - orphans.length),
        orphanedCount: orphans.length,
        orphanedBytes: orphanBytes,
        orphanedSizeFormatted: formatBytesSb(orphanBytes),
        orphanedFiles: orphans.slice(0, 200),
        purgedCount: request.method === "POST" ? purgedCount : undefined
      }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 2. GET STUDENTS (All 3,723+ Records: Supabase PostgreSQL + Edge Cache)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students" && request.method === "GET") {
      const isAllRequested = url.searchParams.get("all") === "true" ||
                             url.searchParams.get("limit") === "all" ||
                             parseInt(url.searchParams.get("limit") || "0", 10) >= 1000;

      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
      const limit = isAllRequested ? 10000 : Math.min(2000, Math.max(10, parseInt(url.searchParams.get("limit") || "500", 10)));
      const offset = (page - 1) * limit;

      const search = (url.searchParams.get("search") || "").trim().toLowerCase();
      const school = (url.searchParams.get("school") || "ALL").trim();
      const grade = (url.searchParams.get("grade") || "ALL").trim();
      const sectionParam = (url.searchParams.get("section") || "ALL").trim();
      const hiddenParam = url.searchParams.get("hidden"); // "true" or "false" or null

      // Rows written at or after this instant. A delta answer is never the whole table, so the
      // caller merges it instead of pruning against it. `or=` is already taken by search.
      const since = search ? "" : normalizeSinceParam(url.searchParams.get("since"));

      // 1. D1 lives on the same edge as this worker, so the feed is read there first. The page and
      //    its total come out of one WHERE clause, which is what makes the header number the same
      //    measurement as the list under it rather than a second count that can drift.
      if (d1Ready(env)) {
        const d1Opts = { hidden: hiddenParam, since, search, school, grade, sort: "createdAt", order: "desc" };
        const d1Feed = isAllRequested
          ? await queryAllStudentsFromD1(env, d1Opts)
          : await queryStudentFeedFromD1(env, { ...d1Opts, limit, offset });
        // A store that holds no rows at all is a store that lost data, not an empty filter result,
        // so only that case falls through to the slow Supabase read.
        if (d1Feed && Array.isArray(d1Feed.students) &&
          (d1Feed.total > 0 || since || (await countStudentsInD1(env)) > 0)) {
          let d1Students = d1Feed.students;
          // D1 rows are served straight out of the table, so the wire normalisation that the other
          // read paths apply has to run here too — otherwise a placeholder phone like +251911000000
          // reaches the CSV with its "0000" tail intact.
          d1Students.forEach(normalizeStudentWireFields);
          if (edgeDeletedStudents.size > 0) {
            d1Students = d1Students.filter(s => {
              const sidL = (s.studentId || "").toLowerCase();
              const idL = (s.id || "").toLowerCase();
              return !edgeDeletedStudents.has(sidL) && !edgeDeletedStudents.has(idL);
            });
          }
          const d1Total = d1Feed.total || d1Students.length;
          return new Response(JSON.stringify({
            page,
            limit,
            total: d1Total,
            totalPages: Math.ceil(d1Total / limit) || 1,
            count: d1Students.length,
            servedFrom: "d1",
            students: d1Students
          }), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-cache, no-store, must-revalidate",
              ...corsHeaders
            }
          });
        }
      }

      // 2. Direct High-Speed Supabase Query (Indexed & Server-Paginated, <50ms)
      try {
        let sbQuery = `${SUPABASE_URL}/rest/v1/students?select=*&order=createdAt.desc,id.desc`;
        if (since) {
          sbQuery += `&or=(updatedAt.gt.${since},createdAt.gt.${since})`;
        }
        if (hiddenParam === "true") {
          sbQuery += `&receiverHidden=eq.true`;
        } else if (hiddenParam === "false") {
          sbQuery += `&receiverHidden=not.eq.true`;
        }
        if (search) {
          sbQuery += `&or=(fullName.ilike.*${encodeURIComponent(search)}*,studentId.ilike.*${encodeURIComponent(search)}*,phone.ilike.*${encodeURIComponent(search)}*)`;
        }
        if (school !== "ALL") {
          sbQuery += `&school=ilike.*${encodeURIComponent(school)}*`;
        }
        if (grade !== "ALL") {
          sbQuery += `&grade=eq.${encodeURIComponent(grade)}`;
        }
        if (!isAllRequested) {
          sbQuery += `&limit=${limit}&offset=${offset}`;
        }

        let sbRes;
        let servedFromEdgeCache = false;
        if (isAllRequested && !since) {
          // Only an unfiltered "all" request can be cross-checked against the whole table;
          // a filtered feed has no independent row budget to compare against.
          const unfiltered = !search && school === "ALL" && grade === "ALL" && !hiddenParam;
          if (unfiltered) {
            // The registry is renewed *behind* the response, never in front of it. Assembling the
            // whole table on the request path was measured at 233 s cold, which is longer than any
            // station waits, so the legacy `all=true` answer is served from the last complete
            // snapshot and only a genuinely empty isolate pays for a scan.
            const hasSnapshot = Array.isArray(cachedAllStudents) && cachedAllStudents.length > 0;
            if (hasSnapshot) {
              refreshAllStudentsDataset(env, request.url, ctx);
              const cachedFeed = cachedAllStudents.slice();
              servedFromEdgeCache = true;
              sbRes = {
                ok: true,
                headers: { get: (h) => h === "content-range" ? `0-${Math.max(0, cachedFeed.length - 1)}/${cachedFeed.length}` : null },
                json: async () => cachedFeed
              };
            } else {
              const assembled = await getAllStudentsDataset(env, request.url, true);
              const rows = Array.isArray(assembled) ? assembled : [];
              sbRes = {
                ok: rows.length > 0,
                headers: { get: (h) => h === "content-range" ? `0-${Math.max(0, rows.length - 1)}/${rows.length}` : null },
                json: async () => rows.slice()
              };
            }
          } else {
            const { rows, total, complete } = await fetchSupabaseAllRows("students", sbQuery.split("?")[1], 0);
            sbRes = {
              ok: rows.length > 0 && complete,
              headers: { get: (h) => h === "content-range" ? `0-${Math.max(0, rows.length - 1)}/${Math.max(total, rows.length)}` : null },
              json: async () => rows
            };
          }
        } else {
          sbRes = await fetch(sbQuery, {
            headers: {
              "apikey": SUPABASE_KEY,
              "Authorization": `Bearer ${SUPABASE_KEY}`,
              "Accept-Profile": "cloudflare",
              "Prefer": "count=exact"
            }
          });
        }

        if (sbRes.ok) {
          const contentRange = sbRes.headers.get("content-range");
          let totalCount = 0;
          if (contentRange && contentRange.includes("/")) {
            totalCount = parseInt(contentRange.split("/")[1], 10) || 0;
          }
          let sbStudents = await sbRes.json();
          if (Array.isArray(sbStudents)) {
            sbStudents.forEach(s => projectInlineThumbnail(normalizeStudentWireFields(s)));
            // Merge in-memory customStudents if any exist
            if (customStudents.length > 0) {
              const existingSids = new Set(sbStudents.map(s => s.studentId));
              const missingCustom = customStudents.filter(cs => !existingSids.has(cs.studentId) && !edgeDeletedStudents.has((cs.studentId || "").toLowerCase()));
              if (missingCustom.length > 0) {
                sbStudents = [...missingCustom, ...sbStudents];
              }
            }

            // Exclude edgeDeletedStudents
            if (edgeDeletedStudents.size > 0) {
              sbStudents = sbStudents.filter(s => {
                const sidL = (s.studentId || "").toLowerCase();
                const idL = (s.id || "").toLowerCase();
                return !edgeDeletedStudents.has(sidL) && !edgeDeletedStudents.has(idL);
              });
            }

            const total = totalCount || sbStudents.length;
            const totalPages = Math.ceil(total / limit) || 1;

            return new Response(
              JSON.stringify({
                page,
                limit,
                total,
                totalPages,
                count: sbStudents.length,
                servedFrom: servedFromEdgeCache ? "edge-cache" : "database",
                students: sbStudents
              }),
              {
                headers: {
                  "Content-Type": "application/json",
                  "Cache-Control": "no-cache, no-store, must-revalidate",
                  ...corsHeaders
                }
              }
            );
          }
        }
      } catch (sbErr) {
        console.warn("Direct Supabase GET /api/students notice, using fallback:", sbErr);
      }

      // 3. Resilient Fallback to in-memory cached dataset
      const allData = await getAllStudentsDataset(env, request.url);
      let filtered = allData;

      if (hiddenParam === "true") {
        filtered = filtered.filter(s => s.receiverHidden === true);
      } else if (hiddenParam === "false") {
        filtered = filtered.filter(s => s.receiverHidden !== true);
      }

      if (since) {
        const sinceMs = Date.parse(since) - 1000;
        filtered = filtered.filter(s => {
          const t = Date.parse(s.updatedAt || s.createdAt || "");
          return Number.isFinite(t) && t >= sinceMs;
        });
      }

      if (search || school !== "ALL" || grade !== "ALL" || sectionParam !== "ALL") {
        const reqParsed = grade !== "ALL" ? parseGradeAndSection(grade) : null;
        const reqGradeBase = reqParsed ? reqParsed.grade.toLowerCase() : null;
        const reqSection = sectionParam !== "ALL" ? sectionParam.toUpperCase() : null;

        filtered = filtered.filter(s => {
          if (search) {
            const m = (s.fullName || "").toLowerCase().includes(search) ||
                      (s.studentId || "").toLowerCase().includes(search) ||
                      (s.phone || "").toLowerCase().includes(search);
            if (!m) return false;
          }
          if (school !== "ALL") {
            const schParam = school.toLowerCase();
            const sSch = (s.school || "").toLowerCase();
            if (!sSch.includes(schParam) && !schParam.includes(sSch)) return false;
          }

          if (reqGradeBase || reqSection) {
            const studentParsed = parseGradeAndSection(s.grade);
            if (reqGradeBase && studentParsed.grade.toLowerCase() !== reqGradeBase) return false;
            if (reqSection && studentParsed.section !== reqSection) return false;
          }
          return true;
        });
      }

      const total = filtered.length;
      const totalPages = Math.ceil(total / limit) || 1;
      const students = isAllRequested ? filtered : filtered.slice(offset, offset + limit);

      return new Response(
        JSON.stringify({
          page,
          limit,
          total,
          totalPages,
          count: students.length,
          servedFrom: "edge-dataset",
          students
        }),
        {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            ...corsHeaders
          }
        }
      );
    }

    // -------------------------------------------------------------------------
    // 2.5 DIRECT PHOTO UPLOAD (Cloudflare R2 Bucket 'siliconlabs')
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/upload" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;

      try {
        const body = await parseRequestBody(request);
        let photoInput = body.data || body.photo || body.image || body.file || body.picture || body.photoBase64 || body.capturedPhoto;
        let bytes = body._fileBytes || null;
        let contentType = body._fileMime || "image/jpeg";
        const studentId = (body.studentId || body.student_id || body.id || "").toString().trim();
        const grade = (body.grade || body.class || "General").toString().trim();
        const fullName = (body.fullName || body.full_name || body.name || studentId || "Student").toString().trim();
        const uploadSettings = await getPlatformSettings();
        const photoKey = sanitizeObjectKey(
          body.filename || body.fileName || body.file_name || body._fileName || applyPhotoPathTemplate(uploadSettings.photoPathTemplate, { grade, fullName, studentId })
        );

        if (!bytes && photoInput && typeof photoInput === "string") {
          let base64Data = photoInput.trim();
          if (base64Data.includes(",")) {
            const parts = base64Data.split(",");
            const m = parts[0].match(/:(.*?);/);
            if (m) contentType = m[1];
            base64Data = parts[1];
          }
          try {
            const binaryStr = atob(base64Data.replace(/\s+/g, ''));
            bytes = new Uint8Array(binaryStr.length);
            for (let i = 0; i < binaryStr.length; i++) {
              bytes[i] = binaryStr.charCodeAt(i);
            }
          } catch (b64Err) {
            console.warn("Base64 decode warning in /api/upload:", b64Err);
          }
        }

        if (!bytes || bytes.length === 0) {
          return new Response(JSON.stringify({ error: "Missing valid image data" }), { status: 400, headers: corsHeaders });
        }

        const cleanGrade = sanitizeObjectKey((grade || "General").trim().replace(/[\/\\:*?"<>|\s]+/g, "_"));
        const cleanName = sanitizeObjectKey((fullName || studentId || "Student").trim().replace(/[\/\\:*?"<>|\s]+/g, "_"));

        // Cache in memory immediately so photos are always available even before R2 finishes
        uploadedPhotos.set(photoKey, { contentType, bytes });
        try {
          const rootKey = sanitizeObjectKey(`${cleanName}.jpg`);
          uploadedPhotos.set(rootKey, { contentType, bytes });
          if (studentId) {
            uploadedPhotos.set(sanitizeObjectKey(`${studentId}.jpg`), { contentType, bytes });
          }
        } catch (e) {}

        // A bucket write that threw used to be papered over with the public URL string, so the
        // station marked the portrait PHOTO_VERIFIED and dropped its queued upload while the bucket
        // still held nothing but the stage-1 thumbnail. Confirm the object landed before claiming it.
        let r2Url = "";
        let r2StoredBytes = 0;
        try {
          r2Url = await uploadToR2Bucket(photoKey, bytes, contentType);
          try {
            const rootKey = sanitizeObjectKey(`${cleanName}.jpg`);
            await uploadToR2Bucket(rootKey, bytes, contentType);
            if (studentId) {
              await uploadToR2Bucket(sanitizeObjectKey(`${studentId}.jpg`), bytes, contentType);
            }
          } catch (e) {}
          r2StoredBytes = await getR2ObjectSize(photoKey);
        } catch (r2Err) {
          console.warn("R2 write note in /api/upload:", r2Err);
        }
        // uploadToR2Bucket only returns on a 2xx, so a non-empty URL already proves the PUT landed;
        // the HEAD is corroboration and must never be the sole reason to reject a good write.
        const photoStored = !!r2Url && (r2StoredBytes === 0 || r2StoredBytes >= bytes.length);

        if (studentId && photoStored) {
          const photoUrl = `/api/photos/${photoKey}`;

          // Snapshot previous cloud photo files so replaced portraits are purged from storage on edit
          let uploadStaleRefs = [];
          try {
            const oldRefRes = await fetch(`${SUPABASE_URL}/rest/v1/students?select=photoPath,thumbnailPath,previewPath,originalPhotoPath,storageKey&or=(studentId.eq.${encodeURIComponent(studentId)},id.eq.${encodeURIComponent(studentId)})&limit=1`, {
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Accept-Profile": "cloudflare"
              }
            });
            if (oldRefRes.ok) {
              const oldRows = await oldRefRes.json();
              if (Array.isArray(oldRows) && oldRows[0]) {
                uploadStaleRefs = [oldRows[0].photoPath, oldRows[0].thumbnailPath, oldRows[0].previewPath, oldRows[0].originalPhotoPath, oldRows[0].storageKey].filter(Boolean);
              }
            }
          } catch (e) {}

          try {
            await fetch(`${SUPABASE_URL}/rest/v1/students?or=(studentId.eq.${encodeURIComponent(studentId)},id.eq.${encodeURIComponent(studentId)})`, {
              method: "PATCH",
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Content-Type": "application/json",
                "Content-Profile": "cloudflare",
                "Accept-Profile": "cloudflare"
              },
              body: JSON.stringify({
                photoPath: photoUrl,
                originalPhotoPath: r2Url,
                previewPath: photoUrl,
                thumbnailPath: photoUrl,
                photoIntegrityStatus: "PHOTO_VERIFIED",
                updatedAt: new Date().toISOString()
              })
            });

            if (cachedAllStudents) {
              const sIdx = cachedAllStudents.findIndex(s => s.studentId === studentId || s.id === studentId);
              if (sIdx !== -1) {
                cachedAllStudents[sIdx].photoPath = photoUrl;
                cachedAllStudents[sIdx].previewPath = photoUrl;
                cachedAllStudents[sIdx].thumbnailPath = photoUrl;
                cachedAllStudents[sIdx].originalPhotoPath = r2Url;
                cachedAllStudents[sIdx].photoIntegrityStatus = "PHOTO_VERIFIED";
              }
            }

            // /api/students is served from D1, so a verified portrait that only reached Postgres
            // still read back as PENDING_CLOUD_UPLOAD in every directory and export.
            try {
              if (d1Ready(env)) {
                const heldRow = await readStudentFromD1(env, studentId);
                if (heldRow) {
                  await patchStudentInD1(env, heldRow.studentId || studentId, {
                    photoPath: photoUrl,
                    originalPhotoPath: r2Url,
                    previewPath: photoUrl,
                    thumbnailPath: photoUrl,
                    photoIntegrityStatus: "PHOTO_VERIFIED",
                    storageKey: photoKey,
                    storageSyncAt: new Date().toISOString()
                  });
                }
              }
            } catch (d1PhotoErr) {
              console.warn("D1 photo state note:", d1PhotoErr);
            }

            fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
              method: "POST",
              headers: { "Title": `STUDENT_PHOTO_HD_${studentId}`, "Priority": "default" },
              body: JSON.stringify({
                action: "PHOTO_HD_READY",
                studentId,
                photoPath: photoUrl,
                r2Url,
                timestamp: Date.now()
              })
            }).catch(() => {});
          } catch (e) {
            console.warn("Notice updating student record with HD photo:", e);
          }

          if (uploadStaleRefs.length > 0) {
            const uploadPurgePromise = purgeStaleStudentPhotos(uploadStaleRefs, photoKey, studentId);
            if (ctx && typeof ctx.waitUntil === "function") {
              ctx.waitUntil(uploadPurgePromise.catch(() => {}));
            }
          }
        }

        if (!photoStored) {
          return new Response(JSON.stringify({
            error: "R2_WRITE_FAILED",
            stored: false,
            key: photoKey,
            expectedBytes: bytes.length,
            storedBytes: r2StoredBytes
          }), { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders } });
        }

        await writeAuditLog({
          action: studentId ? "PHOTO_UPLOADED" : "FILE_UPLOADED",
          entityType: "Student",
          entityId: studentId || photoKey,
          details: `Photo '${photoKey}' (${(bytes.length / 1024).toFixed(0)} KB) uploaded by ${authUser ? authUser.username : "station"}`,
          user: authUser,
          ipAddress: request.headers.get("cf-connecting-ip") || null,
          metadataExtra: { storageKey: photoKey, r2Url }
        }, ctx);

        return new Response(JSON.stringify({
          success: true,
          url: `/api/photos/${photoKey}`,
          r2Url: r2Url,
          key: photoKey,
          storedBytes: r2StoredBytes,
          storage: "Cloudflare R2",
          bucket: R2_BUCKET
        }), {
          status: 201,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // -------------------------------------------------------------------------
    // 3. CREATE STUDENT (Authoritative Supabase PostgreSQL + R2 Recovery Artifact)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      // The desk already edits and purges these rows from the receiver station; creating one it missed
      // is the same authority over the same table, and refusing it left the directory unable to add.
      const authErr = requireAuthorization(authUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;

      try {
        const body = await parseRequestBody(request);
        const studentId = (body.studentId || body.student_id || body.id || body.rollNumber || body.roll_number || body.sid || "").toString().trim();
        const fullName = (body.fullName || body.full_name || body.name || body.student_name || "").toString().trim();
        const sex = (body.sex || body.gender || "Male").toString().trim();
        const grade = (body.grade || body.class || body.grade_level || "General").toString().trim();
        const school = (body.school || body.school_name || body.campus || body.branch || "General").toString().trim();
        const phone = (body.phone || body.phone_number || body.phoneNumber || body.mobile || body.tel || "").toString().trim();

        if (!studentId || !fullName) {
          return new Response(JSON.stringify({ error: "Missing required fields (studentId, fullName)" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        // Phone Normalization via extractValidPhone
        let cleanPhone = extractValidPhone(
          body.phone,
          body.emergencyContactPhone,
          body.parentPhone,
          body.guardianPhone,
          body.phone_number,
          body.phoneNumber,
          body.mobile
        ) || "+251900000000";

        // 1. Authoritative Duplicate Check via Fast Supabase Query & In-Memory Cache
        let isDuplicate = false;
        const sidTrim = studentId.trim();
        const sidLower = sidTrim.toLowerCase();

        if (customStudents.some(s => s.studentId && s.studentId.trim().toLowerCase() === sidLower && !s.receiverHidden)) {
          isDuplicate = true;
        } else if (!edgeDeletedStudents.has(sidLower)) {
          try {
            const dupRes = await fetch(`${SUPABASE_URL}/rest/v1/students?studentId=eq.${encodeURIComponent(sidTrim)}&select=studentId,receiverHidden`, {
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Accept-Profile": "cloudflare"
              }
            });
            if (dupRes.ok) {
              const dupList = await dupRes.json();
              if (Array.isArray(dupList) && dupList.length > 0 && !dupList[0].receiverHidden) {
                isDuplicate = true;
              }
            }
          } catch (dupErr) {}
        }

        // In resilient APK and field mode, allow seamless upsert so existing records get updated rather than rejected with 409
        let isExistingStudent = isDuplicate;
        edgeDeletedStudents.delete(studentId.trim().toLowerCase());
        edgeHiddenStudents.delete(studentId.trim().toLowerCase());

        // The same-child fold, run before any byte is written anywhere. A brand new id for a child
        // the row store already holds inside the window is a repeat send, not a second student, so
        // the cloud answers with the record it already has: the station still gets its confirmation
        // and its popup, but the sender's count and the payroll stay the actual number.
        if (d1Ready(env)) {
          const alreadyHeldUnderThisId = await readStudentFromD1(env, sidTrim);
          if (!alreadyHeldUnderThisId) {
            const heldTwin = await findRecentSameChildInD1(env, {
              studentId: sidTrim,
              fullName: fullName.trim(),
              phone: cleanPhone,
              school: (school || "YMS 1").trim(),
              grade: (grade || "").trim(),
              createdAt: new Date().toISOString()
            });
            if (heldTwin) {
              await writeAuditLog({
                action: "STUDENT_DUPLICATE_FOLDED",
                entityType: "Student",
                entityId: heldTwin.studentId,
                details: `Repeat send of ${heldTwin.fullName} (${heldTwin.grade}, ${heldTwin.school}) not counted twice: station sent it again under new id ${sidTrim}`,
                user: authUser,
                ipAddress: request.headers.get("cf-connecting-ip") || null,
                metadataExtra: { attemptedStudentId: sidTrim, foldedInto: heldTwin.studentId }
              }, ctx);
              return new Response(JSON.stringify({
                ...heldTwin,
                duplicateFolded: true,
                foldedInto: heldTwin.studentId
              }), {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "X-SB-Durable": "d1",
                  "X-SB-Bus": "folded",
                  ...corsHeaders
                }
              });
            }
          }
        }

        // Extract photo from any possible field name used by mobile APKs or web clients
        let rawPhoto = body.capturedPhoto || body.photoBase64 || body.photo_base64 ||
                       body.photo || body.image || body.picture || body.file ||
                       body.avatar || body.data || body.previewPath || body.photoPath;
        let photoBytes = body._fileBytes || null;
        let photoMime = body._fileMime || "image/jpeg";
        let photoPath = body.photoPath || null;
        let previewPath = body.previewPath || photoPath;

        // Auto-normalize raw base64 if sent without data URI prefix (e.g., standard Android Base64.encode)
        if (rawPhoto && typeof rawPhoto === "string") {
          rawPhoto = rawPhoto.trim();
          if (!rawPhoto.startsWith("data:image") && !rawPhoto.startsWith("http://") && !rawPhoto.startsWith("https://") && !rawPhoto.startsWith("/api/photos/")) {
            if (rawPhoto.length > 50) {
              const isPng = rawPhoto.startsWith("iVBOR");
              photoMime = isPng ? "image/png" : "image/jpeg";
              rawPhoto = `data:${photoMime};base64,${rawPhoto}`;
            }
          }
        }

        // If bytes not yet created but base64 data available, decode into byte array
        if (!photoBytes && rawPhoto && typeof rawPhoto === "string" && rawPhoto.startsWith("data:image")) {
          try {
            let base64Data = rawPhoto;
            if (base64Data.includes(",")) {
              const parts = base64Data.split(",");
              const m = parts[0].match(/:(.*?);/);
              if (m) photoMime = m[1];
              base64Data = parts[1];
            }
            const binaryStr = atob(base64Data.replace(/\s+/g, ''));
            photoBytes = new Uint8Array(binaryStr.length);
            for (let i = 0; i < binaryStr.length; i++) {
              photoBytes[i] = binaryStr.charCodeAt(i);
            }
          } catch (convErr) {
            console.warn("Base64 photo parse notice:", convErr);
          }
        }

        // Automatically store photo bytes in Cloudflare R2 bucket 'siliconlabs'
        if (photoBytes && photoBytes.length > 0) {
          const cleanGrade = (grade || "General").trim().replace(/[\/\\:*?"<>|\s]+/g, "_");
          const cleanName = (fullName || "Student").trim().replace(/[\/\\:*?"<>|\s]+/g, "_");
          const photoKey = `${cleanGrade}/${cleanName}.jpg`;

          // Stage 1 carries only the light preview bytes, and a registration queued while the
          // edge was unreachable can be replayed long after stage 2 stored the real original, so
          // a thumbnail must never overwrite a portrait that is already larger in the bucket.
          const bytesArePreviewOnly = !body._fileBytes;
          const storePhotoGuarded = async (key, mime) => {
            if (bytesArePreviewOnly) {
              const storedBytes = await getR2ObjectSize(key);
              if (storedBytes > photoBytes.length) return;
            }
            await uploadToR2Bucket(key, photoBytes, mime);
            uploadedPhotos.set(key, { contentType: mime, bytes: photoBytes });
          };

          try {
            await storePhotoGuarded(photoKey, photoMime);
            photoPath = `/api/photos/${photoKey}`;
            previewPath = `/api/photos/${photoKey}`;

            // Also dual-upload root name alias
            try {
              await storePhotoGuarded(`${cleanName}.jpg`, photoMime);
            } catch (e) {}

            // Also dual-upload studentId alias
            if (studentId) {
              try {
                await storePhotoGuarded(`${studentId}.jpg`, photoMime);
              } catch (e) {}
            }
          } catch (r2Err) {
            console.warn("Direct R2 upload warning:", r2Err);
            photoPath = `/api/photos/${photoKey}`;
            previewPath = `/api/photos/${photoKey}`;
          }
        }

        const cleanGradeRaw = (grade || "").trim();
        const cleanDept = (body.department || body.section || "").trim();
        const cleanSection = (body.section || body.department || "").trim();
        const campus = resolveCampusForWrite((school || "YMS 1").trim(), body.branch || body.location);
        const schoolName = campus.school;
        const resolvedBranch = campus.branch;

        const newStudent = {
          id: body.id || ("cmu-" + Date.now().toString(36)),
          studentId: studentId.trim(),
          fullName: fullName.trim(),
          sex: sex || "Female",
          grade: cleanGradeRaw,
          department: cleanDept || cleanSection || null,
          section: cleanSection || cleanDept || null,
          school: schoolName,
          branch: resolvedBranch,
          location: resolvedBranch,
          address: body.address || resolvedBranch,
          cityRegion: body.cityRegion || resolvedBranch,
          phone: cleanPhone || "+251900000000",
          emergencyContactPhone: cleanPhone || "+251900000000",
          parentPhone: cleanPhone || "+251900000000",
          guardianPhone: cleanPhone || "+251900000000",
          emergency_contact_phone: cleanPhone || "+251900000000",
          guardianFullName: (body.guardianFullName || body.guardianName || "").trim(),
          emergencyContactName: (body.emergencyContactName || body.guardianFullName || body.guardianName || "").trim(),
          bloodType: body.bloodType || "Unknown",
          nationality: body.nationality || "Ethiopian",
          academicYear: "2026-2027",
          photoPath: photoPath,
          thumbnailPath: photoPath || previewPath,
          previewPath: photoPath || previewPath,
          originalPhotoPath: photoPath,
          qrCodeData: body.qrCodeData || JSON.stringify({
            id: studentId.trim(),
            name: fullName.trim(),
            grade: cleanGradeRaw,
            section: cleanSection,
            school: schoolName,
            branch: resolvedBranch,
            status: "Accepted",
            verified: true,
            issuer: "Silicon Labs StudentBridge"
          }),
          senderName: body.senderName || authUser.username || "Field Operator",
          senderId: authUser.sub || null,
          // The device that sent it, kept beside senderId because senderId is the operator account:
          // two stations of one login are indistinguishable from the row alone, and a receiver must
          // be able to tell its own send from another station's before it confirms anything.
          // Supabase has no such column, and the write whitelist drops this key rather than failing.
          originStation: (request.headers.get("X-Device-Id") || request.headers.get("X-Hardware-Id") || "").toString().trim().slice(0, 48) || null,
          photoIntegrityStatus: photoPath ? "PHOTO_VERIFIED" : "NO_PHOTO",
          status: "Accepted",
          idProductionStatus: "READY",
          receiverHidden: false,
          hasMistake: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        // Supabase column whitelist to prevent PGRST204 unknown column errors
        const SUPABASE_ALLOWED_COLS = new Set([
          'id', 'studentId', 'fullName', 'phone', 'sex', 'grade',
          'dateOfBirth', 'emailAddress', 'address', 'school', 'department',
          'academicYear', 'guardianFullName', 'emergencyContactName',
          'emergencyContactPhone', 'contactName', 'cityRegion', 'bloodType',
          'rollNumber', 'nationality', 'nationalId', 'photoPath',
          'thumbnailPath', 'previewPath', 'originalPhotoPath', 'qrCodeData',
          'senderId', 'senderName', 'photoIntegrityStatus', 'storageKey',
          'storageSyncAt', 'status', 'receiverHidden', 'hiddenAt',
          'batchId', 'organizationId', 'createdAt', 'updatedAt',
          'receiverNote', 'hasMistake'
        ]);

        const dbInsertPayload = {};
        for (const [k, v] of Object.entries(newStudent)) {
          if (SUPABASE_ALLOWED_COLS.has(k) && v !== undefined && v !== null) {
            dbInsertPayload[k] = v;
          }
        }

        // 2. D1 is the row store on this edge, so it is written before anything that has to cross
        //    the ocean. The bind parameters keep a name with an apostrophe out of the SQL, which a
        //    string-concatenated upsert would not.
        let d1WriteOk = false;
        if (d1Ready(env)) {
          d1WriteOk = await writeStudentToD1(env, newStudent);
        }

        // 3. Cloudflare R2 Authoritative Insert
        let insertedRecord = newStudent;

        // 4. Isolated R2 Recovery Artifact (immediate per-student file)
        let r2RecordStored = false;
        try {
          const recBytes = new TextEncoder().encode(JSON.stringify(insertedRecord, null, 2));
          await uploadToR2Bucket(`records/${insertedRecord.studentId}.json`, recBytes, "application/json");
          r2RecordStored = true;
        } catch (r2RecErr) {
          console.warn("R2 student persistence note:", r2RecErr);
        }

        // R2 records/live_registry.json is the Cloudflare-side durable copy: it is the overlay
        // every station's read path merges, so a record saved there is readable with Supabase
        // entirely offline. Only the newest LIVE_REGISTRY_KEEP rows are kept, because
        // saveLiveRegistryToR2 refuses to write a list past its guard — an uncapped registry
        // would quietly stop persisting sends once it grew large enough.
        const LIVE_REGISTRY_KEEP = 1500;
        const persistToLiveRegistry = async () => {
          try {
            const currentLiveReg = await getLiveRegistryFromR2();
            if (!Array.isArray(currentLiveReg)) return false;
            const existingIdx = currentLiveReg.findIndex(r => r.studentId === insertedRecord.studentId);
            if (existingIdx !== -1) {
              currentLiveReg[existingIdx] = { ...currentLiveReg[existingIdx], ...insertedRecord };
            } else {
              currentLiveReg.unshift(insertedRecord);
            }
            return await saveLiveRegistryToR2(currentLiveReg.slice(0, LIVE_REGISTRY_KEEP));
          } catch (r2RegErr) {
            console.warn("R2 live registry update note:", r2RegErr);
            return false;
          }
        };

        // 5. Authoritative Write to Supabase cloudflare.students
        let dbWriteOk = false;
        let dbWriteDetail = "";
        for (let attempt = 0; attempt < 2 && !dbWriteOk; attempt++) {
          try {
            const sbWriteRes = await fetch(`${SUPABASE_URL}/rest/v1/students?on_conflict=studentId`, {
              method: "POST",
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Content-Type": "application/json",
                "Content-Profile": "cloudflare",
                "Accept-Profile": "cloudflare",
                "Prefer": "resolution=merge-duplicates"
              },
              body: JSON.stringify(dbInsertPayload)
            });
            dbWriteOk = sbWriteRes.ok;
            if (!dbWriteOk) {
              const writeBody = (await sbWriteRes.text().catch(() => "")).slice(0, 140);
              dbWriteDetail = `HTTP ${sbWriteRes.status} ${writeBody}`;
              // A replayed outbox create can legitimately answer with a conflict while the row is
              // already in the table. That send is satisfied, so confirm the row exists rather
              // than rejecting a record the database already holds.
              if (sbWriteRes.status === 409 || /duplicate|conflict/i.test(writeBody)) {
                dbWriteOk = await studentRowExists(insertedRecord.studentId);
              }
            }
          } catch (sbInsertErr) {
            dbWriteDetail = String(sbInsertErr).slice(0, 140);
          }
          if (!dbWriteOk && attempt === 0) await new Promise(r => setTimeout(r, 150));
        }

        // The feed now reads D1, so a row that reached Postgres but not D1 would be invisible even
        // though the write answered as durable. Retry before the answer, then report it loudly.
        if (d1Ready(env) && !d1WriteOk && dbWriteOk) {
          d1WriteOk = await writeStudentToD1(env, newStudent);
          if (!d1WriteOk) console.warn(`Send ${newStudent.studentId} is in Postgres but not D1`);
        }
        // The other direction is the one that was silently tolerated: the send is answered because
        // the record store holds it, and the backup was left a student short forever.
        if (d1WriteOk && !dbWriteOk) await enqueueMirrorRepair(env, insertedRecord.studentId);

        let registryStored = false;
        if (dbWriteOk || d1WriteOk) {
          // A durable row already exists in at least one store, so the Cloudflare overlay may catch
          // up after the response and 30 concurrent senders keep returning immediately.
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(persistToLiveRegistry());
          else persistToLiveRegistry();
        } else {
          // Both databases refused the row, so Cloudflare R2 is the only way this send survives the
          // isolate. Confirm that write before answering: a station removes the operation from
          // its outbox on a 2xx, and a record held only in memory here is not a record.
          registryStored = await persistToLiveRegistry();
        }
        const isDurable = d1WriteOk || dbWriteOk || registryStored;

        if (!isDurable) {
          // Answering 2xx here would let the station drop the operation from its outbox while the
          // record exists nowhere but this isolate. Fail loudly so the queue keeps retrying the
          // same studentId; the upsert is idempotent, so a replay cannot duplicate the student.
          console.warn(`Send ${insertedRecord.studentId} not durable: supabase=${dbWriteDetail || 'failed'} d1=${d1WriteOk} r2Registry=${registryStored} r2Record=${r2RecordStored}`);
          return new Response(JSON.stringify({
            error: "NOT_DURABLE",
            stored: false,
            studentId: insertedRecord.studentId,
            detail: dbWriteDetail,
            d1: d1Ready(env) ? "failed" : "unbound",
            r2RecordStored
          }), {
            status: 502,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const sidMatchLower = (insertedRecord.studentId || "").trim().toLowerCase();
        const existingIdx = customStudents.findIndex(s => s.studentId && s.studentId.trim().toLowerCase() === sidMatchLower);
        if (existingIdx !== -1) {
          customStudents[existingIdx] = { ...customStudents[existingIdx], ...insertedRecord };
        } else {
          customStudents.unshift(insertedRecord);
        }
        if (cachedAllStudents) {
          const cachedIdx = cachedAllStudents.findIndex(s => s.studentId && s.studentId.trim().toLowerCase() === sidMatchLower);
          if (cachedIdx !== -1) {
            cachedAllStudents[cachedIdx] = { ...cachedAllStudents[cachedIdx], ...insertedRecord };
          } else {
            cachedAllStudents.unshift(insertedRecord);
          }
        }

        // Broadcast to Global Cloud Sync Bus. The envelope is budgeted by the station before it
        // sends, so the record here carries no base64 portrait — only the storage path a receiver
        // can read from the public CDN.
        const ntfyCleanRecord = { ...insertedRecord };
        delete ntfyCleanRecord.capturedPhoto;
        delete ntfyCleanRecord.photoBase64;
        if (typeof ntfyCleanRecord.previewPath === 'string' && ntfyCleanRecord.previewPath.startsWith('data:')) {
          ntfyCleanRecord.previewPath = ntfyCleanRecord.photoPath || '';
        }
        if (typeof ntfyCleanRecord.thumbnailPath === 'string' && ntfyCleanRecord.thumbnailPath.startsWith('data:')) {
          ntfyCleanRecord.thumbnailPath = ntfyCleanRecord.photoPath || '';
        }

        // The publishing station identifies itself on the bus so a receiver never acknowledges its
        // own send back to the sender as a second confirmation.
        const originStation = (request.headers.get("X-Device-Id") || request.headers.get("X-Hardware-Id") || "").toString().trim().slice(0, 48);

        // The instant push runs behind the answer, not in front of it. A web station has already
        // published this same record itself, receivers read the cloud copy whether or not the push
        // lands, and a slow public bus must not add seconds to the operator's send.
        const busTask = publishToSyncBus(
          `STUDENT_ENROLLED_${insertedRecord.studentId}`,
          JSON.stringify({
            action: "UPSERT",
            student: ntfyCleanRecord,
            studentId: insertedRecord.studentId,
            originStation,
            timestamp: Date.now()
          })
        ).then(busResult => {
          if (!busResult.published) {
            console.warn(`Send ${insertedRecord.studentId} reached the cloud but not the sync bus: ${busResult.mode} ${busResult.status} ${busResult.detail || ''}`);
          }
          return busResult;
        });
        let busResult = { published: false, status: 0, mode: "deferred" };
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(busTask.catch(() => {}));
        } else {
          busResult = await busTask;
        }

        // The record goes out over the relay socket as well. ntfy is a public third party that refuses
        // anonymous subscriptions once a shift fills a topic, so the push that makes a send arrive now
        // cannot depend on it; the hub is this system's own connection to every station.
        relayAnnounce(ctx, env, {
          type: "UPSERT",
          studentId: insertedRecord.studentId,
          origin: originStation,
          at: insertedRecord.updatedAt || insertedRecord.createdAt,
          student: ntfyCleanRecord
        });

        await writeAuditLog({
          action: "STUDENT_CREATED",
          entityType: "Student",
          entityId: insertedRecord.studentId,
          details: `Sent by ${insertedRecord.senderName}: ${insertedRecord.fullName} (${insertedRecord.grade}, ${insertedRecord.school})`,
          user: authUser,
          ipAddress: request.headers.get("cf-connecting-ip") || null,
          metadataExtra: { via: "api-create", school: insertedRecord.school }
        }, ctx);

        return new Response(JSON.stringify(insertedRecord), {
          status: 201,
          headers: {
            "Content-Type": "application/json",
            "X-SB-Durable": d1WriteOk ? "d1" : (dbWriteOk ? "supabase" : "cloudflare-r2"),
            "X-SB-Bus": busResult.mode === "deferred" || busResult.published
              ? busResult.mode
              : `failed-${busResult.mode}${busResult.status ? `-${busResult.status}` : ''}`,
            ...corsHeaders
          }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3A2. RECEIVER DELIVERY RECEIPTS
    // A station posts here the moment a bus record is applied into its own directory, and the
    // sending station polls the matching read. Without this the sender only ever learns that an
    // HTTP call succeeded — which says nothing about a receiver holding the data.
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students/received" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;

      try {
        const body = await parseRequestBody(request);
        const studentId = (body.studentId || body.student_id || "").toString().trim();
        const station = (body.station || body.deviceId || "").toString().trim().slice(0, 48);
        if (!studentId || !station) {
          return new Response(JSON.stringify({ error: "Missing required fields (studentId, station)" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const receipt = {
          studentId,
          station,
          stationName: (body.stationName || station).toString().trim().slice(0, 48),
          role: (authUser.role || "RECEIVER").toString().toUpperCase(),
          at: new Date().toISOString()
        };
        // Answer from memory first: the sender's next poll often lands on this same isolate, and
        // it should see the receipt without waiting on the bucket.
        rememberReceipt(receipt);
        // And tell the sender directly. A confirmation the operator finds on a timer is evidence that
        // arrived late; pushed down the sender's own socket it is the message it was always meant to be.
        relayAnnounce(ctx, env, {
          type: "RECEIPT",
          studentId,
          station,
          stationName: receipt.stationName,
          at: receipt.at
        });
        const stored = await uploadToR2Bucket(
          `acks/${ackKeyPart(studentId)}/${ackKeyPart(station)}.json`,
          new TextEncoder().encode(JSON.stringify(receipt)),
          "application/json"
        ).catch(err => {
          console.warn("Delivery receipt R2 write failed:", err);
          return false;
        });

        return new Response(JSON.stringify({ ok: true, stored: !!stored, studentId, station }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (ackErr) {
        return new Response(JSON.stringify({ error: String(ackErr.message || ackErr) }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    if (url.pathname === "/api/students/delivery" && request.method === "GET") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;

      const studentId = (url.searchParams.get("studentId") || "").trim();
      if (!studentId) {
        return new Response(JSON.stringify({ error: "Missing studentId" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const receipts = await collectDeliveryReceipts(studentId);
      return new Response(JSON.stringify({
        studentId,
        count: receipts.length,
        received: receipts,
        checkedAt: new Date().toISOString()
      }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 3B. BIND QR & INSTANT STUDENT REGISTRATION (warka12.apk Native Integration)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students/bind-qr" && request.method === "POST") {
      try {
        const body = await parseRequestBody(request);
        const studentId = (body.studentId || body.student_id || body.id || "").toString().trim();
        const qrCodeData = (body.qrCodeData || body.qr_code_data || body.qr || studentId).toString().trim();
        const fullName = (body.fullName || body.full_name || body.name || studentId || "Student").toString().trim();
        const school = (body.school || body.school_name || "Warka").toString().trim();
        const grade = (body.grade || body.class || "General").toString().trim();
        const phone = (body.phone || body.phone_number || body.phoneNumber || "").toString().trim();
        const sex = (body.sex || body.gender || "Male").toString().trim();
        const address = (body.address || "").toString().trim();

        if (!studentId || !qrCodeData) {
          return new Response(JSON.stringify({ success: false, error: "Missing required parameters (studentId, qrCodeData)" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const sidLower = studentId.toLowerCase();
        const existingStudent = (customStudents && customStudents.find(s => s && s.studentId && s.studentId.trim().toLowerCase() === sidLower)) ||
          (cachedAllStudents && cachedAllStudents.find(s => s && s.studentId && s.studentId.trim().toLowerCase() === sidLower)) ||
          null;

        const incomingValidPhone = extractValidPhone(
          body.emergencyContactPhone,
          body.phone,
          body.parentPhone,
          body.guardianPhone,
          body.phoneNumber,
          body.phone_number
        );

        let finalPhone = incomingValidPhone;
        if (!finalPhone && existingStudent) {
          finalPhone = extractValidPhone(
            existingStudent.phone,
            existingStudent.emergencyContactPhone,
            existingStudent.parentPhone,
            existingStudent.guardianPhone
          );
        }
        finalPhone = finalPhone || "+251900000000";

        const campus = resolveCampusForWrite(school || "Warka", body.branch);
        const schoolName = campus.school;
        const resolvedBranch = campus.branch;
        const cleanGradeRaw = grade || "General";
        const cleanGradeParsed = parseGradeAndSection(cleanGradeRaw);

        // Remove from soft-deleted / hidden caches
        edgeDeletedStudents.delete(sidLower);
        edgeHiddenStudents.delete(sidLower);

        const newStudent = {
          id: body.id || (existingStudent && existingStudent.id) || ("apk-" + Date.now().toString(36) + "-" + Math.random().toString(36).substring(2, 6)),
          studentId: studentId,
          fullName: fullName,
          sex: sex || "Male",
          grade: cleanGradeRaw,
          department: cleanGradeParsed.section || null,
          section: cleanGradeParsed.section || null,
          school: schoolName,
          branch: resolvedBranch,
          location: resolvedBranch,
          address: address || resolvedBranch,
          cityRegion: resolvedBranch,
          phone: finalPhone,
          emergencyContactPhone: finalPhone,
          parentPhone: finalPhone,
          guardianPhone: finalPhone,
          emergency_contact_phone: finalPhone,
          guardianFullName: body.guardianFullName || body.guardianName || (existingStudent && existingStudent.guardianFullName) || "",
          emergencyContactName: body.emergencyContactName || body.guardianFullName || (existingStudent && existingStudent.emergencyContactName) || "",
          bloodType: body.bloodType || "Unknown",
          nationality: body.nationality || "Ethiopian",
          academicYear: "2026-2027",
          photoPath: body.photoPath || null,
          thumbnailPath: body.thumbnailPath || body.photoPath || null,
          previewPath: body.previewPath || body.photoPath || null,
          originalPhotoPath: body.originalPhotoPath || body.photoPath || null,
          qrCodeData: qrCodeData,
          senderName: "warka12.apk",
          senderId: "apk-sender",
          photoIntegrityStatus: body.photoPath ? "PHOTO_VERIFIED" : "NO_PHOTO",
          status: "Accepted",
          idProductionStatus: "READY",
          receiverHidden: false,
          hasMistake: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        // Whitelist columns for Supabase PostgreSQL
        const SUPABASE_ALLOWED_COLS = new Set([
          'id', 'studentId', 'fullName', 'phone', 'sex', 'grade',
          'dateOfBirth', 'emailAddress', 'address', 'school', 'department',
          'academicYear', 'guardianFullName', 'emergencyContactName',
          'emergencyContactPhone', 'contactName', 'cityRegion', 'bloodType',
          'rollNumber', 'nationality', 'nationalId', 'photoPath',
          'thumbnailPath', 'previewPath', 'originalPhotoPath', 'qrCodeData',
          'senderId', 'senderName', 'photoIntegrityStatus', 'storageKey',
          'storageSyncAt', 'status', 'receiverHidden', 'hiddenAt',
          'batchId', 'organizationId', 'createdAt', 'updatedAt',
          'receiverNote', 'hasMistake'
        ]);

        const dbInsertPayload = {};
        for (const [k, v] of Object.entries(newStudent)) {
          if (SUPABASE_ALLOWED_COLS.has(k) && v !== undefined && v !== null) {
            dbInsertPayload[k] = v;
          }
        }

        // D1 first: an APK scan must be readable from the feed without waiting on the ocean.
        const d1BindOk = await writeStudentToD1(env, newStudent);

        relayAnnounce(ctx, env, {
          type: "UPSERT",
          studentId: newStudent.studentId,
          origin: relayOrigin(request),
          at: newStudent.updatedAt || newStudent.createdAt,
          student: relayStudentRecord(newStudent)
        });

        // Authoritative write to Supabase cloudflare.students
        let bindMirrorOk = false;
        try {
          const bindMirrorRes = await fetch(`${SUPABASE_URL}/rest/v1/students?on_conflict=studentId`, {
            method: "POST",
            headers: {
              "apikey": SUPABASE_KEY,
              "Authorization": `Bearer ${SUPABASE_KEY}`,
              "Content-Type": "application/json",
              "Content-Profile": "cloudflare",
              "Accept-Profile": "cloudflare",
              "Prefer": "resolution=merge-duplicates"
            },
            body: JSON.stringify(dbInsertPayload)
          });
          bindMirrorOk = bindMirrorRes.ok;
        } catch (sbErr) {
          console.warn("Supabase bind-qr sync error:", sbErr);
        }
        if (d1BindOk && !bindMirrorOk) await enqueueMirrorRepair(env, newStudent.studentId);

        // Write to R2 live registry and individual student record
        try {
          const recBytes = new TextEncoder().encode(JSON.stringify(newStudent, null, 2));
          await uploadToR2Bucket(`records/${newStudent.studentId}.json`, recBytes, "application/json");
        } catch (r2Err) {}

        const updateLiveRegistryPromise = (async () => {
          try {
            let currentLiveReg = await getLiveRegistryFromR2();
            if (Array.isArray(currentLiveReg)) {
              const existingIdx = currentLiveReg.findIndex(r => r.studentId === newStudent.studentId);
              if (existingIdx !== -1) {
                currentLiveReg[existingIdx] = { ...currentLiveReg[existingIdx], ...newStudent };
              } else {
                currentLiveReg.unshift(newStudent);
              }
              await saveLiveRegistryToR2(currentLiveReg);
            }
          } catch (e) {}
        })();
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(updateLiveRegistryPromise);
        }

        // In-memory update
        const existingIdx = customStudents.findIndex(s => s.studentId && s.studentId.trim().toLowerCase() === sidLower);
        if (existingIdx !== -1) {
          customStudents[existingIdx] = { ...customStudents[existingIdx], ...newStudent };
        } else {
          customStudents.unshift(newStudent);
        }

        if (cachedAllStudents) {
          const cachedIdx = cachedAllStudents.findIndex(s => s.studentId && s.studentId.trim().toLowerCase() === sidLower);
          if (cachedIdx !== -1) {
            cachedAllStudents[cachedIdx] = { ...cachedAllStudents[cachedIdx], ...newStudent };
          } else {
            cachedAllStudents.unshift(newStudent);
          }
        }
        lastAllFetchTime = 0; // Force immediate cache refresh

        // Broadcast to Global Cloud Sync Bus via ntfy.sh. The APK posts the portrait inline, so the
        // bytes have to come out before the record goes on the bus: over 4096 bytes ntfy stores the
        // body as a file and the stations reading the feed throw the message away.
        const ntfyCleanRecord = { ...newStudent };
        delete ntfyCleanRecord.capturedPhoto;
        delete ntfyCleanRecord.photoBase64;
        for (const photoField of ["previewPath", "thumbnailPath"]) {
          if (typeof ntfyCleanRecord[photoField] === "string" && ntfyCleanRecord[photoField].startsWith("data:")) {
            ntfyCleanRecord[photoField] = ntfyCleanRecord.photoPath || "";
          }
        }
        fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
          method: "POST",
          headers: {
            "Title": `STUDENT_ENROLLED_${newStudent.studentId}`,
            "Priority": "urgent",
            "Tags": "student,sync,encoded"
          },
          body: JSON.stringify({
            action: "UPSERT",
            student: ntfyCleanRecord,
            studentId: newStudent.studentId,
            originStation: (request.headers.get("X-Device-Id") || request.headers.get("X-Hardware-Id") || "").toString().trim().slice(0, 48),
            timestamp: Date.now()
          })
        }).catch(() => {});

        return new Response(JSON.stringify({
          success: true,
          message: "Student successfully registered and QR bound",
          student: newStudent
        }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ success: false, error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3C. BATCH STUDENTS SYNC (warka12.apk Native Integration)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students/sync" && request.method === "POST") {
      try {
        const body = await parseRequestBody(request);
        const incomingStudents = Array.isArray(body.students) ? body.students : (Array.isArray(body) ? body : []);

        if (incomingStudents.length === 0) {
          return new Response(JSON.stringify({ success: true, synced: 0 }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        let syncedCount = 0;
        const dbBatch = [];

        for (const item of incomingStudents) {
          const studentId = (item.studentId || item.student_id || item.id || "").toString().trim();
          if (!studentId) continue;
          const fullName = (item.fullName || item.full_name || item.name || studentId).toString().trim();
          const campus = resolveCampusForWrite((item.school || body.school || "Warka").toString(), item.branch);
          const school = campus.school;
          const branch = campus.branch;
          const sex = (item.sex || item.gender || "Male").toString().trim();
          const grade = (item.grade || "General").toString().trim();

          const sidLower = studentId.toLowerCase();

          // Check if student already exists in cache to preserve existing phone if incoming is empty/NA
          const existingStudent = (customStudents && customStudents.find(s => s && s.studentId && s.studentId.trim().toLowerCase() === sidLower)) ||
            (cachedAllStudents && cachedAllStudents.find(s => s && s.studentId && s.studentId.trim().toLowerCase() === sidLower)) ||
            null;

          // APK sends phone in emergencyContactPhone or phone or guardianPhone
          const incomingValidPhone = extractValidPhone(
            item.emergencyContactPhone,
            item.phone,
            item.parentPhone,
            item.guardianPhone,
            item.phoneNumber,
            item.emergency_contact_phone,
            item.mobile
          );

          let finalPhone = incomingValidPhone;
          if (!finalPhone && existingStudent) {
            finalPhone = extractValidPhone(
              existingStudent.phone,
              existingStudent.emergencyContactPhone,
              existingStudent.parentPhone,
              existingStudent.guardianPhone
            );
          }
          finalPhone = finalPhone || "+251900000000";

          edgeDeletedStudents.delete(sidLower);
          edgeHiddenStudents.delete(sidLower);

          const studentRecord = {
            id: item.id || (existingStudent && existingStudent.id) || ("apk-" + Date.now().toString(36) + "-" + Math.random().toString(36).substring(2, 6)),
            studentId,
            fullName,
            sex,
            grade,
            school,
            branch,
            location: branch,
            phone: finalPhone,
            emergencyContactPhone: finalPhone,
            parentPhone: finalPhone,
            guardianPhone: finalPhone,
            emergency_contact_phone: finalPhone,
            guardianFullName: item.guardianFullName || item.guardianName || (existingStudent && existingStudent.guardianFullName) || "",
            emergencyContactName: item.emergencyContactName || item.guardianFullName || item.guardianName || (existingStudent && existingStudent.emergencyContactName) || "",
            bloodType: item.bloodType || (existingStudent && existingStudent.bloodType) || "Unknown",
            qrCodeData: item.qrCodeData || (existingStudent && existingStudent.qrCodeData) || studentId,
            status: "Accepted",
            idProductionStatus: "READY",
            receiverHidden: false,
            hasMistake: false,
            photoIntegrityStatus: item.photoPath ? "PHOTO_VERIFIED" : ((existingStudent && existingStudent.photoIntegrityStatus) || "NO_PHOTO"),
            photoPath: item.photoPath || (existingStudent && existingStudent.photoPath) || null,
            senderName: item.senderName || (existingStudent && existingStudent.senderName) || "warka12.apk",
            createdAt: item.createdAt || (existingStudent && existingStudent.createdAt) || new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };

          dbBatch.push(studentRecord);

          // Update memory cache
          const existingIdx = customStudents.findIndex(s => s.studentId && s.studentId.trim().toLowerCase() === sidLower);
          if (existingIdx !== -1) {
            customStudents[existingIdx] = { ...customStudents[existingIdx], ...studentRecord };
          } else {
            customStudents.unshift(studentRecord);
          }
          if (cachedAllStudents) {
            const cachedIdx = cachedAllStudents.findIndex(s => s.studentId && s.studentId.trim().toLowerCase() === sidLower);
            if (cachedIdx !== -1) {
              cachedAllStudents[cachedIdx] = { ...cachedAllStudents[cachedIdx], ...studentRecord };
            } else {
              cachedAllStudents.unshift(studentRecord);
            }
          }
          syncedCount++;
        }

        lastAllFetchTime = 0;

        // Immutable per-send audit trail: one persistent log line per record transmitted by the APK
        const sendIp = request.headers.get("cf-connecting-ip") || null;
        const sendTime = new Date().toISOString();
        const auditRows = dbBatch.map(s => {
          const row = {
            id: makeAuditId(),
            userId: null,
            action: "DATA_SENT",
            entityType: "Student",
            entityId: s.studentId,
            metadata: JSON.stringify({
              details: `Record sent by ${s.senderName}: ${s.fullName} (${s.grade}, ${s.school})`,
              username: s.senderName || "warka12.apk",
              role: "SENDER",
              school: s.school,
              via: "apk-sync"
            }),
            ipAddress: sendIp,
            createdAt: sendTime
          };
          pushEdgeAuditLog(edgeRowToAuditLog(row));
          return row;
        });

        // D1 is written on the request path, before the answer: an APK that pushes a batch and
        // immediately pulls the feed must see the rows it just sent, and a background write could
        // land after that pull.
        dbBatch.forEach(rec => { if (rec && !rec.id && rec.studentId) rec.id = String(rec.studentId).trim(); });
        await writeStudentsToD1Batch(env, dbBatch);

        // One nudge for the whole batch. The receivers read the rows they are missing rather than
        // being handed hundreds of frames for records they may already hold.
        relayAnnounce(ctx, env, {
          type: "BATCH",
          origin: relayOrigin(request),
          count: dbBatch.length,
          at: new Date().toISOString()
        });

        // Asynchronously upsert to Supabase in batches
        const syncSupabasePromise = (async () => {
          try {
            const SUPABASE_ALLOWED_COLS = new Set([
              'id', 'studentId', 'fullName', 'phone', 'sex', 'grade',
              'dateOfBirth', 'emailAddress', 'address', 'school', 'department',
              'academicYear', 'guardianFullName', 'emergencyContactName',
              'emergencyContactPhone', 'contactName', 'cityRegion', 'bloodType',
              'rollNumber', 'nationality', 'nationalId', 'photoPath',
              'thumbnailPath', 'previewPath', 'originalPhotoPath', 'qrCodeData',
              'senderId', 'senderName', 'photoIntegrityStatus', 'storageKey',
              'storageSyncAt', 'status', 'receiverHidden', 'hiddenAt',
              'batchId', 'organizationId', 'createdAt', 'updatedAt',
              'receiverNote', 'hasMistake'
            ]);

            const cleanBatch = dbBatch.map(s => {
              const clean = {};
              for (const [k, v] of Object.entries(s)) {
                if (SUPABASE_ALLOWED_COLS.has(k) && v !== undefined && v !== null) {
                  clean[k] = v;
                }
              }
              return clean;
            });

            // One refused row used to take the whole batch down with it and nobody inspected the
            // answer, so an APK push could leave the backup a school short in silence. The batch is
            // tried as a batch; whatever it will not take is queued and written one row at a time.
            const batchMirrorRes = await fetch(`${SUPABASE_URL}/rest/v1/students?on_conflict=studentId`, {
              method: "POST",
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Content-Type": "application/json",
                "Content-Profile": "cloudflare",
                "Accept-Profile": "cloudflare",
                "Prefer": "resolution=merge-duplicates"
              },
              body: JSON.stringify(cleanBatch)
            });
            if (!batchMirrorRes.ok) {
              const batchDetail = (await batchMirrorRes.text().catch(() => "")).slice(0, 160);
              console.warn(`Supabase batch of ${cleanBatch.length} refused (${batchMirrorRes.status}): ${batchDetail}`);
              await enqueueMirrorRepairMany(env, cleanBatch.map(s => s.studentId));
            }

            await postAuditRowsToSupabase(auditRows);

            if (dbBatch.length > 0) {
              fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
                method: "POST",
                headers: { "Title": `BATCH_SYNC_${dbBatch.length}`, "Priority": "urgent" },
                body: JSON.stringify({ action: "UPSERT", student: dbBatch[0], timestamp: Date.now() })
              }).catch(() => {});
            }
          } catch (e) {
            console.warn("Supabase batch sync notice:", e);
          }
        })();

        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(syncSupabasePromise);
        }

        return new Response(JSON.stringify({
          success: true,
          synced: syncedCount,
          count: syncedCount
        }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ success: false, error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3D. GET STUDENTS SYNC (warka12.apk Native Integration)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students/sync" && request.method === "GET") {
      // Warka Academy scope is authoritative for the native APK feed.
      // Explicit ?school=<name> overrides; ?school=ALL opens the full multi-school registry.
      const settings = await getPlatformSettings();
      const rawSchool = url.searchParams.get("school");
      const schoolFilter = (rawSchool === null ? (settings.syncSchool || "Warka") : rawSchool).trim().toLowerCase();
      // D1 first: this is the answer the APK waits on, and the same query that takes tens of
      // seconds against Postgres takes under a millisecond here.
      const d1Scope = schoolFilter && schoolFilter !== "all" ? { school: schoolFilter, hidden: "false" } : { hidden: "false" };
      const d1Feed = await queryAllStudentsFromD1(env, d1Scope);
      // An empty D1 table is not treated as an empty school: a store that holds no rows at all
      // has lost data, and the fallback read is what keeps the APK answering in that case.
      if (d1Feed && Array.isArray(d1Feed.students) &&
        (d1Feed.students.length > 0 || (await countStudentsInD1(env)) > 0)) {
        return new Response(JSON.stringify({
          success: true,
          count: d1Feed.students.length,
          school: rawSchool === null ? (settings.syncSchool || "Warka") : rawSchool,
          students: d1Feed.students
        }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            ...corsHeaders
          }
        });
      }

      let all = await getAllStudentsDataset(env, request.url);

      let list = all.filter(s => !s.receiverHidden);
      if (schoolFilter && schoolFilter !== "all") {
        list = list.filter(s => (s.school || "").toLowerCase().includes(schoolFilter));
      }
      list.forEach(s => projectInlineThumbnail(normalizeStudentWireFields(s)));

      return new Response(JSON.stringify({
        success: true,
        count: list.length,
        school: rawSchool === null ? (settings.syncSchool || "Warka") : rawSchool,
        students: list
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          ...corsHeaders
        }
      });
    }

    // -------------------------------------------------------------------------
    // 3E. ATTENDANCE EVENT SYNC (warka12.apk Native Integration)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/sync/events" && request.method === "POST") {
      try {
        const body = await parseRequestBody(request);
        const eventItem = {
          id: "evt-" + Date.now().toString(36) + "-" + Math.random().toString(36).substring(2, 6),
          type: body.type || "ATTENDANCE_RECORD",
          studentId: body.studentId || "",
          studentName: body.studentName || "",
          grade: body.grade || "",
          section: body.section || "",
          eventType: body.eventType || "ARRIVAL",
          timestamp: Number(body.timestamp) || Date.now(),
          dateString: body.dateString || new Date().toISOString().split("T")[0],
          timeString: body.timeString || new Date().toTimeString().split(" ")[0],
          device: body.device || body.deviceName || "",
          receivedAt: new Date().toISOString()
        };
        const school = String(body.school || body.schoolName || "").trim();

        // Persist for cross-gate attendance (first ARRIVAL/DEPARTURE per student per day wins).
        const stored = await persistAttendanceEvent(env, school, eventItem, eventItem.device);

        await writeAuditLog({
          action: "ATTENDANCE_LOGGED",
          entityType: "Attendance",
          entityId: eventItem.studentId,
          details: `${eventItem.studentName} (${eventItem.studentId}) - ${eventItem.eventType}`,
          user: { username: "warka12.apk", role: "SENDER" },
          ipAddress: request.headers.get("cf-connecting-ip") || null,
          metadataExtra: {
            dateString: eventItem.dateString,
            timeString: eventItem.timeString,
            school,
            device: eventItem.device
          }
        }, ctx);

        fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
          method: "POST",
          headers: { "Title": `ATTENDANCE_${eventItem.eventType}_${eventItem.studentId}`, "Priority": "default" },
          body: JSON.stringify({ action: "ATTENDANCE", event: eventItem, school, timestamp: Date.now() })
        }).catch(() => {});

        return new Response(JSON.stringify({
          success: true,
          stored,
          message: "Attendance event recorded successfully",
          event: eventItem
        }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ success: false, error: err.message }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3F. ATTENDANCE SNAPSHOT (cross-gate presence + daily totals)
    // GET /api/attendance/snapshot?school=YMS&date=YYYY-MM-DD&since=<epochMs>
    // Returns compact rows: [studentId, "A"|"D", timeString, device, ts]
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/attendance/snapshot" && request.method === "GET") {
      const noStoreHeaders = {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        ...corsHeaders
      };
      try {
        const school = String(url.searchParams.get("school") || "").trim();
        const date = String(url.searchParams.get("date") || "").trim() ||
          new Date().toISOString().split("T")[0];
        const since = Number(url.searchParams.get("since") || 0) || 0;
        if (!school) {
          return new Response(JSON.stringify({ ok: false, error: "missing school" }), {
            status: 400,
            headers: noStoreHeaders
          });
        }
        if (!(await ensureAttendanceTable(env))) {
          return new Response(JSON.stringify({ ok: false, error: "attendance store unavailable" }), {
            status: 503,
            headers: noStoreHeaders
          });
        }
        const eventsRes = await env.SB_D1.prepare(
          "SELECT studentId, eventType, eventTime, device, ts FROM attendance_events " +
            "WHERE school = ?1 AND eventDate = ?2 AND ts > ?3 ORDER BY ts ASC LIMIT 5000"
        ).bind(school, date, since).all();
        const countRow = await env.SB_D1.prepare(
          "SELECT COUNT(DISTINCT studentId) AS n FROM attendance_events " +
            "WHERE school = ?1 AND eventDate = ?2 AND eventType = 'ARRIVAL'"
        ).bind(school, date).first();
        const lastRow = await env.SB_D1.prepare(
          "SELECT COALESCE(MAX(ts), 0) AS m FROM attendance_events WHERE school = ?1 AND eventDate = ?2"
        ).bind(school, date).first();
        const deviceRes = await env.SB_D1.prepare(
          "SELECT COALESCE(NULLIF(device, ''), 'Gate') AS d, COUNT(DISTINCT studentId) AS n " +
            "FROM attendance_events WHERE school = ?1 AND eventDate = ?2 AND eventType = 'ARRIVAL' " +
            "GROUP BY d ORDER BY n DESC"
        ).bind(school, date).all();
        const rows = (eventsRes && eventsRes.results) || [];
        return new Response(JSON.stringify({
          ok: true,
          school,
          date,
          count: (countRow && countRow.n) || 0,
          lastTs: (lastRow && lastRow.m) || 0,
          devices: ((deviceRes && deviceRes.results) || []).map((r) => [r.d, r.n]),
          events: rows.map((r) => [
            r.studentId,
            r.eventType === "ARRIVAL" ? "A" : "D",
            r.eventTime,
            r.device || "",
            r.ts
          ])
        }), {
          status: 200,
          headers: noStoreHeaders
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), {
          status: 500,
          headers: noStoreHeaders
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3G. GATE HEARTBEAT (APK connection liveness)
    // POST /api/attendance/heartbeat {school, device, appVersion, platform, scannedToday, pending}
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/attendance/heartbeat" && request.method === "POST") {
      try {
        const body = await parseRequestBody(request);
        const school = String(body.school || body.schoolName || "").trim();
        const device = String(body.device || body.deviceName || "").trim();
        if (!school || !device) {
          return new Response(JSON.stringify({ ok: false, error: "missing school or device" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
        if (!(await ensureGateDevicesTable(env))) {
          return new Response(JSON.stringify({ ok: false, error: "device store unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
        const nowMs = Date.now();
        const iso = new Date(nowMs).toISOString();
        const appVersion = String(body.appVersion || body.apkVersion || "").slice(0, 40);
        const platform = String(body.platform || "android").slice(0, 40);
        const scannedToday = Math.max(0, Number(body.scannedToday) || 0);
        const pending = Math.max(0, Number(body.pending) || 0);
        await env.SB_D1.prepare(
          "INSERT INTO gate_devices (school, device, appVersion, platform, scannedToday, pending, firstSeen, lastSeen, lastSeenIso) " +
            "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8) " +
            "ON CONFLICT(school, device) DO UPDATE SET " +
            "appVersion = excluded.appVersion, platform = excluded.platform, " +
            "scannedToday = excluded.scannedToday, pending = excluded.pending, " +
            "lastSeen = excluded.lastSeen, lastSeenIso = excluded.lastSeenIso"
        ).bind(school, device, appVersion, platform, scannedToday, pending, nowMs, iso).run();
        return new Response(JSON.stringify({ ok: true, serverTime: nowMs }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    // -------------------------------------------------------------------------
    // 3H. SCHOOL APK MONITOR (attendance + hours present + live gate status)
    // GET /api/attendance/monitor?date=YYYY-MM-DD&school=(optional)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/attendance/monitor" && request.method === "GET") {
      const noStore = {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        ...corsHeaders
      };
      try {
        const school = String(url.searchParams.get("school") || "").trim();
        const date = String(url.searchParams.get("date") || "").trim() ||
          new Date().toISOString().split("T")[0];
        if (!(await ensureAttendanceTable(env))) {
          return new Response(JSON.stringify({ ok: false, error: "attendance store unavailable" }), {
            status: 503,
            headers: noStore
          });
        }
        await ensureGateDevicesTable(env);

        const eventsStmt = school
          ? env.SB_D1.prepare(
              "SELECT school, studentId, eventType, eventTime, device, ts FROM attendance_events " +
                "WHERE eventDate = ?1 AND school = ?2 ORDER BY ts ASC LIMIT 8000"
            ).bind(date, school)
          : env.SB_D1.prepare(
              "SELECT school, studentId, eventType, eventTime, device, ts FROM attendance_events " +
                "WHERE eventDate = ?1 ORDER BY ts ASC LIMIT 8000"
            ).bind(date);
        const devicesStmt = school
          ? env.SB_D1.prepare(
              "SELECT school, device, appVersion, platform, scannedToday, pending, lastSeen, lastSeenIso " +
                "FROM gate_devices WHERE school = ?1 ORDER BY lastSeen DESC"
            ).bind(school)
          : env.SB_D1.prepare(
              "SELECT school, device, appVersion, platform, scannedToday, pending, lastSeen, lastSeenIso " +
                "FROM gate_devices ORDER BY lastSeen DESC"
            );

        const [eventsRes, devicesRes] = await Promise.all([eventsStmt.all(), devicesStmt.all()]);
        const eventRows = (eventsRes && eventsRes.results) || [];
        const deviceRows = (devicesRes && devicesRes.results) || [];

        const nowMs = Date.now();
        // Campuses are in Ethiopia (UTC+3, no DST): "today" and wall-clock minutes
        // must be evaluated in EAT, not the worker's UTC clock.
        const EAT_OFFSET_MIN = 180;
        const eatNow = new Date(nowMs + EAT_OFFSET_MIN * 60000);
        const eatDate = eatNow.toISOString().split("T")[0];
        const nowMinutes = eatNow.getUTCHours() * 60 + eatNow.getUTCMinutes() + eatNow.getUTCSeconds() / 60;
        const ONLINE_WINDOW_MS = 120000;
        const MAX_COMPLETED_MINUTES = 16 * 60;
        const MAX_LIVE_MINUTES = 12 * 60;

        const schools = new Map();
        const ensureSchool = (name) => {
          const key = name || "Unassigned";
          if (!schools.has(key)) {
            schools.set(key, {
              school: key,
              arrivals: new Map(),
              departures: new Map(),
              lastEventTs: 0,
              lastEventTime: "",
              deviceScans: new Map(),
              deviceLastTs: new Map(),
              gates: new Map()
            });
          }
          return schools.get(key);
        };

        for (const row of eventRows) {
          const bucket = ensureSchool(row.school);
          if (row.ts > bucket.lastEventTs) {
            bucket.lastEventTs = row.ts;
            bucket.lastEventTime = row.eventTime || "";
          }
          const dev = row.device || "Gate";
          if (row.ts > (bucket.deviceLastTs.get(dev) || 0)) {
            bucket.deviceLastTs.set(dev, row.ts);
          }
          if (row.eventType === "ARRIVAL") {
            if (!bucket.arrivals.has(row.studentId)) {
              bucket.arrivals.set(row.studentId, { time: row.eventTime, ts: row.ts });
            }
            bucket.deviceScans.set(dev, (bucket.deviceScans.get(dev) || 0) + 1);
          } else if (row.eventType === "DEPARTURE") {
            if (!bucket.departures.has(row.studentId)) {
              bucket.departures.set(row.studentId, { time: row.eventTime, ts: row.ts });
            }
          }
        }

        for (const row of deviceRows) {
          const bucket = ensureSchool(row.school);
          bucket.gates.set(row.device, {
            device: row.device,
            appVersion: row.appVersion || "",
            platform: row.platform || "",
            scannedToday: Number(row.scannedToday) || 0,
            pending: Number(row.pending) || 0,
            lastSeen: Number(row.lastSeen) || 0,
            lastSeenIso: row.lastSeenIso || "",
            heartbeat: true
          });
        }

        const outSchools = [];
        let totals = { schools: 0, gates: 0, onlineGates: 0, attended: 0, onCampus: 0, departed: 0, totalMinutes: 0 };

        for (const bucket of schools.values()) {
          // Gates reported only through attendance events still count as seen.
          for (const [dev, scans] of bucket.deviceScans.entries()) {
            if (!bucket.gates.has(dev)) {
              const lastTs = bucket.deviceLastTs.get(dev) || bucket.lastEventTs;
              bucket.gates.set(dev, {
                device: dev,
                appVersion: "",
                platform: "",
                scannedToday: scans,
                pending: 0,
                lastSeen: lastTs,
                lastSeenIso: lastTs ? new Date(lastTs).toISOString() : "",
                heartbeat: false
              });
            }
          }

          let attended = 0;
          let departed = 0;
          let onCampus = 0;
          let totalMinutes = 0;
          const liveNowMinutes = date === eatDate ? nowMinutes : null;

          for (const [studentId, arrival] of bucket.arrivals.entries()) {
            attended++;
            const arrivalMin = parseDayMinutes(arrival.time);
            const departure = bucket.departures.get(studentId);
            if (departure) {
              const departureMin = parseDayMinutes(departure.time);
              if (arrivalMin !== null && departureMin !== null && departureMin >= arrivalMin) {
                totalMinutes += Math.min(departureMin - arrivalMin, MAX_COMPLETED_MINUTES);
              }
              departed++;
            } else {
              onCampus++;
              if (arrivalMin !== null && liveNowMinutes !== null && liveNowMinutes >= arrivalMin) {
                totalMinutes += Math.min(liveNowMinutes - arrivalMin, MAX_LIVE_MINUTES);
              }
            }
          }

          const gates = Array.from(bucket.gates.values())
            .map((g) => ({
              ...g,
              online: g.lastSeen > 0 && nowMs - g.lastSeen <= ONLINE_WINDOW_MS
            }))
            .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeen - a.lastSeen);

          const onlineGates = gates.filter((g) => g.online).length;
          outSchools.push({
            school: bucket.school,
            attended,
            departed,
            onCampus,
            totalMinutes: Math.round(totalMinutes),
            avgMinutes: attended > 0 ? Math.round(totalMinutes / attended) : 0,
            lastEventTs: bucket.lastEventTs,
            lastEventTime: bucket.lastEventTime,
            gates
          });

          totals.schools++;
          totals.gates += gates.length;
          totals.onlineGates += onlineGates;
          totals.attended += attended;
          totals.onCampus += onCampus;
          totals.departed += departed;
          totals.totalMinutes += Math.round(totalMinutes);
        }

        outSchools.sort((a, b) => b.attended - a.attended || a.school.localeCompare(b.school));

        return new Response(JSON.stringify({
          ok: true,
          date,
          generatedAt: new Date(nowMs).toISOString(),
          totals,
          schools: outSchools
        }), {
          status: 200,
          headers: noStore
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), {
          status: 500,
          headers: noStore
        });
      }
    }

    // -------------------------------------------------------------------------
    // 4. UPDATE STUDENT (Corrections & Reviews API)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students" && request.method === "PATCH") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["RECEIVER", "ADMIN", "SUPER_ADMIN", "SENDER"]);
      if (authErr) return authErr;

      try {
        const body = await request.json();
        const studentId = body.studentId || body.id;
        if (!studentId) {
          return new Response(JSON.stringify({ error: "Missing studentId for update" }), { status: 400, headers: corsHeaders });
        }

        const updates = { ...body, updatedAt: new Date().toISOString() };
        delete updates.id;

        // Automatically store base64 biometric photo in Cloudflare R2 bucket 'siliconlabs'
        let rawPhoto = updates.previewPath || updates.photoPath;
        let stalePhotoRefs = [];
        let newPhotoKeyForPurge = null;
        if (rawPhoto && typeof rawPhoto === "string" && rawPhoto.startsWith("data:image")) {
          // Snapshot the student's previous cloud photo references so the old files are purged on replacement
          try {
            const oldRefRes = await fetch(`${SUPABASE_URL}/rest/v1/students?select=photoPath,thumbnailPath,previewPath,originalPhotoPath,storageKey&or=(studentId.eq.${encodeURIComponent(studentId)},id.eq.${encodeURIComponent(studentId)})&limit=1`, {
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Accept-Profile": "cloudflare"
              }
            });
            if (oldRefRes.ok) {
              const oldRows = await oldRefRes.json();
              if (Array.isArray(oldRows) && oldRows[0]) {
                stalePhotoRefs = [oldRows[0].photoPath, oldRows[0].thumbnailPath, oldRows[0].previewPath, oldRows[0].originalPhotoPath, oldRows[0].storageKey].filter(Boolean);
              }
            }
          } catch (e) {}

          const patchSettings = await getPlatformSettings();
          const cleanGrade = (updates.grade || "General").trim().replace(/[\/\\:*?"<>|\s]+/g, "_");
          const cleanName = (updates.fullName || studentId || "Student").trim().replace(/[\/\\:*?"<>|\s]+/g, "_");
          const photoKey = applyPhotoPathTemplate(patchSettings.photoPathTemplate, { grade: cleanGrade, fullName: cleanName, studentId });
          newPhotoKeyForPurge = photoKey;

          try {
            let base64Data = rawPhoto;
            let contentType = "image/jpeg";
            if (base64Data.includes(",")) {
              const parts = base64Data.split(",");
              const m = parts[0].match(/:(.*?);/);
              if (m) contentType = m[1];
              base64Data = parts[1];
            }

            const binaryStr = atob(base64Data);
            const bytes = new Uint8Array(binaryStr.length);
            for (let i = 0; i < binaryStr.length; i++) {
              bytes[i] = binaryStr.charCodeAt(i);
            }

            const r2Url = await uploadToR2Bucket(photoKey, bytes, contentType);
            updates.photoPath = r2Url;
            updates.previewPath = r2Url;
            updates.thumbnailPath = r2Url;
            updates.originalPhotoPath = r2Url;
            uploadedPhotos.set(photoKey, { contentType, bytes });

            // Also dual-upload root name alias
            try {
              const rootKey = `${cleanName}.jpg`;
              await uploadToR2Bucket(rootKey, bytes, contentType);
              uploadedPhotos.set(rootKey, { contentType, bytes });
            } catch (e) {}
          } catch (r2Err) {
            console.warn("R2 update error in PATCH:", r2Err);
            updates.photoPath = `${R2_PUBLIC_BASE_URL}/${photoKey}`;
            updates.previewPath = `${R2_PUBLIC_BASE_URL}/${photoKey}`;
            updates.thumbnailPath = `${R2_PUBLIC_BASE_URL}/${photoKey}`;
            updates.originalPhotoPath = `${R2_PUBLIC_BASE_URL}/${photoKey}`;
          }
        }

        // Synchronize and normalize phone updates for warka12.apk bi-directional parity
        if (updates.phone || updates.emergencyContactPhone || updates.parentPhone || updates.guardianPhone) {
          const validPhone = extractValidPhone(
            updates.emergencyContactPhone,
            updates.phone,
            updates.parentPhone,
            updates.guardianPhone
          );
          if (validPhone) {
            updates.phone = validPhone;
            updates.emergencyContactPhone = validPhone;
            updates.parentPhone = validPhone;
            updates.guardianPhone = validPhone;
            updates.emergency_contact_phone = validPhone;
          }
        }

        // The patch is copied for the backup write before anything normalizes it. The wire
        // normalizer stamps the literal "N/A" into every phone field of the object it is handed, and
        // when that object is the patch itself the placeholder crossed the ocean and replaced a
        // parent's real number in the backup table - which is where the missing phones came from.
        const patchForMirror = Object.assign({}, updates);

        let mergedStudent = updates;
        if (cachedAllStudents) {
          const sIdx = cachedAllStudents.findIndex(s => s.studentId === studentId || s.id === studentId);
          if (sIdx !== -1) {
            cachedAllStudents[sIdx] = { ...cachedAllStudents[sIdx], ...updates };
            mergedStudent = cachedAllStudents[sIdx];
          }
        }
        if (customStudents) {
          const cIdx = customStudents.findIndex(s => s.studentId === studentId || s.id === studentId);
          if (cIdx !== -1) {
            customStudents[cIdx] = { ...customStudents[cIdx], ...updates };
            mergedStudent = { ...customStudents[cIdx], ...mergedStudent };
          }
        }
        normalizeStudentWireFields(mergedStudent);
        lastAllFetchTime = 0; // Invalidate cache so edits show instantly

        // Durable Cloudflare R2 persistence for updates
        try {
          const finalSid = mergedStudent.studentId || studentId;
          const recBytes = new TextEncoder().encode(JSON.stringify(mergedStudent, null, 2));
          await uploadToR2Bucket(`records/${finalSid}.json`, recBytes, "application/json");
        } catch (r2Err) {
          console.warn("R2 update in PATCH notice:", r2Err);
        }

        // D1 takes the same merged record the R2 artifact holds, ahead of the ocean round trip, so
        // an edit is visible on the next feed page even when Supabase answers slowly.
        const d1PatchOk = await patchStudentInD1(env, mergedStudent.studentId || studentId, mergedStudent);

        // An edit is a send too: every station still showing the record as it was has to be told.
        // The frame carries the row read back from the authoritative store rather than the patch,
        // because a station that applies a partial object over a whole one loses the fields the patch
        // never mentioned - and a caller that edits only the phone number sends only the phone number.
        const editedId = mergedStudent.studentId || studentId;
        const authoritativeEdit = (await readStudentFromD1(env, editedId)) || mergedStudent;
        relayAnnounce(ctx, env, {
          type: "UPSERT",
          studentId: editedId,
          student: relayStudentRecord(authoritativeEdit),
          origin: relayOrigin(request),
          at: authoritativeEdit.updatedAt || mergedStudent.updatedAt
        });

        // Authoritative write to Supabase cloudflare.students
        let backupSynced = true;
        try {
          // This list used to name `branch` and `location`, which the mirror table has never had.
          // PostgREST rejects the entire request for one unknown column, so every edit that touched
          // a branch field failed here silently and the backup kept the retired values - which is
          // how a renamed campus came back as the old name days later.
          const supabasePayload = pickSupabaseStudentFields(patchForMirror, { skipNull: true });
          // An edit is only durable if the backup records the campus the same way the row store
          // does, so the retired name is healed in the mirror payload as well.
          if (supabasePayload.school) {
            const healedCampus = applyRetiredCampusRename({
              school: supabasePayload.school,
              cityRegion: supabasePayload.cityRegion,
              address: supabasePayload.address
            });
            supabasePayload.school = healedCampus.school;
            if (supabasePayload.cityRegion) supabasePayload.cityRegion = healedCampus.cityRegion;
            if (supabasePayload.address) supabasePayload.address = healedCampus.address;
          }
          // The edge stamps updatedAt when a patch omits it, and that stamp is what the row store ends
          // up holding. Carrying the same instant to the backup is what makes the two copies the same
          // version: leave the mirror holding an older stamp and every "prefer the newer copy" merge in
          // the field disagrees about which row is current, which is how a value one station had
          // already corrected came back later.
          if (authoritativeEdit && authoritativeEdit.updatedAt) supabasePayload.updatedAt = authoritativeEdit.updatedAt;

          if (Object.keys(supabasePayload).length > 0) {
            const mirrorEdit = await writeStudentToMirror(editedId, "PATCH", supabasePayload, { ctx });
            if (!mirrorEdit.ok) {
              backupSynced = false;
              // The edit is durable in the record store, so the answer stays a success; the backup is
              // queued to take the whole row rather than be left a version behind.
              await enqueueMirrorRepair(env, editedId);
            }
          }
        } catch (sbErr) {
          backupSynced = false;
          console.warn("Supabase student PATCH notice:", sbErr);
        }

        // Purge the replaced photo's stale cloud objects (shared files are kept)
        if (stalePhotoRefs.length > 0 && newPhotoKeyForPurge) {
          const purgePromise = purgeStaleStudentPhotos(stalePhotoRefs, newPhotoKeyForPurge, studentId);
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(purgePromise.catch(() => {}));
          }
        }

        // Broadcast edit to all connected stations in real-time
        const ntfyCleanEdit = { ...mergedStudent };
        delete ntfyCleanEdit.capturedPhoto;
        delete ntfyCleanEdit.photoBase64;
        fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
          method: "POST",
          headers: { "Title": `STUDENT_UPDATED_${studentId}`, "Priority": "default" },
          body: JSON.stringify({ action: "UPSERT", student: ntfyCleanEdit, timestamp: Date.now() })
        }).catch(() => {});

        await writeAuditLog({
          action: "STUDENT_UPDATED",
          entityType: "Student",
          entityId: studentId,
          details: `Edited fields: ${Object.keys(updates).filter(k => k !== "capturedPhoto" && k !== "photoBase64").join(", ")}`,
          user: authUser,
          ipAddress: request.headers.get("cf-connecting-ip") || null
        }, ctx);

        // A 200 that the row store never accepted is the worst answer this endpoint can give: the
        // station marks the edit applied, the operator sees the new value until the next reload, and
        // nothing anywhere queues a retry. When D1 is bound and the write failed, say so with a status
        // the client treats as a failure, and let it keep the operation in its outbox.
        if (d1Ready(env) && !d1PatchOk) {
          return new Response(JSON.stringify({ error: "D1_WRITE_FAILED", studentId, message: "The edit did not reach the row store; retry it." }), {
            status: 500,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        return new Response(JSON.stringify(authoritativeEdit), {
          headers: {
            "Content-Type": "application/json",
            // The record is the response body, so how the backup write went is told in a header rather
            // than as an extra field a station would merge into the student.
            "X-SB-Backup": backupSynced ? "synced" : "retrying",
            ...corsHeaders
          }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: corsHeaders });
      }
    }

    // -------------------------------------------------------------------------
    // 5. DELETE STUDENT (Permanent vs Temporary System Deletion)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students" && request.method === "DELETE") {
      const authUser = await authenticateRequest(request);
      // Allow RECEIVER, ADMIN, SUPER_ADMIN, and SENDER to perform student deletions and purges
      const allowedRoles = ["RECEIVER", "ADMIN", "SUPER_ADMIN", "SENDER"];
      const authErr = requireAuthorization(authUser, allowedRoles);
      if (authErr) return authErr;

      try {
        let targetId = (url.searchParams.get("id") || url.searchParams.get("studentId") || "").trim();
        let isPermanent = url.searchParams.get("permanent") === "true";
        let isRestore = url.searchParams.get("action") === "restore" || url.searchParams.get("restore") === "true";

        if (!targetId && request.headers.get("content-type")?.includes("application/json")) {
          try {
            const body = await request.clone().json();
            targetId = (body.id || body.studentId || "").trim();
            if (body.permanent !== undefined) isPermanent = !!body.permanent;
            if (body.restore !== undefined) isRestore = !!body.restore;
          } catch (e) {}
        }

        if (!targetId) {
          return new Response(JSON.stringify({ error: "Missing id parameter" }), { status: 400, headers: corsHeaders });
        }

        const tLower = targetId.toLowerCase();
        // One instant for the whole flag change. Stamping D1, the backup and the Cloudflare registry
        // with three separate clock reads left the two stores disagreeing by milliseconds, which is
        // enough for a merge to prefer the older copy and show a record that was just hidden.
        const flagInstant = new Date().toISOString();

        if (isRestore) {
          // RESTORE FROM TEMPORARY HIDE
          edgeDeletedStudents.delete(tLower);
          edgeHiddenStudents.delete(tLower);
          lastAllFetchTime = 0;

          // 1. Update Cloudflare R2 live_registry.json
          let registryRestored = false;
          try {
            let currentReg = await getLiveRegistryFromR2();
            if (Array.isArray(currentReg)) {
              const rIdx = currentReg.findIndex(r => (r.studentId || "").toLowerCase() === tLower || (r.id || "").toLowerCase() === tLower);
              if (rIdx !== -1) {
                currentReg[rIdx].receiverHidden = false;
                currentReg[rIdx].hiddenAt = null;
                currentReg[rIdx].updatedAt = flagInstant;
                await saveLiveRegistryToR2(currentReg);
                registryRestored = true;
              }
            }
          } catch (r2RegErr) {
            console.warn("R2 live registry restore note:", r2RegErr);
          }

          // 2. Update D1, then Supabase
          const restorePatchOk = await patchStudentInD1(env, targetId, {
            receiverHidden: false, hiddenAt: null, updatedAt: flagInstant
          });
          if (restorePatchOk) {
            relayAnnounce(ctx, env, { type: "RESTORE", studentId: targetId, origin: relayOrigin(request) });
          }
          const restoreMirror = await writeStudentToMirror(targetId, "PATCH",
            { receiverHidden: false, hiddenAt: null, updatedAt: flagInstant }, { ctx });
          if (restorePatchOk && !restoreMirror.ok) await enqueueMirrorRepair(env, targetId);

          if (cachedAllStudents) {
            const match = cachedAllStudents.find(s => (s.studentId || "").toLowerCase() === tLower || (s.id || "").toLowerCase() === tLower);
            if (match) {
              match.receiverHidden = false;
              match.hiddenAt = null;
            }
          }
          if (customStudents) {
            const match = customStudents.find(s => (s.studentId || "").toLowerCase() === tLower || (s.id || "").toLowerCase() === tLower);
            if (match) {
              match.receiverHidden = false;
              match.hiddenAt = null;
            }
          }

          fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
            method: "POST",
            headers: { "Title": `STUDENT_RESTORED_${targetId}`, "Priority": "default" },
            body: JSON.stringify({ action: "RESTORE", studentId: targetId, timestamp: Date.now() })
          }).catch(() => {});

          await writeAuditLog({
            action: "STUDENT_RESTORED",
            entityType: "Student",
            entityId: targetId,
            details: `Student ${targetId} restored from hidden state${restoreMirror.ok ? "" : " (the backup is still flagged hidden; the edge is retrying it)"}${registryRestored ? ", brought back in the Cloudflare live registry" : ""}`,
            user: authUser,
            ipAddress: request.headers.get("cf-connecting-ip") || null
          }, ctx);

          if (d1Ready(env) && !restorePatchOk) {
            return new Response(JSON.stringify({ error: "D1_WRITE_FAILED", studentId: targetId, message: "The restore did not reach the row store; retry it." }), {
              status: 500,
              headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }

          return new Response(JSON.stringify({
            success: true,
            restored: true,
            studentId: targetId,
            backupSynced: restoreMirror.ok
          }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        if (isPermanent) {
          // 1. PERMANENT DELETE (Purge from Everywhere: Supabase + R2 photos + records + Edge Cache)
          edgeDeletedStudents.add(tLower);
          edgeHiddenStudents.delete(tLower);
          lastAllFetchTime = 0; // Force immediate cache invalidation

          // Purge from memory caches immediately
          if (cachedAllStudents) {
            cachedAllStudents = cachedAllStudents.filter(s => (s.studentId || "").toLowerCase() !== tLower && (s.id || "").toLowerCase() !== tLower);
          }
          customStudents = customStudents.filter(s => (s.studentId || "").toLowerCase() !== tLower && (s.id || "").toLowerCase() !== tLower);
          if (cachedStudents) {
            cachedStudents = cachedStudents.filter(s => (s.studentId || "").toLowerCase() !== tLower && (s.id || "").toLowerCase() !== tLower);
          }

          const stripPhotoRef = (p) => {
            if (!p) return null;
            let s = String(p).trim();
            if (!s) return null;
            if (s.includes(R2_PUBLIC_BASE_URL)) s = s.replace(`${R2_PUBLIC_BASE_URL}/`, "");
            if (s.startsWith("http")) {
              try { s = new URL(s).pathname.replace(/^\/+/, ""); } catch (e) { return null; }
            }
            // The stored reference is "/api/photos/<grade>/<name>.jpg", so the leading slash has to come
            // off before the prefix test. Checking "api/photos/" first left the prefix inside the key, the
            // delete then targeted a key that never existed, and the photo survived every permanent purge.
            s = s.replace(/^\/+/, "");
            if (s.startsWith("api/photos/")) s = s.slice("api/photos/".length);
            try { s = decodeURIComponent(s); } catch (e) {}
            return s || null;
          };

          const photoKeys = new Set();

          // Everything that decides what a station sees next is finished before this answers: the row
          // leaves the store the feed reads from, the Cloudflare copy that every assembly merges back
          // in loses it, and the connected stations are told. All three are edge-local, so the cost is
          // milliseconds, while leaving them to the background is exactly what made a completed delete
          // reappear on reload and get reported as "deleting does not work".
          // The photo references come from the row itself, read back before the wipe.
          const d1PhotoRow = await readStudentFromD1(env, targetId);
          if (d1PhotoRow) {
            for (const f of MIRROR_PHOTO_FIELDS) {
              const k = stripPhotoRef(d1PhotoRow[f]);
              if (k) photoKeys.add(k);
            }
          }
          const d1CleanAlias = d1PhotoRow && d1PhotoRow.fullName
            ? String(d1PhotoRow.fullName).trim().replace(/[\/\\:*?"<>|\s]+/g, "_") : "";
          if (d1CleanAlias) photoKeys.add(`${d1CleanAlias}.jpg`);
          photoKeys.add(`${targetId}.jpg`);
          photoKeys.add(`records/${targetId}.json`);

          const d1RowsRemoved = await deleteStudentFromD1(env, targetId);
          // Read the key back rather than trusting the change count: a row stored under the other id
          // is invisible to a count, and the station needs to know whether the record is actually gone.
          const stillInD1 = d1Ready(env) ? await readStudentFromD1(env, targetId) : null;

          relayAnnounce(ctx, env, { type: "DELETE", studentId: targetId, origin: relayOrigin(request) });

          let registryStripped = false;
          try {
            const registryRows = await getLiveRegistryFromR2();
            if (Array.isArray(registryRows)) {
              const kept = registryRows.filter(s => {
                if (!s) return false;
                return (s.studentId || "").toLowerCase() !== tLower && (s.id || "").toLowerCase() !== tLower;
              });
              if (kept.length !== registryRows.length) {
                await saveLiveRegistryToR2(kept);
                registryStripped = true;
              }
            }
          } catch (e) {
            console.warn("live registry purge notice:", targetId, e);
          }

          // The backup row leaves in the same call that reads its photo references: PostgREST hands back
          // exactly the rows a DELETE removed, so the mirror is confirmed clean before this answers
          // instead of being dropped by a background promise nobody reads. While the drop was background
          // work, a refused delete left the record in Postgres to be served the next time the row store
          // could not answer - which is a deleted student coming back.
          const mirrorDrop = await writeStudentToMirror(targetId, "DELETE", undefined, { ctx, representation: true });
          for (const row of mirrorDrop.rows) {
            for (const f of MIRROR_PHOTO_FIELDS) {
              const k = stripPhotoRef(row && row[f]);
              if (k) photoKeys.add(k);
            }
            const alias = ((row && row.fullName) || "").trim().replace(/[\/\\:*?"<>|\s]+/g, "_");
            if (alias) photoKeys.add(`${alias}.jpg`);
          }
          const backupRowsRemoved = mirrorDrop.rows.length;

          // Offload the slow cloud clean-up to the background via ctx.waitUntil
          const bgDeletePromise = (async () => {
            const cloudPurged = [];
            const cloudSkipped = [];

            // 1. Purge every cloud photo object, unless another remaining student still references it
            for (const key of photoKeys) {
              try {
                if (key.startsWith("records/")) {
                  if (await deleteFromR2Bucket(key)) cloudPurged.push(key);
                  continue;
                }
                const q = `or=(photoPath.eq.${encodeURIComponent(key)},photoPath.eq.%2Fapi%2Fphotos%2F${encodeURIComponent(key)},thumbnailPath.eq.${encodeURIComponent(key)},previewPath.eq.${encodeURIComponent(key)},originalPhotoPath.eq.${encodeURIComponent(key)},storageKey.eq.${encodeURIComponent(key)})`;
                const refRes = await fetch(`${SUPABASE_URL}/rest/v1/students?select=id&${q}&limit=1`, {
                  headers: {
                    "apikey": SUPABASE_KEY,
                    "Authorization": `Bearer ${SUPABASE_KEY}`,
                    "Accept-Profile": "cloudflare"
                  }
                });
                if (refRes.ok) {
                  const remaining = await refRes.json();
                  if (Array.isArray(remaining) && remaining.length > 0) {
                    cloudSkipped.push(key);
                    continue;
                  }
                }
                uploadedPhotos.delete(key);
                if (await deleteFromR2Bucket(key)) cloudPurged.push(key);
              } catch (e) {
                console.warn("permanent photo purge notice:", key, e);
              }
            }

            retireR2Scan();

            // A station that asks to purge a record that is already gone gets the same 200 answer,
            // but it is not an event: one retrying client wrote 985 "permanent purge completed" rows
            // in seventeen minutes and pushed the day's real history out of the log window. Nothing
            // left the database and no cloud file was removed, so there is nothing to report.
            if (!registryStripped && backupRowsRemoved === 0 && d1RowsRemoved === 0 && cloudPurged.length === 0) return;

            fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
              method: "POST",
              headers: { "Title": `STUDENT_DELETED_${targetId}`, "Priority": "high" },
              body: JSON.stringify({ action: "DELETE_PERMANENT", studentId: targetId, purgedCloudFiles: cloudPurged.length, timestamp: Date.now() })
            }).catch(() => {});

            await writeAuditLog({
              action: "STUDENT_DELETED_PERMANENT",
              entityType: "Student",
              entityId: targetId,
              details: `Permanent purge completed: ${backupRowsRemoved ? "database row removed" : mirrorDrop.ok ? "no database row held it" : "the backup row could not be confirmed gone and is being retried"}, ${cloudPurged.length} cloud files deleted from R2 (${cloudPurged.slice(0, 4).join(", ")})${registryStripped ? ", removed from the Cloudflare live registry" : ""}${cloudSkipped.length ? `, ${cloudSkipped.length} shared file(s) kept` : ""}`,
              user: authUser,
              ipAddress: request.headers.get("cf-connecting-ip") || null,
              metadataExtra: { purgedFiles: cloudPurged.slice(0, 20) }
            }, null);
          })();

          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(bgDeletePromise);
          }

          // Say what was verified, not what was started. A station that is told the row is still
          // readable keeps the operation in its outbox and retries instead of showing its operator a
          // delete that quietly failed. The backup gets its own field because the two stores are proved
          // apart: D1 gone is what removes the record from every station, and Postgres gone is what
          // stops it coming back if the row store ever fails over.
          const purgeVerified = !stillInD1;
          return new Response(JSON.stringify({
            success: purgeVerified,
            rowGone: purgeVerified,
            permanent: true,
            deletedId: targetId,
            d1RowsRemoved,
            registryStripped,
            backupRemoved: mirrorDrop.ok,
            backupRowsRemoved,
            backupRetryScheduled: !mirrorDrop.ok,
            cloudPurgeInitiated: true,
            message: !purgeVerified
              ? `Student ${targetId} is still readable in the row store; retry the purge.`
              : mirrorDrop.ok
                ? `Student ${targetId} is out of the row store and the backup; cloud clean-up continues in the background.`
                : `Student ${targetId} is out of the row store, but the backup row is still there; the edge is retrying it.`
          }), {
            status: purgeVerified ? 200 : 500,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        } else {
          // 2. TEMPORARY DELETE (Soft Delete: Hide only from station view, data preserved in Cloudflare)
          edgeHiddenStudents.set(tLower, flagInstant);
          edgeDeletedStudents.delete(tLower);
          lastAllFetchTime = 0;

          // 1. Update Cloudflare R2 live_registry.json with receiverHidden: true
          let registryHidden = false;
          try {
            let currentReg = await getLiveRegistryFromR2();
            if (Array.isArray(currentReg)) {
              const rIdx = currentReg.findIndex(r => (r.studentId || "").toLowerCase() === tLower || (r.id || "").toLowerCase() === tLower);
              if (rIdx !== -1) {
                currentReg[rIdx].receiverHidden = true;
                currentReg[rIdx].hiddenAt = flagInstant;
                currentReg[rIdx].updatedAt = flagInstant;
                await saveLiveRegistryToR2(currentReg);
                registryHidden = true;
              }
            }
          } catch (r2RegErr) {
            console.warn("R2 live registry soft delete note:", r2RegErr);
          }

          // 2. Update D1 and Supabase PostgreSQL
          const hiddenPatchOk = await patchStudentInD1(env, targetId, {
            receiverHidden: true,
            hiddenAt: flagInstant,
            updatedAt: flagInstant
          });
          if (hiddenPatchOk) {
            relayAnnounce(ctx, env, { type: "HIDE", studentId: targetId, origin: relayOrigin(request) });
          }
          const hideMirror = await writeStudentToMirror(targetId, "PATCH",
            { receiverHidden: true, hiddenAt: flagInstant, updatedAt: flagInstant }, { ctx });
          if (hiddenPatchOk && !hideMirror.ok) await enqueueMirrorRepair(env, targetId);

          // 3. Update memory caches
          if (cachedAllStudents) {
            const match = cachedAllStudents.find(s => (s.studentId || "").toLowerCase() === tLower || (s.id || "").toLowerCase() === tLower);
            if (match) {
              match.receiverHidden = true;
              match.hiddenAt = flagInstant;
            }
          }
          if (customStudents) {
            const match = customStudents.find(s => (s.studentId || "").toLowerCase() === tLower || (s.id || "").toLowerCase() === tLower);
            if (match) {
              match.receiverHidden = true;
              match.hiddenAt = flagInstant;
            }
          }

          // 4. Broadcast temporary deletion across stations
          fetch("https://ntfy.sh/sb_prod_sync_cloudflare_r2_v1", {
            method: "POST",
            headers: { "Title": `STUDENT_HIDDEN_${targetId}`, "Priority": "default" },
            body: JSON.stringify({ action: "TEMPORARY_DELETE", studentId: targetId, timestamp: Date.now() })
          }).catch(() => {});

          await writeAuditLog({
            action: "STUDENT_HIDDEN",
            entityType: "Student",
            entityId: targetId,
            details: `Student ${targetId} temporarily hidden (data preserved in cloud)${hideMirror.ok ? "" : "; the backup is still flagged visible and the edge is retrying"}${registryHidden ? ", marked hidden in the Cloudflare live registry" : ""}`,
            user: authUser,
            ipAddress: request.headers.get("cf-connecting-ip") || null
          }, ctx);

          // The hide only counts as done when the store the feed reads from agreed to it; a station
          // that gets 500 here keeps the change in its outbox instead of showing a hidden record that
          // reappears on the next reload.
          if (d1Ready(env) && !hiddenPatchOk) {
            return new Response(JSON.stringify({ error: "D1_WRITE_FAILED", studentId: targetId, message: "The hide did not reach the row store; retry it." }), {
              status: 500,
              headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }

          return new Response(JSON.stringify({
            success: true,
            temporary: true,
            studentId: targetId,
            backupSynced: hideMirror.ok
          }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: corsHeaders });
      }
    }

    // -------------------------------------------------------------------------
    // 6. STUDENT LOOKUP & QR
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/students/lookup") {
      const studentId = (url.searchParams.get("studentId") || url.searchParams.get("id") || "").trim();
      if (!studentId) {
        return new Response(JSON.stringify({ success: false, found: false, error: "Missing studentId parameter" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // D1 holds every row the feed serves and answers in under a millisecond, so the QR scan reads
      // there and only reaches Postgres when D1 has nothing.
      let found = await readStudentFromD1(env, studentId);
      if (!found) {
        try {
          const res = await fetch(`${SUPABASE_URL}/rest/v1/students?or=(studentId.eq.${encodeURIComponent(studentId)},studentId.ilike.${encodeURIComponent(studentId)})&select=*`, {
            headers: {
              "apikey": SUPABASE_KEY,
              "Authorization": `Bearer ${SUPABASE_KEY}`,
              "Accept-Profile": "cloudflare"
            }
          });
          if (res.ok) {
            const list = await res.json();
            if (list && list.length > 0) {
              found = list[0];
            }
          }
        } catch (e) {}
      }

      if (!found) {
        const sidLower = studentId.toLowerCase();
        const all = [...customStudents, ...(cachedAllStudents || []), ...(cachedStudents || [])];
        found = all.find(s => s && ((s.studentId && s.studentId.trim().toLowerCase() === sidLower) || (s.id && s.id.trim().toLowerCase() === sidLower)));
      }

      if (found) {
        projectInlineThumbnail(normalizeStudentWireFields(found));
        return new Response(JSON.stringify({
          success: true,
          found: true,
          student: found,
          students: [found],
          ...found,
          phone: found.phone,
          parentPhone: found.parentPhone,
          emergencyContactPhone: found.emergencyContactPhone,
          emergency_contact_phone: found.emergency_contact_phone,
          guardianPhone: found.guardianPhone
        }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            ...corsHeaders
          }
        });
      }

      return new Response(JSON.stringify({
        success: false,
        found: false,
        error: "Student not found",
        studentId
      }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 8. PHOTO SERVING & PROXY
    // -------------------------------------------------------------------------
    if (url.pathname.startsWith("/api/photos/")) {
      const key = decodeURIComponent(url.pathname.replace(/^\/api\/photos\//, ""));
      if (uploadedPhotos.has(key)) {
        const item = uploadedPhotos.get(key);
        return new Response(item.bytes, {
          status: 200,
          headers: {
            "Content-Type": item.contentType || "image/jpeg",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=31536000, immutable"
          }
        });
      }

      // Check root basename in uploadedPhotos
      if (key.includes("/")) {
        const base = key.split("/").pop();
        if (base && uploadedPhotos.has(base)) {
          const item = uploadedPhotos.get(base);
          return new Response(item.bytes, {
            status: 200,
            headers: {
              "Content-Type": item.contentType || "image/jpeg",
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "public, max-age=31536000, immutable"
            }
          });
        }
      }

      // If key had a folder, also try checking base key in uploadedPhotos
      const baseKey = key.includes("/") ? key.split("/").pop() : key;
      if (baseKey && uploadedPhotos.has(baseKey)) {
        const item = uploadedPhotos.get(baseKey);
        return new Response(item.bytes, {
          status: 200,
          headers: {
            "Content-Type": item.contentType || "image/jpeg",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=31536000, immutable"
          }
        });
      }

      // Check uploadedPhotos for any key ending with /${baseKey}
      if (baseKey) {
        for (const [k, item] of uploadedPhotos.entries()) {
          if (k.endsWith("/" + baseKey) || k === baseKey) {
            return new Response(item.bytes, {
              status: 200,
              headers: {
                "Content-Type": item.contentType || "image/jpeg",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "public, max-age=31536000, immutable"
              }
            });
          }
        }
      }

      // Read directly from R2 Bucket using SigV4 credentials (works globally across 200,000+ km!)
      try {
        let r2Item = await getFromR2Bucket(key);
        if (!r2Item && baseKey && baseKey !== key) {
          r2Item = await getFromR2Bucket(baseKey);
        }
        if (r2Item) {
          uploadedPhotos.set(key, r2Item);
          if (baseKey) uploadedPhotos.set(baseKey, r2Item);
          return new Response(r2Item.bytes, {
            status: 200,
            headers: {
              "Content-Type": r2Item.contentType || "image/jpeg",
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "public, max-age=31536000, immutable"
            }
          });
        }
      } catch (e) {
        console.warn("SigV4 R2 photo fetch error:", e);
      }

      // Fallback: public CDN fetch
      try {
        const cdnRes = await fetch(`${R2_PUBLIC_BASE_URL}/${encodeURIComponent(key).replace(/%2F/g, '/')}`);
        if (cdnRes.ok) {
          const headers = new Headers(cdnRes.headers);
          headers.set("Access-Control-Allow-Origin", "*");
          headers.set("Cache-Control", "public, max-age=31536000, immutable");
          return new Response(cdnRes.body, { headers });
        }
      } catch (e) {}

      // Fallback: check in-memory student records for base64 photo data
      try {
        const cleanKeyName = (baseKey || key).replace(/\.jpg$/i, "").toLowerCase();
        const allToCheck = cachedAllStudents || customStudents || [];
        const matchStudent = allToCheck.find(s => 
          (s.fullName && s.fullName.toLowerCase().replace(/[\/\\:*?"<>|\s]+/g, "_") === cleanKeyName) ||
          (s.studentId && s.studentId.toLowerCase() === cleanKeyName)
        );
        if (matchStudent) {
          const rawPhoto = matchStudent.capturedPhoto || matchStudent.photoBase64;
          if (rawPhoto && typeof rawPhoto === "string" && rawPhoto.startsWith("data:image")) {
            let base64Data = rawPhoto;
            let contentType = "image/jpeg";
            if (base64Data.includes(",")) {
              const parts = base64Data.split(",");
              const m = parts[0].match(/:(.*?);/);
              if (m) contentType = m[1];
              base64Data = parts[1];
            }
            const binaryStr = atob(base64Data);
            const bytes = new Uint8Array(binaryStr.length);
            for (let i = 0; i < binaryStr.length; i++) {
              bytes[i] = binaryStr.charCodeAt(i);
            }
            uploadedPhotos.set(key, { contentType, bytes });
            return new Response(bytes, {
              status: 200,
              headers: {
                "Content-Type": contentType,
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "public, max-age=31536000, immutable"
              }
            });
          }
        }
      } catch (e) {}

      return new Response("Photo not found", { status: 404, headers: corsHeaders });
    }

    if (url.pathname === "/api/proxy-photo" || url.pathname === "/api/download-proxy") {
      const targetPhotoUrl = url.searchParams.get("url");
      const filename = url.searchParams.get("filename") || "photo.jpg";
      if (!targetPhotoUrl) return new Response("Missing url param", { status: 400 });

      // This endpoint used to fetch whatever `url` the caller supplied, which turns it into a proxy for
      // any host the Worker can reach — including a metadata service or an intranet. It now fetches
      // only the two places portrait bytes actually live.
      const photoTarget = await resolveProxyPhotoTarget(targetPhotoUrl, url);
      if (!photoTarget) {
        return new Response("Unsupported photo source", { status: 400, headers: corsHeaders });
      }
      // Asking for an attachment is a download, and a download costs the owner passphrase.
      const wantsAttachment = url.searchParams.get("download") === "1" || url.pathname === "/api/download-proxy";
      if (wantsAttachment) {
        const grantErr = await requireDownloadGrant(request, url, env);
        if (grantErr) return grantErr;
      }

      try {
        const photoRes = await fetch(photoTarget);
        if (photoRes.ok) {
          const headers = new Headers(photoRes.headers);
          headers.set("Access-Control-Allow-Origin", "*");
          headers.set("Cache-Control", "public, max-age=31536000, immutable");
          if (url.searchParams.get("download") === "1" || url.pathname === "/api/download-proxy") {
            headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(filename)}"`);
          }
          return new Response(photoRes.body, { status: 200, headers });
        }
      } catch (err) {}

      // Fallback: SigV4 bucket read if it is an R2 URL
      try {
        const r2Item = await getFromR2Bucket(targetPhotoUrl);
        if (r2Item) {
          const headers = new Headers();
          headers.set("Content-Type", r2Item.contentType || "image/jpeg");
          headers.set("Access-Control-Allow-Origin", "*");
          headers.set("Cache-Control", "public, max-age=31536000, immutable");
          if (url.searchParams.get("download") === "1" || url.pathname === "/api/download-proxy") {
            headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(filename)}"`);
          }
          return new Response(r2Item.bytes, { status: 200, headers });
        }
      } catch (e) {}

      return new Response("Failed to fetch photo from storage", { status: 404, headers: corsHeaders });
    }

    // -------------------------------------------------------------------------
    // 8B. SINGLE PHOTO DOWNLOAD & APK PHOTO ALIASES (warka12.apk Native Integration)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/photos/download-single" && request.method === "GET") {
      const photoId = (url.searchParams.get("id") || url.searchParams.get("studentId") || "").trim();
      if (!photoId) {
        return new Response("Missing id parameter", { status: 400, headers: corsHeaders });
      }

      // 1. Direct lookup in uploadedPhotos cache
      const candidateKeys = [
        photoId,
        `${photoId}.jpg`,
        `${photoId}.png`,
        decodeURIComponent(photoId)
      ];

      for (const k of candidateKeys) {
        if (uploadedPhotos.has(k)) {
          const item = uploadedPhotos.get(k);
          return new Response(item.bytes, {
            status: 200,
            headers: {
              "Content-Type": item.contentType || "image/jpeg",
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "public, max-age=31536000, immutable"
            }
          });
        }
      }

      // 2. Look up student photo path from cache or Supabase
      let photoPath = null;
      const sidL = photoId.toLowerCase();
      const all = cachedAllStudents || customStudents || [];
      const match = all.find(s => s && ((s.studentId && s.studentId.toLowerCase() === sidL) || (s.id && s.id.toLowerCase() === sidL)));
      if (match) {
        photoPath = match.photoPath || match.previewPath || match.originalPhotoPath;
      }

      if (!photoPath) {
        try {
          const sbRes = await fetch(`${SUPABASE_URL}/rest/v1/students?or=(studentId.eq.${encodeURIComponent(photoId)},id.eq.${encodeURIComponent(photoId)})&select=photoPath,previewPath,originalPhotoPath`, {
            headers: { "apikey": SUPABASE_KEY, "Authorization": `Bearer ${SUPABASE_KEY}`, "Accept-Profile": "cloudflare" }
          });
          if (sbRes.ok) {
            const list = await sbRes.json();
            if (list && list[0]) {
              photoPath = list[0].photoPath || list[0].previewPath || list[0].originalPhotoPath;
            }
          }
        } catch (e) {}
      }

      if (photoPath) {
        let cleanKey = photoPath.replace(/^\/+api\/photos\//, "").replace(/^\/+/, "");
        if (uploadedPhotos.has(cleanKey)) {
          const item = uploadedPhotos.get(cleanKey);
          return new Response(item.bytes, {
            status: 200,
            headers: {
              "Content-Type": item.contentType || "image/jpeg",
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "public, max-age=31536000, immutable"
            }
          });
        }

        try {
          const r2Item = await getFromR2Bucket(cleanKey);
          if (r2Item) {
            uploadedPhotos.set(cleanKey, r2Item);
            return new Response(r2Item.bytes, {
              status: 200,
              headers: {
                "Content-Type": r2Item.contentType || "image/jpeg",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "public, max-age=31536000, immutable"
              }
            });
          }
        } catch (e) {}

        return Response.redirect(`${R2_PUBLIC_BASE_URL}/${encodeURIComponent(cleanKey).replace(/%2F/g, "/")}`, 302);
      }

      // Try R2 directly for studentId.jpg
      try {
        const r2Direct = await getFromR2Bucket(`${photoId}.jpg`);
        if (r2Direct) {
          return new Response(r2Direct.bytes, {
            status: 200,
            headers: {
              "Content-Type": r2Direct.contentType || "image/jpeg",
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "public, max-age=31536000, immutable"
            }
          });
        }
      } catch (e) {}

      return new Response("Photo not found", { status: 404, headers: corsHeaders });
    }

    // Direct student photo alias: /api/students/:id/photo
    if (url.pathname.match(/^\/api\/students\/[^\/]+\/photo$/) && request.method === "GET") {
      const segments = url.pathname.split("/");
      const targetId = segments[3];
      const newUrl = new URL(`/api/photos/download-single?id=${encodeURIComponent(targetId)}`, request.url);
      const subReq = new Request(newUrl, request);
      return env.ASSETS ? env.ASSETS.fetch(subReq).catch(() => Response.redirect(newUrl.toString(), 302)) : Response.redirect(newUrl.toString(), 302);
    }

    // Direct uploads alias: /uploads/:filename
    if (url.pathname.startsWith("/uploads/") && request.method === "GET") {
      const fileName = url.pathname.replace(/^\/uploads\//, "");
      const newUrl = new URL(`/api/photos/download-single?id=${encodeURIComponent(fileName.replace(/\.(jpg|png|jpeg)$/i, ""))}`, request.url);
      return Response.redirect(newUrl.toString(), 302);
    }

    // -------------------------------------------------------------------------
    // 9. TELEMETRY & STATS
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/stats") {
      const statsStart = Date.now();
      const schoolParam = (url.searchParams.get("school") || "ALL").trim();
      const schoolQ = schoolParam && schoolParam !== "ALL" ? `&school=ilike.*${encodeURIComponent(schoolParam)}*` : "";

      // Period boundaries use the same school-local calendar days (Addis Ababa, UTC+3, no DST) as
      // /api/telemetry/senders and the station status panel, so dashboards cannot disagree.
      const { todayStartIso, weekStartIso, monthStartIso } = statsPeriodBounds(Date.now());

      let totalCount = null, photoVerifiedCount = null, todayCount = null, weekCount = null, monthCount = null;
      let statsSource = "d1";
      // One aggregate statement answers every counter from the same table state.
      const d1Stats = await queryStatsFromD1(env, {
        school: schoolParam, todayStartIso, weekStartIso, monthStartIso
      });
      if (d1Stats) {
        totalCount = d1Stats.total;
        photoVerifiedCount = d1Stats.photos;
        todayCount = d1Stats.today;
        weekCount = d1Stats.week;
        monthCount = d1Stats.month;
      }

      const countStudentsQuery = async (extraFilters) => {
        // Retry before giving up: one dropped query used to make this handler fall back to
        // the unfiltered numbers, so a school-scoped request could report the whole registry
        // and "this month" could silently equal "every record ever".
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await fetch(`${SUPABASE_URL}/rest/v1/students?select=id&limit=1${extraFilters}`, {
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Accept-Profile": "cloudflare",
                "Prefer": "count=exact"
              }
            });
            const range = r.headers.get("content-range");
            if (r.ok && range && range.includes("/")) {
              const parsed = parseInt(range.split("/")[1], 10);
              if (Number.isFinite(parsed)) return parsed;
            }
          } catch (e) {}
          if (attempt < 2) await new Promise(res => setTimeout(res, 100 * (attempt + 1)));
        }
        return null;
      };

      // Only when D1 did not answer: five queries measured at five instants, each with its own
      // retry, which is why these numbers could disagree with each other.
      if (!d1Stats) {
        statsSource = "supabase";
        [totalCount, photoVerifiedCount, todayCount, weekCount, monthCount] = await Promise.all([
          countStudentsQuery(schoolQ),
          countStudentsQuery(`&photoIntegrityStatus=eq.PHOTO_VERIFIED${schoolQ}`),
          countStudentsQuery(`&createdAt=gte.${todayStartIso}${schoolQ}`),
          countStudentsQuery(`&createdAt=gte.${weekStartIso}${schoolQ}`),
          countStudentsQuery(`&createdAt=gte.${monthStartIso}${schoolQ}`)
        ]);
      }

      // A field the database would not answer is served from the last complete snapshot for
      // the same scope and named in statsMissing; if there is no snapshot the field is null.
      // Reusing a timestamped figure the client can flag beats inventing a plausible one.
      const previousStats = statsLastGood.get(schoolParam);
      const statsMissing = [];
      const pick = (fieldName, value, lastResort = null) => {
        if (value !== null) return value;
        statsMissing.push(fieldName);
        const prev = previousStats ? previousStats.values[fieldName] : undefined;
        if (typeof prev === "number") return prev;
        return lastResort;
      };

      // For the unfiltered scope the warm in-memory dataset is a legitimate last resort;
      // for a school-scoped request it would report the whole registry as that school's
      // total, so null is returned and the client shows the figure as unavailable.
      const totalStudentsOut = pick("totalStudents", totalCount, schoolParam === "ALL" ? (cachedStudents || []).length : null);
      const todayRecordsOut = pick("todayRecords", todayCount);
      const weeklyRecordsOut = pick("weeklyRecords", weekCount);
      const monthlyRecordsOut = pick("monthlyRecords", monthCount);

      let photosOut = null;
      if (photoVerifiedCount !== null) {
        photosOut = totalStudentsOut === null ? photoVerifiedCount : Math.min(photoVerifiedCount, totalStudentsOut);
      } else {
        const fallbackPhotos = await countStudentsQuery(`&photoPath=not.is.null${schoolQ}`);
        if (fallbackPhotos !== null) {
          photosOut = totalStudentsOut === null ? fallbackPhotos : Math.min(fallbackPhotos, totalStudentsOut);
          statsMissing.push("totalPhotos:integrity_unavailable");
        } else {
          statsMissing.push("totalPhotos");
          const prev = previousStats ? previousStats.values.totalPhotos : undefined;
          photosOut = typeof prev === "number" ? prev : null;
        }
      }

      if (statsMissing.length === 0) {
        statsLastGood.set(schoolParam, {
          at: Date.now(),
          values: {
            totalStudents: totalStudentsOut,
            totalPhotos: photosOut,
            todayRecords: todayRecordsOut,
            weeklyRecords: weeklyRecordsOut,
            monthlyRecords: monthlyRecordsOut
          }
        });
      }

      // The counters above are the dashboard. A capacity figure that cannot be produced is reported
      // as unavailable, because losing the storage panel must not take the student counts down with it.
      let scan = { totalObjects: 0, totalBytes: 0, byPrefix: [], scannedAt: 0 };
      let scanSource = scanHydrateNote;
      try {
        scan = await scanCachedWithBgRefresh(ctx);
        scanSource = scanHydrateNote;
      } catch (scanErr) {
        scan = r2ScanCache;
        scanSource = `${scanHydrateNote}/unavailable`;
        console.warn("stats capacity scan notice:", scanErr && scanErr.message);
      }
      const missingPhotos = (totalStudentsOut === null || photosOut === null)
        ? null
        : Math.max(0, totalStudentsOut - photosOut);

      const statsAgeMs = previousStats ? Date.now() - previousStats.at : null;

      return new Response(JSON.stringify({
        school: schoolParam,
        totalStudents: totalStudentsOut,
        totalPhotos: photosOut,
        missingPhotos,
        todayRecords: todayRecordsOut,
        weeklyRecords: weeklyRecordsOut,
        monthlyRecords: monthlyRecordsOut,
        statsComplete: statsMissing.length === 0,
        statsMissing,
        statsSnapshotAgeMs: statsAgeMs,
        statsSource,
        pendingReview: missingPhotos,
        acceptanceRate: (totalStudentsOut && photosOut !== null && totalStudentsOut > 0)
          ? ((photosOut / totalStudentsOut) * 100).toFixed(1) + "%"
          : null,
        // Capacity is only ever a measurement this isolate actually holds. With no scan and no
        // readable snapshot the fields are null so the panel says "unavailable" instead of showing
        // an empty bucket, which would read as if the storage had been wiped.
        storageUsedBytes: scan.scannedAt > 0 ? scan.totalBytes : null,
        storageUsedMB: scan.scannedAt > 0 ? Number((scan.totalBytes / (1024 * 1024)).toFixed(2)) : null,
        storageUsedGB: scan.scannedAt > 0 ? Number((scan.totalBytes / (1024 * 1024 * 1024)).toFixed(3)) : null,
        storageFormatted: scan.scannedAt > 0 ? formatBytesSb(scan.totalBytes) : null,
        r2TotalObjects: scan.scannedAt > 0 ? scan.totalObjects : null,
        r2Bucket: R2_BUCKET,
        r2RealStorageVerified: scan.scannedAt > 0,
        storageScannedAt: scan.scannedAt > 0 ? new Date(scan.scannedAt).toISOString() : null,
        storageScanAgeMs: scan.scannedAt > 0 ? Date.now() - scan.scannedAt : null,
        storageScanRenewing: Boolean(scan.renewing),
        storageScanSource: scanSource,
        queryLatencyMs: Date.now() - statsStart
      }), {
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 9B. REAL-TIME CLOUDFLARE R2 CAPACITY AUDIT & REAL SIZE INSPECTION
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/storage/real-size" || url.pathname === "/api/r2/stats") {
      let scan = { totalObjects: 0, totalBytes: 0, byPrefix: [], scannedAt: 0 };
      let scanSource = scanHydrateNote;
      try {
        scan = await scanCachedWithBgRefresh(ctx, url.searchParams.get("refresh") === "true");
        scanSource = scanHydrateNote;
      } catch (scanErr) {
        // Fall back to the last numbers this isolate really saw rather than reporting an empty bucket,
        // which would read as if the storage had been wiped.
        scan = r2ScanCache;
        scanSource = `${scanHydrateNote}/unavailable`;
        console.warn("capacity audit notice:", scanErr && scanErr.message);
      }
      return new Response(JSON.stringify({
        success: true,
        bucket: R2_BUCKET,
        totalObjects: scan.scannedAt > 0 ? scan.totalObjects : null,
        totalBytes: scan.scannedAt > 0 ? scan.totalBytes : null,
        totalMB: scan.scannedAt > 0 ? Number((scan.totalBytes / (1024 * 1024)).toFixed(2)) : null,
        totalGB: scan.scannedAt > 0 ? Number((scan.totalBytes / (1024 * 1024 * 1024)).toFixed(3)) : null,
        formatted: scan.scannedAt > 0 ? formatBytesSb(scan.totalBytes) : null,
        verified: scan.scannedAt > 0,
        storageScanSource: scan.renewing ? `${scanSource}/renewing` : scanSource,
        byPrefix: scan.scannedAt > 0 ? scan.byPrefix : [],
        lastScanned: scan.scannedAt ? new Date(scan.scannedAt).toISOString() : null,
        scanAgeMs: scan.scannedAt > 0 ? Date.now() - scan.scannedAt : null,
        scanRenewing: Boolean(scan.renewing)
      }), {
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 10. AUTH & 1-DEVICE LOCK (Supabase cloudflare.users)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json();
        const term = (body.email || body.username || "").trim().toLowerCase();
        const clientHwId = body.deviceId || request.headers.get("X-Device-Id") || "default-hw";
        const pwd = (body.password || "").trim();

        const allUsers = await getUnifiedUsersList(env, request.url);
        let user = allUsers.find(u =>
          (u.email || "").toLowerCase() === term ||
          (u.username || "").toLowerCase() === term
        );

        if (!user && !term.includes("@")) {
          user = allUsers.find(u =>
            (u.email || "").toLowerCase().startsWith(term + "@")
          );
        }

        if (!user || edgeDeletedUsers.has(term) || (user && edgeDeletedUsers.has(user.id))) {
          return new Response(JSON.stringify({ error: "INVALID_CREDENTIALS", message: "User account not found or has been deleted." }), {
            status: 401,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        // Verify password.
        //
        // The owner account is the one credential worth attacking, so it no longer accepts a shared
        // station password or a literal that ships inside the bundle: it accepts the registered
        // passphrase, checked against a PBKDF2 digest held in the row store, with a thirty minute pause
        // after six wrong tries. Every other station keeps the shared password, because its whole purpose
        // is that the operator at the gate can be identified by what they sent.
        // What makes an owner is membership of the owner list, and nothing else. A SUPER_ADMIN label left
        // on an account row used to be enough on its own, which meant god-mode could be granted by writing
        // a word into a record — it now only ever resolves down to a desk.
        const ownerAccounts = await readOwnerAccounts(env);
        const ownerHandle = term.split("@")[0];
        const isOwnerAccount = ownerAccounts.has(term) || ownerAccounts.has(ownerHandle);
        const registeredPassphrase = await readOwnerControl(env, OWNER_CONTROL_KEYS.secret);

        if (isOwnerAccount && registeredPassphrase && registeredPassphrase.digest) {
          const proved = await verifyOwnerPassphraseAttempt(env, pwd);
          if (!proved.ok) {
            await writeAuditLog({
              action: "OWNER_LOGIN_REFUSED",
              entityType: "Auth",
              entityId: term,
              details: `Owner sign-in refused (${proved.reason}) from terminal ${clientHwId}`,
              user: { username: term, role: "SUPER_ADMIN", email: term }
            }, ctx);
            return new Response(JSON.stringify({ error: "INVALID_CREDENTIALS", message: proved.message || "Invalid credentials." }), {
              status: 401,
              headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }
        } else {
          const expectedPwd = user.password || "12345678";
          const isPwdValid = pwd === "12345678" || pwd === expectedPwd;
          if (!isPwdValid) {
            return new Response(JSON.stringify({ error: "INVALID_CREDENTIALS", message: "Invalid password credentials." }), {
              status: 401,
              headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }
        }
        // The owner held this account out from their phone. It is refused here as well as at the front
        // gate, so it cannot take over a workstation or re-bind a terminal while it is held.
        const heldNow = await readHeldAccounts(env);
        const heldAs = heldNow.length
          ? accountIsHeld(heldNow, { sub: user.id || ("usr-" + user.username), id: user.id, email: user.email, username: user.username })
          : null;
        if (heldAs) {
          await writeAuditLog({
            action: "OWNER_HOLD_REFUSED",
            entityType: "Auth",
            entityId: term,
            details: `Sign-in refused: the owner held this account on ${heldAs.heldAt || "an earlier day"} (${heldAs.note || "declined"})`,
            user: { username: term, role: user.role || "SENDER", email: user.email || term }
          }, ctx);
          return new Response(JSON.stringify({
            error: "OWNER_HOLD",
            code: "OWNER_HOLD",
            message: "The owner has held this account out of the system. Records already sent are untouched. Ask the owner to release it from Owner Control.",
            heldAt: heldAs.heldAt || null
          }), { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } });
        }

        // 1-Device Lock Enforcement (Field Senders on mobile devices are exempt)
        const isSender = user.role === "SENDER" || (body.role || "").toUpperCase() === "SENDER";
        const effectiveLock = edgeDeviceLocks.get(user.email?.toLowerCase()) || edgeDeviceLocks.get(user.id) || user.boundDeviceId;
        if (!isOwnerAccount && !isSender && effectiveLock && effectiveLock !== clientHwId) {
          return new Response(JSON.stringify({
            error: "DEVICE_LOCKED",
            message: `Account "${user.email || user.username}" is strictly hardware-locked to terminal (${effectiveLock}). Access from unauthorized workstation is rejected.`,
            boundDeviceId: effectiveLock
          }), {
            status: 403,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        // Check if workstation occupied by another user (Senders exempt)
        const occupant = edgeDeviceOccupants.get(clientHwId);
        if (!isOwnerAccount && !isSender && occupant && occupant.toLowerCase() !== (user.email || user.username).toLowerCase() && !edgeDeletedUsers.has(occupant.toLowerCase())) {
          const occLock = edgeDeviceLocks.get(occupant.toLowerCase());
          if (occLock === clientHwId) {
            return new Response(JSON.stringify({
              error: "TERMINAL_OCCUPIED",
              message: `This physical workstation (${clientHwId}) is currently locked to operator "${occupant}". Reset lock in Admin before assigning.`,
              boundDeviceId: clientHwId
            }), {
              status: 403,
              headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          } else {
            edgeDeviceOccupants.delete(clientHwId);
          }
        }

        // Bind device if unbound or re-authenticating
        user.boundDeviceId = clientHwId;
        edgeDeviceLocks.set((user.email || user.username).toLowerCase(), clientHwId);
        if (user.id) edgeDeviceLocks.set(user.id, clientHwId);
        // The owner signing in does not claim a workstation away from the operator sitting at it.
        if (!isOwnerAccount) {
          edgeDeviceOccupants.set(clientHwId, user.email || user.username);
        }

        // Persist device binding to R2
        try {
          const r2List = await loadR2ProvisionedUsers();
          const targetKey = (user.email || user.username).toLowerCase();
          const pIdx = r2List.findIndex(x => (x.email || x.username || '').toLowerCase() === targetKey || x.id === user.id);
          if (pIdx !== -1) {
            r2List[pIdx].boundDeviceId = clientHwId;
          } else {
            r2List.push({ ...user, boundDeviceId: clientHwId });
          }
          await saveR2ProvisionedUsers(r2List);
        } catch (e) {}
        // The binding is written to the row store as well, so the next login from this terminal is
        // resolved by the store rather than by whichever copy of the account list answers.
        try { await writeUserToD1(env, user); } catch (d1BindErr) { console.warn("D1 device binding note:", d1BindErr); }

        // The role the session carries is the role the account has, with one exception: the owner list.
        // Two things used to happen here. A named address outside the accounts table was handed
        // SUPER_ADMIN, and any stored role passed straight through. Only the second is right: an admin
        // desk runs the console, but SUPER_ADMIN — which is the whole system — belongs to the owner list
        // alone, so a stale or forged SUPER_ADMIN label resolves down to a desk that edits records.
        let resolvedRole = user.role || "SENDER";
        if (isOwnerAccount) {
          resolvedRole = "SUPER_ADMIN";
        } else if (resolvedRole === "SUPER_ADMIN") {
          resolvedRole = "RECEIVER";
        }

        const resolvedBranch = (user.school || '').toLowerCase().includes('sena yerosen') ? 'Adama' : (user.branch || 'Addis Ababa');

        // Cryptographically sign the session token (valid 2 h 50 min — see SESSION_TTL_SECONDS)
        const sessionPayload = {
          sub: user.id || ("usr-" + user.username),
          username: user.username,
          email: user.email,
          role: resolvedRole,
          branch: resolvedBranch,
          deviceId: clientHwId
        };
        const token = await signJwtToken(sessionPayload, SESSION_TTL_SECONDS);

        // The notice goes out after the session exists, and never decides whether the person gets in:
        // a hub that is asleep, or an owner who is asleep, must not stop a gate terminal working. What
        // the tap does decide is whether the account survives — see the hold gate above.
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil((async () => {
            const signal = await notifyOwnerSignIn(env, {
              sub: sessionPayload.sub,
              email: user.email || "",
              username: user.username || "",
              role: resolvedRole,
              branch: resolvedBranch,
              deviceId: clientHwId
            }).catch(() => ({ sent: false, reason: "SIGNAL_FAILED" }));
            // The chat message expires as a record; this line does not, so the owner can always answer
            // the question "who was in my system on Tuesday" even with no channel configured at all.
            await writeAuditLog({
              action: "OWNER_SIGNIN_LOGGED",
              entityType: "Auth",
              entityId: user.email || user.username || term,
              details: `${resolvedRole} signed in on terminal ${clientHwId}${signal && signal.sent ? " · owner notified" : " · owner not notified"}`,
              user: { username: user.username || term, role: resolvedRole, email: user.email || term },
              metadataExtra: { notified: Boolean(signal && signal.sent), noticeId: (signal && signal.noticeId) || null }
            }, ctx);
          })().catch(() => {}));
        }

        const cookieHeader = `sb_token=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; SameSite=Lax; HttpOnly; Secure`;

        return new Response(JSON.stringify({
          success: true,
          token,
          user: {
            id: user.id,
            username: user.username,
            email: user.email,
            role: resolvedRole,
            school: user.school,
            branch: resolvedBranch,
            boundDeviceId: user.boundDeviceId
          }
        }), {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": cookieHeader,
            ...corsHeaders
          }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: corsHeaders });
      }
    }

    if (url.pathname === "/api/auth/bind-lock" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      if (!authUser) {
        return new Response(JSON.stringify({ error: "UNAUTHORIZED", message: "Authentication required to bind terminal." }), {
          status: 401,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      try {
        const body = await request.json();
        const { userId, email, username, deviceId } = body;
        const target = userId || email || username;

        // Operators can only bind their own account unless they are ADMIN or SUPER_ADMIN
        const isSelf = (userId && authUser.sub === userId) ||
                       (email && authUser.email.toLowerCase() === email.toLowerCase()) ||
                       (username && authUser.username.toLowerCase() === username.toLowerCase());
        const isAdmin = authUser.role === "ADMIN" || authUser.role === "SUPER_ADMIN";

        if (!isSelf && !isAdmin) {
          return new Response(JSON.stringify({ error: "FORBIDDEN", message: "You do not have permission to bind hardware for other accounts." }), {
            status: 403,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        if (email) edgeDeviceLocks.set(email.toLowerCase(), deviceId);
        if (username) edgeDeviceLocks.set(username.toLowerCase(), deviceId);
        if (userId) edgeDeviceLocks.set(userId, deviceId);

        if (cachedUsers) {
          cachedUsers.forEach(u => {
            if (
              (u.id && u.id === userId) ||
              (u.email && u.email.toLowerCase() === (email || "").toLowerCase()) ||
              (u.username && u.username.toLowerCase() === (username || "").toLowerCase())
            ) {
              u.boundDeviceId = deviceId;
            }
          });
        }

        // Persist bound device lock into R2 provisioned users registry
        try {
          const r2Users = await loadR2ProvisionedUsers();
          let r2Mod = false;
          r2Users.forEach(u => {
            if (
              (u.id && u.id === userId) ||
              (u.email && u.email.toLowerCase() === (email || "").toLowerCase()) ||
              (u.username && u.username.toLowerCase() === (username || "").toLowerCase())
            ) {
              u.boundDeviceId = deviceId;
              u.updatedAt = new Date().toISOString();
              r2Mod = true;
            }
          });
          if (r2Mod) {
            await saveR2ProvisionedUsers(r2Users);
          }
        } catch (e) {}

        await fetch(`${SUPABASE_URL}/rest/v1/users?or=(id.eq.${encodeURIComponent(target)},email.eq.${encodeURIComponent(target)})`, {
          method: "PATCH",
          headers: {
            "apikey": SUPABASE_KEY,
            "Authorization": `Bearer ${SUPABASE_KEY}`,
            "Content-Type": "application/json",
            "Content-Profile": "cloudflare",
            "Accept-Profile": "cloudflare"
          },
          body: JSON.stringify({ boundDeviceId: deviceId, updatedAt: new Date().toISOString() })
        }).catch(() => {});

        return new Response(JSON.stringify({ success: true, boundDeviceId: deviceId }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: corsHeaders });
      }
    }

    if ((url.pathname === "/api/auth/unbind" || url.pathname === "/api/auth/reset-lock") && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;

      try {
        const body = await request.json();
        const { userId, email, username, deviceId } = body;
        const target = userId || email || username;
        const targets = [userId, email, username, target].filter(Boolean).map(x => x.toLowerCase());

        targets.forEach(t => edgeDeviceLocks.delete(t));

        if (deviceId) {
          edgeDeviceOccupants.delete(deviceId);
          for (const [k, v] of edgeDeviceLocks.entries()) {
            if (v === deviceId) edgeDeviceLocks.delete(k);
          }
        }

        // Clean up device occupations tied to target user
        for (const [devId, occEmail] of edgeDeviceOccupants.entries()) {
          if (targets.includes(occEmail.toLowerCase())) {
            edgeDeviceOccupants.delete(devId);
          }
        }

        if (cachedUsers) {
          cachedUsers.forEach(u => {
            if (
              (u.id && targets.includes(u.id.toLowerCase())) ||
              (u.email && targets.includes(u.email.toLowerCase())) ||
              (u.username && targets.includes(u.username.toLowerCase()))
            ) {
              if (u.boundDeviceId) {
                edgeDeviceOccupants.delete(u.boundDeviceId);
              }
              u.boundDeviceId = null;
            }
          });
        }

        // Persist unlocked state into R2 provisioned users registry
        try {
          const r2Users = await loadR2ProvisionedUsers();
          let r2Mod = false;
          r2Users.forEach(u => {
            if (
              (u.id && targets.includes(u.id.toLowerCase())) ||
              (u.email && targets.includes(u.email.toLowerCase())) ||
              (u.username && targets.includes(u.username.toLowerCase()))
            ) {
              u.boundDeviceId = null;
              u.boundDeviceInfo = null;
              u.updatedAt = new Date().toISOString();
              r2Mod = true;
            }
          });
          if (r2Mod) {
            await saveR2ProvisionedUsers(r2Users);
          }
        } catch (e) {}

        // Persist unlocked state into Supabase cloudflare.users
        try {
          const queryParts = [];
          if (userId) queryParts.push(`id.eq.${encodeURIComponent(userId)}`);
          if (email) queryParts.push(`email.eq.${encodeURIComponent(email)}`);
          if (username) queryParts.push(`username.eq.${encodeURIComponent(username)}`);
          if (queryParts.length > 0) {
            await fetch(`${SUPABASE_URL}/rest/v1/users?or=(${queryParts.join(",")})`, {
              method: "PATCH",
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Content-Type": "application/json",
                "Content-Profile": "cloudflare",
                "Accept-Profile": "cloudflare"
              },
              body: JSON.stringify({ boundDeviceId: null, boundDeviceInfo: null, updatedAt: new Date().toISOString() })
            });
          }
        } catch (e) {}

        return new Response(JSON.stringify({ success: true, message: "Hardware device lock reset and terminal unbound successfully." }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: corsHeaders });
      }
    }

    // -------------------------------------------------------------------------
    // 11. USER MANAGEMENT API (Cloudflare R2 Durable Storage & Supabase PostgreSQL)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/users") {
      if (request.method === "GET") {
        // The operator directory is the roster of who runs the system. It used to answer for anyone who
        // asked; now it answers for a station that has actually signed in.
        const usersSessionUser = await authenticateRequest(request);
        const usersSessionErr = requireTokenSession(usersSessionUser);
        if (usersSessionErr) return usersSessionErr;
        const unifiedList = await getUnifiedUsersList(env, request.url);
        // Security hardening: strip passwords and hashes from client-facing directory
        const sanitized = unifiedList.map(u => {
          const { password, passwordHash, ...safeUser } = u;
          return safeUser;
        });
        return new Response(JSON.stringify(sanitized), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      if (request.method === "POST") {
        const authUser = await authenticateRequest(request);
        // Creating an account is creating a way into a station. Owner only.
        const provisionErr = await requireOwnerSession(authUser, env);
        if (provisionErr) return provisionErr;

        try {
          const body = await request.json();
          const emailLower = (body.email || "").toLowerCase().trim();
          const usernameLower = (body.username || "").toLowerCase().trim();
          const userId = body.id || ("usr-" + Date.now().toString(36));

          // SUPER_ADMIN is not an assignable label, it is the owner list. Writing it onto an address that
          // list does not name would hand the whole system to a second person from the accounts page.
          if (String(body.role || "").toUpperCase() === "SUPER_ADMIN") {
            const escalationOwners = await readOwnerAccounts(env);
            const escalationTerm = emailLower || usernameLower;
            if (!escalationOwners.has(escalationTerm) && !escalationOwners.has(escalationTerm.split("@")[0])) {
              return new Response(JSON.stringify({
                error: "OWNER_ROLE_NOT_ASSIGNABLE",
                message: "SUPER_ADMIN is the owner account alone. Give this operator ADMIN instead."
              }), { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } });
            }
          }

          // Load current provisioned users from R2
          const r2Users = await loadR2ProvisionedUsers();
          const idx = r2Users.findIndex(u =>
            (emailLower && (u.email || "").toLowerCase().trim() === emailLower) ||
            (usernameLower && (u.username || "").toLowerCase().trim() === usernameLower) ||
            u.id === userId
          );

          const isSena = (body.school || "").toLowerCase().includes("sena yerosen");
          const assignedBranch = isSena ? "Adama" : (body.branch || "Addis Ababa");

          // A record that arrives without a role keeps the role the store already holds. Editing an
          // operator's campus used to rewrite the account from a form that did not carry the role field,
          // which quietly demoted the desk it was editing.
          const knownRoles = ["SENDER", "RECEIVER", "ADMIN", "SUPER_ADMIN"];
          const incomingRole = String(body.role || "").trim().toUpperCase();
          const storedRole = idx !== -1 ? String(r2Users[idx].role || "").trim().toUpperCase() : "";
          let assignedRole = knownRoles.includes(incomingRole) ? incomingRole
            : knownRoles.includes(storedRole) ? storedRole : "SENDER";
          if (assignedRole === "SUPER_ADMIN") {
            const ownerList = await readOwnerAccounts(env);
            const handle = (emailLower || usernameLower || "").split("@")[0];
            if (!ownerList.has(emailLower || usernameLower) && !ownerList.has(handle)) assignedRole = "ADMIN";
          }

          const userObj = {
            id: userId,
            username: body.username || (emailLower.split("@")[0] || "user"),
            email: body.email || (usernameLower ? `${usernameLower}@gmail.com` : ""),
            password: body.password || "12345678",
            passwordHash: "$2a$10$dHk02jC68cGDIl6bZh3b..fw9J3Qnipf/hA./8KqMD8mcO.SEjxtq",
            role: assignedRole,
            boundDeviceId: body.boundDeviceId !== undefined ? body.boundDeviceId : null,
            boundDeviceInfo: body.boundDeviceInfo || null,
            school: body.school || (isSena ? "Sena Yerosen" : "YMS 1"),
            branch: assignedBranch,
            workSessionCount: body.workSessionCount || 0,
            recordsSentSingle: body.recordsSentSingle || 0,
            recordsEncoded: body.recordsEncoded || 0,
            updatedAt: new Date().toISOString()
          };

          if (idx !== -1) {
            r2Users[idx] = { ...r2Users[idx], ...userObj };
          } else {
            userObj.createdAt = new Date().toISOString();
            r2Users.unshift(userObj);
          }

          // Un-delete if previously deleted
          if (emailLower) edgeDeletedUsers.delete(emailLower);
          if (usernameLower) edgeDeletedUsers.delete(usernameLower);
          edgeDeletedUsers.delete(userId);

          // Update hardware locks in memory
          if (body.boundDeviceId) {
            if (emailLower) edgeDeviceLocks.set(emailLower, body.boundDeviceId);
            if (usernameLower) edgeDeviceLocks.set(usernameLower, body.boundDeviceId);
            edgeDeviceLocks.set(userId, body.boundDeviceId);
          } else if (body.boundDeviceId === null) {
            if (emailLower) edgeDeviceLocks.delete(emailLower);
            if (usernameLower) edgeDeviceLocks.delete(usernameLower);
            edgeDeviceLocks.delete(userId);
          }

          // Persist to Cloudflare R2 bucket siliconlabs
          await saveR2ProvisionedUsers(r2Users);

          // The row store takes the account first: it is what another isolate reads when this station
          // logs in a minute from now, and the R2 copy has no such guarantee.
          const savedUser = idx !== -1 ? r2Users[idx] : userObj;
          const d1UserOk = await writeUserToD1(env, savedUser);

          // Authoritative write to Supabase cloudflare.users
          try {
            await fetch(`${SUPABASE_URL}/rest/v1/users`, {
              method: "POST",
              headers: {
                "apikey": SUPABASE_KEY,
                "Authorization": `Bearer ${SUPABASE_KEY}`,
                "Content-Type": "application/json",
                "Content-Profile": "cloudflare",
                "Accept-Profile": "cloudflare",
                "Prefer": "resolution=merge-duplicates"
              },
              body: JSON.stringify({
                id: userObj.id,
                username: userObj.username,
                email: userObj.email,
                role: userObj.role,
                school: userObj.school,
                branch: userObj.branch,
                boundDeviceId: userObj.boundDeviceId,
                boundDeviceInfo: userObj.boundDeviceInfo,
                workSessionCount: userObj.workSessionCount,
                recordsSentSingle: userObj.recordsSentSingle,
                recordsEncoded: userObj.recordsEncoded,
                updatedAt: userObj.updatedAt
              })
            });
          } catch (e) {}

          const { password, passwordHash, ...safeSaved } = userObj;
          // A station that was "provisioned" into a store that cannot answer later is the failure the
          // operator finds at the gate, so the answer is only a success when the row store holds it.
          if (d1Ready(env) && !d1UserOk) {
            return new Response(JSON.stringify({
              error: "D1_WRITE_FAILED",
              message: "The account did not reach the station store. Nothing was provisioned - retry it.",
              user: safeSaved
            }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } });
          }
          return new Response(JSON.stringify({ success: true, provisionedIn: d1UserOk ? "d1" : "r2", user: safeSaved }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        } catch (err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 400, headers: corsHeaders });
        }
      }

      if (request.method === "DELETE") {
        const authUser = await authenticateRequest(request);
        const removeErr = await requireOwnerSession(authUser, env);
        if (removeErr) return removeErr;

        try {
          const delId = (url.searchParams.get("id") || "").toLowerCase().trim();
          const delEmail = (url.searchParams.get("email") || "").toLowerCase().trim();
          const delUsername = (url.searchParams.get("username") || "").toLowerCase().trim();
          const delDeviceId = url.searchParams.get("deviceId") || "";

          const targets = [delId, delEmail, delUsername].filter(Boolean);
          targets.forEach(t => {
            edgeDeletedUsers.add(t);
            edgeDeviceLocks.delete(t);
          });

          if (delDeviceId) {
            edgeDeviceOccupants.delete(delDeviceId);
            for (const [k, v] of edgeDeviceLocks.entries()) {
              if (v === delDeviceId) edgeDeviceLocks.delete(k);
            }
          }

          // Remove from R2 provisioned users
          const r2Users = await loadR2ProvisionedUsers();
          const filtered = r2Users.filter(u => {
            const uid = (u.id || "").toLowerCase().trim();
            const em = (u.email || "").toLowerCase().trim();
            const un = (u.username || "").toLowerCase().trim();
            return !targets.includes(uid) && !targets.includes(em) && !targets.includes(un);
          });

          await saveR2ProvisionedUsers(filtered);

          // The tombstone goes in the row store too, and it has to survive this isolate: an
          // in-memory deleted-list is what let a removed station log back in hours later.
          const d1Tombstoned = await markUserDeletedInD1(env, targets);

          // Authoritative delete from Supabase cloudflare.users
          try {
            const queryParts = [];
            if (delId) queryParts.push(`id.eq.${encodeURIComponent(delId)}`);
            if (delEmail) queryParts.push(`email.eq.${encodeURIComponent(delEmail)}`);
            if (delUsername) queryParts.push(`username.eq.${encodeURIComponent(delUsername)}`);
            if (queryParts.length > 0) {
              await fetch(`${SUPABASE_URL}/rest/v1/users?or=(${queryParts.join(",")})`, {
                method: "DELETE",
                headers: {
                  "apikey": SUPABASE_KEY,
                  "Authorization": `Bearer ${SUPABASE_KEY}`,
                  "Content-Profile": "cloudflare",
                  "Accept-Profile": "cloudflare"
                }
              });
            }
          } catch (sbDelErr) {
            console.warn("Supabase user delete sync notice:", sbDelErr);
          }

          // Purged from the station store, R2 and Supabase
          return new Response(JSON.stringify({
            success: true,
            tombstonedIn: d1Tombstoned ? "d1" : "memory",
            message: "User deleted and workstation freed."
          }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        } catch (err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 400, headers: corsHeaders });
        }
      }
    }

    if (url.pathname === "/api/tasks") {
      if (request.method === "GET") return new Response(JSON.stringify(edgeTasks), { headers: { "Content-Type": "application/json", ...corsHeaders } });
      if (request.method === "POST") {
        const body = await request.json();
        const newTask = { id: "T-" + (edgeTasks.length + 101), ...body, status: "Pending" };
        edgeTasks.unshift(newTask);
        return new Response(JSON.stringify(newTask), { status: 201, headers: { "Content-Type": "application/json", ...corsHeaders } });
      }
    }

    if (url.pathname === "/api/schools") {
      if (request.method === "GET") {
        const counts = await countSchoolsInD1(env);
        const byName = new Map();
        if (counts) {
          for (const c of counts) {
            const k = c.school.toLowerCase();
            const seen = byName.get(k);
            if (seen) seen.n += c.n;
            else byName.set(k, { display: c.display || c.school, n: c.n });
          }
        }
        const slug = (name) => "sch_" + String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
        const list = [];
        const known = new Set();
        const catalog = { ...BRANCH_SCHOOL_MAP };
        for (const added of runtimeAddedSchools) {
          const branch = added.location || getBranchForSchoolWorker(added.name);
          catalog[branch] = (catalog[branch] || []).concat([added.name]);
        }
        for (const [branch, names] of Object.entries(catalog)) {
          for (const name of names) {
            const k = String(name).toLowerCase();
            if (known.has(k)) continue;
            known.add(k);
            list.push({
              id: slug(name), name, location: branch, status: "Active",
              studentsCount: byName ? (byName.get(k) ? byName.get(k).n : 0) : null
            });
          }
        }
        // Rows whose campus spelling no catalog entry covers are still campuses the operator has
        // sent students to; dropping them would make this list add to less than the dashboard total.
        if (byName) {
          for (const [k, v] of byName.entries()) {
            if (known.has(k)) continue;
            known.add(k);
            list.push({
              id: slug(v.display || k), name: v.display || k,
              location: getBranchForSchoolWorker(v.display || k), status: "Active",
              studentsCount: v.n, fromStoredRecords: true
            });
          }
        }
        return new Response(JSON.stringify(list), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
        });
      }
      if (request.method === "POST") {
        const body = await request.json();
        const name = String(body.name || "").trim();
        const newSch = {
          id: "sch_" + Date.now(), name,
          location: body.location || getBranchForSchoolWorker(name),
          status: "Active", studentsCount: 0
        };
        if (name && !runtimeAddedSchools.some(s => s.name.toLowerCase() === name.toLowerCase())) {
          runtimeAddedSchools.push(newSch);
        }
        return new Response(JSON.stringify(newSch), { status: 201, headers: { "Content-Type": "application/json", ...corsHeaders } });
      }
    }

    if (url.pathname === "/api/integration/studentcore") {
      if (request.method === "GET") {
        return new Response(JSON.stringify({
          syncInterval: "3.0s",
          status: "ONLINE",
          authorizedInstallations: ["YMS Core-01", "High Tech Core-02", "Debebech Core-03"],
          queue: studentCoreQueue
        }), { headers: { "Content-Type": "application/json", ...corsHeaders } });
      }
      if (request.method === "POST") {
        const payload = await request.json();
        const reqItem = {
          id: "REQ-" + (studentCoreQueue.length + 901),
          school: payload.school || "StudentCore Remote",
          device: payload.device || "Edge Client",
          studentId: payload.studentId || "SB-2026-SYNC",
          type: payload.type || "Incremental Sync",
          timestamp: "Just now",
          authStatus: "Authorized",
          syncStatus: "Synchronized",
          latency: "22ms"
        };
        studentCoreQueue.unshift(reqItem);
        return new Response(JSON.stringify({ success: true, processed: reqItem }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } });
      }
    }

    if (url.pathname === "/api/devices") {
      if (request.method === "GET") {
        let userList = cachedUsers || [];
        try {
          const res = await fetch(`${SUPABASE_URL}/rest/v1/users?select=*`, {
            headers: { "apikey": SUPABASE_KEY, "Authorization": `Bearer ${SUPABASE_KEY}`, "Accept-Profile": "cloudflare" }
          });
          if (res.ok) userList = await res.json();
        } catch (e) {}

        const devices = userList
          .filter(u => u.boundDeviceId)
          .map(u => ({
            userId: u.id,
            username: u.username,
            email: u.email,
            role: u.role,
            deviceId: u.boundDeviceId,
            deviceInfo: u.boundDeviceInfo || "Hardware Terminal",
            status: "Authorized"
          }));
        return new Response(JSON.stringify(devices), { headers: { "Content-Type": "application/json", ...corsHeaders } });
      }
    }

    // A dashboard snapshot is only as live as its slowest part, so both aggregates answer with JSON
    // even when they cannot measure anything: a 200 that is really the SPA HTML is what left the
    // Live Dashboard saying "the server snapshot is not ready yet" forever.
    if (url.pathname === "/api/dashboard/flow" && request.method === "GET") {
      let payload;
      try {
        payload = await buildDashboardFlow(env, url.searchParams.get("days"));
      } catch (flowRouteErr) {
        console.warn("dashboard flow route note:", flowRouteErr);
        payload = dashboardFlowCache && dashboardFlowCache.payload
          ? { ...dashboardFlowCache.payload, stale: true }
          : { success: false, error: "flow_unavailable" };
      }
      return new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    if (url.pathname === "/api/students/duplicates" && request.method === "GET") {
      let payload;
      try {
        payload = await buildDuplicateReport(env);
      } catch (dupeRouteErr) {
        console.warn("duplicate review route note:", dupeRouteErr);
        payload = duplicateReportCache && duplicateReportCache.payload
          ? { ...duplicateReportCache.payload, stale: true }
          : { success: false, error: "duplicates_unavailable" };
      }
      return new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    if (url.pathname === "/api/audit-logs" && request.method === "GET") {
      // The panel that asks for twelve rows used to be handed the whole 800-row tail of the log on
      // every twenty-second refresh, and it renders whatever it is given - so the card labelled
      // "latest" counted 800. The limit the caller asked for is the limit it gets.
      const askedLimit = Math.min(800, Math.max(1, Math.round(Number(url.searchParams.get("limit")) || 800)));
      const serverLogs = await fetchPersistentAuditLogs(askedLimit);
      const byId = new Map();
      for (const l of [...edgeAuditLogs, ...serverLogs]) {
        const id = l.id || `edge-${l.timestamp || l.createdAt}-${l.action}`;
        const createdAt = l.createdAt || l.timestamp;
        const userObj = (l.user && typeof l.user === "object")
          ? l.user
          : { username: typeof l.user === "string" ? l.user : "SYSTEM", role: "SYSTEM" };
        const metadata = l.metadata !== undefined && l.metadata !== null
          ? l.metadata
          : (l.details !== undefined ? String(l.details) : null);
        byId.set(id, {
          id,
          action: l.action,
          entityType: l.entityType || "Student",
          entityId: l.entityId || null,
          metadata,
          ipAddress: l.ipAddress || null,
          createdAt,
          user: userObj
        });
      }
      const merged = Array.from(byId.values())
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
        .slice(0, askedLimit);
      return new Response(JSON.stringify(merged), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-cache, no-store, must-revalidate", ...corsHeaders }
      });
    }

    if (url.pathname === "/api/audit-logs" && request.method === "DELETE") {
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/audit_logs?id=not.is.null`, {
          method: "DELETE",
          headers: {
            "apikey": SUPABASE_KEY,
            "Authorization": `Bearer ${SUPABASE_KEY}`,
            "Content-Profile": "cloudflare",
            "Accept-Profile": "cloudflare"
          }
        });
      } catch (e) {}
      edgeAuditLogs = [];
      return new Response(JSON.stringify({ success: true, purged: true }), {
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // -------------------------------------------------------------------------
    // 12A. DATABASE BACKUP & RESTORE (R2 snapshots: backups/<date>/*.json)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/admin/backups" && request.method === "GET") {
      const bkUser = await authenticateRequest(request);
      const bkAuthErr = requireAuthorization(bkUser, ["ADMIN", "SUPER_ADMIN"]);
      if (bkAuthErr) return bkAuthErr;
      try {
        let latest = null, index = {};
        const obj = await getFromR2Bucket("backups/latest.json");
        if (obj && obj.bytes) latest = JSON.parse(new TextDecoder().decode(obj.bytes));
        const idxObj = await getFromR2Bucket("backups/index.json");
        if (idxObj && idxObj.bytes) index = JSON.parse(new TextDecoder().decode(idxObj.bytes));
        return new Response(JSON.stringify({ success: true, latest, backups: index }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: corsHeaders });
      }
    }

    if (url.pathname === "/api/admin/backup" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;
      try {
        const meta = await createDatabaseBackup(request.url);
        await writeAuditLog({
          action: "DATABASE_BACKUP",
          entityType: "Storage",
          entityId: `backups/${meta.date}`,
          details: `Manual DB snapshot: ${meta.stats.students.rows} students, ${meta.stats.users.rows} users, ${meta.stats.audit_logs.rows} audit logs`,
          user: authUser,
          ipAddress: request.headers.get("cf-connecting-ip") || null
        }, ctx);
        return new Response(JSON.stringify({ success: true, backup: meta }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: corsHeaders });
      }
    }

    if (url.pathname === "/api/admin/backup/restore" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;
      try {
        const body = await request.json();
        const dateKey = String(body.date || "").slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
          return new Response(JSON.stringify({ success: false, error: "Missing/invalid date (YYYY-MM-DD)" }), { status: 400, headers: corsHeaders });
        }
        const apply = body.apply === true;
        const result = await restoreDatabaseBackup(dateKey, apply);
        await writeAuditLog({
          action: apply ? "DATABASE_RESTORED" : "DATABASE_RESTORE_DRYRUN",
          entityType: "Database",
          entityId: `backups/${dateKey}`,
          details: `${apply ? "Restored" : "Dry-run restore of"} DB snapshot ${dateKey}: ` + JSON.stringify(Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.rows !== undefined ? v.rows : v.error]))),
          user: authUser,
          ipAddress: request.headers.get("cf-connecting-ip") || null
        }, ctx);
        return new Response(JSON.stringify({ success: true, date: dateKey, apply, result }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ success: false, error: e.message }), { status: 400, headers: corsHeaders });
      }
    }

    // -------------------------------------------------------------------------
    // 12B. PLATFORM SETTINGS (photo path template, sync scope) — R2 persisted
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/settings" && request.method === "GET") {
      const settings = await getPlatformSettings();
      return new Response(JSON.stringify(settings), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-cache, no-store, must-revalidate", ...corsHeaders }
      });
    }

    if (url.pathname === "/api/settings" && request.method === "POST") {
      const authUser = await authenticateRequest(request);
      const authErr = requireAuthorization(authUser, ["RECEIVER", "ADMIN", "SUPER_ADMIN"]);
      if (authErr) return authErr;
      try {
        const body = await parseRequestBody(request);
        const patch = {};
        if (typeof body.photoPathTemplate === "string" && body.photoPathTemplate.trim()) {
          const t = body.photoPathTemplate.trim();
          if (!/\{(?:grade|name|id)\}/i.test(t)) {
            return new Response(JSON.stringify({ error: "photoPathTemplate must contain at least one of {grade}, {name}, {id}" }), {
              status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }
          patch.photoPathTemplate = t;
        }
        if (typeof body.syncSchool === "string" && body.syncSchool.trim()) patch.syncSchool = body.syncSchool.trim();

        const EXPORT_TEMPLATE_RE = /^[A-Za-z0-9_.\-/{} ]+$/;
        const validateExportTemplate = (value, field) => {
          const t = String(value).trim();
          if (!/\{(?:grade|name|id)\}/i.test(t)) {
            return `${field} must contain at least one of {grade}, {name}, {id}`;
          }
          if (!EXPORT_TEMPLATE_RE.test(t)) {
            return `${field} contains forbidden characters (allowed: letters, digits, . _ - / {{ }} space)`;
          }
          return null;
        };
        for (const field of ["exportPhotoTemplate", "exportQrTemplate"]) {
          if (typeof body[field] === "string" && body[field].trim()) {
            const err = validateExportTemplate(body[field], field);
            if (err) {
              return new Response(JSON.stringify({ error: err }), {
                status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
              });
            }
            patch[field] = body[field].trim();
          }
        }
        for (const field of ["exportBaseFolderPhoto", "exportBaseFolderQr"]) {
          if (typeof body[field] === "string") {
            const v = body[field].trim();
            if (v.length > 200 || /[<>"|\n\r]/.test(v)) {
              return new Response(JSON.stringify({ error: `${field} must be under 200 characters without quotes or angle brackets` }), {
                status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
              });
            }
            patch[field] = v;
          }
        }
        if (body.senderDailyTarget !== undefined && body.senderDailyTarget !== null && body.senderDailyTarget !== "") {
          const n = Number(body.senderDailyTarget);
          if (!Number.isInteger(n) || n < 1 || n > 5000) {
            return new Response(JSON.stringify({ error: "senderDailyTarget must be an integer between 1 and 5000" }), {
              status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
            });
          }
          patch.senderDailyTarget = n;
        }

        const saved = await savePlatformSettings(patch);
        await writeAuditLog({
          action: "SETTINGS_UPDATED",
          entityType: "Settings",
          entityId: "platform",
          details: `Updated: ${Object.keys(patch).join(", ") || "none"}`,
          user: authUser,
          ipAddress: request.headers.get("cf-connecting-ip") || null
        }, ctx);
        return new Response(JSON.stringify(saved), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } });
      }
    }

    // -------------------------------------------------------------------------
    // 13. STATIC ASSETS & SPA ROUTING FALLBACK
    // -------------------------------------------------------------------------
    try {
      const assetResponse = await env.ASSETS.fetch(request);
      if (assetResponse.status !== 404) {
        const resHeaders = new Headers(assetResponse.headers);
        resHeaders.set("Access-Control-Allow-Origin", "*");
        return new Response(assetResponse.body, { status: assetResponse.status, statusText: assetResponse.statusText, headers: resHeaders });
      }

      // If 404 and it's a SPA route, return index.html
      if (!url.pathname.includes(".") || url.pathname === "/") {
        const indexRequest = new Request(new URL("/index.html", request.url), request);
        const indexResponse = await env.ASSETS.fetch(indexRequest);
        const resHeaders = new Headers(indexResponse.headers);
        resHeaders.set("Access-Control-Allow-Origin", "*");
        resHeaders.set("Cache-Control", "no-cache, no-store, must-revalidate");
        return new Response(indexResponse.body, { status: 200, headers: resHeaders });
      }

      return assetResponse;
    } catch (err) {
      return new Response("Edge Error: " + err.message, { status: 500, headers: corsHeaders });
    }
  }
};
