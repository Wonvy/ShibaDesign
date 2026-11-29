import { wraps } from './auto-layout';
import { blurSigma } from './effects';
import { normalizeStops } from './gradient';
import { rectCornerRadii } from './corners';
import { isMirrored, rotationOf } from './matrix';
import type { BlendMode, Color, Fill, SceneNode } from './model';
import { strokeAlignOf } from './stroke';
import type { CssContext } from './css';

/**
 * 把一个对象的外观写成 SwiftUI、Jetpack Compose 的代码（"检查"面板里和 CSS 并列，交付给 iOS、Android 开发参考）。
 * 和 nodeCss 一样只是参考，不是能直接编译进项目的完整界面：
 * - 尺寸、圆角、填充（纯色、线性和径向渐变）、描边、投影、模糊、不透明度、旋转、翻转、混合模式、裁剪；
 * - 文字：内容、字体、字号、字重、斜体、下划线、删除线、字距、行高、对齐、颜色；
 * - 自动布局的画框写成 HStack / VStack（Row / Column），里面的子对象用一行注释代替；
 * - 图片填充、内阴影、背景模糊这类两边写不出等价代码的，写一行注释说明。
 * 单位：设计里的 1 个单位当成 1 pt（SwiftUI）、1 dp（Compose）。Compose 的渐变起止点是像素，注释里提醒乘屏幕密度
 */

const round = (value: number): string => String(Math.round(value * 100) / 100 || 0);

/** Swift 字符串字面量：转义反斜杠、引号，换行写成 \n */
function swiftString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
}

/** Kotlin 字符串字面量：再多转义一个 $（字符串模板） */
function kotlinString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/\r?\n/g, '\\n')}"`;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** SwiftUI 的颜色：Color(red:green:blue:)，半透明时带 opacity */
export function swiftColor(color: Color): string {
  const rgb = `red: ${round(clamp01(color.r))}, green: ${round(clamp01(color.g))}, blue: ${round(clamp01(color.b))}`;
  return color.a >= 1 ? `Color(${rgb})` : `Color(${rgb}, opacity: ${round(clamp01(color.a))})`;
}

/** Compose 的颜色：Color(0xAARRGGBB) */
export function composeColor(color: Color): string {
  const c = (v: number): string =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .toUpperCase()
      .padStart(2, '0');
  return `Color(0x${c(color.a)}${c(color.r)}${c(color.g)}${c(color.b)})`;
}

/**
 * 两边都认识的混合模式：CSS 的名字 → SwiftUI 的 .xxx、Compose 的 BlendMode.Xxx。
 * Photoshop 独有的几种里，线性加深、线性减淡在 SwiftUI 里有（plusDarker、plusLighter），Compose 里线性减淡是 Plus；
 * 别的两边都没有，不写
 */
const BLEND_NAMES: Partial<Record<Exclude<BlendMode, 'normal'>, [swift: string | null, compose: string | null]>> = {
  'linear-burn': ['plusDarker', null],
  'linear-dodge': ['plusLighter', 'Plus'],
  multiply: ['multiply', 'Multiply'],
  screen: ['screen', 'Screen'],
  overlay: ['overlay', 'Overlay'],
  darken: ['darken', 'Darken'],
  lighten: ['lighten', 'Lighten'],
  'color-dodge': ['colorDodge', 'ColorDodge'],
  'color-burn': ['colorBurn', 'ColorBurn'],
  'hard-light': ['hardLight', 'Hardlight'],
  'soft-light': ['softLight', 'Softlight'],
  difference: ['difference', 'Difference'],
  exclusion: ['exclusion', 'Exclusion'],
  hue: ['hue', 'Hue'],
  saturation: ['saturation', 'Saturation'],
  color: ['color', 'Color'],
  luminosity: ['luminosity', 'Luminosity'],
};

/** 圆角：矩形、画框按四个角，夹在能放下的范围里；椭圆是 null（用椭圆形状） */
function cornerRadii(node: SceneNode, w: number, h: number): [number, number, number, number] | null {
  if (node.type !== 'rect' && node.type !== 'frame') return [0, 0, 0, 0];
  return rectCornerRadii(node).map((r) => Math.max(0, Math.min(r, w / 2, h / 2))) as [number, number, number, number];
}

