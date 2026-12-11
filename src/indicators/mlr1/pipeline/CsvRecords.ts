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
    const records: string[][] = [];
    let row: string[] = [];
    let field = '';
    let state: CsvParserState = 'FIELD_START';
    let justEndedRecord = false;

    for (let i = 0; i < csv.length; i++) {
        const ch = csv[i];
        justEndedRecord = false;

        if (state === 'FIELD_START') {
            if (ch === '"') {
                state = 'IN_QUOTES';
            } else if (ch === ',') {
                row.push('');
            } else if (ch === '\r') {
                if (csv[i + 1] !== '\n') throw new Error('CSV Parse Error: CR without LF.');
                row.push('');
                records.push(row);
                row = [];
                justEndedRecord = true;
                i++;
            } else if (ch === '\n') {
                throw new Error('CSV Parse Error: unpaired LF outside quoted field.');
            } else {
                field += ch;
                state = 'IN_UNQUOTED';
            }
        } else if (state === 'IN_UNQUOTED') {
            if (ch === '"') {
                throw new Error('CSV Parse Error: quote inside unquoted field.');
            } else if (ch === ',') {
                row.push(field);
                field = '';
                state = 'FIELD_START';
            } else if (ch === '\r') {
                if (csv[i + 1] !== '\n') throw new Error('CSV Parse Error: CR without LF.');
                row.push(field);
                records.push(row);
                row = [];
                field = '';
                state = 'FIELD_START';
                justEndedRecord = true;
                i++;
            } else if (ch === '\n') {
                throw new Error('CSV Parse Error: unpaired LF outside quoted field.');
            } else {
                field += ch;
            }
        } else if (state === 'IN_QUOTES') {
            if (ch === '"') {
                if (csv[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    state = 'AFTER_QUOTE';
                }
            } else if (ch === '\r') {
                if (csv[i + 1] !== '\n') {
                    throw new Error('CSV Parse Error: bare CR inside quoted field.');
                }
                field += '\r\n';
                i++;
            } else if (ch === '\n') {
                throw new Error('CSV Parse Error: bare LF inside quoted field.');
            } else {
                field += ch;
            }
        } else if (ch === ',') {
            row.push(field);
            field = '';
            state = 'FIELD_START';
        } else if (ch === '\r') {
            if (csv[i + 1] !== '\n') throw new Error('CSV Parse Error: CR without LF after quote.');
            row.push(field);
            records.push(row);
            row = [];
            field = '';
            state = 'FIELD_START';
            justEndedRecord = true;
            i++;
        } else {
            throw new Error('CSV Parse Error: unexpected character after closing quote.');
        }
    }

    if (state === 'IN_QUOTES') throw new Error('CSV Parse Error: unterminated quoted field.');
    if (!justEndedRecord) {
        row.push(field);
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