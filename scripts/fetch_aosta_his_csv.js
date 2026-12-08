#!/usr/bin/env node
const fsp = require('fs/promises');
const path = require('path');

const EMR_DOMAIN_BASE = 'https://emr.mapims.edu.in/BB15SE';
const PACS_HOST = (process.env.PACS_HOST || 'http://103.102.85.3').replace(/\/+$/, '');

const QUERY_ENDPOINTS = [
  process.env.HIS_EMR_QUERYBUILDER_URL,
  `${EMR_DOMAIN_BASE}/QueryBuilder/wsQueryBuilder.asmx/Getdataset1`,
  'http://emr.mapims.edu.in/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1',
  'http://192.168.103.37/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1',
  'http://172.19.0.1:18080/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1',
  'http://127.0.0.1:18080/BB15SE/QueryBuilder/wsQueryBuilder.asmx/Getdataset1'
].filter(Boolean);

const CSV_COLUMNS = [
  'REG NO',
  'IP/OP/OT',
  'REQ NO',
  'TASK ID',
  'REQUEST DATE',
  'PATIENT NAME',
  'AGE',
  'GENDER',
  'PATIENT TYPE',
  'SOURCE NAME',
  'PROCEDURE GROUP',
  'PROCEDURE',
  'HIS STATUS',
  'DOCTOR NAME',
  'HIS RADIOLOGIST',
  'WARD',
  'BED NO',
  'BILL NO',
  'BILL DATE',
  'MOBILE',
  'DISPATCH REMARKS',
  'FILM USED',
  'REPORT URL',
  'TEST STAGE',
  'PACS STATUS',
  'PACS MODALITY',
  'PACS STUDY NAME',
  'PACS RADIOLOGIST',
  'PACS STUDY COUNT',
  'D_DRIVE_FOLDER',
  'D_DRIVE_FILES',
  'IS XRAY',
  'WHATSAPP STATUS',
  'PACS STUDY UID'
];

function getTodayIstYmd() {
  const istMs = Date.now() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

function shiftYmd(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Convert YYYY-MM-DD (or MM/DD/YYYY) to SQL QueryBuilder MM/DD/YYYY format.
 */
function toSqlDate(dateStr) {
  const s = String(dateStr || '').trim();
  if (!s) return toSqlDate(getTodayIstYmd());
  const ymd = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymd) {
    return `${String(ymd[2]).padStart(2, '0')}/${String(ymd[3]).padStart(2, '0')}/${ymd[1]}`;
  }
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) {
    return `${String(mdy[1]).padStart(2, '0')}/${String(mdy[2]).padStart(2, '0')}/${mdy[3]}`;
  }
  return s;
}

function toIsoYmd(dateStr) {
  const s = String(dateStr || '').trim();
  if (!s) return getTodayIstYmd();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) return `${mdy[3]}-${String(mdy[1]).padStart(2, '0')}-${String(mdy[2]).padStart(2, '0')}`;
  return s;
}

function sanitizeSqlParam(val) {
  return String(val ?? '').replace(/'/g, "''").trim();
}

function isFakeZPatient(patientType) {
  const pt = String(patientType || '').trim().toUpperCase().replace(/\s+/g, '');
  return pt.includes('ZPATIENT');
}

/**
 * Extract clean request number, Task ID, and EMR report URL from QueryBuilder anchor HTML.
 */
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
    reportUrl = `${EMR_DOMAIN_BASE}/${cleanRel}`;
  }

  return { reqNo, taskId, reportUrl };
}

