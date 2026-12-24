const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const axios = require('axios');
const nodemailer = require('nodemailer');
const liveSheetSync = require('./liveSheetSync');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * Check SSL TLS certificate expiry for a hostname
 */
function inspectSslCertificate(hostname, port = 443, timeoutMs = 6000) {
    return new Promise((resolve) => {
        try {
            const socket = tls.connect(
                { host: hostname, port, servername: hostname, rejectUnauthorized: false, timeout: timeoutMs },
                () => {
                    const cert = socket.getPeerCertificate();
                    socket.end();
                    if (!cert || !cert.valid_to) {
                        return resolve({ valid: false, error: 'No certificate returned' });
                    }
                    const expiryDate = new Date(cert.valid_to);
                    const daysLeft = Math.floor((expiryDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
                    const issuer = (cert.issuer && (cert.issuer.O || cert.issuer.CN)) || 'Unknown CA';
                    resolve({
                        valid: daysLeft > 0,
                        issuer,
                        validTo: expiryDate.toISOString().split('T')[0],
                        daysLeft
                    });
                }
            );
            socket.on('timeout', () => { socket.destroy(); resolve({ valid: false, error: 'SSL handshake timeout' }); });
            socket.on('error', (err) => resolve({ valid: false, error: err.message }));
        } catch (err) {
            resolve({ valid: false, error: err.message });
        }
    });
}

/**
 * Perform a single non-redirecting HTTP/HTTPS hop to measure exact status + latency + Location
 */
function singleHop(targetUrl, timeoutMs = 8000) {
    return new Promise((resolve) => {
        const start = Date.now();
        let parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (e) {
            return resolve({ url: targetUrl, status: 'INVALID_URL', ms: 0, error: e.message });
        }

        const lib = parsed.protocol === 'https:' ? https : http;
        const req = lib.request(
            {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method: 'GET',
                rejectUnauthorized: false,
                timeout: timeoutMs,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8'
                }
            },
            (res) => {
                const ms = Date.now() - start;
                const location = res.headers.location || null;
                res.resume(); // drain response quickly
                resolve({ url: targetUrl, status: res.statusCode, ms, location });
            }
        );
        req.on('timeout', () => { req.destroy(); resolve({ url: targetUrl, status: 'TIMEOUT', ms: Date.now() - start, error: 'Request timed out' }); });
        req.on('error', (err) => resolve({ url: targetUrl, status: 'ERR', ms: Date.now() - start, error: err.code || err.message }));
        req.end();
    });
}

/**
 * Trace complete HTTP redirect chain + SSL certificate health for a campaign URL
 */
async function traceUrlChain(campaign) {
    const hops = [];
    let currentUrl = campaign.url;
    const maxHops = 10;
    const totalStart = Date.now();

    for (let i = 0; i < maxHops; i++) {
        const hop = await singleHop(currentUrl);
        hops.push(hop);
        if (hop.location && hop.status >= 300 && hop.status < 400) {
            try {
                currentUrl = new URL(hop.location, currentUrl).href;
            } catch (e) {
                break;
            }
        } else {
            break;
        }
    }

    const totalMs = Date.now() - totalStart;
    const finalHop = hops[hops.length - 1];
    let sslInfo = null;
    try {
        const finalParsed = new URL(finalHop.url);
        if (finalParsed.protocol === 'https:') {
            sslInfo = await inspectSslCertificate(finalParsed.hostname);
        }
    } catch (e) {}

    return {
        campaignName: campaign.name,
        startUrl: campaign.url,
        finalUrl: finalHop ? finalHop.url : campaign.url,
        finalStatus: finalHop ? finalHop.status : 'ERR',
        hopCount: hops.length,
        totalMs,
        hops,
        ssl: sslInfo
    };
}

/**
 * Automated Root-Cause Failure Diagnosis for any campaign
 */
async function diagnoseCampaign(campaign) {
    const trace = await traceUrlChain(campaign);
    let latestSheetEntry = null;
    let recentMissed = [];
    try {
        const wk = await liveSheetSync.getWeeklySummary(7, false);
        const match = wk.perCampaign.find(c => c.name === campaign.name);
        if (match) recentMissed = match.missedDates || [];
        const latest = await liveSheetSync.getReportForDate(null, false);
        latestSheetEntry = latest.runs.find(r => r.campaignId === campaign.id) || null;
    } catch (e) {}

    // Check local daily-results.json for any recorded error
    let localRun = null;
    try {
        const daily = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'logs', 'daily-results.json'), 'utf8'));
        const runs = (daily.runs || []).filter(r => r.campaignId === campaign.id);
        if (runs.length > 0) localRun = runs[runs.length - 1];
    } catch (e) {}

    // Check if any recent failure screenshot exists on disk
    const traceDir = path.join(PROJECT_ROOT, 'traces');
    let failureScreenshots = [];
    if (fs.existsSync(traceDir)) {
        failureScreenshots = fs.readdirSync(traceDir)
            .filter(f => f.startsWith(`FAILURE_${campaign.id}_`) && f.endsWith('.png'))
            .slice(-3);
    }

    // Determine exact root cause classification
    let category = 'HEALTHY';
    let recommendation = 'Endpoint, redirects, SSL certificate, and latest Google Sheet verification are all healthy. No action required.';

    if (trace.finalStatus === 'TIMEOUT' || trace.finalStatus === 'ERR' || (typeof trace.finalStatus === 'number' && trace.finalStatus >= 500)) {
        category = 'SERVER / GATEWAY ERROR';
        recommendation = `Landing or tracking server returned ${trace.finalStatus}. Verify origin hosting uptime; Attempt 2 (35s timeout) handles transient spikes, but persistent 5xx needs dev/hosting check.`;
    } else if (trace.ssl && !trace.ssl.valid) {
        category = 'SSL CERTIFICATE ISSUE';
        recommendation = `SSL certificate is invalid or expired (${trace.ssl.error || trace.ssl.validTo}). Renew SSL certificate on final landing domain immediately.`;
    } else if (trace.totalMs > 6000) {
        category = 'SLOW REDIRECT / HIGH LATENCY';
        recommendation = `Redirect chain took ${trace.totalMs}ms across ${trace.hopCount} hop(s). Monitor for 12s redirect timeouts; Attempt 2 fallback (35s) provides safety net.`;
    } else if (latestSheetEntry && !latestSheetEntry.success) {
        category = 'MISSING FROM LATEST SHEET RUN';
        recommendation = `URL is reachable right now (HTTP ${trace.finalStatus}), but no verified lead was appended on ${latestSheetEntry.date}. Run \`run ${campaign.id} headed\` to inspect form submission or Lead ID extraction live.`;
    } else if (localRun && !localRun.success) {
        category = 'PREVIOUS LOCAL FAILURE';
        recommendation = `Last local error: "${localRun.error || 'Unknown'}". Re-run \`run ${campaign.id} headed\` to verify if resolved.`;
    }

    return {
        campaign,
        category,
        recommendation,
        trace,
        latestSheetEntry,
        recentMissed,
        failureScreenshots
    };
}

