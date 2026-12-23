const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const PROJECT_ROOT = path.resolve(__dirname, '..');
const CACHE_TTL_MS = 90 * 1000; // 90 seconds in-memory cache

let cache = {
    fetchedAt: 0,
    data: null
};

/**
 * Parse sheet DateTime strings like "23-12-2026 03:33" or "2026-12-23 11:52:01"
 * into { isoDate: 'YYYY-MM-DD', time: 'HH:mm', raw }
 */
function parseSheetDateTime(rawStr) {
    if (!rawStr) return null;
    const raw = String(rawStr).trim();

    // Format: DD-MM-YYYY ... or DD/MM/YYYY ...
    let m = raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})(?:\s+(.+))?$/);
    if (m) {
        const dd = m[1].padStart(2, '0');
        const mm = m[2].padStart(2, '0');
        const yyyy = m[3];
        return {
            isoDate: `${yyyy}-${mm}-${dd}`,
            time: (m[4] || '').trim(),
            raw
        };
    }

    // Format: YYYY-MM-DD ...
    m = raw.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:\s+(.+))?$/);
    if (m) {
        const yyyy = m[1];
        const mm = m[2].padStart(2, '0');
        const dd = m[3].padStart(2, '0');
        return {
            isoDate: `${yyyy}-${mm}-${dd}`,
            time: (m[4] || '').trim(),
            raw
        };
    }

    return null;
}

/**
 * Load active (non-disabled) campaigns from config/campaigns.json
 */
function loadActiveCampaigns() {
    try {
        return JSON.parse(
            fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8')
        ).filter(c => !c.disabled);
    } catch (e) {
        return [];
    }
}

/**
 * Fetch all 27 active campaign tabs from Master Google Sheet in one single batchGet call.
 */
async function getLiveSheetData(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cache.data && (now - cache.fetchedAt) < CACHE_TTL_MS) {
        return cache.data;
    }

    const spreadsheetId = process.env.GOOGLE_SHEET_ID;
    if (!spreadsheetId) {
        throw new Error('GOOGLE_SHEET_ID not configured in .env');
    }

    let keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || 'service_account.json';
    if (!path.isAbsolute(keyPath)) {
        keyPath = path.resolve(PROJECT_ROOT, keyPath);
    }
    if (!fs.existsSync(keyPath)) {
        throw new Error(`Google service account file not found at ${keyPath}`);
    }

    const campaigns = loadActiveCampaigns();
    const auth = new google.auth.GoogleAuth({
        keyFile: keyPath,
        scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly']
    });
    const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });

    const ranges = campaigns.map(c => `'${c.sheet.replace(/'/g, "''")}'!A:R`);
    const res = await sheets.spreadsheets.values.batchGet({ spreadsheetId, ranges });
    const valueRanges = res.data.valueRanges || [];

    // byDate[isoDate][campaignId] = array of row entries on that date
    const byDate = {};
    const latestByCampaign = {};
    const allDatesSet = new Set();

    for (let i = 0; i < campaigns.length; i++) {
        const c = campaigns[i];
        const rows = (valueRanges[i] && valueRanges[i].values) || [];
        let domain = c.url || 'N/A';
        try { domain = new URL(c.url).hostname; } catch (e) {}

        // Inspect last 40 rows of each tab (plenty for recent 14+ days of twice-daily runs)
        const startIdx = Math.max(1, rows.length - 40);
        for (let rIdx = startIdx; rIdx < rows.length; rIdx++) {
            const row = rows[rIdx];
            if (!row || !row[0]) continue;
            const dt = parseSheetDateTime(row[0]);
            if (!dt) continue;

            const leadId = (row[9] || '').trim();
            const entry = {
                campaignId: c.id,
                name: c.name,
                sheet: c.sheet,
                url: c.url,
                domain,
                date: dt.isoDate,
                timestamp: dt.time || dt.raw,
                rawDateTime: dt.raw,
                deviceType: (row[1] || 'Mac - Device').trim(),
                affiliate: (row[2] || '').trim(),
                cakeCampaignId: (row[3] || '').trim(),
                sliderAmount: (row[5] || '').trim(),
                cakeIncome: (row[6] || '').trim(),
                state: (row[7] || '').trim(),
                phone: (row[8] || '').trim(),
                leadId: leadId || '—',
                dbid: (row[10] || '').trim(),
                cdbStatus: (row[13] || '').trim(),
                neustar: (row[15] || '').trim(),
                pixelFired: (row[17] || '').trim(),
                success: Boolean(leadId && !/^(—|-|N\/A|INVALID|TEST|DUPLICATE|CKM)/i.test(leadId)),
                apiStatus: '200 OK',
                duration: 'Live Sheet',
                source: 'google_sheets'
            };

            allDatesSet.add(dt.isoDate);
            if (!byDate[dt.isoDate]) byDate[dt.isoDate] = {};
            if (!byDate[dt.isoDate][c.id]) byDate[dt.isoDate][c.id] = [];
            byDate[dt.isoDate][c.id].push(entry);

            // Track latest row per campaign
            const prev = latestByCampaign[c.id];
            if (!prev || entry.date >= prev.date) {
                latestByCampaign[c.id] = entry;
            }
        }
    }

    const sortedDates = Array.from(allDatesSet).sort(); // ascending YYYY-MM-DD
    const latestDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null;

    const recentDates = sortedDates.slice(-10).reverse().map(d => {
        const map = byDate[d] || {};
        const passedCount = campaigns.filter(c => {
            const list = map[c.id];
            return list && list.some(e => e.success);
        }).length;
        return {
            date: d,
            passed: passedCount,
            total: campaigns.length,
            missing: campaigns.length - passedCount
        };
    });

    const data = {
        fetchedAt: new Date().toISOString(),
        latestDate,
        sortedDates,
        recentDates,
        byDate,
        latestByCampaign,
        campaigns
    };

    cache = { fetchedAt: now, data };
    return data;
}

