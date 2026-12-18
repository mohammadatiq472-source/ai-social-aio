"""ident JSON 读取 + 名称反查 + 坐标补齐 + 名称别名。

ident 由 T1（geo-ident）生成，可能晚于本工具；未就绪时必须能降级
（buildingId=null，目录按 name-slug 命名），并在 ident 到位后的下一次运行自动重绑。
"""
from __future__ import annotations

import json
import math
from pathlib import Path

from common import IDENT_ROOT, BUILD_CITY_DIR, norm_name

SOURCE_DIR = BUILD_CITY_DIR / "source"

# 场景 -> 可用的 ident 文件（按优先级）。nanshan 先看 5x5 细网格，再看 wide。
SCENE_IDENT_FILES = {
    "futian": ["futian"],
    "nanshan": ["nanshan", "nanshan-wide"],
    "nanshan-wide": ["nanshan-wide"],
    "baoan-pilot": ["baoan-pilot"],
}

# 场景 -> OSM 源文件（给 ident 里没有经纬度时反查）
SCENE_OSM_FILES = {
    "futian": ["futian-osm.geojson"],
    "nanshan": ["nanshan-5x5-osm.json", "nanshan-wide-osm.json"],
    "nanshan-wide": ["nanshan-wide-osm.json"],
    "baoan-pilot": ["baoan-pilot-osm.json"],
}

# 参考图库的中文名 -> OSM/ident 里可能出现过的名字。
# 只放"确实指同一栋"的别名；不确定就不放（宁可 buildingId=null 也不绑错楼）。
NAME_ALIASES = {
    "平安金融中心": ["平安金融中心", "Ping An Finance Center", "PAFC"],
    "深圳中心·大百汇广场": [
        "深圳中心", "大百汇", "深圳中心大百汇", "深圳中心·大百汇", "Shenzhen Center",
    ],
    "赛格广场": ["赛格广场", "赛格大厦", "SEG Plaza", "SEG Electronics Market"],
    "深圳证券交易所": ["深圳证券交易所", "深交所", "深圳证券交易中心", "Shenzhen Stock Exchange"],
    "深圳市民中心": ["深圳市民中心", "市民中心", "Shenzhen Civic Center"],
    "卓越世纪中心": ["卓越世纪中心", "卓越世纪中心1号楼", "卓越世纪中心2号楼", "Excellence Century Center"],
    "招商银行大厦": ["招商银行大厦", "招商银行深圳分行大厦", "招商银行深圳分行", "China Merchants Bank Tower"],
    "深业上城": ["深业上城", "深业上城南区", "深业上城北区", "UpperHills", "Upper Hills"],
    "深圳能源大厦": ["深圳能源大厦", "能源大厦", "Shenzhen Energy Mansion"],
    "中洲控股金融中心": ["中洲控股金融中心", "中洲控股中心", "中洲金融中心"],
    "深圳音乐厅·图书馆": ["深圳音乐厅", "深圳图书馆", "音乐厅", "图书馆", "Shenzhen Concert Hall", "Shenzhen Library"],
    "当代艺术与城市规划馆MOCAPE": [
        "当代艺术与城市规划馆", "深圳市当代艺术与城市规划馆", "当代艺术规划馆", "MOCAPE",
        "Museum of Contemporary Art and Planning Exhibition",
    ],
    "中国华润大厦-春笋": [
        "中国华润大厦", "华润大厦", "中国华润大厦（春笋）", "春笋",
        "China Resources Headquarters", "China Resources Tower",
    ],
    "腾讯滨海大厦": ["腾讯滨海大厦", "腾讯滨海", "Tencent Seafront Towers", "Tencent Binhai Mansion"],
    "大疆天空之城": ["大疆天空之城", "天空之城", "大疆总部", "DJI Sky City", "DJI Headquarters"],
    "深圳湾1号": ["深圳湾1号", "深圳湾一号", "深圳湾一号广场", "Shenzhen Bay No.1"],
    "深圳湾体育中心-春茧": ["深圳湾体育中心", "春茧", "深圳湾体育中心（春茧）", "Shenzhen Bay Sports Center"],
    "汉京中心": ["汉京中心", "汉京金融中心", "Hanking Center"],
    "前海世茂金融中心": ["前海世茂金融中心", "世茂前海中心", "前海世茂大厦", "Qianhai Shimao Finance Center"],
    "SIC深湾睿云中心": ["SIC深湾睿云中心", "深湾睿云中心", "睿云中心", "SIC"],
    "深湾汇云中心": ["深湾汇云中心", "汇云中心"],
}


