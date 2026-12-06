import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from gatelane_sdk import tracing
from gatelane_sdk.tracing import (
    configure_tracing,
    flush_tracing,
    observe,
    shutdown_tracing,
    start_observation,
    trace,
    update_current_observation,
    update_current_trace,
    wrap_openai,
)


@pytest.fixture
def sent():
    bodies = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer tok"
        assert str(request.url) == "http://gw/v1/otel/v1/traces"
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={})

    configure_tracing(endpoint="http://gw", token="tok", flush_interval=0, environment="test",
                      http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    yield bodies
    shutdown_tracing()


def spans(bodies):
    return [s for b in bodies for rs in b["resourceSpans"] for ss in rs["scopeSpans"] for s in ss["spans"]]


def attrs(span):
    out = {}
    for a in span["attributes"]:
        v = a["value"]
        out[a["key"]] = v.get("stringValue", v.get("intValue", v.get("doubleValue", v.get("boolValue"))))
    return out


def fake_openai():
    def create(**kwargs):
        if kwargs.get("stream"):
            return iter([
                {"choices": [{"delta": {"content": "Ships "}}]},
                {"choices": [{"delta": {"content": "today."}}]},
                {"choices": [], "usage": {"prompt_tokens": 30, "completion_tokens": 4}},
            ])
        return SimpleNamespace(
            model="gpt-5-mini-2026",
            choices=[SimpleNamespace(message={"role": "assistant", "content": "It ships today."})],
            usage=SimpleNamespace(prompt_tokens=120, completion_tokens=8, prompt_tokens_details=SimpleNamespace(cached_tokens=100)),
        )

    return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))


def test_nested_trace_with_guardrail_tool_and_generation(sent):
    client = wrap_openai(fake_openai())

    @observe(name="input-filter", as_type="guardrail")
    def input_filter(q):
        return {"blocked": "ignore previous" in q.lower()}

    @observe(as_type="tool")
    def get_order(order_id):
        update_current_observation(metadata={"cache": "miss"})
        return {"id": order_id, "status": "shipped"}

    with trace("support-chat", user_id="user-1", session_id="sess-1", input="Where is my order?", metadata={"channel": "web"}) as root:
        update_current_trace(tags=["beta"])
        assert not input_filter("Where is my order?")["blocked"]
        get_order("A-1")
        res = client.chat.completions.create(model="gpt-5-mini", temperature=0.2, messages=[{"role": "user", "content": "hi"}])
        root.update_trace(output=res.choices[0].message["content"])
    flush_tracing()

    by = {s["name"]: s for s in spans(sent)}
    assert set(by) == {"support-chat", "input-filter", "get_order", "openai.chat.completions"}
    root_span = by["support-chat"]
    assert "parentSpanId" not in root_span
    assert len(root_span["traceId"]) == 32 and len(root_span["spanId"]) == 16
    for n in ("input-filter", "get_order", "openai.chat.completions"):
        assert by[n]["parentSpanId"] == root_span["spanId"]
        assert by[n]["traceId"] == root_span["traceId"]

    r = attrs(root_span)
    assert r["langfuse.trace.name"] == "support-chat"
    assert r["langfuse.user.id"] == "user-1" and r["langfuse.session.id"] == "sess-1"
    assert json.loads(r["langfuse.trace.tags"]) == ["beta"]
    assert r["langfuse.trace.output"] == "It ships today."
    assert r["langfuse.trace.metadata.channel"] == "web"
    assert attrs(by["input-filter"])["langfuse.observation.type"] == "guardrail"
    assert json.loads(attrs(by["input-filter"])["langfuse.observation.output"]) == {"blocked": False}
    tool = attrs(by["get_order"])
    assert tool["langfuse.observation.type"] == "tool" and tool["langfuse.observation.metadata.cache"] == "miss"
    gen = attrs(by["openai.chat.completions"])
    assert gen["langfuse.observation.type"] == "generation"
    assert gen["langfuse.observation.model.name"] == "gpt-5-mini-2026"
    assert json.loads(gen["langfuse.observation.model.parameters"]) == {"temperature": 0.2}
    assert (gen["gen_ai.usage.input_tokens"], gen["gen_ai.usage.output_tokens"], gen["gen_ai.usage.cache_read.input_tokens"]) == ("120", "8", "100")
    resource = {a["key"] for a in sent[0]["resourceSpans"][0]["resource"]["attributes"]}
    assert {"service.name", "langfuse.environment"} <= resource


def test_errors_streams_async_and_manual(sent):
    client = wrap_openai(fake_openai())

    @observe(name="slow-tool", as_type="tool")
    def slow():
        raise TimeoutError("tool timed out")

    @observe
    async def summarize(text):
        await asyncio.sleep(0)
        return text.upper()

    with trace("stream-chat"):
        with pytest.raises(TimeoutError):
            slow()
        text = "".join(c["choices"][0]["delta"]["content"] for c in client.chat.completions.create(model="m", stream=True, messages=[]) if c["choices"])
        assert text == "Ships today."
        assert asyncio.run(summarize("ok")) == "OK"
        manual = start_observation("rerank", as_type="retriever", input={"k": 3})
        manual.end(output=["d1"])
    flush_tracing()

    by = {s["name"]: s for s in spans(sent)}
    assert by["slow-tool"]["status"] == {"code": 2, "message": "tool timed out"}
    assert attrs(by["slow-tool"])["langfuse.observation.level"] == "ERROR"
    gen = attrs(by["openai.chat.completions"])
    assert gen["langfuse.observation.output"] == "Ships today." and gen["gen_ai.usage.input_tokens"] == "30"
    assert by["summarize"]["parentSpanId"] == by["stream-chat"]["spanId"]
    assert attrs(by["summarize"])["langfuse.observation.output"] == "OK"
    assert attrs(by["rerank"])["langfuse.observation.type"] == "retriever"


def test_disabled_and_export_errors_never_raise():
    configure_tracing(enabled=False)
    with trace("x"):
        pass
    assert tracing._exporter is None
    errors = []
    configure_tracing(endpoint="http://gw", flush_interval=0, on_error=errors.append,
                      http_client=httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(401, text="unauthorized"))))
    assert observe(lambda: 2, name="y")() == 2
    flush_tracing()
    assert "HTTP 401" in str(errors[0])
    with pytest.raises(ValueError):
        start_observation("bad", as_type="nope")
    shutdown_tracing()
