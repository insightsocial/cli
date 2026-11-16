import { describe, expect, it } from 'vitest';

import { normalizePath } from '../src/api.js';
import { findEndpoint, nextPageParams, normalizeParams, requiredParams, resolvePlatform, searchEndpoints, suggestPaths, validateParams } from '../src/catalogue.js';
import { PLATFORMS } from '../src/constants.js';
import { CATALOGUE } from './fixtures.js';

const get = (path: string) => findEndpoint(CATALOGUE, path)!;

describe('normalizePath', () => {
  it.each([
    ['tiktok/profile', '/v1/tiktok/profile'],
    ['/tiktok/profile/', '/v1/tiktok/profile'],
    ['/v1/tiktok/profile', '/v1/tiktok/profile'],
    ['https://api.insightsocial.app/v1/tiktok/profile?handle=x', '/v1/tiktok/profile'],
  ])('%s', (input, expected) => expect(normalizePath(input)).toBe(expected));
});

describe('findEndpoint', () => {
  it('resolves platform aliases', () => {
    expect(findEndpoint(CATALOGUE, 'yt/channel')?.path).toBe('/v1/youtube/channel');
    expect(findEndpoint(CATALOGUE, 'tt/post/comments')?.path).toBe('/v1/tiktok/post/comments');
  });
  it('returns undefined for unknown paths, with suggestions', () => {
    expect(findEndpoint(CATALOGUE, '/v1/tiktok/nope')).toBeUndefined();
    expect(suggestPaths(CATALOGUE, '/v1/tiktok/profile/video')).toContain('/v1/tiktok/profile/videos');
  });
});

describe('searchEndpoints', () => {
  it('reads a platform word as a filter', () => {
    const hits = searchEndpoints(CATALOGUE, 'tiktok followers');
    expect(hits[0]?.endpoint.path).toBe('/v1/tiktok/user/followers');
    expect(hits.every((h) => h.endpoint.platform === 'tiktok')).toBe(true);
  });
  it('maps synonyms and aliases', () => {
    expect(searchEndpoints(CATALOGUE, 'tt comment')[0]?.endpoint.path).toBe('/v1/tiktok/post/comments');
    expect(searchEndpoints(CATALOGUE, 'yt email')[0]?.endpoint.path).toBe('/v1/youtube/channel');
  });
  it('reads two-word platform names as one platform', () => {
    const shop = { ...CATALOGUE.endpoints[0]!, path: '/v1/tiktokshop/products', platform: 'tiktokshop', label: 'Products', group: 'Products', description: 'Products in a TikTok Shop.' };
    const catalogue = { ...CATALOGUE, endpoints: [...CATALOGUE.endpoints, shop] };
    const hits = searchEndpoints(catalogue, 'tiktok shop products');
    expect(hits[0]?.endpoint.path).toBe('/v1/tiktokshop/products');
    expect(hits.every((h) => h.endpoint.platform === 'tiktokshop')).toBe(true);
  });
  it('reads the names of the platforms beyond social as their ids', () => {
    expect(searchEndpoints(CATALOGUE, 'google trends interest')[0]?.endpoint.path).toBe('/v1/googletrends/interest-over-time');
    expect(searchEndpoints(CATALOGUE, 'hacker news search').every((h) => h.endpoint.platform === 'hackernews')).toBe(true);
    expect(findEndpoint(CATALOGUE, 'hn/search')?.path).toBe('/v1/hackernews/search');
  });
  it('lists a platform when there are no other words', () => {
    expect(searchEndpoints(CATALOGUE, '', { platform: 'linkedin' }).map((h) => h.endpoint.path)).toEqual(['/v1/linkedin/search/companies']);
  });
});

