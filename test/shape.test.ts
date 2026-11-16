import { describe, expect, it } from 'vitest';

import { itemCount } from '../src/results.js';
import { JqError, capItems, pickFields, shape, summarize } from '../src/shape.js';
import { conventionsEnvelope, postsEnvelope } from './fixtures.js';

describe('shape', () => {
  const envelope = postsEnvelope();

  it('caps items with a marker', () => {
    const out = capItems(envelope.data, 2) as { items: unknown[] };
    expect(out.items).toHaveLength(3);
    expect(out.items[2]).toEqual({ _truncated: '10 more item(s) not shown' });
  });

  it('picks dotted fields on each item', async () => {
    const out = (await shape(envelope.data, { fields: ['post.id', 'post.engagement.likes'], maxItems: 1 })) as { items: unknown[] };
    expect(out.items[0]).toEqual({ post: { id: 'p0', engagement: { likes: 0 } } });
  });

  it('explains when no field matched', async () => {
    const out = (await shape(envelope.data, { fields: ['id'] })) as { items: { _note: string }[] };
    expect(out.items[0]?._note).toContain('Top-level item keys: post');
  });

  it('runs jq and unwraps a single output', async () => {
    expect(await shape(envelope, { jq: '[.data.items[].post.engagement.likes] | add' })).toBe(660);
    expect(await shape(envelope, { jq: '.data.items[0:2][] | .post.id' })).toEqual(['p0', 'p1']);
  });

  it('raises JqError on a bad expression', async () => {
    await expect(shape(envelope, { jq: '.[' })).rejects.toBeInstanceOf(JqError);
  });

  it('summarizes with sizes and nested keys', () => {
    const out = summarize(envelope) as { data: { items: { _type: string; _item: { post: { id: string } } } } };
    expect(out.data.items._type).toBe('array[12]');
    expect(out.data.items._item.post.id).toBe('p0');
  });

  it('leaves non-record items alone', () => {
    expect(pickFields('x', ['a'])).toBe('x');
  });
});


describe('shape on a beta (conventions) response', () => {
  const envelope = conventionsEnvelope();

  it('finds the rows under their own name, and caps and picks them', async () => {
    const out = (await shape(envelope.data, { fields: ['title'], maxItems: 2 })) as { query: string; hits: unknown[] };
    expect(out.query).toBe('rust');
    expect(out.hits).toEqual([{ title: 'Story 0' }, { title: 'Story 1' }, { _truncated: '10 more item(s) not shown' }]);
    expect(itemCount(envelope)).toBe(12);
  });

  it('counts an empty page, but not the empty list beside a single object', () => {
    expect(itemCount(conventionsEnvelope({ data: { query: 'x', hits: [] }, pagination: { next_cursor: null, has_more: false } }))).toBe(0);
    const one = { data: { app_id: '1', app: { name: 'x' }, incomplete: [] } };
    expect(itemCount(one)).toBeUndefined();
    expect(capItems(one.data, 1)).toEqual(one.data);
  });

  it('leaves an object alone when two lists could be the rows', () => {
    const data = { a: [{ id: 1 }, { id: 2 }], b: [{ id: 3 }, { id: 4 }] };
    expect(capItems(data, 1)).toEqual(data);
    expect(itemCount({ data })).toBeUndefined();
  });

  it('takes the list of objects beside a list of ids', () => {
    const data = { tracks: [{ id: '1' }, { id: '2' }], not_found_ids: ['9'] };
    expect(itemCount({ data })).toBe(2);
  });
});
