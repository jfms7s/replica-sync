import { useEffect, useState } from 'react';
import { api } from '../api';
import { useT } from '../i18n';
import { errorText } from '../reasons';
import type { UpdateOffer } from '../updater';
import Modal from './Modal';

/**
 * Offers a newer release, but only while no scan or apply is running: Rust is asked when the
 * banner appears and again on Install, since installing closes the app. While it downloads, a
 * dialog with no buttons keeps the user from starting a sync.
 */
export default function UpdateBanner({ offer, onLater }: { offer: UpdateOffer; onLater: () => void }) {
  const { t, tx, lang } = useT();
  // Until Rust answers, and whenever it can't, assume a sync may be running.
  const [idle, setIdle] = useState(false);
  // The share downloaded while installing (`null`: size unknown); `undefined`: not installing.
  const [progress, setProgress] = useState<number | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.isBusy().then((busy) => alive && setIdle(!busy)).catch(() => alive && setIdle(false));
    return () => { alive = false; };
  }, []);

  const install = async () => {
    setError(null);
    let busy = true;
    try {
      busy = await api.isBusy();
    } catch { /* unknown counts as busy */ }
    if (busy) {
      setIdle(false);
      return;
    }
    setProgress(null);
    try {
      await offer.install((p) => setProgress(p));
    } catch (e) {
      setProgress(undefined);
      setError(t('update.failed', { error: errorText(tx, lang, e) }));
    }
  };

  if (!idle) return null;
  const downloading = t('update.downloading', { version: offer.version });
  return (
    <>
      <div className="panel row spread" role="status">
        <span>
          {t('update.available', { version: offer.version })}
          {error && <span className="error" role="alert"> {error}</span>}
        </span>
        <span className="row">
          <button onClick={onLater}>{t('update.later')}</button>
          <button className="primary" disabled={progress !== undefined} onClick={() => void install()}>{t('update.install')}</button>
        </span>
      </div>
      {progress !== undefined && (
        <Modal title={t('update.installingTitle')} actions={null}>
          <p>{progress === null ? downloading : `${downloading} ${Math.round(progress * 100)}%`}</p>
          <p className="muted">{t('update.restarts')}</p>
        </Modal>
      )}
    </>
  );
}
