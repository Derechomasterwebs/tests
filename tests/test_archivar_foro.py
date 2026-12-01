import unittest
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

from scripts import archivar_foro


class ArchivarForoRetryTests(unittest.TestCase):
    @patch("scripts.archivar_foro.time.sleep")
    @patch("scripts.archivar_foro.urllib.request.urlopen")
    def test_fetch_retries_after_timeout(self, urlopen, sleep):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b'{"foro":[]}'
        urlopen.side_effect = [TimeoutError("read timed out"), response]

        self.assertEqual(archivar_foro.fetch_npoint(), {"foro": []})
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once_with(1)

    @patch("scripts.archivar_foro.time.sleep")
    @patch("scripts.archivar_foro.urllib.request.urlopen")
    def test_post_retries_after_server_error(self, urlopen, sleep):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b"ok"
        urlopen.side_effect = [
            HTTPError(archivar_foro.NPOINT_URL, 503, "Unavailable", {}, None),
            response,
        ]

        self.assertEqual(archivar_foro.post_npoint({"foro": []}), b"ok")
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once_with(1)

    @patch("scripts.archivar_foro.time.sleep")
    @patch("scripts.archivar_foro.urllib.request.urlopen", side_effect=TimeoutError("read timed out"))
    def test_fetch_stops_after_maximum_attempts(self, urlopen, sleep):
        with self.assertRaises(TimeoutError):
            archivar_foro.fetch_npoint()

        self.assertEqual(urlopen.call_count, archivar_foro.MAX_REQUEST_ATTEMPTS)
        self.assertEqual(sleep.call_count, archivar_foro.MAX_REQUEST_ATTEMPTS - 1)


if __name__ == "__main__":
    unittest.main()