def load_ident(scene: str) -> tuple[str, dict] | tuple[None, None]:
    """返回 (ident 文件名, ident 数据)；没有就 (None, None)。"""
    for stem in SCENE_IDENT_FILES.get(scene, [scene]):
        p = IDENT_ROOT / f"{stem}.json"
        if p.exists():
            try:
                return stem, json.loads(p.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                continue
    return None, None


def ident_entries(ident: dict) -> list[dict]:
    """ident.buildings 是 {buildingId: {...}}；统一成带 id 的列表。"""
    out = []
    buildings = ident.get("buildings") or {}
    if isinstance(buildings, dict):
        for bid, rec in buildings.items():
            if not isinstance(rec, dict):
                continue
            e = dict(rec)
            e["id"] = rec.get("id") or bid
            out.append(e)
    elif isinstance(buildings, list):  # 容错：万一是数组
        for rec in buildings:
            if isinstance(rec, dict) and rec.get("id"):
                out.append(dict(rec))
    return out


def resolve_building(name: str, scene: str) -> dict | None:
    """按名字在 ident 里反查建筑。返回 {'buildingId','name','scene', 'source'} 或 None。"""
    stem, ident = load_ident(scene)
    if not ident:
        return None
    entries = ident_entries(ident)
    cands = [norm_name(a) for a in NAME_ALIASES.get(name, [name])]
    cands = [c for c in cands if c]

    # 1) 精确（name / nameEn）
    for e in entries:
        keys = {norm_name(e.get("name")), norm_name(e.get("nameEn")), norm_name(e.get("name_zh"))}
        keys.discard("")
        if keys & set(cands):
            return _hit(e, scene, stem, exact=True)
    # 2) 包含匹配（都 ≥4 字符，避免 "1号" 这种误配）
    best = None
    for e in entries:
        keys = [norm_name(e.get("name")), norm_name(e.get("nameEn"))]
        for k in filter(None, keys):
            if len(k) < 4:
                continue
            for c in cands:
                if len(c) < 4:
                    continue
                if k == c or k in c or c in k:
                    score = min(len(k), len(c)) / max(len(k), len(c))
                    if best is None or score > best[0]:
                        best = (score, e)
    if best and best[0] >= 0.5:
        return _hit(best[1], scene, stem, exact=False)
    return None


def _hit(e: dict, scene: str, stem: str, exact: bool) -> dict:
    return {
        "buildingId": e.get("id"),
        "name": e.get("name") or e.get("nameEn"),
        "nameEn": e.get("nameEn"),
        "wikidata": e.get("wikidata"),
        "commons": e.get("commons"),
        "wikipedia": e.get("wikipedia"),
        "osmWayId": e.get("osmWayId"),
        "lat": e.get("lat") or e.get("latitude"),
        "lon": e.get("lon") or e.get("longitude"),
        "scene": scene,
        "identFile": stem,
        "match": "exact" if exact else "fuzzy",
    }


# ---------- OSM 坐标反查（ident 缺 lat/lon 时用）----------

_osm_cache: dict[str, dict] = {}


def _load_osm(scene: str) -> dict:
    if scene in _osm_cache:
        return _osm_cache[scene]
    idx: dict[int, tuple[float, float]] = {}
    for fn in SCENE_OSM_FILES.get(scene, []):
        p = SOURCE_DIR / fn
        if not p.exists():
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        for e in data.get("elements", []) if isinstance(data, dict) else []:
            wid = e.get("id")
            latlon = _center_of(e)
            if wid and latlon:
                idx.setdefault(wid, latlon)
        for f in data.get("features", []) if isinstance(data, dict) else []:
            props = f.get("properties") or {}
            wid = props.get("id") or props.get("@id")
            try:
                wid = int(str(wid).lstrip("w/"))
            except (TypeError, ValueError):
                wid = None
            latlon = _center_of(f)
            if wid and latlon:
                idx.setdefault(wid, latlon)
    _osm_cache[scene] = idx
    return idx


def _center_of(obj: dict) -> tuple[float, float] | None:
    b = obj.get("bounds")
    if isinstance(b, dict) and all(k in b for k in ("minlat", "minlon", "maxlat", "maxlon")):
        return ((b["minlat"] + b["maxlat"]) / 2, (b["minlon"] + b["maxlon"]) / 2)
    geom = obj.get("geometry")
    if isinstance(geom, list) and geom:
        pts = [(p.get("lat"), p.get("lon")) for p in geom if isinstance(p, dict)]
        pts = [(a, b) for a, b in pts if a and b]
        if pts:
            return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    if "lat" in obj and "lon" in obj:
        return (obj["lat"], obj["lon"])
    return None


def coords_for(entry: dict) -> tuple[float, float] | None:
    """优先用 ident 自带经纬度，否则按 osmWayId 去 OSM 源里反查。"""
    if entry.get("lat") and entry.get("lon"):
        try:
            return (float(entry["lat"]), float(entry["lon"]))
        except (TypeError, ValueError):
            pass
    wid = entry.get("osmWayId")
    if wid is None:
        return None
    try:
        wid = int(str(wid).lstrip("w/"))
    except (TypeError, ValueError):
        return None
    return _load_osm(entry["scene"]).get(wid)


def haversine_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    r = 6371000.0
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp = p2 - p1
    dl = math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))
