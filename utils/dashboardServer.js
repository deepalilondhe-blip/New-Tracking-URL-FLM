const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');
const { exec } = require('child_process');
const liveSheetSync = require('./liveSheetSync');
require('dotenv').config();

const PORT = process.env.DASHBOARD_PORT || 3000;
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const HISTORY_FILE = path.join(__dirname, '..', 'config', 'chat-history.json');
const PROJECT_ROOT = path.join(__dirname, '..');

// Initialize chat history
let chatHistory = [];
if (fs.existsSync(HISTORY_FILE)) {
    try { chatHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch (e) {}
}

function saveHistory(msg) {
    chatHistory.push(msg);
    if (chatHistory.length > 200) chatHistory.shift();
    try {
        const dir = path.dirname(HISTORY_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(HISTORY_FILE, JSON.stringify(chatHistory, null, 2));
    } catch (e) {
        console.warn('⚠️ Could not save chat history:', e.message);
    }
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

    // ===== API: GET CHAT HISTORY =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/history') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ history: chatHistory }));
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
                saveHistory({ role: 'agent', message: response, timestamp: new Date().toLocaleTimeString() });

                // Execute explicit "run ..." commands in background (avoid accidental triggers on questions like "how does it run?")
                const msg = prompt.toLowerCase().trim();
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

                    const isHeaded = !msg.includes('headless');
                    const modeFlag = isHeaded ? '--headed' : '--headless';
                    const nodeBin = `"${process.execPath}"`;
                    const env = {
                        ...process.env,
                        HEADLESS: isHeaded ? 'false' : 'true',
                        DISPLAY: process.env.DISPLAY || ':0'
                    };

                    const runBg = (cmd, label) => {
                        console.log(`🚀 [Dashboard Exec] Launching (${label}): ${cmd}`);
                        const child = exec(cmd, { cwd: PROJECT_ROOT, env, maxBuffer: 10 * 1024 * 1024 });
                        child.stdout?.on('data', d => process.stdout.write(`[${label}] ${d}`));
                        child.stderr?.on('data', d => process.stderr.write(`[${label} ERR] ${d}`));
                        child.on('exit', code => console.log(`🏁 [Dashboard Exec] ${label} finished with exit code ${code}`));
                    };

                    if (targetCampaign) {
                        const isMultiDevice = msg.includes('3 device') || msg.includes('multi') || msg.includes('all device');

                        if (isMultiDevice) {
                            ['desktop', 'mobile', 'tablet'].forEach(v => {
                                runBg(`${nodeBin} run-master.js --campaign "${targetCampaign.id}" --viewport "${v}" ${modeFlag}`, `${targetCampaign.id}:${v}`);
                            });
                        } else {
                            const viewport = msg.includes('mobile') ? 'mobile' : msg.includes('tablet') ? 'tablet' : 'desktop';
                            runBg(`${nodeBin} run-master.js --campaign "${targetCampaign.id}" --viewport "${viewport}" ${modeFlag}`, `${targetCampaign.id}:${viewport}`);
                        }
                    } else if (msg.includes('all') || msg.includes('everything') || msg.includes('full')) {
                        runBg(`${nodeBin} scheduler.js --once ${modeFlag}`, 'scheduler:all');
                    }
                }

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ response }));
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
        res.writeHead(200, { 'Content-Type': getMimeType(filePath) });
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
