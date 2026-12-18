"""Unified L2 POI schema, address semantic parser, and archway classifier."""

from __future__ import annotations

import datetime as _dt
import re
from typing import Any

ENTITY_TYPES: tuple[str, ...] = (
    "shop",
    "archway",
    "nameplate",
    "address",
    "entrance",
    "tower_tenant",
)
_ENTITY_TYPE_SET = frozenset(ENTITY_TYPES)

NON_DISTRIBUTABLE_LICENSES: set[str] = {"LOCAL_NON_DISTRIBUTABLE"}
DISTRIBUTABLE_LICENSES: frozenset[str] = frozenset({
    "ODbL",
    "ODbL-1.0",
    "CC0",
    "CC0-1.0",
    "CDLA-Permissive-2.0",
    "CC-BY-4.0",
})


def is_distributable_license(lic: str | None) -> bool:
    """Allowlist guard for distributable open POI licenses."""
    val = str(lic or "").strip()
    return val in DISTRIBUTABLE_LICENSES and val not in NON_DISTRIBUTABLE_LICENSES

_CN_NUMERALS = {
    "一": 1,
    "二": 2,
    "两": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
    "十": 10,
}

# Ordered regexes for floor extraction; every match records exact substring in evidenceSpan.
_RE_TOWER_PREFIX_MASK = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]\d+\s*[座栋棟区區幢]", re.IGNORECASE)
_RE_GROUND_SPAN_RANGE = re.compile(
    r"((?:1|一|首|[Gg]|[Gg][Ff]|[Ll]1|1[Ff])\s*[-~—–至到]\s*(?:\d+|[一二两三四五六七八九十]+)\s*[楼层Ff]?)",
    re.IGNORECASE,
)
_RE_UNDERGROUND_NEG_CN = re.compile(r"(负\s*([一二两三四五六七八九十]+|\d+)\s*[楼层Ff])")
_RE_UNDERGROUND_DX_CN = re.compile(r"(地下\s*([一二两三四五六七八九十]+|\d+)\s*[楼层Ff])")
_RE_UNDERGROUND_B_ROOM = re.compile(r"(?<![A-Za-z0-9])(B([1-9])\s*[-－]\s*\d{2,3}\s*号?[铺室])", re.IGNORECASE)
_RE_UNDERGROUND_B = re.compile(r"(?<![A-Za-z0-9])(B([1-9]\d?)\s*(?:[楼层Ff])?)(?![0-9A-Za-z])(?!\s*[座栋棟区區幢馆館塔])", re.IGNORECASE)
_RE_UNDERGROUND_MINUS_F = re.compile(r"(?<![0-9-])(-([1-9]\d?)\s*[楼层Ff])")
_RE_UNDERGROUND_LG = re.compile(r"(?<![A-Za-z0-9])(LG\s*([1-9]\d?))(?![0-9A-Za-z])", re.IGNORECASE)
_RE_UNDERGROUND_PHRASE = re.compile(r"(地铁站内|地下商业|地下街|地下通道|地下室)")

_RE_GROUND_TOKEN = re.compile(
    r"(首层|地面层|底层|(?<![A-Za-z0-9])(?:GF|G/F|G层|G楼)(?![A-Za-z0-9]))",
    re.IGNORECASE,
)
_RE_EXPLICIT_LOU_CENG = re.compile(r"(\d+|[一二两三四五六七八九十]+)\s*[楼层]")
_RE_EXPLICIT_NF = re.compile(r"(?<![A-Za-z0-9])([1-9]\d*\s*[Ff])(?![A-Za-z0-9])")
_RE_EXPLICIT_FN = re.compile(r"(?<![A-Za-z0-9])([Ff]\s*[1-9]\d*)(?![A-Za-z0-9])(?!\s*(?:赛车|赛|方程式))")
_RE_EXPLICIT_LN = re.compile(r"(?<![A-Za-z0-9])([Ll]\s*[1-9]\d*)(?![A-Za-z0-9])")
_RE_ROOM_SHOP = re.compile(r"(?<![0-9])(\d{3,4})\s*号?[铺室]")
_RE_GROUND_CONTEXT = re.compile(r"(临街|沿街|街铺|底商)")

