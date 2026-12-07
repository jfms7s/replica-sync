import { useCallback, useEffect, useRef, useState } from 'react';
import type { Navigate } from '../App';
import { api, pickFolder, type PairView, type ReplicaView, type SideKind } from '../api';
import { diskName } from '../disks';
import {
  backupAge, backupAgeDays, DEFAULT_BACKUP_AGE, formatDate, formatRelativeDays, type BackupAge, type BackupAgeThresholds,
} from '../format';
import { useT } from '../i18n';
import GetHelp from '../components/GetHelp';
import Modal from '../components/Modal';
import UpdateBanner from '../components/UpdateBanner';
import { errorText, isAppError } from '../reasons';
import type { UpdateOffer } from '../updater';

/** Whether the launch banner was already decided; kept in `App` because `Pairs` remounts on every return. */
export interface NudgeState { shown: boolean; markShown: () => void }

/** A newer release found at launch (`null`: none, or dismissed); kept in `App` for the same reason. */
export interface UpdateState { offer: UpdateOffer | null; later: () => void }

/** A backup the launch banner offers to sync, and how many others are also due. */
interface Nudge { view: PairView; replica: ReplicaView; days: number; more: number }

/** The stalest due (stale or old) backup whose source and backup drives are both connected. */
function pickNudge(pairs: PairView[], ages: BackupAgeThresholds, now: Date): Nudge | null {
  const due: Omit<Nudge, 'more'>[] = [];
  for (const view of pairs) {
    if (!view.sourceConnected) continue;
    for (const replica of view.replicas) {
      if (!replica.connected || !replica.lastSync) continue;
      const age = backupAge(replica.lastSync.at, now, ages);
      const days = backupAgeDays(replica.lastSync.at, now);
      if ((age === 'stale' || age === 'old') && days !== null) due.push({ view, replica, days });
    }
  }
  if (due.length === 0) return null;
  const oldest = due.reduce((a, b) => (b.days > a.days ? b : a));
  return { ...oldest, more: due.length - 1 };
}

const BADGE: Record<Exclude<BackupAge, 'never'>, 'pairs.age.fresh' | 'pairs.age.stale' | 'pairs.age.old'> = {
  fresh: 'pairs.age.fresh', stale: 'pairs.age.stale', old: 'pairs.age.old',
};

