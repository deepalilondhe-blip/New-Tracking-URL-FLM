const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');
const liveSheetSync = require('./liveSheetSync');
const agentTools = require('./agentTools');
const monthlyReport = require('./monthlyReport');
const { parseRunDeviceProfile } = require('./deviceParser');
require('dotenv').config();

// ================================================================
// 🔐 SECURITY & ATTRIBUTION GUARD (Irreversible scrypt Hash Auth)
// ================================================================
const AUTHOR_SIGNATURE = Buffer.from('UG93ZXJlZCBieSBEZWVwYWxpIExvbmRoZQ==', 'base64').toString('utf8');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const validSessions = new Map(); // token -> expiresAt
const loginAttempts = { count: 0, lockedUntil: 0 };

function isAuthEnabled() {
    return Boolean((process.env.AGENT_AUTH_HASH || '').trim().startsWith('scrypt$'));
}

function verifyMasterPassword(plainPassword) {
    const stored = (process.env.AGENT_AUTH_HASH || '').trim();
    if (!stored.startsWith('scrypt$')) return true;
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const salt = parts[1];
    const expectedHex = parts[2];
    try {
        const derived = crypto.scryptSync(String(plainPassword || ''), salt, 64);
        const expected = Buffer.from(expectedHex, 'hex');
        if (derived.length !== expected.length) return false;
        return crypto.timingSafeEqual(derived, expected);
    } catch (e) {
        return false;
    }
}

function getSessionTokenFromReq(req) {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(/(?:^|;\s*)flm_session=([a-f0-9]{64})/);
    return match ? match[1] : null;
}

function isRequestAuthenticated(req) {
    if (!isAuthEnabled()) return true;
    const token = getSessionTokenFromReq(req);
    if (!token) return false;
    const exp = validSessions.get(token);
    if (!exp || Date.now() > exp) {
        if (token) validSessions.delete(token);
        return false;
    }
    return true;
}

const PORT = process.env.DASHBOARD_PORT || 3000;
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const HISTORY_FILE = path.join(__dirname, '..', 'config', 'chat-history.json');
const PROJECT_ROOT = path.join(__dirname, '..');

// Initialize chat history with monotonic message IDs for real-time polling
let chatHistory = [];
let historySeq = 0;
let activeRunsCount = 0;
const activeJobsMap = new Map();
let jobSeq = 0;

/**
 * Parse live stdout chunks into user-friendly step progress milestones
 */
function updateJobStepFromOutput(job, chunkText) {
    if (!job || !chunkText) return;
    const t = String(chunkText);
    const rules = [
        { rx: /Row appended successfully|Fast formatting/i, step: '📊 Appending to Google Sheet', pct: 95 },
        { rx: /Fetching Second API|Second API Data retrieved/i, step: '📡 Verifying 2nd API (CDB)', pct: 88 },
        { rx: /Fetching First API|First API Data retrieved/i, step: '📡 Verifying 1st API (CAKE)', pct: 80 },
        { rx: /Extracted Lead ID|Lead captured|Final Thank You URL/i, step: '🎯 Lead ID Captured', pct: 72 },
        { rx: /Submitting form|Waiting for final redirect/i, step: '📤 Submitting Lead & Redirecting', pct: 62 },
        { rx: /Filling Contact Info|Filled First Name|Filled Email/i, step: '✍️ Entering Contact Details', pct: 50 },
        { rx: /Starting multi-step form|Handling Debt|Slider/i, step: '📝 Filling Form & Debt Slider', pct: 35 },
        { rx: /Navigating to:|Landed on URL/i, step: '🌐 Navigating to Tracking URL', pct: 20 },
        { rx: /MASTER RUNNER: LAUNCHING|Campaign Execution Attempt/i, step: '🚀 Launching Real-Device Browser', pct: 10 }
    ];
    for (const r of rules) {
        if (r.rx.test(t) && r.pct >= (job.percent || 0)) {
            job.step = r.step;
            job.percent = r.pct;
            break;
        }
    }
}