_RE_TOWER_LABEL = re.compile(
    r"((?<![A-Za-z0-9])[A-Za-z]\d+[座栋棟区區幢]|(?<![A-Za-z0-9])[A-Za-z]座|[东西南北中]塔|[东西南北中]座|主楼|附楼|副楼|裙楼|"
    r"(?:\d+|[一二两三四五六七八九十]+|(?<![A-Za-z0-9])[A-Za-z])(?:号楼|栋))"
)

# Archway hard-negative keywords: derived street/plaza names, commercial businesses, transit, residential.
ARCHWAY_NEGATIVE_KEYWORDS: tuple[str, ...] = (
    "牌坊街",
    "牌坊广场",
    "牌坊路",
    "牌坊巷",
    "牌坊村",
    "牌坊新村",
    "牌坊里",
    "大排档",
    "排档",
    "酒店",
    "宾馆",
    "饭店",
    "餐馆",
    "餐厅",
    "奶茶",
    "咖啡",
    "茶室",
    "茶馆",
    "茶楼",
    "酒楼",
    "美食",
    "小吃",
    "火锅",
    "烧烤",
    "牛肉",
    "肠粉",
    "蚝烙",
    "糖水",
    "公交站",
    "巴士站",
    "车站",
    "地铁站",
    "停车场",
    "停车",
    "超市",
    "便利店",
    "士多",
    "商店",
    "商行",
    "药店",
    "药房",
    "诊所",
    "医院",
    "银行",
    "学校",
    "小学",
    "中学",
    "幼儿园",
    "社区",
    "小区",
    "花园",
    "大厦",
    "广场",
    "公司",
    "工作室",
    "客栈",
    "民宿",
    "青旅",
    "旅馆",
    "公寓",
    "网吧",
    "KTV",
    "美容",
    "美发",
    "理发",
    "足浴",
    "按摩",
    "洗车",
    "加油站",
    "维修",
    "快递",
    "驿站",
    "卫生间",
    "公厕",
    "厕所",
    "公园",
    "水塘",
    "水库",
    "城门河",
    "城门谷",
    "太古坊",
    "栢舍",
    "购物中心",
    "商业中心",
    "旅游中心",
    "写字楼",
    "廣場",
    "購物",
    "旅遊",
    "購物中心",
    "旅遊中心",
    "商業中心",
    "商場",
    "大廈",
    "飯店",
    "賓館",
    "車站",
    "地鐵",
    "停車場",
    "社區",
    "花園",
    "寫字樓",
    "綜合體",
    "餐廳",
    "茶樓",
    "銀行",
    "學校",
    "醫院",
    "公園",
    "博物馆",
    "博物院",
    "纪念馆",
    "美术馆",
    "美術館",
    "景区",
    "风景区",
    "風景區",
    "游客中心",
    "遊客中心",
    "旅客中心",
    "服务中心",
    "服務中心",
    "博物館",
    "紀念館",
    "大三巴",
    "聖保祿",
    "圣保禄",
)

_ARCHWAY_NEGATIVE_AMENITIES = frozenset({
    "restaurant",
    "cafe",
    "fast_food",
    "pharmacy",
    "bank",
    "parking",
    "bus_station",
    "bar",
    "pub",
    "food_court",
    "ice_cream",
    "clinic",
    "hospital",
    "school",
    "kindergarten",
    "fuel",
    "toilets",
    "post_office",
    "marketplace",
})

_ARCHWAY_NEGATIVE_TOURISM = frozenset({
    "hotel",
    "hostel",
    "guest_house",
    "motel",
    "apartment",
})

_COMMERCIAL_AMENITIES = frozenset({
    "restaurant",
    "cafe",
    "fast_food",
    "bar",
    "pub",
    "food_court",
    "ice_cream",
    "pharmacy",
    "bank",
    "atm",
    "clinic",
    "dentist",
    "veterinary",
    "cinema",
    "theatre",
    "nightclub",
    "karaoke_box",
    "internet_cafe",
    "car_wash",
    "fuel",
    "marketplace",
    "post_office",
    "courier",
})

