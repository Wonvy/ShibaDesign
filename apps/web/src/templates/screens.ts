import {
  DocStore,
  IDENTITY,
  createNode,
  instanceNodes,
  nextSeq,
  translation,
  type AutoLayout,
  type DocumentData,
  type Effect,
  type Fill,
  type GradientFill,
  type ItemLayoutSizing,
  type NodeId,
  type NodeType,
  type SceneNode,
  type SolidFill,
  type Stroke,
  type TextAlign,
  type TextRole,
  type TextStyle,
} from '@shiba/core';
import { colorOf, hex, textOf, theme, type, type TemplateDef, type Theme, type Translate } from './kit';

/**
 * 界面模板：设置页（手机）、卡片列表、仪表盘（桌面）、落地页（网页）。
 *
 * 整页都用自动布局搭：外层一个画框占满画板，里面一层层横排竖排，宽度大多是"填满"。改文字、加一行、
 * 改间距，别的东西自己让开。重复出现的东西（开关、项目卡片、数据卡片、特性）做成组件，主组件放在画板右边，
 * 每处放一个实例，实例里改文字和颜色（记成覆盖），改主组件的样子所有实例一起变。
 *
 * 位置只是估的：模板在编辑器外面生成，没有经过自动布局的整理器。打开时（files.ts 的 startFrom）和
 * 画预览图时按实际的字体重新排一次。
 */

/** 子对象在自动布局里宽度填满、高度固定（或者跟着内容） */
const FILL_W: ItemLayoutSizing = { h: 'fill', v: 'fixed' };
/** 宽高都填满 */
const FILL: ItemLayoutSizing = { h: 'fill', v: 'fill' };
/** 主组件放在画板右边多远 */
const ASIDE = 80;
const WHITE: SolidFill = { type: 'solid', color: hex('#ffffff') };

function solidOf(value: string, a = 1): SolidFill {
  return { type: 'solid', color: hex(value, a) };
}

/** 上右下左的内边距；一个数时四边一样，两个数时是上下、左右 */
type Padding = number | readonly [number, number] | readonly [number, number, number, number];

/** 自动布局的参数：默认靠上靠左，宽度固定，高度包住内容 */
function flow(direction: 'horizontal' | 'vertical', gap: number, padding: Padding, more: Partial<AutoLayout> = {}) {
  const p: readonly [number, number, number, number] =
    typeof padding === 'number'
      ? [padding, padding, padding, padding]
      : padding.length === 2
        ? [padding[0], padding[1], padding[0], padding[1]]
        : padding;
  const layout: AutoLayout = {
    direction,
    gap,
    padding: p,
    justify: 'start',
    align: 'start',
    sizing: { h: 'fixed', v: 'hug' },
    ...more,
  };
  return layout;
}

/** 包住内容的画框（按钮、标签） */
const HUG = { sizing: { h: 'hug', v: 'hug' } } as const;
/** 宽高都固定的画框（占满画板的外层） */
const FIXED = { sizing: { h: 'fixed', v: 'fixed' } } as const;

interface FrameSpec {
  name?: string;
  at?: readonly [number, number];
  size: readonly [number, number];
  fill?: Fill | null;
  stroke?: Stroke | null;
  radius?: number;
  clip?: boolean;
  layout?: AutoLayout;
  item?: ItemLayoutSizing;
  effects?: readonly Effect[];
}

interface TextSpec {
  role: TextRole;
  color: SolidFill;
  /** 固定宽度（会折行）。省略时宽度跟着文字走；宽度填满时随便给一个，排的时候会改 */
  width?: number;
  align?: TextAlign;
  item?: ItemLayoutSizing;
  at?: readonly [number, number];
  /** 和文字样式不一样的地方（大数字、大标题）。有的话不链接文字样式 */
  style?: Partial<TextStyle>;
}

interface ShapeSpec {
  at?: readonly [number, number];
  radius?: number;
  stroke?: Stroke | null;
  item?: ItemLayoutSizing;
  effects?: readonly Effect[];
}

/**
 * 搭界面用的小工具：每个节点一建好就放进文档，后建的层序在上面、序号往后排。
 * 返回节点的 id，当后面节点的父节点用
 */