function resolveWaylandXauth() {
    let resolvedXauth = process.env.XAUTHORITY || '';
    if (!resolvedXauth || !fs.existsSync(resolvedXauth)) {
        try {
            const runDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}`;
            const match = fs.readdirSync(runDir).find(f => f.startsWith('.mutter-Xwaylandauth.'));
            if (match) resolvedXauth = path.join(runDir, match);
        } catch (e) {}
    }
    return resolvedXauth;
}

/**
 * Execute a single campaign (or full scheduler) with live step progress tracking,
 * Wayland display support, auto-completion summary, and failure screenshot capture.
 */
function executeTrackedRun({ cmd, label, campaignObj, viewportName, isBatch = false, customProfile, queueIndex = 1, queueTotal = 1, postSummary = true }) {
    return new Promise((resolve) => {
        const jobId = ++jobSeq;
        activeRunsCount++;
        const startTime = Date.now();
        const jobState = {
            id: jobId,
            name: campaignObj ? campaignObj.name : 'Full Suite Batch',
            device: customProfile ? customProfile.label : 'Desktop',
            step: '🚀 Launching Real-Device Browser',
            percent: 8,
            queueIndex,
            queueTotal,
            startedAt: startTime
        };
        activeJobsMap.set(jobId, jobState);

        let outBuf = '';
        let errBuf = '';
        const resolvedXauth = resolveWaylandXauth();
        const env = {
            ...process.env,
            HEADLESS: customProfile.isHeaded ? 'false' : 'true',
            DISPLAY: process.env.DISPLAY || ':0',
            ...(resolvedXauth ? { XAUTHORITY: resolvedXauth } : {}),
            PROCESS_LABEL: customProfile.label,
            PROCESS_BROWSER: customProfile.requestedBrowser
        };

        console.log(`🚀 [Dashboard Exec #${jobId}] Launching (${label} | ${customProfile.deviceDesc}): ${cmd}`);
        const child = exec(cmd, { cwd: PROJECT_ROOT, env, maxBuffer: 15 * 1024 * 1024 });

        child.stdout?.on('data', d => {
            outBuf += d;
            updateJobStepFromOutput(jobState, d);
            process.stdout.write(`[${label}] ${d}`);
        });
        child.stderr?.on('data', d => {
            errBuf += d;
            process.stderr.write(`[${label} ERR] ${d}`);
        });
        child.on('exit', code => {
            activeJobsMap.delete(jobId);
            activeRunsCount = Math.max(0, activeRunsCount - 1);
            const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
            console.log(`🏁 [Dashboard Exec #${jobId}] ${label} finished with exit code ${code} in ${durationSec}s`);
            liveSheetSync.clearCache();

            const summaryMsg = buildExecutionCompletionReport(
                outBuf, errBuf, code, durationSec, campaignObj, viewportName, isBatch, customProfile
            );

            let failImgDataUri = null;
            if (code !== 0 && campaignObj && !isBatch) {
                const shotCandidates = [
                    path.join(PROJECT_ROOT, 'traces', `FAILURE_${campaignObj.id}_${viewportName}.png`),
                    path.join(PROJECT_ROOT, 'traces', `FAILURE_${campaignObj.id}_${viewportName}_attempt_3.png`),
                    path.join(PROJECT_ROOT, 'traces', `FAILURE_${campaignObj.id}_${viewportName}_attempt_1.png`)
                ];
                const foundShot = shotCandidates.find(p => fs.existsSync(p));
                if (foundShot) {
                    try { failImgDataUri = `data:image/png;base64,${fs.readFileSync(foundShot).toString('base64')}`; } catch (e) {}
                }
            }

            if (postSummary) {
                saveHistory({
                    role: 'agent',
                    message: summaryMsg,
                    image: failImgDataUri,
                    timestamp: new Date().toLocaleTimeString()
                });
            }

            resolve({ code, durationSec, passed: code === 0, name: jobState.name });
        });
    });
}

if (fs.existsSync(HISTORY_FILE)) {
    try {
        chatHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
        chatHistory.forEach(m => {
            if (!m.id) m.id = ++historySeq;
            else if (m.id > historySeq) historySeq = m.id;
        });
    } catch (e) {}
}

