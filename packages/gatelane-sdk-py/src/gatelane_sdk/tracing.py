"""Tracing SDK (P6): ``trace``, ``observe``, ``start_observation``, ``wrap_openai``.

Spans go out as OTLP/HTTP JSON with the Langfuse / GenAI attributes the
gatelane Worker (and Langfuse) read. Nesting follows ``contextvars``, so it
works across ``await`` and threads started with ``contextvars.copy_context``.

    from gatelane_sdk.tracing import configure_tracing, trace, observe, wrap_openai

    configure_tracing(endpoint="https://gatelane.example.workers.dev", token=os.environ["GATELANE_TOKEN"])
    client = wrap_openai(OpenAI())

    @observe(name="input-filter", as_type="guardrail")
    def input_filter(q: str) -> dict:
        return {"blocked": "ignore previous" in q.lower()}

    with trace("support-chat", user_id="user-1", session_id="sess-1") as root:
        if not input_filter(question)["blocked"]:
            answer = client.chat.completions.create(model="gpt-5-mini", messages=messages)

Same API as the JS SDK (``@lanefoundry/gatelane-sdk/tracing``).
"""
from __future__ import annotations

import atexit
import contextvars
import functools
import inspect
import json
import os
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Callable

import httpx

OBSERVATION_TYPES = (
    "span", "generation", "event", "agent", "tool", "chain", "retriever", "evaluator", "embedding", "guardrail",
)


def _hex(n: int) -> str:
    return os.urandom(n).hex()


def _now_nano() -> str:
    return str(time.time_ns())


def _json(v: Any) -> str:
    if isinstance(v, str):
        return v
    try:
        return json.dumps(v, default=str, ensure_ascii=False)
    except (TypeError, ValueError):
        return str(v)


def _attr(key: str, v: Any) -> dict[str, Any] | None:
    if v is None:
        return None
    if isinstance(v, bool):
        return {"key": key, "value": {"boolValue": v}}
    if isinstance(v, int):
        return {"key": key, "value": {"intValue": str(v)}}
    if isinstance(v, float):
        return {"key": key, "value": {"doubleValue": v}}
    return {"key": key, "value": {"stringValue": _json(v)}}


