import { ExternalLink, KeyRound, LoaderCircle, Search } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor } from '../editor/context';
import {
  PHOTO_PROVIDERS,
  photoKey,
  photoProvider,
  providerReady,
  savePhotoKey,
  type Photo,
  type PhotoProvider,
} from '../photos/providers';
import { PHOTO_DRAG_TYPE, insertPhoto, photoCaption } from '../photos/insert';
import { useNearViewport } from '../ui/thumbnails';
import { toast } from '../ui/toast';

/** 没搜过时给的几个词：显示的是当前语言，搜的是英文（各家网站上英文的标签都多得多） */
const SUGGESTIONS = [
  'nature',
  'city',
  'sky',
  'ocean',
  'flower',
  'texture',
  'food',
  'animal',
  'architecture',
  'office',
] as const;

type Status = 'idle' | 'loading' | 'done' | 'error' | 'limited' | 'needsKey';

/** 上次用的是哪个源 */
const LAST_PROVIDER = 'shiba.photoProvider';

function lastProvider(): PhotoProvider {
  try {
    const saved = photoProvider(localStorage.getItem(LAST_PROVIDER) ?? '');
    if (saved) return saved;
  } catch {
    // 读不了就用第一个
  }
  return PHOTO_PROVIDERS[0]!;
}

/**
 * 右栏的"图片"选项卡：在几个免费商用的图片网站里搜图（见 photos/providers.ts），两列缩略图，
 * 滚到附近才取；点一下放到画布中间，拖到画布上放在松手处，最后有"加载更多"。
 * 要密钥的源（Pixabay、Pexels、Unsplash、Flickr）在"密钥"里填自己申请的，存在浏览器里。
 * 搜索词会发给选中的那个源，下面写着
 */
