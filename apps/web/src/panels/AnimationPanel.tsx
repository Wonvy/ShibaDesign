import {
  ArrowDown,
  ArrowUp,
  Bold,
  Copy,
  Italic,
  List,
  ListOrdered,
  Play,
  Repeat,
  Strikethrough,
  Trash2,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ANIMATION_KINDS,
  ANIMATION_STARTS,
  CUSTOM_MOTION_EFFECT,
  DEFAULT_TRANSITION,
  DIRECTIONS,
  MAX_REPEAT,
  TEXT_UNITS,
  TRANSITION_EFFECTS,
  UNTIL_CLICK,
  getEffect,
  KEYFRAMES_EFFECT,
  listEffects,
  textDelayOf,
  type AnimationStart,
  type ArtboardNode,
  type Direction,
  type NodeId,
  type SlideAnimation,
  type SlideTransition,
  type TextUnit,
  type TransitionEffect,
} from '@shiba/core';
import { animationTargetOf, isAnimationTarget, patchAnimation, setSlideNotes, type Editor } from '@shiba/editor';
import { openPanelMenu } from '../menus/context';
import { displayName } from '../names';
import { clicksOf, openAnimationPreview, previewStep } from '../present/AnimationPreview';
import { toggleList, toggleWrap } from '../present/notes-format';
import { IconButton, NumberField, Section } from '../ui/controls';
import { toast } from '../ui/toast';
import type { PanelProps } from './registry';
import { SoundFields, SoundRow } from './SoundFields';
import { EffectExpressions } from './EffectExpressions';
import { KeyframeTimeline } from './KeyframeTimeline';
import { SpeedCurveField } from './EasingCurve';

const seconds = (ms: number): number => Math.round(ms / 10) / 100;
const millis = (s: number): number => Math.round(Math.max(0, s) * 1000);

/** 重复次数的选项；"1" 是不重复 */
const REPEAT_CHOICES = ['1', '2', '3', '4', '5', '10', UNTIL_CLICK] as const;

/** 下拉框里的值 → 重复的设置（不重复时去掉字段） */
function parseRepeat(value: string): SlideAnimation['repeat'] {
  if (value === UNTIL_CLICK) return UNTIL_CLICK;
  const n = Math.min(MAX_REPEAT, Math.max(1, Math.round(Number(value))));
  return n > 1 ? n : undefined;
}

/**
 * 下拉框：选一个效果，给选中的对象加一条动画。效果列表直接来自效果注册表。
 * "自定义路径"不是马上加，而是换成画路径的工具，在画布上从对象中心画出来
 */