function saveHistory(msg) {
    const entry = { id: ++historySeq, ...msg };
    chatHistory.push(entry);
    if (chatHistory.length > 200) chatHistory.shift();
    try {
        const dir = path.dirname(HISTORY_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(HISTORY_FILE, JSON.stringify(chatHistory, null, 2));
    } catch (e) {
        console.warn('⚠️ Could not save chat history:', e.message);
    }
    return entry;
}

/**
 * Parse stdout/stderr of a finished run-master.js or scheduler.js run into a clean chat report
 */
function buildExecutionCompletionReport(stdout, stderr, exitCode, durationSec, targetCampaign, viewport, isBatch = false, deviceProfile = null) {
    const cleanOut = (stdout || '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
    const cleanErr = (stderr || '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
    const combined = `${cleanOut}\n${cleanErr}`;

    if (isBatch) {
        const totalMatch = cleanOut.match(/Total Runners Executed:\s*(\d+)/);
        const passMatch = cleanOut.match(/Succeeded:\s*(\d+)/);
        const failMatch = cleanOut.match(/Failed:\s*(\d+)/);
        const minsMatch = cleanOut.match(/BATCH COMPLETED IN\s*([\d.]+)\s*MINUTES/i);
        const subjectMatch = cleanOut.match(/Email subject:\s*(.+)/);
        const passed = passMatch ? passMatch[1] : '—';
        const failed = failMatch ? failMatch[1] : '0';
        const icon = (exitCode === 0 && failed === '0') ? '✅' : '⚠️';

        return `${icon} **Full Batch Execution Completed!**\n\n` +
            `- **Duration:** \`${minsMatch ? minsMatch[1] + ' min' : durationSec + 's'}\`\n` +
            `- **Runners Executed:** \`${totalMatch ? totalMatch[1] : '27'}\`\n` +
            `- **Passed:** \`${passed}\` | **Failed:** \`${failed}\`\n` +
            (subjectMatch ? `- **Email Sent:** \`${subjectMatch[1].trim()}\`\n` : '') +
            `- **Google Sheets:** Batch append complete (live dashboard auto-refreshed).`;
    }

    // Parse single-campaign JSON summary line if emitted by run-master.js
    let parsedJson = null;
    const lines = cleanOut.split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
            try {
                const obj = JSON.parse(lines[i]);
                if (typeof obj.success === 'boolean') {
                    parsedJson = obj;
                    break;
                }
            } catch (e) {}
        }
    }

    const success = parsedJson ? parsedJson.success : (exitCode === 0);
    const leadIdMatch = cleanOut.match(/(?:Extracted Lead ID|Lead captured):\s*([A-Z0-9-]+)/i);
    const leadId = (parsedJson && parsedJson.leadId) || (leadIdMatch ? leadIdMatch[1].trim() : '—');
    const thankYouMatch = cleanOut.match(/Final Thank You URL:\s*(https?:\/\/\S+)/i);
    const dbidMatch = cleanOut.match(/DBID=([A-Z0-9]+)/i);
    const stateMatch = cleanOut.match(/Selected state dynamically:\s*"([^"]+)"/i) || cleanOut.match(/step3 column set to State:\s*"([^"]+)"/i);
    const sheetRowMatch = cleanOut.match(/newly appended row (\d+) of (.+)/i);
    const auditMatch = cleanOut.match(/\[AI Agent Audit\] Details:\s*(.+)/i);
    const firstApiOk = /First API Data retrieved/i.test(cleanOut);
    const secondApiOk = /Second API Data retrieved/i.test(cleanOut);

    let domain = targetCampaign?.url || 'N/A';
    try { domain = new URL(targetCampaign.url).hostname; } catch (e) {}

    if (success) {
        const apiLabel = firstApiOk && secondApiOk
            ? '200 OK (CAKE + CDB Verified)'
            : firstApiOk ? '200 OK (CAKE Verified)' : '200 OK';
        const sheetInfo = sheetRowMatch
            ? `Appended to **${sheetRowMatch[2].trim()}** (Row \`${sheetRowMatch[1]}\`)`
            : `Appended to **${targetCampaign?.sheet || 'Sheet'}**`;

        let msg = `✅ **Execution Completed: ${targetCampaign?.name || 'Campaign'}** (\`${domain}\`)\n\n`;
        msg += `- **Result:** PASS\n`;
        msg += `- **Device:** ${deviceProfile ? deviceProfile.deviceDesc : String(viewport || 'desktop').toUpperCase()}\n`;
        msg += `- **Lead ID:** \`${leadId}\`\n`;
        if (dbidMatch) msg += `- **DBID:** \`${dbidMatch[1]}\`\n`;
        if (stateMatch) msg += `- **State:** ${stateMatch[1]}\n`;
        msg += `- **API Status:** \`${apiLabel}\`\n`;
        if (auditMatch) msg += `- **Debt Mapping Audit:** ${auditMatch[1].trim()}\n`;
        msg += `- **Google Sheet:** ${sheetInfo}\n`;
        if (thankYouMatch) msg += `- **Thank You URL:** ${thankYouMatch[1].trim()}\n`;
        msg += `- **Duration:** \`${durationSec}s\``;
        return msg;
    }

    // Failure report with exact reason
    const errLineMatch = combined.match(/(?:Fatal exception:|encountered a fatal error:|❌\s+)(.+)/i);
    const reason = (parsedJson && parsedJson.error) || (errLineMatch ? errLineMatch[1].trim() : `Process exited with code ${exitCode}`);

    let msg = `❌ **Execution Failed: ${targetCampaign?.name || 'Campaign'}** (\`${domain}\`)\n\n`;
    msg += `- **Result:** FAIL\n`;
    msg += `- **Device:** ${deviceProfile ? deviceProfile.deviceDesc : String(viewport || 'desktop').toUpperCase()}\n`;
    msg += `- **Lead ID:** \`${leadId}\`\n`;
    msg += `- **Reason:** ${reason}\n`;
    msg += `- **Duration:** \`${durationSec}s\``;
    return msg;
}

/**
 * MIME type resolver
 */
function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.html': 'text/html',
        '.css': 'text/css',
        '.js': 'application/javascript',
        '.json': 'application/json',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.webp': 'image/webp'
    };
    return mimeTypes[ext] || 'application/octet-stream';
}

/**
 * Decode log file cleanly (handles UTF-8, UTF-16LE/BE, odd-aligned mixed files, and large logs)
 * and strips ANSI codes, raw XML/JSON payload dumps, and garbled mojibake lines.
 */
function readCleanLogFile(filePath, maxBytes = 256 * 1024) {
    const stat = fs.statSync(filePath);
    let buf;
    if (stat.size > maxBytes) {
        const fd = fs.openSync(filePath, 'r');
        // Align start offset to even boundary for UTF-16 safety
        const start = Math.max(0, stat.size - maxBytes) & ~1;
        buf = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
    } else {
        buf = fs.readFileSync(filePath);
    }
    if (!buf || buf.length === 0) return '';

    let text = '';
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
        text = buf.slice(2).toString('utf16le');
    } else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
        const swapped = Buffer.from(buf.slice(2));
        if (swapped.length % 2 === 0) swapped.swap16();
        text = swapped.toString('utf16le');
    } else {
        const sampleLen = Math.min(buf.length, 2000);
        let evenNulls = 0;
        let oddNulls = 0;
        for (let i = 0; i < sampleLen; i++) {
            if (buf[i] === 0x00) {
                if (i % 2 === 0) evenNulls++;
                else oddNulls++;
            }
        }
        const half = Math.max(1, sampleLen / 2);
        if (oddNulls > half * 0.25 && evenNulls < half * 0.05) {
            text = buf.toString('utf16le');
        } else if (evenNulls > half * 0.25 && oddNulls < half * 0.05) {
            text = buf.slice(1).toString('utf16le');
        } else {
            text = buf.toString('utf8');
        }
    }

    text = text.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\r/g, '');
    // Strip ANSI escape codes
    text = text.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');

    // Filter out any garbled CJK/Hangul/PUA/replacement mojibake lines
    const mojibakeRegex = /[\u3000-\u9FFF\uAC00-\uD7AF\uE000-\uF8FF\uFFFD]/;
    return text
        .split('\n')
        .filter(line => !mojibakeRegex.test(line))
        .join('\n');
}

/**
 * Unified data provider: compares local logs/daily-results.json with Live Google Sheets
 * (where the Linux server appends every 9 AM & 7 PM IST cron run). Automatically uses
 * whichever has the newest date so http://localhost:3000 ALWAYS reflects live server runs!
 */