class Builder {
  readonly store = DocStore.create();
  constructor(readonly look: Theme) {
    this.store.transact('template', (tx) => {
      tx.update(this.store.root.id, { colorStyles: look.colors, textStyles: look.texts });
    });
  }

  private add(node: SceneNode): NodeId {
    this.store.transact('template', (tx) => tx.create(node));
    return node.id;
  }

  private place(parent: NodeId, type: NodeType) {
    return { parent, index: this.store.indexOnTop(parent), seq: nextSeq(this.store, type) };
  }

  /** 画板：页面上最左边的一张，不是幻灯片 */
  board(size: readonly [number, number], fill: SolidFill | GradientFill): NodeId {
    return this.add(createNode('artboard', { ...this.place(this.store.root.id, 'artboard'), size, fill, deck: null }));
  }

  frame(parent: NodeId, spec: FrameSpec): NodeId {
    return this.add(
      createNode('frame', {
        ...this.place(parent, 'frame'),
        ...(spec.name ? { name: spec.name } : {}),
        transform: translation(...(spec.at ?? [0, 0])),
        size: spec.size,
        fill: spec.fill ?? null,
        stroke: spec.stroke ?? null,
        cornerRadius: spec.radius ?? 0,
        clip: spec.clip ?? false,
        ...(spec.layout ? { layout: spec.layout } : {}),
        ...(spec.item ? { layoutSizing: spec.item } : {}),
        ...(spec.effects ? { effects: spec.effects } : {}),
      }),
    );
  }

  text(parent: NodeId, text: string, spec: TextSpec): NodeId {
    const def = textOf(this.look, spec.role);
    const fixed = spec.width !== undefined || spec.item?.h === 'fill';
    return this.add(
      createNode('text', {
        ...this.place(parent, 'text'),
        transform: translation(...(spec.at ?? [0, 0])),
        size: [fixed ? (spec.width ?? 100) : 0, 0],
        text,
        style: spec.style ? { ...def.style, ...spec.style } : def.style,
        align: spec.align ?? 'left',
        sizing: fixed ? 'fixed' : 'auto',
        fill: spec.color,
        ...(spec.style ? {} : { textStyle: def.id }),
        ...(spec.item ? { layoutSizing: spec.item } : {}),
      }),
    );
  }

  shape(parent: NodeId, kind: 'rect' | 'ellipse', size: readonly [number, number], fill: Fill, spec: ShapeSpec = {}) {
    const common = {
      transform: translation(...(spec.at ?? [0, 0])),
      size,
      fill,
      stroke: spec.stroke ?? null,
      ...(spec.item ? { layoutSizing: spec.item } : {}),
      ...(spec.effects ? { effects: spec.effects } : {}),
    };
    return this.add(
      kind === 'rect'
        ? createNode('rect', { ...this.place(parent, 'rect'), ...common, cornerRadius: spec.radius ?? 0 })
        : createNode('ellipse', { ...this.place(parent, 'ellipse'), ...common }),
    );
  }

  /** 主组件：页面上（画板外面）的一个编组，build 往里面放内容 */
  component(name: string, at: readonly [number, number], build: (group: NodeId) => void): NodeId {
    const id = this.add(
      createNode('group', {
        ...this.place(this.store.root.id, 'group'),
        name,
        transform: translation(...at),
        component: true,
      }),
    );
    build(id);
    return id;
  }

  /**
   * 放一个组件实例。patches 按主组件里节点的 id 改实例里对应的副本（文字、颜色、位置），
   * 改了的属性记成覆盖，以后主组件变了也保留
   */
  instance(main: NodeId, parent: NodeId, patches: ReadonlyMap<NodeId, Partial<SceneNode>> = new Map()): NodeId {
    const nodes = instanceNodes(this.store, main, {
      parent,
      index: this.store.indexOnTop(parent),
      transform: IDENTITY,
      seq: nextSeq(this.store, 'group'),
    });
    this.store.transact('template', (tx) => {
      for (const node of nodes) {
        const patch = node.source ? patches.get(node.source) : undefined;
        tx.create(patch ? ({ ...node, ...patch, overrides: Object.keys(patch).sort() } as SceneNode) : node);
      }
    });
    return nodes[0]!.id;
  }

