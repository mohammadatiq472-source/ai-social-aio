"""Coordinated dining furniture, chair shells, workstation storage and display dock."""

import math

import bmesh


def loft(a, name, x, z, profiles, mat, exponent=1, steps=32):
    """A closed stack of elliptical or rounded-rectangle sections."""
    bm = bmesh.new()
    layers = []
    for y, rx, rz in profiles:
        layer = []
        for i in range(steps):
            theta = i * math.tau / steps
            c, s = math.cos(theta), math.sin(theta)
            layer.append(bm.verts.new((rx * math.copysign(abs(c) ** exponent, c),
                                       rz * math.copysign(abs(s) ** exponent, s), y)))
        layers.append(layer)
    bm.faces.new(layers[0][::-1])
    for low, high in zip(layers, layers[1:]):
        for i in range(steps):
            j = (i + 1) % steps
            bm.faces.new((low[i], low[j], high[j], high[i]))
    bm.faces.new(layers[-1])
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    return a.mesh(bm, name, (x, z, 0), mat, smooth=False)


def back_shell(a, name, width, foot, crown, depth, thickness, mat):
    """A double-sided, gently curved back with rounded upper corners."""
    bm = bmesh.new()
    rows = []
    for forward in [0, thickness]:
        row = []
        for i in range(17):
            t = (i - 8) / 8
            curve = depth - 0.046 * t * t - forward
            row.append((bm.verts.new((t * width * 0.48, -curve, foot + 0.013 * t * t)),
                        bm.verts.new((t * width * 0.5, -curve - 0.012, crown - 0.048 * t ** 6))))
        rows.append(row)
    rear, front = rows
    for i in range(16):
        r0, r1 = rear[i], rear[i + 1]
        f0, f1 = front[i], front[i + 1]
        bm.faces.new((r0[0], r1[0], r1[1], r0[1]))
        bm.faces.new((f0[1], f1[1], f1[0], f0[0]))
        bm.faces.new((r0[1], r1[1], f1[1], f0[1]))
        bm.faces.new((r0[0], f0[0], f1[0], r1[0]))
    for edge in (0, -1):
        rear_edge, front_edge = rear[edge], front[edge]
        bm.faces.new((rear_edge[0], rear_edge[1], front_edge[1], front_edge[0]))
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    return a.mesh(bm, name, (0, 0, 0), mat, smooth=True)


def wood_leg(a, x, z, height, walnut, black):
    a.cylinder(x, z, 0.02, 0.014, 0.014, 0.031, black, "recessed_foot")
    leg = a.cylinder(x, z, height * 0.5 + 0.015, 0.016, 0.025, height, walnut, "tapered_walnut_leg")
    leg.rotation_euler.y = -math.copysign(0.077, x)
    leg.rotation_euler.x = -math.copysign(0.065, z)


def dining_table(a, w, d, h, mats):
    walnut, black, brass, brick = (mats[key] for key in ("wood", "black", "brass", "brick"))
    rx, rz = w / 2, d / 2
    loft(a, "racetrack_walnut_top", 0, 0,
         [(h - 0.060, rx - 0.025, rz - 0.025), (h - 0.037, rx, rz),
          (h - 0.012, rx, rz), (h, rx - 0.016, rz - 0.016)], walnut, exponent=0.56, steps=48)
    for x in [-0.49, 0.49]:
        loft(a, "recessed_pedestal_foot", x, 0,
             [(0.012, 0.254, 0.307), (0.030, 0.247, 0.3)], black, exponent=0.68)
        loft(a, "sculpted_pedestal", x, 0,
             [(0.030, 0.244, 0.298), (0.10, 0.214, 0.267), (h - 0.151, 0.166, 0.199),
              (h - 0.066, 0.171, 0.210)], walnut, exponent=0.7)
    for index, (x, z) in enumerate([(-0.55, -0.31), (0.55, -0.31), (-0.55, 0.31), (0.55, 0.31)]):
        setting = type(a)(f"dining-setting-{index}", x, z, a.root)
        setting.cylinder(0.140, 0, h + 0.012, 0.007, 0.007, 0.136, brass, "cutlery", math.pi / 2)
    a.hollow(0, 0, [(0.038, 0.038, h), (0.054, 0.054, h + 0.025),
                  (0.064, 0.064, h + 0.057), (0.057, 0.057, h + 0.104),
                  (0.036, 0.036, h + 0.146), (0.029, 0.029, h + 0.186),
                  (0.022, 0.022, h + 0.185), (0.032, 0.032, h + 0.144),
                  (0.051, 0.051, h + 0.063), (0.031, 0.031, h + 0.018)], brick, "open_terracotta_vase")


