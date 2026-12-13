"""Exercise deployment decisions locally, without credentials or a network."""
import contextlib
import io
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "deploy-viewer.py"


class DeploymentTest(unittest.TestCase):
    def test_same_size_multipart_changes_and_entry_points(self):
        stored = {}
        sent = []
        client = MagicMock()

        def store(payload, bucket, key, ExtraArgs):
            stored[key] = dict(ExtraArgs, Key=key, Size=len(payload), ETag='"multipart-2"')
            sent.append(key)

        client.get_paginator.return_value.paginate.side_effect = lambda **kw: [{"Contents": list(stored.values())}]
        client.head_object.side_effect = lambda Bucket, Key: stored[Key]
        client.upload_file.side_effect = lambda path, *a, **kw: store(Path(path).read_bytes(), *a, **kw)
        client.upload_fileobj.side_effect = lambda file, *a, **kw: store(file.read(), *a, **kw)
        client.list_multipart_uploads.return_value = {}
        boto = MagicMock()
        boto.client.return_value = client

        def deploy():
            sent.clear()
            with contextlib.redirect_stdout(io.StringIO()):
                runpy.run_path(str(SCRIPT))

        with tempfile.TemporaryDirectory() as directory, patch.dict(sys.modules, {
            "boto3": boto, "botocore.client": MagicMock()
        }), patch.dict(os.environ, {"YC_S3_KEY_ID": "mock", "YC_S3_SECRET": "mock", "FORCE_UPLOAD": "0"}):
            previous = Path.cwd()
            try:
                os.chdir(directory)
                dist = Path("dist")
                dist.mkdir()
                (dist / "index.html").write_text("<script src='index.js'></script>")
                (dist / "index.js").write_text("function example() {}\n" * 100)
                model = dist / "model.glb"
                model.write_bytes(b"A" * (8 * 1024 * 1024 + 1))
                deploy()
                self.assertEqual(sent, ["model.glb", "index.js", "index.html"])
                self.assertEqual(stored["index.js"]["ContentEncoding"], "gzip")
                self.assertNotIn("ContentEncoding", stored["model.glb"])
                deploy()
                self.assertEqual(sent, [])
                with model.open("r+b") as stream:
                    stream.write(b"B")
                stored["index.js"]["CacheControl"] = "public, max-age=86400"
                deploy()
                self.assertEqual(sent, ["model.glb", "index.js"])
                self.assertEqual(stored["index.js"]["CacheControl"], "no-cache")
                del stored["model.glb"]["Metadata"]
                deploy()
                self.assertEqual(sent, ["model.glb"])
            finally:
                os.chdir(previous)


if __name__ == "__main__":
    unittest.main()
