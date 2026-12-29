// Programmatic API export for ctx-fold v0.8.5 (primitives + universal facade).
export { ERROR_CODES, CtxFoldError } from './errors.mjs';
export { initWorkspace, openWorkspace, resolveWorkspacePath, scanWorkspaceFiles } from './workspace.mjs';
export { opRead } from './ops/read.mjs';
export { opFind } from './ops/find.mjs';
export { opFold } from './ops/fold.mjs';
export { opUnfold } from './ops/unfold.mjs';
export { opRestore } from './ops/restore.mjs';
export { opChanges } from './ops/changes.mjs';
export { opRecord } from './ops/record.mjs';
export { opReview } from './ops/review.mjs';
export { opPurge } from './ops/purge.mjs';

// Universal / Basic-AI facade & modular helpers (v0.8.5)
export {
  getCtxFoldHome,
  getRegistryPath,
  loadRegistry,
  saveRegistry,
  withRegistryLock,
  canonicalizePath,
  samePhysicalPath,
  resolveWorkspaceTarget,
  registerProject,
  setDefaultVault,
  sanitizeSpaceId,
} from './resolvers/workspace-resolver.mjs';
export { parseMiniAdr, normalizeClaimText, DEFAULT_ADR_LIMITS, VALID_ADR_TYPES } from './adr/parser.mjs';
export {
  previewRecord,
  planEntryAction,
  findDuplicateClaimInTopic,
  checkBatasWritePolicy,
} from './ops/preview-record.mjs';
export { opSetup } from './ops/setup.mjs';
export { opLoad, extractLastEntryId } from './ops/load.mjs';
export { opSave } from './ops/save.mjs';
export { opStatus } from './ops/status.mjs';
