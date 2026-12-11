# V5.1 Split Export Work Handout

## Pause Point

Further implementation is paused at the user's request. The Split Export UI code had already been added before the pause; it has not been rolled back. No additional application-code edits were made after the pause. The current `src/data/StreamingDatasetExporter.ts` was inspected read-only because the worktree reported intervening changes.

## Work Present In The Tree

- V5/V5.1 CSV parsing and serialization now live in `src/indicators/mlr1/pipeline/CsvRecords.ts`.
- V5 owns its MTF serializer cache, outcome constants/types, and quarantine contracts.
- The V3/V4 export-only pipeline modules and legacy export tests have been removed. Shared ML1 features, 3m/5m MTF, PHL/DTFX teachers, and their requested acceptance suites remain.
- The AI Export modal is V5.1-only, with Split Export selected by default, Auto-Split, a manual UTC split-date option, and Strict Contiguous unchecked by default.
- Split export uses Discovery and Holdout folders under one selected parent (or OPFS), with the positive warm-up guard enabled. Progress is reported across both halves.
- Permissive mode allows in-range candle gaps to reach the V5.1 pipeline for gap handling rather than requiring an exact candle count at download validation.
- `_select_validation_threshold` now uses a bounded probability quantile grid and enforces a minimum resolved-sample selection floor.

## Last Observed Checks

- `bunx tsc --noEmit`: passed before this pause, exit code 0.
- `python chronos_v5_r5_phl_entry_zones.py --run-synthetic-tests`: passed, including 10/10 negative tests.
- `bun run build`, `git diff --check`, the final browser verification suites, and `python chronos_v5_data.py --run-synthetic-tests` have not yet been run for this change set.

## Resume Checklist

1. Re-read the current `src/data/StreamingDatasetExporter.ts` before changing it.
2. Run `bunx tsc --noEmit`, `bun run build`, and `git diff --check`.
3. Run `python chronos_v5_data.py --run-synthetic-tests` and `python chronos_v5_r5_phl_entry_zones.py --run-synthetic-tests`.
4. Start the Vite server and run `runAllChronosV5VerificationSuites()` and `runPhaseCV5ChartAcceptanceTests()` in the browser.
5. Report results and any remaining failures before declaring Phase 2/3 complete.
