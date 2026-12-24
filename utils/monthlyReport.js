const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const nodemailer = require('nodemailer');
const ExcelJS = require('exceljs');
const { parseSheetDateTime } = require('./liveSheetSync');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const PROJECT_ROOT = path.resolve(__dirname, '..');

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

/**
 * Check if today (in IST UTC+5:30) is the last calendar day of the month (28/29/30/31 auto-handled)
 */
function isLastDayOfMonthIST(dateObj = new Date()) {
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const nowIst = new Date(dateObj.getTime() + istOffsetMs);
    const tomorrowIst = new Date(nowIst.getTime() + 24 * 60 * 60 * 1000);
    return nowIst.getUTCMonth() !== tomorrowIst.getUTCMonth();
}

/**
 * Resolve YYYY-MM target month from prompt or default to current IST month
 */
function resolveTargetMonth(inputStr = null) {
    const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const curY = istNow.getUTCFullYear();
    const curM = istNow.getUTCMonth() + 1;

    if (!inputStr) {
        return `${curY}-${String(curM).padStart(2, '0')}`;
    }

    const str = String(inputStr).trim().toLowerCase();

    // Exact YYYY-MM
    let m = str.match(/\b(20\d{2})[-\/](\d{1,2})\b/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;

    // "last month" / "previous month"
    if (/\b(last\s+month|previous\s+month|magcha\s+mahina)\b/i.test(str)) {
        const d = new Date(Date.UTC(curY, curM - 2, 1));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    }

    // Named month e.g. "december", "nov 2026", "november"
    const monthMap = {
        jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
        apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
        aug: 8, august: 8, sep: 9, sept: 9, september: 9,
        oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
    };
    const rx = new RegExp(`\\b(${Object.keys(monthMap).join('|')})(?:\\s+(20\\d{2}))?\\b`, 'i');
    m = str.match(rx);
    if (m) {
        const mm = monthMap[m[1].toLowerCase()];
        const yy = m[2] ? parseInt(m[2], 10) : curY;
        return `${yy}-${String(mm).padStart(2, '0')}`;
    }

    return `${curY}-${String(curM).padStart(2, '0')}`;
}

/**
 * Fetch and aggregate full-month metrics directly from Master Google Sheet across all 27 active tabs
 */
async function buildMonthlyReportData(yearMonth = null) {
    const targetYM = resolveTargetMonth(yearMonth); // "2026-12"
    const [yearStr, monthStr] = targetYM.split('-');
    const yearNum = parseInt(yearStr, 10);
    const monthNum = parseInt(monthStr, 10);
    const monthName = MONTH_NAMES[monthNum - 1] || monthStr;
    const monthLabel = `${monthName} ${yearNum}`;

    const spreadsheetId = process.env.GOOGLE_SHEET_ID;
    let keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || 'service_account.json';
    if (!path.isAbsolute(keyPath)) keyPath = path.resolve(PROJECT_ROOT, keyPath);

    const campaigns = JSON.parse(
        fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8')
    ).filter(c => !c.disabled);

    const auth = new google.auth.GoogleAuth({
        keyFile: keyPath,
        scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
    });
    const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });

    const ranges = campaigns.map(c => `'${c.sheet.replace(/'/g, "''")}'!A:R`);
    const res = await sheets.spreadsheets.values.batchGet({ spreadsheetId, ranges });
    const valueRanges = res.data.valueRanges || [];

    const targetPrefix = `${targetYM}-`;
    const globalActiveDates = new Set();
    const rawPerCamp = [];

    for (let i = 0; i < campaigns.length; i++) {
        const c = campaigns[i];
        const rows = (valueRanges[i] && valueRanges[i].values) || [];
        let domain = c.url || 'N/A';
        try { domain = new URL(c.url).hostname; } catch (e) {}

        const passedDates = new Set();
        const leadsPerDate = {};
        let totalLeads = 0;
        let cdbVerified = 0;

        for (let r = 1; r < rows.length; r++) {
            const row = rows[r];
            if (!row || !row[0]) continue;
            const dt = parseSheetDateTime(row[0]);
            if (!dt || !dt.isoDate.startsWith(targetPrefix)) continue;

            const leadId = (row[9] || '').trim();
            if (leadId && !/^(—|-|N\/A|INVALID|TEST|DUPLICATE|CKM)/i.test(leadId)) {
                totalLeads++;
                passedDates.add(dt.isoDate);
                leadsPerDate[dt.isoDate] = (leadsPerDate[dt.isoDate] || 0) + 1;
                globalActiveDates.add(dt.isoDate);
                if (String(row[13] || '').toUpperCase() === 'TRUE' || (row[10] || '').trim()) {
                    cdbVerified++;
                }
            }
        }

        rawPerCamp.push({
            id: c.id,
            name: c.name,
            sheet: c.sheet,
            url: c.url,
            domain,
            totalLeads,
            passedDates,
            leadsPerDate,
            cdbVerified
        });
    }

    const sortedActiveDates = Array.from(globalActiveDates).sort();
    const activeDays = sortedActiveDates.length;
    const firstDate = sortedActiveDates[0] || `${targetYM}-01`;
    const lastDate = sortedActiveDates[sortedActiveDates.length - 1] || firstDate;

    const totalLeadsAll = rawPerCamp.reduce((sum, c) => sum + c.totalLeads, 0);
    let totalPossibleCampDays = activeDays * campaigns.length;
    let totalPassedCampDays = 0;

    const campaignRows = rawPerCamp.map(c => {
        const daysPassed = c.passedDates.size;
        totalPassedCampDays += daysPassed;
        const missedDates = sortedActiveDates.filter(d => !c.passedDates.has(d));
        const uptimePct = activeDays > 0 ? Number(((daysPassed / activeDays) * 100).toFixed(1)) : 0;
        const status = uptimePct === 100 ? 'HEALTHY' : uptimePct >= 90 ? 'MONITOR' : 'ACTION NEEDED';

        return {
            id: c.id,
            name: c.name,
            sheet: c.sheet,
            url: c.url,
            domain: c.domain,
            totalLeads: c.totalLeads,
            daysPassed,
            activeDays,
            missedDays: missedDates.length,
            missedDates,
            leadsPerDate: c.leadsPerDate,
            uptimePct,
            status
        };
    });

    const overallUptime = totalPossibleCampDays > 0
        ? Number(((totalPassedCampDays / totalPossibleCampDays) * 100).toFixed(1))
        : 0;
    const issueCampaigns = campaignRows.filter(c => c.missedDays > 0);
    const totalMissedCampDays = campaignRows.reduce((s, c) => s + c.missedDays, 0);

    return {
        yearMonth: targetYM,
        monthLabel,
        dateRange: activeDays > 0 ? `${firstDate} to ${lastDate}` : monthLabel,
        activeDates: sortedActiveDates,
        totalCampaigns: campaigns.length,
        activeDays,
        totalLeads: totalLeadsAll,
        overallUptime,
        totalMissedCampDays,
        issueCampaigns,
        campaigns: campaignRows
    };
}