describe('validateParams', () => {
  it('accepts valid input', () => {
    expect(validateParams(get('/v1/youtube/channel'), { handle: 'natgeo' })).toEqual([]);
  });
  it('reports missing, unknown and out-of-enum inputs', () => {
    const problems = validateParams(get('/v1/youtube/channel'), { handel: 'x', contact_email: '2' });
    expect(problems).toEqual([
      'missing required "handle"',
      'unknown parameter "handel" (accepts: handle, contact_email)',
      '"contact_email" must be one of 1',
    ]);
  });
  it('treats a one-of group as one required input', () => {
    const followers = get('/v1/tiktok/user/followers');
    expect(validateParams(followers, {})).toEqual(['one of "handle" or "user_id" is required']);
    expect(validateParams(followers, { user_id: '1' })).toEqual([]);
    expect(requiredParams(followers)).toEqual(['handle|user_id']);
  });
  it('lets every paginated endpoint take cursor', () => {
    expect(validateParams(get('/v1/tiktok/profile/videos'), { handle: 'x', cursor: 'v2c.abc' })).toEqual([]);
    expect(validateParams(get('/v1/youtube/channel'), { handle: 'x', cursor: 'v2c.abc' })).toHaveLength(1);
  });
});

describe('dry_run and flags', () => {
  it('sends a true flag as the catalogue\'s "1" and drops a false one', () => {
    const posts = get('/v1/tiktok/profile/videos');
    expect(normalizeParams(posts, { handle: 'x', dry_run: true })).toEqual({ handle: 'x', dry_run: '1' });
    expect(normalizeParams(posts, { handle: 'x', dry_run: 'TRUE' })).toEqual({ handle: 'x', dry_run: '1' });
    expect(normalizeParams(posts, { handle: 'x', dry_run: 'false' })).toEqual({ handle: 'x' });
    expect(normalizeParams(get('/v1/youtube/channel'), { handle: 'x', contact_email: 'yes' })).toEqual({ handle: 'x', contact_email: '1' });
    expect(validateParams(posts, normalizeParams(posts, { handle: 'x', dry_run: 'true' }))).toEqual([]);
  });
  it('accepts dry_run on endpoints that do not list it, since the API answers it everywhere', () => {
    const profile = get('/v1/youtube/channel');
    expect(validateParams(profile, normalizeParams(profile, { handle: 'x', dry_run: 1 }))).toEqual([]);
    expect(validateParams(profile, { handle: 'x', dry_run: 'maybe' })).toEqual(['"dry_run" must be 1 or true']);
  });
  it('leaves other values alone', () => {
    expect(normalizeParams(get('/v1/youtube/channel'), { handle: 'true' })).toEqual({ handle: 'true' });
  });
});

describe('nextPageParams', () => {
  it('sends next_cursor back as cursor, whatever the native input is called', () => {
    const next = nextPageParams(get('/v1/tiktok/profile/videos'), { handle: 'x' }, { next_cursor: 'v2c.abc', has_more: true });
    expect(next).toEqual({ handle: 'x', cursor: 'v2c.abc' });
  });
  it('increments page when there is no cursor', () => {
    const next = nextPageParams(get('/v1/linkedin/search/companies'), { query: 'a', page: '2' }, { has_more: true });
    expect(next).toEqual({ query: 'a', page: '3' });
  });
  it('is undefined on the last page', () => {
    expect(nextPageParams(get('/v1/tiktok/profile/videos'), {}, { next_cursor: 'v2c.abc', has_more: false })).toBeUndefined();
  });
});

describe('resolvePlatform', () => {
  it.each([
    ['github', 'github'],
    ['gh', 'github'],
    ['Hacker News', 'hackernews'],
    ['hugging face', 'huggingface'],
    ['yahoo finance', 'yahoofinance'],
    ['google news', 'googlenews'],
    ['Google Trends', 'googletrends'],
    ['app store', 'appleappstore'],
    ['Apple App Store', 'appleappstore'],
    ['dev.to', 'devto'],
    ['ko-fi', 'kofi'],
    ['lnk.bio', 'lnkbio'],
    ['stan store', 'stanstore'],
    ['google', 'google'],
  ])('%s', (input, expected) => expect(resolvePlatform(input)).toBe(expected));

  it('knows the 61 public platforms and none of the hidden ones', () => {
    expect(PLATFORMS).toHaveLength(61);
    expect(new Set(PLATFORMS).size).toBe(61);
    // `web` (any URL) was withdrawn before launch.
    for (const word of ['facebook', 'instagram', 'threads', 'ig', 'insta', 'fb', 'meta', 'web']) {
      expect(resolvePlatform(word), word).toBeUndefined();
    }
  });
});
