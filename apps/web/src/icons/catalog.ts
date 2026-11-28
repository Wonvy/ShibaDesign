/**
 * 图标库的分类、中文搜索、最近用过、放之前的大小和粗细。全是纯函数（最近用过和设置读写浏览器存储），
 * 在 Node 里测（apps/web/test/icons.test.ts）。
 *
 * lucide 官方的分类只在它的源码仓库里，没有随 lucide-react 发布，所以这里按图标名里的词自己分大类：
 * 名字按 "-" 拆成几个词，哪一类的关键词先对上就归哪一类（顺序有讲究：circle-check 归"界面"不归"形状"，
 * file-text 归"文件"不归"文字"），都对不上的归"其他"。粗分，够浏览用，不追求和官方一致。
 */

export const ICON_CATEGORIES = [
  'arrows',
  'files',
  'text',
  'communication',
  'media',
  'devices',
  'people',
  'charts',
  'commerce',
  'time',
  'security',
  'development',
  'maps',
  'weather',
  'food',
  'health',
  'design',
  'interface',
  'shapes',
  'other',
] as const;
export type IconCategory = (typeof ICON_CATEGORIES)[number];

/** 每一类的关键词：单个词要和名字里的某个词相等；带 "-" 的要在名字里出现 */
const CATEGORY_WORDS: Record<Exclude<IconCategory, 'other'>, readonly string[]> = {
  arrows: [
    'arrow',
    'arrows',
    'chevron',
    'chevrons',
    'move',
    'corner',
    'redo',
    'undo',
    'shuffle',
    'repeat',
    'iteration',
  ],
  text: [
    'text',
    'type',
    'align',
    'bold',
    'italic',
    'underline',
    'strikethrough',
    'heading',
    'pilcrow',
    'quote',
    'letter',
    'baseline',
    'wrap',
    'case',
    'spell',
    'subscript',
    'superscript',
    'indent',
    'outdent',
    'list',
    'whole-word',
  ],
  files: ['file', 'files', 'folder', 'folders', 'archive', 'paperclip', 'save', 'book', 'notebook', 'sticky', 'scroll'],
  communication: [
    'message',
    'messages',
    'mail',
    'mails',
    'phone',
    'send',
    'inbox',
    'at',
    'megaphone',
    'voicemail',
    'reply',
    'forward',
    'contact',
  ],
  media: [
    'play',
    'pause',
    'video',
    'music',
    'film',
    'camera',
    'image',
    'images',
    'mic',
    'volume',
    'headphones',
    'radio',
    'disc',
    'podcast',
    'audio',
    'speaker',
    'tv',
    'cast',
    'clapperboard',
    'skip',
    'rewind',
    'fast-forward',
    'airplay',
    'aperture',
  ],
  devices: [
    'laptop',
    'monitor',
    'smartphone',
    'tablet',
    'keyboard',
    'mouse',
    'printer',
    'server',
    'cpu',
    'hard',
    'battery',
    'plug',
    'usb',
    'router',
    'gamepad',
    'joystick',
    'computer',
    'wifi',
    'bluetooth',
    'signal',
    'cable',
    'memory',
    'webcam',
  ],
  people: [
    'user',
    'users',
    'person',
    'baby',
    'accessibility',
    'smile',
    'frown',
    'meh',
    'laugh',
    'annoyed',
    'angry',
    'hand',
    'thumbs',
    'contact',
  ],
  charts: [
    'chart',
    'gauge',
    'activity',
    'trending',
    'sigma',
    'percent',
    'calculator',
    'table',
    'kanban',
    'pie',
    'bar-chart',
  ],
  commerce: [
    'shopping',
    'credit-card',
    'wallet',
    'dollar',
    'euro',
    'pound',
    'banknote',
    'coins',
    'receipt',
    'tag',
    'tags',
    'ticket',
    'store',
    'gift',
    'piggy',
    'landmark',
    'bitcoin',
    'handshake',
    'briefcase',
    'package',
    'truck',
  ],
  time: ['clock', 'calendar', 'timer', 'alarm', 'hourglass', 'watch', 'history'],
  security: ['lock', 'unlock', 'key', 'shield', 'fingerprint', 'eye', 'scan', 'siren', 'ban', 'vault'],
  development: [
    'code',
    'terminal',
    'git',
    'bug',
    'braces',
    'brackets',
    'database',
    'binary',
    'webhook',
    'blocks',
    'puzzle',
    'command',
    'variable',
    'function',
    'regex',
    'bot',
    'cloud-cog',
    'container',
    'workflow',
    'network',
  ],
  maps: [
    'map',
    'compass',
    'navigation',
    'locate',
    'pin',
    'plane',
    'car',
    'bus',
    'train',
    'bike',
    'ship',
    'fuel',
    'globe',
    'earth',
    'route',
    'signpost',
    'tent',
    'hotel',
    'flag',
    'building',
    'house',
    'castle',
    'church',
    'school',
    'factory',
  ],
  weather: [
    'cloud',
    'clouds',
    'sun',
    'moon',
    'snowflake',
    'rain',
    'wind',
    'thermometer',
    'umbrella',
    'tree',
    'trees',
    'leaf',
    'flower',
    'sprout',
    'mountain',
    'waves',
    'droplet',
    'droplets',
    'flame',
    'zap',
    'rainbow',
    'sunrise',
    'sunset',
    'tornado',
    'cloudy',
  ],
  food: [
    'coffee',
    'cup',
    'pizza',
    'apple',
    'cake',
    'cookie',
    'beer',
    'wine',
    'sandwich',
    'utensils',
    'soup',
    'egg',
    'carrot',
    'cherry',
    'citrus',
    'grape',
    'ice-cream',
    'croissant',
    'candy',
    'milk',
    'salad',
    'popcorn',
    'beef',
    'fish',
    'drumstick',
    'chef',
  ],
  health: [
    'heart-pulse',
    'stethoscope',
    'pill',
    'syringe',
    'hospital',
    'ambulance',
    'bone',
    'brain',
    'dna',
    'microscope',
    'bandage',
    'cross',
  ],
  design: [
    'layout',
    'grid',
    'columns',
    'rows',
    'panel',
    'frame',
    'crop',
    'pen',
    'pencil',
    'brush',
    'paint',
    'palette',
    'eraser',
    'ruler',
    'scissors',
    'pipette',
    'layers',
    'component',
    'wand',
    'sparkles',
    'spline',
    'vector',
    'blend',
    'contrast',
    'figma',
  ],
  interface: [
    'settings',
    'cog',
    'menu',
    'search',
    'home',
    'bell',
    'bookmark',
    'check',
    'x',
    'plus',
    'minus',
    'info',
    'alert',
    'help',
    'toggle',
    'sliders',
    'filter',
    'log',
    'external',
    'link',
    'share',
    'download',
    'upload',
    'trash',
    'copy',
    'ellipsis',
    'maximize',
    'minimize',
    'expand',
    'shrink',
    'zoom',
    'power',
    'refresh',
    'loader',
    'grip',
    'pin',
    'star',
    'thumbs',
  ],
  shapes: [
    'circle',
    'square',
    'triangle',
    'hexagon',
    'octagon',
    'pentagon',
    'diamond',
    'heart',
    'shapes',
    'cylinder',
    'cone',
    'box',
    'cuboid',
    'rectangle',
    'squircle',
    'torus',
    'pyramid',
  ],
};