export default function Pairs({ navigate, nudge, update }: { navigate: Navigate; nudge: NudgeState; update?: UpdateState }) {
  const { t, tx, lang } = useT();
  const [pairs, setPairs] = useState<PairView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Until the settings are read, cards stay neutral and the banner waits.
  const [ages, setAges] = useState<BackupAgeThresholds | null>(null);
  const [banner, setBanner] = useState<Nudge | null>(null);
  // Ages are counted from when the list was read, so a render never changes them.
  const [now, setNow] = useState(() => new Date());

  const load = useCallback(() => {
    // A later success clears an earlier error (a re-link that failed, then worked).
    api.listPairs().then((ps) => { setNow(new Date()); setPairs(ps); setError(null); }).catch((e) => setError(errorText(tx, lang, e)));
  }, [tx, lang]);
  useEffect(load, [load]);

  useEffect(() => {
    api.getSettings()
      .then((v) => setAges({ stale: v.settings.staleAfterDays, old: v.settings.oldAfterDays }))
      // Unreadable settings keep the built-in thresholds; worth a log line, not an error.
      .catch((e) => { console.error('settings', e); setAges(DEFAULT_BACKUP_AGE); });
  }, []);

  // Once per launch: decided on the first list with the thresholds known, then never again
  // until the app restarts, whether a banner was shown or not.
  const decided = useRef(false);
  useEffect(() => {
    if (decided.current || nudge.shown || pairs === null || ages === null) return;
    decided.current = true;
    nudge.markShown();
    setBanner(pickNudge(pairs, ages, now));
  }, [pairs, ages, nudge, now]);

  const syncNow = (v: PairView, replica: number) => navigate({
    name: 'scanning', pairId: v.pair.id, pairName: v.pair.name,
    ...(v.replicas.length > 1 ? { replica } : {}),
  });

  // A folder on the other side's drive: asked like a new pair, then retried.
  const [sameVolume, setSameVolume] = useState<{ id: string; side: SideKind; disk: number; folder: string } | null>(null);

  // `disk` is the backup disk to re-link when `side` is 'Replica'.
  const link = async (id: string, side: SideKind, disk: number, folder: string, allowSameVolume: boolean) => {
    try {
      if (side === 'Replica' && disk > 0) await api.relinkReplica(id, disk, folder, allowSameVolume);
      else await api.relink(id, side, folder, allowSameVolume);
      load();
    } catch (e) {
      if (!allowSameVolume && isAppError(e) && e.code === 'pair.sameVolume') setSameVolume({ id, side, disk, folder });
      else setError(errorText(tx, lang, e));
    }
  };

  const relink = async (v: PairView, side: SideKind, disk = 0) => {
    const title = side === 'Source'
      ? t('pairs.relinkSource', { label: v.pair.source.label })
      : t('pairs.relinkReplica', { label: v.replicas[disk].side.label });
    setError(null);
    let folder: string | null;
    try {
      folder = await pickFolder(title);
    } catch (e) {
      setError(errorText(tx, lang, e));
      return;
    }
    if (!folder) return;
    await link(v.pair.id, side, disk, folder, false);
  };

  return (
    <main className="screen">
      <header className="row spread">
        <h1>{t('pairs.title')}</h1>
        <div className="row">
          <GetHelp />
          <button onClick={() => navigate({ name: 'settings' })}>{t('pairs.settings')}</button>
          <button className="primary" onClick={() => navigate({ name: 'editor', pair: null })}>{t('pairs.add')}</button>
        </div>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {update?.offer && <UpdateBanner offer={update.offer} onLater={update.later} />}
      {banner && (
        <div className="warn row spread" role="status">
          <span>
            {banner.view.replicas.length > 1
              ? t(banner.days === 1 ? 'pairs.nudgeDiskOneDay' : 'pairs.nudgeDisk', {
                name: banner.view.pair.name, disk: diskName(t, banner.replica.index), days: banner.days,
              })
              : t(banner.days === 1 ? 'pairs.nudgeOneDay' : 'pairs.nudge', { name: banner.view.pair.name, days: banner.days })}
            {banner.more === 1 ? t('pairs.nudgeMoreOne') : banner.more > 1 ? t('pairs.nudgeMore', { count: banner.more }) : null}
          </span>
          <span className="row">
            <button onClick={() => setBanner(null)}>{t('pairs.nudgeLater')}</button>
            <button className="primary" onClick={() => syncNow(banner.view, banner.replica.index)}>{t('pairs.nudgeSync')}</button>
          </span>
        </div>
      )}
      {pairs === null ? (
        <p className="muted">{t('common.loading')}</p>
      ) : pairs.length === 0 ? (
        <p className="panel">{t('pairs.empty')}</p>
      ) : (
        <div className="cards">
          {pairs.map((v) => {
            const { pair } = v;
            const connected = v.replicas.filter((r) => r.connected);
            const rotating = v.replicas.length > 1;
            const ok = v.sourceConnected && connected.length > 0;
            const first = v.replicas[0];
            const lastSyncText = (r: ReplicaView) => {
              if (!r.lastSync) return t('pairs.neverSynced');
              const days = backupAgeDays(r.lastSync.at, now);
              const { applied, failed } = r.lastSync;
              // An unreadable date shows no date at all rather than the raw text.
              return (days === null
                ? t('pairs.lastSyncUndated', { applied, failed })
                : t('pairs.lastSync', { ago: formatRelativeDays(lang, days), date: formatDate(lang, r.lastSync.at), applied, failed })
              ) + (r.lastSync.stopped ? t('pairs.incomplete') : '');
            };
            // A stopped run still counts: it is what last_sync records.
            const ageOf = (r: ReplicaView): BackupAge => (ages === null ? 'never' : backupAge(r.lastSync?.at, now, ages));
            const ageClass = (r: ReplicaView) => { const a = ageOf(r); return a === 'never' ? undefined : `age-${a}`; };
            const lastSyncLine = (r: ReplicaView) => {
              const a = ageOf(r);
              return (
                <span className="row">
                  {a !== 'never' && <span className={`badge ${a}`}>{t(BADGE[a])}</span>}
                  <span className="muted">{lastSyncText(r)}</span>
                </span>
              );
            };
            const toTrash = (r: ReplicaView) => navigate({
              name: 'trash', pairId: pair.id, pairName: pair.name, replica: r.index,
              diskName: rotating ? t('trash.disk', { disk: diskName(t, r.index), label: r.side.label }) : undefined,
            });
            return (
              <article className={rotating ? 'panel' : ['panel', ageClass(first)].filter(Boolean).join(' ')} key={pair.id}>
                <div className="row spread">
                  <h2>{pair.name}</h2>
                  <div className="row">
                    <button className="primary" disabled={!ok} onClick={() => navigate({
                      name: 'scanning', pairId: pair.id, pairName: pair.name,
                      // The disk the button names, not whichever is due by the time it is clicked.
                      ...(rotating ? { replica: v.dueReplica } : {}),
                    })}>
                      {rotating ? t('pairs.syncTo', { disk: diskName(t, v.dueReplica) }) : t('pairs.sync')}
                    </button>
                    <button onClick={() => navigate({ name: 'editor', pair: v })}>{t('pairs.edit')}</button>
                    {rotating ? (
                      connected.length === 0
                        ? <button disabled>{t('pairs.trash')}</button>
                        : connected.map((r) => (
                          <button key={r.index} onClick={() => toTrash(r)}>{t('pairs.trashDisk', { disk: diskName(t, r.index) })}</button>
                        ))
                    ) : (
                      <button disabled={!first.connected} onClick={() => toTrash(first)}>{t('pairs.trash')}</button>
                    )}
                    {!v.sourceConnected && !(rotating || first.connected) ? (
                      <>
                        <button onClick={() => void relink(v, 'Source')}>{t('pairs.relinkSourceButton')}</button>
                        <button onClick={() => void relink(v, 'Replica')}>{t('pairs.relinkReplicaButton')}</button>
                      </>
                    ) : !rotating && !ok ? (
                      <button onClick={() => void relink(v, v.sourceConnected ? 'Replica' : 'Source')}>{t('pairs.relink')}</button>
                    ) : rotating && !v.sourceConnected && (
                      <button onClick={() => void relink(v, 'Source')}>{t('pairs.relinkSourceButton')}</button>
                    )}
                  </div>
                </div>
                {rotating ? (
                  <>
                    <p className="muted">{pair.source.label} › {pair.source.rel_path || '/'}</p>
                    <ul className="disks">
                      {v.replicas.map((r) => (
                        <li key={r.index} className={ageClass(r)}>
                          <span className="row">
                            <span>
                              {t('pairs.diskLine', { disk: diskName(t, r.index), label: r.side.label, path: r.side.rel_path || '/' })}
                              {' · '}
                              <span className={r.connected ? undefined : 'muted'}>{t(r.connected ? 'pairs.diskConnected' : 'pairs.diskAway')}</span>
                            </span>
                            {!r.connected && (
                              <button className="link" onClick={() => void relink(v, 'Replica', r.index)}>
                                {t('pairs.relinkDisk', { disk: diskName(t, r.index) })}
                              </button>
                            )}
                          </span>
                          {lastSyncLine(r)}
                        </li>
                      ))}
                    </ul>
                    {!v.sourceConnected && <p className="warn">{t('pairs.notConnected', { label: pair.source.label })}</p>}
                    {connected.length === 0 && <p className="warn">{t('pairs.noDiskConnected')}</p>}
                  </>
                ) : (
                  <>
                    <p className="muted">
                      {pair.source.label} › {pair.source.rel_path || '/'} → {first.side.label} › {first.side.rel_path || '/'}
                    </p>
                    {!v.sourceConnected && <p className="warn">{t('pairs.notConnected', { label: pair.source.label })}</p>}
                    {!first.connected && <p className="warn">{t('pairs.notConnected', { label: first.side.label })}</p>}
                    {lastSyncLine(first)}
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}
      {sameVolume && (
        <Modal
          onClose={() => setSameVolume(null)}
          title={t('pairs.sameVolumeTitle')}
          actions={<>
            <button onClick={() => setSameVolume(null)}>{t('common.cancel')}</button>
            <button className="primary" onClick={() => { const s = sameVolume; setSameVolume(null); void link(s.id, s.side, s.disk, s.folder, true); }}>
              {t('editor.sameVolume')}
            </button>
          </>}
        >
          {t('pairs.sameVolumeBody')}
        </Modal>
      )}
    </main>
  );
}
