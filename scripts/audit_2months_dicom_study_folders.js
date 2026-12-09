#!/usr/bin/env node
/**
 * Audit all D:\PACS_DATA\Images\<StudyInstanceUID>\ folders for the last 2 months
 * (2026-10-08 .. 2026-12-08) via IIS + DICOM headers (Range requests) inside VPS.
 *
 * Detects:
 *  1. DIFF_PATIENT_IN_STUDY_FOLDER: 2+ distinct patient names/identities (.dic headers) inside the SAME StudyInstanceUID folder
 *     - Same-series mix vs Cross-series mix
 *     - Who came first (by IIS mtime + DICOM StudyDate/StudyTime/SeriesTime) vs who was appended
 *  2. DIFF_PID_SAME_NAME_IN_STUDY_FOLDER: 2+ distinct DICOM PatientIDs with matching/similar names in the same folder
 *  3. PACS_DB_VS_DICOM_MISMATCH: DICOM .dic patient identity contradicts PACS study DB record (api_pacs.asp)
 *  4. Real vs Fake (AOSTA HIS) classification for both PACS patient and all DICOM identities found in the folder
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const AUDIT_DIR = fs.existsSync('/app/storage/audit')
  ? '/app/storage/audit'
  : path.join(__dirname, '..', 'storage', 'audit');

const RAW_PACS_HOST = process.env.PACS_HOST || '103.102.85.3';
const PARSED_PACS = /^https?:\/\//i.test(RAW_PACS_HOST)
  ? new URL(RAW_PACS_HOST)
  : new URL('http://' + RAW_PACS_HOST);
const PACS_HOST = PARSED_PACS.hostname;
const PACS_PORT = parseInt(process.env.PACS_PORT || PARSED_PACS.port || '80', 10);
const CONCURRENCY = parseInt(getArg('--concurrency', '24'), 10);
const DATE_FROM = getArg('--from', '2026-10-08');
const DATE_TO = getArg('--to', '2026-12-08');
const LIMIT = parseInt(getArg('--limit', '0'), 10);
const RESUME = hasFlag('--resume');

function getArg(flag, defVal) {
  const pref = flag + '=';
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : defVal;
}
function hasFlag(flag) {
  return process.argv.includes(flag);
}

const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(CONCURRENCY + 8, 32) });

function httpGet(reqPath, headers = {}, timeoutMs = 15000, retries = 2) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const req = http.request(
        { host: PACS_HOST, port: PACS_PORT, path: reqPath, method: 'GET', headers, agent, timeout: timeoutMs },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error('TIMEOUT'));
      });
      req.on('error', (err) => {
        if (n < retries) {
          setTimeout(() => attempt(n + 1), 150 * (n + 1));
        } else {
          reject(err);
        }
      });
      req.end();
    };
    attempt(0);
  });
}

function parseIisDir(html) {
  const entries = [];
  const re = /([0-9]{1,2}\/[0-9]{1,2}\/[0-9]{4}\s+[0-9]{1,2}:[0-9]{2}\s+[AP]M)\s+(&lt;dir&gt;|[0-9,]+)\s+<A HREF="([^"]+)">([^<]+)<\/A>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[4] === '[To Parent Directory]') continue;
    const isDir = m[2].toLowerCase() === '&lt;dir&gt;';
    entries.push({
      ts: m[1].replace(/\s+/g, ' ').trim(),
      tsMs: Date.parse(m[1].replace(/\s+/g, ' ')) || 0,
      isDir,
      size: isDir ? 0 : parseInt(m[2].replace(/,/g, ''), 10),
      href: m[3],
      name: m[4]
    });
  }
  return entries;
}

const LONG_VRS = /^(OB|OW|OF|SQ|UC|UR|UT|UN|OD|OL|OV|SV|UV)$/;
const TARGET_TAGS = {
  '0002,0010': 'tsUid',
  '0008,0005': 'charset',
  '0008,0018': 'sopUid',
  '0008,0020': 'studyDate',
  '0008,0021': 'seriesDate',
  '0008,0030': 'studyTime',
  '0008,0031': 'seriesTime',
  '0008,0050': 'accession',
  '0008,0060': 'modality',
  '0008,0070': 'manufacturer',
  '0008,1030': 'studyDesc',
  '0008,103e': 'seriesDesc',
  '0010,0010': 'patName',
  '0010,0020': 'patId',
  '0010,0030': 'patBirth',
  '0010,0040': 'patSex',
  '0020,000d': 'dicomStudyUid',
  '0020,000e': 'dicomSeriesUid'
};

/**
 * Parse DICOM header sequentially from `buf` starting at `startPos` (absolute file offset `baseOffset`).
 * If a large tag/SQ jumps beyond `baseOffset + buf.length`, sets `needOffset` so caller can do one tiny Range read.
 */