export function PhotoLibrary(): ReactNode {
  const { t } = useTranslation();
  const [provider, setProvider] = useState<PhotoProvider>(lastProvider);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<Status>('idle');
  const [showKeys, setShowKeys] = useState(false);
  /** 每次搜索一个编号：慢的旧请求回来时不覆盖新的 */
  const request = useRef(0);

  const load = async (source: PhotoProvider, q: string, nextPage: number): Promise<void> => {
    const id = ++request.current;
    const key = photoKey(source.id);
    if (source.needsKey && !key) {
      setStatus('needsKey');
      setShowKeys(true);
      return;
    }
    setStatus('loading');
    try {
      const { url, headers } = source.request(q, nextPage, key);
      const response = await fetch(url, { credentials: 'omit', ...(headers ? { headers } : {}) });
      if (id !== request.current) return;
      if (response.status === 429) {
        setStatus('limited');
        return;
      }
      // 密钥不对、过期了
      if (response.status === 401 || response.status === 403) {
        setStatus('needsKey');
        setShowKeys(true);
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = source.parse(await response.json(), nextPage);
      if (id !== request.current) return;
      setPhotos((current) => (nextPage === 1 ? result.photos : [...current, ...result.photos]));
      setPage(nextPage);
      setMore(result.more);
      setTotal(result.total);
      setStatus('done');
    } catch {
      if (id === request.current) setStatus('error');
    }
  };

  const search = (q: string, source = provider): void => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setQuery(trimmed);
    setDraft(trimmed);
    setPhotos([]);
    void load(source, trimmed, 1);
  };

  const pickProvider = (id: string): void => {
    const next = photoProvider(id);
    if (!next) return;
    setProvider(next);
    setPhotos([]);
    setStatus('idle');
    try {
      localStorage.setItem(LAST_PROVIDER, next.id);
    } catch {
      // 记不住就算了
    }
    if (query) search(query, next);
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    search(draft);
  };

  return (
    <div className="panel-body photo-library">
      <div className="photo-sources">
        <select
          className="select"
          aria-label={t('photos.source.label')}
          title={t('photos.source.label')}
          value={provider.id}
          onChange={(event) => pickProvider(event.target.value)}
        >
          {PHOTO_PROVIDERS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.needsKey && !providerReady(p) ? t('photos.keySuffix') : ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`icon-btn${showKeys ? ' is-active' : ''}`}
          title={t('photos.keys')}
          aria-label={t('photos.keys')}
          aria-pressed={showKeys}
          onClick={() => setShowKeys((v) => !v)}
        >
          <KeyRound size={14} />
        </button>
      </div>

      {showKeys && <KeyEditor onDone={() => setShowKeys(false)} />}

      <form className="photo-search" onSubmit={onSubmit} role="search">
        <Search size={14} className="photo-search-icon" aria-hidden="true" />
        <input
          className="field-input"
          type="search"
          value={draft}
          placeholder={t('photos.search')}
          aria-label={t('photos.search')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
        />
      </form>

      {!query && (
        <div className="photo-suggestions">
          {SUGGESTIONS.map((word) => (
            <button key={word} type="button" className="chip" onClick={() => search(word)}>
              {t(`photos.word.${word}`)}
            </button>
          ))}
        </div>
      )}

      {query && status === 'done' && (
        <p className="panel-hint">
          {photos.length === 0
            ? t('photos.none')
            : total > 0
              ? t('photos.count', { count: total })
              : t('photos.countSome', { count: photos.length })}
        </p>
      )}
      {status === 'error' && <p className="panel-hint photo-error">{t('photos.error', { name: provider.name })}</p>}
      {status === 'limited' && <p className="panel-hint photo-error">{t('photos.limited')}</p>}
      {status === 'needsKey' && (
        <p className="panel-hint photo-error">{t('photos.needsKey', { name: provider.name })}</p>
      )}

      <div className="photo-grid">
        {photos.map((photo) => (
          <PhotoTile key={`${photo.provider}:${photo.id}`} photo={photo} />
        ))}
      </div>

      {status === 'loading' && (
        <p className="panel-hint photo-loading">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          {t('photos.loading')}
        </p>
      )}
      {status === 'done' && more && photos.length > 0 && (
        <button type="button" className="text-btn photo-more" onClick={() => void load(provider, query, page + 1)}>
          {t('photos.more')}
        </button>
      )}

      <p className="panel-hint photo-credit">
        {t(provider.noteKey)} {t('photos.hint', { name: provider.name })}
      </p>
    </div>
  );
}

/** 填各家的 API 密钥：存在浏览器里（shiba.photoKeys），只发给这个源自己的接口 */
function KeyEditor({ onDone }: { onDone: () => void }): ReactNode {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<Record<string, string>>(() =>
    Object.fromEntries(PHOTO_PROVIDERS.map((p) => [p.id, photoKey(p.id)])),
  );
  const change = (id: string, value: string): void => {
    setKeys((current) => ({ ...current, [id]: value }));
    savePhotoKey(id, value);
  };
  return (
    <div className="photo-keys">
      <p className="panel-hint">{t('photos.keysHint')}</p>
      {PHOTO_PROVIDERS.filter((p) => p.needsKey).map((p) => (
        <label key={p.id} className="photo-key-row">
          <span className="photo-key-name">
            {p.name}
            {p.keyUrl && (
              <a href={p.keyUrl} target="_blank" rel="noreferrer noopener" title={t('photos.keyApply')}>
                <ExternalLink size={11} />
              </a>
            )}
          </span>
          <input
            className="field-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={keys[p.id] ?? ''}
            placeholder={t('photos.keyPlaceholder')}
            aria-label={`${p.name} ${t('photos.keys')}`}
            onChange={(event) => change(p.id, event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
        </label>
      ))}
      <button type="button" className="text-btn photo-keys-done" onClick={onDone}>
        {t('photos.keysDone')}
      </button>
    </div>
  );
}

/** 一张缩略图：滚到附近才去取，取下来放成 blob 地址（页面开着跨源隔离，直接用别处的地址画不出来） */
function PhotoTile({ photo }: { photo: Photo }): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const ref = useRef<HTMLButtonElement>(null);
  const near = useNearViewport(ref);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!near || src || failed) return;
    let alive = true;
    fetch(photo.thumb, { mode: 'cors', credentials: 'omit' })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.blob();
      })
      .then((blob) => {
        if (alive) setSrc(URL.createObjectURL(blob));
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [near, photo.thumb, src, failed]);

  // 不用了就把 blob 地址放掉
  useEffect(
    () => () => {
      if (src) URL.revokeObjectURL(src);
    },
    [src],
  );

  const place = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await insertPhoto(editor, photo);
    } catch {
      toast(t('photos.insertFailed'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const license = t(`photos.license.${photo.license}`, photo.license.toUpperCase());
  return (
    <button
      ref={ref}
      type="button"
      className={`photo-tile${busy ? ' is-busy' : ''}${failed ? ' is-failed' : ''}`}
      title={`${photoCaption(photo, license)}\n${t('photos.tileHint')}`}
      aria-label={photo.title || photo.id}
      draggable={Boolean(src)}
      onDragStart={(event) => {
        event.dataTransfer.setData(PHOTO_DRAG_TYPE, JSON.stringify(photo));
        event.dataTransfer.effectAllowed = 'copy';
      }}
      onClick={() => void place()}
    >
      {src ? <img src={src} alt="" draggable={false} /> : <span className="photo-placeholder" />}
      {busy && (
        <span className="photo-busy">
          <LoaderCircle size={16} className="spin" aria-hidden="true" />
        </span>
      )}
    </button>
  );
}