const FONT_WEIGHTS_SWIFT: Record<number, string> = {
  100: 'ultraLight',
  200: 'thin',
  300: 'light',
  400: 'regular',
  500: 'medium',
  600: 'semibold',
  700: 'bold',
  800: 'heavy',
  900: 'black',
};

const nearestWeight = (weight: number): number => Math.min(900, Math.max(100, Math.round(weight / 100) * 100));

// ───────────────────────── SwiftUI ─────────────────────────

function swiftShape(node: SceneNode, radii: [number, number, number, number] | null): string {
  if (node.type === 'ellipse' || radii === null) return 'Ellipse()';
  const [tl, tr, br, bl] = radii;
  if (tl === 0 && tr === 0 && br === 0 && bl === 0) return 'Rectangle()';
  if (tl === tr && tr === br && br === bl) return `RoundedRectangle(cornerRadius: ${round(tl)})`;
  return `UnevenRoundedRectangle(topLeadingRadius: ${round(tl)}, bottomLeadingRadius: ${round(bl)}, bottomTrailingRadius: ${round(br)}, topTrailingRadius: ${round(tr)})`;
}

function swiftFill(fill: Fill, w: number, h: number): string | null {
  if (fill.type === 'solid') return swiftColor(fill.color);
  if (fill.type === 'gradient') {
    const stops = normalizeStops(fill.stops)
      .map((s) => `.init(color: ${swiftColor(s.color)}, location: ${round(s.offset)})`)
      .join(', ');
    const point = (p: { x: number; y: number }) => `UnitPoint(x: ${round(p.x)}, y: ${round(p.y)})`;
    if (fill.kind === 'radial') {
      const radius = Math.hypot((fill.end.x - fill.start.x) * w, (fill.end.y - fill.start.y) * h);
      return `RadialGradient(stops: [${stops}], center: ${point(fill.start)}, startRadius: 0, endRadius: ${round(radius)})`;
    }
    if (fill.kind === 'angular') {
      // SwiftUI 的角度渐变也是从水平向右开始顺时针转，起始方向写成 startAngle
      const degrees = (Math.atan2((fill.end.y - fill.start.y) * h, (fill.end.x - fill.start.x) * w) * 180) / Math.PI;
      return `AngularGradient(stops: [${stops}], center: ${point(fill.start)}, angle: .degrees(${round(degrees)}))`;
    }
    return `LinearGradient(stops: [${stops}], startPoint: ${point(fill.start)}, endPoint: ${point(fill.end)})`;
  }
  return null;
}

