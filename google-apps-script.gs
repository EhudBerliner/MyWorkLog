// ============================================================
//  MyWorkLog – Google Apps Script  v6.19
//  כולל: נעילת LockService + סינון כפילויות מלא + buildDayAttRows מאוחד
//        + sortAttendanceSheet יציב + שימור טלמטריה בעריכה + תיקון אזור זמן
//        + Record_ID אופציונלי בסוף Tasks + תשתית API_KEY מדורגת (כבויה כברירת מחדל)
// ============================================================

const SCRIPT_VERSION    = '6.19';

const SHEET_NAME        = 'WorkLog';
const SHEET_ATTENDANCE  = 'Attendance';
const SHEET_TASKS_LOG   = 'Tasks';
const SHEET_PROJECTS    = 'Projects';
const SHEET_WSTANDARD   = 'WorkStandard';
const SHEET_CLIENTS     = 'Clients';
const SHEET_CLI_PROJ    = 'ClientProjects';

const HEADERS           = ['Timestamp','Report_Date','Report_Time','Category','Description','Project','Record_ID',
                           'GPS_Location','Cluster_Network','Cluster_Hardware','Cluster_PWA','Cluster_Time'];
// Record_ID מתווסף כעמודה חמישית בסוף בלבד — שורות ישנות ללא ID לא מושפעות
const TASK_LOG_HEADERS  = ['Report_Date','משך משימה','Project','Description','Record_ID'];
const PROJECT_HEADERS   = ['Project_Name','Created_At'];
const WSTANDARD_HEADERS = ['Date','WeekDay','Day_Standard_Hours','Notes','Description'];
const CLIENTS_HEADERS   = ['Client_ID','Client_Name','Created_At'];
const CLI_PROJ_HEADERS  = ['Project_ID','Client_ID','Project_Name','Created_At'];

const ATT_HEADERS       = ['Date','Entry','Exit','Duration','Daily Standard','Deviation','Classification','_row_type'];
const ATT_NCOLS         = ATT_HEADERS.length;
const ATT_TYPE_PRIORITY = { summary: 1, single: 1, detail: 2, orphan: 3 };

// ─────────────────────────────────────────────────────────────────────────────
//  אימות מפתח API מדורג (שלב 4)
//  כל עוד ScriptProperty ENFORCE_KEY !== 'true' — הבדיקה עוברת חופשי לשמירת תאימות לאחור
// ─────────────────────────────────────────────────────────────────────────────
function checkApiKey(providedKey) {
  const props = PropertiesService.getScriptProperties();
  const enforce = String(props.getProperty('ENFORCE_KEY') || 'false').toLowerCase() === 'true';
  if (!enforce) return true;

  const expected = String(props.getProperty('API_KEY') || '').trim();
  const received = String(providedKey || '').trim();
  if (!expected) return false;
  return received === expected;
}

