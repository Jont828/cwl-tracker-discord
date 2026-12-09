/**
 * .github/workflows/update-data.yml: who holds a token that can push, what a queued run checks out, how a rejected
 * data push is retried (the job's own script, run against throwaway git repos), and when the site is rebuilt.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stepOutputs } from '../scripts/collect';
import { REPO_ROOT } from './helpers/data';

const WORKFLOW = await readFile(path.join(REPO_ROOT, '.github', 'workflows', 'update-data.yml'), 'utf8');
const LINES = WORKFLOW.split('\n');

/** The text of job `name` (from `  name:` to the next job). */
function job(name: string): string {
  const start = LINES.indexOf(`  ${name}:`);
  if (start < 0) throw new Error(`job ${name} not found`);
  const end = LINES.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  return LINES.slice(start, end < 0 ? undefined : end).join('\n');
}

/** The `run: |` script of the step named `name`, dedented. */
function stepScript(name: string): string {
  const start = LINES.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`step ${name} not found`);
  const runAt = LINES.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const runIndent = LINES[runAt]!.search(/\S/);
  const body: string[] = [];
  for (let i = runAt + 1; i < LINES.length; i++) {
    const l = LINES[i]!;
    if (l.trim() && l.search(/\S/) <= runIndent) break;
    body.push(l);
  }
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(indent)).join('\n').trimEnd() + '\n';
}

describe('update-data.yml: tokens and checkout', () => {
  it('runs npm with a read-only token that is not kept on disk', () => {
    const update = job('update');
    expect(update).toMatch(/permissions:\n\s+contents: read\n/);
    expect(update).not.toMatch(/^\s+contents: write\b/m);
    expect(update).toContain('persist-credentials: false');
    expect(update).toContain('npm ci');
  });

  it('only the commit job can push, and it runs no npm or Node code', () => {
    expect(WORKFLOW.match(/^\s+contents: write\b/gm)).toHaveLength(1);
    const commit = job('commit');
    expect(commit).toContain('contents: write');
    expect(commit).not.toMatch(/\bnpm\b|\bnpx\b|setup-node|\bnode\b/);
    expect(commit).toContain('ref: ${{ needs.update.outputs.base-sha }}');
  });

  it('a queued run checks out the branch head, not the commit that triggered it', () => {
    const checkout = job('update').split('- name: Checkout')[1]!.split('- name:')[0]!;
    expect(checkout).toContain('ref: ${{ github.ref }}');
  });

  it('deploys only a site the update job built', () => {
    expect(job('deploy')).toContain("needs.update.outputs.deploy == 'true'");
    for (const step of ['Build analytics snapshot', 'Build dashboard', 'Configure GitHub Pages', 'Upload Pages artifact']) {
      const at = LINES.findIndex((l) => l.trim() === `- name: ${step}`);
      expect(LINES[at + 1]?.trim(), step).toBe("if: steps.gate.outputs.deploy == 'true'");
    }
  });
});

const hasGit = spawnSync('git', ['--version']).status === 0 && process.platform !== 'win32';