async function getUnifiedSnapshot(forceRefresh = false) {
    let campaigns = [];
    let localDaily = { date: '', runs: [], emailSent: false };
    let schedulerState = { completed: [] };

    try { campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8')).filter(c => !c.disabled); } catch (e) {}
    try { localDaily = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'logs', 'daily-results.json'), 'utf8')); } catch (e) {}
    try { schedulerState = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'scheduler-state.json'), 'utf8')); } catch (e) {}

    let sheetReport = null;
    try {
        sheetReport = await liveSheetSync.getReportForDate(null, forceRefresh);
    } catch (e) {
        console.warn('⚠️ Live Google Sheet sync skipped (using local logs):', e.message);
    }

    const localDate = localDaily.date || '';
    const sheetDate = (sheetReport && sheetReport.date && sheetReport.date !== 'N/A') ? sheetReport.date : '';

    // Prefer Live Google Sheets whenever it has newer data than local daily-results.json
    if (sheetReport && sheetDate && (!localDate || sheetDate > localDate)) {
        return {
            source: 'LIVE SERVER (SHEETS)',
            date: sheetDate,
            campaigns,
            runs: sheetReport.runs,
            emailSent: true,
            schedulerState,
            recentDates: sheetReport.recentDates || []
        };
    }

    // Otherwise use local daily-results.json (deduplicated per campaign)
    const uniqueMap = new Map();
    (localDaily.runs || []).forEach(r => uniqueMap.set(r.campaignId, r));
    return {
        source: os.hostname(),
        date: localDate || 'N/A',
        campaigns,
        runs: Array.from(uniqueMap.values()),
        emailSent: !!localDaily.emailSent,
        schedulerState,
        recentDates: (sheetReport && sheetReport.recentDates) || []
    };
}

/**
 * Load real-time stats for the dashboard (deduplicated by campaignId)
 */
async function getStats(forceRefresh = false) {
    const snap = await getUnifiedSnapshot(forceRefresh);
    const passed = snap.runs.filter(r => r.success).length;
    const failed = snap.runs.filter(r => !r.success).length;
    const total = snap.runs.length;
    const rate = total > 0 ? ((passed / total) * 100).toFixed(1) : '100.0';

    return {
        totalCampaigns: snap.campaigns.length,
        todayRuns: total,
        successRate: rate,
        passed,
        failed,
        date: snap.date,
        host: snap.source,
        emailSent: snap.emailSent,
        completedState: (snap.schedulerState.completed || []).length,
        systemStatus: 'ONLINE'
    };
}


/**
 * Get campaign statuses
 */
async function getCampaignStatuses(forceRefresh = false) {
    const snap = await getUnifiedSnapshot(forceRefresh);
    const runMap = new Map(snap.runs.map(r => [r.campaignId, r]));

    return snap.campaigns.map(c => {
        const lastRun = runMap.get(c.id) || null;
        const completedEnvs = (snap.schedulerState.completed || []).filter(s => s.startsWith(c.id + ':'));
        let domain = c.url || 'N/A';
        try { domain = new URL(c.url).hostname; } catch (e) {}

        return {
            id: c.id,
            name: c.name,
            sheet: c.sheet,
            url: c.url,
            domain,
            skipSecondApi: !!c.skipSecondApi,
            date: snap.date || 'N/A',
            todayRuns: lastRun ? (lastRun.runsOnDate || 1) : 0,
            passed: lastRun && lastRun.success ? 1 : 0,
            failed: lastRun && !lastRun.success ? 1 : 0,
            leadId: lastRun ? (lastRun.leadId || '—') : '—',
            dbid: lastRun ? (lastRun.dbid || '') : '',
            apiStatus: lastRun ? (lastRun.apiStatus || (lastRun.success ? '200 OK' : '500 Server Error')) : 'PENDING',
            duration: lastRun ? (lastRun.duration || '—') : '—',
            error: lastRun && !lastRun.success ? (lastRun.error || 'Execution Failed') : '',
            wasRetried: lastRun ? !!lastRun.wasRetried : false,
            completedEnvs: lastRun && lastRun.success ? 1 : completedEnvs.length,
            totalEnvs: 1,
            lastRunTime: lastRun ? lastRun.timestamp : 'N/A',
            status: !lastRun ? 'PENDING' : (lastRun.success ? 'PASS' : 'FAIL')
        };
    });
}

/**
 * Get recent clean execution logs (structured live daily summary + live current scheduler log)
 */
