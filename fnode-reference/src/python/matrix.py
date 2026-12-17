def default(name="world", count=1, flag=False, fail=False, **kwargs):
    if fail in (True, "true", "True", "1"):
        err = RuntimeError("The counter has no matcha")
        err.name = "item.unknown"
        err.code = "NOT_ON_MENU"
        err.status = 404
        raise err
    out = {
        "name": name,
        "nameType": type(name).__name__,
        "count": count,
        "countType": type(count).__name__,
        "flag": flag,
        "extra": kwargs,
        "runtime": "python",
    }
    if "user" in kwargs:
        out["user"] = kwargs["user"]
    if "data" in kwargs:
        out["data"] = kwargs["data"]
    return out
