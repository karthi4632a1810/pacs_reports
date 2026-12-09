/**
 * DICOM Study Folder Integrity & Multi-Patient Collision Guard
 *
 * Inspects /PACS_DATA/Images/<studyUid>/ headers via lightweight HTTP Range requests
 * (< 8 KB per file) before WhatsApp report dispatch to prevent sending:
 *  1. MULTI_PATIENT_DICOM_FOLDER — 2+ distinct patients saved inside the same StudyInstanceUID folder
 *  2. DICOM_PACS_NAME_MISMATCH   — DICOM patient name on disk contradicts PACS DB study patientName
 *  3. DICOM_SWAPPED_NAME_AND_PID — DICOM PatientName & PatientID are swapped (e.g. "6217533" / "MANIVANNAN")
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFileSync } = require('child_process');

const RAW_PACS_HOST = process.env.PACS_HOST || '103.102.85.3';
let PARSED_PACS;
try {
  PARSED_PACS = /^https?:\/\//i.test(RAW_PACS_HOST)
    ? new URL(RAW_PACS_HOST)
    : new URL('http://' + RAW_PACS_HOST);
} catch (_) {
  PARSED_PACS = new URL('http://103.102.85.3');
}

const PACS_HOST = PARSED_PACS.hostname;
const PACS_PORT = parseInt(process.env.PACS_PORT || PARSED_PACS.port || '80', 10);

const dicomAgent = new http.Agent({ keepAlive: true, maxSockets: 12 });
const integrityCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;

function httpGet(reqPath, headers = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: PACS_HOST, port: PACS_PORT, path: reqPath, method: 'GET', headers, agent: dicomAgent, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', reject);
    req.end();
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
      isDir,
      href: m[3],
      name: m[4]
    });
  }
  return entries;
}

const LONG_VRS = /^(OB|OW|OF|SQ|UC|UR|UT|UN|OD|OL|OV|SV|UV)$/;
const TARGET_TAGS = {
  '0002,0010': 'tsUid',
  '0008,0020': 'studyDate',
  '0008,0030': 'studyTime',
  '0008,0060': 'modality',
  '0008,1030': 'studyDesc',
  '0008,103e': 'seriesDesc',
  '0010,0010': 'patName',
  '0010,0020': 'patId'
};

function parseDicomChunk(buf, state = null, baseOffset = 0) {
  const hasDicm = baseOffset === 0 && buf.length > 136 && buf.slice(128, 132).toString('ascii') === 'DICM';
  const out = state
    ? state.out
    : { hasDicm, tsUid: '', studyDate: '', studyTime: '', modality: '', studyDesc: '', seriesDesc: '', patName: '', patId: '' };

  let explicit = state ? state.explicit : true;
  let inMeta = state ? state.inMeta : hasDicm;
  let undefSqDepth = state ? state.undefSqDepth : 0;
  let pos = state ? state.startRel : (hasDicm ? 132 : 0);
  let needOffset = null;
  let steps = 0;

  while (pos + 8 <= buf.length && steps < 2000) {
    steps++;
    const grp = buf.readUInt16LE(pos);
    const elem = buf.readUInt16LE(pos + 2);

    if (grp === 0xfffe) {
      const len = buf.readUInt32LE(pos + 4);
      if (elem === 0xe000) {
        if (len === 0xffffffff) {
          pos += 8;
          continue;
        }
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
      if (elem === 0xe0dd && undefSqDepth > 0) undefSqDepth--;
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
        if (grp >= 0x0008 && grp <= 0x0028) {
          explicit = false;
          len = buf.readUInt32LE(pos + 4);
          valOffset = pos + 8;
        } else {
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

    if (key === '7fe0,0010') break;
    if (vr === 'SQ' || len === 0xffffffff) {
      if (len === 0xffffffff) {
        undefSqDepth++;
        pos = valOffset;
        continue;
      }
      const nextAbs = baseOffset + valOffset + len;
      if (valOffset + len > buf.length) {
        needOffset = nextAbs;
        break;
      }
      pos = valOffset + len;
      continue;
    }

    if (valOffset + len > buf.length) {
      needOffset = (undefSqDepth === 0 && grp <= 0x0020 && len < 16384)
        ? baseOffset + pos
        : baseOffset + valOffset + len;
      break;
    }

    if (undefSqDepth === 0 && TARGET_TAGS[key] && len > 0 && len < 512) {
      out[TARGET_TAGS[key]] = buf.slice(valOffset, valOffset + len).toString('utf8').replace(/\0/g, '').trim();
    }

    pos = valOffset + len;
    if (undefSqDepth === 0 && grp > 0x0010 && (out.patName || out.patId)) break;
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
    return { patName: '', patId: '' };
  }
  let res = parseDicomChunk(r1.body, null, 0);
  let jumps = 0;
  let cursor = res.needOffset;
  let state = res.state;
  while (!res.out.patName && cursor && jumps < 4) {
    jumps++;
    const r2 = await httpGet(fileHref, { Range: `bytes=${cursor}-${cursor + 32767}` });
    if (r2.status !== 200 && r2.status !== 206) break;
    state.startRel = 0;
    res = parseDicomChunk(r2.body, state, cursor);
    cursor = res.needOffset;
    state = res.state;
  }
  return res.out;
}

function selectFilesToProbe(files) {
  if (files.length <= 8) return files;
  const picks = new Set([0, 1, files.length - 2, files.length - 1, Math.floor(files.length / 2)]);
  const seenTs = new Set();
  const seenPfx = new Set();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const pfx = f.name.split('.').slice(0, -3).join('.') || f.name.slice(0, 14);
    if (!seenPfx.has(pfx) && seenPfx.size < 12) {
      seenPfx.add(pfx);
      picks.add(i);
      if (i > 0) picks.add(i - 1);
    }
    if (!seenTs.has(f.ts) && seenTs.size < 12) {
      seenTs.add(f.ts);
      picks.add(i);
    }
  }
  return Array.from(picks)
    .filter((i) => i >= 0 && i < files.length)
    .sort((a, b) => a - b)
    .slice(0, 20)
    .map((i) => files[i]);
}

// ---------- Safe Identity Normalization (never strips "BABY"/"SHREE"/"DR." when alone) ----------
function normalizePersonTokens(raw) {
  let s = String(raw || '').toUpperCase().replace(/\^+/g, ' ');
  s = s.replace(/\b\d+\s*(YRS?|YEARS?|MTHS?|MONTHS?|DAYS?|WKS?|WEEKS?)\b/g, ' ');
  s = s.replace(/\b\d{1,3}\s*[\/\\-]\s*[MF]\b/g, ' ');
  s = s.replace(/\b[MF]\s*[\/\\-]\s*\d{1,3}\b/g, ' ');
  s = s.replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const stripped = s
    .replace(/\b(MRS|MR|MS|MISS|SMT|SRI|SHREE|DR|MASTER|MAST|BABY|B\/O|C\/O|W\/O|S\/O|D\/O|LATE|MHC|FEMALE|MALE|EMERGENCY|URGENT|STAT|PORTABLE|BEDSIDE|VIP|OLD|NEW|REPEAT|REVIEW|MLC|RTA|ICU|OPD|IPD|WARD)\b/g, ' ')
    .replace(/[0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = stripped.length >= 2 ? stripped : s.replace(/[^A-Z0-9]/g, '');
  return base.replace(/\s+/g, ' ').trim();
}

function compactName(raw) {
  return normalizePersonTokens(raw).replace(/\s+/g, '');
}

function phoneticKey(raw) {
  let s = compactName(raw);
  if (!s) return '';
  return s
    .replace(/([A-Z])\1+/g, '$1')
    .replace(/PH/g, 'F')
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

function normalizePid(pid) {
  return String(pid || '').replace(/\0/g, '').trim().replace(/^0+/, '');
}

function isRealNumericUhid(pid) {
  const p = normalizePid(pid);
  return /^\d{5,9}$/.test(p);
}

function isSamePerson(nameA, nameB, pidA = '', pidB = '') {
  const ca = compactName(nameA);
  const cb = compactName(nameB);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (phoneticKey(nameA) === phoneticKey(nameB)) return true;

  const pA = normalizePid(pidA);
  const pB = normalizePid(pidB);
  const bothRealDiffPids = isRealNumericUhid(pA) && isRealNumericUhid(pB) && pA !== pB;

  if (!bothRealDiffPids && ca.length >= 4 && cb.length >= 4 && (ca.includes(cb) || cb.includes(ca))) {
    return true;
  }

  const distC = levenshtein(ca, cb);
  const simC = 1 - distC / Math.max(ca.length, cb.length);
  const pa = phoneticKey(nameA);
  const pb = phoneticKey(nameB);
  const simP = 1 - levenshtein(pa, pb) / Math.max(pa.length, pb.length, 1);
  const sim = Math.max(simC, simP);

  // Only tolerate fuzzy typos if both don't contradict each other's 7-digit UHID
  if (!bothRealDiffPids && Math.min(ca.length, cb.length) >= 4 && sim >= 0.72) {
    return true;
  }
  return false;
}

async function fetchSeriesFiles(studyUid) {
  const seriesList = [];
  try {
    const r1 = await httpGet(`/PACS_DATA/Images/${encodeURIComponent(studyUid)}/`);
    if (r1.status === 200) {
      const entries = parseIisDir(r1.body.toString('utf8'));
      const directDics = entries.filter((e) => !e.isDir && /\.(dic|dcm)$/i.test(e.name));
      if (directDics.length) seriesList.push({ seriesUid: '_ROOT_', files: directDics });
      for (const d of entries.filter((e) => e.isDir)) {
        const r2 = await httpGet(d.href);
        if (r2.status !== 200) continue;
        const dics = parseIisDir(r2.body.toString('utf8')).filter((f) => !f.isDir && /\.(dic|dcm)$/i.test(f.name));
        if (dics.length) seriesList.push({ seriesUid: d.name, files: dics });
      }
      return seriesList;
    }
  } catch (_) {}

  // Fallback to ZEROFOOTPRINT getStudy.aspx if virtual folder differs
  try {
    const rGs = await httpGet(`/ZEROFOOTPRINT/getStudy.aspx?StudyUID=${encodeURIComponent(studyUid)}`);
    if (rGs.status === 200) {
      const data = JSON.parse(rGs.body.toString('utf8'));
      for (const ser of data.seriesList || []) {
        const files = [];
        for (const inst of ser.instanceList || []) {
          let p = String(inst.imageId || '').replace(/^https?:\/\/[^/]+/, '').replace(/^[0-9.]+(?::\d+)?/, '');
          if (!p.startsWith('/')) p = '/' + p;
          files.push({ ts: '', isDir: false, href: p, name: p.split('/').pop() });
        }
        if (files.length) seriesList.push({ seriesUid: ser.seriesUid || 'SERIES', files });
      }
    }
  } catch (_) {}

  return seriesList;
}

/**
 * Verify DICOM headers inside D:\PACS_DATA\Images\<studyUid>\ against PACS study metadata.
 */
