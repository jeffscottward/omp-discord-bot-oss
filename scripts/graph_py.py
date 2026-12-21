#!/usr/bin/env python3
"""Lightweight Python AST architecture scout for scripts/ and kit/bin/ (P2-1).

Tracks module counts, line counts, monoliths (>500L), local imports, top-level cycles,
and function-local lazy cycles while deduplicating symlinks (e.g. kit/bin/fm_*.py -> ../../scripts/fm_*.py).

Usage:
  python3 scripts/graph_py.py [--root DIR] [--json] [--check]
"""
import ast
import json
import os
import sys
import warnings

SCAN_DIRS = ("scripts", os.path.join("kit", "bin"))


def _is_test_name(name):
    return name.startswith("test_") or name.endswith("_test.py")


def _is_python_file(path, name):
    if name.endswith(".py"):
        return True
    if "." in name:
        return False
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            first = f.readline(256)
        return first.startswith("#!") and "python" in first.lower()
    except OSError:
        return False


def _tarjan_cycles(adjacency):
    idx_counter = [0]
    index = {}
    lowlink = {}
    on_stack = set()
    stack = []
    cycles = []

    def strongconnect(v):
        index[v] = lowlink[v] = idx_counter[0]
        idx_counter[0] += 1
        stack.append(v)
        on_stack.add(v)
        for w in sorted(adjacency.get(v, ())):
            if w not in index:
                strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], index[w])
        if lowlink[v] == index[v]:
            scc = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                scc.append(w)
                if w == v:
                    break
            if len(scc) > 1:
                cycles.append(sorted(scc))

    for node in sorted(adjacency):
        if node not in index:
            strongconnect(node)
    return sorted(cycles, key=lambda c: c[0])


def _extract_imports(tree):
    """Return (top_level_mods, lazy_mods) imported by AST."""
    top_level = set()
    lazy = set()

    def record(node, target_set):
        if isinstance(node, ast.Import):
            for alias in node.names:
                target_set.add(alias.name.split(".", 1)[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            target_set.add(node.module.split(".", 1)[0])

    def walk(node, in_deferred):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            record(node, lazy if in_deferred else top_level)
            return
        # Python executes class bodies synchronously at module import time; only function defs defer execution.
        next_deferred = in_deferred or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        for child in ast.iter_child_nodes(node):
            walk(child, next_deferred)

    walk(tree, False)
    return top_level, lazy - top_level


def analyze_python_graph(root_dir):
    abs_root = os.path.realpath(root_dir)
    by_real = {}
    mod_by_name = {}
    parse_errors = []

    for sub in SCAN_DIRS:
        base = os.path.join(abs_root, sub)
        if not os.path.isdir(base):
            continue
        for entry in sorted(os.listdir(base)):
            if entry.startswith(".") or entry == "__pycache__" or _is_test_name(entry):
                continue
            full = os.path.join(base, entry)
            if not os.path.isfile(full):
                continue
            real = os.path.realpath(full)
            if not real.startswith(abs_root + os.sep):
                continue
            if not _is_python_file(real, os.path.basename(real)):
                continue
            rel = os.path.relpath(real, abs_root).replace(os.sep, "/")
            if real in by_real:
                continue
            by_real[real] = rel
            stem = os.path.basename(rel)
            if stem.endswith(".py"):
                mod_name = stem[:-3]
                mod_by_name.setdefault(mod_name, rel)

    files = sorted(by_real.values())
    top_adj = {f: [] for f in files}
    all_adj = {f: [] for f in files}
    line_counts = {}
    top_edges = []
    lazy_edges = []

    for rel in files:
        full = os.path.join(abs_root, rel)
        try:
            src = open(full, "r", encoding="utf-8", errors="ignore").read()
        except OSError as e:
            parse_errors.append({"path": rel, "error": str(e)})
            line_counts[rel] = 0
            continue
        line_counts[rel] = 0 if not src else len(src.splitlines())
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", SyntaxWarning)
                tree = ast.parse(src, filename=rel)
        except SyntaxError as e:
            parse_errors.append({"path": rel, "error": f"SyntaxError: {e.msg} (L{e.lineno})"})
            continue
        top_mods, lazy_mods = _extract_imports(tree)
        for m in sorted(top_mods):
            target = mod_by_name.get(m)
            if target and target != rel:
                top_adj[rel].append(target)
                all_adj[rel].append(target)
                top_edges.append({"from": rel, "to": target, "lazy": False})
        for m in sorted(lazy_mods):
            target = mod_by_name.get(m)
            if target and target != rel and target not in all_adj[rel]:
                all_adj[rel].append(target)
                lazy_edges.append({"from": rel, "to": target, "lazy": True})

    top_cycles = _tarjan_cycles(top_adj)
    all_cycles = _tarjan_cycles(all_adj)
    top_set = {tuple(c) for c in top_cycles}
    lazy_cycles = [c for c in all_cycles if tuple(c) not in top_set]

    monoliths = sorted(
        [{"path": f, "lines": line_counts[f]} for f in files if line_counts[f] > 500],
        key=lambda x: (-x["lines"], x["path"]),
    )
    return {
        "roots": [s.replace(os.sep, "/") for s in SCAN_DIRS],
        "moduleCount": len(files),
        "totalLines": sum(line_counts.values()),
        "edgeCount": len(top_edges) + len(lazy_edges),
        "topLevelEdgeCount": len(top_edges),
        "lazyEdgeCount": len(lazy_edges),
        "topLevelCycles": top_cycles,
        "lazyCycles": lazy_cycles,
        "parseErrors": parse_errors,
        "monolithsOver500": monoliths,
    }


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    root = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
    as_json = "--json" in args
    check = "--check" in args
    if "--root" in args:
        k = args.index("--root")
        if k + 1 >= len(args):
            sys.exit("--root requires a directory")
        root = args[k + 1]
    report = analyze_python_graph(root)
    if as_json:
        print(json.dumps(report, indent=2))
        return 0
    if check:
        errs = []
        for c in report["topLevelCycles"]:
            errs.append(f"Python top-level circular dependency: {' <-> '.join(c)}")
        for pe in report["parseErrors"]:
            errs.append(f"Python parse error in {pe['path']}: {pe['error']}")
        if errs:
            for e in errs:
                print(f"graph_py FAIL: {e}", file=sys.stderr)
            return 1
        print(
            f"graph_py OK ({report['moduleCount']} modules, {report['totalLines']} lines, "
            f"{report['edgeCount']} edges, 0 top-level cycles, {len(report['lazyCycles'])} lazy cycle(s), "
            f"{len(report['monolithsOver500'])} >500L)"
        )
        return 0
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
