/**
 * Branch-index primitives (#2106).
 *
 * Extracted from `repo-manager.ts` to keep the multi-branch slug/placement
 * logic in one focused module. `getStoragePaths`, `loadMeta`, and the registry
 * I/O stay in `repo-manager.ts`; this module imports the two it needs at
 * call-time only (no module-load cross-calls), so the repo-manager ⇄
 * branch-index import cycle is ESM-safe. `repo-manager.ts` re-exports these so
 * existing import sites keep working unchanged.
 */

import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { sanitizeRepoName } from './git.js';
import {
  getStoragePaths,
  INCREMENTAL_SCHEMA_VERSION,
  isMissingFilesystemError,
  loadMeta,
  saveMeta,
  type RepoMeta,
} from './repo-manager.js';

/**
 * Per-branch index summary nested under a registry entry (#2106). Records
 * non-primary branches indexed for the same repo path so `list`, `status`, and
 * `list_repos` can surface them without a second registry entry.
 */
export interface BranchSummary {
  /** Git branch name this sub-index represents. */
  branch: string;
  indexedAt: string;
  lastCommit: string;
  stats?: RepoMeta['stats'];
}

/** Branch-index sub-directory name, relative to the flat `.gitnexus` storage. */
export const BRANCHES_DIR = 'branches';

/**
 * Filesystem-safe slug for a git branch ref (#2106).
 *
 * `sanitizeRepoName` alone is lossy — it maps `/`→`_`, so `feature/x` and
 * `feature_x` would collide into the same directory. We append a short sha256
 * of the RAW ref (mirroring `assignRepoId`'s digest fallback) so two distinct
 * refs can never share a branch directory, while keeping the human prefix
 * readable.
 */
export const branchSlug = (rawRef: string): string => {
  const safe = sanitizeRepoName(rawRef);
  const hash = createHash('sha256').update(rawRef).digest('hex').slice(0, 8);
  return `${safe}-${hash}`;
};

/**
 * Decide where an EXPLICIT `--branch` run's index lives: the flat workspace
 * slot or a per-branch sub-directory (#2106 KTD2, #2354).
 *
 * Only explicit `--branch` runs consult this — a plain analyze always targets
 * the flat slot, which follows the checked-out working tree (#2354; gated at
 * the `runFullAnalysis` call site). Returns `{}` for the flat placement
 * (byte-identical layout) or `{ branch }` for a `branches/<slug>/`
 * sub-directory: when the requested label matches the flat slot's recorded
 * `branch` label the run updates the flat slot in place (identical content —
 * `--branch` requires the label to be checked out); any other label gets its
 * own pinned sub-directory that plain analyzes won't touch.
 *
 * A `null` label — detached HEAD, non-git folder, or CI checkout — always
 * maps to the flat slot.
 */
export const resolveBranchPlacement = async (
  repoPath: string,
  label: string | null,
): Promise<{ branch?: string }> => {
  // Detached HEAD / non-git / no label → flat (CI-safe, byte-identical).
  if (!label) return {};
  const { storagePath } = getStoragePaths(repoPath);
  const flatMeta = await loadMeta(storagePath);
  // The flat slot's owner is authoritative ONLY when it is a non-empty string.
  // A corrupt/hand-edited meta (empty string, or a non-string value that slips
  // past JSON typing) must not be trusted to route the real primary into a
  // sub-directory (#2106 review R5).
  const owner =
    flatMeta && typeof flatMeta.branch === 'string' && flatMeta.branch.length > 0
      ? flatMeta.branch
      : undefined;
  // Fresh repo (no flat index) or legacy/unstamped flat index (no recorded
  // owner): the current label claims/adopts the flat slot. The legacy case
  // preserves today's overwrite-in-place behavior until the slot is stamped.
  if (!owner) return {};
  // Flat slot is owned. Same branch → flat; otherwise this branch gets its own
  // sub-directory.
  return owner === label ? {} : { branch: label };
};

/** Why a primary index may be copied into an empty feature-branch slot. */
export interface BranchIndexSeedCompatibility {
  /**
   * True when this run's `--pdg` config differs from the primary stamp.
   * A mismatch forces a full rebuild, which would delete the copy immediately.
   */
  pdgMismatch: boolean;
  /**
   * True when this run's CJK segmentation mode differs from the primary stamp.
   * Same consequence as `pdgMismatch`: the copy would be wiped before use.
   */
  cjkMismatch: boolean;
}

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if (isMissingFilesystemError(err)) return false;
    throw err;
  }
};

/**
 * Copy a finished primary index into an empty feature-branch slot.
 *
 * The branch analyze that follows still runs. Blanking `lastCommit` keeps a
 * same-commit feature branch off the already-up-to-date short circuit so it
 * is registered; incremental eligibility comes from `fileHashes`, not from
 * `lastCommit`. Graph rows are copied byte-for-byte — Ladybug tables have no
 * branch or commit column, and unchanged files are supposed to keep the
 * primary's nodes and embeddings. Only `lbug` is copied; WAL, lock, and the
 * shared parse cache stay put. Returns false without writing when the slot
 * is already occupied or the primary is not a clean incremental-eligible index.
 * Primary files are never modified.
 */
export const seedBranchIndexFromPrimary = async (
  repoPath: string,
  branch: string,
  compatibility: BranchIndexSeedCompatibility,
): Promise<boolean> => {
  if (!branch) return false;
  if (compatibility.pdgMismatch || compatibility.cjkMismatch) return false;

  const primary = getStoragePaths(repoPath);
  const branchPaths = getStoragePaths(repoPath, branch);
  const branchDir = path.dirname(branchPaths.lbugPath);
  const slotOccupied = await Promise.all([
    pathExists(branchPaths.metaPath),
    pathExists(path.join(branchDir, 'meta.json')),
    pathExists(branchPaths.lbugPath),
  ]);
  if (slotOccupied.some(Boolean)) return false;

  const flatMeta = await loadMeta(primary.storagePath);
  if (!flatMeta) return false;
  if (flatMeta.incrementalInProgress) return false;
  if (flatMeta.schemaVersion !== INCREMENTAL_SCHEMA_VERSION) return false;
  const fileCount = flatMeta.fileHashes ? Object.keys(flatMeta.fileHashes).length : 0;
  if (fileCount === 0) return false;

  let lbugStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lbugStat = await fs.lstat(primary.lbugPath);
  } catch (err) {
    if (isMissingFilesystemError(err)) return false;
    throw err;
  }
  if (!lbugStat.isFile() || lbugStat.size === 0) return false;

  const walPath = `${primary.lbugPath}.wal`;
  try {
    const walStat = await fs.lstat(walPath);
    if (!walStat.isFile() || walStat.size > 0) return false;
  } catch (err) {
    if (!isMissingFilesystemError(err)) throw err;
  }

  await fs.mkdir(branchDir, { recursive: true });
  await fs.copyFile(primary.lbugPath, branchPaths.lbugPath);
  const seeded: RepoMeta = { ...flatMeta, lastCommit: '', branch };
  delete seeded.incrementalInProgress;
  await saveMeta(branchDir, seeded);
  return true;
};