function normalizeRow(row) {
  const { reqNo, taskId, reportUrl } = parseReqAnchor(row['REQ NO']);
  const cleanPatName = String(row['PATIENT NAME'] || '')
    .replace(/\s*,\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    'REG NO': String(row['REG NO'] || '').trim(),
    'IP/OP/OT': String(row['IP/OP/OT'] || '').trim(),
    'REQ NO': reqNo,
    'TASK ID': taskId,
    'REQUEST DATE': String(row['REQUEST DATE'] || '').trim(),
    'PATIENT NAME': cleanPatName,
    'AGE': String(row['AGE'] || '').trim(),
    'GENDER': String(row['GENDER'] || '').trim(),
    'PATIENT TYPE': String(row['PATIENT TYPE'] || '').trim(),
    'SOURCE NAME': String(row['SOURCE NAME'] || '').trim(),
    'PROCEDURE GROUP': String(row['PROCEDURE GROUP'] || '').trim(),
    'PROCEDURE': String(row['PROCEDURE'] || '').replace(/\s+/g, ' ').trim(),
    'HIS STATUS': String(row['STATUS'] || '').trim(),
    'DOCTOR NAME': String(row['DOCTOR NAME'] || '').trim(),
    'HIS RADIOLOGIST': String(row['RADIOLOGIST'] || '').trim(),
    'WARD': String(row['WARD'] || '').trim(),
    'BED NO': String(row['BED NO'] || '').trim(),
    'BILL NO': String(row['BILL NO'] || '').trim(),
    'BILL DATE': String(row['BILL DATE'] || '').trim(),
    'MOBILE': String(row['MOBILE'] || '').trim(),
    'DISPATCH REMARKS': String(row['DISPATCH REMARKS'] || '').trim(),
    'FILM USED': row['FILM USED'] == null ? '' : String(row['FILM USED']).trim(),
    'REPORT URL': reportUrl
  };
}

function isDummyPhone(num) {
  const digits = String(num || '').replace(/[^0-9]/g, '');
  if (digits.length < 10) return true;
  const last10 = digits.slice(-10);
  if (/^(.)\1{9}$/.test(last10) || last10 === '9000000000' || last10 === '9999999999' || last10 === '1234567890') {
    return true;
  }
  return false;
}

function isXrayRow({ modality, procGroup, procedure, pacsStudy }) {
  const mods = [modality, procGroup]
    .map(m => String(m || '').trim().toUpperCase())
    .filter(Boolean);
  for (const mod of mods) {
    if (['DX', 'CR', 'XA', 'MG', 'RG', 'XR', 'PX'].includes(mod)) return true;
  }
  if (mods.some(m => ['CT', 'MR', 'MRI', 'US', 'NM', 'PET', 'ECHO'].includes(m))) {
    return false;
  }
  const combined = `${procedure || ''} ${pacsStudy || ''}`.toUpperCase();
  return /\b(?:X-?RAY|RADIOGRAPH|CHEST XRAY|CHEST PA|CHEST AP|MAMMOGRAM|BED XRAY)\b/i.test(combined);
}

function getWhatsAppEligibility({ stage, isXray, mobile, patientType }) {
  if (isFakeZPatient(patientType)) return 'BLOCKED_ZPATIENT';
  if (isXray) return 'EXCLUDED_XRAY';
  if (stage !== 'FINAL_COMPLETED_DOC' && stage !== 'FINAL_COMPLETED_PDF') {
    return stage === 'WORKING_DRAFT_DOC' ? 'WAIT_DRAFT_NOT_FINAL' : 'WAIT_NOT_FINAL';
  }
  if (isDummyPhone(mobile)) return 'BLOCKED_INVALID_MOBILE';
  return 'ELIGIBLE_TO_SEND';
}

function mapHisProcToPacsModalities(procGroup, procName) {
  const g = String(procGroup || '').trim().toUpperCase();
  const p = String(procName || '').trim().toUpperCase();
  if (p.includes('MAMMO') || g === 'MG') return ['MG', 'DX'];
  if (g === 'DX' || g === 'CR' || g === 'X-RAY' || g === 'XRAY') return ['DX', 'CR', 'MG', 'XA', 'RG', 'XR'];
  if (g === 'US' || g === 'USG' || g === 'ULTRASOUND') return ['US'];
  if (g === 'CT') return ['CT'];
  if (g === 'MR' || g === 'MRI') return ['MR'];
  if (g === 'FUNCTIONAL TEST') return [];
  return [g];
}

async function listPacsReportFolder(studyUid) {
  const url = `${PACS_HOST}/PACS_DATA/Reports/${encodeURIComponent(studyUid)}/`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { folderStatus: `HTTP_${res.status}`, files: [] };

    const html = await res.text();
    const entries = [...html.matchAll(/(\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}\s+[AP]M)\s+(\d+|<dir>)\s+<A HREF="([^"]+)"[^>]*>([^<]+)<\/A>/gi)];
    const files = entries
      .map(m => ({ name: m[4].trim(), size: m[2], modified: m[1] }))
      .filter(f => f.name !== '[To Parent Directory]');
    return { folderStatus: 'HTTP_200', files };
  } catch (err) {
    return { folderStatus: `ERR`, files: [] };
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length || 1) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

