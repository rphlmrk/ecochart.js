export function resolveAiExportVersion(rawValue: string | null | undefined): 4 | 5 {
    return rawValue === '4' ? 4 : 5;
}
