#!/usr/bin/env python3
"""Regenerate the per-language SDK clients from the frozen spec.

Driven by ``config/languages.json``. For each language:

1. run the pinned ``openapi-generator`` Docker image against
   ``specs/CURRENT`` (optionally down-converted to OpenAPI 3.0 first, and
   optionally passed through a per-language transform written to ``.build/``),
2. **wipe** the committed generated directory,
3. copy the configured subtree(s) of the generator output into it,
4. stamp a ``GENERATED_DO_NOT_EDIT`` banner file.

Hand-written helper modules live *outside* the wiped directories, so a full
regen never touches them. ``--check`` proves reproducibility: regenerating
from an unchanged spec must leave ``git status`` clean under ``sdks/``.

Usage:
    python tools/generate.py                # all languages
    python tools/generate.py --lang python  # one language
    python tools/generate.py --check       # CI: regen + assert zero diff
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CONFIG = REPO_ROOT / "config" / "languages.json"
BUILD_DIR = REPO_ROOT / ".build"

BANNER = """\
# GENERATED — DO NOT EDIT

Everything in this directory is produced by `tools/generate.py` from the
frozen spec snapshot named in `specs/CURRENT`, and is wiped on every
regeneration. Manual changes WILL be lost.

Fixes belong in:
- `config/` (generator config / template overrides),
- the upstream API spec (gemina-api-v2), or
- the hand-written helper layer outside this directory.

Spec snapshot: {snapshot}
"""


def run(cmd: list[str], **kwargs) -> None:
    print("+", " ".join(map(str, cmd)))
    subprocess.run(cmd, check=True, **kwargs)


def current_spec() -> Path:
    name = (REPO_ROOT / "specs" / "CURRENT").read_text().strip()
    spec = REPO_ROOT / "specs" / name
    if not spec.exists():
        sys.exit(f"specs/CURRENT points at missing snapshot {name!r}")
    return spec


_NULL_TYPE = {"type": "null"}


def _nullable_pair_other(node):
    """The ``X`` of a 3.1 ``anyOf: [X, {"type": "null"}]`` (either order), or
    ``None`` when ``node`` is not that pair."""
    any_of = node.get("anyOf") if isinstance(node, dict) else None
    if not (isinstance(any_of, list) and len(any_of) == 2 and _NULL_TYPE in any_of):
        return None
    return next((x for x in any_of if x != _NULL_TYPE), None)


def _normalize_nullables(node):
    """Rewrite 3.1 ``anyOf: [X, {"type": "null"}]`` into the 3.0 idiom.

    pydantic emits every ``X | None`` field as that anyOf pair, and
    openapi-down-convert does not touch it (it only handles
    ``type: [..., "null"]`` arrays) — leaving generators to guess. Guessing
    wrong is not cosmetic: the csharp generator emits a NON-nullable enum for
    a *required* ``anyOf [$ref-to-enum, null]``, and a null in the payload
    then silently kills deserialization of the whole object (this rewrite
    does not fix that; ``optional_nullable_enum_refs`` does). The 3.0 idiom
    is explicit: ``nullable: true`` (with ``allOf`` wrapping when X is a
    ``$ref``, since 3.0 ignores siblings of ``$ref``).
    """
    if isinstance(node, list):
        return [_normalize_nullables(item) for item in node]
    if not isinstance(node, dict):
        return node

    other = _nullable_pair_other(node)
    if other is not None:
        rest = {k: v for k, v in node.items() if k != "anyOf"}
        # For $ref targets, put nullable as a SIBLING of the $ref. Strict 3.0
        # says siblings of $ref are ignored, but openapi-generator honors this
        # form — and ignores the spec-pure allOf-wrapped variant (verified with
        # v7.23.0: allOf+nullable still produced a non-nullable C# enum).
        node = {**rest, **other, "nullable": True}

    return {k: _normalize_nullables(v) for k, v in node.items()}


def downconverted_spec(spec: Path) -> Path:
    """OpenAPI 3.1 → 3.0 for generators that can't take 3.1 (see config/README.md)."""
    out = BUILD_DIR / f"{spec.stem}-3.0.json"
    if not out.exists():
        BUILD_DIR.mkdir(exist_ok=True)
        run([
            "npx", "--yes", "@apiture/openapi-down-convert@0.14.2",
            "--input", str(spec), "--output", str(out),
        ])
        converted = json.loads(out.read_text())
        out.write_text(json.dumps(_normalize_nullables(converted), indent=2))
    return out


def _is_nullable_enum_ref(prop, schemas: dict) -> bool:
    """True for a 3.1 ``anyOf: [{"$ref": <enum schema>}, {"type": "null"}]``.

    Sibling keys on the property (``description``, ``title``) are allowed;
    the order of the two ``anyOf`` entries is not significant.
    """
    other = _nullable_pair_other(prop)
    if not (isinstance(other, dict) and set(other) == {"$ref"}):
        return False
    prefix = "#/components/schemas/"
    ref = other["$ref"]
    if not ref.startswith(prefix):
        return False
    return "enum" in schemas.get(ref[len(prefix):], {})


def _pointer_token(key: str) -> str:
    """Escape one JSON Pointer reference token (RFC 6901)."""
    return key.replace("~", "~0").replace("/", "~1")