/** 一个对象写成 SwiftUI：一个视图加一串修饰符，每行一条 */
export function swiftUICode(node: SceneNode, context: CssContext): string[] {
  const lines: string[] = [];
  const mod = (text: string): void => {
    lines.push(`    ${text}`);
  };
  const { width: w, height: h } = context;
  const radii = node.type === 'ellipse' ? null : cornerRadii(node, w, h);
  const shape = swiftShape(node, radii);

  if (node.type === 'text') {
    const s = node.style;
    lines.push(`Text(${swiftString(node.text)})`);
    const weight = nearestWeight(s.fontWeight);
    mod(
      `.font(.custom(${swiftString(s.fontFamily.latin)}, size: ${round(s.fontSize)})${weight !== 400 ? `.weight(.${FONT_WEIGHTS_SWIFT[weight]})` : ''})`,
    );
    if (s.italic) mod('.italic()');
    if (s.underline) mod('.underline()');
    if (s.strikethrough) mod('.strikethrough()');
    if (s.letterSpacing) mod(`.kerning(${round(s.letterSpacing)})`);
    // SwiftUI 的行距是两行之间多出来的部分
    const extra = (s.lineHeight - 1) * s.fontSize;
    if (Math.abs(extra) > 0.01) mod(`.lineSpacing(${round(extra)})`);
    if (node.align !== 'left') {
      mod(
        `.multilineTextAlignment(.${node.align === 'right' ? 'trailing' : node.align === 'center' ? 'center' : 'leading'})`,
      );
    }
    // 渐变文字：foregroundStyle 也能用渐变
    const textGradient = node.fillGradient ? swiftFill(node.fillGradient, w, h) : null;
    if (textGradient) mod(`.foregroundStyle(${textGradient})`);
    else if (node.fill?.type === 'solid') mod(`.foregroundStyle(${swiftColor(node.fill.color)})`);
    mod(
      `.frame(width: ${round(w)}, alignment: .${node.align === 'right' ? 'trailing' : node.align === 'center' ? 'center' : 'leading'})`,
    );
  } else if (node.type === 'frame' && node.layout) {
    const l = node.layout;
    const horizontal = l.direction === 'horizontal';
    const align = horizontal
      ? l.baseline
        ? 'firstTextBaseline'
        : { start: 'top', center: 'center', end: 'bottom' }[l.align]
      : { start: 'leading', center: 'center', end: 'trailing' }[l.align];
    const spacing = l.justify === 'spaceBetween' ? '' : `, spacing: ${round(Math.max(0, l.gap))}`;
    lines.push(`${horizontal ? 'HStack' : 'VStack'}(alignment: .${align}${spacing}) {`);
    lines.push(`    // ${wraps(l) ? '换行排列（SwiftUI 要用自定义 Layout 实现），' : ''}子对象依次放在这里`);
    if (l.justify === 'spaceBetween') lines.push('    // 两端对齐：子对象之间放 Spacer()');
    lines.push('}');
    const [top, right, bottom, left] = l.padding;
    if (top || right || bottom || left) {
      mod(
        `.padding(EdgeInsets(top: ${round(top)}, leading: ${round(left)}, bottom: ${round(bottom)}, trailing: ${round(right)}))`,
      );
    }
    mod(`.frame(width: ${round(w)}, height: ${round(h)})`);
    if (node.fill) {
      const fill = swiftFill(node.fill, w, h);
      if (fill) mod(`.background(${fill}, in: ${shape})`);
      else lines.push('    // 图片填充：.background(Image("…").resizable().scaledToFill())');
    }
  } else if (node.type === 'group' || node.type === 'boolean' || node.type === 'path' || node.type === 'polygon') {
    lines.push(
      node.type === 'group'
        ? 'ZStack {'
        : `// ${node.type === 'path' ? '钢笔路径' : node.type === 'polygon' ? '多边形' : '布尔组'}：用 Path 画，或者导出成 SVG / PDF 放进资源`,
    );
    if (node.type === 'group') {
      lines.push('    // 编组里的对象依次放在这里');
      lines.push('}');
    } else lines.push('Image("…")');
    mod(`.frame(width: ${round(w)}, height: ${round(h)})`);
  } else {
    // 形状、画框（没有自动布局）、画板：形状填充，再加描边
    const fill = 'fill' in node && node.fill ? swiftFill(node.fill, w, h) : null;
    if ('fill' in node && node.fill?.type === 'image') {
      lines.push('Image("…")');
      mod('.resizable()');
      mod(node.fill.fit === 'contain' ? '.scaledToFit()' : '.scaledToFill()');
      mod(`.frame(width: ${round(w)}, height: ${round(h)})`);
      mod(`.clipShape(${shape})`);
    } else {
      lines.push(shape);
      mod(fill ? `.fill(${fill})` : '.fill(.clear)');
      mod(`.frame(width: ${round(w)}, height: ${round(h)})`);
    }
  }

  if ('stroke' in node && node.stroke && node.stroke.width > 0 && node.type !== 'path') {
    const { color, width, dash } = node.stroke;
    const style =
      dash && dash.length > 0
        ? `style: StrokeStyle(lineWidth: ${round(width)}, dash: [${dash.map(round).join(', ')}])`
        : `lineWidth: ${round(width)}`;
    const align = strokeAlignOf(node);
    // 内侧描边用 strokeBorder（画在形状里面）；居中、外侧用 stroke（居中画在轮廓上）
    const method = align === 'inside' ? 'strokeBorder' : 'stroke';
    const shapeForStroke =
      shape === 'Rectangle()' || shape.startsWith('RoundedRectangle') || shape === 'Ellipse()' ? shape : 'Rectangle()';
    // 渐变描边：stroke 也能用渐变（相对位置按节点的大小，和填充的渐变一样）
    const paint = (node.stroke.gradient && swiftFill(node.stroke.gradient, w, h)) || swiftColor(color);
    mod(`.overlay(${shapeForStroke}.${method}(${paint}, ${style}))`);
    if (align === 'outside')
      lines.push('    // 外侧描边：SwiftUI 没有，按居中画；要完全一样可以把形状放大描边宽度的一半');
  }
  if (node.type === 'frame' && node.clip && !(node.fill?.type === 'image')) mod(`.clipShape(${shape})`);

  const effects = (node.effects ?? []).filter((e) => !e.hidden);
  for (const e of effects) {
    if (e.type === 'dropShadow') {
      mod(
        `.shadow(color: ${swiftColor(e.color)}, radius: ${round(blurSigma(e.blur))}, x: ${round(e.x)}, y: ${round(e.y)})`,
      );
      if (e.spread) lines.push('    // 扩展：SwiftUI 的阴影没有扩展，可以先给形状加一层放大的底再投影');
    } else if (e.type === 'innerShadow') {
      lines.push(
        `    // 内阴影（iOS 16 起）：.fill(${swiftColor({ r: 1, g: 1, b: 1, a: 1 })}.shadow(.inner(color: ${swiftColor(e.color)}, radius: ${round(blurSigma(e.blur))}, x: ${round(e.x)}, y: ${round(e.y)})))`,
      );
    } else if (e.type === 'layerBlur' && e.radius > 0) {
      mod(`.blur(radius: ${round(blurSigma(e.radius))})`);
    } else if (e.type === 'backgroundBlur' && e.radius > 0) {
      lines.push('    // 背景模糊：.background(.ultraThinMaterial) 之类的材质，模糊程度不能精确指定');
    }
  }

  const degrees = (rotationOf(node.transform) * 180) / Math.PI;
  if (Math.abs(degrees) > 0.01) mod(`.rotationEffect(.degrees(${round(degrees)}))`);
  if (isMirrored(node.transform)) mod('.scaleEffect(x: -1, y: 1)');
  if (node.opacity < 1) mod(`.opacity(${round(node.opacity)})`);
  const swiftBlend = node.blendMode !== 'normal' ? BLEND_NAMES[node.blendMode]?.[0] : null;
  if (swiftBlend) mod(`.blendMode(.${swiftBlend})`);
  return lines;
}