// ─────────────────────────────────────────────────────────────────────────────
//  פונקציית העזר לפענוח נתוני טלמטריה מכל מבנה נתונים שנשלח
// ─────────────────────────────────────────────────────────────────────────────
function parseTelemetry(data) {
  var net = data.telemetry_network || data.network || {};
  var hw  = data.telemetry_hardware || data.hardware || {};
  var pwa = data.telemetry_pwa || data.pwa || {};
  var tm  = data.telemetry_time || data.time || {};

  if (typeof net === 'string') { try { net = JSON.parse(net); } catch(e){} }
  if (typeof hw  === 'string') { try { hw  = JSON.parse(hw);  } catch(e){} }
  if (typeof pwa === 'string') { try { pwa = JSON.parse(pwa); } catch(e){} }
  if (typeof tm  === 'string') { try { tm  = JSON.parse(tm);  } catch(e){} }

  var gpsCol = data.gps_location || data.gps || (data.geo_latitude ? `${data.geo_latitude} | ${data.geo_longitude} | ${data.geo_accuracy}` : '');

  var netCol = [
    net.effectiveType || data.network_type || data.client_ip,
    net.rtt !== undefined ? net.rtt : data.network_online,
    net.downlink !== undefined ? net.downlink : '-'
  ].map(v => v !== undefined && v !== "" ? v : '-').join(' | ');

  var hwCol = [
    hw.concurrency || data.device_vendor,
    hw.memory || data.device_model,
    hw.device || data.ua_raw
  ].map(v => v !== undefined && v !== "" ? v : '-').join(' | ');

  var pwaCol = [
    pwa.displayMode || (data.is_pwa_standalone ? 'standalone' : '-'),
    pwa.standalone !== undefined ? (pwa.standalone ? 'PWA' : 'Browser') : data.local_storage_size_kb,
    pwa.swState || data.storage_estimate_usage_bytes || '-'
  ].map(v => v !== undefined && v !== "" ? v : '-').join(' | ');

  var timeCol = [
    tm.timezone || data.client_timezone,
    tm.offset !== undefined ? tm.offset : data.timezone_offset,
    tm.locale || data.app_version || '-'
  ].map(v => v !== undefined && v !== "" ? v : '-').join(' | ');

  return {
    gpsCol: gpsCol,
    netCol: netCol,
    hwCol: hwCol,
    pwaCol: pwaCol,
    timeCol: timeCol
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  doPost - WITH LOCK SERVICE & FULL SERVER-SIDE DEDUPLICATION
// ─────────────────────────────────────────────────────────────────────────────
function doPost(e) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return errResp('server_busy');
  }

  const finish = (msg) => {
    SpreadsheetApp.flush();
    return ok(msg);
  };

  try {
    if (!e || !e.postData || !e.postData.contents) return errResp('No payload');
    const data = JSON.parse(e.postData.contents);

    if (!checkApiKey(data.key)) return errResp('unauthorized');

    if (data.action === 'setDayStandard')      return finish(updateWorkStandard(data.date, data.weekDay, data.stdHours, data.notes||'', data.description||''));
    if (data.action === 'addProject')          return finish(addProject(data.project));
    if (data.action === 'deleteProject')       return finish(deleteProject(data.project));
    if (data.action === 'addClient')           return finish(addClient(data.id, data.name));
    if (data.action === 'deleteClient')        return finish(deleteClient(data.id));
    if (data.action === 'addClientProject')    return finish(addClientProject(data.id, data.clientId, data.name));
    if (data.action === 'deleteClientProject') return finish(deleteClientProject(data.id));
    if (data.action === 'delete')              { deleteById(data.id, data.category, data.report_date); return finish('נמחק'); }
    if (data.action === 'editReport')          return finish(editReport(data));

    const ss   = SpreadsheetApp.getActiveSpreadsheet();
    const main = getOrCreateSheet(ss, SHEET_NAME, HEADERS);

    // חסימת כפילויות מלאה על כל עמודת Record_ID (עמודה 7)
    if (data.id) {
      const targetId = String(data.id).trim();
      const lastRow = main.getLastRow();
      if (targetId && lastRow > 1) {
        const idCol = main.getRange(2, 7, lastRow - 1, 1).getValues();
        for (let i = idCol.length - 1; i >= 0; i--) {
          if (String(idCol[i][0]).trim() === targetId) {
            return ok('נשמר (כפילות סוננה בשרת)');
          }
        }
      }
    }

    const ts = new Date().toLocaleString('he-IL', { timeZone: getAppTz() });
    const tel = parseTelemetry(data);

    main.appendRow([ts, data.report_date||'', data.report_time||'',
      translateCategory(data.category)||'', data.description||'', data.project||'', data.id||'',
      tel.gpsCol, tel.netCol, tel.hwCol, tel.pwaCol, tel.timeCol]);
    autoFormatLastRow(main, HEADERS.length);

    const cat = reverseCategory(String(data.category || ''));
    if (cat === 'entry' || cat === 'exit') rebuildDayAttendance(ss, fmtDateCell(data.report_date));
    if (cat === 'task') updateTasksLog(ss, data);

    return finish('נשמר');
  } catch (err) {
    return errResp(err.toString());
  } finally {
    lock.releaseLock();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  doGet (ללא תקרת 300/500 — מחזיר את כל השורות או מסנן לפי fromDate בלבד)
// ─────────────────────────────────────────────────────────────────────────────
function doGet(e) {
  const params   = (e && e.parameter) || {};
  const action   = params.action || '';
  const fromDate = params.fromDate || '';

  if (!checkApiKey(params.key)) return errResp('unauthorized');

  if (action === 'getWorkStandard') {
    const ss      = SpreadsheetApp.getActiveSpreadsheet();
    const sheet   = getOrCreateSheet(ss, SHEET_WSTANDARD, WSTANDARD_HEADERS);
    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) return jsonResp({ workStandard: [] });
    const rows = sheet.getRange(2, 1, lastRow - 1, 5).getValues();

    let result = rows.map(r => ({
      date: fmtDateCell(r[0]), weekDay: String(r[1] || '').trim(),
      stdHours: parseFloat(r[2]) || 0, notes: String(r[3] || '').trim(),
      description: String(r[4] || '').trim()
    })).filter(r => r.date);

    if (fromDate) {
      result = result.filter(r => r.date >= fromDate);
    }

    return jsonResp({ workStandard: result });
  }

  if (action === 'getProjects') {
    const ss    = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(SHEET_PROJECTS);
    if (!sheet || sheet.getLastRow() <= 1) return jsonResp({ projects: [] });
    return jsonResp({ projects: sheet.getDataRange().getValues().slice(1).map(r => String(r[0]).trim()).filter(Boolean) });
  }

  if (action === 'getReports') {
    const ss    = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet || sheet.getLastRow() <= 1) return jsonResp({ reports: [], projects: [], allSheetIds: [] });

    const allRows     = sheet.getDataRange().getValues().slice(1);
    const allSheetIds = allRows.map(r => String(r[6] || '').trim()).filter(Boolean);

    let reports = allRows.map(r => ({
      timestamp: fmtDateCell(r[0]) || String(r[0] || ''), report_date: fmtDateCell(r[1]),
      report_time: parseTimeCell(r[2]), category: reverseCategory(String(r[3] || '')),
      description: String(r[4] || ''), project: String(r[5] || ''), id: String(r[6] || ''), sent: true
    })).filter(r => r.id && r.report_date);

    if (fromDate) {
      reports = reports.filter(r => r.report_date >= fromDate);
    }

    const pSheet   = ss.getSheetByName(SHEET_PROJECTS);
    const projects = (pSheet && pSheet.getLastRow() > 1)
      ? pSheet.getDataRange().getValues().slice(1).map(r => String(r[0]).trim()).filter(Boolean)
      : [];

    return jsonResp({ reports, projects, allSheetIds });
  }

  if (action === 'rebuildAttendance') {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) return errResp('server_busy');
    try {
      rebuildAllAttendance();
      SpreadsheetApp.flush();
      return ok('Attendance rebuilt');
    } catch (err) {
      return errResp(err.toString());
    } finally {
      lock.releaseLock();
    }
  }

  return jsonResp({ status: 'ok', app: 'MyWorkLog', version: SCRIPT_VERSION });
}

