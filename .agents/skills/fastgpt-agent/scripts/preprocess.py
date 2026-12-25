#!/usr/bin/env python3
"""制度文档预处理：把裸文本的「第X章 / 第X条」改写成 markdown 标题。

为什么必须预处理：FastGPT 只按 markdown 标题切块（`#`/`##`/`###`），
制度原文里「第一章 入学与注册」「第一条 为规范…」都是裸文本，
不改写就整篇一块，chunk 里拿不到章节层级，引用也没法标注。

用法：
    python3 preprocess.py <源目录> <输出目录> [index.json 输出路径]

源目录要求：文件名形如 `NN_YYYY-MM-DD_标题.md`，正文在 `## 正文` 段之后。
"""
import os
import re
import sys
import json

RE_META = re.compile(r'\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|')
RE_CHAPTER = re.compile(r'^(第[零一二三四五六七八九十百]+章)\s*(.*)$')
# 「## 正文」有 15 种变体（有的带「（由 PDF 附件提取，共 16 页）」），不能精确匹配
RE_BODY = re.compile(r'^##\s*正文')
# 条款可能是裸文本，也可能是 **第X条** 加粗
RE_CLAUSE = re.compile(r'^(?:\*\*)?(第[零一二三四五六七八九十百千]+条)(?:\*\*)?\s*(.*)$')
RE_PAGE = re.compile(r'^<!--\s*第\s*\d+\s*页\s*-->$')
RE_FILENAME = re.compile(r'^(\d+)_([\d-]+)_(.+)\.md$')

META_KEYS = ('发布日期', '发布者', '原文链接', '来源栏目', '访问方式')
META_COLUMNS = ('发布日期', '发布者', '原文链接', '来源栏目', '访问方式')


def parse_meta(text):
    meta = {}
    for line in text.split('\n')[:20]:
        m = RE_META.match(line.strip())
        if not m:
            continue
        k, v = m.group(1).strip(), m.group(2).strip()
        if k in META_KEYS:
            meta[k] = v
    return meta


def convert(raw):
    """返回 (body_markdown, 最后一个章名)。"""
    out, in_body, cur_chapter = [], False, ''
    for line in raw.split('\n'):
        s = line.strip()
        if not in_body and RE_BODY.match(s):
            in_body = True
            continue
        if RE_PAGE.match(s):
            continue
        if not in_body:
            continue
        if s.startswith('## 文中图片'):
            break

        mc = RE_CHAPTER.match(s)
        if mc:
            name, rest = mc.group(1), mc.group(2).strip()
            cur_chapter = f'{name} {rest}'.strip()
            out.append(f'\n## {cur_chapter}\n')
            continue

        ml = RE_CLAUSE.match(s)
        if ml:
            clause, rest = ml.group(1), ml.group(2).strip()
            out.append(f'\n### {clause}\n\n{rest}\n' if rest else f'\n### {clause}\n')
            continue

        out.append(line)

    body = re.sub(r'\n{4,}', '\n\n\n', '\n'.join(out).strip())
    return body, cur_chapter


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    src, out_dir = sys.argv[1], sys.argv[2]
    index_path = sys.argv[3] if len(sys.argv) > 3 else os.path.join(out_dir, '..', 'index.json')
    os.makedirs(out_dir, exist_ok=True)

    index = []
    for fn in sorted(os.listdir(src)):
        if not fn.endswith('.md'):
            continue
        raw = open(os.path.join(src, fn), encoding='utf-8').read()
        meta = parse_meta(raw)

        m = RE_FILENAME.match(fn)
        if m:
            order, date, title = m.group(1), m.group(2), m.group(3)
        else:
            order, date, title = '', meta.get('发布日期', ''), fn[:-3]

        body, _ = convert(raw)
        doc = f'# {title}\n\n{body}\n'

        safe = re.sub(r'[^\w\u4e00-\u9fff.-]+', '_', fn[:-3])[:80]
        open(os.path.join(out_dir, safe + '.md'), 'w', encoding='utf-8').write(doc)

        index.append({
            'file': safe + '.md',
            'name': title,
            'effective_date': date or meta.get('发布日期', ''),
            'url': meta.get('原文链接', ''),
            'publisher': meta.get('发布者', '').replace('&nbsp;', '').strip(),
            'order': order,
        })

    json.dump(index, open(index_path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(f'processed {len(index)} files -> {out_dir}')
    print(f'index -> {index_path}')
    if index:
        print(json.dumps(index[0], ensure_ascii=False))


if __name__ == '__main__':
    main()
