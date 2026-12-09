#!/usr/bin/env node
/**
 * 2-Month PACS + AOSTA HIS Merged Patient Folder Forensic Audit (2026-10-08 to 2026-12-08)
 *
 * Uses the cached 1-year PACS (164k studies) + AOSTA HIS (158k radiology rows) baselines
 * PLUS live HIS Master checks (Fo_Rpt_OPPatdetailsprint_QB + Fo_Patient_Detail_15SE) for EVERY
 * active patientId folder in the last 2 months missing from HIS Radiology.
 *
 * Produces zero-ambiguity classification of:
 *   - REAL_IN_REAL      (Real patient saved in another Real patient's existing folder)
 *   - REAL_IN_FAKE      (Real patient saved in a Fake ZPATIENT folder)
 *   - FAKE_IN_REAL      (Fake ZPATIENT saved in a Real patient's existing folder)
 *   - FAKE_IN_FAKE      (Fake ZPATIENT saved in another Fake ZPATIENT's existing folder)
 *   - UNKNOWN_IN_REAL / REAL_IN_UNKNOWN / UNKNOWN_IN_FAKE / UNKNOWN_IN_UNKNOWN
 *   - DUMMY_GENERIC_ID_POOL (Generic/Dummy/Swapped IDs like 123, 00000, SARADHA)
 *   - NEWBORN_IN_MOTHER_FOLDER (Baby / NB / B/O under Mother's existing folder)
 *   - SPELLING_ALIAS_INFO (Saved separately: minor operator typos verified as same patient)
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const EMR_QB_URL = 'https://emr.mapims.edu.in/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1';
const EMR_FO_URL = 'https://emr.mapims.edu.in/BB15SE/FrontOfficeCS/FOWebService.asmx/GetJSONData';

const FROM_2M = '2026-10-08';
const TO_2M = '2026-12-08';
const OUT_DIR = '/app/storage/audit';
const PACS_CACHE = path.join(OUT_DIR, 'cache_pacs_2025-12-08_2026-12-08.json');
const HIS_CACHE = path.join(OUT_DIR, 'cache_his_2025-12-08_2026-12-08.json');
const MASTER_1YR_CACHE = path.join(OUT_DIR, 'cache_master_2025-12-08_2026-12-08.json');
const MASTER_2M_CACHE = path.join(OUT_DIR, 'cache_master_2m_missing_his.json');

function shiftYmd(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function toIsoYmd(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
  if (dmy) return `${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
  return s.slice(0, 10);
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

async function lookupHisMasterOwner(regNo) {
  const cleanId = String(regNo || '').replace(/'/g, '').trim();
  if (!cleanId) return null;

  const q = `Use kmch_frontoffice Exec Fo_Rpt_OPPatdetailsprint_QB @frmdate = '01/01/2018' , @todate = '12/08/2026' , @regno = '${cleanId}' , @patname = '' , @docid = '0' , @IncludingDirectIP = '1' , @Visittype = '0' , @PatType = '0' , @MatrixFormat = '0' , @ReferredSource = '0' , @Type = '0' , @ClassId = '0' , @CorporateId = '0' , @Corporate_type = '0' , @depid = '0' , @RefDocCity = '0' , @ReligionId = '0' , @RefDocDays = '0' , @RefDocId = '0' , @VisitCategory = '' `;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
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
        const hasRealPt = rows.some(r => {
          const pt = String(r['PATIENT TYPE'] || '').trim();
          return pt && !pt.toUpperCase().includes('ZPATIENT');
        });
        const mob = String(rows[0]['MOBILE'] || '').replace(/[^0-9]/g, '');
        const hasValidMob = mob.length >= 10 && !/^(\d)\1{9}$|^9000000000$|^1234567890$/.test(mob.slice(-10));
        // Only treat as FAKE_ZPATIENT if NO real OP visit type / verified mobile exists
        const ownerIsFake = hasZ && !hasRealPt && !hasValidMob;
        const rec = rows.find(r => !String(r['PATIENT TYPE'] || '').toUpperCase().includes('ZPATIENT')) || rows[0];
        return {
          source: 'OP_QB',
          name: String(rec['NAME'] || '').trim(),
          patientType: ownerIsFake ? 'ZPATIENT' : String(rec['PATIENT TYPE'] || 'General').trim(),
          isFake: ownerIsFake,
          gender: String(rec['GENDER'] || '').trim(),
          age: String(rec['AGE'] || '').trim(),
          mobile: mob,
          hasValidMobile: hasValidMob
        };
      }
    }
  } catch (_) { }

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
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
        const hasValidMobile = mob.length >= 10 && !/^(\d)\1{9}$|^9000000000$|^1234567890$/.test(mob.slice(-10));
        return {
          source: 'FO_MASTER',
          name: String(rec.cPat_Name || '').trim(),
          patientType: hasValidMobile ? 'General (Master Verified Mobile)' : 'HIS Master (No Mobile)',
          isFake: false,
          hasValidMobile,
          gender: String(rec.Gender || rec.cSex || '').trim(),
          age: String(rec.AgeGender || '').trim(),
          mobile: mob
        };
      }
    }
  } catch (_) { }

  return null;
}

// ---------- Indian-Phonetic Name Comparison (fixes B/O, initials, SRI DEVI, PEDIREDLA) ----------
function stripClinicalTags(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/\[MHC\]|\(MHC\)|\bMHC\b|\[MONTH\]|\(MONTH\)/gi, ' ')
    .replace(/\b\d+\s*(?:Y|YR|YRS|YEARS?|M|MON|MONTHS?|D|DAYS?)?\s*[\/\-]\s*[MF]\b/gi, ' ')
    .replace(/\bNB\s*[\/\-]\s*[MF]\b/gi, ' ')
    .replace(/\b\d+\s*(?:YRS?|YEARS?|MONTHS?|DAYS?)\b/gi, ' ')
    .replace(/\b\d+\b/g, ' ')
    .replace(/\b(M\/O|B\/O|B\.O|S\/O|W\/O|D\/O|C\/O|MR|MRS|MS|MISS|DR|SMT)\b\.?/g, ' ')
    .replace(/[^A-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripNoise(raw) {
  const withoutHonorifics = stripClinicalTags(raw)
    .replace(/\b(MASTER|THIRU|BABY\s+OF|BABY|NEW\s*BORN|N\/B|[BMSWDC]\s+O)\b/g, ' ')
    .replace(/\b[A-Z]\b/g, ' ') // strip 1-letter initials like M.A. or .J
    .replace(/\s+/g, ' ')
    .trim();
  return withoutHonorifics || stripClinicalTags(raw);
}

function compactAlpha(raw) {
  return stripNoise(raw).replace(/[^A-Z]/g, '');
}

/**
 * Normalize Indian transliteration equivalents for fair spelling tolerance:
 *   V/W -> V, PH/F -> F, CK/C/Q/K -> K, Z/ZH -> Z, H silent in consonants, OO->U, EE->I, Y->I.
 */