/** 图标名归哪一类 */
export function iconCategory(name: string): IconCategory {
  const tokens = name.split('-');
  for (const category of ICON_CATEGORIES) {
    if (category === 'other') break;
    const words = CATEGORY_WORDS[category];
    if (words.some((word) => (word.includes('-') ? name.includes(word) : tokens.includes(word)))) return category;
  }
  return 'other';
}

/**
 * 中文搜索的对照表：中文词 → 图标名里可能出现的英文词（满足一个就行）。带 "-" 的英文按片段在名字里找，
 * 单个词要和名字里的某个词相等（"上"是 up，不会搜出 cup）
 */
const ZH_WORDS: Record<string, readonly string[]> = {
  箭头: ['arrow', 'chevron', 'arrows', 'chevrons'],
  上: ['up'],
  下: ['down'],
  左: ['left'],
  右: ['right'],
  向上: ['up'],
  向下: ['down'],
  用户: ['user', 'users'],
  人: ['user', 'users', 'person'],
  人物: ['user', 'users', 'person'],
  文件: ['file', 'files'],
  文件夹: ['folder', 'folders'],
  设置: ['settings', 'cog', 'sliders'],
  搜索: ['search'],
  查找: ['search'],
  首页: ['house', 'home'],
  主页: ['house', 'home'],
  房子: ['house', 'home'],
  通知: ['bell'],
  铃: ['bell'],
  邮件: ['mail', 'mails'],
  信封: ['mail'],
  消息: ['message', 'messages'],
  聊天: ['message', 'messages'],
  电话: ['phone'],
  相机: ['camera'],
  图片: ['image', 'images'],
  照片: ['image', 'images', 'camera'],
  视频: ['video', 'film'],
  电影: ['film', 'clapperboard'],
  音乐: ['music'],
  播放: ['play'],
  暂停: ['pause'],
  停止: ['stop'],
  音量: ['volume'],
  声音: ['volume', 'audio'],
  麦克风: ['mic'],
  耳机: ['headphones'],
  日历: ['calendar'],
  日期: ['calendar'],
  时钟: ['clock'],
  时间: ['clock', 'timer'],
  闹钟: ['alarm'],
  计时: ['timer'],
  沙漏: ['hourglass'],
  历史: ['history'],
  锁: ['lock'],
  解锁: ['unlock'],
  钥匙: ['key'],
  盾: ['shield'],
  安全: ['shield', 'lock'],
  眼睛: ['eye'],
  查看: ['eye'],
  隐藏: ['eye-off'],
  星: ['star'],
  星星: ['star'],
  收藏: ['star', 'bookmark'],
  心: ['heart'],
  喜欢: ['heart', 'thumbs-up'],
  点赞: ['thumbs-up'],
  删除: ['trash', 'delete', 'x'],
  垃圾桶: ['trash'],
  编辑: ['pencil', 'pen', 'edit'],
  笔: ['pen', 'pencil'],
  复制: ['copy'],
  粘贴: ['clipboard'],
  剪贴板: ['clipboard'],
  下载: ['download'],
  上传: ['upload'],
  分享: ['share'],
  链接: ['link'],
  加: ['plus'],
  添加: ['plus'],
  减: ['minus'],
  关闭: ['x'],
  叉: ['x'],
  对: ['check'],
  勾: ['check'],
  完成: ['check'],
  信息: ['info'],
  提示: ['info', 'lightbulb'],
  警告: ['alert', 'triangle-alert'],
  帮助: ['help', 'circle-help'],
  问号: ['help', 'circle-help'],
  菜单: ['menu'],
  更多: ['ellipsis'],
  筛选: ['filter'],
  过滤: ['filter'],
  排序: ['arrow-up-down', 'sort'],
  购物车: ['shopping-cart'],
  购物: ['shopping'],
  钱包: ['wallet'],
  信用卡: ['credit-card'],
  钱: ['dollar', 'banknote', 'coins'],
  美元: ['dollar'],
  礼物: ['gift'],
  标签: ['tag', 'tags'],
  地图: ['map'],
  位置: ['map-pin', 'locate'],
  定位: ['locate', 'map-pin'],
  导航: ['navigation', 'compass'],
  指南针: ['compass'],
  地球: ['globe', 'earth'],
  飞机: ['plane'],
  汽车: ['car'],
  车: ['car', 'bus', 'truck'],
  公交: ['bus'],
  火车: ['train'],
  自行车: ['bike'],
  船: ['ship', 'sailboat'],
  卡车: ['truck'],
  云: ['cloud'],
  太阳: ['sun'],
  月亮: ['moon'],
  雨: ['rain', 'umbrella'],
  雨伞: ['umbrella'],
  雪: ['snowflake', 'snow'],
  风: ['wind'],
  闪电: ['zap'],
  雷: ['zap', 'cloud-lightning'],
  火: ['flame'],
  水: ['droplet', 'droplets', 'waves'],
  树: ['tree', 'trees'],
  叶子: ['leaf'],
  花: ['flower'],
  山: ['mountain'],
  电脑: ['laptop', 'monitor', 'computer'],
  笔记本: ['laptop', 'notebook'],
  显示器: ['monitor'],
  手机: ['smartphone'],
  平板: ['tablet'],
  键盘: ['keyboard'],
  鼠标: ['mouse'],
  打印: ['printer'],
  电池: ['battery'],
  电源: ['power', 'plug'],
  插头: ['plug'],
  无线: ['wifi'],
  蓝牙: ['bluetooth'],
  信号: ['signal'],
  代码: ['code'],
  终端: ['terminal'],
  命令行: ['terminal'],
  数据库: ['database'],
  服务器: ['server'],
  机器人: ['bot'],
  图表: ['chart'],
  柱状图: ['chart-column', 'bar-chart', 'chart-bar'],
  饼图: ['pie'],
  折线图: ['chart-line', 'line-chart'],
  表格: ['table', 'sheet'],
  列表: ['list'],
  文字: ['text', 'type'],
  文本: ['text', 'type'],
  粗体: ['bold'],
  加粗: ['bold'],
  斜体: ['italic'],
  下划线: ['underline'],
  对齐: ['align'],
  书: ['book'],
  书签: ['bookmark'],
  便签: ['sticky-note'],
  剪刀: ['scissors'],
  画笔: ['brush', 'paintbrush'],
  调色板: ['palette'],
  图层: ['layers'],
  网格: ['grid'],
  布局: ['layout'],
  尺子: ['ruler'],
  放大: ['zoom-in', 'maximize'],
  缩小: ['zoom-out', 'minimize'],
  全屏: ['maximize', 'fullscreen'],
  刷新: ['refresh', 'rotate-cw'],
  撤销: ['undo'],
  重做: ['redo'],
  登录: ['log-in'],
  退出: ['log-out'],
  咖啡: ['coffee'],
  杯子: ['cup', 'coffee'],
  披萨: ['pizza'],
  苹果: ['apple'],
  蛋糕: ['cake'],
  啤酒: ['beer'],
  酒: ['wine', 'beer'],
  餐具: ['utensils'],
  吃饭: ['utensils'],
  医院: ['hospital'],
  药: ['pill'],
  心跳: ['heart-pulse', 'activity'],
  奖杯: ['trophy'],
  奖: ['award', 'medal', 'trophy'],
  学校: ['school'],
  毕业: ['graduation-cap'],
  旗: ['flag'],
  旗子: ['flag'],
  盒子: ['box', 'package'],
  包裹: ['package'],
  建筑: ['building', 'building-2'],
  商店: ['store'],
  灯泡: ['lightbulb'],
  灯: ['lamp', 'lightbulb'],
  火箭: ['rocket'],
  游戏: ['gamepad'],
  拼图: ['puzzle'],
  魔法: ['wand', 'sparkles'],
  闪光: ['sparkles'],
  笑脸: ['smile'],
  表情: ['smile', 'laugh', 'frown'],
  二维码: ['qr-code'],
  扫码: ['scan'],
  扫描: ['scan'],
  指纹: ['fingerprint'],
  计算器: ['calculator'],
  百分比: ['percent'],
  收件箱: ['inbox'],
  发送: ['send'],
  回复: ['reply'],
  转发: ['forward'],
  喇叭: ['megaphone'],
  收音机: ['radio'],
  电视: ['tv'],
  圆: ['circle'],
  圆形: ['circle'],
  方: ['square'],
  方形: ['square'],
  三角: ['triangle'],
  三角形: ['triangle'],
  六边形: ['hexagon'],
  立方体: ['box', 'cuboid'],
};

