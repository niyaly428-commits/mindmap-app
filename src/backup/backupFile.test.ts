import { afterEach, describe, expect, it } from 'vitest';
import { MindMapDB } from '../db/db';
import { addChild, createMap } from '../model/tree';
import { getDeviceSettings, markFirstSyncCompleted, saveDeviceRole } from '../sync/deviceRole';
import { exportBackup, importBackupAsCopies, parseBackupFile } from './backupFile';

const databases: MindMapDB[] = [];
function newDb() {
  const local = new MindMapDB(`backup-${crypto.randomUUID()}`);
  databases.push(local);
  return local;
}
afterEach(async () => { await Promise.all(databases.splice(0).map((database) => database.delete())); });

describe('backup export and import', () => {
  it('round-trips every map and image as new copies and never overwrites existing data', async () => {
    const source = newDb();
    let doc = createMap('往復');
    const child = addChild(doc, doc.rootId, '子タスク');
    doc = {
      ...child.doc,
      nodes: {
        ...child.doc.nodes,
        [child.id]: { ...child.doc.nodes[child.id], images: ['img-1'], note: 'メモ' },
      },
    };
    const bytes = new Uint8Array([0, 255, 10, 128]);
    await source.maps.add(doc);
    await source.assets.add({ id: 'img-1', mapId: doc.id, blob: new Blob([bytes], { type: 'image/png' }), type: 'image/png', createdAt: 3 });
    await source.assets.add({ id: 'orphan', mapId: 'missing-map', blob: new Blob(['nope']), type: 'image/png', createdAt: 4 });
    await source.syncBackups.add({ id: 'backup-1', createdAt: 1, mapId: doc.id, reason: 'sync-conflict', docs: [createMap('Only in recovery')], assets: [] });
    await saveDeviceRole(source, 'work', true, 7);

    const file = await exportBackup(source, new Date('2026-12-17T00:00:00.000Z'));
    expect(file).toMatchObject({ formatVersion: 1, app: 'mindmap-app', exportedAt: '2026-12-17T00:00:00.000Z' });
    expect(file.maps.map((map) => map.title)).toEqual(['往復']);
    expect(file.assets.map((asset) => asset.id)).toEqual(['img-1']);
    expect(file.assets[0].dataBase64.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(file);
    expect(serialized).not.toContain('Only in recovery');
    expect(serialized).not.toContain('deviceSettings');
    expect(serialized).not.toContain('"role"');

    const target = newDb();
    const keep = createMap('残す');
    await target.maps.add(keep);
    await target.syncMeta.put({ mapId: keep.id, syncedAt: 9 });
    await saveDeviceRole(target, 'home', true, 8);
    await markFirstSyncCompleted(target, 9);

    const imported = await importBackupAsCopies(file, target);
    expect(imported.addedCount).toBe(1);
    expect(imported.addedMapIds[0]).not.toBe(doc.id);
    const copy = (await target.maps.get(imported.addedMapIds[0]))!;
    expect(copy.title).toBe('往復');
    expect(copy.nodes[child.id].text).toBe('子タスク');
    expect(copy.nodes[child.id].note).toBe('メモ');
    expect(copy.nodes[copy.rootId].children).toEqual([child.id]);
    const imageId = copy.nodes[child.id].images?.[0];
    expect(imageId).toBeTruthy();
    expect(imageId).not.toBe('img-1');
    const stored = (await target.assets.get(imageId!))!;
    expect([...new Uint8Array(await stored.blob.arrayBuffer())]).toEqual([0, 255, 10, 128]);
    expect(stored.mapId).toBe(copy.id);
    expect((await target.maps.get(keep.id))?.title).toBe('残す');
    expect((await target.syncMeta.get(keep.id))?.syncedAt).toBe(9);
    expect(await getDeviceSettings(target)).toMatchObject({ role: 'home', firstSyncCompletedAt: 9 });

    await importBackupAsCopies(file, target);
    expect(await target.maps.count()).toBe(3);
    expect((await target.maps.get(keep.id))?.title).toBe('残す');
    expect(await target.maps.get(doc.id)).toBeUndefined();
    expect((await source.maps.get(doc.id))?.title).toBe('往復');
  });

  it('rejects a broken file or a newer format and leaves the database unchanged', async () => {
    const local = newDb();
    const keep = createMap('残す');
    await local.maps.add(keep);
    const before = await local.maps.toArray();

    expect(() => parseBackupFile('{')).toThrow(/JSON形式のバックアップ/);
    expect(() => parseBackupFile(null)).toThrow(/形式が正しくありません/);
    expect(() => parseBackupFile({ hello: 'no version' })).toThrow(/バージョンがありません/);
    expect(() => parseBackupFile({ formatVersion: 2, maps: [], assets: [] })).toThrow(/新しいバージョン（2）/);
    expect(() => parseBackupFile({ formatVersion: 0, maps: [], assets: [] })).toThrow(/対応していません/);
    expect(() => parseBackupFile({
      formatVersion: 1,
      maps: [{ id: 'a', schemaVersion: 2, title: '新しい', rootId: 'r', nodes: {}, createdAt: 1, updatedAt: 1 }],
      assets: [],
    })).toThrow(/マップの形式が新しいバージョン（2）/);
    expect(() => parseBackupFile({ formatVersion: 1, maps: [null], assets: [] })).toThrow(/形式が正しくありません/);

    const file = await exportBackup(local);
    expect(() => parseBackupFile({ ...file, assets: [] , maps: file.maps.map((map) => ({ ...map, nodes: { ...map.nodes, [map.rootId]: { ...map.nodes[map.rootId], images: ['missing'] } } })) })).toThrow(/画像が不足/);

    await expect(importBackupAsCopies('{', local)).rejects.toThrow(/JSON形式のバックアップ/);
    await expect(importBackupAsCopies({ formatVersion: 9, maps: [], assets: [] }, local)).rejects.toThrow(/新しいバージョン（9）/);
    await expect(importBackupAsCopies(file, local, () => keep.id)).rejects.toThrow(/変更していません/);
    expect(await local.maps.toArray()).toEqual(before);
  });

  it('stops an export when a referenced image is missing', async () => {
    const local = newDb();
    const map = createMap('画像なし');
    await local.maps.add({ ...map, nodes: { ...map.nodes, [map.rootId]: { ...map.nodes[map.rootId], images: ['gone'] } } });
    await expect(exportBackup(local)).rejects.toThrow(/画像データが見つからない/);
  });
});