function parseDicomChunk(buf, state = null, baseOffset = 0) {
  const hasDicm = baseOffset === 0 && buf.length > 136 && buf.slice(128, 132).toString('ascii') === 'DICM';
  const out = state
    ? state.out
    : {
        hasDicm,
        tsUid: '',
        charset: '',
        sopUid: '',
        studyDate: '',
        seriesDate: '',
        studyTime: '',
        seriesTime: '',
        accession: '',
        modality: '',
        manufacturer: '',
        studyDesc: '',
        seriesDesc: '',
        patName: '',
        patId: '',
        patBirth: '',
        patSex: '',
        dicomStudyUid: '',
        dicomSeriesUid: '',
        parseError: ''
      };

  let explicit = state ? state.explicit : true;
  let inMeta = state ? state.inMeta : hasDicm;
  let undefSqDepth = state ? state.undefSqDepth : 0;
  let pos = state ? state.startRel : (hasDicm ? 132 : 0);
  let needOffset = null;
  let steps = 0;

  while (pos + 8 <= buf.length && steps < 2500) {
    steps++;
    const grp = buf.readUInt16LE(pos);
    const elem = buf.readUInt16LE(pos + 2);

    // Group 0xFFFE delimiters NEVER carry a VR even in Explicit VR
    if (grp === 0xfffe) {
      const len = buf.readUInt32LE(pos + 4);
      if (elem === 0xe000) {
        if (len === 0xffffffff) {
          pos += 8;
          continue;
        }
        // Defined-length sequence item inside an undef SQ: if we're in undef SQ, skip item cleanly
        if (undefSqDepth > 0) {
          const nextAbs = baseOffset + pos + 8 + len;
          if (pos + 8 + len > buf.length) {
            needOffset = nextAbs;
            break;
          }
          pos += 8 + len;
          continue;
        }
      }
      if (elem === 0xe0dd && undefSqDepth > 0) {
        undefSqDepth--;
      }
      pos += 8;
      continue;
    }

    if (inMeta && grp > 0x0002) {
      inMeta = false;
      if (out.tsUid === '1.2.840.10008.1.2') explicit = false;
    }

    const key = grp.toString(16).padStart(4, '0') + ',' + elem.toString(16).padStart(4, '0');
    let vr = '';
    let len = 0;
    let valOffset = pos + 8;

    if (explicit) {
      vr = buf.slice(pos + 4, pos + 6).toString('ascii');
      if (!/^[A-Z]{2}$/.test(vr)) {
        // Possibly Implicit VR from start (no DICM preamble or non-standard)
        if (grp >= 0x0008 && grp <= 0x0028) {
          explicit = false;
          len = buf.readUInt32LE(pos + 4);
          valOffset = pos + 8;
        } else {
          out.parseError = `bad_vr_at_${baseOffset + pos}_${key}`;
          break;
        }
      } else if (LONG_VRS.test(vr)) {
        if (pos + 12 > buf.length) {
          needOffset = baseOffset + pos;
          break;
        }
        len = buf.readUInt32LE(pos + 8);
        valOffset = pos + 12;
      } else {
        len = buf.readUInt16LE(pos + 6);
        valOffset = pos + 8;
      }
    } else {
      len = buf.readUInt32LE(pos + 4);
      valOffset = pos + 8;
    }

    if (key === '7fe0,0010') break; // PixelData reached

    // Sequence handling
    if (vr === 'SQ' || len === 0xffffffff) {
      if (len === 0xffffffff) {
        undefSqDepth++;
        pos = valOffset;
        continue;
      }
      // Defined-length SQ: jump straight over the whole sequence!
      const nextAbs = baseOffset + valOffset + len;
      if (valOffset + len > buf.length) {
        needOffset = nextAbs;
        break;
      }
      pos = valOffset + len;
      continue;
    }

    if (valOffset + len > buf.length) {
      // Tag value extends past current buffer
      if (undefSqDepth === 0 && grp <= 0x0020 && len < 16384) {
        needOffset = baseOffset + pos;
      } else {
        needOffset = baseOffset + valOffset + len;
      }
      break;
    }

    if (undefSqDepth === 0 && TARGET_TAGS[key] && len > 0 && len < 512) {
      const val = buf
        .slice(valOffset, valOffset + len)
        .toString('utf8')
        .replace(/\0/g, '')
        .trim();
      out[TARGET_TAGS[key]] = val;
    }

    pos = valOffset + len;
    if (undefSqDepth === 0 && grp > 0x0020 && (out.patName || out.patId)) break;
  }

  return {
    out,
    needOffset,
    state: { out, explicit, inMeta, undefSqDepth, startRel: 0 }
  };
}

async function readDicomMeta(fileHref) {
  const r1 = await httpGet(fileHref, { Range: 'bytes=0-8191' });
  if (r1.status !== 200 && r1.status !== 206) {
    return { error: `HTTP_${r1.status}`, patName: '', patId: '' };
  }
  let res = parseDicomChunk(r1.body, null, 0);
  let jumps = 0;
  let cursor = res.needOffset;
  let state = res.state;

  // Follow up to 4 surgical jumps if large SQ blocks (like Siemens 0008,2112) sit before group 0010
  while (!res.out.patName && cursor && jumps < 4) {
    jumps++;
    const endByte = cursor + 32767;
    const r2 = await httpGet(fileHref, { Range: `bytes=${cursor}-${endByte}` });
    if (r2.status !== 200 && r2.status !== 206) break;
    state.startRel = 0;
    res = parseDicomChunk(r2.body, state, cursor);
    cursor = res.needOffset;
    state = res.state;
  }

  // Last-resort raw byte fallback inside header ONLY if sequential walk stopped without finding patName
  if (!res.out.patName && r1.body.length >= 256) {
    const sig = Buffer.from([0x10, 0x00, 0x10, 0x00]);
    const idx = r1.body.indexOf(sig, 128);
    if (idx >= 0 && idx + 8 < r1.body.length) {
      const vr = r1.body.slice(idx + 4, idx + 6).toString('ascii');
      let len = vr === 'PN' ? r1.body.readUInt16LE(idx + 6) : r1.body.readUInt32LE(idx + 4);
      if (len > 0 && len < 128 && idx + 8 + len <= r1.body.length) {
        res.out.patName = r1.body.slice(idx + 8, idx + 8 + len).toString('utf8').replace(/\0/g, '').trim();
      }
    }
    const sigId = Buffer.from([0x10, 0x00, 0x20, 0x00]);
    const idxId = r1.body.indexOf(sigId, 128);
    if (idxId >= 0 && idxId + 8 < r1.body.length && !res.out.patId) {
      const vr = r1.body.slice(idxId + 4, idxId + 6).toString('ascii');
      let len = (vr === 'LO' || vr === 'SH') ? r1.body.readUInt16LE(idxId + 6) : r1.body.readUInt32LE(idxId + 4);
      if (len > 0 && len < 64 && idxId + 8 + len <= r1.body.length) {
        res.out.patId = r1.body.slice(idxId + 8, idxId + 8 + len).toString('utf8').replace(/\0/g, '').trim();
      }
    }
  }

  return res.out;
}

