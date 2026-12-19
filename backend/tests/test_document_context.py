"""Offline document contracts from multipart upload through restored chat history."""

from io import BytesIO
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from zipfile import ZIP_DEFLATED, ZipFile

import httpx
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from backend.api.routes import orchestrator
from backend.config import settings
from backend.database.init_db import init_database
from backend.main import app
from backend.services.document_context import (
    MAX_BYTES, MAX_PAGES, MAX_TEXT, MAX_XML, DocumentError, read_document,
)
from backend.services.orchestrator.messages import OrchestratorPlan


def pdf(*, pages=1, blank=False, protected=False):
    writer = PdfWriter()
    for index in range(pages):
        page = writer.add_blank_page(width=250, height=180)
        if blank:
            continue
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
        })
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 12 Tf 10 100 Td (Hello PDF {index + 1}) Tj ET".encode())
        page[NameObject("/Contents")] = writer._add_object(stream)
    if protected:
        writer.encrypt("private")
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def docx(body, *, prolog=""):
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", """
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Override PartName="/word/document.xml"
            ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        </Types>""")
        archive.writestr("_rels/.rels", """
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Target="word/document.xml"
            Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/>
        </Relationships>""")
        archive.writestr("word/document.xml", prolog + f"""
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>{body}</w:body>
        </w:document>""")
    return output.getvalue()


def paragraph(text):
    return f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"


class DocumentTests(unittest.TestCase):
    def test_pdf_page_limit(self):
        result = read_document(pdf(pages=MAX_PAGES + 1), ".pdf")
        self.assertTrue(result.partial)
        self.assertIn(f"Hello PDF {MAX_PAGES}", result.text)
        self.assertNotIn(f"Hello PDF {MAX_PAGES + 1}", result.text)

    def test_docx_limits_and_text(self):
        body = paragraph("Résumé") + "<w:del>" + paragraph("Deleted") + "</w:del>"
        body += "<w:p><w:r><w:t>One</w:t><w:tab/><w:t>Two</w:t><w:br/><w:t>Three</w:t></w:r></w:p>"
        result = read_document(docx(body), ".docx")
        self.assertEqual(result.text, "Résumé\nOne\tTwo\nThree")
        self.assertFalse(result.partial)
        result = read_document(docx(paragraph("T" * MAX_TEXT)), ".docx")
        self.assertFalse(result.partial)
        with self.assertRaisesRegex(DocumentError, "too complex"):
            read_document(docx(paragraph("T" * MAX_XML)), ".docx")
        with self.assertRaisesRegex(DocumentError, "10 MB"):
            read_document(b"x" * (MAX_BYTES + 1), ".pdf")

    def test_worker_timeout_has_no_sensitive_details(self):
        with patch("backend.services.document_context.subprocess.run",
                   side_effect=subprocess.TimeoutExpired("sensitive path", 7)):
            with self.assertRaisesRegex(DocumentError, "too long") as raised:
                read_document(b"private", ".pdf")
        self.assertNotIn("sensitive", str(raised.exception))


class DocumentChatTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(settings, "database_path", self.root / "chat.db"))
        self.enterContext(patch.object(settings, "context_files_dir", self.root / "context"))
        init_database(str(settings.database_path))
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000/api/",
        ))
        self.project = self.root / "project"
        self.project.mkdir()
        response = await self.client.post("workspace/projects", json={"path": str(self.project)})
        self.assertEqual(response.status_code, 200, response.text)
        session = await self.client.post("sessions", json={"user_id": 1, "title": "New chat"})
        self.sid = session.json()["id"]

    async def upload(self, name, data):
        return await self.client.post("workspace/context", data={"session_id": self.sid},
                                      files={"file": (name, data)})

    async def test_upload_read_and_restore(self):
        files = {"paper.PDF": pdf(), "report.docx": docx(paragraph("Résumé " + "x" * MAX_TEXT))}
        ids = {}
        statuses = {}
        for name, data in files.items():
            response = await self.upload(name, data)
            self.assertEqual(response.status_code, 201, response.text)
            ids[name] = response.json()["id"]
            statuses[name] = response.json()["document_read"]
        self.assertEqual(statuses, {
            "paper.PDF": {"characters": len("Hello PDF 1"), "partial": False},
            "report.docx": {"characters": MAX_TEXT, "partial": True},
        })
        listing = (await self.client.get("workspace/context", params={"session_id": self.sid})).json()
        self.assertEqual({f["filename"]: f["document_read"] for f in listing["files"]}, statuses)

        with patch.object(orchestrator, "_plan_chat_request", new_callable=AsyncMock,
                          return_value=OrchestratorPlan("Summary")) as plan:
            response = await self.client.post("orchestrator/chat", json={
                "message": "Summarize", "session_id": self.sid, "stream": False,
                "context_files": list(ids), "context_file_ids": ids,
            })
        self.assertEqual(response.status_code, 200, response.text)
        context = plan.await_args.args[3]
        self.assertTrue(context.task_state["text_attachments"])
        prompt = "\n".join(msg.content for msg in context.history)
        self.assertIn("Hello PDF 1", prompt)
        self.assertIn("report.docx (partial text only)\nRésumé", prompt)
        self.assertNotIn("x" * MAX_TEXT, prompt)
        history = await self.client.get(f"sessions/{self.sid}/messages")
        self.assertNotIn("Hello PDF 1", history.text)
        self.assertNotIn(str(self.root), history.text)
        attachments = history.json()["messages"][0]["metadata"]["attachments"]
        self.assertEqual({a["filename"]: a["document_read"] for a in attachments}, statuses)

    async def test_invalid_uploads_never_persist(self):
        for name, data, reason in [
            ("scan.pdf", pdf(blank=True), "No readable text"),
            ("protected.pdf", pdf(protected=True), "password protected"),
            ("malformed.pdf", b"private contents", "Cannot read"),
            ("malformed.docx", b"private contents", "Cannot read"),
            ("doctype.docx", docx(paragraph("Hi"), prolog="<!DOCTYPE root>"), "declaration"),
        ]:
            with self.subTest(name=name):
                response = await self.upload(name, data)
                self.assertEqual(response.status_code, 422, response.text)
                self.assertIn(reason, response.json()["detail"])
                self.assertNotIn("private contents", response.text)
        self.assertFalse(list(settings.context_files_dir.glob("*")))
        self.assertEqual((await self.client.get("workspace/context")).json()["total"], 0)

    async def test_unreadable_shared_file_does_not_save_prompt(self):
        shared = self.project / "shared"
        shared.mkdir()
        (shared / "broken.docx").write_bytes(b"broken")
        response = await self.client.post("orchestrator/chat", json={
            "message": "Analyze", "session_id": self.sid, "stream": False, "context_files": ["broken.docx"],
        })
        self.assertEqual(response.status_code, 422, response.text)
        self.assertIn("broken.docx", response.json()["detail"])
        history = (await self.client.get(f"sessions/{self.sid}/messages")).json()
        self.assertEqual(history["messages"], [])
