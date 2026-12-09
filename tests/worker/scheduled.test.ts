import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorker } from '../../src/worker/app';
import worker from '../../src/worker/index';
import { DATA_WORKFLOW, dispatchDataUpdate, dispatchUrl, GITHUB_API_VERSION } from '../../src/worker/scheduled';
import { fakeCtx, jsonResponse, mockFetch } from './helpers';

const URL = 'https://api.github.com/repos/Jont828/cwl-tracker-discord/actions/workflows/update-data.yml/dispatches';
const controller = { scheduledTime: Date.parse('2026-12-08T23:00:00Z'), cron: '*/30 * 1-12 * *' };
const baseEnv = { DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '' };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cron dispatch of the data workflow', () => {
  it('targets update-data.yml of the configured repo', () => {
    expect(DATA_WORKFLOW).toBe('update-data.yml');
    expect(dispatchUrl()).toBe(URL);
    expect(dispatchUrl('someone/fork')).toBe('https://api.github.com/repos/someone/fork/actions/workflows/update-data.yml/dispatches');
  });

  it('does nothing without GH_DISPATCH_TOKEN', async () => {
    const mock = mockFetch();
    expect(await dispatchDataUpdate({}, mock.fetch)).toEqual({ status: 'skipped', reason: 'GH_DISPATCH_TOKEN is not set' });
    expect(await dispatchDataUpdate({ GH_DISPATCH_TOKEN: '  ' }, mock.fetch)).toMatchObject({ status: 'skipped' });
    await createWorker({ fetchImpl: mock.fetch }).scheduled(controller, baseEnv, fakeCtx());
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('POSTs {ref:"main"} with the GitHub headers', async () => {
    const mock = mockFetch({ [URL]: () => new Response(null, { status: 204 }) });
    const app = createWorker({ fetchImpl: mock.fetch });
    await app.scheduled(controller, { ...baseEnv, GH_DISPATCH_TOKEN: 'github_pat_test' }, fakeCtx());
    expect(mock.calls).toEqual([
      {
        url: URL,
        method: 'POST',
        headers: {
          authorization: 'Bearer github_pat_test',
          accept: 'application/vnd.github+json',
          'x-github-api-version': GITHUB_API_VERSION,
          'user-agent': 'cwl-tracker-bot (Cloudflare Worker)',
          'content-type': 'application/json',
        },
        body: { ref: 'main' },
      },
    ]);
    expect(GITHUB_API_VERSION).toBe('2026-03-10');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('dispatched update-data.yml'));
  });

  it('accepts a 200 with run details, honours GH_REPO, and logs failures without the token', async () => {
    const fork = 'https://api.github.com/repos/someone/fork/actions/workflows/update-data.yml/dispatches';
    const ok = mockFetch({ [fork]: () => jsonResponse({ workflow_run_id: 1 }) });
    expect(await dispatchDataUpdate({ GH_DISPATCH_TOKEN: 't', GH_REPO: 'someone/fork' }, ok.fetch)).toEqual({ status: 'dispatched', httpStatus: 200 });
    const denied = mockFetch({ [URL]: () => jsonResponse({ message: 'Resource not accessible by personal access token' }, 403) });
    const result = await dispatchDataUpdate({ GH_DISPATCH_TOKEN: 'secret-token' }, denied.fetch);
    expect(result).toMatchObject({ status: 'failed', httpStatus: 403 });
    const warned = vi.mocked(console.warn).mock.calls.flat().join(' ');
    expect(warned).toContain('Actions: Read and write');
    expect(warned).not.toContain('secret-token');
    expect(await dispatchDataUpdate({ GH_DISPATCH_TOKEN: 't', GH_REPO: 'not a repo' }, ok.fetch)).toMatchObject({ status: 'failed' });
  });

  it('never throws from scheduled(), even when fetch rejects; the default export has a scheduled handler', async () => {
    const broken = mockFetch({ [URL]: () => Promise.reject(new Error('offline')) });
    await expect(createWorker({ fetchImpl: broken.fetch }).scheduled(controller, { ...baseEnv, GH_DISPATCH_TOKEN: 't' }, fakeCtx())).resolves.toBeUndefined();
    expect(typeof worker.scheduled).toBe('function');
  });
});
