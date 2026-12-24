import { afterEach, describe, expect, it, vi } from 'vitest';
import { MindMapDB } from '../db/db';
import { addChild, createMap } from '../model/tree';
import { getDeviceSettings, markFirstSyncCompleted, saveDeviceRole } from '../sync/deviceRole';
import { BACKUP_DOWNLOAD_URL_LIFETIME_MS, backupFileDate, downloadBackupFile, exportBackup, importedCopyTitle, importBackupAsCopies, parseBackupFile } from './backupFile';
import { BACKUP_PANEL_DESCRIPTION, backupExportMessage, backupImportConfirmMessage } from '../features/list/BackupControls';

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

    const exported = await exportBackup(source, new Date('2026-12-17T00:00:00.000Z'));
    const file = exported.file;
    expect(exported.missingAssetCount).toBe(0);
    expect(file).toMatchObject({ formatVersion: 1, app: 'mindmap-app', exportedAt: '2026-12-17T00:00:00.000Z' });
    expect(file.maps.map((map) => map.title)).toEqual(['往復']);
    expect(file.assets.map((asset) => asset.id)).toEqual(['img-1']);
    expect(file.assets[0].dataBase64.length).toBeGreaterThan(0);
    expect(file.syncBackups?.map((row) => row.docs.map((doc) => doc.title))).toEqual([['Only in recovery']]);
    const serialized = JSON.stringify(file);
    expect(serialized).not.toContain('deviceSettings');
    expect(serialized).not.toContain('"role"');

    const target = newDb();
    const keep = createMap('残す');
    await target.maps.add(keep);
    await target.syncMeta.put({ mapId: keep.id, syncedAt: 9 });
    await saveDeviceRole(target, 'home', true, 8);
    await markFirstSyncCompleted(target, { userId: 'owner', projectUrl: 'https://example.supabase.co' }, 9);

    const imported = await importBackupAsCopies(file, target);
    expect(imported.addedCount).toBe(1);
    expect(imported.addedMapIds[0]).not.toBe(doc.id);
    const copy = (await target.maps.get(imported.addedMapIds[0]))!;
    expect(copy.title).toBe('往復（コピー）');
    expect(copy.nodes[copy.rootId].text).toBe('往復（コピー）');
    expect(copy.pinned).toBeUndefined();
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
    expect((await target.maps.toArray()).filter((map) => map.title === '往復（コピー）')).toHaveLength(2);
    const recovery = await target.syncBackups.toArray();
    expect(recovery).toHaveLength(1);
    expect(recovery.map((row) => row.id)).not.toContain('backup-1');
    expect(recovery.flatMap((row) => row.docs.map((item) => item.title))).toEqual(['Only in recovery']);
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

    const file = (await exportBackup(local)).file;
    expect(() => parseBackupFile({ ...file, assets: [] , maps: file.maps.map((map) => ({ ...map, nodes: { ...map.nodes, [map.rootId]: { ...map.nodes[map.rootId], images: ['missing'] } } })) })).toThrow(/画像が不足/);

    await expect(importBackupAsCopies('{', local)).rejects.toThrow(/JSON形式のバックアップ/);
    await expect(importBackupAsCopies({ formatVersion: 9, maps: [], assets: [] }, local)).rejects.toThrow(/新しいバージョン（9）/);
    await expect(importBackupAsCopies(file, local, () => keep.id)).rejects.toThrow(/変更していません/);
    expect(await local.maps.toArray()).toEqual(before);
  });

  it('keeps an older file without syncBackups readable and adds an unpinned copy', async () => {
    const local = newDb();
    const existing = { ...createMap('残す'), pinned: true };
    await local.maps.add(existing);
    await local.syncBackups.add({ id: 'already', createdAt: 4, mapId: existing.id, reason: 'remote-update', docs: [createMap('既存の復旧')], assets: [] });
    const legacy = {
      formatVersion: 1,
      app: 'mindmap-app',
      exportedAt: '2026-12-01T00:00:00.000Z',
      maps: [{ ...createMap('古いファイル'), pinned: true }],
      assets: [],
    };
    const result = await importBackupAsCopies(legacy, local);
    const copy = (await local.maps.get(result.addedMapIds[0]))!;
    expect(copy.title).toBe('古いファイル（コピー）');
    expect(copy.nodes[copy.rootId].text).toBe('古いファイル（コピー）');
    expect(copy.pinned).toBeUndefined();
    expect((await local.maps.get(existing.id))?.title).toBe('残す');
    expect((await local.maps.get(existing.id))?.pinned).toBe(true);
    const recovery = await local.syncBackups.toArray();
    expect(recovery).toHaveLength(1);
    expect(recovery[0].id).toBe('already');
    expect(recovery[0].docs[0].title).toBe('既存の復旧');
  });

  it('adds recovery backups without replacing an existing row that uses the same id', async () => {
    const source = newDb();
    const doc = createMap('元');
    await source.maps.add(doc);
    const photo = new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' });
    const snap = createMap('退避');
    snap.nodes[snap.rootId] = { ...snap.nodes[snap.rootId], images: ['snap-img'] };
    await source.syncBackups.add({
      id: 'shared-id',
      createdAt: 8,
      mapId: doc.id,
      reason: 'sync-conflict',
      docs: [snap],
      assets: [{ id: 'snap-img', mapId: snap.id, blob: photo, type: 'image/png', createdAt: 8 }],
    });
    const file = (await exportBackup(source)).file;
    expect(file.formatVersion).toBe(1);
    expect(file.syncBackups?.[0].assets[0].dataBase64.length).toBeGreaterThan(0);

    const target = newDb();
    const keep = createMap('残す');
    await target.maps.add(keep);
    await target.syncBackups.add({ id: 'shared-id', createdAt: 1, mapId: keep.id, reason: 'initial-download', docs: [createMap('消さない')], assets: [] });
    await importBackupAsCopies(file, target);
    const rows = await target.syncBackups.toArray();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === 'shared-id')?.docs[0].title).toBe('消さない');
    const added = rows.find((row) => row.id !== 'shared-id')!;
    expect(added.docs[0].title).toBe('退避');
    expect(await added.assets[0].blob.text()).toBeTruthy();
    expect([...new Uint8Array(await added.assets[0].blob.arrayBuffer())]).toEqual([1, 2, 3]);
    expect((await target.maps.get(keep.id))?.title).toBe('残す');
    expect((await target.maps.toArray()).some((map) => map.title === '元（コピー）')).toBe(true);
  });

  it('exports maps even when a referenced image is missing and reports the skipped count', async () => {
    const local = newDb();
    const map = createMap('画像なし');
    await local.maps.add({ ...map, nodes: { ...map.nodes, [map.rootId]: { ...map.nodes[map.rootId], images: ['gone'] } } });
    const kept = createMap('残る画像');
    await local.maps.add({ ...kept, nodes: { ...kept.nodes, [kept.rootId]: { ...kept.nodes[kept.rootId], images: ['kept-img'] } } });
    await local.assets.add({ id: 'kept-img', mapId: kept.id, blob: new Blob([Uint8Array.from([9])], { type: 'image/png' }), type: 'image/png', createdAt: 1 });
    const snap = createMap('復旧');
    snap.nodes[snap.rootId] = { ...snap.nodes[snap.rootId], images: ['snap-gone'] };
    await local.syncBackups.add({ id: 'recovery-missing', createdAt: 2, mapId: snap.id, reason: 'sync-conflict', docs: [snap], assets: [] });

    const exported = await exportBackup(local);
    expect(exported.missingAssetCount).toBe(2);
    expect(exported.file.formatVersion).toBe(1);
    expect(exported.file.maps).toHaveLength(2);
    expect(exported.file.maps.find((item) => item.title === '画像なし')?.nodes[map.rootId].images).toBeUndefined();
    expect(exported.file.maps.find((item) => item.title === '残る画像')?.nodes[kept.rootId].images).toEqual(['kept-img']);
    expect(exported.file.assets.map((asset) => asset.id)).toEqual(['kept-img']);
    expect(exported.file.syncBackups?.[0].docs[0].nodes[snap.rootId].images).toBeUndefined();
    expect(() => parseBackupFile(exported.file)).not.toThrow();
    expect(backupExportMessage(2, exported.missingAssetCount)).toContain('書き出しは完了しましたが、一部画像（2件）が見つからず除外しました。');

    const target = newDb();
    const imported = await importBackupAsCopies(exported.file, target);
    expect(imported.addedCount).toBe(2);
    expect((await target.maps.toArray()).map((item) => item.title)).toEqual(expect.arrayContaining(['画像なし（コピー）', '残る画像（コピー）']));
  });

  it('does not add the same recovery backup twice when the same file is imported again', async () => {
    const source = newDb();
    const doc = createMap('元');
    await source.maps.add(doc);
    await source.syncBackups.add({ id: 'backup-1', createdAt: 11, mapId: doc.id, reason: 'remote-update', docs: [createMap('復旧内容')], assets: [] });
    const file = (await exportBackup(source)).file;

    const target = newDb();
    await importBackupAsCopies(file, target);
    await importBackupAsCopies(file, target);
    expect(await target.maps.count()).toBe(2);
    const recovery = await target.syncBackups.toArray();
    expect(recovery).toHaveLength(1);
    expect(recovery[0].createdAt).toBe(11);
    expect(recovery[0].reason).toBe('remote-update');
    expect(recovery[0].docs[0].title).toBe('復旧内容');
    expect(recovery[0].id).not.toBe('backup-1');
  });

  it('does not stack the copy suffix and names a blank title 無題（コピー）', async () => {
    expect(importedCopyTitle('旅行（コピー）')).toBe('旅行（コピー）');
    expect(importedCopyTitle('')).toBe('無題（コピー）');
    expect(importedCopyTitle('   ')).toBe('無題（コピー）');
    expect(importedCopyTitle('旅行')).toBe('旅行（コピー）');

    const local = newDb();
    const already = createMap('旅行（コピー）');
    const blankBase = createMap('placeholder');
    const blank = { ...blankBase, title: '  ', nodes: { ...blankBase.nodes, [blankBase.rootId]: { ...blankBase.nodes[blankBase.rootId], text: '  ' } } };
    await importBackupAsCopies({
      formatVersion: 1,
      app: 'mindmap-app',
      exportedAt: '2026-12-01T00:00:00.000Z',
      maps: [already, blank],
      assets: [],
    }, local);
    const copies = await local.maps.toArray();
    const alreadyCopy = copies.find((map) => map.title === '旅行（コピー）')!;
    const blankCopy = copies.find((map) => map.title === '無題（コピー）')!;
    expect(alreadyCopy.nodes[alreadyCopy.rootId].text).toBe('旅行（コピー）');
    expect(blankCopy.nodes[blankCopy.rootId].text).toBe('無題（コピー）');
    expect(copies.map((map) => map.title)).toEqual(expect.arrayContaining(['旅行（コピー）', '無題（コピー）']));
    expect(copies).toHaveLength(2);
  });

  it('aligns the import confirmation with the backup panel description', () => {
    const confirm = backupImportConfirmMessage('mindmap-backup.json', 3);
    for (const text of [BACKUP_PANEL_DESCRIPTION, confirm]) {
      expect(text).toContain('（コピー）');
      expect(text).toContain('ピン留め');
      expect(text).toContain('上書き');
      expect(text).toContain('復旧用バックアップ');
    }
    expect(confirm).toContain('新しいコピーとして追加');
    expect(confirm).toContain('mindmap-backup.json');
    expect(confirm).toContain('3件');
  });

  it('names the file with the local calendar date, which is the next JST day while UTC is still the previous day', () => {
    const instant = new Date('2026-12-16T15:30:00.000Z');
    expect(instant.toISOString().slice(0, 10)).toBe('2026-12-16');
    expect(backupFileDate(instant, 'Asia/Tokyo')).toBe('2026-12-17');
    const localMidnight = new Date(2026, 11, 17, 0, 30);
    expect(backupFileDate(localMidnight)).toBe('2026-12-17');
  });

  it('keeps the download URL until the browser has had time to start saving', () => {
    vi.useFakeTimers();
    const revoke = vi.fn();
    const click = vi.fn();
    let downloadName = '';
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:backup', revokeObjectURL: revoke });
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        set download(value: string) { downloadName = value; },
        get download() { return downloadName; },
        click,
        remove: () => undefined,
      }),
      body: { appendChild: () => undefined },
    });
    try {
      downloadBackupFile({
        formatVersion: 1,
        app: 'mindmap-app',
        exportedAt: '2026-12-16T15:30:00.000Z',
        maps: [],
        assets: [],
      }, new Date('2026-12-16T15:30:00.000Z'));
      expect(click).toHaveBeenCalledOnce();
      expect(downloadName).toBe(`mindmap-backup-${backupFileDate(new Date('2026-12-16T15:30:00.000Z'))}.json`);
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(BACKUP_DOWNLOAD_URL_LIFETIME_MS);
      expect(revoke).toHaveBeenCalledWith('blob:backup');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
