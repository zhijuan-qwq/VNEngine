import Parser from '../Parser';
import { VNScriptError } from '../errors';
import type { LayeredImageGroup } from '@/types/script';

const parser = new Parser();

function parse(source: string) {
  return parser.parseScript(source);
}

function expectParseError(
  source: string,
  message: string,
  line?: number,
): void {
  try {
    parse(source);
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(VNScriptError);
    expect((error as Error).message).toContain(message);
    expect(error).toMatchObject({ phase: 'parse' });
    if (line !== undefined) {
      expect(error).toMatchObject({ line });
    }
  }
}

const DECLARATION = `@layeredImage ch_hero
  always hero_body

  group eyes default=open
    open hero_eyes_open
    smile hero_eyes_smile

  group glasses
    on hero_glasses

  preset smile eyes=smile
@endlayeredImage
`;

describe('@layeredImage parsing', () => {
  it('should collect stack, variants, defaults and presets with line numbers', () => {
    const script = parse(DECLARATION);
    const decl = script.layeredImages.get('ch_hero');
    expect(decl).toBeDefined();
    expect(decl?.line).toBe(1);
    expect(decl?.stack).toHaveLength(3);

    expect(decl?.stack[0]).toEqual({
      type: 'always',
      asset: 'hero_body',
      line: 2,
    });
    const eyes = decl?.stack[1] as LayeredImageGroup;
    expect(eyes).toMatchObject({
      type: 'group',
      name: 'eyes',
      default: 'open',
      line: 4,
    });
    expect(eyes.variants).toEqual([
      { name: 'open', asset: 'hero_eyes_open', line: 5 },
      { name: 'smile', asset: 'hero_eyes_smile', line: 6 },
    ]);
    const glasses = decl?.stack[2] as LayeredImageGroup;
    expect(glasses.default).toBeNull();
    expect(decl?.presets).toEqual([
      { name: 'smile', layers: { eyes: 'smile' }, line: 11 },
    ]);
  });

  it('should keep the declaration command in place without shifting labels', () => {
    const script = parse(`@label start\n${DECLARATION}@say Hero "hi"\n`);
    expect(script.commands[0]).toMatchObject({ type: 'label' });
    expect(script.commands[1]).toMatchObject({ type: 'layeredImage' });
    expect(script.labels.get('start')).toBe(0);
  });

  it('should accept omitted defaults, comments and all indentation styles', () => {
    const script = parse(
      `@layeredImage x
// comment
\tgroup face
  calm a
    smile b // trailing
\t\tpreset p face=smile
@endlayeredImage
`,
    );
    const decl = script.layeredImages.get('x');
    expect(decl?.stack[0]).toMatchObject({
      type: 'group',
      name: 'face',
      default: null,
    });
  });

  it('should allow group_a and none2 as variant names', () => {
    const script = parse(
      `@layeredImage x
  group g
    group_a a
    none2 b
@endlayeredImage
`,
    );
    const group = script.layeredImages.get('x')?.stack[0] as LayeredImageGroup;
    expect(group.variants.map((v) => v.name)).toEqual(['group_a', 'none2']);
  });

  it('should reject a block without @endlayeredImage', () => {
    expectParseError('@layeredImage x\n  always a\n', 'Expected');
  });

  it('should reject an empty block', () => {
    expectParseError(
      '@layeredImage x\n@endlayeredImage\n',
      'must contain at least one layer',
      1,
    );
  });

  it('should reject a variant line outside a group', () => {
    expectParseError(
      '@layeredImage x\n  open a\n@endlayeredImage\n',
      'Expected',
    );
  });

  it('should reject duplicate groups', () => {
    expectParseError(
      `@layeredImage x
  group g
    a a
  group g
    b b
@endlayeredImage
`,
      'Duplicate group "g"',
      4,
    );
  });

  it('should reject duplicate variants', () => {
    expectParseError(
      `@layeredImage x
  group g
    a a
    a b
@endlayeredImage
`,
      'Duplicate variant "a"',
      4,
    );
  });

  it('should reject a group without variants', () => {
    expectParseError(
      `@layeredImage x
  group g
  group h
    a a
@endlayeredImage
`,
      'Group "g" has no variants',
      2,
    );
  });

  it('should reject an unknown default variant', () => {
    expectParseError(
      `@layeredImage x
  group g default=nope
    a a
@endlayeredImage
`,
      'Default "nope" is not a variant',
      2,
    );
  });

  it('should reject presets that reference unknown groups', () => {
    expectParseError(
      `@layeredImage x
  group g
    a a
  preset p missing=a
@endlayeredImage
`,
      'refers to unknown group "missing"',
      4,
    );
  });

  it('should reject presets that reference unknown variants', () => {
    expectParseError(
      `@layeredImage x
  group g
    a a
  preset p g=nope
@endlayeredImage
`,
      '"nope" is not a variant of group "g"',
      4,
    );
  });

  it('should reject a group written twice in one preset', () => {
    expectParseError(
      `@layeredImage x
  group g
    a a
  preset p g=a g=a
@endlayeredImage
`,
      'Duplicate group "g" in preset "p"',
      4,
    );
  });

  it('should reject reserved group names', () => {
    expectParseError(
      `@layeredImage x
  group sprite
    a a
@endlayeredImage
`,
      'Group name "sprite" is reserved',
      2,
    );
  });

  it('should reject reserved variant names', () => {
    expectParseError(
      `@layeredImage x
  group g
    none a
@endlayeredImage
`,
      'Expected',
    );
    expectParseError(
      `@layeredImage x
  group g
    true a
@endlayeredImage
`,
      'Expected',
    );
  });

  it('should reject a stray @endlayeredImage', () => {
    expectParseError('@endlayeredImage\n', 'Expected');
  });

  it('should treat @layeredImageX as a generic unknown command', () => {
    const script = parse('@layeredImageX foo\n');
    expect(script.commands[0]).toMatchObject({
      type: 'layeredImageX',
      args: { '0': 'foo' },
    });
  });

  it('should reject duplicate declaration ids', () => {
    expectParseError(
      `${DECLARATION}${DECLARATION}`,
      'Duplicate layered image "ch_hero"',
      13,
    );
  });

  it('should reject presets that collide with transition names', () => {
    expectParseError(
      `@layeredImage x
  group g
    a a
  preset fade g=a
@endlayeredImage
`,
      'conflicts with a transition name',
      4,
    );
  });
});
