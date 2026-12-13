// VNScript PEG Grammar — VNEngine 视觉小说脚本语言
// 编译: npm run build:parser (peggy --format es src/script/grammar.pegjs -o src/script/parser.js)
// 目标: TypeScript (Peggy 5.x)
// 这是 VNScript DSL 的权威语法定义，替代 doc/script-dsl.md 中的 EBNF。
// 文档与解析器不一致时以解析器为准。本文件只管语法层：
// 词法、行结构、表达式，以及解析阶段就能确定的错误（元数据顺序与重复、
// 空选项块、同一参数写两次）。重复标签由 Parser.ts 检查，不在这里处理。
// 各指令的参数声明也不在这里校验。
// - 名字（标识符）可以包含汉字。
// - 有专用语法的指令（@if @elseif @say @label @choice @endchoice
//   @layeredImage @endlayeredImage 和变量指令）
//   写错时直接报语法错误，不再退回成通用指令。
// - 富文本标签里的值（颜色、字号、速度、停顿）不在这里校验，由引擎负责。

// ============================================================
// 顶层结构
// ============================================================

Script
  = lines:Line*
  {
    const seen = new Set();
    let metaDone = false;
    const commands = [];
    const metadata = {};

    for (const ln of lines) {
      if (ln.type === 'meta') {
        if (metaDone) {
          const error = new Error(
            `@${ln.key} must appear before all other content (line ${ln.line})`
          );
          error.line = ln.line;
          throw error;
        }
        if (seen.has(ln.key)) {
          const error = new Error(
            `Duplicate metadata: @${ln.key} (line ${ln.line})`
          );
          error.line = ln.line;
          throw error;
        }
        seen.add(ln.key);
        metadata[ln.key] = ln.value;
      } else if (ln.type === 'command') {
        metaDone = true;
        commands.push(ln.command);
      }
      // blank / comment 跳过
    }

    return { commands, metadata };
  }

Line
  = ChoiceBlock
  / LayeredImageBlock
  / IfLine
  / SayLine
  / LabelDeclaration
  / MetadataLine
  / DialogLine
  / VariableCommandLine
  / GenericCommandLine
  / CommentLine
  / BlankLine

// ============================================================
// 空白与基础词法（scannerless — 直接逐字符匹配）
// ============================================================

_ "inline whitespace"
  = [ \t]*

__ "mandatory whitespace"
  = [ \t]+

_lineEnd "line end"
  = "\r\n" / "\n" / "\r"

TrailingComment "trailing comment"
  = "//" [^\r\n]*

// 最后一行允许没有换行符（文件末尾不强制换行）
EndOfLine "end of line"
  = _ TrailingComment? (_lineEnd / !.)

// ============================================================
// 标识符与字面量
// ============================================================

// 名字：以字母、下划线或汉字开头；后面可以是字母、数字、下划线、连字符或汉字。
// 汉字范围是 \u3400-\u4DBF（扩展 A）和 \u4E00-\u9FFF（基本区）。
Identifier "identifier"
  = [a-zA-Z_\u3400-\u4DBF\u4E00-\u9FFF]
    [a-zA-Z0-9_\u3400-\u4DBF\u4E00-\u9FFF-]*
  { return text(); }

IdentifierChar "identifier char"
  = [a-zA-Z0-9_\u3400-\u4DBF\u4E00-\u9FFF-]

StringLiteral "string literal"
  = '"' chars:DoubleStringChar* '"' { return chars.join(''); }