  done(): DocumentData {
    return this.store.toJSON();
  }
}

/** 一个按钮：包住内容的横排画框，一段居中的字 */
function button(
  b: Builder,
  parent: NodeId,
  label: string,
  fill: SolidFill,
  color: SolidFill,
  padding: Padding,
  role: TextRole = 'caption',
  stroke: Stroke | null = null,
): NodeId {
  const id = b.frame(parent, {
    size: [120, 40],
    fill,
    stroke,
    radius: 8,
    layout: flow('horizontal', 8, padding, { ...HUG, align: 'center', justify: 'center' }),
  });
  b.text(id, label, { role, color });
  return id;
}

const shadow = (y: number, blur: number, alpha: number): Effect => ({
  type: 'dropShadow',
  color: hex('#000000', alpha),
  x: 0,
  y,
  blur,
  spread: 0,
});

/**
 * 设置页（手机）：分组的列表，每组是一张圆角卡片，卡片里一行一项。卡片的底色是分隔线的颜色、行与行之间留 1，
 * 所以分隔线是排出来的，加一行减一行都不用管。开关是组件，"深色模式"那个实例覆盖成关着的样子
 */
export const SETTINGS: TemplateDef = {
  id: 'settings',
  slides: false,
  category: 'ui',
  ui: true,
  build(t) {
    const s = (key: string): string => t(`template.sample.${key}`);
    const look = theme(
      t,
      { background: hex('#f2f2f7'), text: hex('#111827'), accent: hex('#2563eb'), muted: hex('#6b7280') },
      {
        title: type('Inter', 'Noto Sans SC', 32, 700, 1.2),
        subtitle: type('Inter', 'Noto Sans SC', 17, 700, 1.3),
        body: type('Inter', 'Noto Sans SC', 16, 400, 1.4),
        caption: type('Inter', 'Noto Sans SC', 13, 400, 1.4),
      },
    );
    const b = new Builder(look);
    const W = 393;
    const inner = W - 32;
    const board = b.board([W, 852], colorOf(look, 'background'));
    const muted = colorOf(look, 'muted');
    const text = colorOf(look, 'text');

    // 开关：轨道加一个带投影的圆钮，打开时是强调色
    let track = '';
    let knob = '';
    const toggle = b.component(s('settingsToggle'), [W + ASIDE, 72], (group) => {
      track = b.shape(group, 'rect', [51, 31], colorOf(look, 'accent'), { radius: 15.5 });
      knob = b.shape(group, 'ellipse', [27, 27], WHITE, { at: [22, 2], effects: [shadow(2, 4, 0.2)] });
    });

    const page = b.frame(board, {
      at: [16, 72],
      size: [inner, 700],
      layout: flow('vertical', 28, 0),
    });
    b.text(page, s('settingsTitle'), { role: 'title', color: text, item: FILL_W, width: inner });

    const section = (label: string): NodeId => {
      const id = b.frame(page, { size: [inner, 100], item: FILL_W, layout: flow('vertical', 8, 0) });
      b.text(id, label, { role: 'caption', color: muted, item: FILL_W, width: inner });
      return b.frame(id, {
        size: [inner, 52],
        fill: solidOf('#e5e7eb'),
        radius: 12,
        clip: true,
        item: FILL_W,
        layout: flow('vertical', 1, 0),
      });
    };
    /** 一行：左边一段字填满，右边的东西靠右 */
    const row = (card: NodeId, label: string, color = text): NodeId => {
      const id = b.frame(card, {
        size: [inner, 52],
        fill: WHITE,
        item: FILL_W,
        layout: flow('horizontal', 8, [0, 16], { align: 'center', sizing: { h: 'fixed', v: 'fixed' } }),
      });
      b.text(id, label, { role: 'body', color, item: FILL_W, width: 200 });
      return id;
    };
    const chevron = (parent: NodeId): void => {
      b.text(parent, '›', { role: 'subtitle', color: solidOf('#c4c4c7') });
    };

    // 账号：头像（名字的第一个字）、名字和邮箱
    const account = section(s('settingsAccount'));
    const profile = b.frame(account, {
      size: [inner, 72],
      fill: WHITE,
      item: FILL_W,
      layout: flow('horizontal', 12, [12, 16], { align: 'center' }),
    });
    const avatar = b.frame(profile, {
      size: [48, 48],
      fill: solidOf('#dbeafe'),
      radius: 24,
      layout: flow('horizontal', 0, 0, { align: 'center', justify: 'center', sizing: { h: 'fixed', v: 'fixed' } }),
    });
    b.text(avatar, s('settingsInitial'), { role: 'subtitle', color: colorOf(look, 'accent') });
    const who = b.frame(profile, { size: [240, 44], item: FILL_W, layout: flow('vertical', 2, 0) });
    b.text(who, s('settingsName'), { role: 'subtitle', color: text, item: FILL_W });
    b.text(who, s('settingsEmail'), { role: 'caption', color: muted, item: FILL_W });
    chevron(profile);

    // 通用：两个开关、一个选项
    const general = section(s('settingsGeneral'));
    b.instance(toggle, row(general, s('settingsNotifications')));
    b.instance(
      toggle,
      row(general, s('settingsDarkMode')),
      new Map<NodeId, Partial<SceneNode>>([
        [track, { fill: solidOf('#e5e7eb') }],
        [knob, { transform: translation(2, 2) }],
      ]),
    );
    const language = row(general, s('settingsLanguage'));
    b.text(language, s('settingsLanguageValue'), { role: 'body', color: muted });
    chevron(language);

    // 关于
    const about = section(s('settingsAbout'));
    chevron(row(about, s('settingsPrivacy')));
    const version = row(about, s('settingsVersion'));
    b.text(version, s('settingsVersionValue'), { role: 'body', color: muted });

    // 退出登录：单独一张卡片，红字居中
    const out = b.frame(page, {
      size: [inner, 52],
      fill: WHITE,
      radius: 12,
      item: FILL_W,
      layout: flow('horizontal', 0, 0, { align: 'center', justify: 'center', sizing: { h: 'fixed', v: 'fixed' } }),
    });
    b.text(out, s('settingsSignOut'), { role: 'body', color: solidOf('#dc2626') });
    return b.done();
  },
};

