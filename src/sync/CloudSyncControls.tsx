import { useEffect, useState, type FormEvent } from 'react';
import { downloadBackupFile, exportBackup } from '../backup/backupFile';
import { cloudSyncConfigured, supabaseProjectUrl } from './supabase';
import { useCloudSyncStore } from './syncStore';
import { isWorkRoleConfirmation, visibleSyncAction, type DeviceRole, type DeviceSettings, type FirstSyncScope } from './deviceRole';

export function CloudSyncControls() {
  const session = useCloudSyncStore((state) => state.session);
  const status = useCloudSyncStore((state) => state.status);
  const initialized = useCloudSyncStore((state) => state.initialized);
  const device = useCloudSyncStore((state) => state.device);
  const deviceLoaded = useCloudSyncStore((state) => state.deviceLoaded);
  const message = useCloudSyncStore((state) => state.message);
  const [open, setOpen] = useState(false);
  useEffect(() => useCloudSyncStore.getState().start(), []);
  useEffect(() => { if (open) void useCloudSyncStore.getState().reloadDevice(); }, [open]);

  const stateLabel = status === 'synced' ? 'Synced' : status === 'syncing' ? 'Syncing…' : status === 'offline' ? 'Offline' : status === 'error' ? 'Sync error' : session ? 'Setup sync' : 'Sign in';
  const scope: FirstSyncScope | null = session ? { userId: session.user.id, projectUrl: supabaseProjectUrl } : null;
  const action = deviceLoaded ? visibleSyncAction(device, initialized, scope) : 'checking';
  return <>
    <button className={`sync-trigger sync-${status}`} type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => setOpen(true)} title={message} aria-label={`Cloud sync: ${stateLabel}`}>
      <span className="sync-indicator" aria-hidden />{stateLabel}
    </button>
    {open && <div className="sync-backdrop" onClick={() => setOpen(false)}>
      <section className="sync-panel" role="dialog" aria-modal="true" aria-label="Cloud sync" onClick={(event) => event.stopPropagation()}>
        <button className="lightbox-close" aria-label="Close" onClick={() => setOpen(false)}>×</button>
        <h2>Cloud sync</h2>
        <p className={`sync-message sync-${status}`} role="status">{message}</p>
        {!cloudSyncConfigured ? <>
          <p>同期を有効にするには、SupabaseのURLとpublishable keyを環境変数に設定してください。ローカル保存はそのまま利用できます。</p>
          <code>VITE_SUPABASE_URL<br />VITE_SUPABASE_PUBLISHABLE_KEY</code>
        </> : !session ? <AuthForm /> : <>
          <p className="sync-account">{session.user.email}</p>
          {deviceLoaded ? <RoleRegistration current={device} /> : <p>このPCの役割を確認しています…</p>}
          {action === 'work-bootstrap' && <WorkBootstrap />}
          {action === 'home-download-only' && <HomeDownloadOnly />}
          {action === 'first-download' && device && <FirstDownload role={device.role} />}
          {action === 'bidirectional' && <div className="sync-actions">
            <button className="btn" type="button" onClick={() => void useCloudSyncStore.getState().syncNow()}>Sync now</button>
            <span>同期元・受取先の区別なく、更新日時に基づいて同期します。</span>
          </div>}
          <button className="btn-link" type="button" onClick={() => void useCloudSyncStore.getState().signOut().catch(() => undefined)}>Sign out</button>
        </>}
        <button className="btn-link sync-close" type="button" onClick={() => setOpen(false)}>閉じる</button>
      </section>
    </div>}
  </>;
}

function roleLabel(role: DeviceRole | null): string {
  if (role === 'work') return '仕事PC';
  if (role === 'home') return '自宅PC';
  return '未登録';
}