const ZH_KEYS = Object.keys(ZH_WORDS).sort((a, b) => b.length - a.length);
const CJK = /[㐀-鿿]/;

/** 一个中文词按对照表切成几段（每次取最长能对上的，对不上的字跳过），每段是一组可选的英文词 */
export function chineseTerms(word: string): (readonly string[])[] {
  const out: (readonly string[])[] = [];
  for (let i = 0; i < word.length;) {
    const key = ZH_KEYS.find((k) => word.startsWith(k, i));
    if (key) {
      out.push(ZH_WORDS[key]!);
      i += key.length;
    } else i += 1;
  }
  return out;
}

/** 名字里有没有这个英文词（带 "-" 的按片段找，单个词按整词找） */
function hasWord(name: string, tokens: readonly string[], word: string): boolean {
  return word.includes('-') ? name.includes(word) : tokens.includes(word);
}

/**
 * 搜图标：按空格分成几个词，每个词都要对上。英文按名字里的片段找（和以前一样，"arr" 也能找到 arrow）；
 * 中文先按对照表切成几段，每段的几个英文词满足一个就行，几段都要满足。中文一个都对不上时找不到
 */
export function searchIcons(names: readonly string[], query: string): string[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...names];
  const tests = words.map((word): ((name: string, tokens: readonly string[]) => boolean) => {
    if (!CJK.test(word)) return (name) => name.includes(word);
    const terms = chineseTerms(word);
    if (terms.length === 0) return () => false;
    return (name, tokens) => terms.every((options) => options.some((option) => hasWord(name, tokens, option)));
  });
  return names.filter((name) => {
    const tokens = name.split('-');
    return tests.every((test) => test(name, tokens));
  });
}

