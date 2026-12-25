/**
 * Python PTC wrapper 生成器（Phase 3，opt-in）。
 *
 * 与 TS wrapper 共用同一宿主协议（JSON 行帧）：
 * - 子进程 → 宿主：`{id, method:'callTool', params:{name,args}}` / `{method:'done', ptcOutput, ptcTruncated}` / `{method:'error', ...}`
 * - 宿主 → 子进程：`{id, ok, result?, error?}`
 *
 * 隔离边界（与 TS 对齐）：
 * - 用户代码只拿到 `tools` / `inspect` / 受限 builtins；`print` 写 stderr（stdout 仅协议帧）；
 * - 禁止 import 由静态校验拦截；wrapper 自身受限 builtins 里不含 open/eval/exec/getattr 等；
 * - 平台沙箱（Linux Landlock 写隔离+禁网 / macOS Seatbelt 写隔离+禁网 / Windows LowIL+Job 内存）。
 */
export function generatePythonWrapperScript(): string {
  return `import sys, json, traceback

_PROTO_OUT = sys.__stdout__
PTC_LIMIT = 50000
_state = {"parts": [], "chars": 0, "truncated": False, "done": False}

def _send(obj):
    _PROTO_OUT.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    _PROTO_OUT.flush()

def _fmt(v):
    if isinstance(v, str):
        return v
    try:
        return json.dumps(v, ensure_ascii=False, sort_keys=True)
    except Exception:
        return repr(v)

def _inspect(*values):
    if _state["done"]:
        return
    line = " ".join(_fmt(v) for v in values)
    if _state["chars"] >= PTC_LIMIT:
        _state["truncated"] = True
        return
    piece = ("\\n" if _state["parts"] else "") + line
    remaining = PTC_LIMIT - _state["chars"]
    if len(piece) > remaining:
        piece = piece[:remaining]
        _state["truncated"] = True
    _state["parts"].append(piece)
    _state["chars"] += len(piece)

def _finish(result=None, is_error=False, err_type="Error", err_stack=None):
    if _state["done"]:
        return
    _state["done"] = True
    output = "".join(_state["parts"])
    if is_error:
        _send({"method": "error", "error": {"type": err_type, "message": str(result), "stack": err_stack}, "ptcOutput": output, "ptcTruncated": _state["truncated"]})
    else:
        _send({"method": "done", "result": result, "ptcOutput": output, "ptcTruncated": _state["truncated"]})

class ToolError(Exception):
    def __init__(self, message, tool_name="", code=""):
        super().__init__(message)
        self.tool_name = tool_name
        self.code = code

_rpc_id = 0
def _call_tool(name, args):
    global _rpc_id
    _rpc_id += 1
    rid = _rpc_id
    _send({"id": rid, "method": "callTool", "params": {"name": name, "args": args}})
    while True:
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("host closed RPC channel")
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if not isinstance(msg, dict) or msg.get("id") != rid:
            continue
        if not msg.get("ok"):
            err = msg.get("error") or {}
            raise ToolError(err.get("message", "tool call failed"), name, "")
        result = msg.get("result")
        if not isinstance(result, dict):
            return result
        if result.get("ok"):
            return result.get("result")
        raise ToolError(str(result.get("error", "tool call failed")), name, str(result.get("errorCode", "")))

class _Tools:
    def __init__(self, names):
        self._names = set(names)
    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        if self._names and name not in self._names:
            raise AttributeError(name)
        def invoke(*args, **kwargs):
            if len(args) == 1 and isinstance(args[0], dict):
                payload = dict(args[0])
                payload.update(kwargs)
            elif len(args) == 0:
                payload = dict(kwargs)
            else:
                raise TypeError("tools.<name>(args_dict)")
            return _call_tool(name, payload)
        return invoke
    def __getitem__(self, name):
        return getattr(self, name)

def _safe_print(*args, **kwargs):
    sys.stderr.write(" ".join(str(a) for a in args) + "\\n")
    sys.stderr.flush()

def _safe_builtins():
    import builtins as _b
    names = [
        "abs", "all", "any", "bool", "dict", "enumerate", "filter", "float",
        "int", "isinstance", "len", "list", "map", "max", "min", "range",
        "repr", "reversed", "round", "set", "slice", "sorted", "str", "sum",
        "tuple", "zip", "Exception", "ValueError", "TypeError", "KeyError",
        "IndexError", "RuntimeError", "AttributeError", "StopIteration",
        "ZeroDivisionError",
    ]
    out = {}
    for n in names:
        if hasattr(_b, n):
            out[n] = getattr(_b, n)
    out["print"] = _safe_print
    return out

def _main():
    names = []
    try:
        with open("ptc-surface.json", "r", encoding="utf-8") as f:
            surface = json.load(f)
        if isinstance(surface, dict) and isinstance(surface.get("toolNames"), list):
            names = [n for n in surface["toolNames"] if isinstance(n, str)]
    except Exception:
        pass
    script = sys.argv[1] if len(sys.argv) > 1 else "user.py"
    with open(script, "r", encoding="utf-8") as f:
        source = f.read()
    ns = {
        "__name__": "__ptc__",
        "tools": _Tools(names),
        "inspect": _inspect,
        "ToolError": ToolError,
        "__builtins__": _safe_builtins(),
    }
    try:
        code = compile(source, "user.py", "exec")
        exec(code, ns, ns)
        _finish(None)
    except BaseException as exc:
        if isinstance(exc, SystemExit):
            raise
        _finish(f"{type(exc).__name__}: {exc}", True, type(exc).__name__, traceback.format_exc())

try:
    _main()
except BaseException as exc:
    try:
        _finish(f"{type(exc).__name__}: {exc}", True, type(exc).__name__, traceback.format_exc())
    except Exception:
        pass
    sys.exit(1)
`;
}
