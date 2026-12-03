"""Renders a small 3D scene described in JSON with Blender, for private/index.html.

Run with Blender (no window):
  blender -b --factory-startup --python scene3d.py -- --spec private/3d/<id>.json --out private/3d/<id>
or with the bpy module (pip install bpy):
  python scene3d.py --spec private/3d/<id>.json --out private/3d/<id>

Writes <out>-<view>.png for each view, <out>-turn-NN.png when "turn" is set,
<out>.glb when "glb" is true, and prints the HTML to paste into the section.
PNGs have a transparent background, so they sit on light and dark pages.

Spec (lengths in any unit; z is up):
{
  "size": [960, 640],                 # pixels, default 960x640
  "views": ["iso", "front", "top"],   # iso, front, back, left, right, top; default ["iso"]
  "turn": 12,                         # frames of one turn around the scene; 0 = none
  "glb": false,
  "engine": "cycles",                 # cycles (CPU, works anywhere) or workbench (fast, needs a GPU)
  "samples": 32,                      # cycles only
  "objects": [
    {"type": "box", "at": [0, 0, 0.5], "size": [2, 1, 1], "color": "ok"},
    {"type": "cylinder", "at": [3, 0, 0.5], "radius": 0.5, "height": 1, "color": "ext"},
    {"type": "sphere", "at": [0, 2, 0.5], "radius": 0.5},
    {"type": "cone", "at": [3, 2, 0.5], "radius": 0.5, "height": 1, "color": "warn"},
    {"type": "plane", "at": [1.5, 1, 0], "size": [6, 4], "color": "floor"},
    {"type": "arrow", "from": [1, 0, 0.5], "to": [2.5, 0, 0.5], "color": "plain"},
    {"type": "label", "at": [0, 0, 1.3], "text": "API", "size": 0.35}
  ]
}
Colors carry meaning as in the page: ok (stored, normal), warn (caution,
guess), bad (blocked), ext (outside system), none (missing), plain, floor;
or "#rrggbb". "rot": [x, y, z] in degrees turns box, cylinder, cone and plane.
A label with non-Latin text needs a font that has it: "font" in the spec, or
one of the usual system fonts found below; without one the label is skipped.
"""
import json
import math
import os
import sys

import bpy
from mathutils import Vector

COLORS = {
    "ok": "#2e9e6b", "warn": "#e39a2d", "bad": "#d64545", "ext": "#3b7bd6",
    "none": "#b8bcc6", "plain": "#8a93a6", "floor": "#d9dde4",
}
VIEWS = {  # azimuth, elevation in degrees (camera position around the scene)
    "iso": (45, 30), "front": (0, 8), "back": (180, 8), "left": (-90, 8), "right": (90, 8), "top": (0, 89.5),
}
CJK_FONTS = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
    "/System/Library/Fonts/AppleSDGothicNeo.ttc",
    "C:/Windows/Fonts/malgun.ttf",
]


def args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    opts = {}
    for i in range(0, len(argv) - 1, 2):
        opts[argv[i].lstrip("-")] = argv[i + 1]
    if "spec" not in opts or "out" not in opts:
        sys.exit("usage: ... --spec <scene.json> --out <path prefix>")
    return opts["spec"], opts["out"]


def rgba(name):
    h = COLORS.get(name, name if str(name).startswith("#") else COLORS["plain"]).lstrip("#")
    srgb = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb]
    return (*lin, 1.0)


def material(color):
    key = f"m-{color}"
    m = bpy.data.materials.get(key)
    if m:
        return m
    m = bpy.data.materials.new(key)
    m.diffuse_color = rgba(color)  # what Workbench shows
    m.use_nodes = True  # what Cycles renders
    bsdf = m.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = rgba(color)
        bsdf.inputs["Roughness"].default_value = 0.6
    return m


def place(obj, o):
    obj.location = Vector(o.get("at", [0, 0, 0]))
    if "rot" in o:
        obj.rotation_euler = [math.radians(a) for a in o["rot"]]
    if obj.data and hasattr(obj.data, "materials"):
        obj.data.materials.append(material(o.get("color", "plain")))
    obj.color = rgba(o.get("color", "plain"))
    return obj


def font_for(text, spec):
    if all(ord(c) < 0x250 for c in text):
        return None, True
    for path in [spec.get("font")] + CJK_FONTS:
        if path and os.path.exists(path):
            return bpy.data.fonts.load(path, check_existing=True), True
    return None, False


