/**
 * 代码符号索引（世界仓）——给人和 agent 用的"代码地图"。
 *
 * 为什么不用 grep：`grep 'function'` 会把注释、字符串、同名局部变量全捞出来；
 * 这里用 **tree-sitter（WASM 语法树）** 只取"语法上真的是声明"的节点，
 * 输出每个文件的导出符号（函数/类/接口/类型/常量）与行号，agent 查"X 在哪"时先读索引，
 * 而不是靠猜路径或全文搜索后自己拼。
 *
 * 为什么是 WASM：`tree-sitter-wasms` 带预编译语法，**不需要 node-gyp/编译器**，
 * CI 与 Windows 本地都能跑（原生 tree-sitter 包在很多机器上装不上）。
 *
 * 用法：
 *   node tools/index-code.mjs            # 写 docs/index/symbols.json + SYMBOLS.md
 *   node tools/index-code.mjs --check    # 只校验索引是否最新（CI 用；过期则 exit 1）
 *   node tools/index-code.mjs --query 名字 # 直接在索引里查（不需要先写文件）
 */
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { join, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'docs', 'index');
const JSON_PATH = join(OUT_DIR, 'symbols.json');
const MD_PATH = join(OUT_DIR, 'SYMBOLS.md');

const args = process.argv.slice(2);
const checkMode = args.includes('--check');
const queryIndex = args.indexOf('--query');
const query = queryIndex >= 0 ? args[queryIndex + 1] : null;

/**
 * 索引这些目录下的 .ts/.tsx（跳过测试与 node_modules）。
 * 注意：跳过判断必须用**相对 ROOT 的路径**——2026-12-01 踩过：仓库恰好位于 `.../tmp/split/...` 时，
 * 用绝对路径匹配 `tmp` 会把整个仓库跳过，索引变成 0 文件（CI 因此报"索引过期"）。
 */
const SCAN_DIRS = ['src', 'tools', 'rooms'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-debug', 'tmp', 'test-results', '.git']);

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name)
      && !/\.test\.(ts|tsx|mts|mjs|js)$/.test(entry.name)
      && !/\.config\.(mjs|js)$/.test(entry.name)) {
      yield full;
    }
  }
}

/** 从 `export_statement` 里取被导出的名字与种类。 */
function symbolOf(exportNode) {
  const child = exportNode.childForFieldName('declaration') ?? exportNode.namedChildren.find(n => n && n.type !== 'export' && n.type !== 'default');
  if (!child) return null;
  return symbolFromDeclaration(child)?.symbol ?? null;
}

/**
 * 从任意声明节点取符号。也用于**非导出的顶层声明**（比如 `main.ts` 里的 `switchHeroModel`）——
 * agent 找"这个函数在哪"时，内部函数和导出函数一样重要。
 */
function symbolFromDeclaration(node) {
  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration': {
      const name = node.childForFieldName('name')?.text;
      return name ? { symbol: { name, kind: 'function' } } : null;
    }
    case 'class_declaration': {
      const name = node.childForFieldName('name')?.text;
      return name ? { symbol: { name, kind: 'class' } } : null;
    }
    case 'interface_declaration': {
      const name = node.childForFieldName('name')?.text;
      return name ? { symbol: { name, kind: 'interface' } } : null;
    }
    case 'type_alias_declaration': {
      const name = node.childForFieldName('name')?.text;
      return name ? { symbol: { name, kind: 'type' } } : null;
    }
    case 'enum_declaration': {
      const name = node.childForFieldName('name')?.text;
      return name ? { symbol: { name, kind: 'enum' } } : null;
    }
    case 'lexical_declaration':
    case 'variable_declaration': {
      const declarator = node.namedChildren.find(n => n && n.type === 'variable_declarator');
      const name = declarator?.childForFieldName('name')?.text;
      const valueType = declarator?.childForFieldName('value')?.type ?? '';
      const kind = valueType.includes('arrow') || valueType === 'function_expression' ? 'function' : 'const';
      return name ? { symbol: { name, kind } } : null;
    }
    default:
      return null;
  }
}

