"""Authorize packaged desktop HTTP and terminal connections before routing."""
from hmac import compare_digest

from starlette.responses import PlainTextResponse

LEAD_TOOLS = "/api/orchestrator/lead-tools/"


class DesktopSession:
    def __init__(self, app, key: str):
        self.app = app
        self.key = key.encode()

    async def __call__(self, scope, receive, send):
        # The lead agent's team tools carry the token of a running lead turn instead
        # (see backend/services/orchestrator/lead.py); the route checks it.
        lead_tools = scope["type"] == "http" and scope.get("path", "").startswith(LEAD_TOOLS)
        if scope["type"] in {"http", "websocket"} and not lead_tools:
            headers = scope.get("headers", [])
            name = b"x-orchestrator-session"
            keys = [v for k, v in headers if k.lower() == name]
            if len(keys) != 1 or not compare_digest(self.key, keys[0]):
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    await PlainTextResponse("Open the desktop app to continue.", 403)(scope, receive, send)
                return
            scope = {**scope, "headers": [(k, v) for k, v in headers if k.lower() != name]}
        await self.app(scope, receive, send)