// ───────── 最近用过、放之前的设置（记在浏览器里，存不了也不影响用） ─────────

const RECENT_KEY = 'shiba.recentIcons';
const SETTINGS_KEY = 'shiba.iconSettings';
export const MAX_RECENT_ICONS = 24;

export function recentIcons(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string').slice(0, MAX_RECENT_ICONS) : [];
  } catch {
    return [];
  }
}

export function pushRecentIcon(name: string): void {
  try {
    const list = [name, ...recentIcons().filter((n) => n !== name)].slice(0, MAX_RECENT_ICONS);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // 隐私模式下存不了
  }
}

/** 放图标前选的大小（边长）和粗细（按图标原来 24 的画布算的线宽，lucide 默认 2） */
export interface IconSettings {
  size: number;
  stroke: number;
}

export const ICON_SIZES = [16, 24, 32, 48, 64, 96, 128] as const;
export const ICON_STROKES = [1, 1.5, 2, 2.5, 3] as const;
export const DEFAULT_ICON_SETTINGS: IconSettings = { size: 48, stroke: 2 };

export function iconSettings(): IconSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const value = raw ? (JSON.parse(raw) as Partial<IconSettings>) : {};
    const size = (ICON_SIZES as readonly number[]).includes(value.size ?? -1)
      ? value.size!
      : DEFAULT_ICON_SETTINGS.size;
    const stroke = (ICON_STROKES as readonly number[]).includes(value.stroke ?? -1)
      ? value.stroke!
      : DEFAULT_ICON_SETTINGS.stroke;
    return { size, stroke };
  } catch {
    return { ...DEFAULT_ICON_SETTINGS };
  }
}

export function saveIconSettings(settings: IconSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // 隐私模式下存不了
  }
}