def stoneware_plate(a, ceramic):
    a.hollow(0, 0, [(0.071, 0.071, 0.002), (0.104, 0.104, 0.009),
                   (0.123, 0.123, 0.025), (0.119, 0.119, 0.033),
                   (0.105, 0.105, 0.028), (0.084, 0.084, 0.014)],
             ceramic, "stoneware_plate", rings=36)


def plate_rack(a, wood, black):
    a.box(0, 0, 0.020, 0.309, 0.320, 0.040, wood, 0.012, "walnut_tray")
    a.box(0, 0.141, 0.077, 0.294, 0.024, 0.108, wood, 0.008, "low_back")
    for x in (-0.143, 0.143):
        a.box(x, 0.027, 0.058, 0.022, 0.210, 0.053, wood, 0.009, "side_rail")
    a.box(0, -0.041, 0.0395, 0.227, 0.169, 0.004, black, 0.005, "soft_rest")
    a.join()


def seat_cushion(a, w, d, fabric, seam):
    loft(a, "padded_linen_seat", 0, -0.013,
         [(0.423, w * 0.467, d * 0.449), (0.437, w * 0.478, d * 0.463),
          (0.462, w * 0.472, d * 0.456), (0.481, w * 0.429, d * 0.415)],
         fabric, exponent=0.46)
    loft(a, "seat_topstitch_piping", 0, -0.013,
         [(0.440, w * 0.478, d * 0.463), (0.441, w * 0.480, d * 0.465),
          (0.442, w * 0.478, d * 0.463)], seam, exponent=0.46)


def dining_chair(a, w, d, h, mats):
    walnut, black, ivory = (mats[key] for key in ("wood", "black", "fabric"))
    for x in [-0.157, 0.157]:
        for z in [-0.148, 0.14]:
            wood_leg(a, x, z, 0.406, walnut, black)
    a.box(0, -0.009, 0.411, w * 0.89, d * 0.91, 0.047, walnut, 0.018, "walnut_seat_rail")
    seat_cushion(a, w, d, ivory, mats["seam"])
    for x in [-0.155, 0.155]:
        a.box(x, 0.159, 0.628, 0.031, 0.042, 0.435, walnut, 0.012, "continuous_back_post")
    back_shell(a, "pressed_walnut_back", w * 0.93, 0.627, h, 0.185, 0.024, walnut)
    back_shell(a, "inset_cream_back", w * 0.83, 0.651, h - 0.023, 0.16, 0.031, ivory)


def counter_stool(a, w, h, mats):
    walnut, black, ivory, brass = (mats[key] for key in ("wood", "black", "fabric", "brass"))
    for x in [-0.115, 0.115]:
        for z in [-0.115, 0.115]:
            wood_leg(a, x, z, h - 0.070, walnut, black)
    a.cylinder(0, 0, h - 0.075, 0.185, 0.182, 0.042, walnut, "turned_walnut_seat_ring")
    loft(a, "cream_round_seat", 0, 0, [(h - 0.054, 0.162, 0.162), (h - 0.029, 0.184, 0.184),
                                    (h - 0.01, 0.176, 0.176), (h, 0.151, 0.151)], ivory)
    bm = bmesh.new()
    loops = []
    radius = w * 0.44
    for i in range(40):
        t = i * math.tau / 40
        loops.append([
            bm.verts.new(((radius + 0.0075 * math.cos(j * math.tau / 8)) * math.cos(t),
                          (radius + 0.0075 * math.cos(j * math.tau / 8)) * math.sin(t),
                          0.224 + 0.0075 * math.sin(j * math.tau / 8)))
            for j in range(8)
        ])
    for i in range(40):
        for j in range(8):
            nxt, side = (i + 1) % 40, (j + 1) % 8
            bm.faces.new((loops[i][j], loops[nxt][j], loops[nxt][side], loops[i][side]))
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    a.mesh(bm, "brushed_brass_foot_ring", (0, 0, 0), brass, smooth=True)


def task_chair(a, h, mats):
    black, walnut, ivory, chrome = (mats[key] for key in ("black", "wood", "fabric", "chrome"))
    for i in range(5):
        angle = i * math.tau / 5
        s, c = math.sin(angle), math.cos(angle)
        a.box(0.110 * s, 0.110 * c, 0.082, 0.045, 0.237, 0.043, black, 0.012, "five_spoke_base", angle)
        caster = a.cylinder(0.212 * s, 0.212 * c, 0.037, 0.036, 0.036, 0.019, black, "double_caster", math.pi / 2)
        caster.rotation_euler.z = angle
    a.cylinder(0, 0, 0.214, 0.045, 0.041, 0.28, black, "gas_lift_shroud")
    a.cylinder(0, 0, 0.369, 0.029, 0.026, 0.12, chrome, "gas_lift")
    a.box(0, -0.009, 0.427, 0.448, 0.425, 0.044, walnut, 0.022, "seat_pan")
    a.cushion(0, -0.014, 0.47, 0.466, 0.44, 0.071, ivory)
    a.box(0, 0.201, 0.666, 0.089, 0.046, 0.415, black, 0.016, "back_support")
    back_shell(a, "supportive_walnut_back", 0.465, 0.588, h, 0.219, 0.032, walnut)
    back_shell(a, "cream_task_back_cushion", 0.419, 0.605, h - 0.032, 0.186, 0.042, ivory)
    a.cushion(0, 0.141, 0.663, 0.334, 0.065, 0.109, ivory)
    for x in [-0.239, 0.239]:
        a.box(x, 0.055, 0.559, 0.026, 0.051, 0.162, black, 0.011, "low_arm_post")
        a.box(x, -0.017, 0.641, 0.055, 0.232, 0.032, black, 0.013, "soft_arm_cap")