// ───────────────────────── Jetpack Compose ─────────────────────────

function composeShape(node: SceneNode, radii: [number, number, number, number] | null): string {
  if (node.type === 'ellipse' || radii === null) return 'CircleShape';
  const [tl, tr, br, bl] = radii;
  if (tl === 0 && tr === 0 && br === 0 && bl === 0) return 'RectangleShape';
  if (tl === tr && tr === br && br === bl) return `RoundedCornerShape(${round(tl)}.dp)`;
  return `RoundedCornerShape(topStart = ${round(tl)}.dp, topEnd = ${round(tr)}.dp, bottomEnd = ${round(br)}.dp, bottomStart = ${round(bl)}.dp)`;
}

function composeBrush(fill: Fill, w: number, h: number): string | null {
  if (fill.type === 'solid') return null;
  if (fill.type !== 'gradient') return null;
  const stops = normalizeStops(fill.stops)
    .map((s) => `${round(s.offset)}f to ${composeColor(s.color)}`)
    .join(', ');
  const offset = (p: { x: number; y: number }) => `Offset(${round(p.x * w)}f, ${round(p.y * h)}f)`;
  if (fill.kind === 'radial') {
    const radius = Math.hypot((fill.end.x - fill.start.x) * w, (fill.end.y - fill.start.y) * h);
    return `Brush.radialGradient(${stops}, center = ${offset(fill.start)}, radius = ${round(radius)}f)`;
  }
  // Compose 的扫描渐变固定从水平向右开始，没有起始方向的参数；起始方向不是向右时要自己转一下（写在注释里）
  if (fill.kind === 'angular') return `Brush.sweepGradient(${stops}, center = ${offset(fill.start)})`;
  return `Brush.linearGradient(${stops}, start = ${offset(fill.start)}, end = ${offset(fill.end)})`;
}

const COMPOSE_WEIGHTS: Record<number, string> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  400: 'Normal',
  500: 'Medium',
  600: 'SemiBold',
  700: 'Bold',
  800: 'ExtraBold',
  900: 'Black',
};