/**
 * Fetch AOSTA HIS Radiology rows via KMCH_Radiology.RadTestResultHistoryQB.
 */
async function fetchAostaHisRadiology({
  fromDate,
  toDate,
  regNo = '',
  requestNo = '',
  ipNo = '',
  patName = '',
  procGroup = '',
  cboType = '1,2,3',
  status = '0',
  patType = '0',
  excludeZPatient = true,
  timeoutMs = 15000
} = {}) {
  const sqlFrom = toSqlDate(fromDate);
  const sqlTo = toSqlDate(toDate || fromDate);

  const strQuery =
    `Use KMCH_Radiology EXEC RadTestResultHistoryQB  ` +
    `@FromDate = '${sanitizeSqlParam(sqlFrom)}' , ` +
    `@ToDate = '${sanitizeSqlParam(sqlTo)}' , ` +
    `@RegNo = '${sanitizeSqlParam(regNo)}' , ` +
    `@RequestNo = '${sanitizeSqlParam(requestNo)}' , ` +
    `@IPNO = '${sanitizeSqlParam(ipNo)}' , ` +
    `@PatName = '${sanitizeSqlParam(patName)}' , ` +
    `@Result = '1' , ` +
    `@Dept = '' , ` +
    `@Doc = '0' , ` +
    `@Proc = '0' , ` +
    `@ProcGroup = '${sanitizeSqlParam(procGroup)}' , ` +
    `@cboType = '${sanitizeSqlParam(cboType)}' , ` +
    `@Status = '${sanitizeSqlParam(status)}' , ` +
    `@bDiscaintimation = '1' , ` +
    `@Radiologist = '0' , ` +
    `@PatType = '${sanitizeSqlParam(patType)}' `;

  const errors = [];
  for (const endpoint of QUERY_ENDPOINTS) {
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
        continue;
      }

      const payload = await res.json();
      let rows = [];
      if (payload && payload.d) {
        rows = typeof payload.d === 'string' ? JSON.parse(payload.d) : payload.d;
      }
      if (!Array.isArray(rows)) rows = [];

      const normalized = rows.map(normalizeRow);
      const zPatientCount = normalized.filter(r => isFakeZPatient(r['PATIENT TYPE'])).length;
      const filtered = excludeZPatient
        ? normalized.filter(r => !isFakeZPatient(r['PATIENT TYPE']))
        : normalized;

      return {
        endpoint,
        sqlFrom,
        sqlTo,
        totalRaw: normalized.length,
        zPatientFilteredOut: zPatientCount,
        rows: filtered
      };
    } catch (err) {
      errors.push(`${endpoint} -> ${err.message}`);
    }
  }

  throw new Error(`All AOSTA HIS QueryBuilder endpoints failed: ${errors.join(' | ')}`);
}

function classifyTestStage(matchingStudies, folderMap, procGroup) {
  if (String(procGroup || '').trim().toUpperCase() === 'FUNCTIONAL TEST') {
    return {
      stage: 'NON_PACS_FUNCTIONAL_TEST',
      bestStudy: null,
      folderInfo: { folderStatus: 'N/A', files: [] }
    };
  }

  if (!matchingStudies || matchingStudies.length === 0) {
    return {
      stage: 'PENDING_NOT_IN_PACS',
      bestStudy: null,
      folderInfo: { folderStatus: 'NOT_IN_PACS', files: [] }
    };
  }

  // Prefer study with highest completion state: FINAL+PDF > FINAL+DOC > READ > NEW
  const scored = matchingStudies.map(s => {
    const finStatus = String(s.status || 'NEW').trim().toUpperCase();
    const fInfo = folderMap.get(s.studyUid) || { folderStatus: 'UNKNOWN', files: [] };
    const fNames = fInfo.files.map(f => f.name);
    const hasFinalPdf = fNames.some(n => n.startsWith('Final_') && n.toLowerCase().endsWith('.pdf'));
    const hasFinalDoc = fNames.some(n => n.startsWith('Final_') && n.toLowerCase().endsWith('.doc'));
    const hasDraftDoc = fNames.some(n => !n.startsWith('Final_') && n.toLowerCase().endsWith('.doc'));

    let rank = 0;
    let stage = 'PENDING_NOT_STARTED';
    if (finStatus === 'FINAL' || hasFinalPdf || hasFinalDoc) {
      if (hasFinalPdf) {
        rank = 4;
        stage = 'FINAL_COMPLETED_PDF';
      } else {
        rank = 3;
        stage = 'FINAL_COMPLETED_DOC';
      }
    } else if (finStatus === 'READ' || hasDraftDoc) {
      rank = 2;
      stage = 'WORKING_DRAFT_DOC';
    } else {
      rank = 1;
      stage = 'PENDING_NOT_STARTED';
    }
    return { s, fInfo, rank, stage };
  });

  scored.sort((a, b) => b.rank - a.rank);
  const best = scored[0];
  return {
    stage: best.stage,
    bestStudy: best.s,
    folderInfo: best.fInfo
  };
}