/**
 * 卡片列表（桌面）：标题栏加一个换行排列的网格，六张卡片是同一个组件的实例，各自改了封面颜色和文字。
 * 卡片里的头像是负间距、排在前面的盖在上面的一排圆
 */
export const CARDS: TemplateDef = {
  id: 'cards',
  slides: false,
  category: 'ui',
  ui: true,
  build(t) {
    const s = (key: string): string => t(`template.sample.${key}`);
    const look = theme(
      t,
      { background: hex('#f8fafc'), text: hex('#0f172a'), accent: hex('#4f46e5'), muted: hex('#64748b') },
      {
        title: type('Inter', 'Noto Sans SC', 32, 700, 1.2),
        subtitle: type('Inter', 'Noto Sans SC', 18, 700, 1.4),
        body: type('Inter', 'Noto Sans SC', 14, 400, 1.6),
        caption: type('Inter', 'Noto Sans SC', 13, 700, 1.4),
      },
    );
    const b = new Builder(look);
    const [W, H] = [1440, 1024];
    const content = W - 128;
    const cardW = Math.floor((content - 48) / 3);
    const board = b.board([W, H], colorOf(look, 'background'));
    const text = colorOf(look, 'text');
    const muted = colorOf(look, 'muted');
    const accent = colorOf(look, 'accent');

    // 项目卡片：封面、标签、标题、说明，底下一排头像和更新时间
    const ids: Record<'cover' | 'tag' | 'title' | 'body' | 'date', NodeId> = {
      cover: '',
      tag: '',
      title: '',
      body: '',
      date: '',
    };
    const card = b.component(s('cardComponent'), [W + ASIDE, 56], (group) => {
      const frame = b.frame(group, {
        size: [cardW, 360],
        fill: WHITE,
        stroke: { color: hex('#e2e8f0'), width: 1, align: 'inside' },
        radius: 12,
        clip: true,
        layout: flow('vertical', 0, 0),
      });
      ids.cover = b.shape(frame, 'rect', [cardW, 160], solidOf('#e0e7ff'), { item: FILL_W });
      const body = b.frame(frame, { size: [cardW, 180], item: FILL_W, layout: flow('vertical', 8, 20) });
      const tag = b.frame(body, {
        size: [60, 24],
        fill: solidOf('#eef2ff'),
        radius: 12,
        layout: flow('horizontal', 0, [3, 10], HUG),
      });
      ids.tag = b.text(tag, s('cardTag1'), { role: 'caption', color: accent });
      ids.title = b.text(body, s('cardTitle1'), { role: 'subtitle', color: text, item: FILL_W });
      ids.body = b.text(body, s('cardBody1'), { role: 'body', color: muted, item: FILL_W });
      const meta = b.frame(body, {
        size: [cardW - 40, 36],
        item: FILL_W,
        layout: flow('horizontal', 8, [8, 0, 0, 0], { justify: 'spaceBetween', align: 'center' }),
      });
      const faces = b.frame(meta, { size: [72, 28], layout: flow('horizontal', -8, 0, { ...HUG, firstOnTop: true }) });
      for (const color of ['#fca5a5', '#93c5fd', '#86efac']) {
        b.shape(faces, 'ellipse', [28, 28], solidOf(color), { stroke: { color: hex('#ffffff'), width: 2 } });
      }
      ids.date = b.text(meta, s('cardDate1'), { role: 'body', color: muted });
    });

    const header = b.frame(board, {
      at: [64, 56],
      size: [content, 60],
      layout: flow('horizontal', 16, 0, { justify: 'spaceBetween', align: 'center' }),
    });
    const heading = b.frame(header, { size: [300, 60], layout: flow('vertical', 4, 0, HUG) });
    b.text(heading, s('cardsTitle'), { role: 'title', color: text });
    b.text(heading, s('cardsSubtitle'), { role: 'body', color: muted });
    button(b, header, s('cardsNew'), accent, WHITE, [10, 18]);

    const grid = b.frame(board, {
      at: [64, 156],
      size: [content, 760],
      layout: flow('horizontal', 24, 0, { wrap: true }),
    });
    const covers = ['#e0e7ff', '#fce7f3', '#dcfce7', '#fef3c7', '#e0f2fe', '#ede9fe'];
    covers.forEach((cover, i) => {
      const n = i + 1;
      const patches = new Map<NodeId, Partial<SceneNode>>();
      if (i > 0) {
        patches.set(ids.cover, { fill: solidOf(cover) });
        patches.set(ids.tag, { text: s(`cardTag${n}`) });
        patches.set(ids.title, { text: s(`cardTitle${n}`) });
        patches.set(ids.body, { text: s(`cardBody${n}`) });
        patches.set(ids.date, { text: s(`cardDate${n}`) });
      }
      b.instance(card, grid, patches);
    });
    return b.done();
  },
};