// ---------- Indian-Phonetic Patient Identity Normalization ----------
function stripClinicalTags(raw) {
  let s = String(raw || '').toUpperCase().replace(/\^+/g, ' ');
  s = s.replace(/\b(MRS|MR|MS|MISS|SMT|SRI|SHREE|DR|MASTER|MAST|BABY|B\/O|C\/O|W\/O|S\/O|D\/O|LATE)\b\.?/g, ' ');
  s = s.replace(/\b\d+\s*(YRS?|YEARS?|MTHS?|MONTHS?|DAYS?|WKS?|WEEKS?)\b/g, ' ');
  s = s.replace(/\b\d{1,3}\s*[\/\\-]\s*[MF]\b/g, ' ');
  s = s.replace(/\b[MF]\s*[\/\\-]\s*\d{1,3}\b/g, ' ');
  s = s.replace(/\b(MALE|FEMALE|EMERGENCY|URGENT|STAT|PORTABLE|BED\s*SIDE|BEDSIDE|VIP|OLD|NEW|REPEAT|REVIEW|MLC|RTA|ICU|MICU|SICU|NICU|PICU|OPD|IPD|WARD|CASUALTY)\b/g, ' ');
  return s.replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripNoise(raw) {
  let s = stripClinicalTags(raw).replace(/[0-9]/g, ' ').replace(/\s+/g, ' ').trim();
  // Drop trailing single-letter initials if word count >= 2
  const parts = s.split(' ').filter(Boolean);
  while (parts.length > 1 && parts[parts.length - 1].length === 1) parts.pop();
  while (parts.length > 1 && parts[0].length === 1) parts.shift();
  return parts.join(' ');
}

function compactAlpha(raw) {
  return stripNoise(raw).replace(/\s+/g, '');
}

function phoneticKey(raw) {
  let s = compactAlpha(raw);
  if (!s) return '';
  s = s.replace(/([A-Z])\1+/g, '$1');
  s = s.replace(/PH/g, 'F')
    .replace(/TH/g, 'T')
    .replace(/DH/g, 'D')
    .replace(/BH/g, 'B')
    .replace(/KH/g, 'K')
    .replace(/GH/g, 'G')
    .replace(/SH/g, 'S')
    .replace(/ZH/g, 'S')
    .replace(/CH/g, 'S')
    .replace(/CK/g, 'K')
    .replace(/Q/g, 'K')
    .replace(/V/g, 'W')
    .replace(/Z/g, 'S')
    .replace(/EE/g, 'I')
    .replace(/OO/g, 'U')
    .replace(/AA/g, 'A')
    .replace(/Y/g, 'I')
    .replace(/C/g, 'K');
  return s;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function nameSimilarity(a, b) {
  const ca = compactAlpha(a), cb = compactAlpha(b);
  if (!ca || !cb) return 0;
  if (ca === cb) return 1.0;
  if (ca.length >= 4 && cb.length >= 4 && (ca.includes(cb) || cb.includes(ca))) return 0.92;
  const pa = phoneticKey(a), pb = phoneticKey(b);
  if (pa && pb && pa === pb) return 0.95;
  const distC = levenshtein(ca, cb);
  const simC = 1 - distC / Math.max(ca.length, cb.length);
  const distP = levenshtein(pa, pb);
  const simP = 1 - distP / Math.max(pa.length, pb.length, 1);
  return Math.max(simC, simP);
}

function isSamePersonName(nameA, nameB) {
  const ca = compactAlpha(nameA), cb = compactAlpha(nameB);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (phoneticKey(nameA) === phoneticKey(nameB)) return true;
  // Token overlap (reordered first/last names like "KUMAR R" vs "R KUMAR" or "LAKSHMI DEVI" vs "DEVI LAKSHMI")
  const wa = stripNoise(nameA).split(' ').filter((w) => w.length >= 3);
  const wb = stripNoise(nameB).split(' ').filter((w) => w.length >= 3);
  if (wa.length && wb.length) {
    const inter = wa.filter((w) => wb.some((x) => x === w || (Math.min(x.length, w.length) >= 4 && (x.includes(w) || w.includes(x)))));
    if (inter.length >= 1 && (wa.length === 1 || wb.length === 1 || inter.length >= Math.min(wa.length, wb.length))) {
      return true;
    }
  }
  const sim = nameSimilarity(nameA, nameB);
  const minLen = Math.min(ca.length, cb.length);
  if (minLen >= 6 && sim >= 0.72) return true;
  if (minLen >= 4 && sim >= 0.75) return true;
  if (minLen === 3 && ca.slice(0, 2) === cb.slice(0, 2) && sim >= 0.66) return true;
  return false;
}

function selectFilesToProbe(files) {
  if (files.length <= 8) return files;
  const picks = new Set([0, 1, files.length - 2, files.length - 1, Math.floor(files.length / 2), Math.floor(files.length / 4), Math.floor((files.length * 3) / 4)]);
  const seenTs = new Set();
  const seenPfx = new Set();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const pfx = f.name.split('.').slice(0, -3).join('.') || f.name.slice(0, 14);
    if (!seenPfx.has(pfx)) {
      seenPfx.add(pfx);
      picks.add(i);
      if (i > 0) picks.add(i - 1);
    }
    if (!seenTs.has(f.ts) && seenTs.size < 20) {
      seenTs.add(f.ts);
      picks.add(i);
    }
  }
  return Array.from(picks).filter((i) => i >= 0 && i < files.length).sort((a, b) => a - b).map((i) => files[i]);
}

function normalizePid(pid) {
  return String(pid || '').replace(/\0/g, '').trim().replace(/^0+/, '') || '';
}

function buildHisIndexes() {
  const hisPath = path.join(AUDIT_DIR, 'cache_his_2025-12-08_2026-12-08.json');
  const m1Path = path.join(AUDIT_DIR, 'cache_master_2025-12-08_2026-12-08.json');
  const m2Path = path.join(AUDIT_DIR, 'cache_master_2m_missing_his.json');

  const hisRows = fs.existsSync(hisPath) ? JSON.parse(fs.readFileSync(hisPath, 'utf8')) : [];
  const m1 = fs.existsSync(m1Path) ? JSON.parse(fs.readFileSync(m1Path, 'utf8')) : {};
  const m2 = fs.existsSync(m2Path) ? JSON.parse(fs.readFileSync(m2Path, 'utf8')) : {};

  const hisByPid = new Map();
  for (const r of hisRows) {
    const pid = normalizePid(r['REG NO'] || '');
    if (!pid) continue;
    const pt = String(r['PATIENT TYPE'] || '').trim().toUpperCase();
    const mob = String(r['MOBILE'] || '').replace(/\D/g, '');
    const cur = hisByPid.get(pid) || { names: new Set(), types: new Set(), hasValidMobile: false, isFake: false, isReal: false, rows: 0 };
    cur.names.add(String(r['PATIENT NAME'] || '').replace(/,\s*$/, '').trim());
    if (pt) cur.types.add(pt);
    if (mob.length >= 10 && mob !== '0000000000') cur.hasValidMobile = true;
    if (pt.includes('ZPATIENT')) cur.isFake = true;
    else if (pt) cur.isReal = true;
    cur.rows++;
    hisByPid.set(pid, cur);
  }

  const masterByPid = new Map();
  for (const src of [m1, m2]) {
    for (const [k, v] of Object.entries(src)) {
      masterByPid.set(normalizePid(k), v);
    }
  }

  return function classifyPid(pid) {
    const p = normalizePid(pid);
    if (!p) return { status: 'EMPTY_PID', hisType: '', hisName: '' };
    if (/^\d{10}$/.test(p)) return { status: 'PHONE_AS_PID', hisType: 'MOBILE_TYPED_AS_PID', hisName: '' };
    const h = hisByPid.get(p);
    if (h) {
      const types = Array.from(h.types).join('|');
      const status = h.isReal ? 'REAL_HIS_RAD' : (h.isFake ? 'FAKE_ZPATIENT' : 'HIS_UNKNOWN_TYPE');
      return { status, hisType: types, hisName: Array.from(h.names)[0] || '' };
    }
    const m = masterByPid.get(p);
    if (m) {
      const status = m.isFake ? 'FAKE_MASTER' : 'REAL_MASTER';
      return { status, hisType: `${m.source}:${m.patientType || ''}`, hisName: m.name || '' };
    }
    if (!/^\d+$/.test(p)) return { status: 'ALPHANUMERIC_PID', hisType: 'NON_NUMERIC', hisName: '' };
    if (p.length < 5 || p.length > 8) return { status: 'UNUSUAL_LEN_PID', hisType: 'LEN_' + p.length, hisName: '' };
    return { status: 'NOT_IN_HIS_CACHE', hisType: 'NO_HIS_MATCH', hisName: '' };
  };
}

function summarizeIdentities(observations) {
  // Group raw observations into distinct person clusters
  const clusters = [];
  for (const obs of observations) {
    if (!obs.patName && !obs.patId) continue;
    let matched = null;
    for (const c of clusters) {
      const sameName = obs.patName && c.repName ? isSamePersonName(obs.patName, c.repName) : false;
      const samePid = obs.normPid && c.pids.has(obs.normPid);
      // Merge into same cluster ONLY if BOTH refer to same person name OR exact same non-empty PID + compatible name
      if (sameName && (!obs.normPid || samePid || !c.repPid)) {
        matched = c;
        break;
      }
      if (sameName && c.repPid && obs.normPid && !samePid) {
        // Different PID, same name -> keep separate cluster ONLY so we detect different-PID-same-name, OR flag!
        // Actually track both: personClusters (by name) AND pidSet across whole study
      }
    }
    if (!matched) {
      matched = {
        repName: obs.patName,
        repPid: obs.normPid,
        rawNames: new Set(),
        pids: new Set(),
        seriesUids: new Set(),
        files: 0,
        earliestIisMs: obs.tsMs || Infinity,
        earliestIisTs: obs.ts,
        latestIisMs: obs.tsMs || 0,
        latestIisTs: obs.ts,
        studyDates: new Set(),
        studyTimes: new Set(),
        studyDescs: new Set(),
        sampleFile: obs.fileName
      };
      clusters.push(matched);
    }
    if (obs.patName) matched.rawNames.add(obs.patName);
    if (obs.normPid) matched.pids.add(obs.normPid);
    matched.seriesUids.add(obs.seriesUid);
    matched.files++;
    if (obs.tsMs && obs.tsMs < matched.earliestIisMs) {
      matched.earliestIisMs = obs.tsMs;
      matched.earliestIisTs = obs.ts;
    }
    if (obs.tsMs && obs.tsMs > matched.latestIisMs) {
      matched.latestIisMs = obs.tsMs;
      matched.latestIisTs = obs.ts;
    }
    if (obs.studyDate) matched.studyDates.add(obs.studyDate);
    if (obs.studyTime) matched.studyTimes.add(obs.studyTime);
    if (obs.studyDesc) matched.studyDescs.add(obs.studyDesc);
  }
  return clusters;
}

async function fetchSeriesListingViaGetStudy(studyUid) {
  const r = await httpGet(`/ZEROFOOTPRINT/getStudy.aspx?StudyUID=${encodeURIComponent(studyUid)}`);
  if (r.status !== 200) return null;
  let data;
  try {
    data = JSON.parse(r.body.toString('utf8'));
  } catch (_) {
    return null;
  }
  const seriesMap = new Map();
  for (const ser of data.seriesList || []) {
    const sUid = ser.seriesUid || 'UNKNOWN';
    const files = [];
    for (const inst of ser.instanceList || []) {
      let p = String(inst.imageId || '');
      p = p.replace(/^https?:\/\/[^/]+/, '').replace(/^[0-9.]+(?::\d+)?/, '');
      if (!p.startsWith('/')) p = '/' + p;
      const name = p.split('/').pop();
      files.push({ ts: '', tsMs: 0, isDir: false, size: 0, href: p, name });
    }
    if (files.length) seriesMap.set(sUid, files);
  }
  return seriesMap;
}

async function inspectStudyFolder(study, deepOnFlag = true) {
  const studyUid = study.studyUid;
  const r1 = await httpGet(`/PACS_DATA/Images/${encodeURIComponent(studyUid)}/`);
  const seriesList = []; // { seriesUid, files: [] }
  let sourceMode = 'IIS_IMAGES';

  if (r1.status === 200) {
    const entries = parseIisDir(r1.body.toString('utf8'));
    const subDirs = entries.filter((e) => e.isDir);
    const directDics = entries.filter((e) => !e.isDir && /\.(dic|dcm)$/i.test(e.name));
    if (directDics.length) {
      seriesList.push({ seriesUid: '_ROOT_', files: directDics });
    }
    for (const d of subDirs) {
      const r2 = await httpGet(d.href);
      if (r2.status !== 200) continue;
      const sEntries = parseIisDir(r2.body.toString('utf8'));
      const dics = sEntries.filter((f) => !f.isDir && /\.(dic|dcm)$/i.test(f.name));
      if (dics.length) seriesList.push({ seriesUid: d.name, files: dics });
      // Handle rare nested sub-subdir
      for (const sd of sEntries.filter((f) => f.isDir)) {
        const r2b = await httpGet(sd.href);
        if (r2b.status !== 200) continue;
        const subDics = parseIisDir(r2b.body.toString('utf8')).filter((f) => !f.isDir && /\.(dic|dcm)$/i.test(f.name));
        if (subDics.length) seriesList.push({ seriesUid: `${d.name}/${sd.name}`, files: subDics });
      }
    }
  } else {
    sourceMode = `IIS_${r1.status}_FALLBACK_GS`;
    const gs = await fetchSeriesListingViaGetStudy(studyUid);
    if (!gs) return { studyUid, status: `NOT_FOUND_${r1.status}`, seriesCount: 0, totalDicFiles: 0, observations: [] };
    for (const [sUid, files] of gs.entries()) seriesList.push({ seriesUid: sUid, files });
  }

  let totalDicFiles = 0;
  const observations = [];
  const seenFileKeys = new Set();

  for (const sObj of seriesList) {
    totalDicFiles += sObj.files.length;
    const toProbe = selectFilesToProbe(sObj.files);
    for (const f of toProbe) {
      const fKey = `${sObj.seriesUid}/${f.name}`;
      seenFileKeys.add(fKey);
      const tags = await readDicomMeta(f.href);
      observations.push({
        seriesUid: sObj.seriesUid,
        seriesTotalFiles: sObj.files.length,
        fileName: f.name,
        href: f.href,
        ts: f.ts,
        tsMs: f.tsMs,
        size: f.size,
        patName: tags.patName || '',
        patId: tags.patId || '',
        normPid: normalizePid(tags.patId),
        patSex: tags.patSex || '',
        patBirth: tags.patBirth || '',
        studyDate: tags.studyDate || '',
        studyTime: tags.studyTime || '',
        studyDesc: tags.studyDesc || '',
        modality: tags.modality || '',
        dicomStudyUid: tags.dicomStudyUid || '',
        error: tags.error || ''
      });
    }
  }

  // Classify observations initially
  const distinctRawNames = new Set(observations.map((o) => o.patName).filter(Boolean));
  const distinctPids = new Set(observations.map((o) => o.normPid).filter(Boolean));
  const distinctNameClusters = [];
  for (const o of observations) {
    if (!o.patName) continue;
    if (!distinctNameClusters.some((rep) => isSamePersonName(rep, o.patName))) {
      distinctNameClusters.push(o.patName);
    }
  }

  const anyDiffFromPacs = observations.some(
    (o) => (o.patName && !isSamePersonName(o.patName, study.patientName)) ||
           (o.normPid && normalizePid(study.patientId) && o.normPid !== normalizePid(study.patientId))
  );

  const isSuspect = distinctNameClusters.length > 1 || distinctPids.size > 1 || anyDiffFromPacs;

  // If suspect AND any series had unsampled files, inspect ALL remaining files (up to 400 total) for exact per-patient file counts!
  let deepScanned = false;
  if (deepOnFlag && isSuspect && totalDicFiles > observations.length) {
    deepScanned = true;
    for (const sObj of seriesList) {
      const remaining = sObj.files.filter((f) => !seenFileKeys.has(`${sObj.seriesUid}/${f.name}`));
      // If a huge CT/MR series has > 250 remaining slices, sample step-wise so we finish fast while capturing all slices cleanly
      let extra = remaining;
      if (remaining.length > 250) {
        const step = Math.ceil(remaining.length / 250);
        extra = remaining.filter((_, i) => i % step === 0);
      }
      for (const f of extra) {
        const tags = await readDicomMeta(f.href);
        observations.push({
          seriesUid: sObj.seriesUid,
          seriesTotalFiles: sObj.files.length,
          fileName: f.name,
          href: f.href,
          ts: f.ts,
          tsMs: f.tsMs,
          size: f.size,
          patName: tags.patName || '',
          patId: tags.patId || '',
          normPid: normalizePid(tags.patId),
          patSex: tags.patSex || '',
          patBirth: tags.patBirth || '',
          studyDate: tags.studyDate || '',
          studyTime: tags.studyTime || '',
          studyDesc: tags.studyDesc || '',
          modality: tags.modality || '',
          dicomStudyUid: tags.dicomStudyUid || '',
          error: tags.error || ''
        });
      }
    }
  }

  return {
    studyUid,
    status: 'OK',
    sourceMode,
    seriesCount: seriesList.length,
    totalDicFiles,
    probedFiles: observations.length,
    deepScanned,
    seriesListMeta: seriesList.map((s) => ({ seriesUid: s.seriesUid, fileCount: s.files.length })),
    distinctRawNames: Array.from(new Set(observations.map((o) => o.patName).filter(Boolean))),
    distinctPids: Array.from(new Set(observations.map((o) => o.normPid).filter(Boolean))),
    observations
  };
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

async function main() {
  const pacsPath = path.join(AUDIT_DIR, 'cache_pacs_2025-12-08_2026-12-08.json');
  const allPacs = JSON.parse(fs.readFileSync(pacsPath, 'utf8'));
  let studies = allPacs.filter((s) => s.studyDate >= DATE_FROM && s.studyDate <= DATE_TO);
  if (LIMIT > 0) studies = studies.slice(0, LIMIT);

  const classifyPid = buildHisIndexes();
  const ckptPath = path.join(AUDIT_DIR, 'dicom_study_scan_2m_progress.jsonl');

  const alreadyDone = new Map();
  if (RESUME && fs.existsSync(ckptPath)) {
    const lines = fs.readFileSync(ckptPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (rec && rec.studyUid) alreadyDone.set(rec.studyUid, rec);
      } catch (_) {}
    }
    console.log(`Resuming from ${alreadyDone.size} completed studyUid checkpoints.`);
  } else {
    fs.writeFileSync(ckptPath, '');
  }

  const todo = studies.filter((s) => !alreadyDone.has(s.studyUid));
  console.log(`Starting DICOM StudyUID folder scan: ${studies.length} total studies (${DATE_FROM}..${DATE_TO}), ${todo.length} remaining, concurrency=${CONCURRENCY}`);

  const ckptStream = fs.createWriteStream(ckptPath, { flags: 'a' });
  const t0 = Date.now();
  let ptr = 0;
  let processed = 0;
  let errors = 0;
  let totalFilesProbed = 0;
  let multiNameCount = 0;
  let multiPidSameNameCount = 0;
  let pacsDbMismatchCount = 0;
  let variantSameNameCount = 0;
  let noNameParsedCount = 0;

  // Replay counters from resume
  for (const r of alreadyDone.values()) {
    if (r.category === 'DIFF_PATIENT_IN_STUDY_FOLDER') multiNameCount++;
    else if (r.category === 'DIFF_PID_SAME_NAME') multiPidSameNameCount++;
    else if (r.category === 'PACS_DB_VS_DICOM_MISMATCH') pacsDbMismatchCount++;
    else if (r.category === 'NAME_VARIANT_SAME_PATIENT') variantSameNameCount++;
  }

  async function worker() {
    while (ptr < todo.length) {
      const s = todo[ptr++];
      try {
        const res = await inspectStudyFolder(s, true);
        totalFilesProbed += res.probedFiles || 0;
        const obs = res.observations || [];
        const noNames = obs.filter((o) => !o.patName).length;
        noNameParsedCount += noNames;

        // Analyze names & PIDs in folder
        const nameClusters = []; // groups where names match isSamePersonName
        const pidClusters = new Map(); // normPid -> { rawNames: Set, files: 0, series: Set, earliestMs, earliestTs, descs: Set }

        for (const o of obs) {
          if (o.patName) {
            let nc = nameClusters.find((c) => isSamePersonName(c.repName, o.patName));
            if (!nc) {
              nc = {
                repName: o.patName,
                rawNames: new Set(),
                pids: new Set(),
                seriesUids: new Set(),
                files: 0,
                earliestMs: o.tsMs || Infinity,
                earliestTs: o.ts || '',
                latestMs: o.tsMs || 0,
                latestTs: o.ts || '',
                studyDates: new Set(),
                studyTimes: new Set(),
                studyDescs: new Set(),
                sampleFile: o.fileName
              };
              nameClusters.push(nc);
            }
            nc.rawNames.add(o.patName);
            if (o.normPid) nc.pids.add(o.normPid);
            nc.seriesUids.add(o.seriesUid);
            nc.files++;
            if (o.tsMs && o.tsMs < nc.earliestMs) { nc.earliestMs = o.tsMs; nc.earliestTs = o.ts; }
            if (o.tsMs && o.tsMs > nc.latestMs) { nc.latestMs = o.tsMs; nc.latestTs = o.ts; }
            if (o.studyDate) nc.studyDates.add(o.studyDate);
            if (o.studyTime) nc.studyTimes.add(o.studyTime);
            if (o.studyDesc) nc.studyDescs.add(o.studyDesc);
          }

          if (o.normPid) {
            let pc = pidClusters.get(o.normPid);
            if (!pc) {
              pc = {
                pid: o.normPid,
                rawNames: new Set(),
                seriesUids: new Set(),
                files: 0,
                earliestMs: o.tsMs || Infinity,
                earliestTs: o.ts || '',
                studyTimes: new Set(),
                studyDescs: new Set()
              };
              pidClusters.set(o.normPid, pc);
            }
            if (o.patName) pc.rawNames.add(o.patName);
            pc.seriesUids.add(o.seriesUid);
            pc.files++;
            if (o.tsMs && o.tsMs < pc.earliestMs) { pc.earliestMs = o.tsMs; pc.earliestTs = o.ts; }
            if (o.studyTime) pc.studyTimes.add(o.studyTime);
            if (o.studyDesc) pc.studyDescs.add(o.studyDesc);
          }
        }

        const pacsPid = normalizePid(s.patientId);
        const pacsHis = classifyPid(pacsPid);

        // Compare against PACS DB study record
        const pacsNameMatchesAnyCluster = nameClusters.some((c) => isSamePersonName(c.repName, s.patientName));
        const allDicomsMismatchPacsName = nameClusters.length > 0 && !pacsNameMatchesAnyCluster;
        const allDicomsMismatchPacsPid =
          pidClusters.size > 0 && pacsPid && !pidClusters.has(pacsPid);

        // Determine per-series mixing (whether ANY single SeriesUID folder has 2+ distinct name clusters)
        const seriesToNames = new Map();
        const seriesToPids = new Map();
        for (const o of obs) {
          if (!seriesToNames.has(o.seriesUid)) seriesToNames.set(o.seriesUid, []);
          if (o.patName) {
            const arr = seriesToNames.get(o.seriesUid);
            if (!arr.some((x) => isSamePersonName(x, o.patName))) arr.push(o.patName);
          }
          if (!seriesToPids.has(o.seriesUid)) seriesToPids.set(o.seriesUid, new Set());
          if (o.normPid) seriesToPids.get(o.seriesUid).add(o.normPid);
        }
        const sameSeriesMix = Array.from(seriesToNames.values()).some((arr) => arr.length > 1);
        const sameSeriesPidMix = Array.from(seriesToPids.values()).some((st) => st.size > 1);

        let category = 'CLEAN';
        if (nameClusters.length > 1) {
          category = 'DIFF_PATIENT_IN_STUDY_FOLDER';
          multiNameCount++;
        } else if (pidClusters.size > 1) {
          category = 'DIFF_PID_SAME_NAME';
          multiPidSameNameCount++;
        } else if (allDicomsMismatchPacsName || (allDicomsMismatchPacsPid && nameClusters.length === 1)) {
          category = 'PACS_DB_VS_DICOM_MISMATCH';
          pacsDbMismatchCount++;
        } else if ((res.distinctRawNames || []).length > 1) {
          category = 'NAME_VARIANT_SAME_PATIENT';
          variantSameNameCount++;
        }

        const compactRecord = {
          studyUid: s.studyUid,
          studyDate: s.studyDate,
          studyTime: s.studyTime,
          modality: s.modality,
          pacsStudyDesc: s.study,
          pacsStatus: s.status,
          pacsPatientId: s.patientId,
          pacsPatientName: s.patientName,
          pacsHisStatus: pacsHis.status,
          pacsHisType: pacsHis.hisType,
          pacsHisName: pacsHis.hisName,
          manufacturer: s.manufacturer,
          model: s.model,
          seriesCountDisk: res.seriesCount,
          totalDicFiles: res.totalDicFiles,
          probedFiles: res.probedFiles,
          deepScanned: res.deepScanned,
          statusDisk: res.status,
          category,
          sameSeriesMix,
          sameSeriesPidMix,
          distinctRawNames: res.distinctRawNames || [],
          distinctPids: res.distinctPids || [],
          nameClusters: nameClusters.map((c) => {
            const firstPid = Array.from(c.pids)[0] || '';
            const cHis = classifyPid(firstPid);
            return {
              repName: c.repName,
              rawNames: Array.from(c.rawNames),
              pids: Array.from(c.pids),
              hisStatus: cHis.status,
              hisType: cHis.hisType,
              hisName: cHis.hisName,
              files: c.files,
              seriesCount: c.seriesUids.size,
              seriesUids: Array.from(c.seriesUids),
              earliestIisTs: c.earliestTs,
              earliestIisMs: isFinite(c.earliestMs) ? c.earliestMs : 0,
              latestIisTs: c.latestTs,
              studyDates: Array.from(c.studyDates),
              studyTimes: Array.from(c.studyTimes),
              studyDescs: Array.from(c.studyDescs),
              sampleFile: c.sampleFile
            };
          }),
          pidClusters: Array.from(pidClusters.values()).map((pc) => ({
            pid: pc.pid,
            rawNames: Array.from(pc.rawNames),
            hisStatus: classifyPid(pc.pid).status,
            files: pc.files,
            seriesCount: pc.seriesUids.size,
            earliestIisTs: pc.earliestIisTs,
            studyTimes: Array.from(pc.studyTimes),
            studyDescs: Array.from(pc.studyDescs)
          }))
        };

        alreadyDone.set(s.studyUid, compactRecord);
        ckptStream.write(JSON.stringify(compactRecord) + '\n');
      } catch (e) {
        errors++;
        if (errors <= 5) console.error('Study error:', s.studyUid, e.message);
        alreadyDone.set(s.studyUid, { studyUid: s.studyUid, category: 'ERROR', error: e.message });
      }
      processed++;
      if (processed % 1000 === 0 || processed === todo.length) {
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const rate = (processed / Math.max(0.1, (Date.now() - t0) / 1000)).toFixed(1);
        const remSec = Math.round((todo.length - processed) / Math.max(0.1, rate));
        console.log(
          `[${processed}/${todo.length}] ${sec}s (${rate}/s, ETA ~${Math.round(remSec / 60)}m${remSec % 60}s) | multiPatient=${multiNameCount} multiPidSameName=${multiPidSameNameCount} pacsDbMismatch=${pacsDbMismatchCount} variants=${variantSameNameCount} noName=${noNameParsedCount} err=${errors}`
        );
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  ckptStream.end();

  // Build clean final reports & CSVs
  const allRecords = studies.map((s) => alreadyDone.get(s.studyUid)).filter(Boolean);
  const diffPatientFolders = allRecords.filter((r) => r.category === 'DIFF_PATIENT_IN_STUDY_FOLDER');
  const diffPidSameName = allRecords.filter((r) => r.category === 'DIFF_PID_SAME_NAME');
  const pacsDbMismatch = allRecords.filter((r) => r.category === 'PACS_DB_VS_DICOM_MISMATCH');
  const nameVariants = allRecords.filter((r) => r.category === 'NAME_VARIANT_SAME_PATIENT');
  const notFound = allRecords.filter((r) => (r.statusDisk || '').startsWith('NOT_FOUND'));
  const errs = allRecords.filter((r) => r.category === 'ERROR');

  // Breakdown by modality, sameSeriesMix vs crossSeriesMix, and PACS HIS Real/Fake
  const byModality = {};
  const byRealFakeCombo = {};
  let sameSeriesCount = 0;
  let crossSeriesOnlyCount = 0;

  for (const r of diffPatientFolders) {
    byModality[r.modality || '?'] = (byModality[r.modality || '?'] || 0) + 1;
    if (r.sameSeriesMix) sameSeriesCount++;
    else crossSeriesOnlyCount++;
    const combo = r.nameClusters.map((c) => `${c.hisStatus}`).sort().join(' + ');
    byRealFakeCombo[combo] = (byRealFakeCombo[combo] || 0) + 1;
  }

  const summary = {
    dateFrom: DATE_FROM,
    dateTo: DATE_TO,
    totalStudiesInRange: studies.length,
    totalAudited: allRecords.length,
    totalFilesProbed,
    noNameParsedCount,
    notFoundOnDisk: notFound.length,
    errors: errs.length,
    cleanStudies: allRecords.filter((r) => r.category === 'CLEAN').length,
    nameVariantsSamePatient: nameVariants.length,
    diffPatientInStudyFolderCount: diffPatientFolders.length,
    sameSeriesMixCount: sameSeriesCount,
    crossSeriesOnlyMixCount: crossSeriesOnlyCount,
    diffPidSameNameCount: diffPidSameName.length,
    pacsDbVsDicomMismatchCount: pacsDbMismatch.length,
    diffPatientByModality: byModality,
    diffPatientByHisCombo: byRealFakeCombo,
    durationSec: ((Date.now() - t0) / 1000).toFixed(1)
  };

  console.log('\n=== SUMMARY ===\n' + JSON.stringify(summary, null, 2));

  // Save JSON & CSV outputs
  fs.writeFileSync(path.join(AUDIT_DIR, 'dicom_study_folder_summary_2months.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(
    path.join(AUDIT_DIR, 'dicom_study_folder_flagged_2months.json'),
    JSON.stringify({ diffPatientFolders, diffPidSameName, pacsDbMismatch }, null, 2)
  );

  // CSV 1: Multi-patient StudyInstanceUID folders
  const csvHeader1 = [
    'StudyUID', 'StudyDate', 'Modality', 'Manufacturer', 'SeriesCount', 'TotalDicFiles',
    'MixType', 'PacsPatientID', 'PacsPatientName', 'PacsHISStatus', 'PacsStatus',
    'NumDistinctPatients', 'Patient1_Name', 'Patient1_PID', 'Patient1_HIS', 'Patient1_Files', 'Patient1_Time',
    'Patient2_Name', 'Patient2_PID', 'Patient2_HIS', 'Patient2_Files', 'Patient2_Time',
    'AllPatientsDetail'
  ];
  const rows1 = [csvHeader1.map(csvCell).join(',')];
  for (const r of diffPatientFolders) {
    // Sort nameClusters chronologically (DICOM time then IIS time) so Patient 1 = likely original/existing, Patient 2 = appended
    const sorted = [...r.nameClusters].sort((a, b) => {
      const ta = (a.studyDates[0] || '') + (a.studyTimes[0] || '');
      const tb = (b.studyDates[0] || '') + (b.studyTimes[0] || '');
      if (ta && tb && ta !== tb) return ta.localeCompare(tb);
      return (a.earliestIisMs || 0) - (b.earliestIisMs || 0);
    });
    const p1 = sorted[0] || {};
    const p2 = sorted[1] || {};
    const detail = sorted
      .map((c, idx) => `P${idx + 1}:${c.repName}[PID=${(c.pids || []).join('/')};HIS=${c.hisStatus};files=${c.files};series=${c.seriesCount};dt=${(c.studyDates||[]).join('/')} ${(c.studyTimes||[]).join('/')};iis=${c.earliestIisTs}]`)
      .join(' | ');
    rows1.push([
      r.studyUid, r.studyDate, r.modality, r.manufacturer, r.seriesCountDisk, r.totalDicFiles,
      r.sameSeriesMix ? 'SAME_SERIES_MIX' : 'CROSS_SERIES_MIX',
      r.pacsPatientId, r.pacsPatientName, r.pacsHisStatus, r.pacsStatus,
      sorted.length,
      p1.repName || '', (p1.pids || []).join('/'), p1.hisStatus || '', p1.files || 0, (p1.studyTimes || []).join('/'),
      p2.repName || '', (p2.pids || []).join('/'), p2.hisStatus || '', p2.files || 0, (p2.studyTimes || []).join('/'),
      detail
    ].map(csvCell).join(','));
  }
  fs.writeFileSync(path.join(AUDIT_DIR, 'dicom_study_folder_collisions_2months.csv'), rows1.join('\n'));

  // CSV 2: Different PID same-name & PACS DB vs DICOM mismatches
  const csvHeader2 = [
    'Category', 'StudyUID', 'StudyDate', 'Modality', 'SeriesCount', 'TotalDicFiles',
    'PacsPatientID', 'PacsPatientName', 'PacsHISStatus', 'DicomPIDs', 'DicomNames', 'Detail'
  ];
  const rows2 = [csvHeader2.map(csvCell).join(',')];
  for (const r of [...diffPidSameName, ...pacsDbMismatch]) {
    const detail = r.pidClusters.length > 1
      ? r.pidClusters.map((c) => `${c.pid}(${Array.from(c.rawNames).join('/')},${c.hisStatus},files=${c.files})`).join(' | ')
      : r.nameClusters.map((c) => `${c.repName}(PID=${(c.pids||[]).join('/')},${c.hisStatus},files=${c.files})`).join(' | ');
    rows2.push([
      r.category, r.studyUid, r.studyDate, r.modality, r.seriesCountDisk, r.totalDicFiles,
      r.pacsPatientId, r.pacsPatientName, r.pacsHisStatus,
      (r.distinctPids || []).join(' | '),
      (r.distinctRawNames || []).join(' | '),
      detail
    ].map(csvCell).join(','));
  }
  fs.writeFileSync(path.join(AUDIT_DIR, 'dicom_study_folder_pid_or_db_mismatches_2months.csv'), rows2.join('\n'));
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