/**
 * Enrich filtered AOSTA HIS rows with live PACS study status + D:\PACS_DATA\Reports\ files.
 */
async function enrichWithPacsAndDDrive(rows, fromDate, toDate) {
  const fromIso = shiftYmd(toIsoYmd(fromDate), -1);
  const toIso = shiftYmd(toIsoYmd(toDate || fromDate), 1);

  const pacsUrl = `${PACS_HOST}/api_pacs.asp?from=${fromIso}&to=${toIso}&limit=3000`;
  const pacsRes = await fetch(pacsUrl);
  if (!pacsRes.ok) {
    throw new Error(`PACS API returned HTTP ${pacsRes.status}`);
  }
  const pacsJson = await pacsRes.json();
  const pacsStudies = Array.isArray(pacsJson.data) ? pacsJson.data : [];

  const pacsByPid = new Map();
  for (const s of pacsStudies) {
    const pid = String(s.patientId || '').trim();
    if (!pid) continue;
    if (!pacsByPid.has(pid)) pacsByPid.set(pid, []);
    pacsByPid.get(pid).push(s);
  }

  // Collect only candidate studies matching patients in our HIS rows
  const candidateUids = new Set();
  for (const row of rows) {
    const pid = row['REG NO'];
    const pStudies = pacsByPid.get(pid) || [];
    const targetMods = mapHisProcToPacsModalities(row['PROCEDURE GROUP'], row['PROCEDURE']);
    for (const s of pStudies) {
      const m = String(s.modality || '').trim().toUpperCase();
      if (targetMods.length === 0 || targetMods.includes(m)) {
        candidateUids.add(s.studyUid);
      }
    }
  }

  const folderMap = new Map();
  await runWithConcurrency([...candidateUids], 20, async (uid) => {
    const info = await listPacsReportFolder(uid);
    folderMap.set(uid, info);
  });

  return rows.map(row => {
    const hisXray = isXrayRow({ procGroup: row['PROCEDURE GROUP'], procedure: row['PROCEDURE'] });

    if (String(row['HIS STATUS'] || '').trim().toUpperCase() === 'CANCELLED') {
      return {
        ...row,
        'TEST STAGE': 'CANCELLED_IN_HIS',
        'PACS STATUS': 'CANCELLED',
        'PACS MODALITY': '',
        'PACS STUDY NAME': '',
        'PACS RADIOLOGIST': '',
        'PACS STUDY COUNT': 0,
        'D_DRIVE_FOLDER': 'N/A',
        'D_DRIVE_FILES': '',
        'IS XRAY': hisXray ? 'YES' : 'NO',
        'WHATSAPP STATUS': 'SKIP_CANCELLED',
        'PACS STUDY UID': ''
      };
    }

    const pStudies = pacsByPid.get(row['REG NO']) || [];
    const targetMods = mapHisProcToPacsModalities(row['PROCEDURE GROUP'], row['PROCEDURE']);
    const matching = targetMods.length > 0
      ? pStudies.filter(s => targetMods.includes(String(s.modality || '').trim().toUpperCase()))
      : [];

    const { stage, bestStudy, folderInfo } = classifyTestStage(matching, folderMap, row['PROCEDURE GROUP']);
    const filesStr = folderInfo.files.map(f => `${f.name} (${f.size}B)`).join(' | ');
    const pacsMod = bestStudy ? (bestStudy.modality || '') : '';
    const pacsStudyName = bestStudy ? (bestStudy.study || '') : '';
    const rowXray = isXrayRow({
      modality: pacsMod,
      procGroup: row['PROCEDURE GROUP'],
      procedure: row['PROCEDURE'],
      pacsStudy: pacsStudyName
    });
    const waStatus = getWhatsAppEligibility({
      stage,
      isXray: rowXray,
      mobile: row['MOBILE'],
      patientType: row['PATIENT TYPE']
    });

    return {
      ...row,
      'TEST STAGE': stage,
      'PACS STATUS': bestStudy ? String(bestStudy.status || '').trim().toUpperCase() : 'NOT_IN_PACS',
      'PACS MODALITY': pacsMod,
      'PACS STUDY NAME': pacsStudyName,
      'PACS RADIOLOGIST': bestStudy ? (bestStudy.finalizedBy || '') : '',
      'PACS STUDY COUNT': matching.length,
      'D_DRIVE_FOLDER': folderInfo.folderStatus,
      'D_DRIVE_FILES': filesStr,
      'IS XRAY': rowXray ? 'YES' : 'NO',
      'WHATSAPP STATUS': waStatus,
      'PACS STUDY UID': bestStudy ? bestStudy.studyUid : ''
    };
  });
}

