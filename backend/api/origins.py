"""Consistent browser origin checks for local API writes and terminals."""

import re

from starlette.datastructures import Headers

from backend.config import settings


DEV_ORIGIN = r"^https?://(127\.0\.0\.1|localhost):(5173|5174|4173|3000|80[01]\d)$"


def allows_browser_origin(headers: Headers) -> bool:
    # Native clients and the lead's local tools do not set Origin.
    origins = headers.getlist("origin")
    if not origins:
        return True
    if len(origins) != 1:
        return False
    origin = origins[0]
    if origin in settings.cors_origins or re.fullmatch(DEV_ORIGIN, origin):
        return True
    # The desktop UI can be assigned an ephemeral same-origin port.
    host = headers.get("host", "").lower()
    return bool(re.fullmatch(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?", host)
                and origin in (f"http://{host}", f"https://{host}"))