async function verifyStudyDicomIntegrity(studyUid, expectedPatientName = '', expectedPatientId = '', options = {}) {
  const cacheKey = `${studyUid}|${expectedPatientName}|${expectedPatientId}`;
  if (!options.bypassCache) {
    const cached = integrityCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
  }

  let result;
  try {
    const seriesList = await fetchSeriesFiles(studyUid);
    const probes = [];
    for (const ser of seriesList) {
      for (const f of selectFilesToProbe(ser.files)) {
        probes.push({ seriesUid: ser.seriesUid, file: f });
      }
    }

    if (probes.length === 0) {
      result = {
        valid: true,
        status: 'SKIPPED_NO_DICOM',
        reason: 'No DICOM .dic files found on IIS Images path',
        seriesCount: seriesList.length,
        probedFiles: 0,
        clusters: []
      };
    } else {
      // Concurrency-limited read (6 at a time)
      const obs = [];
      let ptr = 0;
      await Promise.all(
        Array.from({ length: Math.min(6, probes.length) }, async () => {
          while (ptr < probes.length) {
            const p = probes[ptr++];
            const tags = await readDicomMeta(p.file.href).catch(() => ({ patName: '', patId: '' }));
            if (tags.patName || tags.patId) {
              obs.push({
                seriesUid: p.seriesUid,
                fileName: p.file.name,
                ts: p.file.ts,
                patName: tags.patName || '',
                patId: tags.patId || '',
                normPid: normalizePid(tags.patId),
                studyDesc: tags.studyDesc || ''
              });
            }
          }
        })
      );

      if (obs.length === 0) {
        result = {
          valid: true,
          status: 'SKIPPED_UNPARSED',
          reason: 'No readable DICOM PatientName/ID headers',
          seriesCount: seriesList.length,
          probedFiles: probes.length,
          clusters: []
        };
      } else {
        // Group distinct identities
        const clusters = [];
        for (const o of obs) {
          let hit = clusters.find((c) => {
            const nameMatch = o.patName && c.repName && isSamePerson(c.repName, o.patName, c.repPid, o.normPid);
            const pidMatch = o.normPid && c.pids.includes(o.normPid);
            if (nameMatch && (!isRealNumericUhid(o.normPid) || !isRealNumericUhid(c.repPid) || pidMatch)) return true;
            if (pidMatch && !nameMatch && !o.patName) return true;
            return false;
          });
          if (!hit) {
            hit = {
              repName: o.patName,
              repPid: o.normPid,
              rawNames: new Set(),
              pids: [],
              seriesUids: new Set(),
              files: 0
            };
            clusters.push(hit);
          }
          if (o.patName) hit.rawNames.add(o.patName);
          if (o.normPid && !hit.pids.includes(o.normPid)) hit.pids.push(o.normPid);
          hit.seriesUids.add(o.seriesUid);
          hit.files++;
        }

        const realNumericUhids = new Set(obs.map((o) => o.normPid).filter(isRealNumericUhid));
        const expName = String(expectedPatientName || '').trim();
        const expPid = normalizePid(expectedPatientId);

        const formattedClusters = clusters.map((c) => ({
          name: c.repName,
          pids: c.pids,
          files: c.files,
          seriesCount: c.seriesUids.size,
          rawNames: Array.from(c.rawNames)
        }));

        // Check 1: 2+ different patients (or 2+ different 5-9 digit UHIDs) inside the same StudyUID folder
        if (clusters.length > 1 || realNumericUhids.size > 1) {
          const summary = formattedClusters
            .map((c) => `${c.name || '?'} (ID:${c.pids.join('/') || '?'}, ${c.files} files)`)
            .join(' VS ');
          result = {
            valid: false,
            status: 'MULTI_PATIENT_DICOM_FOLDER',
            reason: `Study folder contains DICOM files for multiple patients: ${summary}`,
            seriesCount: seriesList.length,
            probedFiles: obs.length,
            clusters: formattedClusters
          };
        } else {
          const c = clusters[0];
          const dicomName = c.repName || '';
          const dicomPid = c.repPid || '';

          // Check 2: Swapped Name & UHID inside DICOM or PACS (e.g. PatientName="6217533", PatientID="MANIVANNAN")
          const dicomSwappedVsPacs =
            expName &&
            expPid &&
            compactName(dicomName) === compactName(expPid) &&
            isSamePerson(dicomPid, expName);
          const fieldsInverted =
            (/^\d{5,9}$/.test(normalizePid(dicomName)) && /^[A-Z.\s]{3,}$/i.test(dicomPid)) ||
            (/^\d{5,9}$/.test(normalizePid(expName)) && /^[A-Z.\s]{3,}$/i.test(expPid));
          const isSwapped = dicomSwappedVsPacs || fieldsInverted;

          if (isSwapped) {
            result = {
              valid: false,
              status: 'DICOM_SWAPPED_NAME_AND_PID',
              reason: `DICOM PatientName ("${dicomName}") and PatientID ("${dicomPid}") are swapped compared to PACS ("${expName}" / "${expPid}")`,
              seriesCount: seriesList.length,
              probedFiles: obs.length,
              clusters: formattedClusters
            };
          } else if (expName && dicomName && !isSamePerson(dicomName, expName, dicomPid, expPid)) {
            // Check 3: Single DICOM patient disagrees with PACS DB study record (e.g. Chellammal vs SHARMILA, PRIYA vs PRINCY)
            result = {
              valid: false,
              status: 'DICOM_PACS_NAME_MISMATCH',
              reason: `DICOM patient "${dicomName}" (ID:${dicomPid || '?'}) does not match PACS study patient "${expName}" (ID:${expPid || '?'})`,
              seriesCount: seriesList.length,
              probedFiles: obs.length,
              clusters: formattedClusters
            };
          } else {
            const hasPidWarning = Boolean(expPid && dicomPid && expPid !== dicomPid);
            result = {
              valid: true,
              status: hasPidWarning ? 'OK_WITH_PID_WARNING' : 'OK',
              reason: hasPidWarning
                ? `Name matches "${expName}", DICOM PatientID ("${dicomPid}") differs from PACS ("${expPid}")`
                : 'DICOM headers match PACS patient cleanly',
              seriesCount: seriesList.length,
              probedFiles: obs.length,
              clusters: formattedClusters
            };
          }
        }
      }
    }
  } catch (err) {
    result = {
      valid: true,
      status: 'CHECK_ERROR_FAIL_OPEN',
      reason: `DICOM integrity probe skipped: ${err.message}`,
      seriesCount: 0,
      probedFiles: 0,
      clusters: []
    };
  }

  integrityCache.set(cacheKey, { result, expiresAt: Date.now() + CACHE_TTL_MS });
  if (integrityCache.size > 2000) {
    const oldest = integrityCache.keys().next().value;
    integrityCache.delete(oldest);
  }
  return result;
}

