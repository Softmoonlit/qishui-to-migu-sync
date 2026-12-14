import { describe, expect, it, vi } from 'vitest';
import type { CanListenItem, MiguSearchSong } from '../../src/domain/types.js';
import { CatalogMatcher, type CatalogSearchClient } from '../../src/matching/matcher.js';

function song(
  id: string,
  songName: string,
  singers: string[],
  playNumDesc?: string,
): MiguSearchSong {
  return {
    contentId: id,
    songName,
    singerList: singers.map((name) => ({ name })),
    playNumDesc,
  };
}

function makeClient(
  songs: MiguSearchSong[],
  canListenItems?: CanListenItem[],
): {
  client: CatalogSearchClient;
  searchSong: ReturnType<typeof vi.fn>;
  checkCanListen: ReturnType<typeof vi.fn>;
} {
  const searchSong = vi.fn().mockResolvedValue(songs);
  const checkCanListen = vi.fn().mockImplementation(async (idsCsv: string) => {
    if (canListenItems !== undefined) {
      return canListenItems;
    }
    return idsCsv
      .split(',')
      .filter(Boolean)
      .map((contentId) => ({ contentId, canListen: true, limitLength: false }));
  });
  return {
    client: { searchSong, checkCanListen },
    searchSong,
    checkCanListen,
  };
}

const ID_1 = '600547019230000001';
const ID_2 = '600547019230000002';
const ID_3 = '600547019230000003';
const ID_4 = '600547019230000004';

