/**
 * AOSTA HIS EMR Integration & PACS Reconciliation Service
 *
 * Queries AOSTA HIS (`RadTestResultHistoryQB` with `@PatType = '0'` to include
 * General + Corporate OP/IP patients), excludes `ZPATIENT` test registrations,
 * maps procedures to PACS modalities, tags matching PACS studies with HIS metadata,
 * and surfaces unmatched HIS orders as `HIS_PENDING` workflow items.
 */

const DEFAULT_EMR_BASE = 'https://emr.mapims.edu.in/BB15SE';

const QUERY_ENDPOINTS = [
  process.env.HIS_QUERYBUILDER_URL,
  process.env.HIS_EMR_QUERYBUILDER_URL,
  `${DEFAULT_EMR_BASE}/QueryBuilder/wsQueryBuilder.asmx/Getdataset1`,
  'http://emr.mapims.edu.in/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1',
  'http://192.168.103.37/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1',
  'http://172.19.0.1:18080/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1',
  'http://127.0.0.1:18080/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1'
].filter(Boolean);

const FOWEB_ENDPOINTS = [
  process.env.HIS_API_URL,
  `${DEFAULT_EMR_BASE}/FrontOfficeCS/FOWebService.asmx/GetJSONData`,
  'http://emr.mapims.edu.in/BB15SE/FrontOfficeCS/FOWebService.asmx/GetJSONData',
  'http://192.168.103.37/BB15SE/FrontOfficeCS/FOWebService.asmx/GetJSONData',
  'http://172.19.0.1:18080/BB15SE/FrontOfficeCS/FOWebService.asmx/GetJSONData',
  'http://127.0.0.1:18080/BB15SE/FrontOfficeCS/FOWebService.asmx/GetJSONData'
].filter(Boolean);

// Circuit breaker for unreachable endpoints & short snapshot cache
const endpointBlockedUntil = new Map();
const hisSnapshotCache = new Map();
const hisInflightCache = new Map();

