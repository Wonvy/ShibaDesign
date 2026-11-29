import {
  DEFAULT_ANIMATION_DURATION,
  IDENTITY,
  MAX_SLIDE_ADVANCE,
  ancestors,
  multiply,
  artboards,
  createId,
  getEffect,
  reverseMotionPath,
  type ArtboardNode,
  type DocStore,
  type Matrix,
  type NodeId,
  type SceneNode,
  type SlideAnimation,
  type SlideTransition,
  type SoundRef,
  type Subpath,
  type Transaction,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Command } from './command';

/**
 * 幻灯片动画的编辑命令。动画存在所属幻灯片（画板）的 deck 里，所以每次修改都是改那个画板节点，
 * 自然也就进了撤销历史。
 */

/** 一个节点所在的幻灯片，以及它在这一页上对应的"图层"：幻灯片的直接子节点 */
export function slideLayerOf(store: DocStore, id: NodeId): { slide: ArtboardNode; layer: SceneNode } | null {
  const node = store.get(id);
  if (!node || node.type === 'artboard' || node.type === 'page') return null;
  const chain = [node, ...ancestors(store, id)];
  const index = chain.findIndex((n) => n.type === 'artboard');
  const slide = chain[index];
  const layer = chain[index - 1];
  if (!slide || slide.type !== 'artboard' || !slide.deck || !layer) return null;
  return { slide, layer };
}

/**
 * 动画作用在哪个对象上：幻灯片的直接子对象，或者编组、画框里面的对象（编译时把外面那一层拆开，见 compile.ts）。
 * 拆不开的时候动画加在最外层的那个对象上：在有蒙版的编组里（蒙版和被遮的内容一起画）、在会滚动的画框里。
 * 返回所在的幻灯片、这一页上对应的图层（直接子对象）和动画的目标
 */
export function animationTargetOf(
  store: DocStore,
  id: NodeId,
): { slide: ArtboardNode; layer: SceneNode; target: SceneNode } | null {
  const found = slideLayerOf(store, id);
  const node = store.get(id);
  if (!found || !node) return null;
  if (node.id === found.layer.id) return { ...found, target: node };
  if (found.layer.type === 'frame' && found.layer.scroll) return { ...found, target: found.layer };
  for (let up = node.parent ? store.get(node.parent) : undefined; up && up.id !== found.slide.id;) {
    if (up.type === 'group' && up.mask) return { ...found, target: found.layer };
    up = up.parent ? store.get(up.parent) : undefined;
  }
  return { ...found, target: node };
}

/** 这个对象能不能直接当动画的目标（动画列表里不是灰的） */
export function isAnimationTarget(store: DocStore, id: NodeId): boolean {
  return animationTargetOf(store, id)?.target.id === id;
}

/** 对象的本地坐标 → 所在幻灯片的坐标（直接子对象就是它自己的变换，里面的再乘上外面几层的） */
export function slideTransformOf(store: DocStore, id: NodeId): Matrix | null {
  let node = store.get(id);
  let m: Matrix | null = null;
  while (node && node.type !== 'artboard') {
    m = m ? multiply(node.transform, m) : node.transform;
    node = node.parent ? store.get(node.parent) : undefined;
  }
  return node ? (m ?? IDENTITY) : null;
}

function setAnimations(tx: Transaction, slide: ArtboardNode, animations: readonly SlideAnimation[]): void {
  if (!slide.deck) return;
  const { animations: _previous, ...rest } = slide.deck;
  // 没有动画时把字段去掉，文档里不留空数组
  tx.update(slide.id, { deck: animations.length > 0 ? { ...rest, animations } : rest });
}

function slideById(store: DocStore, id: NodeId): ArtboardNode | null {
  const node = store.get(id);
  return node?.type === 'artboard' && node.deck ? node : null;
}

/**
 * 给选中的对象各加一条动画，排在所在幻灯片动画列表的末尾。
 * 动作路径效果带上路径：给了 path 就用它（自定义路径画完时），否则用效果的预设路径；两样都没有的（自定义路径）不加
 */