/** 一个对象写成 Compose：Modifier 链加组件，每行一条 */
export function composeCode(node: SceneNode, context: CssContext): string[] {
  const { width: w, height: h } = context;
  const radii = node.type === 'ellipse' ? null : cornerRadii(node, w, h);
  const shape = composeShape(node, radii);
  const modifiers: string[] = [];
  const notes: string[] = [];
  const add = (text: string): void => {
    modifiers.push(text);
  };

  // Modifier 的顺序有讲究：先旋转、透明度、阴影，再裁剪、背景、描边，最后内边距（内边距在背景里面）
  const degrees = (rotationOf(node.transform) * 180) / Math.PI;
  if (Math.abs(degrees) > 0.01) add(`.rotate(${round(degrees)}f)`);
  if (isMirrored(node.transform)) add('.scale(scaleX = -1f, scaleY = 1f)');
  if (node.opacity < 1) add(`.alpha(${round(node.opacity)}f)`);
  const composeBlend = node.blendMode !== 'normal' ? BLEND_NAMES[node.blendMode]?.[1] : null;
  if (composeBlend) {
    add(`.graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }`);
    notes.push(`// 混合模式：在 drawWithContent 里用 BlendMode.${composeBlend} 画`);
  }
  if (node.type !== 'text') add(`.size(${round(w)}.dp, ${round(h)}.dp)`);
  else add(`.width(${round(w)}.dp)`);

  const effects = (node.effects ?? []).filter((e) => !e.hidden);
  for (const e of effects) {
    if (e.type === 'dropShadow') {
      // Compose 的 shadow 是按高度的材质阴影，没有颜色偏移；1.9 起有 dropShadow 可以写颜色和偏移
      add(
        `.dropShadow(${shape}, Shadow(radius = ${round(blurSigma(e.blur) * 2)}.dp, spread = ${round(e.spread)}.dp, color = ${composeColor(e.color)}, offset = DpOffset(${round(e.x)}.dp, ${round(e.y)}.dp)))`,
      );
    } else if (e.type === 'innerShadow') {
      add(
        `.innerShadow(${shape}, Shadow(radius = ${round(blurSigma(e.blur) * 2)}.dp, spread = ${round(e.spread)}.dp, color = ${composeColor(e.color)}, offset = DpOffset(${round(e.x)}.dp, ${round(e.y)}.dp)))`,
      );
    } else if (e.type === 'layerBlur' && e.radius > 0) {
      add(`.blur(${round(blurSigma(e.radius))}.dp)`);
    } else if (e.type === 'backgroundBlur' && e.radius > 0) {
      notes.push('// 背景模糊：Compose 没有现成的，Android 12 起可以用 RenderEffect.createBlurEffect 自己做');
    }
  }
  if (effects.some((e) => e.type === 'dropShadow' || e.type === 'innerShadow')) {
    notes.push('// dropShadow / innerShadow 是 Compose 1.9 起的；更早的版本只有 .shadow(elevation)，颜色和偏移写不了');
  }

  const clips = node.type !== 'text' && (shape !== 'RectangleShape' || (node.type === 'frame' && node.clip));
  if (clips && (node.type !== 'frame' || node.clip || node.fill)) add(`.clip(${shape})`);
  if (node.type !== 'text' && 'fill' in node && node.fill) {
    if (node.fill.type === 'solid') add(`.background(${composeColor(node.fill.color)})`);
    else if (node.fill.type === 'gradient') {
      add(`.background(${composeBrush(node.fill, w, h)})`);
      notes.push('// 渐变的起止点是像素：上面按 1x 写的，实际要乘屏幕密度（LocalDensity）');
    } else notes.push('// 图片填充：用 Image(painterResource(…), contentScale = ContentScale.Crop) 放在里面');
  }
  if ('stroke' in node && node.stroke && node.stroke.width > 0 && node.type !== 'path') {
    // 渐变描边：border 也能用 Brush
    const brush = node.stroke.gradient ? composeBrush(node.stroke.gradient, w, h) : null;
    add(`.border(${round(node.stroke.width)}.dp, ${brush ?? composeColor(node.stroke.color)}, ${shape})`);
    if (node.stroke.dash && node.stroke.dash.length > 0)
      notes.push('// 虚线描边：border 画不了，要在 drawBehind 里用 PathEffect.dashPathEffect 画');
    if (strokeAlignOf(node) !== 'inside')
      notes.push('// border 画在形状里面（内侧描边）；居中、外侧的描边差半个或一个线宽');
  }

  const modifierParam: string[] =
    modifiers.length === 0 ? [] : ['modifier = Modifier', ...modifiers.map((m) => `    ${m}`)];
  const call = (name: string, params: (string | string[])[], body?: string): string[] => {
    const lines = [`${name}(`];
    for (const param of params) {
      const list = typeof param === 'string' ? (param ? [param] : []) : param;
      list.forEach((line, i) => lines.push(`    ${line}${i === list.length - 1 ? ',' : ''}`));
    }
    if (body) lines.push(') {', `    // ${body}`, '}');
    else lines.push(')');
    return lines;
  };

  const lines: string[] = [];
  if (node.type === 'text') {
    const s = node.style;
    const weight = nearestWeight(s.fontWeight);
    const decoration =
      s.underline && s.strikethrough
        ? 'TextDecoration.combine(listOf(TextDecoration.Underline, TextDecoration.LineThrough))'
        : s.underline
          ? 'TextDecoration.Underline'
          : s.strikethrough
            ? 'TextDecoration.LineThrough'
            : '';
    const align = { left: '', center: 'Center', right: 'End', justify: 'Justify' }[node.align];
    lines.push(
      `// 字体：${s.fontFamily.latin} / ${s.fontFamily.cjk}，放进 res/font 后用 fontFamily = FontFamily(Font(R.font.…))`,
    );
    lines.push(
      ...call('Text', [
        `text = ${kotlinString(node.text)}`,
        modifierParam,
        `fontSize = ${round(s.fontSize)}.sp`,
        weight !== 400 ? `fontWeight = FontWeight.${COMPOSE_WEIGHTS[weight]}` : '',
        s.italic ? 'fontStyle = FontStyle.Italic' : '',
        s.letterSpacing ? `letterSpacing = ${round(s.letterSpacing)}.sp` : '',
        `lineHeight = ${round(s.lineHeight * s.fontSize)}.sp`,
        decoration ? `textDecoration = ${decoration}` : '',
        align ? `textAlign = TextAlign.${align}` : '',
        // 渐变文字：TextStyle 有 brush
        node.fillGradient
          ? `brush = ${composeBrush(node.fillGradient, w, h)}`
          : node.fill?.type === 'solid'
            ? `color = ${composeColor(node.fill.color)}`
            : '',
      ]),
    );
  } else if (node.type === 'frame' && node.layout) {
    const l = node.layout;
    const horizontal = l.direction === 'horizontal';
    const [top, right, bottom, left] = l.padding;
    if (top || right || bottom || left) {
      modifierParam.push(
        `    .padding(start = ${round(left)}.dp, top = ${round(top)}.dp, end = ${round(right)}.dp, bottom = ${round(bottom)}.dp)`,
      );
      if (modifierParam.length === 1) modifierParam.unshift('modifier = Modifier');
    }
    const mainAlign = horizontal
      ? { start: 'Start', center: 'CenterHorizontally', end: 'End' }
      : { start: 'Top', center: 'CenterVertically', end: 'Bottom' };
    const arrangement =
      l.justify === 'spaceBetween'
        ? 'Arrangement.SpaceBetween'
        : `Arrangement.spacedBy(${round(Math.max(0, l.gap))}.dp${l.justify === 'start' ? '' : `, Alignment.${mainAlign[l.justify]}`})`;
    const cross = horizontal
      ? `verticalAlignment = Alignment.${{ start: 'Top', center: 'CenterVertically', end: 'Bottom' }[l.align]}`
      : `horizontalAlignment = Alignment.${{ start: 'Start', center: 'CenterHorizontally', end: 'End' }[l.align]}`;
    const name = wraps(l) ? (horizontal ? 'FlowRow' : 'FlowColumn') : horizontal ? 'Row' : 'Column';
    // 按基线对齐：Compose 要给每个子对象加 Modifier.alignByBaseline()
    const body =
      horizontal && l.baseline ? '子对象依次放在这里，每个加 Modifier.alignByBaseline()' : '子对象依次放在这里';
    lines.push(
      ...call(
        name,
        [modifierParam, `${horizontal ? 'horizontalArrangement' : 'verticalArrangement'} = ${arrangement}`, cross],
        body,
      ),
    );
  } else if (node.type === 'path' || node.type === 'polygon' || node.type === 'boolean') {
    const what = node.type === 'path' ? '钢笔路径' : node.type === 'polygon' ? '多边形' : '布尔组';
    lines.push(`// ${what}：导出成 SVG 转成 Vector Drawable，用 Image 放`);
    lines.push(
      ...call('Image', ['painter = painterResource(R.drawable.…)', 'contentDescription = null', modifierParam]),
    );
  } else {
    const container = node.type === 'group' || node.type === 'frame' || node.type === 'artboard';
    lines.push(...call('Box', [modifierParam], container ? '里面的对象依次放在这里' : undefined));
  }
  return [...notes, ...lines];
}