/**
 * Render clean Times New Roman Executive Monthly HTML Email (NO conversational fluff)
 */
function renderMonthlyHtmlEmail(data) {
    const issueSection = data.issueCampaigns.length > 0
        ? `<div style="margin:0 0 22px 0;padding:14px 18px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;">
             <div style="font-weight:bold;color:#991b1b;font-size:14px;margin-bottom:8px;">&#9888;&#65039; URLS WITH MISSED DAYS (${data.issueCampaigns.length})</div>
             <ul style="margin:0;padding-left:18px;color:#7f1d1d;font-size:13px;line-height:1.7;">
               ${data.issueCampaigns.map(c =>
                   `<li><strong>${c.name}</strong> (<a href="${c.url}" style="color:#991b1b;">${c.domain}</a>) &mdash; Passed ${c.daysPassed}/${c.activeDays} days (${c.uptimePct}%) | Missed: ${c.missedDates.join(', ')}</li>`
               ).join('')}
             </ul>
           </div>`
        : `<div style="margin:0 0 22px 0;padding:12px 18px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;color:#065f46;font-size:14px;">
             &#9989; <strong>100% Monthly Uptime Achieved:</strong> All ${data.totalCampaigns} active URLs passed across all ${data.activeDays} execution days with ${data.totalLeads.toLocaleString()} verified leads recorded.
           </div>`;

    const rowsHtml = data.campaigns.map(c => {
        const badgeStyle = c.status === 'HEALTHY'
            ? 'background:#dcfce7;color:#166534;border:1px solid #86efac;'
            : c.status === 'MONITOR'
                ? 'background:#fef3c7;color:#92400e;border:1px solid #fcd34d;'
                : 'background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;';
        const rowBg = c.missedDays > 0 ? 'background:#fff5f5;' : 'background:#ffffff;';
        return `
          <tr style="${rowBg}border-bottom:1px solid #e2e8f0;">
            <td style="padding:11px 12px;vertical-align:middle;">
              <div style="font-weight:bold;color:#0f172a;font-size:14px;">${c.name}</div>
              <div style="font-size:12px;color:#0284c7;"><a href="${c.url}" target="_blank" style="color:#0284c7;text-decoration:underline;">${c.domain}</a></div>
            </td>
            <td style="padding:11px 12px;text-align:center;vertical-align:middle;">
              <a href="${c.url}" target="_blank" style="color:#0284c7;text-decoration:underline;font-size:13px;">${c.domain}</a>
            </td>
            <td style="padding:11px 12px;text-align:center;vertical-align:middle;font-weight:bold;color:#0f172a;font-size:14px;">${c.totalLeads}</td>
            <td style="padding:11px 12px;text-align:center;vertical-align:middle;color:#334155;font-size:13.5px;">${c.daysPassed} / ${c.activeDays}</td>
            <td style="padding:11px 12px;text-align:center;vertical-align:middle;font-weight:bold;color:${c.uptimePct === 100 ? '#166534' : '#b45309'};font-size:13.5px;">${c.uptimePct.toFixed(1)}%</td>
            <td style="padding:11px 12px;text-align:center;vertical-align:middle;">
              <span style="display:inline-block;padding:4px 12px;border-radius:5px;font-size:11.5px;font-weight:bold;${badgeStyle}">${c.status}</span>
            </td>
          </tr>`;
    }).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>FLM Monthly Automation Report — ${data.monthLabel}</title>
</head>
<body style="margin:0;padding:20px;background:#f1f5f9;font-family:'Times New Roman',Georgia,serif;color:#0f172a;">
  <div style="max-width:860px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;box-shadow:0 4px 18px rgba(15,23,42,0.08);border:1px solid #e2e8f0;">

    <!-- Header Banner -->
    <div style="background:linear-gradient(90deg,#0284c7 0%,#6d28d9 100%);padding:24px 28px;text-align:center;color:#ffffff;">
      <div style="font-size:24px;font-weight:bold;letter-spacing:1.2px;">FLM AUTOMATION</div>
      <div style="font-size:14px;margin-top:6px;opacity:0.95;">Monthly Executive Summary &mdash; ${data.monthLabel} (${data.dateRange})</div>
    </div>

    <div style="padding:24px 28px;">
      <!-- Executive KPI Bar -->
      <div style="margin:0 0 20px 0;padding:14px 18px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;font-weight:bold;color:#0f172a;text-align:center;">
        &#128202; Active URLs: ${data.totalCampaigns} &nbsp;|&nbsp; Days Executed: ${data.activeDays} &nbsp;|&nbsp; Total Leads Verified: ${data.totalLeads.toLocaleString()} &nbsp;|&nbsp; Monthly Uptime: ${data.overallUptime.toFixed(1)}% &nbsp;|&nbsp; Missed Days: ${data.totalMissedCampDays}
      </div>

      ${issueSection}

      <!-- Section Heading -->
      <div style="font-size:16px;font-weight:bold;color:#0f172a;margin:0 0 12px 0;letter-spacing:0.4px;">MONTHLY CAMPAIGN PERFORMANCE</div>

      <!-- 6-Column Performance Table -->
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;font-family:'Times New Roman',Georgia,serif;">
        <thead>
          <tr style="border-bottom:2px solid #cbd5e1;background:#f8fafc;">
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#475569;letter-spacing:0.6px;">DOMAIN NAME</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;color:#475569;letter-spacing:0.6px;">URL</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;color:#475569;letter-spacing:0.6px;">TOTAL LEADS</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;color:#475569;letter-spacing:0.6px;">DAYS PASSED</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;color:#475569;letter-spacing:0.6px;">UPTIME %</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;color:#475569;letter-spacing:0.6px;">STATUS</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>

      <!-- Minimal Clean Footer -->
      <div style="margin-top:22px;padding-top:12px;border-top:1px solid #e2e8f0;text-align:center;font-size:12px;color:#64748b;">
        FLM Automation Suite &mdash; Automated Monthly Summary Report (${data.monthLabel})
      </div>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Render clean Excel-ready Day-by-Day Monthly CSV (clean PASS / FAIL without count clutter)
 */
function renderMonthlyCsv(data) {
    const esc = v => {
        const s = String(v == null ? '' : v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const shortMon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fmtDateHeader = (iso) => {
        const parts = iso.split('-');
        if (parts.length !== 3) return iso;
        const mIdx = parseInt(parts[1], 10) - 1;
        return `${parts[2]}-${shortMon[mIdx] || parts[1]}-${parts[0]}`;
    };

    const dates = data.activeDates || [];
    const dateHeaders = dates.map(fmtDateHeader);
    const headers = ['Sr.', 'Campaign', 'Domain', 'Total Leads', 'Days Passed', 'Uptime %', 'Status', ...dateHeaders];
    const lines = [headers.map(esc).join(',')];

    data.campaigns.forEach((c, idx) => {
        const perDayCells = dates.map(d => {
            const cnt = (c.leadsPerDate && c.leadsPerDate[d]) || 0;
            return cnt > 0 ? 'PASS' : 'FAIL';
        });
        lines.push([
            idx + 1,
            c.name,
            c.domain,
            c.totalLeads,
            `${c.daysPassed} / ${c.activeDays}`,
            `${c.uptimePct.toFixed(1)}%`,
            c.status,
            ...perDayCells
        ].map(esc).join(','));
    });

    const dailyTotalCells = dates.map(d => {
        const passedOnDay = data.campaigns.filter(c => ((c.leadsPerDate && c.leadsPerDate[d]) || 0) > 0).length;
        return `${passedOnDay}/${data.totalCampaigns} PASS`;
    });
    lines.push([
        '',
        'TOTAL',
        data.dateRange,
        data.totalLeads,
        `${data.activeDays} Days`,
        `${data.overallUptime.toFixed(1)}%`,
        data.totalMissedCampDays === 0 ? 'HEALTHY' : `${data.totalMissedCampDays} MISSED`,
        ...dailyTotalCells
    ].map(esc).join(','));

    return lines.join('\r\n');
}

/**
 * Render professionally styled Excel (.xlsx) Monthly Report with:
 * - Navy title banner & executive KPI bar
 * - Proper column widths, row spacing, borders, and center alignment
 * - Color-coded PASS (soft green) / FAIL (soft red) cells under every single date column
 * - Clickable domain links & frozen top headers + left campaign columns
 */
async function renderMonthlyExcelBuffer(data) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'FLM Automation Suite';
    workbook.created = new Date();

    const shortMon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fmtDateHeader = (iso) => {
        const parts = iso.split('-');
        if (parts.length !== 3) return iso;
        const mIdx = parseInt(parts[1], 10) - 1;
        return `${parts[2]}-${shortMon[mIdx] || parts[1]}-${parts[0]}`;
    };

    const dates = data.activeDates || [];
    const dateHeaders = dates.map(fmtDateHeader);
    const totalCols = 7 + dates.length;
    const sheetTitle = `FLM ${data.monthLabel}`.slice(0, 31);

    const ws = workbook.addWorksheet(sheetTitle, {
        views: [{ state: 'frozen', xSplit: 3, ySplit: 4, showGridLines: true }]
    });

    const thinBorder = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
    };

    // Row 1: Executive Title Banner
    ws.mergeCells(1, 1, 1, totalCols);
    const titleCell = ws.getCell(1, 1);
    titleCell.value = `FLM AUTOMATION — MONTHLY EXECUTIVE SUMMARY (${data.monthLabel.toUpperCase()})`;
    titleCell.font = { name: 'Times New Roman', size: 15, bold: true, color: { argb: 'FFFFFFFF' } };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 2 };
    ws.getRow(1).height = 36;

    // Row 2: KPI Strip
    ws.mergeCells(2, 1, 2, totalCols);
    const kpiCell = ws.getCell(2, 1);
    kpiCell.value = `Active URLs: ${data.totalCampaigns}    |    Days Executed: ${data.activeDays}    |    Total Leads Verified: ${data.totalLeads.toLocaleString()}    |    Monthly Uptime: ${data.overallUptime.toFixed(1)}%    |    Missed Days: ${data.totalMissedCampDays}    |    Period: ${data.dateRange}`;
    kpiCell.font = { name: 'Times New Roman', size: 11, bold: true, color: { argb: 'FF0F172A' } };
    kpiCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    kpiCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 2 };
    kpiCell.border = { bottom: { style: 'medium', color: { argb: 'FF94A3B8' } } };
    ws.getRow(2).height = 26;

    // Row 3: Clean Visual Spacer Row
    ws.getRow(3).height = 10;

    // Row 4: Table Column Headers
    const headers = ['Sr.', 'Campaign', 'Domain', 'Total Leads', 'Days Passed', 'Uptime %', 'Status', ...dateHeaders];
    const headerRow = ws.getRow(4);
    headerRow.height = 30;
    headers.forEach((h, i) => {
        const cell = headerRow.getCell(i + 1);
        cell.value = h;
        cell.font = { name: 'Times New Roman', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = thinBorder;
    });

    // Rows 5..31: Campaign Rows
    data.campaigns.forEach((c, idx) => {
        const rowNum = 5 + idx;
        const row = ws.getRow(rowNum);
        row.height = 24;
        const zebraBg = idx % 2 === 1 ? 'FFF8FAFC' : 'FFFFFFFF';

        // 1. Sr.
        const srCell = row.getCell(1);
        srCell.value = idx + 1;
        srCell.font = { name: 'Times New Roman', size: 11, color: { argb: 'FF475569' } };
        srCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
        srCell.alignment = { vertical: 'middle', horizontal: 'center' };
        srCell.border = thinBorder;

        // 2. Campaign Name
        const nameCell = row.getCell(2);
        nameCell.value = c.name;
        nameCell.font = { name: 'Times New Roman', size: 11, bold: true, color: { argb: 'FF0F172A' } };
        nameCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
        nameCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        nameCell.border = thinBorder;

        // 3. Domain (Clickable Hyperlink)
        const domCell = row.getCell(3);
        domCell.value = { text: c.domain, hyperlink: c.url };
        domCell.font = { name: 'Times New Roman', size: 11, underline: true, color: { argb: 'FF0284C7' } };
        domCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
        domCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        domCell.border = thinBorder;

        // 4. Total Leads
        const leadsCell = row.getCell(4);
        leadsCell.value = c.totalLeads;
        leadsCell.font = { name: 'Times New Roman', size: 11, bold: true, color: { argb: 'FF0F172A' } };
        leadsCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
        leadsCell.alignment = { vertical: 'middle', horizontal: 'center' };
        leadsCell.border = thinBorder;

        // 5. Days Passed
        const daysCell = row.getCell(5);
        daysCell.value = `${c.daysPassed} / ${c.activeDays}`;
        daysCell.font = { name: 'Times New Roman', size: 11, color: { argb: 'FF334155' } };
        daysCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
        daysCell.alignment = { vertical: 'middle', horizontal: 'center' };
        daysCell.border = thinBorder;

        // 6. Uptime %
        const upCell = row.getCell(6);
        upCell.value = `${c.uptimePct.toFixed(1)}%`;
        upCell.font = { name: 'Times New Roman', size: 11, bold: true, color: { argb: c.uptimePct === 100 ? 'FF166534' : 'FFB45309' } };
        upCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
        upCell.alignment = { vertical: 'middle', horizontal: 'center' };
        upCell.border = thinBorder;

        // 7. Monthly Status Badge
        const stCell = row.getCell(7);
        stCell.value = c.status;
        const stStyle = c.status === 'HEALTHY'
            ? { bg: 'FFDCFCE7', fg: 'FF166534' }
            : c.status === 'MONITOR'
                ? { bg: 'FFFEF3C7', fg: 'FF92400E' }
                : { bg: 'FFFEE2E2', fg: 'FF991B1B' };
        stCell.font = { name: 'Times New Roman', size: 10.5, bold: true, color: { argb: stStyle.fg } };
        stCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: stStyle.bg } };
        stCell.alignment = { vertical: 'middle', horizontal: 'center' };
        stCell.border = thinBorder;

        // 8..N: Day-by-Day Clean PASS / FAIL Cells (NO unwanted count clutter!)
        dates.forEach((d, dIdx) => {
            const cnt = (c.leadsPerDate && c.leadsPerDate[d]) || 0;
            const passed = cnt > 0;
            const dCell = row.getCell(8 + dIdx);
            dCell.value = passed ? 'PASS' : 'FAIL';
            dCell.font = { name: 'Times New Roman', size: 10.5, bold: true, color: { argb: passed ? 'FF166534' : 'FF991B1B' } };
            dCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: passed ? 'FFDCFCE7' : 'FFFEE2E2' } };
            dCell.alignment = { vertical: 'middle', horizontal: 'center' };
            dCell.border = thinBorder;
        });
    });

    // Bottom Total / Summary Row
    const totalRowNum = 5 + data.campaigns.length;
    const totalRow = ws.getRow(totalRowNum);
    totalRow.height = 28;
    const summaryVals = [
        '',
        'TOTAL SUMMARY',
        `${data.totalCampaigns} Active URLs`,
        data.totalLeads,
        `${data.activeDays} Days`,
        `${data.overallUptime.toFixed(1)}%`,
        data.totalMissedCampDays === 0 ? 'HEALTHY' : `${data.totalMissedCampDays} MISSED`,
        ...dates.map(d => {
            const passedOnDay = data.campaigns.filter(c => ((c.leadsPerDate && c.leadsPerDate[d]) || 0) > 0).length;
            return `${passedOnDay}/${data.totalCampaigns}`;
        })
    ];
    summaryVals.forEach((val, i) => {
        const cell = totalRow.getCell(i + 1);
        cell.value = val;
        cell.font = { name: 'Times New Roman', size: 11, bold: true, color: { argb: 'FF0F172A' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
        cell.alignment = { vertical: 'middle', horizontal: (i === 1 || i === 2) ? 'left' : 'center', indent: (i === 1 || i === 2) ? 1 : 0 };
        cell.border = {
            top: { style: 'medium', color: { argb: 'FF475569' } },
            left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
            bottom: { style: 'medium', color: { argb: 'FF475569' } },
            right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
        };
    });

    // Clean, spacious column widths (no cramped cells!)
    ws.getColumn(1).width = 7;
    ws.getColumn(2).width = 16;
    ws.getColumn(3).width = 32;
    ws.getColumn(4).width = 14;
    ws.getColumn(5).width = 15;
    ws.getColumn(6).width = 13;
    ws.getColumn(7).width = 16;
    for (let i = 0; i < dates.length; i++) {
        ws.getColumn(8 + i).width = 14;
    }

    return await workbook.xlsx.writeBuffer();
}

/**
 * Render clean, strictly structured Monthly Summary for FLM Agent Chat (ZERO fluff)
 */
function renderMonthlyChatSummary(data) {
    const qMonth = encodeURIComponent(data.yearMonth);
    let out = `### 📊 FLM Monthly Automation Report — ${data.monthLabel}\n\n`;
    out += `- **Period:** \`${data.dateRange}\`\n`;
    out += `- **Active URLs:** \`${data.totalCampaigns}\`\n`;
    out += `- **Days Executed:** \`${data.activeDays}\`\n`;
    out += `- **Total Leads Verified:** \`${data.totalLeads.toLocaleString()}\`\n`;
    out += `- **Monthly Uptime:** \`${data.overallUptime.toFixed(1)}%\`\n`;
    out += `- **Missed Campaign-Days:** \`${data.totalMissedCampDays}\`\n\n`;

    if (data.issueCampaigns.length > 0) {
        out += `**⚠️ URLs With Missed Days:**\n`;
        data.issueCampaigns.forEach(c => {
            out += `- **${c.name}** (\`${c.domain}\`) — ${c.daysPassed}/${c.activeDays} days (${c.uptimePct}%) | Missed: ${c.missedDates.join(', ')}\n`;
        });
        out += `\n`;
    }

    out += `**Per-Campaign Monthly Breakdown (${data.totalCampaigns} Active URLs):**\n`;
    data.campaigns.forEach((c, idx) => {
        const icon = c.status === 'HEALTHY' ? '✅' : c.status === 'MONITOR' ? '⚠️' : '❌';
        out += `${idx + 1}. ${icon} **${c.name}** (\`${c.domain}\`) — Leads: \`${c.totalLeads}\` | Days: \`${c.daysPassed}/${c.activeDays}\` | Uptime: \`${c.uptimePct.toFixed(1)}%\` | **${c.status}**\n`;
    });

    out += `\n[👁️ Preview Exact Monthly Email (HTML)](/api/export-monthly?month=${qMonth}&format=preview)\n`;
    out += `[📊 Download Styled Excel Report (.xlsx)](/api/export-monthly?month=${qMonth}&format=xlsx)`;
    return out;
}

/**
 * Send the Monthly Executive Report Email (HTML + Styled .xlsx Excel Attachment) via configured SMTP
 */
async function sendMonthlyReportEmail({ yearMonth = null, toOverride = null, ccOverride = null } = {}) {
    const user = (process.env.SMTP_USER || '').trim();
    const pass = (process.env.SMTP_PASS || '').trim();
    if (!user || !pass) throw new Error('SMTP_USER / SMTP_PASS not configured in .env');

    const data = await buildMonthlyReportData(yearMonth);
    const html = renderMonthlyHtmlEmail(data);
    const xlsxBuffer = await renderMonthlyExcelBuffer(data);
    const safeFileName = `FLM_Monthly_Report_${data.monthLabel.replace(/\s+/g, '_')}.xlsx`;

    // Save local copies for audit trail
    const previewPath = path.join(PROJECT_ROOT, 'logs', 'flm-monthly-report-latest.html');
    const xlsxPath = path.join(PROJECT_ROOT, 'logs', safeFileName);
    try {
        fs.writeFileSync(previewPath, html, 'utf8');
        fs.writeFileSync(xlsxPath, xlsxBuffer);
    } catch (e) {}

    const toList = toOverride
        ? (Array.isArray(toOverride) ? toOverride.join(', ') : String(toOverride))
        : (process.env.REPORT_EMAIL_RECIPIENT || 'deepali.londhe@magnetoitsolutions.com').trim();

    const ccList = toOverride
        ? (ccOverride ? (Array.isArray(ccOverride) ? ccOverride.join(', ') : String(ccOverride)) : '')
        : (process.env.REPORT_EMAIL_CC || '').trim();

    const subject = `FLM Monthly Automation Report — ${data.monthLabel}`;
    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user, pass }
    });

    const mailOptions = {
        from: `"FLM Automation" <${user}>`,
        to: toList,
        ...(ccList ? { cc: ccList } : {}),
        subject,
        text: `FLM Monthly Automation Report — ${data.monthLabel}\nActive URLs: ${data.totalCampaigns} | Days Executed: ${data.activeDays} | Total Leads Verified: ${data.totalLeads} | Monthly Uptime: ${data.overallUptime.toFixed(1)}% | Missed Days: ${data.totalMissedCampDays}`,
        html,
        attachments: [
            {
                filename: safeFileName,
                content: xlsxBuffer,
                contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            }
        ]
    };

    const info = await transporter.sendMail(mailOptions);
    return {
        from: `FLM Automation <${user}>`,
        to: toList,
        cc: ccList,
        subject,
        monthLabel: data.monthLabel,
        totalLeads: data.totalLeads,
        activeDays: data.activeDays,
        overallUptime: data.overallUptime,
        attachment: safeFileName,
        messageId: info.messageId || 'sent'
    };
}

