const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function renderCatalogue(items) {
  const groups = [...new Set(items.map(({ category }) => category))];
  const format = new Intl.NumberFormat('zh-CN');
  const sections = groups.map((category) => `
    <section id="group-${groups.indexOf(category)}">
      <h2>${escape(category)}</h2>
      <div class="grid">${items.filter((asset) => asset.category === category).map((asset) => {
        const { x, y, z } = asset.dimensions_m;
        return `<article>
          <a class="photo" href="${escape(asset.preview)}" aria-label="查看 ${escape(asset.name)} 大图"><img src="${escape(asset.preview)}" alt="${escape(asset.name)} 的 Blender 渲染" width="640" height="480"></a>
          <div class="info">
            <h3>${escape(asset.name)}</h3>
            <p>${format.format(asset.triangles)} 三角面 · ${x.toFixed(2)} × ${z.toFixed(2)} × ${y.toFixed(2)} m</p>
            <div class="links"><a href="${escape(asset.blend)}" download>Blender</a><a href="${escape(asset.glb)}" download>GLB</a><a href="${escape(asset.page)}">${escape(asset.provider)} · CC0</a></div>
          </div>
        </article>`;
      }).join('')}</div>
    </section>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>住宅家具样册</title>
<style>
  :root{color-scheme:light;--paper:#f2eee6;--ink:#242b25;--muted:#545d53;--rule:#c7c8ba;--accent:#305641}
  *{box-sizing:border-box}
  body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 "Microsoft YaHei UI",sans-serif}
  main{width:min(1160px,calc(100% - 36px));margin:0 auto;padding:44px 0 60px}
  header{padding:0 0 26px;border-bottom:1px solid var(--rule)}
  h1,h2{font-family:"Noto Serif SC","Songti SC",SimSun,serif}
  h1{font-size:clamp(38px,7vw,76px);letter-spacing:-.04em;margin:0}
  p{margin:.4rem 0;color:var(--muted)}
  nav,.links{display:flex;flex-wrap:wrap;gap:4px 22px}
  nav{margin-top:14px}
  a{color:var(--accent);text-underline-offset:4px}
  a:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
  h2{font-size:29px;font-weight:600;margin:24px 0 12px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,248px),1fr));gap:14px}
  article{border:1px solid var(--rule);background:#fbf8f1;min-width:0}
  .photo,img{display:block;width:100%}
  img{height:auto;object-fit:contain;background:#ded7ca}
  .info{padding:12px 14px}
  h3{font-size:17px;margin:0}
  .links a,nav a{display:inline-flex;align-items:center;min-height:42px;font-size:13px}
</style>
</head>
<body><main>
<header><h1>住宅家具样册</h1><p>${items.length} 件候选家具 · 预览由下载后的实际模型在 Blender 中渲染。尺寸顺序为宽 × 深 × 高。</p>
<nav aria-label="家具分类">${groups.map((g, i) => `<a href="#group-${i}">${escape(g)}</a>`).join('')}<a href="catalog.json" download>来源与尺寸清单</a></nav></header>
${sections}
</main></body></html>\n`;
}