// ─────────────────────────────────────────────────────────────────────────────
//  פונקציות עזר לאזור זמן, סיווג ימים ובניית שורות נוכחות מאוחדות
// ─────────────────────────────────────────────────────────────────────────────
let _cachedSheetTz = null;
function getAppTz() {
  if (!_cachedSheetTz) {
    try {
      _cachedSheetTz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || 'Asia/Jerusalem';
    } catch (e) {
      _cachedSheetTz = 'Asia/Jerusalem';
    }
  }
  return _cachedSheetTz;
}

function getTodayJerusalemStr() {
  return Utilities.formatDate(new Date(), getAppTz(), 'yyyy-MM-dd');
}

function classifyDayNotes(text) {
  if (!text) return 'normal';
  const n = String(text).trim().toLowerCase();
  if (/שבתון|sabbatical|לא זמין|חופשה ממושכת/.test(n)) return 'sabbatical';
  if (/חג|holiday/.test(n)) return 'holiday';
  if (/חופש|vacation|חופשה/.test(n)) return 'vacation';
  if (/מחלה|חלה|חולה|sick|ill/.test(n)) return 'sick';
  return 'normal';
}

function isPaidAbsenceType(dayType) {
  return ['vacation', 'sick', 'holiday', 'sabbatical'].includes(dayType);
}

function fmtHours(h) {
  const m = Math.round((parseFloat(h) || 0) * 60);
  return m > 0 ? fmtMins(m) : '';
}

function buildDayAttRows(dateStr, pairs, openEntry, unmatchedExits, std, todayStr) {
  const stdHours       = parseFloat(std.stdHours) || 0;
  const stdStr         = std.stdStr || '';
  const classification = std.classification || '';
  const stdMins        = Math.round(stdHours * 60);

  const dayType          = classifyDayNotes(classification);
  const isPaidAbsence    = isPaidAbsenceType(dayType);
  const isCompensatedDay = isPaidAbsence && stdMins > 0 && dateStr <= todayStr;

  if (pairs.length === 0 && !openEntry && unmatchedExits.length === 0 && !isCompensatedDay) {
    return [];
  }

  let totalMins = pairs.reduce((s, p) => s + p.durationMins, 0);
  if (isCompensatedDay && totalMins < stdMins) {
    totalMins = stdMins;
  }

  const devMins      = stdMins > 0 ? totalMins - stdMins : null;
  const devStr       = devMins !== null ? fmtDev(devMins) : '';
  const absenceLabel = classification || 'היעדרות מוצדקת';

  const rows = [];

  if (pairs.length === 0 && !openEntry && isCompensatedDay) {
    rows.push([dateStr, absenceLabel, absenceLabel, fmtMins(totalMins), stdStr, devStr, classification, 'single']);
  } else if (pairs.length === 1 && !openEntry) {
    const p = pairs[0];
    rows.push([dateStr, p.entry, p.exit, fmtMins(totalMins), stdStr, devStr, classification, 'single']);
  } else if (pairs.length > 1 || openEntry) {
    const firstEntry = pairs.length > 0 ? pairs[0].entry : openEntry;
    const lastExit   = pairs.length > 0 ? pairs[pairs.length - 1].exit : '';
    rows.push([dateStr, firstEntry, lastExit, fmtMins(totalMins), stdStr, devStr, classification, 'summary']);
    for (const p of pairs) {
      rows.push([dateStr, p.entry, p.exit, fmtMins(p.durationMins), '', '', '', 'detail']);
    }
    if (openEntry) {
      rows.push([dateStr, openEntry, '⏳ פתוח', '', '', '', '', 'detail']);
    }
  }

  // מחוץ לענפי ה-if/else — תופס יציאות יתומות גם כשאין זוגות ואין כניסה פתוחה
  unmatchedExits.forEach(ex => {
    rows.push([dateStr, '⚠️ חסרה כניסה', ex, '', stdStr, devStr, classification, 'orphan']);
  });

  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Attendance
// ─────────────────────────────────────────────────────────────────────────────
function getStdForDate(ss, dateStr) {
  const sh = ss.getSheetByName(SHEET_WSTANDARD);
  if (!sh || sh.getLastRow() <= 1) return { stdHours: 0, stdStr: '', classification: '' };
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues();
  for (const r of rows) {
    if (fmtDateCell(r[0]) === dateStr) {
      const h     = parseFloat(r[2]) || 0;
      const notes = String(r[3] || '').trim();
      const desc  = String(r[4] || '').trim();
      return {
        stdHours: h,
        stdStr: fmtHours(h),
        classification: [notes, desc].filter(Boolean).join(' — ')
      };
    }
  }
  return { stdHours: 0, stdStr: '', classification: '' };
}

function toMins(t) {
  if (!t) return 0;
  const p = String(t).split(':');
  return parseInt(p[0] || 0, 10) * 60 + parseInt(p[1] || 0, 10);
}

function fmtMins(m) {
  if (!m || m <= 0) return '';
  return pad(Math.floor(m / 60)) + ':' + pad(m % 60);
}

function fmtDev(d) {
  if (d === 0) return '00:00';
  const sign = d > 0 ? '+' : '-', abs = Math.abs(d);
  return sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60);
}