describe('CatalogMatcher', () => {
  it('calls searchSong(coreTitle, 1) once and returns empty_search when no candidates exist', async () => {
    const { client, searchSong, checkCanListen } = makeClient([]);
    const matcher = new CatalogMatcher(client);

    const result = await matcher.matchTrack({
      title: '不存在的歌（Live）',
      artists: ['某歌手'],
    });

    expect(searchSong).toHaveBeenCalledTimes(1);
    expect(searchSong).toHaveBeenCalledWith('不存在的歌', 1);
    expect(checkCanListen).not.toHaveBeenCalled();
    expect(result).toEqual({
      matched: false,
      coreTitle: '不存在的歌',
      reason: 'empty_search',
    });
  });

  it('stage A filters invalid contentIds and accompaniment/ringtone keywords, returning filtered_accompaniment when none remain', async () => {
    const { client, checkCanListen } = makeClient([
      song('', '晴天', ['周杰伦'], '1.0亿'),
      song('1234567890', '晴天', ['周杰伦'], '1.0亿'),
      song('60054701923 000001', '晴天', ['周杰伦'], '1.0亿'),
      song(ID_1, '晴天（伴奏）', ['周杰伦'], '1.0亿'),
      song(ID_2, '晴天 消音版', ['周杰伦'], '1.0亿'),
      song(ID_3, '晴天（铃声）', ['周杰伦'], '1.0亿'),
      song(ID_4, '晴天 彩铃', ['周杰伦'], '1.0亿'),
      song('600547019230000005', '晴天（纯音乐版）', ['周杰伦'], '1.0亿'),
    ]);
    const matcher = new CatalogMatcher(client);

    const result = await matcher.matchTrack({ title: '晴天', artists: ['周杰伦'] });

    expect(checkCanListen).not.toHaveBeenCalled();
    expect(result).toEqual({
      matched: false,
      coreTitle: '晴天',
      reason: 'filtered_accompaniment',
    });
  });

  it('stage B deduplicates contentIds in one checkCanListen call, drops grey/missing entries, and keeps VIP entries', async () => {
    const { client, checkCanListen } = makeClient(
      [
        song(ID_1, '某VIP热歌', ['某歌手'], '2.0万'),
        song(ID_1, '某VIP热歌', ['某歌手'], '2.0万'),
        song(ID_2, '某VIP热歌', ['某歌手'], '9.0亿'),
        song(ID_3, '某VIP热歌', ['某歌手'], '8.0亿'),
      ],
      [
        { contentId: ID_1, canListen: false, limitLength: true }, // VIP -> keep
        { contentId: ID_2, canListen: false, limitLength: false }, // grey -> drop
        // ID_3 omitted by upstream -> conservatively drop
      ],
    );
    const matcher = new CatalogMatcher(client);

    const result = await matcher.matchTrack({ title: '某VIP热歌', artists: ['某歌手'] });

    expect(checkCanListen).toHaveBeenCalledTimes(1);
    expect(checkCanListen).toHaveBeenCalledWith(`${ID_1},${ID_2},${ID_3}`);
    expect(result).toEqual({
      matched: true,
      coreTitle: '某VIP热歌',
      contentId: ID_1,
      songName: '某VIP热歌',
      singers: ['某歌手'],
      playNumDesc: '2.0万',
    });
  });

  it('returns no_copyright when all stage A survivors are grey or omitted by checkCanListen', async () => {
    const { client } = makeClient(
      [
        song(ID_1, '某灰歌', ['某歌手'], '5.0亿'),
        song(ID_2, '某灰歌', ['某歌手'], '1.0亿'),
      ],
      [{ contentId: ID_1, canListen: false, limitLength: false }],
    );
    const matcher = new CatalogMatcher(client);

    const result = await matcher.matchTrack({ title: '某灰歌', artists: ['某歌手'] });

    expect(result).toEqual({
      matched: false,
      coreTitle: '某灰歌',
      reason: 'no_copyright',
    });
  });

  it('prevents high-play-count unrelated tracks from hijacking an exact-title match', async () => {
    const { client } = makeClient([
      song(ID_1, '完全不同的爆款热歌', ['顶流歌手'], '9.9亿'),
      song(ID_2, '小众原曲', ['独立音乐人'], '1200'),
    ]);
    const matcher = new CatalogMatcher(client);

    const result = await matcher.matchTrack({ title: '小众原曲', artists: ['独立音乐人'] });

    expect(result).toMatchObject({
      matched: true,
      contentId: ID_2,
      songName: '小众原曲',
    });
  });

  it('falls back to the first stage-B survivor in original search order when exactPool is empty (no play-count hijack)', async () => {
    const { client } = makeClient([
      song(ID_1, '相关歌曲一（伴奏）', ['某歌手'], '100'),
      song(ID_2, '相关歌曲二', ['某歌手'], '500'),
      song(ID_3, '超级热门关联曲', ['顶流'], '8.0亿'),
    ]);
    const matcher = new CatalogMatcher(client);

    const result = await matcher.matchTrack({ title: '找不到同名', artists: ['顶流'] });

    expect(result).toMatchObject({
      matched: true,
      contentId: ID_2,
      songName: '相关歌曲二',
    });
  });

  it('applies 3-tier ranking inside exactPool: artist match -> original over derivative -> highest playNumDesc -> searchIndex', async () => {
    // Tier 1: artist match beats higher play count of another artist
    const t1 = makeClient([
      song(ID_1, '春庭雪', ['翻唱网红'], '9.0亿'),
      song(ID_2, '春庭雪（DJ阿卓版）', ['等什么君'], '5.0亿'),
      song(ID_3, '春庭雪', ['等什么君'], '1.2亿'),
    ]);
    const r1 = await new CatalogMatcher(t1.client).matchTrack({
      title: '春庭雪（DJ阿卓版）',
      artists: ['等什么君'],
    });
    expect(r1).toMatchObject({
      matched: true,
      coreTitle: '春庭雪',
      contentId: ID_3,
      songName: '春庭雪',
    });

    // Tier 2: when all candidates in working pool are derivatives, keep all and pick highest playNumDesc
    const t2 = makeClient([
      song(ID_1, '夜曲（Live）', ['周杰伦'], '1.0万'),
      song(ID_2, '夜曲（DJ版）', ['周杰伦'], '5.0万'),
    ]);
    const r2 = await new CatalogMatcher(t2.client).matchTrack({
      title: '夜曲',
      artists: ['周杰伦'],
    });
    expect(r2).toMatchObject({ matched: true, contentId: ID_2 });

    // Tier 3: valid playNum (including 0) beats null; tie breaks by original searchIndex
    const t3 = makeClient([
      song(ID_1, '风起时', ['歌手A'], undefined),
      song(ID_2, '风起时', ['歌手A'], '0'),
    ]);
    const r3 = await new CatalogMatcher(t3.client).matchTrack({
      title: '风起时',
      artists: ['歌手A'],
    });
    expect(r3).toMatchObject({ matched: true, contentId: ID_2 });

    const t4 = makeClient([
      song(ID_1, '无播放量之歌', ['歌手A'], undefined),
      song(ID_2, '无播放量之歌', ['歌手A'], 'bad'),
    ]);
    const r4 = await new CatalogMatcher(t4.client).matchTrack({
      title: '无播放量之歌',
      artists: ['歌手A'],
    });
    expect(r4).toMatchObject({ matched: true, contentId: ID_1 });
  });

  describe('Spec section 4.5 canonical boundary cases', () => {
    it('Anaconda - Dj Lil Taj Remix -> strips suffix and matches original Anaconda', async () => {
      const { client, searchSong } = makeClient([
        song(ID_1, 'Anaconda (Remix)', ['Nicki Minaj'], '2.0亿'),
        song(ID_2, 'Anaconda', ['Nicki Minaj'], '1.5亿'),
      ]);
      const result = await new CatalogMatcher(client).matchTrack({
        title: 'Anaconda - Dj Lil Taj Remix',
        artists: ['Nicki Minaj'],
      });

      expect(searchSong).toHaveBeenCalledWith('Anaconda', 1);
      expect(result).toMatchObject({
        matched: true,
        coreTitle: 'Anaconda',
        contentId: ID_2,
      });
    });

    it('稻香（伴奏）-> does not skip source accompaniment, filters migu accompaniment, picks original', async () => {
      const { client, searchSong } = makeClient([
        song(ID_1, '稻香（伴奏）', ['周杰伦'], '3.0亿'),
        song(ID_2, '稻香', ['周杰伦'], '2.5亿'),
      ]);
      const result = await new CatalogMatcher(client).matchTrack({
        title: '稻香（伴奏）',
        artists: ['周杰伦'],
      });

      expect(searchSong).toHaveBeenCalledWith('稻香', 1);
      expect(result).toMatchObject({
        matched: true,
        coreTitle: '稻香',
        contentId: ID_2,
      });
    });

    it('某歌 + 烟(许佳豪) -> normalizes artist to 烟 and matches 烟 or 烟（许佳豪）', async () => {
      const { client } = makeClient([
        song(ID_1, '某歌', ['其他歌手'], '9.0亿'),
        song(ID_2, '某歌', ['烟（许佳豪）'], '1.0万'),
      ]);
      const result = await new CatalogMatcher(client).matchTrack({
        title: '某歌',
        artists: ['烟(许佳豪)'],
      });

      expect(result).toMatchObject({
        matched: true,
        coreTitle: '某歌',
        contentId: ID_2,
      });
    });

    it('热歌名 + 未知艺人 -> skips artist tier, prefers original over derivative, then highest playNumDesc', async () => {
      const { client } = makeClient([
        song(ID_1, '热歌名（DJ版）', ['DJ大咖'], '8.0亿'),
        song(ID_2, '热歌名', ['歌手A'], '1.2万'),
        song(ID_3, '热歌名', ['歌手B'], '5.0万'),
      ]);
      const result = await new CatalogMatcher(client).matchTrack({
        title: '热歌名',
        artists: ['未知艺人'],
      });

      expect(result).toMatchObject({
        matched: true,
        coreTitle: '热歌名',
        contentId: ID_3,
      });
    });

    it('(Secret) + [] -> preserves bracketed title on fallback and matches', async () => {
      const { client, searchSong } = makeClient([
        song(ID_1, '(Secret)', ['Artist X'], '3000'),
      ]);
      const result = await new CatalogMatcher(client).matchTrack({
        title: '(Secret)',
        artists: [],
      });

      expect(searchSong).toHaveBeenCalledWith('(Secret)', 1);
      expect(result).toMatchObject({
        matched: true,
        coreTitle: '(Secret)',
        contentId: ID_1,
      });
    });

    it('preserves non-version hyphen title like A - B when searching and matching', async () => {
      const { client, searchSong } = makeClient([
        song(ID_1, 'A - B', ['Singer'], '4000'),
      ]);
      const result = await new CatalogMatcher(client).matchTrack({
        title: 'A - B',
        artists: ['Singer'],
      });

      expect(searchSong).toHaveBeenCalledWith('A - B', 1);
      expect(result).toMatchObject({
        matched: true,
        coreTitle: 'A - B',
        contentId: ID_1,
      });
    });
  });
});
