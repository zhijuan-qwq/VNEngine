import type { LayeredImageDecl } from '@/types/script';
import LayeredImageRegistry from '../LayeredImageRegistry';
import { VNScriptError } from '../errors';

function decl(id: string, line = 1): LayeredImageDecl {
  return {
    id,
    line,
    stack: [{ type: 'always', asset: `${id}_body`, line }],
    presets: [],
  };
}

function mapOf(...decls: LayeredImageDecl[]): Map<string, LayeredImageDecl> {
  return new Map(decls.map((entry) => [entry.id, entry]));
}

describe('LayeredImageRegistry', () => {
  it('should register declarations and report their script ids', () => {
    const registry = new LayeredImageRegistry();
    registry.registerScript('chapter1', mapOf(decl('a'), decl('b')));

    expect(registry.get('a')).toMatchObject({ id: 'a' });
    expect(registry.get('b')).toMatchObject({ id: 'b' });
    expect(registry.get('missing')).toBeNull();
    expect(registry.scriptIds()).toEqual(['chapter1']);
  });

  it('should replace all declarations when a script is registered again', () => {
    const registry = new LayeredImageRegistry();
    registry.registerScript('chapter1', mapOf(decl('a')));
    registry.registerScript('chapter1', mapOf(decl('b')));

    expect(registry.get('a')).toBeNull();
    expect(registry.get('b')).toMatchObject({ id: 'b' });
    expect(registry.scriptIds()).toEqual(['chapter1']);
  });

  it('should reject the same id from two scripts without changing state', () => {
    const registry = new LayeredImageRegistry();
    registry.registerScript('chapter1', mapOf(decl('a')));

    expect(() => registry.registerScript('chapter2', mapOf(decl('a')))).toThrow(
      VNScriptError,
    );
    expect(registry.get('a')).toMatchObject({ id: 'a' });
    expect(registry.scriptIds()).toEqual(['chapter1']);
  });

  it('should allow the same script id to be validated without mutating', () => {
    const registry = new LayeredImageRegistry();
    registry.registerScript('chapter1', mapOf(decl('a')));

    expect(() =>
      registry.assertCompatible('chapter1', mapOf(decl('a'), decl('b'))),
    ).not.toThrow();
    expect(registry.get('b')).toBeNull();
  });

  it('should drop a script and its declarations when it has none left', () => {
    const registry = new LayeredImageRegistry();
    registry.registerScript('chapter1', mapOf(decl('a')));
    registry.registerScript('chapter1', new Map());

    expect(registry.get('a')).toBeNull();
    expect(registry.scriptIds()).toEqual([]);
  });

  it('should snapshot and restore the whole registry', () => {
    const registry = new LayeredImageRegistry();
    registry.registerScript('chapter1', mapOf(decl('a')));
    const snapshot = registry.snapshot();

    registry.clear();
    expect(registry.get('a')).toBeNull();
    expect(registry.scriptIds()).toEqual([]);

    registry.restore(snapshot);
    expect(registry.get('a')).toMatchObject({ id: 'a' });
    expect(registry.scriptIds()).toEqual(['chapter1']);
  });
});
