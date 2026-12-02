"""Build OpenCode Mobile's Wisp simulation and raster for the bundled iOS WebView.

Use the npm kotlin-compiler 2.2.21 distribution and a JDK:
    python3 build.py /path/to/node_modules/kotlin-compiler

Only this build script downloads source. The installed app renders the document offline.
"""

from pathlib import Path
from tempfile import TemporaryDirectory
import json, re, subprocess, sys, urllib.request

HERE = Path(__file__).resolve().parent
REV = "4b38f55411faeeb8fb903d0dc881eb211959de57"
BASE = f"https://raw.githubusercontent.com/anomalyco/opencode-android/{REV}/feature/voice/src/main/kotlin/ai/opencode/feature/voice/"
compiler = Path(sys.argv[1]).resolve()
stdlib = compiler / "lib/kotlin-stdlib-js.klib"


def source(name):
    return urllib.request.urlopen(BASE + name + ".kt", timeout=20).read().decode()


with TemporaryDirectory() as tmp:
    work = Path(tmp)
    for name in (
        "WispOrbSim",
        "WispOrbPersonality",
        "WispOrbParts",
        "WispOrbCells",
        "WispOrbTunables",
    ):
        s = source(name)
        if name == "WispOrbTunables":
            s = (
                "package ai.opencode.feature.voice\nimport kotlin.math.*\n"
                + s[s.index("data class WispOrbTuning") :].split(
                    "    companion object"
                )[0]
                + "}\n"
            )
        s = (
            s.replace("import ai.opencode.core.tuning.TunableChoice", "")
            .replace("override val rawValue", "val rawValue")
            .replace(" : TunableChoice", "")
        )
        s = s.replace("@JvmInline", "").replace("Math.PI", "kotlin.math.PI")
        (work / (name + ".kt")).write_text(s)
    common = [
        str(compiler / "bin/kotlinc-js"),
        "-libraries",
        str(stdlib),
        "-ir-output-name",
        "wisp",
    ]
    subprocess.run(
        common
        + [
            "-Xir-produce-klib-file",
            "-ir-output-dir",
            str(work / "lib"),
            str(HERE / "ai/opencode/feature/voice/Frame.kt"),
            *map(str, work.glob("*.kt")),
        ],
        check=True,
    )
    subprocess.run(
        common
        + [
            "-Xir-produce-js",
            "-Xir-dce",
            "-module-kind",
            "plain",
            "-Xinclude=" + str(work / "lib/wisp.klib"),
            "-ir-output-dir",
            str(work / "js"),
        ],
        check=True,
    )
    shader = source("WispOrbShaders")
    slots = dict(re.findall(r'"(\w+)" to WispOrbUniforms\.(\w+)', shader))
    indices = dict(
        re.findall(r"const val (\w+) = (\d+)", (work / "WispOrbSim.kt").read_text())
    )
    fragment = shader.split('"""')[1].replace(
        "uniform shader cells;", "uniform sampler2D cells;"
    )
    fragment = (
        re.sub(r"(?:float|half)([234])", r"vec\1", fragment)
        .replace("cells.eval(vec2(", "texelFetch(cells, ivec2(")
        .replace("j + 0.5))", "j + 0.5), 0)")
    )
    fragment = fragment.replace(
        "vec4 main(vec2 position)", "vec4 renderOrb(vec2 position)"
    )
    fragment = (
        "#version 300 es\nprecision highp float;\n"
        + fragment
        + "\nout vec4 pixel;\nvoid main(){pixel=renderOrb(vec2(gl_FragCoord.x,2.0*view.y-gl_FragCoord.y));}"
    )
    template = (HERE / "view.html.in").read_text()
    html = (
        template.replace("/* WISP_KERNEL */", (work / "js/wisp.js").read_text())
        .replace("WISP_FRAGMENT", json.dumps(fragment))
        .replace(
            "WISP_SLOTS", json.dumps({k: int(indices[v]) for k, v in slots.items()})
        )
    )
    (HERE / "wisp.html").write_text(html)
    formatter = next(
        root / "node_modules/.bin/vp"
        for root in HERE.parents
        if (root / "node_modules/.bin/vp").exists()
    )
    subprocess.run(
        [str(formatter), "fmt", str(HERE / "wisp.html")], cwd=HERE, check=True
    )
