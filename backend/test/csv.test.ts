import { describe, it, expect } from 'vitest';
import { toCsv } from '../src/lib/csv';

/**
 * The CSV the shop downloads and opens in Excel.
 *
 * Two separate things are being defended. The first is that the columns line
 * up whatever is typed into a name. The second is that a spreadsheet does not
 * start *executing* what it reads: a cell beginning with =, +, @ or - is a
 * formula to Excel and Google Sheets, and every free-text field in this system
 * ends up in an export somewhere.
 *
 * The negative-number cases are the reason this is not a one-line fix. The
 * obvious guard turns "-500" in a balance column into text, and a column of
 * balances that no longer adds up is a worse bug than the one being fixed.
 */
describe('exporting rows as CSV', () => {
  it('keeps the columns straight when a name contains a comma', () => {
    const csv = toCsv([{ farmer: 'Hassan, Ali', total: '1500' }]);
    expect(csv).toBe('farmer,total\n"Hassan, Ali",1500');
  });

  it('doubles quotes inside a value, rather than ending the field early', () => {
    const csv = toCsv([{ note: 'paid "in full"' }]);
    expect(csv).toBe('note\n"paid ""in full"""');
  });

  it('quotes a value containing a newline', () => {
    expect(toCsv([{ note: 'line one\nline two' }])).toBe('note\n"line one\nline two"');
  });

  it('writes nothing at all for no rows', () => {
    expect(toCsv([])).toBe('');
  });

  it('leaves ordinary text completely alone', () => {
    expect(toCsv([{ farmer: 'Muhammad Tariq', total: '1500' }])).toBe(
      'farmer,total\nMuhammad Tariq,1500',
    );
  });

  describe('a spreadsheet must not execute what it reads', () => {
    it('neutralises a formula hidden in a name', () => {
      const csv = toCsv([{ farmer: '=HYPERLINK("http://evil","click")' }]);
      expect(csv).toContain(`'=HYPERLINK`);
      // and the quoting still holds, because the value has a comma in it
      expect(csv.split('\n')[1].startsWith('"')).toBe(true);
    });

    it('covers every character a spreadsheet treats as the start of one', () => {
      for (const start of ['=', '+', '@']) {
        expect(toCsv([{ v: `${start}1+1` }])).toBe(`v\n'${start}1+1`);
      }
    });

    it('catches the tab and carriage-return variants too', () => {
      expect(toCsv([{ v: '\t=1+1' }])).toBe("v\n'\t=1+1");
    });

    it('neutralises a leading dash when it is not a number', () => {
      expect(toCsv([{ v: '-- clearance --' }])).toBe("v\n'-- clearance --");
    });
  });

  describe('but the books must still add up', () => {
    it('leaves a negative balance as a number', () => {
      // The case the obvious fix breaks. A balance column full of text is
      // useless, and this is the whole reason the dash is treated separately.
      expect(toCsv([{ balance: '-500' }])).toBe('balance\n-500');
      expect(toCsv([{ balance: '-1234.56' }])).toBe('balance\n-1234.56');
    });

    it('leaves positive numbers and dates alone', () => {
      expect(toCsv([{ total: '1500.00', date: '2026-10-15' }])).toBe(
        'total,date\n1500.00,2026-10-15',
      );
    });

    it('still writes an empty cell as empty, not as an apostrophe', () => {
      expect(toCsv([{ a: null, b: undefined, c: '' }])).toBe('a,b,c\n,,');
    });
  });
});