/**
 * 仪表盘（桌面）：左边深色的侧栏，右边标题栏、四张数据卡片（组件）、柱状图和最近订单。
 * 柱子是一排宽度填满、底边对齐的矩形，加一根减一根都会重新平分宽度
 */
export const DASHBOARD: TemplateDef = {
  id: 'dashboard',
  slides: false,
  category: 'ui',
  ui: true,
  build(t) {
    const s = (key: string): string => t(`template.sample.${key}`);
    const look = theme(
      t,
      { background: hex('#f1f5f9'), text: hex('#0f172a'), accent: hex('#2563eb'), muted: hex('#64748b') },
      {
        title: type('Inter', 'Noto Sans SC', 24, 700, 1.3),
        subtitle: type('Inter', 'Noto Sans SC', 15, 700, 1.4),
        body: type('Inter', 'Noto Sans SC', 14, 400, 1.5),
        caption: type('Inter', 'Noto Sans SC', 12, 400, 1.4),
      },
    );
    const b = new Builder(look);
    const [W, H] = [1440, 1024];
    const side = 240;
    const statW = (W - side - 64 - 72) / 4;
    const board = b.board([W, H], colorOf(look, 'background'));
    const text = colorOf(look, 'text');
    const muted = colorOf(look, 'muted');
    const accent = colorOf(look, 'accent');
    const green = solidOf('#16a34a');

    // 数据卡片：名称、大数字、和上月比
    const stat = { label: '', value: '', change: '' };
    const card = b.component(s('dashStatCard'), [W + ASIDE, 32], (group) => {
      const frame = b.frame(group, {
        size: [statW, 110],
        fill: WHITE,
        radius: 12,
        layout: flow('vertical', 8, 20),
      });
      stat.label = b.text(frame, s('dashStat1Label'), { role: 'caption', color: muted, item: FILL_W });
      stat.value = b.text(frame, s('dashStat1Value'), {
        role: 'title',
        color: text,
        item: FILL_W,
        style: { fontSize: 28, lineHeight: 1.2 },
      });
      stat.change = b.text(frame, s('dashStat1Change'), { role: 'caption', color: green, item: FILL_W });
    });

    const shell = b.frame(board, { size: [W, H], clip: true, layout: flow('horizontal', 0, 0, FIXED) });

    // 侧栏：名字、导航，第一项是当前页
    const sidebar = b.frame(shell, {
      size: [side, H],
      fill: solidOf('#0f172a'),
      item: { h: 'fixed', v: 'fill' },
      layout: flow('vertical', 4, [24, 16], FIXED),
    });
    const brand = b.frame(sidebar, {
      size: [side - 32, 48],
      item: FILL_W,
      layout: flow('vertical', 0, [4, 12, 24, 12]),
    });
    b.text(brand, s('dashBrand'), { role: 'subtitle', color: WHITE, style: { fontSize: 18 } });
    for (let i = 1; i <= 5; i++) {
      const item = b.frame(sidebar, {
        size: [side - 32, 40],
        fill: i === 1 ? solidOf('#ffffff', 0.1) : null,
        radius: 8,
        item: FILL_W,
        layout: flow('horizontal', 8, [10, 12]),
      });
      b.text(item, s(`dashNav${i}`), { role: 'body', color: i === 1 ? WHITE : solidOf('#94a3b8') });
    }

    const main = b.frame(shell, { size: [W - side, H], item: FILL, layout: flow('vertical', 24, 32, FIXED) });

    const header = b.frame(main, {
      size: [W - side - 64, 50],
      item: FILL_W,
      layout: flow('horizontal', 16, 0, { justify: 'spaceBetween', align: 'center' }),
    });
    const heading = b.frame(header, { size: [300, 50], layout: flow('vertical', 4, 0, HUG) });
    b.text(heading, s('dashTitle'), { role: 'title', color: text });
    b.text(heading, s('dashPeriod'), { role: 'body', color: muted });
    button(b, header, s('dashExport'), WHITE, text, [8, 14], 'body', {
      color: hex('#cbd5e1'),
      width: 1,
      align: 'inside',
    });

    const stats = b.frame(main, { size: [W - side - 64, 110], item: FILL_W, layout: flow('horizontal', 24, 0) });
    for (let i = 1; i <= 4; i++) {
      const patches = new Map<NodeId, Partial<SceneNode>>();
      if (i > 1) {
        patches.set(stat.label, { text: s(`dashStat${i}Label`) });
        patches.set(stat.value, { text: s(`dashStat${i}Value`) });
        patches.set(stat.change, { text: s(`dashStat${i}Change`) });
      }
      // 最后一张是下降的，改成红色
      if (i === 4) patches.set(stat.change, { text: s(`dashStat${i}Change`), fill: solidOf('#dc2626') });
      b.instance(card, stats, patches);
    }

    const body = b.frame(main, {
      size: [W - side - 64, 700],
      item: FILL,
      layout: flow('horizontal', 24, 0, FIXED),
    });

    // 柱状图：最近十二周，最后一周用强调色
    const chart = b.frame(body, {
      size: [W - side - 64 - 384, 700],
      fill: WHITE,
      radius: 12,
      item: FILL,
      layout: flow('vertical', 16, 24, FIXED),
    });
    b.text(chart, s('dashChartTitle'), { role: 'subtitle', color: text });
    const bars = b.frame(chart, {
      size: [700, 560],
      item: FILL,
      layout: flow('horizontal', 12, 0, { ...FIXED, align: 'end' }),
    });
    const heights = [150, 200, 175, 250, 225, 300, 260, 325, 290, 375, 350, 425];
    heights.forEach((h, i) => {
      b.shape(bars, 'rect', [40, h], i === heights.length - 1 ? accent : solidOf('#bfdbfe'), {
        radius: 6,
        item: FILL_W,
      });
    });
    const axis = b.frame(chart, {
      size: [700, 20],
      item: FILL_W,
      layout: flow('horizontal', 8, 0, { justify: 'spaceBetween' }),
    });
    b.text(axis, s('dashChartFrom'), { role: 'caption', color: muted });
    b.text(axis, s('dashChartTo'), { role: 'caption', color: muted });

    // 最近订单：名字、单号和时间，右边金额
    const orders = b.frame(body, {
      size: [360, 700],
      fill: WHITE,
      radius: 12,
      item: { h: 'fixed', v: 'fill' },
      layout: flow('vertical', 4, [24, 24, 12, 24], FIXED),
    });
    b.text(orders, s('dashOrders'), { role: 'subtitle', color: text });
    for (let i = 1; i <= 5; i++) {
      const line = b.frame(orders, {
        size: [312, 60],
        item: FILL_W,
        layout: flow('horizontal', 12, [12, 0], { justify: 'spaceBetween', align: 'center' }),
      });
      const who = b.frame(line, { size: [200, 40], layout: flow('vertical', 2, 0, HUG) });
      b.text(who, s(`dashOrder${i}Name`), { role: 'body', color: text });
      b.text(who, s(`dashOrder${i}Meta`), { role: 'caption', color: muted });
      b.text(line, s(`dashOrder${i}Amount`), { role: 'subtitle', color: text });
    }
    return b.done();
  },
};