_COMMERCIAL_CATEGORY_HINTS: tuple[str, ...] = (
    "餐饮",
    "购物",
    "生活服务",
    "休闲",
    "酒店",
    "住宿",
    "美食",
    "超市",
    "便利店",
    "药店",
    "咖啡",
    "茶",
    "商场",
    "百货",
    "银行",
    "金融",
    "美容",
    "美发",
    "零售",
    "小吃",
    "火锅",
    "面包",
    "甜品",
    "影院",
    "娱乐",
    "诊所",
    "医院",
    "书店",
    "服装",
    "鞋帽",
    "专卖店",
    "restaurant",
    "cafe",
    "coffee",
    "bakery",
    "bar",
    "pub",
    "shop",
    "store",
    "retail",
    "supermarket",
    "convenience",
    "pharmacy",
    "bank",
    "hotel",
    "mall",
    "cinema",
    "beauty",
    "salon",
    "clothing",
    "fashion",
    "food",
    "drink",
    "tea",
    "clinic",
    "dentist",
    "gym",
    "fitness",
    "bookstore",
    "department_store",
    "shopping",
)

_NON_SHOP_CATEGORY_HINTS: tuple[str, ...] = (
    "写字楼",
    "办公",
    "住宅",
    "小区",
    "公寓楼",
    "停车场",
    "停车",
    "公交",
    "地铁站",
    "车站",
    "office",
    "residential",
    "apartment",
    "parking",
    "bus_station",
    "subway_station",
    "train_station",
)

_SKIP_AMENITIES = frozenset({
    "bench",
    "waste_basket",
    "recycling",
    "bicycle_parking",
    "motorcycle_parking",
    "parking_space",
    "post_box",
    "drinking_water",
    "vending_machine",
    "grit_bin",
    "dog_waste_basket",
})

_SKIP_BUILDINGS = frozenset({
    "no",
    "shed",
    "garage",
    "garages",
    "carport",
    "roof",
    "hut",
    "ruins",
    "construction",
})

REQUIRED_POI_TAG_KEYS = (
    "shop",
    "amenity",
    "historic",
    "addr:housenumber",
    "entrance",
    "tourism",
    "office",
)


def _parse_cn_or_int(token: str) -> int | None:
    token = token.strip()
    if not token:
        return None
    if token.isdigit():
        return int(token)
    if token in _CN_NUMERALS:
        return _CN_NUMERALS[token]
    if token.startswith("十") and len(token) == 2 and token[1] in _CN_NUMERALS:
        return 10 + _CN_NUMERALS[token[1]]
    if len(token) == 2 and token[1] == "十" and token[0] in _CN_NUMERALS:
        return _CN_NUMERALS[token[0]] * 10
    if len(token) == 3 and token[1] == "十" and token[0] in _CN_NUMERALS and token[2] in _CN_NUMERALS:
        return _CN_NUMERALS[token[0]] * 10 + _CN_NUMERALS[token[2]]
    return None