/**
 * Build a complete 27-campaign report for a specific ISO date (YYYY-MM-DD).
 */
async function getReportForDate(targetIsoDate, forceRefresh = false) {
    const live = await getLiveSheetData(forceRefresh);
    const date = targetIsoDate || live.latestDate;
    const dateMap = (date && live.byDate[date]) || {};

    const runs = [];
    const missingCampaigns = [];

    for (const c of live.campaigns) {
        const entries = dateMap[c.id] || [];
        let domain = c.url || 'N/A';
        try { domain = new URL(c.url).hostname; } catch (e) {}

        if (entries.length > 0) {
            const latest = entries[entries.length - 1];
            runs.push({
                ...latest,
                runsOnDate: entries.length,
                allLeadIdsOnDate: entries.map(e => `${e.leadId} (${e.timestamp})`)
            });
        } else {
            missingCampaigns.push(c.name);
            runs.push({
                campaignId: c.id,
                name: c.name,
                sheet: c.sheet,
                url: c.url,
                domain,
                date: date || 'N/A',
                timestamp: 'N/A',
                leadId: '—',
                dbid: '',
                state: c.state || '',
                sliderAmount: '',
                cakeIncome: '',
                cdbStatus: '',
                success: false,
                apiStatus: 'NO DATA',
                duration: '—',
                runsOnDate: 0,
                error: `No verified row appended to Google Sheet on ${date || 'this date'}`,
                source: 'google_sheets'
            });
        }
    }

    const passed = runs.filter(r => r.success).length;
    const failed = runs.length - passed;

    return {
        date: date || 'N/A',
        totalCampaigns: live.campaigns.length,
        passed,
        failed,
        successRate: live.campaigns.length > 0 ? ((passed / live.campaigns.length) * 100).toFixed(1) : '0.0',
        runs,
        missingCampaigns,
        recentDates: live.recentDates,
        fetchedAt: live.fetchedAt
    };
}

