"""Offline vendor CLI protocol fixture. Called by test_provider_flows only."""
import json
import os
from pathlib import Path
import sys
import time


def emit(**fields):
    print(json.dumps(fields), flush=True)


def main():
    binary, *argv = sys.argv[1:]
    variable = {"claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME"}.get(binary)
    profile = Path(os.environ[variable]).name if variable else "default"
    email = f"{profile}@example.test"
    if binary == "codex":
        assert "OPENAI_API_KEY" not in os.environ
        if argv[0] == "app-server":
            assert json.loads(input())["method"] == "initialize"
            assert json.loads(input())["method"] == "initialized"
            request = json.loads(input())
            if request["method"] == "account/read":
                assert request["params"]["refreshToken"] is False
                emit(id=2, result={"account": {"type": "chatgpt", "email": email}})
            else:
                assert request["method"] == "account/rateLimits/read"
                emit(id=2, result={"rateLimits": {"primary": {"usedPercent": 5}}})
            return
        if argv == ["login", "status"]:
            print("Logged in using ChatGPT", file=sys.stderr)
            return
        if argv[0] == "sandbox":
            print("ORCHESTRATOR_OK")
            return
    elif binary == "claude":
        assert "ANTHROPIC_API_KEY" not in os.environ
        if argv == ["auth", "status"]:
            emit(loggedIn=True, authMethod="claude.ai", email=email)
            return
        if argv == ["--version"]:
            print("2.1.333")
            return
    elif binary == "agy":
        assert "GEMINI_API_KEY" not in os.environ
        if argv == ["login", "--status"]:
            print(f"Signed in as {email}")
            return

    prompt = sys.stdin.read()
    if binary == "agy":
        prompt = json.loads(prompt)["message"]["content"]
    if "simulate-cancel" in prompt:
        Path("started").touch()
        time.sleep(30)
        raise AssertionError("Expected cancellation")
    if "simulate-limit" in prompt and profile == "default":
        print("rate limit exceeded", file=sys.stderr)
        sys.exit(1)
    if "fixture-handoff" in prompt:
        assert Path.cwd() == Path(os.environ["FIXTURE_PROJECT"])
        assert "blue marker" in prompt
        checkpoint = Path("first-step.txt")
        if profile == "default":
            with checkpoint.open("x") as file:
                file.write("first step complete")
            emit(type="item.completed", item={"type": "agent_message", "text": "checkpoint-82"})
            emit(type="turn.failed", error={"message": "usage limit reached"})
            sys.exit(1)
        assert "checkpoint-82" in prompt and "complete only remaining work" in prompt
        assert checkpoint.read_text() == "first step complete"
        assert "resume" not in argv
        with Path("second-step.txt").open("x") as file:
            file.write("second step complete")
        emit(type="item.completed", item={"type": "agent_message", "text": json.dumps({
            "status": "done", "summary": "Continued from checkpoint-82",
        })})
        emit(type="turn.completed", usage={"input_tokens": 9, "output_tokens": 3})
        return
    sid = "session-" + profile
    resumed = "resume" in argv or "--resume" in argv
    if resumed:
        assert sid in argv, "Native session must belong to the selected login"
    text = profile + (" resumed" if resumed else " fresh")
    usage = {"input_tokens": 4, "output_tokens": 2}
    if binary == "codex":
        emit(type="thread.started", thread_id=sid)
        emit(type="item.completed", item={"type": "agent_message", "text": text})
        emit(type="turn.completed", usage=usage)
    elif binary == "claude":
        emit(type="result", subtype="success", session_id=sid, result=text, usage=usage)
    else:
        emit(event="result", result={"status": "SUCCESS", "response": text,
                                   "conversation_id": sid, "usage": usage})


if __name__ == "__main__":
    main()