DoubleStringChar
  = "\\" esc:EscapeChar { return esc; }
  / [^"\\\n\r]

EscapeChar
  = "n"  { return '\n'; }
  / "t"  { return '\t'; }
  / "\\" { return '\\'; }
  / '"'  { return '"'; }

NumberLiteral "number literal"
  = "-"? [0-9]+ ("." [0-9]+)? { return parseFloat(text()); }

DurationLiteral "duration literal"
  = value:NumberLiteral unit:("ms" / "s")
  { return { value, unit }; }

// 必须整词匹配：true_end、falsehood 是合法的普通词，不能被当成布尔值切开
BooleanLiteral "boolean literal"
  = v:("true" / "false") !IdentifierChar { return v === 'true'; }

VariableRef "variable reference"
  = "$" id:Identifier { return { type: 'var', name: id }; }

FlagCheckExpr "flag check"
  = "?" id:Identifier { return { type: 'flag', name: id }; }

Literal
  = DurationLiteral
  / StringLiteral
  / NumberLiteral
  / BooleanLiteral
  / VariableRef
  / FlagCheckExpr
  / Identifier

// ============================================================
// 表达式 — 按优先级分层，使用重复 + reduce 实现左结合
//
// 优先级 (低 → 高):
//   or → and → == != > >= < <= → + - → * / % → ! - (一元) → primary
//
// 比较运算不能连写（CompExpr 只接受一个比较符）。
// 二元运算符两侧必须有空格（__），一元运算符可以紧贴操作数。
// ============================================================

OrExpr "logical OR"
  = head:AndExpr tail:(__ "or" !IdentifierChar __ @AndExpr)*
  {
    return tail.reduce(
      (left, right) => ({ type: 'binary', op: 'or', left, right }),
      head,
    );
  }

AndExpr "logical AND"
  = head:CompExpr tail:(__ "and" !IdentifierChar __ @CompExpr)*
  {
    return tail.reduce(
      (left, right) => ({ type: 'binary', op: 'and', left, right }),
      head,
    );
  }

CompExpr "comparison"
  = left:ArithExpr
    rhs:(__ op:CompOp __ right:ArithExpr { return { op, right }; })?
  {
    if (!rhs) return left;
    return { type: 'binary', op: rhs.op, left, right: rhs.right };
  }

CompOp "comparison operator"
  = ">=" / "<=" / "!=" / "==" / ">" / "<"

ArithExpr "arithmetic"
  = head:Term tail:(__ op:AddOp __ t:Term { return { op, term: t }; })*
  {
    return tail.reduce(
      (left, r) => ({ type: 'binary', op: r.op, left, right: r.term }),
      head,
    );
  }

AddOp "additive operator"
  = "+" / "-"

Term "term"
  = head:Unary tail:(__ op:MulOp __ u:Unary { return { op, term: u }; })*
  {
    return tail.reduce(
      (left, r) => ({ type: 'binary', op: r.op, left, right: r.term }),
      head,
    );
  }

MulOp "multiplicative operator"
  = "*" / "/" / "%"

Unary "unary expression"
  = op:UnaryOp _ expr:Unary
  { return { type: 'unary', op, expr }; }
  / Primary

UnaryOp "unary operator"
  = "!" / "-"

Primary "primary expression"
  = "(" _ expr:OrExpr _ ")" { return expr; }
  / Literal

// ============================================================
// 元数据行
// 必须出现在脚本最前面（顺序与重复在 Script 的 action 中检查）。
// 值可以是双引号字符串，也可以是裸文本（取到行尾或 // 之前，再去首尾空白）。
// 键名必须整词匹配：@titlefoo 不是 @title，落到通用指令里，加载时报「不认识的指令」。
// ============================================================

MetadataKey
  = "author" / "version" / "title"

MetadataLine "metadata line"
  = _ "@" key:MetadataKey __ value:StringLiteral EndOfLine
  { return { type: 'meta', key, value, line: location().start.line }; }
  / _ "@" key:MetadataKey rest:(__ @$((!TrailingComment [^\r\n])*))? EndOfLine
  {
    return {
      type: 'meta',
      key,
      value: (rest ?? '').trim(),
      line: location().start.line,
    };
  }

// ============================================================
// 标签
// ============================================================

LabelDeclaration "label declaration"
  = _ "@label" __ id:Identifier EndOfLine
  {
    return {
      type: 'command',
      command: {
        type: 'label',
        args: { name: id },
        line: location().start.line,
      },
    };
  }

// ============================================================
// 流程控制 — @if / @elseif
// @else 和 @endif 无特殊语法，由 GenericCommandLine 匹配
// ============================================================

IfLine "if/elseif line"
  = _ "@if" !IdentifierChar __ expr:OrExpr EndOfLine
  {
    return {
      type: 'command',
      command: {
        type: 'if',
        args: { expression: expr },
        line: location().start.line,
      },
    };
  }
  / _ "@elseif" !IdentifierChar __ expr:OrExpr EndOfLine
  {
    return {
      type: 'command',
      command: {
        type: 'elseif',
        args: { expression: expr },
        line: location().start.line,
      },
    };
  }

// ============================================================
// 对话
// 内联式 `角色名 "文本"` 与 `@say 角色名 "文本"` 等价；
// 角色名可以是普通名字或带引号的字符串，空名字写 ""。
// ============================================================

SayLine "say command"
  = _ "@say" __ speaker:(StringLiteral / Identifier)
    __ text:StringLiteral options:SayOptions EndOfLine
  {
    return {
      type: 'command',
      command: {
        type: 'say',
        args: Object.assign({ speaker, text }, options),
        line: location().start.line,
      },
    };
  }

DialogLine "inline dialogue (语法糖)"
  = _ speaker:(StringLiteral / Identifier) __ text:StringLiteral
    options:SayOptions EndOfLine
  {
    return {
      type: 'command',
      command: {
        type: 'say',
        args: Object.assign({ speaker, text }, options),
        line: location().start.line,
      },
    };
  }

// voice= / speed= 各只能出现一次；adv 与 nvl 同属「对话模式」，
// 只能出现一次（写两次或互相冲突都报错）。
SayOptions
  = opts:(__ @SayOption)*
  {
    const args = {};
    for (const opt of opts) {
      for (const key of Object.keys(opt)) {
        if (Object.prototype.hasOwnProperty.call(args, key)) {
          error(
            key === 'mode'
              ? 'Dialogue mode given more than once (adv / nvl)'
              : `Duplicate dialogue option: ${key}`
          );
        }
        args[key] = opt[key];
      }
    }
    return args;
  }

SayOption "say option"
  = "voice=" id:(StringLiteral / Identifier) { return { voice: id }; }
  / "speed=" num:NumberLiteral { return { speed: num }; }
  / "adv" !IdentifierChar { return { mode: 'adv' }; }
  / "nvl" !IdentifierChar { return { mode: 'nvl' }; }

// ============================================================
// @choice … @endchoice 块
// 多行语法，解析为单条 choice 类型的 Command。
// 块内允许空行和整行注释；至少要有一个选项，否则解析阶段报错。
// ============================================================

ChoiceBlock "choice block"
  = _ "@choice" mode:(__ @ChoiceMode)? EndOfLine
    items:ChoiceItem*
    _ "@endchoice" EndOfLine
  {
    const choices = items.filter((item) => item !== null);
    if (choices.length === 0) {
      error('@choice block must contain at least one option');
    }
    return {
      type: 'command',
      command: {
        type: 'choice',
        args: {
          mode: mode ?? 'adv',
          choices,
        },
        line: location().start.line,
      },
    };
  }

ChoiceMode "choice mode"
  = "mode=" m:("adv" / "nvl") !IdentifierChar { return m; }

ChoiceItem
  = ChoiceOptionLine
  / (CommentLine / BlankLine) { return null; }

ChoiceOptionLine "choice option"
  = _ "->" __ text:StringLiteral _ ":" _ label:Identifier
    condition:(__ "if" __ expr:OrExpr { return expr; })?
    EndOfLine
  {
    const choice = { text, label };
    if (condition !== null) {
      choice.condition = condition;
    }
    return choice;
  }

// ============================================================
// 图层声明块 — @layeredImage … @endlayeredImage
// 声明一个分层角色；使用时和普通角色一样用 @show / @sprite / @hide。
// 块内只有 always、group（带变体行）、preset 四种行，外加空行和整行注释。
// 缩进没有语法含义。变体行只能跟在 group 后面，写在别处是语法错误。
// 块内的结构错误在解析阶段就报：空块、重名、default 或 preset 引用不存在等，
// 报错带行号。跨块的校验（声明 id 重复等）由 Parser.ts / 注册表负责。
// 本段里块规则不带显示名：带显示名的规则失败时，错误位置会落到规则开头，
// 看不出是块里的哪一行写错。只给单行规则命名。
// ============================================================

LayeredImageBlock
  = _ "@layeredImage" !IdentifierChar __ id:Identifier EndOfLine
    items:LayeredImageItem*
    _ "@endlayeredImage" EndOfLine
  {
    const line = location().start.line;
    const reservedParams = ['sprite', 'transition', 'duration'];
    const fail = (message, at) => {
      const err = new Error(`${message} (line ${at})`);
      err.line = at;
      throw err;
    };

    const stack = [];
    const groups = new Map();
    const presetNames = new Set();
    const presetItems = [];

    for (const item of items) {
      if (item === null) continue;

      if (item.kind === 'always') {
        stack.push({ type: 'always', asset: item.asset, line: item.line });
      } else if (item.kind === 'group') {
        if (reservedParams.includes(item.name)) {
          fail(`Group name "${item.name}" is reserved`, item.line);
        }
        if (groups.has(item.name)) {
          fail(`Duplicate group "${item.name}"`, item.line);
        }
        if (item.variants.length === 0) {
          fail(`Group "${item.name}" has no variants`, item.line);
        }
        const names = new Set();
        for (const v of item.variants) {
          if (names.has(v.name)) {
            fail(`Duplicate variant "${v.name}" in group "${item.name}"`, v.line);
          }
          names.add(v.name);
        }
        if (item.default !== null && !names.has(item.default)) {
          fail(
            `Default "${item.default}" is not a variant of group "${item.name}"`,
            item.line
          );
        }
        const group = {
          type: 'group',
          name: item.name,
          default: item.default,
          variants: item.variants.map((v) => ({
            name: v.name,
            asset: v.asset,
            line: v.line,
          })),
          line: item.line,
        };
        groups.set(item.name, group);
        stack.push(group);
      } else {
        if (presetNames.has(item.name)) {
          fail(`Duplicate preset "${item.name}"`, item.line);
        }
        presetNames.add(item.name);
        presetItems.push(item);
      }
    }

    if (stack.length === 0) {
      fail('@layeredImage block must contain at least one layer', line);
    }

    // 预设可以写在组之前，所以等所有组读完再检查引用
    const presets = presetItems.map((p) => {
      const layers = {};
      for (const { key, value } of p.pairs) {
        if (Object.prototype.hasOwnProperty.call(layers, key)) {
          fail(`Duplicate group "${key}" in preset "${p.name}"`, p.line);
        }
        const group = groups.get(key);
        if (!group) {
          fail(`Preset "${p.name}" refers to unknown group "${key}"`, p.line);
        }
        if (value !== 'none' && !group.variants.some((v) => v.name === value)) {
          fail(
            `Preset "${p.name}": "${value}" is not a variant of group "${key}"`,
            p.line
          );
        }
        layers[key] = value;
      }
      return { name: p.name, layers, line: p.line };
    });

    return {
      type: 'command',
      command: {
        type: 'layeredImage',
        args: { id, stack, presets },
        line,
      },
    };
  }

LayeredImageItem
  = AlwaysLine
  / PresetLine
  / GroupBlock
  / (CommentLine / BlankLine) { return null; }

AlwaysLine "always line"
  = _ "always" !IdentifierChar __ asset:Identifier EndOfLine
  { return { kind: 'always', asset, line: location().start.line }; }

PresetLine "preset line"
  = _ "preset" !IdentifierChar __ name:Identifier
    pairs:(__ @PresetPair)+ EndOfLine
  { return { kind: 'preset', name, pairs, line: location().start.line }; }

PresetPair "preset entry"
  = key:Identifier "=" value:Identifier
  { return { key, value }; }

// 组 = 一行表头 + 紧跟着的变体行。变体行只在这里能匹配，
// 所以写在 group 之前或 preset 之后的变体行会成为语法错误。
GroupBlock
  = head:GroupHeader body:GroupBodyItem*
  {
    return {
      kind: 'group',
      name: head.name,
      default: head.default,
      variants: body.filter((v) => v !== null),
      line: head.line,
    };
  }

GroupHeader "group header"
  = _ "group" !IdentifierChar __ name:Identifier
    def:(__ "default=" @Identifier)? EndOfLine
  { return { name, default: def, line: location().start.line }; }

GroupBodyItem
  = VariantLine
  / (CommentLine / BlankLine) { return null; }

VariantLine "variant line"
  = _ !LayeredKeyword name:Identifier __ asset:Identifier EndOfLine
  { return { name, asset, line: location().start.line }; }

// 整词匹配：group_a、none2 是合法的变体名
LayeredKeyword
  = ( "always" / "group" / "preset" / "default" / "none"
    / "true" / "false" ) !IdentifierChar

// ============================================================
// 变量指令 — 右值允许完整表达式
// 这些命令的 handler 会对 args['1']…（以及 @random 的 args['2']）求值，
// 因此语法层必须放行表达式，而不是只接受单个字面量。
// ============================================================

VariableCommandName "variable command name"
  = "set" / "add" / "sub" / "mul" / "div" / "mod" / "random"

VariableCommandLine "variable command"
  = _ "@" name:VariableCommandName __ target:VariableRef
    values:(__ @OrExpr)* EndOfLine
  {
    const expected = name === 'random' ? 2 : 1;
    if (values.length !== expected) {
      error(
        `@${name} expects exactly ${expected} ` +
          `${expected === 1 ? 'value' : 'values'}, got ${values.length}`
      );
    }
    const args = { '0': target };
    values.forEach((value, index) => {
      args[String(index + 1)] = value;
    });
    return {
      type: 'command',
      command: { type: name, args, line: location().start.line },
    };
  }

// ============================================================
// 通用指令（回退）
// 匹配所有未特殊处理的 @command。
// 有专用规则的指令名（见 ReservedCommandName）不会落到这里：专用规则匹配
// 失败就是语法错误，而不是悄悄生成一条形状不对的通用命令。
// @else / @endif / @jump / @call 等没有专用规则，仍然走这里。
// 位置参数按顺序编号为 '0'、'1'…；键值参数用名字做键。
// 同一个键值参数写两次会报错（否则后写的会悄悄覆盖前一个，
// 后面的参数校验就看不到了）。
// ============================================================

// 整词匹配：@setx、@ifx 不是保留名，仍按未知指令处理（加载时报错）。
ReservedCommandName "reserved command name"
  = ( "elseif" / "endchoice" / "choice" / "random" / "label" / "say"
    / "if" / "set" / "add" / "sub" / "mul" / "div" / "mod"
    / "endlayeredImage" / "layeredImage" )
    !IdentifierChar

GenericCommandLine "generic @command"
  = _ "@" !ReservedCommandName name:Identifier args:(__ @Arg)* EndOfLine
  {
    const argsObj = {};
    let posIndex = 0;
    for (const arg of args) {
      if (arg.type === 'kv') {
        if (Object.prototype.hasOwnProperty.call(argsObj, arg.key)) {
          error(`Duplicate argument "${arg.key}" in @${name}`);
        }
        argsObj[arg.key] = arg.value;
      } else {
        argsObj[String(posIndex++)] = arg.value;
      }
    }
    return {
      type: 'command',
      command: { type: name, args: argsObj, line: location().start.line },
    };
  }

Arg "command argument"
  = KeyValueArg / PositionalArg

KeyValueArg "key=value"
  = key:Identifier "=" value:Literal
  { return { type: 'kv', key, value }; }

PositionalArg "positional arg"
  = value:Literal
  { return { type: 'pos', value }; }

// ============================================================
// 注释与空行
// ============================================================

CommentLine "comment"
  = _ "//" [^\r\n]* (_lineEnd / !.)
  { return { type: 'comment' }; }

// 末尾只有空白、没有换行符的最后一行也算空行
BlankLine "blank line"
  = _ _lineEnd
  { return { type: 'blank' }; }
  / __ !.
  { return { type: 'blank' }; }
