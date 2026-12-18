"""核实：广东 PBF 里有没有景区设施数据（步道/观景台/牌子/亭子/厕所）。

这决定"景区内部结构"能不能用真实数据做，而不是编。
"""
import osmium

KINDS = {
    'highway': {'path', 'footway', 'steps', 'track', 'bridleway'},
    'tourism': {'viewpoint', 'attraction', 'picnic_site', 'alpine_hut', 'camp_site'},
    'information': {'board', 'guidepost', 'map', 'tourism'},
    'amenity': {'shelter', 'toilets', 'bench', 'drinking_water', 'parking', 'cafe',
                'restaurant', 'fast_food', 'bus_station', 'ranger_station'},
    'man_made': {'tower', 'mast', 'tower:type'},
    'leisure': {'park', 'garden', 'nature_reserve'},
    'boundary': {'national_park', 'protected_area'},
    'natural': {'peak', 'ridge', 'valley', 'cliff', 'wood', 'scrub'},
}


class Scan(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.counts = {}
        self.samples = {}
        self.named = {}

    def _check(self, tags):
        for key, values in KINDS.items():
            value = tags.get(key)
            if not value:
                continue
            if values and value not in values:
                continue
            label = f'{key}={value}'
            self.counts[label] = self.counts.get(label, 0) + 1
            if tags.get('name'):
                self.named[label] = self.named.get(label, 0) + 1
                bucket = self.samples.setdefault(label, [])
                if len(bucket) < 3:
                    bucket.append(tags['name'])

    def node(self, n):
        self._check(n.tags)

    def way(self, w):
        self._check(w.tags)


scan = Scan()
scan.apply_file('tmp/province-raw/guangdong.osm.pbf', locations=False)

print('%-28s %8s %8s' % ('类型', '总数', '有名字'))
print('-' * 48)
for label in sorted(scan.counts, key=lambda k: -scan.counts[k]):
    print('%-28s %8d %8d' % (label, scan.counts[label], scan.named.get(label, 0)))

print('\n样例（有名字的）:')
for label in ('tourism=viewpoint', 'information=board', 'natural=peak',
              'amenity=shelter', 'highway=steps'):
    if label in scan.samples:
        print(f'  {label}: {scan.samples[label]}')
