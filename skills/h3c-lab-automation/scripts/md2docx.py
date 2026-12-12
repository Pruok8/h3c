# -*- coding: utf-8 -*-
"""把交付物转成 Word（.docx）。

两种输入：
  1. `--md <实验报告.md>`            —— 把 Markdown 报告排版成 Word（标题/表格/代码块/列表）
  2. `--config <设备.annotated.cfg>` —— 把带注释的配置排版成 Word（注释行灰色小字、配置行等宽字体）

用法：
  python md2docx.py --md report.md   --out report.docx  --title "xxx 实验报告"
  python md2docx.py --config R1.annotated.cfg --out R1.docx --title "R1 配置说明"

只依赖 python-docx；找不到时退出码 3（上层据此跳过 Word 输出，不影响 md/html）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

try:
    from docx import Document
    from docx.enum.table import WD_TABLE_ALIGNMENT
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor
except Exception as exc:                                    # pragma: no cover
    sys.stderr.write("python-docx 不可用：%s\n" % exc)
    raise SystemExit(3)

MONO = "Consolas"
CJK = "微软雅黑"
ACCENT = RGBColor(0x1F, 0x3B, 0x57)
MUTED = RGBColor(0x57, 0x60, 0x6A)
CODE_BG = "F4F6F8"
HEAD_BG = "EAF0F6"


# ------------------------------------------------------------------ 样式工具

def set_cjk(run, font=CJK):
    run.font.name = font
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    rfonts.set(qn("w:ascii"), font)
    rfonts.set(qn("w:hAnsi"), font)
    rfonts.set(qn("w:eastAsia"), font)


def shade(element, fill):
    """给段落/单元格加底纹。"""
    pr = element._element.get_or_add_pPr() if hasattr(element, "paragraph_format") else element._element.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    pr.append(shd)


def setup_document(title):
    doc = Document()
    sec = doc.sections[0]
    sec.top_margin = Cm(2.2)
    sec.bottom_margin = Cm(2.2)
    sec.left_margin = Cm(2.2)
    sec.right_margin = Cm(2.2)

    normal = doc.styles["Normal"]
    normal.font.size = Pt(10.5)
    normal.font.name = CJK
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), CJK)

    for name, size in (("Heading 1", 17), ("Heading 2", 14), ("Heading 3", 12)):
        style = doc.styles[name]
        style.font.size = Pt(size)
        style.font.color.rgb = ACCENT
        style.font.name = CJK
        style.element.rPr.rFonts.set(qn("w:eastAsia"), CJK)

    doc.core_properties.title = title or "实验报告"
    doc.core_properties.author = "dsh-h3clab"
    return doc


def add_inline(paragraph, text, base_size=None, mono=False):
    """把 `**粗体**` / `` `代码` `` 拆成 run。"""
    pattern = re.compile(r"(\*\*.+?\*\*|`[^`]+`)")
    for piece in pattern.split(text):
        if piece == "":
            continue
        if piece.startswith("**") and piece.endswith("**") and len(piece) > 4:
            run = paragraph.add_run(piece[2:-2])
            run.bold = True
        elif piece.startswith("`") and piece.endswith("`") and len(piece) > 2:
            run = paragraph.add_run(piece[1:-1])
            run.font.name = MONO
            run.font.size = Pt((base_size or 10.5) - 1)
            run.font.color.rgb = RGBColor(0xB0, 0x30, 0x60)
        else:
            run = paragraph.add_run(piece)
        if mono:
            run.font.name = MONO
        set_cjk(run, MONO if mono else CJK)
        if base_size is not None and not (piece.startswith("`") and piece.endswith("`")):
            run.font.size = Pt(base_size)


def add_code_block(doc, text):
    for line in text.rstrip("\n").split("\n"):
        p = doc.add_paragraph()
        p.paragraph_format.space_before = Pt(0)
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.05
        shade(p, CODE_BG)
        run = p.add_run(line if line != "" else " ")
        run.font.name = MONO
        run.font.size = Pt(9)
        set_cjk(run, MONO)


def add_table(doc, header, rows):
    table = doc.add_table(rows=1, cols=len(header))
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    hdr = table.rows[0].cells
    for i, text in enumerate(header):
        cell = hdr[i]
        cell.text = ""
        p = cell.paragraphs[0]
        run = p.add_run(re.sub(r"[`*]", "", text))
        run.bold = True
        run.font.size = Pt(9.5)
        set_cjk(run)
        shade(cell, HEAD_BG)
    for row in rows:
        cells = table.add_row().cells
        for i, text in enumerate(row[:len(header)]):
            cell = cells[i]
            cell.text = ""
            p = cell.paragraphs[0]
            add_inline(p, text, base_size=9.5)
    doc.add_paragraph()


# ------------------------------------------------------------------ Markdown -> docx

def looks_like_separator(line):
    return re.match(r"^\|[\s:\-|]+\|?$", line.strip()) is not None


def convert_markdown(doc, markdown):
    lines = markdown.split("\n")
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("```"):
            buf = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                buf.append(lines[i])
                i += 1
            add_code_block(doc, "\n".join(buf))
            i += 1
            continue
        if stripped == "":
            i += 1
            continue
        m = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if m:
            level = min(3, len(m.group(1)))
            p = doc.add_heading(level=level)
            run = p.add_run(re.sub(r"[`*]", "", m.group(2)))
            set_cjk(run)
            i += 1
            continue
        if stripped.startswith("|"):
            header = [c.strip() for c in stripped.strip("|").split("|")]
            rows = []
            i += 1
            while i < len(lines) and lines[i].strip().startswith("|"):
                if looks_like_separator(lines[i]):
                    i += 1
                    continue
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                rows.append(cells)
                i += 1
            add_table(doc, header, rows)
            continue
        m = re.match(r"^\s*[-*]\s+(.*)$", line)
        if m:
            p = doc.add_paragraph(style="List Bullet")
            add_inline(p, m.group(1))
            i += 1
            continue
        m = re.match(r"^\s*(\d+)\.\s+(.*)$", line)
        if m:
            p = doc.add_paragraph(style="List Number")
            add_inline(p, m.group(2))
            i += 1
            continue
        if stripped.startswith(">"):
            p = doc.add_paragraph()
            run = p.add_run(stripped.lstrip("> ").strip())
            run.italic = True
            run.font.color.rgb = MUTED
            set_cjk(run)
            i += 1
            continue
        p = doc.add_paragraph()
        add_inline(p, stripped)
        i += 1


# ------------------------------------------------------------------ 配置 -> docx

CONFIG_NOTE = ("说明：灰色注释行是给人看的说明，配置行是设备上真正生效的内容。"
               "还原时把注释行删掉、从 system-view 里整段粘贴即可。")


def config_note(doc):
    note = doc.add_paragraph()
    run = note.add_run(CONFIG_NOTE)
    run.font.size = Pt(9.5)
    run.font.color.rgb = MUTED
    set_cjk(run)


def convert_config(doc, text, title, subtitle=None):
    if subtitle:
        info = doc.add_paragraph()
        run = info.add_run(subtitle)
        run.font.color.rgb = MUTED
        run.font.size = Pt(10)
        set_cjk(run)
    config_note(doc)
    render_config_body(doc, text)


def render_config_body(doc, text):
    """把带注释的配置渲染进 docx：段名做成小标题，注释行灰色小字，配置行等宽。"""

    pending_gap = False
    for raw in text.split("\n"):
        line = raw.rstrip()
        if line.strip() == "":
            pending_gap = True
            continue
        if line.strip() == "#":
            # 原配置里的裸 `#` 是"H3C 的段落分隔"，转成 Word 里的空行，读起来才分块
            pending_gap = True
            continue
        if pending_gap:
            gap = doc.add_paragraph()
            gap.paragraph_format.space_before = Pt(0)
            gap.paragraph_format.space_after = Pt(0)
            gap.add_run("").font.size = Pt(4)
            pending_gap = False
        if line.lstrip().startswith("#"):
            body = line.lstrip().lstrip("#").strip()
            if body.startswith("=") or body == "":
                continue
            # .annotated.cfg 顶部的「设备/导出/说明」抬头在 Word 里由标题和小字代替，
            # 逐台重复一遍只是噪音（还会带出反引号里的 # 号）
            if body.startswith("设备：") or body.startswith("导出：") or body.startswith("说明：以"):
                continue
            # 段名（原配置里是 `# ---------- 全局 ----------`）：只留名字，不画长横线
            sec = re.match(r"^-{3,}\s*(.+?)\s*-{3,}$", body)
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(6)
            p.paragraph_format.space_after = Pt(1)
            if sec is not None:
                run = p.add_run("▍" + sec.group(1))
                run.bold = True
                run.font.size = Pt(9.5)
                run.font.color.rgb = ACCENT
                set_cjk(run)
                continue
            run = p.add_run(body)
            run.font.name = MONO
            run.font.size = Pt(8.5)
            run.font.color.rgb = MUTED
            set_cjk(run, MONO)
            continue
        p = doc.add_paragraph()
        p.paragraph_format.space_before = Pt(0)
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.05
        run = p.add_run(line)
        run.font.name = MONO
        run.font.size = Pt(9)
        set_cjk(run, MONO)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--md")
    ap.add_argument("--configs-json")
    ap.add_argument("--config")
    ap.add_argument("--out", required=True)
    ap.add_argument("--title", default="实验报告")
    ap.add_argument("--subtitle")
    args = ap.parse_args()

    doc = setup_document(args.title)
    head = doc.add_heading(level=0)
    run = head.add_run(args.title)
    set_cjk(run)

    if args.configs_json:
        with open(args.configs_json, encoding="utf-8") as fh:
            spec = json.load(fh)
        intro = spec.get("intro")
        if intro:
            p = doc.add_paragraph()
            run = p.add_run(intro)
            run.font.size = Pt(9.5)
            run.font.color.rgb = MUTED
            set_cjk(run)
        config_note(doc)
        for dev in spec.get("devices", []):
            label = dev.get("name", "device")
            meta = " · ".join(x for x in (dev.get("model") or "", dev.get("meta") or "") if x)
            h = doc.add_heading(level=1)
            run = h.add_run(label + (f"（{meta}）" if meta else ""))
            set_cjk(run)
            render_config_body(doc, dev.get("config") or "")
    elif args.md:
        with open(args.md, encoding="utf-8") as fh:
            markdown = fh.read()
        # 首个 H1 已经做成标题，去掉重复
        markdown = re.sub(r"^#\s+.*\n", "", markdown, count=1)
        convert_markdown(doc, markdown)
    elif args.config:
        with open(args.config, encoding="utf-8") as fh:
            convert_config(doc, fh.read(), args.title, args.subtitle)
    else:
        sys.stderr.write("要么给 --md，要么给 --config\n")
        raise SystemExit(2)

    out_dir = os.path.dirname(os.path.abspath(args.out))
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir, exist_ok=True)
    doc.save(args.out)
    print(os.path.abspath(args.out))


if __name__ == "__main__":
    main()