function parseReportHeaderIdentity(layoutText = '') {
  let docName = '';
  let docPid = '';
  const nm =
    layoutText.match(/Patient\s+Name:\s*([^\n\r]+?)(?:\s{3,}|Study\s+Date|$)/i) ||
    layoutText.match(/Patient\s+Name:\s*([^\n\r]+)/i);
  if (nm) {
    const val = nm[1].replace(/Age\/\s*Sex:[\s\S]*/i, '').replace(/Study\s+Date[\s\S]*/i, '').trim();
    if (val && !val.includes(':')) docName = val;
  }
  const pm = layoutText.match(/Patient\s+ID:\s*([^\s\n\r]+)/i);
  if (pm) {
    const val = pm[1].trim();
    if (val && !/^(Accession|Study|Referring|E-Sign|Age)/i.test(val)) docPid = val;
  }
  return { docName, docPid };
}

function extractPdfLayoutText(pdfPath) {
  try {
    return execFileSync('pdftotext', ['-layout', pdfPath, '-'], { timeout: 6000 }).toString('utf8');
  } catch (_) {
    return '';
  }
}

function convertDocToTempPdf(docPath, outDir) {
  const sofficeBin = fs.existsSync('/usr/bin/soffice')
    ? '/usr/bin/soffice'
    : (fs.existsSync('/usr/bin/libreoffice') ? '/usr/bin/libreoffice' : null);
  if (!sofficeBin || !fs.existsSync(docPath)) return null;
  const loProfile = path.join(outDir, 'lo_prof');
  fs.mkdirSync(loProfile, { recursive: true });
  try {
    execFileSync(
      sofficeBin,
      [`-env:UserInstallation=file://${loProfile}`, '--headless', '--convert-to', 'pdf', '--outdir', outDir, docPath],
      { timeout: 15000 }
    );
    const outPdf = path.join(outDir, path.basename(docPath).replace(/\.doc$/i, '.pdf'));
    return fs.existsSync(outPdf) ? outPdf : null;
  } catch (_) {
    return null;
  }
}