/**
 * On-demand live summary dispatch to Slack or Google Chat webhooks
 */
async function dispatchSummaryAlert(channel = 'slack', targetDate = null) {
    const report = await liveSheetSync.getReportForDate(targetDate, false);
    const title = `FLM Automation Live Summary — ${report.date}`;
    const summaryText =
        `📊 *${title}*\n` +
        `• Total Active URLs: ${report.totalCampaigns}\n` +
        `• Passed: ${report.passed} / ${report.totalCampaigns} (${report.successRate}%)\n` +
        `• Missing / Failed: ${report.failed}\n` +
        (report.missingCampaigns.length > 0
            ? `• ⚠️ Attention Needed: ${report.missingCampaigns.join(', ')}\n`
            : `• ✅ All 27 active URLs verified in Master Google Sheet!\n`) +
        `• Dispatched via FLM Agent Command Center`;

    if (channel === 'slack') {
        const webhook = process.env.SLACK_WEBHOOK_URL;
        if (!webhook) throw new Error('SLACK_WEBHOOK_URL is not configured in .env');
        await axios.post(webhook, { text: summaryText }, { timeout: 10000 });
        return { channel: 'Slack', date: report.date, passed: report.passed, total: report.totalCampaigns };
    }

    if (channel === 'gchat') {
        const webhook = process.env.GCHAT_WEBHOOK_URL;
        if (!webhook) throw new Error('GCHAT_WEBHOOK_URL is not configured in .env');
        await axios.post(webhook, { text: summaryText }, { timeout: 10000 });
        return { channel: 'Google Chat', date: report.date, passed: report.passed, total: report.totalCampaigns };
    }

    throw new Error(`Unsupported alert channel: ${channel}`);
}

/**
 * Generate RFC-4180 CSV export string for any date report
 */
