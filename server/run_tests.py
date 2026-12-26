"""Runs test_sync.py against a temporary PostgreSQL. Use `npm run test:server` from app/."""
import os
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True


def main():
    suite = lambda: unittest.defaultTestLoader.loadTestsFromName("test_sync")
    if os.environ.get("LUMEX_TEST_DATABASE_URL"):
        return unittest.TextTestRunner().run(suite())
    import pgserver
    with tempfile.TemporaryDirectory(prefix="lumex-pg-") as data:
        server = pgserver.get_server(data, cleanup_mode="stop")
        os.environ["LUMEX_TEST_DATABASE_URL"] = server.get_uri()
        try:
            return unittest.TextTestRunner().run(suite())
        finally:
            server.cleanup()


if __name__ == "__main__":
    sys.exit(not main().wasSuccessful())
