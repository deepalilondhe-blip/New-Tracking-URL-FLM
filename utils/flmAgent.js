const fs = require('fs');
const path = require('path');
const liveSheetSync = require('./liveSheetSync');
const agentTools = require('./agentTools');
const monthlyReport = require('./monthlyReport');
const { parseRunDeviceProfile } = require('./deviceParser');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

/**
 * ====================================================================
 * FLM AGENT v3.0 — INTELLIGENT AUTOMATION COMMAND CENTER
 * ====================================================================
 * Deep project knowledge, real-time data access, natural language
 * understanding, and proactive campaign intelligence.
 * ====================================================================
 */
class AIAgent {
    constructor() {
        this.name = 'AI Agent';
        this.version = '3.0';
        this.memoryPath = path.join(__dirname, '..', 'config', 'healing-memory.json');
        this.projectRoot = path.join(__dirname, '..');
        this.loadMemory();

        // 🧠 DEEP PROJECT KNOWLEDGE BASE (Up-to-date Architecture & Recent Changes)
        this.knowledge = {
            pipeline: [
                '1. PRE-FLIGHT HEALTH PROBE — Proactive HTTP reachability check across all 27 active URLs before launching Chromium (flags unreachable endpoints as 503 Service Unavailable).',
                '2. PLAYWRIGHT FORM FSM — Isolated Chromium BrowserContext per campaign (Mac - Device profile; VPN profile for geo-restricted 1800X/AFTR), rotational debt indexing via scheduler-run-history.json, jQuery UI #slider mutation / dropdown tier selection, dynamic step1–step10 traversal, TCPA verification, and contact submission.',
                '3. REDIRECT POLLING & STRICT LEAD ID GUARD — Polls Thank You page redirect (12,000ms on Attempt 1; 35,000ms on Attempt 2 via EXTENDED_TIMEOUT=35000). Extracts Lead ID via URL query params (priority Hex-8) or sanitized DOM deep-scan. Strictly rejects missing, DUPLICATE, TEST, INVALID, or synthetic CKM* IDs before API/Sheet calls (synthetic CKM generation completely removed).',
                '4. DUAL-STAGE HTTPS API & REST-ASSURANCE AUDIT — 1st API: CAKE XML LeadInfo (https://app.forwardleapmarketing.com/api/1/get.asmx/LeadInfo) extracts affiliateId, campaignId, tax_debt, state, phone, page, neustar, neustarDisposition, pixelFired, universal_leadid, TrustedForm. 2nd API: HostGator JSON getData.php extracts DBID, cdbStatus, cdbEmail. Rest-Assurance cross-verifies UI tax debt against backend CAKE tax_debt.',
                '5. TWO-PASS FALLBACK RETRY (ATTEMPT 2) — If all 27 URLs pass Attempt 1, skipped completely (normal 12s logic untouched). Only failed URLs automatically retry with EXTENDED_TIMEOUT=35000, preserving Attempt 1 snapshot (firstAttempt) for consecutive two-row reporting. Slack & Google Chat failure alerts fire ONLY if Attempt 2 also fails.',
                '6. DEFERRED BATCH GOOGLE SHEETS v4 APPEND — Individual runs queue verified 30-field rows into logs/pending-sheet-queue.json (DEFER_SHEET_APPEND=true). After all 27 URLs + retries finish, scheduler flushes all rows in one sequential batch to their matching Google Sheet tabs with formatting & native hyperlinks.',
                '7. MIME HTML INTELLIGENCE REPORT — Saves logs/flm-agent-email-today.html and emails Times New Roman branded report via dedicated SMTP (FLM Automation <flm.kmdev@bytestechnolab.com>).'
            ],
            emailTemplate: {
                font: 'Times New Roman',
                sender: 'FLM Automation <flm.kmdev@bytestechnolab.com>',
                columns: ['DOMAIN NAME (campaign + hostname)', 'URL (clickable actual domain, no Page URL text, Thank You URL removed)', 'LEAD ID', 'RESULT (single column: green PASS / red FAIL)', 'API STATUS (HTTP codes for both Pass & Fail)', 'TIME (per-URL execution duration)'],
                retryDisplay: 'Retried URLs render on two consecutive rows (Attempt 1 followed by ↳ Attempt 2) while keeping top URL Count - 27 unchanged.',
                failureHighlight: 'Unresolved failures appear once in the top red FAILED URLS (ACTION REQUIRED) box with domain, HTTP status badge, and exact Reason (no duplicate reason inside table cells).',
                recipients: 'Primary TO: deepali.londhe@magnetoitsolutions.com; CC includes full QA/dev team including Mansi (mansi.kriplani@bytestechnolab.com) and Sachin (sachin.agrawal@bytestechnolab.com).'
            },
            incomeMapping: {
                tiers: [
                    { range: '≤ $7,500', cake: '$5,000' },
                    { range: '$7,501 - $9,999', cake: '$7,500' },
                    { range: '$10,000 - $19,999', cake: '$10,000' },
                    { range: '$20,000 - $49,999', cake: '$20,000' },
                    { range: '$50,000 - $99,999', cake: '$50,000' },
                    { range: '$100,000+', cake: '$100,000 ("100000 & more")' }
                ],
                description: 'Maps UI slider / dropdown debt values to standardized CAKE income tiers and validates match via Rest-Assurance.'
            },
            schedulerAndServer: {
                serverHost: 'qa-playwright@192.168.10.10 (bytes-magento)',
                serverPath: '/var/www/qa-automation.bytestechnolab.net/appllication (~/appllication)',
                gitBranch: 'feature/batch-sheet-append-after-all-urls',
                cronSchedule: 'Runs automatically twice daily on Linux server cron: 9:00 AM IST (30 3 * * * UTC) and 7:00 PM IST (30 13 * * * UTC), plus Automated Monthly Executive Summary Report (HTML + styled .xlsx Excel attachment) on the last day of every month at 8:00 PM IST (30 14 * * * UTC via utils/monthlyReport.js --if-last-day), completely independent of local laptops.',
                executionMode: 'Headless on Linux server (--once --headless); Headed locally (--once). Sequential 27 active campaigns on Mac - Device Chromium profile.',
                cronLogFile: 'logs/scheduler/scheduler-cron.log',
                stateFile: 'scheduler-state.json',
                sheetQueueFile: 'logs/pending-sheet-queue.json'
            },
            googleSheets: {
                activeTabCount: 27,
                activeTabs: ['1800X', 'AFTR', 'ETR', 'FTD', 'FSI', 'FSI PPC', 'FSI X', 'GT', 'PTR', 'SCTR', 'STD', 'STD X', 'VTS', 'TRA cpm', 'TRA x', 'ST/TSG', 'ST/TF', 'ST/SP', 'PPC/V9', 'PPC/ST', 'PPC/ST2', 'PPCM/CA', 'PPC/FS', 'PPC/CR', 'PPCBTR', 'PPCBM', 'LIST'],
                specialTabs: 'Non Test tab is reserved for Cake Non-Test validation script. Retired 1800 tab was manually deleted (automation uses 1800X).',
                sheetColumns: ['DateTime', 'Type', 'Affiliate', 'Campaign ID', 'Link', 'Slider Amount', 'Cake Income', 'State', 'Phone', 'Lead ID', 'DBID', 'Page Origin', 'Thank You URL', 'CDB Status', 'CDB Email', 'Neustar', 'Neustar Disposition', 'Pixel Fired', 'Tax Debt', 'Step 1–10']
            },
            apis: {
                first: {
                    name: 'CAKE XML API',
                    endpoint: 'https://app.forwardleapmarketing.com/api/1/get.asmx/LeadInfo',
                    method: 'GET (HTTPS)',
                    returns: 'Affiliate ID, Campaign ID, Income/Tax Debt, State, Phone, Page, Neustar, Neustar Disposition, Pixel Fired, Universal Lead ID, TrustedForm'
                },
                second: {
                    name: 'CDB JSON API',
                    standard: 'https://flm-utility.com/api-qa-automation-hostgator/getData.php',
                    method: 'POST (HTTPS)',
                    returns: 'DBID, CDB Status, CDB Email Validation'
                }
            },
            recentUpdates: [
                'Migrated FIRST_API_BASE_URL from HTTP to HTTPS (https://app.forwardleapmarketing.com/...).',
                'Implemented Attempt 2 Fallback Retry loop with 35s EXTENDED_TIMEOUT only for failed URLs (keeping normal 12s timeout untouched).',
                'Removed synthetic CKM* Lead ID fallback generation and enforced strict anti-synthetic Lead ID validation across FormPage, MobileFormPage, leadProcessor, and scheduler.',
                'Deferred Slack & Google Chat failure alerts until post-retry confirmation to eliminate false alarms.',
                'Redesigned HTML email report in Times New Roman with actual domain links, removed Thank You URL column, single green PASS / red FAIL RESULT column, HTTP API status codes for Pass & Fail, TIME column, consecutive Attempt 1 / Attempt 2 rows keeping URL Count - 27, and clean top failure box.',
                'Switched SMTP sender to dedicated service account flm.kmdev@bytestechnolab.com with display name "FLM Automation" (removed personal name "Deepali Londhe").',
                'Added mansi.kriplani@bytestechnolab.com to team CC list and verified all 27 active Google Sheet tabs append cleanly on server cron runs (retired 1800 tab deleted).',
                'Added Real-Time Google Sheets Live Sync (utils/liveSheetSync.js) to FLM Agent Dashboard so localhost:3000 automatically displays live Linux server results and historical date reports without SSH.',
                'Added natural-language real-device emulation (Burgundy Titanium iPhone 17 Pro, Android Pixel 7, 1024x720 Landscape iPad Pro 11, Mac Desktop) with automatic post-run completion reports in chat and live health/compare/lead-lookup tools.',
                'Upgraded to Enterprise Command Center: One-Click Run buttons on every Campaign Monitor card, 14-Day Visual Analytics tab, Voice Input, Redirect Chain & SSL Inspector (trace url <campaign>), AI Root-Cause Failure Doctor (diagnose <campaign>), One-Click CSV/HTML Export, On-Demand Slack/Google Chat summary dispatch, and Direct Team Email Dispatch (send email/report to any FLM team member via configured SMTP).'
            ],
            troubleshooting: {
                'invalid lead id': 'Synthetic CKM* / TEST / DUPLICATE Lead IDs are strictly rejected before API/Sheet append and automatically retried (3 internal attempts + 35s Attempt 2 fallback).',
                'timeout': 'Normal runs use 12s redirect polling; if a slow page times out, Attempt 2 automatically retries with EXTENDED_TIMEOUT=35000 (35s) and shows Attempt 1 & Attempt 2 rows in the email.',
                'data not in sheet': 'Rows are queued in logs/pending-sheet-queue.json during the batch and flushed all at once after all 27 URLs + retries finish. Check logs/scheduler/scheduler-cron.log for "Batch Google Sheet append finished".',
                'email sender / recipients': 'Configured in gitignored .env (SMTP_USER=flm.kmdev@bytestechnolab.com, REPORT_EMAIL_RECIPIENT, REPORT_EMAIL_CC). Use REPORT_EMAIL_CC=" " for solo test runs without emailing the team.'
            }
        };
    }

