/**
 * Cron trigger (wrangler.jsonc "triggers.crons"): ask GitHub to run the data workflow now.
 *
 * GitHub's own `schedule:` runs are often late or skipped under load, so during the first 12 days of the
 * month (when CWL runs) the Worker dispatches update-data.yml every 30 minutes. That needs a fine-grained
 * token for this repository with "Actions: Read and write" in the GH_DISPATCH_TOKEN secret; without it
 * the trigger does nothing.
 */
import type { FetchLike } from '../core/sources/http';
import { DEFAULT_GH_REPO, type Env } from './env';
import { errorMessage } from './util';

export const GITHUB_API_BASE = 'https://api.github.com';
/** Workflow file dispatched by the cron trigger. */
export const DATA_WORKFLOW = 'update-data.yml';
/** Branch the workflow runs on. */
export const DISPATCH_REF = 'main';
export const GITHUB_API_VERSION = '2026-03-10';
export const DISPATCH_TIMEOUT_MS = 10_000;

export type DispatchResult =
  | { status: 'skipped'; reason: string }
  | { status: 'dispatched'; httpStatus: number }
  | { status: 'failed'; httpStatus?: number; error: string };

/** `https://api.github.com/repos/<owner>/<repo>/actions/workflows/update-data.yml/dispatches`. */
export function dispatchUrl(repo: string = DEFAULT_GH_REPO, workflow: string = DATA_WORKFLOW): string {
  const [owner = '', name = ''] = repo.split('/');
  return `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
}

/**
 * POST a workflow_dispatch for update-data.yml on main. No-op without GH_DISPATCH_TOKEN. Never throws;
 * failures are logged (without the token) and returned.
 */
export async function dispatchDataUpdate(env: Pick<Env, 'GH_DISPATCH_TOKEN' | 'GH_REPO'>, fetchImpl?: FetchLike): Promise<DispatchResult> {
  const token = env.GH_DISPATCH_TOKEN?.trim();
  if (!token) return { status: 'skipped', reason: 'GH_DISPATCH_TOKEN is not set' };
  const repo = env.GH_REPO?.trim() || DEFAULT_GH_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error(`[cwl] GH_REPO must look like "owner/repo", got "${repo}"`);
    return { status: 'failed', error: 'invalid GH_REPO' };
  }
  const doFetch: FetchLike = fetchImpl ?? ((input, init) => fetch(input, init));
  try {
    const res = await doFetch(dispatchUrl(repo), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': GITHUB_API_VERSION,
        'user-agent': 'cwl-tracker-bot (Cloudflare Worker)',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: DISPATCH_REF }),
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
    });
    if (res.ok) {
      console.log(`[cwl] dispatched ${DATA_WORKFLOW} on ${repo}@${DISPATCH_REF} (HTTP ${res.status})`);
      return { status: 'dispatched', httpStatus: res.status };
    }
    const body = (await res.text().catch(() => '')).slice(0, 300);
    const hint =
      res.status === 401
        ? ' — the token is invalid or expired'
        : res.status === 403 || res.status === 404
          ? ' — the token needs "Actions: Read and write" on this repository'
          : '';
    console.warn(`[cwl] workflow dispatch failed: HTTP ${res.status}${hint}: ${body}`);
    return { status: 'failed', httpStatus: res.status, error: `HTTP ${res.status}` };
  } catch (err) {
    console.warn(`[cwl] workflow dispatch failed: ${errorMessage(err)}`);
    return { status: 'failed', error: errorMessage(err) };
  }
}