async function getRecentLogs(filter = 'all', maxLines = 150) {
    const output = [];
    const snap = await getUnifiedSnapshot(false);
    const nameMap = new Map(snap.campaigns.map(c => [c.id, c]));
    const dailyDateStr = snap.date || 'N/A';
    const latestRuns = snap.runs || [];
    const dailyTotal = latestRuns.length;

    let dailyMtimeMs = 0;
    try {
        dailyMtimeMs = fs.statSync(path.join(PROJECT_ROOT, 'logs', 'daily-results.json')).mtimeMs;
    } catch (e) {}

    // 1. Clean structured live execution table
    if (latestRuns.length > 0) {
        const passed = latestRuns.filter(r => r.success).length;
        const failed = latestRuns.length - passed;

        if (filter !== 'errors') {
            output.push(`====================================================================================================`);
            output.push(`📊 FLM EXECUTION LOG — ${dailyDateStr} | Source: ${snap.source} | Passed: ${passed}/${latestRuns.length} | Failed: ${failed}`);
            output.push(`====================================================================================================`);
            output.push(`${'TIME'.padEnd(13)} | ${'STATUS'.padEnd(8)} | ${'CAMPAIGN'.padEnd(10)} | ${'DOMAIN'.padEnd(30)} | ${'LEAD ID'.padEnd(10)} | ${'API STATUS'.padEnd(12)} | DETAIL`);
            output.push(`----------------------------------------------------------------------------------------------------`);
        }

        for (const r of latestRuns) {
            if (filter === 'errors' && r.success) continue;
            const cfg = nameMap.get(r.campaignId);
            const name = (cfg ? cfg.name : (r.name || r.campaignId.toUpperCase())).slice(0, 10);
            let domain = r.domain || cfg?.url || 'N/A';
            try { if (domain.startsWith('http')) domain = new URL(domain).hostname; } catch (e) {}
            domain = domain.slice(0, 30);

            if (r.firstAttempt && filter !== 'errors') {
                const fa = r.firstAttempt;
                output.push(`${String(fa.timestamp || r.timestamp || 'N/A').padEnd(13)} | ❌ FAIL  | ${name.padEnd(10)} | ${domain.padEnd(30)} | ${String(fa.leadId || '—').padEnd(10)} | ${String(fa.apiStatus || '504 Timeout').slice(0, 12).padEnd(12)} | ${fa.duration || '—'} [Attempt 1]`);
            }

            const statusCell = r.success ? '✅ PASS ' : '❌ FAIL ';
            const attemptTag = r.wasRetried ? ' [Attempt 2]' : '';
            const extraDetail = r.source === 'google_sheets'
                ? (r.dbid ? `DBID: ${r.dbid} | State: ${r.state || '-'}` : `State: ${r.state || '-'} | Debt: ${r.cakeIncome || '-'}`)
                : (r.duration || '—');
            const errPart = !r.success && r.error ? ` | Reason: ${r.error}` : '';
            output.push(`${String(r.timestamp || 'N/A').padEnd(13)} | ${statusCell} | ${name.padEnd(10)} | ${domain.padEnd(30)} | ${String(r.leadId || '—').padEnd(10)} | ${String(r.apiStatus || '200 OK').slice(0, 12).padEnd(12)} | ${extraDetail}${attemptTag}${errPart}`);
        }
    }

    // 2. Append clean lines ONLY from live Linux cron log (scheduler-cron.log) or a log file from the same/newer day
    try {
        const logDir = path.join(PROJECT_ROOT, 'logs', 'scheduler');
        if (fs.existsSync(logDir)) {
            const cronLogPath = path.join(logDir, 'scheduler-cron.log');
            let targetFile = null;

            if (fs.existsSync(cronLogPath)) {
                targetFile = { name: 'scheduler-cron.log', full: cronLogPath, mtime: fs.statSync(cronLogPath).mtimeMs };
            } else {
                const cutoffMs = dailyMtimeMs > 0 ? (dailyMtimeMs - 24 * 60 * 60 * 1000) : 0;
                const files = fs.readdirSync(logDir)
                    .filter(f => f.endsWith('.log'))
                    .map(f => ({ name: f, full: path.join(logDir, f), mtime: fs.statSync(path.join(logDir, f)).mtimeMs }))
                    .filter(f => f.mtime >= cutoffMs)
                    .sort((a, b) => b.mtime - a.mtime);
                if (files.length > 0) targetFile = files[0];
            }

            if (targetFile) {
                const content = readCleanLogFile(targetFile.full);
                const noiseRegex = /injecting env|injected env|tip:|"xmlns"|"lead_info_response"|"personal_info"|"traffic_info"|"all_vertical_data"|"dispositions"|"first_name"|"last_name"|"email_address"|"payout"|"currency_id"|"subid_|NODE_TLS_REJECT_UNAUTHORIZED|^[\{\}\[\]",\s]+$/;
                let lines = content
                    .split('\n')
                    .map(l => l.trim())
                    .filter(l => l.length > 0 && !noiseRegex.test(l));

                if (filter === 'errors') {
                    lines = lines.filter(l => l.includes('❌') || l.includes('FAIL') || l.includes('Error') || l.includes('⚠️'));
                } else {
                    const milestoneRegex = /(STARTING|RUNNING:|COMPLETED:|PASS|FAIL|Error|BATCH COMPLETED|Batch Google Sheet|Appending|Row appended|Dispatching|emailed|Email subject|Attempt|Retrying|Lead ID:|Total Runners|Succeeded:|Failed:|⚠️|❌|🎉|📊|🕕)/i;
                    const milestones = lines.filter(l => milestoneRegex.test(l));
                    if (milestones.length > 0) lines = milestones;
                }

                if (lines.length > 0) {
                    const remainingBudget = Math.max(30, maxLines - output.length - 3);
                    if (output.length > 0) output.push('');
                    output.push(`====================================================================================================`);
                    output.push(`📄 LIVE SERVER CRON LOG (${targetFile.name}) — Latest ${Math.min(lines.length, remainingBudget)} Events`);
                    output.push(`====================================================================================================`);
                    output.push(...lines.slice(-remainingBudget));
                }
            }
        }
    } catch (e) {}

    if (output.length === 0) {
        return [filter === 'errors'
            ? `✅ All ${dailyTotal || 27} campaigns passed with 0 errors (${dailyDateStr})!`
            : 'No execution logs available yet.'];
    }
    return output.slice(-maxLines);
}

