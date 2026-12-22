# FLM Lead Tracking Automation — Process Documentation

## 1. Project Overview
The **FLM (Forward Leap Marketing) Lead Tracking Automation Suite** is an end-to-end automated testing and monitoring solution built with **Node.js and Playwright**. It continuously validates **27 active lead-generation campaign URLs**, ensuring that multi-step lead forms submit properly, generate valid Lead IDs, reach backend CRM APIs, log structured evidence into Google Sheets, and notify stakeholders via automated email reports and instant failure alerts.

### Key Objectives
- Eliminate hours of manual form and lead verification across 27 live marketing campaigns.
- Guarantee every submitted lead generates a genuine, non-synthetic Lead ID and matches backend API records.
- Prevent false failures caused by temporary page-load slowness through an automated fallback retry mechanism.
- Deliver clear, executive-ready daily reports to stakeholders and instant alerts when genuine issues occur.

---

## 2. Core System Components

| Component | Role in the Process |
| :--- | :--- |
| **Campaign Configuration (`config/campaigns.json`)** | Central configuration storing all 27 active campaign URLs, brand names, target Google Sheet tab names, debt slider ranges, states, and contact details. |
| **Main Scheduler (`scheduler.js`)** | Orchestrates the entire batch lifecycle: URL health verification, sequential execution of all 27 campaigns, fallback retries for failed URLs, batch Google Sheets updates, and HTML email reporting. |
| **Local Scheduler Wrapper (`local-scheduler.js`)** | Local scheduling controller designed for Monday, Wednesday, and Friday local execution (with an override option for on-demand local runs). |
| **Campaign Runner (`run-master.js`)** | Executes each individual campaign in Chromium, manages browser sessions, handles internal attempt recovery, and captures failure screenshots and trace files. |
| **Form Automation Pages (`pages/FormPage.js`, `pages/MobileFormPage.js`)** | Automates multi-step tax-debt questionnaires, sliders, dropdowns, contact forms, Thank You page redirect monitoring, and Lead ID extraction. |
| **Lead & API Processor (`utils/leadProcessor.js`)** | Enforces strict Lead ID validation, verifies submitted leads against the 1st and 2nd HTTPS backend APIs, performs Rest-Assurance data audits, and queues verified rows for Google Sheets. |
| **Google Sheets Integration (`utils/googleSheetsUtils.js`)** | Connects via Google Service Account credentials to append verified rows with proper formatting and clickable links into each campaign's dedicated tab. |
| **Alerting & Email Services (`utils/emailUtils.js`, `utils/slackUtils.js`, `utils/gchatUtils.js`)** | Sends branded HTML summary emails via dedicated SMTP and delivers real-time failure notifications to Slack and Google Chat. |
| **Environment Configuration (`.env`)** | Stores environment-specific settings (API URLs, Google Sheet ID, SMTP sender credentials, and recipient/CC lists). Kept separate between local and server environments for security. |

---

## 3. End-to-End Automated Execution Process (Step-by-Step)

### Step 1: Batch Initialization
- At the start of every batch run, the scheduler resets the run state file and creates a clean pending queue file so only fresh results from the current execution are logged to Google Sheets.

### Step 2: Proactive URL Health Pre-Check
- Before opening browser sessions, the FLM Agent checks all 27 campaign URLs to confirm site availability and flag any unreachable landing pages early.

### Step 3: Sequential Campaign Execution (Attempt 1 — Standard Flow)
Each of the 27 active campaigns runs sequentially (one by one):
1. **Landing & Form Navigation:** Playwright opens the campaign tracking URL, detects the page layout, and progresses through every dynamic form step using rotational debt amounts, states, and test contact details.
2. **Submission & Redirect Monitoring:** After submitting the contact form, the automation monitors the browser for redirection to the confirmation / Thank You page using the standard **12-second timeout**.
3. **Strict Lead ID Validation:**
   - Extracts the Lead ID from the Thank You URL parameters or page DOM.
   - Automatically rejects missing, duplicate, test (`ckmtestpixel`), invalid, or synthetic (`CKM*`) Lead IDs so invalid records are never accepted or written to Google Sheets.