def _extract_floor_from_text(text: str) -> tuple[int | None, str | None]:
    if not text:
        return None, None

    # Mask tower prefixes such as B2座/A1栋 so they never trigger underground B1/B2 regexes.
    masked = _RE_TOWER_PREFIX_MASK.sub(" ", text)

    # 1. Underground patterns
    for rx in (_RE_UNDERGROUND_NEG_CN, _RE_UNDERGROUND_DX_CN):
        m = rx.search(masked)
        if m:
            num = _parse_cn_or_int(m.group(2))
            if num is not None and 1 <= num <= 20:
                return -num, m.group(1)

    m = _RE_UNDERGROUND_B_ROOM.search(masked)
    if m:
        return -int(m.group(2)), m.group(1)

    m = _RE_UNDERGROUND_B.search(masked)
    if m:
        num = int(m.group(2))
        if 1 <= num <= 20:
            return -num, m.group(1)

    m = _RE_UNDERGROUND_MINUS_F.search(masked)
    if m:
        num = int(m.group(2))
        if 1 <= num <= 20:
            return -num, m.group(1)

    m = _RE_UNDERGROUND_LG.search(masked)
    if m:
        num = int(m.group(2))
        if 1 <= num <= 20:
            return -num, m.group(1)

    m = _RE_UNDERGROUND_PHRASE.search(masked)
    if m:
        return -1, m.group(1)

    # 2. Explicit ground floor or ground-spanning multi-floor ranges (e.g. 1-5楼)
    m = _RE_GROUND_TOKEN.search(masked)
    if m:
        return 1, m.group(1)

    m = _RE_GROUND_SPAN_RANGE.search(masked)
    if m:
        return 1, m.group(1)

    # 3. Explicit floor numbers (楼/层/F/L)
    m = _RE_EXPLICIT_LOU_CENG.search(masked)
    if m:
        num = _parse_cn_or_int(m.group(1))
        if num is not None and 1 <= num <= 150:
            return num, m.group(0)

    m = _RE_EXPLICIT_NF.search(masked)
    if m:
        num = int(re.sub(r"[^\d]", "", m.group(1)))
        if 1 <= num <= 150:
            return num, m.group(1)

    for rx in (_RE_EXPLICIT_FN, _RE_EXPLICIT_LN):
        m = rx.search(masked)
        if m:
            num = int(re.sub(r"[^\d]", "", m.group(1)))
            if 1 <= num <= 150:
                return num, m.group(1)

    # 4. 3-4 digit room/shop numbers ending with 铺/室 (never bare 号!)
    m = _RE_ROOM_SHOP.search(text)
    if m:
        digits = m.group(1)
        if len(digits) == 3:
            fl = int(digits[0])
            if 1 <= fl <= 9:
                return fl, m.group(0)
        elif len(digits) == 4:
            fl = int(digits[:2])
            if 1 <= fl <= 99:
                return fl, m.group(0)

    # 5. Ground-floor contextual words
    m = _RE_GROUND_CONTEXT.search(text)
    if m:
        return 1, m.group(1)

    return None, None


