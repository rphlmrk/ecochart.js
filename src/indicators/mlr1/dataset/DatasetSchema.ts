/**
 * 🔒 V3 SCHEMA CONTRACT
 * Enforces MTF allowlists, V3 model-input schema versions,
 * and strict quarantining of Tier C outcomes.
 */

// Deep MTF Schema Enforcement: Strictly matches HTFIncompleteDiagnostic from MTFTypes.ts
export const HTF_DIAGNOSTIC_ALLOWLIST = [
    'timeframe',
    'openTimestamp',
    'closeTimestamp',
    'expectedSourceCount',
    'actualSourceCount',
    'missingTimestamps',
    'duplicateCount',
    'invalidSourceCount',
    'completeness'
] as const;

// Nested MTF Schema Enforcement: Strictly matches MTFTimeframeContext from MTFTypes.ts
export const MTF_CONTEXT_ALLOWLIST = [
    'timeframe',
    'lastCompletedCandle',
    'lastCompletedOpenTimestamp',
    'lastCompletedCloseTimestamp',
    'contextAgeMs',
    'isAvailable',
    'availabilityStatus',
    'isWarmupComplete',
    'features',
    'validity'
] as const;

// Deep MTF Schema Enforcement: Strictly matches MTFCandle from MTFTypes.ts
export const MTF_COMPLETED_CANDLE_ALLOWLIST = [
    'timeframe',
    'openTimestamp',
    'closeTimestamp',
    'open',
    'high',
    'low',
    'close',
    'volume',
    'sourceObservationCount',
    'completeness'
] as const;

export const TIER_C_QUARANTINE_LIST = [
    'outcomeDefinition',
    'horizonBars',
    'horizonEndTimestamp',
    'horizon_start_timestamp',
    'horizon_end_timestamp',
    'forwardReturns',
    'forward_returns',
    'MFE',
    'MAE',
    'maximumFavorableExcursion',
    'maximumAdverseExcursion',
    'maturityStatus',
    'maturity',
    'is_mature',
    'isOutcomeValid',
    'outcome_valid',
    'outcomeCompletionTimestamp',
    'outcome_completion_timestamp',
    'exit_price',
    'net_r',
    'outcome_class',
    'barrier_result',
    'barrier_results',
    'execution_result',
    'execution_results',
    'entry_bar_index',
    'entry_time',
    'entry_price',
    'atr_at_confirmation',
    'long_stop_price',
    'long_target_price',
    'long_exit_price',
    'long_net_r',
    'long_outcome',
    'short_stop_price',
    'short_target_price',
    'short_exit_price',
    'short_net_r',
    'short_outcome'
] as const;

// =========================================================================
// V5 Multi-Teacher Schema Constants (PHL Entry Zones + DTFX D/S Context)
// =========================================================================

export const MLR1_V5_REPRESENTATION_SCHEMA_VERSION = 'MLR1_REPRESENTATION_V5';
export const MLR1_V5_MODEL_INPUT_SCHEMA_VERSION = 'MLR1_MODEL_INPUT_V5';


// =========================================================================
// V5.1 Artifact-Contract Revision (Body-fib05 Mitigation Tracking)
// =========================================================================

export const MLR1_V5_1_REPRESENTATION_SCHEMA_VERSION = 'MLR1_REPRESENTATION_V5_1';
export const MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION = 'MLR1_MODEL_INPUT_V5_1';
export const MLR1_V5_1_LIFECYCLE_SCHEMA_VERSION = 'MLR1_LIFECYCLE_V5_1';
export const MLR1_V5_1_ZONE_SUMMARY_SCHEMA_VERSION = 'MLR1_DTFX_ZONE_SUMMARY_V5_1';
