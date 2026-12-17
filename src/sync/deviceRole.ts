import { db as defaultDb, type DeviceRole, type DeviceSettings, type MindMapDB } from '../db/db';

export const DEVICE_SETTINGS_ID = 'local';
export const WORK_ROLE_CONFIRMATION = '仕事PC';

export interface FirstSyncScope {
  userId: string;
  projectUrl: string;
}

/** Accepts full-width Latin letters and ignores surrounding spaces. */
export function isWorkRoleConfirmation(value: string): boolean {
  return value.normalize('NFKC').trim() === WORK_ROLE_CONFIRMATION;
}

export const UNREGISTERED_DEVICE_ERROR = 'このPCの役割が登録されていません。登録するまで、クラウドの読み込みとアップロードはできません。';
export const BOOTSTRAP_ROLE_ERROR = '仕事PCとして登録された端末だけが、初回アップロードできます。未登録の端末と自宅PCからはアップロードできません。';
export const BIDIRECTIONAL_BLOCKED_ERROR = 'このPCの初回同期が完了するまで、双方向同期は始まりません。';

export type { DeviceRole, DeviceSettings };

export type AutomaticSyncDecision =
  | { action: 'block'; reason: 'unregistered' | 'needs-initial-choice' | 'needs-first-download' }
  | { action: 'bidirectional' };

/** What the signed-in sync panel may offer. Bootstrap is only `work-bootstrap`. */
export type SyncPanelAction = 'register-role' | 'checking' | 'work-bootstrap' | 'home-download-only' | 'first-download' | 'bidirectional';

function normalize(row: DeviceSettings | undefined): DeviceSettings | undefined {
  if (!row || (row.role !== 'work' && row.role !== 'home')) return undefined;
  return {
    id: row.id || DEVICE_SETTINGS_ID,
    role: row.role,
    registeredAt: typeof row.registeredAt === 'number' ? row.registeredAt : 0,
    cloudInitializedAtRegistration: typeof row.cloudInitializedAtRegistration === 'boolean' ? row.cloudInitializedAtRegistration : null,
    firstSyncCompletedAt: typeof row.firstSyncCompletedAt === 'number' ? row.firstSyncCompletedAt : null,
    firstSyncUserId: typeof row.firstSyncUserId === 'string' ? row.firstSyncUserId : null,
    firstSyncProjectUrl: typeof row.firstSyncProjectUrl === 'string' ? row.firstSyncProjectUrl : null,
  };
}

/** True only when this sign-in and this Supabase project are the ones that finished first sync. */
export function firstSyncIsComplete(settings: DeviceSettings | null | undefined, scope: FirstSyncScope | null | undefined): boolean {
  if (!settings || settings.firstSyncCompletedAt == null || !scope) return false;
  return settings.firstSyncUserId === scope.userId && settings.firstSyncProjectUrl === scope.projectUrl;
}

export async function getDeviceSettings(local: MindMapDB = defaultDb): Promise<DeviceSettings | undefined> {
  return normalize(await local.deviceSettings.get(DEVICE_SETTINGS_ID));
}

/** Saves the role only. Maps, sync metadata, and a completed first sync are left as they are. */
export async function saveDeviceRole(
  local: MindMapDB,
  role: DeviceRole,
  cloudInitializedAtRegistration: boolean | null,
  now = Date.now(),
): Promise<DeviceSettings> {
  const current = await getDeviceSettings(local);
  const next: DeviceSettings = {
    id: DEVICE_SETTINGS_ID,
    role,
    registeredAt: now,
    cloudInitializedAtRegistration,
    firstSyncCompletedAt: current?.firstSyncCompletedAt ?? null,
    firstSyncUserId: current?.firstSyncUserId ?? null,
    firstSyncProjectUrl: current?.firstSyncProjectUrl ?? null,
  };
  await local.deviceSettings.put(next);
  return next;
}

export async function markFirstSyncCompleted(local: MindMapDB, scope: FirstSyncScope, now = Date.now()): Promise<void> {
  const current = await getDeviceSettings(local);
  if (!current) throw new Error(UNREGISTERED_DEVICE_ERROR);
  if (firstSyncIsComplete(current, scope)) return;
  await local.deviceSettings.put({
    ...current,
    firstSyncCompletedAt: now,
    firstSyncUserId: scope.userId,
    firstSyncProjectUrl: scope.projectUrl,
  });
}

export function assertCanBootstrap(settings: DeviceSettings | null | undefined): void {
  if (settings?.role !== 'work') throw new Error(BOOTSTRAP_ROLE_ERROR);
}

/**
 * Automatic two-way sync runs only after this browser has a role and has finished
 * its own first sync (work-PC bootstrap, or a cloud download).
 */
export function decideAutomaticSync(
  settings: DeviceSettings | null | undefined,
  cloudInitialized: boolean,
  scope: FirstSyncScope | null = null,
): AutomaticSyncDecision {
  if (!settings) return { action: 'block', reason: 'unregistered' };
  if (!cloudInitialized) return { action: 'block', reason: 'needs-initial-choice' };
  if (!firstSyncIsComplete(settings, scope)) return { action: 'block', reason: 'needs-first-download' };
  return { action: 'bidirectional' };
}

export function automaticSyncMessage(decision: Extract<AutomaticSyncDecision, { action: 'block' }>, role: DeviceRole | null): string {
  switch (decision.reason) {
    case 'unregistered':
      return 'このPCの役割が登録されていません。登録するまでアップロードはできません。';
    case 'needs-initial-choice':
      return role === 'home'
        ? 'クラウドはまだ初期化されていません。自宅PCからはアップロードできません。仕事PCの初回アップロードが終わるまでお待ちください。'
        : '初回同期の方向を選択してください。ローカルデータは自動送信されません。';
    case 'needs-first-download':
      return 'このPCの初回同期が終わっていません。クラウドのデータを読み込むまで、自動の双方向同期は始まりません。';
  }
}

export function visibleSyncAction(
  device: DeviceSettings | null | undefined,
  initialized: boolean | null,
  scope: FirstSyncScope | null = null,
): SyncPanelAction {
  if (!device) return 'register-role';
  if (initialized == null) return 'checking';
  if (!initialized) return device.role === 'work' ? 'work-bootstrap' : 'home-download-only';
  if (!firstSyncIsComplete(device, scope)) return 'first-download';
  return 'bidirectional';
}