function RoleRegistration({ current }: { current: DeviceSettings | null }) {
  const [changing, setChanging] = useState(false);
  const [confirmingWork, setConfirmingWork] = useState(false);
  const [phrase, setPhrase] = useState('');
  const [error, setError] = useState('');
  const showPicker = !current || changing;

  const commit = async (role: DeviceRole) => {
    setError('');
    if (role === 'work' && !isWorkRoleConfirmation(phrase)) {
      setError('仕事PCとして登録するには、「仕事PC」と入力してください。');
      return;
    }
    if (role === 'home' && !window.confirm(current
      ? 'このPCを自宅PCに変更します。マップのデータは変わりません。よろしいですか？'
      : 'このPCを自宅PCとして登録します。マップのデータは変わりません。初回同期ではクラウドへアップロードできません。よろしいですか？')) {
      return;
    }
    try {
      await useCloudSyncStore.getState().registerRole(role);
      setChanging(false);
      setConfirmingWork(false);
      setPhrase('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '役割を保存できませんでした。');
    }
  };

  return <div className="sync-role">
    <h3>このPCの役割</h3>
    <p>このPC: <strong>{roleLabel(current?.role ?? null)}</strong></p>
    {!current && <p>役割が未登録のあいだは、クラウドへのアップロードはできません。ブラウザのデータを消した場合も、ここから登録し直してください。</p>}
    {current && !changing && <button className="btn" type="button" onClick={() => { setChanging(true); setConfirmingWork(false); setPhrase(''); setError(''); }}>役割を変更</button>}
    {showPicker && <>
      <p>{current ? '役割を変えても、マップのデータは変わりません。' : '仕事PCだけが、クラウドの初回アップロードを行えます。'}</p>
      <button className="btn" type="button" onClick={() => { setConfirmingWork(true); setPhrase(''); setError(''); }}>仕事PC（正データのPC）</button>
      <button className="btn" type="button" onClick={() => { setConfirmingWork(false); void commit('home'); }}>自宅PC</button>
      {confirmingWork && <>
        <label className="sync-confirm-label">確認のため「仕事PC」と入力
          <input aria-label="役割の確認" value={phrase} autoComplete="off" spellCheck={false} onChange={(event) => setPhrase(event.target.value)} />
        </label>
        <button className="btn btn-primary" type="button" disabled={!isWorkRoleConfirmation(phrase)} onClick={() => void commit('work')}>仕事PCとして登録</button>
      </>}
      {changing && <button className="btn-link" type="button" onClick={() => { setChanging(false); setConfirmingWork(false); setError(''); }}>キャンセル</button>}
    </>}
    {error && <p className="sync-error" role="alert">{error}</p>}
  </div>;
}

function receiveCloud() {
  if (!window.confirm('クラウドの内容でこのPCのマップを置き換えます。今のマップは復旧用のバックアップに残ります。アップロードは行いません。続行しますか？')) return;
  void useCloudSyncStore.getState().downloadMaster().catch(() => undefined);
}

function WorkBootstrap() {
  const [phrase, setPhrase] = useState('');
  const ready = isWorkRoleConfirmation(phrase);
  return <div className="sync-bootstrap">
    <h3>初回同期</h3>
    <p>このPCは<strong>仕事PC</strong>です。ここにあるマップを、クラウドの正データとして一度だけアップロードできます。</p>
    <label className="sync-confirm-label">確認のため「仕事PC」と入力
      <input aria-label="初回アップロードの確認" value={phrase} autoComplete="off" spellCheck={false} onChange={(event) => setPhrase(event.target.value)} />
    </label>
    <button className="btn btn-primary" type="button" disabled={!ready} onClick={() => void useCloudSyncStore.getState().uploadMaster().catch(() => undefined)}>このPCのデータをクラウドへ保存（元データPC）</button>
    <small>自宅PCではこの操作はできません。クラウドが初期化済みの場合も拒否されます。</small>
  </div>;
}

function HomeDownloadOnly() {
  return <div className="sync-bootstrap">
    <h3>初回同期</h3>
    <p>このPCは<strong>自宅PC</strong>です。初回のアップロードはできません。仕事PCのアップロードが終わってから、クラウドのデータを読み込んでください。</p>
    <button className="btn" type="button" onClick={receiveCloud}>クラウドのデータをこのPCへ読み込む（受取PC）</button>
    <small>クラウドが未初期化なら読み込みは拒否され、このPCのデータは変更されません。</small>
  </div>;
}

function FirstDownload({ role }: { role: DeviceRole }) {
  const [promptOpen, setPromptOpen] = useState(false);
  const [exportMessage, setExportMessage] = useState('');
  const [exportError, setExportError] = useState('');
  const [busy, setBusy] = useState(false);

  const exportNow = async () => {
    setBusy(true);
    setExportError('');
    setExportMessage('');
    try {
      const exported = await exportBackup();
      downloadBackupFile(exported.file);
      setExportMessage(exported.missingAssetCount
        ? `バックアップを書き出しました。書き出しは完了しましたが、一部画像（${exported.missingAssetCount}件）が見つからず除外しました。このまま読み込めます。`
        : 'バックアップを書き出しました。このまま読み込めます。');
    } catch (reason) {
      setExportError(reason instanceof Error ? reason.message : '書き出しに失敗しました。');
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    setPromptOpen(false);
    void useCloudSyncStore.getState().downloadMaster().catch(() => undefined);
  };

  const continueWithoutExport = () => {
    if (!window.confirm('バックアップを書き出さずに読み込みます。このPCのマップはクラウドの内容に置き換わります。今の内容は復旧用バックアップに残ります。よろしいですか？')) return;
    download();
  };

  return <div className="sync-bootstrap">
    <h3>初回の読み込み</h3>
    <p>{role === 'work'
      ? 'クラウドはすでに初期化されています。このブラウザでは、読み込みが終わるまで自動の双方向同期は始まりません。'
      : '自宅PCの初回同期は読み込みだけです。アップロードは行いません。'}</p>
    <button className="btn" type="button" onClick={() => { setPromptOpen(true); setExportMessage(''); setExportError(''); }}>クラウドのデータをこのPCへ読み込む（受取PC）</button>
    {promptOpen && <div className="sync-backup-prompt" role="group" aria-label="読み込み前のバックアップ">
      <p>読み込む前に、今のマップをファイルへ書き出せます。読み込みは、このPCのマップをクラウドの内容に置き換えます。</p>
      <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void exportNow()}>バックアップを書き出す</button>
      {exportMessage && <p role="status">{exportMessage}</p>}
      {exportError && <p className="sync-error" role="alert">{exportError}</p>}
      {exportMessage && <button className="btn" type="button" onClick={download}>書き出したあとで読み込む</button>}
      <button className="btn" type="button" onClick={continueWithoutExport}>書き出さずに読み込む</button>
      <button className="btn-link" type="button" onClick={() => setPromptOpen(false)}>キャンセル</button>
    </div>}
    <small>今のマップは復旧用バックアップに残してから、クラウドの内容に置き換わります。</small>
  </div>;
}

function AuthForm() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [createAccount, setCreateAccount] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError(''); setBusy(true);
    try { await useCloudSyncStore.getState().signIn(email.trim(), password, createAccount); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'ログインに失敗しました。'); }
    finally { setBusy(false); }
  };
  return <form className="sync-auth-form" onSubmit={(event) => void submit(event)}>
    <h3>{createAccount ? 'Create account' : 'Sign in'}</h3>
    <label>Email<input type="email" required autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
    <label>Password<input type="password" required minLength={8} autoComplete={createAccount ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} /></label>
    {error && <p className="sync-error" role="alert">{error}</p>}
    <button className="btn btn-primary" disabled={busy}>{busy ? 'Please wait…' : createAccount ? 'Create account' : 'Sign in'}</button>
    <button className="btn-link" type="button" onClick={() => { setCreateAccount((value) => !value); setError(''); }}>{createAccount ? 'Already have an account? Sign in' : 'Create a sync account'}</button>
  </form>;
}