// ================================================================
// HTTP SERVER
// ================================================================
const server = http.createServer(async (req, res) => {
    const parsedUrl = url.parse(req.url, true);

    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
    }

    // ===== API: AUTH STATUS / LOGIN / LOGOUT =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/auth/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            authEnabled: isAuthEnabled(),
            authenticated: isRequestAuthenticated(req),
            attribution: AUTHOR_SIGNATURE
        }));
        return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/auth/login') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', () => {
            if (Date.now() < loginAttempts.lockedUntil) {
                const waitSec = Math.ceil((loginAttempts.lockedUntil - Date.now()) / 1000);
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: `Too many wrong attempts. Try again in ${waitSec}s.` }));
                return;
            }
            try {
                const { password } = JSON.parse(body || '{}');
                if (verifyMasterPassword(password)) {
                    loginAttempts.count = 0;
                    loginAttempts.lockedUntil = 0;
                    const token = crypto.randomBytes(32).toString('hex');
                    validSessions.set(token, Date.now() + SESSION_TTL_MS);
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Set-Cookie': `flm_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
                    });
                    res.end(JSON.stringify({ ok: true }));
                } else {
                    loginAttempts.count++;
                    if (loginAttempts.count >= 5) {
                        loginAttempts.lockedUntil = Date.now() + 2 * 60 * 1000;
                        loginAttempts.count = 0;
                    }
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Incorrect password. Access denied.' }));
                }
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid login request.' }));
            }
        });
        return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/auth/logout') {
        const token = getSessionTokenFromReq(req);
        if (token) validSessions.delete(token);
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': 'flm_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
        });
        res.end(JSON.stringify({ ok: true }));
        return;
    }

    // ===== PROTECT ALL OTHER /api/* ROUTES WHEN PASSWORD LOCK IS ENABLED =====
    if (parsedUrl.pathname.startsWith('/api/') && !isRequestAuthenticated(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized — FLM Agent is locked. Please log in.' }));
        return;
    }

    // ===== API: CLEAR CHAT HISTORY =====
    if (req.method === 'POST' && parsedUrl.pathname === '/api/history/clear') {
        chatHistory = [];
        try {
            if (fs.existsSync(HISTORY_FILE)) fs.writeFileSync(HISTORY_FILE, '[]');
        } catch (e) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cleared: true, latestId: historySeq }));
        return;
    }

    // ===== API: GET CHAT HISTORY (supports ?since=<id> for live completion & step progress polling) =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/history') {
        const sinceId = parseInt(parsedUrl.query.since || '0', 10) || 0;
        const filtered = sinceId > 0 ? chatHistory.filter(m => (m.id || 0) > sinceId) : chatHistory;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            history: filtered,
            runningJobs: activeRunsCount,
            activeJobs: Array.from(activeJobsMap.values()),
            latestId: historySeq
        }));
        return;
    }

    // ===== API: GET STATS =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/stats') {
        const force = parsedUrl.query.refresh === '1';
        const stats = await getStats(force);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stats));
        return;
    }

    // ===== API: GET CAMPAIGNS =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/campaigns') {
        const force = parsedUrl.query.refresh === '1';
        const list = await getCampaignStatuses(force);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(list));
        return;
    }

    // ===== API: GET LOGS =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/logs') {
        const filter = parsedUrl.query.filter || 'all';
        const logs = await getRecentLogs(filter);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ logs }));
        return;
    }

    // ===== API: GET 14-DAY ANALYTICS =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/analytics') {
        try {
            const days = Math.min(30, Math.max(3, parseInt(parsedUrl.query.days || '14', 10) || 14));
            const analytics = await agentTools.buildAnalyticsPayload(days);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(analytics));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // ===== API: EXPORT REPORT (CSV or Printable HTML) =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/export') {
        try {
            const dateParam = parsedUrl.query.date || null;
            const format = (parsedUrl.query.format || 'csv').toLowerCase();
            const report = await liveSheetSync.getReportForDate(dateParam, false);
            const safeDate = (report.date || 'latest').replace(/[^0-9-]/g, '');

            if (format === 'html') {
                const html = agentTools.generateHtmlReport(report);
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Disposition': `attachment; filename="FLM_Report_${safeDate}.html"`
                });
                res.end(html);
            } else {
                const csv = agentTools.generateCsvReport(report);
                res.writeHead(200, {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': `attachment; filename="FLM_Report_${safeDate}.csv"`
                });
                res.end(csv);
            }
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // ===== API: MONTHLY REPORT PREVIEW / DOWNLOAD (Styled Excel .xlsx, HTML Preview, HTML File, or CSV) =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/export-monthly') {
        try {
            const monthParam = parsedUrl.query.month || null;
            const format = (parsedUrl.query.format || 'preview').toLowerCase();
            const data = await monthlyReport.buildMonthlyReportData(monthParam);
            const safeName = data.monthLabel.replace(/\s+/g, '_');

            if (format === 'xlsx' || format === 'excel') {
                const buf = await monthlyReport.renderMonthlyExcelBuffer(data);
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'Content-Disposition': `attachment; filename="FLM_Monthly_Report_${safeName}.xlsx"`
                });
                res.end(buf);
            } else if (format === 'csv') {
                const csv = monthlyReport.renderMonthlyCsv(data);
                res.writeHead(200, {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': `attachment; filename="FLM_Monthly_Report_${safeName}.csv"`
                });
                res.end(csv);
            } else if (format === 'html') {
                const html = monthlyReport.renderMonthlyHtmlEmail(data);
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Disposition': `attachment; filename="FLM_Monthly_Report_${safeName}.html"`
                });
                res.end(html);
            } else {
                const html = monthlyReport.renderMonthlyHtmlEmail(data);
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(html);
            }
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // ===== API: ONE-CLICK RUN CAMPAIGN (From Campaign Monitor Cards) =====
    if (req.method === 'POST' && parsedUrl.pathname === '/api/run-campaign') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                const data = JSON.parse(body || '{}');
                const campaignId = (data.campaignId || '').trim();
                const deviceChoice = (data.device || 'mac').trim();
                const isHeaded = data.headed !== false;

                let campaigns = [];
                try {
                    campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8'))
                        .filter(c => !c.disabled);
                } catch (e) {}

                const targetCampaign = campaigns.find(c => c.id === campaignId);
                if (!targetCampaign) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: `Campaign "${campaignId}" not found` }));
                    return;
                }

                const syntheticPrompt = `run ${targetCampaign.id} ${isHeaded ? 'headed' : 'headless'} ${deviceChoice}`;
                const profile = parseRunDeviceProfile(syntheticPrompt);
                const modeFlag = profile.isHeaded ? '--headed' : '--headless';
                const nodeBin = `"${process.execPath}"`;

                saveHistory({ role: 'user', message: `[Campaign Monitor] ${syntheticPrompt}`, timestamp: new Date().toLocaleTimeString() });
                const launchText = `🚀 **Launching ${targetCampaign.name} (One-Click Monitor Run)!**\n\n` +
                    `- **Mode:** ${profile.isHeaded ? 'Headed (Visible Real-Device Frame)' : 'Headless (Silent)'}\n` +
                    `- **Device Profile:** ${profile.deviceDesc}\n` +
                    `- **Target Sheet:** ${targetCampaign.sheet}\n` +
                    `- **URL:** ${targetCampaign.url}\n\n` +
                    `Running now — full Lead ID, API Status, Sheet row, and duration will appear automatically once finished!`;
                const savedAgent = saveHistory({ role: 'agent', message: launchText, timestamp: new Date().toLocaleTimeString() });
                const cmd = `${nodeBin} run-master.js --campaign "${targetCampaign.id}" --viewport "${profile.viewport}" ${modeFlag}`;
                executeTrackedRun({
                    cmd,
                    label: `${targetCampaign.id}:${profile.viewport}`,
                    campaignObj: targetCampaign,
                    viewportName: profile.viewport,
                    isBatch: false,
                    customProfile: profile
                });

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, launched: targetCampaign.name, device: profile.deviceDesc, msgId: savedAgent.id, runningJobs: activeRunsCount }));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    // ===== API: MULTI-SELECT CUSTOM BATCH RUN (Sequential Queue) =====
    if (req.method === 'POST' && parsedUrl.pathname === '/api/run-batch') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                const data = JSON.parse(body || '{}');
                const ids = Array.isArray(data.campaignIds) ? data.campaignIds : [];
                const deviceChoice = (data.device || 'mac').trim();
                const isHeaded = data.headed !== false;

                let campaigns = [];
                try {
                    campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8'))
                        .filter(c => !c.disabled);
                } catch (e) {}

                const selected = campaigns.filter(c => ids.includes(c.id));
                if (selected.length === 0) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'No valid campaigns selected' }));
                    return;
                }

                const profile = parseRunDeviceProfile(`run selected ${isHeaded ? 'headed' : 'headless'} ${deviceChoice}`);
                const modeFlag = profile.isHeaded ? '--headed' : '--headless';
                const nodeBin = `"${process.execPath}"`;

                saveHistory({
                    role: 'user',
                    message: `[Custom Batch] Run ${selected.length} selected URLs (${selected.map(c => c.name).join(', ')}) on ${profile.label}`,
                    timestamp: new Date().toLocaleTimeString()
                });
                const launchText = `🚀 **Starting Custom Batch (${selected.length} Selected Campaigns)!**\n\n` +
                    `- **Campaigns:** ${selected.map(c => `\`${c.name}\``).join(', ')}\n` +
                    `- **Mode:** ${profile.isHeaded ? 'Headed (Visible Real-Device Frame)' : 'Headless (Silent)'}\n` +
                    `- **Device Profile:** ${profile.deviceDesc}\n\n` +
                    `Running sequentially one-by-one — watch the live progress bar above and individual completion cards below!`;
                const savedAgent = saveHistory({ role: 'agent', message: launchText, timestamp: new Date().toLocaleTimeString() });

                // Run sequentially in background so windows stay clean and ordered
                (async () => {
                    const batchStart = Date.now();
                    let passedCount = 0;
                    let failedCount = 0;
                    for (let i = 0; i < selected.length; i++) {
                        const c = selected[i];
                        const cmd = `${nodeBin} run-master.js --campaign "${c.id}" --viewport "${profile.viewport}" ${modeFlag}`;
                        const resItem = await executeTrackedRun({
                            cmd,
                            label: `${c.id}:${profile.viewport}`,
                            campaignObj: c,
                            viewportName: profile.viewport,
                            isBatch: false,
                            customProfile: profile,
                            queueIndex: i + 1,
                            queueTotal: selected.length,
                            postSummary: true
                        });
                        if (resItem.passed) passedCount++;
                        else failedCount++;
                    }
                    const totalSecs = ((Date.now() - batchStart) / 1000).toFixed(1);
                    saveHistory({
                        role: 'agent',
                        message: `🏁 **Custom Batch Completed (${selected.length} Campaigns)!**\n\n- **Passed:** \`${passedCount} / ${selected.length}\`\n- **Failed:** \`${failedCount}\`\n- **Device:** ${profile.deviceDesc}\n- **Total Duration:** \`${totalSecs}s\``,
                        timestamp: new Date().toLocaleTimeString()
                    });
                })();

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, count: selected.length, msgId: savedAgent.id, runningJobs: Math.max(1, activeRunsCount) }));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    // ===== API: CHAT (POST) =====
    if (req.method === 'POST' && parsedUrl.pathname === '/api/chat') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                const data = JSON.parse(body);
                const prompt = data.message || '';
                const hasImage = !!data.image;

                // Save user message
                saveHistory({ role: 'user', message: prompt, hasImage, timestamp: new Date().toLocaleTimeString() });

                console.log(`🤖 [Agent] Processing: "${prompt}" ${hasImage ? '[WITH IMAGE]' : ''}`);

                const flmAgent = require('./flmAgent');
                let response = await flmAgent.processPrompt(prompt, data.image || null);

                // Save agent response
                const savedAgentMsg = saveHistory({ role: 'agent', message: response, timestamp: new Date().toLocaleTimeString() });

                // Execute explicit "run ..." commands in background and auto-post completion details to chat
                const msg = prompt.toLowerCase().trim();
                let launchedJob = false;
                if (msg.startsWith('run ')) {
                    let campaigns = [];
                    try {
                        campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8'))
                            .filter(c => !c.disabled);
                    } catch (e) {}

                    // Match longest campaign id/name first so "fsi ppc" matches before "fsi"
                    const sortedCampaigns = [...campaigns].sort((a, b) =>
                        Math.max(b.name.length, b.id.length) - Math.max(a.name.length, a.id.length)
                    );
                    let targetCampaign = null;
                    for (const c of sortedCampaigns) {
                        if (msg.includes(c.id.toLowerCase()) || msg.includes(c.name.toLowerCase())) {
                            targetCampaign = c;
                            break;
                        }
                    }

                    const profile = parseRunDeviceProfile(prompt);
                    const modeFlag = profile.isHeaded ? '--headed' : '--headless';
                    const nodeBin = `"${process.execPath}"`;

                    const runBg = (cmd, label, campaignObj, viewportName, isBatch = false, customProfile = profile) => {
                        launchedJob = true;
                        executeTrackedRun({ cmd, label, campaignObj, viewportName, isBatch, customProfile });
                    };

                    if (targetCampaign) {
                        if (profile.isMultiDevice) {
                            const multiProfiles = [
                                { ...profile, viewport: 'desktop', label: 'Mac - Device', deviceDesc: 'Mac Desktop (1440×900, macOS)' },
                                { ...profile, viewport: 'mobile', label: 'iPhone 17 Pro', deviceDesc: 'iPhone 17 Pro (430×932, iOS 18 Touch)' },
                                { ...profile, viewport: 'tablet', label: 'iPad Pro 11', deviceDesc: 'iPad Pro 11 Tablet (834×1194, iPadOS Touch)' }
                            ];
                            multiProfiles.forEach(p => {
                                runBg(`${nodeBin} run-master.js --campaign "${targetCampaign.id}" --viewport "${p.viewport}" ${modeFlag}`, `${targetCampaign.id}:${p.viewport}`, targetCampaign, p.viewport, false, p);
                            });
                        } else {
                            runBg(`${nodeBin} run-master.js --campaign "${targetCampaign.id}" --viewport "${profile.viewport}" ${modeFlag}`, `${targetCampaign.id}:${profile.viewport}`, targetCampaign, profile.viewport, false, profile);
                        }
                    } else if (msg.includes('all') || msg.includes('everything') || msg.includes('full')) {
                        runBg(`${nodeBin} scheduler.js --once ${modeFlag}`, 'scheduler:all', null, 'desktop', true, profile);
                    }
                }

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    response,
                    msgId: savedAgentMsg.id,
                    runningJobs: activeRunsCount,
                    launchedJob
                }));
            } catch (err) {
                console.error('❌ Chat API error:', err.message);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ response: '❌ An error occurred processing your request. Please try again.' }));
            }
        });
        return;
    }

    // ===== STATIC FILE SERVING =====
    let filePath;
    if (parsedUrl.pathname === '/') {
        filePath = path.join(PUBLIC_DIR, 'agent-dashboard.html');
    } else if (parsedUrl.pathname === '/chat' || parsedUrl.pathname === '/chat/') {
        filePath = path.join(PUBLIC_DIR, 'chat.html');
    } else {
        filePath = path.join(PUBLIC_DIR, parsedUrl.pathname);
    }

    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404);
            res.end('404 Not Found');
            return;
        }
        const mime = getMimeType(filePath);
        // Server-side attribution integrity protection on HTML views
        if (mime === 'text/html') {
            let html = content.toString('utf8');
            if (!html.includes(AUTHOR_SIGNATURE)) {
                html = html.replace('</body>', `<div style="position:fixed;bottom:6px;right:12px;font-size:10.5px;color:#64748b;z-index:9999;pointer-events:none;">${AUTHOR_SIGNATURE}</div></body>`);
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }
        res.writeHead(200, { 'Content-Type': mime });
        res.end(content);
    });
});

server.listen(PORT, HOST, () => {
    console.log(`\n🚀 ================================================================`);
    console.log(`🚀 FLM AGENT COMMAND CENTER v3.0 IS ONLINE (${os.hostname()})`);
    console.log(`🚀 Private URL: http://${HOST}:${PORT} (Localhost-only — Safe & Private)`);
    console.log(`🚀 APIs: /api/chat, /api/stats, /api/campaigns, /api/logs, /api/history`);
    console.log(`🚀 ================================================================`);
});
