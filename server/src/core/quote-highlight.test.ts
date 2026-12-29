import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { highlightRange } from './quote-highlight.ts';

function marked(claim: string, quote: string): string | null {
  const r = highlightRange(claim, quote);
  return r === null ? null : quote.slice(r.start, r.end);
}

describe('highlightRange', () => {
  test('marks a number that is in both the claim and the quote', () => {
    assert.equal(marked('The backlog is now 905 applications', 'Open applications stood at 905 at year-end 2025.'), '905');
  });

  test('no shared number, no highlight', () => {
    assert.equal(marked('Crime is down every year', 'Reported offences rose 2.1% in 2023.'), null);
    assert.equal(marked('Fares are up 50 percent', 'The fare rises from $1.50 to $2.00.'), null);
  });

  test('thousands separators are normalised before matching', () => {
    assert.equal(marked('The backlog was 1840', 'It stood at 1,840 three years earlier.'), '1,840');
    assert.equal(marked('The backlog was 1,840', 'It stood at 1840.'), '1840');
    assert.equal(marked('It was 1 840', 'It was 1,840.'), '1,840');
  });

  test('the match is exact: 1.5 is not 1.50, and 905 is not inside 9051', () => {
    assert.equal(marked('Fares were $1.5', 'The fare was $1.50.'), null);
    assert.equal(marked('905 people', 'There were 9051 people.'), null);
  });

  test('widens to a currency sign, a percent sign and a scale word', () => {
    assert.equal(marked('rent is $1,935', 'Median asking rent rose from $1,640 to $1,935.'), '$1,935');
    assert.equal(marked('up 2.1 percent', 'offences rose 2.1% in 2023'), '2.1%');
    assert.equal(marked('a $3.1 million cost', 'administrative costs were $3.1 million.'), '$3.1 million');
    assert.equal(marked('$7.8M', 'The subsidy rose to $7.8M over five years.'), '$7.8M');
  });

  test('does not swallow a following word that merely starts with a scale letter', () => {
    assert.equal(marked('3 men', 'About 3 men were there.'), '3');
  });

  test('prefers a figure to a bare year, then the longer figure, then the earlier one', () => {
    assert.equal(marked('In 2025 it was 905', 'In 2025, applications stood at 905.'), '905');
    assert.equal(marked('In 2025 it was 905', 'Back in 2025.'), '2025');
    assert.equal(marked('12 of 4500', 'It was 12 of 4500.'), '4500');
    assert.equal(marked('7 and 8', 'Only 8 or 7.'), '8');
  });

  test('a digit run glued to a letter is a name, not a figure', () => {
    assert.equal(marked('the B52 programme', 'The B52 was retired.'), null);
  });

  test('empty inputs are safe', () => {
    assert.equal(highlightRange('', 'x 5'), null);
    assert.equal(highlightRange('5', ''), null);
  });

  test('offsets index the quote as sent, including after non-ASCII text', () => {
    const quote = 'Der Preis stieg auf “1,840”.';
    const r = highlightRange('1840', quote)!;
    assert.equal(quote.slice(r.start, r.end), '1,840');
  });
});
