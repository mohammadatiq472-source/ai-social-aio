const poly = (id, name, category, author) => ({
  id, name, category, author, provider: 'Poly Haven', kind: 'blend',
  page: `https://polyhaven.com/a/${id}`,
});
const inner = (id, name, category, slug) => ({
  id, name, category, author: 'Innerscene', provider: 'Innerscene', kind: 'glb',
  page: `https://www.innerscene.com/tools/library/3d-parts/${slug}`,
  url: `https://www.innerscene.com/api/library/${slug}/download`,
});
const tevy = (id, name, category, lod = 0) => ({
  id, name, category, author: 'tevy', provider: 'tevy', kind: 'glb',
  page: `https://tevy.dev/models/${id}`, lod,
});

export const sources = [
  poly('vintage_day_bed', '雕花木榻与花纹拼布', '床', 'Aron Łyczek'),
  tevy('double-bed', '双人床', '床'),
  tevy('rumpled-single-bed', '橡木单床与翻折床品', '床', 1),
  inner('single-bed', '带床品的单人床', '床', 'single-bed-with-bedding-original-interior-furnishing-6cc48cf8'),
  tevy('sage-linen-cushion', '鼠尾草绿亚麻靠垫', '床品'),
  tevy('striped-lumbar-cushion', '棉布条纹腰枕', '床品'),
  tevy('folded-wool-throw', '格纹折叠羊毛毯', '床品'),
  tevy('bathtub', '嵌入式白瓷浴缸', '浴室'),
  inner('clawfoot-bathtub', '铜脚独立浴缸', '浴室', 'clawfoot-clawfoot-bathtub-fd250e8d'),
  poly('dining_table', '木餐桌与格纹桌布', '家具', 'Aron Łyczek'),
  tevy('floor-lamp', '落地灯', '家具'),
];