function getPairsForDate(ss, dateStr) {
  const sh = ss.getSheetByName(SHEET_NAME);
  if (!sh || sh.getLastRow() <= 1) return { pairs: [], openEntry: null, unmatchedExits: [] };

  const entries = new Set();
  const exits   = new Set();
  const seenIds = new Set();

  sh.getDataRange().getValues().slice(1).forEach(r => {
    if (fmtDateCell(r[1]) !== dateStr) return;

    const id = String(r[6] || '').trim();
    if (id && seenIds.has(id)) return;
    if (id) seenIds.add(id);

    const cat = reverseCategory(String(r[3] || ''));
    const t   = parseTimeCell(r[2]);
    if (!t) return;

    if (cat === 'entry') entries.add(t);
    else if (cat === 'exit') exits.add(t);
  });

  const arrEntries = Array.from(entries).sort();
  const arrExits   = Array.from(exits).sort();

  const pairs = [], usedExits = new Set();
  for (const en of arrEntries) {
    const ex = arrExits.find(x => x >= en && !usedExits.has(x));
    if (ex) {
      usedExits.add(ex);
      const dur = toMins(ex) - toMins(en);
      if (dur > 0) pairs.push({ entry: en, exit: ex, durationMins: dur });
    }
  }

  const pairedEntries  = new Set(pairs.map(p => p.entry));
  const pairedExits    = new Set(pairs.map(p => p.exit));
  const openEntry      = arrEntries.find(e => !pairedEntries.has(e)) || null;
  const unmatchedExits = arrExits.filter(x => !pairedExits.has(x));

  return { pairs, openEntry, unmatchedExits };
}

function deleteAttendanceRowsForDate(sheet, dateStr) {
  if (sheet.getLastRow() <= 1) return;
  const vals = sheet.getDataRange().getValues();
  for (let i = vals.length - 1; i >= 1; i--) {
    if (fmtDateCell(vals[i][0]) === dateStr) sheet.deleteRow(i + 1);
  }
}

function rebuildDayAttendance(ss, dateStr) {
  if (!dateStr) return;
  const sheet = getOrCreateAttSheet(ss);
  deleteAttendanceRowsForDate(sheet, dateStr);
  SpreadsheetApp.flush();

  const { pairs, openEntry, unmatchedExits } = getPairsForDate(ss, dateStr);
  const std      = getStdForDate(ss, dateStr);
  const todayStr = getTodayJerusalemStr();

  const newRows = buildDayAttRows(dateStr, pairs, openEntry, unmatchedExits, std, todayStr);
  if (newRows.length === 0) return;

  let insertBefore = -1;
  if (sheet.getLastRow() > 1) {
    const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, ATT_NCOLS).getValues();
    for (let i = 0; i < data.length; i++) {
      const rowDate = fmtDateCell(data[i][0]);
      const rowType = String(data[i][7] || data[i][6]);
      if ((rowType === 'single' || rowType === 'summary' || rowType === 'orphan') && rowDate > dateStr) {
        insertBefore = i + 2;
        break;
      }
    }
  }

  let writeRow;
  if (insertBefore !== -1) {
    sheet.insertRowsBefore(insertBefore, newRows.length);
    writeRow = insertBefore;
  } else {
    writeRow = sheet.getLastRow() + 1;
  }

  const targetRange = sheet.getRange(writeRow, 1, newRows.length, ATT_NCOLS);
  targetRange.setBackground(null)
             .setFontColor(null)
             .setFontWeight('normal')
             .setFontStyle('normal');
  targetRange.setValues(newRows);
  formatAttRows(sheet, writeRow, newRows);

  sortAttendanceSheet(sheet);
}

function rebuildAllAttendance() {
  const ss       = SpreadsheetApp.getActiveSpreadsheet();
  const main     = ss.getSheetByName(SHEET_NAME);
  const dateMap  = {};
  const seenIds  = new Set();
  const todayStr = getTodayJerusalemStr();

  if (main && main.getLastRow() > 1) {
    const worklogRows = main.getDataRange().getValues().slice(1);
    worklogRows.forEach(r => {
      const id = String(r[6] || '').trim();
      if (id && seenIds.has(id)) return;
      if (id) seenIds.add(id);

      const cat = reverseCategory(String(r[3] || ''));
      const d   = fmtDateCell(r[1]);
      const t   = parseTimeCell(r[2]);
      if (!d || !t) return;

      if (!dateMap[d]) dateMap[d] = { entries: new Set(), exits: new Set() };

      if (cat === 'entry') dateMap[d].entries.add(t);
      else if (cat === 'exit') dateMap[d].exits.add(t);
    });
  }

  const wss    = ss.getSheetByName(SHEET_WSTANDARD);
  const stdMap = {};
  if (wss && wss.getLastRow() > 1) {
    wss.getRange(2, 1, wss.getLastRow() - 1, 5).getValues().forEach(r => {
      const d = fmtDateCell(r[0]);
      if (!d) return;
      const h              = parseFloat(r[2]) || 0;
      const notes          = String(r[3] || '').trim();
      const desc           = String(r[4] || '').trim();
      const classification = [notes, desc].filter(Boolean).join(' — ');

      stdMap[d] = {
        stdHours: h,
        stdStr: fmtHours(h),
        classification
      };

      const isPaidAbsence = isPaidAbsenceType(classifyDayNotes(classification));
      if (isPaidAbsence && h > 0 && d <= todayStr && !dateMap[d]) {
        dateMap[d] = { entries: new Set(), exits: new Set() };
      }
    });
  }

  const allRows = [];

  Object.keys(dateMap).sort().forEach(dateStr => {
    const arrEntries = Array.from(dateMap[dateStr].entries).sort();
    const arrExits   = Array.from(dateMap[dateStr].exits).sort();

    const pairs = [], usedExits = new Set();
    arrEntries.forEach(en => {
      const ex = arrExits.find(x => x >= en && !usedExits.has(x));
      if (ex) {
        usedExits.add(ex);
        const dur = toMins(ex) - toMins(en);
        if (dur > 0) pairs.push({ entry: en, exit: ex, durationMins: dur });
      }
    });

    const pairedEntries  = new Set(pairs.map(p => p.entry));
    const pairedExits    = new Set(pairs.map(p => p.exit));
    const openEntry      = arrEntries.find(e => !pairedEntries.has(e)) || null;
    const unmatchedExits = arrExits.filter(x => !pairedExits.has(x));

    const std     = stdMap[dateStr] || { stdHours: 0, stdStr: '', classification: '' };
    const dayRows = buildDayAttRows(dateStr, pairs, openEntry, unmatchedExits, std, todayStr);
    dayRows.forEach(row => allRows.push(row));
  });

  const sheet = getOrCreateAttSheet(ss);
  if (sheet.getLastRow() > 1) sheet.deleteRows(2, sheet.getLastRow() - 1);

  if (allRows.length > 0) {
    const targetRange = sheet.getRange(2, 1, allRows.length, ATT_NCOLS);
    targetRange.setBackground(null)
               .setFontColor(null)
               .setFontWeight('normal')
               .setFontStyle('normal');
    targetRange.setValues(allRows);
    formatAttRows(sheet, 2, allRows);
  }

  sortAttendanceSheet(sheet);
}

