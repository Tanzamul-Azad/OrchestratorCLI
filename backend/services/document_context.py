"""Extract bounded, text-only chat context in a short-lived parser process."""

from dataclasses import dataclass
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
from threading import BoundedSemaphore
from xml.parsers import expat
from zipfile import ZipFile

DOCUMENT_EXTENSIONS = frozenset({".pdf", ".docx"})
MAX_BYTES = 10 * 1024 * 1024
MAX_TEXT = 8_000
MAX_PAGES = 32
MAX_XML = 8 * 1024 * 1024
_WORKERS = BoundedSemaphore(2)


class DocumentError(ValueError):
    """Safe to display. Never include a parser exception, file path or document text."""


@dataclass(frozen=True)
class DocumentRead:
    text: str
    partial: bool

    @property
    def status(self) -> dict:
        return {"characters": len(self.text), "partial": self.partial}


def read_document(source: bytes | Path, extension: str) -> DocumentRead:
    """Run off the event loop. Only document bytes cross the parser boundary."""
    if extension not in DOCUMENT_EXTENSIONS:
        raise DocumentError("Unsupported document type.")
    if not _WORKERS.acquire(timeout=2):
        raise DocumentError("Other documents are being read. Try again in a moment.")
    try:
        if isinstance(source, Path):
            with source.open("rb") as handle:
                source = handle.read(MAX_BYTES + 1)
        if len(source) > MAX_BYTES:
            raise DocumentError("Documents must be 10 MB or smaller.")
        worker = subprocess.run(
            [sys.executable, "-I", "-B", str(Path(__file__).resolve()), extension],
            input=source, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=7, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        result = json.loads(worker.stdout)
        if "error" in result:
            raise DocumentError(result["error"])
        return DocumentRead(**result)
    except subprocess.TimeoutExpired:
        raise DocumentError("Reading took too long. Try a shorter document or paste the text.") from None
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError):
        raise DocumentError("Could not read this document. Try attaching it again or paste the text.") from None
    finally:
        _WORKERS.release()


def _pdf(data: bytes) -> tuple[str, bool]:
    from pypdf import PdfReader, apply_configuration

    # No external image helpers. Limit decoded streams as well as input bytes.
    with apply_configuration(
        jbig2dec_binary=None, page_tree_maximum_entries=2_000,
        stream_decoding_work_maximum_length=32 * 1024 * 1024,
        zlib_maximum_output_length=16 * 1024 * 1024,
        array_based_stream_maximum_output_length=16 * 1024 * 1024,
    ):
        reader = PdfReader(BytesIO(data))
        if reader.is_encrypted:
            raise DocumentError("This PDF is password protected. Attach an unlocked copy.")
        pages = len(reader.pages)
        partial = pages > MAX_PAGES
        text = ""
        for index in range(min(pages, MAX_PAGES)):
            chunk = reader.pages[index].extract_text().strip()
            if not chunk:
                partial = True
                continue
            text += ("\n" if text else "") + chunk[:MAX_TEXT + 1]
            if len(text) > MAX_TEXT:
                return text[:MAX_TEXT], True
        return text, partial


def _docx(data: bytes) -> tuple[str, bool]:
    # Read only the main document. Never unpack the archive, follow links or
    # process macros, comments, tracked deletions or external XML entities.
    with ZipFile(BytesIO(data)) as archive:
        info = archive.getinfo("word/document.xml")
        if info.file_size > MAX_XML:
            raise DocumentError("This DOCX is too complex. Attach a shorter excerpt or paste the text.")
        xml = archive.read(info)

    namespaces = {
        "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        "http://purl.oclc.org/ooxml/wordprocessingml/main",
    }
    parser = expat.ParserCreate(namespace_separator=" ")
    parts: list[str] = []
    length = 0
    in_text = False
    deleted = 0

    def append(chunk: str) -> None:
        nonlocal length
        if length <= MAX_TEXT and chunk:
            parts.append(chunk[:MAX_TEXT + 1 - length])
            length += len(chunk)

    def tag(name: str) -> str:
        namespace, _, local = name.rpartition(" ")
        return local if namespace in namespaces else ""

    def start(name: str, attrs: dict) -> None:
        nonlocal in_text, deleted
        local = tag(name)
        if local in {"del", "moveFrom"}:
            deleted += 1
        if deleted:
            return
        if local == "t":
            in_text = True
        elif local in {"br", "cr"}:
            append("\n")
        elif local == "tab":
            append("\t")

    def end(name: str) -> None:
        nonlocal in_text, deleted
        local = tag(name)
        if local in {"del", "moveFrom"}:
            deleted -= 1
        elif local == "t":
            in_text = False
        elif local == "p" and not deleted and length and parts[-1][-1] != "\n":
            append("\n")

    def reject_doctype(*args) -> None:
        raise DocumentError("DOCX with a document type declaration is unsupported. Export a new copy.")

    parser.StartDoctypeDeclHandler = reject_doctype
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = lambda chunk: append(chunk) if in_text and not deleted else None
    parser.Parse(xml, True)
    text = "".join(parts).strip()
    return text[:MAX_TEXT], length > MAX_TEXT + 1 or len(text) > MAX_TEXT


if __name__ == "__main__":
    try:
        data = sys.stdin.buffer.read(MAX_BYTES + 1)
        extract = {".pdf": _pdf, ".docx": _docx}[sys.argv[1]]
        text, partial = extract(data)
        text = text.replace("\x00", "").encode("utf-8", "replace").decode().strip()
        if not text:
            raise DocumentError("No readable text found. For scans or images, attach screenshots or paste the text.")
        print(json.dumps({"text": text, "partial": partial}))
    except DocumentError as exc:
        print(json.dumps({"error": str(exc)}))
    except Exception:
        print(json.dumps({"error": "Cannot read this document. Check its format or export an unlocked copy."}))