function phoneticKey(raw) {
  const s = compactAlpha(raw);
  if (!s) return '';
  return s
    .replace(/PH/g, 'F')
    .replace(/CK/g, 'K')
    .replace(/Z[H]?/g, 'S')
    .replace(/[CQ]/g, 'K')
    .replace(/W/g, 'V')
    .replace(/([TDGBKCS])H/g, '$1')
    .replace(/H/g, '')
    .replace(/EE/g, 'I')
    .replace(/OO/g, 'U')
    .replace(/Y/g, 'I')
    .replace(/[AEIOU]+/g, 'A')
    .replace(/(.)\1+/g, '$1');
}

function consonantKey(raw) {
  return phoneticKey(raw).replace(/[AEIOU]/g, '').replace(/(.)\1+/g, '$1');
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

function nameSimilarity(rawA, rawB) {
  const cleanRawA = String(rawA || '').trim().toUpperCase();
  const cleanRawB = String(rawB || '').trim().toUpperCase();
  if (cleanRawA && cleanRawB && cleanRawA === cleanRawB) return 1;

  const ca = compactAlpha(rawA);
  const cb = compactAlpha(rawB);
  if (!ca || !cb) return 0;
  if (ca === cb) return 1;
  if (Math.min(ca.length, cb.length) >= 4 && (ca.includes(cb) || cb.includes(ca))) return 0.96;

  const pa = phoneticKey(rawA);
  const pb = phoneticKey(rawB);
  if (pa === pb) return 0.96;
  if (Math.min(pa.length, pb.length) >= 4 && (pa.includes(pb) || pb.includes(pa))) return 0.92;

  const rComp = levRatio(ca, cb);
  const rPhon = levRatio(pa, pb);
  const ka = consonantKey(rawA);
  const kb = consonantKey(rawB);
  const rCons = (ka.length >= 2 && kb.length >= 2) ? levRatio(ka, kb) : rPhon;

  // Compare first primary name tokens (>=5 chars) to catch truncated multi-word names like "Pediredla Lakshmi" vs "Pediredia"
  const tA = stripNoise(rawA).split(' ').filter(t => t.length >= 5);
  const tB = stripNoise(rawB).split(' ').filter(t => t.length >= 5);
  let firstTokSim = 0;
  if (tA.length > 0 && tB.length > 0) {
    firstTokSim = Math.max(
      levRatio(tA[0], tB[0]),
      levRatio(phoneticKey(tA[0]), phoneticKey(tB[0]))
    );
  }

  return Math.max(rComp, rPhon, rCons * 0.9, firstTokSim * 0.95);
}

function parseAgeYears(ageStr, fallbackName = '') {
  const combined = `${ageStr || ''} ${fallbackName || ''}`;
  const m = combined.match(/\b(\d{1,3})\s*(Y|YR|YRS|YEARS?|M|MON|MONTHS?|D|DAYS?)\b/i)
    || combined.match(/\b(\d{1,3})\s*[\/\-]\s*[MF]\b/i);
  if (!m) return null;
  const val = parseFloat(m[1]);
  const unit = (m[2] || 'Y').toUpperCase();
  if (unit.startsWith('D')) return val / 365;
  if (unit.startsWith('M')) return val / 12;
  return val;
}

function digitHammingDistance(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return 99;
  let d = 0;
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) d++;
  return d;
}

