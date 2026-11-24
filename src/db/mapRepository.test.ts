import { afterEach, describe, expect, it } from 'vitest';
import { MindMapDB } from './db';
import { createMapRepository } from './mapRepository';
import { addChild, createMap, setAttributes } from '../model/tree';

let db: MindMapDB;
const repo = () => createMapRepository(db);

describe('mapRepository (IndexedDB)', () => {
  afterEach(async () => {
    await db.delete();
  });

  it('creates, lists (newest first), saves, renames and removes maps', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo();
    const m1 = await r.create('one');
    await new Promise((res) => setTimeout(res, 5));
    const m2 = await r.create('two');
    expect((await r.list()).map((m) => m.title)).toEqual(['two', 'one']);

    const edited = { ...addChild(m1, m1.rootId, 'child').doc, updatedAt: Date.now() + 1000 };
    await r.save(edited);
    const loaded = await r.get(m1.id);
    expect(Object.keys(loaded!.nodes)).toHaveLength(2);
    expect((await r.list())[0].id).toBe(m1.id);

    await r.rename(m2.id, 'renamed');
    const renamed = (await r.get(m2.id))!;
    expect(renamed.title).toBe('renamed');
    expect(renamed.nodes[renamed.rootId].text).toBe('renamed');

    await r.remove(m1.id);
    expect(await r.get(m1.id)).toBeUndefined();
    expect(await r.list()).toHaveLength(1);
  });

  it('creates the next day map as a new record and keeps the source unchanged', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo();
    const src = await r.create('タスク_9月29日');
    await r.save(addChild(src, src.rootId, '外注').doc);
    const before = await db.maps.get(src.id);

    const next = (await r.createNextDay(src.id, new Date('2026-09-29T12:00:00+09:00')))!;
    expect(next.title).toBe('タスク_9月30日');
    expect(await db.maps.get(src.id)).toEqual(before);
    const stored = (await r.get(next.id))!;
    expect(stored.nodes[stored.rootId].children.map((id) => stored.nodes[id].text)).toEqual(['外注']);
    expect(await r.list()).toHaveLength(2);
    expect(next.mapDate).toBe('2026-09-30');
    expect((await r.list()).map((map) => map.mapDate)).toEqual(['2026-09-30', '2026-09-29']);
  });

  it('creates at most one daily map for a date and keeps legacy same-day maps intact', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo();
    const legacyDate = '2026-10-01';
    const firstLegacy = { ...createMap(legacyDate), createdAt: new Date(2026, 8, 1).getTime() };
    const secondLegacy = { ...createMap(legacyDate), createdAt: new Date(2026, 8, 2).getTime() };
    await db.maps.bulkAdd([firstLegacy, secondLegacy]);

    const daily = await r.createForDate(legacyDate);
    const repeated = await r.createForDate(legacyDate);
    expect(daily.id).toBe(firstLegacy.id);
    expect(repeated.id).toBe(daily.id);
    expect(await db.maps.count()).toBe(2);
    expect((await db.maps.get(secondLegacy.id))?.title).toBe(legacyDate);
  });

  it('does not duplicate or overwrite an existing target date when creating the next day', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo();
    const source = await r.createForDate('2026-09-29');
    const sourceSnapshot = structuredClone(source);
    const existingTarget = await r.createForDate('2026-09-30');
    const next = await r.createNextDay(source.id, new Date('2026-09-29T12:00:00+09:00'));
    expect(next?.id).toBe(existingTarget.id);
    expect(await db.maps.count()).toBe(2);
    expect(await db.maps.get(source.id)).toEqual(sourceSnapshot);
  });

  it.each([
    ['2026-11-02', '2026-11-24T10:00:00+09:00', '2026-11-25', 'タスク_11月25日'],
    ['2026-11-24', '2026-11-24T10:00:00+09:00', '2026-11-25', 'タスク_11月25日'],
    ['2026-11-25', '2026-11-25T10:00:00+09:00', '2026-11-26', 'タスク_11月26日'],
    ['2026-11-30', '2026-11-30T10:00:00+09:00', '2026-12-01', 'タスク_12月1日'],
    ['2026-12-31', '2026-12-31T10:00:00+09:00', '2027-01-01', 'タスク_1月1日'],
    // JST day boundaries: 00:30 JST is still the previous day in UTC, 23:59 JST is the same day.
    ['2026-11-02', '2026-11-23T15:30:00Z', '2026-11-25', 'タスク_11月25日'],
    ['2026-11-02', '2026-11-24T14:59:59Z', '2026-11-25', 'タスク_11月25日'],
    ['2026-11-02', '2026-11-24T15:00:00Z', '2026-11-26', 'タスク_11月26日'],
  ])('creates the next day from the current JST date, not the source date (source %s, now %s)', async (sourceDate, now, targetDate, title) => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo();
    const source = await r.createForDate(sourceDate);
    const withTask = addChild(source, source.rootId, '継続タスク').doc;
    await r.save(withTask);
    const sourceSnapshot = await db.maps.get(source.id);
    const next = (await r.createNextDay(source.id, new Date(now)))!;
    expect(next.id).not.toBe(source.id);
    expect(next.mapDate).toBe(targetDate);
    expect(next.title).toBe(title);
    expect(next.nodes[next.rootId].text).toBe(title);
    expect(next.nodes[next.rootId].children.map((id) => next.nodes[id].text)).toEqual(['継続タスク']);
    expect(await db.maps.get(source.id)).toEqual(sourceSnapshot);
  });

  it('keeps the source title format while using the current JST date', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo();
    const source = await r.create('2026/11/02 作業');
    const next = (await r.createNextDay(source.id, new Date('2026-11-24T09:00:00+09:00')))!;
    expect(next.title).toBe('2026/11/25 作業');
    expect(next.mapDate).toBe('2026-11-25');
  });

  it('saves daily report text outside map editing and preserves it during regular autosaves', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo(); const map = await r.createForDate('2026-10-02');
    await r.saveDailyReport(map.id, '編集した日報');
    expect((await r.get(map.id))?.dailyReport).toBe('編集した日報');
    await r.save({ ...map, title: 'Renamed in editor' });
    const loaded = await r.get(map.id);
    expect(loaded?.dailyReport).toBe('編集した日報');
    expect(loaded?.mapDate).toBe('2026-10-02');
  });

  it('persists image blobs and clones them into the next map', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo(); const map = await r.create('Images');
    const added = addChild(map, map.rootId, 'Photo');
    const assetId = await r.addImage(map.id, new Blob(['pixels'], { type: 'image/png' }));
    added.doc.nodes[added.id].images = [assetId]; await r.save(added.doc);
    expect(await (await r.getImage(assetId))!.text()).toBe('pixels');
    const next = await r.createNextDay(map.id);
    const copiedId = next!.nodes[next!.rootId].children[0];
    const copiedAssetId = next!.nodes[copiedId].images![0];
    expect(copiedAssetId).not.toBe(assetId);
    expect(await (await r.getImage(copiedAssetId))!.text()).toBe('pixels');
    await r.remove(map.id);
    expect(await r.getImage(assetId)).toBeUndefined();
    expect(await r.getImage(copiedAssetId)).toBeDefined();
  });

  it('persists optional node background colors without a database schema migration', async () => {
    db = new MindMapDB(`test-${Math.random()}`);
    const r = repo(); const map = await r.create('Highlights');
    const topic = addChild(map, map.rootId, 'Important');
    const highlighted = setAttributes(topic.doc, topic.id, { backgroundColor: 'purple' });
    await r.save(highlighted);
    expect((await r.get(map.id))!.nodes[topic.id].backgroundColor).toBe('purple');
  });
});