/**
 * Detect if user prompt asks for a specific date (e.g. "Dec 23 report", "23 Dec", "22-12-2026", "yesterday", "today", "aaj", "kal").
 * Returns canonical YYYY-MM-DD string or null.
 */
function extractRequestedDate(promptText) {
    if (!promptText) return null;
    const text = promptText.toLowerCase();
    const now = new Date();
    const currentYear = now.getFullYear();

    const toIso = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };

    if (/\b(today|aaj|ajcha|aajcha)\b/i.test(text)) {
        return toIso(now);
    }
    if (/\b(yesterday|kal|kalcha)\b/i.test(text)) {
        const yest = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        return toIso(yest);
    }

    // YYYY-MM-DD
    let m = text.match(/\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})\b/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;

    // DD-MM-YYYY
    m = text.match(/\b(\d{1,2})[-\/](\d{1,2})[-\/](20\d{2})\b/);
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;

    const months = {
        jan: '01', january: '01',
        feb: '02', february: '02',
        mar: '03', march: '03',
        apr: '04', april: '04',
        may: '05',
        jun: '06', june: '06',
        jul: '07', july: '07',
        aug: '08', august: '08',
        sep: '09', sept: '09', september: '09',
        oct: '10', october: '10',
        nov: '11', november: '11',
        dec: '12', december: '12'
    };
    const monthNames = Object.keys(months).join('|');

    // "Dec 23" / "December 23, 2026"
    m = text.match(new RegExp(`\\b(${monthNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(20\\d{2}))?\\b`, 'i'));
    if (m) {
        const mm = months[m[1].toLowerCase()];
        const dd = m[2].padStart(2, '0');
        const yyyy = m[3] || String(currentYear);
        return `${yyyy}-${mm}-${dd}`;
    }

    // "23 Dec" / "23 December 2026"
    m = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthNames})(?:,?\\s*(20\\d{2}))?\\b`, 'i'));
    if (m) {
        const dd = m[1].padStart(2, '0');
        const mm = months[m[2].toLowerCase()];
        const yyyy = m[3] || String(currentYear);
        return `${yyyy}-${mm}-${dd}`;
    }

    return null;
}

function clearCache() {
    cache = { fetchedAt: 0, data: null };
}

/**
 * Extract ALL dates mentioned in a prompt (e.g. "compare Dec 22 vs Dec 23" -> ['2026-12-22', '2026-12-23'])
 */
function extractMultipleDates(promptText) {
    if (!promptText) return [];
    const text = promptText.toLowerCase();
    const now = new Date();
    const currentYear = now.getFullYear();
    const found = [];

    const toIso = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };

    const pushUnique = (iso) => {
        if (iso && !found.includes(iso)) found.push(iso);
    };

    if (/\b(yesterday|kal|kalcha)\b/i.test(text)) {
        pushUnique(toIso(new Date(now.getTime() - 24 * 60 * 60 * 1000)));
    }
    if (/\b(today|aaj|ajcha|aajcha)\b/i.test(text)) {
        pushUnique(toIso(now));
    }

    const months = {
        jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03',
        apr: '04', april: '04', may: '05', jun: '06', june: '06', jul: '07', july: '07',
        aug: '08', august: '08', sep: '09', sept: '09', september: '09',
        oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12'
    };
    const monthNames = Object.keys(months).join('|');

    // Collect all explicit dates in order of appearance
    const matches = [];
    const patterns = [
        { rx: /\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})\b/g, fn: m => `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` },
        { rx: /\b(\d{1,2})[-\/](\d{1,2})[-\/](20\d{2})\b/g, fn: m => `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` },
        { rx: new RegExp(`\\b(${monthNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(20\\d{2}))?\\b`, 'gi'), fn: m => `${m[3] || currentYear}-${months[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}` },
        { rx: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthNames})(?:,?\\s*(20\\d{2}))?\\b`, 'gi'), fn: m => `${m[3] || currentYear}-${months[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}` }
    ];

    for (const p of patterns) {
        let m;
        while ((m = p.rx.exec(text)) !== null) {
            matches.push({ idx: m.index, iso: p.fn(m) });
        }
    }
    matches.sort((a, b) => a.idx - b.idx);
    matches.forEach(item => pushUnique(item.iso));

    return found;
}

