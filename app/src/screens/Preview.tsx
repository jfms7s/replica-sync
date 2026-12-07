import { useEffect, useRef, useState } from 'react';
import type { Navigate } from '../App';
import { api, type PreviewSummary } from '../api';
import Modal from '../components/Modal';
import { diskName } from '../disks';
import { formatBytes, formatCount } from '../format';
import { useT } from '../i18n';
import { errorText } from '../reasons';
import Find from './Find';
import Tree from './Tree';

/** "Show them" opens at most this many folders, so a huge delete can't freeze the window. */
const SHOW_FOLDERS_LIMIT = 50;

export default function Preview({ summary: initial, navigate }: { summary: PreviewSummary; navigate: Navigate }) {
  const { t, tx, lang } = useT();
  const [s, setS] = useState(initial);
  const [expandRequest, setExpandRequest] = useState<string[] | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const changed = useRef(false);
  const update = (next: PreviewSummary) => {
    changed.current = true;
    setS(next);
  };

  // Coming back (e.g. from the trash) the given summary may be stale: free
  // space can have changed. Use Rust's current one; keep the given one on error.
  useEffect(() => {
    let alive = true;
    api.previewSummary()
      .then((fresh) => { if (alive && !changed.current) setS(fresh); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // With two backup disks the header says which one Apply writes to, and offers the other.
  const target = s.disks.length > 1 ? s.disks[s.replicaIndex] : undefined;
  const otherDisk = target && s.disks.find((d) => d.index !== target.index);
  const guardOpen = s.guard !== null && !s.guardConfirmed;
  const canApply = !guardOpen && s.shortfall === null && s.selectedCount > 0;
  const run = (f: () => Promise<PreviewSummary>) => f().then((next) => { update(next); setRefreshToken((n) => n + 1); }).catch((e) => setMessage(errorText(tx, lang, e)));

  // One save at a time: the button stays off while Rust's dialog is open.
  const savePreview = async () => {
    setSaving(true);
    try {
      if (await api.savePreview()) setMessage(t('preview.saved'));
    } catch (e) {
      setMessage(errorText(tx, lang, e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="screen">
      <header className="row spread">
        <h1>{t('preview.title', { name: s.pairName })}</h1>
        <span className="muted">
          {t('preview.scanned', {
            files: formatCount(lang, s.source.files + s.replica.files),
            seconds: (Math.max(s.source.elapsed_ms, s.replica.elapsed_ms) / 1000).toFixed(1),
          })}
        </span>
      </header>
      {target && otherDisk && (
        <p className="panel row spread">
          <strong>{t('preview.target', { disk: diskName(t, target.index), label: target.side.label })}</strong>
          {otherDisk.connected ? (
            <button onClick={() => navigate({ name: 'scanning', pairId: s.pairId, pairName: s.pairName, replica: otherDisk.index })}>
              {t('preview.switchDisk', { disk: diskName(t, otherDisk.index) })}
            </button>
          ) : <span className="muted">{t('preview.otherAway', { disk: diskName(t, otherDisk.index) })}</span>}
        </p>
      )}
      {s.warnings.map((w, i) => <p key={i} className="warn">{t('result.warning', { text: errorText(tx, lang, w) })}</p>)}
      {s.isEmpty ? (
        <>
          <p className="panel">{t('preview.inSync')}</p>
          {/* Skipped items are not changes, but the user may want to see why. */}
          {s.totals.skipped > 0 && <Tree onSummary={update} expandRequest={null} refreshToken={refreshToken} />}
        </>
      ) : (
        <>
          {s.totals.deletes > 0 && (
            <p className="warn">
              {t('preview.deleteBanner', { count: formatCount(lang, s.totals.deletes) })}{' '}
              <button className="link" onClick={() => { api.deleteFolders(SHOW_FOLDERS_LIMIT).then(setExpandRequest).catch((e) => setMessage(errorText(tx, lang, e))); }}>{t('preview.showThem')}</button>
            </p>
          )}
          {s.shortfall !== null && (
            <p className="warn">
              {t('preview.shortfall', { bytes: formatBytes(lang, s.shortfall) })}{' '}
              <button className="link"
                onClick={() => navigate({
                  name: 'trash', pairId: s.pairId, pairName: s.pairName, replica: s.replicaIndex,
                  diskName: target && t('trash.disk', { disk: diskName(t, target.index), label: target.side.label }),
                  back: { name: 'preview', summary: s },
                })}>
                {t('preview.openTrash')}
              </button>
            </p>
          )}
          <Find summary={s} onToggled={(next) => { update(next); setRefreshToken((n) => n + 1); }} />
          <Tree onSummary={update} expandRequest={expandRequest} refreshToken={refreshToken} />
        </>
      )}
      {message && <p role="status">{message}</p>}
      <div className="bar">
        <span>
          {t('preview.selected', {
            selected: formatCount(lang, s.selectedCount),
            total: formatCount(lang, s.actionableCount),
            bytes: formatBytes(lang, s.selected.bytes_to_copy),
            skipped: formatCount(lang, s.totals.skipped),
          })}
        </span>
        <div className="row">
          <button onClick={() => navigate({ name: 'pairs' })}>{t('common.back')}</button>
          {!s.isEmpty && <button disabled={saving} onClick={() => void savePreview()}>{t('preview.savePreview')}</button>}
          {!s.isEmpty && <button onClick={() => void run(() => api.selectAll(true))}>{t('preview.approveAll')}</button>}
          {!s.isEmpty && (
            <button className="primary" disabled={!canApply}
              onClick={() => navigate({ name: 'applying', mode: 'apply', pairName: s.pairName })}>
              {t('preview.apply')}
            </button>
          )}
        </div>
      </div>
      {guardOpen && s.guard && (
        <Modal
          onClose={() => navigate({ name: 'pairs' })}
          title={t(s.guard.first_sync ? 'preview.guardTitle' : 'preview.guardLaterTitle')}
          actions={<>
            <button onClick={() => navigate({ name: 'pairs' })}>{t('common.back')}</button>
            <button className="primary" onClick={() => void run(api.confirmWrongFolder)}>{t(s.guard.first_sync ? 'preview.guardConfirm' : 'preview.guardLaterConfirm')}</button>
          </>}
        >
          {t(s.guard.first_sync ? 'preview.guardBody' : 'preview.guardLaterBody', { affected: formatCount(lang, s.guard.affected), total: formatCount(lang, s.guard.replica_files) })}
        </Modal>
      )}
    </main>
  );
}
