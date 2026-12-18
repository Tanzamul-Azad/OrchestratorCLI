"""Orchestrator's team tools for the lead agent, as a stdio MCP server.

The lead CLI (Claude Code or Codex) starts this script. Each tool call is forwarded to the
local Orchestrator engine, which owns the terminal panels and the other agents' sign-ins.
Standard library only: the CLI runs it with the backend's Python in isolated mode.
"""

import json
import os
import sys
import urllib.error
import urllib.request

URL = os.environ.get("ORCHESTRATOR_LEAD_URL", "")
TOKEN = os.environ.get("ORCHESTRATOR_LEAD_TOKEN", "")

TOOLS = [
    {
        "name": "run_in_terminal",
        "description": (
            "Start a long-running command, such as a dev server or a watcher, in this project's terminal "
            "panel in Orchestrator, where the user can see it and it keeps running after your turn. "
            "Your own shell's processes end with your turn, so use this to run or serve the project. "
            "Leave command empty to start the project's own dev command. Returns the local URL, an "
            "error, or the question the program is waiting on."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"command": {"type": "string", "description": "PowerShell command; empty for the dev command."}},
        },
    },
    {
        "name": "read_terminals",
        "description": "Read the recent output of this project's open terminal panels in Orchestrator.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "answer_terminal",
        "description": (
            "Answer a program that waits for input in this project's terminal panel, such as a menu or a "
            "yes/no question. keys is a list sent in order: text to type, or one of enter, up, down, left, "
            "right, tab, space, esc, ctrl+c. Example for the second item of a menu: [\"down\", \"enter\"]. "
            "Returns the panel's output afterwards. Choose the safe option unless the user asked otherwise."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"keys": {"type": "array", "items": {"type": "string"}}},
            "required": ["keys"],
        },
    },
    {
        "name": "delegate",
        "description": (
            "Give self-contained work to teammate agents and wait for their reports. Teammates: claude "
            "(Claude Code), codex (Codex), gemini (Antigravity). Pass one task, or several in tasks to run "
            "them at the same time: reviews and research always run together, and editing tasks run "
            "together when each names its files and no file is shared. A teammate works in the same "
            "project folder and does not see this conversation, so write the full task: the goal, the "
            "files, what not to touch and how to check it. Teammates can take several minutes: wait for the "
            "call once (in a code cell, begin with `// @exec: {\"yield_time_ms\": 900000}`) instead of "
            "polling, and do not redo their work meanwhile."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "agent": {"type": "string", "enum": ["claude", "codex", "gemini"]},
                "task": {"type": "string"},
                "read_only": {"type": "boolean", "description": "True for reviews and research: no file changes."},
                "files": {"type": "array", "items": {"type": "string"},
                          "description": "Relative paths this task may change."},
                "tasks": {
                    "type": "array", "maxItems": 6,
                    "description": "Several tasks at once, instead of agent/task.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "agent": {"type": "string", "enum": ["claude", "codex", "gemini"]},
                            "task": {"type": "string"},
                            "read_only": {"type": "boolean"},
                            "files": {"type": "array", "items": {"type": "string"}},
                        },
                        "required": ["agent", "task"],
                    },
                },
            },
        },
    },
]


def _call(tool, arguments):
    body = json.dumps(arguments or {}).encode()
    request = urllib.request.Request(
        URL.rstrip("/") + "/" + tool, data=body, method="POST",
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN},
    )
    try:
        with urllib.request.urlopen(request, timeout=1800) as response:
            return json.loads(response.read().decode() or "{}").get("text", ""), False
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read().decode()).get("detail")
        except ValueError:
            detail = None
        return str(detail or f"Orchestrator refused the call ({exc.code})."), True
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return f"Orchestrator is not reachable: {exc}", True


def _reply(message_id, result=None, error=None):
    payload = {"jsonrpc": "2.0", "id": message_id}
    if error:
        payload["error"] = error
    else:
        payload["result"] = result
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        method, message_id = message.get("method"), message.get("id")
        if message_id is None:
            continue  # notifications
        if method == "initialize":
            version = (message.get("params") or {}).get("protocolVersion") or "2024-11-05"
            _reply(message_id, {"protocolVersion": version, "capabilities": {"tools": {}},
                                "serverInfo": {"name": "orchestrator", "version": "1"}})
        elif method == "tools/list":
            _reply(message_id, {"tools": TOOLS})
        elif method == "tools/call":
            params = message.get("params") or {}
            name = params.get("name")
            if name not in {tool["name"] for tool in TOOLS}:
                _reply(message_id, error={"code": -32602, "message": f"Unknown tool {name}"})
                continue
            text, failed = _call(name, params.get("arguments"))
            _reply(message_id, {"content": [{"type": "text", "text": text}], "isError": failed})
        elif method == "ping":
            _reply(message_id, {})
        else:
            _reply(message_id, error={"code": -32601, "message": f"Unknown method {method}"})


if __name__ == "__main__":
    main()