function AddAnimation({ editor }: { editor: Editor }): ReactNode {
  const { t } = useTranslation();
  const choose = (effect: string): void => {
    if (effect !== CUSTOM_MOTION_EFFECT) {
      editor.commands.run('animation.add', { effect });
      return;
    }
    if (editor.commands.run('animation.drawPath')) toast(t('animation.drawPathHint'));
    else toast(t('animation.drawPathNeedsOne'), 'error');
  };
  return (
    <select
      className="select add-animation"
      aria-label={t('animation.add')}
      value=""
      onChange={(e) => {
        if (e.target.value) choose(e.target.value);
      }}
    >
      <option value="">{t('animation.add')}</option>
      {ANIMATION_KINDS.map((kind) => (
        <optgroup key={kind} label={t(`kind.${kind}`)}>
          {listEffects(kind).map((def) => (
            <option key={def.id} value={def.id}>
              {/* 自定义路径选了之后还要在画布上画，名字后面加省略号 */}
              {t(`effect.${def.id}`)}
              {def.id === CUSTOM_MOTION_EFFECT ? '…' : ''}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/**
 * 一页幻灯片的动画列表，相当于 PPT 的动画窗格：按播放顺序排列，点一条展开它的设置。
 * 左边的数字是"第几次单击时播放"；没有数字的和上面那条属于同一次单击。每段单击一次的文本动画占好几次单击，写成"2–4"。
 */
export function AnimationList(props: {
  editor: Editor;
  slide: ArtboardNode;
  /** 这些对象的动画会被标出来 */
  highlight: ReadonlySet<NodeId>;
}): ReactNode {
  const { editor, slide } = props;
  const { t } = useTranslation();
  const [openId, setOpenId] = useState<string | null>(null);
  // 拖动排序：拖的是哪一条，现在停在哪一条上面（插在它前面还是后面）
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ index: number; after: boolean } | null>(null);
  const animations = slide.deck?.animations ?? [];
  if (animations.length === 0) return <p className="empty-note anim-empty">{t('animation.none')}</p>;

  const update = (id: string, patch: Partial<SlideAnimation>): void => {
    editor.commands.run('animation.update', { slideId: slide.id, id, patch });
  };

  let click = 0;
  return (
    <ol className="anim-list">
      {animations.map((animation, index) => {
        if (animation.start === 'onClick') click += 1;
        const first = click;
        click += clicksOf(editor, animation, animations) - 1;
        // 这条动画占的单击：从哪一次到哪一次（不是"单击时"开始的，第一段跟着上一次单击，从下一次算起）
        const from = animation.start === 'onClick' ? first : first + 1;
        const clicks = click >= from ? (click > from ? `${from}–${click}` : String(from)) : '';
        const def = getEffect(animation.effect);
        const target = editor.store.get(animation.target);
        const active = target !== undefined && isAnimationTarget(editor.store, animation.target);
        const open = openId === animation.id;
        return (
          <li
            key={animation.id}
            className={`anim-item${props.highlight.has(animation.target) ? ' is-related' : ''}${active ? '' : ' is-inactive'}${
              dropAt?.index === index ? (dropAt.after ? ' drop-after' : ' drop-before') : ''
            }`}
            draggable
            onContextMenu={(event) =>
              openPanelMenu(event, editor, 'animation.item', JSON.stringify({ slideId: slide.id, id: animation.id }))
            }
            onDragStart={(event) => {
              setDragId(animation.id);
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', animation.id);
            }}
            onDragOver={(event) => {
              if (!dragId) return;
              event.preventDefault();
              const box = event.currentTarget.getBoundingClientRect();
              setDropAt({ index, after: event.clientY > box.top + box.height / 2 });
            }}
            onDragEnd={() => {
              setDragId(null);
              setDropAt(null);
            }}
            onDrop={(event) => {
              event.preventDefault();
              const from = animations.findIndex((a) => a.id === dragId);
              if (dragId && dropAt && from >= 0) {
                // 插到这一条的前面或后面；拖的那一条先拿出来，后面的位置往前挪一格
                let to = dropAt.index + (dropAt.after ? 1 : 0);
                if (from < to) to -= 1;
                editor.commands.run('animation.move', { slideId: slide.id, id: dragId, to });
              }
              setDragId(null);
              setDropAt(null);
            }}
          >
            <button
              type="button"
              className="anim-row"
              aria-expanded={open}
              onClick={() => setOpenId(open ? null : animation.id)}
            >
              <span className="anim-step">{clicks}</span>
              <span className={`anim-dot kind-${def?.kind ?? 'unknown'}`} aria-hidden="true" />
              <span className="anim-name">{t(`effect.${animation.effect}`)}</span>
              <span className="anim-target">{active && target ? displayName(target, t) : t('animation.missing')}</span>
            </button>
            {open && (
              <div className="anim-detail appearance">
                <div className="prop-row">
                  <span className="prop-label">{t('animation.start')}</span>
                  <div className="prop-controls">
                    <select
                      className="select"
                      aria-label={t('animation.start')}
                      value={animation.start}
                      onChange={(e) => update(animation.id, { start: e.target.value as AnimationStart })}
                    >
                      {ANIMATION_STARTS.map((start) => (
                        <option key={start} value={start}>
                          {t(`start.${start}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {!def?.instant && (
                  <div className="prop-row">
                    <span className="prop-label">{t('animation.duration')}</span>
                    <div className="prop-controls">
                      <NumberField
                        label=""
                        value={seconds(animation.duration)}
                        min={0}
                        max={60}
                        onCommit={(v) => update(animation.id, { duration: millis(v) })}
                      />
                    </div>
                  </div>
                )}
                <div className="prop-row">
                  <span className="prop-label">{t('animation.delay')}</span>
                  <div className="prop-controls">
                    <NumberField
                      label=""
                      value={seconds(animation.delay)}
                      min={0}
                      max={60}
                      onCommit={(v) => update(animation.id, { delay: millis(v) })}
                    />
                  </div>
                </div>
                {animation.effect === KEYFRAMES_EFFECT && <KeyframeTimeline slideId={slide.id} animation={animation} />}
                <SpeedCurveField
                  animation={animation}
                  onChange={(easing) => patchAnimation(editor, slide.id, animation.id, { easing })}
                />
                {!def?.instant && animation.effect !== KEYFRAMES_EFFECT && (
                  <EffectExpressions slideId={slide.id} animation={animation} />
                )}
                <div className="anim-sound">
                  <SoundRow
                    editor={editor}
                    label={t('animation.sound')}
                    hint={t('animation.soundHint')}
                    sound={animation.sound}
                    keep={{
                      value: animation.soundKeep === true,
                      onChange: (value) =>
                        patchAnimation(editor, slide.id, animation.id, { soundKeep: value ? true : undefined }),
                    }}
                    onChange={(sound, mergeKey) =>
                      patchAnimation(
                        editor,
                        slide.id,
                        animation.id,
                        sound ? { sound } : { sound: undefined, soundKeep: undefined },
                        mergeKey,
                      )
                    }
                  />
                </div>
                {def?.directional && (
                  <div className="prop-row">
                    <span className="prop-label">{t('animation.direction')}</span>
                    <div className="prop-controls">
                      <select
                        className="select"
                        aria-label={t('animation.direction')}
                        value={animation.direction ?? 'left'}
                        onChange={(e) => update(animation.id, { direction: e.target.value as Direction })}
                      >
                        {DIRECTIONS.map((direction) => (
                          <option key={direction} value={direction}>
                            {t(`direction.${direction}`)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
                {target?.type === 'text' && def && def.kind !== 'motion' && (
                  <div className="prop-row">
                    <span className="prop-label">{t('animation.textUnit')}</span>
                    <div className="prop-controls">
                      <select
                        className="select"
                        aria-label={t('animation.textUnit')}
                        value={animation.textUnit ?? ''}
                        onChange={(e) => {
                          const unit = (e.target.value || undefined) as TextUnit | undefined;
                          // 换单位时间隔回到这个单位的默认值；每段单击一次只对按段落有用
                          update(animation.id, {
                            textUnit: unit,
                            textDelay: undefined,
                            ...(unit !== 'paragraph' ? { paragraphClick: undefined } : {}),
                          });
                        }}
                      >
                        <option value="">{t('textUnit.whole')}</option>
                        {TEXT_UNITS.map((unit) => (
                          <option key={unit} value={unit}>
                            {t(`textUnit.${unit}`)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
                {target?.type === 'text' && def && def.kind !== 'motion' && animation.textUnit === 'paragraph' && (
                  <label className="check-row anim-check">
                    <input
                      type="checkbox"
                      checked={animation.paragraphClick === true}
                      onChange={(e) => update(animation.id, { paragraphClick: e.target.checked ? true : undefined })}
                    />
                    {t('animation.paragraphClick')}
                  </label>
                )}
                {target?.type === 'text' &&
                  def &&
                  def.kind !== 'motion' &&
                  animation.textUnit &&
                  !(animation.textUnit === 'paragraph' && animation.paragraphClick) && (
                    <div className="prop-row">
                      <span className="prop-label">{t('animation.textDelay')}</span>
                      <div className="prop-controls">
                        <NumberField
                          label=""
                          value={seconds(textDelayOf(animation, animation.textUnit))}
                          min={0}
                          max={10}
                          onCommit={(v) => update(animation.id, { textDelay: millis(v) })}
                        />
                      </div>
                    </div>
                  )}
                {def && !def.instant && (
                  <div className="prop-row">
                    <span className="prop-label">{t('animation.repeat')}</span>
                    <div className="prop-controls">
                      <select
                        className="select"
                        aria-label={t('animation.repeat')}
                        value={String(animation.repeat ?? 1)}
                        onChange={(e) => update(animation.id, { repeat: parseRepeat(e.target.value) })}
                      >
                        {/* 文件里存的次数不在常用的几个里时也列出来 */}
                        {[
                          ...REPEAT_CHOICES,
                          ...(typeof animation.repeat === 'number' &&
                          !(REPEAT_CHOICES as readonly string[]).includes(String(animation.repeat))
                            ? [String(animation.repeat)]
                            : []),
                        ].map((choice) => (
                          <option key={choice} value={choice}>
                            {choice === UNTIL_CLICK
                              ? t('repeat.untilClick')
                              : choice === '1'
                                ? t('repeat.none')
                                : t('repeat.times', { count: Number(choice) })}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
                {def?.kind === 'motion' && (
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={animation.orient === true}
                      onChange={(e) => update(animation.id, { orient: e.target.checked ? true : undefined })}
                    />
                    {t('animation.orient')}
                  </label>
                )}
                {def?.kind === 'motion' && <p className="menu-hint anim-hint">{t('animation.pathHint')}</p>}
                <div className="button-row anim-actions">
                  <IconButton
                    title={t('animation.preview')}
                    disabled={previewStep(editor, slide.id, animation.id) === null}
                    onClick={() => openAnimationPreview(slide.id, animation.id)}
                  >
                    <Play size={15} />
                  </IconButton>
                  <IconButton
                    title={t('animation.moveUp')}
                    disabled={index === 0}
                    onClick={() =>
                      editor.commands.run('animation.move', { slideId: slide.id, id: animation.id, delta: -1 })
                    }
                  >
                    <ArrowUp size={15} />
                  </IconButton>
                  <IconButton
                    title={t('animation.moveDown')}
                    disabled={index === animations.length - 1}
                    onClick={() =>
                      editor.commands.run('animation.move', { slideId: slide.id, id: animation.id, delta: 1 })
                    }
                  >
                    <ArrowDown size={15} />
                  </IconButton>
                  {def?.kind === 'motion' && animation.path && (
                    <IconButton
                      title={t('animation.reversePath')}
                      onClick={() =>
                        editor.commands.run('animation.reversePath', { slideId: slide.id, id: animation.id })
                      }
                    >
                      <Repeat size={15} />
                    </IconButton>
                  )}
                  <IconButton
                    title={t('animation.copyTo')}
                    disabled={!editor.commands.canRun('animation.copyTo', { slideId: slide.id, id: animation.id })}
                    onClick={() => editor.commands.run('animation.copyTo', { slideId: slide.id, id: animation.id })}
                  >
                    <Copy size={15} />
                  </IconButton>
                  <IconButton
                    title={t('animation.remove')}
                    onClick={() => editor.commands.run('animation.remove', { slideId: slide.id, id: animation.id })}
                  >
                    <Trash2 size={15} />
                  </IconButton>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** 选中对象时的动画面板：给它加动画，并显示所在幻灯片的动画列表 */
export function AnimationPanel({ editor, nodes }: PanelProps): ReactNode {
  const found = nodes.map((node) => animationTargetOf(editor.store, node.id)).filter((x) => x !== null);
  const slide = found[0]?.slide;
  if (!slide) return null;
  const highlight = new Set(found.filter((f) => f.slide.id === slide.id).map((f) => f.target.id));
  return (
    <>
      <AddAnimation editor={editor} />
      <AnimationList editor={editor} slide={slide} highlight={highlight} />
    </>
  );
}

/**
 * 这一页的演讲者备注：演示时显示在演讲者视图里。打字时直接写进文档，一次编辑（从点进去到离开）是一步撤销
 */
/**
 * 演讲者备注：一个文本框，上面一排格式按钮（粗体、斜体、删除线、项目列表、编号列表）。
 * 格式按 notes-format.ts 的简单写法存进文字里（**粗体** 这样），演讲者视图里按格式显示。
 * 按钮按下时不抢文本框的焦点，所以和打字是同一段撤销
 */
export function SlideNotes({ editor, slide }: { editor: Editor; slide: ArtboardNode }): ReactNode {
  const { t } = useTranslation();
  const mergeKey = useRef<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  /** 按了格式按钮以后要恢复的选区（文字改了以后浏览器会把光标放到最后） */
  const pending = useRef<{ start: number; end: number } | null>(null);
  const notes = slide.deck?.notes ?? '';
  useLayoutEffect(() => {
    const range = pending.current;
    if (!range || !area.current) return;
    pending.current = null;
    area.current.setSelectionRange(range.start, range.end);
  }, [notes]);
  const finish = (): void => {
    if (!mergeKey.current) return;
    mergeKey.current = null;
    editor.store.sealHistory();
  };
  const format = (
    apply: (text: string, start: number, end: number) => { text: string; start: number; end: number },
  ) => {
    const el = area.current;
    if (!el) return;
    if (document.activeElement !== el) {
      el.focus();
      mergeKey.current ??= editor.newMergeKey('notes');
    }
    const result = apply(el.value, el.selectionStart, el.selectionEnd);
    pending.current = { start: result.start, end: result.end };
    setSlideNotes(editor, slide.id, result.text, mergeKey.current ?? undefined);
  };
  const tools: { key: string; icon: ReactNode; run: () => void }[] = [
    { key: 'bold', icon: <Bold size={14} />, run: () => format((x, s, e) => toggleWrap(x, s, e, '**')) },
    { key: 'italic', icon: <Italic size={14} />, run: () => format((x, s, e) => toggleWrap(x, s, e, '*')) },
    { key: 'strike', icon: <Strikethrough size={14} />, run: () => format((x, s, e) => toggleWrap(x, s, e, '~~')) },
    { key: 'bullets', icon: <List size={14} />, run: () => format((x, s, e) => toggleList(x, s, e, 'ul')) },
    { key: 'numbers', icon: <ListOrdered size={14} />, run: () => format((x, s, e) => toggleList(x, s, e, 'ol')) },
  ];
  return (
    <div className="slide-notes-box">
      <div className="slide-notes-tools" role="toolbar" aria-label={t('notes.format')}>
        {tools.map((tool) => (
          <button
            key={tool.key}
            type="button"
            className="icon-btn"
            title={t(`notes.${tool.key}`)}
            aria-label={t(`notes.${tool.key}`)}
            // 按下时不让文本框失去焦点：选区还在，也还是同一段撤销
            onMouseDown={(event) => event.preventDefault()}
            onClick={tool.run}
          >
            {tool.icon}
          </button>
        ))}
      </div>
      <textarea
        ref={area}
        className="slide-notes"
        aria-label={t('presenterView.notes')}
        placeholder={t('presenterView.notesPlaceholder')}
        value={notes}
        onFocus={() => {
          mergeKey.current ??= editor.newMergeKey('notes');
        }}
        onChange={(e) => setSlideNotes(editor, slide.id, e.target.value, mergeKey.current ?? undefined)}
        onBlur={finish}
      />
    </div>
  );
}

/** 刚打开自动翻页时停几秒 */
const DEFAULT_ADVANCE = 5000;

/** 没有选中任何对象时显示的幻灯片设置：这一页的切换效果、自动翻页、演讲者备注，以及完整的动画列表 */
export function SlidePanel({ editor, slide }: { editor: Editor; slide: ArtboardNode }): ReactNode {
  const { t } = useTranslation();
  const transition = slide.deck?.transition ?? DEFAULT_TRANSITION;
  const set = (patch: Partial<SlideTransition>): void => {
    editor.commands.run('slide.setTransition', { slideId: slide.id, transition: { ...transition, ...patch } });
  };
  const advance = slide.deck?.advance;
  const setAdvance = (value: number | null): void => {
    editor.commands.run('slide.setAdvance', { slideId: slide.id, advance: value });
  };

  return (
    <>
      <div className="inspector-header">{displayName(slide, t)}</div>
      <Section title={t('transition.label')}>
        <div className="appearance">
          <div className="prop-row">
            <span className="prop-label">{t('transition.effect')}</span>
            <div className="prop-controls">
              <select
                className="select"
                aria-label={t('transition.effect')}
                value={transition.effect}
                onChange={(e) => set({ effect: e.target.value as TransitionEffect })}
              >
                {TRANSITION_EFFECTS.map((effect) => (
                  <option key={effect} value={effect}>
                    {t(`transition.${effect}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {transition.effect !== 'none' && (
            <div className="prop-row">
              <span className="prop-label">{t('animation.duration')}</span>
              <div className="prop-controls">
                <NumberField
                  label=""
                  value={seconds(transition.duration)}
                  min={0}
                  max={10}
                  onCommit={(v) => set({ duration: millis(v) })}
                />
              </div>
            </div>
          )}
          {transition.effect === 'push' && (
            <div className="prop-row">
              <span className="prop-label">{t('animation.direction')}</span>
              <div className="prop-controls">
                <select
                  className="select"
                  aria-label={t('animation.direction')}
                  value={transition.direction ?? 'right'}
                  onChange={(e) => set({ direction: e.target.value as Direction })}
                >
                  {DIRECTIONS.map((direction) => (
                    <option key={direction} value={direction}>
                      {t(`direction.${direction}`)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>
        {transition.effect === 'smooth' && <p className="menu-hint smooth-hint">{t('transition.smoothHint')}</p>}
        <div className="appearance slide-advance">
          <div className="prop-row">
            <span className="prop-label">{t('slide.advance')}</span>
            <div className="prop-controls">
              <input
                type="checkbox"
                className="advance-check"
                aria-label={t('slide.advance')}
                checked={advance !== undefined}
                onChange={(e) => setAdvance(e.target.checked ? DEFAULT_ADVANCE : null)}
              />
              <NumberField
                label=""
                value={seconds(advance ?? DEFAULT_ADVANCE)}
                min={0}
                max={3600}
                suffix={t('slide.seconds')}
                disabled={advance === undefined}
                onCommit={(v) => setAdvance(millis(v))}
              />
            </div>
          </div>
        </div>
        <p className="menu-hint smooth-hint">{t('slide.advanceHint')}</p>
        <label className="check-row slide-loop">
          <input
            type="checkbox"
            checked={editor.store.root.type === 'page' && editor.store.root.loop === true}
            onChange={(e) => editor.commands.run('present.loop', { loop: e.target.checked })}
          />
          {t('present.loop')}
        </label>
        <p className="menu-hint smooth-hint">{t('present.loopHint')}</p>
      </Section>
      <Section title={t('sound.section')}>
        <SoundFields editor={editor} slide={slide} />
      </Section>
      <Section title={t('presenterView.notes')}>
        <SlideNotes key={slide.id} editor={editor} slide={slide} />
      </Section>
      <Section title={t('panel.animation')}>
        <AnimationList editor={editor} slide={slide} highlight={new Set()} />
      </Section>
    </>
  );
}