// ================================================================
// STANDALONE CLI (For Automated Month-End Linux Server Cron)
// Usage:
//   node utils/monthlyReport.js --if-last-day     (runs via cron daily at 8:00 PM IST; sends ONLY on last day of month)
//   node utils/monthlyReport.js --preview-only    (saves logs/flm-monthly-report-latest.html without emailing)
//   node utils/monthlyReport.js --to user@mail    (sends solo test copy without CC)
// ================================================================
if (require.main === module) {
    (async () => {
        const args = process.argv.slice(2);
        const ifLastDay = args.includes('--if-last-day');
        const previewOnly = args.includes('--preview-only');
        const monthIdx = args.indexOf('--month');
        const monthArg = monthIdx !== -1 ? args[monthIdx + 1] : null;
        const toIdx = args.indexOf('--to');
        const toArg = toIdx !== -1 ? args[toIdx + 1] : null;

        if (ifLastDay && !isLastDayOfMonthIST()) {
            console.log(`⏭️ [Monthly Report] Today (IST) is not the last day of the month. Skipping.`);
            process.exit(0);
        }

        if (previewOnly) {
            const data = await buildMonthlyReportData(monthArg);
            const html = renderMonthlyHtmlEmail(data);
            const outPath = path.join(PROJECT_ROOT, 'logs', 'flm-monthly-report-latest.html');
            fs.writeFileSync(outPath, html, 'utf8');
            console.log(`💾 [Monthly Report] Preview saved to: ${outPath}`);
            console.log(`📊 Summary (${data.monthLabel}): URLs=${data.totalCampaigns} | Days=${data.activeDays} | Leads=${data.totalLeads} | Uptime=${data.overallUptime}%`);
            process.exit(0);
        }

        console.log(`📧 [Monthly Report] Generating and dispatching Monthly Executive Report...`);
        const res = await sendMonthlyReportEmail({ yearMonth: monthArg, toOverride: toArg });
        console.log(`✅ [Monthly Report] Sent From: ${res.from}`);
        console.log(`✅ [Monthly Report] To: ${res.to}${res.cc ? ` | CC: ${res.cc}` : ''}`);
        console.log(`✅ [Monthly Report] Subject: ${res.subject} (Attachment: ${res.attachment})`);
        process.exit(0);
    })().catch(err => {
        console.error('❌ [Monthly Report] Failed:', err.message);
        process.exit(1);
    });
}

module.exports = {
    isLastDayOfMonthIST,
    resolveTargetMonth,
    buildMonthlyReportData,
    renderMonthlyHtmlEmail,
    renderMonthlyCsv,
    renderMonthlyExcelBuffer,
    renderMonthlyChatSummary,
    sendMonthlyReportEmail
};