function getOrCreateAttSheet(ss) {
  let sh = ss.getSheetByName(SHEET_ATTENDANCE);
  if (!sh) {
    sh = ss.insertSheet(SHEET_ATTENDANCE);
    sh.setFrozenRows(1);
  }
  const hRange = sh.getRange(1, 1, 1, ATT_NCOLS);
  hRange.setValues([ATT_HEADERS]);
  hRange.setFontWeight('bold');
  hRange.setBackground('#1a1d27');
  hRange.setFontColor('#4ade80');
  [120, 90, 90, 90, 100, 110, 160, 0].forEach((w, i) => { if (w > 0) sh.setColumnWidth(i + 1, w); });
  sh.hideColumns(ATT_NCOLS);
  sh.getRange(2, 1, Math.max(5000, sh.getLastRow()), 1).setNumberFormat('@STRING@');
  return sh;
}

function formatAttRows(sheet, startRow, rows) {
  rows.forEach((r, i) => {
    const sr    = startRow + i;
    const type  = r[7];
    const range = sheet.getRange(sr, 1, 1, ATT_NCOLS);

    if (type === 'summary') {
      range.setFontWeight('bold');
      range.setBackground('#1a1d27');
      range.setFontColor('#4ade80');
    } else if (type === 'detail') {
      range.setBackground('#f0f4f8');
      range.setFontColor('#555555');
      range.setFontStyle('italic');
      range.setFontWeight('normal');
    } else if (type === 'orphan') {
      range.setBackground('#fff3cd');
      range.setFontColor('#856404');
      range.setFontStyle('italic');
      range.setFontWeight('normal');
    } else {
      if (sr % 2 === 0) range.setBackground('#f8f9fa');
    }

    const dev = String(r[5]);
    if (dev) {
      const cell = sheet.getRange(sr, 6);
      if (dev.startsWith('+'))      cell.setFontColor('#22c55e');
      else if (dev.startsWith('-')) cell.setFontColor('#ef4444');
      else                          cell.setFontColor(null);
    }
  });
}

/**
 * ממיינת את גיליון Attendance לפי (תאריך -> סוג שורה -> שעת כניסה -> שעת יציאה)
 * שומרת על summary/single מעל detail ומעל orphan באותו יום; רצה רק כשנמצא אי-סדר
 */
