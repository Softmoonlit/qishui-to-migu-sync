const PAIRED_BRACKETS_RE = /\([^()]*\)|（[^（）]*）|\[[^[\]]*\]|【[^【】]*】/g;
const TRAILING_HYPHEN_RE = /^(.*?)\s*[-—]\s*([^-—]+)$/;
const VERSION_SUFFIX_ENGLISH_RE =
  /(?<![a-z])(?:dj|remix|live|cover|edit|mix|version|commentary)(?![a-z])/i;
const VERSION_SUFFIX_CHINESE_RE = /伴奏|翻唱/;
const ARTIST_SPLIT_RE = /[&/、]/;
const PLAY_NUM_RE = /^(\d+(?:\.\d+)?)(亿|万)?$/;
const UNKNOWN_ARTIST = '未知艺人';

function stripPairedBrackets(input: string): string {
  let current = input;
  while (true) {
    const next = current.replace(PAIRED_BRACKETS_RE, '');
    if (next === current) {
      return current;
    }
    current = next;
  }
}

function isVersionModifierSuffix(suffix: string): boolean {
  return VERSION_SUFFIX_ENGLISH_RE.test(suffix) || VERSION_SUFFIX_CHINESE_RE.test(suffix);
}

export function extractCoreTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length === 0) {
    return '';
  }

  const withoutBrackets = stripPairedBrackets(trimmed).replace(/\s+/g, ' ').trim();
  const afterBrackets = withoutBrackets.length > 0 ? withoutBrackets : trimmed;

  const hyphenMatch = TRAILING_HYPHEN_RE.exec(afterBrackets);
  if (!hyphenMatch) {
    return afterBrackets;
  }

  const prefix = hyphenMatch[1]?.trim() ?? '';
  const suffix = hyphenMatch[2]?.trim() ?? '';

  if (prefix.length > 0 && isVersionModifierSuffix(suffix)) {
    return prefix;
  }

  return afterBrackets;
}

export function normalizeArtists(artists: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const entry of artists) {
    const parts = entry.split(ARTIST_SPLIT_RE);
    for (const part of parts) {
      const trimmedPart = part.trim();
      if (trimmedPart.length === 0) {
        continue;
      }

      const withoutBrackets = stripPairedBrackets(trimmedPart).trim();
      const base = withoutBrackets.length > 0 ? withoutBrackets : trimmedPart;
      const key = base.toLowerCase().replace(/\s+/g, '');

      if (key.length === 0 || key === UNKNOWN_ARTIST || seen.has(key)) {
        continue;
      }

      seen.add(key);
      normalized.push(key);
    }
  }

  return normalized;
}

export function parsePlayNumDesc(desc: string | undefined | null): number | null {
  if (typeof desc !== 'string') {
    return null;
  }

  const cleaned = desc.replace(/[\s,]/g, '');
  if (cleaned.length === 0) {
    return null;
  }

  const match = PLAY_NUM_RE.exec(cleaned);
  if (!match || match[1] === undefined) {
    return null;
  }

  const base = Number.parseFloat(match[1]);
  if (!Number.isFinite(base)) {
    return null;
  }

  const unit = match[2];
  if (unit === '亿') {
    return base * 1e8;
  }
  if (unit === '万') {
    return base * 1e4;
  }
  return base;
}
