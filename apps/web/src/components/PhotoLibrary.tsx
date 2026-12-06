import { ExternalLink, Images, KeyRound, Languages, LoaderCircle, Search, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NodeId } from '@shiba/core';
import { selectedPhotoTargets } from '@shiba/editor';
import { useEditor } from '../editor/context';
import {
  PAGE_SIZE,
  PHOTO_PROVIDERS,
  photoKey,
  photoProvider,
  providerReady,
  savePhotoKey,
  type Photo,
  type PhotoProvider,
} from '../photos/providers';
import { PHOTO_DRAG_TYPE, insertPhoto, photoCaption } from '../photos/insert';
import { BrowseBar } from '../ui/BrowseBar';
import { Select } from '../ui/Select';
import { PHOTO_COLUMNS, usePanelSize } from '../ui/panel-view';
import { useNearViewport } from '../ui/thumbnails';
import { toast } from '../ui/toast';
import { hasChinese, translateSearchTerm, translateToEnglish, type TranslateResult } from '../ui/translate';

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
 * 右栏的"图片"选项卡：在几个免费商用的图片网站里搜图（见 photos/providers.ts）。
 *
 * 最上面一行（滚动时一直在）是图片来源和搜索框；中间是缩略图，一页一页翻（不往下堆）；
 * 底下的状态栏里是找到多少、一行放几张（三档）和翻页。点一张放到画布中间，拖到画布上放在松手处。
 * 要密钥的源（Pixabay、Pexels、Unsplash、Flickr、Smithsonian）在"密钥"里填自己申请的，存在浏览器里。
 * 搜索词会发给选中的那个源，下面写着
 */
