import { afterEach, describe, expect, it } from 'vitest';
import { MindMapDB } from '../db/db';
import { createMap } from '../model/tree';
import {
  automaticSyncMessage,
  decideAutomaticSync,
  firstSyncIsComplete,
  getDeviceSettings,
  isWorkRoleConfirmation,
  markFirstSyncCompleted,
  saveDeviceRole,
  visibleSyncAction,
  type DeviceSettings,
  type FirstSyncScope,
} from './deviceRole';

const databases: MindMapDB[] = [];
function newDb() {
  const local = new MindMapDB(`role-${crypto.randomUUID()}`);
  databases.push(local);
  return local;
}
afterEach(async () => { await Promise.all(databases.splice(0).map((database) => database.delete())); });

const scope: FirstSyncScope = { userId: 'owner', projectUrl: 'https://example.supabase.co' };

function settings(role: DeviceSettings['role'], firstSyncCompletedAt: number | null, bound: FirstSyncScope | null = firstSyncCompletedAt == null ? null : scope): DeviceSettings {
  return {
    id: 'local',
    role,
    registeredAt: 1,
    cloudInitializedAtRegistration: true,
    firstSyncCompletedAt,
    firstSyncUserId: bound?.userId ?? null,
    firstSyncProjectUrl: bound?.projectUrl ?? null,
  };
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
    await markFirstSyncCompleted(local, scope, 1500);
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
    await markFirstSyncCompleted(local, scope, 2000);
    const changed = await saveDeviceRole(local, 'home', true, 3000);
    expect(changed).toMatchObject({
      role: 'home',
      registeredAt: 3000,
      cloudInitializedAtRegistration: true,
      firstSyncCompletedAt: 2000,
      firstSyncUserId: scope.userId,
      firstSyncProjectUrl: scope.projectUrl,
    });
    expect((await local.maps.get(map.id))?.title).toBe('残す');
    expect(await local.maps.count()).toBe(1);
  });

  it('blocks automatic two-way sync until this browser has finished its own first sync', () => {
    expect(decideAutomaticSync(undefined, false)).toEqual({ action: 'block', reason: 'unregistered' });
    expect(decideAutomaticSync(settings('home', null), false)).toEqual({ action: 'block', reason: 'needs-initial-choice' });
    expect(decideAutomaticSync(settings('work', null), false)).toEqual({ action: 'block', reason: 'needs-initial-choice' });
    expect(decideAutomaticSync(settings('home', null), true)).toEqual({ action: 'block', reason: 'needs-first-download' });
    expect(decideAutomaticSync(settings('work', null), true)).toEqual({ action: 'block', reason: 'needs-first-download' });
    expect(decideAutomaticSync(settings('home', 10), true, scope)).toEqual({ action: 'bidirectional' });
    expect(decideAutomaticSync(settings('work', 10), true, scope)).toEqual({ action: 'bidirectional' });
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
    expect(visibleSyncAction(settings('home', 10), true, scope)).toBe('bidirectional');
    expect(visibleSyncAction(settings('work', 10), true, scope)).toBe('bidirectional');
    expect(visibleSyncAction(settings('home', null), false)).not.toBe('work-bootstrap');
    expect(visibleSyncAction(null, false)).not.toBe('work-bootstrap');
  });

  it('treats a first sync for another user or another project as unfinished', () => {
    const finished = settings('work', 10);
    const otherUser = { userId: 'other', projectUrl: scope.projectUrl };
    const otherProject = { userId: scope.userId, projectUrl: 'https://other.supabase.co' };
    expect(firstSyncIsComplete(finished, otherUser)).toBe(false);
    expect(firstSyncIsComplete(finished, otherProject)).toBe(false);
    expect(firstSyncIsComplete(finished, scope)).toBe(true);
    expect(decideAutomaticSync(finished, true, otherUser)).toEqual({ action: 'block', reason: 'needs-first-download' });
    expect(decideAutomaticSync(finished, true, otherProject)).toEqual({ action: 'block', reason: 'needs-first-download' });
    expect(decideAutomaticSync(finished, true, scope)).toEqual({ action: 'bidirectional' });
    expect(visibleSyncAction(finished, true, otherUser)).toBe('first-download');
    expect(visibleSyncAction(finished, true, otherProject)).toBe('first-download');
    expect(visibleSyncAction(finished, true, scope)).toBe('bidirectional');
    expect(visibleSyncAction(finished, false, otherProject)).toBe('work-bootstrap');
  });

  it('stores a new account on the first-sync record when the signed-in user changes', async () => {
    const local = newDb();
    await saveDeviceRole(local, 'work', true, 1000);
    await markFirstSyncCompleted(local, scope, 2000);
    await markFirstSyncCompleted(local, { userId: 'other', projectUrl: scope.projectUrl }, 3000);
    expect(await getDeviceSettings(local)).toMatchObject({
      firstSyncCompletedAt: 3000,
      firstSyncUserId: 'other',
      firstSyncProjectUrl: scope.projectUrl,
    });
  });

  it('accepts a full-width 仕事ＰＣ and surrounding spaces as the work-PC confirmation', () => {
    expect(isWorkRoleConfirmation('仕事PC')).toBe(true);
    expect(isWorkRoleConfirmation('  仕事PC  ')).toBe(true);
    expect(isWorkRoleConfirmation('仕事ＰＣ')).toBe(true);
    expect(isWorkRoleConfirmation('　仕事ＰＣ　')).toBe(true);
    expect(isWorkRoleConfirmation('仕事pc')).toBe(false);
    expect(isWorkRoleConfirmation('自宅PC')).toBe(false);
  });
});