def parse_address_semantics(
    name: str | None,
    address: str | None,
    tags: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Extract floor, isGroundFloor, isUnderground, towerLabel, parentName, and evidenceSpan.

    House numbers such as '福华三路88号' are never misclassified as floor 88; only explicit
    floor tokens (楼/层/F/L/地下/负/首层/临街) or 3-4 digit 铺/室 numbers produce floor evidence.
    """
    tags = tags or {}
    evidence: dict[str, str] = {}
    floor: int | None = None

    candidates: list[str] = []
    if tags.get("addr:floor"):
        candidates.append(str(tags["addr:floor"]))
    if address:
        candidates.append(str(address))
    if name:
        candidates.append(str(name))
    if tags.get("addr:unit"):
        candidates.append(str(tags["addr:unit"]))

    for text in candidates:
        fl, span = _extract_floor_from_text(text)
        if fl is not None and span is not None:
            floor = fl
            evidence["floor"] = span
            break

    # Handle bare numeric addr:floor like "1", "-1", "3"
    if floor is None and tags.get("addr:floor") is not None:
        raw_fl = str(tags["addr:floor"]).strip()
        if re.fullmatch(r"-?[1-9]\d?", raw_fl):
            val = int(raw_fl)
            if val != 0 and -20 <= val <= 150:
                floor = val
                evidence["floor"] = raw_fl

    # Fallback to OSM 'level' tag (supports multi-level values like "0;1" and upper positive levels "1", "5")
    if floor is None and tags.get("level") is not None:
        raw_lvl = str(tags["level"]).strip()
        tokens = re.findall(r"(?<![0-9])-?\d+|[Gg]", raw_lvl)
        parsed_lvls: list[int] = []
        for tok in tokens:
            if tok in ("G", "g"):
                parsed_lvls.append(0)
            else:
                try:
                    val = int(tok)
                    if -20 <= val <= 150:
                        parsed_lvls.append(val)
                except ValueError:
                    pass
        if parsed_lvls:
            if 0 in parsed_lvls:
                floor = 1
                evidence["floor"] = f"level={raw_lvl}"
            elif all(v < 0 for v in parsed_lvls):
                floor = max(parsed_lvls)
                evidence["floor"] = f"level={raw_lvl}"
            elif all(v >= 1 for v in parsed_lvls):
                floor = min(parsed_lvls) + 1
                evidence["floor"] = f"level={raw_lvl}"

    if floor is None:
        is_ground_floor: bool | None = None
        is_underground = False
    elif floor < 0:
        is_ground_floor = False
        is_underground = True
    elif floor == 1:
        is_ground_floor = True
        is_underground = False
    else:
        is_ground_floor = False
        is_underground = False

    tower_label: str | None = None
    for text in (address or "", name or "", str(tags.get("addr:housename") or "")):
        if not text:
            continue
        m = _RE_TOWER_LABEL.search(text)
        if m:
            tower_label = m.group(1)
            evidence["towerLabel"] = tower_label
            break

    parent_name: str | None = None
    housename = str(tags.get("addr:housename") or "").strip()
    if housename and housename != (name or "").strip():
        parent_name = housename

    return {
        "floor": floor,
        "isGroundFloor": is_ground_floor,
        "isUnderground": is_underground,
        "towerLabel": tower_label,
        "parentName": parent_name,
        "evidenceSpan": evidence,
    }


def is_true_archway(
    name: str | None,
    raw_category: str = "",
    tags: dict[str, Any] | None = None,
) -> bool:
    """Classify whether a POI is a genuine archway/paifang/historic gate, rejecting derived names."""
    tags = tags or {}
    nm = (name or "").strip()
    raw_cat = (raw_category or "").strip().lower()

    # Hard tag / rawCategory filters
    shop_val = str(tags.get("shop") or "").strip().lower()
    if (shop_val and shop_val != "no") or raw_cat.startswith("shop="):
        return False

    amenity_val = str(tags.get("amenity") or "").strip().lower()
    if amenity_val in _ARCHWAY_NEGATIVE_AMENITIES:
        return False
    if any(raw_cat == f"amenity={a}" for a in _ARCHWAY_NEGATIVE_AMENITIES):
        return False

    tourism_val = str(tags.get("tourism") or "").strip().lower()
    if tourism_val in _ARCHWAY_NEGATIVE_TOURISM:
        return False
    if any(raw_cat == f"tourism={t}" for t in _ARCHWAY_NEGATIVE_TOURISM):
        return False

    if tags.get("public_transport") or tags.get("highway") == "bus_stop" or tags.get("railway") == "station":
        return False

    if raw_cat == "addr:housenumber" and not (tags.get("historic") or tags.get("barrier") == "gate"):
        return False

    # Hard name filters against derived streets/plazas/shops/transit/residential compounds
    for bad in ARCHWAY_NEGATIVE_KEYWORDS:
        if bad in nm:
            return False

    # Positive checks
    if any(k in nm for k in ("牌坊", "牌楼", "门楼", "古坊")):
        return True

    historic = str(tags.get("historic") or "").strip().lower()
    man_made = str(tags.get("man_made") or "").strip().lower()
    barrier = str(tags.get("barrier") or "").strip().lower()

    if historic == "arch" or man_made == "arch" or historic == "city_gate":
        return True

    if historic in {"memorial", "monument"} or raw_cat in {"historic=memorial", "historic=arch", "historic=monument", "historic=city_gate"}:
        if any(k in nm.lower() for k in ("坊", "门", "楼", "牌", "arch", "paifang", "gate")):
            return True

    if barrier == "gate" or raw_cat == "barrier=gate":
        if any(k in nm for k in ("牌坊", "牌楼", "门楼", "古坊", "大门", "城门")):
            return True

    if "paifang" in raw_cat or "archway" in raw_cat or "city_gate" in raw_cat:
        return True

    return False


def classify_entity_type(
    name: str | None,
    raw_category: str,
    tags: dict[str, Any] | None,
    semantics: dict[str, Any],
) -> str:
    """Assign one of ENTITY_TYPES based on tags, category, and parsed floor/tower semantics."""
    tags = tags or {}
    if is_true_archway(name, raw_category, tags):
        return "archway"

    if tags.get("entrance") or tags.get("barrier") == "entrance" or raw_category.startswith("entrance="):
        return "entrance"

    floor = semantics.get("floor")
    is_ground = semantics.get("isGroundFloor")
    tower_label = semantics.get("towerLabel")
    has_shop = bool(tags.get("shop") and tags.get("shop") != "no") or raw_category.startswith("shop=")
    amenity = str(tags.get("amenity") or "").strip().lower()
    tourism = str(tags.get("tourism") or "").strip().lower()
    has_office = bool(tags.get("office")) or raw_category.startswith("office=")

    if floor is not None and floor >= 2:
        return "tower_tenant"
    if has_office and is_ground is not True:
        return "tower_tenant"
    if tower_label is not None and is_ground is not True and not has_shop and amenity not in _COMMERCIAL_AMENITIES:
        return "tower_tenant"

    if has_shop or amenity in _COMMERCIAL_AMENITIES or tourism in _ARCHWAY_NEGATIVE_TOURISM:
        return "shop"

    raw_lower = raw_category.lower()
    if any(h in raw_lower for h in _COMMERCIAL_CATEGORY_HINTS) and not any(h in raw_lower for h in _NON_SHOP_CATEGORY_HINTS):
        return "shop"

    has_addr = bool(tags.get("addr:housenumber")) or raw_category == "addr:housenumber"
    if has_addr and not (name or "").strip():
        return "address"
    if has_addr and not any(tags.get(k) for k in ("shop", "amenity", "historic", "tourism", "office", "entrance")):
        return "address"

    return "nameplate"


def normalize_record(
    *,
    record_id: str,
    name: str | None,
    raw_category: str,
    kind: str,
    lon: float,
    lat: float,
    source: str,
    license_name: str,
    snapshot: str | None = None,
    address: str | None = None,
    tags: dict[str, Any] | None = None,
    entity_type: str | None = None,
    confidence: float = 0.85,
    coord_system: str = "WGS84",
    evidence_tier: str = "L2",
    parent_name: str | None = None,
) -> dict[str, Any]:
    """Build and validate a single normalized L2 POI record."""
    if coord_system != "WGS84":
        raise ValueError(f"Record {record_id} coordSystem must be WGS84, got {coord_system!r}")

    snap = snapshot or _dt.date.today().isoformat()
    clean_name = (name or "").strip()
    clean_addr = address.strip() if isinstance(address, str) and address.strip() else None
    semantics = parse_address_semantics(clean_name, clean_addr, tags=tags)

    resolved_type = entity_type or classify_entity_type(clean_name, raw_category, tags, semantics)
    if resolved_type not in _ENTITY_TYPE_SET:
        raise ValueError(f"Invalid entityType {resolved_type!r}; expected one of {ENTITY_TYPES}")

    resolved_parent = parent_name if parent_name is not None else semantics["parentName"]

    return {
        "id": str(record_id),
        "name": clean_name,
        "rawCategory": str(raw_category),
        "kind": str(kind),
        "entityType": resolved_type,
        "lon": round(float(lon), 7),
        "lat": round(float(lat), 7),
        "coordSystem": "WGS84",
        "address": clean_addr,
        "floor": semantics["floor"],
        "isGroundFloor": semantics["isGroundFloor"],
        "isUnderground": bool(semantics["isUnderground"]),
        "towerLabel": semantics["towerLabel"],
        "parentName": resolved_parent,
        "evidenceTier": evidence_tier,
        "source": str(source),
        "license": str(license_name),
        "snapshot": str(snap),
        "confidence": round(float(confidence), 3),
        "evidenceSpan": semantics["evidenceSpan"],
    }


def _assemble_osm_address(tags: dict[str, Any]) -> str | None:
    if tags.get("addr:full"):
        return str(tags["addr:full"]).strip()
    parts = [
        tags.get("addr:street"),
        tags.get("addr:housenumber"),
        tags.get("addr:housename"),
        tags.get("addr:floor"),
        tags.get("addr:unit"),
    ]
    joined = "".join(str(p).strip() for p in parts if p)
    return joined or None


def _pick_osm_category(tags: dict[str, Any]) -> tuple[str, str] | None:
    if tags.get("shop") and tags.get("shop") != "no":
        val = str(tags["shop"]).strip()
        return f"shop={val}", val
    if tags.get("historic"):
        val = str(tags["historic"]).strip()
        return f"historic={val}", val
    if tags.get("barrier") == "gate":
        return "barrier=gate", "gate"
    if tags.get("entrance"):
        val = str(tags["entrance"]).strip()
        return f"entrance={val}", val
    if tags.get("amenity"):
        val = str(tags["amenity"]).strip()
        if val in _SKIP_AMENITIES:
            return None
        return f"amenity={val}", val
    if tags.get("tourism"):
        val = str(tags["tourism"]).strip()
        return f"tourism={val}", val
    if tags.get("office"):
        val = str(tags["office"]).strip()
        return f"office={val}", val
    if tags.get("addr:housenumber"):
        return "addr:housenumber", "address"
    return None


def extract_osm_poi_record(
    elem_type: str,
    elem_id: int,
    lon: float,
    lat: float,
    tags: dict[str, Any],
    snapshot: str | None = None,
) -> dict[str, Any] | None:
    """Convert an OSM node/way into a normalized L2 POI record, or None if not a target POI."""
    if not tags:
        return None

    # For ways, skip useless/shed/ruins unless they carry explicit commercial/historic/tourism/office tags
    if elem_type == "way":
        bldg = str(tags.get("building") or "").strip().lower()
        has_rich_poi = any(tags.get(k) for k in ("shop", "amenity", "historic", "tourism", "office")) or tags.get("barrier") == "gate"
        if bldg in _SKIP_BUILDINGS and not has_rich_poi:
            return None
        # Pure residential buildings without rich POI tags or housenumber are not POIs
        if bldg in {"residential", "apartments", "house", "detached", "terrace", "dormitory"} and not has_rich_poi and not tags.get("addr:housenumber"):
            return None

    picked = _pick_osm_category(tags)
    if picked is None:
        return None
    raw_cat, kind = picked

    name = tags.get("name:zh") or tags.get("name") or tags.get("name:en") or ""
    address = _assemble_osm_address(tags)

    # Confidence heuristic: named commercial/historic > unnamed entrance/address
    conf = 0.9 if name else 0.75
    if raw_cat == "addr:housenumber" and not name:
        conf = 0.8

    return normalize_record(
        record_id=f"osm:{elem_type}/{elem_id}",
        name=name,
        raw_category=raw_cat,
        kind=kind,
        lon=lon,
        lat=lat,
        source="osm",
        license_name="ODbL",
        snapshot=snapshot,
        address=address,
        tags=tags,
        confidence=conf,
    )


def build_l2_document(
    *,
    scene: str,
    source: str,
    license_name: str,
    records: list[dict[str, Any]],
    snapshot: str | None = None,
) -> dict[str, Any]:
    """Wrap normalized records in the standard L2 POI document envelope and validate."""
    doc = {
        "version": 1,
        "scene": scene,
        "source": source,
        "license": license_name,
        "snapshot": snapshot or _dt.date.today().isoformat(),
        "records": records,
    }
    validate_l2_document(doc)
    return doc


def validate_l2_document(doc: dict[str, Any]) -> None:
    """Validate L2 POI envelope and every record against the shared interface contract."""
    for key in ("version", "scene", "source", "license", "snapshot", "records"):
        if key not in doc:
            raise ValueError(f"Missing top-level field {key!r}")
    if doc["version"] != 1:
        raise ValueError(f"Unsupported version: {doc['version']!r}")
    if not isinstance(doc["records"], list):
        raise ValueError("'records' must be a list")

    req_keys = (
        "id",
        "name",
        "rawCategory",
        "kind",
        "entityType",
        "lon",
        "lat",
        "coordSystem",
        "address",
        "floor",
        "isGroundFloor",
        "isUnderground",
        "towerLabel",
        "parentName",
        "evidenceTier",
        "source",
        "license",
        "snapshot",
        "confidence",
        "evidenceSpan",
    )
    for idx, rec in enumerate(doc["records"]):
        for k in req_keys:
            if k not in rec:
                raise ValueError(f"Record[{idx}] missing key {k!r}")
        if rec["entityType"] not in _ENTITY_TYPE_SET:
            raise ValueError(f"Record[{idx}] invalid entityType {rec['entityType']!r}")
        if rec["coordSystem"] != "WGS84":
            raise ValueError(f"Record[{idx}] invalid coordSystem {rec['coordSystem']!r}")
        if not isinstance(rec["evidenceSpan"], dict):
            raise ValueError(f"Record[{idx}] evidenceSpan must be dict")