function sortAttendanceSheet(attSheet) {
  const lastRow = attSheet.getLastRow();
  if (lastRow <= 1) return;

  const range = attSheet.getRange(2, 1, lastRow - 1, ATT_NCOLS);
  const rows  = range.getValues();

  const compareRows = (a, b) => {
    const da = fmtDateCell(a[0]);
    const db = fmtDateCell(b[0]);
    if (da !== db) return da < db ? -1 : 1;

    const pa = ATT_TYPE_PRIORITY[String(a[7] || '').trim()] || 9;
    const pb = ATT_TYPE_PRIORITY[String(b[7] || '').trim()] || 9;
    if (pa !== pb) return pa - pb;

    const ta = parseTimeCell(a[1]);
    const tb = parseTimeCell(b[1]);
    if (ta !== tb) return ta < tb ? -1 : 1;

    const ea = parseTimeCell(a[2]);
    const eb = parseTimeCell(b[2]);
    return ea < eb ? -1 : ea > eb ? 1 : 0;
  };

  let needsSort = false;
  for (let i = 1; i < rows.length; i++) {
    if (compareRows(rows[i - 1], rows[i]) > 0) {
      needsSort = true;
      break;
    }
  }
  if (!needsSort) return;

  rows.sort(compareRows);
  range.setBackground(null)
       .setFontColor(null)
       .setFontWeight('normal')
       .setFontStyle('normal');
  range.setValues(rows);
  formatAttRows(attSheet, 2, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
//  editReport (שימור טלמטריה מקורית + בניית Attendance בעריכת קטגוריה/תאריך)
// ─────────────────────────────────────────────────────────────────────────────
function editReport(data) {
  if (!data.id) return 'no id';
  const ss   = SpreadsheetApp.getActiveSpreadsheet();
  const main = ss.getSheetByName(SHEET_NAME);
  if (!main || main.getLastRow() <= 1) return 'no sheet';

  const hasIncomingTel = !!(
    data.telemetry_network || data.network ||
    data.telemetry_hardware || data.hardware ||
    data.telemetry_pwa || data.pwa ||
    data.telemetry_time || data.time ||
    data.gps_location || data.gps || data.geo_latitude
  );
  const tel  = hasIncomingTel ? parseTelemetry(data) : null;
  const rows = main.getDataRange().getValues();

  for (let i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][6]).trim() === String(data.id).trim()) {
      const existing = rows[i];
      const ts       = existing[0];
      const oldDate  = fmtDateCell(existing[1]) || fmtDateCell(data.old_date);
      const oldCat   = reverseCategory(String(existing[3] || ''));
      const newDate  = fmtDateCell(data.report_date);
      const newCat   = reverseCategory(String(data.category || ''));

      const telCols = tel
        ? [tel.gpsCol, tel.netCol, tel.hwCol, tel.pwaCol, tel.timeCol]
        : [
            existing[7]  !== undefined ? existing[7]  : '',
            existing[8]  !== undefined ? existing[8]  : '',
            existing[9]  !== undefined ? existing[9]  : '',
            existing[10] !== undefined ? existing[10] : '',
            existing[11] !== undefined ? existing[11] : ''
          ];

      main.getRange(i + 1, 1, 1, HEADERS.length).setValues([[
        ts,
        data.report_date || '',
        data.report_time || '',
        translateCategory(newCat) || '',
        data.description || '',
        data.project     || '',
        data.id,
        ...telCols
      ]]);

      const touchesAttendance = (
        oldCat === 'entry' || oldCat === 'exit' ||
        newCat === 'entry' || newCat === 'exit'
      );
      if (touchesAttendance) {
        const datesToRebuild = new Set([newDate, oldDate].filter(Boolean));
        datesToRebuild.forEach(d => rebuildDayAttendance(ss, d));
      }
      return 'updated';
    }
  }

  const ts2     = new Date().toLocaleString('he-IL', { timeZone: getAppTz() });
  const telNew  = parseTelemetry(data);
  const newCat2 = reverseCategory(String(data.category || ''));

  main.appendRow([ts2, data.report_date||'', data.report_time||'',
    translateCategory(newCat2)||'', data.description||'', data.project||'', data.id||'',
    telNew.gpsCol, telNew.netCol, telNew.hwCol, telNew.pwaCol, telNew.timeCol]);
  autoFormatLastRow(main, HEADERS.length);
  if (newCat2 === 'entry' || newCat2 === 'exit') rebuildDayAttendance(ss, fmtDateCell(data.report_date));
  return 'appended';
}

function deleteById(id, category, report_date) {
  const targetId = String(id || '').trim();
  if (!targetId) return;

  const ss   = SpreadsheetApp.getActiveSpreadsheet();
  const main = ss.getSheetByName(SHEET_NAME);

  const datesToRebuild = new Set();
  const paramCat = reverseCategory(String(category || ''));
  let shouldCleanTasks = (paramCat === 'task');

  if ((paramCat === 'entry' || paramCat === 'exit') && report_date) {
    datesToRebuild.add(fmtDateCell(report_date));
  }

  if (main && main.getLastRow() > 1) {
    const data = main.getDataRange().getValues();
    for (let i = data.length - 1; i >= 1; i--) {
      if (String(data[i][6]).trim() === targetId) {
        const rowCat  = reverseCategory(String(data[i][3] || ''));
        const rowDate = fmtDateCell(data[i][1]);
        if ((rowCat === 'entry' || rowCat === 'exit') && rowDate) datesToRebuild.add(rowDate);
        if (rowCat === 'task') shouldCleanTasks = true;
        main.deleteRow(i + 1);
      }
    }
  }

  if (shouldCleanTasks) {
    const tSheet = ss.getSheetByName(SHEET_TASKS_LOG);
    if (tSheet && tSheet.getLastRow() > 1) {
      const tRows = tSheet.getDataRange().getValues();
      for (let i = tRows.length - 1; i >= 1; i--) {
        if (tRows[i].length > 4 && String(tRows[i][4] || '').trim() === targetId) {
          tSheet.deleteRow(i + 1);
        }
      }
    }
  }

  datesToRebuild.forEach(d => {
    if (d) rebuildDayAttendance(ss, d);
  });
}

function updateWorkStandard(date, weekDay, stdHours, notes, description) {
  if (!date) return 'no date';
  const dateStr = String(date).trim();
  const ss      = SpreadsheetApp.getActiveSpreadsheet();
  const sheet   = getOrCreateSheet(ss, SHEET_WSTANDARD, WSTANDARD_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    const col = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < col.length; i++) {
      if (fmtDateCell(col[i][0]) === dateStr) {
        sheet.getRange(i + 2, 1).setNumberFormat('@STRING@');
        sheet.getRange(i + 2, 1, 1, 5).setValues([[dateStr, weekDay||'', Number(stdHours)||0, notes||'', description||'']]);
        rebuildDayAttendance(ss, dateStr);
        return 'updated';
      }
    }
  }
  const newRow = sheet.getLastRow() + 1;
  sheet.getRange(newRow, 1).setNumberFormat('@STRING@');
  sheet.getRange(newRow, 1, 1, 5).setValues([[dateStr, weekDay||'', Number(stdHours)||0, notes||'', description||'']]);
  autoFormatLastRow(sheet, WSTANDARD_HEADERS.length);
  rebuildDayAttendance(ss, dateStr);
  return 'added';
}