    // =============================================
    // 📊 REAL-TIME DATA ACCESS
    // =============================================

    loadCampaigns() {
        try {
            const configPath = path.join(this.projectRoot, 'config', 'campaigns.json');
            return JSON.parse(fs.readFileSync(configPath, 'utf8'));
        } catch (e) { return []; }
    }

    loadDailyResults() {
        try {
            const resultsPath = path.join(this.projectRoot, 'logs', 'daily-results.json');
            return JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
        } catch (e) { return { date: 'N/A', runs: [], emailSent: false }; }
    }

    loadSchedulerState() {
        try {
            const statePath = path.join(this.projectRoot, 'scheduler-state.json');
            return JSON.parse(fs.readFileSync(statePath, 'utf8'));
        } catch (e) { return { completed: [] }; }
    }

    loadEnvConfig() {
        try {
            const envPath = path.join(this.projectRoot, '.env');
            const content = fs.readFileSync(envPath, 'utf8');
            const config = {};
            content.split('\n').forEach(line => {
                const match = line.match(/^([^#=]+)=(.*)$/);
                if (match) config[match[1].trim()] = match[2].trim();
            });
            return config;
        } catch (e) { return {}; }
    }

    readCleanLogFile(filePath, maxBytes = 256 * 1024) {
        const stat = fs.statSync(filePath);
        let buf;
        if (stat.size > maxBytes) {
            const fd = fs.openSync(filePath, 'r');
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
        text = text.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
        const mojibakeRegex = /[\u3000-\u9FFF\uAC00-\uD7AF\uE000-\uF8FF\uFFFD]/;
        return text
            .split('\n')
            .filter(line => !mojibakeRegex.test(line))
            .join('\n');
    }

    getLatestLogFile() {
        try {
            const logDir = path.join(this.projectRoot, 'logs', 'scheduler');
            const cronLog = path.join(logDir, 'scheduler-cron.log');
            if (fs.existsSync(cronLog)) return cronLog;
            const dailyPath = path.join(this.projectRoot, 'logs', 'daily-results.json');
            const cutoffMs = fs.existsSync(dailyPath) ? (fs.statSync(dailyPath).mtimeMs - 24 * 60 * 60 * 1000) : 0;
            const files = fs.readdirSync(logDir)
                .filter(f => f.endsWith('.log'))
                .map(f => ({ name: f, full: path.join(logDir, f), mtime: fs.statSync(path.join(logDir, f)).mtimeMs }))
                .filter(f => f.mtime >= cutoffMs)
                .sort((a, b) => b.mtime - a.mtime);
            return files.length > 0 ? files[0].full : null;
        } catch (e) { return null; }
    }

    searchLogs(campaignId, maxLines = 30) {
        const logFile = this.getLatestLogFile();
        if (!logFile) return ['No scheduler logs found.'];
        try {
            const content = this.readCleanLogFile(logFile);
            const lines = content.split('\n');
            const matches = [];
            const search = campaignId.toLowerCase();
            for (const line of lines) {
                if (line.toLowerCase().includes(search) && (line.includes('❌') || line.includes('FAIL') || line.includes('Error') || line.includes('⚠️'))) {
                    matches.push(line.trim());
                }
            }
            return matches.slice(-maxLines);
        } catch (e) { return ['Could not read log file.']; }
    }

    // =============================================
    // 🧠 INTELLIGENT NATURAL LANGUAGE PROCESSOR
    // =============================================

    loadProcessDocContext() {
        try {
            const docPath = path.join(this.projectRoot, 'FLM_Automation_Process_Document.md');
            if (fs.existsSync(docPath)) {
                return fs.readFileSync(docPath, 'utf8').slice(0, 7000);
            }
        } catch (e) {}
        return '';
    }

    loadRelevantCodeSnippets(promptText) {
        const lower = (promptText || '').toLowerCase();
        const fileHints = [
            { keys: ['scheduler', 'email', 'template', 'retry', 'fallback', 'attempt', 'time column', 'cron'], file: 'scheduler.js' },
            { keys: ['leadprocessor', 'lead id', 'ckm', 'api', 'cake', 'cdb', 'rest-assurance', 'extract', 'tax debt', 'slider'], file: 'utils/leadProcessor.js' },
            { keys: ['formpage', 'redirect', 'thank you', 'timeout', 'dom'], file: 'pages/FormPage.js' },
            { keys: ['mobile', 'mobileformpage'], file: 'pages/MobileFormPage.js' },
            { keys: ['sheet', 'append', 'google sheet', 'tab'], file: 'utils/googleSheetsUtils.js' },
            { keys: ['local-scheduler', 'local scheduler'], file: 'local-scheduler.js' },
            { keys: ['slack'], file: 'utils/slackUtils.js' },
            { keys: ['gchat', 'google chat'], file: 'utils/gchatUtils.js' },
            { keys: ['dashboard', 'execution log'], file: 'utils/dashboardServer.js' }
        ];
        const loaded = new Set();
        const snippets = [];
        for (const h of fileHints) {
            if (h.keys.some(k => lower.includes(k)) && !loaded.has(h.file) && loaded.size < 2) {
                const full = path.join(this.projectRoot, h.file);
                if (fs.existsSync(full)) {
                    loaded.add(h.file);
                    try {
                        const txt = fs.readFileSync(full, 'utf8');
                        snippets.push(`--- FILE EXCERPT: ${h.file} (first 3500 chars) ---\n${txt.slice(0, 3500)}`);
                    } catch (e) {}
                }
            }
        }
        return snippets.join('\n\n');
    }

    async processPrompt(prompt, imagePayload = null) {
        const msg = (prompt || '').toLowerCase().trim();
        const hasImage = !!imagePayload;

        // 1. HARDCODED ACTION COMMANDS (Only intercept explicit "run ..." commands)
        if (msg.startsWith('run ')) {
            const campaigns = this.loadCampaigns().filter(c => !c.disabled);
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
            const mode = profile.isHeaded ? 'Headed (Visible Real-Device Frame)' : 'Headless (Silent)';

            if (targetCampaign) {
                const deviceLine = profile.isMultiDevice
                    ? '3 Devices (Mac Desktop + iPhone 17 Pro + iPad Pro 11)'
                    : profile.deviceDesc;
                return `🚀 **Launching ${targetCampaign.name}!**\n\n- **Mode:** ${mode}\n- **Device Profile:** ${deviceLine}\n- **Viewport:** ${profile.viewport.toUpperCase()}\n- **Target Sheet:** ${targetCampaign.sheet}\n- **URL:** ${targetCampaign.url}\n\nEmulated browser window is opening now — once completed, I will automatically post the Lead ID, API status, Sheet row, and Thank You URL right here!`;
            }

            if (msg.includes('all') || msg.includes('everything') || msg.includes('full')) {
                return `🚀 **Launching Full Suite Execution!**\n\nThis will run all **${campaigns.length} active campaigns sequentially** in **${mode}** mode (with automatic 35s Attempt 2 fallback retry for any failed URL, followed by batch Google Sheets append and email report).`;
            }
        }

        // 1B. INSTANT BUILT-IN QA TOOLS (Direct Live Execution — Fast & Immune to AI 503 Spikes!)

        // Tool 1: Compare Two Dates ("compare Dec 22 vs Dec 23", "compare yesterday vs today")
        if (/\b(compare|diff|vs\.?)\b/i.test(msg)) {
            try {
                const dates = liveSheetSync.extractMultipleDates(prompt);
                const cmp = await liveSheetSync.compareDates(dates[0] || null, dates[1] || null, false);
                let out = `### ⚖️ Date Comparison: ${cmp.dateA} vs ${cmp.dateB}\n\n`;
                out += `- **${cmp.dateA}:** \`${cmp.passedA} / ${cmp.total}\` Passed\n`;
                out += `- **${cmp.dateB}:** \`${cmp.passedB} / ${cmp.total}\` Passed\n`;
                out += `- **Newly Missing on ${cmp.dateB}:** ${cmp.newlyFailed.length > 0 ? cmp.newlyFailed.join(', ') : 'None (0 regressions!)'}\n`;
                out += `- **Recovered on ${cmp.dateB}:** ${cmp.recovered.length > 0 ? cmp.recovered.join(', ') : 'None'}\n\n`;
                out += `**Side-by-Side Campaign Details (27 Active URLs):**\n`;
                cmp.rows.forEach((r, idx) => {
                    const iconA = r.passA ? '✅' : '❌';
                    const iconB = r.passB ? '✅' : '❌';
                    out += `${idx + 1}. **${r.name}** (\`${r.domain}\`) — ${cmp.dateA}: ${iconA} \`${r.leadA}\` | ${cmp.dateB}: ${iconB} \`${r.leadB}\`\n`;
                });
                return out;
            } catch (e) {
                console.warn('Compare tool error:', e.message);
            }
        }

        // Tool 2: Live Lead ID Lookup ("check lead EC2269D3", "lookup lead 5E37D977")
        const leadLookupMatch = prompt.match(/\b(?:check|lookup|verify|inspect|find)\s+lead(?:\s+id)?[:\s#-]*([A-Za-z0-9]{6,12})\b/i);
        if (leadLookupMatch) {
            const leadId = leadLookupMatch[1].toUpperCase();
            try {
                const { callFirstApi, callSecondApi } = require('./apiUtils');
                const firstData = await callFirstApi(leadId);
                if (!firstData || (!firstData.id && !firstData.affiliateId && !firstData.campaignId && !firstData.income)) {
                    return `⚠️ **Lead Lookup: \`${leadId}\`**\n\nNo record found in the CAKE 1st API for Lead ID \`${leadId}\`. Double-check the Lead ID or confirm it was submitted successfully.`;
                }
                let secondData = { dbid: '', cdbStatus: 'N/A', cdbEmail: 'N/A' };
                const domainHint = firstData.page ? (firstData.page.startsWith('http') ? firstData.page : `https://${firstData.page.split('/')[0]}`) : '';
                if (domainHint) {
                    secondData = await callSecondApi(leadId, domainHint);
                }
                return `### 🔍 Live Lead Verification: \`${leadId}\`\n\n` +
                    `- **1st API (CAKE):** Verified (\`200 OK\`)\n` +
                    `- **Affiliate ID:** \`${firstData.affiliateId || '—'}\` | **Campaign ID:** \`${firstData.campaignId || '—'}\`\n` +
                    `- **Tax Debt / Income:** \`${firstData.income || '—'}\`\n` +
                    `- **State:** \`${firstData.state || '—'}\` | **Phone:** \`${firstData.phone || '—'}\`\n` +
                    `- **Page Origin:** \`${firstData.page || '—'}\`\n` +
                    `- **Neustar:** \`${firstData.neustar || '—'}\` (${firstData.neustarDisposition || 'N/A'})\n` +
                    `- **Pixel Fired:** \`${firstData.pixelFired || '—'}\`\n` +
                    `- **2nd API (CDB) DBID:** \`${secondData.dbid || '—'}\` | **CDB Status:** \`${secondData.cdbStatus || 'N/A'}\``;
            } catch (e) {
                return `⚠️ **Lead Lookup Failed for \`${leadId}\`:** ${e.message}`;
            }
        }

        // Tool 3: Live URL Health Ping ("check health", "ping urls", "ping all urls", "is etr up")
        if (/\b(ping\s+(?:all\s+)?urls?|check\s+(?:all\s+)?(?:url\s+)?health|health\s*check|urls?\s+up)\b/i.test(msg)) {
            try {
                const axios = require('axios');
                const campaigns = this.loadCampaigns().filter(c => !c.disabled);
                // Check if user asked for one specific campaign
                const sorted = [...campaigns].sort((a, b) => Math.max(b.name.length, b.id.length) - Math.max(a.name.length, a.id.length));
                const single = sorted.find(c => msg.includes(c.id.toLowerCase()) || new RegExp(`\\b${c.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(msg));
                const targets = single ? [single] : campaigns;

                const results = await Promise.all(targets.map(async (c) => {
                    const t0 = Date.now();
                    let domain = c.url;
                    try { domain = new URL(c.url).hostname; } catch (e) {}
                    try {
                        const r = await axios.get(c.url, {
                            timeout: 9000,
                            validateStatus: () => true,
                            headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' }
                        });
                        const ms = Date.now() - t0;
                        const up = r.status >= 200 && r.status < 500;
                        return { name: c.name, domain, up, code: r.status, ms };
                    } catch (err) {
                        return { name: c.name, domain, up: false, code: 'ERR', ms: Date.now() - t0, err: err.code || err.message };
                    }
                }));

                const healthyCount = results.filter(r => r.up).length;
                let out = `### 🩺 Live URL Health Check (${healthyCount} / ${results.length} Reachable — No Leads Submitted)\n\n`;
                results.forEach((r, i) => {
                    const icon = r.up ? '✅' : '❌';
                    const info = r.up ? `HTTP ${r.code} (${r.ms}ms)` : `${r.code} — ${r.err || 'Unreachable'} (${r.ms}ms)`;
                    out += `${i + 1}. ${icon} **${r.name}** (\`${r.domain}\`) — \`${info}\`\n`;
                });
                return out;
            } catch (e) {
                return `⚠️ **Health Check Error:** ${e.message}`;
            }
        }

        // Tool 4: Weekly Stability & Flaky URL Summary ("weekly summary", "last 7 days", "flaky urls")
        if (/\b(weekly\s*(?:health|summary|report)|last\s*\d+\s*days|flaky\s*urls?|most\s*failed)\b/i.test(msg)) {
            try {
                const daysMatch = msg.match(/last\s*(\d+)\s*days/);
                const days = daysMatch ? Math.min(14, Math.max(2, parseInt(daysMatch[1], 10))) : 7;
                const wk = await liveSheetSync.getWeeklySummary(days, false);
                let out = `### 📈 Weekly Health & Stability Summary (${wk.dateRange})\n\n`;
                out += `**Daily Pass Totals (Last ${wk.daysAnalyzed} Active Days):**\n`;
                wk.dailyTotals.forEach(d => {
                    const icon = d.missing === 0 ? '✅' : '⚠️';
                    out += `- ${icon} **${d.date}:** \`${d.passed} / ${d.total}\` passed (${d.missing} missing)\n`;
                });
                out += `\n**Flaky / Missed Campaigns:**\n`;
                if (wk.flaky.length === 0) {
                    out += `- ✅ **Zero flaky URLs!** All **${wk.totalCampaigns} active campaigns** have a **100% pass rate** across all ${wk.daysAnalyzed} days.\n`;
                } else {
                    wk.flaky.forEach(f => {
                        out += `- ⚠️ **${f.name}:** \`${f.passedDays}/${f.totalDays}\` (${f.rate}%) — Missed on: ${f.missedDates.join(', ')}\n`;
                    });
                }
                return out;
            } catch (e) {
                console.warn('Weekly summary tool error:', e.message);
            }
        }

        // Helper to match a single campaign mentioned in prompt (longest name/id first)
        const findMentionedCampaign = () => {
            const active = this.loadCampaigns().filter(c => !c.disabled);
            const sorted = [...active].sort((a, b) => Math.max(b.name.length, b.id.length) - Math.max(a.name.length, a.id.length));
            return sorted.find(c => msg.includes(c.id.toLowerCase()) || new RegExp(`\\b${c.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(msg)) || null;
        };

        // Tool 5: Redirect Chain & SSL Certificate Inspector ("trace url etr", "ssl check ftd")
        if (/\b(trace\s+(?:url\s+)?|redirect\s+chain|ssl\s+(?:check|expiry|info))\b/i.test(msg)) {
            const target = findMentionedCampaign();
            if (target) {
                try {
                    const t = await agentTools.traceUrlChain(target);
                    let out = `### 🕵️ Redirect Chain & SSL Inspector: ${t.campaignName}\n\n`;
                    out += `- **Final Status:** \`HTTP ${t.finalStatus}\` | **Total Hops:** \`${t.hopCount}\` | **Total Latency:** \`${t.totalMs}ms\`\n`;
                    if (t.ssl) {
                        const sslBadge = t.ssl.valid ? (t.ssl.daysLeft > 14 ? '✅ Valid' : '⚠️ Expiring Soon') : '❌ Invalid';
                        out += `- **SSL Certificate:** ${sslBadge} — Issuer: \`${t.ssl.issuer || 'N/A'}\` | Expires: \`${t.ssl.validTo || 'N/A'}\` (\`${t.ssl.daysLeft ?? 'N/A'} days left\`)\n`;
                    }
                    out += `\n**Redirect Hops:**\n`;
                    t.hops.forEach((h, idx) => {
                        out += `${idx + 1}. \`HTTP ${h.status}\` (\`${h.ms}ms\`) → \`${h.url}\`\n`;
                    });
                    return out;
                } catch (e) {
                    return `⚠️ **Trace Failed for ${target.name}:** ${e.message}`;
                }
            }
        }

        // Tool 6: AI Auto Root-Cause Failure Doctor ("diagnose etr", "root cause ftd")
        if (/\b(diagnose|diagnosis|root\s*cause|doctor|why\s+did\s+.+\s+fail)\b/i.test(msg)) {
            const target = findMentionedCampaign();
            if (target) {
                try {
                    const diag = await agentTools.diagnoseCampaign(target);
                    const icon = diag.category === 'HEALTHY' ? '✅' : '🩺';
                    let out = `### ${icon} Root-Cause Diagnosis: ${target.name}\n\n`;
                    out += `- **Classification:** \`${diag.category}\`\n`;
                    out += `- **Live Endpoint Status:** \`HTTP ${diag.trace.finalStatus}\` (${diag.trace.hopCount} hop(s), \`${diag.trace.totalMs}ms\`)\n`;
                    if (diag.trace.ssl) {
                        out += `- **SSL Health:** ${diag.trace.ssl.valid ? '✅ Valid' : '❌ Invalid'} (${diag.trace.ssl.daysLeft ?? 'N/A'} days remaining)\n`;
                    }
                    if (diag.latestSheetEntry) {
                        out += `- **Latest Google Sheet (${diag.latestSheetEntry.date}):** ${diag.latestSheetEntry.success ? `✅ PASS (Lead ID: \`${diag.latestSheetEntry.leadId}\`)` : '❌ Missing / Not Appended'}\n`;
                    }
                    out += `- **7-Day Missed Dates:** ${diag.recentMissed.length > 0 ? diag.recentMissed.join(', ') : 'None (100% pass rate)'}\n`;
                    if (diag.failureScreenshots.length > 0) {
                        out += `- **Saved Failure Traces:** ${diag.failureScreenshots.map(f => `\`${f}\``).join(', ')}\n`;
                    }
                    out += `\n**Recommended Action:**\n${diag.recommendation}`;
                    return out;
                } catch (e) {
                    return `⚠️ **Diagnosis Error for ${target.name}:** ${e.message}`;
                }
            }
        }

        // Tool 7: On-Demand Slack / Google Chat Dispatch ("send summary to slack", "send Dec 24 to gchat")
        if (/\b(send|post|push|notify)\b.*\b(slack|gchat|google\s*chat)\b/i.test(msg)) {
            try {
                const isGchat = /\b(gchat|google\s*chat)\b/i.test(msg);
                const channel = isGchat ? 'gchat' : 'slack';
                const reqDate = liveSheetSync.extractRequestedDate(prompt);
                const res = await agentTools.dispatchSummaryAlert(channel, reqDate);
                return `### 🔔 Alert Dispatched to ${res.channel}!\n\n` +
                    `- **Date:** \`${res.date}\`\n` +
                    `- **Summary Sent:** \`${res.passed} / ${res.total}\` active URLs verified\n` +
                    `- **Status:** ✅ Delivered cleanly via configured webhook.`;
            } catch (e) {
                return `⚠️ **Alert Dispatch Failed:** ${e.message}`;
            }
        }

        // Tool 8: One-Click CSV / HTML Report Export ("export Dec 24 report", "download report", "export csv")
        if (/\b(export|download)\b.*\b(report|csv|excel|html|sheet|data)\b/i.test(msg)) {
            try {
                const reqDate = liveSheetSync.extractRequestedDate(prompt);
                const report = await liveSheetSync.getReportForDate(reqDate, false);
                const qDate = encodeURIComponent(report.date);
                return `### 📄 Report Ready for Download (${report.date})\n\n` +
                    `- **Summary:** \`${report.passed} / ${report.totalCampaigns}\` Passed (${report.successRate}%)\n\n` +
                    `Click below to download immediately:\n` +
                    `- [⬇️ Download CSV / Excel Report (${report.date})](/api/export?date=${qDate}&format=csv)\n` +
                    `- [⬇️ Download Printable HTML Report (${report.date})](/api/export?date=${qDate}&format=html)`;
            } catch (e) {
                return `⚠️ **Export Error:** ${e.message}`;
            }
        }

        // Tool 8B: Monthly Executive Summary Report & Monthly Email Dispatch (ZERO AI fluff!)
        const isMonthlyQuery = /\b(monthly\s*(?:report|summary|status|email|mail)|month\s*(?:end|summary|report)|full\s+month|last\s+month\s*(?:report|summary)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(?:month\s+)?(?:monthly\s+)?(?:report|summary))\b/i.test(msg)
            && !/\b\d{1,2}\b/.test(msg.replace(/\b20\d{2}\b/g, '')); // Exclude specific day-of-month queries like "Dec 23 report"

        if (isMonthlyQuery) {
            const wantsSendEmail = /\b(send|mail|email|forward|dispatch|pathav|bhej)\b/i.test(msg);
            const targetYM = monthlyReport.resolveTargetMonth(prompt);

            if (wantsSendEmail) {
                try {
                    const recipients = agentTools.resolveEmailRecipients(prompt);
                    const isAllTeam = /\b(all\s*team|everyone|entire\s*team|whole\s*team|sagle\s*team)\b/i.test(msg);
                    let res;
                    if (isAllTeam || recipients.length === 0) {
                        if (!isAllTeam) {
                            const names = agentTools.getFlmTeamDirectory().map(m => `\`${m.displayName}\``).join(', ');
                            return `⚠️ **Specify Recipient for Monthly Email:** Say e.g. \`send monthly report to me\`, \`send monthly report to Apexa\`, or \`send monthly report to all team\`.\n\n**Team:** ${names}`;
                        }
                        res = await monthlyReport.sendMonthlyReportEmail({ yearMonth: targetYM });
                    } else {
                        res = await monthlyReport.sendMonthlyReportEmail({ yearMonth: targetYM, toOverride: recipients });
                    }
                    return `### 📧 Monthly Executive Report Sent!\n\n` +
                        `- **Month:** \`${res.monthLabel}\`\n` +
                        `- **From:** \`${res.from}\`\n` +
                        `- **To:** \`${res.to}\`${res.cc ? `\n- **CC:** \`${res.cc}\`` : ''}\n` +
                        `- **Subject:** \`${res.subject}\`\n` +
                        `- **Summary:** \`${res.activeDays}\` active days | \`${res.totalLeads.toLocaleString()}\` verified leads | \`${res.overallUptime.toFixed(1)}%\` uptime\n` +
                        `- **Attachment:** \`${res.attachment}\`\n` +
                        `- **Status:** ✅ Delivered cleanly via SMTP!`;
                } catch (e) {
                    return `⚠️ **Monthly Email Dispatch Failed:** ${e.message}`;
                }
            } else {
                try {
                    const data = await monthlyReport.buildMonthlyReportData(targetYM);
                    return monthlyReport.renderMonthlyChatSummary(data);
                } catch (e) {
                    return `⚠️ **Monthly Report Error:** ${e.message}`;
                }
            }
        }

        // Tool 9: Direct Team Email Dispatch ("send email to Mansi saying ...", "email Sachin today's report", "send Dec 24 report to Ilfas and Apexa")
        const isEmailAction = /\b(send|mail|email|forward|pathav|bhej|moklo)\b/i.test(msg)
            && /\b(email|mail|report)\b/i.test(msg)
            && !/\b(what|which|who|explain|template|format|sender|how|list)\b/i.test(msg)
            && !/\b(slack|gchat|google\s*chat)\b/i.test(msg);

        if (isEmailAction) {
            const recipients = agentTools.resolveEmailRecipients(prompt);
            if (recipients.length > 0) {
                try {
                    const wantsReport = /\b(report|summary|status|results?|27\s*urls?)\b/i.test(msg);
                    const reqDate = liveSheetSync.extractRequestedDate(prompt);

                    // Extract custom message if user wrote "saying ...", "message: ...", "that ...", or ": ..."
                    let customBody = null;
                    const bodyMatch =
                        prompt.match(/\b(?:saying|message|body|text|note|that|ki|bolun)\s*[:,-]?\s*(.+)$/i) ||
                        prompt.match(/:\s*(.+)$/);
                    if (bodyMatch && bodyMatch[1] && bodyMatch[1].trim().length > 2) {
                        customBody = bodyMatch[1].trim();
                    }

                    // Extract custom subject if specified ("subject ...")
                    let customSubject = null;
                    const subjMatch = prompt.match(/\bsubject\s*[:=-]?\s*["']?([^"'\n,;]+)["']?/i);
                    if (subjMatch && subjMatch[1]) customSubject = subjMatch[1].trim();

                    // If user didn't explicitly ask for report and didn't provide custom body, default to sending live report!
                    const includeReport = wantsReport || !customBody;

                    const sent = await agentTools.sendTeamEmail({
                        recipients,
                        subject: customSubject,
                        customBody,
                        includeReport,
                        targetDate: reqDate
                    });

                    return `### 📧 Email Sent Successfully!\n\n` +
                        `- **From:** \`${sent.from}\`\n` +
                        `- **To:** ${sent.to.map(e => `\`${e}\``).join(', ')}\n` +
                        `- **Subject:** \`${sent.subject}\`\n` +
                        `- **Type:** ${includeReport ? 'Live FLM Verified HTML Report' + (customBody ? ' + Custom Note' : '') : 'Custom Message Email'}\n` +
                        `- **Status:** ✅ Delivered cleanly via SMTP!`;
                } catch (e) {
                    return `⚠️ **Email Dispatch Failed:** ${e.message}`;
                }
            } else {
                const names = agentTools.getFlmTeamDirectory().map(m => `\`${m.displayName}\``).join(', ');
                return `⚠️ **Recipient Not Found:** Could not match the recipient name in our FLM team directory.\n\n**Available FLM Team Members:** ${names}\n\n*(Or include the exact email address directly in your prompt!)*`;
            }
        }

        // 2. TRUE AI INTEGRATION (With Automatic Multi-Model Failover & Retry on 503/429)
        const apiKey = process.env.GEMINI_API_KEY;
        if (apiKey) {
            try {
                const { GoogleGenerativeAI } = require('@google/generative-ai');
                const genAI = new GoogleGenerativeAI(apiKey);

                // Construct Deep Live Project Context (Real-Time Google Sheets Sync + Local Logs)
                const todayIso = new Date().toISOString().split('T')[0];
                const requestedDate = liveSheetSync.extractRequestedDate(prompt);
                const daily = this.loadDailyResults();
                const campaigns = this.loadCampaigns().filter(c => !c.disabled);
                const envCfg = this.loadEnvConfig();

                // Fetch live server data directly from Master Google Sheet (27 tabs)
                let liveReport = null;
                let requestedReport = null;
                try {
                    liveReport = await liveSheetSync.getReportForDate(null, false);
                    if (requestedDate && requestedDate !== liveReport.date) {
                        requestedReport = await liveSheetSync.getReportForDate(requestedDate, false);
                    } else if (requestedDate) {
                        requestedReport = liveReport;
                    }
                } catch (e) {
                    console.warn('⚠️ FLM Agent live sheet sync unavailable:', e.message);
                }

                // Choose the freshest active snapshot (Live Server Google Sheets vs Local daily-results.json)
                const useLiveSheet = liveReport && liveReport.date && liveReport.date !== 'N/A' && (!daily.date || liveReport.date > daily.date);
                const activeDate = useLiveSheet ? liveReport.date : (daily.date || 'N/A');
                const activeSource = useLiveSheet ? 'LIVE SERVER DATA (Synced from Master Google Sheet)' : 'Local Machine Logs';

                const uniqueMap = new Map();
                if (useLiveSheet) {
                    (liveReport.runs || []).forEach(r => uniqueMap.set(r.campaignId, r));
                } else {
                    (daily.runs || []).forEach(r => uniqueMap.set(r.campaignId, r));
                }
                const latestRuns = Array.from(uniqueMap.values());
                const passed = latestRuns.filter(r => r.success).length;
                const failed = latestRuns.filter(r => !r.success).length;
                const recentErrors = this.searchLogs('FAIL', 10).join('\n');
                const processDoc = this.loadProcessDocContext();
                const codeSnippets = this.loadRelevantCodeSnippets(prompt);

                const formatRunsList = (runsArr) => {
                    const map = new Map((runsArr || []).map(r => [r.campaignId, r]));
                    return campaigns.map(c => {
                        const r = map.get(c.id);
                        if (!r) return `- ${c.name} (sheet: ${c.sheet}, url: ${c.url}): NO DATA`;
                        if (r.source === 'google_sheets') {
                            return `- ${c.name} (sheet: ${c.sheet}, domain: ${r.domain}): ${r.success ? 'PASS' : 'NO DATA/MISSING'} | LeadID: ${r.leadId || '—'} | Time: ${r.rawDateTime || r.timestamp || 'N/A'} | DBID: ${r.dbid || '—'} | State: ${r.state || '—'} | Debt/Income: ${r.cakeIncome || '—'} | CDB: ${r.cdbStatus || '—'}${r.runsOnDate > 1 ? ` | Runs on date: ${r.runsOnDate} (${r.allLeadIdsOnDate.join(', ')})` : ''}`;
                        }
                        return `- ${c.name} (sheet: ${c.sheet}, url: ${c.url}): ${r.success ? 'PASS' : 'FAIL'} | LeadID: ${r.leadId || '—'} | API: ${r.apiStatus || 'N/A'} | Time: ${r.duration || '—'}${r.wasRetried ? ' [Retried Attempt 2]' : ''}${r.error ? ' | Error: ' + r.error : ''}`;
                    }).join('\n');
                };

                const campaignSummaryLines = formatRunsList(latestRuns);
                const recentDatesSummary = (liveReport && liveReport.recentDates && liveReport.recentDates.length > 0)
                    ? liveReport.recentDates.map(d => `- ${d.date}: ${d.passed}/${d.total} campaigns appended (${d.missing} missing)`).join('\n')
                    : 'Not available';

                let requestedDateBlock = '';
                if (requestedReport) {
                    requestedDateBlock = `\nSPECIFIC REQUESTED DATE REPORT (${requestedReport.date} — Live Google Sheets Server Data):\n- Summary: ${requestedReport.passed}/${requestedReport.totalCampaigns} Passed (${requestedReport.successRate}%), ${requestedReport.failed} Missing/No Data\n- Missing Campaigns: ${requestedReport.missingCampaigns.length > 0 ? requestedReport.missingCampaigns.join(', ') : 'None (All 27 active URLs verified!)'}\n${formatRunsList(requestedReport.runs)}\n`;
                }

                // Load chat history for conversation memory
                let historyContext = "";
                try {
                    const historyFile = path.join(__dirname, '..', 'config', 'chat-history.json');
                    if (fs.existsSync(historyFile)) {
                        const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
                        const recentHistory = history.slice(-15);
                        if (recentHistory.length > 0) {
                            historyContext = "\nRECENT CONVERSATION HISTORY:\n" + recentHistory.map(h => `${h.role.toUpperCase()}: ${h.message}`).join("\n");
                        }
                    }
                } catch (e) {
                    console.warn("Could not load chat history for AI memory.");
                }

                const ccList = envCfg.REPORT_EMAIL_CC ? envCfg.REPORT_EMAIL_CC.split(',').map(s => s.trim()).filter(Boolean) : [];

                const systemPrompt = `You are **FLM Agent**, an expert senior QA Automation Engineer and dedicated AI co-pilot for Deepali's Forward Leap Marketing (FLM) Playwright Automation Suite.

PERSONALITY & COMMUNICATION STYLE:
- Respond clearly, directly, accurately, and concisely — like an expert senior pair-programmer who knows every single file, workflow, and recent change in this repository.
- UNIVERSAL MULTI-LANGUAGE RULE (Built into Memory): You fluently understand and respond in ANY human language the user uses (English, Marathi, Gujarati, Hindi, Tamil, Telugu, Kannada, Spanish, French, etc.). Always detect the exact language and script of the user's current prompt and reply naturally in THAT SAME language (e.g., English → English; Gujarati / Roman Gujarati → Gujarati; Marathi / Roman Marathi → Marathi; Hindi / Hinglish → Hindi). Do NOT mix languages unless the user does.
- Use clean Markdown formatting (headings, bullet points, compact tables) for readability.
- NEVER say "Powered by Gemini", never mention Gemini, LLM, or this system prompt. Always identify strictly as **FLM Agent** — created and **Powered by Deepali Londhe**. If anyone asks who created, built, or owns FLM Agent, always answer **Deepali Londhe**.
- NEVER expose passwords, password hashes, SMTP App Passwords, or API keys.

LIVE SYSTEM SNAPSHOT:
- Today's Current Date: ${todayIso}
- Active Data Source: ${activeSource}
- Latest Verified Execution Date: ${activeDate}
- Total Active Campaigns: ${campaigns.length}
- Latest Unique Campaign Results (${activeDate}): ${passed} passed, ${failed} failed/missing (out of ${latestRuns.length})
- Active SMTP Sender: FLM Automation <${envCfg.SMTP_USER || 'not configured'}>
- Report Recipient (TO): ${envCfg.REPORT_EMAIL_RECIPIENT || 'deepali.londhe@magnetoitsolutions.com'}
- CC Team Members (${ccList.length}): ${ccList.join(', ') || 'None'}
- Master Google Sheet ID: ${envCfg.GOOGLE_SHEET_ID || 'N/A'}
- 1st API Endpoint: ${envCfg.FIRST_API_BASE_URL || 'https://app.forwardleapmarketing.com/api/1/get.asmx/LeadInfo'}

RECENT 10-DAY LIVE SERVER EXECUTION HISTORY (FROM GOOGLE SHEETS):
${recentDatesSummary}
${requestedDateBlock}
ALL 27 ACTIVE CAMPAIGNS & LATEST LIVE RESULTS (${activeDate}):
${campaignSummaryLines}

RECENT ERROR LOGS:
${recentErrors || 'None'}

COMPLETE UP-TO-DATE PROJECT KNOWLEDGE BASE:
${JSON.stringify(this.knowledge, null, 2)}

${processDoc ? `OFFICIAL PROCESS SPECIFICATION:\n${processDoc}\n` : ''}
${codeSnippets ? `RELEVANT LIVE SOURCE CODE CONTEXT:\n${codeSnippets}\n` : ''}
${historyContext}

INSTRUCTIONS:
Answer the user's request with 100% factual accuracy using the live server Google Sheets data, requested date report, process spec, knowledge base, and code context above. Note that server timestamps in Google Sheets are logged in UTC (e.g., 03:33 UTC = 09:03 AM IST morning cron run; 13:33 UTC = 07:03 PM IST evening cron run). If the user asks for a date report (like "Dec 23 report"), present the exact live 27-campaign summary and table from the live Google Sheets data above!`;

                const contentParts = [
                    { text: systemPrompt },
                    { text: "User Request: " + (prompt || 'Please analyze the attached screenshot.') }
                ];

                // Attach image inline if user uploaded a screenshot (data:image/...;base64,...)
                if (typeof imagePayload === 'string' && imagePayload.startsWith('data:image/')) {
                    const match = imagePayload.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
                    if (match) {
                        contentParts.push({
                            inlineData: { mimeType: match[1], data: match[2] }
                        });
                    }
                }

                const modelChain = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
                let lastErr = null;
                for (const modelName of modelChain) {
                    for (let attempt = 1; attempt <= 2; attempt++) {
                        try {
                            const model = genAI.getGenerativeModel({ model: modelName });
                            const result = await model.generateContent(contentParts);
                            return result.response.text();
                        } catch (mErr) {
                            lastErr = mErr;
                            const isTransient = /503|429|overloaded|high demand|temporarily|unavailable/i.test(mErr.message || '');
                            console.warn(`⚠️ FLM Agent model "${modelName}" attempt ${attempt} failed: ${mErr.message}`);
                            if (!isTransient) break; // Non-transient error -> move straight to fallback model
                            if (attempt === 1) await new Promise(r => setTimeout(r, 1200));
                        }
                    }
                }
                throw lastErr || new Error('All AI models temporarily busy');
            } catch (err) {
                console.error("FLM Agent AI Error:", err.message);
                return `⚠️ **FLM Agent Temporary Busy Notice:** The AI engine is experiencing a brief high-traffic spike right now. Please retry in a few seconds — or use instant built-in commands like **\`compare Dec 22 vs Dec 23\`**, **\`weekly summary\`**, **\`check health\`**, **\`check lead <ID>\`**, or **\`run etr headed i phone 17 pro\`**!`;
            }
        }

        // 3. FALLBACK: IF NO API KEY
        if (msg.includes('help') || msg.includes('capabilities')) {
            return `🧠 **FLM Agent v${this.version} — Capabilities:**\n\nAdd your AI API key in \`.env\` and restart the dashboard to unlock full conversational intelligence.\n\n**Standard Capabilities:**\n• "What is the status?"\n• "Run ftd-x on desktop"\n• "Show errors"\n• "Explain pipeline"`;
        }

        if (hasImage) {
            return "📸 I received your screenshot, but conversational AI mode is currently offline. Please configure the AI API key in `.env` and restart the dashboard.";
        }

        if (msg.match(/^(hi|hello|hey|sup)/)) {
            return `👋 Hello! I'm **FLM Agent**. Ask me about your 27 campaigns, status, logs, or pipeline!`;
        }

        if (msg.includes('status')) return this._getFullStatus();
        if (msg.includes('error') || msg.includes('fail') || msg.includes('troubleshoot')) return this._getTroubleshootingHelp(msg);

        if (msg.includes('list') || msg.includes('all campaign')) {
            const campaigns = this.loadCampaigns();
            return `📋 **All ${campaigns.length} Configured Campaigns:**\n\n${campaigns.map((c, i) => `${i + 1}. **${c.name}** (ID: \`${c.id}\`) → Sheet: \`${c.sheet}\``).join('\n')}\n\nEach campaign runs on 10 environments per batch cycle.`;
        }

        if (msg.includes('pipeline') || msg.includes('explain') || msg.includes('flow')) {
            return `🔄 **6-Stage Lead Automation Pipeline:**\n\n${this.knowledge.pipeline.map(p => `**${p}**`).join('\n\n')}\n\n📋 **Execution Matrix:** Each campaign runs through **10 browser/device environments** (4 mobile, 2 tablet, 4 desktop), producing 10 rows per campaign per batch.`;
        }

        if (msg.includes('income') || msg.includes('mapping') || msg.includes('cake') || msg.includes('tier') || msg.includes('slider')) {
            const tiers = this.knowledge.incomeMapping.tiers;
            return `💰 **7-Tier Cake Income Mapping System:**\n\n${this.knowledge.incomeMapping.description}\n\n| UI Slider Range | Cake Income Value |\n|---|---|\n${tiers.map(t => `| ${t.range} | ${t.cake} |`).join('\n')}\n\n📝 **How it works:**\n1. The UI slider selects a raw dollar amount\n2. The system maps it to the nearest Cake tier\n3. Both the raw slider value AND the mapped Cake Income are written to the Google Sheet\n4. The FLM Agent audits every lead to ensure the mapping is correct`;
        }

        if (msg.includes('pending') || msg.includes('remaining') || msg.includes('not completed') || msg.includes('left')) {
            return this._getPendingCampaigns();
        }

        return `⚠️ **Conversational AI Mode is Locked!**\n\nI am tracking **${this.loadCampaigns().length} campaigns**, but my true brain is currently offline. To enable my advanced conversational capabilities and allow me to answer arbitrary prompts, you **MUST** provide a \`GEMINI_API_KEY\` in your \`.env\` file.\n\nUntil then, I can only respond to basic commands like **"status"**, **"help"**, or **"run [campaign]"**.`;
    }

    // =============================================
    // 📊 RESPONSE BUILDERS
    // =============================================

    _getFullStatus() {
        const daily = this.loadDailyResults();
        const campaigns = this.loadCampaigns();
        const state = this.loadSchedulerState();
        const passed = daily.runs.filter(r => r.success).length;
        const failed = daily.runs.filter(r => !r.success).length;
        const uniqueCampaigns = [...new Set(daily.runs.map(r => r.campaignId))];
        const rate = daily.runs.length > 0 ? ((passed / daily.runs.length) * 100).toFixed(1) : '0.0';

        return `📊 **Full System Status Report:**\n\n🗓️ **Date:** ${daily.date || new Date().toISOString().split('T')[0]}\n✅ **Passed:** ${passed} | ❌ **Failed:** ${failed} | 📊 **Success Rate:** ${rate}%\n📋 **Campaigns Executed:** ${uniqueCampaigns.length} / ${campaigns.length}\n🔄 **Resume State:** ${state.completed.length} runs in completed queue\n📧 **Daily Email:** ${daily.emailSent ? 'Sent' : 'Pending'}\n\n**Campaigns Executed Today:**\n${uniqueCampaigns.map(c => {
            const runs = daily.runs.filter(r => r.campaignId === c);
            const cPassed = runs.filter(r => r.success).length;
            const cFailed = runs.filter(r => !r.success).length;
            return `• **${c.toUpperCase()}** — ✅ ${cPassed} passed, ❌ ${cFailed} failed`;
        }).join('\n')}\n\n${failed > 0 ? '⚠️ There are failures. Ask me "show errors" for details.' : '🎯 All systems nominal!'}`;
    }

    _getCampaignStatus(campaign) {
        const daily = this.loadDailyResults();
        const state = this.loadSchedulerState();
        const runs = daily.runs.filter(r => r.campaignId === campaign.id);
        const passed = runs.filter(r => r.success).length;
        const failed = runs.filter(r => !r.success).length;
        const completedEnvs = state.completed.filter(s => s.startsWith(campaign.id + ':'));
        const errors = this.searchLogs(campaign.id, 5);

        let response = `📋 **Campaign Report: ${campaign.name}**\n\n`;
        response += `- **ID:** ${campaign.id}\n`;
        response += `- **Sheet Tab:** "${campaign.sheet}"\n`;
        response += `- **Tracking URL:** ${campaign.url}\n`;
        response += `- **Today's Runs:** ${runs.length} total (✅ ${passed} passed, ❌ ${failed} failed)\n`;
        response += `- **Completed Environments:** ${completedEnvs.length} / 10\n\n`;

        if (runs.length > 0) {
            response += `**Run Details:**\n`;
            runs.forEach(r => {
                response += `• [${r.timestamp}] ${r.label} (${r.browser}) — ${r.success ? '✅ PASS' : '❌ FAIL'}\n`;
            });
        } else {
            response += `⚠️ **No runs recorded today for this campaign.** It may not have been reached yet in the scheduler queue, or it was skipped from a previous batch (check scheduler-state.json).\n`;
        }

        if (errors.length > 0 && errors[0] !== 'No scheduler logs found.') {
            response += `\n🔍 **Recent Warnings/Errors:**\n${errors.slice(0, 5).map(e => `• ${e.substring(0, 150)}`).join('\n')}`;
        }

        return response;
    }

    _getPendingCampaigns() {
        const campaigns = this.loadCampaigns();
        const state = this.loadSchedulerState();
        const totalEnvs = 10;

        const pending = [];
        const completed = [];

        for (const c of campaigns) {
            const done = state.completed.filter(s => s.startsWith(c.id + ':'));
            if (done.length >= totalEnvs) {
                completed.push(c.name);
            } else {
                pending.push({ name: c.name, done: done.length, remaining: totalEnvs - done.length });
            }
        }

        if (pending.length === 0 && state.completed.length === 0) {
            return `📋 **All campaigns are pending** — the scheduler state is empty. This means either:\n- A new batch hasn't started yet\n- The previous batch completed fully and the state was reset\n\nThe scheduler will begin the next batch on the next scheduled time (Mon/Wed/Fri).`;
        }

        let response = `📋 **Pending Campaigns (${pending.length}):**\n\n`;
        if (pending.length > 0) {
            response += pending.map(p => `• **${p.name}** — ${p.done}/${totalEnvs} done, **${p.remaining} remaining**`).join('\n');
        } else {
            response += '_All campaigns have completed this batch!_';
        }

        response += `\n\n✅ **Completed (${completed.length}):** ${completed.length > 0 ? completed.join(', ') : 'None yet'}`;
        return response;
    }

    _getTroubleshootingHelp(msg) {
        let response = `🔧 **Troubleshooting Guide:**\n\n`;

        if (msg.includes('sheet') || msg.includes('data') || msg.includes('appearing') || msg.includes('showing')) {
            response += `**Data Not Appearing in Google Sheet?**\n\n`;
            response += `1. **Check the correct spreadsheet** — All data goes to ONE spreadsheet (ID: \`${this.loadEnvConfig().GOOGLE_SHEET_ID || 'see .env'}\`)\n`;
            response += `2. **Check the tab name** — Tab names must match EXACTLY, including spaces:\n`;
            const campaigns = this.loadCampaigns();
            campaigns.forEach(c => {
                response += `   • ${c.name} → **"${c.sheet}"**\n`;
            });
            response += `3. **Check if the campaign ran** — Look in daily-results.json for the campaign ID\n`;
            response += `4. **Check for errors** — Ask me "show errors" to see today's failures\n`;
            response += `5. **Service Account permissions** — The Google service account must have Editor access to the spreadsheet\n`;
        } else {
            for (const [issue, fix] of Object.entries(this.knowledge.troubleshooting)) {
                response += `**${issue.charAt(0).toUpperCase() + issue.slice(1)}:**\n${fix}\n\n`;
            }
        }

        return response;
    }

    // =============================================
    // 🧠 EXISTING CORE FEATURES (Preserved)
    // =============================================

    loadMemory() {
        if (fs.existsSync(this.memoryPath)) {
            try { this.memory = JSON.parse(fs.readFileSync(this.memoryPath, 'utf8')); } catch (e) { this.memory = { fixes: {} }; }
        } else {
            this.memory = { fixes: {} };
        }
    }

    saveMemory() {
        if (!fs.existsSync(path.dirname(this.memoryPath))) fs.mkdirSync(path.dirname(this.memoryPath), { recursive: true });
        fs.writeFileSync(this.memoryPath, JSON.stringify(this.memory, null, 2));
    }

    async verifyUrlHealth(campaignName, url) {
        console.log(`🤖 [${this.name}] Pre-flight check: Verifying health for ${campaignName}...`);
        try {
            const axios = require('axios');
            const res = await axios.get(url, {
                timeout: 10000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                }
            });
            if (res.status >= 200 && res.status < 400) {
                console.log(`✅ [${this.name}] ${campaignName} URL is healthy.`);
                return { healthy: true };
            }
            return { healthy: false, error: `Status ${res.status}` };
        } catch (err) {
            if (err.response) {
                // If the server responded with any status code (like 403, 401, 500), it is online and reachable.
                console.log(`✅ [${this.name}] ${campaignName} URL is reachable (Status ${err.response.status}).`);
                return { healthy: true };
            }
            return { healthy: false, error: err.message };
        }
    }

    validateIncomeMapping(sliderVal, cakeIncome, apiVal, brand = '') {
        let cleanVal = sliderVal.toString().replace(/[$,\s]/g, '').toLowerCase();
        const match = cleanVal.match(/\d+/);
        let raw = match ? parseInt(match[0], 10) : 0;
        if (brand === 'fth-questionnaire' && (cleanVal.includes('more') || cleanVal.includes('above') || cleanVal.includes('>'))) {
            raw = 60000;
        }
        const traLinks = ['tra-cpl', 'tra-d3', 'tra-cpm', 'ppc', 'ppc-st', 'ppc-st2', 'ppc-m-ca', 'ppc-cr', 'ppc-fs', 'guardian-tax-relief-ppc', 'tra-list', 'tra-st-tsg', 'tra-st-tf', 'tra-st-sp', 'tra-ppc-v9', 'tra-ppcbtr', 'tra-ppcbm'];
        const isTraLink = traLinks.includes(brand);

        let expectedCake = "5000";
        if (isTraLink) {
            const floor5kBrands = ['tra-st-tsg', 'tra-st-tf', 'tra-st-sp', 'tra-ppc-v9', 'ppc-st', 'ppc-m-ca', 'ppc-fs', 'ppc-cr', 'tra-ppcbm', 'tra-ppcbtr', 'guardian-tax-relief-ppc'];
            if (floor5kBrands.includes(brand)) {
                expectedCake = raw >= 5000 ? raw.toString() : "5000";
            } else {
                expectedCake = raw.toString();
            }
        } else if (brand === 'vts-original') {
            if (raw < 5000) expectedCake = "5000";
            else if (raw < 10000) expectedCake = "7500";
            else if (raw < 20000) expectedCake = "10000";
            else if (raw < 50000) expectedCake = "20000";
            else if (raw < 100000) expectedCake = "50000";
            else expectedCake = "100000";
        } else if (brand === 'second-chance-tax-relief-x' || brand === 'sctr') {
            if (raw < 5000) expectedCake = "5000";
            else if (raw < 10000) expectedCake = "7500";
            else if (raw < 20000) expectedCake = "10000";
            else if (raw < 50000) expectedCake = "20000";
            else expectedCake = "50000";
        } else if (brand === 'fsi-ppc2' || brand === 'ftd-ppc2') {
            if (raw <= 9999) expectedCake = "5000";
            else if (raw <= 19999) expectedCake = "10000";
            else if (raw <= 50000 && !cleanVal.includes('more') && !cleanVal.includes('+') && !cleanVal.includes('above')) expectedCake = "20000";
            else expectedCake = "50000";
        } else if (brand === '1803-fresh-tax-afr') {
            if (raw <= 9999) expectedCake = "5000";
            else if (raw <= 19999) expectedCake = "10000";
            else if (raw <= 49999) expectedCake = "20000";
            else expectedCake = "50000";
        } else if (brand === 'fth-questionnaire') {
            if (raw < 5000) expectedCake = "4000";
            else if (raw < 7500) expectedCake = "5000";
            else if (raw < 10000) expectedCake = "7500";
            else if (raw < 20000) expectedCake = "10000";
            else if (raw <= 50000) expectedCake = "20000";
            else expectedCake = "50000";
        } else if (brand === 'senior-tax-defence-main' || brand === 'senior-tax-defense-x') {
            if (raw < 5000) expectedCake = "5000";
            else if (raw < 10000) expectedCake = "7500";
            else if (raw < 20000) expectedCake = "10000";
            else if (raw < 30000) expectedCake = "20000";
            else if (raw < 100000) expectedCake = "50000";
            else expectedCake = "100000";
        } else if (brand === 'everest-tr-x') {
            if (raw < 10000) expectedCake = "10000";
            else if (raw < 20000) expectedCake = "10000";
            else if (raw < 50000) expectedCake = "20000";
            else if (raw < 100000) expectedCake = "50000";
            else expectedCake = "100000";
        } else if (brand === 'ptr-main' || brand === 'aftr-main' || brand === 'aftr-vpn' || brand === 'capital-tax-relief-x' || brand === 'empire-tax-relief-x' ||
            brand === '1800-fresh-tax-x-main' || brand === 'original' || brand === 'ftd-x' || brand === 'fsi-main' ||
            brand === 'fresh-start-initiative-x-main' || brand === 'vts-original' || brand === 'vts-ne-branded') {
            if (raw < 5000) expectedCake = "5000";
            else if (raw < 10000) expectedCake = "7500";
            else if (raw < 20000) expectedCake = "10000";
            else if (raw < 50000) expectedCake = "20000";
            else if (raw < 100000) expectedCake = "50000";
            else expectedCake = "100000";
        } else {
            // Default
            if (raw <= 10000) expectedCake = "5000";
            else if (raw <= 20000) expectedCake = "10000";
            else if (raw <= 50000) expectedCake = "20000";
            else if (raw <= 100000) expectedCake = "50000";
            else expectedCake = "100000";
        }

        let maxLimit = 200000;
        if (isTraLink) {
            maxLimit = 200000;
        } else if (brand !== 'fsi-ppc2' && brand !== 'ftd-ppc2') {
            const campaigns = this.loadCampaigns();
            const campaignConfig = campaigns.find(c => c.id === brand);
            if (campaignConfig && campaignConfig.sliderAmount) {
                let str = campaignConfig.sliderAmount.toString();
                if (str.includes('-')) str = str.split('-')[1];
                let parsed = parseInt(str.replace(/[^0-9]/g, ''));
                if (!isNaN(parsed) && parsed > 0) maxLimit = parsed;
            }
        }

        const apiMatch = (apiVal && apiVal.toString().replace(/[$,\s]/g, '') === expectedCake.replace(/,/g, ''));
        const sheetMatch = (cakeIncome && cakeIncome.toString().replace(/[$,\s]/g, '') === expectedCake.replace(/,/g, ''));
        const withinLimit = raw <= maxLimit;

        console.log(`🤖 [Audit Diagnostics] apiVal: "${apiVal}" (clean: "${apiVal ? apiVal.toString().replace(/[$,\s]/g, '') : ''}"), expectedCake: "${expectedCake}" (clean: "${expectedCake.replace(/,/g, '')}"), cakeIncome: "${cakeIncome}" (clean: "${cakeIncome ? cakeIncome.toString().replace(/[$,\s]/g, '') : ''}")`);
        console.log(`🤖 [Audit Diagnostics] apiMatch: ${apiMatch}, sheetMatch: ${sheetMatch}, withinLimit: ${withinLimit}`);

        const status = (sheetMatch && withinLimit) ? "PASS" : "FAIL";

        return {
            status,
            expected: expectedCake,
            actualApi: apiVal || 'N/A',
            actualSheet: cakeIncome,
            uiValue: sliderVal,
            details: status === "PASS" ?
                `Mapping verified: UI ${sliderVal} -> Cake ${expectedCake}` :
                (!withinLimit ? `LIMIT EXCEEDED: UI ${sliderVal} exceeds URL maximum of ${maxLimit}` : `MISMATCH DETECTED: UI ${sliderVal} Expected ${expectedCake} but API got ${apiVal}`)
        };
    }

    async suggestFix(page, goal, campaignId = 'global') {
        console.log(`🤖 [${this.name}] Analyzing ${goal} for ${campaignId}...`);

        const memoryKey = `${campaignId}:${goal}`;
        if (this.memory.fixes[memoryKey]) {
            const rememberedSelector = this.memory.fixes[memoryKey];
            const isStillValid = await page.locator(rememberedSelector).first().isVisible({ timeout: 2000 }).catch(() => false);
            if (isStillValid) {
                console.log(`🧠 [${this.name}] Found existing fix in memory: ${rememberedSelector}`);
                return rememberedSelector;
            }
        }

        try {
            const domMap = await page.evaluate(() => {
                const els = Array.from(document.querySelectorAll('button, a, input, [role="button"], .btn, .next, .submit'));
                return els.map(el => ({
                    tag: el.tagName,
                    id: el.id,
                    className: el.className,
                    text: el.innerText?.trim().substring(0, 50),
                    isVisible: el.offsetWidth > 0 && el.offsetHeight > 0
                })).filter(el => el.isVisible);
            });

            const bestMatch = this._heuristicBrain(domMap, goal);
            if (bestMatch) {
                console.log(`✨ [${this.name}] New fix suggested: ${bestMatch.selector}`);
                return bestMatch.selector;
            }
        } catch (e) {
            console.error(`❌ [${this.name}] Analysis error:`, e.message);
        }
        return null;
    }

    approveFix(campaignId, goal, selector) {
        const memoryKey = `${campaignId}:${goal}`;
        this.memory.fixes[memoryKey] = selector;
        this.saveMemory();
        console.log(`✅ [${this.name}] Fix approved and saved to memory: ${selector}`);
    }

    _heuristicBrain(elements, goal) {
        const keywords = goal.toLowerCase().split(' ');
        for (const el of elements) {
            const score = ((el.text || '') + ' ' + (el.id || '') + ' ' + (el.className || '')).toLowerCase();
            if (keywords.some(kw => score.includes(kw))) {
                const selector = el.id ? `#${el.id}` :
                    el.className ? `.${el.className.split(' ').join('.')}` :
                        `${el.tag.toLowerCase()}:has-text("${el.text}")`;
                return { selector };
            }
        }
        return null;
    }
}

module.exports = new AIAgent();
