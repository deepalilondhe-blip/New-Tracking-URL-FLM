const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');
require('dotenv').config();
if (process.env.PATH && !process.env.PATH.includes('/home/deepali/.local/nodejs/bin')) {
  process.env.PATH = `/home/deepali/.local/nodejs/bin:${process.env.PATH}`;
}
process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE || 'ubuntu24.04-x64';
const emailUtils = require('./utils/emailUtils');
const flmAgent = require('./utils/flmAgent');
const dailyLogger = require('./utils/dailyLogger');
const slackUtils = require('./utils/slackUtils');
const gchatUtils = require('./utils/gchatUtils');

// Load campaigns from configuration file dynamically (27 Active Automated Campaigns)
const configPath = path.join(__dirname, 'config', 'campaigns.json');
let allCampaignsConfig = [];
if (fs.existsSync(configPath)) {
  try {
    allCampaignsConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    console.error('⚠️ Could not parse campaigns config inside scheduler, falling back to empty list:', e.message);
  }
}

// Support filtering campaigns via command line argument (e.g. node scheduler.js --campaigns ftd-x,ppc-st)
let campaigns = [...allCampaignsConfig];
const campaignFilterArg = process.argv.includes('--campaigns') ? process.argv[process.argv.indexOf('--campaigns') + 1] : null;
if (campaignFilterArg) {
  const allowedIds = campaignFilterArg.split(',').map(id => id.trim().toLowerCase());
  campaigns = campaigns.filter(c => allowedIds.includes(c.id.toLowerCase()));
  console.log(`🔍 [Filter] Scheduler running only: ${campaigns.map(c => c.name).join(', ')}`);
} else {
  // Run all active campaigns
  campaigns = campaigns.filter(c => !c.disabled);
}

// Map each campaign config to a Tablet-only execution matrix
const runnerScripts = campaigns.map(c => {
  const matrix = [
    // --- Mac Device ---
    { campaignId: c.id, viewport: 'desktop', browser: 'chromium', label: 'Mac - Device' }
  ];

  return matrix;
});

function formatTimestamp() {
  return new Date().toLocaleString();
}

/**
 * Execute a single runner via the unified run-master.js orchestrator
 */
function runScript(campaignId, viewport, browserEngine = 'chromium', label = 'Standard', isRetry = false) {
  return new Promise((resolve) => {
    const scriptStartTime = Date.now();
    const campaign = campaigns.find(c => c.id === campaignId);
    const campaignUrl = campaign ? campaign.url : 'Unknown URL';
    const campaignName = campaign ? campaign.name : campaignId.toUpperCase();
    const retryPrefix = isRetry ? '🔁 [FALLBACK RETRY] ' : '';

    console.log(`\n================================================================`);
    console.log(`🚀 [${formatTimestamp()}] RUNNING: ${retryPrefix}${campaignName} [${label.toUpperCase()}]`);
    console.log(`🔗 Target URL: ${campaignUrl}`);
    if (isRetry) console.log(`⏳ Mode: Extended Timeout Buffer (35s)`);
    console.log(`================================================================`);

    // Local laptop runs headed so you can watch. GitHub Actions / CI must be headless
    // because there is no desktop display when the laptop is off.
    const isCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
    const runHeadless = process.argv.includes('--headless') || isCi;
    const env = { 
      ...process.env, 
      PROCESS_BROWSER: browserEngine,
      PROCESS_LABEL: label,
      HEADLESS: runHeadless ? 'true' : 'false',
      CI: isCi ? 'true' : (process.env.CI || ''),
      DEFER_SHEET_APPEND: 'true',
      EXTENDED_TIMEOUT: isRetry ? '35000' : ''
    };
    
    // Execute node run-master.js in visible mode
    const child = exec(`node -r "./utils/browser-intercept.js" run-master.js --campaign "${campaignId}" --viewport "${viewport}"`, { cwd: __dirname, env }, (error, stdout, stderr) => {
      const displayLabel = `${campaignId} [${label}][${browserEngine.toUpperCase()}]`;
      
      // Attempt to parse JSON evidence from stdout
      let evidence = {};
      try {
        const jsonLines = stdout.split('\n').filter(line => line.trim().startsWith('{') && line.trim().endsWith('}'));
        if (jsonLines.length > 0) {
          evidence = JSON.parse(jsonLines[jsonLines.length - 1]);
        }
      } catch (e) {}

      if (error || evidence.success === false) {
        const errorMsg = evidence.error || error?.message || 'Unknown execution error';
        const leadIdStr = evidence.leadId ? ` | Lead ID: ${evidence.leadId}` : '';
        console.error(`❌ [${formatTimestamp()}] FAILED: ${displayLabel}${leadIdStr}`);

        // Derive clean, accurate HTTP / API status code for failures
        let failureApiStatus = evidence.apiStatus;
        if (!failureApiStatus || failureApiStatus === 'FAILED' || failureApiStatus === 'N/A') {
          const lowerErr = errorMsg.toLowerCase();
          if (lowerErr.includes('timeout') || lowerErr.includes('redirect') || lowerErr.includes('stayed on the landing page')) {
            failureApiStatus = '504 Gateway Timeout';
          } else if (lowerErr.includes('invalid lead id')) {
            failureApiStatus = '422 Unprocessable Entity';
          } else if (lowerErr.includes('403') || lowerErr.includes('forbidden')) {
            failureApiStatus = '403 Forbidden';
          } else if (lowerErr.includes('404') || lowerErr.includes('not found')) {
            failureApiStatus = '404 Not Found';
          } else {
            failureApiStatus = '500 Server Error';
          }
        }

        const duration = `${((Date.now() - scriptStartTime) / 1000).toFixed(1)}s`;
        return resolve({ 
          campaignId, viewport, browser: browserEngine, label, 
          success: false, 
          error: errorMsg,
          leadId: evidence.leadId || null,
          apiStatus: failureApiStatus,
          duration,
          screenshot: evidence.screenshot,
          video: evidence.video,
          thankYouUrl: evidence.thankYouUrl || ''
        });
      }
      
      const duration = `${((Date.now() - scriptStartTime) / 1000).toFixed(1)}s`;
      const leadIdStr = evidence.leadId ? ` | Lead ID: ${evidence.leadId}` : '';
      console.log(`✅ [${formatTimestamp()}] COMPLETED: ${displayLabel}${leadIdStr} (${duration})`);
      return resolve({ 
        campaignId, viewport, browser: browserEngine, label, 
        success: true, 
        leadId: evidence.leadId || null,
        apiStatus: evidence.apiStatus || '200 OK',
        duration,
        thankYouUrl: evidence.thankYouUrl || ''
      });
    });

    // Pipe outputs to scheduler terminal
    child.stdout.on('data', (data) => {
      process.stdout.write(`[${campaignId}][${label}] ${data}`);
    });

    child.stderr.on('data', (data) => {
      process.stderr.write(`[${campaignId}][${label}] [STDERR] ${data}`);
    });
  });
}