def drawer_unit(a, w, d, h, mats):
    walnut, black, ivory, brass = (mats[key] for key in ("wood", "black", "stone", "brass"))
    a.box(0.019, 0, 0.236, w - 0.039, d, 0.400, walnut, 0.016, "walnut_pedestal_case")
    a.box(0.015, 0, h - 0.012, w - 0.038, d, 0.024, walnut, name="case_top")
    for z in (-d / 2 + 0.012, d / 2 - 0.012):
        a.box(0.014, z, 0.511, w - 0.038, 0.024, 0.154, walnut, name="case_side")
    a.box(0.016, 0, 0.023, w - 0.103, d - 0.043, 0.045, black, 0.006, "recessed_plinth")
    a.box(-w / 2 + 0.012, 0, 0.241, 0.015, d - 0.02, 0.371, black, name="shadow_reveal")
    for y, size in [(0.165, 0.218), (0.358, 0.156), (0.511, 0.135)]:
        drawer = a if y < 0.5 else type(a)(a.root.name + "-pullout", parent=a.root)
        drawer.box(-w / 2 + 0.009, 0, y, 0.019, d - 0.034, size, ivory, 0.009, "cream_drawer_front")
        drawer.box(-w / 2, 0, y + size * 0.32, 0.014, 0.101, 0.013, brass, 0.005, "recessed_rib_pull")
        if drawer is not a:
            drawer.box(-0.079, 0, y - 0.046, w - 0.197, d - 0.09, 0.033, walnut, name="drawer_tray")
            drawer.join()


def fridge(a, w, d, h, liner, metal, dark, chrome):
    for z in (-d / 2 + 0.026, d / 2 - 0.026):
        a.box(0.018, z, h / 2, w - 0.057, 0.052, h, metal, name="insulated_side")
    a.box(w / 2 - 0.055, 0, h / 2, 0.11, d - 0.096, h - 0.03, liner, name="liner_back")
    for y in (0.11, 0.51, 0.94, 1.31, 1.66, h - 0.041):
        a.box(0.018, 0, y, w - 0.071, d - 0.102, 0.032, liner, name="shelf")
    a.box(0.018, 0, 0.043, w - 0.036, d - 0.023, 0.085, dark, name="plinth")
    door = type(a)("fridge-hinge", -w / 2 + 0.061, -d / 2 + 0.016, a.root)
    door.box(-0.024, d / 2 - 0.016, h * 0.517, 0.079, d - 0.016, h - 0.091, metal, 0.022, "brushed_door")
    door.box(0.018, d / 2 - 0.016, h * 0.517, 0.012, d - 0.057, h - 0.143, dark, name="door_gasket")
    door.box(-0.076, d - 0.082, 1.21, 0.044, 0.024, 0.49, chrome, 0.008, "door_pull")
    door.join()


def display_dock(a, w, d, h, mats):
    walnut, black, quartz, brass, bulb = (mats[key] for key in ("wood", "black", "stone", "brass", "bulb"))
    a.box(0, 0, 0.042, w, d, 0.084, black, 0.022, "weighted_wall_dock")
    a.box(-0.096, 0, (h + 0.065) / 2, 0.278, d - 0.041, h - 0.065, walnut, 0.024, "walnut_cable_enclosure")
    a.box(0.046, 0, h * 0.65, 0.019, d - 0.091, 0.258, quartz, 0.012, "flush_cable_cover")
    a.box(0.060, 0, h * 0.82, 0.017, 0.189, 0.019, black, 0.006, "brush_cable_slot")
    for z in [-0.166, 0.166]:
        a.box(0.146, z, 0.102, 0.173, 0.038, 0.046, brass, 0.011, "docking_guide")
    a.join()
    plug = a.box(0.325, 0, 0.134, 0.245, 0.048, 0.036, black, 0.007, "contact_bridge")
    plug.name = "display_dock_connector"
    indicator = a.box(0.239, 0, 0.091, 0.018, 0.14, 0.016, bulb, 0.006, "dock_status_light")
    indicator.name = "display_dock_indicator"
