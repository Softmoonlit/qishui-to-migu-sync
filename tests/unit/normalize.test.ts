import { describe, expect, it } from 'vitest';
import {
  extractCoreTitle,
  normalizeArtists,
  parsePlayNumDesc,
} from '../../src/matching/normalize.js';

describe('extractCoreTitle', () => {
  it('trims surrounding whitespace and strips all four paired bracket types', () => {
    expect(extractCoreTitle('  春庭雪（DJ阿卓版）  ')).toBe('春庭雪');
    expect(extractCoreTitle('晴天 (Live)')).toBe('晴天');
    expect(extractCoreTitle('稻香[伴奏]')).toBe('稻香');
    expect(extractCoreTitle('孤勇者【《英雄联盟：双城之战》中文主题曲】')).toBe('孤勇者');
    expect(extractCoreTitle('  夜曲 (Live) [高清] （修复版） 【官方】 ')).toBe('夜曲');
  });

  it('collapses internal redundant spaces after removing brackets', () => {
    expect(extractCoreTitle('Hello   (Official Video)   World')).toBe('Hello World');
  });

  it('falls back to trimmed original title when stripping brackets produces empty string', () => {
    expect(extractCoreTitle('(Secret)')).toBe('(Secret)');
    expect(extractCoreTitle('  （秘密）  ')).toBe('（秘密）');
    expect(extractCoreTitle('[纯括号]')).toBe('[纯括号]');
    expect(extractCoreTitle('【全角方括号】')).toBe('【全角方括号】');
  });

  it('strips trailing hyphen or em-dash version suffix only when it matches the version keyword list', () => {
    expect(extractCoreTitle('Anaconda - Dj Lil Taj Remix')).toBe('Anaconda');
    expect(extractCoreTitle('晴天 — Live版')).toBe('晴天');
    expect(extractCoreTitle('七里香 - 伴奏')).toBe('七里香');
    expect(extractCoreTitle('兰亭序 - 翻唱')).toBe('兰亭序');
    expect(extractCoreTitle('Shape of You - Cover')).toBe('Shape of You');
    expect(extractCoreTitle('Faded - Radio Edit')).toBe('Faded');
    expect(extractCoreTitle('Levels - Club Mix')).toBe('Levels');
    expect(extractCoreTitle('Believer - Acoustic Version')).toBe('Believer');
    expect(extractCoreTitle('Track One - Director Commentary')).toBe('Track One');
    expect(extractCoreTitle('A - B - Live')).toBe('A - B');
  });

  it('preserves trailing hyphen segment when suffix is not a version modifier', () => {
    expect(extractCoreTitle('A - B')).toBe('A - B');
    expect(extractCoreTitle('Part 1 - The Beginning')).toBe('Part 1 - The Beginning');
    expect(extractCoreTitle('Spider-Man')).toBe('Spider-Man');
    expect(extractCoreTitle('Song - Discover')).toBe('Song - Discover');
    expect(extractCoreTitle('Song - Alive')).toBe('Song - Alive');
    expect(extractCoreTitle('Song - Credit')).toBe('Song - Credit');
  });

  it('falls back to post-bracket title when stripping version suffix produces empty string', () => {
    expect(extractCoreTitle('- Remix')).toBe('- Remix');
    expect(extractCoreTitle('  — Live  ')).toBe('— Live');
  });

  it('does not block short titles or skip accompaniment/commentary tracks', () => {
    expect(extractCoreTitle('爱')).toBe('爱');
    expect(extractCoreTitle('稻香（伴奏）')).toBe('稻香');
    expect(extractCoreTitle('夜的第七章（纯音乐）')).toBe('夜的第七章');
  });
});

describe('normalizeArtists', () => {
  it('splits artists by &, /, and 、 into a flat deduplicated lowercase array without whitespace', () => {
    expect(normalizeArtists(['周杰伦 / 费玉清', 'A & B', '张三、李四'])).toEqual([
      '周杰伦',
      '费玉清',
      'a',
      'b',
      '张三',
      '李四',
    ]);
  });

  it('strips paired brackets from artist names and falls back when stripping empties the name', () => {
    expect(normalizeArtists(['烟(许佳豪)'])).toEqual(['烟']);
    expect(normalizeArtists(['烟（许佳豪）', 'A [Feat]', 'B【官方】'])).toEqual(['烟', 'a', 'b']);
    expect(normalizeArtists(['(DJ)'])).toEqual(['(dj)']);
  });

  it('lowercases, removes whitespace, deduplicates, and filters empty strings and 未知艺人', () => {
    expect(normalizeArtists(['Nicki Minaj', 'nickiminaj', '  ', '未知艺人'])).toEqual([
      'nickiminaj',
    ]);
    expect(normalizeArtists(['未知艺人'])).toEqual([]);
    expect(normalizeArtists([])).toEqual([]);
    expect(normalizeArtists(['  / & 、 '])).toEqual([]);
  });
});

describe('parsePlayNumDesc', () => {
  it('parses 亿, 万, plain integers, decimals, and comma-separated numbers', () => {
    expect(parsePlayNumDesc('5.0亿')).toBe(500_000_000);
    expect(parsePlayNumDesc('1.6万')).toBe(16_000);
    expect(parsePlayNumDesc('7367')).toBe(7367);
    expect(parsePlayNumDesc(' 1,234,567 ')).toBe(1_234_567);
    expect(parsePlayNumDesc('2.5 万')).toBe(25_000);
    expect(parsePlayNumDesc('0')).toBe(0);
  });

  it('returns null for missing, empty, or invalid formats', () => {
    expect(parsePlayNumDesc(undefined)).toBeNull();
    expect(parsePlayNumDesc(null)).toBeNull();
    expect(parsePlayNumDesc('')).toBeNull();
    expect(parsePlayNumDesc('   ')).toBeNull();
    expect(parsePlayNumDesc('10万+')).toBeNull();
    expect(parsePlayNumDesc('abc')).toBeNull();
    expect(parsePlayNumDesc('-100')).toBeNull();
  });
});
