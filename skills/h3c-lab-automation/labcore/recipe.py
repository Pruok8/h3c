# -*- coding: utf-8 -*-
"""recipe 引擎：把「技术」写成 YAML，按参数渲染成命令 + 验证断言。

一条 recipe 长这样（recipes/vrrp.yaml）：:

    tech: vrrp
    desc: VRRP 主备网关
    params:
      vlan:     {type: int, required: true}
      vip:      {type: str, required: true}
      host_id:  {type: int, required: true}
      mask:     {type: int, default: 24}
      priority: {type: int, default: 120}
    build:
      comware:
        - "interface Vlan-interface {{ vlan }}"
        - "ip address {{ net }}.{{ host_id }} {{ mask }}"
        - "vrrp vrid {{ vlan }} virtual-ip {{ vip }}"
        - "vrrp vrid {{ vlan }} priority {{ priority }}"
        - "quit"
      vrp:
        - "interface Vlanif {{ vlan }}"
        - "ip address {{ net }}.{{ host_id }} {{ mask }}"
        - "vrrp vrid {{ vlan }} virtual-ip {{ vip }}"
        - "vrrp vrid {{ vlan }} priority {{ priority }}"
        - "quit"
    verify:
      - desc: "VLAN {{ vlan }} 的 VRRP 处于 {{ expect_state }}"
        cmd: "display vrrp"
        expect: ["Vlan{{ vlan }}\\s+{{ vlan }}\\s+{{ expect_state }}"]

用法::

    from recipe import Recipe
    r = Recipe.load("recipes/vrrp.yaml")
    cmds = r.render("comware", vlan=10, vip="10.10.0.254", host_id=1)
    checks = r.verify(vlan=10, vip="10.10.0.254", host_id=1, priority=120)

命令行::

    python -m labcore.recipe list
    python -m labcore.recipe show vrrp
    python -m labcore.recipe render vrrp --platform comware --vlan 10 --vip 10.10.0.254 --host-id 1
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

import yaml

_TPL = re.compile(r"\{\{\s*(.+?)\s*\}\}")
_HERE = Path(__file__).resolve().parent
_RECIPE_DIRS = [
    _HERE.parent / "recipes",          # scripts/recipes
    _HERE / "recipes",
]


def _runs(p: Path) -> Path | None:
    return p if p.is_dir() else None


def recipe_dir() -> Path | None:
    for d in _RECIPE_DIRS:
        if d.is_dir():
            return d
    return None


class RecipeError(RuntimeError):
    pass


class Recipe:
    def __init__(self, data: dict, path: Path | None = None):
        self.data = data
        self.path = path
        self.tech = data.get("tech") or (path.stem if path else "?")
        self.desc = data.get("desc", "")
        self.params: dict = data.get("params") or {}
        self.build: dict = data.get("build") or {}
        self.verify_defs: list = data.get("verify") or []

    # ---------- 加载 ----------
    @classmethod
    def load(cls, path: str | Path) -> "Recipe":
        p = Path(path)
        if not p.is_file():
            raise RecipeError("recipe 不存在：%s" % p)
        data = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
        if not isinstance(data, dict):
            raise RecipeError("recipe 格式不对（顶层应为 mapping）：%s" % p)
        return cls(data, p)

    @classmethod
    def find(cls, tech: str) -> "Recipe":
        d = recipe_dir()
        if d is None:
            raise RecipeError("找不到 recipes 目录（找过：%s）" % [str(x) for x in _RECIPE_DIRS])
        for cand in (d / ("%s.yaml" % tech), d / ("%s.yml" % tech)):
            if cand.is_file():
                return cls.load(cand)
        raise RecipeError("没有名为 %r 的 recipe（目录 %s）" % (tech, d))

    @classmethod
    def list_all(cls) -> list[dict]:
        d = recipe_dir()
        if d is None:
            return []
        out = []
        for f in sorted(d.glob("*.y*ml")):
            try:
                r = cls.load(f)
                out.append({"tech": r.tech, "desc": r.desc, "file": f.name,
                            "params": list(r.params), "platforms": list(r.build)})
            except Exception as exc:
                out.append({"tech": f.stem, "error": str(exc), "file": f.name})
        return out

    # ---------- 参数 ----------
    def resolve(self, **given) -> dict:
        """合并默认值 + 校验必填/类型，并派生常用变量（net / expect_state）。"""
        vals: dict = {}
        missing = []
        for name, spec in self.params.items():
            spec = spec or {}
            if name in given and given[name] is not None:
                vals[name] = given[name]
            elif "default" in spec:
                vals[name] = spec["default"]
            elif spec.get("required"):
                missing.append(name)
            else:
                vals[name] = None
        if missing:
            raise RecipeError("缺少必填参数：%s（tech=%s）" % (", ".join(missing), self.tech))

        for name, spec in self.params.items():
            spec = spec or {}
            t = spec.get("type")
            v = vals.get(name)
            if v is None or not t:
                continue
            try:
                if t == "int":
                    vals[name] = int(v)
                elif t == "str":
                    vals[name] = str(v)
            except (TypeError, ValueError):
                raise RecipeError("参数 %s 应为 %s，收到 %r" % (name, t, v))

        # 派生：vip 所在网段（10.10.0.254 -> 10.10.0）
        if "vip" in vals and "net" not in vals:
            vip = str(vals["vip"])
            if vip.count(".") == 3:
                vals["net"] = vip.rsplit(".", 1)[0]
        # 派生：按优先级推断应该是什么状态（用于 verify 文案/断言）
        if "priority" in vals and "expect_state" not in vals:
            try:
                vals["expect_state"] = "Master" if int(vals["priority"]) > 100 else "Backup"
            except (TypeError, ValueError):
                pass
        return vals

    def _fill(self, text: str, vals: dict) -> str:
        """渲染一层模板。支持三种语法（Jinja2 不可用，自己实现轻量版）：

            {{ expr }}                 求值
            {% if expr %}...{% endif %} 条件块
            {% for x in expr %}...{% endfor %} 循环块
        """
        env = {"__builtins__": {}}, dict(vals)

        def ev(expr: str):
            try:
                return eval(expr, *env)  # noqa: S307
            except Exception:
                return None

        # --- for 块（可嵌套一层）---
        def expand_for(src: str) -> str:
            pat = re.compile(r"\{%\s*for\s+(\w+)\s+in\s+(.+?)\s*%\}(.*?)\{%\s*endfor\s*%\}", re.S)

            def rep(m):
                var, seq_expr, body = m.group(1), m.group(2), m.group(3)
                seq = ev(seq_expr)
                if seq is None:
                    return ""
                out = []
                for item in (seq if hasattr(seq, "__iter__") and not isinstance(seq, str) else [seq]):
                    local = dict(vals)
                    local[var] = item
                    out.append(self._fill(body, local))
                return "".join(out)

            prev = None
            while prev != src:
                prev = src
                src = pat.sub(rep, src)
            return src

        # --- if 块 ---
        def expand_if(src: str) -> str:
            pat = re.compile(r"\{%\s*if\s+(.+?)\s*%\}(.*?)(?:\{%\s*else\s*%\}(.*?))?\{%\s*endif\s*%\}", re.S)

            def rep(m):
                cond, yes, no = m.group(1), m.group(2), m.group(3) or ""
                return yes if ev(cond) else no

            prev = None
            while prev != src:
                prev = src
                src = pat.sub(rep, src)
            return src

        text = expand_for(text)
        text = expand_if(text)

        # --- {{ expr }} ---
        def sub(m):
            v = ev(m.group(1))
            return m.group(0) if v is None else str(v)

        return _TPL.sub(sub, text)

    # ---------- 渲染 ----------
    def platforms(self) -> list[str]:
        return list(self.build)

    def render(self, platform: str, **params) -> list[str]:
        vals = self.resolve(**params)
        tpl = self.build.get(platform)
        if tpl is None:
            raise RecipeError("recipe %r 不支持平台 %r（支持：%s）"
                              % (self.tech, platform, ", ".join(self.build)))
        return [self._fill(str(line), vals) for line in tpl]

    def verify(self, **params) -> list[dict]:
        vals = self.resolve(**params)
        out = []
        for i, item in enumerate(self.verify_defs):
            if not isinstance(item, dict):
                continue
            c = {"id": "%s-%d" % (self.tech.upper(), i + 1)}
            if item.get("desc"):
                c["desc"] = self._fill(str(item["desc"]), vals)
            if item.get("cmd"):
                c["cmd"] = self._fill(str(item["cmd"]), vals)
            if item.get("expect"):
                c["expect"] = [self._fill(str(x), vals) for x in item["expect"]]
            if item.get("expect_not"):
                c["expect_not"] = [self._fill(str(x), vals) for x in item["expect_not"]]
            if item.get("timeout"):
                c["timeout"] = item["timeout"]
            out.append(c)
        return out

    def describe(self) -> str:
        lines = ["%s — %s" % (self.tech, self.desc), "  平台: " + ", ".join(self.build)]
        if self.params:
            lines.append("  参数:")
            for n, spec in self.params.items():
                spec = spec or {}
                flag = "必填" if spec.get("required") else ("默认 %r" % spec.get("default") if "default" in spec else "可选")
                lines.append("    %-10s %-6s %s" % (n, spec.get("type", "str"), flag))
        if self.verify_defs:
            lines.append("  验证: %d 项" % len(self.verify_defs))
        return "\n".join(lines)


def _cli(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 1
    cmd = argv[0]
    if cmd == "list":
        rows = Recipe.list_all()
        if not rows:
            print("recipes 目录里没有模板")
            return 1
        print("%-12s %-28s %-22s %s" % ("tech", "desc", "platforms", "params"))
        for r in rows:
            if r.get("error"):
                print("%-12s ERROR %s" % (r["tech"], r["error"]))
                continue
            print("%-12s %-28s %-22s %s"
                  % (r["tech"], r["desc"][:28], ",".join(r["platforms"]), ",".join(r["params"])))
        return 0
    if cmd == "show" and len(argv) >= 2:
        print(Recipe.find(argv[1]).describe())
        return 0
    if cmd == "render" and len(argv) >= 2:
        tech = argv[1]
        platform = "comware"
        kv: dict = {}
        i = 2
        while i < len(argv):
            a = argv[i]
            if a == "--platform":
                i += 1
                platform = argv[i]
            elif a.startswith("--"):
                key = a[2:].replace("-", "_")
                i += 1
                val = argv[i]
                try:
                    val = int(val)
                except ValueError:
                    pass
                kv[key] = val
            i += 1
        r = Recipe.find(tech)
        for line in r.render(platform, **kv):
            print(line)
        checks = r.verify(**kv)
        if checks:
            print("\n# 验证 %d 项:" % len(checks))
            print(yaml.safe_dump(checks, allow_unicode=True, sort_keys=False))
        return 0
    print(__doc__)
    return 1


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv[1:]))
