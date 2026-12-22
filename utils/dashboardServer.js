const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');
const { exec } = require('child_process');
require('dotenv').config();

const PORT = 3000;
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
 * Decode log file cleanly (handles both UTF-8 and legacy Windows UTF-16LE logs)
 */
function readCleanLogFile(filePath) {
    const buf = fs.readFileSync(filePath);
    if (!buf || buf.length === 0) return '';
    let isUtf16Le = (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE);
    if (!isUtf16Le) {
        const sampleLen = Math.min(buf.length, 400);
        let nullBytes = 0;
        for (let i = 0; i < sampleLen; i++) {
            if (buf[i] === 0x00) nullBytes++;
        }
        if (nullBytes > sampleLen * 0.2) isUtf16Le = true;
    }
    let text = buf.toString(isUtf16Le ? 'utf16le' : 'utf8');
    text = text.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\r/g, '');
    // Strip ANSI escape codes
    text = text.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
    return text;
}

/**
 * Load real-time stats for the dashboard (deduplicated by campaignId)
 */
function getStats() {
    let campaigns = [];
    let dailyResults = { date: 'N/A', runs: [], emailSent: false };
    let schedulerState = { completed: [] };

    try { campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8')).filter(c => !c.disabled); } catch (e) {}
    try { dailyResults = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'logs', 'daily-results.json'), 'utf8')); } catch (e) {}
    try { schedulerState = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'scheduler-state.json'), 'utf8')); } catch (e) {}

    const uniqueMap = new Map();
    (dailyResults.runs || []).forEach(r => uniqueMap.set(r.campaignId, r));
    const latestRuns = Array.from(uniqueMap.values());

    const passed = latestRuns.filter(r => r.success).length;
    const failed = latestRuns.filter(r => !r.success).length;
    const total = latestRuns.length;
    const rate = total > 0 ? ((passed / total) * 100).toFixed(1) : '100.0';

    return {
        totalCampaigns: campaigns.length,
        todayRuns: total,
        successRate: rate,
        passed,
        failed,
        date: dailyResults.date,
        host: os.hostname(),
        emailSent: dailyResults.emailSent,
        completedState: schedulerState.completed.length,
        systemStatus: 'ONLINE'
    };
}

/**
 * Get campaign statuses
 */
