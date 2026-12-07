export interface VerificationSuiteResult {
    readonly name: string;
    readonly passed: boolean;
}

export async function runSequentialVerificationSuites(
    suites: ReadonlyArray<readonly [string, () => boolean | Promise<boolean>]>
): Promise<{ readonly allPassed: boolean; readonly results: readonly VerificationSuiteResult[] }> {
    if (!Array.isArray(suites) || suites.length === 0) {
        throw new Error('VerificationRunner Error: suites must be a non-empty array.');
    }
    for (let i = 0; i < suites.length; i++) {
        const entry = suites[i];
        if (!Array.isArray(entry) || entry.length !== 2 ||
            typeof entry[0] !== 'string' || entry[0].trim().length === 0 ||
            typeof entry[1] !== 'function') {
            throw new Error(`VerificationRunner Error: invalid suite tuple at index ${i}.`);
        }
    }
    const results: VerificationSuiteResult[] = [];
    for (const [name, fn] of suites) {
        try {
            const ok = await fn();
            results.push(Object.freeze({ name, passed: ok === true }));
        } catch (err) {
            console.error(`❌ Exception in suite '${name}':`, err);
            results.push(Object.freeze({ name, passed: false }));
        }
    }
    for (const r of results) {
        console.log(`  ${r.passed ? '✅ PASS' : '❌ FAIL'}: ${r.name}`);
    }
    const passedCount = results.filter(r => r.passed).length;
    console.log(`\nChronos V5 Verification: ${passedCount}/${results.length} suites passed\n`);
    return Object.freeze({
        allPassed: passedCount === results.length,
        results: Object.freeze(results)
    });
}