export function PhotoLibrary(): ReactNode {
  const { t } = useTranslation();
  const [provider, setProvider] = useState<PhotoProvider>(lastProvider);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  /** 实际发给图库的搜索词（经过浏览器原生翻译后的英文，没翻过时等于 query） */
  const [activeQuery, setActiveQuery] = useState('');
  const [translated, setTranslated] = useState<string | null>(null);
  /** 输入中文或英文时，在搜索框下方显示的候选翻译词状态 */
  const [candidateResult, setCandidateResult] = useState<TranslateResult | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<Status>('idle');
  const [showKeys, setShowKeys] = useState(false);
  const [size, setSize] = usePanelSize('photos');
  const scroll = useRef<HTMLDivElement>(null);
  /** 每次搜索一个编号：慢的旧请求回来时不覆盖新的 */
  const request = useRef(0);
  const candidateSeq = useRef(0);

  // 输入中文或英文停顿 280ms 后，用浏览器原生翻译在下方给出候选翻译词
  useEffect(() => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setCandidateResult(null);
      return;
    }
    const seq = ++candidateSeq.current;
    const timer = setTimeout(() => {
      void translateSearchTerm(trimmed, { allowDownload: false }).then((result) => {
        if (seq !== candidateSeq.current) return;
        setCandidateResult(result);
      });
    }, 280);
    return () => clearTimeout(timer);
  }, [draft]);

  const enableTranslateNow = (): void => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    const seq = ++candidateSeq.current;
    setCandidateResult({
      kind: 'downloading',
      from: hasChinese(trimmed) ? 'zh' : 'en',
      to: hasChinese(trimmed) ? 'en' : 'zh',
    });
    void translateSearchTerm(trimmed, { allowDownload: true }).then((result) => {
      if (seq !== candidateSeq.current) return;
      setCandidateResult(result);
    });
  };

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
      // 一页就是一页，不往下堆：翻页时换掉上一页，回到最上面
      setPhotos(result.photos);
      setPage(nextPage);
      setMore(result.more);
      setTotal(result.total);
      setStatus('done');
      if (scroll.current) scroll.current.scrollTop = 0;
    } catch {
      if (id === request.current) setStatus('error');
    }
  };

  const search = (q: string, source = provider, useOriginal = false): void => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setQuery(trimmed);
    setDraft(trimmed);
    setPhotos([]);
    setTranslated(null);
    if (!useOriginal && hasChinese(trimmed)) {
      const id = ++request.current;
      setStatus('loading');
      void translateToEnglish(trimmed).then((english) => {
        if (id !== request.current) return;
        const effective = english ?? trimmed;
        setActiveQuery(effective);
        setTranslated(english);
        void load(source, effective, 1);
      });
      return;
    }
    setActiveQuery(trimmed);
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

  // 一共几页：源说了总数就按总数算，没说（Wikimedia 这种）就按"还有没有下一页"往后排
  const pages = total > 0 ? Math.ceil(total / PAGE_SIZE) : more ? page + 1 : page;
  const info =
    status === 'loading'
      ? t('photos.loading')
      : status === 'error'
        ? t('photos.error', { name: provider.name })
        : status === 'limited'
          ? t('photos.limited')
          : status === 'needsKey'
            ? t('photos.needsKey', { name: provider.name })
            : !query
              ? provider.name
              : photos.length === 0
                ? t('photos.none')
                : total > 0
                  ? t('photos.count', { count: total })
                  : t('photos.countSome', { count: photos.length });

  const clearSearch = (): void => {
    request.current += 1;
    setDraft('');
    setQuery('');
    setActiveQuery('');
    setTranslated(null);
    setPhotos([]);
    setPage(1);
    setMore(false);
    setTotal(0);
    setStatus('idle');
  };

  return (
    <div className="panel-body browse-panel photo-library">
      <div className="browse-top">
        <form className="browse-search" onSubmit={onSubmit} role="search">
          <Search size={14} className="browse-search-icon" aria-hidden="true" />
          <input
            className="browse-search-input"
            type="text"
            value={draft}
            placeholder={t('photos.search')}
            aria-label={t('photos.search')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
          />
          {(draft || query) && (
            <button
              type="button"
              className="browse-search-clear"
              title={t('panel.clearSearch')}
              aria-label={t('panel.clearSearch')}
              onClick={clearSearch}
            >
              <X size={13} />
            </button>
          )}
        </form>

        {candidateResult && candidateResult.kind !== 'unavailable' && (
          <div className="browse-translate-bar">
            <Languages size={12} className="browse-translate-icon" aria-hidden="true" />
            {candidateResult.kind === 'ok' ? (
              <button
                type="button"
                className="browse-translate-chip"
                title={t('panel.useTranslated', { term: candidateResult.text })}
                onClick={() => search(candidateResult.text, provider, true)}
              >
                {candidateResult.text}
              </button>
            ) : candidateResult.kind === 'needsDownload' ? (
              <button type="button" className="browse-translate-chip" onClick={enableTranslateNow}>
                {t('panel.enableTranslate')}
              </button>
            ) : (
              <span className="browse-translate-status">{t('panel.downloadingTranslate')}</span>
            )}
          </div>
        )}

        <div className="browse-row">
          <Select
            className="browse-source"
            ariaLabel={t('photos.source.label')}
            title={t('photos.source.label')}
            value={provider.id}
            options={PHOTO_PROVIDERS.map((p) => ({
              value: p.id,
              label: p.name,
              ...(p.needsKey && !providerReady(p) ? { meta: t('photos.keySuffix').replace(/^[（(]|[）)]$/g, '') } : {}),
            }))}
            onChange={pickProvider}
          />
          <button
            type="button"
            className={`browse-icon-btn${showKeys ? ' is-active' : ''}`}
            title={t('photos.keys')}
            aria-label={t('photos.keys')}
            aria-pressed={showKeys}
            onClick={() => setShowKeys((v) => !v)}
          >
            <KeyRound size={14} />
          </button>
        </div>
      </div>

      <div className="browse-scroll" ref={scroll}>
        {showKeys && <KeyEditor onDone={() => setShowKeys(false)} />}

        {translated && query && (
          <div className="browse-translated">
            <span>{t('panel.translatedSearch', { term: translated })}</span>
            <button type="button" className="browse-translated-btn" onClick={() => search(query, provider, true)}>
              {t('panel.useOriginal')}
            </button>
          </div>
        )}

        {status === 'loading' && (
          <p className="panel-hint photo-loading">
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
            {t('photos.loading')}
          </p>
        )}

        {status === 'error' && <p className="panel-hint photo-error">{t('photos.error', { name: provider.name })}</p>}
        {status === 'limited' && <p className="panel-hint photo-error">{t('photos.limited')}</p>}

        {photos.length > 0 ? (
          <>
            <div
              className="photo-grid"
              style={{ '--photo-columns': PHOTO_COLUMNS[size] } as Record<string, string | number>}
            >
              {photos.map((photo) => (
                <PhotoTile key={`${photo.provider}:${photo.id}`} photo={photo} />
              ))}
            </div>
            <p className="browse-credit">
              {t(provider.noteKey)} {t('photos.hint', { name: provider.name })}
            </p>
          </>
        ) : status === 'done' ? (
          <p className="browse-empty-text">{t('photos.none')}</p>
        ) : !query && !showKeys && status === 'idle' ? (
          <div className="browse-empty">
            <Images size={24} className="browse-empty-icon" aria-hidden="true" />
            <p className="browse-empty-title">{t('photos.search')}</p>
            <p className="browse-empty-desc">
              {t(provider.noteKey)} {t('photos.hint', { name: provider.name })}
            </p>
          </div>
        ) : null}
      </div>

      <BrowseBar
        info={info}
        size={size}
        onSize={setSize}
        page={page}
        pages={query ? pages : 1}
        onPage={(next) => void load(provider, activeQuery || query, next)}
      />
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

/** 选中图形时单击等待多久确认不是双击（双击直接替换选中的图形，不额外插入一张） */
const DOUBLE_CLICK_DELAY = 240;

/** 一张缩略图：滚到附近才去取，取下来放成 blob 地址（页面开着跨源隔离，直接用别处的地址画不出来） */
function PhotoTile({ photo }: { photo: Photo }): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const ref = useRef<HTMLButtonElement>(null);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const near = useNearViewport(ref);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const cancelClick = (): void => {
    if (clickTimer.current) clearTimeout(clickTimer.current);
    clickTimer.current = null;
  };
  useEffect(() => cancelClick, []);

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

  const place = async (targetIds?: readonly NodeId[]): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await insertPhoto(editor, photo, undefined, targetIds);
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
        cancelClick();
        event.dataTransfer.setData(PHOTO_DRAG_TYPE, JSON.stringify(photo));
        event.dataTransfer.effectAllowed = 'copyLink';
      }}
      onClick={(event) => {
        if (event.detail > 1) {
          cancelClick();
          return;
        }
        if (selectedPhotoTargets(editor).length === 0) {
          void place();
          return;
        }
        cancelClick();
        clickTimer.current = setTimeout(() => {
          clickTimer.current = null;
          void place();
        }, DOUBLE_CLICK_DELAY);
      }}
      onDoubleClick={() => {
        cancelClick();
        const targets = selectedPhotoTargets(editor);
        if (targets.length > 0) void place(targets.map((n) => n.id));
      }}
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
