export type CsvParserState = 'FIELD_START' | 'IN_UNQUOTED' | 'IN_QUOTES' | 'AFTER_QUOTE';

export function escapeCsvCell(value: unknown): string {
    if (value == null) return '';
    const raw = String(value);
    return /[",\r\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

export function parseCsvDocumentCRLF(csv: string): string[][] {
    if (typeof csv !== 'string' || csv.length === 0) {
        throw new Error('CSV Parse Error: CSV must be a non-empty string.');
    }
    const len = csv.length;
    const records: string[][] = [];
    let row: string[] = [];
    let justEndedRecord = false;
    let i = 0;

    while (i < len) {
        justEndedRecord = false;
        const code = csv.charCodeAt(i);

        if (code === 34) { // '"'
            const start = i + 1;
            let runStart = start;
            let field = '';
            let closed = false;
            i = start;

            while (i < len) {
                const qc = csv.charCodeAt(i);
                if (qc === 34) { // '"'
                    if (csv.charCodeAt(i + 1) === 34) {
                        field += csv.slice(runStart, i) + '"';
                        i += 2;
                        runStart = i;
                        continue;
                    }
                    const val = field.length === 0 ? csv.slice(runStart, i) : field + csv.slice(runStart, i);
                    row.push(val);
                    closed = true;
                    i++;
                    if (i < len) {
                        const after = csv.charCodeAt(i);
                        if (after === 44) { // ','
                            i++;
                        } else if (after === 13) { // '\r'
                            if (csv.charCodeAt(i + 1) !== 10) {
                                throw new Error('CSV Parse Error: CR without LF after quote.');
                            }
                            records.push(row);
                            row = [];
                            justEndedRecord = true;
                            i += 2;
                        } else {
                            throw new Error('CSV Parse Error: unexpected character after closing quote.');
                        }
                    } else {
                        records.push(row);
                        justEndedRecord = true;
                    }
                    break;
                }
                if (qc === 13) { // '\r'
                    if (csv.charCodeAt(i + 1) !== 10) {
                        throw new Error('CSV Parse Error: bare CR inside quoted field.');
                    }
                    i += 2;
                    continue;
                }
                if (qc === 10) { // '\n'
                    throw new Error('CSV Parse Error: bare LF inside quoted field.');
                }
                i++;
            }

            if (!closed) {
                throw new Error('CSV Parse Error: unterminated quoted field.');
            }
        } else if (code === 44) { // ','
            row.push('');
            i++;
        } else if (code === 13) { // '\r'
            if (csv.charCodeAt(i + 1) !== 10) {
                throw new Error('CSV Parse Error: CR without LF.');
            }
            row.push('');
            records.push(row);
            row = [];
            justEndedRecord = true;
            i += 2;
        } else if (code === 10) { // '\n'
            throw new Error('CSV Parse Error: unpaired LF outside quoted field.');
        } else {
            const fieldStart = i;
            i++;
            while (i < len) {
                const uc = csv.charCodeAt(i);
                if (uc === 44) { // ','
                    row.push(csv.slice(fieldStart, i));
                    i++;
                    break;
                }
                if (uc === 13) { // '\r'
                    if (csv.charCodeAt(i + 1) !== 10) {
                        throw new Error('CSV Parse Error: CR without LF.');
                    }
                    row.push(csv.slice(fieldStart, i));
                    records.push(row);
                    row = [];
                    justEndedRecord = true;
                    i += 2;
                    break;
                }
                if (uc === 10) { // '\n'
                    throw new Error('CSV Parse Error: unpaired LF outside quoted field.');
                }
                if (uc === 34) { // '"'
                    throw new Error('CSV Parse Error: quote inside unquoted field.');
                }
                i++;
            }
            if (i === len && !justEndedRecord && csv.charCodeAt(len - 1) !== 44) {
                row.push(csv.slice(fieldStart, len));
                records.push(row);
                justEndedRecord = true;
            }
        }
    }

    if (!justEndedRecord) {
        row.push('');
        records.push(row);
    }
    return records;
}

export function parseSingleCsvRecord(line: string): string[] {
    if (line.endsWith('\r\n')) {
        throw new Error('CSV Parse Error: single record must not include trailing CRLF.');
    }
    const records = parseCsvDocumentCRLF(line);
    if (records.length !== 1) {
        throw new Error(`CSV Parse Error: expected single record, got ${records.length}.`);
    }
    return records[0];
}

export function serializeCsvRecord(cells: readonly string[]): string {
    return cells.map(escapeCsvCell).join(',');
}