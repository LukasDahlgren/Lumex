"""Integration tests against a disposable schema, never the live library tables.

Set LUMEX_TEST_DATABASE_URL to a PostgreSQL connection string, then run:
    python -m unittest discover -s server -p test_sync.py -v
"""
import os
import asyncio
import gzip
import json
import unittest
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from urllib.parse import urlsplit, urlencode

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
import app as backend


class AsgiClient:
    """Exercise the real HTTP handlers without adding dependencies to production."""
    def request(self, method, path, headers=None, json=None):
        body = globals()["json"].dumps(json or {}).encode()
        parsed = urlsplit(path)
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
            "scheme": "http", "path": parsed.path, "raw_path": parsed.path.encode(), "query_string": parsed.query.encode(), "root_path": "",
            "headers": [(b"content-type", b"application/json")] + [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()],
            "server": ("test", 80), "client": ("127.0.0.1", 1234)}
        messages = []
        async def run():
            received = False
            async def receive():
                nonlocal received
                if received:
                    await asyncio.Event().wait()
                received = True
                return {"type": "http.request", "body": body, "more_body": False}
            async def send(message):
                messages.append(message)
            await backend.app(scope, receive, send)
        asyncio.run(run())
        status = next(message["status"] for message in messages if message["type"] == "http.response.start")
        text = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body").decode()
        return type("Response", (), {"status_code": status, "text": text, "json": lambda self: globals()["json"].loads(text)})()

    def post(self, path, **kwargs): return self.request("POST", path, **kwargs)
    def get(self, path, **kwargs): return self.request("GET", path, **kwargs)
    def patch(self, path, **kwargs): return self.request("PATCH", path, **kwargs)
    def close(self): pass


class ReadSpy:
    """In-memory query spy: unit tests never open a PostgreSQL connection."""
    def __init__(self):
        self.queries = []
        self.revisions = {domain: "1" for domain in backend.SYNC_DOMAINS}
        self.metadata = {}
        self.descriptions = {}
        self.rows = []

    def __enter__(self): return self
    def __exit__(self, *_): pass
    def cursor(self): return self
    def execute(self, query, params=None):
        self.queries.append((query, params))
        if query == "SELECT domain, revision FROM sync_revisions":
            self.rows = [{"domain": key, "revision": value} for key, value in self.revisions.items()]
        elif query == "SELECT domain, revision FROM sync_revisions WHERE domain = ANY(%s)":
            allowed = set(params[0]) if params else set()
            self.rows = [{"domain": key, "revision": value} for key, value in self.revisions.items() if key in allowed]
        elif query == "SELECT meta FROM media_meta WHERE cache_key = %s":
            self.rows = [{"meta": self.metadata[params[0]]}] if params[0] in self.metadata else []
        elif query.startswith("SELECT description FROM movie_descriptions"):
            self.rows = [{"description": self.descriptions[params[0]]}] if params[0] in self.descriptions else []
        elif "INSERT INTO movie_descriptions" in query:
            self.descriptions[params[0]] = params[1].obj
        elif "INSERT INTO sync_receipts" in query:
            self.rows = [{"mutation_id": params[0]}]
        elif "INSERT INTO drive_activity_receipts" in query:
            self.rows = [{"event_id": params[0]}]
        else:
            self.rows = []
        return self

    def executemany(self, query, params_seq=None):
        self.queries.append((query, list(params_seq or [])))
        self.rows = []
        return self

    def fetchall(self): return self.rows
    def fetchone(self): return self.rows[0] if self.rows else None


