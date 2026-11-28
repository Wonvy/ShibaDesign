import { describe, expect, it } from 'vitest';
import {
  composeCode,
  composeColor,
  createNode,
  multiply,
  rgba,
  rotation,
  solid,
  swiftColor,
  swiftUICode,
  translation,
  type GradientFill,
} from '../src';

const base = { parent: 'p', index: 'a0', seq: 1 };

/** 100 × 60 的红色圆角矩形，内侧 2 宽的黑描边，往下 4、模糊 8 的投影，50% 不透明，转了 30° */
function card() {
  return createNode('rect', {
    ...base,
    transform: multiply(translation(10, 10), rotation(Math.PI / 6)),
    size: [100, 60],
    cornerRadius: 12,
    fill: solid(rgba(1, 0, 0)),
    stroke: { color: rgba(0, 0, 0), width: 2, align: 'inside' },
    opacity: 0.5,
    effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.25), x: 0, y: 4, blur: 8, spread: 0 }],
  });
}

describe('写成 SwiftUI', () => {
  it('形状：圆角矩形加填充、内侧描边用 strokeBorder、投影的半径按标准差、不透明度、旋转', () => {
    const code = swiftUICode(card(), { width: 100, height: 60 });
    expect(code[0]).toBe('RoundedRectangle(cornerRadius: 12)');
    expect(code).toContain('    .fill(Color(red: 1, green: 0, blue: 0))');
    expect(code).toContain('    .frame(width: 100, height: 60)');
    expect(code).toContain(
      '    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color(red: 0, green: 0, blue: 0), lineWidth: 2))',
    );
    expect(code).toContain(
      '    .shadow(color: Color(red: 0, green: 0, blue: 0, opacity: 0.25), radius: 4, x: 0, y: 4)',
    );
    expect(code).toContain('    .rotationEffect(.degrees(30))');
    expect(code).toContain('    .opacity(0.5)');
  });

  it('文字：转义引号和换行，自定义字体加字重，行距是多出来的部分', () => {
    const text = createNode('text', {
      ...base,
      text: 'Say "hi"\nok',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 20,
        fontWeight: 600,
        lineHeight: 1.5,
        letterSpacing: 1,
      },
      align: 'center',
      sizing: 'auto',
      fill: solid(rgba(0.2, 0.4, 0.6)),
    });
    const code = swiftUICode(text, { width: 80, height: 60 });
    expect(code[0]).toBe('Text("Say \\"hi\\"\\nok")');
    expect(code).toContain('    .font(.custom("Inter", size: 20).weight(.semibold))');
    expect(code).toContain('    .kerning(1)');
    expect(code).toContain('    .lineSpacing(10)');
    expect(code).toContain('    .multilineTextAlignment(.center)');
    expect(code).toContain('    .foregroundStyle(Color(red: 0.2, green: 0.4, blue: 0.6))');
  });

  it('自动布局的画框写成 HStack，内边距写成 EdgeInsets；线性渐变按单位坐标写起止点', () => {
    const gradient: GradientFill = {
      type: 'gradient',
      kind: 'linear',
      start: { x: 0, y: 0.5 },
      end: { x: 1, y: 0.5 },
      stops: [
        { offset: 0, color: rgba(1, 1, 1) },
        { offset: 1, color: rgba(0, 0, 0) },
      ],
    };
    const frame = createNode('frame', {
      ...base,
      size: [300, 80],
      cornerRadius: 8,
      fill: gradient,
      stroke: null,
      clip: false,
      layout: {
        direction: 'horizontal',
        gap: 12,
        padding: [8, 16, 8, 16],
        justify: 'start',
        align: 'center',
        sizing: { h: 'fixed', v: 'fixed' },
      },
    });
    const code = swiftUICode(frame, { width: 300, height: 80 });
    expect(code[0]).toBe('HStack(alignment: .center, spacing: 12) {');
    expect(code).toContain('    .padding(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))');
    expect(code.find((l) => l.includes('.background('))).toContain(
      'LinearGradient(stops: [.init(color: Color(red: 1, green: 1, blue: 1), location: 0), .init(color: Color(red: 0, green: 0, blue: 0), location: 1)], startPoint: UnitPoint(x: 0, y: 0.5), endPoint: UnitPoint(x: 1, y: 0.5))',
    );

    const compose = composeCode(frame, { width: 300, height: 80 });
    expect(compose[0]).toContain('像素');
    expect(compose).toContain('Row(');
    expect(compose).toContain('    horizontalArrangement = Arrangement.spacedBy(12.dp),');
    expect(compose).toContain('    verticalAlignment = Alignment.CenterVertically,');
    expect(compose.join('\n')).toContain(
      '.background(Brush.linearGradient(0f to Color(0xFFFFFFFF), 1f to Color(0xFF000000), start = Offset(0f, 40f), end = Offset(300f, 40f)))',
    );
    // 内边距在背景后面（背景包住内边距）
    const joined = compose.join('\n');
    expect(joined.indexOf('.padding(')).toBeGreaterThan(joined.indexOf('.background('));
  });
});

describe('写成 Compose', () => {
  it('形状：Modifier 链按旋转、透明度、尺寸、阴影、裁剪、背景、描边的顺序；参数后面都有逗号', () => {
    const code = composeCode(card(), { width: 100, height: 60 });
    const joined = code.join('\n');
    expect(joined).toContain(
      'Box(\n    modifier = Modifier\n        .rotate(30f)\n        .alpha(0.5f)\n        .size(100.dp, 60.dp)',
    );
    expect(joined).toContain(
      '.dropShadow(RoundedCornerShape(12.dp), Shadow(radius = 8.dp, spread = 0.dp, color = Color(0x40000000), offset = DpOffset(0.dp, 4.dp)))',
    );
    expect(joined).toContain('.clip(RoundedCornerShape(12.dp))');
    expect(joined).toContain('.background(Color(0xFFFF0000))');
    expect(joined).toContain('.border(2.dp, Color(0xFF000000), RoundedCornerShape(12.dp)),\n)');
  });

  it('文字：字符串里的 $ 和引号转义，字号、字重、行高按 sp', () => {
    const text = createNode('text', {
      ...base,
      text: 'Price $5 "now"',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 16,
        fontWeight: 700,
        lineHeight: 1.25,
        letterSpacing: 0,
        underline: true,
      },
      align: 'right',
      sizing: 'auto',
      fill: solid(rgba(0, 0, 0)),
    });
    const code = composeCode(text, { width: 120, height: 20 });
    expect(code).toContain('Text(');
    expect(code).toContain('    text = "Price \\$5 \\"now\\"",');
    expect(code).toContain('    fontSize = 16.sp,');
    expect(code).toContain('    fontWeight = FontWeight.Bold,');
    expect(code).toContain('    lineHeight = 20.sp,');
    expect(code).toContain('    textDecoration = TextDecoration.Underline,');
    expect(code).toContain('    textAlign = TextAlign.End,');
    expect(code).toContain('    color = Color(0xFF000000),');
    expect(code.at(-1)).toBe(')');
  });

  it('颜色的写法', () => {
    expect(composeColor(rgba(1, 0.5, 0, 0.5))).toBe('Color(0x80FF8000)');
    expect(swiftColor(rgba(1, 0.5, 0, 0.5))).toBe('Color(red: 1, green: 0.5, blue: 0, opacity: 0.5)');
  });
});