function escapeCsvCell(val) {
  const s = val == null ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

async function saveRowsToCsv(rows, outputPath) {
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const lines = [
    CSV_COLUMNS.map(escapeCsvCell).join(','),
    ...rows.map(r => CSV_COLUMNS.map(col => escapeCsvCell(r[col])).join(','))
  ];
  await fsp.writeFile(outputPath, lines.join('\n') + '\n', 'utf8');
  return outputPath;
}

function parseCliArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)=(.*)$/);
    if (m) args[m[1]] = m[2];
  }
  return args;
}

if (require.main === module) {
  (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    const fromDate = args.from || getTodayIstYmd();
    const toDate = args.to || fromDate;
    const patType = args.pattype !== undefined ? args.pattype : '0';
    const defaultName = fromDate === toDate
      ? `aosta_his_${fromDate}.csv`
      : `aosta_his_${fromDate}_to_${toDate}.csv`;
    const outPath = path.resolve(args.out || path.join(__dirname, '..', 'exports', defaultName));

    console.log(`[AOSTA HIS] Fetching RadTestResultHistoryQB (${fromDate} -> ${toDate}, @PatType='${patType}', excludeZPatient=true)...`);
    const result = await fetchAostaHisRadiology({
      fromDate,
      toDate,
      regNo: args.regno || '',
      procGroup: args.procgroup || '',
      status: args.status || '0',
      patType,
      excludeZPatient: true
    });

    console.log(`[AOSTA HIS] Endpoint        : ${result.endpoint}`);
    console.log(`[AOSTA HIS] Raw Records     : ${result.totalRaw}`);
    console.log(`[AOSTA HIS] ZPATIENT Removed: ${result.zPatientFilteredOut}`);
    console.log(`[AOSTA HIS] Real Patients   : ${result.rows.length}`);

    const enriched = await enrichWithPacsAndDDrive(result.rows, fromDate, toDate);
    await saveRowsToCsv(enriched, outPath);

    const stageCounts = {};
    for (const r of enriched) {
      stageCounts[r['TEST STAGE']] = (stageCounts[r['TEST STAGE']] || 0) + 1;
    }
    console.log('[AOSTA HIS] Stage Breakdown :', stageCounts);
    console.log(`[AOSTA HIS] Saved CSV       : ${outPath}`);
  })().catch((err) => {
    console.error('[AOSTA HIS ERROR]', err.message);
    process.exit(1);
  });
}

module.exports = {
  EMR_DOMAIN_BASE,
  CSV_COLUMNS,
  isFakeZPatient,
  fetchAostaHisRadiology,
  enrichWithPacsAndDDrive,
  parseReqAnchor,
  normalizeRow,
  saveRowsToCsv
};