function isSamePersonForFolder(nameA, nameB) {
  return nameSimilarity(nameA, nameB) >= 0.68;
}

function isNewbornMotherRelation(nameA, nameB) {
  const aUp = String(nameA || '').toUpperCase();
  const bUp = String(nameB || '').toUpperCase();
  const nbRx = /\b(B\/O|B\.O|BABY\s+OF|BABY|NEW\s*BORN|N\/B|NB\/[MF]?)\b/;
  const aIsBaby = nbRx.test(aUp);
  const bIsBaby = nbRx.test(bUp);
  if (aIsBaby === bIsBaby) return false;
  return nameSimilarity(aUp, bUp) >= 0.68;
}

function isDummyOrGenericPid(pid) {
  const s = String(pid || '').trim();
  if (!s) return true;
  if (/^(0+|1+|12+|123+|1234+|12345+|9+|TEST.*|DEMO.*|DUMMY.*|TEMP.*|NA|NONE|UNKNOWN)$/i.test(s)) return true;
  if (!/\d/.test(s)) return true;
  if (s.length <= 3) return true;
  return false;
}

function normalizeSex(s) {
  const u = String(s || '').trim().toUpperCase();
  if (u === 'MALE' || u === 'M') return 'M';
  if (u === 'FEMALE' || u === 'F') return 'F';
  return '';
}

function isZPatientType(pt) {
  return String(pt || '').toUpperCase().includes('ZPATIENT');
}

function classifyRealOrFake(patientType, extra = {}) {
  const pt = String(patientType || '').trim();
  if (isZPatientType(pt)) return 'FAKE_ZPATIENT';
  if (extra.hasValidMobile) return 'REAL';
  if (/GENERAL|CORPORATE|SPECIAL|STAFF|MHC|INSURANCE|CREDIT|FREE/i.test(pt)) return 'REAL';
  if (pt && !/UNKNOWN|NO MOBILE|UNVERIFIED/i.test(pt)) return 'REAL';
  return 'UNKNOWN';
}

function csvEscape(v) {
  const s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
  return `"${s.replace(/"/g, '""')}"`;
}