describe.skipIf(!hasGit)('update-data.yml: "Commit and push" against a moving branch', () => {
  const script = stepScript('Commit and push');
  let tmp: string;
  const env = () => ({
    ...process.env,
    HOME: tmp,
    GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  });
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env: env(), encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  /** Write the data files a collect run produces (index.json pretty-printed, season files on one line). */
  const writeData = async (dir: string, tag: string) => {
    await mkdir(path.join(dir, 'data', 'seasons'), { recursive: true });
    const index = { clanTag: '#JYVRY0L', updatedAt: `2026-12-08T${tag}`, seasons: [{ id: '2026-12-01', fetchedAt: `2026-12-08T${tag}` }] };
    await writeFile(path.join(dir, 'data', 'index.json'), JSON.stringify(index, null, 2) + '\n');
    await writeFile(path.join(dir, 'data', 'seasons', '2026-12-01.json'), JSON.stringify({ id: '2026-12-01', fetchedAt: tag, wars: [tag] }) + '\n');
  };
  /** The job's script in a clone, with BRANCH=main and no retry delay. */
  const runScript = (cwd: string): SpawnSyncReturns<string> =>
    spawnSync('bash', ['-c', `sleep() { :; }\n${script}`], { cwd, env: { ...env(), BRANCH: 'main' }, encoding: 'utf8' });
  const clone = (name: string) => {
    git(tmp, 'clone', '--quiet', '--depth', '1', `file://${path.join(tmp, 'origin.git')}`, name);
    return path.join(tmp, name);
  };
  const originFile = (rel: string) => git(path.join(tmp, 'origin.git'), 'show', `main:${rel}`);

  beforeAll(async () => {
    tmp = realpathSync(await mkdtemp(path.join(tmpdir(), 'cwl-commit-')));
    await writeFile(path.join(tmp, 'gitconfig'), '');
    git(tmp, 'init', '--quiet', '--bare', '--initial-branch=main', 'origin.git');
    const seed = path.join(tmp, 'seed');
    git(tmp, 'init', '--quiet', '--initial-branch=main', 'seed');
    await writeData(seed, '00:00');
    await writeFile(path.join(seed, 'app.ts'), 'export const v = 1;\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', path.join(tmp, 'origin.git'), 'main');
  });
  afterAll(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it("another data commit landed since this run's base: this run's data wins, both commits are kept", async () => {
    const runB = clone('runB'); // this run, collected on the seed commit
    const runA = clone('runA'); // a run that pushed first
    await writeData(runA, '00:30');
    git(runA, 'commit', '--quiet', '-am', 'chore(data): run A');
    git(runA, 'push', '--quiet', 'origin', 'HEAD:main');

    await writeData(runB, '00:31');
    const res = runScript(runB);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('Pushed data changes to main.');
    expect(res.stdout).not.toContain('Data not committed');
    expect(JSON.parse(originFile('data/index.json')).updatedAt).toBe('2026-12-08T00:31');
    expect(JSON.parse(originFile('data/seasons/2026-12-01.json')).fetchedAt).toBe('00:31');
    expect(git(path.join(tmp, 'origin.git'), 'log', '--format=%s', 'main').split('\n').slice(0, 2)).toEqual([
      'chore(data): refresh CWL data [skip ci]',
      'chore(data): run A',
    ]);
  });

  it('a code push landed meanwhile: rebased on top of it', async () => {
    const runB = clone('runB2');
    const human = clone('human');
    await writeFile(path.join(human, 'app.ts'), 'export const v = 2;\n');
    git(human, 'commit', '--quiet', '-am', 'feat: code');
    git(human, 'push', '--quiet', 'origin', 'HEAD:main');

    await writeData(runB, '01:00');
    const res = runScript(runB);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(originFile('app.ts')).toBe('export const v = 2;');
    expect(JSON.parse(originFile('data/index.json')).updatedAt).toBe('2026-12-08T01:00');
  });

  it('nothing to commit: exits without pushing', async () => {
    const runC = clone('runC');
    const head = git(path.join(tmp, 'origin.git'), 'rev-parse', 'main');
    const res = runScript(runC);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('No data changes to commit.');
    expect(git(path.join(tmp, 'origin.git'), 'rev-parse', 'main')).toBe(head);
  });
});

describe.skipIf(process.platform === 'win32')('update-data.yml: "Decide whether to rebuild the site"', () => {
  const script = stepScript('Decide whether to rebuild the site');
  let tmp: string;
  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'cwl-gate-'));
  });
  afterAll(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });
  const decide = async (vars: { CLASHKING?: string; LIVE?: string; EVENT: string }) => {
    const out = path.join(tmp, `out-${Math.random().toString(36).slice(2)}`);
    await writeFile(out, '');
    const res = spawnSync('bash', ['-c', script], { env: { ...process.env, ...vars, GITHUB_OUTPUT: out }, encoding: 'utf8' });
    expect(res.status).toBe(0);
    return { output: (await readFile(out, 'utf8')).trim(), stdout: res.stdout };
  };

  it('keeps the deployed site when ClashKing was down and there is nothing live, unless new code was pushed', async () => {
    const down = await decide({ CLASHKING: 'unavailable', LIVE: 'no', EVENT: 'schedule' });
    expect(down.output).toBe('deploy=false');
    expect(down.stdout).toContain('::warning title=Site not rebuilt::');
    expect((await decide({ CLASHKING: 'unavailable', LIVE: 'no', EVENT: 'workflow_dispatch' })).output).toBe('deploy=false');
    expect((await decide({ CLASHKING: 'unavailable', LIVE: 'yes', EVENT: 'schedule' })).output).toBe('deploy=true');
    expect((await decide({ CLASHKING: 'unavailable', LIVE: 'no', EVENT: 'push' })).output).toBe('deploy=true');
    for (const clashking of ['ok', 'partial', '']) {
      expect((await decide({ CLASHKING: clashking, LIVE: 'no', EVENT: 'schedule' })).output).toBe('deploy=true');
    }
  });

  it("reads the collector's step outputs", () => {
    expect(stepOutputs({ history: 'unavailable', updated: [] })).toBe('clashking=unavailable\nlive=no\nupdated=0\n');
    expect(stepOutputs({ history: 'ok', updated: ['2026-12-01'], live: { id: '2026-12-01' } as never })).toBe(
      'clashking=ok\nlive=yes\nupdated=1\n',
    );
    expect(job('update')).toContain('CLASHKING: ${{ steps.collect.outputs.clashking }}');
    expect(job('update')).toContain('LIVE: ${{ steps.collect.outputs.live }}');
  });
});