export const addAnimation: Command<{ effect: string; path?: Subpath }> = {
  id: 'animation.add',
  enabled: (editor, args) => {
    const def = getEffect(args.effect);
    if (!def || (def.kind === 'motion' && !args.path && !def.defaultPath)) return false;
    return editor.selection.some((id) => slideLayerOf(editor.store, id) !== null);
  },
  run(editor, { effect, path }) {
    const { store } = editor;
    const def = getEffect(effect);
    if (!def) return;
    if (def.kind === 'motion' && !path && !def.defaultPath) return;
    const targets = new Map<NodeId, NodeId[]>();
    for (const id of editor.selection) {
      const found = animationTargetOf(store, id);
      if (!found) continue;
      const list = targets.get(found.slide.id) ?? [];
      if (!list.includes(found.target.id)) list.push(found.target.id);
      targets.set(found.slide.id, list);
    }
    store.transact('add animation', (tx) => {
      for (const [slideId, layers] of targets) {
        const slide = slideById(store, slideId);
        if (!slide) continue;
        const added = layers.map((target, i): SlideAnimation => ({
          id: createId(),
          target,
          effect,
          // 一次给多个对象加动画时，它们一起播放
          start: i === 0 ? 'onClick' : 'withPrevious',
          duration: DEFAULT_ANIMATION_DURATION,
          delay: 0,
          // 进入默认从左边来，退出默认往右边去，连起来是一个从左到右的动线
          ...(def.directional ? { direction: def.kind === 'exit' ? ('right' as const) : ('left' as const) } : {}),
          ...(def.kind === 'motion'
            ? { path: path ?? def.defaultPath!({ width: slide.size[0], height: slide.size[1] }) }
            : {}),
          // 关键帧效果：带上默认的几帧和时长
          ...(def.defaultKeyframes ? def.defaultKeyframes() : {}),
        }));
        setAnimations(tx, slide, [...(slide.deck!.animations ?? []), ...added]);
      }
    });
    store.sealHistory();
  },
};

export const updateAnimation: Command<{ slideId: NodeId; id: string; patch: Partial<SlideAnimation> }> = {
  id: 'animation.update',
  run(editor, { slideId, id, patch }) {
    const slide = slideById(editor.store, slideId);
    if (!slide) return;
    const { id: _id, target: _target, ...safe } = patch;
    editor.store.transact('update animation', (tx) =>
      setAnimations(
        tx,
        slide,
        (slide.deck!.animations ?? []).map((a) => (a.id === id ? { ...a, ...safe } : a)),
      ),
    );
    editor.store.sealHistory();
  },
};

export const removeAnimation: Command<{ slideId: NodeId; id: string }> = {
  id: 'animation.remove',
  run(editor, { slideId, id }) {
    const slide = slideById(editor.store, slideId);
    if (!slide) return;
    editor.store.transact('remove animation', (tx) =>
      setAnimations(
        tx,
        slide,
        (slide.deck!.animations ?? []).filter((a) => a.id !== id),
      ),
    );
    editor.store.sealHistory();
  },
};

/**
 * 在动画列表里挪一条动画：delta 是上移（-1）或下移（1）一格；to 是直接挪到第几个（动画面板里拖动排序），
 * 两个都给时按 to
 */
export const moveAnimation: Command<{ slideId: NodeId; id: string; delta?: -1 | 1; to?: number }> = {
  id: 'animation.move',
  // 已经在最上面（最下面）时上移（下移）不能用：右键菜单里显示成灰的
  enabled: (editor, args) => {
    const list = slideById(editor.store, args.slideId)?.deck?.animations ?? [];
    const from = list.findIndex((a) => a.id === args.id);
    const target = args.to ?? from + (args.delta ?? 0);
    return from >= 0 && target >= 0 && target < list.length && target !== from;
  },
  run(editor, { slideId, id, delta, to }) {
    const slide = slideById(editor.store, slideId);
    if (!slide) return;
    const list = [...(slide.deck!.animations ?? [])];
    const from = list.findIndex((a) => a.id === id);
    const target = to ?? from + (delta ?? 0);
    if (from < 0 || target < 0 || target >= list.length || target === from) return;
    const [moved] = list.splice(from, 1);
    list.splice(target, 0, moved!);
    editor.store.transact('move animation', (tx) => setAnimations(tx, slide, list));
    editor.store.sealHistory();
  },
};

