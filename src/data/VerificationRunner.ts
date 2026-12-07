export interface VerificationSuiteResult {
    readonly name: string;
    readonly passed: boolean;
}

export async function runSequentialVerificationSuites(
    suites: ReadonlyArray<readonly [string, () => boolean | Promise<boolean>]>
): Promise<{ readonly allPassed: boolean; readonly results: readonly VerificationSuiteResult[] }> {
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
