/**
 * Seeding an empty feature-branch slot from a finished primary index.
 *
 * The copy is a real file copy of `lbug` plus a metadata write that keeps
 * `fileHashes` and clears `lastCommit`. The primary files stay byte-identical.
 */
import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INCREMENTAL_SCHEMA_VERSION,
  getStoragePaths,
  loadMeta,
  saveMeta,
  type RepoMeta,
} from '../../src/storage/repo-manager.js';
import { seedBranchIndexFromPrimary } from '../../src/storage/branch-index.js';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';

const BRANCH = 'feature/x';
const COMPATIBLE = { pdgMismatch: false, cjkMismatch: false };

const primaryMeta = (repoPath: string, overrides: Partial<RepoMeta> = {}): RepoMeta => ({
  repoPath,
  lastCommit: 'abc123',
  indexedAt: '2026-01-01T00:00:00.000Z',
  schemaVersion: INCREMENTAL_SCHEMA_VERSION,
  fileHashes: { 'a.ts': 'hash-a' },
  stats: { files: 1, nodes: 2 },
  cacheKeys: ['chunk-a'],
  cjkSegmentation: 'none',
  branch: 'main',
  ...overrides,
});

describe('seedBranchIndexFromPrimary', () => {
  let tmp: TestDBHandle;

  afterEach(async () => {
    await tmp?.cleanup();
  });

  it('should copy a qualified primary index and clear lastCommit', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo));
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');
    await fs.writeFile(`${flat.lbugPath}.wal`, Buffer.alloc(0));
    const primaryLbug = await fs.readFile(flat.lbugPath);
    const primaryMetaBytes = await fs.readFile(flat.metaPath);

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(true);
    const branchPaths = getStoragePaths(repo, BRANCH);
    const branchDir = path.dirname(branchPaths.lbugPath);
    const branchLbug = await fs.readFile(branchPaths.lbugPath);
    expect(branchLbug.equals(primaryLbug)).toBe(true);
    expect(existsSync(`${branchPaths.lbugPath}.wal`)).toBe(false);
    if (process.platform !== 'win32') {
      const primaryStat = await fs.stat(flat.lbugPath);
      const branchStat = await fs.stat(branchPaths.lbugPath);
      expect(branchStat.ino).not.toBe(primaryStat.ino);
    }
    const branchMeta = await loadMeta(branchDir);
    expect(branchMeta?.fileHashes).toEqual({ 'a.ts': 'hash-a' });
    expect(branchMeta?.lastCommit).toBe('');
    expect(branchMeta?.schemaVersion).toBe(INCREMENTAL_SCHEMA_VERSION);
    expect(branchMeta?.cacheKeys).toEqual(['chunk-a']);
    expect(branchMeta?.stats).toEqual({ files: 1, nodes: 2 });
    expect(branchMeta?.cjkSegmentation).toBe('none');
    expect(branchMeta?.branch).toBe(BRANCH);
    expect(branchMeta?.incrementalInProgress).toBeUndefined();
    expect(existsSync(`${branchDir}/meta.json`)).toBe(true);
    expect((await fs.readFile(flat.lbugPath)).equals(primaryLbug)).toBe(true);
    expect((await fs.readFile(flat.metaPath)).equals(primaryMetaBytes)).toBe(true);
  });

  it('should not copy when the primary index is mid-rebuild', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(
      flat.storagePath,
      primaryMeta(repo, { incrementalInProgress: { startedAt: 1, toWriteCount: 0 } }),
    );
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(existsSync(getStoragePaths(repo, BRANCH).lbugPath)).toBe(false);
  });

  it('should not copy when the primary schema cannot be updated incrementally', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(
      flat.storagePath,
      primaryMeta(repo, { schemaVersion: INCREMENTAL_SCHEMA_VERSION - 1 }),
    );
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(existsSync(getStoragePaths(repo, BRANCH).lbugPath)).toBe(false);
  });

  it('should not copy when the primary has no file hashes', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo, { fileHashes: {} }));
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(existsSync(getStoragePaths(repo, BRANCH).lbugPath)).toBe(false);
  });

  it('should not copy when the primary lbug file is missing', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo));

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(existsSync(getStoragePaths(repo, BRANCH).metaPath)).toBe(false);
  });

  it('should not copy when the branch slot already has metadata', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo));
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');
    const branchPaths = getStoragePaths(repo, BRANCH);
    const branchDir = path.dirname(branchPaths.lbugPath);
    await saveMeta(branchDir, primaryMeta(repo, { lastCommit: 'branch-already', branch: BRANCH }));
    const primaryMetaBytes = await fs.readFile(flat.metaPath);

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(existsSync(branchPaths.lbugPath)).toBe(false);
    expect((await loadMeta(branchDir))?.lastCommit).toBe('branch-already');
    expect((await fs.readFile(flat.metaPath)).equals(primaryMetaBytes)).toBe(true);
  });

  it('should not overwrite a branch slot that already has an lbug file', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo));
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');
    const branchPaths = getStoragePaths(repo, BRANCH);
    await fs.mkdir(path.dirname(branchPaths.lbugPath), { recursive: true });
    await fs.writeFile(branchPaths.lbugPath, 'branch-lbug-bytes');

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(await fs.readFile(branchPaths.lbugPath, 'utf-8')).toBe('branch-lbug-bytes');
    expect(existsSync(branchPaths.metaPath)).toBe(false);
  });

  it('should not copy when the primary WAL has uncheckpointed bytes', async () => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo));
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');
    await fs.writeFile(`${flat.lbugPath}.wal`, 'uncheckpointed');
    const primaryLbug = await fs.readFile(flat.lbugPath);

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, COMPATIBLE);

    expect(seeded).toBe(false);
    expect(existsSync(getStoragePaths(repo, BRANCH).lbugPath)).toBe(false);
    expect((await fs.readFile(flat.lbugPath)).equals(primaryLbug)).toBe(true);
  });

  it.each([
    ['pdg', { pdgMismatch: true, cjkMismatch: false }],
    ['cjk segmentation', { pdgMismatch: false, cjkMismatch: true }],
  ])('should not copy when %s mode does not match this run', async (_label, compatibility) => {
    tmp = await createTempDir();
    const repo = tmp.dbPath;
    const flat = getStoragePaths(repo);
    await saveMeta(flat.storagePath, primaryMeta(repo));
    await fs.writeFile(flat.lbugPath, 'primary-lbug-bytes');

    const seeded = await seedBranchIndexFromPrimary(repo, BRANCH, compatibility);

    expect(seeded).toBe(false);
    expect(existsSync(getStoragePaths(repo, BRANCH).lbugPath)).toBe(false);
  });
});