class _Exporter:
    def __init__(
        self,
        *,
        endpoint: str | None,
        otlp_url: str | None,
        token: str | None,
        headers: dict[str, str] | None,
        environment: str | None,
        release: str | None,
        service_name: str,
        flush_at: int,
        flush_interval: float,
        capture_io: bool,
        on_error: Callable[[Exception], None] | None,
        client: httpx.Client | None,
    ) -> None:
        self.url = otlp_url or (f"{endpoint.rstrip('/')}/v1/otel/v1/traces" if endpoint else None)
        self.headers = {"content-type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {}), **(headers or {})}
        self.resource = [a for a in (
            _attr("service.name", service_name),
            _attr("langfuse.environment", environment),
            _attr("langfuse.release", release),
        ) if a]
        self.flush_at = flush_at
        self.capture_io = capture_io
        self.on_error = on_error
        self.client = client or httpx.Client(timeout=10)
        self.queue: list[dict[str, Any]] = []
        self.lock = threading.Lock()
        self.stopped = threading.Event()
        self.thread: threading.Thread | None = None
        if flush_interval > 0:
            self.thread = threading.Thread(target=self._loop, args=(flush_interval,), daemon=True)
            self.thread.start()

    def _loop(self, every: float) -> None:
        while not self.stopped.wait(every):
            self.flush()

    def push(self, span: dict[str, Any]) -> None:
        with self.lock:
            self.queue.append(span)
            full = len(self.queue) >= self.flush_at
        if full:
            self.flush()

    def flush(self) -> None:
        with self.lock:
            batch, self.queue = self.queue, []
        if not batch or not self.url:
            return
        body = {"resourceSpans": [{"resource": {"attributes": self.resource}, "scopeSpans": [{"scope": {"name": "gatelane-sdk-py"}, "spans": batch}]}]}
        try:
            res = self.client.post(self.url, headers=self.headers, content=json.dumps(body))
            if res.status_code >= 300:
                raise RuntimeError(f"gatelane tracing export: HTTP {res.status_code} {res.text[:200]}")
        except Exception as err:  # noqa: BLE001 — tracing never breaks the app
            if self.on_error:
                self.on_error(err)

    def shutdown(self) -> None:
        self.stopped.set()
        self.flush()


_exporter: _Exporter | None = None
_current: contextvars.ContextVar[Observation | None] = contextvars.ContextVar("gatelane_observation", default=None)


def configure_tracing(
    *,
    endpoint: str | None = None,
    otlp_url: str | None = None,
    token: str | None = None,
    headers: dict[str, str] | None = None,
    environment: str | None = None,
    release: str | None = None,
    service_name: str = "gatelane-app",
    flush_at: int = 50,
    flush_interval: float = 1.0,
    capture_io: bool = True,
    on_error: Callable[[Exception], None] | None = None,
    enabled: bool = True,
    http_client: httpx.Client | None = None,
) -> None:
    """Set where spans go. ``endpoint`` is the Worker base URL; ``otlp_url`` a full OTLP traces URL."""
    global _exporter
    if _exporter:
        _exporter.shutdown()
    _exporter = None
    if enabled:
        _exporter = _Exporter(
            endpoint=endpoint, otlp_url=otlp_url, token=token, headers=headers, environment=environment,
            release=release, service_name=service_name, flush_at=flush_at, flush_interval=flush_interval,
            capture_io=capture_io, on_error=on_error, client=http_client,
        )


def flush_tracing() -> None:
    """Send every span recorded so far."""
    if _exporter:
        _exporter.flush()


def shutdown_tracing() -> None:
    global _exporter
    if _exporter:
        _exporter.shutdown()
    _exporter = None


atexit.register(flush_tracing)


class _TraceState:
    def __init__(self, trace_id: str) -> None:
        self.trace_id = trace_id
        self.attrs: dict[str, Any] = {}


class Observation:
    """One observation (span). ``observe`` and ``trace`` end it for you; otherwise call ``end()``."""

    def __init__(self, name: str, as_type: str, parent: Observation | None, state: _TraceState) -> None:
        if as_type not in OBSERVATION_TYPES:
            raise ValueError(f"as_type must be one of {', '.join(OBSERVATION_TYPES)}")
        self.name = name
        self.as_type = as_type
        self.parent = parent
        self.state = state
        self.trace_id = state.trace_id
        self.span_id = _hex(8)
        self._start = _now_nano()
        self._data: dict[str, Any] = {"metadata": {}}
        self._ended = False

    def update(self, **fields: Any) -> Observation:
        meta = fields.pop("metadata", None) or {}
        self._data.update({k: v for k, v in fields.items() if v is not None})
        self._data["metadata"].update(meta)
        return self

    def update_trace(self, **fields: Any) -> Observation:
        meta = fields.pop("metadata", None) or {}
        self.state.attrs.update({k: v for k, v in fields.items() if v is not None})
        self.state.attrs.setdefault("metadata", {}).update(meta)
        return self

    def end(self, **fields: Any) -> None:
        if fields:
            self.update(**fields)
        if self._ended:
            return
        self._ended = True
        if not _exporter:
            return
        d, t = self._data, self.state.attrs
        usage = d.get("usage") or {}
        root = self.parent is None
        attrs = [
            _attr("langfuse.observation.type", self.as_type),
            _attr("langfuse.observation.input", d.get("input")),
            _attr("langfuse.observation.output", d.get("output")),
            _attr("langfuse.observation.level", d.get("level")),
            _attr("langfuse.observation.status_message", d.get("status_message")),
            _attr("langfuse.observation.model.name", d.get("model")),
            _attr("langfuse.observation.model.parameters", d.get("model_parameters")),
            _attr("langfuse.observation.prompt.name", d.get("prompt_name")),
            _attr("langfuse.observation.prompt.version", d.get("prompt_version")),
            _attr("langfuse.observation.cost", d.get("cost")),
            _attr("gen_ai.usage.input_tokens", usage.get("input")),
            _attr("gen_ai.usage.output_tokens", usage.get("output")),
            _attr("gen_ai.usage.cache_read.input_tokens", usage.get("cache_read")),
            *[_attr(f"langfuse.observation.metadata.{k}", v) for k, v in d["metadata"].items()],
            _attr("langfuse.trace.name", t.get("name") or (self.name if root else None)),
            _attr("langfuse.user.id", t.get("user_id")),
            _attr("langfuse.session.id", t.get("session_id")),
            _attr("langfuse.trace.tags", t.get("tags")),
            _attr("langfuse.release", t.get("release")),
            _attr("langfuse.version", t.get("version")),
            *([_attr("langfuse.trace.input", t.get("input")), _attr("langfuse.trace.output", t.get("output"))] if root else []),
            *[_attr(f"langfuse.trace.metadata.{k}", v) for k, v in (t.get("metadata") or {}).items()],
        ]
        span: dict[str, Any] = {
            "traceId": self.trace_id,
            "spanId": self.span_id,
            "name": self.name,
            "kind": 1,
            "startTimeUnixNano": self._start,
            "endTimeUnixNano": _now_nano(),
            "attributes": [a for a in attrs if a],
            "status": {"code": 2, "message": d.get("status_message")} if d.get("level") == "ERROR" else {"code": 0},
        }
        if self.parent:
            span["parentSpanId"] = self.parent.span_id
        _exporter.push(span)


def get_current_observation() -> Observation | None:
    return _current.get()


def update_current_observation(**fields: Any) -> None:
    obs = _current.get()
    if obs:
        obs.update(**fields)


def update_current_trace(**fields: Any) -> None:
    obs = _current.get()
    if obs:
        obs.update_trace(**fields)


def start_observation(name: str, *, as_type: str = "span", input: Any = None, trace_id: str | None = None) -> Observation:
    """Start an observation under the current one (or a new trace). Call ``end()`` yourself."""
    parent = _current.get()
    state = parent.state if parent else _TraceState(trace_id or _hex(16))
    obs = Observation(name, as_type, parent, state)
    if input is not None:
        obs.update(input=input)
    return obs


@contextmanager
def _activate(obs: Observation) -> Iterator[Observation]:
    token = _current.set(obs)
    try:
        yield obs
    except BaseException as err:
        obs.end(level="ERROR", status_message=str(err) or type(err).__name__)
        raise
    finally:
        _current.reset(token)
        obs.end()


@contextmanager
def start_as_current_observation(name: str, *, as_type: str = "span", input: Any = None) -> Iterator[Observation]:
    """``with`` form: the observation is current inside the block and ends with it."""
    with _activate(start_observation(name, as_type=as_type, input=input)) as obs:
        yield obs


@contextmanager
def trace(
    name: str,
    *,
    user_id: str | None = None,
    session_id: str | None = None,
    tags: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
    input: Any = None,
    release: str | None = None,
    version: str | None = None,
) -> Iterator[Observation]:
    """Root of a new trace (or a span when already inside one). Set ``root.update_trace(output=...)`` to record the answer."""
    with start_as_current_observation(name, input=input) as obs:
        obs.update_trace(name=name if obs.parent is None else None, user_id=user_id, session_id=session_id, tags=tags,
                         metadata=metadata, input=input, release=release, version=version)
        yield obs


def observe(
    fn: Callable[..., Any] | None = None,
    *,
    name: str | None = None,
    as_type: str = "span",
    capture_input: bool | None = None,
    capture_output: bool | None = None,
) -> Any:
    """Decorator: each call is an observation. Works on sync and async functions. Use ``as_type="guardrail"`` for safety checks."""

    def deco(f: Callable[..., Any]) -> Callable[..., Any]:
        obs_name = name or f.__name__

        def io() -> bool:
            return _exporter.capture_io if _exporter else True

        def inputs(args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
            if not (capture_input if capture_input is not None else io()):
                return None
            if kwargs:
                return {"args": list(args), "kwargs": kwargs}
            return args[0] if len(args) == 1 else list(args)

        def finish(obs: Observation, out: Any) -> Any:
            if (capture_output if capture_output is not None else io()) and out is not None:
                obs.update(output=out)
            return out

        if inspect.iscoroutinefunction(f):
            @functools.wraps(f)
            async def awrapper(*args: Any, **kwargs: Any) -> Any:
                with start_as_current_observation(obs_name, as_type=as_type, input=inputs(args, kwargs)) as obs:
                    return finish(obs, await f(*args, **kwargs))
            return awrapper

        @functools.wraps(f)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            with start_as_current_observation(obs_name, as_type=as_type, input=inputs(args, kwargs)) as obs:
                return finish(obs, f(*args, **kwargs))
        return wrapper

    return deco(fn) if fn is not None else deco


# ─── OpenAI ──────────────────────────────────────────────────────────────────

_PARAM_KEYS = ("temperature", "max_tokens", "max_completion_tokens", "max_output_tokens", "top_p", "frequency_penalty",
               "presence_penalty", "seed", "stop", "reasoning_effort", "tool_choice")


def _get(o: Any, key: str) -> Any:
    if o is None:
        return None
    if isinstance(o, dict):
        return o.get(key)
    return getattr(o, key, None)


def _dump(o: Any) -> Any:
    for m in ("model_dump", "dict"):
        if hasattr(o, m):
            try:
                return getattr(o, m)()
            except Exception:  # noqa: BLE001
                pass
    return o


def _usage(u: Any) -> dict[str, int] | None:
    if u is None:
        return None
    out: dict[str, int] = {}
    inp = _get(u, "prompt_tokens") if _get(u, "prompt_tokens") is not None else _get(u, "input_tokens")
    outp = _get(u, "completion_tokens") if _get(u, "completion_tokens") is not None else _get(u, "output_tokens")
    details = _get(u, "prompt_tokens_details") or _get(u, "input_tokens_details")
    cached = _get(details, "cached_tokens")
    if inp is not None:
        out["input"] = int(inp)
    if outp is not None:
        out["output"] = int(outp)
    if cached:
        out["cache_read"] = int(cached)
    return out


def _wrap_create(create: Callable[..., Any], name: str, kind: str) -> Callable[..., Any]:
    def start(kwargs: dict[str, Any]) -> Observation:
        obs = start_observation(name, as_type="generation", input=kwargs.get("messages") if kind == "chat" else kwargs.get("input"))
        params = {k: kwargs[k] for k in _PARAM_KEYS if k in kwargs}
        obs.update(model=str(kwargs.get("model", "")), model_parameters=params or None)
        return obs

    def done(obs: Observation, res: Any, kwargs: dict[str, Any]) -> Any:
        if kwargs.get("stream"):
            return _Stream(res, obs, kind)
        if kind == "chat":
            choices = _get(res, "choices") or []
            output = _dump(_get(choices[0], "message")) if choices else None
        else:
            output = _get(res, "output_text") or _dump(_get(res, "output"))
        obs.end(output=output, model=_get(res, "model") or kwargs.get("model"), usage=_usage(_get(res, "usage")))
        return res

    if inspect.iscoroutinefunction(create):
        @functools.wraps(create)
        async def acreate(*args: Any, **kwargs: Any) -> Any:
            obs = start(kwargs)
            token = _current.set(obs)
            try:
                res = await create(*args, **kwargs)
            except BaseException as err:
                obs.end(level="ERROR", status_message=str(err))
                raise
            finally:
                _current.reset(token)
            return done(obs, res, kwargs)
        return acreate

    @functools.wraps(create)
    def screate(*args: Any, **kwargs: Any) -> Any:
        obs = start(kwargs)
        token = _current.set(obs)
        try:
            res = create(*args, **kwargs)
        except BaseException as err:
            obs.end(level="ERROR", status_message=str(err))
            raise
        finally:
            _current.reset(token)
        return done(obs, res, kwargs)
    return screate


class _Stream:
    """Pass a stream through; record the text and usage when it ends."""

    def __init__(self, inner: Any, obs: Observation, kind: str) -> None:
        self._inner, self._obs, self._kind = inner, obs, kind
        self._text: list[str] = []
        self._usage: dict[str, int] | None = None

    def __getattr__(self, item: str) -> Any:
        return getattr(self._inner, item)

    def _take(self, chunk: Any) -> None:
        if self._kind == "chat":
            choices = _get(chunk, "choices") or []
            delta = _get(_get(choices[0], "delta"), "content") if choices else None
            if delta:
                self._text.append(delta)
        elif _get(chunk, "type") == "response.output_text.delta":
            self._text.append(str(_get(chunk, "delta") or ""))
        elif _get(chunk, "type") == "response.completed":
            self._usage = _usage(_get(_get(chunk, "response"), "usage"))
        if _get(chunk, "usage") is not None:
            self._usage = _usage(_get(chunk, "usage"))

    def _finish(self) -> None:
        self._obs.end(output="".join(self._text), usage=self._usage)

    def __iter__(self) -> Iterator[Any]:
        try:
            for chunk in self._inner:
                self._take(chunk)
                yield chunk
        except BaseException as err:
            self._obs.end(level="ERROR", status_message=str(err))
            raise
        self._finish()

    async def __aiter__(self) -> Any:
        try:
            async for chunk in self._inner:
                self._take(chunk)
                yield chunk
        except BaseException as err:
            self._obs.end(level="ERROR", status_message=str(err))
            raise
        self._finish()


def wrap_openai(client: Any, *, name: str | None = None) -> Any:
    """Trace an ``OpenAI`` / ``AsyncOpenAI`` client's ``chat.completions.create`` and ``responses.create``."""
    completions = _get(_get(client, "chat"), "completions")
    if completions is not None and hasattr(completions, "create"):
        completions.create = _wrap_create(completions.create, name or "openai.chat.completions", "chat")
    responses = _get(client, "responses")
    if responses is not None and hasattr(responses, "create"):
        responses.create = _wrap_create(responses.create, name or "openai.responses", "responses")
    return client
