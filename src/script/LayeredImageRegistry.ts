import type { LayeredImageDecl } from '@/types/script';
import { VNScriptError } from './errors';

export interface LayeredImageRegistrySnapshot {
  byId: Map<string, { decl: LayeredImageDecl; scriptId: string }>;
  byScript: Map<string, Map<string, LayeredImageDecl>>;
}

/**
 * 分层立绘声明的全局注册表。
 *
 * 声明跨脚本累积；同一脚本再次加载时整体替换该脚本的旧声明。
 * 不同脚本声明同一 id 视为错误。读档时用 snapshot/restore 保证失败可回滚。
 */
export class LayeredImageRegistry {
  private byId = new Map<
    string,
    { decl: LayeredImageDecl; scriptId: string }
  >();
  private byScript = new Map<string, Map<string, LayeredImageDecl>>();

  /** 只校验跨脚本重名，不改动注册表；供 ScriptEngine 在解释器 load 前预检 */
  public assertCompatible(
    scriptId: string,
    decls: ReadonlyMap<string, LayeredImageDecl>,
  ): void {
    for (const [id, decl] of decls) {
      const owner = this.byId.get(id);
      if (owner && owner.scriptId !== scriptId) {
        throw new VNScriptError(
          `Layered image "${id}" declared in script "${scriptId}" ` +
            `at line ${decl.line} conflicts with script "${owner.scriptId}" ` +
            `at line ${owner.decl.line}.`,
          { phase: 'load', script: scriptId, line: decl.line },
        );
      }
    }
  }

  /** 替换某个脚本的全部声明；声明对象在解析后视为不可变，这里只复制 Map */
  public registerScript(
    scriptId: string,
    decls: ReadonlyMap<string, LayeredImageDecl>,
  ): void {
    this.assertCompatible(scriptId, decls);
    this.dropScript(scriptId);
    if (decls.size === 0) return;
    const copy = new Map(decls);
    this.byScript.set(scriptId, copy);
    for (const [id, decl] of copy) {
      this.byId.set(id, { decl, scriptId });
    }
  }

  public get(id: string): LayeredImageDecl | null {
    return this.byId.get(id)?.decl ?? null;
  }

  public has(id: string): boolean {
    return this.byId.has(id);
  }

  public all(): LayeredImageDecl[] {
    return [...this.byId.values()].map((entry) => entry.decl);
  }

  /** 当前提供声明的脚本 id（按注册顺序） */
  public scriptIds(): string[] {
    return [...this.byScript.keys()];
  }

  public snapshot(): LayeredImageRegistrySnapshot {
    return {
      byId: new Map(this.byId),
      byScript: new Map(
        [...this.byScript].map(([scriptId, decls]) => [
          scriptId,
          new Map(decls),
        ]),
      ),
    };
  }

  public restore(snapshot: LayeredImageRegistrySnapshot): void {
    this.byId = new Map(snapshot.byId);
    this.byScript = new Map(
      [...snapshot.byScript].map(([scriptId, decls]) => [
        scriptId,
        new Map(decls),
      ]),
    );
  }

  public removeScript(scriptId: string): void {
    this.dropScript(scriptId);
  }

  public clear(): void {
    this.byId.clear();
    this.byScript.clear();
  }

  private dropScript(scriptId: string): void {
    const prev = this.byScript.get(scriptId);
    if (!prev) return;
    this.byScript.delete(scriptId);
    for (const id of prev.keys()) {
      if (this.byId.get(id)?.scriptId === scriptId) {
        this.byId.delete(id);
      }
    }
  }
}

export default LayeredImageRegistry;
