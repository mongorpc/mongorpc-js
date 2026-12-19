import { describe, expect, it } from 'vitest';
import { fromProtoValue, toProtoValue } from '../src/collection';

describe('value conversion', () => {
    it('sends a Date as a timestamp with millisecond precision', () => {
        const d = new Date('2026-12-19T18:30:00.123Z');
        const v = toProtoValue(d);
        expect(v.valueType.case).toBe('timestampValue');
        expect(fromProtoValue(v)).toEqual(d);
    });

    it('keeps dates before 1970', () => {
        const d = new Date('1969-07-20T20:17:40.250Z');
        expect(fromProtoValue(toProtoValue(d))).toEqual(d);
    });

    it('sends a RegExp as a regex with the flags MongoDB supports', () => {
        const v = toProtoValue(/^ab+c/gi);
        expect(v.valueType.case).toBe('regexValue');
        const back = fromProtoValue(v) as RegExp;
        expect(back.source).toBe('^ab+c');
        expect(back.flags).toBe('i');
    });

    it('reads decimals and UUIDs as strings and geo points as GeoJSON', () => {
        expect(fromProtoValue({ valueType: { case: 'decimal128Value', value: { value: '1.10' } } } as any)).toBe('1.10');
        expect(fromProtoValue({ valueType: { case: 'uuidValue', value: { value: '550e8400-e29b-41d4-a716-446655440000' } } } as any))
            .toBe('550e8400-e29b-41d4-a716-446655440000');
        expect(fromProtoValue({ valueType: { case: 'geoPointValue', value: { longitude: 4.9, latitude: 52.37 } } } as any))
            .toEqual({ type: 'Point', coordinates: [4.9, 52.37] });
    });
});

describe('regex options', () => {
    it('keeps extended (x) patterns as strings', () => {
        expect(fromProtoValue({ valueType: { case: 'regexValue', value: { pattern: '^a b$', options: 'x' } } } as any)).toBe('^a b$');
    });
});
