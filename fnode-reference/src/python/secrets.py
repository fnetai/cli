def default(name="world", context=None, **kwargs):
    val = context.secret("api_key")
    return {
        "name": name,
        "hasSecret": True,
        "tail": val[-4:],
    }