function generateCsvReport(report) {
    const esc = (val) => {
        const s = String(val == null ? '' : val);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const headers = ['Date', 'Campaign', 'Sheet Tab', 'Domain', 'Status', 'Lead ID', 'DBID', 'State', 'Slider Amount', 'Cake Income', 'CDB Status', 'Neustar', 'Pixel Fired', 'Run Time (UTC)'];
    const lines = [headers.map(esc).join(',')];
    for (const r of (report.runs || [])) {
        lines.push([
            report.date,
            r.name,
            r.sheet,
            r.domain,
            r.success ? 'PASS' : 'MISSING',
            r.leadId || '—',
            r.dbid || '',
            r.state || '',
            r.sliderAmount || '',
            r.cakeIncome || '',
            r.cdbStatus || '',
            r.neustar || '',
            r.pixelFired || '',
            r.rawDateTime || r.timestamp || ''
        ].map(esc).join(','));
    }
    return lines.join('\r\n');
}

/**
 * Generate clean printable HTML report for download
 */
function generateHtmlReport(report) {
    const rowsHtml = (report.runs || []).map((r, i) => `
      <tr>
        <td>${i + 1}</td>
        <td><strong>${r.name}</strong></td>
        <td><a href="${r.url}" target="_blank">${r.domain}</a></td>
        <td style="font-family:monospace;">${r.leadId || '—'}</td>
        <td><span class="badge ${r.success ? 'pass' : 'fail'}">${r.success ? 'PASS' : 'MISSING'}</span></td>
        <td>${r.dbid || '—'}</td>
        <td>${r.state || '—'}</td>
        <td>${r.cakeIncome || '—'}</td>
        <td>${r.timestamp || '—'}</td>
      </tr>`).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>FLM Automation Report — ${report.date}</title>
<style>
  body { font-family: 'Times New Roman', Georgia, serif; color: #111827; max-width: 1050px; margin: 28px auto; padding: 0 20px; }
  h1 { margin: 0 0 6px; font-size: 24px; color: #0f172a; }
  .meta { color: #475569; margin-bottom: 18px; font-size: 14px; }
  .summary { display: flex; gap: 18px; margin-bottom: 20px; padding: 12px 16px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; font-weight: bold; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; }
  th { background: #1e293b; color: #ffffff; }
  tr:nth-child(even) { background: #f8fafc; }
  .badge { padding: 2px 8px; border-radius: 4px; font-weight: bold; font-size: 11px; }
  .pass { background: #dcfce7; color: #166534; }
  .fail { background: #fee2e2; color: #991b1b; }
</style>
</head>
<body>
  <h1>FLM Automation — Verified Execution Report</h1>
  <div class="meta">Date: <strong>${report.date}</strong> | Exported from FLM Agent Command Center</div>
  <div class="summary">
    <div>Total Campaigns: ${report.totalCampaigns}</div>
    <div style="color:#166534;">Passed: ${report.passed}</div>
    <div style="color:#991b1b;">Missing/Failed: ${report.failed}</div>
    <div>Success Rate: ${report.successRate}%</div>
  </div>
  <table>
    <thead>
      <tr><th>#</th><th>Campaign</th><th>Domain</th><th>Lead ID</th><th>Result</th><th>DBID</th><th>State</th><th>Cake Income</th><th>Time (UTC)</th></tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`;
}

/**
 * Build rich 14-day analytics JSON for the Analytics dashboard tab
 */
async function buildAnalyticsPayload(days = 14) {
    const live = await liveSheetSync.getLiveSheetData(false);
    const targetDates = (live.sortedDates || []).slice(-days);

    let totalVerifiedLeads = 0;
    const dailyTrend = targetDates.map(d => {
        const dayMap = live.byDate[d] || {};
        let passed = 0;
        let totalRowsOnDay = 0;
        for (const c of live.campaigns) {
            const entries = dayMap[c.id] || [];
            totalRowsOnDay += entries.length;
            if (entries.some(e => e.success)) passed++;
        }
        totalVerifiedLeads += totalRowsOnDay;
        const missing = live.campaigns.length - passed;
        const rate = live.campaigns.length > 0 ? Number(((passed / live.campaigns.length) * 100).toFixed(1)) : 0;
        return { date: d, passed, missing, total: live.campaigns.length, rate, totalRows: totalRowsOnDay };
    });

    const perCampaign = live.campaigns.map(c => {
        let passedDays = 0;
        let cdbVerifiedDays = 0;
        for (const d of targetDates) {
            const entries = (live.byDate[d] && live.byDate[d][c.id]) || [];
            if (entries.some(e => e.success)) passedDays++;
            if (entries.some(e => String(e.cdbStatus).toUpperCase() === 'TRUE' || e.dbid)) cdbVerifiedDays++;
        }
        const rate = targetDates.length > 0 ? Number(((passedDays / targetDates.length) * 100).toFixed(1)) : 100;
        return {
            id: c.id,
            name: c.name,
            sheet: c.sheet,
            skipSecondApi: !!c.skipSecondApi,
            passedDays,
            totalDays: targetDates.length,
            rate,
            cdbVerified: cdbVerifiedDays > 0
        };
    }).sort((a, b) => a.rate - b.rate || a.name.localeCompare(b.name));

    const avgRate = dailyTrend.length > 0
        ? Number((dailyTrend.reduce((acc, d) => acc + d.rate, 0) / dailyTrend.length).toFixed(1))
        : 100;
    const perfectCampaigns = perCampaign.filter(c => c.rate === 100).length;
    const cdbEnabledCount = live.campaigns.filter(c => !c.skipSecondApi).length;

    return {
        latestDate: live.latestDate || 'N/A',
        daysAnalyzed: targetDates.length,
        avgPassRate: avgRate,
        totalVerifiedLeads,
        perfectCampaigns,
        totalCampaigns: live.campaigns.length,
        cdbEnabledCount,
        cakeOnlyCount: live.campaigns.length - cdbEnabledCount,
        dailyTrend,
        perCampaign
    };
}

/**
 * Resolve FLM team member names/aliases or explicit email addresses from .env recipient/CC lists
 */
function getFlmTeamDirectory() {
    const rawEmails = [
        process.env.REPORT_EMAIL_RECIPIENT || 'deepali.londhe@magnetoitsolutions.com',
        ...(process.env.REPORT_EMAIL_CC || '').split(',')
    ]
        .map(e => e.trim())
        .filter(Boolean);

    const unique = [...new Set(rawEmails)];
    return unique.map(email => {
        const localPart = email.split('@')[0].toLowerCase(); // e.g. "mansi.kriplani" or "nivedita"
        const parts = localPart.split(/[._-]+/).filter(Boolean);
        const firstName = parts[0] || localPart;
        const displayName = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
        return { email, firstName, fullKey: localPart, displayName, parts };
    });
}

/**
 * Phonetic normalizer for Indian/English team member names (handles voice & spelling variants
 * like Apeksha <-> Apexa, Dipali <-> Deepali, Jyothi <-> Jyoti, Manshi <-> Mansi, Dipesh <-> Deepesh)
 */
function phoneticKey(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/[^a-z]/g, '')
        .replace(/ksh|cks|ks/g, 'x')
        .replace(/ph/g, 'f')
        .replace(/sh/g, 's')
        .replace(/th/g, 't')
        .replace(/dh/g, 'd')
        .replace(/bh/g, 'b')
        .replace(/gh/g, 'g')
        .replace(/kh/g, 'k')
        .replace(/ee|ea|iy|y/g, 'i')
        .replace(/oo/g, 'u')
        .replace(/aa/g, 'a')
        .replace(/ck/g, 'k')
        .replace(/([a-z])\1+/g, '$1');
}

function editDistance(a, b) {
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = a[i - 1] === b[j - 1]
                ? dp[i - 1][j - 1]
                : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
    }
    return dp[m][n];
}

function resolveEmailRecipients(promptText) {
    const dir = getFlmTeamDirectory();
    const lower = (promptText || '').toLowerCase();
    const matched = new Set();

    // 1. Direct email addresses explicitly written in prompt
    const directEmails = promptText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    directEmails.forEach(e => matched.add(e.trim().toLowerCase()));

    // 2. "all team" / "everyone" / "entire team" / "whole team"
    if (/\b(all\s*team|entire\s*team|whole\s*team|everyone|all\s*members|sagle\s*team)\b/i.test(lower)) {
        dir.forEach(m => matched.add(m.email));
        return Array.from(matched);
    }

    // 3. "me" / "myself" / "mala" -> primary recipient (Deepali)
    if (/\b(to\s+me|myself|to\s+mala|mala\s+email|mala\s+mail|mla\s+email|mla\s+mail)\b/i.test(lower)) {
        const primary = (process.env.REPORT_EMAIL_RECIPIENT || 'deepali.londhe@magnetoitsolutions.com').trim();
        matched.add(primary);
    }

    // 4. Exact, Phonetic, and Fuzzy (edit distance <= 1) matching against all FLM team members
    // Prioritize exact/phonetic match per word so "Bhavick" matches ONLY Bhavik (not Bhavin!)
    const promptWords = (lower.match(/[a-z]{3,}/g) || []);
    const stopWords = new Set(['send', 'email', 'mail', 'today', 'report', 'make', 'professional', 'now', 'please', 'saying', 'about', 'that', 'with', 'from', 'this', 'have', 'been', 'status', 'update', 'team', 'forward', 'message', 'note', 'subject', 'passed', 'failed', 'urls', 'all', 'the', 'and', 'for']);

    for (const w of promptWords) {
        if (stopWords.has(w) || w.length < 4) continue;
        const wPhon = phoneticKey(w);
        const exactOrPhon = dir.filter(m => m.firstName === w || phoneticKey(m.firstName) === wPhon);
        if (exactOrPhon.length > 0) {
            exactOrPhon.forEach(m => matched.add(m.email));
            continue;
        }
        // Only fall back to editDistance <= 1 when word is at least 5 chars and had no exact/phonetic match
        if (wPhon.length >= 5) {
            const fuzzy = dir.filter(m => {
                const tPhon = phoneticKey(m.firstName);
                return tPhon.length >= 5 && editDistance(wPhon, tPhon) <= 1;
            });
            if (fuzzy.length === 1) matched.add(fuzzy[0].email);
        }
    }

    return Array.from(matched);
}

/**
 * Send either a live FLM Execution Report email or a clean custom message email to FLM team members
 */
async function sendTeamEmail({ recipients, subject, customBody = null, includeReport = false, targetDate = null }) {
    const user = (process.env.SMTP_USER || '').trim();
    const pass = (process.env.SMTP_PASS || '').trim();
    if (!user || !pass) {
        throw new Error('SMTP_USER / SMTP_PASS not configured in .env');
    }
    if (!recipients || recipients.length === 0) {
        throw new Error('No recipient matched. Please mention a team member name (e.g., Mansi, Sachin, Ilfas, Apexa, Deepali) or email address.');
    }

    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user, pass }
    });

    let finalSubject = subject;
    let htmlBody = '';
    let textBody = '';

    if (includeReport) {
        const report = await liveSheetSync.getReportForDate(targetDate, false);
        finalSubject = finalSubject || `FLM Automation Report — ${report.date} (${report.passed}/${report.totalCampaigns} Passed)`;
        const noteBlock = customBody
            ? `<div style="margin-bottom:16px;padding:12px 16px;background:#eff6ff;border-left:4px solid #0284c7;font-family:'Times New Roman',serif;font-size:15px;"><strong>Note:</strong> ${customBody.replace(/</g, '&lt;')}</div>`
            : '';
        htmlBody = generateHtmlReport(report).replace('<h1>', `${noteBlock}<h1>`);
        textBody = `${customBody ? customBody + '\n\n' : ''}FLM Automation Report (${report.date}): ${report.passed}/${report.totalCampaigns} Passed (${report.successRate}%).`;
    } else {
        finalSubject = finalSubject || 'FLM Automation Update';
        const safeMsg = (customBody || 'FLM Automation status update from Deepali Londhe.').replace(/</g, '&lt;').replace(/\n/g, '<br>');
        htmlBody = `
          <div style="font-family:'Times New Roman',Georgia,serif;color:#111827;max-width:680px;margin:0 auto;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">
            <div style="background:linear-gradient(135deg,#0891b2,#6d28d9);padding:16px 22px;color:#ffffff;">
              <div style="font-size:18px;font-weight:bold;letter-spacing:0.5px;">FLM AUTOMATION</div>
              <div style="font-size:12px;opacity:0.9;">Message dispatched via FLM Agent</div>
            </div>
            <div style="padding:22px;font-size:15px;line-height:1.65;">
              ${safeMsg}
              <br><br>
              <div style="color:#475569;font-size:13px;border-top:1px solid #e2e8f0;padding-top:12px;">
                Best regards,<br>
                <strong>Deepali Londhe</strong><br>
                QA Automation — FLM Automation Suite
              </div>
            </div>
          </div>`;
        textBody = `${customBody || 'FLM Automation update.'}\n\nBest regards,\nDeepali Londhe\nQA Automation — FLM Automation Suite`;
    }

    const info = await transporter.sendMail({
        from: `"FLM Automation" <${user}>`,
        to: recipients.join(', '),
        subject: finalSubject,
        text: textBody,
        html: htmlBody
    });

    return {
        from: `FLM Automation <${user}>`,
        to: recipients,
        subject: finalSubject,
        messageId: info.messageId || 'sent'
    };
}

module.exports = {
    traceUrlChain,
    diagnoseCampaign,
    dispatchSummaryAlert,
    generateCsvReport,
    generateHtmlReport,
    buildAnalyticsPayload,
    getFlmTeamDirectory,
    resolveEmailRecipients,
    sendTeamEmail
};
