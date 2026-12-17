import { afterEach, describe, expect, it } from 'vitest';
import { MindMapDB } from '../db/db';
import { createMap } from '../model/tree';
import {
  automaticSyncMessage,
  decideAutomaticSync,
  getDeviceSettings,
  markFirstSyncCompleted,
  saveDeviceRole,
  visibleSyncAction,
  type DeviceSettings,
} from './deviceRole';

const databases: MindMapDB[] = [];
function newDb() {
  const local = new MindMapDB(`role-${crypto.randomUUID()}`);
  databases.push(local);
  return local;
}
afterEach(async () => { await Promise.all(databases.splice(0).map((database) => database.delete())); });

function settings(role: DeviceSettings['role'], firstSyncCompletedAt: number | null): DeviceSettings {
  return { id: 'local', role, registeredAt: 1, cloudInitializedAtRegistration: true, firstSyncCompletedAt };
}

describe('device role', () => {
  it('keeps an unregistered browser from uploading, including after its data is cleared', async () => {
    const name = `role-${crypto.randomUUID()}`;
    const local = new MindMapDB(name);
    databases.push(local);
    expect(await getDeviceSettings(local)).toBeUndefined();
    expect(decideAutomaticSync(undefined, true)).toEqual({ action: 'block', reason: 'unregistered' });
    expect(visibleSyncAction(undefined, true)).toBe('register-role');

    await saveDeviceRole(local, 'work', false, 1000);
    await markFirstSyncCompleted(local, 1500);
    await local.delete();
    const cleared = new MindMapDB(name);
    databases.push(cleared);
    expect(await getDeviceSettings(cleared)).toBeUndefined();
    expect(decideAutomaticSync(await getDeviceSettings(cleared), true).action).toBe('block');
  });

  it('stores a role without changing maps, and keeps a finished first sync when the role changes', async () => {
    const local = newDb();
    const map = createMap('残す');
    await local.maps.add(map);
    await saveDeviceRole(local, 'work', false, 1000);
    await markFirstSyncCompleted(local, 2000);
    const changed = await saveDeviceRole(local, 'home', true, 3000);
    expect(changed).toMatchObject({ role: 'home', registeredAt: 3000, cloudInitializedAtRegistration: true, firstSyncCompletedAt: 2000 });
    expect((await local.maps.get(map.id))?.title).toBe('残す');
    expect(await local.maps.count()).toBe(1);
  });

  it('blocks automatic two-way sync until this browser has finished its own first sync', () => {
    expect(decideAutomaticSync(undefined, false)).toEqual({ action: 'block', reason: 'unregistered' });
    expect(decideAutomaticSync(settings('home', null), false)).toEqual({ action: 'block', reason: 'needs-initial-choice' });
    expect(decideAutomaticSync(settings('work', null), false)).toEqual({ action: 'block', reason: 'needs-initial-choice' });
    expect(decideAutomaticSync(settings('home', null), true)).toEqual({ action: 'block', reason: 'needs-first-download' });
    expect(decideAutomaticSync(settings('work', null), true)).toEqual({ action: 'block', reason: 'needs-first-download' });
    expect(decideAutomaticSync(settings('home', 10), true)).toEqual({ action: 'bidirectional' });
    expect(decideAutomaticSync(settings('work', 10), true)).toEqual({ action: 'bidirectional' });
    expect(automaticSyncMessage({ action: 'block', reason: 'unregistered' }, null)).toMatch(/アップロードはできません/);
    expect(automaticSyncMessage({ action: 'block', reason: 'needs-initial-choice' }, 'home')).toMatch(/自宅PCからはアップロードできません/);
    expect(automaticSyncMessage({ action: 'block', reason: 'needs-first-download' }, 'work')).toMatch(/自動の双方向同期は始まりません/);
  });

  it('offers the first upload only to a registered work PC while the cloud is still empty', () => {
    expect(visibleSyncAction(null, false)).toBe('register-role');
    expect(visibleSyncAction(settings('home', null), null)).toBe('checking');
    expect(visibleSyncAction(settings('home', null), false)).toBe('home-download-only');
    expect(visibleSyncAction(settings('work', null), false)).toBe('work-bootstrap');
    expect(visibleSyncAction(settings('home', null), true)).toBe('first-download');
    expect(visibleSyncAction(settings('work', null), true)).toBe('first-download');
    expect(visibleSyncAction(settings('home', 10), true)).toBe('bidirectional');
    expect(visibleSyncAction(settings('work', 10), true)).toBe('bidirectional');
    expect(visibleSyncAction(settings('home', null), false)).not.toBe('work-bootstrap');
    expect(visibleSyncAction(null, false)).not.toBe('work-bootstrap');
  });
});