4. **Backend API & Audit Verification:**
   - Calls the 1st HTTPS API (`app.forwardleapmarketing.com`) to confirm the lead exists in the backend system.
   - Calls the 2nd API (when enabled for the campaign) and runs the Rest-Assurance audit to verify that the UI-selected tax debt matches backend records.
5. **Deferred Sheet Queueing:**
   - Verified lead details, timestamps, Lead IDs, and links are stored in the local pending queue instead of writing row-by-row mid-batch.
6. **Execution Duration Tracking:**
   - The total time taken for each individual URL is recorded for the final report.

### Step 4: Automatic Fallback Retry Loop (Attempt 2 — Failed URLs Only)
- **If all 27 URLs pass on Attempt 1:** The fallback retry step is completely skipped, preserving normal execution speed and behavior.
- **If any URL fails on Attempt 1:**
  - Only the failed URL(s) are automatically retried in a second pass (**Attempt 2**) with an **extended 35-second redirect timeout**.
  - Strict Lead ID validation is enforced again on the retry result.
  - **If Attempt 2 succeeds:** The campaign status updates to **PASS (Attempt 2)** and its verified row is added to the Google Sheets queue.
  - **If Attempt 2 still fails:** The failure is confirmed and real-time failure alerts are dispatched to **Slack** and **Google Chat** (preventing false alarms when Attempt 2 recovers a slow URL).

### Step 5: Batch Google Sheets Append
- Once all 27 campaigns (plus any Attempt 2 retries) finish, the scheduler reads the pending queue and appends all verified rows to their respective tabs in the master Google Sheet in a single batch operation, automatically applying row formatting and clickable links.

### Step 6: Branded HTML Email Intelligence Report
- Saves a local HTML copy of the report for preview and archival.
- Sends the daily email report from the dedicated automation SMTP account (**`FLM Automation <flm.kmdev@bytestechnolab.com>`**) to the configured primary recipient and team CC list.

---

## 4. Email Report Structure & Formatting Standards

- **Typography:** Formatted consistently in **Times New Roman** across headers, summary blocks, and table cells.
- **Top Summary Bar:** Displays `URL Count - 27 | Passed: X | Failed: Y`. The total URL count always reflects the **27 unique campaigns** and never increases when a URL is retried.
- **Top Failure Highlight Section (`⚠️ FAILED URLS (ACTION REQUIRED)`):**
  - Appears only when one or more URLs remain failed after Attempt 2.
  - Highlights the campaign name, clickable domain name, red HTTP/API status badge, and the exact failure reason once cleanly at the top.
- **Campaign Details Table (6 Columns):**
  1. **DOMAIN NAME:** Campaign name with its actual domain hostname underneath.
  2. **URL:** Clickable link displaying the actual domain name (e.g., `mlfftd.com`) instead of generic labels. *(The separate Thank You URL column has been removed.)*
  3. **LEAD ID:** Validated Lead ID (or `—` if unavailable).
  4. **RESULT:** Unified status column displaying a green **`PASS`** badge or red **`FAIL`** badge.
  5. **API STATUS:** Displays actual HTTP/API status codes for both Pass (`200 OK`) and Fail (`504 Gateway Timeout`, `422 Unprocessable Entity`, `403 Forbidden`, `404 Not Found`, `500 Server Error`, `503 Service Unavailable`).
  6. **TIME:** Execution time taken for each URL (e.g., `68.9s`).
- **Attempt 1 & Attempt 2 Visibility:**
  - URLs that pass on Attempt 1 appear as a single clean row.
  - URLs that fail on Attempt 1 and run Attempt 2 appear on two consecutive rows (`Attempt 1` followed immediately by `↳ Attempt 2`), showing the status, API code, Lead ID, and execution time for each attempt.

---

## 5. Local vs. Server Workflow