/** 选中的对象里，能接收这条动画的：各自所在幻灯片上的"图层"（直接子节点），去掉重复的和这条动画自己的对象 */
function copyTargets(editor: Editor, animation: SlideAnimation): Map<NodeId, NodeId[]> {
  const targets = new Map<NodeId, NodeId[]>();
  for (const id of editor.selection) {
    const found = animationTargetOf(editor.store, id);
    if (!found || found.target.id === animation.target) continue;
    const list = targets.get(found.slide.id) ?? [];
    if (!list.includes(found.target.id)) list.push(found.target.id);
    targets.set(found.slide.id, list);
  }
  return targets;
}

/**
 * 把一条动画复制给选中的其他对象（PPT 的"动画刷"）：效果、时长、延迟、方向、动作路径都一样，排在各自那一页的最后。
 * 第一个照原来的"开始"方式，其余的和它一起播（和一次给几个对象加动画一样）
 */
export const copyAnimationTo: Command<{ slideId: NodeId; id: string }> = {
  id: 'animation.copyTo',
  enabled: (editor, args) => {
    const animation = slideById(editor.store, args.slideId)?.deck?.animations?.find((a) => a.id === args.id);
    return !!animation && copyTargets(editor, animation).size > 0;
  },
  run(editor, { slideId, id }) {
    const { store } = editor;
    const animation = slideById(store, slideId)?.deck?.animations?.find((a) => a.id === id);
    if (!animation) return;
    const targets = copyTargets(editor, animation);
    if (targets.size === 0) return;
    store.transact('copy animation', (tx) => {
      for (const [targetSlide, layers] of targets) {
        const slide = slideById(store, targetSlide);
        if (!slide) continue;
        const copies = layers.map((target, i): SlideAnimation => ({
          ...animation,
          id: createId(),
          target,
          start: i === 0 ? animation.start : 'withPrevious',
        }));
        setAnimations(tx, slide, [...(slide.deck!.animations ?? []), ...copies]);
      }
    });
    store.sealHistory();
  },
};

/**
 * 改一条动画的动作路径。在画布上拖路径的手柄时连续调用，同一次拖动传同一个 mergeKey，松手时调用方 sealHistory
 */
export function setAnimationPath(editor: Editor, slideId: NodeId, id: string, path: Subpath, mergeKey?: string): void {
  const slide = slideById(editor.store, slideId);
  if (!slide) return;
  editor.store.transact(
    'motion path',
    (tx) =>
      setAnimations(
        tx,
        slide,
        (slide.deck!.animations ?? []).map((a) => (a.id === id ? { ...a, path } : a)),
      ),
    { mergeKey },
  );
}

/** 让动作路径反过来走 */
export const reverseAnimationPath: Command<{ slideId: NodeId; id: string }> = {
  id: 'animation.reversePath',
  run(editor, { slideId, id }) {
    const animation = slideById(editor.store, slideId)?.deck?.animations?.find((a) => a.id === id);
    if (!animation?.path) return;
    setAnimationPath(editor, slideId, id, reverseMotionPath(animation.path));
    editor.store.sealHistory();
  },
};

/** 开始在画布上画自定义的动作路径：只选了一个幻灯片上的对象时可用，换成画路径的工具（见 tools/motion-path.ts） */
export const drawAnimationPath: Command = {
  id: 'animation.drawPath',
  enabled: (editor) =>
    editor.selection.length === 1 &&
    slideLayerOf(editor.store, editor.selection[0]!) !== null &&
    editor.tools.has('motion-path'),
  run(editor) {
    editor.setTool('motion-path');
  },
};

/**
 * 改一页的演讲者备注。打字时每次输入调用一次，同一次编辑传同一个 mergeKey，合成一步撤销；编辑结束时调用方 sealHistory
 */
export function setSlideNotes(editor: Editor, slideId: NodeId, notes: string, mergeKey?: string): void {
  const slide = slideById(editor.store, slideId);
  if (!slide || slide.deck!.notes === notes) return;
  editor.store.transact('slide notes', (tx) => tx.update(slide.id, { deck: { ...slide.deck!, notes } }), {
    mergeKey,
  });
}

/** 设置进入某一页时的切换效果；effect 为 none 时去掉这个字段 */
export const setTransition: Command<{ slideId?: NodeId; slideIds?: readonly NodeId[]; transition: SlideTransition }> = {
  id: 'slide.setTransition',
  run(editor, { slideId, slideIds, transition }) {
    // 幻灯片条里多选了几页时一起设（一步撤销）
    const slides = [...(slideIds ?? []), ...(slideId ? [slideId] : [])]
      .filter((id, i, all) => all.indexOf(id) === i)
      .flatMap((id) => slideById(editor.store, id) ?? []);
    if (slides.length === 0) return;
    editor.store.transact('set transition', (tx) => {
      for (const slide of slides) {
        const { transition: _previous, ...rest } = slide.deck!;
        tx.update(slide.id, { deck: transition.effect === 'none' ? rest : { ...rest, transition } });
      }
    });
    editor.store.sealHistory();
  },
};