function evaluateIdentityAgainstExpected(docName, docPid, expectedName, expectedPid) {
  const expName = String(expectedName || '').trim();
  const expPid = normalizePid(expectedPid);
  const dName = String(docName || '').trim();
  const dPid = normalizePid(docPid);

  const invertedDoc = /^\d{5,9}$/.test(dPid ? normalizePid(dName) : '') && /^[A-Z.\s]{3,}$/i.test(dPid);
  const invertedExp = /^\d{5,9}$/.test(expPid ? normalizePid(expName) : '') && /^[A-Z.\s]{3,}$/i.test(expPid);
  const swappedCross =
    expName && expPid && dName && dPid && compactName(dName) === compactName(expPid) && isSamePerson(dPid, expName);

  if (invertedDoc || invertedExp || swappedCross) {
    return {
      matched: false,
      status: 'REPORT_DOC_SWAPPED_NAME_AND_PID',
      reason: `Swapped Patient Name ("${dName || expName}") and Patient ID ("${dPid || expPid}")`
    };
  }

  if (!dName && !dPid) {
    return { matched: true, status: 'SKIPPED_NO_HEADER_FIELDS', reason: 'Report header contains no Patient Name/ID fields' };
  }

  const nameOk = !expName || !dName || isSamePerson(dName, expName, dPid, expPid);
  const pidOk = !isRealNumericUhid(expPid) || !isRealNumericUhid(dPid) || dPid === expPid;

  if (!nameOk) {
    return {
      matched: false,
      status: 'REPORT_DOC_PATIENT_MISMATCH',
      reason: `Report document belongs to "${dName}" (ID:${dPid || '?'}) instead of expected patient "${expName}" (ID:${expPid || '?'})`
    };
  }
  if (!pidOk) {
    return {
      matched: false,
      status: 'REPORT_DOC_PID_MISMATCH',
      reason: `Report UHID "${dPid}" (${dName}) does not match expected patient UHID "${expPid}" (${expName})`
    };
  }
  return {
    matched: true,
    status: 'OK',
    reason: `Report header matches "${dName || expName}" (ID:${dPid || expPid || '?'})`
  };
}

