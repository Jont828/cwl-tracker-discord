/**
 * Cloudflare Worker entry (wrangler.jsonc "main"): Discord HTTP interactions for the /cwl command.
 *
 *   GET  /                       health check
 *   POST / or /interactions      Discord interactions (signature-verified)
 *   cron (wrangler triggers)     dispatches the data workflow when GH_DISPATCH_TOKEN is set
 *
 * The app lives in app.ts; this module intentionally has no named exports (Workers treats them as entrypoints).
 */
import { createWorker } from './app';

export default createWorker();
