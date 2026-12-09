#!/usr/bin/env node
/**
 * 1-Year PACS + AOSTA HIS Patient Folder Merge & Ownership Audit
 *
 * Audits 2025-12-08 to 2026-12-08 across:
 *   1. All PACS studies (http://103.102.85.3/api_pacs.asp)
 *   2. All AOSTA HIS Radiology orders (RadTestResultHistoryQB @PatType='0')
 *   3. AOSTA HIS Master Registration (Fo_Patient_Detail_15SE + Fo_Rpt_OPPatdetailsprint_QB)
 *      for every flagged / colliding / mismatched patientId folder.
 *
 * Outputs CSV + JSON forensic reports identifying REAL vs FAKE (ZPATIENT / Dummy)
 * patient folder ownership and every patient test saved into another patient's existing folder.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const PACS_HOST = (process.env.PACS_HOST || 'http://103.102.85.3').replace(/\/+$/, '');
const EMR_QB_URL = 'https://emr.mapims.edu.in/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1';
const EMR_FO_URL = 'https://emr.mapims.edu.in/BB15SE/FrontOfficeCS/FOWebService.asmx/GetJSONData';

const FROM_DATE = process.argv.find(a => a.startsWith('--from='))?.split('=')[1] || '2025-12-08';
const TO_DATE = process.argv.find(a => a.startsWith('--to='))?.split('=')[1] || '2026-12-08';
const OUT_DIR = process.argv.find(a => a.startsWith('--out='))?.split('=')[1] || '/app/storage/audit';
const SKIP_FETCH_CACHE = process.argv.includes('--use-cache');

function shiftYmd(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function toSqlDate(ymd) {
  const [y, m, d] = ymd.split('-');
  return `${m}/${d}/${y}`;
}

function toIsoYmd(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
  if (dmy) return `${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
  return s.slice(0, 10);
}

function buildDateChunks(fromYmd, toYmd, stepDays) {
  const chunks = [];
  let cur = fromYmd;
  while (cur <= toYmd) {
    let end = shiftYmd(cur, stepDays - 1);
    if (end > toYmd) end = toYmd;
    chunks.push({ from: cur, to: end });
    cur = shiftYmd(end, 1);
  }
  return chunks;
}

async function runWithConcurrency(items, concurrency, worker) {
  let i = 0;
  const n = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx], idx);
    }
  }));
}

async function fetchPacsChunkRecursive(from, to, depth = 0) {
  const url = `${PACS_HOST}/api_pacs.asp?from=${from}&to=${to}&limit=50000`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${from}..${to}`);
    const txt = await res.text();
    if (!txt.trim().startsWith('{')) {
      throw new Error(`Malformed head (len=${txt.length}) on ${from}..${to}`);
    }
    const json = JSON.parse(txt);
    const list = Array.isArray(json.data) ? json.data : [];
    const expected = Number(json.stats?.total ?? list.length);
    if (list.length < expected && from < to) {
      const midDays = Math.floor((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000 / 2);
      const mid = shiftYmd(from, Math.max(0, midDays));
      const next = shiftYmd(mid, 1);
      const a = await fetchPacsChunkRecursive(from, mid, depth + 1);
      const b = await fetchPacsChunkRecursive(next, to, depth + 1);
      return [...a, ...b];
    }
    return list;
  } catch (err) {
    clearTimeout(timer);
    if (from < to && depth < 5) {
      const midDays = Math.floor((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000 / 2);
      const mid = shiftYmd(from, Math.max(0, midDays));
      const next = shiftYmd(mid, 1);
      const a = await fetchPacsChunkRecursive(from, mid, depth + 1);
      const b = await fetchPacsChunkRecursive(next, to, depth + 1);
      return [...a, ...b];
    }
    throw err;
  }
}

async function fetchHisChunk(from, to) {
  const strQuery =
    `Use KMCH_Radiology EXEC RadTestResultHistoryQB  ` +
    `@FromDate = '${toSqlDate(from)}' , @ToDate = '${toSqlDate(to)}' , ` +
    `@RegNo = '' , @RequestNo = '' , @IPNO = '' , @PatName = '' , ` +
    `@Result = '1' , @Dept = '' , @Doc = '0' , @Proc = '0' , @ProcGroup = '' , ` +
    `@cboType = '1,2,3' , @Status = '0' , @bDiscaintimation = '1' , @Radiologist = '0' , @PatType = '0' `;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(EMR_QB_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ strQuery, strCon: 'BB_CONSTR' }),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HIS HTTP ${res.status}`);
    const payload = await res.json();
    let rows = [];
    if (payload && payload.d) {
      rows = typeof payload.d === 'string' ? JSON.parse(payload.d) : payload.d;
    }
    return Array.isArray(rows) ? rows : [];
  } finally {
    clearTimeout(timer);
  }
}

async function lookupOpPatientMaster(regNo) {
  const cleanId = String(regNo || '').replace(/'/g, '').trim();
  if (!cleanId) return null;

  const q = `Use kmch_frontoffice Exec Fo_Rpt_OPPatdetailsprint_QB @frmdate = '${toSqlDate(shiftYmd(FROM_DATE, -730))}' , @todate = '${toSqlDate(TO_DATE)}' , @regno = '${cleanId}' , @patname = '' , @docid = '0' , @IncludingDirectIP = '1' , @Visittype = '0' , @PatType = '0' , @MatrixFormat = '0' , @ReferredSource = '0' , @Type = '0' , @ClassId = '0' , @CorporateId = '0' , @Corporate_type = '0' , @depid = '0' , @RefDocCity = '0' , @ReligionId = '0' , @RefDocDays = '0' , @RefDocId = '0' , @VisitCategory = '' `;
  let qbInfo = null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(EMR_QB_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ strQuery: q, strCon: 'BB_CONSTR' }),
      signal: ctrl.signal
    });
    clearTimeout(t);
    if (res.ok) {
      const payload = await res.json();
      const rows = payload?.d ? (typeof payload.d === 'string' ? JSON.parse(payload.d) : payload.d) : [];
      if (Array.isArray(rows) && rows.length > 0) {
        const hasZ = rows.some(r => String(r['PATIENT TYPE'] || '').toUpperCase().includes('ZPATIENT'));
        const rec = rows[0];
        qbInfo = {
          source: 'OP_QB',
          name: String(rec['NAME'] || '').trim(),
          patientType: hasZ ? 'ZPATIENT' : String(rec['PATIENT TYPE'] || 'General').trim(),
          isFake: hasZ,
          gender: String(rec['GENDER'] || '').trim(),
          age: String(rec['AGE'] || '').trim(),
          mobile: String(rec['MOBILE'] || '').replace(/[^0-9]/g, ''),
          visitDate: String(rec['VISIT DATE'] || '').trim()
        };
      }
    }
  } catch (_) { }

  if (qbInfo) return qbInfo;

  // Fallback to Fo_Patient_Detail_15SE (catches registrations even older than 2 years or IP-direct without OP row)
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(EMR_FO_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ parameters: [{ regNo: cleanId }, { CompanyId: '1' }], SPName: 'Fo_Patient_Detail_15SE', userId: 'false' }),
      signal: ctrl.signal
    });
    clearTimeout(t);
    if (res.ok) {
      const payload = await res.json();
      const raw = payload?.d ? (typeof payload.d === 'string' ? JSON.parse(payload.d) : payload.d) : [];
      const rec = Array.isArray(raw?.[0]) ? raw[0][0] : raw?.[0];
      if (rec && rec.cPat_Name) {
        const mob = String(rec.cWhatsApp_No || rec.cMobile || '').replace(/[^0-9]/g, '');
        return {
          source: 'FO_MASTER',
          name: String(rec.cPat_Name || '').trim(),
          patientType: rec.PatientType || (mob.length >= 10 && !/^(\d)\1{9}$|^9000000000$|^1234567890$/.test(mob.slice(-10)) ? 'HIS Registered (Mobile Present)' : 'HIS Registered (No Mobile)'),
          isFake: false, // unknown until PatientType confirms; flag accurately later
          isMasterRegistered: true,
          hasValidMobile: mob.length >= 10 && !/^(\d)\1{9}$|^9000000000$|^1234567890$/.test(mob.slice(-10)),
          gender: String(rec.Gender || rec.cSex || '').trim(),
          age: String(rec.AgeGender || '').trim(),
          mobile: mob
        };
      }
    }
  } catch (_) { }

  return null;
}

// ---------- Name normalization & fuzzy similarity (typo-tolerant, false-merge-strict) ----------
function stripHonorificsAndNoise(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/\b(MR|MRS|MS|MISS|DR|BABY|MASTER|SMT|SRI|SELVI|THIRU|M\/O|B\/O|S\/O|W\/O|D\/O|C\/O|NEW\s*BORN|N\/B|FATHER|MOTHER)\b\.?/g, ' ')
    .replace(/\b\d+\s*(?:Y|YR|YRS|YEARS?|M|MON|MONTHS?|D|DAYS?)?\s*[\/\-]?\s*[MF]?\b/gi, ' ')
    .replace(/\[MHC\]|\(MHC\)|\bMHC\b/gi, ' ')
    .replace(/\[MONTH\]|\(MONTH\)/gi, ' ')
    .replace(/[^A-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactAlpha(raw) {
  return stripHonorificsAndNoise(raw).replace(/[^A-Z]/g, '');
}

function consonantSkeleton(s) {
  const c = compactAlpha(s).replace(/[AEIOU]/g, '');
  // Deduplicate adjacent repeated letters (SS->S, LL->L, EE->E already stripped)
  return c.replace(/(.)\1+/g, '$1');
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function levRatio(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (!maxLen) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

function tokenSetOverlap(rawA, rawB) {
  const ta = stripHonorificsAndNoise(rawA).split(' ').filter(t => t.length >= 2);
  const tb = stripHonorificsAndNoise(rawB).split(' ').filter(t => t.length >= 2);
  if (!ta.length || !tb.length) return 0;
  let hits = 0;
  for (const a of ta) {
    if (tb.some(b => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a))) || levRatio(a, b) >= 0.78)) {
      hits++;
    }
  }
  return hits / Math.min(ta.length, tb.length);
}

/**
 * Returns similarity score [0..1] between two person names, tolerant to operator typos
 * (`UAMA` vs `UMA`, `KEERTHI` vs `KIREETHI`, `THANGARJ` vs `THANGARAJ`, initials).
 */
