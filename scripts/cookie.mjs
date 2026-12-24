#!/usr/bin/env node
// Print a Cookie header from a running, explicitly-debuggable Chromium to stdout.
// Use --summary to print only cookie names/metadata (never a value).
import { getCookiesFromCdp, getCookieSummary } from '../lib/cdp.mjs';
import { normalizeBaseUrl } from '../lib/knodo.mjs';

const args = process.argv.slice(2);
const portArg = args.find((a) => a.startsWith('--port='));
const port = Number(portArg?.split('=')[1] || process.env.KNODO_CDP_PORT || 9225);
const baseUrlArg = args.find((a) => a.startsWith('--base-url='));
const baseUrl = baseUrlArg ? baseUrlArg.slice('--base-url='.length) : process.env.KNODO_BASE_URL;
let host;
try {
  host = new URL(normalizeBaseUrl(baseUrl)).hostname;
  if (args.includes('--summary')) {
    const summary = await getCookieSummary(port, host);
    console.log(JSON.stringify(summary, null, 2));
  } else {
    // Intentionally stdout only so `$env:KNODO_COOKIE = (node ... cookie.mjs)` works.
    console.log(await getCookiesFromCdp(port, host));
  }
} catch (err) {
  console.error(`cookie helper: ${err.message}`);
  process.exit(1);
}