async function main() {
  console.log(`\n========================================================================`);
  console.log(` 2-MONTH PACS + AOSTA HIS MERGED PATIENT FOLDER AUDIT (${FROM_2M} to ${TO_2M})`);
  console.log(`========================================================================\n`);

  const allPacs = JSON.parse(await fsp.readFile(PACS_CACHE, 'utf8'));
  const allHis = JSON.parse(await fsp.readFile(HIS_CACHE, 'utf8'));
  const existingMaster = fs.existsSync(MASTER_1YR_CACHE)
    ? JSON.parse(await fsp.readFile(MASTER_1YR_CACHE, 'utf8'))
    : {};

  // Index 1-year HIS by REG NO & by date
  const hisByRegNo = new Map();
  const hisByDay = new Map();
  for (const r of allHis) {
    const regNo = String(r['REG NO'] || '').trim();
    const rawName = String(r['PATIENT NAME'] || '').replace(/\s*,\s*$/, '').replace(/\s+/g, ' ').trim();
    const pt = String(r['PATIENT TYPE'] || '').trim();
    const reqDateRaw = String(r['REQUEST DATE'] || '').trim();
    const isoDate = toIsoYmd(reqDateRaw);
    const mob = String(r['MOBILE'] || '').replace(/[^0-9]/g, '');
    const rec = {
      regNo,
      name: rawName,
      patientType: pt || 'Unknown',
      isFake: isZPatientType(pt),
      sex: normalizeSex(r['GENDER']),
      age: String(r['AGE'] || '').trim(),
      mobile: mob,
      hasValidMobile: mob.length >= 10 && !/^(\d)\1{9}$|^9000000000$|^1234567890$/.test(mob.slice(-10)),
      isoDate,
      proc: String(r['PROCEDURE'] || '').trim(),
      procGroup: String(r['PROCEDURE GROUP'] || '').trim().toUpperCase()
    };
    if (regNo) {
      if (!hisByRegNo.has(regNo)) hisByRegNo.set(regNo, []);
      hisByRegNo.get(regNo).push(rec);
    }
    if (isoDate) {
      if (!hisByDay.has(isoDate)) hisByDay.set(isoDate, []);
      hisByDay.get(isoDate).push(rec);
    }
  }

  // Group ALL 1-year PACS studies by patientId so we know earliest folder history too!
  const pacsByPid = new Map();
  for (const s of allPacs) {
    const pid = String(s.patientId || '').trim();
    if (!pacsByPid.has(pid)) pacsByPid.set(pid, []);
    pacsByPid.get(pid).push(s);
  }
  for (const list of pacsByPid.values()) {
    list.sort((a, b) => `${a.studyDate || ''} ${a.studyTime || ''}`.localeCompare(`${b.studyDate || ''} ${b.studyTime || ''}`));
  }

  // Active folders in the LAST 2 MONTHS (2026-10-08 .. 2026-12-08)
  const studies2M = allPacs.filter(s => s.studyDate >= FROM_2M && s.studyDate <= TO_2M);
  const pids2M = new Set(studies2M.map(s => String(s.patientId || '').trim()));

  // Fetch HIS Master for ALL numeric PIDs active in last 2 months that were absent from 1yr RadTestResultHistoryQB (AND not in existingMaster)
  let missingMasterMap = fs.existsSync(MASTER_2M_CACHE)
    ? JSON.parse(await fsp.readFile(MASTER_2M_CACHE, 'utf8'))
    : {};

  const needLookup = [...pids2M].filter(pid => {
    if (isDummyOrGenericPid(pid)) return false;
    if (!hisByRegNo.has(pid) && existingMaster[pid] === undefined && missingMasterMap[pid] === undefined) return true;
    const m = missingMasterMap[pid] || existingMaster[pid];
    if (m && m.source === 'FO_MASTER' && !m.hasValidMobile) {
      const fStudies = pacsByPid.get(pid) || [];
      if (fStudies.some(s => compactAlpha(s.patientName) && !isSamePersonForFolder(m.name, s.patientName))) {
        return true;
      }
    }
    return false;
  });

  if (needLookup.length > 0) {
    console.log(`[HIS Master] Querying ${needLookup.length} active 2-month UHIDs absent from 1yr RadTestHistoryQB...`);
    let done = 0;
    await runWithConcurrency(needLookup, 15, async (pid) => {
      missingMasterMap[pid] = await lookupHisMasterOwner(pid);
      done++;
      if (done % 200 === 0 || done === needLookup.length) {
        console.log(`  Master lookup ${done}/${needLookup.length}`);
      }
    });
    await fsp.writeFile(MASTER_2M_CACHE, JSON.stringify(missingMasterMap));
  }

  const masterAll = { ...existingMaster, ...missingMasterMap };

  // Also fetch master for any 2-month folder whose hisByRegNo exists OR has mismatch where existingMaster wasn't queried yet
  const extraMasterNeeded = [];
  for (const pid of pids2M) {
    if (isDummyOrGenericPid(pid) || masterAll[pid] !== undefined) continue;
    const hisRecs = hisByRegNo.get(pid) || [];
    const folderStudies = pacsByPid.get(pid) || [];
    const hasMismatch = folderStudies.some(s => compactAlpha(s.patientName) && hisRecs.length > 0 && !hisRecs.some(h => isSamePersonForFolder(h.name, s.patientName)));
    if (hasMismatch) extraMasterNeeded.push(pid);
  }
  if (extraMasterNeeded.length > 0) {
    console.log(`[HIS Master Extra] Verifying ${extraMasterNeeded.length} colliding folders...`);
    await runWithConcurrency(extraMasterNeeded, 15, async (pid) => {
      masterAll[pid] = await lookupHisMasterOwner(pid);
    });
  }

  // Strict intruder UHID resolver: avoids common-name cross-matches & dummy text ("TEST")
  function findIntruderOwnHisRecord(intruderName, studyDate, studyModality, studySex, studyAge, excludedPid) {
    const cleanWord = compactAlpha(intruderName);
    if (!cleanWord || cleanWord.length < 3) return { status: 'UNMATCHED' };
    if (['TEST', 'DEMO', 'SAMPLE', 'PATIENT', 'UNKNOWN', 'SELF', 'CHECK', 'NONAME'].includes(cleanWord)) {
      return { status: 'DUMMY_NAME' };
    }

    const mod = String(studyModality || '').trim().toUpperCase();
    const sSex = normalizeSex(studySex);
    const sAge = parseAgeYears(studyAge, intruderName);
    const dates = [studyDate, shiftYmd(studyDate, -1), shiftYmd(studyDate, 1), shiftYmd(studyDate, -2), shiftYmd(studyDate, 2)];

    const candidates = [];
    for (const dt of dates) {
      for (const r of (hisByDay.get(dt) || [])) {
        if (r.regNo === excludedPid) continue;
        const sim = nameSimilarity(r.name, intruderName);
        if (sim < 0.78) continue;
        if (sSex && r.sex && sSex !== r.sex) continue;

        let score = sim * 100;
        if (dt === studyDate) score += 20;
        if (mod && r.procGroup === mod) score += 15;
        const rAge = parseAgeYears(r.age);
        if (sAge !== null && rAge !== null) {
          if (Math.abs(sAge - rAge) <= 2) score += 25;
          else if (Math.abs(sAge - rAge) > 10) score -= 35;
        }
        // Mistyped UHID signal (small numeric delta or 1-2 digit swap)
        const pidNum = Number(excludedPid);
        const rNum = Number(r.regNo);
        if (pidNum && rNum && (Math.abs(pidNum - rNum) <= 500 || digitHammingDistance(excludedPid, r.regNo) <= 2)) {
          score += 40;
        }
        candidates.push({ r, score, sim });
      }
    }

    if (candidates.length === 0) return { status: 'UNMATCHED' };
    candidates.sort((a, b) => b.score - a.score);

    const best = candidates[0];
    // Check if multiple distinct RegNos at nearly same score conflict on REAL vs ZPATIENT
    const topTier = candidates.filter(c => c.score >= best.score - 10);
    const distinctRegs = new Map();
    for (const c of topTier) distinctRegs.set(c.r.regNo, c.r);

    if (distinctRegs.size > 1) {
      const hasReal = [...distinctRegs.values()].some(v => !v.isFake);
      const hasFake = [...distinctRegs.values()].some(v => v.isFake);
      if (hasReal && hasFake) {
        return {
          status: 'AMBIGUOUS',
          ambiguousRegs: [...distinctRegs.values()].map(v => `${v.regNo}(${v.name}:${v.patientType})`).slice(0, 3).join(' | ')
        };
      }
    }

    return { status: 'MATCHED', rec: best.r, sim: best.sim };
  }

  const detailedEvents = [];
  const folderSummaries = [];
  const minorAliasEvents = [];

  for (const pid of pids2M) {
    const folderStudies = pacsByPid.get(pid) || [];
    const folderStudies2M = folderStudies.filter(s => s.studyDate >= FROM_2M && s.studyDate <= TO_2M);
    if (folderStudies2M.length === 0) continue;

    const isDummyPid = isDummyOrGenericPid(pid);
    const hisRadList = hisByRegNo.get(pid) || [];
    const masterInfo = masterAll[pid] || null;

    let ownerName = '';
    let ownerType = 'UNKNOWN';
    let ownerRealFake = 'UNKNOWN';
    let ownerMobile = '';
    let ownerSource = '';
    let ownerAnchorDate = folderStudies[0]?.studyDate || '';

    const hasAnyRealEvidence = hisRadList.some(h => !h.isFake) || Boolean(masterInfo?.hasValidMobile);
    const masterIsFake = !hasAnyRealEvidence && (Boolean(masterInfo?.isFake) || (hisRadList.length > 0 && hisRadList.every(h => h.isFake)));
    if (isDummyPid) {
      ownerName = `(GENERIC / DUMMY ID: "${pid || 'BLANK'}")`;
      ownerType = 'DUMMY_PID';
      ownerRealFake = 'FAKE_DUMMY_ID';
      ownerSource = 'Invalid PACS ID';
    } else if (hisRadList.length > 0) {
      const firstHis = hisRadList.find(h => !h.isFake) || hisRadList[0];
      ownerName = masterInfo?.name || firstHis.name;
      ownerType = masterIsFake ? 'ZPATIENT' : (masterInfo?.patientType || firstHis.patientType || 'General');
      ownerRealFake = masterIsFake ? 'FAKE_ZPATIENT' : classifyRealOrFake(ownerType, masterInfo || firstHis);
      ownerMobile = masterInfo?.mobile || firstHis.mobile || '';
      ownerSource = 'AOSTA HIS (1yr Radiology + Master)';
      ownerAnchorDate = firstHis.isoDate || ownerAnchorDate;
    } else if (masterInfo && masterInfo.name) {
      ownerName = masterInfo.name;
      ownerType = masterInfo.patientType || 'HIS Registered';
      ownerRealFake = masterInfo.isFake ? 'FAKE_ZPATIENT' : classifyRealOrFake(ownerType, masterInfo);
      ownerMobile = masterInfo.mobile || '';
      ownerSource = `AOSTA HIS (${masterInfo.source})`;
    } else {
      ownerName = folderStudies[0].patientName || 'UNKNOWN';
      ownerType = 'PACS_ONLY_UNVERIFIED';
      ownerRealFake = 'UNKNOWN';
      ownerSource = 'Earliest PACS Study';
    }

    const folderIntruders = [];
    for (const s of folderStudies2M) {
      const pName = String(s.patientName || '').trim();
      const rawSim = Math.round(nameSimilarity(ownerName, pName) * 100);

      if (!isDummyPid && (String(ownerName || '').trim().toUpperCase() === pName.toUpperCase() || (compactAlpha(pName) && compactAlpha(ownerName) && isSamePersonForFolder(ownerName, pName)))) {
        // Log spelling variations separately ONLY if not an exact compact match (never pollute merge report!)
        if (compactAlpha(ownerName) !== compactAlpha(pName)) {
          minorAliasEvents.push({ pid, ownerName, pacsName: pName, sim: rawSim, date: s.studyDate, mod: s.modality });
        }
        continue;
      }

      const isNewbornInMother = !isDummyPid && isNewbornMotherRelation(ownerName, pName);
      const matchRes = findIntruderOwnHisRecord(pName, s.studyDate, s.modality, s.sex, s.age, pid);

      let savedPatientRealFake = 'UNKNOWN';
      let savedPatientType = 'UNMATCHED_IN_HIS';
      let savedOwnUhid = '';
      if (matchRes.status === 'MATCHED') {
        savedOwnUhid = matchRes.rec.regNo;
        savedPatientType = matchRes.rec.patientType || 'General';
        savedPatientRealFake = matchRes.rec.isFake ? 'FAKE_ZPATIENT' : 'REAL';
      } else if (matchRes.status === 'AMBIGUOUS') {
        savedPatientType = `AMBIGUOUS (${matchRes.ambiguousRegs})`;
        savedPatientRealFake = 'AMBIGUOUS';
      } else if (matchRes.status === 'DUMMY_NAME') {
        savedPatientType = 'DUMMY_TEXT_NAME';
        savedPatientRealFake = 'FAKE_DUMMY';
      } else if (/\[MHC\]|\(MHC\)|\bMHC\b/i.test(pName)) {
        savedPatientType = 'Corporate / MHC (PACS Tag)';
        savedPatientRealFake = 'REAL';
      }

      let mergeCategory = '';
      if (isDummyPid) {
        mergeCategory = 'DUMMY_GENERIC_ID_POOL';
      } else if (isNewbornInMother) {
        mergeCategory = 'NEWBORN_IN_MOTHER_FOLDER';
      } else {
        const ownerBucket = ownerRealFake === 'REAL' ? 'REAL' : (ownerRealFake === 'FAKE_ZPATIENT' ? 'FAKE' : 'UNKNOWN');
        const savedBucket = savedPatientRealFake === 'REAL'
          ? 'REAL'
          : (savedPatientRealFake.startsWith('FAKE') ? 'FAKE' : 'UNKNOWN');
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
        nameSimilarityPct: rawSim,
        totalStudiesInFolder1Yr: folderStudies.length,
        studyUid: s.studyUid || ''
      };
      detailedEvents.push(ev);
      folderIntruders.push(ev);
    }

    if (folderIntruders.length > 0) {
      const cats = [...new Set(folderIntruders.map(e => e.mergeCategory))];
      const priority = { REAL_IN_REAL: 1, REAL_IN_FAKE: 2, FAKE_IN_REAL: 3, UNKNOWN_IN_REAL: 4, REAL_IN_UNKNOWN: 5, FAKE_IN_FAKE: 6, UNKNOWN_IN_FAKE: 7, UNKNOWN_IN_UNKNOWN: 8, DUMMY_GENERIC_ID_POOL: 9, NEWBORN_IN_MOTHER_FOLDER: 10 };
      cats.sort((a, b) => (priority[a] || 99) - (priority[b] || 99));

      folderSummaries.push({
        patientIdFolder: pid,
        primaryCategory: cats[0],
        allCategories: cats.join(' | '),
        folderOwnerName: ownerName,
        folderOwnerRealFake: ownerRealFake,
        folderOwnerType: ownerType,
        folderOwnerFirstDate: ownerAnchorDate,
        totalStudiesInFolder1Yr: folderStudies.length,
        studiesInFolder2M: folderStudies2M.length,
        wrongTestsSaved2M: folderIntruders.length,
        mergedPatientDetails: [...new Set(folderIntruders.map(e =>
          `${e.savedPatientName} [${e.savedStudyDate} ${e.modality} ${e.studyDescription || ''} | ${e.savedPatientRealFake}${e.savedPatientTrueUhidInHis ? ' UHID:' + e.savedPatientTrueUhidInHis : ''}]`
        ))].join(' ; ')
      });
    }
  }

  const priority = { REAL_IN_REAL: 1, REAL_IN_FAKE: 2, FAKE_IN_REAL: 3, UNKNOWN_IN_REAL: 4, REAL_IN_UNKNOWN: 5, FAKE_IN_FAKE: 6, UNKNOWN_IN_FAKE: 7, UNKNOWN_IN_UNKNOWN: 8, DUMMY_GENERIC_ID_POOL: 9, NEWBORN_IN_MOTHER_FOLDER: 10 };
  detailedEvents.sort((a, b) => (priority[a.mergeCategory] || 99) - (priority[b.mergeCategory] || 99) || b.savedStudyDate.localeCompare(a.savedStudyDate));
  folderSummaries.sort((a, b) => (priority[a.primaryCategory] || 99) - (priority[b.primaryCategory] || 99) || b.wrongTestsSaved2M - a.wrongTestsSaved2M);

  const byCat = {};
  const byMod = {};
  for (const e of detailedEvents) {
    byCat[e.mergeCategory] = (byCat[e.mergeCategory] || 0) + 1;
    const m = e.modality || 'OTHER';
    byMod[m] = (byMod[m] || 0) + 1;
  }
  const folderByCat = {};
  for (const f of folderSummaries) {
    folderByCat[f.primaryCategory] = (folderByCat[f.primaryCategory] || 0) + 1;
  }

  const summary = {
    range: { from: FROM_2M, to: TO_2M },
    totalPacsStudiesIn2Months: studies2M.length,
    totalActivePatientFoldersIn2Months: pids2M.size,
    minorSpellingVariationsExcluded: minorAliasEvents.length,
    totalAffectedFolders: folderSummaries.length,
    totalMergedOrCrossSavedTests: detailedEvents.length,
    eventsByCategory: byCat,
    foldersByPrimaryCategory: folderByCat,
    eventsByModality: byMod,
    generatedAt: new Date().toISOString()
  };

  const detHeaders = [
    'MERGE CLASSIFICATION', 'FOLDER PATIENT ID', 'EXISTING FOLDER OWNER NAME', 'FOLDER OWNER TYPE',
    'FOLDER OWNER REAL/FAKE', 'FOLDER OWNER MOBILE', 'FOLDER FIRST DATE', 'OWNERSHIP SOURCE',
    'SAVED/MERGED PATIENT NAME', 'SAVED SEX', 'SAVED AGE', 'SAVED PATIENT TYPE',
    'SAVED PATIENT REAL/FAKE', 'SAVED PATIENT TRUE UHID IN HIS', 'STUDY DATE', 'STUDY TIME',
    'MODALITY', 'STUDY DESCRIPTION', 'PACS STATUS', 'FINALIZED BY', 'NAME SIMILARITY %',
    'TOTAL STUDIES IN FOLDER (1YR)', 'STUDY UID'
  ];
  const detCsv = [
    detHeaders.join(','),
    ...detailedEvents.map(e => [
      e.mergeCategory, e.patientIdFolder, e.folderOwnerName, e.folderOwnerType,
      e.folderOwnerRealFake, e.folderOwnerMobile, e.folderOwnerFirstDate, e.folderOwnerSource,
      e.savedPatientName, e.savedPatientSex, e.savedPatientAge, e.savedPatientType,
      e.savedPatientRealFake, e.savedPatientTrueUhidInHis, e.savedStudyDate, e.savedStudyTime,
      e.modality, e.studyDescription, e.pacsStatus, e.finalizedBy, e.nameSimilarityPct,
      e.totalStudiesInFolder1Yr, e.studyUid
    ].map(csvEscape).join(','))
  ].join('\n');

  const foldHeaders = [
    'PRIMARY CLASSIFICATION', 'ALL CLASSIFICATIONS', 'FOLDER PATIENT ID',
    'EXISTING FOLDER OWNER NAME', 'OWNER REAL/FAKE', 'OWNER HIS TYPE', 'OWNER FIRST DATE',
    'TOTAL STUDIES (1YR)', 'STUDIES IN LAST 2 MONTHS', 'WRONG PATIENT TESTS SAVED (2M)',
    'MERGED PATIENT TESTS LIST'
  ];
  const foldCsv = [
    foldHeaders.join(','),
    ...folderSummaries.map(f => [
      f.primaryCategory, f.allCategories, f.patientIdFolder,
      f.folderOwnerName, f.folderOwnerRealFake, f.folderOwnerType, f.folderOwnerFirstDate,
      f.totalStudiesInFolder1Yr, f.studiesInFolder2M, f.wrongTestsSaved2M,
      f.mergedPatientDetails
    ].map(csvEscape).join(','))
  ].join('\n');

  const detPath = path.join(OUT_DIR, `merged_patient_tests_2months_${FROM_2M}_to_${TO_2M}.csv`);
  const foldPath = path.join(OUT_DIR, `merged_patient_folders_2months_${FROM_2M}_to_${TO_2M}.csv`);
  const sumPath = path.join(OUT_DIR, `merged_patient_folders_2months_summary.json`);

  await Promise.all([
    fsp.writeFile(detPath, '\uFEFF' + detCsv, 'utf8'),
    fsp.writeFile(foldPath, '\uFEFF' + foldCsv, 'utf8'),
    fsp.writeFile(sumPath, JSON.stringify(summary, null, 2), 'utf8')
  ]);

  console.log('\n[SUMMARY LAST 2 MONTHS]');
  console.log(JSON.stringify(summary, null, 2));
  console.log('\n[SAMPLE EVENTS BY CATEGORY]');
  for (const cat of Object.keys(byCat)) {
    const sub = detailedEvents.filter(e => e.mergeCategory === cat).slice(0, 10);
    console.log(`\n=== ${cat} (${byCat[cat]} total, showing ${sub.length}) ===`);
    for (const e of sub) {
      console.log(`  Folder:${e.patientIdFolder} [${e.folderOwnerName} (${e.folderOwnerRealFake}, ${e.folderOwnerFirstDate})] <-- Saved:${e.savedPatientName} (${e.savedPatientSex}/${e.savedPatientAge}, ${e.savedPatientRealFake}${e.savedPatientTrueUhidInHis ? ', TrueUHID:' + e.savedPatientTrueUhidInHis : ''}) | ${e.savedStudyDate} ${e.modality} ${e.studyDescription}`);
    }
  }
}

main().catch(err => {
  console.error('[2M Audit Fatal]:', err);
  process.exit(1);
});