/**
 * Email status sender
 */
async function sendEmailReport(results, durationMinutes) {
  const host = process.env.SMTP_HOST;
  const port = process.env.SMTP_PORT;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const toList = process.env.REPORT_EMAIL_RECIPIENT || 'deepali.londhe@magnetoitsolutions.com';
  const ccList = (process.env.REPORT_EMAIL_CC && process.env.REPORT_EMAIL_CC.trim()) ? process.env.REPORT_EMAIL_CC.trim() : '';
  const recipient = toList;

  if (!host || !port || !user || !pass) {
    console.log('\n⚠️  SMTP settings (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS) not configured in .env.');
    console.log(`⚠️  Skipping email status report to ${recipient}.`);
    return;
  }

  console.log(`\n📧 Sending batch status email report to ${recipient}...`);

  const transporter = nodemailer.createTransport({
    host: host,
    port: parseInt(port),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user, pass }
  });

  const succeededCount = results.filter(r => r.success).length;
  const failedCount = results.length - succeededCount;

  // Build beautiful HTML email body
  let rowsHtml = '';
  results.forEach(r => {
    const statusColor = r.success ? '#28a745' : '#dc3545';
    const statusBg = r.success ? '#eafaf1' : '#fdf2f2';
    const statusText = r.success ? 'PASS' : 'FAIL';
    const errorDetails = r.success ? 'N/A' : `<span style="color:#dc3545; font-size:12px;">${r.error || 'Unknown Error'}</span>`;
    
    const displayEngine = (r.browser || 'chromium').toUpperCase();
    const displayLabel = `${(r.campaignId || 'Unknown').toUpperCase()} [${(r.viewport || 'desktop').toUpperCase()}]`;
    
    rowsHtml += `
      <tr style="border-bottom: 1px solid #e2e8f0;">
        <td style="padding: 14px 12px; font-weight: 500; color: #1e293b;">
          ${displayLabel}
          <span style="font-size: 11px; color: #475569; font-weight: 600; margin-left: 6px; background-color: #f1f5f9; padding: 2px 6px; border-radius: 4px; border: 1px solid #cbd5e1; vertical-align: middle;">${displayEngine}</span>
        </td>
        <td style="padding: 14px 12px; text-align: center;">
          <span style="display: inline-block; padding: 4px 10px; font-weight: bold; font-size: 12px; border-radius: 4px; color: ${statusColor}; background-color: ${statusBg}; text-transform: uppercase; letter-spacing: 0.5px;">
            ${statusText}
          </span>
        </td>
        <td style="padding: 14px 12px; color: #475569;">${errorDetails}</td>
      </tr>
    `;
  });

  const htmlBody = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; color: #334155; margin: 0; padding: 0; background-color: #f8fafc; }
        .wrapper { max-width: 700px; margin: 40px auto; padding: 20px; }
        .container { background-color: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); overflow: hidden; }
        .header { background: linear-gradient(135deg, #1e3a8a, #3b82f6); color: #ffffff; padding: 32px 24px; text-align: center; }
        .header h1 { margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px; }
        .header p { margin: 8px 0 0; opacity: 0.9; font-size: 14px; }
        .content { padding: 32px 24px; }
        .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-bottom: 32px; }
        .stat-card { background-color: #f1f5f9; border-radius: 8px; padding: 16px; text-align: center; border: 1px solid #e2e8f0; }
        .stat-val { font-size: 22px; font-weight: 800; color: #1e3a8a; }
        .stat-lbl { font-size: 12px; color: #64748b; text-transform: uppercase; font-weight: bold; margin-top: 4px; }
        .table-title { font-size: 16px; font-weight: 700; color: #1e293b; margin: 0 0 16px; }
        .table-container { border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
        table { width: 100%; border-collapse: collapse; text-align: left; font-size: 14px; }
        th { background-color: #f8fafc; padding: 12px; font-weight: 600; color: #475569; border-bottom: 1px solid #e2e8f0; }
        .footer { text-align: center; font-size: 12px; color: #94a3b8; margin-top: 24px; }
      </style>
    </head>
    <body>
      <div class="wrapper">
        <div class="container">
          <div class="header">
            <h1>Leads Automation Status Report</h1>
            <p>Execution completed at: ${formatTimestamp()}</p>
          </div>
          <div class="content">
            <div class="stats-grid" style="display: table; width: 100%; table-layout: fixed; border-spacing: 12px 0; margin-bottom: 24px;">
              <div class="stat-card" style="display: table-cell; background-color: #f1f5f9; border-radius: 8px; padding: 16px; text-align: center; border: 1px solid #e2e8f0;">
                <div class="stat-val" style="font-size: 20px; font-weight: 800; color: #1e3a8a;">${durationMinutes}m</div>
                <div class="stat-lbl" style="font-size: 11px; color: #64748b; text-transform: uppercase; font-weight: bold; margin-top: 4px;">Duration</div>
              </div>
              <div class="stat-card" style="display: table-cell; background-color: #eafaf1; border-radius: 8px; padding: 16px; text-align: center; border: 1px solid #c2f0d5;">
                <div class="stat-val" style="font-size: 20px; font-weight: 800; color: #28a745;">${succeededCount}</div>
                <div class="stat-lbl" style="font-size: 11px; color: #28a745; text-transform: uppercase; font-weight: bold; margin-top: 4px;">Succeeded</div>
              </div>
              <div class="stat-card" style="display: table-cell; background-color: #fdf2f2; border-radius: 8px; padding: 16px; text-align: center; border: 1px solid #f8d7da;">
                <div class="stat-val" style="font-size: 20px; font-weight: 800; color: #dc3545;">${failedCount}</div>
                <div class="stat-lbl" style="font-size: 11px; color: #dc3545; text-transform: uppercase; font-weight: bold; margin-top: 4px;">Failed</div>
              </div>
            </div>
            
            <h2 class="table-title">Detailed Campaign Metrics</h2>
            <div class="table-container">
              <table>
                <thead>
                  <tr>
                    <th style="padding: 12px;">Campaign Instance</th>
                    <th style="padding: 12px; text-align: center; width: 100px;">Status</th>
                    <th style="padding: 12px;">Details</th>
                  </tr>
                </thead>
                <tbody>
                  ${rowsHtml}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <div class="footer">
          <p>This is an automated status message from your Leads Automation Engine.</p>
        </div>
      </div>
    </body>
    </html>
  `;

  try {
    const mailOptions = {
      from: `"Leads Automation Suite" <${user}>`,
      to: recipient,
      subject: `🔄 Automation Report: [${succeededCount}/${results.length} Passed] - ${formatTimestamp()}`,
      html: htmlBody
    };
    if (ccList) {
      mailOptions.cc = ccList;
    }
    const info = await transporter.sendMail(mailOptions);

    console.log(`✅ Status report email successfully sent to ${recipient}! (Message ID: ${info.messageId})`);
  } catch (error) {
    console.error(`❌ Failed to send status email report via SMTP:`, error.message);
  }
}

/**
 * Main batch execution
 */
async function runBatch() {
  console.log(`\n🤖 ================================================================`);
  console.log(`🤖 STARTING LEADS AUTOMATION BATCH RUN [${formatTimestamp()}]`);
  console.log(`🤖 Running one batch for this scheduler invocation`);
  console.log(`🤖 ================================================================`);

  const options = { timeZone: 'Asia/Kolkata', weekday: 'long' };
  const weekdayName = new Intl.DateTimeFormat('en-US', options).format(new Date());
  const dayMap = { 'Sunday': 0, 'Monday': 1, 'Tuesday': 2, 'Wednesday': 3, 'Thursday': 4, 'Friday': 5, 'Saturday': 6 };
  const dayOfWeek = dayMap[weekdayName];
  const allowedDays = [1, 3, 5]; // Monday, Wednesday, Friday

  const runOnce = process.argv.includes('--once');
  if (!runOnce && !allowedDays.includes(dayOfWeek)) {
    console.log(`\n[${formatTimestamp()}] 🗓️ Skipping today's run. Scheduler is configured to run ONLY on Monday, Wednesday, and Friday.`);
    return;
  }

  const startTime = Date.now();
  const results = [];
  const stateFilePath = path.join(__dirname, 'scheduler-state.json');
  let state = { completed: [] };
  
  // Clear any existing state so we ALWAYS run all campaigns on every scheduler start
  try {
    fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn('⚠️ Could not reset scheduler state file.');
  }

  // Initialize empty queue for batch Google Sheets append
  const queueFile = path.join(__dirname, 'logs', 'pending-sheet-queue.json');
  try {
    const queueDir = path.dirname(queueFile);
    if (!fs.existsSync(queueDir)) fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(queueFile, JSON.stringify([], null, 2));
  } catch (err) {
    console.warn('⚠️ Could not reset pending sheet queue file.');
  }

  // 🛡️ [FLM Agent] PROACTIVE URL VERIFICATION
  console.log(`\n🤖 [FLM Agent] Starting Global URL Health Verification...`);
  for (const campaign of campaigns) {
    const health = await flmAgent.verifyUrlHealth(campaign.name, campaign.url);
    if (!health.healthy) {
      console.error(`🔴 [FLM Agent] ${campaign.name} is DOWN: ${health.error}`);
      results.push({ 
        campaignId: campaign.id, 
        viewport: 'global', 
        browser: 'none', 
        label: 'GLOBAL_URL_CHECK', 
        success: false, 
        error: `URL is DOWN: ${health.error}`,
        apiStatus: '503 Service Unavailable',
        duration: '0.0s'
      });
      await slackUtils.sendSlackFailureAlert({
        campaignId: campaign.id,
        campaignName: campaign.name,
        url: campaign.url,
        viewport: 'Global Health Check',
        error: `URL Health Check Failed: ${health.error}`,
        leadId: 'N/A'
      }).catch(err => console.error('⚠️ [Slack Alert Error]:', err.message));

      await gchatUtils.sendGChatFailureAlert({
        campaignId: campaign.id,
        campaignName: campaign.name,
        url: campaign.url,
        viewport: 'Global Health Check',
        error: `URL Health Check Failed: ${health.error}`,
        leadId: 'N/A'
      }).catch(err => console.error('⚠️ [GChat Alert Error]:', err.message));
    }
  }
  console.log(`🤖 [FLM Agent] Global Health Verification Complete.\n`);

  // Flatten all runs into a single queue
  const allRuns = [];
  for (const campaignGroup of runnerScripts) {
    allRuns.push(...campaignGroup);
  }

  console.log(`\n================================================================`);
  console.log(`⚡ Processing ${allRuns.length} Tasks Sequentially (One by One)`);
  console.log(`================================================================`);

  let runIndex = 0;
  async function worker() {
    while (runIndex < allRuns.length) {
      const run = allRuns[runIndex++];
      const stateKey = `${run.campaignId}:${run.viewport}:${run.browser}:${run.label}`;
      
      const res = await runScript(run.campaignId, run.viewport, run.browser, run.label).catch(err => {
        console.error(`⚠️  [ERROR] Execution crashed for ${run.campaignId} [${run.label}]:`, err.message);
        return { ...run, success: false, error: err.message };
      });

      // Strict Lead ID guard: reject missing, synthetic (CKM*), or invalid Lead IDs
      const enforceValidLeadId = (resultObj) => {
        if (!resultObj.success) return;
        const rawId = resultObj.leadId ? String(resultObj.leadId).trim() : '';
        const lower = rawId.toLowerCase();
        if (
          !rawId ||
          lower.includes('ckm') ||
          lower.includes('test') ||
          lower.includes('invalid') ||
          lower === 'duplicate' ||
          lower === '—' ||
          !/^[a-zA-Z0-9-]{8,36}$/.test(rawId)
        ) {
          resultObj.success = false;
          resultObj.error = rawId ? `Invalid Lead ID rejected: ${rawId}` : 'No valid Lead ID found on Thank You page';
          resultObj.leadId = null;
          resultObj.apiStatus = '422 Unprocessable Entity';
        }
      };

      enforceValidLeadId(res);
      results.push(res);
      
      // Accumulate results for the daily summary
      await dailyLogger.logResult(res);

      if (res.success) {
        state.completed.push(stateKey);
        try {
          fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
        } catch (err) {
          console.error('⚠️ Failed to save scheduler state:', err.message);
        }
      } else {
        console.warn(`⚠️ [Scheduler] Initial run failed for ${res.campaignId} [${res.label}]: ${res.error} — queued for 35s Fallback Retry.`);
      }
    }
  }

  // Launch sequential worker
  await worker();

  // ── Step: Fallback Retry Loop for Failed URLs (with extended 35s timeout) ──
  const failedRunsToRetry = results.filter(r => !r.success && r.label !== 'GLOBAL_URL_CHECK');
  if (failedRunsToRetry.length > 0) {
    console.log(`\n🔁 ================================================================`);
    console.log(`🔁 FALLBACK RETRY: ${failedRunsToRetry.length} failed URL(s) will be retried with extended timeout (35s)`);
    console.log(`🔁 ================================================================`);
    for (const failedRun of failedRunsToRetry) {
      console.log(`\n🔁 Retrying failed campaign: ${failedRun.campaignId} [${failedRun.label}]...`);
      const retryRes = await runScript(failedRun.campaignId, failedRun.viewport, failedRun.browser, failedRun.label, true).catch(err => ({
        ...failedRun,
        success: false,
        error: `Retry failed: ${err.message}`,
        leadId: null,
        apiStatus: '500 Server Error'
      }));

      // Re-apply strict Lead ID guard on retry result
      if (retryRes.success) {
        const rawId = retryRes.leadId ? String(retryRes.leadId).trim() : '';
        const lower = rawId.toLowerCase();
        if (
          !rawId ||
          lower.includes('ckm') ||
          lower.includes('test') ||
          lower.includes('invalid') ||
          lower === 'duplicate' ||
          lower === '—' ||
          !/^[a-zA-Z0-9-]{8,36}$/.test(rawId)
        ) {
          retryRes.success = false;
          retryRes.error = rawId ? `Invalid Lead ID rejected: ${rawId}` : 'No valid Lead ID found on Thank You page';
          retryRes.leadId = null;
          retryRes.apiStatus = '422 Unprocessable Entity';
        }
      }

      const idx = results.findIndex(r => r.campaignId === failedRun.campaignId && r.label === failedRun.label);
      const updatedRes = {
        ...retryRes,
        wasRetried: true,
        attempt: 2,
        firstAttempt: {
          success: failedRun.success,
          leadId: failedRun.leadId || null,
          error: failedRun.error || 'Timeout / Verification Failed',
          apiStatus: failedRun.apiStatus || '500 Server Error',
          duration: failedRun.duration || '—'
        }
      };
      if (idx !== -1) {
        results[idx] = updatedRes;
      }

      // Log retry outcome so daily summary deduplication picks up the latest status
      await dailyLogger.logResult(updatedRes);

      if (updatedRes.success) {
        console.log(`✅ Fallback Retry SUCCEEDED for ${failedRun.campaignId} (${updatedRes.duration || '—'})`);
        const stateKey = `${failedRun.campaignId}:${failedRun.viewport}:${failedRun.browser}:${failedRun.label}`;
        state.completed.push(stateKey);
        try {
          fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
        } catch (err) {
          console.error('⚠️ Failed to save scheduler state after retry:', err.message);
        }
      } else {
        console.error(`❌ Fallback Retry also FAILED for ${failedRun.campaignId}: ${updatedRes.error}`);
        const campaignObj = campaigns.find(c => c.id === failedRun.campaignId);
        await slackUtils.sendSlackFailureAlert({
          campaignId: updatedRes.campaignId,
          campaignName: campaignObj ? campaignObj.name : updatedRes.campaignId?.toUpperCase(),
          url: campaignObj ? campaignObj.url : 'N/A',
          viewport: `${failedRun.label || 'Standard'} (${failedRun.viewport || 'desktop'})`,
          error: updatedRes.error,
          leadId: updatedRes.leadId || 'N/A'
        }).catch(err => console.error('⚠️ [Slack Alert Error]:', err.message));

        await gchatUtils.sendGChatFailureAlert({
          campaignId: updatedRes.campaignId,
          campaignName: campaignObj ? campaignObj.name : updatedRes.campaignId?.toUpperCase(),
          url: campaignObj ? campaignObj.url : 'N/A',
          viewport: `${failedRun.label || 'Standard'} (${failedRun.viewport || 'desktop'})`,
          error: updatedRes.error,
          leadId: updatedRes.leadId || 'N/A'
        }).catch(err => console.error('⚠️ [GChat Alert Error]:', err.message));
      }
    }
  }

  // ── Step: Batch Google Sheets Append (Append all URLs at once after all runs finish) ──
  console.log(`\n================================================================`);
  console.log(`📊 ALL URLS COMPLETED! STARTING BATCH GOOGLE SHEET APPEND`);
  console.log(`================================================================`);
  try {
    if (fs.existsSync(queueFile)) {
      const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      if (queue && queue.length > 0) {
        console.log(`📄 Appending ${queue.length} collected row(s) to Google Sheets...`);
        const { appendRowByHeader } = require('./utils/googleSheetsUtils');
        for (let i = 0; i < queue.length; i++) {
          const item = queue[i];
          console.log(`  [${i + 1}/${queue.length}] Appending "${item.brandName || item.campaignId}" to sheet "${item.sheetName}"...`);
          try {
            await appendRowByHeader(item.sheetName, item.rowData);
            console.log(`  ✅ Successfully appended to "${item.sheetName}"`);
          } catch (appendErr) {
            console.error(`  ❌ Failed to append to "${item.sheetName}":`, appendErr.message);
          }
        }
        console.log(`🎉 Batch Google Sheet append finished.`);
      } else {
        console.log(`ℹ️ No rows were queued for Google Sheet append.`);
      }
    }
  } catch (queueErr) {
    console.error(`❌ Error during batch Google Sheet append:`, queueErr.message);
  }

  const durationMinutes = ((Date.now() - startTime) / (1000 * 60)).toFixed(2);
  const total = results.length;
  const succeeded = results.filter(r => r.success).length;
  const failed = total - succeeded;

  console.log(`\n📊 ================================================================`);
  console.log(`📊 BATCH COMPLETED IN ${durationMinutes} MINUTES`);
  console.log(`📊 Total Runners Executed: ${total}`);
  console.log(`📊 Succeeded:              ${succeeded}`);
  console.log(`📊 Failed:                 ${failed}`);
  console.log(`📊 ================================================================`);

  // Send Professional Intelligence Report after every batch completion
  console.log('🕕 [Scheduler] Dispatching Batch Intelligence Report...');
  const summary = dailyLogger.getDailySummary();
  summary.durationMinutes = Number(durationMinutes);
  await sendProfessionalDailyReport(summary);

  // Reset completed state on successful full batch completion
  try {
    fs.writeFileSync(stateFilePath, JSON.stringify({ completed: [] }, null, 2));
  } catch (err) {}

}

/**
 * 🕕 DAILY SUMMARY TRIGGER
 */
async function checkAndSendDailySummary() {
  const now = new Date();
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();
  const currentDay = now.getDay();
  const summary = dailyLogger.getDailySummary();

  // Temporary test trigger for 6:10 PM today (or standard Mon-Fri 18:00)
  const isTargetTime = (currentHour === 18 && currentMinute >= 10);
  const isWorkingDay = currentDay !== 0 && currentDay !== 6;

  if (isTargetTime && !summary.emailSent && isWorkingDay) {
    console.log('🕕 [Scheduler] Sending Daily Professional Summary Intelligence...');
    await sendProfessionalDailyReport(summary);
    dailyLogger.markEmailSent();
  }
}

/**
 * 📧 PROFESSIONAL DAILY REPORT (Branded FLM Version)
 */
async function sendProfessionalDailyReport(summary) {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const toList = process.env.REPORT_EMAIL_RECIPIENT || 'deepali.londhe@magnetoitsolutions.com';
  const ccList = (process.env.REPORT_EMAIL_CC && process.env.REPORT_EMAIL_CC.trim()) ? process.env.REPORT_EMAIL_CC.trim() : '';
  const recipient = toList;

  const campaignLookup = new Map(allCampaignsConfig.map(c => [c.id, c]));

  // Helper to determine if a campaign is a TRA campaign
  const isTraCampaign = (campaignId) => {
    const id = campaignId.toLowerCase();
    return id.startsWith('tra-') || id.startsWith('ppc-') || id === 'guardian-tax-relief-ppc';
  };

  // Sort sequentially based on order in campaigns.json
  const campaignIndexMap = new Map(allCampaignsConfig.map((c, idx) => [c.id, idx]));
  const sortSequential = (a, b) => (campaignIndexMap.get(a.campaignId) || 0) - (campaignIndexMap.get(b.campaignId) || 0);

  // Deduplicate runs by campaignId, keeping the most recent one (highest index/timestamp)
  const uniqueRunsMap = new Map();
  const allRuns = summary.runs || [];
  allRuns.forEach(r => {
    uniqueRunsMap.set(r.campaignId, r);
  });
  const latestRuns = Array.from(uniqueRunsMap.values());

  const totalCount = latestRuns.length;
  const succeededCount = latestRuns.filter(r => r.success).length;
  const failedCount = totalCount - succeededCount;

  const traRuns = latestRuns.filter(r => isTraCampaign(r.campaignId)).sort(sortSequential);
  // Guarantee AFTR is placed at the end of the first group
  const nonTraRuns = latestRuns.filter(r => !isTraCampaign(r.campaignId)).sort((a, b) => {
    if (a.campaignId === 'aftr-main') return 1;
    if (b.campaignId === 'aftr-main') return -1;
    return sortSequential(a, b);
  });
  // Lead ID validation helper (excludes test/synthetic IDs like ckm58725 or ckmtestpixel)
  const isValidLeadId = (id) => {
    if (!id) return false;
    const lower = id.toLowerCase();
    return !lower.includes('ckm') && !lower.includes('test') && !lower.includes('invalid') && lower !== '—';
  };

  // Helper to resolve clean HTTP / API status code for both Pass and Fail rows
  const resolveApiStatus = (r) => {
    if (r.apiStatus && r.apiStatus !== 'N/A' && r.apiStatus !== 'FAILED') {
      if (r.apiStatus === 'Invalid Lead ID') return '422 Unprocessable Entity';
      return r.apiStatus;
    }
    if (r.success) return '200 OK';
    const lowerErr = (r.error || '').toLowerCase();
    if (lowerErr.includes('timeout') || lowerErr.includes('redirect') || lowerErr.includes('stayed on the landing page')) {
      return '504 Gateway Timeout';
    }
    if (lowerErr.includes('invalid lead id')) return '422 Unprocessable Entity';
    if (lowerErr.includes('403') || lowerErr.includes('forbidden')) return '403 Forbidden';
    if (lowerErr.includes('404') || lowerErr.includes('not found')) return '404 Not Found';
    if (lowerErr.includes('down')) return '503 Service Unavailable';
    return '500 Server Error';
  };

  // Helper to generate Table Rows HTML
  const generateTableRows = (runsList) => {
    if (runsList.length === 0) {
      return `<tr><td colspan="6" style="padding: 20px; text-align: center; color: #64748b; font-style: italic;">No campaigns executed in this section today.</td></tr>`;
    }

    const buildRow = (r, opts = {}) => {
      const cfg = campaignLookup.get(r.campaignId);
      const campaignLabel = cfg?.name || r.campaignId.toUpperCase();
      const url = cfg?.url || 'N/A';

      // Extract actual domain hostname from campaign URL
      let actualDomain = url;
      try {
        actualDomain = new URL(url).hostname;
      } catch (e) {}

      const displayLeadId = isValidLeadId(r.leadId) ? r.leadId : '—';
      const attemptSubLabel = opts.attemptLabel
        ? `<div style="font-size: 9px; color: ${r.success ? '#0369a1' : '#b91c1c'}; margin-top: 3px; font-weight: 700;">(${opts.attemptLabel})</div>`
        : '';
      const resultBadge = r.success
        ? `<span style="display: inline-block; padding: 3px 10px; background: #dcfce7; color: #166534; font-weight: 800; font-size: 11px; border-radius: 4px; border: 1px solid #86efac;">PASS</span>${attemptSubLabel}`
        : `<span style="display: inline-block; padding: 3px 10px; background: #fee2e2; color: #dc2626; font-weight: 800; font-size: 11px; border-radius: 4px; border: 1px solid #fca5a5;">FAIL</span>${attemptSubLabel}`;

      const apiStatusText = resolveApiStatus(r);
      const apiStatusColor = r.success ? '#0891b2' : '#dc2626';
      const durationText = r.duration || '—';
      const rowBg = !r.success
        ? 'background-color: #fff5f5;'
        : (opts.isSecondAttempt ? 'background-color: #f0fdf4;' : '');
      const urlCellHtml = url !== 'N/A'
        ? `<a href="${url}" style="color: #0891b2; text-decoration: underline; font-weight: 600;">${actualDomain}</a>`
        : '—';
      const namePrefix = opts.isSecondAttempt ? '↳ ' : '';
      const nameBadge = opts.attemptLabel
        ? ` <span style="font-size: 10px; font-weight: 600; color: ${opts.isSecondAttempt ? '#0369a1' : '#b91c1c'};">(${opts.attemptLabel})</span>`
        : '';

      return `
        <tr style="border-bottom: 1px solid #f1f5f9; ${rowBg}">
          <td style="padding: 12px 14px; font-weight: 700; color: #1e293b; vertical-align: top; word-break: break-word;">
            ${namePrefix}${campaignLabel}${nameBadge}
            <div style="font-size: 10px; color: #64748b; font-weight: 400; margin-top: 2px;">${actualDomain}</div>
          </td>
          <td style="padding: 12px 10px; text-align: center; vertical-align: top; font-size: 11px; word-break: break-all;">
            ${urlCellHtml}
          </td>
          <td style="padding: 12px 10px; text-align: center; vertical-align: top; font-family: 'Times New Roman', Times, serif; font-weight: 700; font-size: 12px; color: #0f172a; word-break: break-all;">
            ${displayLeadId}
          </td>
          <td style="padding: 12px 10px; text-align: center; vertical-align: top;">
            ${resultBadge}
          </td>
          <td style="padding: 12px 10px; text-align: center; vertical-align: top; font-weight: 700; color: ${apiStatusColor}; font-size: 11px;">
            ${apiStatusText}
          </td>
          <td style="padding: 12px 10px; text-align: center; vertical-align: top; font-weight: 600; color: #475569; font-size: 11px;">
            ${durationText}
          </td>
        </tr>
      `;
    };

    return runsList.map(r => {
      // If this campaign failed Attempt 1 and ran a Fallback Retry (Attempt 2), show both rows consecutively
      if (r.firstAttempt) {
        const attempt1Row = buildRow(
          { ...r, ...r.firstAttempt, campaignId: r.campaignId },
          { attemptLabel: 'Attempt 1', isSecondAttempt: false }
        );
        const attempt2Row = buildRow(
          r,
          { attemptLabel: 'Attempt 2', isSecondAttempt: true }
        );
        return attempt1Row + attempt2Row;
      }
      return buildRow(r);
    }).join('');
  };

  const allRunsList = [...nonTraRuns, ...traRuns];
  const allTableRowsHtml = generateTableRows(allRunsList);
  
  const sheetId = process.env.GOOGLE_SHEET_ID || '1rXIg3dMQ4APH3lHLcfWYfP45PnOAKmV9POkoSS3YWxI';
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/edit`;

  // Build the highlighted failed list for the top section
  const failedRuns = latestRuns.filter(r => !r.success);
  let failedListHtml = '';
  if (failedRuns.length > 0) {
    failedListHtml = `
      <div style="background: #fee2e2; border-left: 4px solid #dc2626; padding: 15px; border-radius: 6px; margin-bottom: 25px; border: 1px solid #fca5a5;">
        <div style="color: #991b1b; font-weight: 800; font-size: 13px; margin-bottom: 10px; text-transform: uppercase;">⚠️ FAILED URLS (ACTION REQUIRED)</div>
        <ul style="margin: 0; padding-left: 18px; font-size: 12px; color: #7f1d1d; line-height: 1.6;">
          ${failedRuns.map(r => {
            const cfg = campaignLookup.get(r.campaignId);
            const name = cfg?.name || r.campaignId.toUpperCase();
            const url = cfg?.url || 'N/A';
            let actualDomain = url;
            try { actualDomain = new URL(url).hostname; } catch (e) {}
            const err = r.error || 'Timeout / Verification Failed';
            const status = resolveApiStatus(r);
            const isVpn = cfg?.useVpn ? ' (VPN)' : '';
            return `<li style="margin-bottom: 10px;">
              <b>${name}${isVpn}</b> (<a href="${url}" style="color: #b91c1c; text-decoration: underline; font-weight: 700;">${actualDomain}</a>)
              &nbsp;<span style="display: inline-block; padding: 1px 6px; background: #dc2626; color: #ffffff; border-radius: 3px; font-size: 10px; font-weight: 700;">${status}</span><br/>
              <span style="display: inline-block; margin-top: 4px; padding: 4px 8px; background: #fef2f2; border: 1px solid #f87171; border-radius: 4px; font-size: 11px; color: #991b1b;">
                ⚠️ <b>Reason:</b> ${err}
              </span>
            </li>`;
          }).join('')}
        </ul>
      </div>
    `;
  }
  
  const htmlBody = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: 'Times New Roman', Times, serif; line-height: 1.6; color: #1e293b; background: #f1f5f9; margin: 0; padding: 20px; }
        .card { max-width: 980px; margin: auto; background: #ffffff; border-radius: 20px; box-shadow: 0 20px 50px rgba(0,0,0,0.1); overflow: hidden; border: 1px solid #e2e8f0; font-family: 'Times New Roman', Times, serif; }
        .header { background: linear-gradient(135deg, #0891b2 0%, #7e22ce 100%); color: #ffffff; padding: 20px 30px; text-align: center; }
        .header h1 { margin: 0; font-size: 20px; font-weight: 800; text-transform: uppercase; letter-spacing: 2px; }
        .header p { margin: 5px 0 0; opacity: 0.9; font-size: 12px; font-weight: 600; }
        .content { padding: 30px; }
        .footer { padding: 25px; text-align: center; background: #0f172a; font-size: 11px; color: #94a3b8; }
      </style>
    </head>
    <body style="font-family: 'Times New Roman', Times, serif;">
      <div class="card" style="font-family: 'Times New Roman', Times, serif;">
        <div class="header">
          <h1>FLM Automation</h1>
          <p>Intelligence Briefing - ${new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</p>
        </div>
        
        <div class="content">
          <div style="font-size: 15px; font-weight: 700; color: #1e293b; margin-bottom: 20px; background: #f8fafc; padding: 12px 15px; border-radius: 8px; border: 1px solid #e2e8f0;">
            📊 URL Count - ${totalCount} &nbsp;|&nbsp; Passed: ${succeededCount} &nbsp;|&nbsp; Failed: ${failedCount}
          </div>

          ${failedListHtml}

          <!-- FLM URL Table -->
          <div style="font-size: 15px; font-weight: 800; color: #0f172a; border-bottom: 2px solid #f1f5f9; padding-bottom: 10px; margin: 25px 0 15px;">FLM URL</div>
          <table style="width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 30px; table-layout: fixed; font-family: 'Times New Roman', Times, serif;">
            <thead>
              <tr style="text-align: left; color: #64748b; border-bottom: 1.5px solid #cbd5e1; font-weight: 700;">
                <th style="padding: 10px 14px; width: 20%;">DOMAIN NAME</th>
                <th style="padding: 10px; text-align: center; width: 22%;">URL</th>
                <th style="padding: 10px; text-align: center; width: 15%;">LEAD ID</th>
                <th style="padding: 10px; text-align: center; width: 15%;">RESULT</th>
                <th style="padding: 10px; text-align: center; width: 18%;">API STATUS</th>
                <th style="padding: 10px; text-align: center; width: 10%;">TIME</th>
              </tr>
            </thead>
            <tbody>
              ${allTableRowsHtml}
            </tbody>
          </table>
          
        </div>

        <div class="footer">
          <p style="margin: 0 0 12px; font-weight: 700;">Google Sheet Report:</p>
          <p style="margin: 0 0 16px;">
            <a href="${sheetUrl}" style="color: #67e8f9; font-weight: 700; text-decoration: underline; word-break: break-all;">${sheetUrl}</a>
          </p>
          <p>© ${new Date().getFullYear()} Forward Leap Marketing. Confidential AI Intelligence.</p>
          <p style="opacity: 0.6;">You are receiving this because FLM Agent Security Mode is ENABLED.</p>
        </div>
      </div>
    </body>
    </html>
  `;

  // Save the report HTML locally first
  const reportPath = path.join(__dirname, 'logs', 'flm-agent-email-today.html');
  try {
    fs.writeFileSync(reportPath, htmlBody, 'utf8');
    console.log(`💾 Branded Daily Professional Summary saved locally to: ${reportPath}`);
  } catch (err) {
    console.error(`⚠️ Failed to save email HTML locally:`, err.message);
  }

  if (!user || !pass) {
    const message = `SMTP credentials (SMTP_USER, SMTP_PASS) are missing. The grouped campaign report was NOT emailed to ${recipient}.`;
    console.error(`\n❌ ${message}`);
    console.error('Preview is still saved at logs/flm-agent-email-today.html.');
    return;
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass }
  });

  const reportDateStr = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const subject = `FLM Agent Report - ${reportDateStr}`;
  const mailOptions = {
    from: `"FLM Automation" <${user}>`,
    to: toList,
    subject,
    html: htmlBody
  };
  if (ccList) {
    mailOptions.cc = ccList;
  }
  await transporter.sendMail(mailOptions);
  console.log(`✅ Grouped campaign report emailed From: ${user}`);
  console.log(`✅ To: ${toList}`);
  console.log(`✅ Email subject: ${subject}`);
}

if (require.main === module) {
  const emailOnly = process.argv.includes('--email-only');
  if (emailOnly) {
    const summary = dailyLogger.getDailySummary();
    sendProfessionalDailyReport(summary).then(() => process.exit(0)).catch((err) => {
      console.error('❌ Failed to send campaign report email:', err.message);
      process.exit(1);
    });
  } else {
    runBatch().then(() => process.exit(0)).catch(() => process.exit(1));
  }
}

module.exports = {
  runBatch,
  sendProfessionalDailyReport,
  checkAndSendDailySummary
};