function updateTasksLog(ss, data) {
  const sheet = getOrCreateSheet(ss, SHEET_TASKS_LOG, TASK_LOG_HEADERS);
  sheet.appendRow([data.report_date||'', data.report_time||'', data.project||'', data.description||'', data.id||'']);
  autoFormatLastRow(sheet, TASK_LOG_HEADERS.length);
}

function addProject(name) {
  if (!name || !name.trim()) return 'empty';
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getOrCreateSheet(ss, SHEET_PROJECTS, PROJECT_HEADERS);
  if (sheet.getLastRow() > 1 && sheet.getDataRange().getValues().slice(1).some(r => String(r[0]).trim().toLowerCase() === name.trim().toLowerCase())) return 'exists';
  sheet.appendRow([name.trim(), new Date().toLocaleString('he-IL', { timeZone: getAppTz() })]);
  autoFormatLastRow(sheet, PROJECT_HEADERS.length);
  return 'added';
}

function deleteProject(name) {
  if (!name) return 'no name';
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_PROJECTS);
  if (!sheet || sheet.getLastRow() <= 1) return 'no sheet';
  const rows = sheet.getDataRange().getValues();
  for (let i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]).trim().toLowerCase() === name.trim().toLowerCase()) sheet.deleteRow(i + 1);
  }
  return 'deleted';
}

function addClient(id, name) {
  if (!id || !name || !name.trim()) return 'empty';
  const ss = SpreadsheetApp.getActiveSpreadsheet(), sheet = getOrCreateSheet(ss, SHEET_CLIENTS, CLIENTS_HEADERS);
  if (sheet.getLastRow() > 1 && sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().some(r => String(r[0]).trim() === id)) return 'exists';
  sheet.appendRow([id, name.trim(), new Date().toLocaleString('he-IL', { timeZone: getAppTz() })]);
  autoFormatLastRow(sheet, CLIENTS_HEADERS.length);
  return 'added';
}

function deleteClient(id) {
  if (!id) return 'no id';
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  deleteRowById(ss, SHEET_CLIENTS, id, 0);
  const pSheet = ss.getSheetByName(SHEET_CLI_PROJ);
  if (pSheet && pSheet.getLastRow() > 1) {
    const rows = pSheet.getRange(2, 1, pSheet.getLastRow() - 1, 2).getValues();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][1]).trim() === id) pSheet.deleteRow(i + 2);
    }
  }
  return 'deleted';
}

function addClientProject(id, clientId, name) {
  if (!id || !clientId || !name || !name.trim()) return 'empty';
  const ss = SpreadsheetApp.getActiveSpreadsheet(), sheet = getOrCreateSheet(ss, SHEET_CLI_PROJ, CLI_PROJ_HEADERS);
  if (sheet.getLastRow() > 1 && sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().some(r => String(r[0]).trim() === id)) return 'exists';
  sheet.appendRow([id, clientId, name.trim(), new Date().toLocaleString('he-IL', { timeZone: getAppTz() })]);
  autoFormatLastRow(sheet, CLI_PROJ_HEADERS.length);
  addProject(name.trim());
  return 'added';
}

function deleteClientProject(id) {
  if (!id) return 'no id';
  deleteRowById(SpreadsheetApp.getActiveSpreadsheet(), SHEET_CLI_PROJ, id, 0);
  return 'deleted';
}

function setupSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const setup = (name, headers, widths) => {
    const sh = getOrCreateSheet(ss, name, headers);
    widths.forEach((w, i) => sh.setColumnWidth(i + 1, w));
    return sh;
  };
  setup(SHEET_WSTANDARD, WSTANDARD_HEADERS, [120, 100, 170, 200, 220]);
  setup(SHEET_CLIENTS,   CLIENTS_HEADERS,   [180, 220, 200]);
  setup(SHEET_CLI_PROJ,  CLI_PROJ_HEADERS,  [180, 180, 220, 200]);

  // הוספת כותרת Record_ID בעמודה 5 בגיליון Tasks אם אינה קיימת (ללא נגיעה בשורות ישנות)
  const tSheet = ss.getSheetByName(SHEET_TASKS_LOG);
  if (tSheet) {
    const e1 = tSheet.getRange(1, 5);
    if (!String(e1.getValue() || '').trim()) {
      e1.setValue('Record_ID').setFontWeight('bold');
    }
  }

  const wsSheet = ss.getSheetByName(SHEET_WSTANDARD);
  if (wsSheet) {
    wsSheet.getRange(2, 1, Math.max(5000, wsSheet.getLastRow()), 1).setNumberFormat('@STRING@');
    const lastR = wsSheet.getLastRow();
    if (lastR > 1) {
      const dateCol = wsSheet.getRange(2, 1, lastR - 1, 1).getValues();
      const fixed   = dateCol.map(r => [fmtDateCell(r[0]) || r[0]]);
      wsSheet.getRange(2, 1, lastR - 1, 1).setNumberFormat('@STRING@').setValues(fixed);
    }
  }

  getOrCreateAttSheet(ss);
  SpreadsheetApp.getUi().alert(
    `MyWorkLog v${SCRIPT_VERSION} — גיליונות מוכנים!\n\n` +
    'כדי לשמור על כתובת ה-Web App הקיימת:\n' +
    'Deploy → Manage deployments → Edit → New version → Deploy'
  );
}

function setupWorkStandard() { setupSheets(); }

