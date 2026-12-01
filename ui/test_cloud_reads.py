"""Read-policy regressions. All network, media processes and cache writes are mocked."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


class CloudReadTests(unittest.TestCase):
    def setUp(self):
        module_name = f"{__package__}.gwatch_fixture" if __package__ else "gwatch_fixture"
        spec = importlib.util.spec_from_file_location(module_name, Path(__file__).with_name("gwatch.py"))
        self.ui = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.ui)
        self.ui.SYNC_URL = "https://fixture.invalid"
        self.ui.SYNC_TOKEN = "fixture"
        self.ui.FFPROBE_BIN = "mock-ffprobe"
        self.ui._sync_request = Mock()
        self.ui.enqueue_sync = Mock()
        for name in ("save_library_cache", "save_meta_cache", "save_poster_cache", "save_overrides", "save_history_cache"):
            setattr(self.ui, name, Mock())
        self.revisions = {key: "1" for key in self.ui.SYNC_DOMAINS}
        self.ui.SYNC_REVISIONS = dict(self.revisions)
        self.key = "Movie.mkv|100|version-1"

    def test_idle_pull_does_not_rewrite_or_clear_any_cache(self):
        self.ui.OVERRIDES = {"Movie.mkv": {"title": "Custom"}}
        self.ui._sync_request.return_value = {"partial": True, "revisions": self.revisions, "state": {}}
        self.assertEqual(self.ui.pull_cloud_state(), (True, None))
        self.assertEqual(self.ui.OVERRIDES["Movie.mkv"]["title"], "Custom")
        for name in ("save_library_cache", "save_meta_cache", "save_poster_cache", "save_overrides", "save_history_cache"):
            getattr(self.ui, name).assert_not_called()
        self.assertEqual(self.ui._sync_request.call_args.args[1], "/api/sync/exchange")

    def test_progress_patch_does_not_touch_catalogue_or_metadata(self):
        self.ui.META_CACHE[self.key] = {"hdr": "HDR10"}
        self.ui._sync_request.return_value = {"partial": True, "revisions": {**self.revisions, "progress": "2"},
            "state": {"progress": {"Movie.mkv": {"positionSec": 20}}}}
        self.assertTrue(self.ui.pull_cloud_state()[0])
        self.assertEqual(self.ui.MOVIE_PROGRESS["Movie.mkv"]["positionSec"], 20)
        self.ui.save_library_cache.assert_not_called()
        self.ui.save_meta_cache.assert_not_called()
        self.assertEqual(self.ui.META_CACHE[self.key]["hdr"], "HDR10")

    def test_incomplete_patch_cannot_advance_revision(self):
        self.ui._sync_request.return_value = {"partial": True, "revisions": {**self.revisions, "library": "2"}, "state": {}}
        self.assertFalse(self.ui.pull_cloud_state()[0])
        self.assertEqual(self.ui.SYNC_REVISIONS["library"], "1")

    def test_empty_library_patch_does_not_imply_empty_railway_database(self):
        self.ui.LIBRARY_CACHE["files"] = [{"Path": "Stale.mkv", "Size": 100}]
        self.ui._sync_request.return_value = {"partial": True, "revisions": {**self.revisions, "library": "2"},
            "state": {"library": {"files": []}}}
        self.assertTrue(self.ui.pull_cloud_state(bootstrap_if_empty=True)[0])
        self.ui._sync_request.assert_called_once()
        self.assertEqual(self.ui.LIBRARY_CACHE["files"], [])

    def test_legacy_full_response_is_accepted(self):
        state = {key: {} for key in self.ui.SYNC_DOMAINS}
        state.update(library={"files": []}, history=[])
        self.ui._sync_request.return_value = {"state": state, "acknowledged": []}
        self.assertTrue(self.ui.pull_cloud_state()[0])
        self.assertEqual(self.ui.SYNC_REVISIONS, {})

    def test_existing_success_never_looks_up_or_probes(self):
        self.ui.META_CACHE[self.key] = {"hdr": "HDR10"}
        with patch.object(self.ui.subprocess, "run") as run:
            self.ui.probe_movie_worker(self.key, "Movie.mkv")
        run.assert_not_called()
        self.ui._sync_request.assert_not_called()

    def test_railway_success_is_saved_without_reprobe_or_echo(self):
        self.ui._sync_request.return_value = {"meta": {"hdr": "Dolby Vision"}}
        with patch.object(self.ui.subprocess, "run") as run:
            self.ui.probe_movie_worker(self.key, "Movie.mkv")
        run.assert_not_called()
        self.ui.enqueue_sync.assert_not_called()
        self.ui.save_meta_cache.assert_called_once()
        self.assertEqual(self.ui.META_CACHE[self.key]["hdr"], "Dolby Vision")

    def test_unavailable_railway_defers_probe_and_repeated_lookups(self):
        self.ui._sync_request.return_value = None
        with patch.object(self.ui.subprocess, "run") as run:
            self.ui.probe_movie_worker(self.key, "Movie.mkv")
            self.ui.probe_movie_worker(self.key, "Movie.mkv")
        run.assert_not_called()
        self.ui._sync_request.assert_called_once()
        self.assertTrue(self.ui.META_CACHE[self.key]["error"])

    def test_definitive_miss_probes_once_and_queues_success(self):
        self.ui._sync_request.return_value = {"meta": None}
        self.ui.parse_ffprobe_data = Mock(return_value={"hdr": "HDR10"})
        with patch.object(self.ui.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout="{}")) as run:
            self.ui.probe_movie_worker(self.key, "Movie.mkv")
            self.ui.probe_movie_worker(self.key, "Movie.mkv")
        run.assert_called_once()
        self.ui.enqueue_sync.assert_called_once()

    def test_changed_file_version_never_uses_same_size_old_metadata(self):
        self.ui.META_CACHE[self.key] = {"hdr": "HDR10"}
        self.assertIsNone(self.ui.lookup_meta_cached("Movie.mkv|100|version-2", "Movie.mkv", 100))

    def test_completed_transfer_uses_drive_version_for_library_and_probe(self):
        remote = {"Size": 100, "ModTime": "version-1", "MimeType": "video/x-matroska"}
        self.ui.verify_remote_file = Mock(return_value=("ok", remote, None))
        self.ui.schedule_probe = Mock()
        with patch.object(self.ui.gwatch_playback, "mark_stream_dirty"):
            self.ui._record_transfer_completion("Movie.mkv", 0)
        self.ui.verify_remote_file.assert_called_once_with("Movie.mkv")
        self.ui.schedule_probe.assert_called_once_with(self.key, "Movie.mkv")
        self.assertEqual(self.ui.LIBRARY_CACHE["files"][0]["ModTime"], remote["ModTime"])


if __name__ == "__main__":
    unittest.main()