function nameSimilarity(rawA, rawB) {
  const ca = compactAlpha(rawA);
  const cb = compactAlpha(rawB);
  if (!ca || !cb) return 1; // Missing/numeric-only treated separately
  if (ca === cb) return 1;
  if (Math.min(ca.length, cb.length) >= 4 && (ca.includes(cb) || cb.includes(ca))) return 0.95;

  const rComp = levRatio(ca, cb);
  const ka = consonantSkeleton(rawA);
  const kb = consonantSkeleton(rawB);
  const rCons = (ka.length >= 2 && kb.length >= 2) ? levRatio(ka, kb) : rComp;
  const rTok = tokenSetOverlap(rawA, rawB);

  return Math.max(rComp, rCons * 0.92, rTok * 0.95);
}

function isSamePerson(nameA, nameB) {
  return nameSimilarity(nameA, nameB) >= 0.62;
}

function isNewbornMotherRelation(nameA, nameB) {
  const aUp = String(nameA || '').toUpperCase();
  const bUp = String(nameB || '').toUpperCase();
  const aIsBaby = /\b(B\/O|BABY\s+OF|BABY|B\.O|NEW\s*BORN|N\/B)\b/.test(aUp);
  const bIsBaby = /\b(B\/O|BABY\s+OF|BABY|B\.O|NEW\s*BORN|N\/B)\b/.test(bUp);
  if (aIsBaby === bIsBaby) return false;
  return nameSimilarity(aUp, bUp) >= 0.62;
}