function sanitizeSqlParam(val) {
  return String(val ?? '').replace(/'/g, "''").trim();
}

function getTodayIstYmd() {
  const istMs = Date.now() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

function toSqlDate(dateVal) {
  const str = String(dateVal || '').trim();
  if (!str) return toSqlDate(getTodayIstYmd());
  const ymd = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (ymd) return `${String(ymd[2]).padStart(2, '0')}/${String(ymd[3]).padStart(2, '0')}/${ymd[1]}`;
  const mdy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mdy) return `${String(mdy[1]).padStart(2, '0')}/${String(mdy[2]).padStart(2, '0')}/${mdy[3]}`;
  return str;
}

function toIsoYmd(dateVal) {
  const str = String(dateVal || '').trim();
  if (!str) return getTodayIstYmd();
  const ymd = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymd) return `${ymd[1]}-${String(ymd[2]).padStart(2, '0')}-${String(ymd[3]).padStart(2, '0')}`;
  // QueryBuilder REQUEST DATE format: "DD-MM-YYYY HH:MM"
  const dmy = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
  if (dmy) return `${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
  const mdy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mdy) return `${mdy[3]}-${String(mdy[1]).padStart(2, '0')}-${String(mdy[2]).padStart(2, '0')}`;
  return str.slice(0, 10);
}

function extractTimeFromHisDate(dateVal) {
  const m = String(dateVal || '').match(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/);
  return m ? (m[1].length === 5 ? `${m[1]}:00` : m[1]) : '00:00:00';
}

function isFakeZPatient(patientType) {
  const pt = String(patientType || '').trim().toUpperCase().replace(/\s+/g, '');
  return pt.includes('ZPATIENT');
}

function isDummyPhone(num) {
  if (!num) return true;
  const digits = String(num).replace(/[^0-9]/g, '');
  if (digits.length < 10) return true;
  const last10 = digits.slice(-10);
  if (/^(\d)\1{9}$/.test(last10)) return true;
  return ['9000000000', '0000000000', '1234567890', '9876543210'].includes(last10);
}

function normalizePhone(num) {
  const digits = String(num || '').replace(/[^0-9]/g, '');
  if (digits.length < 10) return '';
  const last10 = digits.slice(-10);
  return isDummyPhone(last10) ? '' : last10;
}

function normalizeGender(g) {
  const s = String(g || '').trim().toUpperCase();
  if (s === 'MALE' || s === 'M') return 'M';
  if (s === 'FEMALE' || s === 'F') return 'F';
  return s ? s.slice(0, 1) : '';
}

function parseReqAnchor(rawReqNo) {
  const text = String(rawReqNo || '').replace(/\r?\n/g, ' ');
  if (!text.includes('<')) {
    return { reqNo: text.trim(), taskId: '', reportUrl: '' };
  }
  const labelMatch = text.match(/>([^<]+)</);
  const reqNo = labelMatch ? labelMatch[1].trim() : text.replace(/<[^>]*>/g, '').trim();
  const taskMatch = text.match(/Taskid=([0-9]+)/i);
  const taskId = taskMatch ? taskMatch[1] : '';
  const pathMatch = text.match(/'([^']*RadioPatientResultReport\.aspx[^']*)'/i);
  let reportUrl = '';
  if (pathMatch && pathMatch[1]) {
    const cleanRel = pathMatch[1]
      .trim()
      .replace(/\?\s+/, '?')
      .replace(/^\.\.\//, '')
      .replace(/\s+/g, '%20');
    reportUrl = `${DEFAULT_EMR_BASE}/${cleanRel}`;
  }
  return { reqNo, taskId, reportUrl };
}

function mapHisProcToPacsModalities(procGroup, procName) {
  const g = String(procGroup || '').trim().toUpperCase();
  const p = String(procName || '').trim().toUpperCase();
  if (p.includes('MAMMO') || g === 'MG') return ['MG', 'DX'];
  if (g === 'DX' || g === 'CR' || g === 'X-RAY' || g === 'XRAY') return ['DX', 'CR', 'MG', 'XA', 'RG', 'XR', 'PX'];
  if (g === 'US' || g === 'USG' || g === 'ULTRASOUND') return ['US'];
  if (g === 'CT') return ['CT'];
  if (g === 'MR' || g === 'MRI') return ['MR'];
  if (g === 'FUNCTIONAL TEST') return [];
  if (/\bCT\b|HRCT|NCCT|CECT|CTPA/.test(p)) return ['CT'];
  if (/\bMRI?\b/.test(p)) return ['MR'];
  if (p.includes('USG') || p.includes('ULTRASOUND') || p.includes('DOPPLER')) return ['US'];
  return g ? [g] : [];
}

function pickDisplayModality(procGroup, procName) {
  const mods = mapHisProcToPacsModalities(procGroup, procName);
  return mods.length > 0 ? mods[0] : (String(procGroup || '').trim().toUpperCase() || 'OTHER');
}

function isNonPacsFunctionalOrder(procGroup, procName) {
  const g = String(procGroup || '').trim().toUpperCase();
  if (g === 'FUNCTIONAL TEST') return true;
  const p = String(procName || '').trim().toUpperCase();
  // Pure fee/surcharge add-on items that do not generate independent DICOM studies
  if (/^(?:BED|PORTABLE|FILM|CONTRAST|CD|DVD|ANESTHESIA)\s+(?:X-?RAY\s+)?CHARGES?$/i.test(p)) {
    return true;
  }
  return false;
}

function normalizeHisRow(row) {
  const { reqNo, taskId, reportUrl } = parseReqAnchor(row['REQ NO']);
  const patientName = String(row['PATIENT NAME'] || '')
    .replace(/\s*,\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const regNo = String(row['REG NO'] || '').trim();
  const patientType = String(row['PATIENT TYPE'] || '').trim();
  const rawMobile = String(row['MOBILE'] || '').trim();
  const procGroup = String(row['PROCEDURE GROUP'] || '').trim();
  const procedure = String(row['PROCEDURE'] || '').replace(/\s+/g, ' ').trim();
  const reqDateRaw = String(row['REQUEST DATE'] || '').trim();

  const hisStatus = String(row['STATUS'] || '').trim();
  return {
    regNo,
    visitClass: String(row['IP/OP/OT'] || '').trim(),
    reqNo,
    taskId,
    reqDateRaw,
    studyDate: toIsoYmd(reqDateRaw),
    studyTime: extractTimeFromHisDate(reqDateRaw),
    patientName,
    age: String(row['AGE'] || '').trim(),
    gender: normalizeGender(row['GENDER']),
    patientType,
    isFake: isFakeZPatient(patientType),
    isCancelled: /^\s*CANCEL/i.test(hisStatus),
    sourceName: String(row['SOURCE NAME'] || '').trim(),
    procGroup,
    procedure,
    modality: pickDisplayModality(procGroup, procedure),
    pacsTargetMods: mapHisProcToPacsModalities(procGroup, procedure),
    isNonPacs: isNonPacsFunctionalOrder(procGroup, procedure),
    hisStatus,
    doctorName: String(row['DOCTOR NAME'] || '').trim(),
    hisRadiologist: String(row['RADIOLOGIST'] || '').trim(),
    ward: String(row['WARD'] || '').trim(),
    bedNo: String(row['BED NO'] || '').trim(),
    billNo: String(row['BILL NO'] || '').trim(),
    billDate: String(row['BILL DATE'] || '').trim(),
    rawMobile,
    mobile: normalizePhone(rawMobile),
    reportUrl
  };
}

/**
 * Query AOSTA HIS RadTestResultHistoryQB across date range with short TTL caching.
 */
async function fetchAostaHisSnapshot(fromYmd, toYmd, { timeoutMs = 8000, useCache = true } = {}) {
  const fromIso = toIsoYmd(fromYmd);
  const toIso = toIsoYmd(toYmd || fromIso);
  const cacheKey = `${fromIso}_${toIso}`;
  const now = Date.now();

  if (useCache) {
    const cached = hisSnapshotCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const inflight = hisInflightCache.get(cacheKey);
    if (inflight) {
      return inflight;
    }
  }

  const execPromise = (async () => {
    const sqlFrom = toSqlDate(fromIso);
    const sqlTo = toSqlDate(toIso);
    const strQuery =
      `Use KMCH_Radiology EXEC RadTestResultHistoryQB  ` +
      `@FromDate = '${sanitizeSqlParam(sqlFrom)}' , ` +
      `@ToDate = '${sanitizeSqlParam(sqlTo)}' , ` +
      `@RegNo = '' , @RequestNo = '' , @IPNO = '' , @PatName = '' , ` +
      `@Result = '1' , @Dept = '' , @Doc = '0' , @Proc = '0' , @ProcGroup = '' , ` +
      `@cboType = '1,2,3' , @Status = '0' , @bDiscaintimation = '1' , @Radiologist = '0' , ` +
      `@PatType = '0' `;

    const errors = [];
    for (const endpoint of QUERY_ENDPOINTS) {
      const blockedUntil = endpointBlockedUntil.get(endpoint) || 0;
      if (blockedUntil > Date.now()) continue;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ strQuery, strCon: 'BB_CONSTR' }),
          signal: controller.signal
        });
        clearTimeout(timer);

        if (!res.ok) {
          errors.push(`${endpoint} -> HTTP ${res.status}`);
          endpointBlockedUntil.set(endpoint, Date.now() + 2 * 60 * 1000);
          continue;
        }

        endpointBlockedUntil.delete(endpoint);
        const payload = await res.json();
        let rows = [];
        if (payload && payload.d) {
          rows = typeof payload.d === 'string' ? JSON.parse(payload.d) : payload.d;
        }
        if (!Array.isArray(rows)) rows = [];

        const normalized = rows.map(normalizeHisRow);
        const zPatientRegNos = new Set();
        const patientInfoByRegNo = new Map();
        const realRows = [];
        let zPatientCount = 0;

        for (const r of normalized) {
          if (r.isFake) {
            zPatientCount++;
            if (r.regNo) zPatientRegNos.add(r.regNo);
            if (r.regNo && !patientInfoByRegNo.has(r.regNo)) {
              patientInfoByRegNo.set(r.regNo, {
                patientType: 'ZPATIENT',
                isFake: true,
                mobile: '',
                isDummy: true,
                doctor: r.doctorName,
                name: r.patientName
              });
            }
            continue;
          }

          realRows.push(r);
          if (r.regNo) {
            const existing = patientInfoByRegNo.get(r.regNo);
            if (!existing || (!existing.mobile && r.mobile)) {
              patientInfoByRegNo.set(r.regNo, {
                patientType: r.patientType || existing?.patientType || 'General',
                isFake: false,
                mobile: r.mobile || existing?.mobile || '',
                isDummy: !(r.mobile || existing?.mobile),
                doctor: r.doctorName || existing?.doctor || '',
                name: r.patientName || existing?.name || ''
              });
            }
          }
        }

        const snapshot = {
          available: true,
          endpoint,
          fromIso,
          toIso,
          totalRaw: normalized.length,
          zPatientCount,
          zPatientRegNos,
          patientInfoByRegNo,
          realRows,
          fetchedAt: new Date().toISOString()
        };

        hisSnapshotCache.set(cacheKey, { value: snapshot, expiresAt: Date.now() + 60 * 1000 });
        return snapshot;
      } catch (err) {
        errors.push(`${endpoint} -> ${err.message}`);
        endpointBlockedUntil.set(endpoint, Date.now() + 2 * 60 * 1000);
      }
    }

    return {
      available: false,
      error: errors.join(' | ') || 'AOSTA HIS unavailable',
      fromIso,
      toIso,
      totalRaw: 0,
      zPatientCount: 0,
      zPatientRegNos: new Set(),
      patientInfoByRegNo: new Map(),
      realRows: [],
      fetchedAt: new Date().toISOString()
    };
  })();

  hisInflightCache.set(cacheKey, execPromise);
  try {
    return await execPromise;
  } finally {
    hisInflightCache.delete(cacheKey);
  }
}

/**
 * Reconcile AOSTA HIS orders against PACS studies:
 * 1) Enrich PACS studies with HIS `patientType`, `isFakePatient`, mobile, and order refs.
 * 2) Emit real unmatched HIS imaging orders as `HIS_PENDING` synthetic items (`ZPATIENT` & functional tests excluded).
 */
function parseIsoYmdUtcMs(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toIsoYmd(ymd));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function reconcileHisWithPacsStudies({ pacsStudies = [], hisSnapshot, isXrayStudyFn }) {
  const pacsByPid = new Map();
  for (const s of pacsStudies) {
    const pid = String(s.patientId || '').trim();
    if (!pid) continue;
    if (!pacsByPid.has(pid)) pacsByPid.set(pid, []);
    pacsByPid.get(pid).push(s);
  }

  // Enrich every PACS study with AOSTA HIS knowledge when snapshot succeeded
  if (hisSnapshot && hisSnapshot.available) {
    for (const s of pacsStudies) {
      const pid = String(s.patientId || '').trim();
      if (!pid) continue;

      if (hisSnapshot.zPatientRegNos.has(pid)) {
        s.isFakePatient = true;
        s.patientType = 'ZPATIENT';
      } else {
        const info = hisSnapshot.patientInfoByRegNo.get(pid);
        if (info) {
          if (!s.patientType) s.patientType = info.patientType || 'General';
          if (info.isFake) s.isFakePatient = true;
          if (!s.patientPhone && info.mobile && !isDummyPhone(info.mobile)) {
            s.patientPhone = info.mobile;
          }
        }
      }
    }
  }

  const hisPendingStudies = [];
  let functionalExcludedCount = 0;
  let cancelledExcludedCount = 0;
  let matchedToPacsCount = 0;

  if (hisSnapshot && hisSnapshot.available) {
    // Also attach matching HIS Req/Status to PACS studies and identify pending orders
    for (let idx = 0; idx < hisSnapshot.realRows.length; idx++) {
      const row = hisSnapshot.realRows[idx];
      if (row.isNonPacs) {
        functionalExcludedCount++;
        continue;
      }
      if (row.isCancelled || /^\s*CANCEL/i.test(row.hisStatus || '')) {
        cancelledExcludedCount++;
        continue;
      }

      const hisDateMs = parseIsoYmdUtcMs(row.studyDate);
      const pidStudies = pacsByPid.get(row.regNo) || [];
      const matching = pidStudies.filter(s => {
        if (s.accessionNumber && row.reqNo && String(s.accessionNumber).trim() === String(row.reqNo).trim()) {
          return true;
        }
        const m = String(s.modality || '').trim().toUpperCase();
        if (row.pacsTargetMods.length > 0 && !row.pacsTargetMods.includes(m)) {
          return false;
        }
        if (hisDateMs !== null && s.studyDate) {
          const pacsDateMs = parseIsoYmdUtcMs(s.studyDate);
          if (pacsDateMs !== null && Math.abs(pacsDateMs - hisDateMs) > 2 * 86400000) {
            return false;
          }
        }
        return true;
      });

      if (matching.length > 0) {
        matchedToPacsCount++;
        for (const s of matching) {
          if (!s.hisReqNo) s.hisReqNo = row.reqNo;
          if (!s.hisStatus) s.hisStatus = row.hisStatus;
          if (!s.patientType && row.patientType) s.patientType = row.patientType;
        }
        continue;
      }

      // Unmatched real radiology order -> surface as HIS_PENDING on dashboard
      const syntheticUid = `HIS-${row.reqNo || row.taskId || row.regNo}-${idx}`;
      const synth = {
        studyUid: syntheticUid,
        isHisPending: true,
        workflowStage: 'HIS_PENDING',
        status: 'HIS_PENDING',
        patientId: row.regNo,
        patientName: row.patientName || 'PATIENT',
        age: row.age,
        sex: row.gender,
        patientType: row.patientType || 'General',
        isFakePatient: false,
        modality: row.modality,
        study: row.procedure || 'Ordered Radiology Test',
        procGroup: row.procGroup,
        studyDate: row.studyDate,
        studyTime: row.studyTime,
        accessionNumber: row.reqNo || row.billNo || '',
        referringPhysician: row.doctorName || '',
        finalizedBy: row.hisRadiologist || '',
        institution: row.sourceName || `AOSTA HIS (${row.visitClass || 'OP'})`,
        department: row.visitClass,
        ward: row.ward,
        bedNo: row.bedNo,
        billNo: row.billNo,
        hisReqNo: row.reqNo,
        hisTaskId: row.taskId,
        hisStatus: row.hisStatus,
        hisReportUrl: row.reportUrl,
        patientPhone: row.mobile || '',
        series: '0',
        images: '0',
        hasFinalPdf: false,
        hasFinalDoc: false,
        isStubOrEmpty: false
      };
      synth.isXray = isXrayStudyFn ? Boolean(isXrayStudyFn(synth)) : isXrayProcedure(row.modality, row.procedure);
      hisPendingStudies.push(synth);
    }
  }

  return {
    hisPendingStudies,
    hisSummary: hisSnapshot ? {
      available: hisSnapshot.available,
      endpoint: hisSnapshot.endpoint || '',
      error: hisSnapshot.error || null,
      rawHisTotal: hisSnapshot.totalRaw || 0,
      zPatientExcluded: hisSnapshot.zPatientCount || 0,
      functionalExcluded: functionalExcludedCount,
      cancelledExcluded: cancelledExcludedCount,
      matchedToPacs: matchedToPacsCount,
      pendingNotInPacs: hisPendingStudies.length
    } : null
  };
}

function isXrayProcedure(mod, studyDesc) {
  const m = String(mod || '').trim().toUpperCase();
  if (['DX', 'CR', 'XA', 'MG', 'RG', 'XR', 'PX'].includes(m)) return true;
  if (['CT', 'MR', 'MRI', 'US', 'NM', 'PET', 'ECHO'].includes(m)) return false;
  return /\b(?:X-?RAY|RADIOGRAPH|CHEST XRAY|CHEST PA|CHEST AP|MAMMOGRAM)\b/i.test(String(studyDesc || ''));
}

module.exports = {
  DEFAULT_EMR_BASE,
  QUERY_ENDPOINTS,
  FOWEB_ENDPOINTS,
  toSqlDate,
  toIsoYmd,
  isFakeZPatient,
  isDummyPhone,
  normalizePhone,
  mapHisProcToPacsModalities,
  fetchAostaHisSnapshot,
  reconcileHisWithPacsStudies
};