### A. Local Machine Process (Development & Verification)
- Used to develop, test, and visually verify updates before deploying to production.
- Runs in **headed (visible browser) mode** by default so QA can watch form steps, redirects, and validations live on screen.
- Local `.env` can be temporarily configured to send test emails only to the QA engineer so team inboxes are not spammed during testing.
- After local verification passes, only tested code files are committed and pushed to the Git repository (`feature/batch-sheet-append-after-all-urls`). Environment files (`.env`) remain local and are never committed to Git.

### B. Remote Linux QA Server Process (Production Automation)
- Hosted on the dedicated QA Linux server (`192.168.10.10`, application directory `/var/www/qa-automation.bytestechnolab.net/appllication`).
- Runs **completely independently** of any local laptop — turning off local machines does not affect scheduled execution.
- **Automated Schedule (Cron):** Runs automatically twice every day in **headless mode**:
  - **Morning Run:** 9:00 AM IST (03:30 UTC)
  - **Evening Run:** 7:00 PM IST (13:30 UTC)
- **Deployment Process:**
  1. Connect to the QA Linux server via SSH.
  2. Pull the latest verified branch from GitHub.
  3. Confirm code syntax checks pass and verify server `.env` settings remain intact.
  4. Optionally run a quick single-campaign verification before letting the next scheduled cron run take over.
- **Execution Monitoring:** All scheduled run logs, Google Sheet append confirmations, and email dispatch statuses are automatically recorded in the server's cron log file (`logs/scheduler/scheduler-cron.log`).

---

## 6. SMTP & Google Sheets Governance

### Dedicated SMTP Configuration
- All automated QA reports are sent via the dedicated project SMTP account (`flm.kmdev@bytestechnolab.com`) using a Google App Password rather than a personal employee email.
- **Benefits:** Protects personal credentials, keeps personal Sent folders clean, ensures uninterrupted email delivery regardless of staff changes, and provides a uniform **`FLM Automation`** sender identity.
- **Recipients:** Configured via `REPORT_EMAIL_RECIPIENT` (TO) and `REPORT_EMAIL_CC` (CC) inside `.env`, managed separately on local and server environments.

### Google Sheets Tab Management
- Each of the **27 active campaigns** in `config/campaigns.json` maps directly to its own tab in the master Google Sheet (`1800X`, `AFTR`, `ETR`, `FTD`, `FSI`, `FSI PPC`, `FSI X`, `GT`, `PTR`, `SCTR`, `STD`, `STD X`, `VTS`, `TRA cpm`, `TRA x`, `ST/TSG`, `ST/TF`, `ST/SP`, `PPC/V9`, `PPC/ST`, `PPC/ST2`, `PPCM/CA`, `PPC/FS`, `PPC/CR`, `PPCBTR`, `PPCBM`, `LIST`).
- A separate `Non Test` tab is reserved for the Cake Non-Test validation workflow and should be retained.
- Any retired campaign tab not present in `config/campaigns.json` will not receive daily rows and can be safely archived or removed without affecting the automation.

---

## 7. Operational Safeguards & Troubleshooting Summary

| Scenario | How the System Handles It | Recommended Action |
| :--- | :--- | :--- |
| **Slow Redirect / Temporary Timeout** | Attempt 1 times out at 12s; Fallback Retry automatically runs Attempt 2 with a 35s timeout. | Review Attempt 1 & Attempt 2 rows in the email report; no action needed if Attempt 2 passes. |
| **Missing or Invalid Lead ID (`CKM*` / Test)** | Rejected immediately before API calls or Google Sheets append; triggers automatic retry. | If it still fails on Attempt 2, inspect the campaign landing page / Thank You redirect setup. |
| **Genuine Campaign Failure** | Fails both Attempt 1 and Attempt 2; highlighted in top email failure box + Slack & Google Chat alerts sent. | Check the failure reason and HTTP status code in the report, plus captured trace/screenshot evidence. |
| **Laptop Powered Off** | Server cron executes independently on the Linux QA server at 9:00 AM IST & 7:00 PM IST. | No action required. |
| **Team Member Added/Removed from Report** | Controlled via `.env` (`REPORT_EMAIL_CC`) on the server without modifying code. | Update server `.env` and verify recipients on the next scheduled report. |
