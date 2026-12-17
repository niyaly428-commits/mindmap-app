import { beforeEach, describe, expect, it, vi } from 'vitest';

const remote = vi.hoisted(() => ({
  isInitialized: vi.fn(),
  listMaps: vi.fn(),
  bootstrap: vi.fn(),
  saveMaps: vi.fn(),
  uploadAsset: vi.fn(),
  downloadAsset: vi.fn(),
  deleteAssets: vi.fn(),
}));
const engine = vi.hoisted(() => ({
  uploadLocalAsMaster: vi.fn(),
  downloadCloudAsMaster: vi.fn(),
  syncBidirectional: vi.fn(),
}));

vi.mock('./supabase', () => ({
  cloudSyncConfigured: true,
  supabase: { auth: {} },
  supabaseProjectUrl: 'https://project.supabase.co',
}));
vi.mock('./supabaseRemote', () => ({ supabaseRemote: remote }));
vi.mock('./syncEngine', () => engine);

import type { Session } from '@supabase/supabase-js';
import { db } from '../db/db';
import { createMap } from '../model/tree';
import { markFirstSyncCompleted, saveDeviceRole } from './deviceRole';
import { supabaseProjectUrl } from './supabase';
import { useCloudSyncStore } from './syncStore';

const session = { user: { id: 'user-1', email: 'owner@example.com' } } as Session;

describe('sync store safety gates', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    if (!globalThis.navigator) Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true });
    engine.uploadLocalAsMaster.mockResolvedValue(undefined);
    engine.downloadCloudAsMaster.mockResolvedValue(undefined);
    engine.syncBidirectional.mockResolvedValue(0);
    remote.isInitialized.mockResolvedValue(true);
    await db.maps.clear();
    await db.deviceSettings.clear();
    useCloudSyncStore.setState({ session, status: 'signed-out', initialized: null, device: null, deviceLoaded: false, message: '' });
  });

  it('does not bootstrap from an unregistered device or a home PC, and does from a work PC', async () => {
    await expect(useCloudSyncStore.getState().uploadMaster()).rejects.toThrow(/未登録の端末/);
    expect(engine.uploadLocalAsMaster).not.toHaveBeenCalled();

    await saveDeviceRole(db, 'home', false);
    await expect(useCloudSyncStore.getState().uploadMaster()).rejects.toThrow(/自宅PCからはアップロードできません/);
    expect(engine.uploadLocalAsMaster).not.toHaveBeenCalled();

    await saveDeviceRole(db, 'work', false);
    await useCloudSyncStore.getState().uploadMaster();
    expect(engine.uploadLocalAsMaster).toHaveBeenCalledOnce();
  });

  it('does not start automatic two-way sync before a proper first sync', async () => {
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).not.toHaveBeenCalled();
    expect(engine.uploadLocalAsMaster).not.toHaveBeenCalled();
    expect(useCloudSyncStore.getState().message).toMatch(/役割が登録されていません/);

    await saveDeviceRole(db, 'home', true);
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).not.toHaveBeenCalled();
    expect(useCloudSyncStore.getState().message).toMatch(/自動の双方向同期は始まりません/);

    await saveDeviceRole(db, 'work', false);
    remote.isInitialized.mockResolvedValue(false);
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).not.toHaveBeenCalled();
    expect(engine.uploadLocalAsMaster).not.toHaveBeenCalled();
    expect(useCloudSyncStore.getState().message).toMatch(/自動送信されません/);

    remote.isInitialized.mockResolvedValue(true);
    await markFirstSyncCompleted(db, { userId: 'user-1', projectUrl: supabaseProjectUrl }, 10);
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).toHaveBeenCalledOnce();
  });

  it('lets a registered device download and refuses an unregistered one', async () => {
    await expect(useCloudSyncStore.getState().downloadMaster()).rejects.toThrow(/役割が登録されていません/);
    expect(engine.downloadCloudAsMaster).not.toHaveBeenCalled();
    await saveDeviceRole(db, 'home', true);
    await useCloudSyncStore.getState().downloadMaster();
    expect(engine.downloadCloudAsMaster).toHaveBeenCalledOnce();
  });

  it('changes the saved role without changing maps or a completed first sync', async () => {
    await db.maps.add(createMap('残す'));
    await saveDeviceRole(db, 'work', false, 1000);
    await markFirstSyncCompleted(db, { userId: 'user-1', projectUrl: supabaseProjectUrl }, 2000);
    useCloudSyncStore.setState({ initialized: true });
    await useCloudSyncStore.getState().registerRole('home');
    expect(useCloudSyncStore.getState().device).toMatchObject({
      role: 'home',
      firstSyncCompletedAt: 2000,
      cloudInitializedAtRegistration: true,
    });
    expect(await db.maps.count()).toBe(1);
    expect(engine.syncBidirectional).not.toHaveBeenCalled();
    expect(engine.uploadLocalAsMaster).not.toHaveBeenCalled();
  });

  it('requires the same user and project URL before two-way sync', async () => {
    await saveDeviceRole(db, 'home', true);
    remote.isInitialized.mockResolvedValue(true);
    await markFirstSyncCompleted(db, { userId: 'someone-else', projectUrl: supabaseProjectUrl }, 10);
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).not.toHaveBeenCalled();

    await markFirstSyncCompleted(db, { userId: 'user-1', projectUrl: 'https://other.supabase.co' }, 11);
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).not.toHaveBeenCalled();

    await markFirstSyncCompleted(db, { userId: 'user-1', projectUrl: supabaseProjectUrl }, 12);
    await useCloudSyncStore.getState().syncNow();
    expect(engine.syncBidirectional).toHaveBeenCalledOnce();
  });
});
