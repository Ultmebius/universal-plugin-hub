// Backward-compatible entry point. All reconciliation state is owned by the
// host adapter and scoped to one invocation of createProfileApplicator.
export { createProfileApplicator, scheduledResult, APPLIED_TOKEN } from './host/hmr.js'