function getCampaignStatuses() {
    let campaigns = [];
    let dailyResults = { date: 'N/A', runs: [] };
    let schedulerState = { completed: [] };

    try { campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8')).filter(c => !c.disabled); } catch (e) {}
    try { dailyResults = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'logs', 'daily-results.json'), 'utf8')); } catch (e) {}
    try { schedulerState = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'scheduler-state.json'), 'utf8')); } catch (e) {}

    return campaigns.map(c => {
        const runs = (dailyResults.runs || []).filter(r => r.campaignId === c.id);
        const lastRun = runs.length > 0 ? runs[runs.length - 1] : null;
        const completedEnvs = schedulerState.completed.filter(s => s.startsWith(c.id + ':'));
        let domain = c.url || 'N/A';
        try { domain = new URL(c.url).hostname; } catch (e) {}

        return {
            id: c.id,
            name: c.name,
            sheet: c.sheet,
            url: c.url,
            domain,
            date: dailyResults.date || 'N/A',
            todayRuns: runs.length,
            passed: lastRun && lastRun.success ? 1 : 0,
            failed: lastRun && !lastRun.success ? 1 : 0,
            leadId: lastRun ? (lastRun.leadId || '—') : '—',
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
 * Get recent clean execution logs (structured live daily summary + latest scheduler log)
 */
function getRecentLogs(filter = 'all', maxLines = 150) {
    const output = [];

    // 1. Clean structured live execution trace from logs/daily-results.json
    try {
        const campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8'));
        const nameMap = new Map(campaigns.map(c => [c.id, c]));
        const daily = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'logs', 'daily-results.json'), 'utf8'));
        const uniqueMap = new Map();
        (daily.runs || []).forEach(r => uniqueMap.set(r.campaignId, r));
        const latestRuns = Array.from(uniqueMap.values());

        if (latestRuns.length > 0) {
            const passed = latestRuns.filter(r => r.success).length;
            const failed = latestRuns.length - passed;
            if (filter !== 'errors') {
                output.push(`====================================================================`);
                output.push(`📊 LATEST EXECUTION SUMMARY (${daily.date}) — Total: ${latestRuns.length} | Passed: ${passed} | Failed: ${failed}`);
                output.push(`====================================================================`);
            }
            for (const r of latestRuns) {
                if (filter === 'errors' && r.success) continue;
                const cfg = nameMap.get(r.campaignId);
                const name = cfg ? cfg.name : r.campaignId.toUpperCase();
                let domain = cfg?.url || 'N/A';
                try { domain = new URL(domain).hostname; } catch (e) {}
                const icon = r.success ? '✅ PASS' : '❌ FAIL';
                const attemptTag = r.wasRetried ? ' [Attempt 2 Retried]' : '';
                const errPart = !r.success && r.error ? ` | Reason: ${r.error}` : '';
                output.push(`[${r.timestamp || 'N/A'}] ${icon}${attemptTag} | ${name.padEnd(10)} | ${domain.padEnd(22)} | Lead ID: ${String(r.leadId || '—').padEnd(10)} | API: ${r.apiStatus || '200 OK'} | Time: ${r.duration || '—'}${errPart}`);
            }
        }
    } catch (e) {}

    // 2. Append clean decoded lines from most recently modified scheduler .log file
    try {
        const logDir = path.join(PROJECT_ROOT, 'logs', 'scheduler');
        if (fs.existsSync(logDir)) {
            const files = fs.readdirSync(logDir)
                .filter(f => f.endsWith('.log'))
                .map(f => ({ name: f, full: path.join(logDir, f), mtime: fs.statSync(path.join(logDir, f)).mtimeMs }))
                .sort((a, b) => b.mtime - a.mtime);

            if (files.length > 0) {
                const latestFile = files[0];
                const content = readCleanLogFile(latestFile.full);
                let lines = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);
                // Filter out noisy raw XML/JSON payload dump lines so logs stay clean and readable
                lines = lines.filter(l => !/^[\{\}\[\]",\s]+$/.test(l) && !l.startsWith('"$":') && !l.startsWith('"xmlns":'));

                if (filter === 'errors') {
                    lines = lines.filter(l => l.includes('❌') || l.includes('FAIL') || l.includes('Error') || l.includes('⚠️'));
                }

                if (lines.length > 0) {
                    if (output.length > 0) output.push('');
                    output.push(`--- Recent Scheduler File Log: ${latestFile.name} ---`);
                    output.push(...lines.slice(-Math.max(40, maxLines - output.length)));
                }
            }
        }
    } catch (e) {}

    if (output.length === 0) {
        return [filter === 'errors' ? '✅ No errors found in the latest execution!' : 'No execution logs available yet.'];
    }
    return output.slice(-maxLines);
}

// ================================================================
// HTTP SERVER
// ================================================================
const server = http.createServer((req, res) => {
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
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getStats()));
        return;
    }

    // ===== API: GET CAMPAIGNS =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/campaigns') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getCampaignStatuses()));
        return;
    }

    // ===== API: GET LOGS =====
    if (req.method === 'GET' && parsedUrl.pathname === '/api/logs') {
        const filter = parsedUrl.query.filter || 'all';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ logs: getRecentLogs(filter) }));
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
                    try { campaigns = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config', 'campaigns.json'), 'utf8')); } catch (e) {}

                    let targetCampaign = null;
                    for (const c of campaigns) {
                        if (msg.includes(c.id.toLowerCase()) || msg.includes(c.name.toLowerCase().split(' ')[0].toLowerCase())) {
                            targetCampaign = c;
                            break;
                        }
                    }

                    const isHeaded = !msg.includes('headless');
                    const env = { ...process.env, HEADLESS: isHeaded ? 'false' : 'true' };

                    if (targetCampaign) {
                        const isMultiDevice = msg.includes('3 device') || msg.includes('multi') || msg.includes('all device');

                        if (isMultiDevice) {
                            ['desktop', 'mobile', 'tablet'].forEach(v => {
                                exec(`node run-master.js --campaign "${targetCampaign.id}" --viewport "${v}"`, { cwd: PROJECT_ROOT, env });
                            });
                        } else {
                            const viewport = msg.includes('mobile') ? 'mobile' : msg.includes('tablet') ? 'tablet' : 'desktop';
                            exec(`node run-master.js --campaign "${targetCampaign.id}" --viewport "${viewport}"`, { cwd: PROJECT_ROOT, env });
                        }
                    } else if (msg.includes('all') || msg.includes('everything') || msg.includes('full')) {
                        exec(`node scheduler.js --once`, { cwd: PROJECT_ROOT, env });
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

server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 ================================================================`);
    console.log(`🚀 FLM AGENT COMMAND CENTER v3.0 IS ONLINE (${os.hostname()})`);
    console.log(`🚀 Local URL:  http://localhost:${PORT}`);
    console.log(`🚀 Server URL: http://192.168.10.10:${PORT}`);
    console.log(`🚀 APIs: /api/chat, /api/stats, /api/campaigns, /api/logs, /api/history`);
    console.log(`🚀 ================================================================`);
});