/** 自动翻页：这一页的动画都播完以后停多少毫秒翻到下一页；null 去掉（不自动翻页）。一步撤销 */
export const setSlideAdvance: Command<{ slideId: NodeId; advance: number | null }> = {
  id: 'slide.setAdvance',
  run(editor, { slideId, advance }) {
    const slide = slideById(editor.store, slideId);
    if (!slide) return;
    const { advance: _previous, ...rest } = slide.deck!;
    const value = advance === null ? null : Math.round(Math.min(MAX_SLIDE_ADVANCE, Math.max(0, advance)));
    if ((slide.deck!.advance ?? null) === value) return;
    editor.store.transact('slide advance', (tx) =>
      tx.update(slide.id, { deck: value === null ? rest : { ...rest, advance: value } }),
    );
    editor.store.sealHistory();
  },
};

/** 演示时循环播放（整个演示稿）：打开、关上；loop 省略时切换。一步撤销 */
export const setPresentationLoop: Command<{ loop?: boolean } | undefined> = {
  id: 'present.loop',
  run(editor, args) {
    const root = editor.store.root;
    if (root.type !== 'page') return;
    const next = args?.loop ?? root.loop !== true;
    if ((root.loop === true) === next) return;
    const { loop: _previous, ...rest } = root;
    editor.store.transact('presentation loop', (tx) => tx.replace(next ? { ...rest, loop: true } : rest));
    editor.store.sealHistory();
  },
};

/** 声音的音量夹在 0–1 之间，1 的时候不写 */
function tidySound(sound: SoundRef): SoundRef {
  const volume = Math.min(1, Math.max(0, sound.volume ?? 1));
  return volume === 1 ? { assetId: sound.assetId } : { assetId: sound.assetId, volume };
}

/** 这一页的声音（旁白、音效）：这一页出现时放一遍；sound 为 null 时去掉。一步撤销（拖音量时传 mergeKey） */
export const setSlideSound: Command<{ slideId: NodeId; sound: SoundRef | null; mergeKey?: string }> = {
  id: 'slide.setSound',
  enabled: (editor, args) => !!args && slideById(editor.store, args.slideId) !== null,
  run(editor, { slideId, sound, mergeKey }) {
    const slide = slideById(editor.store, slideId);
    if (!slide) return;
    const { sound: _previous, ...rest } = slide.deck!;
    editor.store.transact(
      'slide sound',
      (tx) => tx.update(slide.id, { deck: sound ? { ...rest, sound: tidySound(sound) } : rest }),
      mergeKey ? { mergeKey } : undefined,
    );
    if (!mergeKey) editor.store.sealHistory();
  },
};

/** 背景音乐（整个演示稿，从头放到尾、循环）；sound 为 null 时去掉。一步撤销 */
export const setSoundtrack: Command<{ sound: SoundRef | null; mergeKey?: string }> = {
  id: 'present.setSoundtrack',
  run(editor, { sound, mergeKey }) {
    const root = editor.store.root;
    if (root.type !== 'page') return;
    const { soundtrack: _previous, ...rest } = root;
    editor.store.transact(
      'soundtrack',
      (tx) => tx.replace(sound ? { ...rest, soundtrack: tidySound(sound) } : rest),
      mergeKey ? { mergeKey } : undefined,
    );
    if (!mergeKey) editor.store.sealHistory();
  },
};

/**
 * 清掉已经没有意义的动画：对象被删了，或者被挪到了别的幻灯片上。
 * 删除对象、跨画板拖动之后调用，和那次操作放在同一个事务里，所以撤销时动画会一起回来。
 */
export function pruneAnimations(tx: Transaction, store: DocStore): void {
  for (const slide of artboards(store)) {
    const list = slide.deck?.animations;
    if (!list || list.length === 0) continue;
    const kept = list.filter((a) => slideLayerOf(store, a.target)?.slide.id === slide.id);
    if (kept.length !== list.length) setAnimations(tx, slide, kept);
  }
}
