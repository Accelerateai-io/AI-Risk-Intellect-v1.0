/** Queue every URL in a text file (one per line). The API's pending-job watch starts the worker. */
import { readFileSync } from "node:fs";
import { enqueueManualJobUrls } from "../services/admin/manualJobEnqueue.service.js";

const file = process.argv[2];
if (!file) {
  console.error("usage: enqueueUrlsFile <urls.txt>");
  process.exit(1);
}
const urls = readFileSync(file, "utf8").split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
const result = await enqueueManualJobUrls(urls);
console.log(`queued ${result.enqueued} of ${result.total}`);
process.exit(0);
