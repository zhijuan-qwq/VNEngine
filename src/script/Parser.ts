import { parse, SyntaxError } from './parser.js';
import type { ParseResult } from './parser.js';
import type {
  Command,
  LayeredImageDecl,
  LayeredImagePreset,
  LayeredImageStackItem,
  Script,
} from '@/types/script';
import { isTransitionName } from '@/script/commands/schema';
import { VNScriptError } from './errors';

interface LayeredImageCommandArgs {
  id: string;
  stack: LayeredImageStackItem[];
  presets: LayeredImagePreset[];
}

function toLayeredImageDecl(command: Command): LayeredImageDecl {
  const args = command.args as unknown as LayeredImageCommandArgs;
  return {
    id: args.id,
    stack: args.stack,
    presets: args.presets,
    line: command.line,
  };
}

class Parser {
  public parseScript(source: string): Script {
    if (typeof source !== 'string') {
      throw new TypeError('Source must be a string');
    }
    const normalized = source.endsWith('\n') ? source : source + '\n';
    let parseResult: ParseResult;
    try {
      parseResult = parse(normalized);
    } catch (error: unknown) {
      const line =
        error instanceof SyntaxError
          ? error.location?.start.line
          : typeof (error as { line?: unknown }).line === 'number'
            ? (error as { line: number }).line
            : undefined;
      throw new VNScriptError(
        error instanceof Error ? error.message : String(error),
        { phase: 'parse', line },
        { cause: error },
      );
    }
    const script: Script = {
      name: '',
      commands: parseResult.commands,
      labels: new Map<string, number>(),
      metadata: parseResult.metadata,
      layeredImages: new Map<string, LayeredImageDecl>(),
    };
    parseResult.commands.forEach((command, index) => {
      if (command.type === 'label' && typeof command.args.name === 'string') {
        const name = command.args.name;
        if (script.labels.has(name)) {
          throw new VNScriptError(
            `Duplicate label "${name}" at line ${command.line}.`,
            { phase: 'parse', line: command.line },
          );
        }
        script.labels.set(name, index);
      }
      if (command.type === 'layeredImage') {
        const decl = toLayeredImageDecl(command);
        const first = script.layeredImages.get(decl.id);
        if (first) {
          throw new VNScriptError(
            `Duplicate layered image "${decl.id}" at line ${command.line} ` +
              `(first declared at line ${first.line}).`,
            { phase: 'parse', line: command.line },
          );
        }
        for (const preset of decl.presets) {
          if (isTransitionName(preset.name)) {
            throw new VNScriptError(
              `Preset "${preset.name}" of layered image "${decl.id}" ` +
                `at line ${preset.line} conflicts with a transition name.`,
              { phase: 'parse', line: preset.line },
            );
          }
        }
        script.layeredImages.set(decl.id, decl);
      }
    });
    return script;
  }
}

export default Parser;