function deleteRowById(ss, sheetName, id, col) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() <= 1) return;
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, col + 1).getValues();
  for (let i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][col]).trim() === id) sheet.deleteRow(i + 2);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  פונקציות עזר (משוחזרות — ההדבקה שלך נקטעה באמצע fmtDateCell; בדוק תאימות לפני דריסה)
// ─────────────────────────────────────────────────────────────────────────────
function fmtDateCell(v) {
  if (!v) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    return Utilities.formatDate(v, getAppTz(), 'yyyy-MM-dd');
  }
  const s = String(v).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = s.match(/^(\d{1,2})[\/\.](\d{1,2})[\/\.](\d{4})/);
  if (dmy) return `${dmy[3]}-${pad(dmy[2])}-${pad(dmy[1])}`;
  return s;
}

function parseTimeCell(v) {
  if (!v) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    return Utilities.formatDate(v, getAppTz(), 'HH:mm');
  }
  const s = String(v).trim(), hms = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (hms) return hms[1].padStart(2, '0') + ':' + hms[2];
  const n = parseFloat(s);
  if (!isNaN(n) && n >= 0 && n < 1) {
    const tot = Math.round(n * 1440);
    return String(Math.floor(tot / 60)).padStart(2, '0') + ':' + String(tot % 60).padStart(2, '0');
  }
  const dm = s.match(/(\d{1,2}):(\d{2})/);
  if (dm) return dm[1].padStart(2, '0') + ':' + dm[2];
  return s;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function translateCategory(cat) {
  const c = String(cat || '').trim().toLowerCase();
  const map = { entry: 'כניסה', exit: 'יציאה', task: 'משימה' };
  return map[c] || cat || '';
}

function reverseCategory(val) {
  const s = String(val || '').trim();
  const low = s.toLowerCase();
  if (low === 'entry' || s.startsWith('כניסה')) return 'entry';
  if (low === 'exit'  || s.startsWith('יציאה')) return 'exit';
  if (low === 'task'  || s.startsWith('משימה')) return 'task';
  return low;
}

function getOrCreateSheet(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function autoFormatLastRow(sheet, numCols) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  const range = sheet.getRange(lastRow, 1, 1, numCols);
  range.setFontWeight('normal').setVerticalAlignment('middle');
}

function jsonResp(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function ok(msg) {
  return jsonResp({ status: 'ok', message: msg });
}

function errResp(msg) {
  return jsonResp({ status: 'error', message: String(msg) });
}

// ─────────────────────────────────────────────────────────────────────────────
function fmtDateCell(v) {
  if (!v) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jerusalem',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(v);
    const yp = parts.find(p => p.type === 'year').value;
    const mp = parts.find(p => p.type === 'month').value;
    const dp = parts.find(p => p.type === 'day').value;
    return `${yp}-${mp}-${dp}`;
  }
  const s = String(v).trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slash) {
    let p1 = parseInt(slash[1], 10);
    let p2 = parseInt(slash[2], 10);
    let yr = parseInt(slash[3], 10);
    if (yr < 100) yr += (yr < 50 ? 2000 : 1900);
    let day, mon;
    if (p1 > 12) { day = p1; mon = p2; }
    else if (p2 > 12) { day = p2; mon = p1; }
    else { day = p1; mon = p2; }
    return `${yr}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  const dot = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (dot) {
    let day = parseInt(dot[1], 10), mon = parseInt(dot[2], 10), yr = parseInt(dot[3], 10);
    if (yr < 100) yr += (yr < 50 ? 2000 : 1900);
    return `${yr}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return s;
}

function parseTimeCell(v) {
  if (!v) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    return Utilities.formatDate(v, getAppTz(), 'HH:mm');
  }
  const s = String(v).trim(), hms = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (hms) return hms[1].padStart(2, '0') + ':' + hms[2];
  const n = parseFloat(s);
  if (!isNaN(n) && n >= 0 && n < 1) {
    const tot = Math.round(n * 1440);
    return String(Math.floor(tot / 60)).padStart(2, '0') + ':' + String(tot % 60).padStart(2, '0');
  }
  const dm = s.match(/(\d{1,2}):(\d{2})/);
  if (dm) return dm[1].padStart(2, '0') + ':' + dm[2];
  return s;
}

function pad(n)       { return String(n).padStart(2, '0'); }
function ok(msg)      { return ContentService.createTextOutput(JSON.stringify({ status: 'ok', message: msg })).setMimeType(ContentService.MimeType.JSON); }
function errResp(msg) { return ContentService.createTextOutput(JSON.stringify({ status: 'error', message: String(msg) })).setMimeType(ContentService.MimeType.JSON); }
function jsonResp(o)  { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function getOrCreateSheet(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.setFrozenRows(1);
    headers.forEach((_, i) => sheet.setColumnWidth(i + 1, i >= 2 ? 200 : 130));
  }
  const hRow = sheet.getRange(1, 1, 1, headers.length);
  hRow.setValues([headers]);
  hRow.setFontWeight('bold');
  hRow.setBackground('#1a1d27');
  hRow.setFontColor('#4ade80');
  sheet.setFrozenRows(1);
  return sheet;
}

function autoFormatLastRow(sheet, colCount) {
  const r = sheet.getLastRow();
  if (r % 2 === 0) sheet.getRange(r, 1, 1, colCount).setBackground('#f8f9fa');
}

function translateCategory(c) { return { entry: 'כניסה', exit: 'יציאה', task: 'משימה' }[c] || c; }
function reverseCategory(h)   { const k = String(h || '').trim(); return { 'כניסה': 'entry', 'יציאה': 'exit', 'משימה': 'task' }[k] || k; }