function isDummyOrGenericPid(pid) {
  const s = String(pid || '').trim();
  if (!s) return true;
  if (/^(0+|1+|12+|123+|1234+|12345+|9+|TEST.*|DEMO.*|DUMMY.*|TEMP.*|NA|NONE|UNKNOWN)$/i.test(s)) return true;
  if (!/\d/.test(s)) return true; // purely alphabetic like "SARADHA"
  if (s.length <= 3) return true;
  return false;
}

function isZPatientType(pt) {
  return String(pt || '').toUpperCase().includes('ZPATIENT');
}

function classifyFakeOrReal(patientType, extra = {}) {
  const pt = String(patientType || '').trim();
  if (isZPatientType(pt)) return 'FAKE_ZPATIENT';
  if (pt && !/UNKNOWN/i.test(pt)) return 'REAL';
  if (extra.hasValidMobile) return 'REAL';
  return 'UNKNOWN';
}

function csvEscape(v) {
  const s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
  return `"${s.replace(/"/g, '""')}"`;
}

async function main() {
  await fsp.mkdir(OUT_DIR, { recursive: true });
  const cachePacsPath = path.join(OUT_DIR, `cache_pacs_${FROM_DATE}_${TO_DATE}.json`);
  const cacheHisPath = path.join(OUT_DIR, `cache_his_${FROM_DATE}_${TO_DATE}.json`);

  console.log(`\n========================================================================`);
  console.log(` 1-YEAR PACS + AOSTA HIS MERGED PATIENT FOLDER FORENSIC AUDIT`);
  console.log(` Range: ${FROM_DATE} to ${TO_DATE}`);
  console.log(`========================================================================\n`);

  let allPacs = [];
  let allHis = [];

  if (SKIP_FETCH_CACHE && fs.existsSync(cachePacsPath) && fs.existsSync(cacheHisPath)) {
    console.log('[Cache] Loading cached 1-year PACS & HIS snapshots...');
    allPacs = JSON.parse(await fsp.readFile(cachePacsPath, 'utf8'));
    allHis = JSON.parse(await fsp.readFile(cacheHisPath, 'utf8'));
  } else {
    const hisChunks = buildDateChunks(FROM_DATE, TO_DATE, 15);
    console.log(`[Phase 1A] Fetching ${hisChunks.length} AOSTA HIS 15-day chunks (concurrency=3)...`);
    const hisResults = new Array(hisChunks.length);
    let doneHis = 0;
    await runWithConcurrency(hisChunks, 3, async (ch, idx) => {
      const rows = await fetchHisChunk(ch.from, ch.to);
      hisResults[idx] = rows;
      doneHis++;
      console.log(`  HIS chunk ${doneHis}/${hisChunks.length} (${ch.from}..${ch.to} -> ${rows.length} rows)`);
    });
    for (const rList of hisResults) {
      for (const r of (rList || [])) allHis.push(r);
    }
    await fsp.writeFile(cacheHisPath, JSON.stringify(allHis));

    // Use 10-day chunks sequentially (concurrency=1) so IIS never overflows buffer or hits ASP locking
    const pacsChunks = buildDateChunks(FROM_DATE, TO_DATE, 10);
    console.log(`[Phase 1B] Fetching ${pacsChunks.length} PACS 10-day chunks (sequential, IIS-safe)...`);
    const seenUids = new Set();
    for (let idx = 0; idx < pacsChunks.length; idx++) {
      const ch = pacsChunks[idx];
      const t0 = Date.now();
      const list = await fetchPacsChunkRecursive(ch.from, ch.to);
      let added = 0;
      for (const s of (list || [])) {
        if (!s || !s.studyUid || seenUids.has(s.studyUid)) continue;
        seenUids.add(s.studyUid);
        allPacs.push(s);
        added++;
      }
      console.log(`  PACS chunk ${idx + 1}/${pacsChunks.length} (${ch.from}..${ch.to} -> ${list.length} studies, +${added} unique, ${Date.now() - t0}ms)`);
    }
    await fsp.writeFile(cachePacsPath, JSON.stringify(allPacs));
  }

  console.log(`\n[Data Loaded] Total PACS Studies: ${allPacs.length.toLocaleString()} | Total HIS Radiology Rows: ${allHis.length.toLocaleString()}`);

  // Index 1-year HIS by REG NO AND build date-mod index for intruding patient matching
  const hisByRegNo = new Map();
  const hisRealByDay = new Map();
  for (const r of allHis) {
    const regNo = String(r['REG NO'] || '').trim();
    const rawName = String(r['PATIENT NAME'] || '').replace(/\s*,\s*$/, '').replace(/\s+/g, ' ').trim();
    const pt = String(r['PATIENT TYPE'] || '').trim();
    const reqDateRaw = String(r['REQUEST DATE'] || '').trim();
    const isoDate = toIsoYmd(reqDateRaw);
    const rec = {
      regNo,
      name: rawName,
      patientType: pt || 'Unknown',
      isFake: isZPatientType(pt),
      gender: String(r['GENDER'] || '').trim(),
      age: String(r['AGE'] || '').trim(),
      mobile: String(r['MOBILE'] || '').replace(/[^0-9]/g, ''),
      isoDate,
      reqDateRaw,
      proc: String(r['PROCEDURE'] || '').trim(),
      procGroup: String(r['PROCEDURE GROUP'] || '').trim()
    };
    if (regNo) {
      if (!hisByRegNo.has(regNo)) hisByRegNo.set(regNo, []);
      hisByRegNo.get(regNo).push(rec);
    }
    if (isoDate) {
      if (!hisRealByDay.has(isoDate)) hisRealByDay.set(isoDate, []);
      hisRealByDay.get(isoDate).push(rec);
    }
  }

  // Group all PACS studies by patientId folder
  const pacsByPid = new Map();
  for (const s of allPacs) {
    const pid = String(s.patientId || '').trim();
    if (!pacsByPid.has(pid)) pacsByPid.set(pid, []);
    pacsByPid.get(pid).push(s);
  }
  for (const list of pacsByPid.values()) {
    list.sort((a, b) => `${a.studyDate || ''} ${a.studyTime || ''}`.localeCompare(`${b.studyDate || ''} ${b.studyTime || ''}`));
  }

  console.log(`[Indexing] Unique PACS PatientIDs (folders): ${pacsByPid.size.toLocaleString()} | Unique HIS Radiology RegNos: ${hisByRegNo.size.toLocaleString()}`);

  // Phase 2A: First-pass scan of ALL folders for:
  //   (1) Intra-PACS distinct people under same patientId
  //   (2) Name mismatch against 1-year HIS RadTestResultHistoryQB
  //   (3) Dummy/generic patientId
  const suspectPids = new Set();
  for (const [pid, studies] of pacsByPid.entries()) {
    if (isDummyOrGenericPid(pid)) {
      suspectPids.add(pid);
      continue;
    }

    // Check internal clusters of distinct names inside PACS studies for this pid
    const representatives = [];
    let multiPerson = false;
    for (const s of studies) {
      const nm = s.patientName || '';
      if (!compactAlpha(nm)) continue;
      if (!representatives.some(rep => isSamePerson(rep, nm))) {
        representatives.push(nm);
        if (representatives.length > 1) {
          multiPerson = true;
          break;
        }
      }
    }
    if (multiPerson) {
      suspectPids.add(pid);
      continue;
    }

    // Check against 1-year HIS RadTestResultHistoryQB owners
    const hisRecs = hisByRegNo.get(pid) || [];
    if (hisRecs.length > 0) {
      const hasMismatch = studies.some(s => {
        if (!compactAlpha(s.patientName)) return false;
        return !hisRecs.some(h => isSamePerson(h.name, s.patientName));
      });
      if (hasMismatch) {
        suspectPids.add(pid);
      }
    }
  }

  console.log(`[Phase 2] Flagged suspect folders to verify with HIS Master Registry: ${suspectPids.size}`);

  // Phase 2B: Query HIS FrontOffice Master (Fo_Rpt_OPPatdetailsprint_QB + Fo_Patient_Detail_15SE)
  // for every suspect numeric pid so we have authoritative REAL vs ZPATIENT owner info!
  const masterCachePath = path.join(OUT_DIR, `cache_master_${FROM_DATE}_${TO_DATE}.json`);
  let masterOwnerMap = {};
  if (SKIP_FETCH_CACHE && fs.existsSync(masterCachePath)) {
    masterOwnerMap = JSON.parse(await fsp.readFile(masterCachePath, 'utf8'));
  } else {
    const pidsToQuery = [...suspectPids].filter(p => !isDummyOrGenericPid(p));
    let doneMaster = 0;
    await runWithConcurrency(pidsToQuery, 15, async (pid) => {
      masterOwnerMap[pid] = await lookupOpPatientMaster(pid);
      doneMaster++;
      if (doneMaster % 100 === 0 || doneMaster === pidsToQuery.length) {
        console.log(`  HIS Master lookup ${doneMaster}/${pidsToQuery.length}`);
      }
    });
    await fsp.writeFile(masterCachePath, JSON.stringify(masterOwnerMap));
  }

  // Helper: Find if an intruding patient name has their own HIS Radiology record around studyDate (±2 days)
  function findIntruderOwnHisRecord(intruderName, studyDate, excludedPid) {
    if (!compactAlpha(intruderName) || !studyDate) return null;
    const dates = [studyDate, shiftYmd(studyDate, -1), shiftYmd(studyDate, 1), shiftYmd(studyDate, -2), shiftYmd(studyDate, 2)];
    for (const dt of dates) {
      const dayRows = hisRealByDay.get(dt) || [];
      for (const r of dayRows) {
        if (r.regNo === excludedPid) continue;
        if (isSamePerson(r.name, intruderName)) {
          return r;
        }
      }
    }
    return null;
  }

  // Phase 3: Reconcile and classify EVERY merged/mismatched study & folder
  const detailedEvents = [];
  const folderSummaries = [];

  for (const pid of suspectPids) {
    const studies = pacsByPid.get(pid) || [];
    if (studies.length === 0) continue;

    const hisRadList = hisByRegNo.get(pid) || [];
    const masterInfo = masterOwnerMap[pid] || null;
    const isDummyPid = isDummyOrGenericPid(pid);

    // Determine Authoritative Existing Folder Owner
    let ownerName = '';
    let ownerType = 'UNKNOWN'; // 'General' / 'Corporate' / 'ZPATIENT' / 'DUMMY_PID'
    let ownerRealFake = 'UNKNOWN'; // 'REAL' / 'FAKE_ZPATIENT' / 'DUMMY_PID' / 'UNKNOWN'
    let ownerMobile = '';
    let ownerSource = '';
    let ownerAnchorDate = studies[0]?.studyDate || '';

    if (isDummyPid) {
      ownerName = `(GENERIC / DUMMY ID: "${pid || 'BLANK'}")`;
      ownerType = 'DUMMY_PID';
      ownerRealFake = 'FAKE_DUMMY_ID';
      ownerSource = 'Invalid PACS ID';
    } else if (hisRadList.length > 0) {
      // Check if any HIS record is ZPATIENT vs Real
      const firstHis = hisRadList[0];
      const masterIsFake = masterInfo?.isFake || hisRadList.some(h => h.isFake);
      ownerName = masterInfo?.name || firstHis.name;
      ownerType = masterIsFake ? 'ZPATIENT' : (masterInfo?.patientType || firstHis.patientType || 'General');
      ownerRealFake = masterIsFake ? 'FAKE_ZPATIENT' : classifyFakeOrReal(ownerType, masterInfo || firstHis);
      ownerMobile = masterInfo?.mobile || firstHis.mobile || '';
      ownerSource = 'AOSTA HIS Radiology + FrontOffice';
      ownerAnchorDate = firstHis.isoDate || ownerAnchorDate;
    } else if (masterInfo && masterInfo.name) {
      ownerName = masterInfo.name;
      ownerType = masterInfo.patientType || 'HIS Registered';
      ownerRealFake = masterInfo.isFake ? 'FAKE_ZPATIENT' : classifyFakeOrReal(ownerType, masterInfo);
      ownerMobile = masterInfo.mobile || '';
      ownerSource = `AOSTA HIS (${masterInfo.source})`;
    } else {
      // No HIS record found at all: earliest PACS study defines original folder owner
      ownerName = studies[0].patientName || 'UNKNOWN';
      ownerType = 'PACS_ONLY_UNVERIFIED';
      ownerRealFake = 'UNKNOWN';
      ownerSource = 'Earliest PACS Study';
    }

    // Group distinct patients inside this PACS folder
    const folderIntruders = [];
    let hasStrangerMerge = false;
    let hasNewbornOnly = true;

    for (const s of studies) {
      const pName = String(s.patientName || '').trim();
      const matchesOwner = !isDummyPid && compactAlpha(pName) && compactAlpha(ownerName) && isSamePerson(pName, ownerName);
      if (matchesOwner) continue;

      // Check newborn-under-mother relation
      const isNewbornInMother = !isDummyPid && isNewbornMotherRelation(ownerName, pName);
      if (!isNewbornInMother) hasNewbornOnly = false;
      hasStrangerMerge = true;

      // Try to identify the saved/intruding patient's own HIS registration around that study date
      const ownHis = findIntruderOwnHisRecord(pName, s.studyDate, pid);
      let savedPatientRealFake = 'UNKNOWN';
      let savedPatientType = 'UNMATCHED_IN_HIS';
      let savedOwnUhid = '';
      if (ownHis) {
        savedOwnUhid = ownHis.regNo;
        savedPatientType = ownHis.patientType || 'General';
        savedPatientRealFake = ownHis.isFake ? 'FAKE_ZPATIENT' : 'REAL';
      } else if (/\[MHC\]|\(MHC\)|\bMHC\b/i.test(pName)) {
        savedPatientType = 'Corporate / MHC (PACS Name Tag)';
        savedPatientRealFake = 'REAL_LIKELY';
      }

      // Build clear cross-classification category
      let mergeCategory = '';
      if (isDummyPid) {
        mergeCategory = 'DUMMY_GENERIC_ID_POOL';
      } else if (isNewbornInMother) {
        mergeCategory = 'NEWBORN_IN_MOTHER_FOLDER';
      } else {
        const ownerBucket = ownerRealFake === 'REAL' ? 'REAL' : (ownerRealFake === 'FAKE_ZPATIENT' ? 'FAKE' : 'UNKNOWN');
        const savedBucket = (savedPatientRealFake === 'REAL' || savedPatientRealFake === 'REAL_LIKELY')
          ? 'REAL'
          : (savedPatientRealFake === 'FAKE_ZPATIENT' ? 'FAKE' : 'UNKNOWN');
        mergeCategory = `${savedBucket}_IN_${ownerBucket}`;
      }

      const ev = {
        mergeCategory,
        patientIdFolder: pid,
        folderOwnerName: ownerName,
        folderOwnerType: ownerType,
        folderOwnerRealFake: ownerRealFake,
        folderOwnerMobile: ownerMobile,
        folderOwnerFirstDate: ownerAnchorDate,
        folderOwnerSource: ownerSource,
        savedPatientName: pName,
        savedPatientSex: s.sex || '',
        savedPatientAge: s.age || '',
        savedPatientType,
        savedPatientRealFake,
        savedPatientTrueUhidInHis: savedOwnUhid,
        savedStudyDate: s.studyDate || '',
        savedStudyTime: (s.studyTime || '').slice(0, 8),
        modality: s.modality || '',
        studyDescription: s.study || '',
        pacsStatus: s.status || '',
        finalizedBy: s.finalizedBy || '',
        studyUid: s.studyUid || '',
        nameSimilarityPct: Math.round(nameSimilarity(ownerName, pName) * 100),
        totalStudiesInFolder: studies.length
      };
      detailedEvents.push(ev);
      folderIntruders.push(ev);
    }

    if (hasStrangerMerge) {
      const ownerStudiesCount = studies.length - folderIntruders.length;
      const cats = [...new Set(folderIntruders.map(e => e.mergeCategory))];
      folderSummaries.push({
        patientIdFolder: pid,
        primaryCategory: cats.includes('REAL_IN_REAL') ? 'REAL_IN_REAL'
          : cats.includes('REAL_IN_FAKE') ? 'REAL_IN_FAKE'
          : cats.includes('FAKE_IN_REAL') ? 'FAKE_IN_REAL'
          : hasNewbornOnly ? 'NEWBORN_IN_MOTHER_FOLDER'
          : cats[0],
        allCategories: cats.join(' | '),
        folderOwnerName: ownerName,
        folderOwnerRealFake: ownerRealFake,
        folderOwnerType: ownerType,
        folderOwnerFirstDate: ownerAnchorDate,
        totalStudiesInFolder: studies.length,
        ownerStudiesCount,
        mergedWrongStudiesCount: folderIntruders.length,
        mergedPatientNames: [...new Set(folderIntruders.map(e => `${e.savedPatientName} [${e.savedStudyDate} ${e.modality}${e.savedPatientTrueUhidInHis ? ' -> TrueUHID:' + e.savedPatientTrueUhidInHis + ' ' + e.savedPatientRealFake : ''}]`))].join(' ; ')
      });
    }
  }

  // Sort detailed events newest first, critical REAL_IN_* first
  const priority = {
    REAL_IN_REAL: 1,
    REAL_IN_FAKE: 2,
    FAKE_IN_REAL: 3,
    UNKNOWN_IN_REAL: 4,
    REAL_IN_UNKNOWN: 5,
    FAKE_IN_FAKE: 6,
    UNKNOWN_IN_FAKE: 7,
    UNKNOWN_IN_UNKNOWN: 8,
    DUMMY_GENERIC_ID_POOL: 9,
    NEWBORN_IN_MOTHER_FOLDER: 10
  };
  detailedEvents.sort((a, b) => (priority[a.mergeCategory] || 99) - (priority[b.mergeCategory] || 99) || b.savedStudyDate.localeCompare(a.savedStudyDate));
  folderSummaries.sort((a, b) => (priority[a.primaryCategory] || 99) - (priority[b.primaryCategory] || 99) || b.mergedWrongStudiesCount - a.mergedWrongStudiesCount);

  // Compute complete matrix summary
  const byCategory = {};
  const byMonth = {};
  const byModality = {};
  for (const e of detailedEvents) {
    byCategory[e.mergeCategory] = (byCategory[e.mergeCategory] || 0) + 1;
    const m = (e.savedStudyDate || '').slice(0, 7) || 'UNKNOWN';
    if (!byMonth[m]) byMonth[m] = { total: 0, REAL_IN_REAL: 0, REAL_IN_FAKE: 0, FAKE_IN_REAL: 0, FAKE_IN_FAKE: 0, UNKNOWN_MIXED: 0, DUMMY_GENERIC_ID_POOL: 0, NEWBORN_IN_MOTHER_FOLDER: 0 };
    byMonth[m].total++;
    if (byMonth[m][e.mergeCategory] !== undefined) byMonth[m][e.mergeCategory]++;
    else byMonth[m].UNKNOWN_MIXED++;

    const mod = e.modality || 'OTHER';
    byModality[mod] = (byModality[mod] || 0) + 1;
  }

  const folderByCat = {};
  for (const f of folderSummaries) {
    folderByCat[f.primaryCategory] = (folderByCat[f.primaryCategory] || 0) + 1;
  }

  const summary = {
    range: { from: FROM_DATE, to: TO_DATE },
    totalPacsStudiesAnalyzed: allPacs.length,
    totalUniquePacsFolders: pacsByPid.size,
    totalHisRadiologyRows: allHis.length,
    totalAffectedFolders: folderSummaries.length,
    totalMergedOrCrossSavedTests: detailedEvents.length,
    eventsByCategory: byCategory,
    foldersByPrimaryCategory: folderByCat,
    eventsByModality: byModality,
    eventsByMonth: Object.keys(byMonth).sort().reduce((acc, k) => { acc[k] = byMonth[k]; return acc; }, {}),
    generatedAt: new Date().toISOString()
  };

  // Write CSVs and JSON
  const detHeaders = [
    'MERGE CLASSIFICATION', 'FOLDER PATIENT ID', 'EXISTING FOLDER OWNER NAME', 'FOLDER OWNER TYPE',
    'FOLDER OWNER REAL/FAKE', 'FOLDER OWNER MOBILE', 'FOLDER FIRST DATE', 'OWNERSHIP SOURCE',
    'SAVED/MERGED PATIENT NAME', 'SAVED SEX', 'SAVED AGE', 'SAVED PATIENT TYPE',
    'SAVED PATIENT REAL/FAKE', 'SAVED PATIENT TRUE UHID IN HIS', 'STUDY DATE', 'STUDY TIME',
    'MODALITY', 'STUDY DESCRIPTION', 'PACS STATUS', 'FINALIZED BY', 'NAME SIMILARITY %',
    'TOTAL STUDIES IN FOLDER', 'STUDY UID'
  ];
  const detCsv = [
    detHeaders.join(','),
    ...detailedEvents.map(e => [
      e.mergeCategory, e.patientIdFolder, e.folderOwnerName, e.folderOwnerType,
      e.folderOwnerRealFake, e.folderOwnerMobile, e.folderOwnerFirstDate, e.folderOwnerSource,
      e.savedPatientName, e.savedPatientSex, e.savedPatientAge, e.savedPatientType,
      e.savedPatientRealFake, e.savedPatientTrueUhidInHis, e.savedStudyDate, e.savedStudyTime,
      e.modality, e.studyDescription, e.pacsStatus, e.finalizedBy, e.nameSimilarityPct,
      e.totalStudiesInFolder, e.studyUid
    ].map(csvEscape).join(','))
  ].join('\n');

  const foldHeaders = [
    'PRIMARY CLASSIFICATION', 'ALL CLASSIFICATIONS', 'FOLDER PATIENT ID',
    'EXISTING FOLDER OWNER NAME', 'OWNER REAL/FAKE', 'OWNER HIS TYPE', 'OWNER FIRST DATE',
    'TOTAL STUDIES IN FOLDER', 'OWNER STUDIES COUNT', 'OTHER PATIENTS SAVED COUNT',
    'MERGED PATIENT TESTS LIST'
  ];
  const foldCsv = [
    foldHeaders.join(','),
    ...folderSummaries.map(f => [
      f.primaryCategory, f.allCategories, f.patientIdFolder,
      f.folderOwnerName, f.folderOwnerRealFake, f.folderOwnerType, f.folderOwnerFirstDate,
      f.totalStudiesInFolder, f.ownerStudiesCount, f.mergedWrongStudiesCount,
      f.mergedPatientNames
    ].map(csvEscape).join(','))
  ].join('\n');

  const detPath = path.join(OUT_DIR, `merged_patient_tests_1yr_${FROM_DATE}_to_${TO_DATE}.csv`);
  const foldPath = path.join(OUT_DIR, `merged_patient_folders_1yr_${FROM_DATE}_to_${TO_DATE}.csv`);
  const sumPath = path.join(OUT_DIR, `merged_patient_folders_summary_1yr.json`);

  await Promise.all([
    fsp.writeFile(detPath, '\uFEFF' + detCsv, 'utf8'),
    fsp.writeFile(foldPath, '\uFEFF' + foldCsv, 'utf8'),
    fsp.writeFile(sumPath, JSON.stringify(summary, null, 2), 'utf8')
  ]);

  console.log(`\n========================================================================`);
  console.log(` AUDIT COMPLETE!`);
  console.log(`========================================================================`);
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nSaved:\n  - ${detPath}\n  - ${foldPath}\n  - ${sumPath}\n`);
}

main().catch(err => {
  console.error('[Audit Fatal Error]:', err);
  process.exit(1);
});

