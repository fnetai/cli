import os

def default(name="world", **kwargs):
    return {"name": name, "hasSecret": bool(os.environ.get("API_KEY"))}