def build(spec):
    for o in spec.get("objects", []):
        t = o.get("type")
        if t == "box":
            bpy.ops.mesh.primitive_cube_add(size=1)
            obj = bpy.context.object
            obj.scale = Vector(o.get("size", [1, 1, 1]))
        elif t == "cylinder":
            bpy.ops.mesh.primitive_cylinder_add(radius=o.get("radius", 0.5), depth=o.get("height", 1), vertices=48)
            obj = bpy.context.object
        elif t == "cone":
            bpy.ops.mesh.primitive_cone_add(radius1=o.get("radius", 0.5), depth=o.get("height", 1), vertices=48)
            obj = bpy.context.object
        elif t == "sphere":
            bpy.ops.mesh.primitive_uv_sphere_add(radius=o.get("radius", 0.5), segments=48, ring_count=24)
            obj = bpy.context.object
            bpy.ops.object.shade_smooth()
        elif t == "plane":
            bpy.ops.mesh.primitive_plane_add(size=1)
            obj = bpy.context.object
            sx, sy = o.get("size", [4, 4])
            obj.scale = Vector((sx, sy, 1))
        elif t == "arrow":
            a, b = Vector(o["from"]), Vector(o["to"])
            d = b - a
            r = o.get("radius", 0.04)
            head = min(r * 5, d.length * 0.4)
            shaft = d.length - head
            rot = d.to_track_quat("Z", "Y").to_euler()
            bpy.ops.mesh.primitive_cylinder_add(radius=r, depth=shaft, location=a + d.normalized() * shaft / 2, rotation=rot, vertices=24)
            place(bpy.context.object, {**o, "at": list(bpy.context.object.location)})
            bpy.ops.mesh.primitive_cone_add(radius1=r * 2.6, depth=head, location=a + d.normalized() * (shaft + head / 2), rotation=rot, vertices=24)
            place(bpy.context.object, {**o, "at": list(bpy.context.object.location)})
            continue
        elif t == "label":
            font, ok = font_for(o.get("text", ""), spec)
            if not ok:
                print(f"label skipped (no font for its letters): {o.get('text')}", file=sys.stderr)
                continue
            bpy.ops.object.text_add()
            obj = bpy.context.object
            obj.data.body = o.get("text", "")
            if font:
                obj.data.font = font
            obj.data.size = o.get("size", 0.4)
            obj.data.align_x = "CENTER"
            obj.data.extrude = 0.01
            obj.rotation_euler = (math.radians(90), 0, 0)
            obj["billboard"] = True
            place(obj, {**o, "color": o.get("color", "#1b1f27")})
            continue
        else:
            print(f"unknown object type: {t}", file=sys.stderr)
            continue
        place(obj, o)


def bounds():
    pts = [o.matrix_world @ Vector(c) for o in bpy.context.scene.objects if o.type in ("MESH", "FONT") for c in o.bound_box]
    if not pts:
        return Vector((0, 0, 0)), 1.0
    lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return (lo + hi) / 2, max((hi - lo).length / 2, 0.5)


def setup(spec):
    scene = bpy.context.scene
    w, h = spec.get("size", [960, 640])
    scene.render.resolution_x, scene.render.resolution_y = int(w), int(h)
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.compression = 90
    if spec.get("engine") == "workbench":
        # Fast, but needs a GPU (Blender's OpenGL/Vulkan): fails on servers
        # and in containers without one.
        scene.render.engine = "BLENDER_WORKBENCH"
        shading = scene.display.shading
        shading.light = "STUDIO"
        shading.color_type = "OBJECT"
        shading.show_cavity = True
        shading.show_object_outline = True
        shading.show_shadows = True
    else:
        # Cycles on the CPU works everywhere; few samples and the denoiser
        # keep a frame to seconds for scenes of plain shapes.
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = int(spec.get("samples", 32))
        scene.cycles.use_denoising = True
        world = bpy.data.worlds.new("world")
        world.use_nodes = True
        world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.9, 0.92, 0.95, 1)
        world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.7
        scene.world = world
        sun = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
        sun.data.energy = 3.0
        sun.data.angle = math.radians(8)
        sun.rotation_euler = (math.radians(40), math.radians(10), math.radians(35))
        scene.collection.objects.link(sun)
    cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam"))
    scene.collection.objects.link(cam)
    scene.camera = cam
    return cam


def aim(cam, center, radius, azimuth, elevation):
    az, el = math.radians(azimuth), math.radians(elevation)
    dist = radius * 2.7
    cam.location = center + Vector((math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el))) * dist
    cam.rotation_euler = (center - cam.location).to_track_quat("-Z", "Y").to_euler()
    cam.data.lens = 50
    cam.data.clip_end = dist * 10
    # Labels face the camera.
    for o in bpy.context.scene.objects:
        if o.get("billboard"):
            o.rotation_euler = (math.radians(90), 0, az)


def render(path):
    bpy.context.scene.render.filepath = os.path.abspath(path)
    bpy.ops.render.render(write_still=True)


def main():
    spec_path, out = args()
    with open(spec_path, encoding="utf-8") as f:
        spec = json.load(f)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    build(spec)
    cam = setup(spec)
    center, radius = bounds()
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    base = os.path.basename(out)
    shots = []
    for view in spec.get("views", ["iso"]):
        if view not in VIEWS:
            print(f"unknown view: {view}", file=sys.stderr)
            continue
        aim(cam, center, radius, *VIEWS[view])
        render(f"{out}-{view}.png")
        shots.append(f"{base}-{view}.png")
    turn = int(spec.get("turn", 0))
    for i in range(turn):
        aim(cam, center, radius, 45 + 360 * i / turn, VIEWS["iso"][1])
        render(f"{out}-turn-{i:02d}.png")
    if spec.get("glb"):
        bpy.ops.export_scene.gltf(filepath=os.path.abspath(f"{out}.glb"), export_format="GLB")
    # The HTML for the section: paths relative to private/index.html.
    rel = "3d/"
    print("\n<!-- paste into the section -->")
    # Inline styles: the page's stylesheet may predate these parts.
    img = 'style="max-width:100%;height:auto;display:block"'
    if shots:
        print('<div class="block" style="display:flex;flex-wrap:wrap;gap:8px">')
        for s in shots:
            print(f'  <figure style="margin:0;flex:1 1 280px"><img src="{rel}{s}" alt="" {img}>'
                  f'<figcaption class="meta">{s.rsplit("-", 1)[1][:-4]}</figcaption></figure>')
        print("</div>")
    if turn:
        frames = ",".join(f"'{rel}{base}-turn-{i:02d}.png'" for i in range(turn))
        print(f'<div class="block"><img src="{rel}{base}-turn-00.png" alt="" {img}>'
              f'<input type="range" min="0" max="{turn - 1}" value="0" aria-label="돌려 보기" style="width:100%"'
              f' oninput="this.previousElementSibling.src=[{frames}][this.value]"></div>')


if __name__ == "__main__":
    main()