class ConditionalReadTests(unittest.TestCase):
    def setUp(self):
        self.db = ReadSpy()
        @contextmanager
        def connection():
            yield self.db
        for name, value in (("pool", object()), ("db_connection", connection), ("cache_connection", connection), ("SYNC_TOKEN", "test-token")):
            patcher = patch.object(backend, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = AsgiClient()
        self.headers = {"Authorization": "Bearer test-token"}

    def request(self, revisions, operations=None, **extra):
        return self.client.post("/api/sync/exchange", headers=self.headers,
                                json={"operations": operations or [], "revisions": revisions, **extra})

    def test_playback_diagnostics_require_auth_and_validate_events(self):
        endpoint = "/api/diagnostics/playback"
        self.assertEqual(self.client.get(endpoint).status_code, 401)
        self.assertEqual(self.client.post(endpoint, json=[]).status_code, 401)
        self.assertEqual(self.client.post(endpoint, headers=self.headers, json=[{}]).status_code, 422)
        self.assertEqual(self.db.queries, [])

    def test_drive_activity_requires_auth_and_validates_payload(self):
        self.assertEqual(self.client.post("/api/drive-activity/sync", json={"events": []}).status_code, 401)
        bad = {"events": [{"id": "not-a-uuid", "buckets": [{"minute": 60000, "read": -1, "upload": 0}]}]}
        self.assertEqual(self.client.post("/api/drive-activity/sync", headers=self.headers, json=bad).status_code, 422)
        self.assertEqual(self.db.queries, [])

        event_id = str(uuid.uuid4())
        minute_ms = (int(datetime.now(timezone.utc).timestamp() * 1000) // 60_000) * 60_000
        response = self.client.post(
            "/api/drive-activity/sync",
            headers=self.headers,
            json={"events": [{"id": event_id, "buckets": [{"minute": minute_ms, "read": 1024, "upload": 2048}]}]},
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["acknowledged"], [event_id])
        self.assertTrue(any("INSERT INTO drive_activity " in query for query, _ in self.db.queries))

    def test_media_classification_is_validated_without_raising(self):
        clean = backend._clean_media
        self.assertEqual(clean({"kind": "movie", "show": "x"}), {"kind": "movie"})
        self.assertEqual(clean({"kind": "episode", "show": " A\x00B ", "season": "2", "episode": 3, "episodeEnd": 2, "extra": 1}),
                         {"kind": "episode", "show": "A B", "season": 2, "episode": 3})
        self.assertEqual(clean({"kind": "episode", "show": "A", "season": 1, "episode": 3, "episodeEnd": 4,
                                "episodeTitle": "T", "showYear": "2005"}),
                         {"kind": "episode", "show": "A", "season": 1, "episode": 3, "episodeEnd": 4, "episodeTitle": "T", "showYear": "2005"})
        for bad in (None, [], "episode", {"kind": "show"}, {"kind": "episode", "show": "", "season": 1, "episode": 1},
                    {"kind": "episode", "show": "S", "season": True, "episode": 1},
                    {"kind": "episode", "show": "S", "season": -1, "episode": 1},
                    {"kind": "episode", "show": "S", "season": 1.5, "episode": 1}):
            self.assertIsNone(clean(bad), bad)
        self.assertEqual(backend._row_to_override({"media": {"kind": "movie"}}), {"media": {"kind": "movie"}})
        self.assertIsNone(backend._row_to_override({"media": {"kind": "bogus"}}))

    def test_exchange_advertises_override_media_and_drops_invalid_values(self):
        good = {"id": str(uuid.uuid4()), "endpoint": "/api/overrides",
                "payload": {"path": "Show.S01E01.mkv", "media": {"kind": "episode", "show": "Show", "season": 1, "episode": 1}}}
        bad = {"id": str(uuid.uuid4()), "endpoint": "/api/overrides",
               "payload": {"path": "Movie.mkv", "media": {"kind": "episode", "show": "", "season": "x"}}}
        response = self.request(self.db.revisions.copy(), [good, bad])
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertIn("override-media", body["features"])
        self.assertEqual(body["acknowledged"], [good["id"], bad["id"]])
        inserts = [params for query, params in self.db.queries if "INSERT INTO overrides" in query]
        self.assertEqual(len(inserts), 1)
        self.assertEqual(inserts[0][0], "Show.S01E01.mkv")
        self.assertEqual(inserts[0][6].obj, {"kind": "episode", "show": "Show", "season": 1, "episode": 1})
        # The invalid classification is dropped; with no other fields the empty override row is deleted.
        self.assertTrue(any("DELETE FROM overrides" in query and params == ("Movie.mkv",) for query, params in self.db.queries))

    def test_show_poster_keys_sync_like_movie_keys(self):
        # Show art is cached under "tv:<show>" keys (no "|" when the show has no year).
        ops = [{"id": str(uuid.uuid4()), "endpoint": "/api/posters",
                "payload": {"posterKey": key, "entry": {"posterUrl": None, "ts": 1765400000}}}
               for key in ("tv:breaking bad", "tv:doctor who|2005")]
        response = self.request(self.db.revisions.copy(), ops)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["acknowledged"], [op["id"] for op in ops])

    def test_idle_exchange_reads_only_revision_rows(self):
        response = self.request(self.db.revisions.copy())
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["state"], {})
        self.assertTrue(response.json()["partial"])
        self.assertEqual(
            self.db.queries,
            [("SELECT domain, revision FROM sync_revisions WHERE domain = ANY(%s)", (list(backend.SYNC_DOMAINS),))],
        )

    def test_home_shelves_keep_spotlight_and_convert_its_old_name(self):
        rest = ["because", "tonight", "recent", "rated", "rewatch", "forgotten", "random"]
        for name in ("spotlight", "premium"):
            self.assertEqual(backend._clean_home_shelves({"order": [name, *rest], "hidden": [name, "nope", 3]}),
                             {"order": ["spotlight", *rest], "hidden": ["spotlight"]})

    def test_transfer_limit_preferences_sync_and_seed(self):
        for endpoint in ("/api/preferences", "/api/preferences/seed"):
            for value in (1, 2, 3, 4):
                op = {"id": str(uuid.uuid4()), "endpoint": endpoint,
                      "payload": {"maxConcurrentTransfers": value}}
                response = self.request(self.db.revisions.copy(), [op])
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["acknowledged"], [op["id"]])
            for value in (0, 5, True, "2", 2.5, None):
                op = {"id": str(uuid.uuid4()), "endpoint": endpoint,
                      "payload": {"maxConcurrentTransfers": value}}
                self.assertEqual(self.request(self.db.revisions.copy(), [op]).status_code, 400)

    def test_playback_write_reads_no_catalogue_tables(self):
        known = self.db.revisions.copy()
        def progress(_payload):
            self.db.revisions.update(progress="2", history="2")
        op = {"id": str(uuid.uuid4()), "endpoint": "/api/progress", "payload": {"path": "Movie.mkv"}}
        with patch.object(backend, "_sync_progress", progress):
            response = self.request(known, [op])
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(set(response.json()["state"]), {"progress", "history"})
        self.assertEqual(response.json()["acknowledged"], [op["id"]])
        queries = "\n".join(query for query, _ in self.db.queries)
        for table in ("library_files", "media_meta", "posters", "overrides", "kv_state"):
            self.assertNotIn("FROM " + table, queries)

    def test_initial_exchange_returns_all_domains(self):
        legacy = self.request({}).json()
        self.assertTrue(legacy["partial"])
        self.assertEqual(set(legacy["state"]), set(backend.BASE_SYNC_DOMAINS))
        self.assertEqual(set(legacy["revisions"]), set(backend.BASE_SYNC_DOMAINS))

        body = self.request({}, includePlaybackSettings=True).json()
        self.assertTrue(body["partial"])
        self.assertEqual(set(body["state"]), set(backend.SYNC_DOMAINS))
        self.assertEqual(body["revisions"], self.db.revisions)
        self.assertIn("playback-settings", body["features"])

    def test_playback_settings_sync_validation_and_migration(self):
        self.assertEqual(backend._clean_track_choice({"off": True, "id": 9}), {"off": True})
        self.assertEqual(
            backend._clean_track_choice({"id": 2, "lang": "eng", "codec": "eac3", "ordinal": 1, "extra": "drop"}),
            {"id": 2, "lang": "eng", "codec": "eac3", "ordinal": 1},
        )
        self.assertIsNone(backend._clean_track_choice({"lang": "eng"}))
        self.assertIsNone(backend._clean_track_choice({"id": True}))
        self.assertEqual(
            backend._clean_subtitle_appearance({"scale": 1.25, "yellow": True, "background": False}),
            {"scale": 1.25, "yellow": True, "background": False},
        )
        for bad in ({"scale": 0.2, "yellow": False, "background": False}, {"scale": 1, "yellow": "yes", "background": False}):
            self.assertIsNone(backend._clean_subtitle_appearance(bad))

        now_iso = datetime.now(timezone.utc).isoformat()
        good_ops = [
            {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/tracks",
             "payload": {"path": "Movie.mkv", "audio": {"id": 2, "lang": "jpn", "codec": "aac", "ordinal": 0}, "updatedAt": now_iso}},
            {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/subtitle-appearance",
             "payload": {"scale": 1.5, "yellow": True, "background": True}},
            {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/migrate",
             "payload": {
                 "tracks": {
                     "@local/Local.mkv": {"audio": {"id": 1, "lang": "eng"}},
                     "Shared.mkv": {"subtitle": {"off": True}},
                 },
                 "subtitleAppearance": {"scale": 1.0, "yellow": False, "background": False},
             }},
        ]
        response = self.request(self.db.revisions.copy(), good_ops, includePlaybackSettings=True)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["acknowledged"], [op["id"] for op in good_ops])
        pb_inserts = [params for query, params in self.db.queries if "INSERT INTO movie_playback_settings" in query]
        self.assertEqual([p[0] for p in pb_inserts], ["Movie.mkv", "Shared.mkv"])

        # Reject @local/ path, missing audio/subtitle, or invalid subtitle appearance
        for bad_op in (
            {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/tracks",
             "payload": {"path": "@local/Local.mkv", "audio": {"id": 1}, "updatedAt": now_iso}},
            {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/tracks",
             "payload": {"path": "Movie.mkv", "updatedAt": now_iso}},
            {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/subtitle-appearance",
             "payload": {"scale": 5.0, "yellow": False, "background": False}},
        ):
            self.assertEqual(self.request(self.db.revisions.copy(), [bad_op], includePlaybackSettings=True).status_code, 400)

    def test_track_names_validate_and_keep_the_newest(self):
        name = {"path": "Movie.mkv", "key": "a" * 32, "type": "sub", "track": {"id": 3, "codec": "subrip"},
                "name": " Commentary\n", "updatedAt": "2026-12-25T12:00:00.123Z"}
        def send(**changes):
            op = {"id": str(uuid.uuid4()), "endpoint": "/api/playback-settings/track-names", "payload": {**name, **changes}}
            return self.request(self.db.revisions.copy(), [op], includePlaybackSettings=True)
        response = send()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn("track-names", response.json()["features"])
        self.assertEqual(send(name="").status_code, 200)
        inserts = [(query, params) for query, params in self.db.queries if "INSERT INTO movie_track_names" in query]
        self.assertEqual([params[4] for _, params in inserts], ["Commentary", ""])
        self.assertEqual(inserts[0][1][5].microsecond, 123000)
        self.assertIn("WHERE movie_track_names.event_at <= EXCLUDED.event_at", inserts[0][0])
        for bad in ({"path": "@local/Movie.mkv"}, {"key": "../x"}, {"type": "video"}, {"track": {"off": True}},
                    {"track": None}, {"name": None}):
            with self.subTest(bad=bad):
                self.assertEqual(send(**bad).status_code, 400)

    def test_exchange_requires_revisions(self):
        response = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": []})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.db.queries, [])

    def test_invalid_revisions_are_rejected_before_database_access(self):
        for revisions in (None, [], {"library": 1}, {"unknown": "1"}, {"meta": "-1"}):
            with self.subTest(revisions=revisions):
                self.assertEqual(self.request(revisions).status_code, 400)
        self.assertEqual(self.db.queries, [])

    def test_metadata_lookup_is_authenticated_and_uses_only_exact_version(self):
        key = "Movie.mkv|123|2026-11-29T00:00:00Z"
        self.db.metadata[key] = {"hdr": "HDR10"}
        url = "/api/meta/lookup?" + urlencode({"cacheKey": key})
        self.assertEqual(self.client.get(url).status_code, 401)
        self.assertEqual(self.db.queries, [])
        response = self.client.get(url, headers=self.headers)
        self.assertEqual(response.json(), {"meta": {"hdr": "HDR10"}})
        self.assertEqual(self.db.queries, [("SELECT meta FROM media_meta WHERE cache_key = %s", (key,))])
        response = self.client.get("/api/meta/lookup?" + urlencode({"cacheKey": key + "changed"}), headers=self.headers)
        self.assertEqual(response.json(), {"meta": None})
        self.assertEqual(self.client.get("/api/meta/lookup?cacheKey=@local/movie|1|date", headers=self.headers).status_code, 400)

    def test_description_cache_is_authenticated_and_stores_only_valid_tmdb_backdrops(self):
        backdrop = lambda name: f"https://image.tmdb.org/t/p/w1280/{name}.jpg"
        description = {"source": "TMDB", "originalTitle": " Le titre original ", "overview": "A film.", "year": "2005", "runtime": 8400,
                       "genres": ["Sci-Fi"], "cast": ["Actor"], "backdropUrls": [backdrop("a"), backdrop("b")],
                       "imdbId": "tt15398776", "details": {"directors": ["Director"], "extra": "dropped"},
                       "extra": "dropped"}
        lookup = "/api/descriptions/lookup?" + urlencode({"key": '["Movie","2005",""]'})
        self.assertEqual(self.client.post("/api/descriptions", json={"key": "k", "description": description}).status_code, 401)
        self.assertEqual(self.client.get(lookup).status_code, 401)
        self.assertEqual(self.client.get(lookup, headers=self.headers).json(), {"description": None})
        post = lambda body: self.client.post("/api/descriptions", headers=self.headers, json=body)
        self.assertEqual(post({"key": '["Movie","2005",""]', "description": description}).status_code, 200)
        stored = self.client.get(lookup, headers=self.headers).json()["description"]
        self.assertEqual(stored["backdropUrls"], [backdrop("a"), backdrop("b")])
        self.assertEqual(stored["backdropUrl"], backdrop("a"))
        self.assertEqual(stored["imdbId"], "tt15398776")
        self.assertEqual(stored["originalTitle"], "Le titre original")
        self.assertEqual(stored["details"], {"directors": ["Director"]})
        self.assertNotIn("extra", stored)
        self.assertNotIn("cardBackdropUrl", stored)
        card_art = {"cardBackdropUrl": "https://image.tmdb.org/t/p/w780/card.jpg",
                    "logoUrl": "https://image.tmdb.org/t/p/w500/logo.png"}
        self.assertEqual(post({"key": '["Movie","2005",""]', "description": {**description, **card_art}}).status_code, 200)
        stored = self.client.get(lookup, headers=self.headers).json()["description"]
        self.assertEqual({key: stored[key] for key in card_art}, card_art)
        no_art = {"cardBackdropUrl": "", "logoUrl": ""}
        self.assertEqual(post({"key": '["Movie","2005",""]', "description": {**description, **no_art}}).status_code, 200)
        stored = self.client.get(lookup, headers=self.headers).json()["description"]
        self.assertEqual({key: stored[key] for key in no_art}, no_art)
        for bad in (
            {**description, "cardBackdropUrl": "https://image.tmdb.org/t/p/w1280/card.jpg"},
            {**description, "cardBackdropUrl": "https://example.com/t/p/w780/card.jpg"},
            {**description, "logoUrl": "https://image.tmdb.org/t/p/w500/logo.jpg"},
            {**description, "logoUrl": "http://image.tmdb.org/t/p/w500/logo.png"},
            {**description, "logoUrl": None},
            {**description, "backdropUrls": [backdrop(str(i)) for i in range(6)]},
            {**description, "backdropUrls": ["https://example.com/a.jpg"]},
            {**description, "source": "IMDb"},
            {**description, "runtime": "long"},
            "not a description",
        ):
            self.assertEqual(post({"key": "k", "description": bad}).status_code, 400)
        self.assertEqual(post({"key": "", "description": description}).status_code, 400)

    def test_schema_installs_row_revisions_for_mutations_and_statement_revisions_for_truncate(self):
        backend._init_db()
        queries = [query for query, _ in self.db.queries]
        for table, domain in backend.REVISION_TABLES.items():
            self.assertIn(f"CREATE TRIGGER lumex_revision AFTER INSERT OR UPDATE OR DELETE ON {table} "
                          f"FOR EACH ROW EXECUTE FUNCTION lumex_bump_revision('{domain}')", queries)
            self.assertIn(f"CREATE TRIGGER lumex_revision_truncate AFTER TRUNCATE ON {table} "
                          f"FOR EACH STATEMENT EXECUTE FUNCTION lumex_bump_revision('{domain}')", queries)

    def test_unchanged_library_upsert_has_sql_guard(self):
        backend.upsert_library_file({"Path": "Movie.mkv", "Size": 123, "ModTime": "date"})
        query, params = self.db.queries[-1]
        self.assertIn("WHERE library_files.name IS DISTINCT FROM EXCLUDED.name", query)
        self.assertIn("library_files.mod_time IS DISTINCT FROM EXCLUDED.mod_time", query)
        self.assertEqual(params[:4], ("Movie.mkv", "Movie.mkv", 123, "date"))

    def test_transfers_require_auth_and_validate_payload(self):
        self.assertEqual(self.client.get("/api/transfers").status_code, 401)
        self.assertEqual(self.client.post("/api/transfers/heartbeat", json={}).status_code, 401)
        bad_device = self.client.get("/api/transfers?excludeDevice=bad/id", headers=self.headers)
        self.assertEqual(bad_device.status_code, 400)
        bad_payload = self.client.post("/api/transfers/heartbeat", headers=self.headers,
                                       json={"deviceId": "dev-1", "jobs": [{"id": "j1", "status": "bogus"}]})
        self.assertEqual(bad_payload.status_code, 422)
        ok = self.client.post("/api/transfers/heartbeat", headers=self.headers, json={
            "deviceId": "dev-1",
            "deviceName": "Mac Studio",
            "jobs": [{
                "id": "job1",
                "kind": "copyurl",
                "filename": "Dune.mkv",
                "status": "running",
                "url": "https://secret.example/token=abc",
                "cookie": "secret=1",
                "localPath": "/Users/secret/file.mkv",
                "stats": {"bytes": 500, "totalBytes": 1000, "percentage": 50.0, "speed": 100.0},
            }],
        })
        self.assertEqual(ok.status_code, 200, ok.text)
        upsert = next((params for query, params in self.db.queries if "INSERT INTO active_transfers" in query), None)
        self.assertIsNotNone(upsert)
        serialized = upsert[3].obj
        self.assertNotIn("url", serialized)
        self.assertNotIn("cookie", serialized)
        self.assertNotIn("localPath", serialized)
        self.assertEqual(serialized["filename"], "Dune.mkv")
        self.assertEqual(upsert[4], backend.ACTIVE_TRANSFER_TTL_SEC)

    def test_remote_control_needs_auth_and_known_actions(self):
        self.assertEqual(self.client.get("/api/remote-control/hosts?excludeDevice=mac").status_code, 401)
        for name in ("report", "remove", "command"):
            self.assertEqual(self.client.post("/api/remote-control/" + name, json={}).status_code, 401)
        for action in ({"type": "quit"}, {"type": "switch", "name": "gateway", "on": True},
                       {"type": "stop-stream", "playbackId": "../x"}, {"type": "switch", "name": "tv", "on": True, "path": "/"},
                       {"type": "answer-tv", "ip": "8.8.8.8", "decision": "block"}, {"type": "answer-tv", "ip": "10.0.0.2", "decision": "remove"},
                       {"type": "set-limit", "maxBitrateMbps": 7, "maxResolution": 0}, {"type": "set-limit", "maxBitrateMbps": 20, "maxResolution": 480},
                       {"type": "set-limit", "maxBitrateMbps": 20, "maxResolution": 0, "path": "/"},
                       {"type": "set-access-mode", "mode": "lan"}, {"type": "set-access-mode", "mode": "public", "path": "/"},
                       {"type": "wake", "macs": []}, {"type": "wake", "macs": ["192.168.1.9"]}):
            response = self.client.post("/api/remote-control/command", headers=self.headers, json={"deviceId": "pc", "action": action})
            self.assertEqual(response.status_code, 422, response.text)

    def test_remote_control_report_details_are_optional_and_checked(self):
        from pydantic import ValidationError
        from remote_control import HostState
        old = {"switches": {"browser": {"on": False, "busy": False}}, "streams": [], "bitsPerSecond": 0.0, "results": []}
        self.assertEqual(HostState(**old).model_dump(mode="json", exclude_none=True), old)
        details = {"pairingCode": "123456", "pending": [{"ip": "192.168.1.9", "name": "Samsung TV"}],
                   "limit": {"maxBitrateMbps": 0, "maxResolution": 1080}, "publicUrl": "https://lumex.example/",
                   "health": {"driveBitsPerSecond": 5.0, "conversions": 1, "maxConversions": 1}, "macs": ["3c:22:fb:01:0a:ff"],
                   "home": {"on": True, "busy": False}, "away": {"on": False, "busy": False}, "awayKind": "tailscale"}
        self.assertEqual(HostState(**old, **details).model_dump(mode="json", exclude_none=True), {**old, **details})
        for bad in ({"pairingCode": "<b>"}, {"pending": [{"ip": "10.0.0.256", "name": "TV"}]}, {"pending": details["pending"] * 21},
                    {"limit": {"maxBitrateMbps": 201, "maxResolution": 0}}, {"publicUrl": "http://lumex.example/"}, {"macs": ["3C-22"]}):
            with self.assertRaises(ValidationError, msg=bad):
                HostState(**old, **bad)


