"""Tests for the spec transforms in tools/generate.py (stdlib only).

Run: python -m unittest discover -s tools -p 'test_*.py'
"""

from __future__ import annotations

import copy
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402

NULL = {"type": "null"}


def enum_ref(name: str) -> dict:
    return {"$ref": f"#/components/schemas/{name}"}


def spec_with(meta: dict, **schemas: dict) -> dict:
    return {
        "openapi": "3.1.0",
        "components": {
            "schemas": {
                "Reason": {"type": "string", "enum": ["a", "b"]},
                "Body": {"type": "object", "properties": {"x": {"type": "string"}}},
                "Meta": meta,
                **schemas,
            }
        },
    }


class OptionalNullableEnumRefsTest(unittest.TestCase):
    def transform(self, spec: dict) -> tuple[dict, list[str]]:
        return generate.optional_nullable_enum_refs(spec)

    def test_required_nullable_enum_ref_leaves_required(self) -> None:
        spec = spec_with({
            "type": "object",
            "properties": {"reason": {"anyOf": [enum_ref("Reason"), NULL]}, "name": {"type": "string"}},
            "required": ["name", "reason"],
        })
        out, removed = self.transform(spec)
        meta = out["components"]["schemas"]["Meta"]
        self.assertEqual(["name"], meta["required"])
        # The property schema itself is untouched: only required-ness changes.
        self.assertEqual({"anyOf": [enum_ref("Reason"), NULL]}, meta["properties"]["reason"])
        self.assertEqual(["#/components/schemas/Meta/properties/reason"], removed)

    def test_match_is_by_shape_not_order_or_siblings(self) -> None:
        spec = spec_with({
            "type": "object",
            "properties": {"reason": {"anyOf": [NULL, enum_ref("Reason")], "description": "why"}},
            "required": ["reason"],
        })
        out, removed = self.transform(spec)
        # An emptied required list is dropped rather than left as [].
        self.assertNotIn("required", out["components"]["schemas"]["Meta"])
        self.assertEqual(1, len(removed))

    def test_other_required_properties_are_kept(self) -> None:
        properties = {
            # Nullable reference to an object: C# reference types are already nullable.
            "body": {"anyOf": [enum_ref("Body"), NULL]},
            # Required enum that is not nullable.
            "plain": enum_ref("Reason"),
            # Nullable enum with something else beside the $ref.
            "wrapped": {"anyOf": [{"$ref": "#/components/schemas/Reason", "description": "d"}, NULL]},
            # A three-way union is not the nullable-enum shape.
            "union": {"anyOf": [enum_ref("Reason"), {"type": "integer"}, NULL]},
            # A $ref to a schema that does not exist.
            "dangling": {"anyOf": [enum_ref("Missing"), NULL]},
        }
        spec = spec_with({"type": "object", "properties": properties, "required": list(properties)})
        out, removed = self.transform(spec)
        self.assertEqual(list(properties), out["components"]["schemas"]["Meta"]["required"])
        self.assertEqual([], removed)

    def test_optional_nullable_enum_ref_is_untouched(self) -> None:
        spec = spec_with({
            "type": "object",
            "properties": {"reason": {"anyOf": [enum_ref("Reason"), NULL]}, "name": {"type": "string"}},
            "required": ["name"],
        })
        out, removed = self.transform(spec)
        self.assertEqual(spec, out)
        self.assertEqual([], removed)

    def test_inline_schemas_are_visited(self) -> None:
        spec = spec_with({"type": "object"})
        spec["paths"] = {"/api/v1/things": {"post": {"requestBody": {"content": {"application/json": {"schema": {
            "type": "object",
            "properties": {"reason": {"anyOf": [enum_ref("Reason"), NULL]}, "n": {"type": "integer"}},
            "required": ["n", "reason"],
        }}}}}}}
        out, removed = self.transform(spec)
        schema = out["paths"]["/api/v1/things"]["post"]["requestBody"]["content"]["application/json"]["schema"]
        self.assertEqual(["n"], schema["required"])
        # The path key's "/" is escaped as RFC 6901 "~1".
        self.assertEqual(
            ["#/paths/~1api~1v1~1things/post/requestBody/content/application~1json/schema/properties/reason"],
            removed,
        )

    def test_input_is_not_mutated_and_output_is_stable(self) -> None:
        spec = spec_with({
            "type": "object",
            "properties": {"reason": {"anyOf": [enum_ref("Reason"), NULL]}},
            "required": ["reason"],
        })
        before = copy.deepcopy(spec)
        once, _ = self.transform(spec)
        self.assertEqual(before, spec)
        twice, removed_again = self.transform(once)
        self.assertEqual(once, twice)
        self.assertEqual([], removed_again)

    def test_current_spec_changes_exactly_the_two_purge_reasons(self) -> None:
        spec = json.loads(generate.current_spec().read_text())
        out, removed = self.transform(spec)
        self.assertEqual(
            [
                "#/components/schemas/ExtractionMetaOutDTO/properties/purgeReason",
                "#/components/schemas/ExtractionViewMetaOutDTO/properties/purgeReason",
            ],
            removed,
        )
        # Nothing else in the document differs.
        for name in ("ExtractionMetaOutDTO", "ExtractionViewMetaOutDTO"):
            out["components"]["schemas"][name]["required"].append("purgeReason")
            spec["components"]["schemas"][name]["required"].sort()
            out["components"]["schemas"][name]["required"].sort()
        self.assertEqual(spec, out)


if __name__ == "__main__":
    unittest.main()
