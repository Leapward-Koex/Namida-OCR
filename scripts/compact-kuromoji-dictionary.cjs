const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync, gzipSync } = require('node:zlib');

const KUROMOJI_PACKAGE_DIRECTORY = path.dirname(require.resolve('@leapward-koex/kuromoji/package.json'));
const KUROMOJI_DICTIONARY_DIRECTORY = path.join(KUROMOJI_PACKAGE_DIRECTORY, 'dict_extension_spoofed');
const DICTIONARY_TABLES = ['base', 'check', 'tid', 'tid_pos', 'tid_map', 'cc', 'unk',
    'unk_pos', 'unk_map', 'unk_char', 'unk_compat', 'unk_invoke'];
const KUROMOJI_DICTIONARY_FILES = DICTIONARY_TABLES.map(table => table + '.dat.zg');

// Each word record stores three int16 cost fields followed by an int32 feature offset.
const FEATURE_OFFSET = 6;
const TOKEN_BYTES = 10;
const READING_FIELD = 8;

function trimZeroPadding(buffer, length, table) {
    assert.ok(buffer.subarray(length).every(byte => byte === 0), `Unexpected data after Kuromoji ${table} records`);
    return buffer.subarray(0, length);
}

function trimWordTables(tables, name) {
    const targetMap = tables[name + '_map'];
    const records = tables[name];
    const features = tables[name + '_pos'];
    const referencedRows = new Set();
    let cursor = 4;
    const groups = targetMap.readUInt32LE(0);
    for (let group = 0; group < groups; group += 1) {
        // Keep lexicon keys and word IDs in their original order. Both can break ties.
        const count = targetMap.readUInt32LE(cursor + 4);
        cursor += 8;
        assert.ok(count > 0 && cursor + count * 4 <= targetMap.length, `Invalid Kuromoji ${name} target map group`);
        for (let i = 0; i < count; i += 1, cursor += 4) {
            const wordId = targetMap.readUInt32LE(cursor);
            assert.ok(wordId % TOKEN_BYTES === 0 && wordId + TOKEN_BYTES <= records.length,
                `Invalid Kuromoji ${name} word ID ${wordId}`);
            referencedRows.add(wordId / TOKEN_BYTES);
        }
    }
    tables[name + '_map'] = trimZeroPadding(targetMap, cursor, name + '_map');

    const recordLength = referencedRows.size * TOKEN_BYTES;
    let featureLength = 0;
    for (let id = 0; id < recordLength; id += TOKEN_BYTES) {
        assert.ok(referencedRows.has(id / TOKEN_BYTES), `Missing Kuromoji ${name} word record ${id}`);
        const offset = records.readUInt32LE(id + FEATURE_OFFSET);
        const end = features.indexOf(0, offset);
        assert.ok(end > offset && (offset === 0 || features[offset - 1] === 0),
            `Invalid Kuromoji ${name} feature offset ${offset}`);
        featureLength = Math.max(featureLength, end + 1);
    }
    tables[name] = trimZeroPadding(records, recordLength, name);
    tables[name + '_pos'] = trimZeroPadding(features, featureLength, name + '_pos');
}

function trimCharacterDefinitions(tables) {
    const definitions = tables.unk_invoke;
    let end = 0;
    let classes = 0;
    // Two byte flags and an int32 precede a nonempty, null-terminated category name.
    while (end + FEATURE_OFFSET < definitions.length && definitions[end + FEATURE_OFFSET] !== 0) {
        const nameEnd = definitions.indexOf(0, end + FEATURE_OFFSET);
        assert.ok(nameEnd > end + FEATURE_OFFSET, 'Invalid Kuromoji character class name');
        end = nameEnd + 1;
        classes += 1;
    }
    assert.ok(classes > 0 && classes <= 32 && tables.unk_char.every(id => id < classes),
        'Invalid Kuromoji character category table');
    const compatible = tables.unk_compat;
    for (let offset = 0; offset < compatible.length; offset += 4) {
        assert.ok(compatible.readUInt32LE(offset) < 2 ** classes, 'Invalid Kuromoji compatible character class');
    }
    tables.unk_invoke = trimZeroPadding(definitions, end, 'unk_invoke');
}

function trimTrie(tables) {
    const { base, check } = tables;
    assert.ok(base.length === check.length && check.length >= 4 && check.length % 4 === 0
        && check.readInt32LE(0) === 0, 'Invalid Kuromoji double-array trie');
    let last = check.length - 4;
    while (check.readInt32LE(last) < 0) last -= 4;
    // Match doublearray's shrink rule. A negative CHECK entry is an unused node.
    const end = Math.min(last + 8, check.length);
    tables.base = base.subarray(0, end);
    tables.check = check.subarray(0, end);
}

function retainKnownReadings(tables) {
    const features = tables.tid_pos;
    const records = Buffer.from(tables.tid);
    const offsets = new Map();
    const projectedRows = [];
    let size = 0;
    for (let id = 0; id < records.length; id += TOKEN_BYTES) {
        const offset = records.readUInt32LE(id + FEATURE_OFFSET);
        const fields = features.toString('utf8', offset, features.indexOf(0, offset)).split(',');
        // Keep the original IPADIC field indices understood by Kuromoji's formatter.
        const row = fields[READING_FIELD] === undefined ? fields[0] : fields[0] + ','.repeat(READING_FIELD) + fields[READING_FIELD];
        if (!offsets.has(row)) {
            offsets.set(row, size);
            const bytes = Buffer.from(row + '\0', 'utf8');
            projectedRows.push(bytes);
            size += bytes.length;
        }
        records.writeUInt32LE(offsets.get(row), id + FEATURE_OFFSET);
    }
    tables.tid = records;
    tables.tid_pos = Buffer.concat(projectedRows, size);
}

function compactKuromojiDictionary(sourceDirectory = KUROMOJI_DICTIONARY_DIRECTORY) {
    const compressed = new Map(KUROMOJI_DICTIONARY_FILES.map(name => [name, fs.readFileSync(path.join(sourceDirectory, name))]));
    const original = Object.fromEntries(DICTIONARY_TABLES.map(table => [table, gunzipSync(compressed.get(table + '.dat.zg'))]));
    const tables = { ...original };
    trimWordTables(tables, 'tid');
    trimWordTables(tables, 'unk');
    trimCharacterDefinitions(tables);
    trimTrie(tables);
    retainKnownReadings(tables);
    return new Map(DICTIONARY_TABLES.map(table => {
        const filename = table + '.dat.zg';
        const content = tables[table];
        const binary = content.equals(original[table]) ? compressed.get(filename) : gzipSync(content, { level: 9 });
        return [filename, binary];
    }));
}

module.exports = {
    compactKuromojiDictionary,
    KUROMOJI_DICTIONARY_DIRECTORY,
    KUROMOJI_DICTIONARY_FILES,
    KUROMOJI_PACKAGE_DIRECTORY,
};
