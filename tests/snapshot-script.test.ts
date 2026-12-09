/**
 * scripts/build-snapshot.ts as a process: run from a checkout whose path has a space (scripts/lib/store ROOT must be
 * the real directory, not a URL pathname with "%20"), and its refusal to build from an empty history.
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertHistory } from '../scripts/build-snapshot';
import { ROOT, SEASONS_DIR } from '../scripts/lib/store';
import { REPO_ROOT } from './helpers/data';

const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const NOW = '2026-12-08T23:52:00.000Z';

describe('scripts/lib/store paths', () => {
  it('ROOT is the repo root', () => {
    expect(ROOT).toBe(REPO_ROOT);
    expect(SEASONS_DIR).toBe(path.join(REPO_ROOT, 'data', 'seasons'));
  });
});

describe('assertHistory', () => {
  it('rejects an empty history unless allowed', () => {
    expect(() => assertHistory([], '/x/data/seasons')).toThrow('no stored seasons in /x/data/seasons');
    expect(() => assertHistory([], '/x/data/seasons', true)).not.toThrow();
  });
});

describe('build-snapshot from a checkout path with a space', () => {
  let tmp: string;
  /** A minimal checkout (scripts, src/core, config) at "<tmp>/space dir/<name>", data/seasons linked or empty. */
  const checkout = async (name: string, withSeasons: boolean) => {
    const repo = path.join(tmp, 'space dir', name);
    await mkdir(path.join(repo, 'data'), { recursive: true });
    for (const p of ['scripts', path.join('src', 'core'), 'cwl.config.json', 'package.json', 'tsconfig.json']) {
      await cp(path.join(REPO_ROOT, p), path.join(repo, p), { recursive: true });
    }
    await symlink(path.join(REPO_ROOT, 'node_modules'), path.join(repo, 'node_modules'), 'junction');
    if (withSeasons) await symlink(SEASONS_DIR, path.join(repo, 'data', 'seasons'), 'junction');
    return repo;
  };
  const build = (repo: string, out: string) =>
    spawnSync(process.execPath, [TSX_CLI, path.join(repo, 'scripts', 'build-snapshot.ts'), '--out', out], {
      cwd: repo,
      env: { ...process.env, SNAPSHOT_NOW: NOW },
      encoding: 'utf8',
      timeout: 120_000,
    });

  beforeAll(async () => {
    // Real path: the scripts see their own location resolved (macOS /var -> /private/var).
    tmp = realpathSync(await mkdtemp(path.join(tmpdir(), 'cwl-snapshot-')));
  });
  afterAll(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it('loads every stored season', { timeout: 120_000 }, async () => {
    const repo = await checkout('repo', true);
    const out = path.join(tmp, 'out');
    const res = build(repo, out);
    expect(res.status, res.stderr).toBe(0);
    const seasons = (await readdir(SEASONS_DIR)).filter((f) => f.endsWith('.json')).length;
    expect(res.stdout).toContain(`[snapshot] ${seasons} seasons,`);
    expect(existsSync(path.join(out, 'data', 'snapshot.json'))).toBe(true);
    // Nothing was written next to the checkout under an escaped name.
    expect(existsSync(path.join(tmp, 'space%20dir'))).toBe(false);
  });

  it('exits 1 without writing anything when no season is stored', { timeout: 120_000 }, async () => {
    const repo = await checkout('empty', false);
    const out = path.join(tmp, 'out-empty');
    const res = build(repo, out);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`no stored seasons in ${path.join(repo, 'data', 'seasons')}`);
    expect(existsSync(out)).toBe(false);
  });
});
