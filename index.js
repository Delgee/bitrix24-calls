const axios = require("axios");
const fs = require("fs");
const path = require("path");

// --- Config ---
const WEBHOOK_URL = process.env.BITRIX24_WEBHOOK_URL;
if (!WEBHOOK_URL) {
  console.error("Set BITRIX24_WEBHOOK_URL env var. See .env.example");
  process.exit(1);
}

const BASE_URL = WEBHOOK_URL.replace(/\/$/, "");
const OUTPUT_DIR = path.join(__dirname, "recordings");
const METADATA_FILE = path.join(OUTPUT_DIR, "metadata.json");
const PROGRESS_FILE = path.join(OUTPUT_DIR, ".progress.json");
const RATE_LIMIT_MS = 600;
const PAGE_SIZE = 50;

// Optional date filters via CLI args: node index.js 2025-01-01 2026-03-27
const DATE_FROM = process.argv[2] || null;
const DATE_TO = process.argv[3] || null;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiCall(method, params = {}) {
  try {
    const resp = await axios.get(`${BASE_URL}/${method}`, { params });
    return resp.data;
  } catch (err) {
    const status = err.response?.status;
    const body = err.response?.data;
    console.error(`API error [${method}]: HTTP ${status}`, typeof body === "object" ? JSON.stringify(body) : body);
    throw err;
  }
}

function loadProgress() {
  try {
    if (fs.existsSync(PROGRESS_FILE)) {
      return JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf8"));
    }
  } catch {}
  return { downloaded: {} }; // downloaded: { callID: filename }
}

function saveProgress(progress) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progress));
}

async function fetchAllCallStats() {
  const allRecords = [];
  let start = 0;

  const filter = { "SORT": "CALL_START_DATE", "ORDER": "DESC" };
  if (DATE_FROM) filter["FILTER[>CALL_START_DATE]"] = DATE_FROM;
  if (DATE_TO) filter["FILTER[<CALL_START_DATE]"] = DATE_TO;

  console.log("Fetching call history (latest first)...");

  while (true) {
    const data = await apiCall("voximplant.statistic.get", {
      ...filter,
      start,
    });

    const records = data.result || [];
    const withRecording = records.filter(
      (r) => r.RECORD_FILE_ID || (r.CALL_RECORD_URL && r.CALL_RECORD_URL !== "")
    );

    allRecords.push(...withRecording);
    console.log(
      `  page ${start / PAGE_SIZE + 1}: ${records.length} calls, ${withRecording.length} with recordings (total: ${allRecords.length})`
    );

    if (!data.next) break;
    start = data.next;
    await sleep(RATE_LIMIT_MS);
  }

  console.log(`Found ${allRecords.length} calls with recordings.\n`);
  return allRecords;
}

async function getDownloadUrl(record) {
  if (record.CALL_RECORD_URL && record.CALL_RECORD_URL !== "") {
    return record.CALL_RECORD_URL;
  }

  if (record.RECORD_FILE_ID) {
    const data = await apiCall("disk.file.get", { id: record.RECORD_FILE_ID });
    await sleep(RATE_LIMIT_MS);
    if (data.result && data.result.DOWNLOAD_URL) {
      return data.result.DOWNLOAD_URL;
    }
  }

  return null;
}

function sanitize(str) {
  return (str || "unknown").replace(/[^a-zA-Z0-9_\-\.]/g, "_");
}

function getFilename(record, index) {
  const date = (record.CALL_START_DATE || "").replace(/[: +]/g, "-");
  const from = sanitize(record.PHONE_NUMBER);
  const id = record.ID || index;
  return `${date}_${from}_${id}.mp3`;
}

async function downloadRecording(record, index, total, progress) {
  const filename = getFilename(record, index);
  const filepath = path.join(OUTPUT_DIR, filename);
  const callId = record.ID;

  // Skip if already in progress file (previously downloaded)
  if (progress.downloaded[callId]) {
    console.log(`  [${index + 1}/${total}] skip (done): ${filename}`);
    return { ...record, local_file: filename, status: "skipped" };
  }

  // Skip if file already exists on disk
  if (fs.existsSync(filepath)) {
    console.log(`  [${index + 1}/${total}] skip (exists): ${filename}`);
    progress.downloaded[callId] = filename;
    saveProgress(progress);
    return { ...record, local_file: filename, status: "skipped" };
  }

  try {
    const downloadUrl = await getDownloadUrl(record);
    if (!downloadUrl) {
      console.error(`  [${index + 1}/${total}] NO URL: ${filename} (file_id: ${record.RECORD_FILE_ID})`);
      return { ...record, local_file: null, status: "error", error: "no download url" };
    }

    const resp = await axios.get(downloadUrl, {
      responseType: "stream",
      timeout: 120000,
    });

    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(filepath);
      resp.data.pipe(ws);
      ws.on("finish", resolve);
      ws.on("error", reject);
    });

    // Mark as downloaded
    progress.downloaded[callId] = filename;
    saveProgress(progress);

    console.log(`  [${index + 1}/${total}] downloaded: ${filename}`);
    return { ...record, local_file: filename, status: "ok" };
  } catch (err) {
    console.error(
      `  [${index + 1}/${total}] FAILED: ${filename} - ${err.message}`
    );
    return { ...record, local_file: null, status: "error", error: err.message };
  }
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const progress = loadProgress();
  const prevCount = Object.keys(progress.downloaded).length;
  if (prevCount > 0) {
    console.log(`Resuming — ${prevCount} calls already downloaded.\n`);
  }

  const records = await fetchAllCallStats();
  if (records.length === 0) {
    console.log("No recordings to download.");
    return;
  }

  console.log(`Downloading ${records.length} recordings to ${OUTPUT_DIR}\n`);

  const results = [];
  for (let i = 0; i < records.length; i++) {
    const result = await downloadRecording(records[i], i, records.length, progress);
    results.push(result);
    await sleep(RATE_LIMIT_MS);
  }

  // Save metadata
  const metadata = results.map((r) => ({
    id: r.ID,
    date: r.CALL_START_DATE,
    duration: r.CALL_DURATION,
    type: r.CALL_TYPE,
    phone: r.PHONE_NUMBER,
    portal_user: r.PORTAL_USER_ID,
    crm_entity_type: r.CRM_ENTITY_TYPE,
    crm_entity_id: r.CRM_ENTITY_ID,
    record_file_id: r.RECORD_FILE_ID,
    local_file: r.local_file,
    status: r.status,
    error: r.error || null,
  }));

  fs.writeFileSync(METADATA_FILE, JSON.stringify(metadata, null, 2));

  const ok = results.filter((r) => r.status === "ok").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "error").length;

  console.log(`\nDone! ${ok} downloaded, ${skipped} skipped, ${failed} failed`);
  console.log(`Metadata: ${METADATA_FILE}`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