async function listRemoteReportFiles(studyUid) {
  const results = [];
  try {
    const rRoot = await httpGet(`/PACS_DATA/Reports/${encodeURIComponent(studyUid)}/`);
    if (rRoot.status !== 200) return results;
    const html = rRoot.body.toString('utf8').replace(/&#x7b;/gi, '{').replace(/&#x7d;/gi, '}');
    const entries = parseIisDir(html);
    for (const e of entries) {
      if (!e.isDir && /\.(doc|pdf)$/i.test(e.name)) {
        results.push({ href: e.href.replace(/\{/g, '%7B').replace(/\}/g, '%7D'), name: e.name, isFinal: /^Final_/i.test(e.name) });
      }
    }
    for (const d of entries.filter((x) => x.isDir)) {
      const subHref = d.href.replace(/\{/g, '%7B').replace(/\}/g, '%7D');
      const rSub = await httpGet(subHref);
      if (rSub.status !== 200) continue;
      const subEntries = parseIisDir(rSub.body.toString('utf8').replace(/&#x7b;/gi, '{').replace(/&#x7d;/gi, '}'));
      for (const se of subEntries) {
        if (!se.isDir && /\.(doc|pdf)$/i.test(se.name)) {
          results.push({ href: se.href.replace(/\{/g, '%7B').replace(/\}/g, '%7D'), name: `${d.name}/${se.name}`, isFinal: /^Final_/i.test(se.name) });
        }
      }
    }
  } catch (_) {}
  // Prioritize Final_ files first
  return results.sort((a, b) => (b.isFinal ? 1 : 0) - (a.isFinal ? 1 : 0));
}

/**
 * Verify Final_<uid>.doc/.pdf patient header directly (used for WhatsApp dispatch).
 * If primary Final doc mismatches (e.g., folder holds 2 patients' reports), searches
 * all files inside /PACS_DATA/Reports/<studyUid>/ to pick a matching Final report if present.
 */
async function verifyStudyReportIdentity(studyUid, expectedPatientName = '', expectedPatientId = '', options = {}) {
  const safeStudy = String(studyUid || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const reportDir = options.reportDir || path.join(__dirname, 'storage', 'reports');
  const localPdfPath = path.join(reportDir, `Final_${safeStudy}.pdf`);
  const localDocPath = path.join(reportDir, `Final_${safeStudy}.doc`);

  let layoutText = fs.existsSync(localPdfPath) ? extractPdfLayoutText(localPdfPath) : '';
  if (!layoutText && fs.existsSync(localDocPath)) {
    const tmpDir = path.join('/tmp', `pacs_repchk_${safeStudy}_${Date.now()}`);
    await fsp.mkdir(tmpDir, { recursive: true });
    try {
      const convPdf = convertDocToTempPdf(localDocPath, tmpDir);
      if (convPdf) layoutText = extractPdfLayoutText(convPdf);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const primary = parseReportHeaderIdentity(layoutText);
  const evalPrimary = evaluateIdentityAgainstExpected(primary.docName, primary.docPid, expectedPatientName, expectedPatientId);
  if (evalPrimary.matched) {
    return {
      valid: true,
      status: evalPrimary.status,
      reason: evalPrimary.reason,
      docName: primary.docName,
      docPid: primary.docPid,
      replacedFromMatchedSource: false
    };
  }

  // Primary doc mismatched — search PACS_DATA/Reports/<studyUid>/ for any Final file matching Patient Name + UHID
  const remoteFiles = await listRemoteReportFiles(studyUid);
  const seenCandidates = new Set();
  for (const rf of remoteFiles) {
    if (!rf.isFinal || seenCandidates.has(rf.href)) continue;
    seenCandidates.add(rf.href);
    const tmpDir = path.join('/tmp', `pacs_repmatch_${safeStudy}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    await fsp.mkdir(tmpDir, { recursive: true });
    try {
      const resp = await httpGet(rf.href, {}, 12000);
      if (resp.status !== 200 || !resp.body || resp.body.length < 400) continue;
      const isDoc = /\.doc$/i.test(rf.name);
      const localCand = path.join(tmpDir, isDoc ? 'cand.doc' : 'cand.pdf');
      await fsp.writeFile(localCand, resp.body);
      const candPdf = isDoc ? convertDocToTempPdf(localCand, tmpDir) : localCand;
      if (!candPdf) continue;
      const candText = extractPdfLayoutText(candPdf);
      const candHdr = parseReportHeaderIdentity(candText);
      const candEval = evaluateIdentityAgainstExpected(candHdr.docName, candHdr.docPid, expectedPatientName, expectedPatientId);
      if (candEval.matched && candEval.status === 'OK') {
        await fsp.copyFile(candPdf, localPdfPath);
        if (isDoc) await fsp.copyFile(localCand, localDocPath);
        return {
          valid: true,
          status: 'MATCHED_ALTERNATE_FINAL_DOC',
          reason: `Selected matching report "${rf.name}" for ${candHdr.docName} (ID:${candHdr.docPid})`,
          docName: candHdr.docName,
          docPid: candHdr.docPid,
          matchedFile: rf.name,
          replacedFromMatchedSource: true
        };
      }
    } catch (_) {
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    valid: false,
    status: evalPrimary.status,
    reason: evalPrimary.reason,
    docName: primary.docName,
    docPid: primary.docPid,
    replacedFromMatchedSource: false
  };
}

module.exports = {
  verifyStudyDicomIntegrity,
  verifyStudyReportIdentity,
  parseReportHeaderIdentity,
  isSamePerson,
  normalizePersonTokens
};