/**
 * 落地页（网页）：导航、首屏（标签、大标题、说明、两个按钮、产品图的占位）、三个特性（组件）、
 * 行动号召、页脚。整页是一个竖排的画框，行动号召那一段高度填满，所以页面总是正好铺满画板
 */
export const LANDING: TemplateDef = {
  id: 'landing',
  slides: false,
  category: 'ui',
  ui: true,
  build(t) {
    const s = (key: string): string => t(`template.sample.${key}`);
    const look = theme(
      t,
      { background: hex('#ffffff'), text: hex('#0f172a'), accent: hex('#7c3aed'), muted: hex('#475569') },
      {
        title: type('Inter', 'Noto Sans SC', 60, 700, 1.15),
        subtitle: type('Inter', 'Noto Sans SC', 20, 700, 1.4),
        body: type('Inter', 'Noto Sans SC', 18, 400, 1.6),
        caption: type('Inter', 'Noto Sans SC', 15, 400, 1.4),
      },
    );
    const b = new Builder(look);
    const [W, H] = [1440, 1960];
    const featureW = Math.floor((W - 160 - 64) / 3);
    const board = b.board([W, H], colorOf(look, 'background'));
    const text = colorOf(look, 'text');
    const muted = colorOf(look, 'muted');
    const accent = colorOf(look, 'accent');
    const big = { fontSize: 40, lineHeight: 1.2 };

    // 特性：编号方块、标题、说明
    const feature = { number: '', title: '', body: '' };
    const main = b.component(s('landingFeature'), [W + ASIDE, 0], (group) => {
      const frame = b.frame(group, { size: [featureW, 160], layout: flow('vertical', 12, 0) });
      const icon = b.frame(frame, {
        size: [48, 48],
        fill: solidOf('#ede9fe'),
        radius: 12,
        layout: flow('horizontal', 0, 0, { align: 'center', justify: 'center', sizing: { h: 'fixed', v: 'fixed' } }),
      });
      feature.number = b.text(icon, '01', { role: 'subtitle', color: accent, style: { fontSize: 16 } });
      feature.title = b.text(frame, s('landingFeature1Title'), { role: 'subtitle', color: text, item: FILL_W });
      feature.body = b.text(frame, s('landingFeature1Body'), { role: 'body', color: muted, item: FILL_W });
    });

    const page = b.frame(board, { size: [W, H], layout: flow('vertical', 0, 0, FIXED) });

    const nav = b.frame(page, {
      size: [W, 72],
      item: FILL_W,
      layout: flow('horizontal', 16, [20, 80], { justify: 'spaceBetween', align: 'center' }),
    });
    b.text(nav, s('landingBrand'), { role: 'subtitle', color: text });
    const links = b.frame(nav, { size: [400, 24], layout: flow('horizontal', 32, 0, HUG) });
    for (let i = 1; i <= 4; i++) b.text(links, s(`landingNav${i}`), { role: 'caption', color: muted });
    button(b, nav, s('landingTry'), accent, WHITE, [10, 18]);

    const hero = b.frame(page, {
      size: [W, 1100],
      item: FILL_W,
      layout: flow('vertical', 24, [88, 80, 72, 80], { align: 'center' }),
    });
    const badge = b.frame(hero, {
      size: [160, 32],
      fill: solidOf('#f3e8ff'),
      radius: 16,
      layout: flow('horizontal', 0, [6, 14], HUG),
    });
    b.text(badge, s('landingBadge'), { role: 'caption', color: accent });
    b.text(hero, s('landingTitle'), { role: 'title', color: text, width: 960, align: 'center' });
    b.text(hero, s('landingBody'), { role: 'body', color: muted, width: 640, align: 'center' });
    const actions = b.frame(hero, { size: [320, 50], layout: flow('horizontal', 12, 0, HUG) });
    button(b, actions, s('landingPrimary'), accent, WHITE, [14, 24], 'subtitle');
    button(b, actions, s('landingSecondary'), WHITE, text, [14, 24], 'subtitle', {
      color: hex('#cbd5e1'),
      width: 1,
      align: 'inside',
    });
    const picture: GradientFill = {
      type: 'gradient',
      kind: 'linear',
      start: { x: 0, y: 0 },
      end: { x: 1, y: 1 },
      stops: [
        { offset: 0, color: hex('#ede9fe') },
        { offset: 1, color: hex('#dbeafe') },
      ],
    };
    b.shape(hero, 'rect', [1120, 560], picture, { radius: 16, effects: [shadow(24, 48, 0.12)] });

    const features = b.frame(page, {
      size: [W, 430],
      fill: solidOf('#f8fafc'),
      item: FILL_W,
      layout: flow('vertical', 48, [80, 80, 96, 80], { align: 'center' }),
    });
    b.text(features, s('landingFeaturesTitle'), { role: 'title', color: text, style: big });
    const row = b.frame(features, { size: [W - 160, 160], layout: flow('horizontal', 32, 0, HUG) });
    for (let i = 1; i <= 3; i++) {
      const patches = new Map<NodeId, Partial<SceneNode>>();
      if (i > 1) {
        patches.set(feature.number, { text: `0${i}` });
        patches.set(feature.title, { text: s(`landingFeature${i}Title`) });
        patches.set(feature.body, { text: s(`landingFeature${i}Body`) });
      }
      b.instance(main, row, patches);
    }

    const cta = b.frame(page, {
      size: [W, 290],
      fill: accent,
      item: FILL,
      layout: flow('vertical', 16, [64, 80], { ...FIXED, align: 'center', justify: 'center' }),
    });
    b.text(cta, s('landingCtaTitle'), { role: 'title', color: WHITE, style: big });
    b.text(cta, s('landingCtaBody'), { role: 'body', color: solidOf('#ffffff', 0.8) });
    button(b, cta, s('landingCtaButton'), WHITE, accent, [14, 24], 'subtitle');

    const footer = b.frame(page, {
      size: [W, 78],
      item: FILL_W,
      layout: flow('horizontal', 16, [28, 80], { justify: 'spaceBetween', align: 'center' }),
    });
    b.text(footer, s('landingCopyright'), { role: 'caption', color: muted });
    b.text(footer, s('landingFooterLinks'), { role: 'caption', color: muted });
    return b.done();
  },
};
