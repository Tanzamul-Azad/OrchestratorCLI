"""Authorize packaged desktop HTTP and terminal connections before routing."""
from hmac import compare_digest

from starlette.responses import PlainTextResponse


class DesktopSession:
    def __init__(self, app, key: str):
        self.app = app
        self.key = key.encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] in {"http", "websocket"}:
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
