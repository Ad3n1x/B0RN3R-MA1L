"""Unit test for the SES forwarder parser. Run: python3 test_parse.py"""
import base64
import os

os.environ.setdefault("API_BASE_URL", "https://example.invalid")
os.environ.setdefault("WEBHOOK_SECRET", "test-secret")

from lambda_function import parse_raw_message  # noqa: E402

RAW = b"""From: Alice Sender <alice@example.com>
To: bob@mail.test
Cc: carol@mail.test
Subject: SES hello
Message-ID: <ses-test-1@example.com>
Authentication-Results: spf=pass dkim=pass
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="BB"

--BB
Content-Type: multipart/alternative; boundary="AA"

--AA
Content-Type: text/plain; charset=utf-8

Plain hello from SES.
--AA
Content-Type: text/html; charset=utf-8

<p>HTML <b>hello</b> from SES.</p>
--AA--
--BB
Content-Type: text/plain; name="note.txt"
Content-Disposition: attachment; filename="note.txt"
Content-Transfer-Encoding: base64

aGVsbG8gYXR0YWNobWVudA==
--BB--
"""

p = parse_raw_message(RAW)
assert p["from"] == "alice@example.com", p
assert p["fromName"] == "Alice Sender", p
assert p["to"] == ["bob@mail.test"], p
assert p["cc"] == ["carol@mail.test"], p
assert p["subject"] == "SES hello", p
assert p["providerMessageId"] == "<ses-test-1@example.com>", p
assert "Plain hello" in p["text"], p
assert "<b>hello</b>" in p["html"], p
assert p["headers"]["authentication-results"].startswith("spf=pass"), p
assert len(p["attachments"]) == 1, p
att = p["attachments"][0]
assert att["filename"] == "note.txt" and att["mediaType"] == "text/plain", att
assert base64.b64decode(att["contentBase64"]) == b"hello attachment", att
print("SES forwarder parser tests passed")