@unittest.skipUnless(os.environ.get("LUMEX_TEST_DATABASE_URL"), "LUMEX_TEST_DATABASE_URL is required")
class SyncTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.url = os.environ["LUMEX_TEST_DATABASE_URL"]
        cls.schema = "lumex_test_" + uuid.uuid4().hex
        with psycopg.connect(cls.url, connect_timeout=10) as conn:
            conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(cls.schema)))
        cls.addClassCleanup(cls.drop_schema)
        backend.pool = ConnectionPool(cls.url, min_size=1, max_size=3,
            kwargs={"row_factory": dict_row, "options": f"-c search_path={cls.schema}", "connect_timeout": 10})
        backend.SYNC_TOKEN = "integration-test-token"
        backend._init_db()
        cls.client = AsgiClient()  # Lifespan omitted: use only the isolated pool above.
        cls.headers = {"Authorization": "Bearer integration-test-token"}

    @classmethod
    def tearDownClass(cls):
        cls.client.close()
        backend.pool.close()

    @classmethod
    def drop_schema(cls):
        # Only this randomly named test schema can be dropped.
        assert cls.schema.startswith("lumex_test_") and len(cls.schema) == len("lumex_test_") + 32
        with psycopg.connect(cls.url, connect_timeout=10) as conn:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(cls.schema)))

    def setUp(self):
        with backend.db_connection() as conn:
            conn.execute("TRUNCATE shared_cache, library_files, overrides, media_meta, posters, movie_progress, watch_history, kv_state, sync_receipts, movie_folder_members, movie_folders, playback_diagnostics, watchlist_items, discover_feedback, movie_track_names, removed_media")

    def op(self, endpoint, payload):
        return {"id": str(uuid.uuid4()), "endpoint": endpoint, "payload": payload}

    def test_new_provider_id_invalidates_identical_library_metadata(self):
        item = {"Path": "fixture.mkv", "Size": 100, "ModTime": "2026-12-01", "ID": "first"}
        for identifier in ("first", "replacement"):
            item["ID"] = identifier
            state = self.exchange(self.op("/api/library/upsert", item))["state"]
            self.assertEqual(state["library"]["files"][0]["ID"], identifier)

    def test_shared_cache_reservations_replacement_and_pruning(self):
        cache = backend.shared_cache
        payload = {"slot": "a" * 64, "version": "b" * 64, "kind": "resume", "bytes": 100}
        def post(path, body=payload):
            response = self.client.post("/api/cache/" + path, headers=self.headers, json=body)
            self.assertIn(response.status_code, (200, 204), response.text)
            return response.json() if response.text else None

        self.assertEqual(self.client.post("/api/cache/reserve", json=payload).status_code, 401)
        with patch.object(cache, "storage") as storage, patch.object(cache, "LIMIT", 200):
            storage.return_value.generate_presigned_url.return_value = "https://fixture"
            first = post("reserve")
            self.assertEqual(storage.return_value.generate_presigned_url.call_args.kwargs["Params"]["ContentLength"], 100)
            self.assertEqual(post("lookup"), {})
            post("complete/" + first["id"])
            self.assertEqual(post("lookup")["bytes"], 100)
            payload["version"] = "c" * 64
            self.assertEqual(post("lookup"), {})
            second = post("reserve")
            self.assertEqual(post("reserve"), {})  # Signed PUTs still outstanding count too.
            post("complete/" + second["id"])
            self.assertEqual(post("lookup", {**payload, "version": "b" * 64}), {})
            with backend.cache_connection() as conn:
                conn.execute("UPDATE shared_cache SET created = now() - interval '1 hour'")
                cache.prune(conn)
                self.assertEqual(conn.execute("SELECT COUNT(*) AS n FROM shared_cache").fetchone()["n"], 1)
            storage.return_value.delete_object.assert_called_once_with(Bucket=cache.BUCKET, Key=cache.key(first["id"]))
            payload["slot"] = "e" * 64
            post("reserve")
            with backend.cache_connection() as conn:
                conn.execute("UPDATE shared_cache SET created = now() - interval '1 hour', expires = now() - interval '1 second' WHERE NOT ready")
                cache.prune(conn)
            self.assertEqual(storage.return_value.delete_object.call_count, 2)
            payload["bytes"] = 150
            self.assertIn("id", post("reserve"))  # Evict oldest completed object for capacity.
            self.assertEqual(storage.return_value.delete_object.call_count, 3)
            self.assertEqual(post("usage", {}), {"bytes": 150, "limit": 200})  # Only the new reservation remains.

    def cache_row(self, conn, kind, touched_hours, expires="now() + interval '1 day'", created="now() - interval '1 hour'"):
        # Durations are code-owned literals in these tests, never request input.
        object_id = uuid.uuid4()
        conn.execute(f"""INSERT INTO shared_cache(object_id, slot, version, kind, bytes, created, touched, expires, ready)
            VALUES (%s, %s, %s, %s, 100, {created}, now() - %s * interval '1 hour', {expires}, true)""",
                     (object_id, uuid.uuid4().hex * 2, "b" * 64, kind, touched_hours))
        return object_id

    def test_shared_cache_evicts_expired_then_resume_then_start_then_small_kinds(self):
        cache = backend.shared_cache
        with patch.object(cache, "storage") as storage, patch.object(cache, "LIMIT", 600):
            deleted = lambda: [c.kwargs["Key"] for c in storage.return_value.delete_object.call_args_list]
            with backend.cache_connection() as conn:
                # Oldest use first: kind, not age, decides which goes for space.
                index = self.cache_row(conn, "index", 6)
                subtitle = self.cache_row(conn, "subtitle", 5)
                tmdb = self.cache_row(conn, "tmdb", 4)
                start = self.cache_row(conn, "start", 3)
                older_resume = self.cache_row(conn, "resume", 2)
                resume = self.cache_row(conn, "resume", 1)
                expired_index = self.cache_row(conn, "index", 0, expires="now() - interval '1 second'")
                self.assertTrue(cache.prune(conn))
                self.assertEqual(deleted(), [cache.key(expired_index)])  # An expired row goes before any live one, even one used later.
                self.assertTrue(cache.prune(conn, 200))
                self.assertEqual(deleted()[1:], [cache.key(older_resume), cache.key(resume)])
                self.assertTrue(cache.prune(conn, 300))
                self.assertEqual(deleted()[3:], [cache.key(start)])
                self.assertTrue(cache.prune(conn, 600))
                self.assertEqual(deleted()[4:], [cache.key(index), cache.key(subtitle), cache.key(tmdb)])
                self.assertFalse(cache.prune(conn, 601))

    def test_rows_older_than_a_year_are_deleted_but_never_resume_points(self):
        def rows(query):
            with backend.db_connection() as conn:
                return sorted(next(iter(r.values())) for r in conn.execute(query))

        def run(statement, params=()):
            with backend.db_connection() as conn:
                conn.execute(statement, params)

        for age in ("13 months", "13 months", "13 months", "11 months"):
            run("INSERT INTO sync_receipts VALUES (gen_random_uuid(), NOW() - %s::interval)", (age,))
        # 150 recent plays and 100 old ones: the 200 newest stay, because the apps show them.
        run("INSERT INTO watch_history (path, title, played_at) SELECT 'a.mkv', 'new', NOW() - n * interval '1 minute' FROM generate_series(1, 150) n")
        run("INSERT INTO watch_history (path, title, played_at) SELECT 'a.mkv', 'old', NOW() - interval '2 years' - n * interval '1 minute' FROM generate_series(1, 100) n")
        run("INSERT INTO library_files (path, name, size, mod_time) VALUES ('a.mkv', 'a.mkv', 5, 't2'), ('back.mkv', 'back.mkv', 1, 't1')")
        run("INSERT INTO movie_progress (path, position_sec, updated_at, event_at) VALUES ('gone.mkv', 42, NOW() - interval '3 years', NOW() - interval '3 years')")
        for key, age in (("a.mkv|4|t1", "2 years"), ("a.mkv|5|t2", "2 years"), ("a.mkv|6|t3", "1 month"),
                         ("back.mkv|1|t1", "2 years"), ("gone.mkv|1|t1", "2 years")):
            run("INSERT INTO media_meta VALUES (%s, %s, '{}', NOW() - %s::interval)", (key, key.split("|")[0], age))

        with patch.object(backend, "CLEANUP_BATCH", 2):
            backend.delete_old_rows()
        self.assertEqual(len(rows("SELECT mutation_id FROM sync_receipts")), 1)
        self.assertEqual(rows("SELECT title FROM watch_history"), ["new"] * 150 + ["old"] * 50)
        self.assertEqual(rows("SELECT cache_key FROM media_meta"),
                         ["a.mkv|5|t2", "a.mkv|6|t3", "back.mkv|1|t1", "gone.mkv|1|t1"],
                         "only the replaced file: the year starts when the movie is seen missing")
        self.assertEqual(rows("SELECT path FROM removed_media"), ["gone.mkv"])

        # A movie that comes back in time keeps its details; one gone for a year does not.
        run("INSERT INTO media_meta VALUES ('late.mkv|1|t1', 'late.mkv', '{}', NOW() - interval '2 years')")
        run("INSERT INTO removed_media VALUES ('back.mkv', NOW() - interval '2 years'), ('late.mkv', NOW() - interval '11 months')")
        run("UPDATE removed_media SET since = NOW() - interval '13 months' WHERE path = 'gone.mkv'")
        backend.delete_old_rows()
        self.assertEqual(rows("SELECT cache_key FROM media_meta"), ["a.mkv|5|t2", "a.mkv|6|t3", "back.mkv|1|t1", "late.mkv|1|t1"])
        self.assertEqual(rows("SELECT position_sec FROM movie_progress"), [42])

        before = rows("SELECT revision FROM sync_revisions")
        backend.delete_old_rows()
        self.assertEqual(rows("SELECT revision FROM sync_revisions"), before, "an idle cleanup makes no device refetch")

    def test_shared_cache_reservation_leaves_expired_rows_to_the_batched_sweep(self):
        cache = backend.shared_cache
        with patch.object(cache, "storage") as storage, patch.object(cache, "LIMIT", 1000), patch.object(cache, "SWEEP_BATCH", 2):
            count = lambda: storage.return_value.delete_object.call_count
            with backend.cache_connection() as conn:
                for _ in range(5):
                    self.cache_row(conn, "start", 1, expires="now() - interval '1 second'")
                live = self.cache_row(conn, "resume", 9)
                self.assertTrue(cache.prune(conn, 100))
                self.assertEqual(count(), 0, "room already")
                self.assertTrue(cache.prune(conn, 600))
                self.assertEqual(count(), 2, "only what the upload needs")
            cache.sweep(backend.cache_connection)
            self.assertEqual(count(), 5)
            with backend.cache_connection() as conn:
                self.assertEqual([r["object_id"] for r in conn.execute("SELECT object_id FROM shared_cache")], [live])

    def test_shared_cache_existence_check_does_not_count_as_use(self):
        cache = backend.shared_cache
        with patch.object(cache, "storage") as storage, backend.cache_connection() as conn:
            storage.return_value.generate_presigned_url.return_value = "https://fixture"
            object_id = self.cache_row(conn, "start", 5)
            row = conn.execute("SELECT slot, version, touched FROM shared_cache").fetchone()
            conn.commit()
            touched = lambda: conn.execute("SELECT touched FROM shared_cache WHERE object_id = %s", (object_id,)).fetchone()["touched"]
            for body, moved in (({"touch": False}, False), ({}, True)):
                response = self.client.post("/api/cache/lookup", headers=self.headers,
                                            json={"slot": row["slot"], "version": row["version"], **body})
                self.assertEqual(response.json()["bytes"], 100)
                self.assertEqual(touched() > row["touched"], moved)
                conn.commit()

    def test_unchanged_storage_usage_does_not_resend_the_library(self):
        def revision():
            with backend.cache_connection() as conn:
                return conn.execute("SELECT revision FROM sync_revisions WHERE domain = 'library'").fetchone()["revision"]
        self.exchange(self.op("/api/library/space", {"space": {"used": 1}}))
        first = revision()
        self.exchange(self.op("/api/library/space", {"space": {"used": 1}}))
        self.assertEqual(revision(), first)
        self.exchange(self.op("/api/library/space", {"space": {"used": 2}}))
        self.assertGreater(revision(), first)

    def test_single_statement_reads_do_not_wait_for_the_exchange_lock(self):
        with backend.db_connection():
            with backend.cache_connection() as conn:
                conn.execute("SELECT 1")
            for path in ("/health", "/api/meta/lookup?cacheKey=a.mkv|1|date", "/api/descriptions/lookup?key=a"):
                self.assertEqual(self.client.get(path, headers=self.headers).status_code, 200, path)

    def test_large_replies_are_compressed_only_on_request(self):
        for index in range(20):
            self.exchange(self.op("/api/library/upsert", {"Path": f"Movie {index}.mkv", "Name": f"Movie {index}.mkv", "Size": 1,
                                                         "ModTime": "2026-01-01T00:00:00Z"}))
        messages = []
        body = json.dumps({"operations": [], "domains": ["library"], "revisions": {}}).encode()
        async def run(encoding):
            messages.clear()
            async def receive(): return {"type": "http.request", "body": body, "more_body": False}
            async def send(message): messages.append(message)
            await backend.app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http",
                "path": "/api/sync/exchange", "raw_path": b"/api/sync/exchange", "query_string": b"", "root_path": "",
                "headers": [(b"content-type", b"application/json"), *encoding, *((k.lower().encode(), v.encode()) for k, v in self.headers.items())],
                "server": ("test", 80), "client": ("127.0.0.1", 1)}, receive, send)
            headers = dict(messages[0]["headers"])
            return headers.get(b"content-encoding"), b"".join(m.get("body", b"") for m in messages[1:])
        encoding, packed = asyncio.run(run([(b"accept-encoding", b"gzip, deflate")]))
        self.assertEqual(encoding, b"gzip")
        plain_encoding, plain = asyncio.run(run([]))
        self.assertIsNone(plain_encoding)
        self.assertEqual(json.loads(gzip.decompress(packed))["state"], json.loads(plain)["state"])

    def test_shared_cache_resume_lasts_two_days_and_old_rows_are_shortened(self):
        cache = backend.shared_cache
        payload = {"slot": "a" * 64, "version": "b" * 64, "kind": "resume", "bytes": 100}
        with patch.object(cache, "storage") as storage:
            storage.return_value.generate_presigned_url.return_value = "https://fixture"
            reserved = self.client.post("/api/cache/reserve", headers=self.headers, json=payload).json()
            self.client.post("/api/cache/complete/" + reserved["id"], headers=self.headers)
            with backend.cache_connection() as conn:
                hours = conn.execute("""SELECT extract(epoch FROM expires - now()) / 3600 AS h
                    FROM shared_cache WHERE object_id = %s AND ready""", (reserved["id"],)).fetchone()["h"]
                self.assertTrue(47 < hours <= 48, hours)
                conn.execute("TRUNCATE shared_cache")
                # Stored by a server that kept resume windows for 7 days.
                stale = self.cache_row(conn, "resume", 1, created="now() - interval '3 days'",
                                       expires="now() + interval '4 days'")
                recent = self.cache_row(conn, "resume", 1, created="now() - interval '1 day'",
                                        expires="now() + interval '6 days'")
                start = self.cache_row(conn, "start", 1, created="now() - interval '1 day'",
                                       expires="now() + interval '29 days'")
            with backend.cache_connection() as conn:
                cache.prune(conn)
            with backend.cache_connection() as conn:
                before = {r["object_id"]: r for r in conn.execute(
                    "SELECT object_id, created, expires FROM shared_cache").fetchall()}
                cache.prune(conn)
                after = {r["object_id"]: r["expires"] for r in conn.execute(
                    "SELECT object_id, expires FROM shared_cache").fetchall()}
            storage.return_value.delete_object.assert_called_once_with(Bucket=cache.BUCKET, Key=cache.key(stale))
            self.assertEqual(set(before), {recent, start})
            self.assertEqual(before[recent]["expires"], before[recent]["created"] + timedelta(days=2))
            self.assertGreater(before[start]["expires"], before[start]["created"] + timedelta(days=29))
            self.assertEqual(after, {k: r["expires"] for k, r in before.items()})  # Idempotent.

    def test_playback_diagnostics_round_trip_and_retry(self):
        endpoint = "/api/diagnostics/playback"
        event = {"id": str(uuid.uuid4()), "occurredAt": "2026-12-01T00:00:00Z",
                 "path": "Fixture.mkv", "status": 404, "reason": "object-not-found",
                 "backend": "direct", "method": "GET", "range": "bytes=0-",
                 "device": "test-device", "version": "1.0.16"}
        for _ in range(2):
            self.assertEqual(self.client.post(endpoint, headers=self.headers, json=[event]).status_code, 204)
        response = self.client.get(endpoint, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        entries = [item for item in response.json()["events"] if item["id"] == event["id"]]
        self.assertEqual(len(entries), 1)
        self.assertTrue(entries[0].pop("receivedAt"))
        self.assertEqual(entries[0], event)

    def exchange(self, *ops, status=200):
        response = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": list(ops), "revisions": {}})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def seed(self):
        return self.exchange(self.op("/api/sync/migrate", {
            "library": {"remote": "movies-crypt:", "files": [{"Path": "Movie.mkv", "Size": 123}]},
            "overrides": {"Movie.mkv": {"title": "Original"}}, "meta": {}, "posters": {}, "preferences": {"layout": "grid"},
        }))

    def overrides_state(self):
        return self.exchange()["state"]["overrides"]

    def test_media_classification_round_trips_and_survives_field_patches(self):
        self.seed()
        episode = {"kind": "episode", "show": "Show", "season": 1, "episode": 2, "episodeTitle": "Two"}
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "media": episode}))
        self.assertEqual(self.overrides_state()["Movie.mkv"], {"title": "Original", "media": episode})
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "title": None, "archived": True}))
        self.assertEqual(self.overrides_state()["Movie.mkv"], {"archived": True, "media": episode})
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "archived": False}))
        self.assertEqual(self.overrides_state()["Movie.mkv"], {"media": episode}, "a media-only row is kept")
        self.exchange(self.op("/api/movies/rename", {"oldPath": "Movie.mkv", "newPath": "Show/Season 1/Two.mkv"}))
        self.assertEqual(self.overrides_state()["Show/Season 1/Two.mkv"], {"media": episode})
        self.exchange(self.op("/api/overrides", {"path": "Show/Season 1/Two.mkv", "media": None}))
        self.assertNotIn("Show/Season 1/Two.mkv", self.overrides_state())
        # Bootstrap carries a desktop's classifications into an empty cloud.
        with backend.db_connection() as conn:
            conn.execute("TRUNCATE overrides, kv_state")
        self.exchange(self.op("/api/sync/migrate", {"library": {"files": []}, "overrides": {"A.mkv": {"media": {"kind": "movie"}}}}))
        self.assertEqual(self.overrides_state()["A.mkv"], {"media": {"kind": "movie"}})

    def test_folders_sync_independent_memberships_and_safe_deletion(self):
        self.seed()
        first_id, second_id = str(uuid.uuid4()), str(uuid.uuid4())
        create = self.op("/api/folders/create", {"id": first_id, "name": "Weekend"})
        self.exchange(create, self.op("/api/folders/create", {"id": second_id, "name": "Favorites"}),
                      self.op("/api/folders/member", {"id": first_id, "path": "Movie.mkv", "included": True}),
                      self.op("/api/folders/member", {"id": second_id, "path": "Movie.mkv", "included": True}))
        # Another device adds a different movie without replacing the first device's edits.
        self.exchange(self.op("/api/library/upsert", {"Path": "Second.mkv", "Size": 456}),
                      self.op("/api/folders/member", {"id": first_id, "path": "Second.mkv", "included": True}))
        snapshot = self.exchange()["state"]
        self.assertEqual(snapshot["folders"][first_id]["paths"], ["Movie.mkv", "Second.mkv"])
        self.assertEqual(snapshot["folders"][second_id]["paths"], ["Movie.mkv"])
        self.exchange(self.op("/api/folders/rename", {"id": first_id, "name": "Watch next"}),
                      self.op("/api/folders/member", {"id": first_id, "path": "Movie.mkv", "included": False}))
        snapshot = self.exchange()["state"]
        self.assertEqual(snapshot["folders"][first_id], {"name": "Watch next", "paths": ["Second.mkv"]})
        # Deleting a grouping leaves the shared catalogue and other grouping untouched.
        snapshot = self.exchange(self.op("/api/folders/delete", {"id": first_id}))["state"]
        self.assertNotIn(first_id, snapshot["folders"])
        self.assertEqual(snapshot["folders"][second_id]["paths"], ["Movie.mkv"])
        self.assertEqual(len(snapshot["library"]["files"]), 2)
        # Delayed operations from an offline device cannot resurrect the removed folder.
        snapshot = self.exchange(create, self.op("/api/folders/create", {"id": first_id, "name": "Old copy"}),
            self.op("/api/folders/rename", {"id": first_id, "name": "Old name"}),
            self.op("/api/folders/member", {"id": first_id, "path": "Movie.mkv", "included": True}))["state"]
        self.assertNotIn(first_id, snapshot["folders"])

    def test_folder_memberships_follow_movie_rename_and_library_removal(self):
        self.seed()
        folder_id = str(uuid.uuid4())
        self.exchange(self.op("/api/folders/create", {"id": folder_id, "name": "Favorites"}),
                      self.op("/api/folders/member", {"id": folder_id, "path": "Movie.mkv", "included": True}))
        snapshot = self.exchange(self.op("/api/movies/rename", {"oldPath": "Movie.mkv", "newPath": "Renamed.mkv"}))["state"]
        self.assertEqual(snapshot["folders"][folder_id]["paths"], ["Renamed.mkv"])
        snapshot = self.exchange(self.op("/api/library/remove", {"path": "Renamed.mkv"}),
            self.op("/api/folders/member", {"id": folder_id, "path": "Renamed.mkv", "included": True}))["state"]
        self.assertEqual(snapshot["folders"][folder_id]["paths"], [])
        self.assertEqual(snapshot["library"]["files"], [])
        self.exchange(self.op("/api/library/upsert", {"Path": "Second.mkv"}),
                      self.op("/api/folders/member", {"id": folder_id, "path": "Second.mkv", "included": True}))
        self.exchange(self.op("/api/library/reconcile", {"files": [], "removed": ["Second.mkv"]}))
        self.assertEqual(self.exchange()["state"]["folders"][folder_id]["paths"], [])

    def test_folder_revision_pulls_are_incremental_and_retries_are_idempotent(self):
        self.seed()
        folder_id = str(uuid.uuid4())
        known = self.client.post("/api/sync/exchange", headers=self.headers,
            json={"operations": [], "revisions": {}, "includeFolders": True}).json()["revisions"]
        create = self.op("/api/folders/create", {"id": folder_id, "name": "Weekend"})
        add = self.op("/api/folders/member", {"id": folder_id, "path": "Movie.mkv", "included": True})
        first = self.client.post("/api/sync/exchange", headers=self.headers,
            json={"operations": [create, add], "revisions": known}).json()
        self.assertEqual(set(first["state"]), {"folders"})
        self.assertEqual(first["state"]["folders"][folder_id]["paths"], ["Movie.mkv"])
        replay = self.client.post("/api/sync/exchange", headers=self.headers,
            json={"operations": [create, add], "revisions": first["revisions"]}).json()
        self.assertEqual(replay["state"], {})
        self.assertEqual(replay["revisions"], first["revisions"])

    def test_folder_validation_auth_and_failed_transaction(self):
        self.seed()
        folder_id = str(uuid.uuid4())
        create = self.op("/api/folders/create", {"id": folder_id, "name": "Private"})
        response = self.client.post("/api/sync/exchange", json={"operations": [create], "revisions": {}})
        self.assertEqual(response.status_code, 401)
        for payload in ({"id": "invalid", "name": "Folder"}, {"id": folder_id, "name": " "},
                        {"id": folder_id, "name": "x" * 101}, {"id": folder_id, "name": "bad\x00name"}):
            self.exchange(self.op("/api/folders/create", payload), status=400)
        self.exchange(self.op("/api/folders/create", {"id": folder_id, "name": "Rolled back"}),
                      self.op("/api/folders/member", {"id": folder_id, "path": "@local/device/Movie.mkv", "included": True}), status=400)
        self.assertEqual(self.exchange()["state"]["folders"], {})

    def test_watchlist_and_discover_migration_and_incremental_sync(self):
        self.seed()
        # Migrate local watchlist and discover entries once.
        migrate = self.op("/api/watchlist/migrate", {
            "watchlist": [{
                "id": "tmdb:27205", "tmdbId": 27205, "title": "Inception", "year": "2010",
                "posterUrl": "https://image.tmdb.org/t/p/w342/a.jpg", "rating": 8.4,
                "note": "Weekend watch", "addedAt": "2026-12-01T10:00:00Z", "sortOrder": 0, "updatedAt": "2026-12-01T10:00:00Z",
            }],
            "discover": {
                "dismissed": {"550": {"tmdbId": 550, "kind": "dismissed", "liked": False, "title": "Fight Club", "year": "1999", "posterUrl": "", "updatedAt": "2026-12-01T10:00:00Z"}},
                "seen": {"157336": {"tmdbId": 157336, "kind": "seen", "liked": True, "title": "Interstellar", "year": "2014", "posterUrl": "", "updatedAt": "2026-12-01T10:00:00Z"}},
            },
        })
        resp = self.client.post("/api/sync/exchange", headers=self.headers, json={
            "operations": [migrate], "revisions": {}, "includeFolders": True, "includeWatchlist": True,
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(len(body["state"]["watchlist"]["items"]), 1)
        self.assertEqual(body["state"]["watchlist"]["items"][0]["note"], "Weekend watch")
        self.assertIn("550", body["state"]["discover"]["dismissed"])
        self.assertTrue(body["state"]["discover"]["seen"]["157336"]["liked"])

        # Upsert, reorder, remove, and undo feedback update only watchlist/discover revisions.
        add_second = self.op("/api/watchlist/upsert", {
            "id": "tmdb:155", "tmdbId": 155, "title": "The Dark Knight", "year": "2008",
            "posterUrl": "", "rating": 9.0, "note": "", "addedAt": "2026-12-02T10:00:00Z",
            "sortOrder": 1, "updatedAt": "2026-12-02T10:00:00Z",
        })
        reorder = self.op("/api/watchlist/reorder", {
            "order": [{"id": "tmdb:155", "sortOrder": 0}, {"id": "tmdb:27205", "sortOrder": 1}],
            "updatedAt": "2026-12-02T11:00:00Z",
        })
        clear_dismiss = self.op("/api/discover/feedback", {
            "tmdbId": 550, "kind": "dismissed", "liked": False, "deleted": True, "updatedAt": "2026-12-02T12:00:00Z",
        })
        resp2 = self.client.post("/api/sync/exchange", headers=self.headers, json={
            "operations": [add_second, reorder, clear_dismiss],
            "revisions": body["revisions"], "includeFolders": True, "includeWatchlist": True,
        }).json()
        self.assertEqual(set(resp2["state"]), {"watchlist", "discover"})
        self.assertEqual([i["id"] for i in resp2["state"]["watchlist"]["items"]], ["tmdb:155", "tmdb:27205"])
        self.assertEqual(resp2["state"]["discover"]["dismissed"], {})

        # Reject invalid local IDs
        bad = self.client.post("/api/sync/exchange", headers=self.headers, json={
            "operations": [self.op("/api/watchlist/upsert", {"id": "local:0123456789abcdef", "title": "Private", "updatedAt": "2026-12-02T12:00:00Z"})],
            "revisions": {},
        })
        self.assertEqual(bad.status_code, 400)

    def test_authentication(self):
        self.assertEqual(self.client.post("/api/sync/exchange", json={"operations": []}).status_code, 401)

    def test_cloud_authority_and_no_resurrection_from_second_device(self):
        self.seed()
        self.exchange(self.op("/api/movies/delete", {"path": "Movie.mkv"}))
        result = self.seed()["state"]
        self.assertEqual(result["library"]["files"], [])
        self.assertEqual(result["overrides"], {})

    def test_preferences_and_independent_override_fields_merge(self):
        self.seed()
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "title": "Custom"}))
        result = self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "archived": True}),
            self.op("/api/overrides", {"path": "Movie.mkv", "favorite": True}),
            self.op("/api/preferences", {"layout": "list"}), self.op("/api/preferences/seed", {"layout": "grid", "sort": "size"}))["state"]
        self.assertEqual(result["overrides"]["Movie.mkv"], {"title": "Custom", "archived": True, "favorite": True})
        self.assertEqual(result["preferences"], {"layout": "list", "sort": "size"})
        renamed = self.exchange(self.op("/api/movies/rename", {"oldPath": "Movie.mkv", "newPath": "Renamed.mkv"}))["state"]
        self.assertEqual(renamed["overrides"]["Renamed.mkv"], {"title": "Custom", "archived": True, "favorite": True})
        cleared = self.exchange(self.op("/api/overrides", {"path": "Renamed.mkv", "favorite": False}))["state"]
        self.assertEqual(cleared["overrides"]["Renamed.mkv"], {"title": "Custom", "archived": True})

    def test_override_markers_sync_and_survive_field_patches(self):
        self.seed()
        markers = {"introStart": 12.5, "introEnd": 95, "creditsStart": 5400}
        result = self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "markers": markers}))
        self.assertIn("override-markers", result["features"])
        self.assertEqual(result["state"]["overrides"]["Movie.mkv"], {"title": "Original", "markers": markers})
        kept = self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "archived": True}))["state"]
        self.assertEqual(kept["overrides"]["Movie.mkv"]["markers"], markers)
        renamed = self.exchange(self.op("/api/movies/rename", {"oldPath": "Movie.mkv", "newPath": "Renamed.mkv"}))["state"]
        self.assertEqual(renamed["overrides"]["Renamed.mkv"]["markers"], markers)
        # Invalid values are dropped; null clears them.
        cleaned = self.exchange(self.op("/api/overrides", {"path": "Renamed.mkv", "markers": {"introStart": 90, "introEnd": 30, "creditsStart": "x"}}))["state"]
        self.assertEqual(cleaned["overrides"]["Renamed.mkv"]["markers"], {"introEnd": 30.0})
        cleared = self.exchange(self.op("/api/overrides", {"path": "Renamed.mkv", "markers": None}))["state"]
        self.assertNotIn("markers", cleared["overrides"]["Renamed.mkv"])

    def test_transaction_rollback_includes_receipts(self):
        self.seed()
        good = self.op("/api/overrides", {"path": "Movie.mkv", "archived": True})
        self.exchange(good, self.op("/api/preferences", {"layout": "invalid"}), status=400)
        state = self.exchange()["state"]
        self.assertNotIn("archived", state["overrides"]["Movie.mkv"])
        self.assertTrue(self.exchange(good)["state"]["overrides"]["Movie.mkv"]["archived"])

    def test_replay_after_lost_response_does_not_duplicate_history(self):
        self.seed()
        now = datetime.now(timezone.utc).isoformat()
        play = self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": str(uuid.uuid4()), "playedAt": now, "title": "Movie"})
        self.exchange(play)
        result = self.exchange(play)["state"]
        self.assertEqual(len(result["history"]), 1)
        self.assertEqual(result["progress"]["Movie.mkv"]["playCount"], 1)

    def test_manual_watched_status_preserves_resume_and_history(self):
        self.seed()
        now = datetime.now(timezone.utc)
        session = str(uuid.uuid4())
        def mark(watched, seconds):
            return self.op("/api/progress/watched", {"path": "Movie.mkv", "watched": watched,
                "updatedAt": (now + timedelta(seconds=seconds)).isoformat()})
        state = self.exchange(mark(True, 1))["state"]
        self.assertTrue(state["progress"]["Movie.mkv"]["watched"])
        self.assertEqual(state["progress"]["Movie.mkv"]["playCount"], 0)
        self.assertEqual(state["history"], [])
        self.exchange(self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": session,
            "playedAt": (now + timedelta(seconds=2)).isoformat()}),
            self.op("/api/progress", {"path": "Movie.mkv", "sessionId": session, "positionSec": 400,
                "updatedAt": (now + timedelta(seconds=3)).isoformat()}))
        state = self.exchange(mark(True, 4),
            self.op("/api/progress", {"path": "Movie.mkv", "sessionId": session, "positionSec": 450,
                "watched": False, "updatedAt": (now + timedelta(seconds=5)).isoformat()}))["state"]
        self.assertTrue(state["progress"]["Movie.mkv"]["watched"])
        self.assertEqual(state["progress"]["Movie.mkv"]["positionSec"], 400)
        state = self.exchange(mark(False, 6), mark(True, 1))["state"]
        self.assertFalse(state["progress"]["Movie.mkv"]["watched"])
        self.assertEqual(len(state["history"]), 1)

    def test_rewatch_and_resume_reset_preserve_watched(self):
        self.seed()
        now = datetime.now(timezone.utc)
        movie = "Movie.mkv"
        session = str(uuid.uuid4())
        state = self.exchange(
            self.op("/api/progress/watched", {"path": movie, "watched": True, "updatedAt": now.isoformat()}),
            self.op("/api/history/play", {"path": movie, "sessionId": session,
                "playedAt": (now + timedelta(seconds=1)).isoformat()}),
        )["state"]
        self.assertTrue(state["progress"][movie]["watched"])
        state = self.exchange(self.op("/api/progress", {"path": movie, "sessionId": session,
            "positionSec": 120, "durationSec": 1000, "watched": False,
            "updatedAt": (now + timedelta(seconds=2)).isoformat()}))["state"]
        self.assertTrue(state["progress"][movie]["watched"])
        self.assertEqual(state["progress"][movie]["positionSec"], 120)
        state = self.exchange(self.op("/api/progress", {"path": movie, "sessionId": session,
            "positionSec": 0, "historyPositionSec": 1000, "watched": True,
            "updatedAt": (now + timedelta(seconds=3)).isoformat()}))["state"]
        self.assertEqual(state["progress"][movie]["positionSec"], 0)
        self.assertEqual(state["history"][0]["positionSec"], 1000)
        state = self.exchange(self.op("/api/progress/reset", {"path": movie,
            "updatedAt": (now + timedelta(seconds=4)).isoformat()}))["state"]
        self.assertTrue(state["progress"][movie]["watched"])
        self.assertEqual(state["progress"][movie]["positionSec"], 0)

    def test_old_session_cannot_overwrite_newer_device_resume_position(self):
        self.seed()
        now = datetime.now(timezone.utc)
        old, new = str(uuid.uuid4()), str(uuid.uuid4())
        self.exchange(self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": new, "playedAt": now.isoformat()}),
            self.op("/api/progress", {"path": "Movie.mkv", "sessionId": new, "positionSec": 500, "updatedAt": (now + timedelta(seconds=10)).isoformat()}))
        result = self.exchange(self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": old, "playedAt": (now - timedelta(days=1)).isoformat()}),
            self.op("/api/progress", {"path": "Movie.mkv", "sessionId": old, "positionSec": 10, "updatedAt": (now - timedelta(hours=1)).isoformat()}))["state"]
        self.assertEqual(result["progress"]["Movie.mkv"]["positionSec"], 500)
        self.assertEqual(result["progress"]["Movie.mkv"]["playCount"], 2)

    def test_progress_merges_by_event_time_not_arrival_order(self):
        self.seed()
        now = datetime.now(timezone.utc)
        session = str(uuid.uuid4())
        def progress(position, seconds):
            return self.op("/api/progress", {"path": "Movie.mkv", "sessionId": session, "positionSec": position,
                "updatedAt": (now + timedelta(seconds=seconds)).isoformat()})
        self.exchange(self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": session, "playedAt": now.isoformat()}))
        # A delayed offline batch arrives after a newer save: the newer event keeps the row.
        self.exchange(progress(900, 20))
        state = self.exchange(progress(300, 10))["state"]
        self.assertEqual(state["progress"]["Movie.mkv"]["positionSec"], 900)
        # A reset made before the newest save, but delivered later, does not undo it.
        state = self.exchange(self.op("/api/progress/reset", {"path": "Movie.mkv",
            "updatedAt": (now + timedelta(seconds=15)).isoformat()}))["state"]
        self.assertEqual(state["progress"]["Movie.mkv"]["positionSec"], 900)

    def test_rename_moves_metadata_history_and_live_progress_session(self):
        self.seed()
        session = str(uuid.uuid4()); now = datetime.now(timezone.utc)
        self.exchange(self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": session, "playedAt": now.isoformat()}),
            self.op("/api/meta", {"cacheKey": "Movie.mkv|123|date", "path": "Movie.mkv", "meta": {"duration": 1000}}))
        result = self.exchange(self.op("/api/movies/rename", {"oldPath": "Movie.mkv", "newPath": "Renamed.mkv"}),
            self.op("/api/progress", {"path": "Renamed.mkv", "sessionId": session, "positionSec": 400, "updatedAt": (now + timedelta(seconds=10)).isoformat()}))["state"]
        self.assertEqual(result["progress"]["Renamed.mkv"]["positionSec"], 400)
        self.assertEqual(result["history"][0]["path"], "Renamed.mkv")
        self.assertIn("Renamed.mkv|123|date", result["meta"])
        # A second rename notification cannot remove the target's library row.
        result = self.exchange(self.op("/api/movies/rename", {"oldPath": "Movie.mkv", "newPath": "Renamed.mkv"}))["state"]
        self.assertEqual(result["library"]["files"][0]["Path"], "Renamed.mkv")

    def test_drive_reconcile_preserves_other_devices_new_uploads(self):
        self.seed()
        self.exchange(self.op("/api/library/upsert", {"Path": "New upload.mkv"}))
        result = self.exchange(self.op("/api/library/reconcile", {"files": [], "removed": ["Movie.mkv"]}))["state"]
        self.assertEqual([item["Path"] for item in result["library"]["files"]], ["New upload.mkv"])

    def test_local_paths_are_rejected_without_committing_receipts(self):
        self.exchange(self.op("/api/overrides", {"path": "@local/computer/Movie.mkv", "archived": True}), status=400)
        self.assertEqual(self.exchange()["state"]["overrides"], {})

    def test_progress_poll_returns_only_changed_progress(self):
        self.seed()

        def poll(revisions):
            response = self.client.post("/api/sync/exchange", headers=self.headers,
                json={"operations": [], "progressOnly": True, "revisions": revisions})
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        first = poll({})
        self.assertTrue(first["progressPolling"])
        self.assertEqual(set(first["state"]), {"progress"})
        self.assertEqual(set(first["revisions"]), {"progress"})
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "title": "Changed title"}))
        self.assertEqual(poll(first["revisions"])["state"], {})
        self.exchange(self.op("/api/progress/watched", {"path": "Movie.mkv", "watched": True,
            "updatedAt": datetime.now(timezone.utc).isoformat()}))
        changed = poll(first["revisions"])
        self.assertEqual(set(changed["state"]), {"progress"})
        self.assertTrue(changed["state"]["progress"]["Movie.mkv"]["watched"])

    def test_conditional_exchange_skips_idle_and_unchanged_library_then_tracks_other_device_writes(self):
        self.seed()
        first = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": [], "revisions": {}}).json()
        self.assertEqual(set(first["state"]), set(backend.BASE_SYNC_DOMAINS))
        known = first["revisions"]
        idle = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": [], "revisions": known}).json()
        self.assertEqual(idle["state"], {})
        unchanged = self.op("/api/library/upsert", {"Path": "Movie.mkv", "Size": 123})
        response = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": [unchanged], "revisions": known})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["state"], {})
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "archived": True}))
        response = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": [], "revisions": known}).json()
        self.assertEqual(response["state"], {"overrides": {"Movie.mkv": {"title": "Original", "archived": True}}})

    def test_track_names_round_trip_and_follow_the_movie(self):
        def names():
            return backend._read_state({"playbackSettings"})["playbackSettings"]["trackNames"]
        def save(name, at):
            backend._sync_track_name({"path": "A.mkv", "key": "b" * 32, "type": "audio", "track": {"id": 1}, "name": name, "updatedAt": at})
        save("First", "2026-12-25T12:00:00.500Z")
        save("Late but older", "2026-12-25T12:00:00.400Z")
        [entry] = names()["A.mkv"]
        self.assertEqual((entry["name"], entry["type"], entry["track"]), ("First", "audio", {"id": 1}))
        self.assertEqual(datetime.fromisoformat(entry["updatedAt"]).microsecond, 500000)
        backend.rename_movie({"oldPath": "A.mkv", "newPath": "B.mkv"})
        self.assertEqual(list(names()), ["B.mkv"])
        backend.delete_movie({"path": "B.mkv"})
        self.assertEqual(names(), {})

    def test_conditional_playback_does_not_return_library_or_metadata(self):
        self.seed()
        first = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": [], "revisions": {}}).json()
        play = self.op("/api/history/play", {"path": "Movie.mkv", "sessionId": str(uuid.uuid4()),
                                            "playedAt": datetime.now(timezone.utc).isoformat()})
        response = self.client.post("/api/sync/exchange", headers=self.headers,
                                    json={"operations": [play], "revisions": first["revisions"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(set(response.json()["state"]), {"progress", "history"})

    def test_failed_transaction_rolls_back_domain_revisions(self):
        self.seed()
        first = self.client.post("/api/sync/exchange", headers=self.headers, json={"operations": [], "revisions": {}}).json()
        self.exchange(self.op("/api/overrides", {"path": "Movie.mkv", "title": "Rolled back"}),
                      self.op("/api/preferences", {"layout": "invalid"}), status=400)
        response = self.client.post("/api/sync/exchange", headers=self.headers,
                                    json={"operations": [], "revisions": first["revisions"]}).json()
        self.assertEqual(response["state"], {})

    def test_drive_activity_sync_round_trip_idempotency_and_pruning(self):
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
        minute_ms = (now_ms // 60_000) * 60_000
        expired_ms = minute_ms - 25 * 60 * 60_000
        first_id, second_id = str(uuid.uuid4()), str(uuid.uuid4())
        payload = {"events": [{"id": first_id, "buckets": [
            {"minute": minute_ms, "read": 500, "upload": 1000},
            {"minute": expired_ms, "read": 9999, "upload": 9999},
        ]}]}
        first = self.client.post("/api/drive-activity/sync", headers=self.headers, json=payload)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json()["acknowledged"], [first_id])
        self.assertEqual(first.json()["buckets"], [{"minute": minute_ms, "read": 500, "upload": 1000}])

        # Replaying the exact same event ID must not double-count.
        replay = self.client.post("/api/drive-activity/sync", headers=self.headers, json=payload)
        self.assertEqual(replay.status_code, 200, replay.text)
        self.assertEqual(replay.json()["buckets"], [{"minute": minute_ms, "read": 500, "upload": 1000}])

        # A second device/build adds to the same minute bucket.
        second = self.client.post("/api/drive-activity/sync", headers=self.headers, json={"events": [
            {"id": second_id, "buckets": [{"minute": minute_ms, "read": 250, "upload": 500}]}
        ]})
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(second.json()["buckets"], [{"minute": minute_ms, "read": 750, "upload": 1500}])

    def test_active_transfers_heartbeat_listing_and_expiry(self):
        hb1 = self.client.post("/api/transfers/heartbeat", headers=self.headers, json={
            "deviceId": "mac-studio",
            "deviceName": "Mac Studio",
            "jobs": [{
                "id": "a1",
                "kind": "copyurl",
                "filename": "Arrival.mkv",
                "status": "running",
                "stats": {"bytes": 250, "totalBytes": 1000, "percentage": 25, "speed": 50},
            }],
        })
        self.assertEqual(hb1.status_code, 200, hb1.text)
        self.assertEqual(hb1.json()["transfers"], [])

        listed = self.client.get("/api/transfers?excludeDevice=windows-pc", headers=self.headers)
        self.assertEqual(listed.status_code, 200, listed.text)
        items = listed.json()["transfers"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["deviceId"], "mac-studio")
        self.assertEqual(items[0]["deviceName"], "Mac Studio")
        self.assertEqual(items[0]["job"]["filename"], "Arrival.mkv")

        # Empty heartbeat removes the device's previous active jobs immediately.
        cleared = self.client.post("/api/transfers/heartbeat", headers=self.headers, json={
            "deviceId": "mac-studio",
            "deviceName": "Mac Studio",
            "jobs": [],
        })
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertEqual(self.client.get("/api/transfers", headers=self.headers).json()["transfers"], [])

    def test_remote_control_reports_commands_and_expiry(self):
        def call(method, path, body=None, status=200):
            response = self.client.request(method, "/api/remote-control/" + path, headers=self.headers, json=body)
            self.assertEqual(response.status_code, status, response.text)
            return response.json()

        state = {"switches": {"browser": {"on": False}}, "streams": [], "accessMode": "tailscale", "results": []}
        report = {"deviceId": "windows-pc", "deviceName": "Windows PC", "state": state}
        turn_on = {"deviceId": "windows-pc", "action": {"type": "switch", "name": "browser", "on": True}}
        turn_home = {"deviceId": "windows-pc", "action": {"type": "switch", "name": "home", "on": True}}
        turn_away = {"deviceId": "windows-pc", "action": {"type": "switch", "name": "away", "on": True}}
        stop = {"deviceId": "windows-pc", "action": {"type": "stop-stream", "playbackId": "playback-1"}}
        answer = {"deviceId": "windows-pc", "action": {"type": "answer-tv", "ip": "192.168.1.9", "decision": "remember"}}
        limit = {"deviceId": "windows-pc", "action": {"type": "set-limit", "maxBitrateMbps": 20, "maxResolution": 1080}}
        access = {"deviceId": "windows-pc", "action": {"type": "set-access-mode", "mode": "public"}}
        wake = {"deviceId": "windows-pc", "action": {"type": "wake", "macs": ["3c:22:fb:01:0a:ff"]}}
        try:
            call("POST", "command", turn_on, 409)  # The host does not allow control.
            self.assertEqual(call("POST", "report", report), {"watched": False, "commands": []})
            self.assertEqual(call("GET", "hosts?excludeDevice=windows-pc")["hosts"], [])
            self.assertFalse(call("POST", "report", report)["watched"], "a host does not watch itself")
            self.assertEqual(len(call("GET", "hosts?excludeDevice=mac&watch=false")["hosts"]), 1)
            self.assertFalse(call("POST", "report", report)["watched"], "a quiet check does not watch")
            self.assertEqual([h["deviceName"] for h in call("GET", "hosts?excludeDevice=mac")["hosts"]], ["Windows PC"])

            actions = (turn_on, turn_home, turn_away, stop, answer, limit, access, wake)
            sent = [call("POST", "command", body)["id"] for body in actions]
            collected = call("POST", "report", report)
            self.assertTrue(collected["watched"])
            self.assertEqual([(c["id"], c["action"]) for c in collected["commands"]], list(zip(sent, (body["action"] for body in actions))))
            self.assertEqual(call("POST", "report", report)["commands"], [], "a command is collected once")

            call("POST", "command", turn_on)
            with backend.db_connection() as conn:
                conn.execute("UPDATE remote_commands SET created_at = NOW() - INTERVAL '1 minute'")
            self.assertEqual(call("POST", "report", report)["commands"], [], "a late command is dropped")

            call("POST", "command", turn_on)
            call("POST", "remove", {"deviceId": "windows-pc"})
            self.assertEqual(call("GET", "hosts?excludeDevice=mac")["hosts"], [])
            self.assertEqual(call("POST", "report", report)["commands"], [], "removing a host drops its commands")

            with backend.db_connection() as conn:
                conn.execute("UPDATE remote_hosts SET expires_at = NOW()")
            call("POST", "command", turn_on, 409)
            self.assertEqual(call("GET", "hosts?excludeDevice=mac")["hosts"], [], "a host that stops reporting disappears")
        finally:
            call("POST", "remove", {"deviceId": "windows-pc"})


if __name__ == "__main__":
    unittest.main()