async function main() {
  // 注意顺序：0.22–0.24 的 `Parser.Language` 是在 `init()` 完成（WASM 运行时就绪）之后
  // 才挂到 Parser 上的，所以**必须先 init 再取 Language**。
  const mod = await import('web-tree-sitter');
  const ParserCtor = mod.Parser ?? mod.default;
  if (!ParserCtor) throw new Error('web-tree-sitter 导出形状不认识');
  await ParserCtor.init();
  const LanguageApi = mod.Language ?? ParserCtor.Language;
  if (!LanguageApi) throw new Error('web-tree-sitter 没有暴露 Language（init 后仍为空）');
  const wasmPath = require.resolve('tree-sitter-wasms/out/tree-sitter-typescript.wasm');
  const language = typeof LanguageApi.load === 'function'
    ? await LanguageApi.load(wasmPath)
    : await LanguageApi.Language.load(wasmPath);
  const parser = new ParserCtor();
  parser.setLanguage(language);

  const files = [];
  for (const dir of SCAN_DIRS) {
    for await (const file of walk(join(ROOT, dir))) {
      const source = await readFile(file, 'utf8');
      const tree = parser.parse(source);
      const symbols = [];
      for (const child of tree.rootNode.namedChildren) {
        if (!child) continue;
        if (child.type === 'export_statement') {
          const symbol = symbolOf(child);
          if (symbol) symbols.push({ ...symbol, exported: true, line: child.startPosition.row + 1 });
          continue;
        }
        // 非导出的顶层声明（main.ts 的内部函数、单文件常量等）也收，agent 找代码同样需要。
        const local = symbolFromDeclaration(child);
        if (local?.symbol) symbols.push({ ...local.symbol, exported: false, line: child.startPosition.row + 1 });
      }
      if (symbols.length) {
        files.push({
          path: relative(ROOT, file).split(sep).join('/'),
          lines: source.split('\n').length,
          symbols: symbols.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name)),
        });
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  const index = {
    version: 1,
    generator: 'tools/index-code.mjs（tree-sitter WASM / tree-sitter-typescript）',
    note: '只收 export 声明；测试文件与 dist/tmp 已跳过。行号 1 起。',
    counts: {
      files: files.length,
      symbols: files.reduce((sum, f) => sum + f.symbols.length, 0),
      functions: files.reduce((sum, f) => sum + f.symbols.filter(s => s.kind === 'function').length, 0),
    },
    files,
  };

  if (query) {
    const needle = query.toLowerCase();
    const hits = [];
    for (const file of files) {
      for (const symbol of file.symbols) {
        if (symbol.name.toLowerCase().includes(needle)) hits.push({ path: file.path, ...symbol });
      }
    }
    console.log(JSON.stringify({ query, count: hits.length, hits: hits.slice(0, 50) }, null, 2));
    return;
  }

  const json = `${JSON.stringify(index, null, 2)}\n`;

  if (checkMode) {
    let previous = '';
    try {
      previous = await readFile(JSON_PATH, 'utf8');
    } catch {
      previous = '';
    }
    const strip = text => text.replace(/"generatedAt":\s*"[^"]*",?\s*/g, '');
    if (strip(previous) !== strip(json)) {
      console.error('[index-code] 索引过期：请运行 `npm run index:code` 并提交结果');
      process.exit(1);
    }
    console.log(`[index-code] 索引最新：${index.counts.files} 文件 / ${index.counts.symbols} 符号`);
    return;
  }

  const md = [
    '# 代码符号索引（自动生成）',
    '',
    `> 由 \`npm run index:code\` 生成：**${index.counts.files}** 个文件 / **${index.counts.symbols}** 个导出符号` +
      `（其中函数 ${index.counts.functions} 个）。不要手改；改代码后重跑。`,
    '',
    '查询方式：',
    '',
    '```bash',
    'node tools/index-code.mjs --query switchHeroModel   # 按名字查（返回 JSON）',
    'npx ast-grep -p "export function $NAME" -l ts       # 结构化搜索（语法树，不是文本）',
    '```',
    '',
    ...files.flatMap(file => [
      `## ${file.path}`,
      '',
      ...file.symbols.map(s => `- \`${s.kind}\` **${s.name}** — L${s.line}`),
      '',
    ]),
  ].join('\n');

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(JSON_PATH, json, 'utf8');
  await writeFile(MD_PATH, md, 'utf8');
  console.log(`[index-code] ${index.counts.files} 文件 / ${index.counts.symbols} 符号 → docs/index/`);
}

main().catch(error => {
  console.error('[index-code] 失败', error);
  process.exit(1);
});