def optional_nullable_enum_refs(spec: dict) -> tuple[dict, list[str]]:
    """Drop required, nullable enum references from ``required`` (C# only).

    The csharp generator (v7.23.0) emits a NON-nullable enum property for a
    property that is both listed in ``required`` and typed
    ``anyOf: [$ref-to-enum, null]`` (``ExtractionMetaOutDTO.PurgeReason``),
    so a null in the payload fails deserialization of the whole object. The
    same property outside ``required`` is generated as a nullable enum
    (``PurgeReasonModel?``), which fits what the API sends: always the key,
    sometimes null. The cost is ``DataMember.IsRequired``: a response that
    omits the key reads as null (config/README.md).

    Every object schema in the document is visited (component schemas and
    inline ones). Returns a new spec (the input is not mutated) and the
    affected properties as sorted JSON pointers, for the generator log.
    """
    schemas = spec.get("components", {}).get("schemas", {})
    removed: list[str] = []

    def visit(node, pointer: str):
        if isinstance(node, list):
            return [visit(item, f"{pointer}/{i}") for i, item in enumerate(node)]
        if not isinstance(node, dict):
            return node
        out = {k: visit(v, f"{pointer}/{_pointer_token(k)}") for k, v in node.items()}
        properties = node.get("properties")
        required = node.get("required")
        if isinstance(properties, dict) and isinstance(required, list):
            dropped = [p for p in required if _is_nullable_enum_ref(properties.get(p), schemas)]
            if dropped:
                removed.extend(f"{pointer}/properties/{_pointer_token(p)}" for p in dropped)
                kept = [p for p in required if p not in dropped]
                if kept:
                    out["required"] = kept
                else:
                    del out["required"]
        return out

    return visit(spec, "#"), sorted(removed)


def transformed_spec(spec_in: Path, name: str) -> Path:
    """Write the per-language transformed spec to ``.build/``.

    Rewritten on every run (unlike the cached down-convert): the transform is
    pure and cheap, and a stale file would hide a spec or transform change.
    """
    transformed, removed = optional_nullable_enum_refs(json.loads(spec_in.read_text()))
    print(f"  {name}: made optional (nullable enum refs): {', '.join(removed) or 'none'}")
    BUILD_DIR.mkdir(exist_ok=True)
    out = BUILD_DIR / f"{spec_in.stem}-{name}.json"
    out.write_text(json.dumps(transformed, indent=2))
    return out


def generate_language(name: str, lang_cfg: dict, image: str, spec: Path) -> None:
    print(f"\n=== {name} ===")
    spec_in = downconverted_spec(spec) if lang_cfg.get("downconvert") else spec
    if lang_cfg.get("optional_nullable_enum_refs"):
        spec_in = transformed_spec(spec_in, name)
    out_dir = BUILD_DIR / name
    shutil.rmtree(out_dir, ignore_errors=True)

    # Everything the container needs (spec, config, templates, output) lives
    # under the repo root, so a single mount suffices. --user keeps the
    # generated files owned by the invoking user rather than root.
    uid = f"{os.getuid()}:{os.getgid()}"
    cmd = [
        "docker", "run", "--rm", "--user", uid,
        "-v", f"{REPO_ROOT}:/local",
        image, "generate",
        "-i", f"/local/{spec_in.relative_to(REPO_ROOT)}",
        "-g", lang_cfg["generator"],
        "-c", f"/local/{lang_cfg['config']}",
        "-o", f"/local/{out_dir.relative_to(REPO_ROOT)}",
    ]
    if lang_cfg.get("templates"):
        cmd += ["-t", f"/local/{lang_cfg['templates']}"]
    for prop in lang_cfg.get("global_properties", []):
        cmd += ["--global-property", prop]
    run(cmd)

    snapshot = spec.name
    for rule in lang_cfg["copy"]:
        src = out_dir / rule["from"]
        dst = REPO_ROOT / rule["to"]
        if not src.exists():
            sys.exit(f"{name}: expected generator output {src} not found")
        shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(src, dst)
        # e.g. the generator's own .csproj — our hand-written manifest owns
        # packaging, so generator manifests must not leak into the tree.
        for pattern in rule.get("exclude", []):
            for path in sorted(dst.rglob(pattern)):
                path.unlink()
        (dst / "GENERATED_DO_NOT_EDIT.md").write_text(BANNER.format(snapshot=snapshot))
        print(f"  {rule['from']} -> {rule['to']}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lang", action="append", help="limit to specific language(s)")
    parser.add_argument("--check", action="store_true", help="fail if regeneration produces a diff")
    args = parser.parse_args()

    cfg = json.loads(CONFIG.read_text())
    image = cfg["generator_image"]
    spec = current_spec()
    languages = cfg["languages"]
    selected = args.lang or list(languages)

    for name in selected:
        if name not in languages:
            sys.exit(f"unknown language {name!r}; known: {', '.join(languages)}")
        generate_language(name, languages[name], image, spec)

    if args.check:
        diff = subprocess.run(
            ["git", "status", "--porcelain", "--", "sdks/"],
            cwd=REPO_ROOT, capture_output=True, text=True, check=True,
        ).stdout.strip()
        if diff:
            print(f"\nregeneration is NOT reproducible — dirty paths:\n{diff}", file=sys.stderr)
            return 1
        print("\nregeneration reproducible: zero diff under sdks/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
