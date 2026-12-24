const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const axios = require('axios');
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

module.exports = {
    traceUrlChain,
    diagnoseCampaign,
    dispatchSummaryAlert,
    generateCsvReport,
    generateHtmlReport,
    buildAnalyticsPayload
};