/**
 * Compare two dates side-by-side from live Google Sheets data
 */
async function compareDates(dateA, dateB, forceRefresh = false) {
    const live = await getLiveSheetData(forceRefresh);
    const dates = live.sortedDates || [];
    const resolvedB = dateB || dates[dates.length - 1] || null;
    const resolvedA = dateA || dates[dates.length - 2] || resolvedB;

    const repA = await getReportForDate(resolvedA, false);
    const repB = await getReportForDate(resolvedB, false);
    const mapA = new Map(repA.runs.map(r => [r.campaignId, r]));
    const mapB = new Map(repB.runs.map(r => [r.campaignId, r]));

    const rows = [];
    const newlyFailed = [];
    const recovered = [];

    for (const c of live.campaigns) {
        const a = mapA.get(c.id);
        const b = mapB.get(c.id);
        const passA = !!(a && a.success);
        const passB = !!(b && b.success);
        if (passA && !passB) newlyFailed.push(c.name);
        if (!passA && passB) recovered.push(c.name);
        rows.push({
            name: c.name,
            domain: (b && b.domain) || (a && a.domain) || c.url,
            passA,
            passB,
            leadA: (a && a.leadId) || '—',
            leadB: (b && b.leadId) || '—',
            runsA: (a && a.runsOnDate) || 0,
            runsB: (b && b.runsOnDate) || 0
        });
    }

    return {
        dateA: repA.date,
        dateB: repB.date,
        passedA: repA.passed,
        passedB: repB.passed,
        total: live.campaigns.length,
        newlyFailed,
        recovered,
        rows
    };
}

/**
 * Compute weekly stability & flaky-URL report across the last N logged dates
 */
async function getWeeklySummary(days = 7, forceRefresh = false) {
    const live = await getLiveSheetData(forceRefresh);
    const targetDates = (live.sortedDates || []).slice(-days);
    const perCampaign = live.campaigns.map(c => {
        let passedDays = 0;
        const missedDates = [];
        for (const d of targetDates) {
            const list = (live.byDate[d] && live.byDate[d][c.id]) || [];
            if (list.some(e => e.success)) passedDays++;
            else missedDates.push(d);
        }
        const rate = targetDates.length > 0 ? Number(((passedDays / targetDates.length) * 100).toFixed(1)) : 100;
        return { name: c.name, sheet: c.sheet, passedDays, totalDays: targetDates.length, rate, missedDates };
    });

    const flaky = perCampaign.filter(c => c.missedDates.length > 0).sort((a, b) => a.rate - b.rate);
    const dailyTotals = targetDates.slice().reverse().map(d => {
        const passed = live.campaigns.filter(c => ((live.byDate[d] && live.byDate[d][c.id]) || []).some(e => e.success)).length;
        return { date: d, passed, total: live.campaigns.length, missing: live.campaigns.length - passed };
    });

    return {
        daysAnalyzed: targetDates.length,
        dateRange: targetDates.length > 0 ? `${targetDates[0]} to ${targetDates[targetDates.length - 1]}` : 'N/A',
        totalCampaigns: live.campaigns.length,
        dailyTotals,
        flaky,
        perCampaign
    };
}

module.exports = {
    getLiveSheetData,
    getReportForDate,
    extractRequestedDate,
    extractMultipleDates,
    compareDates,
    getWeeklySummary,
    parseSheetDateTime,
    clearCache
};
